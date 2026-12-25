import { it as alone } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { performance } from 'node:perf_hooks'
import { setTimeout as delay } from 'node:timers/promises'
import AutomergeSyncServer from '../automerge-sync-server.js'
import { fetchMachineResponse } from '../lib/machine-response.js'
import { admitMembers, advertiseRoutes, hubRuntime, replicaRuntime } from '../support/machines.js'
import { NetworkGate } from '../support/acceptance/network-gate.js'
import { startClient } from '../lib/client-service.js'
import { HUB_SILENCE_MS } from '../lib/ticket-network-adapter.js'
import { CLIENT_API } from '../lib/client-identity.js'
import { joinApproved } from '../support/enrollment.js'
import { cli } from '../support/cli-resources.js'
import { concurrentTests } from '../support/concurrent-tests.js'

const actors = [{ id: 'alice', handle: 'alice', kind: 'human' }]

// These wait out real silences, each with its own hub. Tests that bound how long an answer takes run alone.
const it = concurrentTests('hub requests', 4)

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

/** A hub, a gate in front of it and a member synced through the gate, closed when `t` ends. */
async function memberBehindGate(t) {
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
  return { hub, gate, replica, until }
}

it('a member notices a hub that goes silent without closing, keeps saving, and syncs once it is back', { timeout: 60000 }, async t => {
  const { hub, gate, replica, until } = await memberBehindGate(t)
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
})

it('a member notices a hub that sleeps again before its first ping', { timeout: 60000 }, async t => {
  const { gate, replica, until } = await memberBehindGate(t)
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

alone('a member that waits to redial reconnects as soon as the hub answers a save check', { timeout: 60000 }, async t => {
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

alone('a reply that keeps arriving is never cut off, however long it takes in all', { timeout: 20000 }, async () => {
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

alone('a hub that goes silent before its headers is abandoned after the stall limit', { timeout: 20000 }, async () => {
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

alone('a hub that goes silent partway through its body is abandoned after the stall limit', { timeout: 20000 }, async () => {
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

alone('stopping abandons a reply that is still arriving at once', { timeout: 20000 }, async () => {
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

alone('the people list, machines list and presence fall back well before 10 s when the hub stops answering', { timeout: 120000 }, async t => {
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
