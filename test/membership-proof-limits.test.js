import { it } from 'node:test'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import { WebSocket, WebSocketServer } from 'ws'
import AutomergeSyncServer from '../automerge-sync-server.js'
import { HandshakeError, PROOF_MAX_BYTES, PROOF_MAX_RECORDS, initiateHandshake, proofExcess, respondHandshake } from '../lib/machine-handshake.js'
import { publicKeyFromMachineId } from '../lib/machine-key.js'
import { fetchMachineResponse, machineAnswer } from '../lib/machine-response.js'
import { SessionClient, SessionServer } from '../lib/machine-session.js'
import { computeMembership } from '../lib/membership.js'
import { RecordStore } from '../lib/record-store.js'
import { canonical } from '../lib/workspace-schema.js'
import { admitMembers, hubRuntime, replicaRuntime, testProject } from '../support/machines.js'

// A replica bounds the membership records another machine sends it during session setup (#316) before it evaluates
// any of them: the welcome, the welcome after a restored hub's membership request, and a removal refusal, on the
// native socket (sync and download phases) and over HTTP.

const actors = [{ id: 'alice', handle: 'alice', kind: 'human' }]
const project = testProject({ members: 3 })
const [self] = project.keys
const removal = [project.genesis, project.records[0], project.remove(self)]
const profile = (index, fields = {}) => project.trust.record(project.owner, 'profile', project.ownerId, { displayName: `Owner ${index}`, email: '', ...fields })
const sizeOf = records => records.reduce((sum, record) => sum + Buffer.byteLength(JSON.stringify(record)) + 1, 1)

/** `base` padded past one limit: one more record than the count allows, or a few large records past the byte budget. */
function oversized(base, by) {
  if (by === 'records') {
    const filler = profile(0)
    return [...base, ...Array.from({ length: PROOF_MAX_RECORDS + 1 - base.length }, () => filler)]
  }
  const large = profile(0, { extra: Array.from({ length: 15 }, () => 'x'.repeat(4000)) })
  const records = [...base]
  while (sizeOf(records) <= PROOF_MAX_BYTES) records.push(large)
  assert.ok(records.length <= PROOF_MAX_RECORDS)
  return records
}

/** `base` and distinct signed records up to exactly the count limit, within the byte budget. */
let full = null
function atLimit(base) {
  full ??= Array.from({ length: PROOF_MAX_RECORDS }, (_, index) => profile(index))
  const records = [...base, ...full.slice(base.length)]
  assert.equal(records.length, PROOF_MAX_RECORDS)
  assert.ok(sizeOf(records) <= PROOF_MAX_BYTES, `${sizeOf(records)} bytes at the count limit`)
  return records
}

/**
 * A machine with the owner's key answering as the project's hub, on both transports, with `answer.records` in its
 * welcome or, with `answer.refuse`, in a removal refusal. With `answer.restore` it first asks for the replica's
 * records, as a restored hub does.
 */
async function hostileHub(answer) {
  const { owner: key, projectId } = project
  const revoked = () => new HandshakeError('REVOKED', 'This machine was removed from the project', { records: answer.records })
  const wss = new WebSocketServer({ host: '127.0.0.1', port: 0 })
  const refusals = []
  wss.on('connection', ws => {
    respondHandshake(ws, { key, projectId, role: 'hub', acceptRoute: () => true, phases: ['sync', 'download'],
      admit: async ({ requestMembership }) => {
        if (answer.restore) await requestMembership()
        if (answer.refuse) throw revoked()
        return { records: answer.records, checkpoint: null, documentUrl: answer.documentUrl ?? null }
      } }).catch(error => { refusals.push(error); ws.close(4403) })
  })
  const sessions = new SessionServer({ key, projectId, acceptRoute: () => true, refusal: revoked,
    member: machineId => answer.refuse ? null : publicKeyFromMachineId(machineId),
    welcome: () => ({ records: answer.records, checkpoint: null }) })
  const http = createServer(async (req, res) => {
    const chunks = []
    for await (const chunk of req) chunks.push(chunk)
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks)) : {}
    let status = 200, result
    try {
      if (req.url === '/session') result = sessions.open(body.hello)
      else if (req.url === '/session/confirm') result = { welcome: await sessions.confirm(body.session, body.confirm) }
      else result = { acknowledged: false }
    } catch (error) {
      status = error.code === 'REVOKED' ? 403 : 401
      result = { code: error.code, error: error.message, ...(error.details ? { details: error.details } : {}) }
    }
    const signed = machineAnswer(key, { projectId, method: req.method, suffix: req.url, headers: req.headers, body }, status, result)
    res.writeHead(status, { 'Content-Type': 'application/json', 'x-pardner-responder': signed.signer, 'x-pardner-response-signature': signed.signature })
    res.end(JSON.stringify(signed.body))
  })
  http.listen(0, '127.0.0.1')
  await Promise.all([once(wss, 'listening'), once(http, 'listening')])
  return {
    wsUrl: `ws://127.0.0.1:${wss.address().port}/automerge`, httpUrl: `http://127.0.0.1:${http.address().port}`, refusals,
    async close() {
      for (const socket of wss.clients) socket.terminate()
      http.closeAllConnections()
      await Promise.all([new Promise(resolve => wss.close(resolve)), new Promise(resolve => http.close(resolve))])
    },
  }
}

