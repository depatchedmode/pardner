import { it } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { cli, startCliService } from '../support/cli-resources.js'
import { readActivity, readCollections, requestJson } from '../lib/sync-client.js'
import { encodeBoardVersion } from '../lib/board-version.js'
import { boardTasks, boardTodos } from '../support/work-oracle.js'
import { withWorkspaceServer } from '../support/workspace-test.js'

// An Actor's tasks and open to-dos through the public CLI and a real `pardner serve`, compared with filtering the
// full board read (`/automerge/doc`) at the same board version, as the CLI did before the scoped read.

async function withService(body) {
  const directory = await mkdtemp(join(tmpdir(), 'pardner-cli-work-'))
  const services = [await startCliService(directory)]
  const run = async (args, actor = 'alice') => {
    const output = await cli(directory, [...args, ...(actor ? ['--actor', actor] : [])])
    assert.equal(output.code, 0, output.stdout + output.stderr)
    return output.result
  }
  const fail = async (args, actor = 'alice') => {
    const output = await cli(directory, [...args, ...(actor ? ['--actor', actor] : [])])
    assert.equal(output.code, 1, output.stdout)
    return output.result.error
  }
  try {
    for (const [id, kind] of [['alice', 'human'], ['bob', 'human'], ['builder', 'agent'], ['reviewer', 'agent']]) {
      await run(['actors', 'register', id, '--handle', id, '--kind', kind])
    }
    const board = async () => {
      const { httpUrl, token } = JSON.parse(await readFile(join(directory, 'connection.json'), 'utf8'))
      return (await requestJson(httpUrl, '/automerge/doc', { token, closeConnection: true })).doc
    }
    const create = async (title, assignee, extra = []) => (await run(['task', 'create', '--title', title, '--assignee', assignee, ...extra])).result.taskId
    const restart = async () => {
      await services.pop().stop()
      services.push(await startCliService(directory))
    }
    await body({ directory, run, fail, board, create, restart })
  } finally {
    for (const service of services) await service.stop()
    await rm(directory, { recursive: true, force: true })
  }
}

/** Every page of one CLI read, following each page's cursor. */
async function pagesOf(run, args, limit, actor) {
  const read = []
  let cursor
  do {
    read.push(await run([...args, '--limit', String(limit), ...(cursor ? ['--cursor', cursor] : [])], actor))
    cursor = read.at(-1).page.cursor
  } while (cursor)
  return read
}

