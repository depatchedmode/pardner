import { test } from 'node:test'
import assert from 'node:assert/strict'
import * as A from '@automerge/automerge'
import { LinearBoardCursor } from '../lib/board-history.js'
import { ChangeLog, MAX_CHANGE_BYTES, MAX_CHANGE_OPS, MAX_DEPTH, deriveAll } from '../lib/change-log.js'
import { activityView } from '../lib/activity.js'
import { OPERATION_TYPES, prepareOperation } from '../lib/workspace-commands.js'
import { OperationError, canonical, commentView, issueLinkIndex, linkAlternatives, plain, recordState, taskState } from '../lib/workspace-schema.js'
import { storageValue } from '../lib/workspace-values.js'
import { ChangeEncoder } from '../support/change-encoder.js'
import { ALICE, BOB, MACHINES, OWNER, actorsOf, board, everyOperation, run, signedByActor, writeRecords } from '../support/activity-fixture.js'

// The per-change derivation (lib/change-log.js) and its view (lib/activity.js), as pure functions of the board's
// changes and each change's verdict.

const bob = n => `${BOB}${String(n).padStart(2, '0').repeat(8)}`
const view = (doc, recordValid = () => true) => activityView({ entries: deriveAll(doc).values(), stateOf: signedByActor(doc), actorsOf, recordValid,
  changeOfObject: objId => A.getChangesMetaSince(doc, []).find(meta => meta.actor === objId.split('@')[1] && Number(objId.split('@')[0]) >= meta.startOp && Number(objId.split('@')[0]) <= meta.maxOp)?.hash ?? null })
const operations = shown => shown.filter(entry => entry.kind === 'operation')

test('every ordinary operation type and every record flow is one entry per change, exactly as the change wrote it, with nothing flagged', () => {
  const { project, doc: start } = board({ actors: OWNER })
  const { doc: operated, written } = everyOperation(start)
  assert.deepEqual([...new Set(written.map(item => item.event.type))].sort(), [...OPERATION_TYPES].sort(), 'the fixture runs every operation type')
  // Records as the gate writes them, then a write-back after a member replaced the membership map.
  let doc = writeRecords(operated, project.records)
  doc = A.change(A.clone(doc, { actor: `${BOB}${'09'.repeat(8)}` }), draft => { draft.membership = {} })
  doc = writeRecords(doc, project.all, { remake: true })
  const entries = deriveAll(doc)
  assert.equal(entries.size, A.getChangesMetaSince(doc, []).length, 'every change has an entry')
  for (const { hash, event } of written) {
    const entry = entries.get(hash)
    assert.equal(entry.kind, 'operation', `${event.type} is an operation`)
    assert.equal(entry.key, event.operationId)
    assert.equal(canonical(entry.event), canonical(event), `${event.type} is shown as written`)
    assert.equal(entry.unusual, undefined, `${event.type} wrote nothing unusual`)
    assert.equal(entry.mismatch, undefined, `${event.type} wrote exactly what its event implies: ${JSON.stringify(entry.mismatch)}`)
  }
  const [creation] = A.getChangesMetaSince(doc, [])
  assert.equal(entries.get(creation.hash).kind, 'creation')
  assert.deepEqual(entries.get(creation.hash).records.map(({ record }) => record.recordId), [project.genesis.recordId])
  const valid = record => project.all.some(known => canonical(known) === canonical(record))
  const shown = view(doc, valid)
  const vandal = shown.find(entry => entry.kind === 'unrecognised')
  assert.ok(vandal, 'the change that emptied the membership map is listed')
  assert.deepEqual(shown.filter(entry => entry.review).map(entry => entry.id), [vandal.id], 'only that change needs review')
  // Every record is one entry, each listing every change that wrote it.
  const records = shown.filter(entry => entry.kind === 'record')
  assert.deepEqual(records.map(entry => entry.record.recordId).sort(), project.all.map(record => record.recordId).sort())
  assert.ok(records.filter(entry => entry.record.kind !== 'project.genesis').every(entry => entry.changes.length === 2), 'written by the gate, then written back')
})

test('a copy of another person’s event under an earlier key, with different text, is that change’s own entry', () => {
  let { doc } = board()
  const { doc: withTask, event: created } = run(doc, { type: 'task.create', payload: { title: 'Shared' } })
  const comment = run(withTask, { type: 'comment.add', payload: { taskId: created.result.taskId, text: 'Alice’s own words' } })
  const copy = { ...comment.event, payload: { ...comment.event.payload, text: 'Words Alice never wrote' } }
  doc = A.change(A.clone(comment.doc, { actor: bob(1) }), draft => { draft.operations['op-0000'] = storageValue(copy) })
  const forged = A.getHeads(doc)[0]
  const entries = deriveAll(doc)
  assert.equal(entries.get(comment.hash).event.payload.text, 'Alice’s own words')
  assert.deepEqual([entries.get(forged).key, entries.get(forged).event.payload.text], ['op-0000', 'Words Alice never wrote'])
  const shown = operations(view(doc))
  const alices = shown.find(entry => entry.changes.some(change => change.hash === comment.hash))
  assert.equal(alices.event.payload.text, 'Alice’s own words')
  assert.deepEqual(alices.changes.map(change => change.hash), [comment.hash])
  assert.equal(alices.review, false)
  const bobs = shown.find(entry => entry.changes.some(change => change.hash === forged))
  assert.deepEqual(bobs.changes.map(change => [change.hash, change.machineId]), [[forged, MACHINES[BOB]]])
  // It wrote the event and none of the writes the event implies: its entry does not match what it did.
  assert.deepEqual(Object.keys(bobs.flags).sort(), ['actorMismatch', 'idMismatch', 'keyMismatch', 'mismatch'])
  assert.equal(bobs.review, true)
})

