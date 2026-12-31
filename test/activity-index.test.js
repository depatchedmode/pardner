import { once } from 'node:events'
import { WebSocket } from 'ws'
import assert from 'node:assert/strict'
import { cp, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { it } from 'node:test'
import { DatabaseSync } from 'node:sqlite'
import { change, clone, from, getChangesMetaSince, getHeads, ImmutableString, merge } from '@automerge/automerge'
import { ACTIVITY_INDEX_FILE, ActivityIndex } from '../lib/activity-index.js'
import { ChangeLog, DERIVATION_VERSION } from '../lib/change-log.js'
import { shardOf, signChange } from '../lib/change-signatures.js'
import { prepareOperation } from '../lib/workspace-commands.js'
import { canonical, commentView, taskState } from '../lib/workspace-schema.js'
import { storageValue } from '../lib/workspace-values.js'
import { SIGNATURE_CACHE_FILE } from '../lib/signature-cache.js'
import { ALICE, BOB, actorsOf, board, signedByActor, writeRecords } from '../support/activity-fixture.js'
import { eventually, execute, unsignedTiming, withHub, writeTask } from '../support/signed-hub.js'
import { hubRuntime, replicaRuntime, testProject } from '../support/machines.js'

const same = (actual, expected, message) => assert.equal(canonical(actual), canonical(expected), message)

async function ready(runtime) {
  await eventually(() => !runtime.attribution.unsigned.size && !runtime.attribution.activityStale, 'Activity did not finish checking')
}

function compareViews(runtime) {
  const full = runtime.getDoc()
  const board = runtime.getDoc({ paged: true })
  const { activity, operations, attribution, ...state } = full
  const { activity: page, activityPage, attribution: indexed, ...current } = board
  const { review, waiting, ...attributionSummary } = attribution
  same(current, state, 'current board and links equal the full view')
  same(page, activity.slice(0, 50), 'first page equals the full view')
  assert.equal(activityPage.total, activity.length)
  same(indexed, attributionSummary, 'current writers and trust counts equal the full view')
  return activity
}

// ---- Catching up on many changes at once ----

const LAPTOP = `${ALICE}${'01'.repeat(8)}`, DESKTOP = `${ALICE}${'03'.repeat(8)}`, BOBS = `${BOB}${'01'.repeat(8)}`

function random(seed) {
  let state = seed >>> 0
  return () => { state = (Math.imul(state, 1664525) + 1013904223) >>> 0; return state / 2 ** 32 }
}

/**
 * An index over a board whose changes and verdicts the test controls, with `derivations` (a map) already stored.
 * A `slow` update takes several slices, both to look at the waiting changes and to render them.
 */
function indexedBoard(doc, derivations = new Map(), options) {
  const index = new ActivityIndex(':memory:', options)
  index.addDerived(derivations)
  const state = { doc, heads: [], verdicts: new Map() }
  const log = new ChangeLog({ board: { doc: () => state.doc }, store: index, onEntry: hash => index.changed(hash) })
  const known = log.entries.has.bind(log.entries)
  const pause = ms => { for (const until = performance.now() + ms; performance.now() < until;); }
  const recipe = (slow = false) => {
    log.entries.has = hash => { if (slow) pause(0.2); return known(hash) }
    return { actorsOf, recordValid: () => true,
      stateOf: hash => {
        if (slow) pause(0.4)
        return state.verdicts.get(hash) ?? state.signed(hash)
      },
      changeOfObject: id => {
        const [counter, actor] = String(id).split('@')
        return state.metas.find(meta => meta.actor === actor && meta.startOp <= Number(counter) && Number(counter) <= meta.maxOp)?.hash ?? null
      } }
  }
  const receive = (next, { save = true } = {}) => {
    // An update reads the board and its verdicts as they are at each step, as the runtime's does.
    Object.assign(state, { doc: next, signed: signedByActor(next), metas: getChangesMetaSince(next, []) })
    log.note(getChangesMetaSince(next, state.heads))
    state.heads = getHeads(next)
    while (!log.complete) log.slice()
    if (save) log.save()
  }
  log.load(getChangesMetaSince(doc, []))
  receive(doc)
  return { index, log, state, receive, update: slow => index.update(log, recipe(slow), () => null),
    verdict: (hash, value) => { state.verdicts.set(hash, value); index.changed(hash) } }
}

/** Everything a reader can get from the published cut. */
function published({ index, state }) {
  const { entries, total } = index.page({ limit: 100_000 })
  const subjects = new Set(entries.flatMap(entry => [entry.shows?.taskId, ...(entry.shows?.recordIds ?? [])]).filter(Boolean))
  return { entries, total, counts: index.counts(), flagged: [...index.flaggedWriterRows()],
    writers: getChangesMetaSince(state.doc, []).map(({ hash }) => [hash, index.writerEntry(hash)]).sort(),
    roots: index.rootWriterHashes('branchBases').sort(),
    subjects: [...subjects].sort().map(subject => [subject, index.page({ subject, limit: 100_000 }).entries.map(entry => entry.id)]) }
}

async function assertRebuildAgrees(board, message) {
  const fresh = indexedBoard(board.state.doc, board.log.entries)
  try {
    fresh.state.verdicts = board.state.verdicts
    await fresh.update()
    same(published(board), published(fresh), message)
  } finally { fresh.index.close() }
}

/** Runs one update that takes several slices, calling `between` while it is staged. Returns whether it published. */
async function updateInSlices(board, between = () => {}) {
  const { index } = board
  const shown = () => [index.page({ limit: 100_000 }), index.counts(), [...index.flaggedWriterRows()]]
  const before = shown()
  const updating = board.update(true)
  updating.catch(() => {}) // Reported to the caller below.
  let turns = 0
  while (index.updating) {
    same(shown(), before, 'readers keep the previous cut until the new one is published')
    await between(++turns)
    await new Promise(resolve => setImmediate(resolve))
  }
  assert.ok(turns, 'the update yielded')
  return updating
}

let clock = 0
/** One operation as one change by the machine whose actor `doc` carries, the way a write path makes it. */
function write(doc, request, replicaId) {
  const timestamp = new Date(Date.UTC(2026, 10, 1, 9, 0, clock++)).toISOString()
  return change(doc, prepareOperation(doc, request, { replicaId, timestamp }).change)
}

/** `count` random ordinary operations by one machine. Returns the document, and each request for another to retry. */
function edits(doc, count, pick, { actor, actorId }) {
  const requests = [], tasks = Object.keys(doc.threads)
  doc = clone(doc, { actor })
  for (let n = 0; n < count; n++) {
    const taskId = tasks[Math.floor(pick() * tasks.length)], roll = pick(), field = pick() < 0.5 ? 'title' : 'description'
    const value = `${field} ${n} by ${actorId}`, revisions = taskState(doc, taskId).revisions[field]
    const comments = Object.keys(doc.comments).filter(id => !Object.hasOwn(doc.deletedComments, id) && doc.comments[id].actorId === actorId)
    const [type, payload] = roll < 0.2 ? ['task.create', { title: `Task ${n} of ${actorId}` }]
      : roll < 0.6 && revisions.length > 1 ? ['task.resolve', { taskId, field, value, expectedRevisions: revisions }]
        : roll < 0.6 ? ['task.update', { taskId, updates: { [field]: value }, expectedRevisions: { [field]: revisions } }]
        : roll < 0.9 || !comments.length ? ['comment.add', { taskId, text: `Comment ${n}` }]
          : ['comment.delete', { commentId: comments[0], expectedRevisions: commentView(doc, comments[0]).revisionIds }]
    const request = { actorId, operationId: `edit-${clock}`, type, payload }
    doc = write(doc, request, actor)
    requests.push(request)
  }
  return { doc, requests }
}

/**
 * Two machines of one person and one of another each write apart, then meet. The person's second machine retries some
 * of the first one's requests, and so does the other person's machine, which is not certified for that Actor.
 */
function fork(doc, count, pick) {
  const laptop = edits(doc, count, pick, { actor: LAPTOP, actorId: 'alice' })
  const bob = edits(doc, count, pick, { actor: BOBS, actorId: 'bob' })
  const creations = laptop.requests.filter(({ type }) => type === 'task.create')
  const retry = (from, actor) => creations.reduce((next, request) => write(next, request, actor), clone(from, { actor }))
  return merge(merge(laptop.doc, retry(doc, DESKTOP)), retry(bob.doc, BOBS))
}

const VERDICTS = [{ state: 'pending', reason: 'checking' }, { state: 'pending', reason: 'missing', overdue: true }, { state: 'unattributed', reason: 'missing', claimed: null, relayedBy: null }]
const operationsOf = ({ log, index }) => [...log.entries.keys()].filter(hash => index.derivedEntry(hash).kind === 'operation')

function startingBoard(pick, count) {
  const first = { actorId: 'alice', operationId: 'first', type: 'task.create', payload: { title: 'The first task' } }
  return edits(write(board().doc, first, LAPTOP), count, pick, { actor: LAPTOP, actorId: 'alice' }).doc
}

it('catches up on a large batch in slices, and publishes exactly what a rebuild shows', { timeout: 120_000 }, async () => {
  for (const seed of [1, 2, 3]) {
    const pick = random(seed)
    const indexed = indexedBoard(startingBoard(pick, 160))
    const { index, state } = indexed
    try {
      await indexed.update()
      const first = index.page({ limit: 5 })
      const older = index.page({ limit: 5, cursor: first.cursor })
      const floor = index.floor

      // Unsigned, forked and retried changes arrive together. More arrive, and verdicts change, while they are staged.
      const known = new Set(operationsOf(indexed))
      const forked = fork(state.doc, 45, pick)
      for (const { hash } of getChangesMetaSince(forked, state.heads)) if (pick() < 0.5) state.verdicts.set(hash, VERDICTS[Math.floor(pick() * VERDICTS.length)])
      indexed.receive(forked)
      assert.ok(index.dirty.size > 64, `${index.dirty.size} changes are waiting`)
      assert.equal(await updateInSlices(indexed, turn => {
        const arrived = operationsOf(indexed).filter(hash => !known.has(hash))
        indexed.verdict(arrived[Math.floor(pick() * arrived.length)], VERDICTS[turn % VERDICTS.length])
        if (turn === 1) indexed.receive(edits(state.doc, 3, pick, { actor: BOBS, actorId: 'bob' }).doc)
      }), true)
      assert.ok(index.dirty.size, 'what changed meanwhile waits for the next pass')
      while (index.dirty.size) await indexed.update()
      assert.ok(index.counts().review && index.counts().waiting, 'some changes have no signature')
      await assertRebuildAgrees(indexed, `seed ${seed}: forks, retries and unsigned changes`)

      // The missing signatures arrive.
      const unsigned = [...state.verdicts.keys()]
      for (const hash of unsigned) { state.verdicts.delete(hash); index.changed(hash) }
      await updateInSlices(indexed)
      await assertRebuildAgrees(indexed, `seed ${seed}: signatures that arrive later`)
      const { entries } = index.page({ limit: 100_000 })
      assert.ok(entries.some(entry => entry.changes.length === 2), 'a retry on a second machine joins its operation')
      assert.ok(entries.some(entry => entry.flags.sameKey && entry.flags.actorMismatch), 'a retry by another person does not')
      assert.equal(index.floor, floor, 'every pass was incremental')
      same(index.page({ limit: 5, cursor: first.cursor }), older, 'an older page stays on its own cut')
    } finally { index.close() }
  }
})

it('rebuilds when a large batch holds a change that can alter other entries', { timeout: 120_000 }, async () => {
  const pick = random(4)
  const start = startingBoard(pick, 80)
  const victim = Object.keys(start.operations)[20]
  const unusual = {
    'a write into another change’s event': draft => { draft.operations[victim].payload.title = 'Altered later' },
    'a deleted operation': draft => { delete draft.operations[victim] },
    'a deleted top-level map': draft => { delete draft.branchBases },
    'an operation written again': draft => { draft.operations[victim] = structuredClone({ ...start.operations[victim] }) },
    'an operation that deletes something else too': (draft, doc) => {
      prepareOperation(doc, { operationId: 'beside', actorId: 'bob', type: 'task.create', payload: { title: 'And a deletion' } },
        { replicaId: 'replica-bob', timestamp: '2026-11-02T00:00:00.000Z' }).change(draft)
      delete draft.operations[victim]
    },
    'a membership record at another key': draft => { draft.membership.misfiled = storageValue({ recordId: 'elsewhere' }) },
    'more membership records than one step writes': draft => { for (let n = 0; n < 65; n++) draft.membership[`many-${n}`] = storageValue({ recordId: `many-${n}` }) },
  }
  for (const [name, vandalise] of Object.entries(unusual)) {
    const indexed = indexedBoard(start)
    const { index } = indexed
    try {
      await indexed.update()
      const floor = index.floor
      const batch = edits(start, 70, pick, { actor: BOBS, actorId: 'bob' }).doc
      indexed.receive(change(batch, draft => vandalise(draft, batch)))
      const rendered = new Set(), writeRow = index.write
      index.write = (...args) => { rendered.add(args[2]); return writeRow.apply(index, args) }
      await updateInSlices(indexed, turn => {
        if (turn > 1) return
        assert.ok(index.valid, 'the rebuild has not started')
        // An edit derived now is stored by a later step of the runtime, which the rebuild must not depend on.
        indexed.receive(edits(indexed.state.doc, 1, pick, { actor: LAPTOP, actorId: 'alice' }).doc, { save: false })
      })
      index.write = writeRow
      assert.notEqual(index.floor, floor, `${name} needs a rebuild`)
      assert.deepEqual([...rendered], [index.floor], 'nothing is rendered before the rebuild')
      await assertRebuildAgrees(indexed, name)

      // A later ordinary batch is incremental again, except over the operation another change wrote into.
      const rebuilt = index.floor
      indexed.receive(edits(indexed.state.doc, 70, pick, { actor: BOBS, actorId: 'bob' }).doc)
      await updateInSlices(indexed)
      assert.equal(index.floor, rebuilt)
      for (const hash of operationsOf(indexed).slice(0, 80)) indexed.verdict(hash, VERDICTS[2])
      await updateInSlices(indexed)
      await assertRebuildAgrees(indexed, `${name}, then ordinary operations and new verdicts`)
    } finally { index.close() }
  }
})

it('rebuilds when a batch would replace too many shown entries in the step that publishes it', async () => {
  const pick = random(6)
  const indexed = indexedBoard(startingBoard(pick, 100), new Map(), { maxReplaced: 30 })
  const { index } = indexed
  try {
    await indexed.update()
    const floor = index.floor, hashes = operationsOf(indexed)
    for (const hash of hashes.slice(0, 30)) indexed.verdict(hash, VERDICTS[2])
    indexed.receive(edits(indexed.state.doc, 20, pick, { actor: BOBS, actorId: 'bob' }).doc)
    assert.equal(await indexed.update(), true)
    assert.equal(index.floor, floor, 'new entries replace nothing')
    await assertRebuildAgrees(indexed, 'at the limit')
    for (const hash of hashes.slice(0, 31)) indexed.verdict(hash, VERDICTS[0])
    assert.equal(await indexed.update(), true)
    assert.notEqual(index.floor, floor)
    await assertRebuildAgrees(indexed, 'past the limit')

    for (const count of [30, 31]) {
      const { floor } = index, records = Array.from({ length: count }, (_, n) => ({ recordId: `${count} records, ${n}` }))
      indexed.receive(writeRecords(indexed.state.doc, records))
      await indexed.update()
      assert.equal(index.floor, floor, 'new records replace nothing')
      indexed.verdict(getHeads(indexed.state.doc)[0], VERDICTS[2])
      await indexed.update()
      assert.equal(index.floor === floor, count === 30, `${count} records shown with another verdict`)
      await assertRebuildAgrees(indexed, `${count} records`)
    }
  } finally { index.close() }
})

it('adds the rows of membership records that a large batch holds, and joins each to its other writers', { timeout: 120_000 }, async () => {
  const pick = random(6), project = testProject({ members: 4 }), [first, second, third, fourth] = project.records
  const indexed = indexedBoard(startingBoard(pick, 80))
  const { index, state, log } = indexed
  try {
    await indexed.update()
    const { floor } = index
    const receive = async (doc, message) => {
      indexed.receive(edits(doc, 30, pick, { actor: BOBS, actorId: 'bob' }).doc)
      while (index.dirty.size) await updateInSlices(indexed)
      await assertRebuildAgrees(indexed, message)
    }
    const write = (records, actor) => writeRecords(state.doc, records, { actor })
    await receive(merge(write([first, second], LAPTOP), write([second, third], BOBS)), 'two changes that share a record')
    const earlier = state.doc
    await receive(write([fourth], DESKTOP), 'one more record')
    // A computer that was away holds the record before the change that wrote it, and writes it back.
    await receive(merge(clone(state.doc), writeRecords(earlier, [fourth], { actor: `${BOB}${'04'.repeat(8)}` })), 'records written back')
    // Another computer's copy of a record arrives during the update that adds it. It is not saved yet, so it waits.
    const [fifth] = testProject({ members: 1 }).records, copy = writeRecords(state.doc, [fifth], { actor: `${BOB}${'05'.repeat(8)}` })
    indexed.receive(writeRecords(edits(state.doc, 90, pick, { actor: BOBS, actorId: 'bob' }).doc, [fifth], { actor: DESKTOP }))
    assert.equal(await updateInSlices(indexed, turn => {
      if (turn > 1) return
      log.save = () => {}
      indexed.receive(merge(clone(state.doc), copy))
      delete log.save
    }), true)
    assert.equal(index.dirty.size, 1)
    await receive(state.doc, 'a copy that arrived during an update')
    // Any member can choose a record's key. SQLite's text functions stop at a NUL.
    const odd = writeRecords(state.doc, [{ recordId: 'x\0y' }, { recordId: 'é\0' }])
    indexed.verdict(getHeads(odd)[0], VERDICTS[0])
    await receive(odd, 'records whose keys contain a NUL')
    indexed.verdict(getHeads(odd)[0], { state: 'signed', machineId: null })
    await receive(state.doc, 'another verdict on them')
    await receive(write([{ recordId: 'x' }, { recordId: 'é' }], BOBS), 'records at the part before the NUL')
    const records = [...log.entries.keys()].filter(hash => index.derivedEntry(hash).kind === 'records')
    for (const verdict of VERDICTS) {
      for (const hash of records) if (pick() < 0.6) indexed.verdict(hash, verdict)
      await indexed.update()
      await assertRebuildAgrees(indexed, `records whose change is ${verdict.state}`)
    }
    assert.equal(index.floor, floor, 'every pass was incremental')

    for (const [name, vandalise] of Object.entries({
      'a record at another key': draft => { draft.membership.misfiled = structuredClone(first) },
      'a record that replaces another': draft => { draft.membership[first.recordId] = structuredClone(second) },
      'a value that is no record': draft => { draft.membership.broken = 7 },
      'more records than one step writes': draft => { for (let n = 0; n < 65; n++) draft.membership[`many-${n}`] = storageValue({ recordId: `many-${n}` }) },
      'a deletion beside a record': draft => { draft.membership.beside = { recordId: 'beside' }; delete draft.membership[third.recordId] },
    })) {
      const before = index.floor
      await receive(change(state.doc, vandalise), name)
      assert.notEqual(index.floor, before, `${name} needs a rebuild`)
      await receive(write([testProject({ members: 1 }).records[0]], LAPTOP), `${name}, then an ordinary record`)
    }
  } finally { index.close() }
})

it('leaves records with many or large other writers to a rebuild, since one step reads all of them', { timeout: 60_000 }, async () => {
  const start = startingBoard(random(7), 80), indexed = indexedBoard(start), { index, state } = indexed
  const writeAs = (n, count, name) => writeRecords(start, Array.from({ length: count }, (_, record) => ({ recordId: `${name}-${record}` })),
    { actor: `${BOB}${(256 + n).toString(16).padStart(16, '0')}` })
  try {
    await indexed.update()
    for (const [name, docs, rebuilds] of [
      ['64 copies of a record', Array.from({ length: 64 }, (_, n) => writeAs(n, 1, 'copied')), false], ['one copy more', [writeAs(64, 1, 'copied')], true],
      ['32 records written twice', [writeAs(65, 32, 'twice'), writeAs(66, 32, 'twice')], false], ['33 records written twice', [writeAs(67, 33, 'more'), writeAs(68, 33, 'more')], true],
      ['a large change', [writeAs(69, 65, 'large')], true], ['a copy of one of its records', [writeAs(70, 1, 'large')], true],
    ]) {
      const { floor } = index
      indexed.receive(docs.reduce((doc, next) => merge(doc, next), clone(state.doc)))
      await indexed.update()
      assert.equal(index.floor !== floor, rebuilds, name)
      await assertRebuildAgrees(indexed, name)
    }
  } finally { index.close() }
})

it('starts a large catch-up again when it is interrupted, without leaving part of it in a later cut', { timeout: 120_000 }, async () => {
  const pick = random(5)
  const indexed = indexedBoard(startingBoard(pick, 160))
  const { index, state } = indexed
  const more = () => indexed.receive(edits(state.doc, 90, pick, { actor: BOBS, actorId: 'bob' }).doc)
  try {
    await indexed.update()
    const floor = index.floor
    const staged = () => Boolean(index.db.prepare('SELECT 1 FROM rows WHERE born > ?').get(index.generation))
    index.schedulePrune = () => {} // Rows of the interrupted update are still there when the next one starts.

    more()
    const writeRow = index.write
    let writes = 0
    index.write = (...args) => { if (++writes > 60) throw new Error('injected write failure'); return writeRow.apply(index, args) }
    await assert.rejects(updateInSlices(indexed), /injected write failure/)
    index.write = writeRow
    assert.ok(staged(), 'the failed update had staged rows')
    assert.equal(await indexed.update(), true)
    assert.equal(index.floor, floor)
    await assertRebuildAgrees(indexed, 'after a failed slice')

    for (const rendering of [false, true]) {
      more()
      const stopped = await updateInSlices(indexed, () => { if (staged() === rendering) index.invalidate() })
      assert.equal(stopped, false, 'new membership evidence stops the update')
      assert.equal(staged(), rendering)
      assert.ok(index.dirty.size > 64, 'its changes still wait')
      assert.equal(await indexed.update(), true)
      await assertRebuildAgrees(indexed, 'after new membership evidence')
    }
  } finally { index.close() }
})

it('publishes one contribution when the same change makes the same record twice', async () => {
  const index = new ActivityIndex(':memory:')
  try {
    const log = new ChangeLog({ store: index })
    const hash = 'a'.repeat(64)
    const record = { key: 'fixture', record: { recordId: 'fixture' } }
    log.add({ v: DERIVATION_VERSION, hash, kind: 'records', time: 1, records: [record, record] })
    assert.equal(await index.update(log, { stateOf: () => ({ state: 'signed' }), recordValid: () => true }, () => null), true)
    const { entries, total } = index.page()
    assert.equal(total, 1)
    assert.deepEqual(entries[0].changes.map(change => change.hash), [hash])
    assert.equal(index.writerEntry(hash).id, entries[0].id)
  } finally { index.close() }
})

it('reclaims a retired row from an earlier runtime without waiting for that runtime’s uptime', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'pardner-activity-retired-'))
  const path = join(directory, ACTIVITY_INDEX_FILE)
  let index = new ActivityIndex(path)
  try {
    const log = new ChangeLog({ store: index })
    log.add({ v: DERIVATION_VERSION, hash: 'a'.repeat(64), kind: 'unrecognised', time: 1 })
    await index.update(log, { stateOf: () => ({ state: 'signed' }) }, () => null)
    const born = index.generation
    index.db.prepare("UPDATE rows SET retired = ?, retired_at = ? WHERE born = ?")
      .run(born, Math.floor(performance.now()) + 60_000, born)
    index.close()
    index = new ActivityIndex(path)
    await eventually(() => !index.db.prepare('SELECT 1 FROM rows WHERE retired IS NOT NULL').get(), 'the retired row still exists')
  } finally {
    index.close()
    await rm(directory, { recursive: true, force: true })
  }
})

