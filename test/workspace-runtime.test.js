import { it } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { fork } from 'node:child_process'
import { once } from 'node:events'
import { connect } from 'node:net'
import { WebSocket } from 'ws'
import { setTimeout as delay } from 'node:timers/promises'
import { hasHeads } from '@automerge/automerge'
import AutomergeSyncServer from '../automerge-sync-server.js'
import { WorkspaceRuntime } from '../lib/workspace-runtime.js'
import { requestJson } from '../lib/sync-client.js'
import { admitMembers, hubRuntime, projectFor, replicaRuntime } from '../support/machines.js'

const actors = [{ id: 'alice', handle: 'alice', kind: 'human' }, { id: 'builder', handle: 'builder', kind: 'agent' }]
const token = 'runtime-test-token'
async function eventually(check) {
  const deadline = Date.now() + 10000
  while (!check()) {
    assert.ok(Date.now() < deadline, 'Runtime did not converge within ten seconds')
    await delay(25)
  }
}
/** A hub with a fixture machine key, or a replica for one of its member machines; hubs admit their members once started. */
function service(directory, options = {}) {
  const { hubUrl, hubWsUrl, project, member = 0, ...serverOptions } = options
  const store = hubUrl ? replicaRuntime(directory, project, member, { hubUrl, hubWsUrl, actors, retryMs: 100 })
    : hubRuntime(directory, { actors, retryMs: 100 })
  const server = new AutomergeSyncServer({ store, env: {}, apiToken: token, httpPort: 0, wsPort: 0, logger: {}, ...serverOptions })
  if (!hubUrl) {
    const start = server.start.bind(server)
    server.start = async () => { await start(); await admitMembers(server.store) }
  }
  return server
}
/** Direct routes to `hub` for a member replica of its fixture project. */
const join_ = (root, hub, member = 0) => ({ hubUrl: `http://127.0.0.1:${hub.httpPort}`, hubWsUrl: `ws://127.0.0.1:${hub.wsPort}/automerge`,
  project: projectFor(join(root, 'hub')), member })
function api(server, path, body) {
  return requestJson(`http://127.0.0.1:${server.httpPort}`, path, {
    token, ...(body ? { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) } : {}),
  })
}

it('persists public operations, opens offline, and reconnects the same workspace', { timeout: 30000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'pardner-runtime-'))
  let hub = service(join(root, 'hub'))
  let replica
  try {
    await hub.start()
    const ports = { httpPort: hub.httpPort, wsPort: hub.wsPort }
    const settings = join_(root, hub)
    replica = service(join(root, 'replica'), settings)
    await replica.start()
    await eventually(() => !replica.store.status().syncPending)
    const identity = replica.store.manifest.workspaceId
    const first = await api(replica, '/automerge/operations', {
      operationId: randomUUID(), actorId: 'alice', type: 'task.create', payload: { title: 'Before partition' },
    })
    assert.equal(first.savedLocally, true)
    await eventually(() => !replica.store.status().syncPending)
    assert.equal(hub.store.workspace.taskContext(first.result.taskId).task.title, 'Before partition')
    await replica.stop()
    replica = null
    await hub.stop()
    hub = null
    const started = Date.now()
    replica = service(join(root, 'replica'), settings)
    await replica.start()
    assert.ok(Date.now() - started < 6000, 'Cached workspace must open offline within six seconds')
    assert.equal(replica.store.manifest.workspaceId, identity)
    const offline = await api(replica, '/automerge/operations', {
      operationId: randomUUID(), actorId: 'builder', type: 'task.create', payload: { title: 'Agent authored offline' },
    })
    assert.equal(offline.savedLocally, true)
    assert.equal(offline.syncPending, true)
    hub = service(join(root, 'hub'), ports)
    await hub.start()
    await eventually(() => !replica.store.status().syncPending)
    assert.equal(hub.store.workspace.taskContext(offline.result.taskId).task.title, 'Agent authored offline')
    assert.equal(hub.securityCounters.wsUnauthorized, 0)
  } finally {
    await replica?.stop()
    await hub?.stop()
    await rm(root, { recursive: true, force: true })
  }
})

