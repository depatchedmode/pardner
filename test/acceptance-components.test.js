import { it } from 'node:test'
import assert from 'node:assert/strict'
import { fork } from 'node:child_process'
import { once } from 'node:events'
import { DatabaseSync } from 'node:sqlite'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, posix } from 'node:path'
import { randomUUID } from 'node:crypto'
import { createServer } from 'node:http'
import { WebSocket, WebSocketServer } from 'ws'
import { agentGrant } from '../support/client-front.js'
import { cli, startCliService } from '../support/cli-resources.js'
import AutomergeSyncServer from '../automerge-sync-server.js'
import { requestJson } from '../lib/sync-client.js'
import { admitMembers, advertiseRoutes, hubRuntime, replicaRuntime } from '../support/machines.js'
import { NetworkGate } from '../support/acceptance/network-gate.js'
import { ExpectedOperations, hash, summarizeTimings } from '../support/acceptance/expected-operations.js'

it('blocks hub HTTP and native sockets while the member replica remains writable, and recovers a lost acknowledgement', { timeout: 20000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'pardner-gate-'))
  const token = 'gate-test-token', actors = [{ id: 'alice', handle: 'alice', kind: 'human' }]
  const service = store => new AutomergeSyncServer({ store, apiToken: token, httpPort: 0, wsPort: 0, logger: {} })
  const hub = service(hubRuntime(join(root, 'hub'), { actors }))
  let gate, replica
  try {
    await hub.start()
    const project = await admitMembers(hub.store)
    gate = await new NetworkGate({ httpUrl: `http://127.0.0.1:${hub.httpPort}`, wsUrl: `ws://127.0.0.1:${hub.wsPort}` }).start()
    // The hub serves the member machine at the gate's address, which is the route the replica dials.
    advertiseRoutes(hub, { http: [gate.httpUrl], ws: [gate.wsUrl] })
    replica = service(replicaRuntime(join(root, 'replica'), project, 0, { hubUrl: gate.httpUrl, hubWsUrl: gate.wsUrl, actors, retryMs: 100 }))
    await replica.start()
    const api = (server, path, body) => requestJson(`http://127.0.0.1:${server.httpPort}`, path, { token,
      ...(body ? { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) } : {}) })
    gate.partition()
    await assert.rejects(fetch(`${gate.httpUrl}/session`, { method: 'POST', signal: AbortSignal.timeout(1000) }))
    const offline = await api(replica, '/automerge/operations', { operationId: randomUUID(), actorId: 'alice', type: 'task.create', payload: { title: 'Offline task' } })
    assert.equal(offline.savedLocally, true)
    assert.equal(offline.syncPending, true)
    gate.loseResponse('/automerge/sync-ack')
    gate.partition(false)
    const deadline = Date.now() + 10000
    while (replica.store.status().syncPending) { assert.ok(Date.now() < deadline, 'Convergence exceeded ten seconds'); await new Promise(resolve => setTimeout(resolve, 25)) }
    assert.ok(gate.events.some(event => event.type === 'response-lost'))
    assert.equal(hub.store.workspace.taskContext(offline.result.taskId).task.title, 'Offline task')
  } finally {
    await replica?.stop()
    await gate?.close()
    await hub.stop()
    await rm(root, { recursive: true, force: true })
  }
})