it('reopens a verified cut before reclaiming interrupted staging rows', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'pardner-activity-staged-'))
  const path = join(directory, ACTIVITY_INDEX_FILE)
  let index = new ActivityIndex(path)
  try {
    const log = new ChangeLog({ store: index })
    const recipe = { stateOf: () => ({ state: 'signed' }) }
    log.add({ v: DERIVATION_VERSION, hash: 'a'.repeat(64), kind: 'unrecognised', time: 1 })
    await index.update(log, recipe, () => null)
    index.remember('matching evidence')
    const original = index.page()
    // A committed staging slice can outlive the process before it publishes.
    index.db.prepare(`INSERT INTO rows (id, scope, born, sort_id, kind, category, sort_ms, review, waiting, body)
      SELECT id, scope, born + 1, sort_id, kind, category, sort_ms, review, waiting, body FROM rows`).run()
    index.close()
    index = new ActivityIndex(path)
    index.restore('matching evidence')
    same(index.page(), original)
    await eventually(() => !index.db.prepare('SELECT 1 FROM rows WHERE born > ?').get(index.generation), 'staging rows were not reclaimed')
    index.restore('different evidence')
    assert.equal(index.page().refreshing, true, 'a different evidence stamp still needs a rebuild')
  } finally {
    index.close()
    await rm(directory, { recursive: true, force: true })
  }
})

