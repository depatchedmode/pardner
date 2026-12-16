import test from 'node:test'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import { syncBuiltinESMExports } from 'node:module'
import { mkdtemp, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { actorId } from '../lib/client-identity.js'
import { generateMachineKey } from '../lib/machine-key.js'
import { buildRecord, computeMembership, evaluateMembership, rememberValidRecords, verifyRecord } from '../lib/membership.js'
import { RECORD_STORE_FILE, RecordStore } from '../lib/record-store.js'
import { testGenesis } from '../support/genesis.js'
import { forge, permutations, shuffled, trustProject } from '../support/trust-records.js'

function fixture() {
  const p = trustProject(), member = generateMachineKey(), second = generateMachineKey()
  const memberId = p.person(member)
  const add = p.admit(p.owner, member)
  // Signed by the member's machine, so it can be stored only once the member's admission is.
  const pair = p.pair(member, second, memberId)
  return { ...p, member, memberId, second, add, pair }
}

const CERTIFICATIONS = new Set(['member.add', 'machine.add'])

/**
 * What a project accumulates, in the order it was written: people admitted by the owner, their profiles, a second
 * device and an agent machine each, agent names, and removals of machines and people. The newest record is an admission.
 */
function mixedHistory(people) {
  const p = trustProject()
  const records = [p.genesis, p.record(p.owner, 'profile', p.ownerId, { displayName: 'Owner', email: '' })]
  for (let i = 0; i < people; i++) {
    const key = generateMachineKey(), person = p.person(key), device = generateMachineKey(), agent = generateMachineKey()
    records.push(p.admit(p.owner, key, { role: i % 4 === 0 ? 'admin' : 'member' }), p.record(key, 'profile', person, { displayName: `Person ${i}`, email: '' }),
      p.pair(key, device, person), p.pair(key, agent, person, { agentsOnly: true }),
      buildRecord(agent, { projectId: p.projectId, kind: 'agent.name', subject: actorId(person, 'codex'), machineId: agent.machineId,
        displayName: `Agent ${i}`, harness: 'codex' }))
    if (i % 4 === 1) records.push(p.removeMachine(p.owner, device))
    if (i % 4 === 3) records.push(p.remove(p.owner, person))
  }
  records.push(p.admit(p.owner, generateMachineKey()))
  return { ...p, records }
}

/** Runs `take` and returns how many Ed25519 signatures it checked. */
function countVerifications(t, take) {
  const verify = t.mock.method(crypto, 'verify')
  syncBuiltinESMExports()
  try {
    take()
    return verify.mock.callCount()
  } finally {
    t.mock.restoreAll()
    syncBuiltinESMExports()
  }
}

/** A welcome taken as the sync socket takes it: check the offered records with the saved ones, save them, check the saved set. */
function takeWelcome(store, records) {
  const offered = store.membershipWith(records)
  const { refused } = store.admit(records)
  return { offered, refused, saved: store.membership() }
}

test('the record store saves a batch whose records authorize each other, in any order, and keeps it across reopen', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'pardner-record-store-'))
  const path = join(directory, RECORD_STORE_FILE)
  try {
    const f = fixture()
    for (const [index, batch] of [[f.pair, f.add, f.genesis], [f.genesis, f.add, f.pair]].entries()) {
      const store = new RecordStore(join(directory, `${index}.sqlite`), f.projectId)
      const { accepted, refused } = store.admit(batch)
      assert.deepEqual(refused, [])
      assert.equal(accepted.length, 3)
      assert.equal(store.membership().machines.length, 3)
      store.close()
    }
    let store = new RecordStore(path, f.projectId)
    store.admit([f.genesis, f.add])
    assert.deepEqual(store.admit([f.genesis, f.add]), { accepted: [], refused: [] }, 'stored records are not admitted twice')
    store.close()
    assert.equal((await stat(path)).mode & 0o777, 0o600)
    store = new RecordStore(path, f.projectId)
    assert.deepEqual(store.get(f.add.recordId), f.add)
    assert.equal(store.genesis().recordId, f.genesis.recordId)
    store.close()
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test('the record store refuses unverifiable records and new records from a machine it already holds as removed', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'pardner-record-store-'))
  try {
    const f = fixture()
    const store = new RecordStore(join(directory, RECORD_STORE_FILE), f.projectId)
    const reasons = records => Object.fromEntries(store.admit(records).refused.map(({ record, reason }) => [record?.recordId ?? 'none', reason]))
    assert.deepEqual(reasons([f.add]), { [f.add.recordId]: 'Signer is not a machine certified in this project' }, 'nothing counts before the genesis')
    store.admit([f.genesis])
    const forged = { ...f.add, displayName: 'Forged' }
    const elsewhere = testGenesis()
    const promotion = f.role(f.member, f.memberId, 'admin')
    // A certification without its machine's consent is never stored, so no peer's store ever holds it.
    const unconsented = forge(f.owner, f.pair, { joinRequest: f.add.joinRequest })
    assert.deepEqual(reasons([forged, elsewhere, 'not a record', unconsented]), {
      [forged.recordId]: 'Invalid signature', [elsewhere.recordId]: 'Wrong project', none: 'Wrong project',
      [unconsented.recordId]: 'The certified machine did not consent to this certification',
    })
    store.admit([f.add])
    // Authority is computed from the store, not filtered into it: a member's promotion of themself is kept and grants nothing.
    assert.deepEqual(reasons([promotion]), {})
    assert.equal(store.membership().people.find(person => person.id === f.memberId).role, 'member')
    assert.ok(store.membership().rejected.some(entry => entry.recordId === promotion.recordId))
    const removal = f.remove(f.owner, f.memberId)
    store.admit([removal])
    assert.deepEqual(reasons([f.pair]), { [f.pair.recordId]: 'Signer was removed before this record arrived' })
    assert.equal(store.size, 4)
    store.close()
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test('reconnect reuses saved membership only for the exact records on disk', () => {
  const f = fixture()
  const store = new RecordStore(':memory:', f.projectId)
  try {
    store.admit([f.genesis, f.add])
    const saved = store.membership()
    const received = JSON.parse(JSON.stringify([f.genesis, f.add]))
    assert.equal(store.membershipWith(received), saved, 'exact wire copies reuse the evaluated log')

    const altered = { ...f.add, displayName: 'Altered' }
    const withAlteration = store.membershipWith([altered])
    assert.ok(withAlteration.rejected.some(record => record.recordId === f.add.recordId && record.reason === 'Invalid signature'))
    assert.deepEqual(withAlteration.machines, saved.machines)

    const removal = f.remove(f.owner, f.memberId)
    assert.ok(store.membershipWith([...received, removal]).removedMachines.includes(f.member.machineId))
    assert.equal(store.membership(), saved, 'provisional evaluation leaves durable membership alone')
    store.admit([removal])
    assert.ok(store.membershipWith(received).removedMachines.includes(f.member.machineId), 'a repeated welcome cannot hide a saved removal')
  } finally { store.close() }
})

test('a log received at once keeps a removed admin’s earlier admissions in every order, and refuses that admin’s later records', () => {
  const p = trustProject(), admin = generateMachineKey(), member = generateMachineKey()
  const { genesis, projectId } = p
  const log = [genesis, p.admit(p.owner, admin, { role: 'admin' }), p.admit(admin, member), p.remove(p.owner, p.person(admin))]
  let expected
  for (const order of permutations(log)) {
    const store = new RecordStore(':memory:', projectId)
    assert.deepEqual(store.admit(order).refused, [])
    const { people, machines, removedPeople } = store.membership()
    expected ??= { people, machines, removedPeople }
    assert.deepEqual({ people, machines, removedPeople }, expected)
    store.close()
  }
  assert.deepEqual(expected.people.map(person => person.id).sort(), [p.person(member), p.ownerId].sort())
  assert.deepEqual(expected.removedPeople, [p.person(admin)])
  const store = new RecordStore(':memory:', projectId)
  store.admit(log)
  const late = p.admit(admin, generateMachineKey())
  assert.deepEqual(store.admit([late]).refused.map(entry => entry.reason), ['Signer was removed before this record arrived'])
  store.close()
})

test('the record store only grows and belongs to one project', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'pardner-record-store-'))
  const path = join(directory, RECORD_STORE_FILE)
  try {
    const f = fixture()
    const store = new RecordStore(path, f.projectId)
    store.admit([f.genesis, f.add])
    store.close()
    const database = new DatabaseSync(path)
    assert.throws(() => database.exec('DELETE FROM records'), /only grow/)
    assert.throws(() => database.exec("UPDATE records SET record = '{}'"), /only grow/)
    database.close()
    assert.throws(() => new RecordStore(path, testGenesis().projectId), { code: 'WORKSPACE_MISMATCH' })
    const reopened = new RecordStore(path, f.projectId)
    assert.equal(reopened.size, 2)
    reopened.close()
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test('the record store rejects excessive nesting before canonicalizing a supplied record', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'pardner-record-store-'))
  const p = trustProject()
  const store = new RecordStore(join(directory, RECORD_STORE_FILE), p.projectId)
  try {
    store.admit([p.genesis])
    let extra = null
    for (let i = 0; i < 10000; i++) extra = { child: extra }
    const record = { ...p.genesis, extra }
    const result = store.admit([record])
    assert.deepEqual(result.accepted, [])
    assert.equal(result.refused[0].reason, 'Record exceeds nesting depth limit')
    assert.equal(store.size, 1)
  } finally { store.close(); await rm(directory, { recursive: true, force: true }) }
})

