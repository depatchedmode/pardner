import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createServer } from 'node:http'
import { connect } from 'node:net'
import { Duplex } from 'node:stream'
import { createHash, randomUUID } from 'node:crypto'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { WebSocketServer } from 'ws'
import { startClient } from '../lib/client-service.js'
import { ClientRuntime } from '../lib/client-runtime.js'
import { CLIENT_API, UNSUPPORTED_HARNESS, actorId, agentName, hash, setupAgent } from '../lib/client-identity.js'
import { invitationData, unreachableInvitation } from '../lib/client-invites.js'
import { sameComputerRoute } from '../support/client-workspace.js'
import { joinApproved, unwrap } from '../support/enrollment.js'
import { createHello, memberIn, respondHandshake } from '../lib/machine-handshake.js'
import { HUB_NOTE_DOMAIN, signHubNote } from '../lib/hub-note.js'
import { canonical } from '../lib/workspace-schema.js'
import { generateMachineKey, publicKeyFromMachineId } from '../lib/machine-key.js'
import { agentNameQuery, agentNameRecord, buildJoinRequest, buildOffer, encodeInvitation, joinMac } from '../lib/enrollment.js'
import { machineAnswer, verifyMachineAnswer } from '../lib/machine-response.js'
import { SessionServer } from '../lib/machine-session.js'
import { NetworkGate } from '../support/acceptance/network-gate.js'
import { operatorClient } from '../support/client-directory.js'
import { testProject } from '../support/machines.js'
import { fileHashes, noise } from '../support/storage-fixtures.js'

// Every fixture has an explicit loopback route unless `route: false` stands for a client started without --public-url.
async function fixture(t, name, { route = true, agent = { harnessId: 'openai-codex', name: `${name} agent` } } = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'pardner-client-'))
  const address = route === true ? await sameComputerRoute() : { port: 0, publicUrl: route || undefined }
  const client = await startClient({ directory, ...address, deviceName: `${name} laptop`, setupAgent: agent })
  t.after(async () => { await client.stop(); await rm(directory, { recursive: true, force: true }) })
  const api = async (path, body, options = {}) => {
    const response = await fetch(`${client.url}${CLIENT_API}${path}`, { method: body === undefined ? 'GET' : 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${client.registry.read().operatorToken}`, ...options.headers },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }) })
    const result = await response.json()
    if (!options.failure) assert.equal(response.status, 200, JSON.stringify(result))
    return { result, response }
  }
  await api('/identity', { name, email: `${name.toLowerCase().replace(/\W+/g, '.')}@example.test`, operationId: 'identity' })
  return { client, api, directory, call: unwrap(api) }
}
// `joiner` joins `invitation` and `approver` approves it after comparing the confirmation code.
const enroll = (joiner, approver, invitation, operationId = 'join', agent) =>
  joinApproved({ join: body => joiner.call('/join', body), approver: approver.call, invitation, operationId, agent })
// A client service with no identity yet, for linking a machine into an existing person.
async function blankClient(t, prefix, options) {
  const directory = await mkdtemp(join(tmpdir(), prefix))
  const client = await startClient({ directory, port: 0, ...options })
  t.after(async () => { await client.stop(); await rm(directory, { recursive: true, force: true }) })
  const call = async (path, body) => {
    const response = await fetch(`${client.url}${CLIENT_API}${path}`, { method: body === undefined ? 'GET' : 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${client.registry.read().operatorToken}` }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) })
    const result = await response.json()
    if (!response.ok) throw Object.assign(new Error(JSON.stringify(result)), { code: result.code, status: response.status })
    return result
  }
  return { client, call, directory }
}
async function eventually(read, predicate, timeout = 10000) {
  const end = Date.now() + timeout
  while (Date.now() < end) { const value = await read(); if (predicate(value)) return value; await new Promise(r => setTimeout(r, 50)) }
  assert.fail('Expected persisted replicas to converge')
}

test('a stored session of any kind but person or agent authenticates nothing', { timeout: 30000 }, async t => {
  const { client, call } = await fixture(t, 'Alice')
  const { project } = await call('/projects', { name: 'Kept', operationId: 'create' })
  const read = async (path, token) => {
    const response = await fetch(`${client.url}${CLIENT_API}${path}`, { headers: { Authorization: `Bearer ${token}` } })
    return { status: response.status, code: (await response.json()).code }
  }
  // An earlier version may have left such a session; the same session of a person is let in, so only its kind refuses it.
  for (const [kind, expected] of [['human', { status: 200, code: undefined }], ['companion', { status: 401, code: 'AUTH_REQUIRED' }]]) {
    client.registry.update(state => { state.sessions[hash(kind)] = { id: randomUUID(), kind, deviceId: state.device.id, projectIds: [project.id] } })
    for (const path of ['/session', `/projects/${project.id}`]) assert.deepEqual(await read(path, kind), expected, `${kind} ${path}`)
  }
})