test('each of many concurrent values at one key is its own entry with its own change; none is dropped and none is listed under another', () => {
  const { doc: start } = board()
  const created = run(start, { type: 'task.create', payload: { title: 'Contended' } })
  const forks = Array.from({ length: 12 }, (_, index) => A.change(A.clone(created.doc, { actor: bob(index) }), draft => {
    draft.operations[created.event.operationId] = storageValue({ ...created.event, payload: { title: `Value ${index}` } })
  }))
  let doc = created.doc
  for (const fork of forks) doc = A.merge(doc, fork)
  const hashes = forks.map(fork => A.getHeads(fork)[0])
  const shown = operations(view(doc))
  for (const [index, hash] of hashes.entries()) {
    const holding = shown.filter(entry => entry.changes.some(change => change.hash === hash))
    assert.equal(holding.length, 1)
    assert.deepEqual(holding[0].changes.map(change => change.hash), [hash])
    assert.equal(holding[0].event.payload.title, `Value ${index}`)
    assert.equal(holding[0].flags.sameKey.length, 12, 'flagged with every other change that wrote the key')
  }
  const original = shown.find(entry => entry.changes.some(change => change.hash === created.hash))
  assert.equal(original.event.payload.title, 'Contended', 'the first value is still shown, under its own change')
})

test('what later changes do to the board never changes an entry: its time, text and IDs are the ones its change wrote', () => {
  const { doc: start } = board()
  const task = run(start, { type: 'task.create', payload: { title: 'Original title' } })
  const comment = run(task.doc, { type: 'comment.add', payload: { taskId: task.event.result.taskId, text: 'What Alice wrote' } }, { timestamp: '2026-11-01T09:30:00.000Z' })
  const before = canonical(deriveAll(comment.doc).get(comment.hash))
  // Another member renames the task, renames Alice, rewrites the comment's body and marks it deleted.
  const commentId = comment.event.result.commentId
  const doc = A.change(A.clone(comment.doc, { actor: bob(2) }), draft => {
    draft.threadFields[`${task.event.result.taskId}:title`] = storageValue({ value: 'Renamed later', operationId: 'op-other', actorId: 'bob', replicaId: 'r', timestamp: '2027-01-01T00:00:00.000Z' })
    draft.actors.alice = storageValue({ id: 'alice', handle: 'alice', kind: 'human', displayName: 'Someone else' })
    draft.commentBodies[commentId] = storageValue({ value: 'Words put in Alice’s mouth', operationId: comment.event.operationId, actorId: 'alice', replicaId: 'r', timestamp: '2026-11-01T09:30:00.000Z', mentionedActorIds: [] })
    draft.deletedComments[commentId] = true
  })
  assert.equal(canonical(deriveAll(doc).get(comment.hash)), before, 'the entry is derived from its change alone')
  const shown = view(doc).find(entry => entry.id === comment.hash)
  assert.equal(shown.timestamp, '2026-11-01T09:30:00.000Z', 'the time shown is the signed one')
  assert.equal(shown.event.payload.text, 'What Alice wrote')
  assert.equal(view(doc).find(entry => entry.changes[0].hash === A.getHeads(doc)[0]).kind, 'unrecognised', 'the change that wrote no event is listed on its own')
})

test('a member’s change that wrote nothing is not listed, and one by anyone else is', () => {
  const { doc: start } = board(), before = view(start).length
  const merged = A.emptyChange(A.clone(start, { actor: bob(2) })), [hash] = A.getHeads(merged)
  assert.equal(view(merged).length, before)
  const stateOf = () => ({ state: 'unattributed', reason: 'unknown-signer' })
  const listed = activityView({ entries: deriveAll(merged).values(), stateOf }).find(entry => entry.id === hash)
  assert.deepEqual([listed?.wrote.empty, listed?.review], [true, true])
})

test('an edit inside an entry another change made, a deletion and a re-creation are each the editing change’s own entry, and the original stays', () => {
  const { doc: start } = board()
  const created = run(start, { type: 'task.create', payload: { title: 'Signed by Alice' } })
  const edited = A.change(A.clone(created.doc, { actor: bob(3) }), draft => { draft.operations[created.event.operationId].payload.title = new A.ImmutableString('Edited inside') })
  const deleted = A.change(A.clone(edited, { actor: bob(3) }), draft => { delete draft.operations[created.event.operationId] })
  const recreated = A.change(A.clone(deleted, { actor: bob(3) }), draft => { draft.operations[created.event.operationId] = storageValue({ ...created.event, payload: { title: 'Made again' } }) })
  const [editHash, deleteHash, recreateHash] = [edited, deleted, recreated].map(doc => A.getHeads(doc)[0])
  const shown = view(recreated)
  const original = shown.find(entry => entry.id === created.hash)
  assert.equal(original.event.payload.title, 'Signed by Alice')
  assert.deepEqual(original.flags.sameKey, [recreateHash])
  const edit = shown.find(entry => entry.id === editHash)
  assert.equal(edit.kind, 'unrecognised')
  assert.deepEqual(edit.altered, [created.hash], 'it names the change whose content it altered')
  assert.equal(shown.find(entry => entry.id === deleteHash).kind, 'unrecognised')
  const again = shown.find(entry => entry.id === recreateHash)
  assert.equal(again.event.payload.title, 'Made again')
  assert.ok(again.flags.sameKey && again.flags.idMismatch && again.flags.actorMismatch)
  assert.ok(shown.filter(entry => entry.review).length >= 3)
})