it('a client-mode gate relays upgrades on its HTTP origin as the target host and loses only body-matched responses', { timeout: 20000 }, async () => {
  const seen = []
  const target = createServer((req, res) => {
    let body = ''
    req.on('data', chunk => { body += chunk })
    req.on('end', () => { seen.push({ host: req.headers.host, body }); res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ ok: true })) })
  })
  const sockets = new WebSocketServer({ server: target })
  sockets.on('connection', (socket, req) => socket.send(`host ${req.headers.host}`))
  await new Promise(resolve => target.listen(0, '127.0.0.1', resolve))
  const targetUrl = `http://127.0.0.1:${target.address().port}`
  const gate = await new NetworkGate({ httpUrl: 'http://127.0.0.1:9' }).start()
  gate.retarget({ httpUrl: targetUrl })
  try {
    const socket = new WebSocket(`${gate.httpUrl.replace('http', 'ws')}/replica/p/native`)
    const [greeting] = await once(socket, 'message')
    assert.equal(greeting.toString(), `host ${new URL(targetUrl).host}`)
    gate.loseResponse('/delivery', 1, body => body?.action === 'ack')
    const post = action => fetch(`${gate.httpUrl}/replica/p/delivery`, { method: 'POST', body: JSON.stringify({ action }), signal: AbortSignal.timeout(2000) })
    assert.equal((await post('claim')).status, 200)
    await assert.rejects(post('ack'))
    assert.equal((await post('ack')).status, 200)
    assert.deepEqual(seen.map(entry => JSON.parse(entry.body).action), ['claim', 'ack', 'ack'], 'the lost response was still delivered to the target')
    assert.deepEqual(gate.events.filter(event => event.type === 'response-lost').map(event => event.path), ['/replica/p/delivery'])
    gate.partition()
    await once(socket, 'close')
    await assert.rejects(post('claim'))
  } finally {
    await gate.close()
    sockets.close()
    await new Promise(resolve => target.close(resolve))
  }
})

it('agent inbox and effect ledger survive kills before acknowledgement and after a saved effect', { timeout: 20000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'pardner-worker-'))
  const serviceDirectory = join(root, 'service'), directory = join(root, 'worker')
  const service = await startCliService(serviceDirectory, { actors: [['alice', 'human'], ['builder', 'agent']] })
  const [, tokenFile] = await agentGrant(serviceDirectory, 'builder')
  let worker
  async function start() {
    worker = fork(new URL('../support/acceptance/agent-worker.js', import.meta.url), [JSON.stringify({ directory, tokenFile, actorId: 'builder' })], { stdio: ['ignore', 'ignore', 'pipe', 'ipc'] })
    const [ready] = await once(worker, 'message')
    assert.equal(ready.ready, true)
  }
  async function stop() {
    if (!worker) return
    const exited = once(worker, 'exit')
    worker.kill('SIGKILL')
    await exited
    worker = null
  }
  async function run(pauseAt) {
    const requestId = randomUUID()
    return new Promise(resolve => {
      const receive = message => {
        if (message.requestId !== requestId) return
        worker.off('message', receive)
        resolve(message)
      }
      worker.on('message', receive)
      worker.send({ requestId, pauseAt })
    })
  }
  try {
    const task = await cli(serviceDirectory, ['task', 'create', '--title', 'Worker recovery'])
    const taskId = task.result.result.taskId
    await cli(serviceDirectory, ['comment', taskId, '@builder please begin'])
    await start()
    assert.equal((await run('received')).result.paused, true)
    await stop()
    await start()
    assert.equal((await run('effect-saved')).result.paused, true)
    await stop()
    await start()
    assert.equal((await run()).result.complete, true)
    assert.equal((await run()).result.idle, true)
    await stop()
    const database = new DatabaseSync(join(directory, 'inbox.sqlite'), { readOnly: true })
    assert.equal(database.prepare('SELECT count(*) AS n FROM inbox WHERE complete = 1 AND acknowledged = 1').get().n, 1)
    assert.equal(database.prepare('SELECT count(*) AS n FROM effects').get().n, 1)
    database.close()
    const context = await cli(serviceDirectory, ['show', taskId])
    assert.equal(context.result.comments.filter(comment => comment.actorId === 'builder').length, 1)
  } finally {
    await stop()
    await service.stop()
    await rm(root, { recursive: true, force: true })
  }
})

it('the independent manifest rejects missing effects even when replicas agree', () => {
  const expected = new ExpectedOperations()
  const request = { operationId: 'one', actorId: 'alice', type: 'comment.add', payload: { taskId: 'task', text: 'Required effect' } }
  expected.intend(request)
  expected.acknowledge(request, { savedLocally: true, replicaId: 'replica', result: {} }, 100)
  const operationId = `op-${hash([request.operationId, hash({ type: request.type, actorId: request.actorId, payload: request.payload })])}`
  const broken = { tasks: {}, operations: { [operationId]: { ...request, operationId, requestId: 'one', replicaId: 'replica' } }, comments: {} }
  assert.throws(() => expected.verify(broken), /must appear exactly once/)
})

