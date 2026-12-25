import { it } from 'node:test'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createHash } from 'node:crypto'
import { createServer } from 'node:http'
import { setTimeout as delay } from 'node:timers/promises'
import { WebSocketServer } from 'ws'
import { HubNetworkAdapter } from '../lib/native-network.js'
import { noteArrivals } from '../lib/socket-liveness.js'
import { Workspace } from '../lib/workspace.js'
import { DurableRepo } from '../lib/durable-repo.js'
import { NodeFSStorageAdapter } from '../lib/nodefs-storage-adapter.js'
import { TicketNetworkAdapter } from '../lib/ticket-network-adapter.js'
import { initiateHandshake, respondHandshake } from '../lib/machine-handshake.js'
import { admitMembers, projectFor, testProject } from '../support/machines.js'
import {
  withStartedServer, createTask, createTempDir, cleanupTempDir,
  nativeAutomergeWsUrl, waitFor,
} from '../support/resources.js'

it('renews its ticket after a stalled handshake and connects without restarting', { timeout: 5000 }, async () => {
  const server = createServer()
  const sockets = new Set()
  const native = new WebSocketServer({ noServer: true })
  const project = testProject()
  const hubAdapter = new HubNetworkAdapter(native, project.owner.machineId, () => true)
  hubAdapter.connect('hub-peer', {})
  server.on('connection', socket => {
    sockets.add(socket)
    socket.on('close', () => sockets.delete(socket))
  })
  let upgrades = 0
  server.on('upgrade', (request, socket, head) => {
    if (++upgrades > 1) native.handleUpgrade(request, socket, head, connection => {
      void respondHandshake(connection, { projectId: project.projectId, key: project.owner, role: 'hub',
        acceptRoute: () => true, admit: async () => ({ records: project.all }) })
        .then(({ frames, initiator }) => hubAdapter.admit(frames, initiator.machineId))
        .catch(() => connection.terminate())
    })
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const tickets = []
  const adapter = new TicketNetworkAdapter({ retryMs: 20, connectTimeoutMs: 100, getUrl: async () => {
    const ticket = `ticket-${tickets.length}`
    tickets.push(ticket)
    return `ws://127.0.0.1:${server.address().port}/?ticket=${ticket}`
  }, handshake: (socket, signal) => initiateHandshake(socket, { key: project.keys[0], projectId: project.projectId, role: 'replica',
    route: socket.url, signal }) })
  try {
    adapter.connect('replica-peer', {})
    await waitFor(() => adapter.state === 'connected')
    assert.equal(upgrades, 2)
    assert.deepEqual(tickets, ['ticket-0', 'ticket-1'])
    assert.equal(adapter.child.socket.readyState, 1)
  } finally {
    adapter.disconnect()
    hubAdapter.disconnect()
    for (const socket of sockets) socket.destroy()
    await new Promise(resolve => native.close(resolve))
    await new Promise(resolve => server.close(resolve))
  }
})

it('dials at once when the hub answers elsewhere, and only once between the dials of the backoff', { timeout: 10000 }, async () => {
  let dials = 0
  const adapter = new TicketNetworkAdapter({ retryMs: 300, getUrl: async () => { dials++; throw new Error('No sockets on this route') },
    handshake: () => assert.fail('No socket opens') })
  try {
    adapter.hubAnswered()
    assert.equal(dials, 0, 'an adapter that was never started does not dial')
    adapter.connect('replica', {})
    await waitFor(() => adapter.state === 'offline')
    assert.equal(dials, 1)
    adapter.hubAnswered()
    await waitFor(() => dials === 2 && adapter.state === 'offline')
    for (let index = 0; index < 5; index++) { adapter.hubAnswered(); await delay(10) }
    assert.equal(dials, 2, 'further answers wait for the backoff')
    await waitFor(() => dials === 3 && adapter.state === 'offline')
    adapter.hubAnswered()
    await waitFor(() => dials === 4)
  } finally { adapter.disconnect() }
  adapter.hubAnswered()
  await delay(20)
  assert.equal(dials, 4, 'a stopped adapter does not dial')
})

it('shuts down safely while a WebSocket handshake is still pending', { timeout: 5000 }, async () => {
  const directory = createTempDir('pardner-handshake-')
  const server = createServer()
  const sockets = new Set()
  server.on('connection', socket => {
    sockets.add(socket)
    socket.on('close', () => sockets.delete(socket))
  })
  server.on('upgrade', () => {})
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const adapter = new TicketNetworkAdapter({ getUrl: async () => `ws://127.0.0.1:${server.address().port}/`,
    handshake: () => assert.fail('The socket never opens') })
  const repo = new DurableRepo({ storage: new NodeFSStorageAdapter(directory), network: [adapter] })
  try {
    await waitFor(() => adapter.child?.socket?.readyState === 0)
    await repo.shutdown()
    assert.equal(adapter.state, 'offline')
  } finally {
    await repo.shutdown()
    for (const socket of sockets) socket.destroy()
    await new Promise(resolve => server.close(resolve))
    cleanupTempDir(directory)
  }
})

it('a slow sealed welcome can finish within the handshake budget while local readiness stays independent', { timeout: 15000 }, async () => {
  const project = testProject()
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 })
  await once(server, 'listening')
  const route = `ws://127.0.0.1:${server.address().port}/`
  const hub = new HubNetworkAdapter(server, project.owner.machineId, () => true)
  hub.connect('hub', {})
  const slow = new AbortController()
  let dials = 0
  server.on('connection', (socket, request) => {
    dials++
    noteArrivals(socket, request.socket)
    void respondHandshake(socket, { projectId: project.projectId, key: project.owner, role: 'hub', acceptRoute: () => true,
      admit: async () => { await delay(5200, undefined, { signal: slow.signal }); return { records: project.all } } })
      .then(({ frames, initiator }) => hub.admit(frames, initiator.machineId)).catch(() => socket.terminate())
  })
  const adapter = new TicketNetworkAdapter({ getUrl: async () => route,
    handshake: (socket, signal) => initiateHandshake(socket, { key: project.keys[0], projectId: project.projectId, route, role: 'replica', timeoutMs: null, signal }) })
  try {
    adapter.connect('replica', {})
    await adapter.whenReady()
    assert.equal(adapter.state, 'connecting')
    await once(adapter, 'peer-candidate', { signal: AbortSignal.timeout(8000) })
    assert.equal(adapter.state, 'connected')
    assert.equal(dials, 1)
  } finally {
    slow.abort()
    adapter.disconnect()
    hub.disconnect()
    await new Promise(resolve => server.close(resolve))
  }
})

