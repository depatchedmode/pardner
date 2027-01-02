/**
 * What a receipt, an acknowledgement and a shutdown each wait for. Every test drives the real runtime or sync
 * server and observes the boundary itself: the storage barrier, who owns the directory, and the acknowledgement guards.
 */
import { it } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { connect } from 'node:net'
import { once } from 'node:events'
import { setTimeout as delay } from 'node:timers/promises'
import { getHeads } from '@automerge/automerge'
import AutomergeSyncServer from '../automerge-sync-server.js'
import { WorkspaceRuntime } from '../lib/workspace-runtime.js'
import { generateMachineKey } from '../lib/machine-key.js'
import { agentNameRecord } from '../lib/enrollment.js'
import { requestWorkspaceWait } from '../lib/wait-client.js'
import { cli } from '../support/cli-resources.js'
import { startClientFront } from '../support/client-front.js'
import { testGenesis } from '../support/genesis.js'
import { hubRuntime as projectHub } from '../support/machines.js'

const actors = [{ id: 'alice', handle: 'alice', kind: 'human' }]
const token = 'lifecycle-test-token'
const hubRuntime = directory => projectHub(directory, { actors })

async function eventually(check, what) {
  const deadline = Date.now() + 5000
  while (!check()) {
    assert.ok(Date.now() < deadline, `Timed out waiting for ${what}`)
    await delay(20)
  }
}

/** Observe the persistence barrier: hold writes behind a gate and record storage ownership at entry and exit. */
function instrumentStorage(runtime) {
  const repo = runtime.repo
  const original = repo.saveDocument
  const writes = []
  let gate = null
  let failNext = false
  const open = () => !runtime.closed && Boolean(runtime.lease)
  repo.saveDocument = async (...args) => {
    const entry = { enteredOpen: open(), exitedOpen: null, failed: false }
    writes.push(entry)
    if (gate) await gate.promise
    if (failNext) { failNext = false; entry.failed = true; throw Object.assign(new Error('disk failure'), { code: 'EIO' }) }
    const result = await original(...args)
    entry.exitedOpen = open()
    return result
  }
  return {
    writes,
    hold() { gate = Promise.withResolvers(); return () => { gate?.resolve(); gate = null } },
    failOnce() { failNext = true },
  }
}

async function settled(promise, ms = 300) {
  return Promise.race([promise.then(() => 'resolved', () => 'rejected'), delay(ms, 'pending')])
}

it('returns a local-save receipt only after the storage barrier completes, and no receipt when it fails', async () => {
  const root = await mkdtemp(join(tmpdir(), 'pardner-lifecycle-receipt-'))
  const runtime = hubRuntime(join(root, 'hub'))
  let release
  try {
    await runtime.init()
    const storage = instrumentStorage(runtime)
    release = storage.hold()
    const receipt = runtime.execute({ operationId: randomUUID(), actorId: 'alice', type: 'task.create', payload: { title: 'Behind the barrier' } })
    assert.equal(await settled(receipt), 'pending', 'the receipt must wait for the storage barrier')
    release()
    const result = await receipt
    assert.equal(result.savedLocally, true)
    assert.deepEqual(result.heads, getHeads(runtime.workspace.handle.doc()))
    assert.deepEqual(runtime.repo.persistedHeads.get(runtime.workspace.handle.documentId), result.heads)

    storage.failOnce()
    await assert.rejects(
      runtime.execute({ operationId: randomUUID(), actorId: 'alice', type: 'task.create', payload: { title: 'Lost write' } }),
      { code: 'STORAGE_FAILED' })
    assert.deepEqual(runtime.repo.persistedHeads.get(runtime.workspace.handle.documentId), result.heads, 'persisted heads must not advance past a failed barrier')
    assert.equal(storage.writes.at(-1).failed, true)
  } finally {
    release?.()
    await runtime.close()
    await rm(root, { recursive: true, force: true })
  }
})