it('acknowledgement bound checks keep the 2500 ms limit and identify the failing operation and context', () => {
  const expected = new ExpectedOperations()
  const ok = { operationId: 'at-limit', actorId: 'alice', type: 'comment.add', payload: { taskId: 'task', text: 'At boundary' } }
  expected.intend(ok, 'replica-a')
  expected.acknowledge(ok, { savedLocally: true, replicaId: 'replica-a', result: {} }, 2500, { kind: 'client-proxy-ack', phase: 'fixture', side: 0 })
  assert.equal(expected.receipts.get('at-limit').elapsedMs, 2500)

  const slow = { operationId: 'over-limit', actorId: 'alice', type: 'task.update', payload: { taskId: 'task', updates: { priority: 'p1' } } }
  expected.intend(slow, 'replica-b')
  assert.throws(
    () => expected.acknowledge(slow, { savedLocally: true, replicaId: 'replica-b', replayed: true, result: {} }, 2500.001,
      { kind: 'browser-ack', phase: 'lost-response-replay', side: 1 }),
    /Local acknowledgement took 2500\.001ms \(browser-ack phase=lost-response-replay side=1 op=over-limit type=task\.update replica=replica-b replayed=true\)/,
  )
  assert.equal(expected.receipts.has('over-limit'), false)

  const bare = { operationId: 'bare-slow', actorId: 'alice', type: 'comment.add', payload: { taskId: 'task', text: 'No context' } }
  expected.intend(bare, 'replica-a')
  assert.throws(
    () => expected.acknowledge(bare, { savedLocally: true, replicaId: 'replica-a', result: {} }, 2501),
    /Local acknowledgement took 2501ms \(op=bare-slow type=comment\.add replica=replica-a\)/,
  )
})

it('summarizeTimings computes per-kind counts, percentiles and maxima', () => {
  const timings = [
    ...Array.from({ length: 20 }, (_, i) => ({ kind: 'client-proxy-ack', elapsed: (20 - i) * 10 })),
    { kind: 'browser-ack', elapsed: 42 },
    { kind: 'browser-ack', elapsed: Number.NaN },
  ]
  assert.deepEqual(summarizeTimings(timings), {
    'client-proxy-ack': { count: 20, p50: 100, p95: 190, max: 200 },
    'browser-ack': { count: 1, p50: 42, p95: 42, max: 42 },
  })
})

const A_MACHINE = 'did:key:z6MktwupdmLXVVqTzCw4i46r4uGyosGXRnR3XjN4Zq7oMMsw'
const B_MACHINE = 'did:key:z6Mkon3Necd6NkkyfoGoHxid2znGc59LU3K7mubaRcFbLfLX'
const GENESIS = { recordId: 'record-genesis', kind: 'project.genesis', subject: A_MACHINE, signer: A_MACHINE }

/**
 * A replica's snapshot with one acknowledged and one baseline operation, each the entry of one change signed as
 * `changes` says, the membership records `records`, and `extra` entries; `summary` overrides the counts.
 */
const REGISTERED = { id: 'alice-agent', handle: 'agent-alice', kind: 'agent', displayName: 'anthropic-claude-code' }

