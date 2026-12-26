import { it } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { createServer } from 'node:http'
import { createServer as createTcpServer } from 'node:net'
import { once } from 'node:events'
import { performance } from 'node:perf_hooks'
import { setTimeout as delay } from 'node:timers/promises'
import AutomergeSyncServer from '../automerge-sync-server.js'
import { fetchMachineResponse } from '../lib/machine-response.js'
import { admitMembers, advertiseRoutes, hubRuntime, replicaRuntime } from '../support/machines.js'
import { NetworkGate } from '../support/acceptance/network-gate.js'
import { startClient } from '../lib/client-service.js'
import { runClientCommand } from '../lib/client-cli.js'
import { HUB_SILENCE_MS } from '../lib/ticket-network-adapter.js'
import { CLIENT_API } from '../lib/client-identity.js'
import { joinApproved } from '../support/enrollment.js'
import { cli } from '../support/cli-resources.js'

const actors = [{ id: 'alice', handle: 'alice', kind: 'human' }]

it('save checks leave a replaced gateway still serving 502 on its open sockets', { timeout: 30000 },
  t => checkGatewayMove(t, 502, 'text/html', 'Bad Gateway'))

it('save checks leave a replaced gateway returning an unsigned JSON 404', { timeout: 30000 },
  t => checkGatewayMove(t, 404, 'application/json', JSON.stringify({ code: 'NOT_FOUND' })))

async function checkGatewayMove(t, status, contentType, response) {
  const root = await mkdtemp(join(tmpdir(), 'pardner-move-'))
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

  // Like a DNS change, switching the target affects only new TCP connections. The socket
  // carrying native sync is independent and can deliver the edit while HTTP is stuck.
  const old = new WeakSet(), forward = gate.forward.bind(gate)
  let moving = false, switched = false, failures = 0, recovered = 0
  gate.http.keepAliveTimeout = 60000
  gate.http.on('connection', socket => { if (!switched) old.add(socket) })
  t.mock.method(gate, 'forward', (req, res, ...rest) => {
    if (moving && old.has(req.socket)) {
      failures++
      req.resume()
      res.writeHead(status, { 'Content-Type': contentType })
      res.end(response)
      return
    }
    if (switched && req.url.endsWith('/sync-ack')) recovered++
    forward(req, res, ...rest)
  })
  const until = async (condition, message) => {
    const deadline = Date.now() + 8000
    while (!condition()) {
      assert.ok(Date.now() < deadline, message)
      await delay(20)
    }
  }
  replica = replicaRuntime(join(root, 'replica'), project, 0, { hubUrl: gate.httpUrl, hubWsUrl: gate.wsUrl, actors, retryMs: 150 })
  await replica.init()
  await until(() => replica.status().lastSyncedAt && !replica.status().syncPending, 'initial save was never confirmed')
  moving = true
  const edit = await replica.execute({ operationId: randomUUID(), actorId: 'alice', type: 'task.create', payload: { title: 'During the move' } })
  assert.ok(edit.savedLocally && edit.syncPending)
  await until(() => failures && replica.status().acknowledgementError, 'expected a failed save check')
  assert.ok(replica.status().savedLocally && replica.status().syncPending)
  const before = failures
  switched = true
  await until(() => !replica.status().syncPending, 'save checks stayed on the old gateway')
  assert.equal(failures, before)
  assert.ok(recovered > 0)
  assert.equal(replica.status().acknowledgementError, null)
  assert.equal(hub.store.workspace.taskContext(edit.result.taskId).task.title, 'During the move')
}

/** A plain HTTP server standing in for a hub that answers with `handler`; every connection is closed with it. */
async function fakeHub(handler) {
  const server = createServer(handler)
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  return {
    url: `http://127.0.0.1:${server.address().port}/session`,
    close: () => { server.closeAllConnections(); return new Promise(resolve => server.close(resolve)) },
  }
}

const reply = JSON.stringify({ welcome: { records: Array.from({ length: 50 }, (_, index) => ({ index, padding: 'x'.repeat(200) })) } })