it('pages an Actor’s tasks and to-dos through the CLI to the same result as the full board', { timeout: 120000 }, async () => {
  await withService(async ({ run, board, create, restart }) => {
    const { result: { veinId } } = await run(['vein', 'create', '--title', 'Release', '--goal', 'Ship the release'])
    const tasks = []
    for (let index = 0; index < 5; index++) tasks.push(await create(`Builder task ${index}`, 'builder', index < 2 ? ['--vein', veinId] : []))
    await create('Alice’s task', 'alice')
    await run(['issue', 'link', tasks[1], 'example/work#7'])
    const ended = tasks[4]
    const review = ['todo', 'add', ended, '--to', 'reviewer', '--message', 'Check the evidence', '--operation-id', 'review-once']
    await run(review, 'builder')
    assert.equal((await run(review, 'builder')).replayed, true)
    for (const taskId of tasks.slice(0, 2)) await run(['todo', 'add', taskId, '--to', 'reviewer', '--message', 'Same words'], 'builder')
    const done = (await run(['todo', 'add', tasks[2], '--to', 'reviewer', '--message', 'Already done'], 'builder')).result.commentId
    await run(['todo', 'complete', done], 'reviewer')
    const { revisions } = await run(['show', ended])
    await run(['update', ended, '--outcome', 'completed', '--revisions', JSON.stringify({ outcome: revisions.outcome })])

    // A restarted standalone service holds no operation index until a read rebuilds it.
    await restart()
    const doc = await board()
    const version = encodeBoardVersion(doc)
    const reads = [
      [['tasks', '--assignee', 'builder'], 'tasks', boardTasks(doc, { assignee: 'builder' })],
      [['tasks', '--assignee', 'BUILDER', '--state', 'open'], 'tasks', boardTasks(doc, { assignee: 'builder', state: 'open' })],
      [['tasks', '--assignee', 'builder', '--vein', veinId], 'tasks', boardTasks(doc, { assignee: 'builder', vein: veinId })],
      [['tasks', '--assignee', 'builder', '--outcome', 'completed'], 'tasks', boardTasks(doc, { assignee: 'builder', outcome: 'completed' })],
      [['todos', '--assignee', 'reviewer'], 'todos', boardTodos(doc, 'reviewer')],
    ]
    for (const [args, kind, expected] of reads) {
      const read = await pagesOf(run, args, 2)
      assert.ok(read.every(page => page.boardVersion === version), `${args.join(' ')}: every page at the full read's version`)
      assert.deepEqual(read.flatMap(page => page[kind]), expected, args.join(' '))
      const all = await run([...args, '--all'])
      assert.deepEqual(all[kind], expected, `${args.join(' ')} --all`)
      assert.deepEqual([all.page.complete, all.page.cursor], [true, null])
    }
    const listed = await run(['tasks', '--assignee', 'builder'])
    assert.deepEqual(listed.tasks, boardTasks(doc, { assignee: 'builder' }))
    assert.equal(listed.status.savedLocally, true)
    assert.equal(listed.page.limit, 100)
    assert.equal(listed.page.index, 'current')
    assert.deepEqual(listed.tasks.find(task => task.id === tasks[1]).issues.map(issue => issue.number), [7])
    const { todos } = await run(['todos'], 'reviewer')
    assert.deepEqual(todos, boardTodos(doc, 'reviewer'), 'todos defaults to the selected Actor')
    assert.equal(todos.filter(todo => todo.content === 'Check the evidence').length, 1, 'a retried to-do is listed once')
    assert.equal(todos.find(todo => todo.content === 'Check the evidence').title, 'Builder task 4')
    assert.equal(todos.filter(todo => todo.content === 'Same words').length, 2, 'distinct requests stay separate')
    assert.ok(!todos.some(todo => todo.id === done))
  })
})

it('lists each open request on one task by its to-do ID until a member completes it', { timeout: 60000 }, async () => {
  await withService(async ({ run, create }) => {
    const taskId = await create('Release evidence', 'builder')
    const ask = ['todo', 'add', taskId, '--to', 'reviewer', '--message', 'Check the logs', '--operation-id', 'request-logs']
    const first = (await run(ask, 'builder')).result.commentId
    assert.equal((await run(ask, 'builder')).replayed, true)
    const second = (await run(['todo', 'add', taskId, '--to', 'reviewer', '--message', 'Check the notes'], 'builder')).result.commentId
    const { revisions } = await run(['show', taskId])
    await run(['update', taskId, '--outcome', 'completed', '--revisions', JSON.stringify({ outcome: revisions.outcome })])
    const closes = { operation: 'todo.complete' }
    const listed = async () => (await run(['todos'], 'reviewer')).todos.map(({ id, title, taskState, closes }) => ({ id, title, taskState, closes }))
    assert.deepEqual(await listed(), [first, second].map(id => ({ id, title: 'Release evidence', taskState: 'ended', closes })),
      'two requests on an ended task, the replayed one once')
    await run(['todo', 'complete', first], 'builder')
    assert.deepEqual((await listed()).map(request => request.id), [second], 'completing one leaves the other open')
  })
})