it('rejects a second directory owner and releases ownership on close', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'pardner-owner-'))
  const first = new WorkspaceRuntime({ directory, actors })
  const second = new WorkspaceRuntime({ directory, actors })
  try {
    await first.init()
    await assert.rejects(second.init(), { code: 'STORAGE_IN_USE' })
    await Promise.all([first.close(), first.close()])
    await second.init()
    assert.equal(second.manifest.workspaceId, first.manifest.workspaceId)
  } finally {
    await first.close()
    await second.close()
    await rm(directory, { recursive: true, force: true })
  }
})

it('recovers acknowledged public operations after SIGKILL and releases the process lock', { timeout: 20000 }, async () => {
  const directory = await mkdtemp(join(tmpdir(), 'pardner-process-'))
  const children = []
  async function start() {
    const child = fork(new URL('../support/workspace-service-process.js', import.meta.url), [JSON.stringify({ directory, token, actors })],
      { stdio: ['ignore', 'ignore', 'pipe', 'ipc'] })
    children.push(child)
    let stderr = ''
    child.stderr.on('data', bytes => { stderr += bytes })
    const result = await Promise.race([
      once(child, 'message').then(([message]) => message),
      once(child, 'exit').then(([code]) => { throw new Error(`Service exited ${code}: ${stderr}`) }),
    ])
    return { child, ...result }
  }
  async function kill(child) {
    if (child.exitCode !== null || child.signalCode !== null) return
    const exited = once(child, 'exit')
    child.kill('SIGKILL')
    await exited
  }
  try {
    const original = await start()
    assert.equal(original.error, undefined)
    const request = { operationId: randomUUID(), actorId: 'builder', type: 'task.create', payload: { title: 'Survives process death' } }
    const receipt = await api(original, '/automerge/operations', request)
    assert.equal(receipt.savedLocally, true)
    await api(original, '/automerge/operations', { operationId: randomUUID(), actorId: 'alice', type: 'comment.add',
      payload: { taskId: receipt.result.taskId, text: '@builder please take this work' } })
    const claimRequest = { actorId: 'builder', requestId: randomUUID() }
    const claim = await api(original, '/automerge/deliveries/claim', claimRequest)
    assert.equal(claim.claimed, true)
    const competing = await start()
    assert.equal(competing.code, 'STORAGE_IN_USE')
    await kill(original.child)
    const reopened = await start()
    assert.equal(reopened.error, undefined)
    assert.equal(reopened.manifest.replicaId, original.manifest.replicaId)
    const context = await api(reopened, `/automerge/task/${receipt.result.taskId}/context?actor=builder`)
    assert.equal(context.task.title, request.payload.title)
    assert.equal(context.history.filter(event => event.requestId === request.operationId).length, 1)
    const replay = await api(reopened, '/automerge/operations', request)
    assert.equal(replay.replayed, true)
    assert.equal(replay.result.taskId, receipt.result.taskId)
    const recoveredClaim = await api(reopened, '/automerge/deliveries/claim', claimRequest)
    assert.equal(recoveredClaim.claimToken, claim.claimToken)
    const acknowledgement = { actorId: 'builder', mentionId: claim.mention.id, claimToken: claim.claimToken }
    assert.equal((await api(reopened, '/automerge/deliveries/ack', acknowledgement)).acknowledged, true)
    await kill(reopened.child)
    const final = await start()
    assert.equal((await api(final, '/automerge/deliveries/ack', acknowledgement)).replayed, true)
    assert.equal((await api(final, '/automerge/deliveries/claim', { actorId: 'builder', requestId: randomUUID() })).claimed, false)
  } finally {
    for (const child of children) await kill(child)
    await rm(directory, { recursive: true, force: true })
  }
})

it('does not let a delayed hub acknowledgement clear newer local work', { timeout: 15000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'pardner-ack-'))
  const hub = service(join(root, 'hub'))
  let replica
  let release
  try {
    await hub.start()
    replica = replicaRuntime(join(root, 'replica'), projectFor(join(root, 'hub')), 0, { hub, actors })
    await replica.init()
    // A scheduled acknowledgement can still be in flight after the heads match.
    // Intercept a new request only after that earlier call has completed.
    await eventually(() => !replica.status().syncPending && !replica.syncing)
    const requestHub = replica.requestHub.bind(replica)
    let received
    const pending = new Promise(resolve => { received = resolve })
    const gate = new Promise(resolve => { release = resolve })
    replica.requestHub = async (path, ...args) => {
      const receipt = await requestHub(path, ...args)
      if (path === '/automerge/sync-ack') { received(); await gate }
      return receipt
    }
    const acknowledging = replica.synchronizeAcknowledgement()
    await pending
    await replica.execute({ operationId: randomUUID(), actorId: 'builder', type: 'task.create', payload: { title: 'Newer than acknowledgement' } })
    assert.equal(replica.status().syncPending, true)
    release()
    await acknowledging
    assert.equal(replica.status().syncPending, true)
    replica.requestHub = requestHub
    await eventually(() => !replica.status().syncPending)
  } finally {
    release?.()
    await replica?.close()
    await hub.stop()
    await rm(root, { recursive: true, force: true })
  }
})

