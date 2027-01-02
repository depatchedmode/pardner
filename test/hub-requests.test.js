import { describe, it as test } from 'node:test'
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

const actors = [{ id: 'alice', handle: 'alice', kind: 'human' }]

// Each test has its own hub and mostly waits out its silence, so the end of this file runs them a few at a time.
// A test that patches something they share, such as a prototype or `process`, has to use `test` instead.
const tests = []
const it = (...given) => { tests.push(given) }

it('save checks leave a replaced gateway still serving 502 on its open sockets', { timeout: 30000 },
  t => checkGatewayMove(t, 502, 'text/html', 'Bad Gateway'))

it('save checks leave a replaced gateway returning an unsigned JSON 404', { timeout: 30000 },
  t => checkGatewayMove(t, 404, 'application/json', JSON.stringify({ code: 'NOT_FOUND' })))

async function checkGatewayMove(t, status, contentType, response) {
  const root = await mkdtemp(join(tmpdir(), 'pardner-move-'))
  const hub = new AutomergeSyncServer({ store: hubRuntime(join(root, 'hub'), { actors }), apiToken: randomUUID(), httpPort: 0, wsPort: 0, logger: {} })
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
  const hub = new AutomergeSyncServer({ store: hubRuntime(join(root, 'hub'), { actors }), apiToken: randomUUID(), httpPort: 0, wsPort: 0, logger: {} })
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

it('a member that waits to redial reconnects as soon as the hub answers a save check', { timeout: 60000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'pardner-redial-'))
  const hub = new AutomergeSyncServer({ store: hubRuntime(join(root, 'hub'), { actors }), apiToken: randomUUID(), httpPort: 0, wsPort: 0, logger: {} })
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
  const hub = new AutomergeSyncServer({ store: hubRuntime(join(root, 'hub'), { actors }), apiToken: 'slow-hub-token', httpPort: 0, wsPort: 0, logger: {} })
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

/** Alice hosts a project behind a gate and Bob's client has joined it. */
async function hostedPair(t, name) {
  const gate = await new NetworkGate({ httpUrl: 'http://127.0.0.1:9' }).start()
  t.after(() => gate.close())
  const alice = await person(t, 'Alice', { publicUrl: gate.httpUrl })
  gate.retarget({ httpUrl: alice.client.url })
  const bob = await person(t, 'Bob')
  const { project } = await alice.call('/projects', { name, operationId: 'create' })
  const { invitation } = await alice.call(`/projects/${project.id}/invites`, { purpose: 'human', operationId: 'invite' })
  await joinApproved({ join: body => bob.call('/join', body), approver: alice.call, invitation, operationId: 'join' })
  const until = async (condition, message, ms = 20000) => {
    const started = performance.now()
    for (;;) {
      const value = await condition()
      if (value) return value
      assert.ok(performance.now() - started < ms, message)
      await delay(50)
    }
  }
  // The same client as an open page reaches it: signed in with a browser session, not with the local command's token.
  const cookie = `${bob.client.auth.cookieName}=${bob.client.auth.exchange(bob.client.auth.browserGrant(bob.client.url), bob.client.url)}`
  const page = async (path, body) => {
    const response = await fetch(`${bob.client.url}${CLIENT_API}${path}`, { method: body === undefined ? 'GET' : 'POST',
      headers: { 'Content-Type': 'application/json', Origin: bob.client.url, Cookie: cookie }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) })
    const result = await response.json()
    if (!response.ok) throw Object.assign(new Error(JSON.stringify(result)), { code: result.code })
    return result
  }
  // Every request takes this long to reach the hub.
  const lag = ms => { const forward = gate.forward.bind(gate); t.mock.method(gate, 'forward', (...given) => { void delay(ms).then(() => forward(...given)) }) }
  const held = path => gate.events.filter(event => event.type === 'request-held' && event.path.endsWith(path)).length
  return { gate, alice, bob, page, project, base: `/projects/${project.id}`, until, held, lag,
    wake: () => { gate.partition(); gate.partition(false) },
    write: title => bob.call(`/projects/${project.id}/api/automerge/operations`, { type: 'task.create', operationId: randomUUID(), payload: { title } }) }
}

// Far above what the local answer takes on a busy machine, and far below any limit on a request to the hub.
const LOCAL_ANSWER_MS = 1500

