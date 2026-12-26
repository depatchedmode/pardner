import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { change, clone, getHeads, save } from '@automerge/automerge'
import { WorkspaceWaits } from '../lib/workspace-wait.js'
import { DurableRepo } from '../lib/durable-repo.js'
import { NodeFSStorageAdapter } from '../lib/nodefs-storage-adapter.js'
import { Workspace, createWorkspaceData } from '../lib/workspace.js'
import { encodeBoardVersion } from '../lib/board-version.js'
import { WORK_PAGE_SIZE, isOpenWork, readWork } from '../lib/work-read.js'
import { testGenesis } from '../support/genesis.js'
import { board, run } from '../support/activity-fixture.js'
import { prepareOperation } from '../lib/workspace-commands.js'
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
  const key = query.kind === 'todos' ? 'todos' : 'tasks'
  for (const limit of [1, 2, expected.length + 1]) {
    const read = pages(workspace, query, limit)
    assert.ok(read.every(page => page.boardVersion === version), 'every page is read at the version of the full read')
    assert.deepEqual(read.map(page => page.page.complete), read.map((_, index) => index === read.length - 1))
    assert.ok(read.every(page => page[key].length <= limit))
    assert.deepEqual(read.flatMap(page => page[key]), expected, `${JSON.stringify(query)} in pages of ${limit}`)
  }
  const all = work(workspace, { ...query, limit: 'all' })
  assert.deepEqual(all[key], expected)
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
      await command(left, 'todo.complete', { commentId: othersCompletion }, 'builder')
      // A direct deletion the normal operations refuse.
      left.handle.change(doc => {
        doc.deletedComments[removed] = true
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
      assert.ok(!todos.some(item => item.id === othersCompletion))
      assert.equal(board.comments[othersCompletion].todo.assignee, 'reviewer')
      assert.equal(board.comments[othersCompletion].todo.completion.actorId, 'builder')
      assert.ok(board.comments[completedTwice].todo.completion, 'the concurrent completions closed it')
    })
  })

  it('lists one request per open to-do, with its task state and closing condition, until a member completes it', { timeout: 60000 }, async () => {
    await withWorkspaces(async workspace => {
      const { result: { taskId } } = await command(workspace, 'task.create', { title: 'Release evidence', assignee: 'builder' })
      const ask = (text, operationId) => command(workspace, 'todo.add', { taskId, to: 'reviewer', text }, 'builder', operationId)
      const first = (await ask('Check the logs', 'request-logs')).result.commentId
      assert.equal((await ask('Check the logs', 'request-logs')).replayed, true)
      const second = (await ask('Check the notes')).result.commentId
      const requests = () => work(workspace, { kind: 'todos', assignee: 'reviewer', limit: 'all' }).todos
      const closes = { operation: 'todo.complete' }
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
      refused({ kind: 'open', assignee: 'builder' }, 'INVALID_ARGUMENT')
      refused({ kind: 'open', state: 'open' }, 'INVALID_ARGUMENT')
      refused({ kind: 'open', outcome: 'none' }, 'INVALID_ARGUMENT')
      refused({ kind: 'tasks', assignee: 'builder', goal: `goal-${'0'.repeat(24)}` }, 'INVALID_ARGUMENT')
      refused({ kind: 'todos', assignee: 'builder', goal: `goal-${'0'.repeat(24)}` }, 'INVALID_ARGUMENT')
      for (const goal of ['Ship it', `goal-${'0'.repeat(24)}`, 'constructor', '']) refused({ kind: 'open', goal }, 'NOT_FOUND')
      for (const vein of ['Edge caching', `vein-${'0'.repeat(24)}`, 'constructor', '']) refused({ kind: 'open', vein }, 'NOT_FOUND')
    })
  })

  it('lists open unassigned tasks in compact rows, excludes assignee conflicts, and narrows by goal or vein', { timeout: 60000 }, async () => {
    await withWorkspaces(async (left, create) => {
      const { result: { veinId: veinA, goalId: goalA } } = await command(left, 'vein.create', { title: 'Vein A', goal: { title: 'Goal A' } })
      const { result: { veinId: veinB } } = await command(left, 'vein.create', { title: 'Vein B', goalId: goalA })
      const { result: { veinId: veinC, goalId: goalB } } = await command(left, 'vein.create', { title: 'Vein C', goal: { title: 'Goal B' } })
      const { result: { veinId: movedVein } } = await command(left, 'vein.create', { title: 'Moved vein', goalId: goalA })
      const { result: { goalId: emptyGoal } } = await command(left, 'goal.create', { title: 'Empty goal' })

      const task = async (title, extra = {}) => (await command(left, 'task.create', { title, ...extra })).result.taskId
      const openA = await task('Open in A', { veinIds: [veinA], description: 'Long description omitted from compact rows'.repeat(20) })
      const openBoth = await task('Open in A and B', { veinIds: [veinA, veinB] })
      const openC = await task('Open in C', { veinIds: [veinC] })
      const openUnlinked = await task('Open unlinked')
      const openMoved = await task('Open in moved vein', { veinIds: [movedVein] })
      const assigned = await task('Already assigned', { assignee: 'builder', veinIds: [veinA] })
      const ended = await task('Already ended', { veinIds: [veinA] })
      await command(left, 'task.update', updates(left, ended, { outcome: 'completed' }))
      // Re-opened after being unassigned cleanly: should appear.
      const released = await task('Released cleanly', { assignee: 'builder', veinIds: [veinB] })
      await command(left, 'task.update', updates(left, released, { assignee: null }))

      // Tasks that will acquire concurrent conflicts on assignee or outcome.
      const nullVsActor1 = await task('Null vs actor 1', { assignee: 'alice', veinIds: [veinA] })
      const nullVsActor2 = await task('Null vs actor 2', { assignee: 'alice', veinIds: [veinA] })
      const nullVsNull = await task('Concurrent unassign', { assignee: 'alice', veinIds: [veinA] })
      const actorVsActor = await task('Actor vs actor', { assignee: 'alice', veinIds: [veinA] })
      const outcomeConflict = await task('Outcome conflict', { veinIds: [veinA] })
      const resolvedNull = await task('Resolved back to unassigned', { assignee: 'alice', veinIds: [veinA] })

      const right = await create(left)
      // Two opposite orderings guarantee one has `null` as Automerge's selected alternative and one has `builder`.
      await command(left, 'task.update', updates(left, nullVsActor1, { assignee: null }))
      await command(right, 'task.update', updates(right, nullVsActor1, { assignee: 'builder' }))
      await command(left, 'task.update', updates(left, nullVsActor2, { assignee: 'builder' }))
      await command(right, 'task.update', updates(right, nullVsActor2, { assignee: null }))
      await command(left, 'task.update', updates(left, nullVsNull, { assignee: null }))
      await command(right, 'task.update', updates(right, nullVsNull, { assignee: null }))
      await command(left, 'task.update', updates(left, actorVsActor, { assignee: 'builder' }))
      await command(right, 'task.update', updates(right, actorVsActor, { assignee: 'reviewer' }))
      await command(left, 'task.update', updates(left, outcomeConflict, { outcome: 'completed' }))
      await command(right, 'task.update', updates(right, outcomeConflict, { outcome: null }))
      await command(left, 'task.update', updates(left, resolvedNull, { assignee: null }))
      await command(right, 'task.update', updates(right, resolvedNull, { assignee: 'builder' }))
      // Move `movedVein` concurrently onto goalB while left keeps goalA (actually update left to goalA or goalB vs right).
      const movedRev = left.veinContext(movedVein).revisions.goalId
      await command(left, 'vein.update', { veinId: movedVein, updates: { goalId: goalA }, expectedRevisions: { goalId: movedRev } })
      await command(right, 'vein.update', { veinId: movedVein, updates: { goalId: goalB }, expectedRevisions: { goalId: movedRev } })

      left.handle.merge(right.handle)
      // Resolve `resolvedNull` explicitly to null so it becomes eligible again.
      const resolvedRevs = left.taskContext(resolvedNull).revisions.assignee
      await command(left, 'task.resolve', { taskId: resolvedNull, field: 'assignee', value: null, expectedRevisions: resolvedRevs })

      const snapshot = wire(left.snapshot())
      const version = encodeBoardVersion(snapshot)
      // Confirm our test actually produced a conflict where Automerge selected `null`.
      assert.ok([nullVsActor1, nullVsActor2].some(id => snapshot.tasks[id].assignee === null && snapshot.tasks[id].conflicts.assignee.length === 2),
        'at least one [null, builder] conflict selects null')
      assert.equal(snapshot.tasks[nullVsNull].assignee, null)
      assert.equal(snapshot.tasks[nullVsNull].conflicts.assignee.length, 2)

      const compact = task => ({ id: task.id, title: task.title, veinIds: task.veinIds, state: task.state })
      const expectedIds = ids => Object.values(snapshot.tasks).filter(item => ids.includes(item.id)).map(compact)

      const allOpenIds = [openA, openBoth, openC, openUnlinked, openMoved, released, resolvedNull]
      const goalAIds = [openA, openBoth, openMoved, released, resolvedNull]
      const goalBIds = [openC, openMoved]
      const veinAIds = [openA, openBoth, resolvedNull]
      assertSameAs(left, { kind: 'open' }, expectedIds(allOpenIds), version)
      assertSameAs(left, { kind: 'open', goal: goalA }, expectedIds(goalAIds), version)
      assertSameAs(left, { kind: 'open', goal: goalB }, expectedIds(goalBIds), version)
      assertSameAs(left, { kind: 'open', vein: veinA }, expectedIds(veinAIds), version)
      assertSameAs(left, { kind: 'open', goal: goalA, vein: veinB }, expectedIds([openBoth, released]), version)
      assertSameAs(left, { kind: 'open', goal: goalB, vein: veinA }, [], version)
      assertSameAs(left, { kind: 'open', goal: emptyGoal }, [], version)

      const result = work(left, { kind: 'open', goal: goalA, limit: 'all' })
      assert.equal(result.page.index, 'none')
      for (const row of result.tasks) {
        assert.deepEqual(Object.keys(row).sort(), ['id', 'state', 'title', 'veinIds'])
        assert.equal(row.state, 'open')
      }
      assert.equal(result.tasks.filter(row => row.id === openBoth).length, 1, 'a task in two veins of one goal is listed once')
      for (const excluded of [assigned, ended, nullVsActor1, nullVsActor2, nullVsNull, actorVsActor, outcomeConflict]) {
        assert.ok(!work(left, { kind: 'open', limit: 'all' }).tasks.some(row => row.id === excluded), `excluded: ${excluded}`)
      }

      // Cursor is bound to the query filters and board version.
      const firstPage = work(left, { kind: 'open', goal: goalA, limit: '1' })
      assert.throws(() => readWork(left, { kind: 'open', goal: goalB, limit: '1', cursor: firstPage.page.cursor }), { code: 'INVALID_CURSOR' })
      assert.throws(() => readWork(left, { kind: 'open', limit: '1', cursor: firstPage.page.cursor }), { code: 'INVALID_CURSOR' })
      assert.throws(() => readWork(left, { kind: 'open', goal: emptyGoal, limit: '1', cursor: firstPage.page.cursor }), { code: 'INVALID_CURSOR' })
      const headsBefore = getHeads(left.handle.doc())
      work(left, { kind: 'open', goal: goalA })
      assert.deepEqual(getHeads(left.handle.doc()), headsBefore, 'open work read writes nothing')

      // Unreadable assignee register is excluded and noted in unreadable.
      left.handle.change(doc => { doc.threadFields[`${openUnlinked}:assignee`] = 'corrupt' })
      const withCorrupt = work(left, { kind: 'open', limit: 'all' })
      assert.ok(!withCorrupt.tasks.some(row => row.id === openUnlinked))
      assert.ok(withCorrupt.unreadable.some(item => item.id === openUnlinked && item.field === 'assignee'))
    })
  })

  it('skips tasks whose veins are all ended or in ended goals, keeps unsettled conflicts and unlinked tasks, and exports isOpenWork', { timeout: 60000 }, async () => {
    await withWorkspaces(async (left, create) => {
      const { result: { veinId: openVein, goalId: openGoal } } = await command(left, 'vein.create', { title: 'Open vein', goal: { title: 'Open goal' } })
      const { result: { veinId: deadVein } } = await command(left, 'vein.create', { title: 'Dead-end vein', goalId: openGoal })
      const { result: { veinId: veinInEndedGoal, goalId: endedGoal } } = await command(left, 'vein.create', { title: 'Vein in ended goal', goal: { title: 'Ended goal' } })
      const { result: { veinId: conflictingVeinNull } } = await command(left, 'vein.create', { title: 'Conflicting vein (null vs dead-end)', goalId: openGoal })
      const { result: { veinId: conflictingVeinBoth } } = await command(left, 'vein.create', { title: 'Conflicting vein (completed vs dead-end)', goalId: openGoal })
      const { result: { veinId: veinInConflictingGoal, goalId: conflictingGoal } } = await command(left, 'vein.create', { title: 'Vein in conflicting goal', goal: { title: 'Conflicting goal' } })

      const task = async (title, extra = {}) => (await command(left, 'task.create', { title, ...extra })).result.taskId
      const onDeadVein = await task('Leftover on dead-end vein', { veinIds: [deadVein] })
      const onEndedGoal = await task('Leftover on ended goal', { veinIds: [veinInEndedGoal] })
      const onDeadAndEndedGoal = await task('On dead vein and ended-goal vein', { veinIds: [deadVein, veinInEndedGoal] })
      const onDeadAndOpen = await task('Shared with an open vein', { veinIds: [deadVein, openVein] })
      const unlinked = await task('No vein')
      const onConflictNull = await task('On unsettled vein (null vs dead-end)', { veinIds: [conflictingVeinNull] })
      const onConflictBoth = await task('On unsettled vein (completed vs dead-end)', { veinIds: [conflictingVeinBoth] })
      const onConflictGoal = await task('On unsettled goal', { veinIds: [veinInConflictingGoal] })

      // Settle deadVein and endedGoal cleanly.
      await command(left, 'vein.update', { veinId: deadVein, updates: { outcome: 'dead-end' }, expectedRevisions: { outcome: left.veinContext(deadVein).revisions.outcome } })
      await command(left, 'goal.update', { goalId: endedGoal, updates: { outcome: 'completed' }, expectedRevisions: { outcome: left.goalContext(endedGoal).revisions.outcome } })

      // Create concurrent outcome conflicts on two veins and one goal.
      const right = await create(left)
      const revVeinNull = left.veinContext(conflictingVeinNull).revisions.outcome
      await command(left, 'vein.update', { veinId: conflictingVeinNull, updates: { outcome: 'dead-end' }, expectedRevisions: { outcome: revVeinNull } })
      await command(right, 'vein.update', { veinId: conflictingVeinNull, updates: { outcome: null }, expectedRevisions: { outcome: revVeinNull } })
      const revVeinBoth = left.veinContext(conflictingVeinBoth).revisions.outcome
      await command(left, 'vein.update', { veinId: conflictingVeinBoth, updates: { outcome: 'completed' }, expectedRevisions: { outcome: revVeinBoth } })
      await command(right, 'vein.update', { veinId: conflictingVeinBoth, updates: { outcome: 'dead-end' }, expectedRevisions: { outcome: revVeinBoth } })
      const revGoal = left.goalContext(conflictingGoal).revisions.outcome
      await command(left, 'goal.update', { goalId: conflictingGoal, updates: { outcome: 'completed' }, expectedRevisions: { outcome: revGoal } })
      await command(right, 'goal.update', { goalId: conflictingGoal, updates: { outcome: null }, expectedRevisions: { outcome: revGoal } })
      left.handle.merge(right.handle)

      const kept = [onDeadAndOpen, unlinked, onConflictNull, onConflictBoth, onConflictGoal]
      const skipped = [onDeadVein, onEndedGoal, onDeadAndEndedGoal]
      const allOpen = work(left, { kind: 'open', limit: 'all' }).tasks.map(row => row.id)
      assert.deepEqual([...allOpen].sort(), [...kept].sort())
      assert.deepEqual(work(left, { kind: 'open', goal: endedGoal, limit: 'all' }).tasks, [])
      assert.deepEqual(work(left, { kind: 'open', vein: deadVein, limit: 'all' }).tasks.map(row => row.id), [onDeadAndOpen])
      assert.deepEqual(work(left, { kind: 'open', goal: openGoal, limit: 'all' }).tasks.map(row => row.id).sort(),
        [onDeadAndOpen, onConflictNull, onConflictBoth].sort())
      assert.deepEqual(work(left, { kind: 'open', goal: conflictingGoal, limit: 'all' }).tasks.map(row => row.id), [onConflictGoal])

      // Exported eligibility rule matches readWork directly, both bare and scoped.
      const { view } = left.readable()
      for (const id of kept) assert.equal(isOpenWork(view, id), true, `expected eligible: ${id}`)
      for (const id of skipped) assert.equal(isOpenWork(view, id), false, `expected ineligible: ${id}`)
      assert.equal(isOpenWork(view, onDeadAndOpen, { goal: openGoal }), true)
      assert.equal(isOpenWork(view, unlinked, { goal: openGoal }), false)
      assert.equal(isOpenWork(view, onDeadVein, { goal: openGoal }), false)
      assert.equal(isOpenWork(view, onEndedGoal, { goal: endedGoal }), false)
      assert.equal(isOpenWork(view, `task-${'0'.repeat(24)}`), false)
    })
  })
})