it('tells the caller to read again when the board changes between pages, so no change is skipped', { timeout: 60000 }, async () => {
  await withService(async ({ run, fail, create }) => {
    for (let index = 0; index < 3; index++) await create(`Task ${index}`, 'builder')
    const first = await run(['tasks', '--assignee', 'builder', '--limit', '1'])
    assert.equal(first.page.complete, false)
    const arrived = await create('Arrived between pages', 'builder')
    const refused = await fail(['tasks', '--assignee', 'builder', '--limit', '1', '--cursor', first.page.cursor])
    assert.equal(refused.code, 'BOARD_CHANGED')
    assert.equal(refused.details.boardVersion, (await run(['status'])).boardVersion)
    assert.ok((await run(['tasks', '--assignee', 'builder', '--all'])).tasks.some(task => task.id === arrived))
    const next = await run(['tasks', '--assignee', 'builder', '--limit', '1'])
    assert.equal((await fail(['tasks', '--assignee', 'alice', '--cursor', next.page.cursor])).code, 'INVALID_CURSOR')
    assert.equal((await fail(['tasks', '--assignee', 'builder', '--all', '--limit', '2'])).code, 'INVALID_ARGUMENT')
    assert.equal((await fail(['tasks', '--limit', '2'])).code, 'INVALID_ARGUMENT', 'paging is for an Actor’s tasks')
  })
})

it('reads an Actor’s work without marking anything seen or changing an assignment', { timeout: 60000 }, async () => {
  await withService(async ({ run, create }) => {
    const taskId = await create('Read without side effects', 'builder')
    await run(['todo', 'add', taskId, '--to', 'reviewer', '--message', 'Please look'], 'builder')
    const before = await run(['show', taskId], 'reviewer')
    assert.equal(before.unreadCount, 1)
    await run(['todos'], 'reviewer')
    await run(['tasks', '--assignee', 'builder'], 'reviewer')
    await run(['todos', '--assignee', 'reviewer', '--all'], 'builder')
    const after = await run(['show', taskId], 'reviewer')
    assert.equal(after.boardVersion, before.boardVersion, 'the reads wrote nothing')
    assert.equal(after.unreadCount, 1)
    assert.equal(after.task.assignee, 'builder')
  })
})

it('keeps the list errors and Actor rules of the full read', { timeout: 60000 }, async () => {
  await withService(async ({ directory, run, fail, create }) => {
    await create('Builder work', 'builder')
    assert.equal((await fail(['tasks', '--assignee', ''])).code, 'INVALID_ARGUMENT')
    assert.equal((await fail(['tasks', '--assignee', 'missing-actor'])).code, 'UNKNOWN_ACTOR')
    assert.equal((await fail(['tasks', '--assignee', 'builder', '--outcome', 'done'])).code, 'INVALID_ARGUMENT')
    assert.equal((await fail(['tasks', '--assignee', 'builder', '--limit', '0'])).code, 'INVALID_ARGUMENT')
    for (const reference of ['Edge caching', `vein-${'0'.repeat(24)}`, 'constructor']) {
      const error = await fail(['tasks', '--assignee', 'builder', '--vein', reference])
      assert.equal(error.code, 'NOT_FOUND')
      assert.ok(error.message.includes(reference) && error.message.includes('vein ID'), error.message)
    }
    assert.equal((await fail(['todos'], null)).code, 'ACTOR_REQUIRED')
    // Any Actor may read another Actor's work with its own credential, as it may read the full board.
    const file = join(directory, 'auditor.json')
    await run(['actors', 'register', 'auditor', '--handle', 'auditor', '--kind', 'agent', '--output-file', file])
    const read = await cli(directory, ['tasks', '--assignee', 'builder', '--token-file', file])
    assert.equal(read.code, 0, read.stdout)
    assert.deepEqual(read.result.tasks.map(task => task.title), ['Builder work'])
    const refused = await cli(directory, ['tasks', '--assignee', 'builder', '--token', 'not-a-credential'])
    assert.equal(refused.result.error.code, 'AUTH_REQUIRED')
  })
})

