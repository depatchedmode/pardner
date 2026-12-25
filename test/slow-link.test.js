import { it } from 'node:test'
import assert from 'node:assert/strict'
import { randomBytes, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { WebSocket, WebSocketServer } from 'ws'
import AutomergeSyncServer from '../automerge-sync-server.js'
import { startClient } from '../lib/client-service.js'
import { CLIENT_API } from '../lib/client-identity.js'
import { DownloadClient } from '../lib/first-download-session.js'
import { HubNetworkAdapter } from '../lib/native-network.js'
import { initiateHandshake, progressDeadline, respondHandshake } from '../lib/machine-handshake.js'
import { NetworkGate } from '../support/acceptance/network-gate.js'
import { joinApproved } from '../support/enrollment.js'
import { admitMembers, advertiseRoutes, handshakeSocket, hubRuntime, replicaRuntime, testProject } from '../support/machines.js'

// A connection that is slow but moving is never cut: a long message holds pings and pongs back for longer than they are
// apart, and one cut in the middle is sent again from its start, so sync over such a link would never finish.

const actors = [{ id: 'alice', handle: 'alice', kind: 'human' }]
/** A quarter of 1 Mbps. Each direction below then carries one message of about 400 KB, compressed, for 13 seconds. */
const SLOW = 30 * 1024
const BACKLOG = 42

async function until(check, ms, message) {
  const end = Date.now() + ms
  while (!await check()) {
    assert.ok(Date.now() < end, typeof message === 'function' ? message() : message)
    await delay(50)
  }
}

/** One side's work while the two were apart. */
async function backlog(write, name) {
  for (let i = 0; i < BACKLOG; i++) await write({ title: `${name} ${i}`, description: randomBytes(9000).toString('base64') })
}

it('a member and its hub exchange long backlogs over a slow link on one connection', { timeout: 120000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'pardner-slow-link-'))
  const hub = new AutomergeSyncServer({ store: hubRuntime(join(root, 'hub'), { actors }), env: {}, apiToken: randomUUID(), httpPort: 0, wsPort: 0, logger: {} })
  let gate, replica
  t.after(async () => {
    await replica?.close()
    await gate?.close()
    await hub.stop()
    await rm(root, { recursive: true, force: true })
  })
  await hub.start()
  const project = await admitMembers(hub.store)
  gate = await new NetworkGate({ httpUrl: `http://127.0.0.1:${hub.httpPort}`, wsUrl: `ws://127.0.0.1:${hub.wsPort}` }).start()
  advertiseRoutes(hub, { http: [gate.httpUrl], ws: [gate.wsUrl] })
  replica = replicaRuntime(join(root, 'replica'), project, 0, { hubUrl: gate.httpUrl, hubWsUrl: gate.wsUrl, actors, retryMs: 200 })
  await replica.init()
  const synced = () => replica.status().hubConnected && !replica.status().syncPending
  await until(synced, 20000, 'the member never synced')
  gate.partition()
  await until(() => !replica.status().hubConnected, 5000, 'the member kept a closed socket')
  const create = runtime => payload => runtime.execute({ operationId: randomUUID(), actorId: 'alice', type: 'task.create', payload })
  await backlog(create(replica), 'member')
  await backlog(create(hub.store), 'hub')
  gate.throttle(SLOW)
  gate.partition(false)
  await until(() => replica.status().hubConnected, 10000, 'the member never came back')
  let cuts = 0
  replica.adapter.on('transport-state', ({ state }) => { if (state === 'offline') cuts++ })
  const began = performance.now()
  await until(() => synced() && Object.keys(hub.store.getDoc().tasks).length === 2 * BACKLOG
    && Object.keys(replica.getDoc().tasks).length === 2 * BACKLOG, 60000, () => `the backlogs never crossed; the connection was cut ${cuts} times`)
  assert.equal(cuts, 0, 'the connection was cut while it was moving')
  assert.ok(performance.now() - began > 21000, 'the link was too fast to test the hub’s keepalive')
})

