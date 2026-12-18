import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { change, clone, getHeads, save } from '@automerge/automerge'
import { DurableRepo } from '../lib/durable-repo.js'
import { NodeFSStorageAdapter } from '../lib/nodefs-storage-adapter.js'
import { Workspace, createWorkspaceData } from '../lib/workspace.js'
import { encodeBoardVersion } from '../lib/board-version.js'
import { WORK_PAGE_SIZE, readWork } from '../lib/work-read.js'
import { testGenesis } from '../support/genesis.js'
import { board, run } from '../support/activity-fixture.js'
import { plain, taskState } from '../lib/workspace-schema.js'
import { boardTasks, boardTodos } from '../support/work-oracle.js'
import { openRequests, verdictReason, verdictsDue } from '../shared/requests.js'

const actors = [
  { id: 'alice', handle: 'alice', kind: 'human' },
  { id: 'bob', handle: 'bob', kind: 'human' },
  { id: 'builder', handle: 'builder', kind: 'agent' },
  { id: 'reviewer', handle: 'reviewer', kind: 'agent' },
]

async function withWorkspaces(run) {
  const resources = []
  const create = async source => {
    const directory = await mkdtemp(join(tmpdir(), 'pardner-work-read-'))
    const repo = new DurableRepo({ storage: new NodeFSStorageAdapter(directory) })
    const handle = source ? repo.import(save(source.handle.doc())) : repo.create(createWorkspaceData({ actors, genesis: testGenesis() }))
    resources.push({ directory, repo })
    return new Workspace({ repo, handle, replicaId: `replica-${resources.length}` })
  }
  try { await run(await create(), create) } finally {
    for (const { repo, directory } of resources) {
      await repo.shutdown()
      await rm(directory, { recursive: true, force: true })
    }
  }
}

const command = (workspace, type, payload, actorId = 'alice', operationId = randomUUID()) => workspace.execute({ operationId, type, actorId, payload })
const updates = (workspace, taskId, changes) => {
  const { revisions } = workspace.taskContext(taskId)
  return { taskId, updates: changes, expectedRevisions: Object.fromEntries(Object.keys(changes).map(field => [field, revisions[field]])) }
}
// What the HTTP routes deliver: the full board read and each work page cross the wire as JSON.
const wire = value => JSON.parse(JSON.stringify(value))
const work = (workspace, query) => wire(readWork(workspace, query))

/** Every page of one read, following each page's cursor. */
function pages(workspace, query, limit) {
  const read = []
  let cursor
  do {
    read.push(work(workspace, { ...query, limit: String(limit), ...(cursor ? { cursor } : {}) }))
    cursor = read.at(-1).page.cursor
  } while (cursor)
  return read
}

/** The read paged at several sizes and in one page; each equals `expected`, read at the board version `version`. */
function assertSameAs(workspace, query, expected, version) {
  for (const limit of [1, 2, expected.length + 1]) {
    const read = pages(workspace, query, limit)
    assert.ok(read.every(page => page.boardVersion === version), 'every page is read at the version of the full read')
    assert.deepEqual(read.map(page => page.page.complete), read.map((_, index) => index === read.length - 1))
    assert.ok(read.every(page => page[query.kind].length <= limit))
    assert.deepEqual(read.flatMap(page => page[query.kind]), expected, `${JSON.stringify(query)} in pages of ${limit}`)
  }
  const all = work(workspace, { ...query, limit: 'all' })
  assert.deepEqual(all[query.kind], expected)
  assert.deepEqual([all.page.limit, all.page.complete, all.page.cursor], [null, true, null])
}

