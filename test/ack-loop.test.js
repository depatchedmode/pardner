import { it } from 'node:test'
import assert from 'node:assert/strict'
import { change, clone, from, getHeads } from '@automerge/automerge'
import { WorkspaceRuntime } from '../lib/workspace-runtime.js'

// WorkspaceRuntime.synchronizeAcknowledgement performs what ackStep decides (test/ack-step.test.js) and reports back
// what it observed. These tests run that loop on a stand-in runtime, with real Automerge documents and a scripted hub,
// to pin what it reads and when: the facts it hands ackStep, the heads it records, and the two spans the lifecycle
// model treats as one step (from the hub's reply to the second save, and from that save to the record). The real hub
// path is covered by the delayed-acknowledgement test in test/workspace-runtime.test.js.

const ACTOR = { replica: 'aa'.repeat(16), signer: 'bb'.repeat(16), other: 'cc'.repeat(16) }
const edit = doc => change(doc, d => { d.n += 1 })

/**
 * A replica with unacknowledged board and signature edits that its hub holds. `hooks.request(runtime)` runs while the
 * hub request is in flight and `hooks.persist(runtime)` during the second save; either may move documents, sessions,
 * routes or membership. Every run starts with a prior acknowledgement error, so a test sees whether it is kept.
 */
function standIn({ hooks = {}, unwritten = false, saved = { board: true, signatures: true } } = {}) {
  const docs = { board: edit(from({ n: 0 }, ACTOR.replica)), signatures: edit(from({ n: 0 }, ACTOR.signer)) }
  const hub = { board: clone(docs.board, ACTOR.other), signatures: clone(docs.signatures, ACTOR.other), ack: true }
  const log = []
  let flushes = 0
  const runtime = Object.assign(Object.create(WorkspaceRuntime.prototype), {
    syncing: false, hubHold: false, initialized: true, role: 'replica', retryMs: 500, syncAgain: false,
    stopController: new AbortController(), acknowledgementError: 'prior failure', acknowledgedHeads: [], acknowledgedSignatureHeads: [],
    lastSyncedAt: null, hubSession: { id: 1 }, removed: false, routeRetired: false, manifest: { workspaceId: 'workspace' },
    attribution: { unwritten, guard: (_, run) => run(), flushOutbox: () => log.push('outbox') },
    workspace: { handle: { doc: () => docs.board }, signatures: { doc: () => docs.signatures }, documents: () => [] },
    repo: {
      flush: async () => {
        flushes += 1
        log.push(`flush ${flushes}`)
        // A save after the hub answered is the second one.
        if (log.includes('request')) await hooks.persist?.(runtime, docs)
      },
    },
    requestHub: async (path, { body }) => {
      log.push('request')
      await hooks.request?.(runtime, docs, hub)
      if (!hub.ack) return { acknowledged: false }
      return { acknowledged: true, hubHeads: getHeads(hub.board), hubSignatureHeads: getHeads(hub.signatures) }
    },
    localRemoval() { return this.removed ? { removal: {} } : null },
    checkHubRoute() {
      log.push('route')
      if (this.routeRetired) throw new Error('route retired')
    },
    status: () => ({ savedLocally: saved.board, signatures: { savedLocally: saved.signatures }, syncPending: true }),
    emitStatus() {},
    scheduleSync() {},
  })
  const requested = { board: getHeads(docs.board), signatures: getHeads(docs.signatures) }
  return { runtime, docs, hub, log, requested, flushes: () => flushes }
}

it('records the requested heads after the hub holds them, not a signature written during the second save', async () => {
  const { runtime, requested, log } = standIn({ hooks: { persist: (_, docs) => { docs.signatures = edit(docs.signatures) } } })
  await runtime.synchronizeAcknowledgement()
  assert.deepEqual(log, ['outbox', 'request', 'route', 'flush 1', 'route'])
  assert.deepEqual(runtime.acknowledgedHeads, requested.board)
  assert.deepEqual(runtime.acknowledgedSignatureHeads, requested.signatures)
  assert.equal(runtime.acknowledgementError, null)
  assert.ok(runtime.lastSyncedAt)
})

it('asks nothing while a signature is unwritten after the outbox flush', async () => {
  const { runtime, log } = standIn({ unwritten: true })
  await runtime.synchronizeAcknowledgement()
  assert.deepEqual(log, ['outbox'])
  assert.match(runtime.acknowledgementError, /not yet in the signature document/)
})

it('saves locally before asking whenever either document is unsaved', async () => {
  for (const saved of [{ board: false, signatures: true }, { board: true, signatures: false }]) {
    const { runtime, log } = standIn({ saved })
    await runtime.synchronizeAcknowledgement()
    assert.deepEqual(log.slice(0, 3), ['outbox', 'flush 1', 'request'], JSON.stringify(saved))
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

it('keeps the last error when the hub session changes during the second save', async () => {
  const { runtime } = standIn({ hooks: { persist: runtime => { runtime.hubSession = { id: 2 } } } })
  await runtime.synchronizeAcknowledgement()
  assert.deepEqual(runtime.acknowledgedHeads, [])
  assert.equal(runtime.acknowledgementError, 'prior failure')
})

it('reports a retired hub route for the session that answered', async () => {
  for (const hook of ['request', 'persist']) {
    const { runtime } = standIn({ hooks: { [hook]: runtime => { runtime.routeRetired = true } } })
    await runtime.synchronizeAcknowledgement()
    assert.deepEqual(runtime.acknowledgedHeads, [], hook)
    assert.equal(runtime.acknowledgementError, 'route retired', hook)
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

it('starts the second save and records the acknowledgement without yielding to another task', async () => {
  const seen = {}
  const { runtime, flushes } = standIn({
    hooks: {
      // Each hook schedules a task for after its own promise settles; a loop that awaited anything else would let it in.
      request: runtime => { setImmediate(() => { seen.flushesAfterReply = flushes() }) },
      persist: runtime => { setImmediate(() => { seen.recordedAfterSave = runtime.acknowledgedHeads.length > 0 }) },
    },
  })
  await runtime.synchronizeAcknowledgement()
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(seen, { flushesAfterReply: 1, recordedAfterSave: true })
})
