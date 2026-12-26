import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createHash, createPublicKey, randomBytes, verify } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import * as A from '@automerge/automerge'
import { CHANGE_DOMAIN, SHARDS, actorPrefix, createSignaturesData, machineActor, machinePrefix, shardOf, signChange, signaturesDocumentUrl,
  storedSignatures, verifyChange } from '../lib/change-signatures.js'
import { changesInMessage } from '../lib/attribution.js'
import { generateMachineKey } from '../lib/machine-key.js'
import { canonical } from '../lib/workspace-schema.js'
import { DERIVATION_VERSION } from '../lib/change-log.js'
import { SIGNATURE_CACHE_FILE, SignatureCache } from '../lib/signature-cache.js'

const projectId = createHash('sha256').update('project').digest('hex')

test('a change signature covers the domain, the project and the raw change hash, and is deterministic', () => {
  const key = generateMachineKey(), other = generateMachineKey()
  const doc = A.change(A.from({ a: 1 }, { actor: machineActor(key) }), d => { d.a = 2 })
  const [hash] = A.getHeads(doc)
  const signature = signChange(key, projectId, hash)
  assert.equal(signature.length, 64)
  assert.deepEqual(signChange(key, projectId, hash), signature, 'Ed25519 gives the same bytes again, so a writer can re-create an entry')
  assert.ok(verifyChange(key.publicKey, projectId, hash, signature))
  assert.equal(verifyChange(other.publicKey, projectId, hash, signature), false, 'only under the signing machine’s key')
  assert.equal(verifyChange(key.publicKey, createHash('sha256').update('other').digest('hex'), hash, signature), false, 'bound to its project')
  assert.equal(verifyChange(key.publicKey, projectId, A.getHeads(A.from({ b: 1 }))[0], signature), false, 'bound to its change')
  assert.equal(verifyChange(key.publicKey, projectId, hash, signature.slice(0, 63)), false)
  // The signed message is exactly the domain label, the project ID's 32 bytes and the change hash's 32 bytes.
  const raw = Buffer.concat([Buffer.from(CHANGE_DOMAIN), Buffer.from(projectId, 'hex'), Buffer.from(hash, 'hex')])
  const publicKey = createPublicKey({ key: { kty: 'OKP', crv: 'Ed25519', x: key.publicKey }, format: 'jwk' })
  assert.ok(verify(null, raw, publicKey, signature))
  assert.throws(() => signChange(key, projectId, 'not-a-hash'))
})

test('a machine actor is its 16-byte digest and 8 fresh bytes; the signer is read from the prefix', () => {
  const key = generateMachineKey()
  const [first, second] = [machineActor(key), machineActor(key)]
  assert.match(first, /^[a-f0-9]{48}$/)
  assert.notEqual(first, second, 'each load draws a new suffix')
  assert.equal(actorPrefix(first), machinePrefix(key.publicKey))
  assert.equal(actorPrefix(first), key.actorIdPrefix.toString('hex'))
  assert.equal(actorPrefix('ab'.repeat(16)), null, 'a random 16-byte Automerge actor names no machine')
  assert.equal(actorPrefix(undefined), null)
})

test('the signature document’s URL is derived from the project ID alone, and it is created with every shard', () => {
  assert.equal(signaturesDocumentUrl(projectId), signaturesDocumentUrl(projectId))
  assert.notEqual(signaturesDocumentUrl(projectId), signaturesDocumentUrl(createHash('sha256').update('other').digest('hex')))
  assert.match(signaturesDocumentUrl(projectId), /^automerge:/)
  const data = createSignaturesData()
  assert.deepEqual(Object.keys(data).filter(key => key !== 'v').sort(), SHARDS)
  assert.equal(SHARDS.length, 256)
  const key = generateMachineKey(), hash = 'ab'.repeat(32)
  // Concurrent values for one entry are all returned, so a valid one hides behind no overwrite.
  let base = A.from(createSignaturesData())
  const good = A.change(A.clone(base), d => { d[shardOf(hash)][hash] = signChange(key, projectId, hash) })
  const junk = A.change(A.clone(base), d => { d[shardOf(hash)][hash] = new Uint8Array(randomBytes(64)) })
  base = A.merge(A.merge(base, good), junk)
  const values = storedSignatures(base, hash)
  assert.equal(values.length, 2)
  assert.ok(values.some(value => verifyChange(key.publicKey, projectId, hash, value)))
  assert.deepEqual(storedSignatures(base, 'cd'.repeat(32)), [])
})