it('uses a sort index for board-wide Activity pages, including filtered and actor pages', async () => {
  const index = new ActivityIndex(':memory:')
  try {
    const log = new ChangeLog({ store: index })
    log.add({ v: DERIVATION_VERSION, hash: 'a'.repeat(64), kind: 'unrecognised', time: 1 })
    await index.update(log, { stateOf: () => ({ state: 'signed' }) }, () => null)
    const prepare = index.db.prepare.bind(index.db)
    const plans = []
    index.db.prepare = sql => {
      if (!sql.startsWith('SELECT body, sort_ms,')) return prepare(sql)
      const stmt = prepare(sql)
      return { all: (...args) => {
        plans.push(prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...args).map(row => row.detail).join(' '))
        return stmt.all(...args)
      } }
    }
    for (const query of [{}, { show: 'changes' }, { show: 'review' }, { actor: 'alice' }]) index.page(query)
    assert.equal(plans.length, 4)
    for (const plan of plans) assert.doesNotMatch(plan, /TEMP B-TREE/)
    assert.match(plans[0], /activity_time/)
    assert.match(plans[3], /activity_actor/)
  } finally { index.close() }
})

it('keeps the general operation reader while an alias remains and recovers after its removal', () => {
  const index = new ActivityIndex(':memory:')
  try {
    const heads = letter => [letter.repeat(64)]
    const doc = from({ operations: { alternate: { operationId: 'recorded', requestId: 'request', type: 'task.link-issue',
      fingerprint: 'fixture', recordIds: ['task'] } } })
    const changes = () => null
    assert.equal(index.updateOperationKeys(doc, heads('a'), changes), false)
    index.db.exec(`CREATE TRIGGER forbid_rewrite BEFORE DELETE ON operation_keys
      BEGIN SELECT RAISE(ABORT, 'unneeded index rewrite'); END`)
    assert.equal(index.updateOperationKeys(doc, heads('b'), changes), false)
    index.db.exec('DROP TRIGGER forbid_rewrite')
    const repaired = change(doc, next => { delete next.operations.alternate })
    assert.equal(index.updateOperationKeys(repaired, heads('c'), changes), true)
    assert.deepEqual(index.issueKeys(), [])
  } finally { index.close() }
})