it('a member opens its saved board while the hub is silent and no session with it is open', { timeout: 120000 }, async t => {
  const { gate, bob, page, project, base, until, held, wake, write } = await hostedPair(t, 'Opened alone')
  const saved = await page(base)
  bob.client.hubSession(bob.client.project(project.id)).reset()
  gate.silence()

  const opened = await timed(() => page(base))
  assert.ifError(opened.error)
  assert.ok(opened.ms < LOCAL_ANSWER_MS, `Opening the board waited ${Math.round(opened.ms)} ms for a silent hub`)
  assert.deepEqual(opened.value.actors, saved.actors, 'the saved people list stands in')
  assert.equal(opened.value.membership.people.length, 2)
  assert.notEqual(opened.value.presence?.available, true, 'nobody can be shown as here')

  // More opens and polls wait on the handshake that is already running, and the limit of each covers it.
  const polls = await Promise.all([base, base, `${base}/presence`, `${base}/presence`, `${base}/people`].map(path => timed(() => page(path))))
  for (const { error, ms } of polls) {
    assert.ifError(error)
    assert.ok(ms < 7000, `A poll waited ${Math.round(ms)} ms`)
  }
  assert.equal(polls[2].value.available, false)
  assert.equal(polls[4].value.hubReachable, false)
  // Seven requests, and the member's own sync, sent the hub one handshake each.
  assert.ok(held('/session') <= 2, `${held('/session')} handshakes piled up on the silent hub`)

  // Once the hub is known to be silent, a poll no longer holds one of the browser's few connections for seconds.
  for (const path of [base, `${base}/presence`, `${base}/people`]) {
    const { error, ms } = await timed(() => page(path))
    assert.ifError(error)
    assert.ok(ms < LOCAL_ANSWER_MS, `${path} waited ${Math.round(ms)} ms for a hub known to be silent`)
  }
  assert.equal((await page(base)).presence.available, false)
  const requests = await timed(() => page(`${base}/join-requests`))
  assert.equal(requests.error?.code, 'HUB_UNAVAILABLE')
  assert.ok(requests.ms < LOCAL_ANSWER_MS)
  const offline = await write('While the hub slept')
  assert.ok(offline.savedLocally && offline.syncPending)

  wake()
  await until(async () => (await page(base)).presence?.available, 'presence never came back')
  assert.equal((await page(`${base}/people`)).hubReachable, true)
  await until(async () => !(await page(`${base}/api/automerge/status`)).syncPending, 'the offline write never reached the hub')
})

it('a board that is open when its hub goes silent keeps answering and saving, and catches up afterwards', { timeout: 120000 }, async t => {
  const { gate, alice, page, project, base, until, held, wake, write } = await hostedPair(t, 'Left open')
  assert.equal((await page(`${base}/presence`)).available, true)
  gate.silence()
  // Three tabs reload at once. The hub is asked once for all of them.
  await Promise.all([base, base, base].map(path => page(path)))
  assert.deepEqual([held('/people'), held('/presence')], [1, 1], 'the same question piled up on the silent hub')
  // The polls of an open page, at their own pace, for longer than any one request to the hub may last.
  const waits = []
  for (let round = 0; round < 4; round++) {
    const polls = await Promise.all([base, `${base}/presence`].map(path => timed(() => page(path))))
    const save = await timed(() => write(`Saved in round ${round}`))
    for (const { error } of [...polls, save]) assert.ifError(error)
    assert.ok(polls[0].ms < LOCAL_ANSWER_MS && save.ms < LOCAL_ANSWER_MS, `Reload ${Math.round(polls[0].ms)} ms, save ${Math.round(save.ms)} ms`)
    waits.push(polls[1].ms)
    await delay(3000)
  }
  assert.ok(waits.slice(1).every(ms => ms < LOCAL_ANSWER_MS), `Presence polls kept waiting: ${waits.map(Math.round)}`)
  // Someone joins at the hub meanwhile. A member learns of it from the hub's people list once the hub is back.
  await alice.call(`${base}/agent-grant`, { harnessId: 'cursor', name: 'Late agent' })
  wake()
  const seen = await until(async () => { const view = await page(base); return view.presence?.available && view.actors.some(actor => actor.harnessId === 'cursor') && view },
    'the page never caught up')
  assert.equal(seen.project.id, project.id)
})