/** Headers at once, then `reply` in `parts` pieces `gapMs` apart. */
const trickling = (parts, gapMs) => async (req, res) => {
  res.writeHead(200, { 'Content-Type': 'application/json' })
  const size = Math.ceil(reply.length / parts)
  for (let index = 0; index < parts && !res.destroyed; index++) {
    if (index) await delay(gapMs)
    res.write(reply.slice(index * size, (index + 1) * size))
  }
  res.end()
}

it('a member notices a hub that goes silent without closing, keeps saving, and syncs once it is back', { timeout: 60000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'pardner-silent-hub-'))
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
  const until = async (condition, ms, message) => {
    const started = performance.now()
    while (!condition()) {
      assert.ok(performance.now() - started < ms, message)
      await delay(20)
    }
    return performance.now() - started
  }
  replica = replicaRuntime(join(root, 'replica'), project, 0, { hubUrl: gate.httpUrl, hubWsUrl: gate.wsUrl, actors, retryMs: 150 })
  await replica.init()
  await until(() => replica.status().hubConnected && !replica.status().syncPending, 8000, 'the member never synced')
  const { socket } = replica.adapter.child
  await once(socket, 'ping', { signal: AbortSignal.timeout(8000) })

  gate.silence()
  let closed = false
  socket.once('close', () => { closed = true })
  await delay(HUB_SILENCE_MS - 2000)
  assert.equal(closed, false, 'the gate passed a close on, so the cut was not silent')
  assert.equal(replica.status().hubConnected, true, 'two missed pings are not yet an outage')
  await until(() => !replica.status().hubConnected, 12000, 'the member still trusts a silent hub')
  assert.match(replica.status().syncError, /stopped answering/)
  const edit = await replica.execute({ operationId: randomUUID(), actorId: 'alice', type: 'task.create', payload: { title: 'While the hub slept' } })
  assert.ok(edit.savedLocally && edit.syncPending)

  gate.partition()
  gate.partition(false)
  await until(() => replica.status().hubConnected && !replica.status().syncPending, 20000, 'the member never came back')
  assert.equal(hub.store.workspace.taskContext(edit.result.taskId).task.title, 'While the hub slept')

  // A computer that wakes for a moment can accept a connection and sleep again before its first ping.
  replica.adapter.child.socket.terminate()
  await until(() => !replica.status().hubConnected, 5000, 'the member kept a closed socket')
  let pinged = false
  await until(() => {
    if (!replica.status().hubConnected) return false
    replica.adapter.child.socket.once('ping', () => { pinged = true })
    gate.silence()
    return true
  }, 20000, 'the member never came back')
  await until(() => !replica.status().hubConnected, HUB_SILENCE_MS + 10000, 'the member trusts a hub that slept before its first ping')
  assert.equal(pinged, false)
})

it('a member that waits to redial reconnects as soon as the hub answers a save check', { timeout: 60000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'pardner-redial-'))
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
  const until = async (condition, message) => {
    const deadline = Date.now() + 20000
    while (!condition()) {
      assert.ok(Date.now() < deadline, message)
      await delay(5)
    }
  }
  replica = replicaRuntime(join(root, 'replica'), project, 0, { hubUrl: gate.httpUrl, hubWsUrl: gate.wsUrl, actors, retryMs: 150 })
  await replica.init()
  await until(() => replica.status().hubConnected && !replica.status().syncPending, 'the member never synced')
  gate.partition()
  const edit = await replica.execute({ operationId: randomUUID(), actorId: 'alice', type: 'task.create', payload: { title: 'While cut off' } })
  assert.ok(edit.savedLocally && edit.syncPending)

  // The backoff has reached its longest wait, and the network returns just after a failed dial.
  const { adapter } = replica
  let failedAt
  adapter.on('transport-state', ({ state }) => { if (state === 'offline') failedAt = performance.now() })
  await until(() => adapter.failures >= 6 && adapter.state === 'offline', 'the member never reached the longest wait')
  gate.partition(false)
  await until(() => replica.status().hubConnected, 'the member never came back')
  assert.ok(performance.now() - failedAt < 3500, 'the member waited out the backoff of 4 s')
  await until(() => !replica.status().syncPending, 'the edit was never confirmed')
  assert.equal(hub.store.workspace.taskContext(edit.result.taskId).task.title, 'While cut off')
})