it('keeps a cursor on its original cut while a member adds and changes the Activity visible at the head', { timeout: 45_000 }, async () => {
  await withHub(async ({ server, replica }) => {
    const writer = await replica(0)
    const created = await execute(writer, 'Page Activity')
    const { taskId } = created.result
    const edit = (operationId, type, payload) => writer.execute({ operationId, type, payload, actorId: 'alice' })
    await edit('link-issue', 'task.link-issue', { taskId, repository: 'example/work', number: 7 })
    for (let i = 0; i < 8; i++) await edit(`history-${i}`, 'comment.add', { taskId, text: `note ${i}` })
    await eventually(() => server.store.getDoc().activity.some(entry => entry.shows?.comment?.text === 'note 7'), 'history did not arrive')
    await ready(server.store)
    const read = async query => {
      const response = await fetch(`http://127.0.0.1:${server.httpPort}/automerge/activity?${new URLSearchParams(query)}`,
        { headers: { Authorization: 'Bearer signed-changes-token' } })
      return { status: response.status, body: await response.json() }
    }
    const query = { subject: taskId, limit: '3', order: 'chronological' }
    const full = compareViews(server.store)
    const expected = full.filter(entry => entry.shows?.recordIds.includes(taskId))
    const first = (await read(query)).body
    same(first.entries, expected.slice(0, 3))

    const receipt = await edit('arriving', 'comment.add', { taskId, text: 'while reading older entries' })
    assert.equal(receipt.savedLocally, true)
    assert.equal((await edit('arriving', 'comment.add', { taskId, text: 'while reading older entries' })).replayed, true)
    await eventually(() => server.store.getDoc().activity.some(entry => entry.key === receipt.operationId), 'new change did not arrive')
    await ready(server.store)
    const backdated = prepareOperation(writer.docHandle.doc(), { operationId: 'backdated', actorId: 'alice', type: 'comment.add',
      payload: { taskId, text: 'An incoming entry that sorts after the cursor' } },
    { replicaId: writer.manifest.replicaId, timestamp: '2000-01-01T00:00:00Z' })
    writer.boardChange(backdated.change)
    await writer.repo.flush([writer.docHandle.documentId])
    await eventually(() => server.store.getDoc().activity.some(entry => entry.key === backdated.event.operationId), 'backdated entry did not arrive')
    await ready(server.store)
    const fresh = (await read(query)).body
    assert.equal(fresh.total, first.total + 2)
    assert.ok(fresh.entries.some(entry => entry.key === receipt.operationId))
    const invalid = await read({ ...query, subject: 'different-task', cursor: first.cursor })
    assert.equal(invalid.status, 409)
    const joined = [...first.entries]
    let cursor = first.cursor
    while (cursor) {
      const { status, body } = await read({ ...query, cursor })
      assert.equal(status, 200)
      assert.equal(body.total, first.total)
      joined.push(...body.entries)
      cursor = body.cursor
    }
    same(joined, expected, 'all original entries appear once, with their original flags and signers')
    const { revisionActivity, ...indexed } = server.store.taskContext(taskId, 'alice', true)
    const { history, ...legacy } = server.store.taskContext(taskId, 'alice', false)
    same(indexed, legacy)
    assert.equal(history.length, fresh.total)
    assert.ok(revisionActivity.some(entry => entry.key === created.operationId))
  })
})

