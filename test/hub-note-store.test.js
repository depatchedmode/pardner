import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { signHubNote } from '../lib/hub-note.js'
import { PROOF_MAX_RECORDS, proofExcess } from '../lib/machine-handshake.js'
import { generateMachineKey } from '../lib/machine-key.js'
import { mayAuthor } from '../lib/membership.js'
import { RECORD_STORE_FILE, RecordStore } from '../lib/record-store.js'
import { permutations, trustProject } from '../support/trust-records.js'

function signed(project, number, fields = {}, key = project.owner) {
  return signHubNote(key, { projectId: project.projectId, number, address: 'https://hub.example.test',
    startsAt: 1000, expiresAt: 2000, ...fields })
}

function open(t, project, path = ':memory:') {
  const records = new RecordStore(path, project.projectId)
  t.after(() => records.close())
  records.admit([project.genesis])
  return records
}

test('even more renewals than a membership proof can carry leave the proof unchanged', t => {
  const p = trustProject(), records = open(t, p)
  const proof = records.all(), membership = records.membership()
  const count = PROOF_MAX_RECORDS + 1
  for (let n = 1; n <= count; n++) assert.equal(records.hubNotes.admit(signed(p, n)).changed, true)
  assert.deepEqual(records.hubNotes.get(p.ownerId), [signed(p, count)])
  assert.deepEqual(records.hubNotes.signers(), [p.ownerId])
  assert.equal(records.size, 1)
  assert.deepEqual(records.all(), proof)
  assert.equal(records.membership(), membership)
  assert.equal(proofExcess(records.all()), null)
})

test('equal numbers preserve a deterministic pair of conflicts until a higher signed number arrives', t => {
  const p = trustProject()
  const offers = ['a', 'b', 'c'].map(name => signed(p, 2, { address: `https://${name}.example.test` }))
  const renewed = signed(p, 3)
  for (const order of permutations(offers)) {
    const notes = open(t, p).hubNotes
    for (const note of order) notes.admit(note)
    assert.deepEqual(notes.get(p.ownerId), offers.slice(0, 2))
    for (const note of [...order, signed(p, 1)]) assert.deepEqual(notes.admit(note), { changed: false })
    assert.deepEqual(notes.admit(renewed), { changed: true })
    assert.deepEqual(notes.get(p.ownerId), [renewed])
    assert.deepEqual(notes.admit(offers[0]), { changed: false })
  }
})

test('a note needs current membership, confers no authority and survives removal as a record', t => {
  const p = trustProject(), records = open(t, p), agent = generateMachineKey()
  const notes = records.hubNotes
  const claim = signed(p, 1, { enrollment: true }, agent)
  assert.match(notes.admit(claim).reason, /current project member/)
  assert.deepEqual(notes.signers(), [])
  records.admit([p.pair(p.owner, agent, p.ownerId, { agentsOnly: true })])
  const membership = records.membership()
  assert.equal(membership.machines.find(machine => machine.id === agent.machineId).agentsOnly, true)
  assert.deepEqual(notes.admit(claim), { changed: true })
  assert.equal(records.membership(), membership)
  assert.equal(mayAuthor(membership, p.admit(agent, generateMachineKey())), false)
  assert.deepEqual(notes.admit(signed(p, 5)), { changed: true })
  assert.deepEqual(notes.signers(), [p.ownerId, agent.machineId].sort())
  records.admit([p.removeMachine(p.owner, agent)])
  assert.match(notes.admit(signed(p, 2, {}, agent)).reason, /current project member/)
  assert.deepEqual(notes.get(agent.machineId), [claim])
  assert.deepEqual(notes.get(p.ownerId), [signed(p, 5)])
})

test('a failed write leaves the previous note intact and a saved retirement survives restart and replay', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'pardner-hub-notes-'))
  const path = join(directory, RECORD_STORE_FILE)
  try {
    const p = trustProject(), records = open(t, p, path)
    const offer = signed(p, 1), retired = signed(p, 2, { retired: true, expiresAt: null })
    records.hubNotes.admit(offer)
    records.database.exec("CREATE TEMP TRIGGER reject_note BEFORE UPDATE ON hub_notes BEGIN SELECT RAISE(ABORT, 'write failed'); END")
    assert.throws(() => records.hubNotes.admit(retired), /write failed/)
    assert.deepEqual(records.hubNotes.get(p.ownerId), [offer])
    records.close()
    const retry = open(t, p, path)
    assert.deepEqual(retry.hubNotes.get(p.ownerId), [offer])
    assert.deepEqual(retry.hubNotes.admit(retired), { changed: true })
    retry.close()
    const saved = open(t, p, path)
    saved.hubNotes.get(p.ownerId)[0].retired = false
    assert.deepEqual(saved.hubNotes.admit(offer), { changed: false })
    assert.deepEqual(saved.hubNotes.admit(retired), { changed: false })
    assert.ok(saved.hubNotes.admit({ ...offer, number: 3 }).reason)
    assert.ok(saved.hubNotes.admit(signed(trustProject({ owner: p.owner }), 3)).reason)
    assert.deepEqual(saved.hubNotes.get(p.ownerId), [retired])
    saved.close()
  } finally { await rm(directory, { recursive: true, force: true }) }
})

test('an invalid saved hub note stops reopen and is preserved for recovery', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'pardner-hub-notes-'))
  const path = join(directory, RECORD_STORE_FILE)
  try {
    const p = trustProject(), records = open(t, p, path)
    records.hubNotes.admit(signed(p, 1))
    const corrupted = JSON.stringify([{ ...signed(p, 1), number: 2 }])
    records.database.prepare('UPDATE hub_notes SET notes = ?').run(corrupted)
    records.close()
    assert.throws(() => new RecordStore(path, p.projectId), { code: 'WORKSPACE_MISMATCH' })
    const db = new DatabaseSync(path, { readOnly: true })
    try { assert.equal(db.prepare('SELECT notes FROM hub_notes').get().notes, corrupted) } finally { db.close() }
  } finally { await rm(directory, { recursive: true, force: true }) }
})