it('broadcasts native replica changes to every UI subscriber and rejects JSON mutations', { timeout: 15000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'pardner-subscribers-'))
  const hub = service(join(root, 'hub'))
  const sockets = []
  let replica
  let stage = 'start'
  t.signal.addEventListener('abort', () => {
    if (stage !== 'complete') t.diagnostic(`Stopped at ${stage}; JSON clients=${hub.wssJson?.clients.size}, native clients=${hub.nativeWsServer?.clients.size}`)
  })
  try {
    await hub.start()
    replica = replicaRuntime(join(root, 'replica'), projectFor(join(root, 'hub')), 0, { hub, actors, retryMs: 100 })
    await replica.init()
    await eventually(() => !replica.status().syncPending)
    const inboxes = []
    for (let i = 0; i < 2; i++) {
      const { ticket } = await api(hub, '/automerge/ws-ticket', {})
      const socket = new WebSocket(`ws://127.0.0.1:${hub.wsPort}/?ticket=${ticket}`)
      sockets.push(socket)
      const inbox = []
      inboxes.push(inbox)
      socket.on('message', bytes => inbox.push(JSON.parse(bytes)))
      await once(socket, 'open')
    }
    const result = await replica.execute({ operationId: randomUUID(), actorId: 'builder', type: 'task.create', payload: { title: 'From a native peer' } })
    const signed = message => message.type === 'document-update' && message.doc.tasks[result.result.taskId]
      && message.doc.activity.find(entry => entry.kind === 'operation' && entry.event.taskId === result.result.taskId && entry.event.type === 'task.create')?.changes[0]?.state === 'signed'
    await eventually(() => inboxes.every(inbox => inbox.some(signed)))
    for (const inbox of inboxes) {
      // One update for the change itself, and at most one more when its signature has been checked.
      const updates = inbox.filter(message => message.type === 'document-update' && message.doc.tasks[result.result.taskId])
      assert.ok(updates.length >= 1 && updates.length <= 2, `${updates.length} updates`)
      assert.equal(updates.filter(signed).length, 1)
    }
    sockets[0].send(JSON.stringify({ type: 'document-change', change: { type: 'task-update', taskId: result.result.taskId, updates: { title: 'Bypass' } } }))
    await eventually(() => inboxes[0].some(message => message.code === 'HTTP_MUTATION_REQUIRED'))
    assert.equal(hub.store.workspace.taskContext(result.result.taskId).task.title, 'From a native peer')
    await assert.rejects(api(hub, '/automerge/task', { title: 'Old mutation path' }), error => error.status === 409)
    assert.equal(Object.keys(hub.store.workspace.snapshot().tasks).length, 1)
    // The hub must also stop while a native peer remains connected.
    stage = 'hub.stop'
    await hub.stop()
    stage = 'replica disconnect'
    await eventually(() => !replica.status().hubConnected)
  } finally {
    stage = 'cleanup'
    for (const socket of sockets) socket.terminate()
    await replica?.close()
    if (hub.httpServer) await hub.stop()
    await rm(root, { recursive: true, force: true })
    stage = 'complete'
  }
})

