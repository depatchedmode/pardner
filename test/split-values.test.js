import test, { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import * as A from '@automerge/automerge'
import { changeSigned, readChanges, saveBoard, signDrafts, signedAs } from '../lib/signed-board.js'
import { splitValues } from '../lib/split-values.js'
import { changeLoose, lastSigned } from '../support/change-encoder.js'
import { machineKey } from '../support/test-key.js'

const run = promisify(execFile)
// Generated histories for each comparison, and the seed of the first. For a longer search, raise the first number to 150 and
// run again from later seeds: the documents of many more rounds do not fit in one process.
const ROUNDS = Number(process.env.SPLIT_VALUES_ROUNDS ?? 25), FIRST = Number(process.env.SPLIT_VALUES_FIRST ?? 1)
const SEEDS = Array.from({ length: ROUNDS }, (_, index) => FIRST + index)
const actor = byte => byte.repeat(32)
const as = byte => ({ ...signedAs(machineKey.publicKey), actor: actor(byte) })
const create = (contents, byte) => changeSigned(A.init(as(byte)), machineKey, doc => Object.assign(doc, contents))
const change = (doc, edit) => changeLoose(doc, machineKey, edit)
const random = seed => n => { seed = (Math.imul(seed, 1103515245) + 12345) >>> 0; return (seed >>> 8) % n }
/** Text of a few characters or a few thousand: only blocks above 4 KB or so are ever split. */
const text = (word, pick) => `${word} ${pick(1e6)}${'.'.repeat(pick(3) ? 0 : pick(4000))}`
const plain = value => JSON.parse(JSON.stringify(value, (_, item) => typeof item === 'bigint' ? `${item}n` : item))

/** An edit of a board-like document: maps, nested records, deletions, lists, text and counters. */
const boardEdit = pick => doc => {
  const key = `k${pick(30)}`, records = Object.keys(doc.records)
  switch (pick(8)) {
    case 0: doc.map[key] = text('value', pick); break
    case 1: delete doc.map[key]; break
    case 2: doc.records[`r${pick(1e9)}`] = { title: text('title', pick), nested: { n: pick(9) } }; break
    case 3: if (records.length) doc.records[records[pick(records.length)]].title = text('edited', pick); break
    case 4: if (records.length) delete doc.records[records[pick(records.length)]]; break
    case 5: doc.count.increment(1 + pick(5)); break
    case 6: if (records.length) doc.records[records[pick(records.length)]] = { title: text('replaced', pick) }; break
    default: if (doc.list.length > 3 && pick(2)) doc.list.splice(pick(doc.list.length), 1); else doc.list.splice(pick(doc.list.length + 1), 0, text('item', pick))
  }
}
const newBoard = () => ({ map: {}, records: {}, list: [], count: new A.Counter(0) })

/** Splits a document's values whatever the size of the message. Returns the document. */
const split = doc => { splitValues(doc, { length: 1e9 }); return doc }

/** What a document holds and answers, and then also the bytes it is saved as. */
const state = doc => ({ contents: plain(doc), heads: A.getHeads(doc), stats: A.stats(doc), missing: A.getMissingDeps(doc, []) })
const wholeState = doc => ({ ...state(doc), saved: Buffer.from(saveBoard(doc)).toString('hex') })

/** What a document's saved bytes hold. Automerge saves changes made at the same time in no fixed order, so the bytes themselves differ. */
const reopened = doc => { const again = A.load(saveBoard(doc), as('bb')); return { contents: plain(again), changes: A.getAllChanges(again).map(bytes => Buffer.from(bytes).toString('base64')).sort() } }

/**
 * Two copies of `saved` receive the same messages, the values of one split before each: whatever Automerge answers is the
 * same, refusals included.
 */
function sameReceives(saved, messages, name, each = () => {}) {
  const docs = [0, 1].map(() => A.load(saved, as('bb')))
  for (const [index, message] of messages.entries()) {
    const [expected, actual] = docs.map((doc, copy) => {
      if (copy === 1) split(doc)
      const before = A.getHeads(doc), patches = []
      let error = null
      try { docs[copy] = A.loadIncremental(doc, message, { patchCallback: list => patches.push(...list) }) } catch (caught) { error = String(caught.message ?? caught) }
      return { ...state(docs[copy]), saved: reopened(docs[copy]), error, patches, diff: A.diff(docs[copy], before, A.getHeads(docs[copy])) }
    })
    assert.deepEqual(actual, expected, `${name}, message ${index}`)
    each(actual)
  }
  return docs[1]
}

const packed = changes => new Uint8Array(Buffer.concat(changes))
const shuffled = (list, pick) => { const copy = [...list]; for (let i = copy.length - 1; i > 0; i--) { const j = pick(i + 1); [copy[i], copy[j]] = [copy[j], copy[i]] } return copy }

/** A receiver's saved copy, and the signed changes two other machines made meanwhile, concurrent with each other and with its own. */
function history(pick) {
  const [shared, own, others] = [5 + pick(40), pick(4), 2 + pick(60)], changes = []
  let base = create(newBoard(), 'aa')
  for (let i = 0; i < shared; i++) base = change(base, boardEdit(pick))
  const saved = saveBoard(base)
  let mine = A.load(saved, as('bb')), theirs = A.load(saved, as('cc')), third = A.load(saved, as('dd'))
  const made = doc => { const before = A.getHeads(doc), next = change(doc, boardEdit(pick)); if (String(A.getHeads(next)) !== String(before)) changes.push(lastSigned(next, machineKey)); return next }
  for (let i = 0; i < own; i++) mine = change(mine, boardEdit(pick))
  for (let i = 0; i < others; i++) {
    if (pick(3) === 0) { third = made(third); if (pick(2)) theirs = A.merge(theirs, third) } else theirs = made(theirs)
  }
  theirs = A.merge(theirs, third)
  return { saved, mine: saveBoard(mine), theirs, changes }
}

test('splitting the values leaves the document as it was, for reading, saving, editing and undoing', () => {
  for (const seed of SEEDS) {
    const { mine } = history(random(seed)), [untouched, doc] = [0, 1].map(() => A.load(mine, as('bb')))
    const before = wholeState(doc)
    assert.deepEqual(wholeState(split(doc)), before, `seed ${seed}`)
    // The next change is the same, whether this machine's actor is in the document already or not.
    for (const own of [actor('bb'), actor('ee')]) {
      const [plainly, after] = [A.clone(untouched, { actor: own }), split(A.clone(doc, { actor: own }))].map(copy => {
        const patches = [], next = signDrafts(A.change(copy, { time: 0, patchCallback: list => patches.push(...list) }, boardEdit(random(seed + 1))), machineKey)
        return { ...wholeState(next), patches }
      })
      assert.deepEqual(after, plainly, `seed ${seed}, edited`)
    }
  }
})

test('odd records do not stop a split', () => {
  const deep = {}; let inner = deep
  for (let level = 0; level < 500; level++) inner = inner.next = {}
  const values = { empty: {}, list: [1, [2, { three: 3 }], {}], text: 'plain', deep, date: new Date(0), bytes: new Uint8Array(3), counter: new A.Counter(2), fixed: new A.ImmutableString('x'),
    keys: { '': 1, ':': 1, '\0': 1, '\0\0': { nested: 1 }, 'a': 1, 'a\0': new A.Counter(1), [':x'.repeat(5000)]: 1, ['\0'.repeat(5000)]: 1, constructor: 1, 'é\u{1F600}': 1 }, big: { least: Number.MIN_SAFE_INTEGER, most: Number.MAX_SAFE_INTEGER, float: 1e300, none: null } }
  for (const contents of [values, {}, { only: 'scalars' }, { list: Array.from({ length: 1000 }, (_, n) => n) }]) {
    const doc = A.load(saveBoard(create(contents, 'aa')), as('bb')), before = wholeState(doc)
    assert.deepEqual(wholeState(split(doc)), before)
  }
  split(A.init(as('aa')))
})

test('a batch leaves the same document and patches with split values', () => {
  for (const seed of SEEDS) {
    const pick = random(seed), { mine, theirs, changes } = history(pick)
    sameReceives(mine, [packed(pick(2) ? changes : shuffled(changes, pick))], `seed ${seed}`)
    // As a peer sends them, runs of changes in bundles.
    sameReceives(mine, [A.saveSince(theirs, A.getHeads(A.load(mine, as('bb'))).filter(head => A.hasHeads(theirs, [head])))], `bundled ${seed}`)
  }
})

/** The changes over several messages, some held back for the last ones, so that others wait for them. */
function inMessages(changes, pick) {
  // Held back: one near the start, on which most others wait, and one after it; or any.
  const first = pick(3), second = first + 1 + pick(changes.length), few = pick(2)
  const held = changes.filter((_, index) => few ? index === first || index === second : pick(6) === 0)
  const sent = changes.filter(change => !held.includes(change)), late = few ? held : shuffled(held, pick)
  const half = pick(sent.length + 1), part = few ? 1 : pick(late.length + 1)
  return [sent.slice(0, half), sent.slice(half), late.slice(0, part), late.slice(part)].filter(changes => changes.length).map(packed)
}

test('changes that wait for one not sent yet are kept, asked for and applied as without a split', () => {
  let waited = 0
  for (const seed of SEEDS) {
    const pick = random(seed), { mine, theirs, changes } = history(pick)
    const doc = sameReceives(mine, inMessages(changes, pick), `waiting ${seed}`, ({ missing }) => { if (missing.length) waited++ })
    assert.deepEqual(A.getMissingDeps(doc, []), [])
    assert.deepEqual(A.getHeads(doc), A.getHeads(A.merge(A.load(mine, as('bb')), theirs)))
  }
  assert.ok(waited > ROUNDS / 2, `${waited} messages left changes waiting`)
})

test('a message with a refused change is refused whole, wherever the change stands', () => {
  let refused = 0
  for (const seed of SEEDS) {
    const pick = random(seed), { saved, mine, changes } = history(pick)
    if (changes.length < 3) continue
    // The receiver holds another change with the actor and sequence number of one in the message: the machine that made
    // both was restored from a copy taken before the first.
    const at = pick(changes.length), twin = readChanges(changes[at], 1)[0]
    let restored = A.load(saved, { ...signedAs(machineKey.publicKey), actor: twin.actor })
    if (at) restored = A.loadIncremental(restored, packed(changes.slice(0, at)))
    restored = change(restored, doc => { doc.map.twin = randomUUID() })
    assert.equal(A.decodeChange(A.getLastLocalChange(restored)).seq, twin.seq)
    const other = A.merge(A.load(mine, as('bb')), restored)
    const before = A.getHeads(other)
    const doc = sameReceives(saveBoard(other), [packed(changes)], `refused ${seed}`, ({ error }) => {
      assert.match(error, new RegExp(`duplicate seq ${twin.seq} found for actor ${twin.actor}`))
      refused++
    })
    assert.deepEqual(A.getHeads(doc), before)
    // The document goes on: a later message is received.
    const later = change(A.clone(doc, { actor: actor('ee') }), draft => { draft.map.later = randomUUID() })
    sameReceives(saveBoard(other), [packed(changes), lastSigned(later, machineKey)], `after ${seed}`)
    // Nor does it matter what waits when the change is refused.
    sameReceives(saveBoard(other), inMessages(changes, pick), `refused while others wait ${seed}`)
  }
  assert.ok(refused > ROUNDS / 2, `${refused} messages were refused`)
})

test('a message with a damaged change, or a whole document, is received as without a split', () => {
  for (const seed of SEEDS) {
    const pick = random(seed), { mine, theirs, changes } = history(pick)
    if (!changes.length) continue
    const damaged = changes.map(change => new Uint8Array(change)), victim = damaged[pick(damaged.length)]
    victim[victim.length - 1 - pick(20)] ^= 0xff
    sameReceives(mine, [packed(damaged), packed(changes)], `damaged ${seed}`)
    sameReceives(mine, [A.save(theirs)], `document ${seed}`)
  }
})

/** Runs support/received-batch-process.js in its own process: what one received batch did to its memory, in MB. */
const batch = async (...args) => JSON.parse((await run(process.execPath, [fileURLToPath(new URL('../support/received-batch-process.js', import.meta.url)), ...args], { timeout: 120_000 })).stdout.trim().split('\n').at(-1))

describe('the memory one received batch takes', { concurrency: true }, () => {
  it('a few hundred changes received at once take little memory, on a document just opened', { timeout: 150_000 }, async () => {
    const { grewMb, changes, events, saved } = await batch('300')
    assert.equal(changes, 300)
    assert.deepEqual(events, ['heads-changed', 'change'], 'one receive, as its listeners see it')
    assert.equal(saved, true, 'the received changes were saved')
    // Up to 93 MB in 7 runs, and 1,494 without the split.
    assert.ok(grewMb < 200, `memory grew by ${grewMb} MB`)
  })

  it('a few hundred waiting changes are released with little memory', { timeout: 150_000 }, async () => {
    const { grewMb, changes, saved } = await batch('300', 'waiting')
    assert.equal(changes, 300)
    assert.equal(saved, true)
    assert.ok(grewMb < 60, `memory grew by ${grewMb} MB`)
  })

  it('a few hundred records take little memory when another machine sent as many from the same time', { timeout: 150_000 }, async () => {
    const { grewMb, saved } = await batch('300', 'apart')
    assert.equal(saved, true)
    // 30 to 125 MB in some 30 runs, and 340 or more without the split.
    assert.ok(grewMb < 200, `memory grew by ${grewMb} MB`)
  })

  it('a few hundred comments take little memory on a document with the maps and records of a board', { timeout: 150_000 }, async () => {
    const { grewMb, saved } = await batch('300', 'board')
    assert.equal(saved, true)
    // Up to 69 MB in 3 runs, and 531 without the split.
    assert.ok(grewMb < 200, `memory grew by ${grewMb} MB`)
  })
})