test('one operation retried on two replicas is one entry listing both changes, each with its own replica, time and signer; different content is not merged', () => {
  const { doc: start } = board()
  // A goal's event holds nothing that depends on when or where it was made, apart from its replica and timestamp. (A
  // task.create retried later computes another order, so it is another value, shown as its own entry.)
  const request = { type: 'goal.create', operationId: 'shared-retry', payload: { title: 'Retried' } }
  const left = run(start, request, { replicaId: 'replica-left', timestamp: '2026-11-01T10:00:00.000Z' })
  const right = run(start, request, { actor: `${ALICE}${'03'.repeat(8)}`, replicaId: 'replica-right', timestamp: '2026-11-01T10:00:05.000Z' })
  const doc = A.merge(A.clone(left.doc), right.doc)
  const shown = operations(view(doc)).filter(entry => entry.key === left.event.operationId)
  assert.equal(shown.length, 1)
  assert.deepEqual(shown[0].changes.map(change => [change.hash, change.replicaId, change.timestamp]),
    [[left.hash, 'replica-left', '2026-11-01T10:00:00.000Z'], [right.hash, 'replica-right', '2026-11-01T10:00:05.000Z']])
  assert.equal(shown[0].review, false)
  // Another member's copy, equal apart from its time, is not a retry of Alice's operation: it is its own entry.
  const copy = A.change(A.clone(doc, { actor: bob(7) }), draft => { draft.operations[left.event.operationId] = storageValue({ ...left.event, timestamp: '2020-01-01T00:00:00.000Z' }) })
  const withCopy = operations(view(copy)).filter(entry => entry.key === left.event.operationId)
  assert.equal(withCopy.length, 2)
  const copied = withCopy.find(entry => entry.changes.some(change => change.machineId === MACHINES[BOB]))
  assert.deepEqual([copied.changes.length, Boolean(copied.flags.actorMismatch), copied.review], [1, true, true])
  assert.ok(withCopy.every(entry => entry.flags.sameKey?.length), 'and both are flagged: two changes wrote the key')
  // A third replica that observed another state wrote other `changes`: its own entry, and every entry is flagged.
  const other = A.change(A.clone(start, { actor: bob(4) }), draft => { draft.operations[left.event.operationId] = storageValue({ ...left.event, changes: [], replicaId: 'replica-bob' }) })
  const all = operations(view(A.merge(A.clone(doc), other))).filter(entry => entry.key === left.event.operationId)
  assert.equal(all.length, 2)
  assert.ok(all.every(entry => entry.flags.sameKey?.length))
})

test('a change too large to read is listed for review without being decoded', () => {
  const { doc: start } = board()
  const big = A.change(A.clone(start, { actor: bob(5) }), draft => { draft.name = new A.ImmutableString('x'); for (let index = 0; index <= MAX_CHANGE_OPS; index++) draft.threadFields[`k${index}`] = index })
  const [hash] = A.getHeads(big)
  const log = new ChangeLog({ board: { doc: () => big } })
  log.note(A.getChangesMetaSince(big, []))
  while (!log.complete) log.slice()
  const entry = log.entries.get(hash)
  assert.deepEqual([entry.kind, entry.oversized, entry.ops], ['unrecognised', true, MAX_CHANGE_OPS + 2])
  assert.equal(entry.wrote, undefined, 'nothing it wrote was read')
  assert.equal(activityView({ entries: log.entries.values(), stateOf: signedByActor(big) }).find(item => item.id === hash).review, true)
})

test('a change whose keys or names hold too much is listed without them, whatever its values hold', () => {
  const { doc: start } = board(), long = 'k'.repeat(MAX_CHANGE_BYTES + 1)
  const keyed = A.change(A.clone(start), draft => { draft.threadFields[long] = 1 })
  const described = A.change(A.clone(start), { message: long }, draft => { draft.threadFields.k = 1 })
  // A change names each value it replaces by that value's actor.
  const named = A.change(A.clone(start, { actor: 'ab'.repeat(100_000) }), draft => { for (let index = 0; index < 100; index++) draft.threadFields[`k${index}`] = 0 })
  const replaces = A.change(A.clone(named, { actor: bob(7) }), draft => { for (let index = 0; index < 100; index++) draft.threadFields[`k${index}`] = 1 })
  for (const doc of [keyed, described, replaces]) {
    const entry = deriveAll(doc).get(A.getHeads(doc)[0])
    assert.deepEqual([entry.kind, entry.oversized], ['unrecognised', true])
    assert.ok(JSON.stringify(entry).length < 1000)
  }
})

test('an event is read from its change exactly as Automerge reads the object as of that change; text inside it is not plain data', () => {
  const { doc: start } = board()
  const created = run(start, { type: 'task.create', payload: { title: 'Lists and text', tags: ['a', 'b', 'c'] } })
  // A change that builds an event with nested lists, edits and deletions inside its own objects.
  const shaped = A.change(A.clone(created.doc, { actor: bob(6) }), draft => {
    draft.operations['op-shaped'] = storageValue({ ...created.event, payload: { title: 'Shaped', list: [1, 2, 3, { deep: [true, null] }] } })
    const payload = draft.operations['op-shaped'].payload
    payload.list.splice(1, 1)
    payload.list.insertAt(0, new A.ImmutableString('zero'))
    payload.list[3].deep.push(new A.ImmutableString('more'))
    delete payload.title
    payload.title = new A.ImmutableString('Shaped again')
  })
  const [hash] = A.getHeads(shaped)
  const entry = deriveAll(shaped).get(hash)
  const objId = A.getObjectId(shaped.operations['op-shaped'])
  assert.equal(canonical(entry.event), canonical(plain(A.getBackend(shaped).materialize(objId, [hash]))))
  const texted = A.change(A.clone(shaped, { actor: bob(6) }), draft => { draft.operations['op-text'] = { ...plain(draft.operations['op-shaped']), payload: { title: 'collaborative text' } } })
  assert.equal(deriveAll(texted).get(A.getHeads(texted)[0]).kind, 'unrecognised', 'text is an Automerge type, not a plain string')
})