it('preserves human and agent alternatives across an offline partition and converges an explicit resolution', { timeout: 30000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'pardner-partition-'))
  let hub = service(join(root, 'hub'))
  const replicas = []
  try {
    await hub.start()
    const ports = { httpPort: hub.httpPort, wsPort: hub.wsPort }
    for (let i = 0; i < 2; i++) {
      const replica = service(join(root, `replica-${i}`), join_(root, hub, i))
      replicas.push(replica)
      await replica.start()
    }
    const created = await api(replicas[0], '/automerge/operations', { operationId: randomUUID(), actorId: 'alice', type: 'task.create', payload: { title: 'Resolve together' } })
    const taskId = created.result.taskId
    await eventually(() => replicas.every(replica => !replica.store.status().syncPending && replica.store.workspace.handle.doc().threads[taskId]))
    const before = await api(replicas[0], `/automerge/task/${taskId}/context`)
    await hub.stop()
    hub = null
    await eventually(() => replicas.every(replica => !replica.store.status().hubConnected))
    const operations = ['alice', 'builder'].map((actorId, i) => ({ operationId: randomUUID(), actorId, type: 'task.update',
      payload: { taskId, updates: { outcome: i ? 'abandoned' : 'dead-end' }, expectedRevisions: { outcome: before.revisions.outcome } } }))
    const receipts = []
    for (let i = 0; i < 2; i++) {
      const receipt = await api(replicas[i], '/automerge/operations', operations[i])
      assert.equal(receipt.savedLocally, true)
      receipts.push(receipt)
      assert.equal(receipt.syncPending, true)
    }
    hub = service(join(root, 'hub'), ports)
    await hub.start()
    await eventually(() => replicas.every(replica => !replica.store.status().syncPending && replica.store.workspace.taskContext(taskId).conflicts.outcome?.length === 2))
    const conflicted = await api(replicas[1], `/automerge/task/${taskId}/context`)
    assert.deepEqual(conflicted.conflicts.outcome.map(choice => choice.actorId).sort(), ['alice', 'builder'])
    assert.deepEqual(conflicted.conflicts.outcome.map(choice => choice.operationId).sort(), receipts.map(receipt => receipt.operationId).sort())
    await api(replicas[1], '/automerge/operations', { operationId: randomUUID(), actorId: 'builder', type: 'task.resolve',
      payload: { taskId, field: 'outcome', value: 'abandoned', expectedRevisions: conflicted.revisions.outcome } })
    await eventually(() => replicas.every(replica => !replica.store.status().syncPending && !replica.store.workspace.taskContext(taskId).conflicts.outcome))
    for (const replica of replicas) {
      const context = await api(replica, `/automerge/task/${taskId}/context`)
      assert.equal(context.task.outcome, 'abandoned')
      for (const operation of operations) assert.equal(context.history.filter(event => event.requestId === operation.operationId).length, 1)
    }
  } finally {
    for (const replica of replicas) await replica.stop()
    await hub?.stop()
    await rm(root, { recursive: true, force: true })
  }
})

it('merges offline to-dos, completion and task outcomes independently', { timeout: 30000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'pardner-task-facts-'))
  let hub = service(join(root, 'hub'))
  const replicas = []
  const write = (replica, type, payload, actorId, operationId = randomUUID()) =>
    api(replica, '/automerge/operations', { operationId, type, payload, actorId })
  try {
    await hub.start()
    const ports = { httpPort: hub.httpPort, wsPort: hub.wsPort }
    for (let index = 0; index < 2; index++) {
      const replica = service(join(root, `replica-${index}`), join_(root, hub, index))
      replicas.push(replica)
      await replica.start()
    }
    const [left, right] = replicas
    const { result: { taskId } } = await write(left, 'task.create', { title: 'Offline review', assignee: 'builder' }, 'alice')
    const request = await write(left, 'todo.add', { taskId, to: 'alice', text: 'Check the review' }, 'builder')
    const commentId = request.result.commentId
    const stateOn = replica => replica.store.workspace.taskContext(taskId)
    await eventually(() => replicas.every(replica => !replica.store.status().syncPending && replica.store.getDoc().comments[commentId]))
    await hub.stop()
    hub = null
    await eventually(() => replicas.every(replica => !replica.store.status().hubConnected))

    const leftTodo = await write(left, 'todo.add', { taskId, to: 'alice', text: 'Check documentation' }, 'builder', 'todo-once')
    assert.equal((await write(left, 'todo.add', { taskId, to: 'alice', text: 'Check documentation' }, 'builder', 'todo-once')).replayed, true)
    const { revisions } = stateOn(left)
    const outcome = await write(left, 'task.update', { taskId, updates: { outcome: 'completed' }, expectedRevisions: { outcome: revisions.outcome } }, 'builder')
    const rightTodo = await write(right, 'todo.add', { taskId, to: 'builder', text: 'Read the test log' }, 'alice')
    const completion = await write(right, 'todo.complete', { commentId }, 'alice')
    assert.ok([leftTodo, outcome, rightTodo, completion].every(receipt => receipt.savedLocally && receipt.syncPending))

    hub = service(join(root, 'hub'), ports)
    await hub.start()
    await eventually(() => replicas.every(replica => !replica.store.status().syncPending && stateOn(replica).comments.length === 3))
    for (const replica of [hub, ...replicas]) {
      const context = stateOn(replica)
      assert.equal(context.task.state, 'ended')
      assert.equal(context.task.assignee, 'builder')
      assert.deepEqual(context.conflicts, {})
      assert.equal(context.mentions.length, 3)
      const byId = new Map(context.comments.map(comment => [comment.id, comment]))
      assert.equal(byId.get(commentId).todo.completion.actorId, 'alice')
      assert.equal(byId.get(commentId).todo.completion.operationId, completion.operationId)
      assert.equal(byId.get(leftTodo.result.commentId).todo.completion, null)
      assert.equal(byId.get(rightTodo.result.commentId).todo.completion, null)
    }
  } finally {
    for (const replica of replicas) await replica.stop()
    await hub?.stop()
    await rm(root, { recursive: true, force: true })
  }
})

