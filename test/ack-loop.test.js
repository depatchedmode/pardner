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
import { generateMachineKey } from '../lib/machine-key.js'

// WorkspaceRuntime.synchronizeAcknowledgement performs what ackStep decides (test/ack-step.test.js) and reports back
// what it observed. These tests run that loop on a stand-in runtime with real Automerge documents and a scripted hub,
// to pin what it reads and when: the heads it captures, what it asks and records, the facts it
// hands ackStep, the status it reports, the next round it schedules, and the two spans the lifecycle model treats as
// one step (from the hub's reply to the call of the second save, and from that save to the record). The local save
// barrier is checked against a real DurableRepo on disk, with writes that can be held back or made to fail. The real
// hub path is covered by the delayed-acknowledgement test in test/workspace-runtime.test.js.

const ACTOR = { replica: 'aa'.repeat(16), other: 'cc'.repeat(16), fork: 'dd'.repeat(16) }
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
 * The runtime fields synchronizeAcknowledgement reads, around `board()` and a `repo`. The hub holds what the board held
 * when asked: `hooks.request(runtime, hub)` runs while the request is in flight and may move the board, the hub's copy,
 * the session, the route or membership, set `hub.ack = false` or `hub.fail`, replace the heads the hub reports, or
 * replace its whole reply with `hub.reply`. Every run starts with a prior acknowledgement error, so a test sees whether
 * it is kept. A hub session is an object with no id, as a real SessionClient is, and a replacement is a new object: the
 * loop must compare sessions by identity. `log` records the calls made; `events` records status emitted and rounds
 * scheduled, in order.
 */
function runtimeOver({ board, repo, savedLocally, hooks, log }) {
  const bodies = []
  const events = []
  const runtime = Object.assign(Object.create(WorkspaceRuntime.prototype), {
    syncing: false, hubHold: false, initialized: true, role: 'replica', retryMs: 500, syncAgain: false,
    stopController: new AbortController(), acknowledgementError: 'prior failure', acknowledgedHeads: [],
    lastSyncedAt: null, hubSession: {}, removed: false, routeRetired: false, manifest: { workspaceId: 'workspace' },
    workspace: { handle: { doc: board } },
    repo,
    requestHub: async (path, { body }) => {
      log.push('request')
      bodies.push(body)
      const hub = { board: clone(board(), ACTOR.other), ack: true, fail: null }
      await hooks.request?.(runtime, hub)
      if (hub.fail) throw new Error(hub.fail)
      if ('reply' in hub) return hub.reply
      if (!hub.ack) return { acknowledged: false }
      return { acknowledged: true, hubHeads: hub.hubHeads ?? getHeads(hub.board) }
    },
    localRemoval() { return this.removed ? { removal: {} } : null },
    checkHubRoute() {
      log.push('route')
      if (this.routeRetired) throw new Error('route retired')
    },
    status() {
      const local = savedLocally()
      return { savedLocally: local, syncPending: !local || !sameHeads(getHeads(board()), this.acknowledgedHeads) }
    },
    emitStatus() { events.push(['status', this.syncing]) },
    scheduleSync(delay) { events.push(['schedule', delay]) },
  })
  return { runtime, log, bodies, events }
}

/**
 * The runtime over a plain board and a stand-in repo whose `flush` is recorded. `hooks.firstSave` and
 * `hooks.persist(runtime, docs)` run during the save before the request and the save after it. `forked: true` gives this
 * machine's board two concurrent heads.
 */
function standIn({ hooks = {}, saved = true, forked = false } = {}) {
  const docs = { board: edit(from({ n: 0 }, ACTOR.replica)) }
  // With `forked`, this machine's board has two concurrent heads: a change merged from another branch of its history.
  if (forked) docs.board = withConcurrentChange(docs.board, docs.board).doc
  let flushes = 0
  const log = []
  const repo = {
    flush: async () => {
      flushes += 1
      log.push(`flush ${flushes}`)
      if (log.includes('request')) await hooks.persist?.(runtime, docs)
      else await hooks.firstSave?.(runtime, docs)
    },
  }
  const built = runtimeOver({ board: () => docs.board, repo, savedLocally: () => saved,
    hooks: { request: (runtime, hub) => hooks.request?.(runtime, docs, hub) }, log })
  const { runtime } = built
  return { ...built, docs, requested: getHeads(docs.board) }
}