describe('scoped work read', () => {
  it('pages the same assigned tasks and open to-dos as filtering the full board at the same version', { timeout: 60000 }, async () => {
    await withWorkspaces(async (left, create) => {
      const { result: { veinId } } = await command(left, 'vein.create', { title: 'Release', goal: { title: 'Ship the release' } })
      const task = async (title, assignee, extra = {}) => (await command(left, 'task.create', { title, assignee, ...extra })).result.taskId
      const planned = await task('Planned work', 'builder', { veinIds: [veinId] })
      const linked = await task('Linked to an issue', 'builder')
      await command(left, 'task.link-issue', { taskId: linked, repository: 'example/work', number: 7 })
      const ended = await task('Ends with a review open', 'builder')
      await task('Someone else’s work', 'alice')
      const contested = await task('Contested assignee', 'alice')
      const outcomes = await task('Contested outcome', 'builder')
      const todo = async (taskId, to, text, operationId) => (await command(left, 'todo.add', { taskId, to, text }, 'builder', operationId)).result.commentId
      const completedTwice = await todo(planned, 'reviewer', 'Completed on two replicas')
      const sameText = [await todo(linked, 'reviewer', 'Same words'), await todo(linked, 'reviewer', 'Same words')]
      const removed = await todo(planned, 'reviewer', 'Removed by a raw write')
      const othersCompletion = await todo(planned, 'reviewer', 'Completed by someone else')
      await todo(outcomes, 'builder', 'For the builder')
      const plain = await command(left, 'comment.add', { taskId: planned, text: 'Deleted by its author' }, 'reviewer')
      await command(left, 'comment.delete', { commentId: plain.result.commentId, expectedRevisions: [plain.operationId] }, 'reviewer')

      // Concurrent work on a second replica: retried requests, competing edits and completions.
      const right = await create(left)
      const retriedTask = { operationId: 'retried-create', type: 'task.create', actorId: 'alice', payload: { title: 'Retried creation', assignee: 'builder' } }
      const retriedTodo = { operationId: 'retried-todo', type: 'todo.add', actorId: 'builder', payload: { taskId: ended, to: 'reviewer', text: 'Check the release evidence' } }
      let retried
      for (const workspace of [left, right]) {
        retried = (await workspace.execute(retriedTask)).result.taskId
        await workspace.execute(retriedTodo)
      }
      await command(left, 'task.update', updates(left, contested, { assignee: 'builder' }))
      await command(right, 'task.update', updates(right, contested, { assignee: 'reviewer' }))
      await command(left, 'task.update', updates(left, outcomes, { outcome: 'completed' }))
      await command(right, 'task.update', updates(right, outcomes, { outcome: 'abandoned' }))
      for (const workspace of [left, right]) await command(workspace, 'todo.complete', { commentId: completedTwice }, 'reviewer')
      left.handle.merge(right.handle)
      await command(left, 'task.update', updates(left, ended, { outcome: 'completed' }))
      // Any member can write any well-formed data: a deletion the operations refuse, and a completion by someone else.
      left.handle.change(doc => {
        doc.deletedComments[removed] = true
        doc.todoCompletions[othersCompletion] = { operationId: 'not-the-assignee', actorId: 'builder', timestamp: new Date().toISOString() }
      })

      const board = wire(left.snapshot())
      const version = encodeBoardVersion(board)
      const filters = [{}, { state: 'open' }, { state: 'ended' }, { outcome: 'completed' }, { outcome: 'abandoned' }, { outcome: 'none' }, { vein: veinId }, { state: 'open', vein: veinId }]
      for (const assignee of ['builder', 'reviewer', 'alice', 'bob', 'BUILDER']) {
        for (const filter of filters) assertSameAs(left, { kind: 'tasks', assignee, ...filter }, boardTasks(board, { assignee, ...filter }), version)
        assertSameAs(left, { kind: 'todos', assignee }, boardTodos(board, assignee), version)
      }

      // What the requirements say the reads hold, checked directly as well as by parity.
      const tasks = work(left, { kind: 'tasks', assignee: 'builder', limit: 'all' }).tasks
      const ids = tasks.map(item => item.id)
      assert.equal(ids.filter(id => id === retried).length, 1, 'a retried creation is one task')
      assert.deepEqual(tasks.find(item => item.id === linked).issues.map(({ repository, number }) => ({ repository, number })), [{ repository: 'example/work', number: 7 }])
      assert.deepEqual(tasks.find(item => item.id === planned).veinIds, [veinId])
      assert.equal(board.tasks[contested].conflicts.assignee.length, 2)
      // The selected assignee decides, as in the full read: a losing alternative does not list the task.
      assert.equal(ids.includes(contested), board.tasks[contested].assignee === 'builder')
      for (const outcome of ['completed', 'abandoned']) {
        assert.ok(work(left, { kind: 'tasks', assignee: 'builder', outcome, limit: 'all' }).tasks.some(item => item.id === outcomes), `every outcome alternative counts: ${outcome}`)
      }
      const todos = work(left, { kind: 'todos', assignee: 'reviewer', limit: 'all' }).todos
      const review = todos.filter(item => item.content === 'Check the release evidence')
      assert.equal(review.length, 1, 'a retried to-do is shown once')
      assert.equal(review[0].title, 'Ends with a review open')
      assert.equal(board.tasks[ended].state, 'ended', 'an open to-do stays listed after its task ends')
      assert.deepEqual(todos.filter(item => item.content === 'Same words').map(item => item.id).sort(), [...sameText].sort(), 'distinct requests stay separate')
      assert.ok(!todos.some(item => [completedTwice, removed, plain.result.commentId].includes(item.id)))
      assert.ok(todos.some(item => item.id === othersCompletion), 'only the assignee completes a to-do')
      assert.ok(board.comments[completedTwice].todo.completion, 'the concurrent completions closed it')
    })
  })

  it('lists one request per open to-do, with its task state and closing condition, until its assignee completes it', { timeout: 60000 }, async () => {
    await withWorkspaces(async workspace => {
      const { result: { taskId } } = await command(workspace, 'task.create', { title: 'Release evidence', assignee: 'builder' })
      const ask = (text, operationId) => command(workspace, 'todo.add', { taskId, to: 'reviewer', text }, 'builder', operationId)
      const first = (await ask('Check the logs', 'request-logs')).result.commentId
      assert.equal((await ask('Check the logs', 'request-logs')).replayed, true)
      const second = (await ask('Check the notes')).result.commentId
      const requests = () => work(workspace, { kind: 'todos', assignee: 'reviewer', limit: 'all' }).todos
      const closes = { actorId: 'reviewer', operation: 'todo.complete' }
      assert.deepEqual(requests().map(({ id, taskState, closes }) => ({ id, taskState, closes })),
        [{ id: first, taskState: 'open', closes }, { id: second, taskState: 'open', closes }], 'two requests on one task, the replayed one once')
      await command(workspace, 'task.update', updates(workspace, taskId, { outcome: 'completed' }))
      assert.deepEqual(requests().map(({ id, taskState }) => [id, taskState]), [[first, 'ended'], [second, 'ended']], 'ending the task closes neither')
      await command(workspace, 'todo.complete', { commentId: first }, 'reviewer')
      assert.deepEqual(requests().map(request => request.id), [second], 'completing one leaves the other open')
      assert.deepEqual(requests(), boardTodos(wire(workspace.snapshot()), 'reviewer'))
    })
  })

  it('orders requests made at the same time by ID, in the shared rule and in the reference alike', () => {
    const at = '2026-12-17T10:00:00.000Z'
    const todo = (id, timestamp) => [id, { id, taskId: 'task-a', timestamp, todo: { assignee: 'reviewer', completion: null } }]
    const doc = { actors: { reviewer: { id: 'reviewer', handle: 'reviewer', displayName: 'Reviewer', kind: 'agent' } },
      tasks: { 'task-a': { id: 'task-a', title: 'A', state: 'open' } },
      comments: Object.fromEntries([todo('comment-b', at), todo('comment-a', at), todo('comment-c', '2026-12-17T09:00:00.000Z')]) }
    const order = ['comment-c', 'comment-a', 'comment-b']
    assert.deepEqual(openRequests(doc, 'reviewer').map(request => request.id), order)
    assert.deepEqual(boardTodos(doc, 'reviewer').map(request => request.id), order)
  })

  it('lists the veins ready for a verdict, whoever made them, with the reason the rule gives', { timeout: 60000 }, async () => {
    await withWorkspaces(async workspace => {
      const { result: { veinId: release, goalId } } = await command(workspace, 'vein.create', { title: 'Release checks', goal: { title: 'Ship' } }, 'builder')
      const docs = (await command(workspace, 'vein.create', { title: 'Docs pass', goalId }, 'builder')).result.veinId
      const going = (await command(workspace, 'vein.create', { title: 'Still going', goalId }, 'builder')).result.veinId
      const settled = (await command(workspace, 'vein.create', { title: 'Settled', goalId }, 'builder')).result.veinId
      await command(workspace, 'vein.create', { title: 'No tasks', goalId }, 'builder')
      const task = async veinId => {
        const { result: { taskId } } = await command(workspace, 'task.create', { title: `Task for ${veinId}`, assignee: 'reviewer' }, 'builder')
        await command(workspace, 'task.link-vein', { veinId, taskId }, 'builder')
        return taskId
      }
      const ended = [await task(release), await task(release), await task(docs), await task(going), await task(settled)]
      await task(going)
      for (const taskId of ended) await command(workspace, 'task.update', updates(workspace, taskId, { outcome: 'completed' }), 'reviewer')
      const { revisions } = workspace.veinContext(settled)
      await command(workspace, 'vein.update', { veinId: settled, updates: { outcome: 'completed' }, expectedRevisions: { outcome: revisions.outcome } }, 'builder')
      const { veins, goals } = wire(workspace.snapshot())
      const due = verdictsDue(veins, goals)
      assert.ok(due.every(vein => vein.onGoals), 'each vein is listed under its goal on Goals')
      assert.deepEqual(due.map(vein => vein.id).sort(), [docs, release].sort(), 'not a vein with an open task, with an outcome, or with no tasks')
      assert.deepEqual(Object.fromEntries(due.map(vein => [vein.id, vein.reason])), {
        [release]: 'All 2 readable linked tasks have an outcome, and no competing edit clears any of them. The vein has no outcome yet.',
        [docs]: 'Its one readable linked task has an outcome, and no competing edit clears it. The vein has no outcome yet.',
      })
    })
  })

  it('orders veins ready for a verdict oldest first, then by ID', () => {
    const at = '2026-12-17T10:00:00.000Z'
    const vein = (id, created_at, readyForVerdict = true, goalIds = ['goal-a']) => [id, { id, title: id, created_at, readyForVerdict, taskIds: ['task-a'], goalIds }]
    const veins = Object.fromEntries([vein('vein-b', at), vein('vein-a', at), vein('vein-c', '2026-12-17T09:00:00.000Z', true, ['goal-gone']),
      vein('vein-d', '2026-12-17T08:00:00.000Z', false)])
    const due = verdictsDue(veins, { 'goal-a': { id: 'goal-a' } })
    assert.deepEqual(due.map(item => item.id), ['vein-c', 'vein-a', 'vein-b'])
    // Goals lists a vein under its goals, so a vein whose goal cannot be read has no row there to open.
    assert.deepEqual(due.map(item => item.onGoals), [false, true, true])
    assert.equal(verdictReason(veins['vein-a']), 'Its one readable linked task has an outcome, and no competing edit clears it. The vein has no outcome yet.')
  })

  it('counts only the readable linked tasks in the reason a vein is ready', () => {
    let { doc } = board()
    const step = request => { const result = run(doc, request); doc = result.doc; return result.event.result }
    const { goalId } = step({ type: 'goal.create', payload: { title: 'Goal' } })
    const { veinId } = step({ type: 'vein.create', payload: { title: 'Vein', goalId } })
    const [done, lost] = [step({ type: 'task.create', payload: { title: 'Done' } }).taskId, step({ type: 'task.create', payload: { title: 'Lost' } }).taskId]
    for (const taskId of [done, lost]) step({ type: 'task.link-vein', payload: { taskId, veinId } })
    step({ type: 'task.update', payload: { taskId: done, updates: { outcome: 'completed' }, expectedRevisions: { outcome: taskState(doc, done).revisions.outcome } } })
    const snapshot = source => new Workspace({ handle: { doc: () => source }, replicaId: 'replica-test', workspaceId: plain(source.workspaceId) }).snapshot()
    assert.deepEqual(verdictsDue(snapshot(doc).veins, snapshot(doc).goals), [], 'one linked task has no outcome yet')
    // One of the two linked task records becomes unreadable: the existing rule leaves it out, and the reason says so.
    const unreadable = snapshot(change(clone(doc), draft => { draft.threads[lost] = null }))
    assert.ok(unreadable.unreadable.some(item => item.id === lost))
    assert.deepEqual(verdictsDue(unreadable.veins, unreadable.goals).map(vein => [vein.id, vein.reason]), [
      [veinId, 'Its one readable linked task has an outcome, and no competing edit clears it. The vein has no outcome yet.'],
    ])
  })

  it('returns a bounded page by default and every match only when asked', { timeout: 60000 }, async () => {
    await withWorkspaces(async workspace => {
      for (let index = 0; index <= WORK_PAGE_SIZE; index++) await command(workspace, 'task.create', { title: `Task ${index}`, assignee: 'builder' })
      const first = work(workspace, { kind: 'tasks', assignee: 'builder' })
      assert.equal(first.tasks.length, WORK_PAGE_SIZE)
      assert.equal(first.page.complete, false)
      const second = work(workspace, { kind: 'tasks', assignee: 'builder', cursor: first.page.cursor })
      assert.equal(second.tasks.length, 1)
      assert.equal(second.page.complete, true)
      const all = work(workspace, { kind: 'tasks', assignee: 'builder', limit: 'all' })
      assert.deepEqual(all.tasks, [...first.tasks, ...second.tasks])
      assert.deepEqual(all.tasks, boardTasks(wire(workspace.snapshot()), { assignee: 'builder' }))
    })
  })

  it('refuses a page whose board changed, and reads nothing that changes the board', { timeout: 60000 }, async () => {
    await withWorkspaces(async workspace => {
      const { result: { taskId } } = await command(workspace, 'task.create', { title: 'First', assignee: 'builder' })
      await command(workspace, 'task.create', { title: 'Second', assignee: 'builder' })
      for (let index = 0; index < 2; index++) await command(workspace, 'todo.add', { taskId, to: 'reviewer', text: `Review ${index}` }, 'builder')
      const heads = getHeads(workspace.handle.doc())
      const first = work(workspace, { kind: 'tasks', assignee: 'builder', limit: '1' })
      const todos = work(workspace, { kind: 'todos', assignee: 'reviewer', limit: '1' })
      assert.deepEqual(getHeads(workspace.handle.doc()), heads, 'a read writes nothing: no receipt, no assignment')
      assert.throws(() => readWork(workspace, { kind: 'tasks', assignee: 'reviewer', limit: '1', cursor: first.page.cursor }), { code: 'INVALID_CURSOR' })
      assert.throws(() => readWork(workspace, { kind: 'todos', assignee: 'reviewer', cursor: first.page.cursor }), { code: 'INVALID_CURSOR' })
      assert.throws(() => readWork(workspace, { kind: 'tasks', assignee: 'builder', cursor: 'not-a-cursor' }), { code: 'INVALID_CURSOR' })

      await command(workspace, 'task.create', { title: 'Arrived between pages', assignee: 'builder' })
      const current = encodeBoardVersion({ workspaceId: workspace.readable().view.workspaceId, heads: getHeads(workspace.handle.doc()) })
      for (const [query, cursor] of [[{ kind: 'tasks', assignee: 'builder' }, first.page.cursor], [{ kind: 'todos', assignee: 'reviewer' }, todos.page.cursor]]) {
        assert.throws(() => readWork(workspace, { ...query, limit: '1', cursor }), error => {
          assert.equal(error.code, 'BOARD_CHANGED')
          assert.equal(error.details.boardVersion, current)
          assert.equal(error.details.cursorBoardVersion, first.boardVersion)
          return true
        })
      }
      const fresh = pages(workspace, { kind: 'tasks', assignee: 'builder' }, 1)
      assert.deepEqual(fresh.flatMap(page => page.tasks.map(item => item.title)).sort(), ['Arrived between pages', 'First', 'Second'])
    })
  })

  it('refuses what the full board read refused, with the same codes', async () => {
    await withWorkspaces(async workspace => {
      const refused = (query, code) => assert.throws(() => readWork(workspace, query), { code }, JSON.stringify(query))
      refused({ kind: 'tasks', assignee: '' }, 'INVALID_ARGUMENT')
      refused({ kind: 'tasks', assignee: 'missing-actor' }, 'UNKNOWN_ACTOR')
      refused({ kind: 'todos' }, 'ACTOR_REQUIRED')
      refused({ kind: 'tasks', assignee: 'builder', state: 'upnext' }, 'INVALID_ARGUMENT')
      refused({ kind: 'tasks', assignee: 'builder', outcome: 'done' }, 'INVALID_ARGUMENT')
      for (const vein of ['Edge caching', `vein-${'0'.repeat(24)}`, 'constructor']) refused({ kind: 'tasks', assignee: 'builder', vein }, 'NOT_FOUND')
      for (const limit of ['0', '1001', 'many', '-1']) refused({ kind: 'tasks', assignee: 'builder', limit }, 'INVALID_ARGUMENT')
      refused({ kind: 'todos', assignee: 'builder', state: 'open' }, 'INVALID_ARGUMENT')
      refused({ kind: 'veins', assignee: 'builder' }, 'INVALID_ARGUMENT')
    })
  })
})
