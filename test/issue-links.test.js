import { it } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import * as A from '@automerge/automerge'
import { ActivityIndex } from '../lib/activity-index.js'
import { DurableRepo } from '../lib/durable-repo.js'
import { NodeFSStorageAdapter } from '../lib/nodefs-storage-adapter.js'
import { machineActor } from '../lib/change-signatures.js'
import { operationFingerprint, storedOperationId } from '../lib/operation-identity.js'
import { Workspace, createWorkspaceData } from '../lib/workspace.js'
import { prepareOperation } from '../lib/workspace-commands.js'
import { issueLinkIndex, plain } from '../lib/workspace-schema.js'
import { storageValue } from '../lib/workspace-values.js'
import { testGenesis } from '../support/genesis.js'
import { hubRuntime } from '../support/machines.js'
import { eventually, execute, withHub } from '../support/signed-hub.js'
import { withWorkspaceServer } from '../support/workspace-test.js'

const actors = [{ id: 'alice', handle: 'alice', kind: 'human' }, { id: 'bob', handle: 'bob', kind: 'human' }]
const issue = { repository: 'depatchedmode/pardner', number: 77 }

it('links existing GitHub issues to tasks without contacting or changing GitHub', () => withWorkspaceServer(async ({ api, operation, create, context, update }) => {
  const realFetch = globalThis.fetch
  const outbound = []
  globalThis.fetch = (url, options) => {
    if (!String(url).startsWith('http://127.0.0.1:')) outbound.push(String(url))
    return realFetch(url, options)
  }
  try {
    const first = await create({ title: 'Wire the control pane' })
    const second = await create({ title: 'Document the control pane' })
    assert.equal((await operation('task.link-issue', { taskId: first, repository: 'DepatchedMode/Pardner', number: 77 })).success, true)
    await operation('task.link-issue', { taskId: second, ...issue })
    await operation('task.link-issue', { taskId: first, repository: 'depatchedmode/pardner', number: 79 })
    const { issues } = await context(first)
    assert.deepEqual(issues.map(link => [link.repository, link.number, link.url]), [
      ['depatchedmode/pardner', 77, 'https://github.com/depatchedmode/pardner/issues/77'],
      ['depatchedmode/pardner', 79, 'https://github.com/depatchedmode/pardner/issues/79'],
    ])
    assert.deepEqual((await api('/automerge/doc')).doc.tasks[second].issues.map(link => link.number), [77], 'one issue can link to several tasks')
    // Finishing the task neither closes nor mirrors the issue.
    await update(first, { outcome: 'completed' })
    assert.equal((await context(first)).issues.length, 2)
    for (const invalid of [{ repository: 'not a repo', number: 1 }, { repository: 'a/b', number: 0 }, { repository: 'a/b', number: 1.5 }, { repository: 'a/..', number: 1 }]) {
      assert.equal((await operation('task.link-issue', { taskId: first, ...invalid })).code, 'INVALID_ARGUMENT', JSON.stringify(invalid))
    }
    assert.equal((await operation('task.unlink-issue', { taskId: first, ...issue })).code, 'REVISION_REQUIRED')
    const [linked] = (await context(first)).issues
    await operation('task.unlink-issue', { taskId: first, ...issue, expectedRevisions: linked.revisions })
    assert.deepEqual((await context(first)).issues.map(link => link.number), [79])
    assert.equal((await operation('task.unlink-issue', { taskId: first, ...issue, expectedRevisions: linked.revisions })).code, 'NOT_FOUND')
    assert.deepEqual(outbound, [])
  } finally { globalThis.fetch = realFetch }
}))