it('a joining client and its host exchange long backlogs over a slow link, through the host’s client', { timeout: 180000 }, async t => {
  const gate = await new NetworkGate({ httpUrl: 'http://127.0.0.1:9' }).start()
  t.after(() => gate.close())
  const person = async (name, options = {}) => {
    const directory = await mkdtemp(join(tmpdir(), 'pardner-slow-client-'))
    const client = await startClient({ directory, port: 0, deviceName: `${name} laptop`, gitDirectory: directory, ...options })
    t.after(async () => { await client.stop(); await rm(directory, { recursive: true, force: true }) })
    const call = async (path, body) => {
      const response = await fetch(`${client.url}${CLIENT_API}${path}`, { method: body === undefined ? 'GET' : 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${client.registry.read().operatorToken}` },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }) })
      const result = await response.json()
      if (!response.ok) throw Object.assign(new Error(JSON.stringify(result)), { code: result.code })
      return result
    }
    await call('/identity', { name, email: `${name.toLowerCase()}@example.test`, operationId: 'identity' })
    return { client, call }
  }
  const alice = await person('Alice', { publicUrl: gate.httpUrl })
  gate.retarget({ httpUrl: alice.client.url })
  const bob = await person('Bob')
  const { project } = await alice.call('/projects', { name: 'Slow link', operationId: 'create' })
  const { invitation } = await alice.call(`/projects/${project.id}/invites`, { purpose: 'human', operationId: 'invite' })
  await joinApproved({ join: body => bob.call('/join', body), approver: alice.call, invitation, operationId: 'join' })
  const api = `/projects/${project.id}/api/automerge`
  const status = () => bob.call(`${api}/status`)
  await until(async () => { const { hubConnected, syncPending } = await status(); return hubConnected && !syncPending }, 20000, 'Bob never synced')
  gate.partition()
  await until(async () => !(await status()).hubConnected, 5000, 'Bob’s replica kept a closed socket')
  const create = who => payload => who.call(`${api}/operations`, { operationId: randomUUID(), type: 'task.create', payload })
  await backlog(create(bob), 'Bob')
  await backlog(create(alice), 'Alice')
  gate.throttle(SLOW)
  let dials = 0
  gate.http.on('upgrade', () => { dials++ })
  gate.partition(false)
  const tasks = async who => Object.keys((await who.call(`${api}/doc`)).doc.tasks).length
  await until(async () => await tasks(alice) === 2 * BACKLOG && await tasks(bob) === 2 * BACKLOG, 90000, () => `the backlogs never crossed in ${dials} connections`)
  assert.equal(dials, 1, 'the connection was cut while it was moving')
})

it('a hub still drops a machine that goes silent, and keeps one that is heard only by its bytes', { timeout: 20000 }, async t => {
  const project = testProject({ members: 2 })
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 })
  await once(server, 'listening')
  const route = `ws://127.0.0.1:${server.address().port}/`
  const hub = new HubNetworkAdapter(server, project.owner.machineId, () => true, { pingMs: 100 })
  hub.connect('hub', {})
  t.after(async () => { hub.disconnect(); await new Promise(resolve => server.close(resolve)) })
  server.on('connection', (socket, request) => {
    hub.watch(socket, request.socket)
    void respondHandshake(socket, { projectId: project.projectId, key: project.owner, role: 'hub', acceptRoute: () => true,
      admit: async () => ({ records: project.all }) }).then(({ frames, initiator }) => hub.admit(frames, initiator.machineId)).catch(() => socket.terminate())
  })
  const member = index => handshakeSocket(route, { key: project.keys[index], projectId: project.projectId, records: project.all, socketOptions: { autoPong: false } })
  const [silent, slow] = await Promise.all([member(0), member(1)])
  let slowClosed = false
  slow.once('close', () => { slowClosed = true })
  const started = performance.now()
  // One frame whose bytes arrive slowly: no pong fits between them, and the hub's ws reports nothing until the last.
  const trickle = (async () => {
    slow._socket.write(Buffer.of(0x82, 0xfe, 0x40, 0x00, 0, 0, 0, 0))
    for (let index = 0; index < 20; index++) { slow._socket.write(Buffer.alloc(16)); await delay(50) }
  })()
  await once(silent, 'close')
  assert.ok(performance.now() - started > 250, 'the silent machine was given less than three pings')
  assert.equal(slowClosed, false)
  await trickle
  assert.equal(slowClosed, false, 'the hub cut a machine whose bytes were still arriving')
  await once(slow, 'close')
})

it('a part deadline counts from the last bytes, not from the request', { timeout: 20000 }, async t => {
  const project = testProject()
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 })
  await once(server, 'listening')
  t.after(() => { for (const socket of server.clients) socket.terminate(); return new Promise(resolve => server.close(resolve)) })
  const route = `ws://127.0.0.1:${server.address().port}/`
  let hubSocket
  server.on('connection', socket => {
    hubSocket = socket
    void respondHandshake(socket, { projectId: project.projectId, key: project.owner, role: 'hub', acceptRoute: () => true, phases: ['download'],
      admit: async () => ({ records: project.all }) }).then(({ frames }) => frames.attach(() => {})).catch(() => {})
  })
  const socket = new WebSocket(route)
  let wire
  socket.once('upgrade', response => { wire = response.socket })
  await once(socket, 'open')
  const welcome = await initiateHandshake(socket, { key: project.keys[0], projectId: project.projectId, route, role: 'replica', phase: 'download',
    knownRecords: () => project.all, received: () => wire.bytesRead })
  const client = new DownloadClient(welcome, { partDeadlineMs: 300 })
  let failed = null
  const started = performance.now()
  const part = client.part('manifest', 0).catch(error => { failed = performance.now() - started })
  hubSocket._socket.write(Buffer.of(0x82, 126, 0x80, 0x00))
  for (let index = 0; index < 12; index++) { hubSocket._socket.write(Buffer.alloc(2048)); await delay(100) }
  assert.equal(failed, null, 'the session was cut while its part was arriving')
  await part
  assert.ok(failed > 1200 && failed < 3000, `a stalled part ended the session after ${failed} ms`)
})

it('a machine cannot stretch the hub’s handshake deadline by sending slowly', { timeout: 20000 }, async t => {
  const project = testProject()
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 })
  await once(server, 'listening')
  t.after(() => { for (const socket of server.clients) socket.terminate(); return new Promise(resolve => server.close(resolve)) })
  const refused = new Promise(resolve => server.on('connection', socket => respondHandshake(socket, { projectId: project.projectId, key: project.owner,
    role: 'hub', acceptRoute: () => true, timeoutMs: 300, admit: async () => assert.fail('admitted') }).catch(resolve)))
  const socket = new WebSocket(`ws://127.0.0.1:${server.address().port}/`)
  socket.on('error', () => {})
  await once(socket, 'open')
  const started = performance.now()
  socket._socket.write(Buffer.of(0x81, 0xfe, 0xff, 0xff, 0, 0, 0, 0))
  const trickle = setInterval(() => { if (!socket._socket?.destroyed) socket._socket?.write(Buffer.alloc(2048, 0x20)) }, 50)
  assert.equal((await refused).code, 'HANDSHAKE_TIMEOUT')
  clearInterval(trickle)
  assert.ok(performance.now() - started < 1000)
})

it('pings alone do not extend a deadline', async () => {
  let bytes = 0
  const started = performance.now()
  const pings = setInterval(() => { bytes += 6 }, 10)
  await new Promise(resolve => progressDeadline(200, () => bytes, resolve))
  clearInterval(pings)
  assert.ok(performance.now() - started < 1000)
})