it('keeps a subscribed stale projection off the first acknowledged edit', { timeout: 45_000 }, async () => {
  await withHub(async ({ server }) => {
    const runtime = server.store
    await ready(runtime)
    const ws = new WebSocket(`ws://127.0.0.1:${server.wsPort}/?view=board`, {
      headers: { Authorization: 'Bearer signed-changes-token' },
    })
    try {
      const [initial] = await once(ws, 'message', { signal: AbortSignal.timeout(5000) })
      assert.equal(JSON.parse(initial.toString()).type, 'document-state')
      const observed = []
      ws.on('message', data => { const frame = JSON.parse(data.toString()); if (frame.type === 'document-update') observed.push(frame.doc) })
      const index = runtime.activityIndex
      index.invalidate()
      const update = index.update.bind(index)
      const saves = []
      index.update = (...args) => {
        if (!index.valid) saves.push(runtime.status().savedLocally)
        return update(...args)
      }
      const saveDocument = runtime.repo.saveDocument
      const entered = Promise.withResolvers()
      const release = Promise.withResolvers()
      runtime.repo.saveDocument = async (id, doc) => {
        if (id === runtime.docHandle.documentId) { entered.resolve(); await release.promise }
        return saveDocument(id, doc)
      }
      const edit = execute(runtime, 'Save before projecting to the board')
      try {
        await entered.promise
        const pending = runtime.getDoc({ paged: true })
        assert.ok(Object.values(pending.tasks).some(task => task.title === 'Save before projecting to the board'))
        assert.equal(pending.activityPage.refreshing, true)
        runtime.activityPage()
        assert.deepEqual(saves, [], 'reads leave the previous projection in place while the edit is saving')
      } finally {
        release.resolve()
        runtime.repo.saveDocument = saveDocument
      }
      const receipt = await edit
      assert.equal(receipt.savedLocally, true)
      await eventually(() => observed.some(doc => doc.tasks[receipt.result.taskId]), 'the board subscriber did not see the edit')
      assert.deepEqual(saves, [true], 'the rebuild begins after the board is saved')
    } finally { ws.terminate() }
  })
})

for (const damage of ['missing table', 'missing mapping', 'legacy cache']) it(`rebuilds task activity offline with a ${damage} on reopen`, { timeout: 45000 }, async () => {
  await withHub(async ({ server, project, replica, root }) => {
    const directory = join(root, 'writer')
    const writer = await replica(0, { directory })
    const { result: { taskId } } = await execute(writer, 'Indexed task')
    const other = await execute(writer, 'Unaffected task')
    const query = { part: 'activity', subject: taskId }
    await ready(writer)
    const before = (await writer.partOfDoc(query)).activity
    assert.equal(before.length, 1)
    await writer.close()
    await server.stop()
    const db = new DatabaseSync(join(directory, ACTIVITY_INDEX_FILE))
    try {
      assert.ok(db.prepare('SELECT 1 FROM subjects WHERE subject = ?').get(taskId))
      if (damage === 'missing table') db.exec('DROP TABLE subjects')
      else {
        if (damage === 'legacy cache') db.exec('ALTER TABLE rows DROP COLUMN subject_count')
        assert.equal(db.prepare('DELETE FROM subjects WHERE subject = ?').run(taskId).changes, 1)
        assert.equal(db.prepare('PRAGMA integrity_check').get().integrity_check, 'ok')
      }
    } finally { db.close() }
    const reopened = replicaRuntime(directory, project, 0, { hub: server })
    try {
      await reopened.init()
      await ready(reopened)
      assert.ok((await reopened.partOfDoc({ part: 'activity' })).activity.some(entry => entry.id === before[0].id))
      assert.equal((await reopened.partOfDoc({ ...query, subject: other.result.taskId })).activity.length, 1)
      same((await reopened.partOfDoc(query)).activity, before)
    } finally { await reopened.close() }
  })
})

