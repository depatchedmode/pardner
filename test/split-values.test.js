import test from 'node:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import * as A from '@automerge/automerge'
import { DurableRepo } from '../lib/durable-repo.js'
import { NodeFSStorageAdapter } from '../lib/nodefs-storage-adapter.js'
import { splitValues } from '../lib/split-values.js'
import { SHARDS } from '../lib/change-signatures.js'

const run = promisify(execFile)
// Generated histories for each comparison, and the seed of the first. For a longer search, raise the first number to 150 and
// run again from later seeds: the documents of many more rounds do not fit in one process.
const ROUNDS = Number(process.env.SPLIT_VALUES_ROUNDS ?? 25), FIRST = Number(process.env.SPLIT_VALUES_FIRST ?? 1)
const SEEDS = Array.from({ length: ROUNDS }, (_, index) => FIRST + index)
const actor = byte => byte.repeat(32)
const random = seed => n => { seed = (Math.imul(seed, 1103515245) + 12345) >>> 0; return (seed >>> 8) % n }
/** Text of a few characters or a few thousand: only blocks above 4 KB or so are ever split. */
const text = (word, pick) => `${word} ${pick(1e6)}${'.'.repeat(pick(3) ? 0 : pick(4000))}`
const plain = value => JSON.parse(JSON.stringify(value, (_, item) => typeof item === 'bigint' ? `${item}n` : item))

/** An edit of a board-like document: maps, nested records, deletions, lists, text and counters. */
const boardEdit = pick => doc => {
  const key = `k${pick(30)}`, records = Object.keys(doc.records)
  switch (pick(7)) {
    case 0: doc.map[key] = text('value', pick); break
    case 1: delete doc.map[key]; break
    case 2: doc.records[`r${pick(1e9)}`] = { title: text('title', pick), nested: { n: pick(9) } }; break
    case 3: if (records.length) doc.records[records[pick(records.length)]].title = text('edited', pick); break
    case 4: if (records.length) delete doc.records[records[pick(records.length)]]; break
    case 5: doc.count.increment(1 + pick(5)); break
    default: if (doc.list.length > 3 && pick(2)) doc.list.splice(pick(doc.list.length), 1); else doc.list.splice(pick(doc.list.length + 1), 0, text('item', pick))
  }
}
const newBoard = () => ({ map: {}, records: {}, list: [], count: new A.Counter(0) })

/** An edit of a signature document: entries put, overwritten and deleted, and whole shards replaced or deleted. */
const hashes = Array.from({ length: 40 }, (_, n) => `${SHARDS[n % 4]}${String(n).padStart(62, '0')}`)
const signatureEdit = pick => doc => {
  const hash = hashes[pick(hashes.length)], shard = hash.slice(0, 2)
  switch (pick(8)) {
    case 0: doc[shard] = { [hash]: text('replaced', pick) }; break
    case 1: delete doc[shard]; break
    case 2: if (doc[shard]) delete doc[shard][hash]; break
    default: if (doc[shard]) doc[shard][hash] = text('signature', pick); else doc[shard] = { [hash]: text('signature', pick) }
  }
}
const newSignatures = () => Object.fromEntries(SHARDS.slice(0, 4).map(shard => [shard, {}]))

/** Splits a document's values whatever the size of the message. Returns the document. */
const split = doc => { splitValues(doc, { length: 1e9 }); return doc }

/** What a document holds and answers, and the bytes it is saved as. */
const wholeState = doc => ({ contents: plain(doc), heads: A.getHeads(doc), stats: A.stats(doc), missing: A.getMissingDeps(doc, []), saved: Buffer.from(A.save(doc)).toString('hex') })

/**
 * Two copies of `saved` receive the same messages, the values of one split before each: whatever Automerge answers is the
 * same, refusals included.
 */