test('derivation is resumable: entries are stored by change hash, and a log loaded from them derives only new changes', () => {
  const { doc } = everyOperation()
  const rows = new Map()
  const store = { derivedEntries: wanted => [...rows].filter(([hash]) => wanted.has(hash)), addDerived: added => { for (const [hash, entry] of added) rows.set(hash, structuredClone(entry)) } }
  const metas = A.getChangesMetaSince(doc, [])
  const first = new ChangeLog({ board: { doc: () => doc }, store, opsPerSlice: 40 })
  first.load(metas)
  let slices = 0
  while (!first.complete) { first.slice(); first.save(); slices++ }
  assert.ok(slices > 1, 'the work was split into slices by operations')
  const more = run(doc, { type: 'goal.create', payload: { title: 'After reopening' } })
  const reopened = new ChangeLog({ board: { doc: () => more.doc }, store })
  reopened.load(A.getChangesMetaSince(more.doc, []))
  assert.equal(reopened.remaining, 1, 'only the new change is left to derive')
  reopened.slice()
  assert.equal(canonical([...reopened.entries.values()].filter(entry => entry.hash !== more.hash)), canonical([...first.entries.values()]))
  assert.equal(reopened.entries.get(more.hash).event.payload.title, 'After reopening')
})

test('a second change with no dependencies is never hidden: with no record it is unrecognised, and a copied genesis flags both creations', () => {
  const { project, doc: start } = board()
  // A change on a history of its own, writing a top-level key and no record.
  const stray = A.change(A.init({ actor: bob(8) }), draft => { draft.name = new A.ImmutableString('Another board') })
  const merged = A.merge(A.clone(start), stray)
  const [strayHash] = A.getHeads(stray)
  const shown = view(merged)
  assert.equal(shown.find(entry => entry.id === strayHash)?.kind, 'unrecognised', 'it is shown, for review')
  // A second creation that copies the genesis record: the record is one entry listing both, and both are flagged.
  const twin = A.change(A.init({ actor: bob(9) }), draft => { draft.membership = { [project.genesis.recordId]: storageValue(project.genesis) } })
  const both = A.merge(A.clone(start), twin)
  const genesis = view(both, () => true).find(entry => entry.kind === 'record' && entry.key === project.genesis.recordId)
  assert.equal(genesis.changes.length, 2)
  assert.equal(genesis.flags.alsoCreated.length, 2)
  assert.equal(genesis.review, true)
})

test('a records change that also writes anything else is flagged', () => {
  const { project, doc: start } = board()
  const doc = A.change(A.clone(start, { actor: bob(10) }), draft => {
    draft.membership[project.records[0].recordId] = storageValue(project.records[0])
    draft.threadFields['task-x:title'] = storageValue({ value: 'Beside a record', operationId: 'op-x', actorId: 'alice', replicaId: 'r', timestamp: '2026-01-01T00:00:00.000Z' })
  })
  const record = view(doc, () => true).find(entry => entry.kind === 'record' && entry.key === project.records[0].recordId)
  assert.equal(record.flags.alsoWrote, true)
  assert.equal(record.review, true)
})

test('a slice reads at most its operation budget, or one change alone when that change has more, and starts no change once its time is used', () => {
  let { doc } = board()
  // Changes of known sizes: each writes `size` keys of one map, one operation each.
  const sizes = [3, 4, 5, 30, 2, 9, 1]
  for (const [index, size] of sizes.entries()) {
    doc = A.change(A.clone(doc, { actor: `${BOB}${String(index + 10).repeat(8)}` }), draft => { for (let key = 0; key < size; key++) draft.readReceipts[`r-${index}-${key}`] = true })
  }
  const metas = A.getChangesMetaSince(doc, [])
  const opsOf = new Map(metas.map(meta => [meta.hash, meta.maxOp - meta.startOp + 1]))
  const budget = 10
  const log = new ChangeLog({ board: { doc: () => doc }, opsPerSlice: budget, msPerSlice: Infinity })
  log.note(metas)
  const slices = []
  while (!log.complete) {
    const before = new Set(log.entries.keys())
    log.slice()
    slices.push([...log.entries.keys()].filter(hash => !before.has(hash)).map(hash => opsOf.get(hash)))
  }
  for (const slice of slices) {
    const used = slice.reduce((sum, ops) => sum + ops, 0)
    assert.ok(used <= budget || slice.length === 1, `a slice read ${used} operations in ${slice.length} changes: ${JSON.stringify(slices)}`)
  }
  // Time: once the slice's time is used, no further change is started (the first always is).
  let clock = 0
  const timed = new ChangeLog({ board: { doc: () => doc }, opsPerSlice: Infinity, msPerSlice: 5, now: () => clock })
  timed.note(metas)
  const derive = timed.add.bind(timed)
  timed.add = entry => { derive(entry); clock += 10 }
  assert.equal(timed.slice(), 1, 'a change was started after the slice’s time was used')
})

function assertEquivalentToReference(doc, label) {
  const fast = deriveAll(doc, { fast: true })
  const ref = deriveAll(doc, { fast: false })
  assert.equal(fast.size, ref.size, `${label}: entry count mismatch`)
  for (const [hash, expected] of ref) {
    const actual = fast.get(hash)
    assert.ok(actual, `${label}: missing entry for ${hash}`)
    assert.equal(canonical(actual), canonical(expected), `${label}: canonical diff at change ${hash} (${expected.kind} ${expected.event?.type ?? ''})`)
  }
  return fast
}

