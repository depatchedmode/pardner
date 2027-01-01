import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createPublicKey, verify } from 'node:crypto'
import * as A from '@automerge/automerge'
import { generateMachineKey } from '../lib/machine-key.js'
import { authorOf, changeSigned, madeFor, pack, provenBy, readChanges, signDrafts, signedAs } from '../lib/signed-board.js'
import { BUNDLE, PROOF, frames, isIntact } from '../lib/stored-chunks.js'
import { ChangeEncoder, proofFrame } from '../support/change-encoder.js'

// A board's changes are signed through Automerge (lib/signed-board.js). Automerge packs older changes into bundles, which
// carry one signature for a run of changes, so each rule is checked for a loose change and for a bundle.

const empty = key => A.init(signedAs(key.publicKey))
const board = key => changeSigned(empty(key), key, doc => { doc.notes = {} })
const opened = (key, ...parts) => A.loadIncremental(empty(key), new Uint8Array(Buffer.concat(parts)))
const hashes = doc => A.getChangesMetaSince(doc, []).map(meta => meta.hash).sort()

/** A board two machines wrote in turn, until Automerge packs what it has so far into one bundle, which a hash starting with a zero byte ends. */
function bundled(one, two) {
  let doc = board(one), other = A.load(A.save(doc), signedAs(two.publicKey))
  for (let index = 0; index < 10 || !A.getHeads(doc)[0].startsWith('00'); index++) {
    if (index % 2) { other = changeSigned(other, two, d => { d.notes[index] = index }); doc = A.merge(doc, other) }
    else { doc = changeSigned(doc, one, d => { d.notes[index] = index }); other = A.merge(other, doc) }
  }
  return doc
}

test('a change’s signature covers its hash, under the key of the machine that made it, and an unsigned change is never given out', () => {
  const key = generateMachineKey()
  let doc = board(key)
  const before = A.getHeads(doc)
  doc = A.change(doc, d => { d.notes.a = 1 })
  assert.equal(A.saveSince(doc, before).length, 0, 'unsigned, it stays here')
  doc = signDrafts(doc, key)
  const [hash] = A.getHeads(doc), bytes = A.saveSince(doc, before), [change] = readChanges(bytes, 10)
  assert.equal(change.hash, hash)
  assert.equal(A.getChangesMetaSince(doc, before)[0].author, authorOf(key.publicKey))
  const signature = change.proof.subarray(-64), any = () => true
  const publicKey = createPublicKey({ key: { kty: 'OKP', crv: 'Ed25519', x: key.publicKey }, format: 'jwk' })
  assert.ok(verify(null, Buffer.concat([Buffer.from('automerge-change-signature-v1'), Buffer.from(hash, 'hex')]), publicKey, signature))
  assert.ok(provenBy(key.publicKey, [change], any).has(hash))
  assert.equal(provenBy(key.publicKey, [change], () => false).size, 0)
  assert.equal(provenBy(generateMachineKey().publicKey, [change], any).size, 0)
  assert.equal(provenBy(key.publicKey, [{ ...change, proof: null }], any).size, 0)
})

test('the changes peers send are read from loose changes and bundles alike, up to a limit', () => {
  const one = generateMachineKey(), two = generateMachineKey()
  const packed = bundled(one, two), doc = changeSigned(packed, one, d => { d.notes.last = true })
  const bytes = A.saveSince(doc, []), types = [...frames(bytes)].map(({ type }) => type)
  assert.ok(types.includes(BUNDLE))
  assert.equal(types.filter(type => type === PROOF).length, types.filter(type => type !== PROOF).length)
  const changes = readChanges(bytes, Infinity)
  assert.deepEqual(changes.map(change => change.hash).sort(), hashes(doc))
  const authors = new Map(A.getChangesMetaSince(doc, []).map(meta => [meta.hash, meta.author]))
  for (const signer of [one, two]) {
    const made = change => authors.get(change.hash) === authorOf(signer.publicKey), proven = provenBy(signer.publicKey, changes, made)
    assert.ok(changes.filter(made).every(({ hash }) => proven.has(hash)), 'signed by the machine that made it')
    assert.equal(provenBy(signer.publicKey, changes, change => !made(change)).size, 0, 'and by no other')
  }
  assert.equal(readChanges(bytes, 3).length, 3)
  assert.throws(() => readChanges(bytes.subarray(0, -1), Infinity))
  assert.ok(isIntact(bytes))
})