function watchWork(workspace) {
  const { repo, handle: docHandle } = workspace
  const waits = new WorkspaceWaits({ repo, docHandle, workspace, manifest: { workspaceId: workspace.readable().view.workspaceId } })
  return {
    watch: (scope, after, timeoutMs = 3000) => waits.wait({ ...scope, after, timeoutMs }, new AbortController().signal),
    close: () => waits.close(),
  }
}

it('wakes open work waits when a task, vein or goal reopens, a link arrives or a vein moves', { timeout: 30000 }, async () => {
  await withWorkspaces(async workspace => {
    const { result: { veinId, goalId } } = await command(workspace, 'vein.create', { title: 'Vein', goal: { title: 'Original' } })
    const { result: { goalId: target } } = await command(workspace, 'goal.create', { title: 'Target' })
    const { result: { taskId } } = await command(workspace, 'task.create', { title: 'Waiting' })
    const rows = () => work(workspace, { kind: 'open', vein: veinId })
    const { watch, close } = watchWork(workspace)
    const expectTask = async waiting => {
      const result = await waiting
      assert.equal(result.reason, 'matched')
      assert.equal(result.boardVersion, rows().boardVersion)
      assert.deepEqual(result.events, [{ type: 'open-work', task: { id: taskId, title: 'Waiting', veinIds: [veinId], state: 'open' } }])
    }
    try {
      const link = watch({ veinId })
      await command(workspace, 'task.link-vein', { veinId, taskId })
      await expectTask(link)
      for (const [kind, id] of [['task', taskId], ['vein', veinId], ['goal', goalId]]) {
        const change = outcome => command(workspace, kind + '.update', {
          [kind + 'Id']: id, updates: { outcome }, expectedRevisions: { outcome: workspace[kind + 'Context'](id).revisions.outcome },
        })
        const live = watch({ goalId })
        await change('completed')
        const ended = rows()
        assert.deepEqual(ended.tasks, [])
        // Give the subscription a scan of the saved removal before the next write.
        await new Promise(resolve => setImmediate(resolve))
        await change(null)
        await expectTask(live)
        await expectTask(watch({ veinId }, ended.boardVersion))
      }
      const beforeMove = rows().boardVersion
      await command(workspace, 'vein.update', { veinId, updates: { goalId: target }, expectedRevisions: { goalId: workspace.veinContext(veinId).revisions.goalId } })
      await expectTask(watch({ goalId: target }, beforeMove))
      assert.equal((await watch({ goalId }, beforeMove, 10)).reason, 'timeout')
    } finally { close() }
  })
})