test('enrollment verifies the HTTP signer before saving a request and pins the first native responder', { timeout: 30000 }, async t => {
  const bob = await fixture(t, 'Bob')
  const project = testProject()
  const endpoint = `${CLIENT_API}/enroll`
  const receipt = { projectId: project.projectId, version: 1, machineId: bob.client.registry.machineKey.machineId, name: 'Fixture board' }
  let signer = null
  const server = createServer(async (req, res) => {
    const chunks = []
    for await (const chunk of req) chunks.push(chunk)
    const body = JSON.parse(Buffer.concat(chunks).toString())
    const result = { genesis: project.genesis, state: 'approved', requestId: 'fixture-request', receipt }
    const answer = signer && machineAnswer(signer, { projectId: project.projectId, method: 'POST', suffix: endpoint, body }, 200, result)
    res.setHeader('Content-Type', 'application/json')
    if (answer) {
      res.setHeader('x-pardner-responder', answer.signer)
      res.setHeader('x-pardner-response-signature', answer.signature)
    }
    res.end(JSON.stringify(result))
  })
  const native = new WebSocketServer({ server })
  native.on('connection', socket => {
    // A joining machine opens its first download (wire revision 3) before any native sync.
    void respondHandshake(socket, { key: project.keys[0], projectId: project.projectId, role: 'hub', acceptRoute: () => true,
      phases: ['sync', 'download'], admit: async () => ({ records: project.all }) }).catch(() => socket.terminate())
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(async () => {
    for (const socket of native.clients) socket.terminate()
    await new Promise(resolve => native.close(resolve))
    await new Promise(resolve => server.close(resolve))
  })
  const invitation = encodeInvitation({ projectName: receipt.name, secret: 'i'.repeat(43), offer: buildOffer(project.owner, {
    projectId: project.projectId, offerId: 'fixture-offer-for-join', purpose: 'human', role: 'member',
    routes: [`http://127.0.0.1:${server.address().port}${endpoint}`], expiresAt: Date.now() + 3600000 }) })
  for (const [operationId, key, code] of [['unsigned', null, 'UNSIGNED_ENROLLMENT_REPLY'], ['non-genesis-signer', project.keys[0], 'HUB_UNAVAILABLE'],
    ['wrong-welcome-signer', project.owner, 'RESPONDER_NOT_MEMBER']]) {
    signer = key
    const { result } = await bob.api('/join', { invitation, operationId }, { failure: true })
    assert.equal(result.code, code)
    if (!key) assert.match(result.error, /may be running an older version of Pardner/)
    const { attempts, projects } = bob.client.registry.read()
    assert.equal(Object.values(attempts).filter(attempt => attempt.requestId).length, operationId === 'wrong-welcome-signer' ? 1 : 0)
    assert.deepEqual(projects, {})
    assert.equal(bob.client.runtimes.size, 0)
  }
})

test('missing invitation proof discards the private runtime and a retry reuses the credentials', { timeout: 30000 }, async t => {
  const alice = await fixture(t, 'Alice'), bob = await fixture(t, 'Bob')
  const { project } = await alice.call('/projects', { name: 'Enrollment retry', operationId: 'create' })
  const invitation = await alice.call(`/projects/${project.id}/invites`, { purpose: 'human', operationId: 'invite' })
  const input = { invitation: invitation.invitation, operationId: 'join' }
  const { join: pending } = await bob.call('/join', input)
  const approval = `/projects/${project.id}/join-requests/${pending.requestId}`
  const { request } = await alice.call(`${approval}/code`, {})
  await alice.call(`${approval}/approve`, { code: request.code })

  // An approved join starts its private runtime through joinRuntime, which owns the first download's start.
  const start = bob.client.joinRuntime.bind(bob.client)
  let discarded
  const observe = t.mock.method(bob.client, 'joinRuntime', async draft => {
    discarded = await start(draft)
    const call = discarded.call.bind(discarded)
    t.mock.method(discarded, 'call', async (method, value) => {
      const result = await call(method, value)
      if (method !== 'enrollment-membership') return result
      return { ...result, records: result.records.filter(record => record.offer?.offerId !== invitation.invite.id) }
    })
    return discarded
  })
  const { result: failure } = await bob.api('/join', input, { failure: true })
  observe.mock.restore()
  assert.equal(failure.code, 'NOT_MEMBER')
  const state = bob.client.registry.read()
  const attempt = Object.values(state.attempts).find(attempt => attempt.requestId === pending.requestId)
  assert.deepEqual(state.projects, {})
  assert.equal(discarded.dead, true)
  assert.equal(bob.client.runtimes.has(attempt.id), false)

  const { project: joined } = await bob.call('/join', input)
  const entry = bob.client.project(joined.id)
  assert.equal(entry.expectedHubId, alice.client.registry.machineKey.machineId)
  for (const [key, value] of Object.entries(attempt.runtimeCredentials)) assert.ok(entry[key] === value, `${key} is stable across retry`)
  const path = `/projects/${joined.id}/api/automerge`
  const { boardVersion } = await bob.call(`${path}/status`)
  const waited = await bob.call(`${path}/wait`, { after: boardVersion, timeoutMs: 50 })
  assert.equal(waited.reason, 'timeout')
})

test('after offline reopen, another current member at the saved route cannot answer for the hub', { timeout: 45000 }, async t => {
  const gate = await new NetworkGate({ httpUrl: 'http://127.0.0.1:9' }).start()
  t.after(() => gate.close())
  const alice = await fixture(t, 'Alice', { route: gate.httpUrl })
  gate.retarget({ httpUrl: alice.client.url })
  const { project } = await alice.call('/projects', { name: 'Pinned hub', operationId: 'create' })
  const base = `/projects/${project.id}`, api = `${base}/api/automerge`
  const joinMember = async name => {
    const member = await fixture(t, name)
    const { invitation } = await alice.call(`${base}/invites`, { purpose: 'human', operationId: 'invite-' + name })
    await enroll(member, alice, invitation)
    return member
  }
  const other = await joinMember('Carol')
  const key = other.client.registry.machineKey
  await other.client.stop()
  const bob = await joinMember('Bob')
  const entry = bob.client.project(project.id)
  assert.equal(entry.expectedHubId, alice.client.registry.machineKey.machineId)
  assert.ok((await bob.client.membership(project.id)).machines.some(machine => machine.id === key.machineId))
  gate.partition()
  await bob.client.stop()

  // Both HTTP consumers and the native socket must stop at the first signed reply, before confirmation.
  const sessions = new SessionServer({ key, projectId: project.id, acceptRoute: route => route === entry.hubUrl })
  let confirmations = 0
  const server = createServer(async (req, res) => {
    if (!req.url.endsWith('/session')) { confirmations++; res.writeHead(403).end(); return }
    const body = JSON.parse(Buffer.concat(await req.toArray()))
    const answer = machineAnswer(key, { projectId: project.id, method: 'POST', suffix: '/session', body }, 200, sessions.open(body.hello))
    res.writeHead(200, { 'Content-Type': 'application/json', 'x-pardner-responder': answer.signer, 'x-pardner-response-signature': answer.signature })
    res.end(JSON.stringify(answer.body))
  })
  const native = new WebSocketServer({ server })
  native.on('connection', socket => {
    void respondHandshake(socket, { key, projectId: project.id, role: 'hub', acceptRoute: route => route === entry.hubWsUrl,
      admit: async () => { confirmations++; throw new Error('Unexpected confirmation') } }).catch(() => socket.terminate())
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(async () => {
    for (const socket of native.clients) socket.terminate()
    native.close()
    await new Promise(resolve => server.close(resolve))
  })
  const { service, call } = await operatorClient(bob.directory)
  try {
    const saved = await call(`${api}/operations`, { type: 'task.create', operationId: 'offline-pin', payload: { title: 'Pending' } })
    assert.ok(saved.savedLocally && saved.syncPending)
    gate.retarget({ httpUrl: `http://127.0.0.1:${server.address().port}` })
    gate.partition(false)
    const status = () => call(`${api}/status`)
    const refused = await eventually(status, result => result.hubRefusal?.code === 'RESPONDER_NOT_MEMBER'
      && result.acknowledgementError?.includes('saved hub identity'))
    assert.ok(refused.savedLocally && refused.syncPending && !refused.hubConnected)
    assert.equal((await call(`${base}/presence`)).available, false)
    assert.ok(sessions.pending.size >= 2)
    assert.equal(confirmations, 0)
    assert.equal(service.project(project.id).expectedHubId, entry.expectedHubId)
    gate.retarget({ httpUrl: alice.client.url })
    await eventually(status, result => result.hubConnected && !result.syncPending)
    assert.equal((await call(`${base}/presence`)).available, true)
    assert.equal((await alice.call(`${api}/doc`)).doc.tasks[saved.result.taskId].title, 'Pending')
  } finally { await service.stop() }
})

test('an incompatible signed offer suspends the saved route across restart and the CLI explains why offline', { timeout: 45000 }, async t => {
  const gate = await new NetworkGate({ httpUrl: 'http://127.0.0.1:9' }).start()
  t.after(() => gate.close())
  const alice = await fixture(t, 'Alice', { route: gate.httpUrl }), bob = await fixture(t, 'Bob')
  gate.retarget({ httpUrl: alice.client.url })
  const { project } = await alice.call('/projects', { name: 'Hub notes', operationId: 'create' })
  const base = `/projects/${project.id}`
  const { invitation } = await alice.call(`${base}/invites`, { purpose: 'human', operationId: 'invite' })
  await enroll(bob, alice, invitation)
  const key = alice.client.registry.machineKey
  const { signature, ...body } = signHubNote(key, { projectId: project.id, number: 1, address: null,
    startsAt: Date.now(), expiresAt: Date.now() + 3600000 })
  body.versions.sync++
  const note = { ...body, signature: key.sign(HUB_NOTE_DOMAIN, Buffer.from(canonical(body))).toString('base64url') }
  await (await alice.client.runtime(alice.client.project(project.id))).call('publish-hub-note', note)
  await eventually(() => bob.call(`${base}/hubs`), value => value.hubs[0]?.state === 'incompatible')
  await bob.client.stop()

  let dials = 0
  gate.http.on('connection', () => { dials++ })
  const { service, call } = await operatorClient(bob.directory)
  try {
    const cli = async (...args) => (await promisify(execFile)(process.execPath,
      ['bin/pardner.js', 'client', 'hubs', '--project', project.id, '--data', bob.directory, ...args])).stdout
    assert.match(await cli(), /Alice .*#1 .*incompatible/)
    assert.deepEqual(JSON.parse(await cli('--json')).hubs[0].notes, [note])
    await assert.rejects(service.remote(service.project(project.id), '/people'), { code: 'HUB_INCOMPATIBLE' })
    const saved = await call(`${base}/api/automerge/operations`, { type: 'task.create', operationId: 'offline', payload: { title: 'Local' } })
    assert.ok(saved.savedLocally && saved.syncPending)
    assert.equal(dials, 0)
  } finally { await service.stop() }
})

test('two real clients create, invite, join, save and share authenticated presence', { timeout: 45000 }, async t => {
  const alice = await fixture(t, 'Alice'), bob = await fixture(t, 'Bob')
  const { result: { project } } = await alice.api('/projects', { name: 'Shared board', operationId: 'create' })
  const { result: again } = await alice.api('/projects', { name: 'Shared board', operationId: 'create' })
  assert.equal(again.project.id, project.id)
  const { result: invitation } = await alice.api(`/projects/${project.id}/invites`, { purpose: 'human', operationId: 'invite' })
  const joined = await enroll(bob, alice, invitation.invitation)
  assert.equal(joined.project.id, project.id)
  assert.notEqual(joined.project.actorId, project.actorId)
  // Bob's replica verifies and stores the records it synced: the genesis and Alice's approval of Bob's machine.
  const { result: { device: aliceDevice } } = await alice.api('/session')
  const { result: { device: bobDevice } } = await bob.api('/session')
  const membership = await eventually(async () => (await bob.api(`/projects/${project.id}`)).result.membership, value => value.machines.length === 2)
  assert.deepEqual(membership.machines.map(machine => machine.id).sort(), [aliceDevice.machineId, bobDevice.machineId].sort())
  assert.equal(membership.people.find(person => person.role === 'owner').displayName, 'Alice')
  assert.equal(membership.people.find(person => person.role === 'member').displayName, 'Bob')
  const path = `/projects/${project.id}/api/automerge/operations`
  const request = { type: 'task.create', operationId: 'bob-task', payload: { title: 'Saved by Bob' } }
  const { result: saved } = await bob.api(path, request)
  assert.equal(saved.savedLocally, true)
  assert.equal(saved.actorId, joined.project.actorId)
  const { result: retried } = await bob.api(path, request)
  assert.equal(retried.replayed, true)
  await eventually(async () => (await alice.api(`/projects/${project.id}/api/automerge/doc`)).result.doc, doc => !!doc.tasks[saved.result.taskId])
  const { result: session } = await bob.api(`/projects/${project.id}/sessions`, { kind: 'browser' })
  await bob.api(`/projects/${project.id}/sessions/${session.sessionId}/report`, { seq: 1, active: true, focusTaskIds: [saved.result.taskId] })
  const { result: presence } = await alice.api(`/projects/${project.id}/presence`)
  assert.equal(presence.actors.find(actor => actor.actorId === joined.project.actorId).state, 'active')
  const { result: spoof, response } = await bob.api(path, { ...request, operationId: 'spoof', actorId: project.actorId }, { failure: true })
  assert.equal(response.status, 403); assert.equal(spoof.code, 'ACTOR_MISMATCH')
})

test('member-issued device and agent invitations preserve Bob and reuse enrolled projects', { timeout: 60000 }, async t => {
  const alice = await fixture(t, 'Alice'), bob = await fixture(t, 'Bob')
  const { result: { project } } = await alice.api('/projects', { name: 'Members', operationId: 'create' })
  const { result: human } = await alice.api(`/projects/${project.id}/invites`, { purpose: 'human', operationId: 'human' })
  await enroll(bob, alice, human.invitation)
  // An agent on Bob's own machine needs no approval: his machine names it through the hub's gate.
  const { result: agent } = await bob.api(`/projects/${project.id}/invites`, { purpose: 'agent', operationId: 'agent' })
  const { result: agentJoin } = await bob.api('/join', { invitation: agent.invitation, operationId: 'agent-join' })
  assert.equal(agentJoin.project.id, project.id)
  assert.equal(Object.keys(bob.client.registry.read().projects).length, 1)
  // Bob, a member, pairs his own second machine; his own machine approves it.
  const { result: device } = await bob.api(`/projects/${project.id}/invites`, { purpose: 'device', operationId: 'device' })
  const linked = await blankClient(t, 'pardner-device-', { deviceName: 'Bob desktop' })
  const pending = await linked.call('/join', { invitation: device.invitation, operationId: 'link' })
  assert.equal(pending.join.linkingAs.name, 'Bob')
  const { result: { requests } } = await bob.api(`/projects/${project.id}/join-requests`)
  assert.equal(requests[0].person.name, 'Bob', 'the approver sees whose identity the machine joins')
  assert.equal(requests[0].device.name, 'Bob desktop')
  await joinApproved({ join: body => linked.call('/join', body), approver: bob.call, invitation: device.invitation, operationId: 'link' })
  const linkedMachine = linked.client.registry.machineKey.machineId
  const { machines, people } = (await alice.api(`/projects/${project.id}`)).result.membership
  assert.equal(machines.find(machine => machine.id === linkedMachine).personId, bob.client.registry.read().identity.id)
  assert.equal(people.length, 2, 'pairing never creates a second person')
  assert.equal(linked.client.registry.read().identity.id, bob.client.registry.read().identity.id)
  assert.notEqual(linked.client.registry.read().identity.id, alice.client.registry.read().identity.id)
  const replay = await bob.api(`/projects/${project.id}/invites`, { purpose: 'device', operationId: 'device' })
  assert.equal(replay.result.invitation, device.invitation)
  assert.equal(replay.result.invite.state, 'redeemed')
})

test('bootstrap, author, observer, claim, native, proxy and project boundaries fail closed', { timeout: 45000 }, async t => {
  const { client, api } = await fixture(t, 'Alice')
  const { result: { project: a } } = await api('/projects', { name: 'A', operationId: 'a' })
  const { result: { project: b } } = await api('/projects', { name: 'B', operationId: 'b' })
  const { result: grant } = await api(`/projects/${a.id}/agent-grant`, {})
  for (const [path, body, code] of [
    [`/projects/${b.id}`, undefined, 'PROJECT_MISMATCH'],
    [`/projects/${a.id}/invites`, { purpose: 'human', operationId: 'bad' }, 'FORBIDDEN'],
    [`/projects/${a.id}/sessions`, { kind: 'browser' }, 'ACTOR_MISMATCH'],
    [`/projects/${a.id}/api/automerge/operations`, { type: 'actor.register', operationId: 'bad', payload: {} }, 'FORBIDDEN'],
    [`/projects/${a.id}/api/pardner/pair`, { code: '123' }, 'FORBIDDEN'],
    [`/projects/${a.id}/api/automerge/ws-ticket`, { purpose: 'replica' }, 'REPLICA_REQUIRED'],
    [`/projects/${a.id}/api/automerge/deliveries?actor=${a.actorId}`, undefined, 'ACTOR_MISMATCH'],
    [`/projects/${a.id}/api/automerge/deliveries/claim`, { actorId: a.actorId }, 'ACTOR_MISMATCH'],
  ]) {
    const { result } = await api(path, body, { failure: true, headers: { Authorization: `Bearer ${grant.token}` } })
    assert.equal(result.code, code, path)
  }
  const anonymous = await fetch(`${client.url}${CLIENT_API}/session`)
  assert.equal(anonymous.status, 401)
  const { result: opening } = await api('/open', {})
  const token = new URLSearchParams(new URL(opening.url).hash.slice(1)).get('grant')
  const exchange = origin => fetch(`${client.url}${CLIENT_API}/bootstrap`, { method: 'POST', headers: { Origin: origin, 'Content-Type': 'application/json' }, body: JSON.stringify({ grant: token }) })
  assert.equal((await exchange('http://evil.example')).status, 403)
  const response = await exchange(client.url)
  assert.equal(response.status, 200)
  const cookie = response.headers.get('set-cookie')
  assert.match(cookie, /HttpOnly/); assert.match(cookie, /SameSite=Strict/)
  assert.equal((await exchange(client.url)).status, 401)
  const csrf = await fetch(`${client.url}${CLIENT_API}/projects`, { method: 'POST', headers: { Cookie: cookie.split(';')[0], 'Content-Type': 'application/json' }, body: JSON.stringify({ name: 'CSRF', operationId: 'csrf' }) })
  assert.equal(csrf.status, 403)
  const { result: listed } = await api('/session')
  const serialized = JSON.stringify(listed)
  assert.ok(!serialized.includes(client.registry.read().operatorToken))
  assert.ok(!serialized.includes(client.project(a.id).internalToken))
})

test('offline restart preserves projects, identity, credentials and operation retries; one child failure is isolated', { timeout: 60000 }, async t => {
  const alice = await fixture(t, 'Alice'), bob = await fixture(t, 'Bob')
  const { result: { project } } = await alice.api('/projects', { name: 'Remote', operationId: 'remote' })
  const { result: invitation } = await alice.api(`/projects/${project.id}/invites`, { purpose: 'human', operationId: 'human' })
  await enroll(bob, alice, invitation.invitation)
  const { result: { project: local } } = await bob.api('/projects', { name: 'Local', operationId: 'local' })
  const identity = bob.client.registry.read().identity
  // Before #256 the ready entry omitted the pin, but the matching approval already saved it.
  const entry = bob.client.project(project.id)
  bob.client.registry.update(state => { delete state.projects[entry.key].expectedHubId })
  assert.throws(() => bob.client.hubPin({ ...entry, expectedHubId: undefined, id: local.id }), { code: 'HUB_PIN_UNAVAILABLE' })
  assert.throws(() => bob.client.hubPin({ ...entry, expectedHubId: 'invalid' }), { code: 'HUB_PIN_UNAVAILABLE' })
  await alice.client.stop()
  const request = { type: 'task.create', operationId: 'offline', payload: { title: 'Offline save' } }
  const path = `/projects/${project.id}/api/automerge/operations`
  const { result: saved } = await bob.api(path, request)
  assert.equal(saved.savedLocally, true)
  assert.equal(saved.syncPending, true)
  await bob.client.stop()
  const restarted = await startClient({ directory: bob.directory })
  t.after(() => restarted.stop())
  assert.equal(restarted.hubSession(restarted.project(project.id)).expectedResponder, entry.expectedHubId)
  assert.equal(restarted.project(project.id).expectedHubId, undefined, 'opening does not rewrite the existing entry')
  assert.deepEqual(restarted.registry.read().identity, identity)
  const call = async (suffix, body) => {
    const response = await fetch(`${restarted.url}${CLIENT_API}${suffix}`, { method: body ? 'POST' : 'GET', headers: { Authorization: `Bearer ${restarted.registry.read().operatorToken}`, 'Content-Type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}) })
    const value = await response.json(); assert.equal(response.status, 200, JSON.stringify(value)); return value
  }
  const replay = await call(path, request)
  assert.equal(replay.replayed, true)
  assert.equal(replay.result.taskId, saved.result.taskId)
  const doc = await call(`/projects/${project.id}/api/automerge/doc`)
  assert.equal(doc.doc.tasks[saved.result.taskId].title, 'Offline save')
  const badRuntime = await restarted.runtime(restarted.project(project.id))
  badRuntime.child.kill('SIGKILL')
  await new Promise(resolve => badRuntime.child.once('exit', resolve))
  const independent = await call(`/projects/${local.id}/api/automerge/operations`, { type: 'task.create', operationId: 'independent', payload: { title: 'Other project works' } })
  assert.equal(independent.savedLocally, true)
  // Stopped before Bob's fixture removes the directory this client uses: after hooks run in the order they were added.
  await restarted.stop()
})

test('recipient proof, removal and changed retries cannot recover another admission', { timeout: 45000 }, async t => {
  const alice = await fixture(t, 'Alice'), bob = await fixture(t, 'Bob')
  const { result: { project } } = await alice.api('/projects', { name: 'Private', operationId: 'create' })
  const { result: invitation } = await alice.api(`/projects/${project.id}/invites`, { purpose: 'human', operationId: 'invite' })
  await enroll(bob, alice, invitation.invitation)
  const attempt = Object.values(bob.client.registry.read().attempts).find(a => a.recipient)
  const enroll2 = async body => {
    const response = await fetch(`${alice.client.url}${CLIENT_API}/enroll`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
    return { status: response.status, result: await response.json() }
  }
  // The same request, resent, reports its approval and the same credential; nothing else does.
  const retry = await enroll2({ action: 'request', ...attempt.recipient })
  assert.equal(retry.status, 200)
  assert.equal(retry.result.receipt.admissionId, attempt.receipt.admissionId)
  assert.equal(retry.result.receipt.machineId, bob.client.registry.machineKey.machineId)
  for (const field of ['deviceToken', 'replicaToken']) assert.equal(retry.result.receipt[field], undefined, 'no bearer credential is issued between machines')
  assert.equal((await enroll2({ action: 'request', ...attempt.recipient, recipientProof: 'different'.repeat(8) })).result.code, 'INVITE_USED')
  assert.equal((await enroll2({ action: 'status', offerId: attempt.recipient.request.offerId, requestId: attempt.requestId, recipientProof: 'different'.repeat(8) })).result.code, 'AUTH_REQUIRED')
  const changed = { ...attempt.recipient, request: { ...attempt.recipient.request, device: { ...attempt.recipient.request.device, name: 'changed' } } }
  assert.equal((await enroll2({ action: 'request', ...changed })).result.code, 'AUTH_REQUIRED', 'a changed request no longer matches its invitation key')
  const { result: changedCreate } = await alice.api('/projects', { name: 'Changed', operationId: 'create' }, { failure: true })
  assert.equal(changedCreate.code, 'OPERATION_ID_REUSED')
  // A machine can't remove itself; the owner removes it, and its writes are refused once the removal is observed.
  const bobMachine = bob.client.registry.machineKey.machineId
  const { result: self } = await bob.api(`/projects/${project.id}/revoke`, { kind: 'machine', id: bobMachine, operationId: 'self' }, { failure: true })
  assert.equal(self.code, 'FORBIDDEN')
  assert.equal(self.error, 'A machine can’t remove itself. Remove it from another of your machines, or ask an admin.')
  await alice.api(`/projects/${project.id}/revoke`, { kind: 'machine', id: bobMachine, operationId: 'remove-bob' })
  await eventually(async () => (await bob.api(`/projects/${project.id}/api/automerge/operations`,
    { type: 'task.create', operationId: `denied-${Date.now()}`, payload: { title: 'denied' } }, { failure: true })).result, result => result.code === 'REVOKED')
})

// The stages are tabled in docs/PARDNER-CHANNEL-SPEC.md, "Enrollment replies by stage".
test('an enrollment caller that proves neither the invitation nor a recipient proof learns nothing about the project', { timeout: 30000 }, async t => {
  const alice = await fixture(t, 'Alice')
  const { result: { project } } = await alice.api('/projects', { name: 'Quiet', operationId: 'create' })
  const { result: invitation } = await alice.api(`/projects/${project.id}/invites`, { purpose: 'human', operationId: 'invite' })
  const { offer, secret } = invitationData(invitation.invitation)
  const endpoint = `${CLIENT_API}/enroll`
  const post = async body => {
    const response = await fetch(`${alice.client.url}${endpoint}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
    return { status: response.status, body: await response.json(), signer: response.headers.get('x-pardner-responder'), signature: response.headers.get('x-pardner-response-signature'),
      sent: JSON.parse(JSON.stringify(body)) }
  }
  // Nothing proved: exactly the code and message, unsigned, as for an invitation the hub never issued.
  const unproved = async (body, status, code, error) => {
    const answer = await post(body)
    assert.deepEqual({ status: answer.status, body: answer.body, signer: answer.signer, signature: answer.signature },
      { status, body: { code, error }, signer: null, signature: null }, JSON.stringify(body).slice(0, 120))
  }
  // Proved: the fields listed, signed by a machine the genesis proves belongs to this project, the way a joiner checks it.
  const proved = async (body, status, fields) => {
    const answer = await post(body)
    assert.equal(answer.status, status, JSON.stringify(answer.body))
    assert.deepEqual(Object.keys(answer.body).sort(), [...fields, 'genesis'].sort())
    verifyMachineAnswer(answer, { projectId: offer.projectId, method: 'POST', suffix: endpoint, body: answer.sent }, answer.signer)
    assert.ok(memberIn([answer.body.genesis], offer.projectId, answer.signer, publicKeyFromMachineId(answer.signer)))
    return answer.body
  }
  const key = generateMachineKey(), agent = setupAgent({ harnessId: 'openai-codex', name: 'Carol agent' })
  const joinBody = (invitationSecret, recipientProof = 'p'.repeat(48)) => {
    const { request, mac } = buildJoinRequest(key, invitationSecret, { offer, personId: key.machineId, identity: { name: 'Carol', email: 'carol@example.test' },
      device: { id: '66666666-7777-4888-9999-aaaaaaaaaaaa', name: 'Carol laptop' }, agent })
    return { action: 'request', request, mac, records: [agentNameRecord(key, offer.projectId, key.machineId, agent)], recipientProof, challenge: 'c'.repeat(43) }
  }
  const wrongSecret = 'w'.repeat(43)

  // No invitation, and an invitation this hub never issued.
  await unproved({ action: 'request' }, 401, 'AUTH_REQUIRED', 'Invalid invitation')
  const wrong = joinBody(wrongSecret)
  await unproved({ ...wrong, request: { ...wrong.request, offerId: 'never-issued-offer' } }, 401, 'AUTH_REQUIRED', 'Invalid invitation')
  // A real offer ID with the wrong invitation secret, for a join request and for the agent-name query.
  await unproved(wrong, 401, 'AUTH_REQUIRED', 'Invalid invitation')
  const query = agentNameQuery(offer.offerId, 'openai-codex')
  await unproved({ ...query, mac: joinMac(wrongSecret, query) }, 401, 'AUTH_REQUIRED', 'Invalid invitation')
  await unproved({ action: 'list', offerId: offer.offerId }, 400, 'INVALID_ARGUMENT', 'Unknown enrollment action')

  // The invitation proved: a refusal the joiner can act on, and its pending request, both authenticated.
  assert.deepEqual(await proved(joinBody(secret, 'short'), 401, ['code', 'error']), { code: 'AUTH_REQUIRED', error: 'Recipient proof required', genesis: alice.client.project(project.id).genesis })
  const stored = await proved(joinBody(secret), 200, ['requestId', 'offerId', 'state', 'expiresAt', 'nonce'])
  assert.equal(stored.state, 'pending')

  // A status poll for that request with a wrong recipient proof, and the same poll replayed, prove nothing.
  const poll = { action: 'status', offerId: offer.offerId, requestId: stored.requestId, recipientProof: 'q'.repeat(48), challenge: 'c'.repeat(43) }
  await unproved(poll, 401, 'AUTH_REQUIRED', 'Join request not found')
  await unproved(poll, 401, 'AUTH_REQUIRED', 'Join request not found')
  // The right proof, and the whole join request replayed, are answered as before.
  await proved({ ...poll, recipientProof: 'p'.repeat(48) }, 200, ['requestId', 'offerId', 'state', 'expiresAt', 'nonce'])
  await proved(joinBody(secret), 200, ['requestId', 'offerId', 'state', 'expiresAt', 'nonce'])
  // The join request replayed with another recipient proof still proves the invitation, so its refusal is authenticated.
  assert.equal((await proved(joinBody(secret, 'r'.repeat(48)), 409, ['code', 'error'])).code, 'INVITE_USED')
})

test('browser WebSocket tickets bind origin, project and principal; direct child credentials remain private', { timeout: 30000 }, async t => {
  const { WebSocket } = await import('ws')
  const { client, api } = await fixture(t, 'Alice')
  const { result: { project } } = await api('/projects', { name: 'Sockets', operationId: 'create' })
  const { result: agent } = await api(`/projects/${project.id}/agent-grant`, {})
  const runtime = await client.runtime(client.project(project.id))
  const direct = await fetch(`http://127.0.0.1:${runtime.connection.httpPort}/automerge/doc`, { headers: { Authorization: `Bearer ${agent.token}` } })
  assert.equal(direct.status, 401)
  const ticket = async () => (await api(`/projects/${project.id}/api/automerge/ws-ticket`, { purpose: 'ui' })).result.ticket
  const connect = (value, token) => new WebSocket(`${client.url.replace('http:', 'ws:')}${project.wsPath}?ticket=${value}`, { headers: { Authorization: `Bearer ${token}` }, handshakeTimeout: 2000 })
  const refused = connect(await ticket(), agent.token)
  await new Promise(resolve => refused.once('error', resolve))
  const acceptedTicket = await ticket()
  const socket = connect(acceptedTicket, client.registry.read().operatorToken)
  t.after(() => socket.terminate())
  const frame = await new Promise((resolve, reject) => { socket.once('message', bytes => resolve(JSON.parse(bytes.toString()))); socket.once('error', reject) })
  assert.equal(frame.type, 'document-state')
  assert.equal(frame.doc.workspaceId, project.id)
  const replay = connect(acceptedTicket, client.registry.read().operatorToken)
  await new Promise(resolve => replay.once('error', resolve))
})

test('WebSocket proxy forwards a document delivered in the same packet as its upstream upgrade', { timeout: 10000 }, async t => {
  const { WebSocket } = await import('ws')
  const { client, api } = await fixture(t, 'Alice')
  const { result: { project } } = await api('/projects', { name: 'Immediate document', operationId: 'create' })
  const runtime = await client.runtime(client.project(project.id))
  const originalPort = runtime.connection.wsPort
  const peers = new Set()
  const server = createServer()
  server.on('upgrade', (request, socket) => {
    peers.add(socket)
    socket.on('error', () => {})
    socket.on('close', () => peers.delete(socket))
    const accept = createHash('sha1').update(request.headers['sec-websocket-key'] + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64')
    const payload = Buffer.from(JSON.stringify({ type: 'document-state', doc: { workspaceId: project.id } }))
    assert.ok(payload.length < 126)
    // One write makes the initial frame available before an awaited open continuation.
    socket.write(Buffer.concat([Buffer.from(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`),
      Buffer.from([0x81, payload.length]), payload]))
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  runtime.connection.wsPort = server.address().port
  t.after(async () => {
    runtime.connection.wsPort = originalPort
    for (const peer of peers) peer.destroy()
    await new Promise(resolve => server.close(resolve))
  })
  const { result: { ticket } } = await api(`/projects/${project.id}/api/automerge/ws-ticket`, { purpose: 'ui' })
  const socket = new WebSocket(`${client.url.replace('http:', 'ws:')}${project.wsPath}?ticket=${ticket}`,
    { headers: { Authorization: `Bearer ${client.registry.read().operatorToken}` }, handshakeTimeout: 2000 })
  t.after(() => socket.terminate())
  const frame = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(Error('Initial upstream document was lost')), 2000)
    socket.once('message', data => { clearTimeout(timer); resolve(JSON.parse(data.toString())) })
    socket.once('error', error => { clearTimeout(timer); reject(error) })
  })
  assert.equal(frame.type, 'document-state')
  assert.equal(frame.doc.workspaceId, project.id)
})

test('agent-only enrollment has its own author and cannot obtain a human browser session', { timeout: 30000 }, async t => {
  // A client without --public-url still invites an agent on this same computer.
  const alice = await fixture(t, 'Alice', { route: false })
  const { result: { project } } = await alice.api('/projects', { name: 'Agent', operationId: 'create' })
  const { result: invitation } = await alice.api(`/projects/${project.id}/invites`, { purpose: 'agent', operationId: 'agent' })
  const box = await blankClient(t, 'pardner-agent-', { setupAgent: { harnessId: 'anthropic-claude-code', name: 'Gamma' } })
  const agent = box.client
  const api = async (path, body) => {
    const response = await fetch(`${agent.url}${CLIENT_API}${path}`, { method: 'POST', headers: { Authorization: `Bearer ${agent.registry.read().operatorToken}`, 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
    return { status: response.status, result: await response.json() }
  }
  // An Agent invitation used on another machine pairs that machine to Alice, for her agents only.
  const input = { invitation: invitation.invitation, operationId: 'join' }
  const joined = await joinApproved({ join: body => box.call('/join', body), approver: alice.call, ...input })
  assert.equal(joined.project.id, project.id)
  assert.equal((await api('/join', input)).status, 200)
  const { membership } = (await alice.api(`/projects/${project.id}`)).result
  assert.equal(membership.machines.find(machine => machine.id === agent.registry.machineKey.machineId).agentsOnly, true)
  assert.equal((await api('/projects', { name: 'Impersonate human', operationId: 'bad' })).status, 403)
  const deniedLaunch = await api('/open', {})
  assert.equal(deniedLaunch.status, 403)
  assert.equal(deniedLaunch.result.code, 'FORBIDDEN')
  assert.equal(deniedLaunch.result.url, undefined)
  const token = agent.auth.browserGrant(agent.url)
  const exchange = await fetch(`${agent.url}${CLIENT_API}/bootstrap`, { method: 'POST', headers: { Origin: agent.url, 'Content-Type': 'application/json' }, body: JSON.stringify({ grant: token }) })
  assert.equal(exchange.status, 403)
  const grant = await api(`/projects/${project.id}/agent-grant`, {})
  assert.equal(grant.status, 200)
  assert.notEqual(grant.result.actorId, project.actorId)
  assert.equal(grant.result.model, undefined)
  assert.equal(grant.result.managedBy, undefined)
})

test('agents are named after their owner and harness; a different name for an enrolled agent is refused, not ignored', { timeout: 45000 }, async t => {
  const priya = await fixture(t, 'Priya Raman', { agent: {} }), marcus = await fixture(t, 'Marcus Lee', { agent: { harnessId: 'anthropic-claude-code' } })
  assert.equal((await priya.api('/session')).result.setupAgent.name, 'Priya Raman’s Codex')
  const { result: { project } } = await priya.api('/projects', { name: 'Names', operationId: 'create' })
  const { result: human } = await priya.api(`/projects/${project.id}/invites`, { purpose: 'human', operationId: 'human' })
  await enroll(marcus, priya, human.invitation)
  const agentNames = actors => Object.values(actors).filter(actor => actor.kind === 'agent').map(actor => actor.displayName).sort()
  const { actors, membership } = (await priya.api(`/projects/${project.id}`)).result
  assert.deepEqual(agentNames(actors), ['Marcus Lee’s Claude', 'Priya Raman’s Codex'])
  // Each agent's signed label (an agent.name record) carries the same name as its Actor.
  assert.deepEqual(membership.agentNames.map(label => label.displayName).sort(), ['Marcus Lee’s Claude', 'Priya Raman’s Codex'])
  // The board reads Actors from the document view, which carries the same names on every member's client.
  await eventually(async () => agentNames((await marcus.api(`/projects/${project.id}/api/automerge/doc`)).result.doc.actors),
    names => names.join() === 'Marcus Lee’s Claude,Priya Raman’s Codex')

  const { result: invitation } = await priya.api(`/projects/${project.id}/invites`, { purpose: 'agent', operationId: 'agent' })
  const directory = await mkdtemp(join(tmpdir(), 'pardner-agent-'))
  const box = await startClient({ directory, port: 0, setupAgent: { harnessId: 'openai-codex', name: 'Overnight Codex' } })
  const boxCall = async (path, body) => {
    const response = await fetch(`${box.url}${CLIENT_API}${path}`, { method: body === undefined ? 'GET' : 'POST', headers: { Authorization: `Bearer ${box.registry.read().operatorToken}`,
      'Content-Type': 'application/json' }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) })
    const result = await response.json()
    if (!response.ok) throw Object.assign(new Error(JSON.stringify(result)), { code: result.code })
    return result
  }
  t.after(async () => { await box.stop(); await rm(directory, { recursive: true, force: true }) })
  const joinBox = async (operationId, agent) => {
    const response = await fetch(`${box.url}${CLIENT_API}/join`, { method: 'POST', headers: { Authorization: `Bearer ${box.registry.read().operatorToken}`,
      'Content-Type': 'application/json' }, body: JSON.stringify({ invitation: invitation.invitation, operationId, ...(agent ? { agent } : {}) }) })
    return { status: response.status, result: await response.json() }
  }
  const refused = await joinBox('overnight')
  assert.equal(refused.status, 409)
  assert.equal(refused.result.code, 'AGENT_NAME_CONFLICT')
  assert.equal(refused.result.error, 'Priya Raman already has a Codex agent in this project named “Priya Raman’s Codex”. ' +
    'Each person has one agent per harness, and agents keep the name they joined with. Use that name, or none, to add this computer to it.')
  assert.deepEqual(agentNames(priya.client.project(project.id).people), ['Marcus Lee’s Claude', 'Priya Raman’s Codex'])
  assert.deepEqual(Object.values(priya.client.registry.read().invites[invitationData(invitation.invitation).id].requests ?? {}), [],
    'the refusal took no place on the invitation')
  // The refusal left the invitation usable: the same computer joins as a new, explicitly named agent instead.
  const joined = await joinApproved({ join: body => boxCall('/join', body), approver: priya.call, invitation: invitation.invitation,
    operationId: 'overnight-claude', agent: { harnessId: 'anthropic-claude-code', name: 'Overnight Claude' } })
  assert.equal(joined.project.id, project.id)
  assert.deepEqual(agentNames(priya.client.project(project.id).people), ['Marcus Lee’s Claude', 'Overnight Claude', 'Priya Raman’s Codex'])
  const labels = (await priya.api(`/projects/${project.id}`)).result.membership.agentNames.map(label => label.displayName).sort()
  assert.deepEqual(labels, ['Marcus Lee’s Claude', 'Overnight Claude', 'Priya Raman’s Codex'])
})

test('a machine paired with no agent name given labels its agent with the name that agent was enrolled under', { timeout: 60000 }, async t => {
  const priya = await fixture(t, 'Priya Raman', { agent: {} })
  const { result: { project } } = await priya.api('/projects', { name: 'Labels', operationId: 'create' })
  const machine = async setupAgent => {
    const directory = await mkdtemp(join(tmpdir(), 'pardner-agent-'))
    const client = await startClient({ directory, port: 0, setupAgent })
    t.after(async () => { await client.stop(); await rm(directory, { recursive: true, force: true }) })
    const call = async (path, body) => {
      const response = await fetch(`${client.url}${CLIENT_API}${path}`, { method: body === undefined ? 'GET' : 'POST', headers: { Authorization: `Bearer ${client.registry.read().operatorToken}`,
        'Content-Type': 'application/json' }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) })
      const result = await response.json()
      if (!response.ok) throw Object.assign(new Error(JSON.stringify(result)), { code: result.code })
      return result
    }
    return { client, call }
  }
  const pair = async (box, operationId) => {
    const { result: invitation } = await priya.api(`/projects/${project.id}/invites`, { purpose: 'agent', operationId })
    await joinApproved({ join: body => box.call('/join', body), approver: priya.call, invitation: invitation.invitation, operationId })
  }
  // Priya's Claude agent is enrolled from one machine under a name of its own.
  await pair(await machine({ harnessId: 'anthropic-claude-code', name: 'Overnight Claude' }), 'first')
  // A second machine runs the same agent and gives no name.
  const second = await machine({ harnessId: 'anthropic-claude-code' })
  await pair(second, 'second')
  const { actors, membership } = (await priya.api(`/projects/${project.id}`)).result
  const actor = Object.values(actors).find(entry => entry.kind === 'agent' && entry.harnessId === 'anthropic-claude-code')
  assert.equal(actor.displayName, 'Overnight Claude')
  const label = membership.agentNames.find(entry => entry.machineId === second.client.registry.machineKey.machineId)
  assert.equal(label.id, actor.id)
  assert.equal(label.displayName, 'Overnight Claude', 'the new machine’s signed label agrees with the Actor')
})

test('reopening with a new browser principal replays setup instead of allocating projects or recipient proofs', { timeout: 30000 }, async t => {
  const alice = await fixture(t, 'Alice'), bob = await fixture(t, 'Bob')
  const bootstrap = async client => {
    const grant = client.auth.browserGrant(client.url)
    const response = await fetch(`${client.url}${CLIENT_API}/bootstrap`, { method: 'POST', headers: { Origin: client.url, 'Content-Type': 'application/json' }, body: JSON.stringify({ grant }) })
    assert.equal(response.status, 200)
    return response.headers.get('set-cookie').split(';')[0]
  }
  const request = async (client, cookie, path, body) => {
    const response = await fetch(`${client.url}${CLIENT_API}${path}`, { method: 'POST', headers: { Cookie: cookie, Origin: client.url, 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
    const result = await response.json(); assert.equal(response.status, 200, JSON.stringify(result)); return result
  }
  const create = { name: 'Across sessions', operationId: 'browser-create' }
  const firstCookie = await bootstrap(alice.client)
  const first = await request(alice.client, firstCookie, '/projects', create)
  const secondCookie = await bootstrap(alice.client)
  assert.notEqual(firstCookie, secondCookie)
  const second = await request(alice.client, secondCookie, '/projects', create)
  assert.equal(first.project.id, second.project.id)
  const inviteInput = { purpose: 'human', operationId: 'browser-invite' }
  const invited = await request(alice.client, firstCookie, `/projects/${first.project.id}/invites`, inviteInput)
  assert.equal((await request(alice.client, secondCookie, `/projects/${first.project.id}/invites`, inviteInput)).invitation, invited.invitation)
  const join = { invitation: invited.invitation, operationId: 'browser-join' }
  const bobCookie = await bootstrap(bob.client)
  const joined = await joinApproved({ join: body => request(bob.client, bobCookie, '/join', body), approver: alice.call, ...join })
  const attemptsBefore = bob.client.registry.read().attempts
  const again = await request(bob.client, await bootstrap(bob.client), '/join', join)
  assert.equal(joined.project.id, again.project.id)
  assert.deepEqual(bob.client.registry.read().attempts, attemptsBefore)
  assert.equal(Object.keys(bob.client.registry.read().projects).length, 1)
})

test('one identity cannot be admitted twice through two unrelated invitations', { timeout: 30000 }, async t => {
  const alice = await fixture(t, 'Alice'), bob = await fixture(t, 'Bob')
  const { result: { project } } = await alice.api('/projects', { name: 'Concurrent admission', operationId: 'create' })
  const first = (await alice.api(`/projects/${project.id}/invites`, { purpose: 'human', operationId: 'one' })).result
  const second = (await alice.api(`/projects/${project.id}/invites`, { purpose: 'human', operationId: 'two' })).result
  const pending = await Promise.all([first, second].map(({ invitation }, index) => bob.call('/join', { invitation, operationId: `join-${index}` })))
  await enroll(bob, alice, first.invitation, 'join-0')
  const { request } = (await alice.call(`/projects/${project.id}/join-requests/${pending[1].join.requestId}/code`, {}))
  const { result, response } = await alice.api(`/projects/${project.id}/join-requests/${request.id}/approve`, { code: request.code }, { failure: true })
  assert.equal(response.status, 409); assert.equal(result.code, 'ALREADY_MEMBER')
  assert.equal((await alice.api(`/projects/${project.id}`)).result.membership.people.length, 2)
})

test('a second harness reuses Bob’s replica with distinct authorship, remote presence and delivery admission', { timeout: 45000 }, async t => {
  const { mkdtemp, writeFile, readFile } = await import('node:fs/promises')
  const { execFile } = await import('node:child_process')
  const { promisify } = await import('node:util')
  const execute = promisify(execFile)
  const alice = await fixture(t, 'Alice'), bob = await fixture(t, 'Bob')
  const { result: { project } } = await alice.api('/projects', { name: 'Two harnesses', operationId: 'create' })
  const { result: human } = await alice.api(`/projects/${project.id}/invites`, { purpose: 'human', operationId: 'human' })
  await enroll(bob, alice, human.invitation)
  const original = bob.client.registry.read()
  const runtime = await bob.client.runtime(bob.client.project(project.id))
  const { result: codex } = await bob.api(`/projects/${project.id}/agent-grant`, {})
  const { result: invitation } = await bob.api(`/projects/${project.id}/invites`, { purpose: 'agent', operationId: 'claude-invite' })
  const privateDirectory = await mkdtemp(join(tmpdir(), 'pardner-second-harness-'))
  t.after(() => rm(privateDirectory, { recursive: true, force: true }))
  const invitationFile = join(privateDirectory, 'invite.txt')
  await writeFile(invitationFile, invitation.setupPrompt, { mode: 0o600 })
  const cli = async args => {
    const { stdout } = await execute(process.execPath, ['bin/pardner.js', 'client', ...args, '--data', bob.directory])
    const result = JSON.parse(stdout); assert.equal(result.success, true); return result
  }
  const joinArgs = ['join', '--invitation-file', invitationFile, '--operation-id', 'claude-join', '--harness', 'anthropic-claude-code',
    '--name', 'Gamma', '--model', 'reported-model', '--managed-by', 'T3']
  assert.equal((await cli(joinArgs)).project.id, project.id)
  assert.equal((await cli(joinArgs)).project.id, project.id)
  for (const agent of [
    { harnessId: 'cursor', name: 'Gamma', model: 'reported-model', managedBy: 'T3' },
    { harnessId: 'anthropic-claude-code', name: 'Changed', model: 'reported-model', managedBy: 'T3' },
    { harnessId: 'anthropic-claude-code', name: 'Gamma', model: 'changed-model', managedBy: 'T3' },
    { harnessId: 'anthropic-claude-code', name: 'Gamma', model: 'reported-model', managedBy: 'Changed' },
  ]) {
    const changed = await bob.api('/join', { invitation: invitation.setupPrompt, operationId: 'claude-join', agent }, { failure: true })
    assert.equal(changed.result.code, 'OPERATION_ID_REUSED')
  }
  const grantFile = join(privateDirectory, 'agent.json')
  const selected = await cli(['agent-grant', '--project', project.id, '--harness', 'anthropic-claude-code', '--output-file', grantFile])
  const claude = JSON.parse(await readFile(grantFile, 'utf8'))
  assert.equal(claude.harnessId, 'anthropic-claude-code')
  assert.equal(claude.model, 'reported-model')
  assert.equal(claude.managedBy, 'T3')
  assert.equal((await bob.api(`/projects/${project.id}/agent-grant`, {})).result.model, undefined)
  assert.equal(selected.actorId, actorId(original.identity.id, 'anthropic-claude-code'))
  assert.notEqual(claude.actorId, codex.actorId)
  assert.deepEqual(bob.client.registry.read().setupAgent, original.setupAgent)
  assert.deepEqual(bob.client.registry.read().identity, original.identity)
  assert.equal(Object.keys(bob.client.registry.read().projects).length, 1)
  assert.equal(await bob.client.runtime(bob.client.project(project.id)), runtime)
  assert.equal((await bob.api(`/projects/${project.id}/agent-grant`, {})).result.actorId, codex.actorId)
  assert.equal(bob.client.project(project.id).people[claude.actorId].displayName, 'Gamma')
  const saved = await cli(['operation', '--project', project.id, '--harness', 'anthropic-claude-code', '--request',
    JSON.stringify({ type: 'task.create', operationId: 'claude-task', payload: { title: 'Claude wrote this' } })])
  assert.equal(saved.actorId, claude.actorId); assert.equal(saved.savedLocally, true)
  await eventually(async () => (await alice.api(`/projects/${project.id}/api/automerge/doc`)).result.doc, doc => !!doc.tasks[saved.result.taskId])
  const asClaude = { headers: { Authorization: `Bearer ${claude.token}` } }
  const { result: session } = await bob.api(`/projects/${project.id}/sessions`, { kind: 'agent', model: 'reported-model', managedBy: 'T3' }, asClaude)
  await bob.api(`/projects/${project.id}/sessions/${session.sessionId}/report`, { seq: 1, active: true, focusTaskIds: [saved.result.taskId] }, asClaude)
  const presence = (await alice.api(`/projects/${project.id}/presence`)).result.actors.find(actor => actor.actorId === claude.actorId)
  assert.equal(presence.state, 'active')
  assert.equal(presence.sessions[0].harnessId, 'anthropic-claude-code')
  assert.equal(presence.sessions[0].model, 'reported-model')
  const comment = await alice.api(`/projects/${project.id}/api/automerge/operations`, { type: 'comment.add', operationId: 'mention-claude',
    payload: { taskId: saved.result.taskId, text: `@${bob.client.project(project.id).people[claude.actorId].handle} please review` } })
  assert.equal(comment.result.result.mentionIds.length, 1)
  const pending = await bob.api(`/projects/${project.id}/api/automerge/deliveries`, undefined, asClaude)
  assert.equal(pending.result.mentions.length, 1)
  const claim = await bob.api(`/projects/${project.id}/api/automerge/deliveries/claim`, { requestId: 'claude-claim' }, asClaude)
  assert.equal(claim.result.claimed, true)
  assert.equal(claim.result.mention.toActorId, claude.actorId)
  await bob.api(`/projects/${project.id}/api/automerge/deliveries/release`, { mentionId: claim.result.mention.id, claimToken: claim.result.claimToken }, asClaude)
  for (const input of [{ harnessId: 'cursor' }, { harnessId: 'anthropic-claude-code', humanId: alice.client.registry.read().identity.id },
    { harnessId: 'anthropic-claude-code', actorId: actorId(alice.client.registry.read().identity.id, 'anthropic-claude-code') }]) {
    const denied = await bob.api(`/projects/${project.id}/agent-grant`, input, { failure: true })
    assert.equal(denied.response.status, 403)
  }
  const injected = await bob.api(`/projects/${project.id}/api/automerge/operations`, { type: 'task.create', operationId: 'spoof-human',
    actorId: project.actorId, payload: { title: 'Denied' } }, { ...asClaude, failure: true })
  assert.equal(injected.result.code, 'ACTOR_MISMATCH')
  await bob.api(`/projects/${project.id}/revoke`, { kind: 'agent', id: claude.actorId, operationId: 'revoke-claude' })
  const revoked = await bob.api(`/projects/${project.id}/agent-grant`, { harnessId: 'anthropic-claude-code' }, { failure: true })
  assert.equal(revoked.result.code, 'ACTOR_REVOKED')
  assert.equal(revoked.result.error, 'This agent was revoked on this computer. Join a new Agent invitation here to restore it.')
  const stillHuman = await bob.api(`/projects/${project.id}/api/automerge/operations`, { type: 'task.create', operationId: 'human-still-active', payload: { title: 'Bob still works' } })
  assert.equal(stillHuman.result.savedLocally, true)
  // Following that advice works (#153): a new Agent invitation joined here restores the harness.
  const { result: again } = await bob.api(`/projects/${project.id}/invites`, { purpose: 'agent', operationId: 'claude-again' })
  await bob.api('/join', { invitation: again.invitation, operationId: 'claude-again', agent: { harnessId: 'anthropic-claude-code', name: 'Gamma', model: 'reported-model', managedBy: 'T3' } })
  assert.equal((await bob.api(`/projects/${project.id}/agent-grant`, { harnessId: 'anthropic-claude-code' })).result.actorId, claude.actorId)
})

test('the hub client also enrolls a second harness without changing its setup agent or runtime', { timeout: 30000 }, async t => {
  const alice = await fixture(t, 'Alice')
  const initial = alice.client.registry.read()
  const { result: { project } } = await alice.api('/projects', { name: 'Local harnesses', operationId: 'create' })
  const runtime = await alice.client.runtime(alice.client.project(project.id))
  const { result: invitation } = await alice.api(`/projects/${project.id}/invites`, { purpose: 'agent', operationId: 'invite' })
  await alice.api('/join', { invitation: invitation.invitation, operationId: 'join-claude', agent: { harnessId: 'anthropic-claude-code', name: 'Gamma' } })
  const { result: selected } = await alice.api(`/projects/${project.id}/agent-grant`, { harnessId: 'anthropic-claude-code' })
  const { result: original } = await alice.api(`/projects/${project.id}/agent-grant`, {})
  assert.notEqual(selected.actorId, original.actorId)
  const { result: saved } = await alice.api(`/projects/${project.id}/api/automerge/operations`, { type: 'task.create', operationId: 'claude-task', payload: { title: 'By Claude' } },
    { headers: { Authorization: `Bearer ${selected.token}` } })
  assert.equal(saved.actorId, selected.actorId)
  assert.equal(saved.savedLocally, true)
  assert.equal(await alice.client.runtime(alice.client.project(project.id)), runtime)
  assert.equal(Object.keys(alice.client.registry.read().projects).length, 1)
  assert.deepEqual(alice.client.registry.read().setupAgent, initial.setupAgent)
  assert.deepEqual(alice.client.registry.read().identity, initial.identity)
})

test('an agent enrolls under any well-formed harness ID, which names it and grants no more than a known harness', { timeout: 60000 }, async t => {
  const alice = await fixture(t, 'Alice'), bob = await fixture(t, 'Bob')
  const { result: { project } } = await alice.api('/projects', { name: 'Any harness', operationId: 'create' })
  const { result: human } = await alice.api(`/projects/${project.id}/invites`, { purpose: 'human', operationId: 'human' })
  await enroll(bob, alice, human.invitation)
  const bobId = bob.client.registry.read().identity.id
  const grant = (body, options) => bob.api(`/projects/${project.id}/agent-grant`, body, options)
  const { result: invitation } = await bob.api(`/projects/${project.id}/invites`, { purpose: 'agent', operationId: 'devin-invite' })
  for (const harnessId of ['Devin', 'devin_ai', 'devin ai', '-devin', 'devin-', 'de--vin', '1devin', 'd'.repeat(33), 'dévin', '', 7]) {
    const join = await bob.api('/join', { invitation: invitation.invitation, operationId: `malformed-${harnessId}`, agent: { harnessId } }, { failure: true })
    assert.deepEqual([join.response.status, join.result.code, join.result.error], [400, 'INVALID_ARGUMENT', UNSUPPORTED_HARNESS], `join as ${harnessId}`)
    const refused = await grant({ harnessId }, { failure: true })
    assert.deepEqual([refused.response.status, refused.result.code], [400, 'INVALID_ARGUMENT'], `grant for ${harnessId}`)
  }
  // A well-formed ID nobody enrolled here has no credential.
  assert.equal((await grant({ harnessId: 'devin' }, { failure: true })).response.status, 403)

  await bob.api('/join', { invitation: invitation.invitation, operationId: 'devin-join', agent: { harnessId: 'devin' } })
  const { result: devin } = await grant({ harnessId: 'devin' })
  const { result: codex } = await grant({})
  assert.equal(devin.actorId, actorId(bobId, 'devin'))
  assert.equal(devin.harnessId, 'devin')
  assert.deepEqual(Object.keys(devin).sort(), Object.keys(codex).sort(), 'the same credential a known harness gets')
  assert.equal(bob.client.project(project.id).people[devin.actorId].displayName, 'Bob’s devin')

  // It writes as itself, and every member attributes the write to it rather than flagging the Actor.
  const asDevin = { headers: { Authorization: `Bearer ${devin.token}` } }
  const { result: saved } = await bob.api(`/projects/${project.id}/api/automerge/operations`,
    { type: 'task.create', operationId: 'devin-task', payload: { title: 'Written by Devin' } }, asDevin)
  assert.equal(saved.actorId, devin.actorId)
  const signer = await eventually(async () => (await alice.api(`/projects/${project.id}/api/automerge/activity?limit=100`)).result
    .entries.find(entry => entry.key === saved.operationId)?.changes[0], change => change?.state === 'signed', 30000)
  assert.equal(signer.machineId, bob.client.registry.machineKey.machineId)
  assert.equal(signer.actorMismatch, undefined)

  // The label confers nothing a known harness's agent lacks: each request is refused the same way for both.
  const bobHuman = actorId(bobId)
  const attempts = label => [
    ['GET', `/projects/${project.id}/invites`],
    ['POST', `/projects/${project.id}/invites`, { purpose: 'agent', operationId: `${label}-invite` }],
    ['POST', `/projects/${project.id}/agent-grant`, { harnessId: 'devin' }],
    ['POST', `/projects/${project.id}/revoke`, { kind: 'agent', id: label === 'devin' ? codex.actorId : devin.actorId, operationId: `${label}-revoke` }],
    ['POST', `/projects/${project.id}/api/automerge/operations`, { type: 'task.create', operationId: `${label}-as-bob`, actorId: bobHuman, payload: { title: 'Denied' } }],
  ]
  for (const [index, [method, path, body]] of attempts('devin').entries()) {
    const outcome = async (credential, request) => {
      const { result, response } = await bob.api(path, method === 'GET' ? undefined : request, { headers: { Authorization: `Bearer ${credential.token}` }, failure: true })
      return [response.status, result.code]
    }
    const asKnown = await outcome(codex, attempts('codex')[index][2]), asLabel = await outcome(devin, body)
    assert.ok(asKnown[0] >= 400, `${method} ${path} refuses a known harness's agent`)
    assert.deepEqual(asLabel, asKnown, `${method} ${path}`)
  }
})

test('a rejected enrollment leaves the invitation usable by its intended recipient', { timeout: 45000 }, async t => {
  const alice = await fixture(t, 'Alice'), bob = await fixture(t, 'Bob')
  const { result: { project } } = await alice.api('/projects', { name: 'Devices', operationId: 'create' })
  const { result: device } = await alice.api(`/projects/${project.id}/invites`, { purpose: 'device', operationId: 'device' })
  const { result: wrong, response } = await bob.api('/join', { invitation: device.invitation, operationId: 'wrong-person' }, { failure: true })
  assert.equal(response.status, 409); assert.equal(wrong.code, 'IDENTITY_MISMATCH')
  assert.deepEqual(alice.client.registry.read().invites[device.invite.id].requests, {}, 'a refused attempt never reaches the hub')
  const linked = await blankClient(t, 'pardner-device-', { deviceName: 'Alice desktop' })
  await joinApproved({ join: body => linked.call('/join', body), approver: alice.call, invitation: device.invitation, operationId: 'link' })
  assert.equal(linked.client.registry.read().identity.id, alice.client.registry.read().identity.id)
  assert.equal(alice.client.registry.read().invites[device.invite.id].state, 'redeemed')
})

test('a revoked invitation cannot be approved, and an approval in progress cannot be revoked', { timeout: 45000 }, async t => {
  const alice = await fixture(t, 'Alice'), bob = await fixture(t, 'Bob')
  const { result: { project } } = await alice.api('/projects', { name: 'Race', operationId: 'create' })
  const { result: invitation } = await alice.api(`/projects/${project.id}/invites`, { purpose: 'human', operationId: 'invite' })
  const { join } = await bob.call('/join', { invitation: invitation.invitation, operationId: 'join' })
  const { request } = await alice.call(`/projects/${project.id}/join-requests/${join.requestId}/code`, {})
  await alice.api(`/projects/${project.id}/invites/${invitation.invite.id}/revoke`, {})
  const refused = await alice.api(`/projects/${project.id}/join-requests/${join.requestId}/approve`, { code: request.code }, { failure: true })
  assert.equal(refused.response.status, 404, JSON.stringify(refused.result), 'the revoked invitation’s request is gone from the approver’s list')
  const { result, response } = await bob.api('/join', { invitation: invitation.invitation, operationId: 'join' }, { failure: true })
  assert.equal(response.status, 403, JSON.stringify(result)); assert.equal(result.code, 'JOIN_REJECTED')
  assert.equal(result.error, 'The invitation was revoked')
  assert.ok(Object.values(alice.client.project(project.id).admissions).every(admission => admission.state !== 'active'))
  assert.equal(Object.values(bob.client.registry.read().projects).length, 0)

  const { result: second } = await alice.api(`/projects/${project.id}/invites`, { purpose: 'human', operationId: 'second' })
  const register = alice.client.registerActor.bind(alice.client)
  let revocation
  alice.client.registerActor = async (...args) => {
    revocation ??= alice.api(`/projects/${project.id}/invites/${second.invite.id}/revoke`, {}, { failure: true })
    return register(...args)
  }
  await enroll(bob, alice, second.invitation, 'join-second')
  const late = await revocation
  assert.equal(late.response.status, 409); assert.equal(late.result.code, 'REQUEST_CLOSED')
  assert.equal(alice.client.registry.read().invites[second.invite.id].state, 'redeemed')
})

test('a browser may keep the built assets, whose names change with their content, and nothing else', { timeout: 30000 }, async t => {
  const directory = await mkdtemp(join(tmpdir(), 'pardner-client-assets-')), uiDirectory = join(directory, 'ui')
  await mkdir(join(uiDirectory, 'assets'), { recursive: true })
  await writeFile(join(uiDirectory, 'index.html'), '<script src="/pardner/assets/index-1.js"></script>')
  await writeFile(join(uiDirectory, 'assets', 'index-1.js'), 'export {}')
  const client = await startClient({ directory: join(directory, 'client'), port: 0, gitDirectory: directory, uiDirectory })
  t.after(async () => { await client.stop(); await rm(directory, { recursive: true, force: true }) })
  const get = path => fetch(`${client.url}${path}`)
  const asset = await get('/pardner/assets/index-1.js')
  assert.equal(asset.status, 200)
  assert.equal(asset.headers.get('cache-control'), 'public, max-age=31536000, immutable')
  assert.equal(asset.headers.get('x-frame-options'), 'DENY')
  // The page names the current assets, so it is always asked for; so is everything that holds project data or fails.
  for (const [path, status] of [['/pardner/', 200], ['/pardner/index.html', 200], ['/pardner/config', 200], ['/pardner/assets/index-0.js', 404], [`${CLIENT_API}/session`, 401]]) {
    const response = await get(path)
    assert.deepEqual([response.status, response.headers.get('cache-control')], [status, 'no-store'], path)
  }
})

test('an unauthenticated WebSocket upgrade cannot restart a dead project runtime', { timeout: 30000 }, async t => {
  const { WebSocket } = await import('ws')
  const { client, api } = await fixture(t, 'Alice')
  const { result: { project } } = await api('/projects', { name: 'Dormant', operationId: 'create' })
  const runtime = await client.runtime(client.project(project.id))
  runtime.child.kill('SIGKILL')
  await new Promise(resolve => runtime.child.once('exit', resolve))
  const socket = new WebSocket(`${client.url.replace(/^http/, 'ws')}${CLIENT_API}/projects/${project.id}/ws?ticket=forged`, { headers: { Origin: client.url } })
  const outcome = await new Promise(resolve => { socket.once('error', error => resolve(error.message)); socket.once('open', () => resolve('open')) })
  assert.match(outcome, /401/)
  assert.equal(client.runtimes.get(client.project(project.id).key), runtime, 'the dead runtime must not be replaced by an anonymous socket')
  assert.equal(client.starting.size, 0)
})

test('another machine’s handshake cannot wake a dead hosted runtime, which restarts by itself after the backoff', { timeout: 30000 }, async t => {
  const { WebSocket } = await import('ws')
  const { client, call } = await blankClient(t, 'pardner-revive-', { restartBackoffMs: 400 })
  await call('/identity', { name: 'Alice', email: 'alice@example.test', operationId: 'identity' })
  const { project } = await call('/projects', { name: 'Dormant hub', operationId: 'create' })
  const key = client.project(project.id).key
  const runtime = await client.runtime(client.project(project.id))
  runtime.child.kill('SIGKILL')
  await new Promise(resolve => runtime.child.once('exit', resolve))
  // The hello is unauthenticated, so it gets an outage, not a fresh runtime.
  const hello = createHello(generateMachineKey(), { projectId: project.id, route: `${client.url}${CLIENT_API}/replica/${project.id}`, role: 'replica' })
  const response = await fetch(`${client.url}${CLIENT_API}/replica/${project.id}/session`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ hello }) })
  assert.equal(response.status, 503); assert.equal((await response.json()).code, 'HUB_UNAVAILABLE')
  const socket = new WebSocket(`${client.url.replace(/^http/, 'ws')}${CLIENT_API}/replica/${project.id}/native`)
  assert.match(await new Promise(resolve => { socket.once('error', error => resolve(error.message)); socket.once('open', () => resolve('open')) }), /401/)
  assert.equal(client.runtimes.get(key), runtime, 'no anonymous request replaced the dead runtime')
  assert.equal(client.starting.size, 0)
  const deadline = Date.now() + 15000
  const restarted = () => { const current = client.runtimes.get(key); return current && current !== runtime && !current.dead }
  while (!restarted()) {
    assert.ok(Date.now() < deadline, 'the hosted runtime was never restarted')
    await new Promise(resolve => setTimeout(resolve, 50))
  }
  assert.equal(client.runtimes.get(key).connection.workspaceId, project.id)
})

test('a hosted project whose restart, or start with the client, fails is started again until it runs', { timeout: 45000 }, async t => {
  const { ClientRuntime } = await import('../lib/client-runtime.js')
  const start = ClientRuntime.start
  t.after(() => { ClientRuntime.start = start })
  // Every start fails until `failures` of them have, as they would while the disk is full.
  const failing = failures => { const attempts = []; ClientRuntime.start = async (...args) => {
    attempts.push(Date.now())
    if (attempts.length <= failures) throw Object.assign(new Error('simulated start failure'), { code: 'STORAGE_FAILED' })
    return start(...args)
  }; return attempts }
  const options = { restartBackoffMs: 200 }
  const { client, call, directory } = await blankClient(t, 'pardner-revive-', options)
  await call('/identity', { name: 'Alice', email: 'alice@example.test', operationId: 'identity' })
  const { project } = await call('/projects', { name: 'Full disk', operationId: 'create' })
  const key = client.project(project.id).key
  const running = async (owner, message) => {
    const deadline = Date.now() + 15000
    while (!owner.runtimes.get(key) || owner.runtimes.get(key).dead) {
      assert.ok(Date.now() < deadline, message)
      await new Promise(resolve => setTimeout(resolve, 20))
    }
  }

  const restarts = failing(3)
  const runtime = await client.runtime(client.project(project.id))
  runtime.child.kill('SIGKILL')
  await new Promise(resolve => runtime.child.once('exit', resolve))
  await running(client, 'the hosted runtime was never restarted after a failed restart')
  assert.equal(restarts.length, 4)
  const waits = restarts.slice(1).map((at, index) => at - restarts[index])
  assert.ok(waits[1] > waits[0] && waits[2] > waits[1], `each wait is longer than the last: ${waits}`)

  await client.stop()
  const starts = failing(1)
  const again = await startClient({ directory, port: 0, deviceName: 'Alice laptop', ...options })
  t.after(() => again.stop())
  assert.equal(again.runtimes.has(key), false)
  await running(again, 'the hosted runtime was never started after its first start failed')
  assert.equal(starts.length, 2)
})

test('a client that stops while a hosted project waits to be started again starts nothing more', { timeout: 30000 }, async t => {
  const { ClientRuntime } = await import('../lib/client-runtime.js')
  const { client, call } = await blankClient(t, 'pardner-revive-', { restartBackoffMs: 200 })
  await call('/identity', { name: 'Alice', email: 'alice@example.test', operationId: 'identity' })
  const { project } = await call('/projects', { name: 'Stopping', operationId: 'create' })
  const runtime = await client.runtime(client.project(project.id))
  const start = ClientRuntime.start
  t.after(() => { ClientRuntime.start = start })
  let starts = 0
  ClientRuntime.start = async () => { starts++; throw new Error('simulated start failure') }
  runtime.child.kill('SIGKILL')
  await eventually(async () => starts, count => count === 1)
  await client.stop()
  await new Promise(resolve => setTimeout(resolve, 600))
  assert.equal(starts, 1)
})

test('gateway error pages and hub 5xx responses are outages: replicas keep saving locally and an unsigned refusal cannot revoke', { timeout: 45000 }, async t => {
  const gate = await new NetworkGate({ httpUrl: 'http://127.0.0.1:9' }).start()
  t.after(() => gate.close())
  const alice = await fixture(t, 'Alice', { route: gate.httpUrl }), bob = await fixture(t, 'Bob')
  gate.retarget({ httpUrl: alice.client.url })
  const { result: { project } } = await alice.api('/projects', { name: 'Degraded', operationId: 'create' })
  const { result: invitation } = await alice.api(`/projects/${project.id}/invites`, { purpose: 'human', operationId: 'invite' })
  await enroll(bob, alice, invitation.invitation)
  let reply = { status: 502, type: 'text/html', body: '<html><body><h1>502 Bad Gateway</h1></body></html>' }
  const gateway = createServer((_req, res) => { res.writeHead(reply.status, { 'Content-Type': reply.type }); res.end(reply.body) })
  await new Promise(resolve => gateway.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise(resolve => gateway.close(resolve)))
  // Fail the gateway itself. Both transports now use the route owned by the live replica.
  gate.partition(true)
  gate.retarget({ httpUrl: `http://127.0.0.1:${gateway.address().port}` })
  gate.partition(false)
  const path = `/projects/${project.id}/api/automerge/operations`
  const { result: html } = await bob.api(path, { type: 'task.create', operationId: 'through-502', payload: { title: 'Saved behind a 502 page' } })
  assert.equal(html.savedLocally, true)
  const { result: view } = await bob.api(`/projects/${project.id}`)
  assert.equal(view.project.id, project.id)
  assert.equal(view.presence.available, false, 'remote presence is reported unavailable, not failed')
  const { result: doc } = await bob.api(`/projects/${project.id}/api/automerge/doc`)
  assert.equal(doc.doc.tasks[html.result.taskId].title, 'Saved behind a 502 page')
  reply = { status: 503, type: 'application/json', body: JSON.stringify({ code: 'SERVICE_STOPPING', error: 'The service is stopping' }) }
  const { result: stopping } = await bob.api(path, { type: 'task.create', operationId: 'through-503', payload: { title: 'Saved while the hub restarts' } })
  assert.equal(stopping.savedLocally, true)
  // A write checks this machine's own records and never waits on the hub; an authentication failure is not a removal.
  reply = { status: 401, type: 'application/json', body: JSON.stringify({ code: 'AUTH_REQUIRED', error: 'Sign in again' }) }
  const { result: unauthenticated } = await bob.api(path, { type: 'task.create', operationId: 'through-401', payload: { title: 'Saved through a 401' } })
  assert.equal(unauthenticated.savedLocally, true)
  reply = { status: 200, type: 'application/json', body: JSON.stringify({ welcome: { records: [] } }) }
  assert.equal((await bob.api(`/projects/${project.id}`)).result.project.id, project.id, 'an unsigned opening reply is an outage')
  reply = { status: 403, type: 'application/json', body: JSON.stringify({ code: 'REVOKED', error: 'This machine was removed from the project' }) }
  assert.equal((await bob.api(`/projects/${project.id}`)).result.project.id, project.id)
  const { result: kept } = await bob.api(path, { type: 'task.create', operationId: 'after-unsigned-refusal', payload: { title: 'Still a member' } })
  assert.equal(kept.savedLocally, true)

})

test('without --public-url, Human and My device invitations are refused at issue time and nothing is recorded', { timeout: 30000 }, async t => {
  const alice = await fixture(t, 'Alice', { route: false })
  const { result: { project } } = await alice.api('/projects', { name: 'Loopback only', operationId: 'create' })
  for (const purpose of ['human', 'device']) {
    const { result, response } = await alice.api(`/projects/${project.id}/invites`, { purpose, operationId: `invite-${purpose}` }, { failure: true })
    assert.equal(response.status, 409); assert.equal(result.code, 'PUBLIC_URL_REQUIRED')
    assert.equal(result.error, `A ${purpose === 'human' ? 'Human' : 'My device'} invitation is used on another computer, but this client has no public address, ` +
      `so the invitation would point to ${alice.client.url}, which only this computer can reach. ` +
      'Restart this client with `pardner client serve --public-url <https origin>`, then create the invitation again. ' +
      `Or switch on sharing for this project: \`pardner client share --project ${project.id} --on\`.`)
    assert.deepEqual(result.details, { purpose, endpoint: `${alice.client.url}/pardner/client/v1/enroll` })
    assert.equal(result.invitation, undefined)
  }
  const { result: agent } = await alice.api(`/projects/${project.id}/invites`, { purpose: 'agent', operationId: 'invite-agent' })
  assert.equal(invitationData(agent.invitation).endpoint, `${alice.client.url}/pardner/client/v1/enroll`)
  const { result: listed } = await alice.api(`/projects/${project.id}/invites`)
  assert.deepEqual(listed.invites.map(invite => invite.purpose), ['agent'])
})

test('a member asking a hub without --public-url is told the hub must be restarted with one', { timeout: 45000 }, async t => {
  const alice = await fixture(t, 'Alice'), bob = await fixture(t, 'Bob')
  const { result: { project } } = await alice.api('/projects', { name: 'Hub route', operationId: 'create' })
  const { result: invitation } = await alice.api(`/projects/${project.id}/invites`, { purpose: 'human', operationId: 'invite' })
  await enroll(bob, alice, invitation.invitation)
  // The hub restarts on the same port but without its public route.
  alice.client.registry.update(state => { state.publicUrl = null })
  await alice.client.stop()
  const hub = await startClient({ directory: alice.directory })
  // Stopped before the fixture removes this directory: after hooks run in the order they were added, so a hook here
  // would run after the removal, which then races the running client and can leave it running.
  try {
    assert.equal(hub.gatewayUrl, hub.url)
    const { result, response } = await bob.api(`/projects/${project.id}/invites`, { purpose: 'device', operationId: 'device' }, { failure: true })
    assert.equal(response.status, 409); assert.equal(result.code, 'PUBLIC_URL_REQUIRED')
    assert.match(result.error, /^A My device invitation is used on another computer, but this project's hub \(the computer that started the project, where its invitations are issued\) has no public address/)
    assert.ok(result.error.includes(`would point to ${hub.url}, which only the hub's computer can reach. Restart the hub's client with \`pardner client serve --public-url <https origin>\``), result.error)
    const { result: agent } = await bob.api(`/projects/${project.id}/invites`, { purpose: 'agent', operationId: 'agent' })
    assert.equal(invitationData(agent.invitation).endpoint, `${hub.url}/pardner/client/v1/enroll`)
  } finally {
    await hub.stop()
  }
})

test('joining names an unreachable loopback invitation address, while a reachable hub that is down still advises retry', { timeout: 45000 }, async t => {
  const bob = await fixture(t, 'Bob')
  // A signed offer whose only route is `endpoint`, from a machine this test never runs.
  const issuer = generateMachineKey()
  const envelope = endpoint => encodeInvitation({ projectName: 'Elsewhere', secret: 'i'.repeat(43), offer: buildOffer(issuer, {
    projectId: 'a'.repeat(64), offerId: 'offer-unreachable-1', purpose: 'human', role: 'member', routes: [endpoint], expiresAt: Date.now() + 3600000 }) })
  // An invitation issued before this refusal existed: its address is the creator's own loopback listener.
  const { port } = await sameComputerRoute()
  const unreachable = `http://127.0.0.1:${port}`
  const loopback = envelope(`${unreachable}/pardner/client/v1/enroll`)
  const { result, response } = await bob.api('/join', { invitation: loopback, operationId: 'join-loopback' }, { failure: true })
  assert.equal(response.status, 409); assert.equal(result.code, 'INVITATION_UNREACHABLE')
  assert.deepEqual(result.details, { endpoint: unreachable })
  assert.ok(result.error.startsWith(`This invitation points to ${unreachable}, which this computer can't reach`), result.error)
  assert.match(result.error, /--public-url <https origin>/)
  assert.doesNotMatch(result.error, /retry/i)
  const again = await bob.api('/join', { invitation: loopback, operationId: 'join-loopback' }, { failure: true })
  assert.equal(again.result.code, 'INVITATION_UNREACHABLE', 'retrying the same attempt reports the same cause')
  // A gateway that answers for a hub that is down is a temporary outage.
  let reply = { status: 502, type: 'text/html', body: '<html><body><h1>502 Bad Gateway</h1></body></html>' }
  const gateway = createServer((_req, res) => { res.writeHead(reply.status, { 'Content-Type': reply.type }); res.end(reply.body) })
  await new Promise(resolve => gateway.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise(resolve => gateway.close(resolve)))
  const reachable = envelope(`http://127.0.0.1:${gateway.address().port}/pardner/client/v1/enroll`)
  for (const [index, next] of [reply, { status: 503, type: 'application/json', body: JSON.stringify({ code: 'SERVICE_STOPPING', error: 'Client is stopping' }) }].entries()) {
    reply = next
    const outage = await bob.api('/join', { invitation: reachable, operationId: `join-outage-${index}` }, { failure: true })
    assert.equal(outage.response.status, 503); assert.equal(outage.result.code, 'HUB_UNAVAILABLE')
  }
  // An HTTPS route that does not answer may come back, so it keeps the outage code and its retry advice.
  const https = { endpoint: 'https://pardner.example.test/pardner/client/v1/enroll' }
  const offline = Object.assign(new Error('Project authority unavailable; retry this attempt'), { code: 'HUB_UNAVAILABLE', details: { cause: 'fetch failed' } })
  assert.equal(unreachableInvitation(https, offline), offline)
  const answered = Object.assign(new Error('Project authority unavailable; retry this attempt'), { code: 'HUB_UNAVAILABLE', details: { status: 503 } })
  assert.equal(unreachableInvitation({ endpoint: `${unreachable}/pardner/client/v1/enroll` }, answered), answered)
})

test('identity, harness and revocation refusals name the actual problem', { timeout: 45000 }, async t => {
  const alice = await fixture(t, 'Alice'), bob = await fixture(t, 'Bob')
  const refusal = async (api, path, body, status, code, error) => {
    const { result, response } = await api(path, body, { failure: true })
    assert.equal(response.status, status, JSON.stringify(result)); assert.equal(result.code, code); assert.equal(result.error, error)
    return result
  }
  await refusal(alice.api, '/identity', { name: '   ', email: 'alice@example.test', operationId: 'blank' }, 400, 'INVALID_ARGUMENT', 'Supply a name')
  await refusal(alice.api, '/identity', { name: 'A'.repeat(201), email: 'alice@example.test', operationId: 'long' }, 400, 'INVALID_ARGUMENT',
    'Use a name of at most 200 characters')
  const exists = await refusal(alice.api, '/identity', { name: 'Alice', email: 'alice@elsewhere.test', operationId: 'fix-email' }, 409, 'IDENTITY_EXISTS',
    "This client already has an identity (Alice <alice@example.test>); it can't be changed. To use a different identity, start a separate client directory.")
  assert.deepEqual(exists.details, { identity: { name: 'Alice', email: 'alice@example.test' } })
  const harness = 'Use a harness ID of lowercase letters, digits and single hyphens that starts with a letter and has at most 32 characters, ' +
    'such as openai-codex, anthropic-claude-code or cursor'
  assert.throws(() => setupAgent({ harnessId: 'Claude' }), { code: 'INVALID_ARGUMENT', message: harness })
  // A known harness has a name; any other ID, an Object property name included, is shown as itself.
  assert.equal(agentName({ name: 'Maya' }, setupAgent({ harnessId: 'cursor' })), 'Maya’s Cursor')
  assert.equal(agentName({ name: 'Maya' }, setupAgent({ harnessId: 'devin' })), 'Maya’s devin')
  assert.equal(agentName({ name: 'Maya' }, setupAgent({ harnessId: 'constructor' })), 'Maya’s constructor')
  const { result: { project } } = await alice.api('/projects', { name: 'Refusals', operationId: 'create' })
  await refusal(alice.api, `/projects/${project.id}/agent-grant`, { harnessId: 'Claude' }, 400, 'INVALID_ARGUMENT', harness)
  const aliceId = alice.client.registry.read().identity.id
  // Removing your own person is leaving, which the owner can't do.
  await refusal(alice.api, `/projects/${project.id}/revoke`, { kind: 'member', id: aliceId, operationId: 'self' }, 403, 'FORBIDDEN',
    'The project owner can’t leave. The owner stays with the project for as long as it exists.')
  await refusal(alice.api, `/projects/${project.id}/revoke`, { kind: 'agent', id: 'actor-doesnotexist', operationId: 'missing-agent' }, 404, 'NOT_FOUND',
    'No agent with that ID in this project')
  const { result: invitation } = await alice.api(`/projects/${project.id}/invites`, { purpose: 'human', operationId: 'invite' })
  await enroll(bob, alice, invitation.invitation)
  await refusal(bob.api, `/projects/${project.id}/revoke`, { kind: 'member', id: aliceId, operationId: 'not-owner' }, 403, 'FORBIDDEN',
    'The project owner can’t be removed')
  // A member removing themselves leaves the project (test/trust-enrollment.test.js); removing anyone else is refused (test/enrollment.test.js).
  await refusal(bob.api, `/projects/${project.id}/invites`, { purpose: 'human', operationId: 'member-invite' }, 403, 'FORBIDDEN',
    'Only the owner or an admin can invite people. Ask an admin, or pair another of your own machines with My device.')
  const aliceAgent = Object.values(alice.client.project(project.id).people).find(person => person.kind === 'agent' && person.humanId === aliceId)
  await refusal(bob.api, `/projects/${project.id}/revoke`, { kind: 'agent', id: aliceAgent.id, operationId: 'foreign-agent' }, 403, 'FORBIDDEN',
    'Agent belongs to another human')
})

test('enrollment normalises agent and device metadata at the boundary and leaves a refused invitation usable', { timeout: 30000 }, async t => {
  const { generateMachineKey } = await import('../lib/machine-key.js')
  const { JOIN_DOMAIN, agentNameRecord, joinMac } = await import('../lib/enrollment.js')
  const { offerHash } = await import('../lib/membership.js')
  const { invitationData } = await import('../lib/client-invites.js')
  const { canonical } = await import('../lib/workspace-schema.js')
  const alice = await fixture(t, 'Alice')
  const { result: { project } } = await alice.api('/projects', { name: 'Boundary', operationId: 'create' })
  const { result: invitation } = await alice.api(`/projects/${project.id}/invites`, { purpose: 'human', operationId: 'invite' })
  const { offer, secret } = invitationData(invitation.invitation)
  const enroll = async body => {
    const response = await fetch(`${alice.client.url}${CLIENT_API}/enroll`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action: 'request', ...body }) })
    return { status: response.status, result: await response.json() }
  }
  const key = generateMachineKey(), personId = key.machineId
  // A request signed and keyed correctly, but with metadata the joining client did not normalise.
  const signed = fields => {
    const request = { v: 3, projectId: offer.projectId, offerId: offer.offerId, offerHash: offerHash(offer), purpose: 'human', personId, machineId: key.machineId,
      device: { id: '66666666-7777-4888-9999-aaaaaaaaaaaa', name: 'Carol laptop' }, agent: setupAgent({ harnessId: 'openai-codex', name: 'Beta' }),
      profile: { name: 'Carol', email: 'carol@example.test' }, ...fields }
    const body = { ...request, signature: key.sign(JOIN_DOMAIN, Buffer.from(canonical(request))).toString('base64url') }
    return { request: body, mac: joinMac(secret, body), records: [agentNameRecord(key, offer.projectId, personId, { harnessId: 'openai-codex', name: 'Beta' })], recipientProof: 'p'.repeat(48) }
  }
  for (const fields of [{ agent: { harnessId: 'openai-codex', name: {} } }, { agent: { harnessId: 'openai-codex', name: 'Beta', model: ['x'] } },
    { agent: { harnessId: 'openai-codex', name: 'x'.repeat(201) } }, { device: { id: '66666666-7777-4888-9999-aaaaaaaaaaaa', name: ' Carol laptop ', extra: 'dropped' } }]) {
    const refused = await enroll(signed(fields))
    assert.equal(refused.status, 400, JSON.stringify(refused.result)); assert.equal(refused.result.code, 'INVALID_ARGUMENT')
  }
  assert.deepEqual(alice.client.registry.read().invites[invitation.invite.id].requests, {}, 'refused metadata never takes a slot')
  const accepted = await enroll(signed({}))
  assert.equal(accepted.status, 200, JSON.stringify(accepted.result))
  assert.equal(accepted.result.state, 'pending')
  const { request } = await alice.call(`/projects/${project.id}/join-requests/${accepted.result.requestId}/code`, {})
  assert.deepEqual(request.device, { id: '66666666-7777-4888-9999-aaaaaaaaaaaa', name: 'Carol laptop' })
  await alice.call(`/projects/${project.id}/join-requests/${request.id}/approve`, { code: request.code })
  const people = alice.client.project(project.id).people
  assert.ok(Object.values(people).every(person => person.devices.every(device => ['id,name', 'id,machineId,name'].includes(Object.keys(device).sort().join()))))
})

// An 'error' event nobody handles ends the whole client process, and every project it hosts.
test('a refused upgrade whose caller has gone does not crash the client', { timeout: 30000 }, async t => {
  const { client } = await fixture(t, 'Alice')
  let reply = ''
  const socket = new Duplex({ read() {}, write(chunk, _encoding, done) {
    reply += chunk
    done(Object.assign(new Error('write EPIPE'), { code: 'EPIPE' }))
  } })
  const closed = new Promise(resolve => socket.once('close', resolve))
  client.server.emit('upgrade', { url: '/nope', headers: { host: new URL(client.url).host } }, socket, Buffer.alloc(0))
  await closed
  assert.match(reply, /^HTTP\/1\.1 401/)
  assert.equal(client.upgradeSockets.size, 0)
})

test('a caller that resets while its upgrade waits for the runtime does not crash the client', { timeout: 30000 }, async t => {
  const { client, api } = await fixture(t, 'Alice')
  const { result: { project } } = await api('/projects', { name: 'Reset', operationId: 'create' })
  const { host, port, hostname } = new URL(client.url)
  const start = client.runtime
  let waiting, release
  const reached = new Promise(resolve => { waiting = resolve }), gate = new Promise(resolve => { release = resolve })
  client.runtime = async function (...args) { waiting(); await gate; return start.apply(this, args) }
  t.after(() => { release(); client.runtime = start })
  const caller = connect(port, hostname)
  caller.on('error', () => {})
  caller.write(`GET ${CLIENT_API}/replica/${project.id}/native HTTP/1.1\r\nHost: ${host}\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n`)
  await reached
  const [socket] = client.upgradeSockets
  const closed = new Promise(resolve => socket.once('close', resolve))
  caller.resetAndDestroy()
  await closed
  release()
  await Promise.all(client.upgrades)
  assert.equal(client.upgradeSockets.size, 0)
})

test('a handshake that ws aborts does not leak the upstream runtime socket', { timeout: 30000 }, async t => {
  const { request } = await import('node:http')
  const { client, api } = await fixture(t, 'Alice')
  const { result: { project } } = await api('/projects', { name: 'Handshake', operationId: 'create' })
  const { result: { ticket } } = await api(`/projects/${project.id}/api/automerge/ws-ticket`, { purpose: 'ui' })
  const url = new URL(`${client.url}${project.wsPath}?ticket=${ticket}`)
  // A valid, authenticated upgrade request with an invalid Sec-WebSocket-Key: ws answers 400 and destroys the socket without calling back.
  const status = await new Promise((resolve, reject) => {
    const req = request({ host: url.hostname, port: url.port, path: url.pathname + url.search, headers: {
      Authorization: `Bearer ${client.registry.read().operatorToken}`, Connection: 'Upgrade', Upgrade: 'websocket', 'Sec-WebSocket-Version': '13', 'Sec-WebSocket-Key': 'not-base64!' } })
    req.on('response', response => { response.resume(); resolve(response.statusCode) })
    req.on('upgrade', () => reject(new Error('the invalid handshake was accepted')))
    req.on('error', reject)
    req.end()
  })
  assert.equal(status, 400)
  await eventually(async () => client.sockets.size, size => size === 0)
})

test('a runtime that fails to start is not re-forked on every request until the backoff passes', { timeout: 30000 }, async t => {
  const { ClientRuntime } = await import('../lib/client-runtime.js')
  const directory = await mkdtemp(join(tmpdir(), 'pardner-client-'))
  const client = await startClient({ directory, port: 0, deviceName: 'Alice laptop', restartBackoffMs: 500 })
  t.after(async () => { await client.stop(); await rm(directory, { recursive: true, force: true }) })
  const api = async (path, body) => {
    const response = await fetch(`${client.url}${CLIENT_API}${path}`, { method: body === undefined ? 'GET' : 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${client.registry.read().operatorToken}` }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) })
    return { status: response.status, result: await response.json() }
  }
  await api('/identity', { name: 'Alice', email: 'alice@example.test', operationId: 'identity' })
  const { result: { project } } = await api('/projects', { name: 'Fragile', operationId: 'create' })
  const runtime = await client.runtime(client.project(project.id))
  runtime.child.kill('SIGKILL')
  await new Promise(resolve => runtime.child.once('exit', resolve))
  const start = ClientRuntime.start
  let starts = 0
  ClientRuntime.start = async () => { starts++; throw Object.assign(new Error('simulated start failure'), { code: 'WORKSPACE_MISMATCH' }) }
  t.after(() => { ClientRuntime.start = start })
  const first = await api(`/projects/${project.id}/api/automerge/doc`)
  assert.equal(first.status, 409); assert.equal(first.result.code, 'WORKSPACE_MISMATCH')
  const second = await api(`/projects/${project.id}/api/automerge/doc`)
  assert.equal(second.status, 503, JSON.stringify(second.result)); assert.equal(second.result.code, 'LOCAL_SERVICE_UNAVAILABLE')
  assert.equal(starts, 1, 'the second request must not fork again inside the backoff window')
  ClientRuntime.start = start
  await new Promise(resolve => setTimeout(resolve, 600))
  const recovered = await api(`/projects/${project.id}/api/automerge/doc`)
  assert.equal(recovered.status, 200, JSON.stringify(recovered.result))
})

/** From here until the returned call, a project runtime starts with almost none of Automerge's memory left. */
function fillRuntimeMemory() {
  const { NODE_OPTIONS } = process.env
  process.env.NODE_OPTIONS = `${NODE_OPTIONS ?? ''} --import=${new URL('../support/open-memory-process.js', import.meta.url).href}`
  process.env.FILL_AUTOMERGE_MEMORY = 'runtime'
  return () => {
    if (NODE_OPTIONS === undefined) delete process.env.NODE_OPTIONS
    else process.env.NODE_OPTIONS = NODE_OPTIONS
    delete process.env.FILL_AUTOMERGE_MEMORY
  }
}

test('a project that needs more memory than Automerge has says so, keeps its files, and opens once there is enough', { timeout: 60000 }, async t => {
  const directory = await mkdtemp(join(tmpdir(), 'pardner-client-'))
  const client = await startClient({ directory, port: 0, deviceName: 'Alice laptop', restartBackoffMs: 60000 })
  let restoreOptions = () => {}
  t.after(async () => { restoreOptions(); await client.stop(); await rm(directory, { recursive: true, force: true }) })
  const api = async (path, body) => {
    const response = await fetch(`${client.url}${CLIENT_API}${path}`, { method: body === undefined ? 'GET' : 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${client.registry.read().operatorToken}` }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) })
    return { status: response.status, result: await response.json() }
  }
  await api('/identity', { name: 'Alice', email: 'alice@example.test', operationId: 'identity' })
  const { result: { project } } = await api('/projects', { name: 'Large', operationId: 'create' })
  const board = `/projects/${project.id}/api/automerge`
  for (let index = 0; index < 12; index++) {
    const { status } = await api(`${board}/operations`, { operationId: randomUUID(), type: 'task.create', payload: { title: `Task ${index}`, description: noise(100_000, index) } })
    assert.equal(status, 200)
  }
  const { key } = client.project(project.id)
  await client.discardRuntime(key, client.runtimes.get(key))
  const files = join(directory, 'projects', key, 'repo')
  const before = await fileHashes(files)

  restoreOptions = fillRuntimeMemory()
  const words = /needs more memory than this version can use\. Its stored files are intact and unchanged\.$/
  const first = await api(`${board}/status`)
  assert.deepEqual([first.status, first.result.code], [500, 'OUT_OF_MEMORY'], JSON.stringify(first.result))
  assert.match(first.result.error, words)
  const second = await api(`${board}/status`)
  assert.deepEqual([second.status, second.result.code, second.result.details.cause], [503, 'LOCAL_SERVICE_UNAVAILABLE', 'OUT_OF_MEMORY'])
  assert.match(second.result.error, /retrying after \d+s\. /)
  assert.match(second.result.error, words)
  assert.deepEqual(await fileHashes(files), before)

  restoreOptions()
  client.startFailures.clear()
  const { status, result } = await api(`${board}/doc`)
  assert.equal(status, 200, JSON.stringify(result))
  assert.equal(Object.keys(result.doc.tasks).length, 12)
})

test('a join whose project needs more memory than Automerge has ends with that reason, and finishes from the kept download once there is enough', { timeout: 60000 }, async t => {
  const alice = await fixture(t, 'Alice'), bob = await fixture(t, 'Bob')
  const { result: { project } } = await alice.api('/projects', { name: 'Large', operationId: 'create' })
  for (let index = 0; index < 12; index++) {
    await alice.call(`/projects/${project.id}/api/automerge/operations`, { operationId: randomUUID(), type: 'task.create', payload: { title: `Task ${index}`, description: noise(100_000, index) } })
  }
  const { result: { invitation } } = await alice.api(`/projects/${project.id}/invites`, { purpose: 'human', operationId: 'invite' })
  const restoreOptions = fillRuntimeMemory()
  t.after(restoreOptions)
  const words = /needs more memory than this version can use\. The downloaded files are intact\.$/
  await assert.rejects(enroll(bob, alice, invitation), error => {
    const { code, error: message } = JSON.parse(error.message.split('\n')[0])
    assert.equal(code, 'OUT_OF_MEMORY', message)
    assert.match(message, words)
    return true
  })
  const { response, result } = await bob.api('/join', { invitation, operationId: 'join' }, { failure: true })
  assert.deepEqual([response.status, result.code, result.details.cause], [503, 'LOCAL_SERVICE_UNAVAILABLE', 'OUT_OF_MEMORY'])
  assert.match(result.error, words)

  restoreOptions()
  bob.client.startFailures.clear()
  const joined = await enroll(bob, alice, invitation).catch(error => error)
  assert.equal(joined.project?.id, project.id, String(joined))
  const status = await bob.call(`/projects/${project.id}/api/automerge/status`)
  assert.equal(status.firstDownload.fetchedParts, 0, 'nothing is downloaded again')
})

test('agent-grant with harness and name enrolls a missing agent on a hub or replica without an invitation, is idempotent, and fails cleanly offline or when revoked', { timeout: 60000 }, async t => {
  const alice = await fixture(t, 'Alice'), bob = await fixture(t, 'Bob')
  const { result: { project } } = await alice.api('/projects', { name: 'One-command agent', operationId: 'create' })
  const { result: human } = await alice.api(`/projects/${project.id}/invites`, { purpose: 'human', operationId: 'human' })
  await enroll(bob, alice, human.invitation)
  const aliceId = alice.client.registry.read().identity.id
  const bobId = bob.client.registry.read().identity.id

  // 1. Hub enrolls a missing harness directly with --harness + --name (no invitation).
  const { result: hubClaude } = await alice.api(`/projects/${project.id}/agent-grant`, { harnessId: 'anthropic-claude-code', name: 'Lead' })
  assert.equal(hubClaude.actorId, actorId(aliceId, 'anthropic-claude-code'))
  assert.equal(hubClaude.harnessId, 'anthropic-claude-code')
  assert.equal(alice.client.project(project.id).people[hubClaude.actorId].displayName, 'Lead')
  // Re-running with the same project, harness and name returns the same Actor.
  const { result: hubClaudeAgain } = await alice.api(`/projects/${project.id}/agent-grant`, { harnessId: 'anthropic-claude-code', name: 'Lead' })
  assert.equal(hubClaudeAgain.actorId, hubClaude.actorId)
  // Existing harness with a different name fails with AGENT_NAME_CONFLICT.
  const hubConflict = await alice.api(`/projects/${project.id}/agent-grant`, { harnessId: 'anthropic-claude-code', name: 'Other' }, { failure: true })
  assert.deepEqual([hubConflict.response.status, hubConflict.result.code], [409, 'AGENT_NAME_CONFLICT'])

  // 2. Replica enrolls a missing harness directly with --harness + --name (no invitation).
  const { result: bobGemini } = await bob.api(`/projects/${project.id}/agent-grant`, { harnessId: 'google-antigravity', name: 'Gemini' })
  assert.equal(bobGemini.actorId, actorId(bobId, 'google-antigravity'))
  assert.equal(bob.client.project(project.id).people[bobGemini.actorId].displayName, 'Gemini')
  // Standard v3 agent.name record was recorded without changing the record format.
  const bobRecords = (await (await bob.client.runtime(bob.client.project(project.id))).request('/automerge/membership/log')).records
  const labelRecord = bobRecords.find(record => record.kind === 'agent.name' && record.subject === bobGemini.actorId)
  assert.ok(labelRecord)
  assert.equal(labelRecord.v, 3)
  assert.equal(labelRecord.harness, 'google-antigravity')
  assert.equal(labelRecord.displayName, 'Gemini')
  // Re-running with the same project, harness and name returns the same Actor.
  const { result: bobGeminiAgain } = await bob.api(`/projects/${project.id}/agent-grant`, { harnessId: 'google-antigravity', name: 'Gemini' })
  assert.equal(bobGeminiAgain.actorId, bobGemini.actorId)
  // Different name on the same harness fails with AGENT_NAME_CONFLICT.
  const bobConflict = await bob.api(`/projects/${project.id}/agent-grant`, { harnessId: 'google-antigravity', name: 'Wrong' }, { failure: true })
  assert.deepEqual([bobConflict.response.status, bobConflict.result.code], [409, 'AGENT_NAME_CONFLICT'])
  // The newly enrolled agent writes cleanly and is attributed as signed with no actorMismatch.
  const asGemini = { headers: { Authorization: `Bearer ${bobGemini.token}` } }
  const { result: saved } = await bob.api(`/projects/${project.id}/api/automerge/operations`,
    { type: 'task.create', operationId: 'gemini-task', payload: { title: 'By Gemini' } }, asGemini)
  assert.equal(saved.actorId, bobGemini.actorId)
  assert.equal(saved.savedLocally, true)
  const signer = await eventually(async () => (await alice.api(`/projects/${project.id}/api/automerge/activity?limit=100`)).result
    .entries.find(entry => entry.key === saved.operationId)?.changes[0], change => change?.state === 'signed', 30000)
  assert.equal(signer.machineId, bob.client.registry.machineKey.machineId)
  assert.equal(signer.actorMismatch, undefined)

  // 3. An agent credential cannot run agent-grant (even with harness + name).
  const byAgent = await bob.api(`/projects/${project.id}/agent-grant`, { harnessId: 'cursor', name: 'Sneaky' }, { ...asGemini, failure: true })
  assert.deepEqual([byAgent.response.status, byAgent.result.code], [403, 'FORBIDDEN'])
  assert.equal(bob.client.project(project.id).people[actorId(bobId, 'cursor')], undefined)

  // 4. A locally revoked agent stays refused even when --harness and --name are supplied.
  await bob.api(`/projects/${project.id}/revoke`, { kind: 'agent', id: bobGemini.actorId, operationId: 'revoke-gemini' })
  const revokedAgent = await bob.api(`/projects/${project.id}/agent-grant`, { harnessId: 'google-antigravity', name: 'Gemini' }, { failure: true })
  assert.deepEqual([revokedAgent.response.status, revokedAgent.result.code], [403, 'ACTOR_REVOKED'])

  // 5. If the hub cannot be reached, enrolling a missing agent fails without leaving a half-enrolled agent.
  await alice.client.stop()
  const offlineId = actorId(bobId, 'cursor')
  const offlineFail = await bob.api(`/projects/${project.id}/agent-grant`, { harnessId: 'cursor', name: 'Offline Cursor' }, { failure: true })
  assert.deepEqual([offlineFail.response.status, offlineFail.result.code], [503, 'HUB_UNAVAILABLE'])
  assert.equal(bob.client.project(project.id).people[offlineId], undefined, 'no half-enrolled person entry left in registry')
  assert.equal(bob.client.project(project.id).agentReporting?.[offlineId], undefined, 'no half-enrolled reporting entry left in registry')
  const stillMissing = await bob.api(`/projects/${project.id}/agent-grant`, { harnessId: 'cursor' }, { failure: true })
  assert.deepEqual([stillMissing.response.status, stillMissing.result.code], [403, 'FORBIDDEN'])

  // 6. Restart hub, remove Bob's machine on the hub, and verify Bob cannot enroll an agent.
  const reopenedHub = await startClient({ directory: alice.directory, port: new URL(alice.client.url).port, deviceName: 'Alice laptop' })
  t.after(async () => { await reopenedHub.stop() })
  const hubApi = async (path, body) => {
    const response = await fetch(`${reopenedHub.url}${CLIENT_API}${path}`, { method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${reopenedHub.registry.read().operatorToken}` }, body: JSON.stringify(body) })
    assert.equal(response.status, 200)
    return response.json()
  }
  await hubApi(`/projects/${project.id}/revoke`, { kind: 'machine', id: bob.client.registry.machineKey.machineId, operationId: 'remove-bob-machine' })
  const revokedMachine = await bob.api(`/projects/${project.id}/agent-grant`, { harnessId: 'cursor', name: 'After removal' }, { failure: true })
  assert.deepEqual([revokedMachine.response.status, revokedMachine.result.code], [403, 'REVOKED'])
  assert.equal(bob.client.project(project.id).people[offlineId], undefined)
})

test('an agents-only machine cannot enroll a missing agent via agent-grant, locally or on the hub, while credentials for its enrolled agent keep working', { timeout: 60000 }, async t => {
  const { agentNameRecord } = await import('../lib/enrollment.js')
  const alice = await fixture(t, 'Alice')
  const box = await blankClient(t, 'pardner-agents-only-', { setupAgent: { harnessId: 'anthropic-claude-code', name: 'Runner Claude' } })
  const runnerClient = box.client
  const runnerApi = async (path, body, options = {}) => {
    const response = await fetch(`${runnerClient.url}${CLIENT_API}${path}`, { method: body === undefined ? 'GET' : 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${runnerClient.registry.read().operatorToken}`, ...(options.headers ?? {}) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }) })
    const result = await response.json()
    if (!options.failure) assert.equal(response.status, 200, JSON.stringify(result))
    return { response, result }
  }
  const { result: { project } } = await alice.api('/projects', { name: 'Agents only guard', operationId: 'create' })
  const { result: invite } = await alice.api(`/projects/${project.id}/invites`, { purpose: 'agent', operationId: 'agent-invite' })
  await joinApproved({ join: body => box.call('/join', body), approver: alice.call, invitation: invite.invitation, operationId: 'join-agents-only' })
  const aliceId = alice.client.registry.read().identity.id
  const enrolledId = actorId(aliceId, 'anthropic-claude-code')

  // Fetching a credential for the agent already enrolled on the agents-only machine keeps working (with and without name).
  const { result: existing } = await runnerApi(`/projects/${project.id}/agent-grant`, { harnessId: 'anthropic-claude-code' })
  assert.equal(existing.actorId, enrolledId)
  const { result: existingNamed } = await runnerApi(`/projects/${project.id}/agent-grant`, { harnessId: 'anthropic-claude-code', name: 'Runner Claude' })
  assert.equal(existingNamed.actorId, enrolledId)

  // Enrolling a missing agent via agent-grant is refused locally with FORBIDDEN before signing anything.
  const extraId = actorId(aliceId, 'cursor')
  const localRefusal = await runnerApi(`/projects/${project.id}/agent-grant`, { harnessId: 'cursor', name: 'Uninvited Cursor' }, { failure: true })
  assert.deepEqual([localRefusal.response.status, localRefusal.result.code], [403, 'FORBIDDEN'])
  assert.match(localRefusal.result.error, /Agent invitation/)
  assert.equal(runnerClient.project(project.id).people[extraId], undefined)

  // Even if the agents-only machine signs an agent.name record and calls the hub /agents route directly, the hub refuses it.
  const runnerProject = runnerClient.project(project.id)
  const forged = { harnessId: 'cursor', name: 'Uninvited Cursor', model: null, managedBy: null }
  const record = agentNameRecord(runnerClient.registry.machineKey, project.id, aliceId, forged, 'Alice')
  await assert.rejects(() => runnerClient.remote(runnerProject, '/agents', { record, agent: forged }, 15000),
    error => error.code === 'FORBIDDEN' && /Agent invitation/.test(error.message))
  assert.equal(alice.client.project(project.id).people[extraId], undefined)
})

/** Pauses a process, as a stuck one looks from outside; the test always resumes it, or the client could not stop. */
async function paused(child, body) {
  process.kill(child.pid, 'SIGSTOP')
  try { return await body() } finally { process.kill(child.pid, 'SIGCONT') }
}

/** Pauses a project's process with every request to it given up after 40 ms, so a list, which waits 100 ms, sees them end. */
async function silent(runtime, body) {
  runtime.call = (method, value, options) => ClientRuntime.prototype.call.call(runtime, method, value, { ...options, timeoutMs: 40 })
  try { return await paused(runtime.child, body) } finally { delete runtime.call }
}

test('a stuck, starting or failed project does not hold up the list of projects, and is never listed as more than it is', { timeout: 90000 }, async t => {
  const { client, call, directory } = await fixture(t, 'Alice')
  const { project: open } = await call('/projects', { name: 'Open', operationId: 'open' })
  const { project: other } = await call('/projects', { name: 'Other', operationId: 'other' })
  const entry = client.project(other.id)
  const listed = async (waited = '') => {
    const { projects } = await call(`/session?wait=no${waited}`)
    return { open: projects.find(project => project.id === open.id), other: projects.find(project => project.id === other.id) }
  }
  // Asks the way a page does, which says how long it has been asking.
  const settles = async () => {
    const from = performance.now()
    return eventually(() => listed(`&waited=${Math.round(performance.now() - from)}`), views => !Object.hasOwn(views.other, 'settled'), 30000)
  }
  const answersOpenProject = async () => {
    // On a loaded computer its own answer can take longer than the list waits, so it may take another ask.
    const { open: view } = await eventually(() => listed(), views => !Object.hasOwn(views.open, 'settled'), 5000)
    assert.equal(view.status.savedLocally, true)
    assert.equal(view.memberRole, 'owner')
  }

  // Never asked before, so there is nothing to remember and nothing is claimed, however long it stays silent.
  await silent(await client.runtime(entry), async () => {
    for (let ask = 0; ask < 5; ask++) {
      const { other: view } = await listed()
      assert.equal(view.settled, false)
      assert.deepEqual([view.status.available, view.status.error, view.memberRole], [false, 'CHECKING', null])
    }
    await answersOpenProject()
  })
  const { other: known } = await settles()
  assert.equal(known.memberRole, 'owner')

  // With nothing in the way, both forms of the request answer the same.
  assert.deepEqual(await call('/session?wait=no'), await call('/session'))

  const runtime = await client.runtime(entry)
  await paused(runtime.child, async () => {
    // Its last known state stays, however often it is asked for, and asking again leaves one question waiting.
    for (let ask = 0; ask < 5; ask++) assert.deepEqual((await listed()).other, { ...known, settled: false })
    assert.equal(runtime.pending.size, 1)
    await answersOpenProject()
    assert.equal((await call(`/projects/${open.id}`)).project.id, open.id)
    // A command that names a project needs only the names.
    const { runClientCommand } = await import('../lib/client-cli.js')
    assert.equal((await runClientCommand('show', { data: directory, project: 'open' })).project.id, open.id)
  })
  await settles()

  // Silence for longer than a request may take is still silence: the last known state stays, and the list says to ask again.
  await silent(runtime, async () => {
    for (let ask = 0; ask < 5; ask++) assert.deepEqual((await listed()).other, { ...known, settled: false })
    await answersOpenProject()
  })
  await settles()

  // An error the process itself sends back is an answer, so nobody keeps asking.
  runtime.request = () => ClientRuntime.prototype.request.call(runtime, '/automerge/nothing-here')
  const { other: refused } = await settles()
  assert.deepEqual([refused.status.available, refused.memberRole], [false, null])
  delete runtime.request
  assert.equal((await eventually(() => listed(), views => views.other.status.savedLocally)).other.memberRole, 'owner')

  // Whoever needs settled answers still waits for them.
  let settled = null
  await paused(runtime.child, async () => {
    const asked = call('/session').then(session => { settled = session })
    await new Promise(resolve => setTimeout(resolve, 600))
    assert.equal(settled, null)
    return { asked }
  }).then(({ asked }) => asked)
  assert.ok(settled.projects.every(project => project.status.savedLocally && project.memberRole === 'owner' && !Object.hasOwn(project, 'settled')))

  // A project whose process died starts again, and says so instead of repeating what the old process said.
  runtime.child.kill('SIGKILL')
  await new Promise(resolve => runtime.child.once('exit', resolve))
  await listed()
  await paused(client.starting.get(entry.key).runtime.child, async () => {
    const { other: view } = await listed()
    assert.equal(view.settled, false)
    assert.deepEqual([view.status.available, view.status.error, view.memberRole], [false, 'STARTING', null])
    await answersOpenProject()
  })
  assert.equal((await settles()).other.status.savedLocally, true, 'it is listed as ready once it is')
  assert.equal(client.observing.size, 0)

  // A process that dies with a question open: how that question ended says nothing about the process that replaces it.
  const dying = await client.runtime(entry)
  process.kill(dying.child.pid, 'SIGSTOP')
  await listed()
  dying.child.kill('SIGKILL')
  await new Promise(resolve => dying.child.once('exit', resolve))
  await eventually(() => client.starting.has(entry.key), Boolean)
  const replacement = await client.starting.get(entry.key).promise
  const asking = await paused(replacement.child, async () => {
    const views = listed()
    await new Promise(resolve => setTimeout(resolve, 30))
    return { views }
  })
  const { other: replaced } = await asking.views
  assert.ok(replaced.settled === false ? replaced.status.error === 'CHECKING' : replaced.status.savedLocally, JSON.stringify(replaced))
  assert.equal((await settles()).other.status.savedLocally, true)

  // A process that never answers within the wait, only soon after it, still settles the list for whoever kept asking.
  const { request } = replacement
  replacement.request = async (...input) => { await new Promise(resolve => setTimeout(resolve, 250)); return request.apply(replacement, input) }
  assert.equal((await listed()).other.settled, false)
  const { other: late } = await settles()
  assert.deepEqual([late.status.savedLocally, late.memberRole], [true, 'owner'])
  await eventually(() => client.observing.size, size => size === 0)
  // Whoever asks only now may know of something newer than that answer, such as sync that has finished since.
  assert.equal((await listed()).other.settled, false, 'an answer from before the reader asked settles nothing')
  await eventually(() => client.observing.size, size => size === 0)
  delete replacement.request
  await paused(replacement.child, async () => assert.equal((await listed('&waited=1')).other.settled, false))
  await settles()

  // A silent process dies while its role is asked for, and somebody else has already begun to start the next one.
  const silenced = replacement
  silenced.request = (path, ...input) => path === '/automerge/status' ? Promise.resolve(known.status) : request.call(silenced, path, ...input)
  silenced.observed = undefined
  process.kill(silenced.child.pid, 'SIGSTOP')
  silenced.child.prependOnceListener('exit', () => { silenced.dead = true; void client.runtime(entry).catch(() => {}) })
  await listed()
  const question = client.observing.get(entry.key)
  silenced.child.kill('SIGKILL')
  assert.equal(await question, null, 'an answer cut short settles nothing')
  assert.equal((await settles()).other.status.savedLocally, true)

  // A project that failed to start is unavailable, which is a settled answer.
  const restarted = await client.runtime(entry)
  client.options.restartBackoffMs = 60000
  client.options.runtimeStartTimeoutMs = 1
  restarted.child.kill('SIGKILL')
  await new Promise(resolve => restarted.child.once('exit', resolve))
  const { other: failed } = await settles()
  assert.deepEqual([failed.status.available, failed.status.error, failed.memberRole], [false, 'LOCAL_SERVICE_UNAVAILABLE', null])
  await answersOpenProject()
})

test('a remembered project view grants nothing: a removed machine and a revoked agent stay refused while the project is silent', { timeout: 60000 }, async t => {
  const alice = await fixture(t, 'Alice'), bob = await fixture(t, 'Bob')
  const { project } = await alice.call('/projects', { name: 'Shared', operationId: 'create' })
  const { invitation } = await alice.call(`/projects/${project.id}/invites`, { purpose: 'human', operationId: 'invite' })
  await enroll(bob, alice, invitation)
  const { token, actorId: agent } = await bob.call(`/projects/${project.id}/agent-grant`, {})
  const list = (credential = bob.client.registry.read().operatorToken) =>
    bob.api('/session?wait=no', undefined, { failure: true, headers: { Authorization: `Bearer ${credential}` } })
  await eventually(list, ({ result }) => result.projects[0]?.memberRole === 'member' && !Object.hasOwn(result.projects[0], 'settled'))
  assert.equal((await list(token)).result.projects.length, 1)

  // From here the project never answers the list, so everything it shows about its state is remembered.
  bob.client.observe = () => new Promise(() => {})
  await alice.call(`/projects/${project.id}/revoke`, { kind: 'machine', id: bob.client.registry.machineKey.machineId, operationId: 'remove' })
  const remembered = (await list()).result.projects[0]
  assert.deepEqual([remembered.memberRole, remembered.settled], ['member', false])
  await bob.call(`/projects/${project.id}/revoke`, { kind: 'agent', id: agent, operationId: 'stop-agent' })
  const refusedAgent = await list(token)
  assert.deepEqual([refusedAgent.response.status, refusedAgent.result.code], [401, 'AUTH_REQUIRED'])

  // The remembered role lets nothing through: the change is refused, and the project is listed as removed from then on.
  const write = operationId => bob.api(`/projects/${project.id}/api/automerge/operations`,
    { type: 'task.create', operationId, payload: { title: 'After removal' } }, { failure: true })
  await eventually(() => bob.api(`/projects/${project.id}`, undefined, { failure: true }), ({ result }) => result.code === 'REVOKED')
  assert.equal((await write('after')).result.code, 'REVOKED')
  const { result: after } = await list()
  assert.deepEqual([after.projects.length, after.removedProjects.map(entry => entry.id)], [0, [project.id]])
})