it('completes an accepted acknowledgement after stop() begins and rejects the pipelined request', { timeout: 15000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'pardner-stop-pipeline-'))
  const hub = service(join(root, 'hub'))
  let socket, stopping, release
  try {
    await hub.start()
    const entered = Promise.withResolvers()
    const gate = Promise.withResolvers()
    release = gate.resolve
    const acknowledge = hub.store.acknowledge.bind(hub.store)
    hub.store.acknowledge = async (...args) => { entered.resolve(); await gate.promise; return acknowledge(...args) }
    socket = connect(hub.httpPort, '127.0.0.1')
    socket.setTimeout(5000, () => socket.destroy(new Error('shutdown response timed out')))
    const received = []
    socket.on('data', chunk => received.push(chunk))
    const ended = once(socket, 'end')
    ended.catch(() => {})
    await once(socket, 'connect')
    const body = JSON.stringify({ workspaceId: hub.store.manifest.workspaceId, heads: [] })
    socket.write(`POST /automerge/sync-ack HTTP/1.1\r\nHost: localhost\r\nAuthorization: Bearer ${token}\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`)
    await entered.promise
    stopping = hub.stop()
    const nextRequest = once(hub.httpServer, 'request')
    socket.write(`GET /automerge/status HTTP/1.1\r\nHost: localhost\r\nAuthorization: Bearer ${token}\r\n\r\n`)
    await nextRequest
    release()
    await ended
    await stopping
    const response = Buffer.concat(received).toString()
    assert.deepEqual([...response.matchAll(/HTTP\/1\.1 (\d+)/g)].map(match => match[1]), ['200', '503'])
    assert.match(response, /"acknowledged":true/)
    assert.match(response, /Connection: close/i)
    assert.match(response, /SERVICE_STOPPING/)
  } finally {
    release?.()
    socket?.destroy()
    await (stopping ?? hub.stop())
    await rm(root, { recursive: true, force: true })
  }
})

it('does not let a keep-alive socket that goes idle after stop() begins hold shutdown', { timeout: 15000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'pardner-stop-idle-'))
  const hub = service(join(root, 'hub'))
  let socket, stopping, release
  try {
    await hub.start()
    const entered = Promise.withResolvers()
    const gate = Promise.withResolvers()
    release = gate.resolve
    const acknowledge = hub.store.acknowledge.bind(hub.store)
    hub.store.acknowledge = async (...args) => { entered.resolve(); await gate.promise; return acknowledge(...args) }
    socket = connect(hub.httpPort, '127.0.0.1')
    let response = ''
    socket.on('data', chunk => { response += chunk })
    const closed = once(socket, 'close')
    await once(socket, 'connect')
    const body = JSON.stringify({ workspaceId: hub.store.manifest.workspaceId, heads: [] })
    socket.write(`POST /automerge/sync-ack HTTP/1.1\r\nHost: localhost\r\nAuthorization: Bearer ${token}\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`)
    await entered.promise
    stopping = hub.stop()
    release()
    // The client never sends another request and never closes; Node's keepAliveTimeout alone would hold stop() for seconds.
    const stopped = await Promise.race([stopping.then(() => true), delay(3000, false)])
    assert.equal(stopped, true, 'stop() must reclaim a socket that became idle after the listeners closed')
    await closed
    assert.deepEqual([...response.matchAll(/HTTP\/1\.1 (\d+)/g)].map(match => match[1]), ['200'])
    assert.match(response, /"acknowledged":true/)
  } finally {
    release?.()
    socket?.destroy()
    await (stopping ?? hub.stop())
    await rm(root, { recursive: true, force: true })
  }
})