/** What `start()` settled with, and how long it took. */
async function timed(start) {
  const started = performance.now()
  const outcome = await start().then(value => ({ value }), error => ({ error }))
  return { ...outcome, ms: performance.now() - started }
}

it('a member is acknowledged by its hub when the welcome arrives slowly but steadily', { timeout: 90000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'pardner-slow-hub-'))
  const hub = new AutomergeSyncServer({ store: hubRuntime(join(root, 'hub'), { actors }), env: {}, apiToken: 'slow-hub-token', httpPort: 0, wsPort: 0, logger: {} })
  let gate, replica
  try {
    await hub.start()
    const project = await admitMembers(hub.store)
    gate = await new NetworkGate({ httpUrl: `http://127.0.0.1:${hub.httpPort}`, wsUrl: `ws://127.0.0.1:${hub.wsPort}` }).start()
    advertiseRoutes(hub, { http: [gate.httpUrl], ws: [gate.wsUrl] })
    // The welcome, which carries every membership record, moves at a steady pace but takes longer than 2 s in all.
    gate.slowResponses('/session/confirm', { chunks: 10, gapMs: 400 })
    replica = replicaRuntime(join(root, 'replica'), project, 0, { hubUrl: gate.httpUrl, hubWsUrl: gate.wsUrl, actors, retryMs: 100 })
    await replica.init()
    const written = await replica.execute({ operationId: randomUUID(), actorId: 'alice', type: 'task.create', payload: { title: 'Over a slow link' } })
    assert.equal(written.savedLocally, true)
    const deadline = Date.now() + 30000
    while (replica.status().syncPending) {
      assert.ok(Date.now() < deadline, `The hub never acknowledged the write: ${replica.status().acknowledgementError}`)
      await delay(50)
    }
    const welcomes = gate.events.filter(event => event.type === 'response-trickled')
    assert.ok(welcomes.some(event => event.ms >= 3000), 'No welcome took longer than the old limit')
    // Every welcome that kept arriving was read to the end: the member never gave up on a moving transfer.
    assert.deepEqual(welcomes.filter(event => event.abandoned).map(event => event.ms), [])
    assert.equal(hub.store.workspace.taskContext(written.result.taskId).task.title, 'Over a slow link')
  } finally {
    await replica?.close()
    await gate?.close()
    await hub.stop()
    await rm(root, { recursive: true, force: true })
  }
})

it('a reply that keeps arriving is never cut off, however long it takes in all', { timeout: 20000 }, async () => {
  const hub = await fakeHub(trickling(12, 300))
  try {
    const { value, error, ms } = await timed(() => fetchMachineResponse(hub.url, { method: 'POST', body: {}, stallMs: 1000 }))
    assert.ifError(error)
    assert.ok(ms >= 3000, `The reply arrived in ${ms} ms, not over more than three stall limits`)
    assert.deepEqual(value.body, JSON.parse(reply))
  } finally {
    await hub.close()
  }
})

it('a hub that goes silent before its headers is abandoned after the stall limit', { timeout: 20000 }, async () => {
  const hub = await fakeHub(() => {})
  try {
    const { error: failure, ms } = await timed(() => fetchMachineResponse(hub.url, { method: 'POST', body: {}, stallMs: 500 }))
    assert.equal(failure?.code, 'HUB_UNAVAILABLE')
    assert.ok(failure.details.cause, 'A request that got no answer names its cause')
    assert.ok(ms >= 450 && ms < 2500, `Abandoned after ${ms} ms`)
  } finally {
    await hub.close()
  }
})