test('the changes in a sync message are found when Automerge packs chunks together or sends a whole document', () => {
  let doc = A.from({ n: 0 }, { actor: 'ab'.repeat(24) })
  for (let index = 1; index <= 3; index++) doc = A.change(doc, d => { d.n = index })
  const metas = A.getChangesMetaSince(doc, []).map(({ actor, seq, hash }) => ({ actor, seq, hash }))
  // Runs the sync protocol between `peer` and `doc` and returns the changes found in `doc`'s messages.
  const reply = peer => {
    let [ours, theirs, mine, other] = [A.clone(doc), peer, A.initSyncState(), A.initSyncState()]
    const found = []
    for (let round = 0; round < 6; round++) {
      let message
      ;[other, message] = A.generateSyncMessage(theirs, other)
      if (message) [ours, mine] = A.receiveSyncMessage(ours, mine, message)
      ;[mine, message] = A.generateSyncMessage(ours, mine)
      if (!message) continue
      found.push(...changesInMessage(message))
      ;[theirs, other] = A.receiveSyncMessage(theirs, other, message)
    }
    return found
  }
  // To a peer that holds nothing: the whole document in one chunk.
  assert.deepEqual(reply(A.init()).sort((a, b) => a.seq - b.seq), metas)
  // To a peer that holds the first change: the rest, in whatever chunks Automerge chooses.
  const [partial] = A.applyChanges(A.init(), [A.getAllChanges(doc)[0]])
  const found = reply(partial)
  for (const meta of metas.slice(1)) assert.ok(found.some(change => canonical(change) === canonical(meta)), `change ${meta.seq} found`)
  assert.ok(found.every(change => metas.some(meta => canonical(meta) === canonical(change))))
  // Two change chunks back to back in one entry are both read.
  const [first, second] = A.getAllChanges(doc).slice(1, 3)
  const packed = A.encodeSyncMessage({ heads: [], need: [], have: [], changes: [new Uint8Array([...first, ...second])] })
  assert.deepEqual(changesInMessage(packed).map(change => change.seq), [2, 3])
})

test('reading a refused sync message stops at its change limit, whatever form its chunks take', () => {
  let doc = A.from({ n: 0 }, { actor: 'ab'.repeat(24) })
  for (let index = 1; index <= 9; index++) doc = A.change(doc, d => { d.n = index })
  const all = A.getAllChanges(doc)
  // A whole-document chunk holding ten changes counts each of them against the limit.
  const whole = A.encodeSyncMessage({ heads: [], need: [], have: [], changes: [A.save(doc)] })
  assert.equal(changesInMessage(whole).length, 10)
  assert.equal(changesInMessage(whole, 3).length, 3, 'a whole-document chunk is cut at the limit')
  // A limit reached inside one entry ends the reading: no later entry, chunk or document is read.
  const entries = A.encodeSyncMessage({ heads: [], need: [], have: [], changes: [new Uint8Array([...all[1], ...all[2]]), A.save(doc), all[3]] })
  assert.deepEqual(changesInMessage(entries, 2).map(change => change.seq), [2, 3])
  assert.equal(changesInMessage(entries, 4).length, 4, 'a document chunk after earlier changes gets only what is left of the limit')
  // An entry that is not an Automerge chunk after the limit is reached is never looked at.
  const junkAfter = A.encodeSyncMessage({ heads: [], need: [], have: [], changes: [all[1], new Uint8Array([1, 2, 3])] })
  assert.deepEqual(changesInMessage(junkAfter, 1).map(change => change.seq), [2])
})