it('stops while a replica acknowledgement is still being answered', { timeout: 30000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'pardner-stop-in-flight-'))
  const hub = service(join(root, 'hub'))
  let replica, stopping, release
  try {
    await hub.start()
    replica = replicaRuntime(join(root, 'replica'), projectFor(join(root, 'hub')), 0, { hub, actors, retryMs: 100 })
    await replica.init()
    await eventually(() => !replica.status().syncPending && !replica.syncing)
    // Hold the next acknowledgement so its response is sent after stop() has closed the listeners.
    const acknowledge = hub.store.acknowledge.bind(hub.store)
    const entered = Promise.withResolvers()
    const gate = Promise.withResolvers()
    release = gate.resolve
    hub.store.acknowledge = async (...args) => { entered.resolve(); await gate.promise; return acknowledge(...args) }
    const requestHub = replica.requestHub.bind(replica)
    let pendingReceipt
    replica.requestHub = (path, ...rest) => {
      const response = requestHub(path, ...rest)
      if (path === '/automerge/sync-ack') pendingReceipt = response
      return response
    }
    const created = await replica.execute({ operationId: randomUUID(), actorId: 'builder', type: 'task.create', payload: { title: 'Acknowledged during shutdown' } })
    await entered.promise
    const admittedReceipt = pendingReceipt
    assert.ok(admittedReceipt, 'the hub admitted the replica request')
    await eventually(() => Boolean(hub.store.getDoc().tasks[created.result.taskId]))
    // The acknowledgement covers the change's signature too, which travels in the signature document.
    await eventually(() => hasHeads(hub.store.workspace.signatures.doc(), replica.status().signatures.heads))
    stopping = hub.stop()
    release()
    const stopped = await Promise.race([stopping.then(() => true), delay(3000, false)])
    assert.equal(stopped, true, 'hub.stop() must not wait on a connection whose response finished during shutdown')
    assert.equal((await admittedReceipt).acknowledged, true, 'the admitted acknowledgement reaches the replica')
  } finally {
    release?.()
    await replica?.close()
    await (stopping ?? hub.stop())
    await rm(root, { recursive: true, force: true })
  }
})

it('allows only the author to delete a comment over the API and replays their delete', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'pardner-comment-author-'))
  const server = service(directory)
  try {
    await server.start()
    const operate = (actorId, type, payload, operationId = randomUUID()) =>
      api(server, '/automerge/operations', { actorId, type, payload, operationId })
    const { result: { taskId } } = await operate('alice', 'task.create', { title: 'Author permissions' })
    const added = await operate('alice', 'comment.add', { taskId, text: 'Keep my comment' })
    const payload = { commentId: added.result.commentId, expectedRevisions: [added.operationId] }
    await assert.rejects(operate('builder', 'comment.delete', payload),
      { code: 'FORBIDDEN', message: 'Only the comment author may delete it' })
    assert.equal(server.store.workspace.taskContext(taskId).comments.length, 1)
    const deleted = await operate('alice', 'comment.delete', payload, 'delete-once')
    assert.equal(deleted.savedLocally, true)
    const replay = await operate('alice', 'comment.delete', payload, 'delete-once')
    assert.equal(replay.replayed, true)
    assert.equal(server.store.workspace.taskContext(taskId).comments.length, 0)
  } finally {
    await server.stop()
    await rm(directory, { recursive: true, force: true })
  }
})