it('a people list that arrives after the board opened is still saved', { timeout: 60000 }, async t => {
  const { gate, alice, bob, page, project, base, until } = await hostedPair(t, 'Slow answer')
  await alice.call(`${base}/agent-grant`, { harnessId: 'cursor', name: 'Late agent' })
  gate.slowResponses('/people', { chunks: 4, gapMs: 1000 })
  const opened = await timed(() => page(base))
  assert.ifError(opened.error)
  assert.ok(opened.ms < LOCAL_ANSWER_MS, `Opening waited ${Math.round(opened.ms)} ms for the whole answer`)
  assert.equal(opened.value.actors.some(actor => actor.harnessId === 'cursor'), false)
  // Nothing asks again: the read behind the first answer has to save what it gets.
  await until(() => Object.values(bob.client.project(project.id).people).some(actor => actor.harnessId === 'cursor'), 'the late answer was dropped', 10000)
})

it('a member removed while its hub was silent learns so once the hub is back', { timeout: 60000 }, async t => {
  const { gate, alice, bob, page, project, base, until, wake } = await hostedPair(t, 'Removed asleep')
  // Only the client's own requests may bring the news here, not the sync socket.
  gate.http.removeAllListeners('upgrade')
  gate.http.on('upgrade', (_req, socket) => socket.destroy())
  gate.silence()
  bob.client.hubSession(bob.client.project(project.id)).reset()
  await alice.call(`${base}/revoke`, { kind: 'machine', id: bob.client.registry.machineKey.machineId, operationId: 'remove-bob' })
  assert.equal((await page(base)).project.id, project.id, 'until it can hear of the removal, this computer opens its copy')
  wake()
  gate.slowResponses('/session/confirm', { chunks: 4, gapMs: 300 })
  await until(async () => {
    const { error } = await timed(() => page(base))
    if (error) assert.equal(error.code, 'REVOKED')
    return error
  }, 'the removed machine kept its board')
  const { removedProjects, projects } = await bob.call('/session')
  assert.deepEqual(projects, [])
  assert.match(removedProjects[0].message, /Alice/)
})

it('a refusal that arrives after every caller stopped waiting still marks the project removed', { timeout: 60000 }, async t => {
  const { gate, alice, bob, page, project, base, until } = await hostedPair(t, 'Late refusal')
  gate.http.removeAllListeners('upgrade')
  gate.http.on('upgrade', (_req, socket) => socket.destroy())
  gate.partition(); gate.partition(false)
  // The refusal answers the handshake, and nothing of it comes before the 3 s limit of the views that asked.
  const forward = gate.forward.bind(gate)
  t.mock.method(gate, 'forward', (req, ...rest) => { void delay(req.url.endsWith('/session/confirm') ? 4500 : 0).then(() => forward(req, ...rest)) })
  bob.client.hubSession(bob.client.project(project.id)).reset()
  await alice.call(`${base}/revoke`, { kind: 'machine', id: bob.client.registry.machineKey.machineId, operationId: 'remove-bob' })
  assert.equal((await page(`${base}/presence`)).available, false)
  await until(() => bob.client.project(project.id).state === 'revoked', 'the late refusal was dropped', 15000)
})

it('the limit a caller gives covers opening the session, and leaves the handshake to more patient callers', { timeout: 20000 }, async t => {
  const { gate, bob, project, wake } = await hostedPair(t, 'Shared handshake')
  const session = bob.client.hubSession(bob.client.project(project.id))
  session.reset()
  gate.silence()
  const patient = timed(() => session.request('/people'))
  const { error, ms } = await timed(() => session.request('/people', { stallMs: 400 }))
  assert.equal(error?.code, 'HUB_UNAVAILABLE')
  assert.ok(ms >= 390 && ms < 2500, `The caller waited ${Math.round(ms)} ms`)
  assert.ok(session.opening, 'the handshake was given up for everyone')
  wake()
  assert.equal((await patient).error?.code, 'HUB_UNAVAILABLE', 'the cut ends the old handshake')
  // A handshake that keeps moving outlasts the limit.
  gate.slowResponses('/session/confirm', { chunks: 6, gapMs: 300 })
  const slow = await timed(() => session.request('/people', { stallMs: 900 }))
  assert.ifError(slow.error)
  assert.ok(slow.ms > 1400, `The slow handshake took only ${Math.round(slow.ms)} ms`)
})