it('a hub that goes silent partway through its body is abandoned after the stall limit', { timeout: 20000 }, async () => {
  const hub = await fakeHub((req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.write(reply.slice(0, 100))
  })
  try {
    const { error: failure, ms } = await timed(() => fetchMachineResponse(hub.url, { method: 'POST', body: {}, stallMs: 500 }))
    assert.equal(failure?.code, 'HUB_UNAVAILABLE')
    assert.equal(failure.details.status, 200)
    assert.ok(ms >= 450 && ms < 2500, `Abandoned after ${ms} ms`)
  } finally {
    await hub.close()
  }
})

it('stopping abandons a reply that is still arriving at once', { timeout: 20000 }, async () => {
  const hub = await fakeHub((req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.write(reply.slice(0, 100))
  })
  try {
    const stop = new AbortController()
    const request = fetchMachineResponse(hub.url, { method: 'POST', body: {}, signal: stop.signal })
    request.catch(() => {})
    await delay(300)
    const { error, ms } = await timed(() => { stop.abort(); return request })
    assert.equal(error?.code, 'HUB_UNAVAILABLE')
    assert.ok(ms < 1000, `Stopping took ${ms} ms`)
  } finally {
    await hub.close()
  }
})

/** A client service named `name`, driven over its HTTP API with the operator bearer. */
async function person(t, name, options = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'pardner-hub-views-'))
  const client = await startClient({ directory, port: 0, deviceName: `${name} laptop`, setupAgent: { harnessId: 'openai-codex', name: `${name} agent` }, ...options })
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

it('the people list, machines list and presence fall back well before 10 s when the hub stops answering', { timeout: 120000 }, async t => {
  // Every request from Bob's machine to Alice's hosted project crosses the gate, which Alice advertises as her route.
  const gate = await new NetworkGate({ httpUrl: 'http://127.0.0.1:9' }).start()
  t.after(() => gate.close())
  const alice = await person(t, 'Alice', { publicUrl: gate.httpUrl })
  gate.retarget({ httpUrl: alice.client.url })
  const bob = await person(t, 'Bob')
  const { project } = await alice.call('/projects', { name: 'Silent hub', operationId: 'create' })
  const { invitation } = await alice.call(`/projects/${project.id}/invites`, { purpose: 'human', operationId: 'invite' })
  await joinApproved({ join: body => bob.call('/join', body), approver: alice.call, invitation, operationId: 'join' })

  // With the hub answering, Bob's session is open and each view comes from the hub.
  const saved = await bob.call(`/projects/${project.id}`)
  assert.notEqual(saved.presence.available, false)
  assert.equal((await bob.call(`/projects/${project.id}/people`)).hubReachable, true)

  const bound = 7000
  gate.holdResponses('/machines')
  const people = await timed(() => bob.call(`/projects/${project.id}/people`))
  assert.ifError(people.error)
  assert.equal(people.value.hubReachable, false)
  assert.ok(people.ms < bound, `The machines list waited ${Math.round(people.ms)} ms for a silent hub`)

  gate.holdResponses('/people')
  const view = await timed(() => bob.call(`/projects/${project.id}`))
  assert.ifError(view.error)
  assert.deepEqual(view.value.actors, saved.actors, 'The project view shows the last member list')
  assert.ok(view.ms < bound, `The people list waited ${Math.round(view.ms)} ms for a silent hub`)

  gate.holdResponses('/presence', body => body?.action === 'snapshot')
  const presence = await timed(() => bob.call(`/projects/${project.id}/presence`))
  assert.ifError(presence.error)
  assert.equal(presence.value.available, false)
  assert.ok(presence.ms < bound, `Presence waited ${Math.round(presence.ms)} ms for a silent hub`)

  const held = gate.events.filter(event => event.type === 'request-held').map(event => event.path.split('/').at(-1))
  assert.deepEqual([...new Set(held)].sort(), ['machines', 'people', 'presence'], 'Each view asked the hub, which never answered')
})