it('memoizes prepareDelivery on unchanged persistedHeads while preserving the flush barrier and reconciling edits and deletes', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'pardner-delivery-memo-'))
  const server = service(directory)
  try {
    await server.start()
    const operate = (actorId, type, payload, operationId = randomUUID()) =>
      api(server, '/automerge/operations', { actorId, type, payload, operationId })
    const { result: { taskId } } = await operate('alice', 'task.create', { title: 'Delivery memoization' })
    const firstComment = await operate('alice', 'comment.add', { taskId, text: '@builder first task' })

    let reconcileCalls = 0
    let flushCalls = 0
    const reconcile = server.store.deliveryLedger.reconcile.bind(server.store.deliveryLedger)
    server.store.deliveryLedger.reconcile = (...args) => { reconcileCalls++; return reconcile(...args) }
    const flush = server.store.repo.flush.bind(server.store.repo)
    server.store.repo.flush = (...args) => { flushCalls++; return flush(...args) }

    // First call reconciles once; repeated calls at unchanged heads skip reconcile while still awaiting flush.
    assert.equal((await server.store.pendingDeliveries('builder')).mentions.length, 1)
    assert.equal(reconcileCalls, 1)
    assert.equal(flushCalls, 1)

    assert.equal((await server.store.pendingDeliveries('builder')).mentions.length, 1)
    const claimed = await server.store.claimDelivery({ actorId: 'builder', requestId: 'memo-claim-1' })
    assert.equal(claimed.claimed, true)
    const released = await server.store.releaseDelivery({ actorId: 'builder', mentionId: claimed.mention.id, claimToken: claimed.claimToken })
    assert.equal(released.released, true)
    const reclaimed = await server.store.claimDelivery({ actorId: 'builder', requestId: 'memo-claim-2' })
    const acked = await server.store.acknowledgeDelivery({ actorId: 'builder', mentionId: reclaimed.mention.id, claimToken: reclaimed.claimToken })
    assert.equal(acked.acknowledged, true)
    assert.equal(reconcileCalls, 1, 'unchanged persistedHeads must skip re-reconciliation')
    assert.equal(flushCalls, 6, 'every prepareDelivery call must still cross the persistence flush barrier')

    // Adding a new mention advances persistedHeads and triggers immediate reconciliation.
    const secondComment = await operate('alice', 'comment.add', { taskId, text: '@builder second task' })
    const afterAdd = await server.store.pendingDeliveries('builder')
    assert.equal(afterAdd.mentions.length, 1)
    assert.equal(afterAdd.mentions[0].commentId, secondComment.result.commentId)
    assert.equal(reconcileCalls, 2)
    assert.equal((await server.store.pendingDeliveries('builder')).mentions.length, 1)
    assert.equal(reconcileCalls, 2)

    // Editing a comment to remove the mention tombstones it on the next prepareDelivery.
    await operate('alice', 'comment.edit', {
      commentId: secondComment.result.commentId, text: 'no mention anymore', expectedRevisions: [secondComment.operationId],
    })
    assert.equal((await server.store.pendingDeliveries('builder')).mentions.length, 0)
    assert.equal(reconcileCalls, 3)

    // Deleting a comment with an active mention tombstones it immediately on the next prepareDelivery.
    const thirdComment = await operate('alice', 'comment.add', { taskId, text: '@builder third task' })
    assert.equal((await server.store.pendingDeliveries('builder')).mentions.length, 1)
    assert.equal(reconcileCalls, 4)
    await operate('alice', 'comment.delete', {
      commentId: thirdComment.result.commentId, expectedRevisions: [thirdComment.operationId],
    })
    assert.equal((await server.store.pendingDeliveries('builder')).mentions.length, 0)
    assert.equal(reconcileCalls, 5)
    assert.ok(firstComment.operationId)

    // GET /automerge/actors follows the same auth and workspace-mismatch admission rules as /automerge/doc.
    const actorsResponse = await fetch(`http://127.0.0.1:${server.httpPort}/automerge/actors`, {
      headers: { Authorization: `Bearer ${token}` },
    })
    assert.equal(actorsResponse.status, 200)
    const actorsPayload = await actorsResponse.json()
    assert.equal(actorsPayload.success, true)
    assert.deepEqual(actorsPayload.actors, server.store.workspace.actors())

    const unauth = await fetch(`http://127.0.0.1:${server.httpPort}/automerge/actors`)
    assert.equal(unauth.status, 401)
    const wrongWorkspace = await fetch(`http://127.0.0.1:${server.httpPort}/automerge/actors`, {
      headers: { Authorization: `Bearer ${token}`, 'X-Pardner-Workspace': 'other-workspace' },
    })
    assert.equal(wrongWorkspace.status, 409)
  } finally {
    await server.stop()
    await rm(directory, { recursive: true, force: true })
  }
})