it('client show prints presence as unavailable, not as unknown, while the hub is silent', { timeout: 60000 }, async t => {
  const { gate, bob, project } = await hostedPair(t, 'Shown asleep')
  gate.silence()
  bob.client.hubSession(bob.client.project(project.id)).reset()
  const { value, error, ms } = await timed(() => cli(bob.client.registry.directory, ['client', 'show', '--project', project.id], { timeout: 25000 }))
  assert.ifError(error)
  const { result } = value
  assert.equal(result.presence.available, false)
  assert.equal(result.project.id, project.id)
  assert.equal(result.actors.length, Object.keys(bob.client.project(project.id).people).length)
  assert.ok(ms < 9000, `client show took ${Math.round(ms)} ms`)
})

it('stopping does not wait for a hub read that nobody waits for', { timeout: 60000 }, async t => {
  const { gate, bob, page, project, base } = await hostedPair(t, 'Stopped asleep')
  gate.silence()
  bob.client.hubSession(bob.client.project(project.id)).reset()
  await page(base)
  const reads = [...bob.client.hubReads.get(bob.client.project(project.id).key).values()].map(read => read.answer)
  assert.equal(reads.length, 2)
  const started = performance.now()
  await bob.client.stop()
  await Promise.allSettled(reads)
  assert.ok(performance.now() - started < 2500, 'an unanswered read outlived the client')
})

it('a command waits for a hub that is slow, or that has just come back, while a page does not', { timeout: 120000 }, async t => {
  const { gate, bob, page, base, wake, lag } = await hostedPair(t, 'Asked once')
  const lists = async () => {
    for (const path of ['/invites', '/join-requests']) {
      const { value, error } = await timed(() => bob.call(`${base}${path}`))
      assert.ifError(error)
      assert.ok(value.invites ?? value.requests, `${path} was not listed`)
    }
  }
  await bob.call(`${base}/presence`)
  // Slower than a page waits, and well within the limit of any other request to a hub.
  lag(3500)
  assert.equal((await timed(() => page(`${base}/join-requests`))).error?.code, 'HUB_UNAVAILABLE')
  await lists()
  t.mock.restoreAll()

  gate.silence()
  assert.equal((await bob.call(base)).presence.available, false)
  wake()
  // Several round trips open a session, so none of these answers comes within a page's moment. Each command is the first to ask.
  lag(300)
  for (const ask of [lists, async () => assert.equal((await bob.call(base)).presence.available, true),
    async () => assert.equal((await bob.call(`${base}/people`)).hubReachable, true)]) {
    const project = bob.client.project(base.split('/').at(-1))
    bob.client.hubSession(project).reset()
    bob.client.hubSilentAt.set(project.key, performance.now())
    await ask()
  }
})

it("a page's presence reports stop waiting for a silent hub when its views do, and are not sent to one known to be silent", { timeout: 60000 }, async t => {
  const { gate, page, project, bob, base, until, wake } = await hostedPair(t, 'Reloaded asleep')
  const { sessionId } = await page(`${base}/sessions`, { kind: 'browser' })
  const requests = [[`${base}/sessions`, { kind: 'browser' }], [`${base}/sessions/${sessionId}/report`, { seq: 1, active: true, focusTaskIds: [] }],
    [`${base}/sessions/${sessionId}/end`, {}]]
  gate.silence()
  const view = page(`${base}/presence`)
  await delay(2000)
  // Without the view's finding each of these would hold one of the browser's six connections for 3 s of its own.
  for (const { error, ms } of await Promise.all(requests.map(request => timed(() => page(...request))))) {
    assert.equal(error?.code, 'HUB_UNAVAILABLE')
    assert.ok(ms < 2500, `A presence report held its connection for ${Math.round(ms)} ms`)
  }
  assert.equal((await view).available, false)
  const sent = t.mock.method(bob.client, 'remote')
  for (const request of requests) {
    const { error, ms } = await timed(() => page(...request))
    assert.equal(error?.code, 'HUB_UNAVAILABLE')
    assert.ok(ms < LOCAL_ANSWER_MS, `A presence report waited ${Math.round(ms)} ms for a hub known to be silent`)
  }
  assert.equal(sent.mock.callCount(), 0)
  wake()
  await until(async () => (await page(`${base}/presence`)).available, 'presence never came back')
  assert.ok((await page(`${base}/sessions`, { kind: 'browser' })).sessionId)

  // One request the hub never answers does not make a hub that answers others silent.
  gate.holdResponses('/machines')
  assert.equal((await page(`${base}/people`)).hubReachable, false)
  assert.equal(bob.client.hubSilent(bob.client.project(project.id)), false)
})