it('answers the record gate only after the storage barrier completes, and not when it fails', async () => {
  const root = await mkdtemp(join(tmpdir(), 'pardner-lifecycle-gate-'))
  const key = generateMachineKey(), genesis = testGenesis(key)
  const runtime = new WorkspaceRuntime({ directory: join(root, 'hub'), role: 'hub', machineKey: key, actors, genesis })
  let release
  try {
    await runtime.init()
    const storage = instrumentStorage(runtime)
    release = storage.hold()
    const record = agentNameRecord(key, genesis.projectId, genesis.subject, { harnessId: 'openai-codex', name: 'Gated' })
    const answer = runtime.addRecords([record])
    assert.equal(await settled(answer), 'pending', 'the gate must wait for the storage barrier')
    release()
    const result = await answer
    assert.deepEqual(result.recordIds, [record.recordId])
    assert.deepEqual(runtime.repo.persistedHeads.get(runtime.workspace.handle.documentId), getHeads(runtime.workspace.handle.doc()))
    const heads = getHeads(runtime.workspace.handle.doc())

    storage.failOnce()
    const next = agentNameRecord(key, genesis.projectId, genesis.subject, { harnessId: 'cursor', name: 'Unconfirmed' })
    await assert.rejects(runtime.addRecords([next]), { code: 'STORAGE_FAILED' })
    assert.deepEqual(runtime.repo.persistedHeads.get(runtime.workspace.handle.documentId), heads, 'persisted heads must not advance past a failed barrier')
  } finally {
    release?.()
    await runtime.close()
    await rm(root, { recursive: true, force: true })
  }
})

it('acknowledges heads only after the hub persisted them', async () => {
  const root = await mkdtemp(join(tmpdir(), 'pardner-lifecycle-ack-'))
  const runtime = hubRuntime(join(root, 'hub'))
  let release
  try {
    await runtime.init()
    const handle = runtime.workspace.handle
    // A change that arrived over sync is persisted only by a throttled background save.
    handle.change(doc => { doc.name = 'Synced from a replica' })
    const heads = getHeads(handle.doc())
    const storage = instrumentStorage(runtime)
    release = storage.hold()
    const acknowledging = runtime.acknowledge(runtime.manifest.workspaceId, heads)
    assert.equal(await settled(acknowledging), 'pending', 'the acknowledgement must wait for the persistence barrier')
    release()
    const receipt = await acknowledging
    assert.equal(receipt.acknowledged, true)
    assert.deepEqual(receipt.acknowledgedHeads, heads)
    assert.deepEqual(receipt.hubHeads, heads)
    assert.deepEqual(runtime.repo.persistedHeads.get(handle.documentId), heads)
  } finally {
    release?.()
    await runtime.close()
    await rm(root, { recursive: true, force: true })
  }
})

it('does not acknowledge heads the hub does not hold', async () => {
  const root = await mkdtemp(join(tmpdir(), 'pardner-lifecycle-unknown-'))
  const runtime = hubRuntime(join(root, 'hub'))
  try {
    await runtime.init()
    const receipt = await runtime.acknowledge(runtime.manifest.workspaceId, ['f'.repeat(64)])
    assert.equal(receipt.acknowledged, false)
    assert.equal(receipt.acknowledgedHeads, undefined)
    assert.equal(receipt.hubHeads, undefined)
  } finally {
    await runtime.close()
    await rm(root, { recursive: true, force: true })
  }
})

it('wakes live waits after the local save and cancels them on disconnect or service stop', { timeout: 20000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'pardner-lifecycle-wait-'))
  const hub = new AutomergeSyncServer({ store: hubRuntime(root), apiToken: token, httpPort: 0, wsPort: 0, logger: {} })
  let release
  try {
    await hub.start()
    const url = `http://127.0.0.1:${hub.httpPort}`
    await startClientFront(hub, root)
    const run = (...args) => cli(root, args)
    const write = (type, payload) => hub.store.execute({ operationId: randomUUID(), actorId: 'alice', type, payload })
    const { result: { taskId } } = await write('task.create', { title: 'Live wait' })
    const { result: { boardVersion } } = await run('status')
    const storage = instrumentStorage(hub.store)
    const controller = new AbortController()
    const begin = options => requestWorkspaceWait(url, { taskId, ...options }, { token, signal: controller.signal })
    const watching = begin({ after: boardVersion })
    watching.catch(() => {})
    await eventually(() => hub.waits.waiters.size === 1, 'the wait request to be admitted')

    release = storage.hold()
    const comment = write('comment.add', { taskId, text: 'This comment is behind the local save barrier' })
    await eventually(() => storage.writes.length, 'the comment to reach the local save barrier')
    assert.equal(await settled(watching), 'pending')
    const { result: observed } = await run('status')
    assert.equal(observed.savedLocally, false)
    const later = begin({ after: observed.boardVersion })
    later.catch(() => {})
    await eventually(() => hub.waits.waiters.size === 2, 'the wait from in-memory heads to be admitted')
    release()
    const { result: { commentId } } = await comment
    assert.deepEqual((await watching).events.map(event => event.comment.id), [commentId])
    assert.equal(await settled(later), 'pending', 'the board version already includes the first comment')
    const next = await write('comment.add', { taskId, text: 'The next saved reply' })
    assert.deepEqual((await later).events.map(event => event.comment.id), [next.result.commentId])

    const disconnected = begin({})
    disconnected.catch(() => {})
    await eventually(() => hub.waits.waiters.size === 1, 'the wait without a cursor to be admitted')
    controller.abort()
    await assert.rejects(disconnected, { name: 'AbortError' })
    await eventually(() => hub.waits.waiters.size === 0, 'the disconnected wait to be released')

    const connectionLost = run('wait', '--task', taskId)
    await eventually(() => hub.waits.waiters.size === 1, 'the wait before a connection loss to be admitted')
    hub.httpServer.closeAllConnections()
    const lost = await connectionLost
    assert.equal(lost.code, 1)
    assert.equal(lost.result.error.code, 'LOCAL_SERVICE_UNAVAILABLE')
    await eventually(() => hub.waits.waiters.size === 0, 'the closed connection to release its wait')

    const whenStopping = run('wait', '--task', taskId)
    await eventually(() => hub.waits.waiters.size === 1, 'the CLI wait to be admitted')
    await hub.stop()
    const stopped = await whenStopping
    assert.equal(stopped.code, 1)
    assert.equal(stopped.result.error.code, 'SERVICE_STOPPING')
    assert.match(stopped.result.error.message, /local Pardner service stopped while waiting/)
    assert.equal(hub.store.closed, true)
  } finally {
    release?.()
    await hub.stop()
    await rm(root, { recursive: true, force: true })
  }
})