function attributedSnapshot({ expected, here, changes = {}, records = [GENESIS], extra = [], review = [], summary = {}, payload = null, baselinePayload = REGISTERED, flags = {} }) {
  const machines = { [A_MACHINE]: { personId: A_MACHINE, ...(here === 'a' ? { thisMachine: true } : {}) },
    [B_MACHINE]: { personId: B_MACHINE, ...(here === 'b' ? { thisMachine: true } : {}) } }
  const operations = Object.fromEntries([...expected.intents.values()].map(intent => {
    const operationId = `op-${hash([intent.operationId, hash({ type: intent.type, actorId: intent.actorId, payload: intent.payload })])}`
    return [operationId, { ...intent, payload: payload ?? intent.payload, operationId, requestId: intent.operationId, replicaId: 'replica-a', timestamp: '2026-01-01T00:00:01.000Z' }]
  }))
  operations['op-baseline'] = { operationId: 'op-baseline', requestId: `enroll-${REGISTERED.id}`, actorId: 'alice', type: 'actor.register', payload: baselinePayload, replicaId: 'replica-a', timestamp: '2026-01-01T00:00:00.000Z' }
  const changeOf = (id, event) => ({ hash: `change-${id}`, state: 'signed', machineId: A_MACHINE, replicaId: event.replicaId, timestamp: event.timestamp, ...changes[id] })
  const activity = [
    ...Object.entries(operations).map(([id, event]) => ({ id: `change-${id}`, kind: 'operation', key: id, event, timestamp: event.timestamp, changes: [changeOf(id, event)], flags: flags[id] ?? {}, review: Boolean(flags[id]) })),
    ...records.map(record => ({ id: `change-${record.recordId}:${record.recordId}`, kind: 'record', key: record.recordId, record, timestamp: '2026-01-01T00:00:00.000Z',
      changes: [{ hash: `change-${record.recordId}`, state: 'signed', machineId: A_MACHINE, timestamp: '2026-01-01T00:00:00.000Z', ...(here === 'b' ? { relayedBy: B_MACHINE } : {}) }], flags: {}, review: false })),
    ...extra,
  ]
  const hashes = new Set(activity.flatMap(entry => entry.changes.map(change => change.hash)))
  return { operations, activity, attribution: { machineId: here === 'a' ? A_MACHINE : B_MACHINE, machines, review,
    summary: { changes: hashes.size, checking: 0, notDerived: 0, ...summary } } }
}