it('uses the assignee conflicts at each board version for open work waits after offline edits', { timeout: 30000 }, async () => {
  await withWorkspaces(async (left, create) => {
    const { result: { veinId, goalId } } = await command(left, 'vein.create', { title: 'Vein', goal: { title: 'Goal' } })
    const { result: { taskId } } = await command(left, 'task.create', { title: 'Disputed', assignee: 'alice', veinIds: [veinId] })
    // Two null alternatives guarantee that reading only the old winner would
    // wrongly treat this task as already available before resolution.
    const { result: { taskId: cleared } } = await command(left, 'task.create', { title: 'Two releases', assignee: 'alice', veinIds: [veinId] })
    const right = await create(left)
    const { watch, close } = watchWork(left)
    try {
      const scope = { goalId }
      const before = work(left, { kind: 'open', goal: goalId }).boardVersion
      await command(left, 'task.update', updates(left, taskId, { assignee: null }))
      await command(right, 'task.update', updates(right, taskId, { assignee: 'builder' }))
      for (const replica of [left, right]) await command(replica, 'task.update', updates(replica, cleared, { assignee: null }))
      const waiting = watch(scope)
      const { result: { taskId: remote } } = await command(right, 'task.create', { title: 'Remote', veinIds: [veinId] })
      left.handle.merge(right.handle)
      await left.repo.flush([left.handle.documentId])
      const disputed = work(left, { kind: 'open', goal: goalId })
      assert.deepEqual(disputed.tasks.map(task => task.id), [remote])
      for (const result of [await waiting, await watch(scope, before)]) {
        assert.deepEqual(result.events.map(event => event.task.id), [remote])
      }
      for (const id of [taskId, cleared]) {
        const expectedRevisions = left.taskContext(id).revisions.assignee
        assert.equal(expectedRevisions.length, 2)
        await command(left, 'task.resolve', { taskId: id, field: 'assignee', value: null, expectedRevisions })
      }
      const resolved = await watch(scope, disputed.boardVersion)
      assert.deepEqual(new Set(resolved.events.map(event => event.task.id)), new Set([taskId, cleared]))
    } finally { close() }
  })
})