it('a client whose hub sleeps says so: its status, and the command that lists waiting mentions', { timeout: 120000 }, async t => {
  const gate = await new NetworkGate({ httpUrl: 'http://127.0.0.1:9' }).start()
  t.after(() => gate.close())
  const alice = await person(t, 'Alice', { publicUrl: gate.httpUrl })
  gate.retarget({ httpUrl: alice.client.url })
  const bob = await person(t, 'Bob')
  const { project } = await alice.call('/projects', { name: 'Sleeping hub', operationId: 'create' })
  const { invitation } = await alice.call(`/projects/${project.id}/invites`, { purpose: 'human', operationId: 'invite' })
  await joinApproved({ join: body => bob.call('/join', body), approver: alice.call, invitation, operationId: 'join' })
  const directory = await mkdtemp(join(tmpdir(), 'pardner-sleeping-hub-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const grantFile = join(directory, 'grant.json')
  const grant = await bob.call(`/projects/${project.id}/agent-grant`, {})
  await writeFile(grantFile, JSON.stringify({ ...grant, apiBase: `${bob.client.url}${CLIENT_API}/projects/${project.id}/api` }))
  const command = (...args) => cli(directory, [...args, '--token-file', grantFile], { timeout: 20000 })
  const connected = async () => (await command('status')).result.hubConnected
  const listed = await command('mentions', 'pending')
  assert.equal(listed.code, 0, listed.stdout)
  // The hub's pings cross Alice's client and the gate to reach Bob's replica: one arrives within every five seconds.
  await delay(6000)
  assert.equal(await connected(), true)

  gate.silence()
  const asleep = performance.now()
  const pending = await command('mentions', 'pending')
  assert.equal(pending.result.error?.code, 'HUB_UNAVAILABLE', pending.stdout)
  assert.match(pending.result.error.message, /cannot reach the one that hosts this project/)
  while (await connected()) assert.ok(performance.now() - asleep < HUB_SILENCE_MS + 30000, 'the client still trusts a sleeping hub')

  gate.partition()
  gate.partition(false)
  const woken = performance.now()
  while (!await connected()) assert.ok(performance.now() - woken < 20000, 'the client never reconnected')
  assert.equal((await command('mentions', 'pending')).code, 0)
})

it('a blackholed TCP hub does not stall board open, People or local review for 20 s, and recovers when reachable', { timeout: 120000 }, async t => {
  const blackholeSockets = new Set()
  const blackhole = createTcpServer(socket => {
    blackholeSockets.add(socket)
    socket.once('close', () => blackholeSockets.delete(socket))
  })
  blackhole.listen(0, '127.0.0.1')
  await once(blackhole, 'listening')
  t.after(async () => {
    for (const socket of blackholeSockets) socket.destroy()
    await new Promise(resolve => blackhole.close(resolve))
  })

  const gate = await new NetworkGate({ httpUrl: 'http://127.0.0.1:9' }).start()
  t.after(() => gate.close())
  const alice = await person(t, 'Alice', { publicUrl: gate.httpUrl })
  gate.retarget({ httpUrl: alice.client.url })
  const bob = await person(t, 'Bob')
  const { project } = await alice.call('/projects', { name: 'Blackhole board', operationId: 'create' })
  const { invitation } = await alice.call(`/projects/${project.id}/invites`, { purpose: 'human', operationId: 'invite' })
  await joinApproved({ join: body => bob.call('/join', body), approver: alice.call, invitation, operationId: 'join' })
  const untilConnected = async (clientCall, expected, timeoutMs = 15000) => {
    const deadline = Date.now() + timeoutMs
    while ((await clientCall(`/projects/${project.id}/api/automerge/status`)).hubConnected !== expected) {
      assert.ok(Date.now() < deadline, `hubConnected never became ${expected}`)
      await delay(50)
    }
  }
  await untilConnected(bob.call, true)

  // Healthy baseline: live presence and reachable hub.
  const healthy = await bob.call(`/projects/${project.id}`)
  assert.equal(healthy.presence.available, true)
  assert.equal((await bob.call(`/projects/${project.id}/people`)).hubReachable, true)

  // Sudden first-drop while WS still thinks hubConnected === true and no HTTP session is cached.
  bob.client.hubSessions.get(bob.client.project(project.id).key)?.reset()
  gate.retarget({ httpUrl: `http://127.0.0.1:${blackhole.address().port}`, wsUrl: `ws://127.0.0.1:${blackhole.address().port}` })
  assert.equal((await bob.call(`/projects/${project.id}/api/automerge/status`)).hubConnected, true)

  const suddenShow = await timed(() => bob.call(`/projects/${project.id}`))
  assert.ifError(suddenShow.error)
  assert.equal(suddenShow.value.presence.available, false)
  assert.deepEqual(suddenShow.value.actors, healthy.actors)
  assert.ok(suddenShow.ms < 6000, `Sudden first-drop GET /projects/:id waited ${Math.round(suddenShow.ms)} ms`)

  const suddenPeople = await timed(() => bob.call(`/projects/${project.id}/people`))
  assert.ifError(suddenPeople.error)
  assert.equal(suddenPeople.value.hubReachable, false)
  assert.ok(suddenPeople.ms < 1000, `Follow-up GET /projects/:id/people waited ${Math.round(suddenPeople.ms)} ms`)

  const suddenReview = await timed(() => runClientCommand('review', { data: bob.client.registry.directory, project: project.id }))
  assert.ifError(suddenReview.error)
  assert.match(suddenReview.value.listing, /^Blackhole board: /)
  assert.ok(suddenReview.ms < 1000, `Local client review waited ${Math.round(suddenReview.ms)} ms during blackhole`)

  // Restart Bob against the blackhole: replica starts lazily and knows hubConnected === false.
  const bobDir = bob.client.registry.directory
  await bob.client.stop()
  const reopened = await startClient({ directory: bobDir, port: 0, deviceName: 'Bob laptop' })
  t.after(() => reopened.stop())
  assert.equal(reopened.runtimes.size, 0, 'replica client does not eagerly fork idle replicas at startup')
  const reopenedCall = async path => {
    const response = await fetch(`${reopened.url}${CLIENT_API}${path}`, {
      headers: { Authorization: `Bearer ${reopened.registry.read().operatorToken}` },
    })
    const result = await response.json()
    assert.equal(response.status, 200, `${path}: ${JSON.stringify(result)}`)
    return result
  }
  const initialSession = await reopenedCall('/session')
  assert.equal(initialSession.projects[0].id, project.id)
  assert.equal(reopened.runtimes.size, 0, 'GET /session does not eagerly fork idle replicas')

  // Opening the board wakes the replica runtime on demand, then local-first views answer immediately while !hubConnected.
  assert.equal((await reopenedCall(`/projects/${project.id}/api/automerge/status`)).hubConnected, false)
  const offlineShow = await timed(() => reopenedCall(`/projects/${project.id}`))
  assert.ifError(offlineShow.error)
  assert.equal(offlineShow.value.presence.available, false)
  assert.ok(offlineShow.ms < 500, `Offline GET /projects/:id waited ${Math.round(offlineShow.ms)} ms`)

  const offlinePeople = await timed(() => reopenedCall(`/projects/${project.id}/people`))
  assert.ifError(offlinePeople.error)
  assert.equal(offlinePeople.value.hubReachable, false)
  assert.ok(offlinePeople.ms < 500, `Offline GET /projects/:id/people waited ${Math.round(offlinePeople.ms)} ms`)

  const offlineReview = await timed(() => runClientCommand('review', { data: bobDir, project: project.id }))
  assert.ifError(offlineReview.error)
  assert.match(offlineReview.value.listing, /^Blackhole board: /)
  assert.ok(offlineReview.ms < 500, `Offline client review waited ${Math.round(offlineReview.ms)} ms`)

  // Recovery: once the hub is reachable again, live presence and People reachability return.
  gate.retarget({ httpUrl: alice.client.url, wsUrl: alice.client.url.replace(/^http/, 'ws') })
  await untilConnected(reopenedCall, true, 20000)
  assert.equal((await reopenedCall(`/projects/${project.id}`)).presence.available, true)
  assert.equal((await reopenedCall(`/projects/${project.id}/people`)).hubReachable, true)
})

it('a busy or cold-starting neighbor project does not block session, bootstrap or opening a healthy project', { timeout: 60000 }, async t => {
  const alice = await person(t, 'Alice')
  const { project: healthy } = await alice.call('/projects', { name: 'Healthy A', operationId: 'create-a' })
  const { project: neighbor } = await alice.call('/projects', { name: 'Busy B', operationId: 'create-b' })
  // Warm cache once.
  const baseline = await alice.call('/session')
  assert.equal(baseline.projects.length, 2)

  // Simulate Busy B being stuck in an in-flight IPC call (e.g. a heavy /doc serialization).
  const neighborEntry = alice.client.project(neighbor.id)
  const neighborRuntime = await alice.client.runtime(neighborEntry)
  const originalRequest = neighborRuntime.request.bind(neighborRuntime)
  const releaseBusy = Promise.withResolvers()
  neighborRuntime.pending.set('simulated-heavy-doc', { resolve() {}, reject() {}, timer: null })
  neighborRuntime.request = (...args) => releaseBusy.promise.then(() => originalRequest(...args))
  t.after(() => {
    neighborRuntime.pending.delete('simulated-heavy-doc')
    releaseBusy.resolve()
  })

  const sessionWhileBusy = await timed(() => alice.call('/session'))
  assert.ifError(sessionWhileBusy.error)
  assert.equal(sessionWhileBusy.value.projects.length, 2)
  assert.equal(sessionWhileBusy.value.projects.find(p => p.id === healthy.id).status.savedLocally, true)
  assert.ok(sessionWhileBusy.ms < 250, `GET /session waited ${Math.round(sessionWhileBusy.ms)} ms behind busy neighbor`)

  const { url: openUrl } = await alice.call('/open', {})
  const grant = new URLSearchParams(new URL(openUrl).hash.slice(1)).get('grant')
  const bootstrapWhileBusy = await timed(async () => {
    const response = await fetch(`${alice.client.url}${CLIENT_API}/bootstrap`, {
      method: 'POST',
      headers: { Origin: alice.client.url, 'Content-Type': 'application/json' },
      body: JSON.stringify({ grant }),
    })
    assert.equal(response.status, 200)
    return response.json()
  })
  assert.ifError(bootstrapWhileBusy.error)
  assert.equal(bootstrapWhileBusy.value.projects.length, 2)
  assert.ok(bootstrapWhileBusy.ms < 250, `POST /bootstrap waited ${Math.round(bootstrapWhileBusy.ms)} ms behind busy neighbor`)

  const openHealthyWhileBusy = await timed(() => alice.call(`/projects/${healthy.id}`))
  assert.ifError(openHealthyWhileBusy.error)
  assert.equal(openHealthyWhileBusy.value.project.id, healthy.id)
  assert.ok(openHealthyWhileBusy.ms < 250, `Opening Healthy A waited ${Math.round(openHealthyWhileBusy.ms)} ms behind busy neighbor`)

  // Also test uncached busy neighbor (cold cache): still bounded well below the neighbor stall.
  alice.client.projectCache.delete(neighborEntry.key)
  alice.client.statusRefresh.delete(neighborEntry.key)
  const coldCacheSession = await timed(() => alice.call('/session'))
  assert.ifError(coldCacheSession.error)
  assert.equal(coldCacheSession.value.projects.find(p => p.id === neighbor.id).status.starting, true)
  assert.ok(coldCacheSession.ms < 250, `Uncached busy neighbor stalled GET /session for ${Math.round(coldCacheSession.ms)} ms`)
})