test('a batch whose chain needs many passes checks each record’s signature once, beside records that never verify (#316)', t => {
  const p = trustProject()
  const links = [], changed = []
  let signer = p.owner
  for (let i = 0; i < 60; i++) {
    const key = generateMachineKey()
    links.push(p.pair(signer, key, p.ownerId))
    signer = key
    changed.push({ ...p.record(p.owner, 'profile', p.ownerId, { displayName: `Owner ${i}`, email: '' }), displayName: 'Changed' })
  }
  // The newest link first: each pass certifies one more signer, so the batch takes one pass per link.
  const batch = [p.genesis, ...changed, ...links.reverse()]
  const store = new RecordStore(':memory:', p.projectId)
  const verify = t.mock.method(crypto, 'verify')
  syncBuiltinESMExports()
  try {
    const { accepted, refused } = store.admit(batch)
    assert.equal(accepted.length, 61)
    assert.equal(refused.length, 60)
    assert.ok(refused.every(({ reason }) => reason === 'Invalid signature'))
    assert.ok(verify.mock.callCount() <= batch.length * 2, `${verify.mock.callCount()} signature checks for ${batch.length} records`)
  } finally {
    t.mock.restoreAll()
    syncBuiltinESMExports()
    store.close()
  }
})

test('a joining machine checks each signature in a welcome once (#316)', t => {
  const h = mixedHistory(20)
  // Each record's signature, and the consent each admission and pairing carries.
  const signatures = h.records.length + h.records.filter(record => CERTIFICATIONS.has(record.kind)).length
  const store = new RecordStore(':memory:', h.projectId)
  try {
    let welcome
    const checks = countVerifications(t, () => { welcome = takeWelcome(store, h.records) })
    assert.deepEqual(welcome.refused, [])
    assert.equal(store.size, h.records.length)
    assert.deepEqual(welcome.saved, welcome.offered)
    assert.ok(checks <= signatures, `${checks} signature checks for ${signatures} signatures`)
  } finally { store.close() }
})