it('keeps storage open until an acknowledgement admitted before stop() has been persisted', { timeout: 15000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'pardner-lifecycle-stop-'))
  const hub = new AutomergeSyncServer({ store: hubRuntime(join(root, 'hub')), apiToken: token, httpPort: 0, wsPort: 0, logger: {} })
  let socket, stopping, release
  try {
    await hub.start()
    const storage = instrumentStorage(hub.store)
    const entered = Promise.withResolvers()
    const gate = Promise.withResolvers()
    release = gate.resolve
    const acknowledge = hub.store.acknowledge.bind(hub.store)
    hub.store.acknowledge = async (...args) => { entered.resolve(); await gate.promise; return acknowledge(...args) }
    socket = connect(hub.httpPort, '127.0.0.1')
    socket.setTimeout(5000, () => socket.destroy(new Error('shutdown response timed out')))
    let response = ''
    socket.on('data', chunk => { response += chunk })
    const closed = once(socket, 'close')
    await once(socket, 'connect')
    const body = JSON.stringify({ workspaceId: hub.store.manifest.workspaceId, heads: [] })
    socket.write(`POST /automerge/sync-ack HTTP/1.1\r\nHost: localhost\r\nAuthorization: Bearer ${token}\r\nConnection: close\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`)
    await entered.promise
    stopping = hub.stop()
    // Give a defective stop() time to close the store before the admitted request uses it.
    await delay(300)
    hub.store.workspace.handle.change(doc => { doc.name = 'Changed while draining' })
    const before = storage.writes.length
    release()
    await stopping
    await closed
    assert.deepEqual([...response.matchAll(/HTTP\/1\.1 (\d+)/g)].map(match => match[1]), ['200'])
    assert.match(response, /"acknowledged":true/)
    assert.ok(storage.writes.length > before, 'the acknowledgement must flush storage')
    for (const write of storage.writes.slice(before)) {
      assert.equal(write.enteredOpen, true, 'storage must still be owned when the admitted acknowledgement starts writing')
      assert.equal(write.exitedOpen, true, 'storage must still be owned when the admitted acknowledgement finishes writing')
    }
    assert.equal(hub.store.closed, true)
  } finally {
    release?.()
    socket?.destroy()
    await (stopping ?? hub.stop())
    await rm(root, { recursive: true, force: true })
  }
})

it('finishes a change accepted before close() began while storage is still owned', { timeout: 15000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'pardner-lifecycle-accepted-'))
  const directory = join(root, 'hub')
  const runtime = hubRuntime(directory)
  const gate = Promise.withResolvers()
  try {
    await runtime.init()
    const storage = instrumentStorage(runtime)
    const apply = runtime.workspace.apply.bind(runtime.workspace)
    runtime.workspace.apply = async request => { await gate.promise; return apply(request) }
    const accepted = runtime.execute({ operationId: randomUUID(), actorId: 'alice', type: 'task.create', payload: { title: 'Accepted before close' } })
    accepted.catch(() => {})
    const closing = runtime.close()
    assert.equal(await settled(closing), 'pending', 'close() must wait for the accepted change')
    gate.resolve()
    const { savedLocally, result: { taskId } } = await accepted
    await closing
    assert.equal(savedLocally, true)
    assert.ok(storage.writes.length > 0)
    for (const write of storage.writes) assert.equal(write.exitedOpen, true, 'the accepted change must be written while storage is owned')
    const reopened = hubRuntime(directory)
    try {
      await reopened.init()
      assert.equal(reopened.workspace.snapshot().tasks[taskId].title, 'Accepted before close')
    } finally {
      await reopened.close()
    }
  } finally {
    gate.resolve()
    await runtime.close()
    await rm(root, { recursive: true, force: true })
  }
})