it('reads issue links without the operation index when it cannot be used, says so, and builds no board snapshot', { timeout: 60000 }, async () => {
  await withWorkspaceServer(async ({ directory, server, operation, create }) => {
    const taskId = await create({ assignee: 'builder' })
    await operation('task.link-issue', { taskId, repository: 'example/work', number: 9 })
    const store = server.store
    let snapshots = 0
    const snapshot = store.workspace.snapshot
    store.workspace.snapshot = (...args) => { snapshots++; return snapshot.apply(store.workspace, args) }
    const read = async () => {
      const output = await cli(join(directory, 'no-connection'), ['tasks', '--assignee', 'builder', '--all', '--server', `http://127.0.0.1:${server.httpPort}`, '--token', 'test-token'])
      assert.equal(output.code, 0, output.stdout + output.stderr)
      return output.result
    }
    const indexed = await read()
    assert.equal(indexed.page.index, 'current')
    assert.deepEqual(indexed.tasks.map(task => task.issues.map(issue => issue.number)), [[9]])
    assert.equal(snapshots, 0, 'the scoped read builds no board snapshot')
    assert.deepEqual(indexed.tasks, boardTasks(JSON.parse(JSON.stringify(store.getDoc())), { assignee: 'builder' }))
    assert.equal(snapshots, 1, 'the full read does')

    // The index fails: the read falls back to every operation, complete, and says so.
    const issueKeys = store.activityIndex.issueKeys
    store.activityIndex.issueKeys = () => { throw new Error('index unreadable') }
    try {
      const failed = await read()
      assert.equal(failed.page.index, 'fallback')
      assert.deepEqual(failed.tasks, indexed.tasks)
    } finally { store.activityIndex.issueKeys = issueKeys }

    // A stored operation filed under another operation's key: the index cannot narrow the read, so it is not used.
    store.boardChange(doc => {
      doc.operations['filed-elsewhere'] = { operationId: 'another-operation', requestId: 'another-operation', type: 'comment.add', actorId: 'alice',
        replicaId: 'raw-writer', timestamp: new Date().toISOString(), fingerprint: 'raw', payload: {}, recordIds: [], changes: [], result: {} }
    })
    await store.repo.flush([store.docHandle.documentId])
    const aliased = await read()
    assert.equal(aliased.page.index, 'fallback')
    assert.deepEqual(aliased.tasks, boardTasks(JSON.parse(JSON.stringify(store.getDoc())), { assignee: 'builder' }))
    assert.equal(snapshots, 2)
  })
})