test('fast derivation matches uncached WASM reference with zero canonical diffs across every operation type and uses zero historical WASM reads on linear history', () => {
  const { project, doc: start } = board({ actors: OWNER })
  const { doc: operated } = everyOperation(start)
  const linearDoc = writeRecords(operated, project.records)
  // Verify 0 historical WASM calls on clean linear history.
  const backend = A.getBackend(linearDoc)
  const calls = { getAll: 0, keys: 0, length: 0 }
  const origGetAll = backend.getAll.bind(backend), origKeys = backend.keys.bind(backend), origLength = backend.length.bind(backend)
  backend.getAll = (...args) => { calls.getAll++; return origGetAll(...args) }
  backend.keys = (...args) => { calls.keys++; return origKeys(...args) }
  backend.length = (...args) => { calls.length++; return origLength(...args) }
  let linearFast
  try { linearFast = deriveAll(linearDoc, { fast: true }) } finally {
    backend.getAll = origGetAll
    backend.keys = origKeys
    backend.length = origLength
  }
  assert.deepEqual(calls, { getAll: 0, keys: 0, length: 0 }, 'clean linear history should make zero historical WASM reads')
  const linearRef = deriveAll(linearDoc, { fast: false })
  assert.equal(linearFast.size, linearRef.size)
  for (const [hash, expected] of linearRef) {
    assert.equal(canonical(linearFast.get(hash)), canonical(expected), `linear diff at ${hash}`)
  }
  // Membership vandalism + remake write-back + subsequent operation after cursor reset.
  let doc = A.change(A.clone(linearDoc, { actor: bob(20) }), draft => { draft.membership = {} })
  doc = writeRecords(doc, project.all, { remake: true })
  doc = run(doc, { type: 'goal.create', payload: { title: 'After remake' } }).doc
  assertEquivalentToReference(doc, 'everyOperation + membership remake')
})

test('fast derivation matches uncached WASM reference with zero canonical diffs on multi-replica concurrent, conflicted, and retried histories (and across sliced/resumed logs)', () => {
  const REPLICAS = [
    { name: 'alice-1', actor: `${ALICE}${'31'.repeat(8)}`, actorIds: ['alice'] },
    { name: 'alice-2', actor: `${ALICE}${'32'.repeat(8)}`, actorIds: ['alice', 'builder'] },
    { name: 'bob-1', actor: `${BOB}${'41'.repeat(8)}`, actorIds: ['bob'] },
    { name: 'bob-2', actor: `${BOB}${'42'.repeat(8)}`, actorIds: ['bob'] },
  ]
  const HANDLES = ['alice', 'bob', 'builder']
  const OUTCOMES = [null, 'completed', 'dead-end', 'abandoned']
  for (let seed = 1; seed <= 4; seed++) {
    let state = (seed * 9973) >>> 0
    const rand = () => { state = (Math.imul(state, 1664525) + 1013904223) >>> 0; return state / 2 ** 32 }
    const pick = list => list[Math.floor(rand() * list.length)]
    const { project, doc: start } = board()
    const all = REPLICAS.map(replica => ({ ...replica, doc: A.clone(start, { actor: replica.actor }), online: true, clock: 0 }))
    const syncOnline = () => {
      const online = all.filter(replica => replica.online)
      if (online.length < 2) return
      let merged = online[0].doc
      for (const replica of online.slice(1)) merged = A.merge(A.clone(merged), replica.doc)
      for (const replica of online) replica.doc = A.merge(replica.doc, merged)
    }
    const perform = (replica, request, operationId) => {
      let prepared
      try {
        prepared = prepareOperation(replica.doc, { ...request, operationId }, { replicaId: `r-${replica.name}`, timestamp: new Date(Date.UTC(2026, 10, 1) + replica.clock++ * 1000).toISOString() })
      } catch (error) {
        if (error instanceof OperationError || error?.code) return false
        throw error
      }
      if (prepared.replayed) return false
      replica.doc = A.change(replica.doc, prepared.change)
      return true
    }
    let opNum = 0
    const retries = []
    for (let step = 0; step < 90; step++) {
      if (step === 25) all[0].doc = writeRecords(all[0].doc, project.records)
      const roll = rand()
      if (roll < 0.1) {
        const replica = pick(all)
        if (!replica.online || all.filter(other => other.online).length > 1) replica.online = !replica.online
      } else if (roll < 0.25) {
        syncOnline()
      } else {
        const replica = pick(all), actorId = pick(replica.actorIds), doc = replica.doc
        const threads = Object.keys(doc.threads ?? {})
        const tasks = threads.filter(id => id.startsWith('task-'))
        const goals = threads.filter(id => id.startsWith('goal-'))
        const veins = threads.filter(id => id.startsWith('vein-'))
        const comments = Object.keys(doc.comments ?? {}).filter(id => !doc.deletedComments[id])
        const ownComments = comments.filter(id => plain(doc.comments[id]).actorId === actorId && !plain(doc.comments[id]).assignedTo)
        const openTodos = comments.filter(id => plain(doc.comments[id]).assignedTo && !doc.todoCompletions[id])
        const choices = [
          () => ({ type: 'task.create', payload: { title: `Task ${step}`, tags: ['a', 'b'], ...(veins.length && rand() < 0.4 ? { veinIds: [pick(veins)] } : {}) } }),
          () => ({ type: 'goal.create', payload: { title: `Goal ${step}` } }),
        ]
        if (goals.length) choices.push(() => ({ type: 'vein.create', payload: { title: `Vein ${step}`, goalId: pick(goals) } }))
        if (tasks.length) {
          const taskId = pick(tasks.slice(0, 2)), st = taskState(doc, taskId)
          const field = pick(['title', 'outcome', 'priority', 'assignee', 'tags'])
          const val = { title: `T ${step}`, outcome: pick(OUTCOMES), priority: pick(['p0', 'p1', 'p2']), assignee: rand() < 0.3 ? null : pick(HANDLES), tags: [`t${step % 3}`, 'x'] }[field]
          if (Object.hasOwn(st.conflicts, field)) {
            choices.push(() => ({ type: 'task.resolve', payload: { taskId, field, value: val, expectedRevisions: st.revisions[field] } }))
          } else {
            choices.push(() => ({ type: 'task.update', payload: { taskId, updates: { [field]: val }, expectedRevisions: { [field]: st.revisions[field] } } }))
          }
          choices.push(() => ({ type: 'comment.add', payload: { taskId, text: `Note ${step} @${pick(HANDLES)}` } }))
          choices.push(() => ({ type: 'todo.add', payload: { taskId, to: pick(HANDLES), text: `Todo ${step}` } }))
          choices.push(() => ({ type: 'task.link-issue', payload: { taskId, repository: 'example/pardner', number: 1 + (step % 3) } }))
          const links = issueLinkIndex(doc)[taskId] ?? []
          if (links.length) { const link = pick(links); choices.push(() => ({ type: 'task.unlink-issue', payload: { taskId, repository: link.repository, number: link.number, expectedRevisions: link.revisions } })) }
          if (veins.length) {
            const veinId = pick(veins), linked = linkAlternatives(doc, taskId, veinId)
            choices.push(() => ({ type: 'task.link-vein', payload: { taskId, veinId } }))
            if (linked.some(link => link.value === true)) choices.push(() => ({ type: 'task.unlink-vein', payload: { taskId, veinId, expectedRevisions: linked.map(link => link.operationId) } }))
          }
          if (!st.task.branch_of) choices.push(() => ({ type: 'task.branch', payload: { taskId, name: `b${step}` } }))
          if (st.task.branch_of && !st.task.merged) choices.push(() => ({ type: 'task.merge', payload: { branchId: taskId, expectedRevisions: taskState(doc, st.task.branch_of).revisions } }))
        }
        if (openTodos.length) choices.push(() => ({ type: 'todo.complete', payload: { commentId: pick(openTodos) } }))
        if (ownComments.length) {
          const cv = commentView(doc, pick(ownComments))
          if (cv.conflicts.length) choices.push(() => ({ type: 'comment.resolve', payload: { commentId: cv.id, text: `Res ${step} @${pick(HANDLES)}`, expectedRevisions: cv.revisionIds } }))
          else {
            choices.push(() => ({ type: 'comment.edit', payload: { commentId: cv.id, text: `Edit ${step} @${pick(HANDLES)}`, expectedRevisions: cv.revisionIds } }))
            choices.push(() => ({ type: 'comment.delete', payload: { commentId: cv.id, expectedRevisions: cv.revisionIds } }))
          }
        }
        if (veins.length && goals.length) {
          const veinId = pick(veins), vs = recordState(doc, 'vein', veinId)
          if (!Object.hasOwn(vs.conflicts, 'goalId')) choices.push(() => ({ type: 'vein.update', payload: { veinId, updates: { goalId: pick(goals) }, expectedRevisions: { goalId: vs.revisions.goalId } } }))
        }
        const request = { ...pick(choices)(), actorId }
        const operationId = `prop-${seed}-${opNum++}`
        if (perform(replica, request, operationId) && rand() < 0.2) {
          const twins = all.filter(other => other !== replica && other.actorIds.includes(actorId))
          if (twins.length) retries.push({ at: step + Math.floor(rand() * 5), twin: pick(twins), request, operationId })
        }
      }
      for (const retry of retries.filter(item => item.at <= step)) {
        retries.splice(retries.indexOf(retry), 1)
        perform(retry.twin, retry.request, retry.operationId)
      }
    }
    for (const replica of all) replica.online = true
    syncOnline()
    const doc = all[0].doc
    assertEquivalentToReference(doc, `multi-replica seed ${seed}`)
    // Also verify small-budget slicing and store-resumed derivation match reference.
    const metas = A.getChangesMetaSince(doc, [])
    const rows = new Map()
    const store = { derivedEntries: wanted => [...rows].filter(([hash]) => wanted.has(hash)), addDerived: added => { for (const [hash, entry] of added) rows.set(hash, structuredClone(entry)) } }
    const half = Math.floor(metas.length / 2)
    const first = new ChangeLog({ board: { doc: () => doc }, store, opsPerSlice: 35, msPerSlice: Infinity })
    first.load(metas.slice(0, half))
    while (!first.complete) { first.slice(); first.save() }
    const resumed = new ChangeLog({ board: { doc: () => doc }, store, opsPerSlice: 35, msPerSlice: Infinity })
    resumed.load(metas)
    while (!resumed.complete) { resumed.slice(); resumed.save() }
    const ref = deriveAll(doc, { fast: false })
    assert.equal(resumed.entries.size, ref.size)
    for (const [hash, expected] of ref) {
      assert.equal(canonical(resumed.entries.get(hash)), canonical(expected), `resumed seed ${seed} diff at ${hash}`)
    }
  }
})