it('refreshes a verdict when its signature arrives and rebuilds on a recently enrolled machine offline', { timeout: 60_000 }, async () => {
  await withHub(async ({ server, project, replica, bare, root }) => {
    const sender = await bare(0)
    const pending = writeTask(sender, 'A signature is still in transit')
    const tracked = () => server.store.activityPage({ subject: pending.taskId }).entries[0]
    const past = await eventually(tracked, 'the unsigned entry never arrived')
    assert.notEqual(past.changes[0].state, 'signed')
    await eventually(() => tracked()?.changes[0].state === 'unattributed', 'the timer did not publish a verdict without a new write')
    sender.signatures.change(doc => { doc[shardOf(pending.hash)][pending.hash] = signChange(sender.key, project.projectId, pending.hash) })
    await eventually(() => tracked()?.changes[0].state === 'signed', 'the Activity signer did not refresh')

    const directory = join(root, 'recipient')
    const recipient = await replica(1, { directory })
    await ready(recipient)
    const expected = compareViews(recipient)
    assert.ok(expected.some(entry => entry.key === pending.operationId))
    await recipient.close()
    await server.stop()
    for (const file of [ACTIVITY_INDEX_FILE, SIGNATURE_CACHE_FILE]) {
      for (const suffix of ['', '-wal', '-shm']) await rm(join(directory, file + suffix), { force: true })
    }
    const reopened = replicaRuntime(directory, project, 1, { hub: server })
    try {
      await reopened.init()
      assert.equal(reopened.status().hubConnected, false)
      await ready(reopened)
      same(compareViews(reopened), expected)
    } finally { await reopened.close() }
  }, { hubOptions: { attribution: unsignedTiming } })
})

it('keeps known authorship warnings and reads task evidence from the board when its index fails', { timeout: 45_000 }, async () => {
  await withHub(async ({ server }) => {
    const runtime = server.store
    const { result: { taskId } } = await execute(runtime, 'Authorship fixture')
    const edit = (operationId, type, payload) => runtime.execute({ operationId, type, actorId: 'alice', payload: { taskId, ...payload } })
    const { result: { commentId } } = await edit('comment', 'comment.add', { text: 'Original words' })
    await edit('commit', 'task.link-commit', { commit: { hash: 'abc1234', message: 'Evidence' } })
    await edit('issue', 'task.link-issue', { repository: 'example/work', number: 7 })
    runtime.boardChange(doc => { doc.commentBodies[commentId].value = new ImmutableString('Changed outside its operation') })
    await runtime.repo.flush([runtime.docHandle.documentId])
    await ready(runtime)
    const prior = runtime.getDoc({ paged: true }).attribution
    assert.ok(prior.comments[commentId]?.changedBy?.length)

    const save = runtime.repo.saveDocument
    const entered = Promise.withResolvers(), release = Promise.withResolvers()
    runtime.repo.saveDocument = async (id, doc) => {
      if (id === runtime.docHandle.documentId) { entered.resolve(); await release.promise }
      return save(id, doc)
    }
    const receipt = execute(runtime, 'An unrelated edit')
    try {
      await entered.promise
      const pending = runtime.getDoc({ paged: true }).attribution
      assert.equal(pending.summary.activityRefreshing, true)
      assert.deepEqual(pending.comments[commentId], prior.comments[commentId])
    } finally {
      release.resolve()
      runtime.repo.saveDocument = save
    }
    await receipt
    await ready(runtime)
    const index = runtime.activityIndex
    const lookup = index.taskKeys
    index.taskKeys = () => { throw new Error('injected task evidence lookup failure') }
    try {
      const fallback = runtime.taskContext(taskId, 'alice', true)
      assert.equal(fallback.evidence.length, 1)
      assert.equal(fallback.issues.length, 1)
      assert.ok(runtime.activityPage().entries.length, 'the unrelated Activity projection remains available')
    } finally { index.taskKeys = lookup }
    const context = runtime.taskContext(taskId, 'alice', true)
    assert.equal(context.evidence.length, 1)
    assert.equal(context.issues.length, 1)

    const issueKeys = index.issueKeys
    let failedReads = 0
    index.issueKeys = () => { failedReads++; throw new Error('injected board issue lookup failure') }
    try {
      for (let i = 0; i < 2; i++) assert.equal(runtime.getDoc({ paged: true }).tasks[taskId].issues.length, 1)
      assert.equal(failedReads, 2, 'a fallback result does not suppress same-head retries')
    } finally { index.issueKeys = issueKeys }
    assert.equal(runtime.getDoc({ paged: true }).tasks[taskId].issues.length, 1, 'a read at the same heads can recover')

    index.db.prepare("UPDATE metadata SET value = '[' WHERE key = 'operation-heads'").run()
    assert.equal(runtime.taskContext(taskId, 'alice', true).issues.length, 1, 'malformed operation heads rebuild on demand')
    index.db.prepare("INSERT INTO operation_unreadable VALUES ('test', '{}')").run()
    assert.equal(runtime.taskContext(taskId, 'alice', true).evidence.length, 1, 'malformed diagnostics rebuild at the same heads')
  })
})

it('keeps acknowledged links and evidence visible before a later save finishes', async () => {
  await withHub(async ({ server }) => {
    const runtime = server.store
    const { result: { taskId } } = await execute(runtime, 'Acknowledged evidence')
    const edit = (operationId, type, payload) => runtime.execute({ operationId, type, actorId: 'alice', payload: { taskId, ...payload } })
    assert.equal((await edit('issue', 'task.link-issue', { repository: 'example/work', number: 7 })).savedLocally, true)
    assert.equal((await edit('commit', 'task.link-commit', { commit: { hash: 'abc1234', message: 'Evidence' } })).savedLocally, true)
    const entered = Promise.withResolvers(), release = Promise.withResolvers()
    const save = runtime.repo.saveDocument
    runtime.repo.saveDocument = async (id, doc) => {
      if (id === runtime.docHandle.documentId) { entered.resolve(); await release.promise }
      return save(id, doc)
    }
    const later = execute(runtime, 'Later save')
    try {
      await entered.promise
      const { issues, evidence, integrityConflicts } = runtime.taskContext(taskId, 'alice', false)
      const paged = runtime.taskContext(taskId, 'alice', true)
      assert.equal(issues.length, 1)
      assert.equal(evidence.length, 1)
      same({ issues: paged.issues, evidence: paged.evidence, integrityConflicts: paged.integrityConflicts }, { issues, evidence, integrityConflicts })
      same(runtime.getDoc({ paged: true }).tasks[taskId].issues, issues)
    } finally {
      release.resolve()
      runtime.repo.saveDocument = save
      await later
    }
  })
})

