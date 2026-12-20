import { it } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { applyChanges, change, clone, from, getAllChanges, getHeads, init, merge } from '@automerge/automerge'
import { WorkspaceRuntime } from '../lib/workspace-runtime.js'
import { DurableRepo } from '../lib/durable-repo.js'
import { NodeFSStorageAdapter } from '../lib/nodefs-storage-adapter.js'
import { sameHeads } from '../lib/heads.js'

// WorkspaceRuntime.synchronizeAcknowledgement performs what ackStep decides (test/ack-step.test.js) and reports back
// what it observed. These tests run that loop on a stand-in runtime with real Automerge documents and a scripted hub,
// to pin what it reads and when: the heads it captures after the outbox flush, what it asks and records, the facts it
// hands ackStep, the status it reports, the next round it schedules, and the two spans the lifecycle model treats as
// one step (from the hub's reply to the call of the second save, and from that save to the record). The local save
// barrier is checked against a real DurableRepo on disk, with writes that can be held back or made to fail. The real
// hub path is covered by the delayed-acknowledgement test in test/workspace-runtime.test.js.

const ACTOR = { replica: 'aa'.repeat(16), signer: 'bb'.repeat(16), other: 'cc'.repeat(16), fork: 'dd'.repeat(16) }
const DOCUMENTS = ['board', 'signatures']
const edit = doc => change(doc, d => { d.n += 1 })
const ticks = async (count = 5) => { for (let i = 0; i < count; i++) await new Promise(resolve => setImmediate(resolve)) }

/**
 * `into` (the hub's copy of `local`, or `local` itself) with a change made concurrently with `local`'s last one merged
 * in, so it has two heads. `heads` lists them with `local`'s own first.
 */
function withConcurrentChange(local, into) {
  const [base] = applyChanges(init(ACTOR.fork), getAllChanges(local).slice(0, 1))
  const doc = merge(into, edit(base))
  const held = getHeads(local)
  return { doc, heads: [...held, ...getHeads(doc).filter(hash => !held.includes(hash))] }
}

/**
 * The runtime fields synchronizeAcknowledgement reads, around `board()` and `signatures()` (null without a signature
 * document) and a `repo`. The hub holds what both documents held when asked: `hooks.request(runtime, hub)` runs while
 * the request is in flight and may move the documents, the hub's copies, the session, the route or membership, set
 * `hub.ack = false` or `hub.fail`, replace the heads the hub reports, or replace its whole reply with `hub.reply`. Every run starts with a prior acknowledgement
 * error, so a test sees whether it is kept. A hub session is an object with no id, as a real SessionClient is, and a
 * replacement is a new object: the loop must compare sessions by identity. `log` records the calls made; `events` records status emitted and rounds
 * scheduled, in order.
 */
function runtimeOver({ board, signatures, documents, repo, savedLocally, hooks, attribution, log }) {
  const bodies = []
  const events = []
  const runtime = Object.assign(Object.create(WorkspaceRuntime.prototype), {
    syncing: false, hubHold: false, initialized: true, role: 'replica', retryMs: 500, syncAgain: false,
    stopController: new AbortController(), acknowledgementError: 'prior failure', acknowledgedHeads: [], acknowledgedSignatureHeads: [],
    lastSyncedAt: null, hubSession: {}, removed: false, routeRetired: false, manifest: { workspaceId: 'workspace' },
    attribution,
    workspace: { handle: { doc: board }, signatures: signatures() ? { doc: signatures } : null, documents: () => documents },
    repo,
    requestHub: async (path, { body }) => {
      log.push('request')
      bodies.push(body)
      const hub = { board: clone(board(), ACTOR.other), signatures: signatures() && clone(signatures(), ACTOR.other), ack: true, fail: null }
      await hooks.request?.(runtime, hub)
      if (hub.fail) throw new Error(hub.fail)
      if ('reply' in hub) return hub.reply
      if (!hub.ack) return { acknowledged: false }
      return { acknowledged: true, hubHeads: hub.hubHeads ?? getHeads(hub.board),
        ...(hub.signatures ? { hubSignatureHeads: hub.hubSignatureHeads ?? getHeads(hub.signatures) } : {}) }
    },
    localRemoval() { return this.removed ? { removal: {} } : null },
    checkHubRoute() {
      log.push('route')
      if (this.routeRetired) throw new Error('route retired')
    },
    status() {
      const local = savedLocally()
      return { savedLocally: local.board, ...(signatures() ? { signatures: { savedLocally: local.signatures } } : {}),
        syncPending: !local.board || !sameHeads(getHeads(board()), this.acknowledgedHeads)
          || Boolean(signatures() && (!local.signatures || !sameHeads(getHeads(signatures()), this.acknowledgedSignatureHeads))) }
    },
    emitStatus() { events.push(['status', this.syncing]) },
    scheduleSync(delay) { events.push(['schedule', delay]) },
  })
  return { runtime, log, bodies, events }
}

