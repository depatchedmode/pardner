import { it } from 'node:test'
import assert from 'node:assert/strict'
import { change, clone, from, getHeads } from '@automerge/automerge'
import { WorkspaceRuntime } from '../lib/workspace-runtime.js'
import { sameHeads } from '../lib/heads.js'

// WorkspaceRuntime.synchronizeAcknowledgement performs what ackStep decides (test/ack-step.test.js) and reports back
// what it observed. These tests run that loop on a stand-in runtime, with real Automerge documents and a scripted hub,
// to pin what it reads and when: the heads it captures after the outbox flush, the documents each save flushes, the
// facts it hands ackStep, the heads it records, the next round it schedules, and the two spans the lifecycle model
// treats as one step (from the hub's reply to the second save, and from that save to the record). The real hub path is
// covered by the delayed-acknowledgement test in test/workspace-runtime.test.js.

const ACTOR = { replica: 'aa'.repeat(16), signer: 'bb'.repeat(16), other: 'cc'.repeat(16) }
const DOCUMENTS = ['board', 'signatures']
const edit = doc => change(doc, d => { d.n += 1 })

/**
 * A replica with unacknowledged board and signature edits. `outbox` signatures wait in the attribution outbox, and its
 * flush writes them into the signature document unless `stuck`. The hub holds what both documents held when asked:
 * `hooks.request(runtime, docs, hub)` runs while the request is in flight and may move the documents, the hub's copies,
 * the session, the route or membership, or set `hub.ack = false` or `hub.fail`. `hooks.persist(runtime, docs)` runs
 * during the second save. Every run starts with a prior acknowledgement error, so a test sees whether it is kept.
 */
function standIn({ hooks = {}, outbox = 0, stuck = false, saved = { board: true, signatures: true } } = {}) {
  const docs = { board: edit(from({ n: 0 }, ACTOR.replica)), signatures: edit(from({ n: 0 }, ACTOR.signer)) }
  const log = []
  const bodies = []
  const flushed = []
  const scheduled = []
  const attribution = {
    outbox,
    get unwritten() { return this.outbox > 0 },
    guard: (_, run) => run(),
    flushOutbox() {
      log.push('outbox')
      for (; this.outbox > 0 && !stuck; this.outbox -= 1) docs.signatures = edit(docs.signatures)
    },
  }
  const runtime = Object.assign(Object.create(WorkspaceRuntime.prototype), {
    syncing: false, hubHold: false, initialized: true, role: 'replica', retryMs: 500, syncAgain: false,
    stopController: new AbortController(), acknowledgementError: 'prior failure', acknowledgedHeads: [], acknowledgedSignatureHeads: [],
    lastSyncedAt: null, hubSession: { id: 1 }, removed: false, routeRetired: false, manifest: { workspaceId: 'workspace' },
    attribution,
    workspace: { handle: { doc: () => docs.board }, signatures: { doc: () => docs.signatures }, documents: () => DOCUMENTS },
    repo: {
      flush: async documents => {
        flushed.push(documents)
        log.push(`flush ${flushed.length}`)
        // A save after the hub answered is the second one.
        if (log.includes('request')) await hooks.persist?.(runtime, docs)
      },
    },
    requestHub: async (path, { body }) => {
      log.push('request')
      bodies.push(body)
      const hub = { board: clone(docs.board, ACTOR.other), signatures: clone(docs.signatures, ACTOR.other), ack: true, fail: null }
      await hooks.request?.(runtime, docs, hub)
      if (hub.fail) throw new Error(hub.fail)
      if (!hub.ack) return { acknowledged: false }
      return { acknowledged: true, hubHeads: getHeads(hub.board), hubSignatureHeads: getHeads(hub.signatures) }
    },
    localRemoval() { return this.removed ? { removal: {} } : null },
    checkHubRoute() {
      log.push('route')
      if (this.routeRetired) throw new Error('route retired')
    },
    status() {
      return { savedLocally: saved.board, signatures: { savedLocally: saved.signatures },
        syncPending: !sameHeads(getHeads(docs.board), this.acknowledgedHeads) || !sameHeads(getHeads(docs.signatures), this.acknowledgedSignatureHeads) }
    },
    emitStatus() {},
    scheduleSync(delay) { scheduled.push(delay) },
  })
  const requested = { board: getHeads(docs.board), signatures: getHeads(docs.signatures) }
  return { runtime, docs, log, bodies, flushed, scheduled, requested }
}