function sameReceives(saved, messages, name, each = () => {}) {
  let docs = [0, 1].map(() => A.load(saved, { actor: actor('bb') })), states = docs.map(() => A.initSyncState())
  for (const [index, message] of messages.entries()) {
    const [expected, actual] = docs.map((doc, copy) => {
      if (copy === 1) split(doc)
      const before = A.getHeads(doc), patches = []
      let error = null, reply = null
      try { [docs[copy], states[copy]] = A.receiveSyncMessage(doc, states[copy], message, { patchCallback: list => patches.push(...list) }) } catch (caught) { error = String(caught.message) }
      if (!error) { let bytes; [states[copy], bytes] = A.generateSyncMessage(docs[copy], states[copy]); reply = bytes && Buffer.from(bytes).toString('hex') }
      return { ...wholeState(docs[copy]), error, patches, diff: A.diff(docs[copy], before, A.getHeads(docs[copy])), state: states[copy], reply }
    })
    assert.deepEqual(actual, expected, `${name}, message ${index}`)
    each(actual)
  }
  return docs[1]
}

const packed = (changes, heads, pick) => {
  // One message holds each change on its own, or several packed into one entry; and in any order.
  const entries = pick(2) ? changes : [Buffer.concat(changes)]
  return A.encodeSyncMessage({ heads, need: [], have: [{ lastSync: [], bloom: new Uint8Array() }], changes: entries.map(entry => new Uint8Array(entry)) })
}
const shuffled = (list, pick) => { const copy = [...list]; for (let i = copy.length - 1; i > 0; i--) { const j = pick(i + 1); [copy[i], copy[j]] = [copy[j], copy[i]] } return copy }

/** A receiver's saved copy, and the changes two other machines made meanwhile, concurrent with each other and with its own. */
function history(pick, create, edit) {
  const [shared, own, others] = [5 + pick(40), pick(4), 2 + pick(60)]
  let base = A.from(create(), { actor: actor('aa') })
  for (let i = 0; i < shared; i++) base = A.change(base, edit(pick))
  const saved = A.save(base)
  let mine = A.load(saved, { actor: actor('bb') }), theirs = A.load(saved, { actor: actor('cc') }), third = A.load(saved, { actor: actor('dd') })
  for (let i = 0; i < own; i++) mine = A.change(mine, edit(pick))
  for (let i = 0; i < others; i++) {
    if (pick(3) === 0) { third = A.change(third, edit(pick)); if (pick(2)) theirs = A.merge(theirs, third) } else theirs = A.change(theirs, edit(pick))
  }
  if (pick(2)) theirs = A.merge(theirs, third)
  return { mine: A.save(mine), theirs, changes: A.getChanges(base, theirs) }
}

test('splitting the values leaves the document as it was, for reading, saving, editing and undoing', () => {
  for (const [kind, create, edit] of [['board', newBoard, boardEdit], ['signatures', newSignatures, signatureEdit]]) {
    for (const seed of SEEDS) {
      const { mine } = history(random(seed), create, edit), [untouched, doc] = [0, 1].map(() => A.load(mine, { actor: actor('bb') }))
      const before = wholeState(doc)
      assert.deepEqual(wholeState(split(doc)), before, `${kind} ${seed}`)
      // The next change is the same, whether this machine's actor is in the document already or not.
      for (const own of [actor('bb'), actor('ee')]) {
        const [plainly, after] = [A.clone(untouched, { actor: own }), split(A.clone(doc, { actor: own }))].map(copy => {
          const patches = [], next = A.change(copy, { time: 0, patchCallback: list => patches.push(...list) }, edit(random(seed + 1)))
          return { ...wholeState(next), patches }
        })
        assert.deepEqual(after, plainly, `${kind} ${seed}, edited`)
      }
    }
  }
})