/**
 * An outbox of `count` signatures; its flush writes them into the signature document unless `stuck`, then calls
 * `afterFlush(outbox)`.
 */
function outboxOf(count, writeSignature, log, stuck = false, afterFlush = () => {}) {
  return {
    outbox: count,
    get unwritten() { return this.outbox > 0 },
    guard: (_, run) => run(),
    flushOutbox() {
      log.push('outbox')
      for (; this.outbox > 0 && !stuck; this.outbox -= 1) writeSignature()
      afterFlush(this)
    },
  }
}

/**
 * The runtime over plain documents and a stand-in repo whose `flush` records what it is given. `hooks.firstSave` and
 * `hooks.persist(runtime, docs)` run during the save before the request and the save after it, and
 * `hooks.afterOutbox(outbox, docs)` as the outbox flush returns. `signed: false` leaves out the signature document and
 * attribution, as for a workspace without one, and `forked: true` gives this machine's board two concurrent heads.
 */
function standIn({ hooks = {}, outbox = 0, stuck = false, saved = { board: true, signatures: true }, signed = true, forked = false } = {}) {
  const docs = { board: edit(from({ n: 0 }, ACTOR.replica)), signatures: signed ? edit(from({ n: 0 }, ACTOR.signer)) : null }
  // With `forked`, this machine's board has two concurrent heads: a change merged from another branch of its history.
  if (forked) docs.board = withConcurrentChange(docs.board, docs.board).doc
  const flushed = []
  const log = []
  const repo = {
    flush: async documents => {
      flushed.push(documents)
      log.push(`flush ${flushed.length}`)
      if (log.includes('request')) await hooks.persist?.(runtime, docs)
      else await hooks.firstSave?.(runtime, docs)
    },
  }
  const writeSignature = () => { docs.signatures = edit(docs.signatures) }
  const built = runtimeOver({ board: () => docs.board, signatures: () => docs.signatures, documents: signed ? DOCUMENTS : ['board'], repo,
    savedLocally: () => saved, hooks: { request: (runtime, hub) => hooks.request?.(runtime, docs, hub) },
    attribution: signed ? outboxOf(outbox, writeSignature, log, stuck, attribution => hooks.afterOutbox?.(attribution, docs)) : null, log })
  const { runtime } = built
  const requested = { board: getHeads(docs.board), signatures: signed ? getHeads(docs.signatures) : null }
  return { ...built, docs, flushed, requested }
}

/**
 * The runtime over a real DurableRepo on disk. `disk.hold()` holds every storage write back until `disk.release()`,
 * and `disk.fail` makes writes fail with that message. `edit()` leaves both documents with unsaved changes.
 */