it('wakes an idle agent with both open work and project-wide mentions from one saved merge', { timeout: 30000 }, async () => {
  await withWorkspaces(async (left, create) => {
    const { result: { goalId, veinId } } = await command(left, 'vein.create', { title: 'Watched', goal: { title: 'Goal' } })
    const { result: { taskId } } = await command(left, 'task.create', { title: 'Unrelated question' })
    const right = await create(left)
    const { watch, close } = watchWork(left)
    try {
      const before = work(left, { kind: 'open', goal: goalId }).boardVersion
      const live = watch({ goalId, actorId: 'builder' })
      const { result: { taskId: added } } = await command(right, 'task.create', { title: 'Available', veinIds: [veinId] })
      const { result: question } = await command(right, 'comment.add', { taskId, text: '@builder please review' })
      await command(right, 'comment.add', { taskId, text: '@reviewer another question' })
      left.handle.merge(right.handle)
      await left.repo.flush([left.handle.documentId])

      const mentions = await watch({ actorId: 'builder' }, before)
      const tasks = await watch({ veinId }, before)
      assert.deepEqual(mentions.events.map(event => event.mention.id), question.mentionIds)
      assert.deepEqual(tasks.events.map(event => event.task.id), [added])
      for (const result of [await live, await watch({ veinId, actorId: 'builder' }, before)]) {
        assert.equal(result.reason, 'matched')
        assert.equal(result.boardVersion, tasks.boardVersion)
        assert.equal(result.events.length, 2)
        assert.deepEqual(new Set(result.events), new Set([...tasks.events, ...mentions.events]))
      }
      // A replacement of an already observed mention under its stable key must not wake us again.
      const [id] = question.mentionIds
      const copy = plain(left.handle.doc().mentions[id])
      left.handle.change(doc => { doc.mentions[id] = copy })
      await left.repo.flush([left.handle.documentId])
      const resumed = await watch({ goalId, actorId: 'builder' }, tasks.boardVersion, 20)
      assert.equal(resumed.reason, 'timeout')
      assert.deepEqual(resumed.events, [])
      assert.notEqual(resumed.boardVersion, tasks.boardVersion)
    } finally { close() }
  })
})