test('odd records do not stop a split', () => {
  const deep = {}; let inner = deep
  for (let level = 0; level < 500; level++) inner = inner.next = {}
  const values = { empty: {}, list: [1, [2, { three: 3 }], {}], text: 'plain', deep, date: new Date(0), bytes: new Uint8Array(3), counter: new A.Counter(2), fixed: new A.ImmutableString('x'),
    keys: { '': 1, ':': 1, '\0': 1, '\0\0': { nested: 1 }, 'a': 1, 'a\0': new A.Counter(1), [':x'.repeat(5000)]: 1, ['\0'.repeat(5000)]: 1, constructor: 1, 'é\u{1F600}': 1 }, big: { least: Number.MIN_SAFE_INTEGER, most: Number.MAX_SAFE_INTEGER, float: 1e300, none: null } }
  for (const contents of [values, {}, { only: 'scalars' }, { list: Array.from({ length: 1000 }, (_, n) => n) }]) {
    const doc = A.load(A.save(A.from(contents, { actor: actor('aa') })), { actor: actor('bb') }), before = wholeState(doc)
    assert.deepEqual(wholeState(split(doc)), before)
  }
  split(A.init())
})

test('a batch leaves the same document, patches, sync state and reply with split values', () => {
  for (const [kind, create, edit] of [['board', newBoard, boardEdit], ['signatures', newSignatures, signatureEdit]]) {
    for (const seed of SEEDS) {
      const pick = random(seed), { mine, theirs, changes } = history(pick, create, edit)
      sameReceives(mine, [packed(pick(2) ? changes : shuffled(changes, pick), A.getHeads(theirs), pick)], `${kind} ${seed}`)
    }
  }
})

/** The changes over several messages, some held back for the last ones, so that others wait for them. */
function inMessages(changes, heads, pick) {
  // Held back: one near the start, on which most others wait, and one after it; or any.
  const first = pick(3), second = first + 1 + pick(changes.length), few = pick(2)
  const held = changes.filter((_, index) => few ? index === first || index === second : pick(6) === 0)
  const sent = changes.filter(change => !held.includes(change)), late = few ? held : shuffled(held, pick)
  const half = pick(sent.length + 1), part = few ? 1 : pick(late.length + 1)
  return [sent.slice(0, half), sent.slice(half), late.slice(0, part), late.slice(part)].filter(changes => changes.length).map(changes => packed(changes, heads, pick))
}

test('changes that wait for one not sent yet are kept, asked for and applied as without a split', () => {
  let waited = 0
  for (const seed of SEEDS) {
    const pick = random(seed), { mine, theirs, changes } = history(pick, newBoard, boardEdit)
    const doc = sameReceives(mine, inMessages(changes, A.getHeads(theirs), pick), `waiting ${seed}`, ({ missing }) => { if (missing.length) waited++ })
    assert.deepEqual(A.getMissingDeps(doc, []), [])
    assert.deepEqual(A.getHeads(doc), A.getHeads(A.merge(A.load(mine), theirs)))
  }
  assert.ok(waited > ROUNDS / 2, `${waited} messages left changes waiting`)
})

test('a message with a refused change is refused whole, wherever the change stands', () => {
  let refused = 0
  for (const seed of SEEDS) {
    const pick = random(seed), { mine: saved, theirs, changes } = history(pick, newBoard, boardEdit)
    if (changes.length < 3) continue
    // The receiver holds another change with the actor and sequence number of one in the message: the machine that made
    // both was restored from a copy taken before the first.
    const twin = A.decodeChange(changes[pick(changes.length)])
    let restored = A.clone(A.view(theirs, twin.deps), { actor: twin.actor })
    restored = A.change(restored, doc => { doc.map.twin = 'another' })
    assert.equal(A.decodeChange(A.getLastLocalChange(restored)).seq, twin.seq)
    const other = A.merge(A.load(saved), restored)
    const before = A.getHeads(other)
    const doc = sameReceives(A.save(other), [packed(changes, A.getHeads(theirs), pick)], `refused ${seed}`, ({ error }) => {
      assert.match(error, new RegExp(`duplicate seq ${twin.seq} found for actor ${twin.actor}`))
      refused++
    })
    assert.deepEqual(A.getHeads(doc), before)
    // The document goes on: a later message is received.
    const later = A.change(A.clone(doc, { actor: actor('ee') }), draft => { draft.map.later = 'yes' })
    sameReceives(A.save(other), [packed(changes, A.getHeads(theirs), pick), packed([A.getLastLocalChange(later)], A.getHeads(later), pick)], `after ${seed}`)
    // Nor does it matter what waits when the change is refused.
    sameReceives(A.save(other), inMessages(changes, A.getHeads(theirs), pick), `refused while others wait ${seed}`)
  }
  assert.ok(refused > ROUNDS / 2, `${refused} messages were refused`)
})