it('the acceptance gate compares, by change hash, what each change wrote and who signed it on every replica, and checks every operation and record the harness expects', () => {
  const expected = new ExpectedOperations()
  const request = { operationId: 'one', actorId: 'alice', type: 'comment.add', payload: { taskId: 'task', text: 'Signed by Alice’s desktop' } }
  expected.intend(request, 'replica-a')
  expected.acknowledge(request, { savedLocally: true, replicaId: 'replica-a', result: {} }, 100)
  expected.ignore(['op-baseline'])
  expected.expectRecords('create', [{ kind: 'project.genesis', subject: A_MACHINE, signer: A_MACHINE }])
  const operationId = `op-${hash([request.operationId, hash({ type: request.type, actorId: request.actorId, payload: request.payload })])}`
  const known = { machineOfReplica: { 'replica-a': A_MACHINE }, personOfActor: { alice: A_MACHINE },
    baseline: { machineId: A_MACHINE, actorId: 'alice' }, registration: id => (id === REGISTERED.id ? REGISTERED : null), resolve: ({ action, ...fields }) => ({ action, fields }) }
  // Replica-specific labels (this computer, who relayed a verdict) are normalised away.
  const a = attributedSnapshot({ expected, here: 'a' })
  const b = attributedSnapshot({ expected, here: 'b', changes: { [operationId]: { via: B_MACHINE } } })
  assert.ok(expected.attributed(a) && expected.attributed(b))
  assert.equal(canonicalView(expected, a), canonicalView(expected, b))
  const result = expected.verifyAttribution([a, b], known)
  assert.deepEqual([result.changes, result.operations, result.records], [3, 2, 1])
  // Two replicas that disagree on the signing machine fail, even though each shows "signed".
  const other = attributedSnapshot({ expected, here: 'b', changes: { [operationId]: { machineId: B_MACHINE } } })
  assert.ok(expected.attributed(other))
  assert.throws(() => expected.verifyAttribution([a, other], known), /attribution differs between replicas/)
  // Two replicas that agree on the signer but show different signed content fail too.
  const content = attributedSnapshot({ expected, here: 'b', payload: { taskId: 'task', text: 'Other words' } })
  assert.throws(() => expected.verifyAttribution([a, content], known), /attribution differs between replicas/)
  // A signer that is not the machine the harness knows performed the operation fails, on every replica alike.
  assert.throws(() => expected.verifyAttribution([other, other], known), new RegExp(`signed by ${B_MACHINE}.* but performed on ${A_MACHINE}`))
  // Content that is not what the harness intended fails, on every replica alike.
  assert.throws(() => expected.verifyAttribution([content, content], known), /signed payload is not what was intended/)
  // A signer with no machine ID is not attribution.
  assert.equal(expected.attributed(attributedSnapshot({ expected, here: 'a', changes: { [operationId]: { machineId: undefined } } })), false)
  // Baseline operations are checked too.
  assert.equal(expected.attributed(attributedSnapshot({ expected, here: 'a', changes: { 'op-baseline': { state: 'pending' } } })), false)
  const forged = attributedSnapshot({ expected, here: 'a', changes: { 'op-baseline': { machineId: B_MACHINE } } })
  assert.throws(() => expected.verifyAttribution([forged, forged], known), new RegExp(`op-baseline.*signed by ${B_MACHINE}`))
  // Records: one every replica omits, one signed by another machine, and one never expected each fail.
  const none = attributedSnapshot({ expected, here: 'a', records: [] })
  assert.ok(expected.attributed(none), 'every replica may agree')
  assert.throws(() => expected.verifyAttribution([none, none], known), /Expected record missing \(create\)/)
  const wrongSigner = attributedSnapshot({ expected, here: 'a', records: [{ ...GENESIS, signer: B_MACHINE }] })
  assert.throws(() => expected.verifyAttribution([wrongSigner, wrongSigner], known), /Expected record missing/)
  const surplus = attributedSnapshot({ expected, here: 'a', records: [GENESIS, { recordId: 'record-extra', kind: 'profile', subject: A_MACHINE, signer: A_MACHINE }] })
  assert.throws(() => expected.verifyAttribution([surplus, surplus], known), /Membership records the harness never expected/)
  // A second entry for an acknowledged operation (another change wrote its key) fails, and is not clean attribution.
  const copy = { id: 'change-copy', kind: 'operation', key: operationId, event: { ...a.operations[operationId], replicaId: 'replica-b' }, timestamp: '2026-01-01T00:00:02.000Z',
    changes: [{ hash: 'change-copy', state: 'signed', machineId: A_MACHINE, replicaId: 'replica-b', timestamp: '2026-01-01T00:00:02.000Z' }], flags: { sameKey: ['change-x'] }, review: true }
  const doubled = attributedSnapshot({ expected, here: 'a', extra: [copy] })
  assert.equal(expected.attributed(doubled), false)
  assert.throws(() => expected.verifyAttribution([doubled, doubled], known), /shown in 2 entries/)
  // A baseline operation is checked against the payload enrollment intends for the Actor it registers.
  const altered = attributedSnapshot({ expected, here: 'a', baselinePayload: { ...REGISTERED, displayName: 'Someone else' } })
  assert.throws(() => expected.verifyAttribution([altered, altered], known), /op-baseline's signed payload is not what enrollment intends/)
  const stranger = attributedSnapshot({ expected, here: 'a', baselinePayload: { ...REGISTERED, id: 'stranger' } })
  assert.throws(() => expected.verifyAttribution([stranger, stranger], known), /registers an Actor the harness never enrolled/)
  // Flag values, alterations, unusual writes, replacements and write differences are compared, not only flag names.
  const flaggedA = attributedSnapshot({ expected, here: 'a', flags: { [operationId]: { sameKey: ['change-x'] } } })
  const flaggedB = attributedSnapshot({ expected, here: 'b', flags: { [operationId]: { sameKey: ['change-y'] } } })
  assert.throws(() => expected.verifyAttribution([flaggedA, flaggedB], known), /attribution differs between replicas/)
  for (const detail of [{ unusual: { count: 1, deleted: [{ map: 'tasks', key: 't' }] } }, { replaced: [{ map: 'operations', key: 'k', pred: ['1@x'] }] },
    { mismatch: [{ issue: 'differs', map: 'commentBodies', key: 'c', claimed: 'a', wrote: 'b' }] }]) {
    const withDetail = attributedSnapshot({ expected, here: 'b', changes: { [operationId]: detail } })
    assert.throws(() => expected.verifyAttribution([a, withDetail], known), /attribution differs between replicas/, Object.keys(detail)[0])
    assert.equal(expected.attributed(withDetail), Boolean(detail.replaced), `${Object.keys(detail)[0]} is ${detail.replaced ? '' : 'not '}clean attribution`)
  }
  const later = attributedSnapshot({ expected, here: 'b', extra: [] })
  later.activity[0].alteredLater = [{ hash: 'change-edit' }]
  assert.throws(() => expected.verifyAttribution([a, later], known), /attribution differs between replicas/)
  // Rule 3 on every replica: an operation whose writes differ from its entry fails even when every replica agrees.
  const mismatched = attributedSnapshot({ expected, here: 'a', changes: { [operationId]: { mismatch: [{ issue: 'missing', map: 'comments', key: 'c', claimed: {} }] } } })
  assert.throws(() => expected.verifyAttribution([mismatched, mismatched], known), /writes that differ from its entry/)
  // Anything left to review, a change not yet derived, or a change missing from Activity is not a clean attribution.
  assert.equal(expected.attributed(attributedSnapshot({ expected, here: 'a', review: [{ change: 'other' }] })), false)
  assert.equal(expected.attributed(attributedSnapshot({ expected, here: 'a', summary: { notDerived: 1 } })), false)
  assert.equal(expected.attributed(attributedSnapshot({ expected, here: 'a', summary: { changes: 4 } })), false)
})

it('fingerprints every local module the product imports', async () => {
  const { candidateFingerprint } = await import('../support/acceptance/candidate.js')
  const { files } = await candidateFingerprint()
  const product = Object.keys(files).filter(path => path === 'automerge-sync-server.js' || /^(bin|lib|shared)\/.*\.js$|^ui-prototype\/src\/.*\.jsx?$/.test(path))
  const missing = new Set()
  for (const path of product) {
    const source = await readFile(new URL(`../${path}`, import.meta.url), 'utf8')
    for (const [, imported] of source.matchAll(/(?:from|import\(?)\s*'(\.[^']+\.jsx?)'/g)) {
      const resolved = posix.join(posix.dirname(path), imported)
      if (!files[resolved]) missing.add(resolved)
    }
  }
  assert.deepEqual([...missing], [])
})

const canonicalView = (expected, snapshot) => JSON.stringify(expected.stableAttribution(snapshot))

it('isolates consecutive seeds, records resources and stops at the first failed worker', async t => {
  const { runSeeds } = await import('../support/acceptance/runner.js')
  const { candidateFingerprint } = await import('../support/acceptance/candidate.js')
  const { mkdir, writeFile, readdir } = await import('node:fs/promises')
  const root = await mkdtemp(join(tmpdir(), 'pardner-seed-test-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const worker = join(root, 'worker.mjs')
  await writeFile(worker, `
    import { writeFile } from 'node:fs/promises'
    const seed = Number(process.argv[process.argv.indexOf('--seed') + 1])
    const output = process.argv[process.argv.indexOf('--output') + 1]
    if (seed === 3) process.exit(17)
    await writeFile(output + '/seed-' + seed + '/result.json', JSON.stringify({ seed, scenarioPassed: true }))
  `)
  const candidate = await candidateFingerprint()
  const output = join(root, 'pass')
  await mkdir(output)
  const read = async path => JSON.parse(await readFile(join(root, path), 'utf8'))
  await runSeeds({ output, firstSeed: 1, repeat: 2, worker, candidate })
  const summary = await read('pass/summary.json')
  assert.deepEqual(summary.reports.map(item => item.seed), [1, 2])
  assert.equal(summary.candidateSha256, candidate.sha256)
  const one = await read('pass/seed-1/resources.json')
  const two = await read('pass/seed-2/resources.json')
  assert.notEqual(one.workerPid, two.workerPid)
  for (const record of [one, two]) {
    assert.deepEqual(record.orphans, [])
    assert.deepEqual(record.survivors, [])
    for (const sample of [record.before, record.after]) {
      assert.ok(sample.syncMs >= 0 && sample.coordinatorRssBytes > 0 && sample.totalBytes > 0)
      assert.equal(sample.loadAverage.length, 3)
    }
  }
  const failed = join(root, 'fail')
  await mkdir(failed)
  await assert.rejects(runSeeds({ output: failed, firstSeed: 3, repeat: 2, worker, candidate }), /Seed 3 failed/)
  assert.equal((await read('fail/seed-3/resources.json')).exitCode, 17)
  assert.deepEqual((await readdir(failed)).sort(), ['candidate.json', 'seed-3'])
})