/** An evaluator that counts each evaluation of offered records, as a replica's record store would run it. */
function counted() {
  const count = { evaluations: 0 }
  return {
    count,
    knownRecords: () => project.all,
    membershipWith: offered => {
      if (offered.length) count.evaluations++
      return computeMembership([...project.all, ...offered], { projectId: project.projectId })
    },
    // Saving is the replica's part; here every evaluated removal proof counts as saved.
    onRemoval: () => { count.evaluations++; return { removal: null } },
  }
}

async function socketSession(hub, phase, evaluator, ownRecords = () => project.all) {
  const socket = new WebSocket(hub.wsUrl)
  await once(socket, 'open')
  try {
    return await initiateHandshake(socket, { key: self, projectId: project.projectId, route: hub.wsUrl, role: 'replica', phase,
      knownRecords: evaluator.knownRecords, membershipWith: evaluator.membershipWith, ownRecords, onRemoval: evaluator.onRemoval })
  } finally { socket.terminate() }
}

function httpSession(hub, evaluator) {
  return new SessionClient({ key: self, projectId: project.projectId, route: hub.httpUrl, send: fetchMachineResponse,
    knownRecords: async () => evaluator.knownRecords(), membershipWith: async offered => evaluator.membershipWith(offered),
    onRemoval: async records => evaluator.onRemoval(records) })
    .request('/automerge/sync-ack', { method: 'POST', body: { workspaceId: project.projectId, heads: [] } })
}

/** A welcome's records: those every member here holds, which it is not sent again (#421), and the ones `records` adds. */
const welcomed = records => [...project.all, ...records([])]

/** Every session-setup path that carries membership records to a replica, with the answer that puts a proof there. */
const paths = [
  ...['sync', 'download'].flatMap(phase => [
    { name: `socket ${phase} welcome`, open: (hub, evaluator) => socketSession(hub, phase, evaluator), answer: records => ({ records: welcomed(records) }) },
    { name: `socket ${phase} restore`, open: (hub, evaluator) => socketSession(hub, phase, evaluator), answer: records => ({ records: welcomed(records), restore: true }) },
    { name: `socket ${phase} refusal`, open: (hub, evaluator) => socketSession(hub, phase, evaluator), answer: records => ({ records: records(removal), refuse: true }) },
  ]),
  { name: 'HTTP welcome', open: httpSession, answer: records => ({ records: welcomed(records) }) },
  { name: 'HTTP refusal', open: httpSession, answer: records => ({ records: records(removal), refuse: true }) },
]

it('the limits count records and the bytes of their canonical JSON, inclusive', () => {
  // {"p":"…"} is 8 bytes around its text; the array adds its brackets.
  const exactly = [{ p: 'x'.repeat(PROOF_MAX_BYTES - 10) }]
  assert.equal(Buffer.byteLength(canonical(exactly)), PROOF_MAX_BYTES)
  assert.equal(proofExcess(exactly), null)
  assert.equal(proofExcess([{ p: 'x'.repeat(PROOF_MAX_BYTES - 9) }]), 'bytes')
  assert.equal(proofExcess(Array.from({ length: PROOF_MAX_RECORDS }, () => ({}))), null)
  assert.equal(proofExcess(Array.from({ length: PROOF_MAX_RECORDS + 1 }, () => ({}))), 'records')
  const records = [...project.all, profile(1, { extra: ['é', { b: 1, a: 2 }] })]
  assert.equal(proofExcess(records), null)
  assert.equal(sizeOf(records), Buffer.byteLength(canonical(records)))
})