test('a message with a damaged change, or a whole document, is received as without a split', () => {
  for (const seed of SEEDS) {
    const pick = random(seed), { mine, theirs, changes } = history(pick, newBoard, boardEdit), heads = A.getHeads(theirs)
    if (!changes.length) continue
    const damaged = changes.map(change => new Uint8Array(change)), victim = damaged[pick(damaged.length)]
    victim[victim.length - 1 - pick(20)] ^= 0xff
    sameReceives(mine, [packed(damaged, heads, () => 1), packed(changes, heads, pick)], `damaged ${seed}`)
    sameReceives(mine, [packed([A.save(theirs)], heads, () => 1)], `document ${seed}`)
  }
})

/** Runs support/received-batch-process.js in its own process: what one received batch did to its memory, in MB. */
const batch = async (...args) => JSON.parse((await run(process.execPath, [fileURLToPath(new URL('../support/received-batch-process.js', import.meta.url)), ...args], { timeout: 120_000 })).stdout.trim().split('\n').at(-1))

test('a few hundred changes received at once take little memory, on a document just opened', { timeout: 150_000 }, async () => {
  const { grewMb, changes, events, saved } = await batch('300')
  assert.equal(changes, 300)
  assert.deepEqual(events, ['metrics', 'heads-changed', 'change'], 'one receive, as its listeners see it')
  assert.equal(saved, true, 'the received changes were saved')
  assert.ok(grewMb < 60, `memory grew by ${grewMb} MB`)
})

test('a few hundred waiting changes are released with little memory', { timeout: 150_000 }, async () => {
  const { grewMb, changes, saved } = await batch('300', 'waiting')
  assert.equal(changes, 300)
  assert.equal(saved, true)
  assert.ok(grewMb < 60, `memory grew by ${grewMb} MB`)
})

test('a few hundred records take little memory when another machine sent as many from the same time', { timeout: 150_000 }, async () => {
  const { grewMb, saved } = await batch('300', 'apart')
  assert.equal(saved, true)
  // 30 to 125 MB in some 30 runs, and 340 or more without the split.
  assert.ok(grewMb < 200, `memory grew by ${grewMb} MB`)
})

test('a few hundred comments take little memory on a document with the maps and records of a board', { timeout: 150_000 }, async () => {
  const { grewMb, saved } = await batch('300', 'board')
  assert.equal(saved, true)
  assert.ok(grewMb < 60, `memory grew by ${grewMb} MB`)
})

test('a large message for a document named like a built-in property is answered as one for any other unknown document', async () => {
  const root = await mkdtemp(join(tmpdir(), 'pardner-batch-'))
  const repo = new DurableRepo({ peerId: 'receiver', storage: new NodeFSStorageAdapter(root) })
  try {
    for (const documentId of ['constructor', '__proto__', 'toString', 'hasOwnProperty']) {
      const message = { type: 'sync', senderId: 'other', targetId: 'receiver', documentId, data: new Uint8Array(5000) }
      // Repo refuses the name itself. What it must not meet is an error from the split.
      await Promise.resolve().then(() => repo.synchronizer.receiveMessage(message)).catch(error => assert.doesNotMatch(error.message, /isReady/, documentId))
    }
  } finally {
    await repo.shutdown()
    await rm(root, { recursive: true, force: true })
  }
})