it('retains the published cut and warnings when a replacement cut fails to write', async () => {
  await withHub(async ({ server }) => {
    const runtime = server.store
    const { result: { taskId } } = await execute(runtime, 'Keep a published cut')
    const { result: { commentId } } = await runtime.execute({
      operationId: 'original-comment', type: 'comment.add', actorId: 'alice', payload: { taskId, text: 'Initial text' },
    })
    runtime.boardChange(doc => {
      doc.commentBodies[commentId].value = new ImmutableString('Edited without an event')
      delete doc.branchBases
    })
    await runtime.repo.flush([runtime.docHandle.documentId])
    await ready(runtime)
    const before = runtime.getDoc({ paged: true })
    assert.ok(before.attribution.comments[commentId]?.changedBy.length)
    const rootWriters = doc => doc.unreadable.find(item => item.kind === 'root' && item.id === 'branchBases')?.writers
    assert.ok(rootWriters(before)?.length)
    same(rootWriters(before), rootWriters(runtime.getDoc()), 'a missing root includes its writers')

    runtime.indexedAuthorshipMemo = null
    const index = runtime.activityIndex
    const first = runtime.activityPage({ limit: 1 })
    const expected = runtime.activityPage({ limit: 1, cursor: first.cursor })
    const write = index.write
    index.write = () => { throw new Error('injected projection write failure') }
    try {
      index.invalidate()
      runtime.attribution.scheduleActivityUpdate()
      await eventually(() => runtime.attribution.failures.last?.error === 'injected projection write failure', 'replacement did not run')
      const stale = runtime.getDoc({ paged: true })
      assert.equal(stale.attribution.summary.activityRefreshing, true)
      assert.equal(stale.attribution.authorshipStatus, 'stale')
      same(stale.attribution.comments[commentId], before.attribution.comments[commentId], 'the saved warning memo survives without an in-memory copy')
      same(runtime.activityPage({ limit: 1, cursor: first.cursor }), expected, 'the old cursor remains valid')

      index.discardPublished()
      const lostCut = runtime.getDoc({ paged: true })
      assert.equal(lostCut.attribution.authorshipStatus, 'stale')
      same(rootWriters(lostCut), rootWriters(before))
      assert.equal(lostCut.unreadable.find(item => item.id === 'branchBases').authorshipStatus, 'stale')
      assert.equal(lostCut.attribution.summary.review, before.attribution.summary.review)
      assert.equal(lostCut.attribution.summary.waiting, before.attribution.summary.waiting)
      same(lostCut.attribution.comments[commentId], before.attribution.comments[commentId])

      index.db.exec("DELETE FROM memo WHERE key LIKE 'authorship:%'")
      runtime.indexedAuthorshipMemo = null
      const cold = runtime.getDoc({ paged: true })
      assert.equal(cold.attribution.authorshipStatus, 'unknown')
      assert.equal(cold.attribution.summary.review, null)
      assert.equal(cold.attribution.comments, undefined)
      assert.equal(rootWriters(cold), null)
      assert.equal(cold.unreadable.find(item => item.id === 'branchBases').authorshipStatus, 'unknown')
    } finally { index.write = write }
    await ready(runtime)
    const fresh = runtime.getDoc({ paged: true })
    assert.notEqual(fresh.activityPage.version, before.activityPage.version)
    assert.equal(fresh.attribution.authorshipStatus, undefined)
    same(fresh.attribution.comments[commentId], before.attribution.comments[commentId])
  })
})

it('keeps review counts aligned with Activity when the saved authorship check is older', async () => {
  await withHub(async ({ server }) => {
    const runtime = server.store
    const { result: { taskId } } = await execute(runtime, 'Check without a browser open')
    const { result: { commentId } } = await runtime.execute({
      operationId: 'comment-to-check', type: 'comment.add', actorId: 'alice', payload: { taskId, text: 'Initial comment' },
    })
    await ready(runtime)
    const before = runtime.getDoc({ paged: true })

    runtime.boardChange(doc => {
      doc.commentBodies[commentId].value = new ImmutableString('Changed outside the recorded operation')
    })
    const [editHash] = getHeads(runtime.docHandle.doc())
    await runtime.repo.flush([runtime.docHandle.documentId])
    await ready(runtime)
    const reviewPage = runtime.activityPage({ show: 'review' })
    assert.equal(reviewPage.total, before.attribution.summary.review + 1)
    assert.ok(runtime.getDoc().attribution.comments[commentId].changedBy.some(writer => writer.change === editHash))

    runtime.indexedAuthorshipMemo = null
    runtime.activityIndex.invalidate()
    const stale = runtime.getDoc({ paged: true })
    assert.equal(stale.attribution.authorshipStatus, 'earlier')
    assert.equal(stale.attribution.summary.review, reviewPage.total)
    assert.equal(stale.attribution.summary.reviewFromEarlierCheck, undefined)
    same(stale.attribution.comments[commentId], before.attribution.comments[commentId])

    runtime.activityIndex.discardPublished()
    const lostCut = runtime.getDoc({ paged: true })
    assert.equal(lostCut.attribution.summary.review, before.attribution.summary.review)
    assert.equal(lostCut.attribution.summary.reviewFromEarlierCheck, true)
  })
})

it('checks incomplete authorship memos again and drops a cut damaged during the check', async () => {
  await withHub(async ({ server }) => {
    const runtime = server.store
    const { result: { taskId } } = await execute(runtime, 'Recheck an incomplete memo')
    const { result: { commentId } } = await runtime.execute({
      operationId: 'comment-in-memo', type: 'comment.add', actorId: 'alice', payload: { taskId, text: 'Initial comment' },
    })
    runtime.boardChange(doc => { doc.commentBodies[commentId].value = new ImmutableString('Changed outside Activity') })
    await runtime.repo.flush([runtime.docHandle.documentId])
    await ready(runtime)
    const index = runtime.activityIndex
    const memoKey = `authorship:${runtime.manifest.workspaceId}:${runtime.machineKey.machineId}`
    const evidence = runtime.attribution.activityEvidence()
    index.rememberMemo(memoKey, evidence, {})
    const rechecked = runtime.getDoc({ paged: true })
    assert.equal(rechecked.attribution.authorshipStatus, undefined)
    assert.ok(rechecked.attribution.comments[commentId]?.changedBy.length)

    index.rememberMemo(memoKey, evidence, {
      counts: { review: 0, waiting: 0 },
      writers: { comments: { [commentId]: { changedBy: ['invalid'] } }, deletions: {}, registers: {} },
      roots: {},
    })
    runtime.indexedAuthorshipMemo = null
    const writerEntry = index.writerEntry
    index.writerEntry = () => { throw new Error('damaged writer entry') }
    try {
      const board = runtime.getDoc({ paged: true })
      assert.equal(board.attribution.authorshipStatus, 'unknown')
      assert.equal(board.attribution.summary.review, null)
      assert.equal(board.activityPage.refreshing, true)
      assert.equal(board.activityPage.total, 0)
      assert.notEqual(board.activityPage.version, rechecked.activityPage.version)
      assert.deepEqual(board.activity, [])
    } finally { index.writerEntry = writerEntry }
  })
})

it('admits an edit in the middle of an Activity rebuild and preserves the older cursor', { timeout: 45_000 }, async () => {
  await withHub(async ({ server }) => {
    const runtime = server.store
    for (let i = 0; i < 12; i++) await execute(runtime, `Before rebuild ${i}`)
    await ready(runtime)
    const first = runtime.activityPage({ limit: 2 })
    const older = runtime.activityPage({ limit: 2, cursor: first.cursor })
    const index = runtime.activityIndex
    const saved = Promise.withResolvers()
    const release = Promise.withResolvers()
    const save = runtime.repo.saveDocument
    const write = index.write
    let edit
    runtime.repo.saveDocument = async (id, doc) => {
      if (edit && id === runtime.docHandle.documentId) { saved.resolve(); await release.promise }
      return save(id, doc)
    }
    index.write = (...args) => {
      edit ??= execute(runtime, 'Arrived during the rebuild')
      return write.call(index, ...args)
    }
    index.invalidate()
    runtime.attribution.schedule()
    try {
      await saved.promise
      assert.ok(index.updating, 'the edit reached storage while the rebuild was still staging rows')
      same(runtime.activityPage({ limit: 2, cursor: first.cursor }), older)
    } finally {
      index.write = write
      runtime.repo.saveDocument = save
      release.resolve()
    }
    assert.equal((await edit).savedLocally, true)
    await ready(runtime)
    assert.equal(runtime.activityPage().total, first.total + 1)
    same(runtime.activityPage({ limit: 2, cursor: first.cursor }), older)
  })
})