test('fast derivation matches uncached WASM reference with zero canonical diffs on adversarial, tampered, and boundary changes', () => {
  const { doc: start } = board()
  const task = run(start, { type: 'task.create', payload: { title: 'Base task', tags: ['one', 'two'] } })
  const taskId = task.event.result.taskId
  const comment = run(task.doc, { type: 'comment.add', payload: { taskId, text: 'Hello @bob' } })
  const commentId = comment.event.result.commentId
  const base = comment.doc

  const variants = []

  // 1. Duplicate key with empty pred inside an own map (within-change conflict).
  {
    const enc = new ChangeEncoder(base, bob(50))
    const ev = enc.value({ obj: enc.root('operations'), key: 'op-dup-key' }, { ...task.event, operationId: 'op-dup-key' })
    enc.op({ action: 'set', obj: ev, key: 'extra', value: 'first', pred: [] })
    enc.op({ action: 'set', obj: ev, key: 'extra', value: 'second', pred: [] })
    variants.push(['duplicate own-map key', enc.apply().doc])
  }

  // 2. makeMap followed by set on operations[k], and set followed by makeMap on operations[k2].
  {
    const enc = new ChangeEncoder(base, bob(51))
    const m1 = enc.value({ obj: enc.root('operations'), key: 'op-map-then-set' }, task.event)
    enc.op({ action: 'set', obj: enc.root('operations'), key: 'op-map-then-set', value: 5, datatype: 'int', pred: [m1] })
    enc.op({ action: 'set', obj: enc.root('operations'), key: 'op-set-then-map', value: 7, datatype: 'int', pred: [] })
    enc.value({ obj: enc.root('operations'), key: 'op-set-then-map' }, task.event)
    const { doc } = enc.apply()
    variants.push(['operations makeMap/set collision', run(doc, { type: 'goal.create', payload: { title: 'After collision' } }).doc])
  }

  // 3. Write then del, del then write, and inc on top-level map + inside own object.
  {
    const enc = new ChangeEncoder(base, bob(52))
    const w1 = enc.value({ obj: enc.root('threadFields'), key: `${taskId}:del1` }, { value: 'gone' })
    enc.op({ action: 'del', obj: enc.root('threadFields'), key: `${taskId}:del1`, pred: [w1] })
    enc.op({ action: 'del', obj: enc.root('threadFields'), key: `${taskId}:title`, pred: A.getBackend(base).getAll(enc.root('threadFields'), `${taskId}:title`).map(v => v[1]) })
    enc.op({ action: 'inc', obj: enc.root('threadFields'), key: `${taskId}:cnt`, value: 1, pred: [] })
    const { doc } = enc.apply()
    variants.push(['top-level del and inc + follow-up', run(doc, { type: 'comment.add', payload: { taskId, text: 'After del @bob' } }).doc])
  }

  // 4. Out-of-order list inserts (insert at _head twice) and list element replacement/deletion.
  {
    const enc = new ChangeEncoder(base, bob(53))
    const ev = enc.value({ obj: enc.root('operations'), key: 'op-list' }, { ...task.event, operationId: 'op-list', recordIds: [] })
    const list = enc.op({ action: 'makeList', obj: ev, key: 'weirdList' })
    enc.op({ action: 'set', obj: list, elemId: '_head', insert: true, value: 'second' })
    enc.op({ action: 'set', obj: list, elemId: '_head', insert: true, value: 'first' })
    variants.push(['out-of-order list inserts', enc.apply().doc])
  }

  // 5. Foreign write mutating an existing actor and threadField, followed by an honest operation reading them.
  {
    let doc = A.change(A.clone(base, { actor: bob(54) }), draft => {
      draft.actors.bob.handle = new A.ImmutableString('bobby')
      draft.threadFields[`${taskId}:priority`].value = new A.ImmutableString('p0')
    })
    doc = run(doc, { type: 'comment.add', payload: { taskId, text: 'Ping @bobby and @bob' } }).doc
    variants.push(['foreign mutation + subsequent read', doc])
  }

  // 6. Crafted write with empty pred on an already-occupied top-level key (creates top-level conflict), then normal op.
  {
    const enc = new ChangeEncoder(base, bob(55))
    enc.value({ obj: enc.root('threadFields'), key: `${taskId}:priority` }, {
      value: 'p0', operationId: 'op-craft', actorId: 'bob', replicaId: 'r-bob', timestamp: '2026-11-02T00:00:00.000Z',
    }, [])
    let { doc } = enc.apply()
    const st = taskState(doc, taskId)
    doc = run(doc, { type: 'task.resolve', payload: { taskId, field: 'priority', value: 'p1', expectedRevisions: st.revisions.priority } }).doc
    variants.push(['empty pred conflict + resolve', doc])
  }

  // 7. Unexpected datatypes: bytes, Date, Counter, makeText, Infinity, -Infinity, NaN, -0, uint.
  {
    let doc = base
    for (const [idx, odd] of [new Uint8Array([1, 2, 3]), new Date(0), new A.Counter(3), Infinity, -Infinity, NaN].entries()) {
      doc = A.change(A.clone(doc, { actor: bob(60 + idx) }), draft => {
        draft.threadFields[`${taskId}:odd${idx}`] = odd
      })
    }
    doc = A.change(A.clone(doc, { actor: bob(67) }), draft => {
      draft.operations['op-collab-text'] = { ...plain(draft.operations[task.event.operationId]), payload: { title: 'collab text' } }
    })
    const enc = new ChangeEncoder(doc, bob(68))
    enc.op({ action: 'set', obj: enc.root('threadFields'), key: `${taskId}:uint`, value: 42, datatype: 'uint', pred: [] })
    enc.op({ action: 'set', obj: enc.root('threadFields'), key: `${taskId}:maxSafe`, value: Number.MAX_SAFE_INTEGER, datatype: 'int', pred: [] })
    enc.op({ action: 'set', obj: enc.root('threadFields'), key: `${taskId}:maxSafeMinus1`, value: Number.MAX_SAFE_INTEGER - 1, datatype: 'int', pred: [] })
    enc.op({ action: 'set', obj: enc.root('threadFields'), key: `${taskId}:minSafe`, value: Number.MIN_SAFE_INTEGER, datatype: 'int', pred: [] })
    enc.op({ action: 'set', obj: enc.root('threadFields'), key: `${taskId}:negzero`, value: -0, datatype: 'float64', pred: [] })
    doc = enc.apply().doc
    variants.push(['unexpected datatypes and uint/MAX_SAFE_INTEGER/-0', doc])
  }

  // 8. Exact MAX_DEPTH (readable) vs MAX_DEPTH + 1 (unreadable).
  {
    let atLimit = 'ok'
    for (let d = 1; d < MAX_DEPTH; d++) atLimit = { n: atLimit }
    let overLimit = 'too-deep'
    for (let d = 1; d <= MAX_DEPTH; d++) overLimit = { n: overLimit }
    const enc = new ChangeEncoder(base, bob(69))
    enc.value({ obj: enc.root('threadFields'), key: `${taskId}:atLimit` }, atLimit)
    enc.value({ obj: enc.root('threadFields'), key: `${taskId}:overLimit` }, overLimit)
    variants.push(['exact MAX_DEPTH vs MAX_DEPTH+1', enc.apply().doc])
  }

  // 9. __proto__ / constructor / toString keys nested AND top-level.
  {
    const enc = new ChangeEncoder(base, bob(70))
    const ev = enc.value({ obj: enc.root('operations'), key: '__proto__' }, {})
    enc.value({ obj: ev, key: '__proto__' }, { operationId: 'fake' })
    enc.value({ obj: ev, key: 'constructor' }, 'plain')
    enc.value({ obj: ev, key: 'toString' }, 'plain2')
    enc.value({ obj: enc.root('threadFields'), key: `${taskId}:__proto__` }, {
      value: 'v', operationId: '__proto__', actorId: 'bob', replicaId: 'r', timestamp: '2026-11-01T00:00:00.000Z',
    })
    variants.push(['prototype-named keys', enc.apply().doc])
  }

  // 10. Bogus task.unlink-issue and mention.pickup querying evicted operation keys in LinearBoardView.
  {
    const bogusUnlink = {
      ...task.event, type: 'task.unlink-issue', operationId: 'op-bogus-unlink', requestId: 'req-bogus-unlink',
      payload: { taskId, repository: 'example/pardner', number: 1, expectedRevisions: [task.event.operationId] },
      changes: [], recordIds: [taskId], result: { taskId, repository: 'example/pardner', number: 1 },
    }
    const bogusPickup = {
      ...task.event, type: 'mention.pickup', operationId: 'op-bogus-pickup', requestId: 'req-bogus-pickup',
      payload: { mentionId: Object.keys(base.mentions)[0], action: 'done', pickupId: task.event.operationId },
      changes: [], recordIds: [taskId], result: { taskId, commentId, mentionId: Object.keys(base.mentions)[0], toActorId: 'bob', pickupId: task.event.operationId },
    }
    let doc = A.change(A.clone(base, { actor: bob(71) }), draft => {
      draft.operations[bogusUnlink.operationId] = storageValue(bogusUnlink)
      draft.operationRequests[bogusUnlink.requestId] = storageValue(bogusUnlink.operationId)
    })
    doc = A.change(A.clone(doc, { actor: bob(72) }), draft => {
      draft.operations[bogusPickup.operationId] = storageValue(bogusPickup)
      draft.operationRequests[bogusPickup.requestId] = storageValue(bogusPickup.operationId)
    })
    variants.push(['evicted operations fallback in LinearBoardView', doc])
  }

  // 11. Empty change (0 ops), undecodable change (2^60), and root replacement followed by normal change.
  {
    const empty = new ChangeEncoder(base, bob(73)).apply().doc
    const bigInt = A.change(A.clone(empty, { actor: bob(74) }), draft => {
      draft.operations['op-huge'] = storageValue({ ...task.event, payload: { title: 'Big' } })
      draft.operations['op-huge'].payload.big = 2 ** 60
    })
    const afterBig = run(bigInt, { type: 'comment.add', payload: { taskId, text: 'After huge @bob' } }).doc
    variants.push(['empty + undecodable + follow-up', afterBig])
  }

  for (const [label, doc] of variants) assertEquivalentToReference(doc, label)
})

