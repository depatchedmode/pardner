import { after, before, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter, once } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import net from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomBytes, randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import { cbor, parseAutomergeUrl } from '@automerge/automerge-repo'
import { WebSocket, WebSocketServer } from 'ws'
import AutomergeSyncServer from '../automerge-sync-server.js'
import { CLIENT_API } from '../lib/client-identity.js'
import { startClient } from '../lib/client-service.js'
import { DownloadClient } from '../lib/first-download-session.js'
import { joinApproved } from '../support/enrollment.js'
import { admitMembers, advertiseRoutes, handshakeSocket, hubRuntime, testProject } from '../support/machines.js'

// A connection on which bytes arrive is alive, however long one message takes; one on which nothing arrives is not.
// Another machine reaches a hub through the hub's own client, which passes on only whole messages, so the hub's side
// is checked both through that client and at the project runtime itself.

/** Hub pings go out every 5 s, and a socket on which three of them brought nothing back is cut. */
const PING_MS = 5000

async function eventually(check, message, timeout = 20000) {
  const deadline = performance.now() + timeout
  for (;;) {
    const value = await check()
    if (value) return value
    assert.ok(performance.now() < deadline, message)
    await delay(50)
  }
}

/**
 * A TCP route to a hub, whose port is set once the hub listens. Bytes toward the hub can be slowed to `rate` a second,
 * or both directions held back without a close, as when a laptop loses its Wi-Fi. `links` has one per caller's port.
 */