it('an oversized membership proof is refused before any of it is evaluated, on every session-setup path and transport', { timeout: 120000 }, async t => {
  for (const by of ['records', 'bytes']) {
    for (const path of paths) {
      const hub = await hostileHub(path.answer(base => oversized(base, by)))
      try {
        const evaluator = counted()
        const error = await path.open(hub, evaluator).then(() => null, failure => failure)
        t.diagnostic(`${path.name}, too many ${by}: ${error?.code} ${error?.message}`)
        assert.equal(error?.code, 'PROOF_TOO_LARGE', `${path.name}, too many ${by}: ${error?.code} ${error?.message}`)
        assert.equal(error.details?.exceeds, by, path.name)
        assert.equal(evaluator.count.evaluations, 0, `${path.name}, too many ${by}: the proof was evaluated`)
      } finally { await hub.close() }
    }
  }
})

it('a proof at the count limit and within the byte budget is evaluated and accepted', { timeout: 120000 }, async () => {
  for (const path of paths.filter(({ name }) => !name.includes('download'))) {
    const hub = await hostileHub(path.answer(atLimit))
    try {
      const evaluator = counted()
      const outcome = await path.open(hub, evaluator).then(() => 'welcomed', failure => failure)
      assert.ok(evaluator.count.evaluations > 0, `${path.name}: the proof was not evaluated`)
      // A welcome opens the session; a removal proof at the limit proves the removal.
      const expected = path.answer(atLimit).refuse ? 'REVOKED' : 'welcomed'
      assert.equal(outcome.code ?? outcome, expected, `${path.name}: ${outcome.message ?? outcome}`)
    } finally { await hub.close() }
  }
})

async function eventually(check, message, timeout = 15000) {
  const deadline = Date.now() + timeout
  for (;;) {
    const value = await check()
    if (value) return value
    assert.ok(Date.now() < deadline, message)
    await delay(25)
  }
}

/** A replica directory in `root` that joined the project through a real hub, which is then stopped. */
async function joinedReplica(root) {
  const directory = join(root, 'replica')
  const server = new AutomergeSyncServer({ store: hubRuntime(join(root, 'hub'), { actors, project, retryMs: 100 }), apiToken: 'proof-limits',
    httpPort: 0, wsPort: 0, logger: {} })
  try {
    await server.start()
    await admitMembers(server.store, project)
    const joined = replicaRuntime(directory, project, 0, { hub: server, actors, retryMs: 100 })
    await joined.init()
    await joined.close()
  } finally { await server.stop() }
  return directory
}

it('a replica refuses an oversized proof from its hub as its own state, keeps saving local work, and reopens offline', { timeout: 120000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'pardner-proof-limits-'))
  const proofIds = new Set([profile(0).recordId, profile(0, { extra: Array.from({ length: 15 }, () => 'x'.repeat(4000)) }).recordId])
  const count = { evaluations: 0 }
  const carriesProof = records => Array.isArray(records) && records.some(record => proofIds.has(record?.recordId))
  for (const method of ['membershipWith', 'admit']) {
    const original = RecordStore.prototype[method]
    t.mock.method(RecordStore.prototype, method, function (records, ...rest) {
      if (carriesProof(records)) count.evaluations++
      return original.call(this, records, ...rest)
    })
  }
  try {
    const directory = await joinedReplica(root)
    for (const [name, answer] of [['welcome', { records: welcomed(base => oversized(base, 'records')) }], ['removal', { records: oversized(removal, 'bytes'), refuse: true }]]) {
      const hub = await hostileHub(answer)
      const member = replicaRuntime(directory, project, 0, { hubUrl: hub.httpUrl, hubWsUrl: hub.wsUrl, actors, retryMs: 50 })
      let learned = 0, taskId = null
      const learn = member.learnRemoval
      member.learnRemoval = function (records) { learned++; return learn.call(this, records) }
      try {
        await member.init()
        const refused = await eventually(() => member.status().proofTooLarge, `${name}: the oversized proof was never reported`)
        const created = await member.execute({ operationId: randomUUID(), actorId: 'alice', type: 'task.create', payload: { title: `Saved beside an oversized ${name}` } })
        assert.equal(created.status.savedLocally, true, 'the operation is acknowledged once it is saved here')
        assert.equal(created.syncPending, true)
        taskId = created.result.taskId
        const status = member.status()
        t.diagnostic(`${name}: ${JSON.stringify({ proofTooLarge: status.proofTooLarge, syncError: status.syncError,
          acknowledgementError: status.acknowledgementError, hubRefusal: status.hubRefusal, removalDeclined: status.removalDeclined })}`)
        assert.ok(['records', 'bytes'].includes(refused.exceeds))
        assert.deepEqual(status.proofTooLarge.limits, { records: PROOF_MAX_RECORDS, bytes: PROOF_MAX_BYTES })
        assert.ok(!Number.isNaN(Date.parse(status.proofTooLarge.since)))
        // Never a removal, an unreachable hub or a storage failure.
        assert.equal(status.hubRefusal, null)
        assert.equal(status.removalDeclined, null)
        assert.equal(status.storageError, null)
        assert.equal(member.records.membership().removedMachines.includes(self.machineId), false)
        assert.doesNotMatch(status.acknowledgementError ?? '', /unavailable/i)
        assert.equal(learned, 0, `${name}: the proof reached removal`)
        assert.equal(count.evaluations, 0, `${name}: the proof was evaluated`)
      } finally {
        await member.close()
        await hub.close()
      }
      // The board reopens with no hub at all.
      const offline = replicaRuntime(directory, project, 0, { hubUrl: hub.httpUrl, hubWsUrl: hub.wsUrl, actors, retryMs: 50 })
      try {
        await offline.init()
        assert.equal(offline.workspace.taskContext(taskId).task.title, `Saved beside an oversized ${name}`)
        assert.equal(offline.status().savedLocally, true)
      } finally { await offline.close() }
    }
  } finally {
    t.mock.restoreAll()
    await rm(root, { recursive: true, force: true })
  }
})