it('keeps the storage lease until work queued behind the final save has finished', { timeout: 15000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'pardner-lifecycle-final-save-'))
  const runtime = hubRuntime(join(root, 'hub'))
  const gate = Promise.withResolvers()
  let release
  try {
    await runtime.init()
    const storage = instrumentStorage(runtime)
    release = storage.hold()
    const closing = runtime.close()
    await eventually(() => storage.writes.length === 1, 'the final save to start')
    let owned
    const late = runtime.repo.enqueue(async () => { await gate.promise; owned = !runtime.closed && Boolean(runtime.lease) })
    release()
    assert.equal(await settled(closing), 'pending', 'close() must wait for work queued behind its final save')
    gate.resolve()
    await late
    await closing
    assert.equal(owned, true)
    assert.equal(runtime.lease, null)
  } finally {
    release?.()
    gate.resolve()
    await runtime.close()
    await rm(root, { recursive: true, force: true })
  }
})

it('refuses a WebSocket connection whose request completes after stop() began', { timeout: 15000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'pardner-lifecycle-late-upgrade-'))
  const hub = new AutomergeSyncServer({ store: hubRuntime(join(root, 'hub')), apiToken: token, httpPort: 0, wsPort: 0, logger: {} })
  let socket, stopping
  try {
    await hub.start()
    socket = connect(hub.wsPort, '127.0.0.1')
    socket.setTimeout(5000, () => socket.destroy(new Error('the late connection was not answered')))
    let response = ''
    socket.on('data', chunk => { response += chunk })
    const closed = once(socket, 'close')
    await once(socket, 'connect')
    // stop() ends unused and idle connections, so this one has carried a request and is part-way through the next.
    socket.write('GET / HTTP/1.1\r\nHost: localhost\r\n\r\n')
    await eventually(() => response.includes('Expected WebSocket upgrade'), 'the first answer')
    response = ''
    socket.write(`GET / HTTP/1.1\r\nHost: localhost\r\nAuthorization: Bearer ${token}\r\nConnection: Upgrade\r\n`)
    await delay(100)
    stopping = hub.stop()
    await eventually(() => !hub.wssJson && !hub.nativeWsServer, 'the WebSocket servers to close')
    socket.write('Upgrade: websocket\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n')
    await closed
    await stopping
    assert.match(response, /^HTTP\/1\.1 503 /)
    assert.match(response, /The service is stopping/)
    assert.equal(hub.store.closed, true)
  } finally {
    socket?.destroy()
    await (stopping ?? hub.stop())
    await rm(root, { recursive: true, force: true })
  }
})

it('drains queued persistence before releasing the storage lease', { timeout: 15000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'pardner-lifecycle-drain-'))
  const directory = join(root, 'hub')
  const runtime = hubRuntime(directory)
  let release
  try {
    await runtime.init()
    const storage = instrumentStorage(runtime)
    release = storage.hold()
    runtime.workspace.handle.change(doc => { doc.name = 'Queued save' })
    await eventually(() => storage.writes.length === 1, 'the throttled background save to start')
    const closing = runtime.close()
    assert.equal(await settled(closing, 200), 'pending', 'close() must wait for the queued save')
    release()
    await closing
    assert.equal(storage.writes[0].exitedOpen, true, 'the lease must stay held until the queued save completes')
    assert.equal(runtime.closed, true)
    assert.equal(runtime.lease, null)
    const reopened = hubRuntime(directory)
    try {
      await reopened.init()
      assert.equal(reopened.workspace.handle.doc().name, 'Queued save')
    } finally {
      await reopened.close()
    }
  } finally {
    release?.()
    await runtime.close()
    await rm(root, { recursive: true, force: true })
  }
})