it('lists open unassigned work compactly by goal or vein with paging and shrinks 100+ task responses', { timeout: 120000 }, async () => {
  await withService(async ({ run, fail, board, create }) => {
    const { result: { veinId: veinA, goalId } } = await run(['vein', 'create', '--title', 'Crew work', '--goal', 'Make Pardner useful to a crew'])
    const { result: { veinId: veinB } } = await run(['vein', 'create', '--title', 'Follow-up work', '--goal', goalId])
    const { result: { veinId: otherVein } } = await run(['vein', 'create', '--title', 'Other work', '--goal', 'Unrelated goal'])
    const description = 'Detailed task background, acceptance criteria, and reproduction notes for realistic payload sizing. '.repeat(8)

    const goalTaskIds = []
    for (let index = 0; index < 105; index++) {
      const vein = index < 60 ? veinA : veinB
      const { result: { taskId } } = await run(['task', 'create', '--title', `Open item ${index}`, '--description', description, '--vein', vein])
      goalTaskIds.push(taskId)
    }
    // Add assigned, ended, and other-goal tasks that must not appear in the goal's open unassigned list.
    await create('Assigned in goal', 'builder', ['--vein', veinA])
    const endedId = (await run(['task', 'create', '--title', 'Ended in goal', '--vein', veinA])).result.taskId
    const endedRevs = (await run(['show', endedId])).revisions
    await run(['update', endedId, '--outcome', 'completed', '--revisions', JSON.stringify({ outcome: endedRevs.outcome })])
    const otherId = (await run(['task', 'create', '--title', 'Open in other goal', '--vein', otherVein])).result.taskId

    // An agent knowing only the goal ID (no --actor, no vein ID) can read pages of open unassigned work.
    const page1 = await run(['open-work', '--goal', goalId], null)
    assert.equal(page1.tasks.length, 100)
    assert.equal(page1.page.limit, 100)
    assert.equal(page1.page.complete, false)
    assert.equal(page1.page.index, 'none')
    assert.ok(page1.page.cursor)
    const page2 = await run(['open-work', '--goal', goalId, '--cursor', page1.page.cursor], null)
    assert.equal(page2.tasks.length, 5)
    assert.equal(page2.page.complete, true)
    assert.equal(page2.page.cursor, null)
    assert.equal(page2.boardVersion, page1.boardVersion)

    const allGoal = await run(['open-work', '--goal', goalId, '--all'], null)
    assert.deepEqual(allGoal.tasks, [...page1.tasks, ...page2.tasks])
    assert.deepEqual(allGoal.tasks.map(row => row.id).sort(), [...goalTaskIds].sort())
    assert.ok(allGoal.tasks.every(row => Object.keys(row).sort().join(',') === 'id,state,title,veinIds' && row.state === 'open'))

    // Narrow to one vein, or read the whole board.
    const veinPages = await pagesOf(run, ['open-work', '--vein', veinB], 20, null)
    assert.equal(veinPages.length, 3)
    assert.equal(veinPages.flatMap(page => page.tasks).length, 45)
    const wholeBoard = await run(['open-work', '--all'], null)
    assert.equal(wholeBoard.tasks.length, 106)
    assert.ok(wholeBoard.tasks.some(row => row.id === otherId))

    // Existing `tasks --state open` keeps full task objects; compare serialized JSON sizes before vs after.
    const fullOpen = await run(['tasks', '--state', 'open'], null)
    const doc = await board()
    assert.equal(fullOpen.tasks.length, Object.values(doc.tasks).filter(task => task.state === 'open').length)
    assert.ok(fullOpen.tasks.some(task => task.description === description && task.revisions))
    const beforeBytes = Buffer.byteLength(JSON.stringify(fullOpen), 'utf8')
    const afterAllBytes = Buffer.byteLength(JSON.stringify(allGoal), 'utf8')
    const afterPageBytes = Buffer.byteLength(JSON.stringify(page1), 'utf8')
    assert.ok(beforeBytes > 100_000, `expected full tasks response > 100 KB, got ${beforeBytes}`)
    assert.ok(afterAllBytes < beforeBytes / 5, `expected compact response (${afterAllBytes}) to be < 20% of full (${beforeBytes})`)
    assert.ok(afterPageBytes < beforeBytes / 5, `expected compact page (${afterPageBytes}) to be < 20% of full (${beforeBytes})`)

    // Board change invalidates cursor; bad arguments and unknown references fail cleanly.
    await run(['task', 'create', '--title', 'Arrived later', '--vein', veinA])
    assert.equal((await fail(['open-work', '--goal', goalId, '--cursor', page1.page.cursor], null)).code, 'BOARD_CHANGED')
    assert.equal((await fail(['open-work', '--goal', `goal-${'0'.repeat(24)}`], null)).code, 'NOT_FOUND')
    assert.equal((await fail(['open-work', '--vein', `vein-${'0'.repeat(24)}`], null)).code, 'NOT_FOUND')
    for (const bad of [['--assignee', 'builder'], ['--state', 'open'], ['--outcome', 'none'], ['--reason', 'nope'], ['--title', 'nope']]) {
      const refused = await fail(['open-work', ...bad], null)
      assert.equal(refused.code, 'INVALID_ARGUMENT', bad.join(' '))
      assert.match(refused.message, /Unsupported option for open-work/)
    }
    assert.equal((await fail(['open-work', '--all', '--limit', '10'], null)).code, 'INVALID_ARGUMENT')
  })
})