/** Runs `run` with a hub that sends no pings of its own but answers them, and a member connected to it with a short silence limit. */
async function withQuietHub(run) {
  const project = testProject()
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 })
  await once(server, 'listening')
  const route = `ws://127.0.0.1:${server.address().port}/`
  const hub = new HubNetworkAdapter(server, project.owner.machineId, () => true)
  Object.assign(hub, { peerId: 'hub', wireId: `${project.owner.machineId}/hub`, peerMetadata: {} })
  const sockets = []
  server.on('connection', socket => {
    sockets.push(socket)
    void respondHandshake(socket, { projectId: project.projectId, key: project.owner, role: 'hub', acceptRoute: () => true,
      admit: async () => ({ records: project.all }) })
      .then(({ frames, initiator }) => hub.admit(frames, initiator.machineId)).catch(() => socket.terminate())
  })
  const adapter = new TicketNetworkAdapter({ silenceMs: 300, retryMs: 60000, getUrl: async () => route,
    handshake: (socket, signal) => initiateHandshake(socket, { key: project.keys[0], projectId: project.projectId, route, role: 'replica', signal }) })
  try {
    adapter.connect('replica', {})
    await waitFor(() => adapter.state === 'connected')
    await run({ adapter, socket: sockets[0], sockets })
  } finally {
    adapter.disconnect()
    hub.disconnect()
    await new Promise(resolve => server.close(resolve))
  }
}

it('drops a hub that pings and then goes silent', { timeout: 5000 }, () => withQuietHub(async ({ adapter, socket }) => {
  const states = []
  adapter.on('transport-state', state => states.push(state))
  let asked = 0
  adapter.child.socket.ping = () => { asked++ }
  for (let index = 0; index < 6; index++) { socket.ping(); await delay(100) }
  assert.equal(adapter.state, 'connected', 'pings keep the connection')
  assert.equal(asked, 0, 'a hub that pings is not asked')
  await waitFor(() => adapter.state === 'offline')
  assert.equal(asked, 1)
  assert.deepEqual(states.map(({ state, error, code }) => ({ state, error, code })), [{ state: 'offline', error: 'The hub stopped answering', code: null }])
}))

it('keeps an idle connection over a route that passes no pings on, by asking', { timeout: 5000 }, () => withQuietHub(async ({ adapter, socket, sockets }) => {
  let asked = 0
  socket.on('ping', () => { asked++ })
  await delay(1500)
  assert.equal(adapter.state, 'connected')
  assert.equal(sockets.length, 1)
  assert.ok(asked >= 2, `asked ${asked} times`)
}))

it('keeps a hub whose long message is still arriving, though no ping fits between its parts', { timeout: 5000 }, () => withQuietHub(async ({ adapter, socket }) => {
  // One frame, sent slowly: ws reports nothing until its last byte, and the hub can answer no ping until then.
  const frame = Buffer.concat([Buffer.of(0x89, 100), Buffer.alloc(100)])
  adapter.child.socket.ping = () => {}
  const arrived = once(adapter.child.socket, 'ping')
  for (let index = 0; index < frame.length; index += 17) {
    socket._socket.write(frame.subarray(index, index + 17))
    await delay(150)
    assert.equal(adapter.state, 'connected', `dropped after ${index} bytes`)
  }
  await arrived
}))