it('keeps a concurrent issue link that an unlink on another replica did not observe', async () => {
  const resources = []
  const open = async source => {
    const directory = await mkdtemp(join(tmpdir(), 'pardner-issues-'))
    const repo = new DurableRepo({ storage: new NodeFSStorageAdapter(directory) })
    resources.push({ directory, repo })
    const handle = source ? repo.import(A.save(source.handle.doc())) : repo.create(createWorkspaceData({ actors, genesis: testGenesis() }))
    return new Workspace({ repo, handle, replicaId: `replica-${resources.length}` })
  }
  const run = (workspace, type, payload, actorId = 'alice') => workspace.execute({ operationId: randomUUID(), type, actorId, payload })
  try {
    const laptop = await open()
    const taskId = (await run(laptop, 'task.create', { title: 'Shared work' })).result.taskId
    await run(laptop, 'task.link-issue', { taskId, ...issue })
    const phone = await open(laptop)
    const observed = laptop.taskContext(taskId).issues[0].revisions
    await run(laptop, 'task.unlink-issue', { taskId, ...issue, expectedRevisions: observed })
    await run(phone, 'task.link-issue', { taskId, ...issue }, 'bob')
    laptop.handle.merge(phone.handle)
    phone.handle.merge(laptop.handle)
    for (const workspace of [laptop, phone]) {
      const links = workspace.taskContext(taskId).issues
      assert.equal(links.length, 1, 'the unobserved link survives the unlink')
      assert.equal(links[0].revisions.length, 1)
      assert.equal(links[0].revisions.includes(observed[0]), false)
    }
  } finally {
    for (const { repo, directory } of resources) { await repo.shutdown(); await rm(directory, { recursive: true, force: true }) }
  }
})

// ---- What a link and an unlink read of the board ----

const origin = { replicaId: 'replica-test', timestamp: '2026-12-25T09:00:00.000Z' }
const revisionsOf = (doc, taskId, { repository, number } = issue) => issueLinkIndex(doc)[taskId]?.find(link => link.repository === repository && link.number === number)?.revisions ?? []

/** One replica of a board with one task, as Automerge holds it: `run` is one operation as the write path makes it. */
function replica(doc) {
  return { doc, run(type, payload, actorId = 'alice') {
    const { event, change } = prepareOperation(this.doc, { operationId: randomUUID(), type, actorId, payload }, origin)
    this.doc = A.change(this.doc, change)
    return event
  } }
}
function boardWithTask() {
  const board = replica(A.from(createWorkspaceData({ actors, genesis: testGenesis() })))
  const { taskId } = board.run('task.create', { title: 'Shared work' }).result
  return { board, taskId }
}

it('merges concurrent links, unlinks and relinks from two replicas, each unlink retiring only what it saw', () => {
  const { board: laptop, taskId } = boardWithTask()
  const link = { taskId, ...issue }
  const first = laptop.run('task.link-issue', link).operationId
  const phone = replica(A.clone(laptop.doc))
  // Both unlink the same link; the phone links again, and the laptop links twice more.
  laptop.run('task.unlink-issue', { ...link, expectedRevisions: [first] })
  phone.run('task.unlink-issue', { ...link, expectedRevisions: [first] }, 'bob')
  const kept = [phone.run('task.link-issue', link, 'bob'), laptop.run('task.link-issue', link), laptop.run('task.link-issue', link)].map(event => event.operationId).sort()
  laptop.doc = A.merge(laptop.doc, phone.doc)
  phone.doc = A.merge(phone.doc, laptop.doc)
  for (const each of [laptop, phone]) assert.deepEqual(revisionsOf(each.doc, taskId), kept, 'every link made after the unlinks stays')
  // An unlink that names only some of the links is refused with all of them, and changes nothing.
  assert.throws(() => laptop.run('task.unlink-issue', { ...link, expectedRevisions: kept.slice(1) }),
    error => error.code === 'STALE_UPDATE' && assert.deepEqual(error.details.current, kept) === undefined)
  // While the laptop unlinks all three, the phone links once more: that one is all that remains.
  laptop.run('task.unlink-issue', { ...link, expectedRevisions: kept })
  assert.deepEqual(revisionsOf(laptop.doc, taskId), [])
  const last = phone.run('task.link-issue', link, 'bob').operationId
  laptop.doc = A.merge(laptop.doc, phone.doc)
  assert.deepEqual(revisionsOf(laptop.doc, taskId), [last])
  laptop.run('task.unlink-issue', { ...link, expectedRevisions: [last] })
  assert.throws(() => laptop.run('task.unlink-issue', { ...link, expectedRevisions: [last] }), { code: 'NOT_FOUND' })
})