test('Activity preserves historical key order in capped differences and displayed values', () => {
  const { doc: start } = board()
  const { event } = run(start, { type: 'goal.create', payload: { title: 'Example' } })
  const fields = Object.fromEntries([...'rqponmlkjihgfedcba'].map(key => [key, key]))
  const enc = new ChangeEncoder(start, bob(81))
  enc.value({ obj: enc.root('operations'), key: event.operationId }, { ...event, payload: { ...event.payload, ...fields } })
  const { doc, hash } = enc.apply()
  const expected = deriveAll(doc, { fast: false }).get(hash)
  assert.equal(expected.mismatch.length, 17)
  assert.deepEqual(deriveAll(doc).get(hash).mismatch, expected.mismatch)

  const extra = new ChangeEncoder(start, bob(82))
  extra.value({ obj: extra.root('operations'), key: event.operationId }, event)
  extra.value({ obj: extra.root('actors'), key: 'unexpected' }, { z: 'last', a: 'first', nested: [{ '😀': 1, '\uE000': 2 }] })
  const changed = extra.apply().doc
  const render = fast => activityView({ entries: deriveAll(changed, { fast }).values(), stateOf: signedByActor(changed), actorsOf, recordValid: () => true })
  assert.match(JSON.stringify(render(false)), /first/)
  assert.deepEqual(render(true), render(false))
})