it('reads open-work without building a board snapshot', { timeout: 60000 }, async () => {
  await withWorkspaceServer(async ({ directory, server, operation }) => {
    const { result: { veinId, goalId } } = await operation('vein.create', { title: 'Scoped', goal: { title: 'Goal' } })
    const { result: { taskId } } = await operation('task.create', { title: 'Compact task', veinIds: [veinId] })
    let snapshots = 0
    const snapshot = server.store.workspace.snapshot
    server.store.workspace.snapshot = (...args) => { snapshots++; return snapshot.apply(server.store.workspace, args) }
    const output = await cli(join(directory, 'no-connection'), ['open-work', '--goal', goalId, '--server', `http://127.0.0.1:${server.httpPort}`, '--token', 'test-token'])
    assert.equal(output.code, 0, output.stdout + output.stderr)
    assert.deepEqual(output.result.tasks, [{ id: taskId, title: 'Compact task', veinIds: [veinId], state: 'open' }])
    assert.equal(snapshots, 0, 'open-work builds no board snapshot')
  })
})

it('lists goals, veins, tasks, branches and Actors through the CLI without the board’s history', { timeout: 120000 }, async () => {
  await withService(async ({ directory, run, fail, board, create }) => {
    const { result: { veinId, goalId } } = await run(['vein', 'create', '--title', 'Release', '--goal', 'Ship the release'])
    const taskId = await create('In the vein', 'builder', ['--vein', veinId])
    await create('Elsewhere', 'alice')
    await run(['issue', 'link', taskId, 'example/work#7'])
    const branch = (await run(['branch', taskId, 'Try it'])).result.taskId
    const doc = await board()
    const boardVersion = encodeBoardVersion(doc)
    assert.deepEqual(await run(['goals']), { success: true, goals: Object.values(doc.goals), boardVersion })
    assert.deepEqual(await run(['veins', '--goal', goalId]), { success: true, veins: Object.values(doc.veins), boardVersion })
    assert.deepEqual(await run(['actors', 'list']), { success: true, actors: Object.values(doc.actors), boardVersion })
    assert.deepEqual(await run(['branches', taskId]), { success: true, branches: [doc.tasks[branch]], boardVersion })
    assert.deepEqual((await run(['tasks'])).tasks, Object.values(doc.tasks))
    assert.deepEqual((await run(['tasks', '--vein', veinId])).tasks, [doc.tasks[taskId]])
    assert.equal((await fail(['veins', '--goal', 'goal-000000000000000000000000'])).code, 'NOT_FOUND')

    const { httpUrl, token } = JSON.parse(await readFile(join(directory, 'connection.json'), 'utf8'))
    const read = names => requestJson(httpUrl, `/automerge/doc?collections=${names}`, { token, closeConnection: true })
    assert.deepEqual(Object.keys((await read('goals,actors')).doc).sort(), ['actors', 'goals', 'heads', 'name', 'schemaVersion', 'unreadable', 'workspaceId'])
    for (const names of ['', 'operations', 'goals,constructor']) await assert.rejects(read(names), { code: 'INVALID_ARGUMENT' })
  })
})

it('reads the whole board from a client too old to serve named collections, and passes on any other refusal', async () => {
  const asked = []
  const older = async path => {
    asked.push(path)
    if (path.includes('?')) throw Object.assign(new Error('Unsupported query parameter'), { code: 'FORBIDDEN' })
    return { doc: { goals: {} } }
  }
  assert.deepEqual(await readCollections(older, 'goals'), { goals: {} })
  assert.deepEqual(asked, ['/automerge/doc?collections=goals', '/automerge/doc'])
  assert.deepEqual(await readActivity(older, { task: 'task-one', performer: null }), { goals: {} })
  assert.deepEqual(asked.slice(2), ['/automerge/doc?activity=entries&task=task-one', '/automerge/doc'])
  await assert.rejects(readCollections(async () => { throw Object.assign(new Error('Removed'), { code: 'REVOKED' }) }, 'goals'), { code: 'REVOKED' })
})