async function onDisk(run) {
  const directory = await mkdtemp(join(tmpdir(), 'pardner-ack-loop-'))
  const disk = {
    gate: null, fail: null,
    hold() { let open; this.gate = new Promise(resolve => { open = resolve }); this.gate.open = open },
    release() { this.gate?.open(); this.gate = null },
  }
  const io = { ...fs, rename: async (...args) => {
    await disk.gate
    if (disk.fail) throw Object.assign(new Error(disk.fail), { code: 'EIO' })
    return fs.rename(...args)
  } }
  const repo = new DurableRepo({ storage: new NodeFSStorageAdapter(directory, { io }), saveDebounceRate: 0 })
  try {
    await repo.ready
    const board = repo.create({ n: 0 })
    const signatures = repo.create({ n: 0 })
    await repo.flush()
    const log = []
    const persisted = handle => sameHeads(repo.persistedHeads.get(handle.documentId) ?? [], getHeads(handle.doc()))
    const writeSignature = () => signatures.change(d => { d.n += 1 })
    const make = ({ hooks = {}, outbox = 0 } = {}) => {
      const built = runtimeOver({ board: () => board.doc(), signatures: () => signatures.doc(), documents: [board.documentId, signatures.documentId],
        repo, savedLocally: () => ({ board: persisted(board), signatures: persisted(signatures) }), hooks,
        attribution: outboxOf(outbox, writeSignature, log), log })
      // Whether both documents were on disk at the heads asked about, when the hub was asked.
      const requestHub = built.runtime.requestHub
      built.onDiskWhenAsked = []
      built.runtime.requestHub = (path, request) => {
        const { body } = request
        built.onDiskWhenAsked.push(sameHeads(repo.persistedHeads.get(board.documentId) ?? [], body.heads)
          && sameHeads(repo.persistedHeads.get(signatures.documentId) ?? [], body.signatureHeads))
        return requestHub(path, request)
      }
      return built
    }
    const changeBoth = () => { board.change(d => { d.n += 1 }); writeSignature() }
    await run({ make, disk, board, signatures, writeSignature, changeBoth, persisted })
  } finally {
    disk.fail = null
    disk.release()
    await repo.shutdown()
    await rm(directory, { recursive: true, force: true })
  }
}

/** A promise for `value` whose `probe` runs right after whatever awaited it first, up to that code's next await. */
function settleThenProbe(value, probe) {
  let resolve
  const promise = new Promise(done => { resolve = done })
  queueMicrotask(() => { promise.then(probe); resolve(value) })
  return promise
}

it('records the requested heads after the hub holds them, not a signature written during the second save', async () => {
  const { runtime, requested, log, events } = standIn({ hooks: { persist: (_, docs) => { docs.signatures = edit(docs.signatures) } } })
  // An earlier acknowledgement's time: each recorded acknowledgement replaces it.
  runtime.lastSyncedAt = '2000-01-01T00:00:00.000Z'
  await runtime.synchronizeAcknowledgement()
  assert.deepEqual(log, ['outbox', 'request', 'route', 'flush 1', 'route'])
  assert.deepEqual(runtime.acknowledgedHeads, requested.board)
  assert.deepEqual(runtime.acknowledgedSignatureHeads, requested.signatures)
  assert.equal(runtime.acknowledgementError, null)
  assert.ok(runtime.lastSyncedAt > '2000-01-01T00:00:00.000Z')
  // The round reports its status once it is over, then schedules the next one: the newer signature is still pending.
  assert.deepEqual(events, [['status', false], ['schedule', 500]])
})

it('asks about, and records, the signature heads the outbox flush just wrote', async () => {
  const { runtime, docs, bodies, requested } = standIn({ outbox: 1 })
  await runtime.synchronizeAcknowledgement()
  assert.notDeepEqual(getHeads(docs.signatures), requested.signatures, 'the flush wrote a signature')
  assert.deepEqual(bodies, [{ workspaceId: 'workspace', heads: requested.board, signatureHeads: getHeads(docs.signatures) }])
  assert.deepEqual(runtime.acknowledgedSignatureHeads, getHeads(docs.signatures))
  assert.equal(runtime.acknowledgementError, null)
})