test('a caught-up Activity log releases the linear history cache after a sliced rebuild', () => {
  const { doc } = everyOperation(board({ actors: OWNER }).doc)
  const log = new ChangeLog({ board: { doc: () => doc }, opsPerSlice: 1, store: { addDerived() {}, derivedEntry() {} } })
  log.note(A.getChangesMetaSince(doc, []))
  log.slice()
  assert.ok(log.linearCursor.maps.size)
  while (!log.complete) { log.slice(); log.save() }
  assert.equal(log.linearCursor.maps.size, 0)
  assert.equal(log.linearCursor.head, null)
})

test('evicted Activity values are read at the cursor head and retain their predecessor IDs', () => {
  const { doc: start } = board()
  const enc = new ChangeEncoder(start, bob(83))
  const map = 'threadFields', obj = enc.root(map)
  const writes = Array.from({ length: 600 }, (_, i) => {
    const key = String(i), value = { value: key, operationId: 'op-' + key }
    return { map, key, value, writer: enc.value({ obj, key }, value) }
  })
  const { doc, hash } = enc.apply()
  const cursor = new LinearBoardCursor()
  cursor.seed(hash, new Map([[obj, { key: map }]]), writes)
  assert.equal(cursor.recent.length, 512)
  assert.ok(cursor.predMatches(map, obj, '0', [writes[0].writer]))
  const later = A.change(doc, draft => { delete draft.threadFields['0'] })
  const before = cursor.view(A.getBackend(later))
  assert.deepEqual(before.values(map, '0'), [writes[0].value])
  assert.deepEqual(before.values(map, '599'), [writes[599].value])
})