it('links without reading an operation, and stores what it always stored', () => {
  const { board, taskId } = boardWithTask()
  for (let number = 1; number <= 3; number++) board.run('task.link-issue', { taskId, ...issue, number })
  // Its object ID, a symbol, says that it is a map; every key it holds is an operation.
  const read = trap => { throw new Error(`an issue link read the board's operations (${trap})`) }
  const untouchable = new Proxy(board.doc.operations, { ownKeys: () => read('keys'), has: () => read('has'), getOwnPropertyDescriptor: () => read('own'),
    get: (operations, key) => (typeof key === 'symbol' ? operations[key] : read(key)) })
  const doc = { ...board.doc, operations: untouchable }
  const request = { operationId: 'link-again', type: 'task.link-issue', actorId: 'alice', payload: { taskId, repository: 'DepatchedMode/Pardner', number: 77 } }
  const { event, change, replayed } = prepareOperation(doc, request, origin)
  assert.equal(replayed, false)
  assert.throws(() => prepareOperation(doc, { ...request, type: 'task.unlink-issue' }, origin), /read the board's operations/, 'the check sees a reader')
  const fingerprint = operationFingerprint({ type: request.type, actorId: 'alice', payload: request.payload })
  const operationId = storedOperationId('link-again', fingerprint)
  assert.deepEqual(event, { operationId, requestId: 'link-again', type: 'task.link-issue', actorId: 'alice', ...origin, fingerprint, payload: request.payload,
    taskId, recordIds: [taskId], changes: [], result: { taskId, ...issue } })
  // The change writes its own operation and request, and nothing else.
  const before = plain(board.doc), after = plain(A.change(board.doc, change))
  before.operations[operationId] = event
  before.operationRequests['link-again'] = operationId
  assert.deepEqual(after, before)
})

it('links while a stored operation is malformed; an unlink that must read it is refused as before', () => {
  for (const malformed of [null, 7, true, 'text', ['list'], {}, { type: 'task.link-issue', result: null }, { operationId: 7, type: 'task.link-issue', result: { number: 'x' } }]) {
    const { board, taskId } = boardWithTask()
    board.doc = A.change(board.doc, draft => { draft.operations.broken = storageValue(malformed) })
    const { operationId } = board.run('task.link-issue', { taskId, ...issue })
    assert.equal(plain(board.doc).operations[operationId].type, 'task.link-issue', JSON.stringify(malformed))
    const unlink = () => board.run('task.unlink-issue', { taskId, ...issue, expectedRevisions: [operationId] })
    if (malformed === null) assert.throws(unlink, TypeError)
    else { unlink(); assert.deepEqual(revisionsOf(board.doc, taskId), []) }
  }
})

it('refuses to link while the board’s operations are not a map, and never acknowledges a link it did not store', async () => {
  for (const operations of [undefined, null, 7, 'text', ['list']]) {
    const { board, taskId } = boardWithTask()
    let doc = A.change(board.doc, draft => { if (operations === undefined) delete draft.operations; else draft.operations = storageValue(operations) })
    const workspace = new Workspace({ repo: { flush: async () => {} }, handle: { doc: () => doc, documentId: 'board' }, replicaId: 'replica-test', change: fn => { doc = A.change(doc, fn) } })
    await assert.rejects(workspace.execute({ operationId: 'link', type: 'task.link-issue', actorId: 'alice', payload: { taskId, ...issue } }),
      error => error.code === 'UNREADABLE' && /the board’s operations is/.test(error.message), String(operations))
  }
})

/** The links an unlink on `runtime` would find, which must be those a read of every operation finds; whether the index gave them. */
function unlinkReads(runtime, message) {
  const doc = runtime.docHandle.doc(), keys = runtime.issueLinkKeys()
  assert.deepEqual(plain(issueLinkIndex(doc, keys ?? undefined)), plain(issueLinkIndex(doc)), message)
  return keys !== null
}

function random(seed) {
  let state = seed >>> 0
  return () => { state = (Math.imul(state, 1664525) + 1013904223) >>> 0; return state / 2 ** 32 }
}

it('finds the links a read of every operation finds, over random histories of two machines', { timeout: 120_000 }, async () => {
  await withHub(async ({ project, server }) => {
    const hub = server.store, rand = random(7), pick = list => list[Math.floor(rand() * list.length)]
    const read = { index: 0, every: 0 }
    const check = message => { read[unlinkReads(hub, message) ? 'index' : 'every']++ }
    const tasks = []
    for (let i = 0; i < 3; i++) tasks.push((await execute(hub, `Task ${i}`)).result.taskId)
    check('before the index is built')
    assert.deepEqual(read, { index: 0, every: 1 })
    hub.getDoc({ paged: true })
    // Another machine's copy, which works apart and is merged in now and then.
    let away = A.clone(hub.docHandle.doc(), { actor: machineActor(project.keys[1]) })
    const request = doc => {
      const taskId = pick(tasks), links = issueLinkIndex(doc)[taskId] ?? [], roll = rand()
      if (links.length && roll < 0.4) { const { repository, number, revisions } = pick(links); return { type: 'task.unlink-issue', payload: { taskId, repository, number, expectedRevisions: revisions } } }
      if (roll < 0.8) return { type: 'task.link-issue', payload: { taskId, ...issue, number: 1 + Math.floor(rand() * 2) } }
      return { type: 'comment.add', payload: { taskId, text: 'In between' } }
    }
    const retired = []
    for (let step = 0; step < 100; step++) {
      const next = { operationId: `step-${step}`, actorId: 'alice', ...request(hub.docHandle.doc()) }
      const receipt = await hub.execute(next)
      if (next.type === 'task.unlink-issue') {
        retired.push(receipt.operationId)
        assert.deepEqual(revisionsOf(hub.docHandle.doc(), next.payload.taskId, next.payload), [], 'the unlink retired every link there was')
      }
      // One request in five is also made by the other machine: a retry both keep, at one key.
      const other = rand() < 0.2 ? next : { operationId: `away-${step}`, actorId: 'alice', ...request(away) }
      try { away = A.change(away, prepareOperation(away, other, { ...origin, replicaId: 'replica-away' }).change) } catch (error) { if (!error.code) throw error }
      check(`step ${step}`)
      if (rand() < 0.15) {
        hub.docHandle.update(doc => A.merge(doc, A.clone(away)))
        away = A.merge(away, A.clone(hub.docHandle.doc()))
        check(`merged at step ${step}`)
      }
      if (rand() < 0.1) { hub.getDoc({ paged: true }); check(`index read at step ${step}`) }
    }
    assert.ok(read.index > 100 && retired.length > 15, JSON.stringify({ ...read, retired: retired.length }))
  })
})

it('reads every operation when the index is missing, damaged or of another board, or an operation needs the general reader', { timeout: 120_000 }, async () => {
  await withHub(async ({ root, project, server }) => {
    const directory = join(root, 'reopened')
    let runtime = hubRuntime(directory, { actors, project })
    await runtime.init()
    try {
      const { taskId } = (await execute(runtime, 'Reopened')).result
      const link = number => runtime.execute({ operationId: randomUUID(), actorId: 'alice', type: 'task.link-issue', payload: { taskId, ...issue, number } })
      const [kept] = [await link(1), await link(1), await link(2)]
      const index = () => runtime.indexOperationKeys(runtime.workspace.readable().view)
      const build = () => { index(); assert.equal(unlinkReads(runtime, 'rebuilt'), true, 'the index serves again') }
      const falls = message => assert.equal(unlinkReads(runtime, message), false, message)
      const { db } = runtime.activityIndex
      build()
      for (const [message, damage] of [
        ['a link’s row is gone', () => db.prepare('DELETE FROM operation_keys WHERE key = ?').run(kept.operationId)],
        ['a link’s row names a key the board does not hold', () => db.prepare('UPDATE operation_keys SET key = ? WHERE key = ?').run('elsewhere', kept.operationId)],
        ['its heads are not a list', () => db.prepare("UPDATE metadata SET value = '[' WHERE key = 'operation-heads'").run()],
        ['its heads are of a board this one never held', () => db.prepare("UPDATE metadata SET value = ? WHERE key = 'operation-heads'").run(JSON.stringify(['a'.repeat(64)]))],
        ['its list of unreadable operations is damaged', () => db.prepare("INSERT INTO operation_unreadable VALUES ('x', '{}')").run()],
        ['it was never built', () => db.exec("DELETE FROM operation_keys; DELETE FROM metadata WHERE key LIKE 'operation-%'")],
      ]) {
        damage()
        falls(message)
        db.exec("DELETE FROM metadata WHERE key LIKE 'operation-%'")
        build()
      }
      // A read that fails is reported, and the unlink goes on without the index.
      const { issueKeys } = runtime.activityIndex
      runtime.activityIndex.issueKeys = () => { throw new Error('injected index failure') }
      try { falls('it cannot be read') } finally { runtime.activityIndex.issueKeys = issueKeys }
      // Operations as no Pardner writes them, first behind the index and then in it.
      const linked = plain(runtime.docHandle.doc()).operations[kept.operationId]
      for (const [message, value] of [['a list', ['x']], ['kept under another key', linked], ['a type that is not text', { ...linked, operationId: 'odd', type: 7 }]]) {
        runtime.boardChange(doc => { doc.operations.odd = storageValue(value) })
        falls(`behind: ${message}`)
        index()
        falls(`indexed: ${message}`)
        runtime.boardChange(doc => { delete doc.operations.odd })
        falls(`deleted: ${message}`)
        build()
      }
      // Reopened from disk, with links made since the index was last brought up to date.
      await link(3)
      await runtime.close()
      runtime = hubRuntime(directory, { actors, project })
      await runtime.init()
      await eventually(() => unlinkReads(runtime, 'reopened'), 'the reopened index never served')
      const [{ revisions }] = issueLinkIndex(runtime.docHandle.doc())[taskId]
      assert.equal(revisions.length, 2)
      await runtime.execute({ operationId: randomUUID(), actorId: 'alice', type: 'task.unlink-issue', payload: { taskId, ...issue, number: 1, expectedRevisions: revisions } })
      assert.deepEqual(issueLinkIndex(runtime.docHandle.doc())[taskId].map(each => each.number), [2, 3])
    } finally { await runtime.close() }
  })
})

it('reads only the links added behind the index, and none of the changes when it is far behind', { timeout: 120_000 }, async () => {
  await withHub(async ({ server }) => {
    const hub = server.store, log = hub.attribution.log
    const { taskId } = (await execute(hub, 'Far behind')).result
    const run = (type, payload) => hub.execute({ operationId: randomUUID(), actorId: 'alice', type, payload: { taskId, ...payload } })
    const comments = async count => { for (let i = 0; i < count; i++) await run('comment.add', { text: `Comment ${i}` }) }
    /** The keys an unlink would read now, and how many changes were listed and entries read to find them. */
    const find = () => {
      const { operationsSince } = hub, { get } = log.entries
      const read = { lists: 0, entries: 0 }
      hub.operationsSince = (...args) => { read.lists++; return operationsSince.apply(hub, args) }
      log.entries.get = hash => { read.entries++; return get.call(log.entries, hash) }
      try { return { keys: hub.issueLinkKeys()?.sort(), ...read } } finally { delete hub.operationsSince; delete log.entries.get }
    }
    hub.getDoc({ paged: true })
    const links = [(await run('task.link-issue', issue)).operationId]
    await comments(30)
    links.push((await run('task.link-issue', issue)).operationId)
    assert.deepEqual(find(), { keys: [...links].sort(), lists: 1, entries: 32 }, 'the comments in between are not candidates')
    const heads = A.getHeads(hub.docHandle.doc())
    await comments(80)
    assert.deepEqual(find(), { keys: undefined, lists: 0, entries: 0 }, 'far behind')
    // The limit also holds for changes that add no key, such as retries another machine kept.
    log.entries.get = () => assert.fail('an entry was read')
    try { assert.equal(hub.operationsSince(heads, 79), null) } finally { delete log.entries.get }
    assert.equal(hub.operationsSince(heads, 80).length, 80)
    // The unlink still finds both links, by reading every operation; a board read brings the index up to date.
    await run('task.unlink-issue', { ...issue, expectedRevisions: links })
    assert.deepEqual(revisionsOf(hub.docHandle.doc(), taskId), [])
    hub.getDoc({ paged: true })
    assert.deepEqual(find(), { keys: [...links].sort(), lists: 1, entries: 0 })
  })
})

it('uses an index that is behind by at most 100 operations or a tenth of the board', () => {
  const index = new ActivityIndex(':memory:')
  try {
    const operations = Object.fromEntries(Array.from({ length: 2000 }, (_, i) => [`op-${i}`, {}]))
    index.db.exec(`INSERT INTO metadata VALUES ('operation-heads', '["${'a'.repeat(64)}"]'), ('operation-scoped', 'true')`)
    const add = index.db.prepare("INSERT INTO operation_keys VALUES (?, ?, 'task', 'comment.add', 'fixture')")
    for (let i = 0; i < 1799; i++) add.run(`op-${i}`, `request-${i}`)
    const since = (from, to) => (heads, most) => { assert.equal(most, 200); return Object.keys(operations).slice(from, to).map(key => ({ key, event: { operationId: key, type: 'task.link-issue' } })) }
    assert.equal(index.issueKeysSince(operations, () => assert.fail('the changes were listed')), null, '201 behind')
    add.run('op-1799', 'request-1799')
    assert.equal(index.issueKeysSince(operations, since(1800, 2000)).length, 200, '200 behind')
  } finally { index.close() }
})