it('answers a hub whose ping waits behind a long message, while that message arrives', { timeout: 10000 }, () => withQuietHub(async ({ socket }) => {
  let answers = 0
  socket.on('pong', () => { answers++ })
  const frame = Buffer.concat([Buffer.of(0x89, 100), Buffer.alloc(100)])
  for (let index = 0; index < frame.length; index += 4) {
    socket._socket.write(frame.subarray(index, index + 4))
    if (index === 100) assert.ok(answers >= 1, 'the hub heard nothing while its message arrived')
    await delay(100)
  }
}))

it('sends pongs inside a long message, so a hub that takes only pongs as a sign of life hears it', { timeout: 5000 }, () => withQuietHub(async ({ adapter, socket }) => {
  let pongs = 0
  socket.on('pong', () => { pongs++ })
  const received = once(socket, 'message')
  const data = new Uint8Array(100000).fill(7)
  adapter.sendFrame({ type: 'ephemeral', targetId: adapter.child.remotePeerId, documentId: 'valid-document', sessionId: 'long', count: 1, data })
  const [message] = await received
  assert.ok(message.length > data.length)
  assert.equal(pongs, Math.ceil(message.length / 16384) - 1)
}))

it('keeps a hub that was heard while this process stalled', { timeout: 5000 }, () => withQuietHub(async ({ adapter, socket }) => {
  adapter.child.socket.ping = () => {}
  await new Promise(resolve => socket.ping(resolve))
  const until = performance.now() + 500
  while (performance.now() < until) { /* Hold the event loop past the limit with a ping unread. */ }
  await delay(80)
  assert.equal(adapter.state, 'connected')
}))

it('reads what arrives together with the upgrade', { timeout: 5000 }, async () => {
  const server = createServer()
  let raw
  server.on('upgrade', (request, socket) => {
    raw = socket
    const accept = createHash('sha1').update(`${request.headers['sec-websocket-key']}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64')
    socket.write(Buffer.concat([Buffer.from(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`),
      Buffer.of(0x89, 0, 0x81, 2), Buffer.from('hi')]))
    socket.on('error', () => {})
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const received = Promise.withResolvers()
  const adapter = new TicketNetworkAdapter({ getUrl: async () => `ws://127.0.0.1:${server.address().port}/`,
    handshake: socket => new Promise(() => socket.on('message', data => received.resolve(data.toString()))) })
  try {
    adapter.connect('replica', {})
    assert.equal(await Promise.race([received.promise, delay(2000)]), 'hi')
  } finally {
    adapter.disconnect()
    raw?.destroy()
    await new Promise(resolve => server.close(resolve))
  }
})

it('native transport runs a fresh machine handshake after repeated disconnects without recreating its Repo', { timeout: 15000 }, async () => {
  await withStartedServer({}, async server => {
    const directory = createTempDir('pardner-renewal-')
    const taskId = await createTask(server)
    const project = await admitMembers(server.store, projectFor(server.store.directory))
    const route = nativeAutomergeWsUrl(server)
    const tickets = []
    // Each attempt proves the member key again over that connection's own nonces.
    const adapter = new TicketNetworkAdapter({ retryMs: 30, getUrl: async () => route,
      handshake: async (socket, signal) => {
        const welcome = await initiateHandshake(socket, { key: project.keys[0], projectId: project.projectId, route, role: 'replica',
          expectRole: 'hub', knownRecords: () => project.all, signal })
        tickets.push(welcome.transcript.responder.nonce)
        return welcome
      } })
    const repo = new DurableRepo({ storage: new NodeFSStorageAdapter(directory), network: [adapter] })
    try {
      const handle = await repo.find(server.store.docHandle.url)
      const workspace = new Workspace({ repo, handle, replicaId: 'ticket-test-replica' })
      for (let index = 0; index < 3; index++) {
        await waitFor(() => adapter.state === 'connected')
        const disconnected = once(adapter, 'peer-disconnected')
        adapter.child.socket.terminate()
        await disconnected
        await workspace.execute({ operationId: `offline-${index}`, actorId: 'builder', type: 'task.update',
          payload: { taskId, updates: { description: `offline-${index}` }, expectedRevisions: { description: workspace.taskContext(taskId).revisions.description } } })
        await waitFor(() => server.store.getDoc().tasks[taskId].description === `offline-${index}`)
      }
      assert.equal(new Set(tickets).size, tickets.length)
      assert.ok(tickets.length >= 4, 'initial connection plus three fresh authenticated connections')
      assert.equal(server.securityCounters.wsUnauthorized, 0)
      // The hub also offers a document this Repo never opened. Let it arrive before shutting down: automerge-repo
      // waits up to 60 s for a document a peer has, and that wait outlives shutdown and then rejects unhandled.
      await Promise.all(Object.values(repo.handles).map(handle => handle.whenReady()))
    } finally {
      await repo.shutdown()
      cleanupTempDir(directory)
    }
  })
})