it('who is here is never an empty answer, also when a hub stops counting as silent during the request', { timeout: 60000 }, async t => {
  const { gate, bob, page, project, base } = await hostedPair(t, 'Always an answer')
  const { key } = bob.client.project(project.id)
  gate.silence()
  assert.equal((await page(`${base}/presence`)).available, false)
  // The hub counts as silent when each request begins, and no longer does when its short wait ends.
  const recover = async path => {
    bob.client.hubSilentAt.set(key, performance.now())
    const answer = page(path)
    await delay(50)
    bob.client.hubSilentAt.delete(key)
    return answer
  }
  const presence = await recover(`${base}/presence`)
  assert.equal(presence?.available, false)
  assert.equal((await recover(`${base}?wait=hub`)).presence?.available, false)
})

it('a page that asks again and waits gets what a slow hub answers', { timeout: 60000 }, async t => {
  const { alice, page, base, lag } = await hostedPair(t, 'Asked twice')
  await alice.call(`${base}/agent-grant`, { harnessId: 'cursor', name: 'Late agent' })
  const known = view => view.actors.some(actor => actor.harnessId === 'cursor')
  lag(400)
  const first = await page(base)
  assert.deepEqual([first.presence, first.hubAnswered, known(first)], [null, false, false])
  const second = await page(`${base}?wait=hub`)
  assert.deepEqual([second.presence.available, second.hubAnswered, known(second)], [true, true, true])
})

it('a refusal by the hub, or a people list that cannot be saved, is an error and not an outage', { timeout: 60000 }, async t => {
  const { gate, alice, bob, page, base, lag } = await hostedPair(t, 'Refused')
  // Asked this way, a page waits for the hub, however busy this machine is.
  const waited = `${base}?wait=hub`
  assert.equal((await page(waited)).presence.available, true)
  const refused = async (ask, path, code) => assert.equal((await timed(() => ask(path))).error?.code, code, `${path} answered as if the hub were away`)

  const saving = t.mock.method(bob.client.registry, 'update', function (change) {
    if (/\.people = /.test(String(change))) throw Object.assign(new Error('No space left on device'), { code: 'STORAGE_FAILED' })
    return saving.mock.original.call(this, change)
  })
  for (const ask of [bob.call, page]) await refused(ask, waited, 'STORAGE_FAILED')
  saving.mock.restore()
  assert.equal((await page(waited)).presence.available, true)

  const refuse = () => t.mock.method(alice.client, 'caller', async () => { throw Object.assign(new Error('This machine is not a current member'), { code: 'NOT_MEMBER' }) })
  let caller = refuse()
  for (const ask of [bob.call, page]) for (const path of [waited, `${base}/presence`]) await refused(ask, path, 'NOT_MEMBER')
  // On a slow link a refusal comes after the page stopped waiting, which is told that no answer came yet, also while sync is down.
  lag(400)
  assert.equal((await page(base)).hubAnswered, false)
  await refused(page, waited, 'NOT_MEMBER')
  gate.partition()
  gate.partition(false)
  assert.equal((await page(base)).hubAnswered, false)
  await refused(page, waited, 'NOT_MEMBER')
  // A refusal that is over is not repeated, by a slow hub or beside a sleeping one.
  caller.mock.restore()
  assert.equal((await page(base)).presence, null)
  assert.equal((await page(waited)).presence.available, true)
  caller = refuse()
  await refused(page, waited, 'NOT_MEMBER')
  caller.mock.restore()
  gate.silence()
  assert.equal((await page(base)).hubAnswered, false)
  const asleep = await page(waited)
  assert.deepEqual([asleep.presence.available, asleep.hubAnswered], [false, false])
})