test('a member lacking one record checks the signatures of that record alone when it takes a welcome (#316)', t => {
  const h = mixedHistory(20)
  const newest = h.records.at(-1)
  const store = new RecordStore(':memory:', h.projectId)
  try {
    assert.deepEqual(store.admit(h.records.slice(0, -1)).refused, [])
    store.membership()
    let welcome
    const checks = countVerifications(t, () => { welcome = takeWelcome(store, h.records) })
    assert.deepEqual(welcome.refused, [])
    assert.equal(store.get(newest.recordId).recordId, newest.recordId)
    assert.ok(welcome.saved.people.some(person => person.id === newest.subject))
    // The newest record is an admission: its signature and its machine's consent.
    assert.ok(checks <= 2, `${checks} signature checks for a welcome of ${h.records.length} records, one of them new`)
  } finally { store.close() }
})

test('remembering checked records changes nothing a store accepts or refuses, nor any membership (#316)', t => {
  const h = mixedHistory(8), elsewhere = mixedHistory(2), valid = h.records, owner = h.owner.machineId
  const profiles = valid.filter(record => record.kind === 'profile' && record.signer !== owner)
  const device = valid.find(record => record.kind === 'machine.add' && record.agentsOnly !== true).subject
  const hostile = [
    // Changed after signing: each keeps a valid record's ID and fails its signature.
    ...valid.filter((_, index) => index % 5 === 2).map(record => ({ ...record, note: 'changed' })),
    // A person's profile offered under another signer: claiming a certified machine of someone else, and validly
    // signed by the owner, who may not write it.
    ...profiles.map(record => ({ ...record, signer: device })), ...profiles.map(record => forge(h.owner, record)),
    ...elsewhere.records.slice(0, 6),
  ]
  const scope = { projectId: h.projectId }
  /** Everything a membership, a store and a record check report, the old way (`remember` off, three evaluations a welcome) or the new. */
  function run(remember) {
    const results = []
    for (const seed of [1, 2, 3]) {
      const evaluation = evaluateMembership(shuffled([...valid, ...hostile, ...valid.slice(0, 9)], seed), scope)
      results.push(evaluation.membership, evaluation.membership.removedMachines.map(id => evaluation.removalRecords(id, owner)))
    }
    results.push(computeMembership([...hostile, ...elsewhere.records]))
    for (const record of [...valid, ...hostile]) {
      for (const [projectId, signer] of [[h.projectId, record.signer], [h.projectId, owner], [h.projectId, device], [elsewhere.projectId, record.signer], [h.projectId, undefined]]) {
        results.push(verifyRecord(record, projectId, signer))
      }
    }
    const welcome = (store, records) => {
      const offered = remember ? store.membershipWith(records) : computeMembership([...store.all(), ...records], scope)
      const admitted = store.admit(records)
      const saved = remember ? store.membership() : evaluateMembership(store.all(), scope).membership
      results.push(offered, admitted, saved, store.all(), saved.removedMachines.map(id => store.removalRecords(id, owner)))
    }
    const half = Math.floor(valid.length / 2)
    const stores = [
      [shuffled([...valid, ...valid.slice(0, 9)], 4)],
      [valid.slice(0, -1), valid],
      [shuffled([...valid.slice(0, half), ...hostile], 5), shuffled([...valid, ...hostile], 6), [...valid].reverse(), valid],
    ]
    for (const welcomes of stores) {
      const store = new RecordStore(':memory:', h.projectId)
      try { for (const records of welcomes) welcome(store, records) } finally { store.close() }
    }
    return results
  }
  try {
    let old, cold, warm
    rememberValidRecords(false)
    const oldChecks = countVerifications(t, () => { old = run(false) })
    rememberValidRecords(true)
    cold = run(true)
    const warmChecks = countVerifications(t, () => { warm = run(true) })
    assert.deepEqual(cold, old)
    assert.deepEqual(warm, old)
    assert.ok(warmChecks < oldChecks / 2, `${warmChecks} signature checks remembering, ${oldChecks} without`)
  } finally { rememberValidRecords(true) }
})