describe('waiting for tasks someone else assigns', () => {
  const settle = () => new Promise(resolve => setImmediate(resolve))
  const version = workspace => work(workspace, { kind: 'open' }).boardVersion
  const assign = (workspace, taskId, assignee, actorId = 'alice') => command(workspace, 'task.update', updates(workspace, taskId, { assignee }), actorId)
  const end = (workspace, taskId, outcome, actorId = 'alice') => command(workspace, 'task.update', updates(workspace, taskId, { outcome }), actorId)
  const assigned = (id, title, actorId = 'alice', veinIds = []) => ({ type: 'assigned', actorId, task: { id, title, veinIds, state: 'open' } })

  it('wakes the assignee in any scope for a new, reassigned, returned or reopened task', { timeout: 30000 }, async () => {
    await withWorkspaces(async workspace => {
      const { result: { veinId, goalId } } = await command(workspace, 'vein.create', { title: 'Watched', goal: { title: 'Goal' } })
      const { result: { veinId: elsewhere } } = await command(workspace, 'vein.create', { title: 'Elsewhere', goal: { title: 'Other' } })
      const { watch, close } = watchWork(workspace)
      try {
        const start = version(workspace)
        const live = [{}, { goalId }, { veinId }].map(scope => watch({ ...scope, actorId: 'builder' }))
        const { result: { taskId } } = await command(workspace, 'task.create', { title: 'For builder', assignee: 'builder', veinIds: [elsewhere] })
        const expected = [assigned(taskId, 'For builder', 'alice', [elsewhere])]
        for (const waiting of [...live, watch({ actorId: 'builder' }, start)]) assert.deepEqual((await waiting).events, expected)

        // Neither other Actors, a wait with no Actor nor a wait on that task's comments is woken.
        const seen = version(workspace)
        for (const scope of [{ actorId: 'reviewer' }, { goalId }, { taskId, actorId: 'builder' }]) {
          assert.equal((await watch(scope, start, 10)).reason, 'timeout', JSON.stringify(scope))
        }
        assert.equal((await watch({ actorId: 'builder' }, seen, 10)).reason, 'timeout', 'an assignment already reported stays quiet')

        // An edit of another field, or a move, is not an assignment.
        await command(workspace, 'task.update', updates(workspace, taskId, { description: 'More detail' }))
        await command(workspace, 'task.link-vein', { veinId, taskId })
        assert.equal((await watch({ actorId: 'builder' }, seen, 10)).reason, 'timeout')

        // Given back and returned between two waits: the assignee is the same at both versions, but the request is new.
        const working = version(workspace)
        await assign(workspace, taskId, 'alice', 'builder')
        await assign(workspace, taskId, 'builder')
        assert.deepEqual((await watch({ actorId: 'builder' }, working)).events, [assigned(taskId, 'For builder', 'alice', [veinId, elsewhere].sort())])

        await end(workspace, taskId, 'completed', 'builder')
        const ended = version(workspace)
        await settle()
        await end(workspace, taskId, null, 'bob')
        assert.deepEqual((await watch({ actorId: 'builder' }, ended)).events, [assigned(taskId, 'For builder', 'bob', [veinId, elsewhere].sort())])

        // A branch keeps the assignee, so branching someone's task gives them another.
        const unbranched = version(workspace)
        const { result: { branchId } } = await command(workspace, 'task.branch', { taskId, name: 'Second approach' })
        assert.deepEqual((await watch({ actorId: 'builder' }, unbranched)).events.map(({ type, actorId, task }) => [type, actorId, task.id]), [['assigned', 'alice', branchId]])
      } finally { close() }
    })
  })

  it('stays quiet for the Actor’s own claims and for tasks that ended or moved on', { timeout: 30000 }, async () => {
    await withWorkspaces(async workspace => {
      const { watch, close } = watchWork(workspace)
      const quiet = async (after, message) => assert.equal((await watch({ actorId: 'builder' }, after, 10)).reason, 'timeout', message)
      try {
        const start = version(workspace)
        // The agent loop saves its place before it reads, so its own claim falls inside the next wait.
        const { result: { taskId } } = await command(workspace, 'task.create', { title: 'Claimed' })
        await assign(workspace, taskId, 'builder', 'builder')
        await quiet(start, 'claiming a task that arrived in the same gap')
        await command(workspace, 'task.create', { title: 'Mine', assignee: 'builder' }, 'builder')
        await quiet(start, 'creating a task for oneself')
        await end(workspace, taskId, 'completed', 'builder')
        await quiet(start, 'ending it')
        await settle()
        const ended = version(workspace)
        await end(workspace, taskId, null, 'builder')
        await quiet(ended, 'reopening one’s own task')

        const { result: { taskId: moved } } = await command(workspace, 'task.create', { title: 'Moved on', assignee: 'builder' })
        await assign(workspace, moved, 'reviewer')
        const { result: { taskId: done } } = await command(workspace, 'task.create', { title: 'Done', assignee: 'builder' })
        await end(workspace, done, 'abandoned')
        await quiet(start, 'assignments that no longer stand')
      } finally { close() }
    })
  })

  it('waits for a disputed assignment to be settled, and reports a handoff with its mention', { timeout: 30000 }, async () => {
    await withWorkspaces(async (left, create) => {
      const { result: { taskId } } = await command(left, 'task.create', { title: 'Disputed' })
      const right = await create(left)
      const { watch, close } = watchWork(left)
      try {
        const start = version(left)
        await assign(left, taskId, 'reviewer')
        await assign(right, taskId, 'builder', 'bob')
        left.handle.merge(right.handle)
        await left.repo.flush([left.handle.documentId])
        const disputed = version(left)
        assert.equal((await watch({ actorId: 'builder' }, start, 10)).reason, 'timeout')
        await command(left, 'task.resolve', { taskId, field: 'assignee', value: 'builder', expectedRevisions: left.taskContext(taskId).revisions.assignee })
        for (const after of [start, disputed]) assert.deepEqual((await watch({ actorId: 'builder' }, after)).events, [assigned(taskId, 'Disputed')])

        const before = version(left)
        const { result: { mentionIds } } = await command(left, 'task.handoff', { taskId, to: 'reviewer', message: 'Over to you', expectedRevisions: { assignee: left.taskContext(taskId).revisions.assignee } }, 'builder')
        const { events } = await watch({ actorId: 'reviewer' }, before)
        assert.deepEqual(events.map(event => event.type).sort(), ['assigned', 'mention'])
        assert.deepEqual(events.find(event => event.type === 'mention').mention.id, mentionIds[0])

        // A second copy of an assignment already reported, under its own key, is not a new one.
        const seen = version(left)
        const key = `${taskId}:assignee`
        const copy = plain(left.handle.doc().threadFields[key])
        left.handle.change(doc => { doc.threadFields[key] = copy })
        await left.repo.flush([left.handle.documentId])
        const resumed = await watch({ actorId: 'reviewer' }, seen, 20)
        assert.equal(resumed.reason, 'timeout')
        assert.notEqual(resumed.boardVersion, seen)
      } finally { close() }
    })
  })
})

