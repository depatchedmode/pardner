import { test } from 'node:test'
import assert from 'node:assert/strict'
import { compatibleHubNote, HUB_NOTE_DOMAIN, HUB_NOTE_MAX_BYTES, hubNoteAddress, signHubNote, verifyHubNote } from '../lib/hub-note.js'
import { generateMachineKey } from '../lib/machine-key.js'
import { MEMBERSHIP_DOMAIN, verifyRecord } from '../lib/membership.js'
import { canonical } from '../lib/workspace-schema.js'

const projectId = 'a'.repeat(64)
const fields = { projectId, number: 1, address: 'https://hub.example.test:8443', startsAt: 1000, expiresAt: 2000 }

// A different implementation can sign anything, including a note this builder would refuse.
function signed(key, note, changes, domain = HUB_NOTE_DOMAIN) {
  const { signature, ...body } = { ...note, ...changes }
  return { ...body, signature: key.sign(domain, Buffer.from(canonical(body))).toString('base64url') }
}

test('a hub signs a project-bound promise with separate services and no membership authority', () => {
  const key = generateMachineKey()
  const note = signHubNote(key, { ...fields, enrollment: true })
  assert.equal(note.signer, key.machineId)
  assert.deepEqual(note.services, { store: true, forward: true, enrollment: true, leases: false })
  assert.equal(note.promise.authority, 'none')
  assert.equal(note.promise.reads, 'everything')
  assert.equal(note.promise.acknowledge, 'after-disk-barrier')
  assert.equal(note.limits.hubNoteBytes, HUB_NOTE_MAX_BYTES)
  assert.ok(Buffer.byteLength(canonical(note)) <= HUB_NOTE_MAX_BYTES)
  assert.deepEqual(verifyHubNote(JSON.parse(canonical(note)), projectId), { valid: true })
  assert.ok(compatibleHubNote(note))
  assert.equal(verifyRecord(note, projectId, key.machineId).valid, false)
  assert.equal(verifyHubNote(note, 'b'.repeat(64)).valid, false)
  const other = generateMachineKey()
  for (const changed of [
    { ...note, signer: other.machineId }, signed(other, note, {}), signed(key, note, {}, MEMBERSHIP_DOMAIN),
    { ...note, address: 'https://other.example.test' }, { ...note, number: 2 }, { ...note, expiresAt: 3000 },
    { ...note, signature: note.signature + '=' }, { ...note, limits: { ...note.limits, proofBytes: 1 } },
  ]) assert.equal(verifyHubNote(changed, projectId).valid, false)
})

test('a signed protocol mismatch is authentic but incompatible before dialing', () => {
  const key = generateMachineKey()
  const note = signHubNote(key, fields)
  for (const name of ['sync', 'download', 'records']) {
    const next = signed(key, note, { versions: { ...note.versions, [name]: note.versions[name] + 1 } })
    assert.ok(verifyHubNote(next, projectId).valid)
    assert.equal(compatibleHubNote(next), false)
  }
})

test('only a canonical HTTPS origin can appear as an address, private contact details stay local', () => {
  const key = generateMachineKey()
  const note = signHubNote(key, { ...fields, address: null })
  assert.ok(verifyHubNote(note, projectId).valid)
  assert.equal(hubNoteAddress(fields.address), fields.address)
  for (const address of [
    'http://hub.example.test', 'https://hub.example.test/', 'https://user@hub.example.test', 'https://hub.example.test:443',
    'https://hub.example.test/path', 'https://hub.example.test?query', 'https://hub.example.test#fragment',
    'https://127.0.0.1:33333', 'https://localhost:33333', 'https://[::1]', 'https://[::ffff:7f00:1]', 'invalid',
  ]) {
    assert.equal(hubNoteAddress(address), null)
    assert.throws(() => signHubNote(key, { ...fields, address }))
    assert.equal(verifyHubNote(signed(key, note, { address }), projectId).valid, false)
  }
})

test('retirement names at most one other machine and leaves no active services', () => {
  const key = generateMachineKey(), successor = generateMachineKey().machineId
  const retired = { ...fields, number: 2, retired: true, successor, expiresAt: null }
  const note = signHubNote(key, { ...retired, enrollment: true, leases: true })
  assert.ok(verifyHubNote(note, projectId).valid)
  assert.equal(note.successor, successor)
  assert.equal(note.promise, null)
  assert.ok(Object.values(note.services).every(value => value === false))
  assert.throws(() => signHubNote(key, { ...fields, successor }))
  assert.throws(() => signHubNote(key, { ...retired, successor: key.machineId }))
  assert.throws(() => signHubNote(key, { ...retired, expiresAt: 2000 }))
  assert.equal(verifyHubNote(signed(key, note, { services: { ...note.services, leases: true } }), projectId).valid, false)
})

test('even a valid signer cannot introduce unknown fields, unsafe numbers, weaker promises or oversized notes', () => {
  const key = generateMachineKey()
  const note = signHubNote(key, fields)
  for (const patch of [
    { number: 0 }, { number: Number.MAX_SAFE_INTEGER + 1 }, { number: 1.1 }, { startsAt: -1 }, { expiresAt: fields.startsAt },
    { expiresAt: null }, { expiresAt: fields.startsAt + 14 * 86400000 + 1 }, { retired: 0 }, { v: 2 }, { kind: 'project.genesis' }, { person: 'unverified' },
    { promise: { ...note.promise, authority: 'owner' } }, { services: { ...note.services, forward: false } },
    { versions: { ...note.versions, sync: '2' } }, { limits: { ...note.limits, downloadBytes: 0 } },
    { limits: { ...note.limits, extra: 1 } },
  ]) assert.equal(verifyHubNote(signed(key, note, patch), projectId).valid, false)
  assert.match(verifyHubNote({ ...note, extra: 'x'.repeat(HUB_NOTE_MAX_BYTES) }, projectId).reason, /size limit/)
  const nested = Array.from({ length: 20 }).reduce(value => ({ nested: value }), null)
  assert.match(verifyHubNote({ ...note, nested }, projectId).reason, /nesting depth/)
})