it('asks about the heads captured before the first save, not changes made during it', async () => {
  // A signature written during the save: the captured pair is asked about and recorded.
  const signature = standIn({ saved: { board: false, signatures: true },
    hooks: { firstSave: (_, docs) => { docs.signatures = edit(docs.signatures) } } })
  await signature.runtime.synchronizeAcknowledgement()
  assert.deepEqual(signature.bodies, [{ workspaceId: 'workspace', heads: signature.requested.board, signatureHeads: signature.requested.signatures }])
  assert.deepEqual(signature.runtime.acknowledgedSignatureHeads, signature.requested.signatures)
  // A board edit made during the save: the captured heads are still the ones asked about, and nothing is recorded.
  const board = standIn({ saved: { board: false, signatures: true },
    hooks: { firstSave: (_, docs) => { docs.board = edit(docs.board) } } })
  await board.runtime.synchronizeAcknowledgement()
  assert.deepEqual(board.bodies, [{ workspaceId: 'workspace', heads: board.requested.board, signatureHeads: board.requested.signatures }])
  assert.deepEqual(board.runtime.acknowledgedHeads, [])
})

it('captures the heads in the step that flushed the outbox, before a change made in the next microtask', async () => {
  // A change to both documents, with its signature still unwritten, arrives one microtask after the outbox flush
  // returns. The heads were captured, and the unwritten check made, before it: the round asks about the earlier pair.
  for (const saved of [{ board: true, signatures: true }, { board: false, signatures: true }]) {
    const { runtime, bodies, requested } = standIn({ saved, hooks: { afterOutbox: (outbox, docs) => queueMicrotask(() => {
      docs.board = edit(docs.board)
      docs.signatures = edit(docs.signatures)
      outbox.outbox += 1
    }) } })
    await runtime.synchronizeAcknowledgement()
    assert.deepEqual(bodies, [{ workspaceId: 'workspace', heads: requested.board, signatureHeads: requested.signatures }], JSON.stringify(saved))
    assert.equal(runtime.acknowledgementError, null, JSON.stringify(saved))
  }
})

it('asks nothing while a signature is unwritten after the outbox flush', async () => {
  const { runtime, log } = standIn({ outbox: 1, stuck: true })
  await runtime.synchronizeAcknowledgement()
  assert.deepEqual(log, ['outbox'])
  assert.match(runtime.acknowledgementError, /not yet in the signature document/)
})

it('saves both documents locally before asking whenever either is unsaved, and again before recording', async () => {
  for (const saved of [{ board: false, signatures: true }, { board: true, signatures: false }]) {
    const { runtime, log, flushed } = standIn({ saved })
    await runtime.synchronizeAcknowledgement()
    assert.deepEqual(log.slice(0, 3), ['outbox', 'flush 1', 'request'], JSON.stringify(saved))
    assert.deepEqual(flushed, [DOCUMENTS, DOCUMENTS], JSON.stringify(saved))
  }
})

it('without a signature document, asks about and records the board alone', async () => {
  const { runtime, bodies, requested, log } = standIn({ signed: false })
  await runtime.synchronizeAcknowledgement()
  assert.deepEqual(log, ['request', 'route', 'flush 1', 'route'])
  assert.deepEqual(bodies, [{ workspaceId: 'workspace', heads: requested.board }])
  assert.deepEqual(runtime.acknowledgedHeads, requested.board)
  assert.deepEqual(runtime.acknowledgedSignatureHeads, [], 'no signature heads are recorded')
  assert.equal(runtime.acknowledgementError, null)
})

it('keeps the last error and records nothing when the hub session changes while the hub answers', async () => {
  const { runtime, log } = standIn({ hooks: { request: runtime => { runtime.hubSession = {}; runtime.routeRetired = true } } })
  await runtime.synchronizeAcknowledgement()
  assert.deepEqual(log, ['outbox', 'request'], 'a stale session is not checked against the route')
  assert.deepEqual(runtime.acknowledgedHeads, [])
  assert.equal(runtime.acknowledgementError, 'prior failure')
})