it('arms idle compaction at open through the save timer once the first background pass is done, and drops it on shutdown', { timeout: 30000 }, async () => {
  const { openRuntime, seedSoftDueBoard, workspaceChunks } = await import('../support/soft-due-board.js')
  const root = await mkdtemp(join(tmpdir(), 'pardner-lifecycle-open-compaction-'))
  const directory = join(root, 'hub')
  const runtime = openRuntime(directory, { compactionIdleMs: 600_000 })
  try {
    const seeded = await seedSoftDueBoard(directory)
    await runtime.init()
    const compacted = []
    runtime.repo.on('doc-metrics', metric => { if (metric.type === 'doc-compacted') compacted.push(metric) })
    await runtime.attribution.firstPass
    const timers = runtime.repo.idleCompactionTimers
    const armed = timers.get(seeded.boardId)
    assert.ok(armed !== undefined, 'a soft-due board opened without an edit is armed in the idle-compaction timer map')
    assert.deepEqual([...timers.keys()], [seeded.boardId])
    // A save during the window re-arms the same entry rather than adding a second timer.
    await runtime.execute({ operationId: randomUUID(), actorId: 'writer', type: 'task.create', payload: { title: 'Inside the window' } })
    assert.ok(timers.get(seeded.boardId) !== armed, 'the save re-armed the entry')
    const before = await workspaceChunks(directory, seeded.boardId)
    const dropped = once(runtime.repo.storageSubsystem, 'doc-compaction-dropped', { signal: AbortSignal.timeout(2000) })
    await runtime.close()
    const [event] = await dropped
    assert.deepEqual(event, { documentId: seeded.boardId, reason: 'shutdown' })
    assert.equal(timers.size, 0)
    assert.deepEqual(compacted, [])
    assert.deepEqual(await workspaceChunks(directory, seeded.boardId), before, 'shutdown ran no compaction')
  } finally {
    await runtime.close()
    await rm(root, { recursive: true, force: true })
  }
})

it('drops background storage work requested after the store closed, so nothing is written without the lease', { timeout: 15000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'pardner-lifecycle-late-background-'))
  const directory = join(root, 'hub')
  const runtime = hubRuntime(directory)
  try {
    await runtime.init()
    const { documentId } = runtime.workspace.handle
    await runtime.close()
    const storage = instrumentStorage(runtime)
    // A change made once the store closed, and the background save Repo asks for, as a late write-back or a
    // sync-state timer would; the explicit request stands in for Repo's throttled one.
    runtime.workspace.handle.change(doc => { doc.name = 'Changed after close' })
    await runtime.repo.storageSubsystem.saveDoc(documentId)
    await delay(300)
    await runtime.repo.persistenceQueue
    assert.deepEqual(storage.writes, [], 'a background save ran after the store closed')
    const reopened = hubRuntime(directory)
    try {
      await reopened.init()
      assert.notEqual(reopened.workspace.handle.doc().name, 'Changed after close')
    } finally {
      await reopened.close()
    }
  } finally {
    await runtime.close()
    await rm(root, { recursive: true, force: true })
  }
})

it('wakes open work only at the local save barrier and releases a disconnected watcher', { timeout: 20000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'pardner-lifecycle-open-work-'))
  const hub = new AutomergeSyncServer({ store: hubRuntime(root), apiToken: token, httpPort: 0, wsPort: 0, logger: {} })
  const controller = new AbortController()
  let release
  try {
    await hub.start()
    const write = (type, payload) => hub.store.execute({ operationId: randomUUID(), actorId: 'alice', type, payload })
    const { result: { veinId, goalId } } = await write('vein.create', { title: 'Local work', goal: { title: 'Local goal' } })
    const url = `http://127.0.0.1:${hub.httpPort}`
    await startClientFront(hub, root)
    const begin = options => requestWorkspaceWait(url, options, { token, signal: controller.signal })
    const watching = begin({ goalId })
    watching.catch(() => {})
    await eventually(() => hub.waits.waiters.size === 1, 'a goal wait')
    const storage = instrumentStorage(hub.store)
    release = storage.hold()
    const creating = write('task.create', { title: 'Behind the barrier', veinIds: [veinId] })
    await eventually(() => storage.writes.length, 'the task to reach the save barrier')
    assert.equal(await settled(watching), 'pending')
    const { result: observed } = await cli(root, ['open-work', '--vein', veinId])
    assert.equal(observed.tasks.length, 1)
    const later = begin({ veinId, after: observed.boardVersion })
    later.catch(() => {})
    await eventually(() => hub.waits.waiters.size === 2, 'a wait from an in-memory read')
    release()
    const { result: { taskId } } = await creating
    assert.deepEqual((await watching).events.map(event => event.task.id), [taskId])
    assert.equal(await settled(later), 'pending')
    controller.abort()
    await assert.rejects(later, { name: 'AbortError' })
    await eventually(() => hub.waits.waiters.size === 0, 'the cancelled vein wait to be released')
  } finally {
    release?.()
    controller.abort()
    await hub.stop()
    await rm(root, { recursive: true, force: true })
  }
})