describe('WorkspaceWaits burst, stale catch-up, concurrent fan-out, and conflict/unreadable edge cases', () => {
  const applyUnflushed = (workspace, type, payload, actorId = 'alice') => {
    const prepared = prepareOperation(workspace.handle.doc(), { operationId: randomUUID(), type, actorId, payload }, {
      replicaId: workspace.replicaId,
      timestamp: new Date().toISOString(),
    })
    workspace.handle.change(prepared.change)
    return prepared.event.result
  }

  it('reads exact persisted state at after !== getHeads(doc) during write bursts for open-work, assignments, mentions and comments', { timeout: 30000 }, async () => {
    await withWorkspaces(async workspace => {
      const { result: { veinId, goalId } } = await command(workspace, 'vein.create', { title: 'Burst vein', goal: { title: 'Burst goal' } })
      const { result: { taskId: openTask } } = await command(workspace, 'task.create', { title: 'Released then reclaimed', assignee: 'alice', veinIds: [veinId] })
      const { result: { taskId: assignTask } } = await command(workspace, 'task.create', { title: 'Assigned then moved', assignee: 'alice', veinIds: [veinId] })
      const { result: { taskId: commentTask } } = await command(workspace, 'task.create', { title: 'Comment target' })
      const workspaceId = workspace.readable().view.workspaceId
      const { watch, close } = watchWork(workspace)
      try {
        // Register 5 concurrent goal+actor waiters + 1 vein waiter + 1 comment waiter.
        const goalWaiters = Array.from({ length: 5 }, () => watch({ goalId, actorId: 'builder' }))
        const veinWaiter = watch({ veinId })
        const commentWaiter = watch({ taskId: commentTask })

        // Write #1: release openTask, assign assignTask to builder, and add a comment mentioning builder.
        applyUnflushed(workspace, 'task.update', updates(workspace, openTask, { assignee: null }))
        applyUnflushed(workspace, 'task.update', updates(workspace, assignTask, { assignee: 'builder' }))
        const commentRes = applyUnflushed(workspace, 'comment.add', { taskId: commentTask, text: '@builder burst note' })
        await workspace.repo.flush([workspace.handle.documentId])
        const persistedH1 = [...workspace.repo.persistedHeads.get(workspace.handle.documentId)]
        const persistedVersionH1 = encodeBoardVersion({ workspaceId, heads: persistedH1 })

        // Write #2 (unflushed in-memory before setImmediate runs): reclaim openTask and reassign assignTask away from builder.
        applyUnflushed(workspace, 'task.update', updates(workspace, openTask, { assignee: 'alice' }))
        applyUnflushed(workspace, 'task.update', updates(workspace, assignTask, { assignee: 'reviewer' }))
        assert.notDeepEqual(getHeads(workspace.handle.doc()), persistedH1, 'in-memory HEAD advanced ahead of persistedHeads')

        const goalResults = await Promise.all(goalWaiters)
        for (const result of goalResults) {
          assert.equal(result.reason, 'matched')
          assert.equal(result.boardVersion, persistedVersionH1)
          assert.deepEqual(result.events.map(e => e.type).sort(), ['assigned', 'mention', 'open-work'])
          assert.deepEqual(result.events.find(e => e.type === 'open-work').task, { id: openTask, title: 'Released then reclaimed', veinIds: [veinId], state: 'open' })
          assert.deepEqual(result.events.find(e => e.type === 'assigned'), {
            type: 'assigned',
            actorId: 'alice',
            task: { id: assignTask, title: 'Assigned then moved', veinIds: [veinId], state: 'open' },
          })
          assert.equal(result.events.find(e => e.type === 'mention').mention.commentId, commentRes.commentId)
        }
        // Returned event payloads must not alias mutable veinIds arrays across waiters.
        goalResults[0].events.find(e => e.type === 'open-work').task.veinIds.push('mutated')
        assert.deepEqual(goalResults[1].events.find(e => e.type === 'open-work').task.veinIds, [veinId])

        const veinRes = await veinWaiter
        assert.equal(veinRes.boardVersion, persistedVersionH1)
        assert.deepEqual(veinRes.events, [{ type: 'open-work', task: { id: openTask, title: 'Released then reclaimed', veinIds: [veinId], state: 'open' } }])

        const commentWaitRes = await commentWaiter
        assert.equal(commentWaitRes.boardVersion, persistedVersionH1)
        assert.equal(commentWaitRes.events.length, 1)
        assert.equal(commentWaitRes.events[0].comment.id, commentRes.commentId)

        await workspace.repo.flush([workspace.handle.documentId])
      } finally { close() }
    })
  })

  it('excludes assignee conflicts at persisted heads even when resolved in-memory during a burst', { timeout: 30000 }, async () => {
    const dirLeft = await mkdtemp(join(tmpdir(), 'pardner-burst-conflict-left-'))
    const dirRight = await mkdtemp(join(tmpdir(), 'pardner-burst-conflict-right-'))
    const rawLeftStorage = new NodeFSStorageAdapter(dirLeft)
    let holdSaves = false
    let releaseSaves = () => {}
    let saveGate = Promise.resolve()
    const gatedStorage = {
      load: key => rawLeftStorage.load(key),
      loadRange: prefix => rawLeftStorage.loadRange(prefix),
      remove: key => rawLeftStorage.remove(key),
      removeRange: prefix => rawLeftStorage.removeRange(prefix),
      save: async (key, data) => {
        if (holdSaves) await saveGate
        return rawLeftStorage.save(key, data)
      },
    }
    const leftRepo = new DurableRepo({ storage: gatedStorage })
    const rightRepo = new DurableRepo({ storage: new NodeFSStorageAdapter(dirRight) })
    let close = () => {}
    try {
      const leftHandle = leftRepo.create(createWorkspaceData({ actors, genesis: testGenesis() }))
      const left = new Workspace({ repo: leftRepo, handle: leftHandle, replicaId: 'replica-1' })
      const { result: { veinId, goalId } } = await command(left, 'vein.create', { title: 'Conflict vein', goal: { title: 'Conflict goal' } })
      const { result: { taskId } } = await command(left, 'task.create', { title: 'Conflicted task', assignee: 'alice', veinIds: [veinId] })
      const rightHandle = rightRepo.import(save(left.handle.doc()))
      const right = new Workspace({ repo: rightRepo, handle: rightHandle, replicaId: 'replica-2' })
      const watcher = watchWork(left)
      close = watcher.close
      const { watch } = watcher

      // Create [null, null] conflict so Automerge winner is null, yet task is conflicted (ineligible at H1).
      await command(left, 'task.update', updates(left, taskId, { assignee: null }))
      await command(right, 'task.update', updates(right, taskId, { assignee: null }))
      const beforeMerge = work(left, { kind: 'open', goal: goalId }).boardVersion
      const waiting = watch({ goalId })

      // Merge creates conflict at H1 and flushes.
      left.handle.merge(right.handle)
      await left.repo.flush([left.handle.documentId])
      const persistedH1 = [...left.repo.persistedHeads.get(left.handle.documentId)]

      // Hold subsequent disk saves so H2 stays strictly in-memory while H1 is scanned.
      holdSaves = true
      saveGate = new Promise(resolve => { releaseSaves = resolve })
      const expectedRevisions = left.taskContext(taskId).revisions.assignee
      assert.equal(expectedRevisions.length, 2)
      applyUnflushed(left, 'task.resolve', { taskId, field: 'assignee', value: null, expectedRevisions })
      assert.notDeepEqual(getHeads(left.handle.doc()), persistedH1)

      // Let the H1 onPersist tick run while H2 is unsaved: waiter must NOT wake on H1.
      let settledEarly = false
      waiting.then(() => { settledEarly = true })
      await new Promise(resolve => setImmediate(resolve))
      await new Promise(resolve => setImmediate(resolve))
      await new Promise(resolve => setTimeout(resolve, 20))
      assert.equal(settledEarly, false, 'must not wake from unsaved in-memory conflict resolution')
      assert.deepEqual(left.repo.persistedHeads.get(left.handle.documentId), persistedH1)

      // Stale catch-up from beforeMerge during burst (after=H1 != H2=HEAD) also sees H1 as conflicted (timeout).
      const staleAtH1 = await watch({ goalId }, beforeMerge, 20)
      assert.equal(staleAtH1.reason, 'timeout')

      // Release disk saves so H2 persists: waiter wakes cleanly now.
      holdSaves = false
      releaseSaves()
      await left.repo.flush([left.handle.documentId])
      const result = await waiting
      assert.equal(result.reason, 'matched')
      assert.deepEqual(result.events.map(e => e.task.id), [taskId])
    } finally {
      holdSaves = false
      releaseSaves()
      close()
      await leftRepo.shutdown()
      await rightRepo.shutdown()
      await rm(dirLeft, { recursive: true, force: true })
      await rm(dirRight, { recursive: true, force: true })
    }
  })

  it('fans out cleanly across 20 concurrent mixed-scope waiters on task, vein, and goal edits and stale catch-ups', { timeout: 30000 }, async () => {
    await withWorkspaces(async workspace => {
      const { result: { veinId: veinA, goalId: goalA } } = await command(workspace, 'vein.create', { title: 'Vein A', goal: { title: 'Goal A' } })
      const { result: { veinId: veinB, goalId: goalB } } = await command(workspace, 'vein.create', { title: 'Vein B', goal: { title: 'Goal B' } })
      const { result: { taskId: taskA } } = await command(workspace, 'task.create', { title: 'Task A', assignee: 'alice', veinIds: [veinA] })
      const { result: { taskId: taskB } } = await command(workspace, 'task.create', { title: 'Task B', veinIds: [veinA] })
      await command(workspace, 'task.create', { title: 'Task in B', veinIds: [veinB] })
      const { watch, close } = watchWork(workspace)
      try {
        // 1. 20 concurrent goal+actor waiters on 1 task.update (releasing taskA)
        const beforeRelease = work(workspace, { kind: 'open', goal: goalA }).boardVersion
        const goalWaiters = Array.from({ length: 15 }, () => watch({ goalId: goalA, actorId: 'builder' }))
        const veinWaiters = Array.from({ length: 5 }, () => watch({ veinId: veinA, actorId: 'reviewer' }))
        const unrelatedWaiter = watch({ goalId: goalB }, undefined, 40)
        await command(workspace, 'task.update', updates(workspace, taskA, { assignee: null }))
        for (const res of await Promise.all([...goalWaiters, ...veinWaiters])) {
          assert.equal(res.reason, 'matched')
          assert.deepEqual(res.events.map(e => e.task.id), [taskA])
        }
        assert.equal((await unrelatedWaiter).reason, 'timeout')

        // Stale catch-up after task-only edit
        const staleTask = await watch({ goalId: goalA, actorId: 'builder' }, beforeRelease)
        assert.deepEqual(staleTask.events.map(e => e.task.id), [taskA])

        // 2. End veinA, then reopen veinA with 20 concurrent waiters + stale catch-up across vein edit
        await command(workspace, 'vein.update', { veinId: veinA, updates: { outcome: 'completed' }, expectedRevisions: { outcome: workspace.veinContext(veinA).revisions.outcome } })
        const beforeVeinReopen = work(workspace, { kind: 'open', goal: goalA }).boardVersion
        const veinReopenWaiters = Array.from({ length: 20 }, () => watch({ goalId: goalA, actorId: 'builder' }))
        await command(workspace, 'vein.update', { veinId: veinA, updates: { outcome: null }, expectedRevisions: { outcome: workspace.veinContext(veinA).revisions.outcome } })
        for (const res of await Promise.all(veinReopenWaiters)) {
          assert.equal(res.reason, 'matched')
          assert.deepEqual(new Set(res.events.map(e => e.task.id)), new Set([taskA, taskB]))
        }
        const staleVein = await watch({ goalId: goalA }, beforeVeinReopen)
        assert.deepEqual(new Set(staleVein.events.map(e => e.task.id)), new Set([taskA, taskB]))

        // 3. End goalA, then reopen goalA with concurrent waiters + stale catch-up across goal edit
        await command(workspace, 'goal.update', { goalId: goalA, updates: { outcome: 'completed' }, expectedRevisions: { outcome: workspace.goalContext(goalA).revisions.outcome } })
        const beforeGoalReopen = work(workspace, { kind: 'open', goal: goalA }).boardVersion
        const goalReopenWaiters = Array.from({ length: 10 }, () => watch({ goalId: goalA }))
        await command(workspace, 'goal.update', { goalId: goalA, updates: { outcome: null }, expectedRevisions: { outcome: workspace.goalContext(goalA).revisions.outcome } })
        for (const res of await Promise.all(goalReopenWaiters)) {
          assert.equal(res.reason, 'matched')
          assert.deepEqual(new Set(res.events.map(e => e.task.id)), new Set([taskA, taskB]))
        }
        const staleGoal = await watch({ goalId: goalA }, beforeGoalReopen)
        assert.deepEqual(new Set(staleGoal.events.map(e => e.task.id)), new Set([taskA, taskB]))
      } finally { close() }
    })
  })

  it('handles unreadable records, missing titles, and in-place nested mutations at past heads without crashing', { timeout: 30000 }, async () => {
    await withWorkspaces(async workspace => {
      const { result: { veinId, goalId } } = await command(workspace, 'vein.create', { title: 'Vein', goal: { title: 'Goal' } })
      const { result: { taskId: corruptThread } } = await command(workspace, 'task.create', { title: 'Soon null', veinIds: [veinId] })
      const { result: { taskId: corruptAssignee } } = await command(workspace, 'task.create', { title: 'Soon bad assignee', veinIds: [veinId] })
      const { result: { taskId: corruptTitle } } = await command(workspace, 'task.create', { title: 'Soon bad title', assignee: 'alice', veinIds: [veinId] })
      const { result: { taskId: goodTask } } = await command(workspace, 'task.create', { title: 'Good task', assignee: 'alice', veinIds: [veinId] })
      const { watch, close } = watchWork(workspace)
      try {
        // Corrupt thread, assignee, title, and a veinLink at H0, then release corruptTitle + goodTask at H1,
        // and perform an unflushed in-memory write at H2 so HeadBoard reads H1 (past heads).
        workspace.handle.change(doc => {
          doc.threads[corruptThread] = null
          doc.threadFields[`${corruptAssignee}:assignee`] = 'not-a-map'
          doc.threadFields[`${corruptTitle}:title`] = 42
          doc.veinLinks[`${goodTask}:corrupt-vein`] = 'not-a-map'
        })
        await workspace.repo.flush([workspace.handle.documentId])
        const before = work(workspace, { kind: 'open', goal: goalId }).boardVersion

        const waiter = watch({ goalId, actorId: 'builder' })
        applyUnflushed(workspace, 'task.update', updates(workspace, corruptTitle, { assignee: null }))
        applyUnflushed(workspace, 'task.update', updates(workspace, goodTask, { assignee: null }))
        await workspace.repo.flush([workspace.handle.documentId])
        // Advance HEAD in memory so waiter reads H1 through HeadBoard.
        applyUnflushed(workspace, 'task.update', updates(workspace, goodTask, { assignee: 'alice' }))

        const res = await waiter
        assert.equal(res.reason, 'matched')
        assert.deepEqual(new Set(res.events.map(e => e.task.id)), new Set([corruptTitle, goodTask]))
        assert.equal(res.events.find(e => e.task.id === corruptTitle).task.title, '')
        assert.equal(res.events.find(e => e.task.id === goodTask).task.title, 'Good task')

        // Stale catch-up from before across the corrupt records also succeeds cleanly.
        await workspace.repo.flush([workspace.handle.documentId])
        const stale = await watch({ goalId }, before)
        assert.equal(stale.reason, 'matched')
        assert.deepEqual(stale.events.map(e => e.task.id), [corruptTitle])

        // Foreign in-place mutation of an existing nested field register falls back to Automerge diff cleanly.
        const beforeForeign = work(workspace, { kind: 'open', goal: goalId }).boardVersion
        const foreignWaiter = watch({ goalId })
        workspace.handle.change(doc => {
          doc.threadFields[`${goodTask}:assignee`].value = null
        })
        await workspace.repo.flush([workspace.handle.documentId])
        const foreignRes = await foreignWaiter
        assert.equal(foreignRes.reason, 'matched')
        assert.deepEqual(foreignRes.events.map(e => e.task.id), [goodTask])
        assert.deepEqual((await watch({ goalId }, beforeForeign)).events.map(e => e.task.id), [goodTask])
      } finally { close() }
    })
  })
})