it('keeps the last error and records nothing when this machine is removed while the hub answers', async () => {
  const { runtime } = standIn({ hooks: { request: runtime => { runtime.removed = true } } })
  await runtime.synchronizeAcknowledgement()
  assert.deepEqual(runtime.acknowledgedHeads, [])
  assert.equal(runtime.acknowledgementError, 'prior failure')
})

it('keeps the last error when the session changes or this machine is removed while the hub answers, whatever it answers', async () => {
  const replies = [{ acknowledged: false }, { acknowledged: true }, { acknowledged: true, hubHeads: 'x' }, null]
  for (const [name, during] of [['session', runtime => { runtime.hubSession = {} }], ['removal', runtime => { runtime.removed = true }]]) {
    for (const reply of replies) {
      const { runtime } = standIn({ hooks: { request: (runtime, docs, hub) => { during(runtime); hub.reply = reply } } })
      await runtime.synchronizeAcknowledgement()
      assert.equal(runtime.acknowledgementError, 'prior failure', `${name}, ${JSON.stringify(reply)}`)
      assert.deepEqual(runtime.acknowledgedHeads, [], `${name}, ${JSON.stringify(reply)}`)
    }
  }
})

it('keeps the last error, without checking the route, when the hub session changes during the second save', async () => {
  const { runtime, log } = standIn({ hooks: { persist: runtime => { runtime.hubSession = {}; runtime.routeRetired = true } } })
  await runtime.synchronizeAcknowledgement()
  assert.deepEqual(log, ['outbox', 'request', 'route', 'flush 1'])
  assert.deepEqual(runtime.acknowledgedHeads, [])
  assert.equal(runtime.acknowledgementError, 'prior failure')
  assert.equal(runtime.lastSyncedAt, null)
})

it('records nothing when this machine is removed during the second save', async () => {
  const { runtime } = standIn({ hooks: { persist: runtime => { runtime.removed = true } } })
  await runtime.synchronizeAcknowledgement()
  assert.deepEqual(runtime.acknowledgedHeads, [])
  assert.deepEqual(runtime.acknowledgedSignatureHeads, [])
  assert.equal(runtime.lastSyncedAt, null)
  // Unlike a removal seen with the reply, one seen after the second save clears the last error, as on main.
  assert.equal(runtime.acknowledgementError, null)
})

it('reports a retired hub route for the session that answered, even when this machine was also removed', async () => {
  for (const [hook, removed] of [['request', false], ['request', true], ['persist', false], ['persist', true]]) {
    const { runtime } = standIn({ hooks: { [hook]: runtime => { runtime.routeRetired = true; runtime.removed = removed } } })
    await runtime.synchronizeAcknowledgement()
    assert.deepEqual(runtime.acknowledgedHeads, [], `${hook} removed=${removed}`)
    assert.equal(runtime.acknowledgementError, 'route retired', `${hook} removed=${removed}`)
  }
})

it('records nothing while this replica lacks board or signature heads the hub holds', async () => {
  for (const key of ['board', 'signatures']) {
    const { runtime } = standIn({ hooks: { request: (_, docs, hub) => { hub[key] = edit(hub[key]) } } })
    await runtime.synchronizeAcknowledgement()
    assert.deepEqual(runtime.acknowledgedHeads, [], key)
    assert.equal(runtime.acknowledgementError, null, key)
    assert.equal(runtime.lastSyncedAt, null, key)
  }
})

it('asks about, and records, every one of this machine\'s concurrent board heads', async () => {
  const { runtime, bodies, requested } = standIn({ forked: true })
  await runtime.synchronizeAcknowledgement()
  assert.equal(requested.board.length, 2)
  assert.deepEqual(bodies.map(body => body.heads), [requested.board])
  assert.deepEqual(runtime.acknowledgedHeads, requested.board)
})