test('the signature cache only grows, belongs to one project, is private, and survives reopening', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'pardner-signature-cache-'))
  const path = join(directory, SIGNATURE_CACHE_FILE)
  try {
    const key = generateMachineKey(), hash = 'ab'.repeat(32)
    const entry = { hash, machineId: key.machineId, signature: signChange(key, projectId, hash) }
    let cache = new SignatureCache(path, projectId)
    assert.equal(cache.add([entry, entry]), 1)
    assert.equal(cache.add([{ ...entry, signature: new Uint8Array(64) }]), 0, 'an entry held is kept as it was')
    assert.throws(() => cache.add([{ hash: 'nope', machineId: key.machineId, signature: entry.signature }]))
    cache.close()
    assert.equal((await stat(path)).mode & 0o777, 0o600)
    cache = new SignatureCache(path, projectId)
    assert.deepEqual(Buffer.from(cache.get(hash).signature), Buffer.from(entry.signature))
    assert.equal(cache.get(hash).machineId, key.machineId)
    cache.close()
    const database = new DatabaseSync(path)
    assert.throws(() => database.exec('DELETE FROM signatures'), /only grow/)
    assert.throws(() => database.exec("UPDATE signatures SET machine_id = 'x'"), /only grow/)
    database.close()
    assert.throws(() => new SignatureCache(path, createHash('sha256').update('other').digest('hex')), { code: 'WORKSPACE_MISMATCH' })
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test('the signature cache keeps equivocation reports and the signatures that prove them across reopening, and they only grow', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'pardner-signature-reports-'))
  const path = join(directory, SIGNATURE_CACHE_FILE)
  try {
    const report = { document: 'board', actor: 'ab'.repeat(24), seq: 3, hashes: ['cd'.repeat(32), 'ef'.repeat(32)], machineId: null }
    const proof = new Uint8Array(64).fill(7)
    let cache = new SignatureCache(path, projectId)
    cache.addEquivocation('board:a:3', report)
    cache.addEquivocation('board:a:3', { ...report, seq: 4 })
    cache.addEquivocationProof('board:a:3', report.hashes[0], proof)
    cache.addEquivocationProof('board:a:3', report.hashes[0], new Uint8Array(64))
    assert.throws(() => cache.addEquivocationProof('board:a:3', 'not-a-hash', proof), /Invalid equivocation proof/)
    cache.close()
    cache = new SignatureCache(path, projectId)
    assert.deepEqual(cache.equivocations(100), [['board:a:3', report]], 'the first report under a key is kept as it was')
    assert.deepEqual([...cache.equivocationProofs('board:a:3')], [[report.hashes[0], proof]], 'the first proof of a change is kept as it was')
    cache.close()
    const database = new DatabaseSync(path)
    assert.throws(() => database.exec('DELETE FROM equivocations'), /only grow/)
    assert.throws(() => database.exec("UPDATE equivocations SET report = '{}'"), /only grow/)
    assert.throws(() => database.exec('DELETE FROM equivocation_proofs'), /only grow/)
    assert.throws(() => database.exec("UPDATE equivocation_proofs SET hash = 'x'"), /only grow/)
    database.close()
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test('the signature cache keeps the Activity entry derived from each change, by change hash and derivation version, and it only grows', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'pardner-signature-derived-'))
  const path = join(directory, SIGNATURE_CACHE_FILE)
  try {
    const one = 'ab'.repeat(32), two = 'cd'.repeat(32)
    const entry = hash => ({ v: DERIVATION_VERSION, hash, kind: 'operation', time: 1, ops: 3, key: 'op-x', event: { text: hash.slice(0, 4) } })
    let cache = new SignatureCache(path, projectId)
    cache.addDerived([[one, entry(one)], [two, entry(two)]])
    cache.addDerived([[two, { ...entry(two), kind: 'unrecognised' }]])
    assert.throws(() => cache.addDerived([['not-a-hash', entry('not-a-hash')]]))
    assert.throws(() => cache.addDerived([[one, entry(two)]]), /Invalid derived entry/)
    cache.close()
    cache = new SignatureCache(path, projectId)
    assert.deepEqual(cache.derivedEntries(new Set([one, two])).sort(), [[one, entry(one)], [two, entry(two)]], 'the first entry of a change is kept as it was')
    assert.deepEqual(cache.derivedEntries(new Set([one])), [[one, entry(one)]], 'only the changes asked about are read')
    cache.close()
    const database = new DatabaseSync(path)
    // An entry of another derivation version is not read: that change is derived again.
    database.prepare('INSERT INTO derived (hash, version, entry) VALUES (?, ?, ?)').run('ef'.repeat(32), DERIVATION_VERSION + 1, '{}')
    assert.throws(() => database.exec('DELETE FROM derived'), /only grow/)
    assert.throws(() => database.exec("UPDATE derived SET entry = '{}'"), /only grow/)
    database.close()
    cache = new SignatureCache(path, projectId)
    assert.deepEqual(cache.derivedEntries(new Set(['ef'.repeat(32)])), [])
    cache.close()
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test('SignatureCache.evidence() is order-independent across insertion order and reopen, and distinguishes same-size stores', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'pardner-signature-evidence-'))
  try {
    const keyA = generateMachineKey(), keyB = generateMachineKey()
    const entries = Array.from({ length: 12 }, (_, index) => {
      const hash = index.toString(16).padStart(64, '0')
      const signer = index % 2 ? keyA : keyB
      return { hash, machineId: signer.machineId, signature: signChange(signer, projectId, hash) }
    })
    const pathA = join(directory, 'a.sqlite'), pathB = join(directory, 'b.sqlite'), pathC = join(directory, 'c.sqlite')
    const cacheA = new SignatureCache(pathA, projectId)
    const cacheB = new SignatureCache(pathB, projectId)
    const cacheC = new SignatureCache(pathC, projectId)
    const emptyDigest = cacheA.evidence()
    assert.match(emptyDigest, /^[a-f0-9]{64}$/)
    assert.equal(cacheB.evidence(), emptyDigest)
    for (const entry of entries) cacheA.add([entry])
    cacheB.add([...entries].reverse())
    const digestA = cacheA.evidence()
    assert.notEqual(digestA, emptyDigest)
    assert.equal(cacheB.evidence(), digestA, 'same entries added in different order produce the same evidence digest')
    // Same size, one byte different in one signature.
    const altered = entries.map((entry, index) => {
      if (index !== 0) return entry
      const signature = new Uint8Array(entry.signature)
      signature[0] ^= 1
      return { ...entry, signature }
    })
    cacheC.add(altered)
    assert.equal(cacheC.size, cacheA.size)
    assert.notEqual(cacheC.evidence(), digestA, 'same-size cache with different signature bytes produces a different digest')
    cacheA.close(); cacheB.close(); cacheC.close()
    const reopened = new SignatureCache(pathA, projectId)
    try {
      assert.equal(reopened.evidence(), digestA, 'reopened cache produces the exact same evidence digest')
    } finally { reopened.close() }
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test('SignatureCache.derivedEntries() returns identical results via PK lookup and full scan, including edge cases', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'pardner-signature-derived-lookup-'))
  const path = join(directory, SIGNATURE_CACHE_FILE)
  try {
    const cache = new SignatureCache(path, projectId)
    const rows = []
    for (let index = 0; index < 600; index++) {
      const hash = index.toString(16).padStart(64, '0')
      rows.push([hash, { v: DERIVATION_VERSION, hash, kind: 'operation', time: index, ops: 2, key: `op-${index}`, event: { index } }])
    }
    cache.addDerived(rows)
    // Inject one corrupted JSON row and one non-matching version row.
    const brokenHash = 'fe'.repeat(32)
    cache.database.prepare('INSERT INTO derived (hash, version, entry) VALUES (?, ?, ?)').run(brokenHash, DERIVATION_VERSION, '{broken')
    cache.database.prepare('INSERT INTO derived (hash, version, entry) VALUES (?, ?, ?)').run('fd'.repeat(32), DERIVATION_VERSION + 1, '{}')

    assert.deepEqual(cache.derivedEntries(new Set()), [])
    const smallWanted = new Set([rows[0][0], rows[299][0], rows[599][0], brokenHash, 'fd'.repeat(32), 'not-a-hash', 'aa'.repeat(32)])
    const small = cache.derivedEntries(smallWanted).sort((a, b) => a[0].localeCompare(b[0]))
    assert.deepEqual(small, [rows[0], rows[299], rows[599]])

    const largeWanted = new Set([...rows.slice(0, 550).map(([hash]) => hash), brokenHash, 'not-a-hash'])
    const large = cache.derivedEntries(largeWanted).sort((a, b) => a[0].localeCompare(b[0]))
    assert.equal(large.length, 550)
    assert.deepEqual(large[0], rows[0])
    assert.deepEqual(large[549], rows[549])

    const all = cache.derivedEntries().sort((a, b) => a[0].localeCompare(b[0]))
    assert.equal(all.length, 600)
    cache.close()
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})