async function slowRoute() {
  const route = { target: null, links: new Map() }
  const open = new Set()
  const server = net.createServer(near => {
    const far = net.connect(route.target, '127.0.0.1')
    const link = { rate: Infinity, silent: false, lastByteAt: 0, waiting: 0 }
    link.closed = new Promise(resolve => far.once('close', () => resolve(performance.now())))
    route.links.set(near.remotePort, link)
    open.add(near)
    let queue = Buffer.alloc(0)
    const pass = bytes => { link.lastByteAt = performance.now(); far.write(bytes) }
    const timer = setInterval(() => {
      if (link.silent || !queue.length) return
      const part = queue.subarray(0, link.rate / 10)
      queue = queue.subarray(part.length)
      link.waiting = queue.length
      pass(part)
    }, 100)
    near.on('data', bytes => { if (link.rate === Infinity) pass(bytes); else queue = Buffer.concat([queue, bytes]) })
    far.on('data', bytes => { if (!link.silent) near.write(bytes) })
    for (const socket of [near, far]) {
      socket.on('error', () => {})
      socket.on('close', () => { clearInterval(timer); open.delete(near); near.destroy(); far.destroy() })
    }
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  return Object.assign(route, { port: server.address().port, close: () => { for (const socket of open) socket.destroy(); server.close() } })
}

/** A member from before messages went out in pieces: one frame each, and no pong the hub did not ask for. */
function asOlderMember(socket) {
  const { send, pong } = socket
  let held = []
  socket.send = (data, { fin = true } = {}) => {
    held.push(data)
    if (!fin) return
    send.call(socket, Buffer.concat(held), { binary: true })
    held = []
  }
  socket.pong = (...args) => { if (!held.length) pong.apply(socket, args) }
}

/** Takes 23 s, longer than the hub waits for an answer. */
const longBytes = 230000, slowRate = 10000

/** A hub reached at its project runtime, as `{ route, url, projectId, keys, documentId, duplicates, stop }`. */
async function runtimeHub(root, members) {
  const project = testProject({ members })
  const server = new AutomergeSyncServer({ store: hubRuntime(join(root, 'runtime-hub'), { actors: [{ id: 'alice', handle: 'alice', kind: 'human' }], project }),
    env: {}, apiToken: randomUUID(), httpPort: 0, wsPort: 0, logger: {} })
  await server.start()
  await admitMembers(server.store, project)
  const route = await slowRoute()
  route.target = server.wsPort
  const url = `ws://127.0.0.1:${route.port}/automerge`
  advertiseRoutes(server, { ws: [url] })
  return { server, route, url, projectId: project.projectId, keys: project.keys, documentId: server.store.docHandle.documentId,
    duplicates: async () => server.store.status().duplicateMachines,
    stop: async () => { route.close(); await server.stop() } }
}

/** The same through a hosting client, with machines that joined it. */
async function clientHub(root, members) {
  const route = await slowRoute()
  const start = async (name, publicUrl) => {
    const client = await startClient({ directory: join(root, name), port: 0, publicUrl, deviceName: name, gitDirectory: root })
    const call = async (path, body) => {
      const response = await fetch(`${client.url}${CLIENT_API}${path}`, { method: body === undefined ? 'GET' : 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${client.registry.read().operatorToken}` }, ...(body ? { body: JSON.stringify(body) } : {}) })
      const result = await response.json()
      if (!response.ok) throw Object.assign(new Error(JSON.stringify(result)), { code: result.code })
      return result
    }
    await call('/identity', { name, email: `${name}@example.test`, operationId: 'identity' })
    return { client, call }
  }
  const alice = await start('alice', `http://127.0.0.1:${route.port}`)
  route.target = Number(new URL(alice.client.url).port)
  const { project } = await alice.call('/projects', { name: 'Slow links', operationId: 'create' })
  const keys = []
  for (let index = 0; index < members; index++) {
    const { invitation } = await alice.call(`/projects/${project.id}/invites`, { purpose: 'human', operationId: `invite-${index}` })
    const member = await start(`member-${index}`)
    await joinApproved({ join: body => member.call('/join', body), approver: alice.call, invitation, operationId: 'join' })
    keys.push(member.client.registry.machineKey)
    await member.client.stop()
  }
  const { url: documentUrl } = await alice.call(`/projects/${project.id}/api/automerge/url`)
  return { alice, route, url: `ws://127.0.0.1:${route.port}${CLIENT_API}/replica/${project.id}/native`, projectId: project.id, keys,
    documentId: parseAutomergeUrl(documentUrl).documentId,
    duplicates: async () => (await alice.call(`/projects/${project.id}/api/automerge/status`)).duplicateMachines,
    stop: async () => { route.close(); await alice.client.stop() } }
}

/** A joined member machine, with the link it uses. */
async function member(hub, index, { join: joins = true } = {}) {
  const key = hub.keys[index]
  const socket = await handshakeSocket(hub.url, { key, projectId: hub.projectId, records: [] })
  const link = hub.route.links.get(socket._socket.localPort)
  socket.on('error', () => {})
  if (joins) {
    const senderId = socket.peerIdFor(randomUUID())
    const greeted = once(socket, 'protected-frame')
    socket.sendSync(cbor.encode({ type: 'join', senderId, supportedProtocolVersions: ['1'] }))
    const targetId = cbor.decode((await greeted)[0].payload).senderId
    socket.sendLong = () => socket.sendSync(cbor.encode({ type: 'ephemeral', senderId, targetId, documentId: hub.documentId,
      sessionId: 'slow', count: 1, data: cbor.encode(new Uint8Array(longBytes)) }))
  }
  return { socket, link }
}

/** Starts an unfinished frame and adds a byte to it every 200 ms, until `socket` closes. */
function trickle(socket) {
  socket._socket.write(Buffer.from([0x82, 0xfe, 0x40, 0x00, 0, 0, 0, 0]))
  const timer = setInterval(() => socket._socket.write(Buffer.alloc(1)), 200)
  socket.once('close', () => clearInterval(timer))
}

describe('a slow link', { concurrency: true, timeout: 120000 }, () => {
  let root
  const hubs = {}
  before(async () => {
    root = await mkdtemp(join(tmpdir(), 'pardner-slow-link-'))
    Object.assign(hubs, { runtime: await runtimeHub(root, 4), client: await clientHub(root, 4) })
  })
  after(async () => {
    for (const hub of Object.values(hubs)) await hub.stop()
    await rm(root, { recursive: true, force: true })
  })

  for (const [name, through] of [['runtime', 'at the project runtime'], ['client', 'through the hosting client']]) {
    it(`keeps a member whose message takes longer to arrive than the hub waits for an answer, ${through}`, async () => {
      const { socket, link } = await member(hubs[name], 0)
      asOlderMember(socket)
      link.rate = slowRate
      const began = performance.now()
      socket.sendLong()
      const arrived = once(socket, 'pong')
      socket.ping('after the message')
      await Promise.race([arrived, link.closed.then(() => assert.fail(`cut with ${link.waiting} bytes to go`))])
      assert.ok(performance.now() - began > 4 * PING_MS, 'the message arrived within the limit')
      assert.equal(socket.readyState, WebSocket.OPEN)
      socket.terminate()
    })

    it(`notices a link that goes silent in the middle of a message, ${through}`, async () => {
      const { socket, link } = await member(hubs[name], 1)
      asOlderMember(socket)
      link.rate = slowRate
      socket.sendLong()
      await delay(7000)
      link.silent = true
      const silence = await link.closed - link.lastByteAt
      assert.ok(silence > 3 * PING_MS - 500 && silence < 4 * PING_MS + 1000, `cut after ${Math.round(silence)} ms`)
      socket.terminate()
    })

    it(`gives a machine that trickles bytes no longer to prove its key or to join, ${through}`, async () => {
      const unproven = new WebSocket(hubs[name].url)
      unproven.on('error', () => {})
      await once(unproven, 'open')
      const opened = performance.now()
      trickle(unproven)
      const { socket } = await member(hubs[name], 2, { join: false })
      const proved = performance.now()
      trickle(socket)
      await once(socket, 'close')
      assert.ok(performance.now() - proved < 6000, 'the join deadline moved')
      await once(unproven, 'close')
      assert.ok(performance.now() - opened < 11000, 'the handshake deadline moved')
    })

    it(`decides about a second session only once the first one's message has arrived, ${through}`, async () => {
      const first = await member(hubs[name], 3)
      asOlderMember(first.socket)
      first.link.rate = slowRate
      first.socket.sendLong()
      await delay(500)
      const second = await member(hubs[name], 3)
      while (first.link.waiting > slowRate) {
        assert.equal(first.socket.readyState, WebSocket.OPEN, `cut with ${first.link.waiting} bytes to go`)
        assert.deepEqual(await hubs[name].duplicates(), [], 'bytes on their way do not prove a second live copy')
        await delay(500)
      }
      const report = await eventually(async () => (await hubs[name].duplicates())[0], 'the duplicate was never reported')
      assert.equal(report.sessions, 2)
      assert.equal(first.socket.readyState, WebSocket.OPEN)
      assert.equal(second.socket.readyState, WebSocket.OPEN)
      first.socket.terminate()
      second.socket.terminate()
    })
  }

  it('the hosting client asks a member between the pieces of a long message, and answers the runtime when any bytes arrive', async t => {
    const { alice } = hubs.client
    const { project } = await alice.call('/projects', { name: 'Relay', operationId: 'create-relay' })
    const runtime = await alice.client.runtime(alice.client.project(project.id))
    const { wsPort } = runtime.connection
    const server = new WebSocketServer({ port: 0, host: '127.0.0.1' })
    await once(server, 'listening')
    runtime.connection.wsPort = server.address().port
    t.after(async () => {
      runtime.connection.wsPort = wsPort
      for (const socket of server.clients) socket.terminate()
      await new Promise(resolve => server.close(resolve))
    })
    const connected = once(server, 'connection')
    const machine = new WebSocket(`${alice.client.url.replace(/^http/, 'ws')}${CLIENT_API}/replica/${project.id}/native`, { autoPong: false })
    await once(machine, 'open')
    const [upstream] = await connected
    const answers = []
    upstream.on('pong', data => answers.push(data.toString()))

    let pings = 0
    machine.on('ping', () => { pings++ })
    const message = randomBytes(100000)
    const received = once(machine, 'message')
    upstream.send(message)
    const [data, binary] = await received
    assert.ok(binary && data.equals(message))
    assert.equal(pings, Math.ceil(message.length / 16384) - 1)
    const hello = once(machine, 'message')
    upstream.send('{"type":"hello-reply"}')
    assert.deepEqual((await hello).map(String), ['{"type":"hello-reply"}', 'false'])

    upstream.ping('asked')
    await once(machine, 'ping')
    await delay(300)
    assert.deepEqual(answers, [], 'a silent machine was answered for')
    trickle(machine)
    await eventually(() => answers.length, 'the arriving bytes did not count as an answer')
    await delay(700)
    assert.deepEqual(answers, [''], 'one answer to one ping, and not the one that only the machine can give')
    machine.terminate()
  })
})

/** Holds up this process, and so every hub in it, for `ms`. */
function stall(ms) {
  const until = performance.now() + ms
  while (performance.now() < until) { /* Nothing is read meanwhile. */ }
}

it('a hub that was busy for longer than its limits first reads the answers that wait', { timeout: 60000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'pardner-busy-hub-'))
  const hub = await runtimeHub(root, 1)
  // Straight to the hub: the route runs in this process too, and would hold the answers up itself.
  hub.url = `ws://127.0.0.1:${hub.server.wsPort}/automerge`
  try {
    const { socket } = await member(hub, 0)
    // Only the third ping is answered, and the hub, busy from then on, has not read that when it would cut.
    socket.pong = () => {}
    for (let count = 0; count < 3; count++) await Promise.race([once(socket, 'ping'), once(socket, 'close')])
    delete socket.pong
    socket.pong()
    stall(PING_MS + 500)
    await delay(500)
    assert.equal(socket.readyState, WebSocket.OPEN, 'the hub cut a member whose answer it had not read')
    socket.on('ping', data => { if (data.length) stall(3500) })
    const copy = await member(hub, 0)
    await eventually(async () => (await hub.duplicates()).length, 'the first session was cut instead of reported')
    assert.equal(socket.readyState, WebSocket.OPEN)
    copy.socket.terminate()
    socket.terminate()
  } finally {
    await hub.stop()
    await rm(root, { recursive: true, force: true })
  }
})

it('a copy that keeps reconnecting leaves nothing behind on the session the hub asks about it', { timeout: 60000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'pardner-probed-hub-'))
  const hub = await runtimeHub(root, 1)
  try {
    const { socket } = await member(hub, 0)
    const [session] = hub.server.syncSessions.get(hub.keys[0].machineId)
    const listeners = () => ['close', 'pong'].map(name => session.listenerCount(name))
    const reports = () => hub.server.securityCounters.duplicateMachine ?? 0
    const [closes, pongs] = listeners()
    for (let count = 1; count <= 3; count++) {
      const copy = await member(hub, 0)
      await eventually(() => reports() === count, 'the duplicate was not reported')
      copy.socket.terminate()
      await eventually(() => hub.server.syncSessions.get(hub.keys[0].machineId).size === 1, 'the copy never left')
      assert.deepEqual(listeners(), [closes, pongs], `after ${count} answered probes`)
    }
    // Nor do probes add up while the answer is held back, as it is behind a long message.
    const answer = socket.pong, held = []
    socket.pong = (...args) => { held.push(args) }
    const copies = [await member(hub, 0), await member(hub, 0), await member(hub, 0)]
    assert.deepEqual(listeners(), [closes + 1, pongs + 1], 'one probe for all of them')
    delete socket.pong
    await eventually(() => held.length, 'the hub never asked')
    for (const args of held) answer.apply(socket, args)
    await eventually(() => listeners().join() === [closes, pongs].join(), 'the answer did not end the probe')
    assert.equal(socket.readyState, WebSocket.OPEN)
    for (const copy of copies) copy.socket.terminate()
    socket.terminate()
  } finally {
    await hub.stop()
    await rm(root, { recursive: true, force: true })
  }
})

it('parts may take as long as they need while they arrive, and pings alone do not keep them waiting', { timeout: 10000 }, async () => {
  const wire = new EventEmitter()
  let cut = false
  const socket = Object.assign(new EventEmitter(), { pong() {}, terminate() { cut = true; socket.emit('close') } })
  const client = new DownloadClient({ frames: { socket, attach() {}, send() {} } }, wire, { partDeadlineMs: 300 })
  const parts = Promise.allSettled([client.part('manifest', 0), client.part('manifest', 1)])
  for (let index = 0; index < 8; index++) {
    await delay(100)
    wire.emit('data', Buffer.alloc(16384))
  }
  assert.equal(cut, false, 'cut although bytes were arriving')
  const stalled = performance.now()
  while (!cut && performance.now() - stalled < 2000) {
    wire.emit('data', Buffer.of(0x89, 0))
    await delay(50)
  }
  assert.ok(cut, 'pings kept a stalled part waiting')
  assert.deepEqual((await parts).map(({ status }) => status), ['rejected', 'rejected'])
})