/**
 * The runtime over a real DurableRepo on disk. `disk.hold()` holds every storage write back until `disk.release()`,
 * and `disk.fail` makes writes fail with that message. `edit()` leaves the board with an unsaved change.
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
  const repo = new DurableRepo({ key: generateMachineKey(), storage: new NodeFSStorageAdapter(directory, { io }), saveDebounceRate: 0 })
  try {
    await repo.ready
    const board = repo.create({ n: 0 })
    await repo.flush()
    const persisted = heads => sameHeads(repo.persistedHeads.get(board.documentId) ?? [], heads)
    const make = () => {
      const built = runtimeOver({ board: () => board.doc(), repo, savedLocally: () => persisted(getHeads(board.doc())), hooks: {}, log: [] })
      // Whether the board was on disk at the heads asked about, when the hub was asked.
      const requestHub = built.runtime.requestHub
      built.onDiskWhenAsked = []
      built.runtime.requestHub = (path, request) => {
        built.onDiskWhenAsked.push(persisted(request.body.heads))
        return requestHub(path, request)
      }
      return built
    }
    const write = () => board.change(d => { d.n += 1 })
    await run({ make, disk, write })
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

it('records the requested heads after the hub holds them', async () => {
  const { runtime, requested, log, bodies, events } = standIn()
  // An earlier acknowledgement's time: each recorded acknowledgement replaces it.
  runtime.lastSyncedAt = '2000-01-01T00:00:00.000Z'
  await runtime.synchronizeAcknowledgement()
  assert.deepEqual(log, ['request', 'route', 'flush 1', 'route'])
  assert.deepEqual(bodies, [{ workspaceId: 'workspace', heads: requested }])
  assert.deepEqual(runtime.acknowledgedHeads, requested)
  assert.equal(runtime.acknowledgementError, null)
  assert.ok(runtime.lastSyncedAt > '2000-01-01T00:00:00.000Z')
  // The round reports its status once it is over, and schedules no other: nothing is pending.
  assert.deepEqual(events, [['status', false]])
})

it('asks about the heads captured before the first save, not changes made during it, and records nothing', async () => {
  const { runtime, bodies, requested } = standIn({ saved: false, hooks: { firstSave: (_, docs) => { docs.board = edit(docs.board) } } })
  await runtime.synchronizeAcknowledgement()
  assert.deepEqual(bodies, [{ workspaceId: 'workspace', heads: requested }])
  assert.deepEqual(runtime.acknowledgedHeads, [])
})

it('saves the board locally before asking when it is unsaved, and again before recording', async () => {
  const { runtime, log } = standIn({ saved: false })
  await runtime.synchronizeAcknowledgement()
  assert.deepEqual(log, ['flush 1', 'request', 'route', 'flush 2', 'route'])
})

it('keeps the last error and records nothing when the hub session changes while the hub answers', async () => {
  const { runtime, log } = standIn({ hooks: { request: runtime => { runtime.hubSession = {}; runtime.routeRetired = true } } })
  await runtime.synchronizeAcknowledgement()
  assert.deepEqual(log, ['request'], 'a stale session is not checked against the route')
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
  assert.deepEqual(log, ['request', 'route', 'flush 1'])
  assert.deepEqual(runtime.acknowledgedHeads, [])
  assert.equal(runtime.acknowledgementError, 'prior failure')
  assert.equal(runtime.lastSyncedAt, null)
})

it('records nothing when this machine is removed during the second save', async () => {
  const { runtime } = standIn({ hooks: { persist: runtime => { runtime.removed = true } } })
  await runtime.synchronizeAcknowledgement()
  assert.deepEqual(runtime.acknowledgedHeads, [])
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

it('records nothing while this replica lacks heads the hub holds', async () => {
  const { runtime } = standIn({ hooks: { request: (_, docs, hub) => { hub.board = edit(hub.board) } } })
  await runtime.synchronizeAcknowledgement()
  assert.deepEqual(runtime.acknowledgedHeads, [])
  assert.equal(runtime.acknowledgementError, null)
  assert.equal(runtime.lastSyncedAt, null)
})

it('asks about, and records, every one of this machine\'s concurrent board heads', async () => {
  const { runtime, bodies, requested } = standIn({ forked: true })
  await runtime.synchronizeAcknowledgement()
  assert.equal(requested.length, 2)
  assert.deepEqual(bodies.map(body => body.heads), [requested])
  assert.deepEqual(runtime.acknowledgedHeads, requested)
})

it('records nothing while this replica lacks one of several concurrent heads the hub holds', async () => {
  let forked
  const { runtime } = standIn({ hooks: { request: (_, docs, hub) => {
    forked = withConcurrentChange(docs.board, hub.board)
    hub.board = forked.doc
    hub.hubHeads = forked.heads
  } } })
  await runtime.synchronizeAcknowledgement()
  assert.equal(forked.heads.length, 2)
  assert.deepEqual(runtime.acknowledgedHeads, [])
  assert.equal(runtime.status().syncPending, true)
})

it('records nothing when the board moves during the second save', async () => {
  const { runtime } = standIn({ hooks: { persist: (_, docs) => { docs.board = edit(docs.board) } } })
  await runtime.synchronizeAcknowledgement()
  assert.deepEqual(runtime.acknowledgedHeads, [])
  assert.equal(runtime.acknowledgementError, null)
  assert.equal(runtime.lastSyncedAt, null)
})

it('refuses a reply whose heads are not change hashes', async () => {
  const { runtime } = standIn({ hooks: { request: (_, docs, hub) => { hub.hubHeads = ['zz'] } } })
  await runtime.synchronizeAcknowledgement()
  assert.deepEqual(runtime.acknowledgedHeads, [])
  assert.equal(runtime.acknowledgementError, 'Invalid hub persistence acknowledgement')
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
  for (const saved of [true, false]) {
    const seen = {}
    const { runtime, docs, log } = standIn({ saved })
    const flush = runtime.repo.flush
    runtime.requestHub = (path, { body }) => {
      log.push('request')
      const receipt = { acknowledged: true, hubHeads: getHeads(docs.board) }
      return settleThenProbe(receipt, () => { seen.savingAfterReply = log.at(-1).startsWith('flush') })
    }
    runtime.repo.flush = () => {
      const saving = flush()
      if (!log.includes('request')) return saving
      return settleThenProbe(undefined, () => {
        seen.recordedAfterSave = { board: runtime.acknowledgedHeads.length > 0, synced: Boolean(runtime.lastSyncedAt) }
      })
    }
    await runtime.synchronizeAcknowledgement()
    assert.deepEqual(seen, { savingAfterReply: true, recordedAfterSave: { board: true, synced: true } }, `saved=${saved}`)
  }
})

it('asks the hub only once the board is on disk', async () => {
  await onDisk(async ({ make, disk, write }) => {
    disk.hold()
    write()
    const { runtime, log, onDiskWhenAsked } = make()
    const round = runtime.synchronizeAcknowledgement()
    await ticks()
    assert.equal(log.includes('request'), false, 'the hub is not asked while the save is held back')
    disk.release()
    await round
    assert.deepEqual(onDiskWhenAsked, [true])
    assert.equal(runtime.acknowledgedHeads.length, 1)
  })
})

it('records nothing and reports the failure when either local save fails', async () => {
  await onDisk(async ({ make, disk, write }) => {
    write()
    disk.fail = 'disk failure'
    const { runtime, log } = make()
    await runtime.synchronizeAcknowledgement()
    assert.equal(log.includes('request'), false, 'the hub is not asked after the first save failed')
    assert.deepEqual(runtime.acknowledgedHeads, [])
    assert.equal(runtime.acknowledgementError, 'disk failure')
  })
  const { runtime, log } = standIn({ hooks: { persist: () => { throw new Error('disk failure') } } })
  await runtime.synchronizeAcknowledgement()
  assert.ok(log.includes('request'))
  assert.deepEqual(runtime.acknowledgedHeads, [], 'nothing is recorded after the second save failed')
  assert.equal(runtime.acknowledgementError, 'disk failure')
})