it('rebuilds from signed files offline when the index is absent or belongs to a different cut', async () => {
  const root = await mkdtemp(join(tmpdir(), 'pardner-activity-index-'))
  const directory = join(root, 'replica')
  const project = testProject({ members: 0 })
  const options = { project, actors: [{ id: 'fixture', handle: 'fixture', kind: 'human' }] }
  let runtime = hubRuntime(directory, options)
  try {
    await runtime.init()
    const first = await runtime.execute({ operationId: 'first', type: 'task.create', actorId: 'fixture', payload: { title: 'First' } })
    await ready(runtime)
    compareViews(runtime)
    await runtime.close()
    await cp(join(directory, ACTIVITY_INDEX_FILE), join(root, 'stale.sqlite'))

    runtime = hubRuntime(directory, options)
    await runtime.init()
    assert.equal(runtime.activityIndex.valid, true, 'a matching checkpoint was restored')
    const request = { operationId: 'second', type: 'task.create', actorId: 'fixture', payload: { title: 'Second' } }
    const second = await runtime.execute(request)
    assert.equal(second.savedLocally, true)
    assert.equal((await runtime.execute(request)).replayed, true)
    await ready(runtime)
    const expected = compareViews(runtime)
    await runtime.close()

    for (const file of [ACTIVITY_INDEX_FILE, SIGNATURE_CACHE_FILE]) {
      for (const suffix of ['', '-wal', '-shm']) await rm(join(directory, file + suffix), { force: true })
    }
    await cp(join(root, 'stale.sqlite'), join(directory, ACTIVITY_INDEX_FILE))
    for (const mode of ['stale', 'missing', 'damaged metadata', 'damaged body', 'missing row', 'invalid projection', 'unreadable file']) {
      if (mode === 'missing') await rm(join(directory, ACTIVITY_INDEX_FILE))
      if (mode === 'unreadable file') await writeFile(join(directory, ACTIVITY_INDEX_FILE), 'not a database')
      if (mode.startsWith('damaged')) {
        const db = new DatabaseSync(join(directory, ACTIVITY_INDEX_FILE))
        if (mode === 'damaged metadata') db.prepare('UPDATE derivations SET roots = ? WHERE hash = ?').run('{broken', second.heads[0])
        else db.prepare('UPDATE derivations SET body = ? WHERE hash = ?').run(Buffer.from('broken'), second.heads[0])
        db.close()
      }
      if (mode === 'missing row') {
        const db = new DatabaseSync(join(directory, ACTIVITY_INDEX_FILE))
        db.prepare('DELETE FROM rows WHERE id = ?').run(second.heads[0])
        db.close()
      }
      if (mode === 'invalid projection') {
        const db = new DatabaseSync(join(directory, ACTIVITY_INDEX_FILE))
        db.prepare("UPDATE metadata SET value = '[' WHERE key = 'projection'").run()
        db.close()
      }
      runtime = hubRuntime(directory, options)
      await runtime.init()
      if (mode === 'damaged body') {
        const firstPage = runtime.activityPage()
        assert.equal(firstPage.refreshing, true, 'the damaged row is contained and repaired on demand')
      } else assert.equal(runtime.activityIndex.valid, false, `${mode} cache needs validation`)
      assert.deepEqual(getHeads(runtime.docHandle.doc()), second.heads, 'acknowledged edit survived')
      await ready(runtime)
      const rebuilt = compareViews(runtime)
      same(rebuilt, expected, 'rebuild from the two replicated documents and membership evidence')
      assert.ok(rebuilt.some(entry => entry.key === first.operationId))
      if (mode === 'invalid projection') assert.notEqual(runtime.activityIndex.db.location(), null, 'the repaired checkpoint is stored on disk')
      if (mode === 'unreadable file') assert.ok((await readdir(directory)).some(file => file.startsWith(`${ACTIVITY_INDEX_FILE}.damaged-`)))
      await runtime.close()
    }
  } finally {
    await runtime.close()
    await rm(root, { recursive: true, force: true })
  }
})

it('reads the Activity of the operations that wrote a vein’s and a goal’s fields on the board view', async () => {
  await withHub(async ({ server }) => {
    const runtime = server.store
    const write = (operationId, type, payload) => runtime.execute({ operationId, type, actorId: 'alice', payload })
    const { result: { veinId, goalId } } = await write('vein', 'vein.create', { title: 'Edge caching', goal: { title: 'p95 under 200ms' } })
    const outcomes = {}
    for (const [kind, id] of [['vein', veinId], ['goal', goalId]]) {
      const { revisions } = runtime.recordContext(kind, id, false)
      const receipt = await write(`${kind}-outcome`, `${kind}.update`, { [`${kind}Id`]: id, updates: { outcome: 'dead-end' }, expectedRevisions: { outcome: revisions.outcome } })
      outcomes[kind] = receipt.operationId
    }
    await ready(runtime)
    for (const [kind, id] of [['vein', veinId], ['goal', goalId]]) {
      const legacy = runtime.recordContext(kind, id, false)
      const { revisionActivity, ...paged } = runtime.recordContext(kind, id, true)
      same(paged, legacy, `${kind}: the board view adds only revisionActivity`)
      assert.equal(legacy.revisionActivity, undefined)
      assert.deepEqual(legacy.revisions.outcome, [outcomes[kind]])
      assert.ok(revisionActivity.some(entry => entry.key === outcomes[kind] && entry.shows.actorId === 'alice'), `${kind}: the outcome's writer is listed`)
    }
  })
})

it('invalid membership records stay visible without a performer, including after a legacy index is reopened', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'pardner-record-actor-'))
  const path = join(directory, ACTIVITY_INDEX_FILE)
  let index = new ActivityIndex(path)
  try {
    const build = async () => {
      const log = new ChangeLog({ store: index })
      log.add({ v: DERIVATION_VERSION, hash: 'a'.repeat(64), kind: 'records', time: 1,
        records: ['valid', 'invalid'].map(key => ({ key, record: { recordId: key, kind: 'profile', signer: 'alice' } })) })
      await index.update(log, { stateOf: () => ({ state: 'signed', machineId: 'bob' }),
        recordValid: record => record.recordId === 'valid' }, entry => entry.record.signer)
    }
    await build()
    assert.deepEqual(index.page({ actor: 'alice' }).entries.map(entry => entry.key), ['valid'])
    assert.equal(index.page({ show: 'review' }).total, 1)
    assert.equal(index.page({ actor: 'bob' }).total, 0)
    // Version 3 filed both records under the named machine's owner.
    index.db.exec("UPDATE rows SET actor = 'alice'")
    index.setMeta.run('evidence', `3:${DERIVATION_VERSION}:fixture`)
    index.close()
    index = new ActivityIndex(path)
    index.restore('fixture')
    assert.equal(index.published, false)
    await build()
    assert.equal(index.page({ actor: 'alice', show: 'review' }).total, 0)
    assert.equal(index.page({ show: 'review' }).entries[0].key, 'invalid')
  } finally {
    index.close()
    await rm(directory, { recursive: true, force: true })
  }
})