/** A promise for `value` whose `probe` runs right after whatever awaited it first, up to that code's next await. */
function settleThenProbe(value, probe) {
  let resolve
  const promise = new Promise(done => { resolve = done })
  queueMicrotask(() => { promise.then(probe); resolve(value) })
  return promise
}

it('records the requested heads after the hub holds them, not a signature written during the second save', async () => {
  const { runtime, requested, log, scheduled } = standIn({ hooks: { persist: (_, docs) => { docs.signatures = edit(docs.signatures) } } })
  await runtime.synchronizeAcknowledgement()
  assert.deepEqual(log, ['outbox', 'request', 'route', 'flush 1', 'route'])
  assert.deepEqual(runtime.acknowledgedHeads, requested.board)
  assert.deepEqual(runtime.acknowledgedSignatureHeads, requested.signatures)
  assert.equal(runtime.acknowledgementError, null)
  assert.ok(runtime.lastSyncedAt)
  assert.deepEqual(scheduled, [500], 'the newer signature is still pending')
})

it('asks about, and records, the signature heads the outbox flush just wrote', async () => {
  const { runtime, docs, bodies, requested } = standIn({ outbox: 1 })
  await runtime.synchronizeAcknowledgement()
  assert.notDeepEqual(getHeads(docs.signatures), requested.signatures, 'the flush wrote a signature')
  assert.deepEqual(bodies, [{ workspaceId: 'workspace', heads: requested.board, signatureHeads: getHeads(docs.signatures) }])
  assert.deepEqual(runtime.acknowledgedSignatureHeads, getHeads(docs.signatures))
  assert.equal(runtime.acknowledgementError, null)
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

it('keeps the last error and records nothing when the hub session changes while the hub answers', async () => {
  const { runtime, log } = standIn({ hooks: { request: runtime => { runtime.hubSession = { id: 2 }; runtime.routeRetired = true } } })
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

it('keeps the last error, without checking the route, when the hub session changes during the second save', async () => {
  const { runtime, log } = standIn({ hooks: { persist: runtime => { runtime.hubSession = { id: 2 }; runtime.routeRetired = true } } })
  await runtime.synchronizeAcknowledgement()
  assert.deepEqual(log, ['outbox', 'request', 'route', 'flush 1'])
  assert.deepEqual(runtime.acknowledgedHeads, [])
  assert.equal(runtime.acknowledgementError, 'prior failure')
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
  }
})

it('records nothing when the board moves during the second save', async () => {
  const { runtime } = standIn({ hooks: { persist: (_, docs) => { docs.board = edit(docs.board) } } })
  await runtime.synchronizeAcknowledgement()
  assert.deepEqual(runtime.acknowledgedHeads, [])
  assert.equal(runtime.acknowledgementError, null)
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
    { name: 'clean round asked again', hub: hub => { hub.ack = false }, again: true, scheduled: [30] },
    { name: 'clean round', hub: hub => { hub.ack = false }, again: false, scheduled: [500] },
    { name: 'failed round asked again', hub: hub => { hub.fail = 'hub down' }, again: true, scheduled: [500] },
    { name: 'everything acknowledged', hub: () => {}, again: true, scheduled: [] },
  ]
  for (const { name, hub, again, scheduled: expected } of cases) {
    const { runtime, scheduled } = standIn({ hooks: { request: (runtime, docs, held) => { runtime.syncAgain = again; hub(held) } } })
    await runtime.synchronizeAcknowledgement()
    assert.deepEqual(scheduled, expected, name)
    assert.equal(runtime.syncAgain, false, name)
    assert.equal(runtime.syncing, false, name)
  }
})

it('starts the second save and records the acknowledgement without yielding, even for a microtask', async () => {
  const seen = {}
  const { runtime, docs, log } = standIn()
  const flush = runtime.repo.flush
  runtime.requestHub = (path, { body }) => {
    log.push('request')
    const receipt = { acknowledged: true, hubHeads: getHeads(docs.board), hubSignatureHeads: getHeads(docs.signatures) }
    return settleThenProbe(receipt, () => { seen.savingAfterReply = log.includes('flush 1') })
  }
  runtime.repo.flush = documents => {
    const saving = flush(documents)
    if (!log.includes('request')) return saving
    return settleThenProbe(undefined, () => { seen.recordedAfterSave = runtime.acknowledgedHeads.length > 0 })
  }
  await runtime.synchronizeAcknowledgement()
  assert.deepEqual(seen, { savingAfterReply: true, recordedAfterSave: true })
})