it('records nothing while this replica lacks one of several concurrent heads the hub holds', async () => {
  for (const [key, reported] of [['board', 'hubHeads'], ['signatures', 'hubSignatureHeads']]) {
    const forks = []
    const { runtime } = standIn({ hooks: { request: (_, docs, hub) => {
      const forked = withConcurrentChange(docs[key], hub[key])
      forks.push(forked)
      hub[key] = forked.doc
      hub[reported] = forked.heads
    } } })
    await runtime.synchronizeAcknowledgement()
    assert.equal(forks[0].heads.length, 2, key)
    assert.deepEqual(runtime.acknowledgedHeads, [], key)
    assert.equal(runtime.status().syncPending, true, key)
  }
})

it('records nothing when the board moves during the second save', async () => {
  const { runtime } = standIn({ hooks: { persist: (_, docs) => { docs.board = edit(docs.board) } } })
  await runtime.synchronizeAcknowledgement()
  assert.deepEqual(runtime.acknowledgedHeads, [])
  assert.equal(runtime.acknowledgementError, null)
  assert.equal(runtime.lastSyncedAt, null)
})

it('checks the hub board heads only while the board has not moved, and the signature heads always', async () => {
  // A malformed head makes hasHeads throw. With the board moved, the round ends without reading the hub's board heads.
  const moved = standIn({ hooks: { request: (_, docs, hub) => { docs.board = edit(docs.board); hub.hubHeads = ['zz'] } } })
  await moved.runtime.synchronizeAcknowledgement()
  assert.deepEqual(moved.runtime.acknowledgedHeads, [])
  assert.equal(moved.runtime.acknowledgementError, null)
  // The signature heads are read even when the board check fails, because the hub's board is ahead or the local
  // board moved, so a malformed one fails the round.
  for (const [name, change] of [['hub board ahead', (docs, hub) => { hub.board = edit(hub.board) }], ['local board moved', docs => { docs.board = edit(docs.board) }]]) {
    const malformed = standIn({ hooks: { request: (_, docs, hub) => { change(docs, hub); hub.hubSignatureHeads = ['zz'] } } })
    await malformed.runtime.synchronizeAcknowledgement()
    assert.deepEqual(malformed.runtime.acknowledgedHeads, [], name)
    assert.notEqual(malformed.runtime.acknowledgementError, null, name)
    assert.notEqual(malformed.runtime.acknowledgementError, 'prior failure', name)
  }
})

it('leaves lastSyncedAt unset when the hub does not hold the heads yet', async () => {
  const { runtime } = standIn({ hooks: { request: (_, docs, hub) => { hub.ack = false } } })
  await runtime.synchronizeAcknowledgement()
  assert.equal(runtime.lastSyncedAt, null)
  assert.equal(runtime.acknowledgementError, null)
})

it('does not report a failure after stop as the acknowledgement error', async () => {
  const { runtime } = standIn({ hooks: { request: (runtime, docs, hub) => { runtime.stopController.abort(); hub.fail = 'hub down' } } })
  await runtime.synchronizeAcknowledgement()
  assert.equal(runtime.acknowledgementError, 'prior failure')
})

it('schedules the next round soon only after a clean round asked to run again, and spends that request', async () => {
  const cases = [
    { name: 'clean round asked again', hub: hub => { hub.ack = false }, again: true, events: [['status', false], ['schedule', 30]] },
    { name: 'clean round', hub: hub => { hub.ack = false }, again: false, events: [['status', false], ['schedule', 500]] },
    { name: 'failed round asked again', hub: hub => { hub.fail = 'hub down' }, again: true, events: [['status', false], ['schedule', 500]] },
    { name: 'everything acknowledged', hub: () => {}, again: true, events: [['status', false]] },
  ]
  for (const { name, hub, again, events: expected } of cases) {
    const { runtime, events } = standIn({ hooks: { request: (runtime, docs, held) => { runtime.syncAgain = again; hub(held) } } })
    await runtime.synchronizeAcknowledgement()
    assert.deepEqual(events, expected, name)
    assert.equal(runtime.syncAgain, false, name)
    assert.equal(runtime.syncing, false, name)
  }
})