it('a page is told when the people list has not come yet, although who is here has', { timeout: 60000 }, async t => {
  const { gate, alice, page, base } = await hostedPair(t, 'Half an answer')
  const known = view => view.actors.some(actor => actor.harnessId === 'cursor')
  assert.equal((await page(`${base}?wait=hub`)).hubAnswered, true)
  await alice.call(`${base}/agent-grant`, { harnessId: 'cursor', name: 'Late agent' })
  gate.slowResponses('/people', { chunks: 2, gapMs: 600 })
  const first = await page(base)
  assert.deepEqual([first.hubAnswered, known(first)], [false, false])
  const second = await page(`${base}?wait=hub`)
  assert.deepEqual([second.hubAnswered, known(second)], [true, true])
})

it('a page does not wait for a people list that keeps arriving, and gets it once it is saved', { timeout: 90000 }, async t => {
  const { gate, alice, bob, page, project, base, until } = await hostedPair(t, 'Long list')
  const known = view => view.actors.some(actor => actor.harnessId === 'cursor')
  await alice.call(`${base}/agent-grant`, { harnessId: 'cursor', name: 'Late agent' })
  const waited = `${base}?wait=hub`
  gate.slowResponses('/people', { chunks: 20, gapMs: 500 })
  const first = await timed(() => page(waited))
  assert.ifError(first.error)
  assert.ok(first.ms < 7000, `The page waited ${Math.round(first.ms)} ms for a list that takes 10 s`)
  assert.deepEqual([first.value.hubAnswered, first.value.presence.available, known(first.value)], [false, true, false])
  const arrived = () => until(() => !bob.client.hubReads.get(bob.client.project(project.id).key)?.has('people'), 'the list never arrived')
  await arrived()
  // The next one would be late too, so nobody waits for it, and the page gets the names that are saved by now.
  const second = await timed(() => page(waited))
  assert.ifError(second.error)
  assert.ok(second.ms < LOCAL_ANSWER_MS, `The page waited ${Math.round(second.ms)} ms for a list known to be late`)
  assert.equal(known(second.value), true)
  // Once the hub sends its list in time again, a page waits for it again.
  await arrived()
  gate.slow.length = 0
  gate.slowResponses('/people', { chunks: 2, gapMs: 600 })
  await until(async () => (await page(waited)).hubAnswered, 'the page never waited for the hub again')
  assert.equal((await page(waited)).hubAnswered, true)
})

it('stopping ends a join that waits for a silent host', { timeout: 60000 }, async t => {
  const { gate, alice, bob } = await hostedPair(t, 'Joined already')
  const { project } = await alice.call('/projects', { name: 'Never answers', operationId: 'create-2' })
  const { invitation } = await alice.call(`/projects/${project.id}/invites`, { purpose: 'human', operationId: 'invite-2' })
  gate.silence()
  const joining = timed(() => bob.call('/join', { invitation, operationId: 'join-2' }))
  await delay(300)
  const { ms } = await timed(() => bob.client.stop())
  assert.ok(ms < 4000, `Stopping took ${Math.round(ms)} ms`)
  // Nothing is wrong with the invitation, and a retry goes on with the same attempt.
  const { error } = await joining
  assert.equal(JSON.parse(error.message).code, 'SERVICE_STOPPING', error.message)
})

it('stopping ends requests that wait for a silent hub, and lets one that is being answered finish', { timeout: 60000 }, async t => {
  const { gate, bob, page, base, lag } = await hostedPair(t, 'Stopped waiting')
  await bob.call(`${base}/presence`)
  lag(300)
  const answered = bob.call(`${base}/invites`)
  await delay(100)
  const silent = t.mock.method(gate, 'forward', () => {})
  const waiting = [bob.call(`${base}/join-requests`), page(`${base}/presence`)].map(answer => timed(() => answer))
  await delay(50)
  const { ms } = await timed(() => bob.client.stop())
  assert.ok(silent.mock.callCount() > 0)
  assert.ok(ms < 4000, `Stopping took ${Math.round(ms)} ms`)
  assert.ok((await answered).invites)
  assert.equal((await waiting[0]).error?.code, 'HUB_UNAVAILABLE')
  await waiting[1]
})

describe('hub requests', { concurrency: 4 }, () => { for (const given of tests) test(...given) })