test('a change made in another machine’s name is refused, loose or in a bundle, whoever signs on top of it', () => {
  const victim = generateMachineKey(), attacker = generateMachineKey(), reader = generateMachineKey()
  const doc = bundled(victim, attacker), genuine = A.saveSince(doc, [])
  const [plain] = A.applyChanges(A.init(), A.getAllChanges(doc))
  // A change that names the victim as its author, and the attacker's own signed change on top of it.
  const forger = new ChangeEncoder(plain, 'cd'.repeat(16), { key: victim })
  forger.op({ action: 'set', obj: forger.root('notes'), key: 'forged', value: 'never written by the victim' })
  const [forged] = frames(forger.encode().bytes), { hash } = forger.encode()
  const [held] = A.applyChanges(A.clone(plain), [forged.bytes])
  const onTop = attempt => {
    const encoder = new ChangeEncoder(held, 'ef'.repeat(16), { key: attacker, time: attempt })
    encoder.op({ action: 'set', obj: encoder.root('notes'), key: 'top', value: 'signed by the attacker' })
    return encoder.encode()
  }
  const loose = onTop(1)
  for (const parts of [[forged.bytes], [forged.bytes, loose.bytes], [forged.bytes, proofFrame([[hash, attacker]])], [forged.bytes, proofFrame([[hash, attacker]]), loose.bytes]]) {
    assert.throws(() => opened(reader, genuine, ...parts), /proof|unauthenticated/)
  }
  // A bundle must end in a hash that starts with a zero byte, so the attacker tries until one does.
  let end = loose
  for (let attempt = 2; !end.hash.startsWith('00'); attempt++) end = onTop(attempt)
  const [all] = A.applyChanges(A.clone(held), [[...frames(end.bytes)][0].bytes])
  const start = A.getHeads(doc)[0], bundle = A.saveBundle(all, [hash, end.hash])
  const signed = { hash, key: attacker }
  for (const proofs of [[[end.hash, attacker]], [[end.hash, attacker], [signed.hash, signed.key]], [[end.hash, attacker], [start, victim]]]) {
    assert.throws(() => opened(reader, genuine, bundle, proofFrame(proofs)), /valid signature for required change/)
  }
  // The same bundle is taken when the victim did sign: only the signature was missing.
  const taken = opened(reader, genuine, bundle, proofFrame([[hash, victim], [end.hash, attacker]]))
  assert.equal(String(taken.notes.forged), 'never written by the victim')
})

test('reading a hostile message takes time and memory in proportion to its size', () => {
  const key = generateMachineKey(), other = generateMachineKey(), junk = Buffer.alloc(100_000)
  // By chance, the first bundle can hold only a few changes.
  let bundle
  do [bundle] = frames(A.saveSince(bundled(key, other), [])); while (readChanges(bundle.bytes, Infinity).length <= 5)
  const proof = Buffer.concat([bundle.bytes.subarray(0, 8), Buffer.from([PROOF, 0xa0, 0x8d, 0x06]), junk])
  // One proof follows what it covers. Any more are skipped, and every change shares the one.
  const changes = readChanges(Buffer.concat([bundle.bytes, proof, proof]), Infinity)
  assert.ok(changes.length > 5)
  assert.equal(new Set(changes.map(change => change.proof)).size, 1)
  assert.equal(changes[0].proof.length, junk.length)
  // Thousands of changes with false signatures: only the newest 100 are checked, and a true one among those still counts.
  const many = Array.from({ length: 10_000 }, (_, index) => ({ actor: 'ab', seq: index + 1, hash: index.toString(16).padStart(64, '0'), deps: [] }))
  const signed = (change, by) => ({ ...change, proof: [...frames(proofFrame([[change.hash, by]]))][0].content })
  const proven = [...many.slice(0, -50).map(change => signed(change, other)), signed(many.at(-50), key), ...many.slice(-49).map(change => signed(change, other))]
  const start = performance.now()
  assert.deepEqual([...provenBy(key.publicKey, proven, () => true)], [many.at(-50).hash])
  assert.ok(performance.now() - start < 500, 'the other 9,900 are not checked')
  // Nor do a machine's other changes use up the checks, however many it signed: they do not build on the one in question.
  const asked = signed(many[0], key), others = many.slice(1, 500).map(change => signed(change, key))
  assert.ok(provenBy(key.publicKey, [asked, ...others], () => true, [asked]).has(asked.hash))
  // A later change that builds on it proves it.
  const later = signed({ ...many[501], deps: [asked.hash] }, key)
  assert.ok(provenBy(key.publicKey, [{ ...asked, proof: null }, ...others, later], () => true, [asked]).has(asked.hash))
  // A proof with more signatures than there are changes is not read, and neither are frames without end.
  assert.ok(readChanges(Buffer.concat([bundle.bytes, proof]), 100).every(change => change.proof === null))
  const filler = Array(30).fill([...frames(proofFrame([]))][0].bytes)
  assert.deepEqual(readChanges(Buffer.concat([...filler, bundle.bytes]), 10), [])
})

test('a board thousands of actors wrote side by side is merged and packed, and keeps every change', () => {
  const key = generateMachineKey(), base = board(key), since = A.getHeads(base), parts = []
  for (let index = 0; index < 1000; index++) parts.push(A.saveSince(changeSigned(A.clone(base, {}), key, doc => { doc.notes[index] = index }), since))
  const wide = A.loadIncremental(A.load(A.save(base), signedAs(key.publicKey)), new Uint8Array(Buffer.concat(parts)))
  assert.ok(A.getFragmentMetadata(wide, 0).length > 900)
  const packed = pack(wide, key, 'a project')
  assert.ok(A.getChangesMetaSince(packed, A.getHeads(wide)).every(({ message }) => madeFor('a project', message)))
  assert.match(A.getHeads(packed).join(), /^00[0-9a-f]{62}$/)
  assert.equal(A.stats(packed).numChanges, 1003, 'two changes do it')
  assert.equal(A.getFragmentMetadata(packed, 0).length, 0)
  assert.equal(Object.keys(A.load(A.saveSince(packed, []), signedAs(key.publicKey)).notes).length, 1000)
})