it('calls the second save and records the acknowledgement without yielding, even for a microtask', async () => {
  for (const saved of [{ board: true, signatures: true }, { board: false, signatures: true }]) {
    const seen = {}
    const { runtime, docs, log } = standIn({ saved })
    const flush = runtime.repo.flush
    runtime.requestHub = (path, { body }) => {
      log.push('request')
      const receipt = { acknowledged: true, hubHeads: getHeads(docs.board), hubSignatureHeads: getHeads(docs.signatures) }
      return settleThenProbe(receipt, () => { seen.savingAfterReply = log.at(-1).startsWith('flush') })
    }
    runtime.repo.flush = documents => {
      const saving = flush(documents)
      if (!log.includes('request')) return saving
      return settleThenProbe(undefined, () => {
        seen.recordedAfterSave = { board: runtime.acknowledgedHeads.length > 0, signatures: runtime.acknowledgedSignatureHeads.length > 0, synced: Boolean(runtime.lastSyncedAt) }
      })
    }
    await runtime.synchronizeAcknowledgement()
    assert.deepEqual(seen, { savingAfterReply: true, recordedAfterSave: { board: true, signatures: true, synced: true } }, JSON.stringify(saved))
  }
})

it('asks the hub only once both documents, including a signature the outbox just wrote, are on disk', async () => {
  // Unsaved changes in both documents, or only the signature the outbox flush writes.
  for (const unsaved of ['both', 'outbox']) {
    await onDisk(async ({ make, disk, changeBoth }) => {
      disk.hold()
      if (unsaved === 'both') changeBoth()
      const { runtime, log, onDiskWhenAsked } = make({ outbox: unsaved === 'outbox' ? 1 : 0 })
      const round = runtime.synchronizeAcknowledgement()
      await ticks()
      assert.equal(log.includes('request'), false, `${unsaved}: the hub is not asked while the save is held back`)
      disk.release()
      await round
      assert.deepEqual(onDiskWhenAsked, [true], unsaved)
      assert.equal(runtime.acknowledgedHeads.length, 1, unsaved)
    })
  }
})

it('records the acknowledgement only once the second save is on disk', async () => {
  await onDisk(async ({ make, disk, writeSignature }) => {
    // A signature written while the hub answers gives the second save something to write; it is held back.
    const { runtime } = make({ hooks: { request: () => { writeSignature(); disk.hold() } } })
    const round = runtime.synchronizeAcknowledgement()
    await ticks()
    assert.deepEqual(runtime.acknowledgedHeads, [], 'nothing is recorded while the second save is held back')
    disk.release()
    await round
    assert.equal(runtime.acknowledgedHeads.length, 1)
    assert.equal(runtime.acknowledgementError, null)
  })
})

it('records nothing and reports the failure when either local save fails', async () => {
  await onDisk(async ({ make, disk, changeBoth }) => {
    changeBoth()
    disk.fail = 'disk failure'
    const { runtime, log } = make()
    await runtime.synchronizeAcknowledgement()
    assert.equal(log.includes('request'), false, 'the hub is not asked after the first save failed')
    assert.deepEqual(runtime.acknowledgedHeads, [])
    assert.equal(runtime.acknowledgementError, 'disk failure')
  })
  await onDisk(async ({ make, disk, writeSignature }) => {
    const { runtime, log } = make({ hooks: { request: () => { writeSignature(); disk.fail = 'disk failure' } } })
    await runtime.synchronizeAcknowledgement()
    assert.ok(log.includes('request'))
    assert.deepEqual(runtime.acknowledgedHeads, [], 'nothing is recorded after the second save failed')
    assert.equal(runtime.acknowledgementError, 'disk failure')
  })
})