/** As test/native-replica-auth.test.js counts #317's rechecks: the dials a hold after 1, 2, 4 … 64 retry intervals allows in `window`. */
function holdBound(window, retryMs) {
  let asks = 1, elapsed = 0
  for (let step = 0; ; step++) {
    elapsed += retryMs * 2 ** Math.min(step, 6)
    if (elapsed > window) return asks
    asks++
  }
}

it('after an oversized proof only the sync socket asks the hub again, on a growing interval, until a welcome within the limits', { timeout: 120000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'pardner-proof-hold-'))
  const answer = { records: welcomed(base => oversized(base, 'records')) }
  let hub = null
  try {
    const directory = await joinedReplica(root)
    hub = await hostileHub(answer)
    const retryMs = 20, window = 1000
    const counts = { dials: 0, requests: 0 }
    const reset = () => { for (const key of Object.keys(counts)) counts[key] = 0 }
    const open = async () => {
      const member = replicaRuntime(directory, project, 0, { hubUrl: hub.httpUrl, hubWsUrl: hub.wsUrl, actors, retryMs })
      const handshake = member.hubHandshake
      member.hubHandshake = function (...args) { counts.dials++; return handshake.apply(this, args) }
      await member.init()
      const send = member.hubSession.send
      // Counts requests that reach the network: the runtime refuses others synchronously, before fetching.
      member.hubSession.send = (...args) => { const sent = send(...args); counts.requests++; return sent }
      await eventually(() => member.status().proofTooLarge, 'the oversized proof was never reported')
      return member
    }

    let member = await open()
    try {
      const created = await member.execute({ operationId: randomUUID(), actorId: 'alice', type: 'task.create', payload: { title: 'Saved while the hub sends too much' } })
      assert.equal(created.status.savedLocally, true, 'the operation is acknowledged once it is saved here')
      assert.equal(created.syncPending, true)
      reset()
      await delay(window)
      const measured = { ...counts }, status = member.status()
      t.diagnostic(`window ${window} ms at retryMs ${retryMs}: ${JSON.stringify(measured)}`)
      t.diagnostic(`status: ${JSON.stringify({ proofTooLarge: status.proofTooLarge, acknowledgementError: status.acknowledgementError, syncError: status.syncError })}`)
      const bound = holdBound(window, retryMs)
      assert.equal(measured.requests, 0, 'no signed request carries another oversized welcome while the hub is held off')
      assert.ok(measured.dials <= bound, `${measured.dials} dials in ${window} ms; at most ${bound}`)
      assert.ok(Date.parse(status.proofTooLarge.since) <= Date.parse(status.proofTooLarge.nextCheckAt))
      assert.equal(status.savedLocally, true)
      assert.equal(status.storageError, null)
      assert.equal(status.hubRefusal, null)
      assert.equal(status.removalDeclined, null)
    } finally { await member.close() }
    // A stop during the hold leaves no timer to ask the hub again.
    reset()
    await delay(350)
    assert.deepEqual(counts, { dials: 0, requests: 0 }, 'a stopped replica asks the hub nothing more')

    member = await open()
    try {
      // The replica opens only the document it holds.
      answer.documentUrl = member.manifest.url
      answer.records = project.all
      await eventually(() => member.status().proofTooLarge === null, 'a welcome within the limits did not clear the oversized proof')
      await eventually(() => counts.requests > 0, 'the acknowledgement loop did not resume after a welcome within the limits')
    } finally { await member.close() }
  } finally {
    await hub?.close()
    await rm(root, { recursive: true, force: true })
  }
})

it('a member keeps connecting to a project whose history has passed the limit, because it is sent only what it lacks', { timeout: 120000 }, async () => {
  const history = [...atLimit(project.all), ...Array.from({ length: 50 }, (_, index) => profile(PROOF_MAX_RECORDS + index))]
  const hub = await hostileHub({ records: history })
  try {
    for (const open of [(...args) => socketSession(args[0], 'sync', args[1]), httpSession]) {
      const offers = []
      const member = known => ({ knownRecords: () => known, onRemoval: () => null,
        membershipWith: offered => { offers.push(offered.length); return computeMembership([...known, ...offered], { projectId: project.projectId }) } })
      await open(hub, member(history.slice(0, -1)))
      assert.equal(Math.max(...offers), 1)
      await assert.rejects(open(hub, member(project.all)), { code: 'PROOF_TOO_LARGE' }, 'a machine that lacks more than the limit is still refused')
    }
  } finally { await hub.close() }
})

it('a machine that was away while another joined is sent that one record, not the history, and learns of the newcomer', { timeout: 120000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'pardner-away-')), crowd = testProject({ members: 60 })
  const late = crowd.records.at(-1)
  const server = new AutomergeSyncServer({ store: hubRuntime(join(root, 'hub'), { actors, project: crowd, retryMs: 100 }), env: {}, apiToken: 'away', httpPort: 0, wsPort: 0, logger: {} })
  let member = null
  const open = async () => {
    member = replicaRuntime(join(root, 'replica'), crowd, 0, { hub: server, actors, retryMs: 100 })
    const welcomes = [], admit = member.admitRecords
    member.admitRecords = function (records) { welcomes.push(records.length); return admit.call(this, records) }
    await member.init()
    await eventually(() => member.status().hubConnected && !member.status().syncPending, 'the replica never caught up')
    return welcomes
  }
  try {
    await server.start()
    for (let index = 0; index < 59; index += 16) await server.store.addRecords(crowd.records.slice(index, Math.min(index + 16, 59)))
    await open()
    await member.close()
    assert.deepEqual(await open(), [0], 'nothing new: no records')
    await member.close()
    await server.store.addRecords([late])
    assert.deepEqual(await open(), [1])
    assert.ok(member.records.get(late.recordId))
    assert.equal(member.records.size, server.store.records.size)
  } finally {
    await member?.close()
    await server.stop()
    await rm(root, { recursive: true, force: true })
  }
})

it('a restoring hub refuses an oversized membership reply by naming the limit it passed, and a malformed one as malformed', { timeout: 120000 }, async () => {
  const hub = await hostileHub({ records: project.all, restore: true })
  const limits = `\\(${PROOF_MAX_RECORDS} records, ${PROOF_MAX_BYTES / 1024 / 1024} MiB\\)`
  try {
    for (const [name, reply, code, text] of [
      ['too many records', oversized(project.all, 'records'), 'PROOF_TOO_LARGE', new RegExp(`^The membership records offered exceed .* ${limits}`)],
      ['too much data', oversized(project.all, 'bytes'), 'PROOF_TOO_LARGE', new RegExp(`^The membership data offered exceed .* ${limits}`)],
      ['malformed', 'not records', 'HANDSHAKE_INVALID', /^Expected membership records$/],
    ]) {
      const before = hub.refusals.length
      await socketSession(hub, 'sync', counted(), () => reply).then(() => assert.fail(`${name}: the hub welcomed the reply`), () => {})
      const refusal = await eventually(() => hub.refusals[before], `${name}: the hub never refused the reply`)
      assert.equal(refusal.code, code, `${name}: ${refusal.message}`)
      assert.match(refusal.message, text, name)
    }
  } finally { await hub.close() }
})
