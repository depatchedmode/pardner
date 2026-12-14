import { it } from 'node:test'
import assert from 'node:assert/strict'
import { randomBytes, randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import * as A from '@automerge/automerge'
import { CANDIDATES_PER_PASS, MAX_CANDIDATES, SHARDS, createSignaturesData, isMapValue, keptCandidates, machineActor, machinePrefix, shardOf, signChange, storedSignatures, verifyChange } from '../lib/change-signatures.js'
import { VerificationDeferred, machineIndex } from '../lib/attribution.js'
import { ChangeLog } from '../lib/change-log.js'
import { generateMachineKey } from '../lib/machine-key.js'
import { actorId as actorFor } from '../lib/client-identity.js'
import { admitMembers, hubRuntime, replicaRuntime, testProject } from '../support/machines.js'
import { prepareOperation } from '../lib/workspace-commands.js'
import { plain, requireValue } from '../lib/workspace-schema.js'
import { storageValue } from '../lib/workspace-values.js'
import { reviewView } from '../lib/client-review.js'
import { activityItems } from '../lib/cli.js'
import AutomergeSyncServer from '../automerge-sync-server.js'
import { actors, bareMember, entryOf, eventually, execute, operationOf, relay, signerOf, stateOf, timing, unsignedTiming, withHub, writeTask } from '../support/signed-hub.js'

// The rules that make a signer line mean "this machine signed exactly this content" (docs/PARDNER-TRUST-DESIGN.md,
// section 3), for every peer, even when another member's client writes unusual but well-formed data.

/**
 * Makes `shard` one map again on the hub, in as many passes as its candidates take (each verifies at most
 * CANDIDATES_PER_PASS of one change, resumed where the last stopped). Returns the number of passes.
 */
function settleShard(attribution, shard) {
  for (let passes = 1; passes < 100; passes++) {
    const before = attribution.verifications
    try { attribution.writeEntries([], new Set([shard])); return passes } catch (error) { if (!(error instanceof VerificationDeferred)) throw error }
    assert.ok(attribution.verifications - before <= CANDIDATES_PER_PASS, `one pass verified ${attribution.verifications - before} candidates of one change`)
  }
  throw new Error('the shard was never settled')
}

const reviewEntry = (runtime, hash) => runtime.getDoc().attribution.review.find(entry => entry.change === hash)

it('a machine signs only the changes its own write path made; a received change carrying its actor is not signed, is unattributed and is reported', { timeout: 90000 }, async () => {
  await withHub(async ({ project, server, replica, bare }) => {
    const writer = await replica(0)
    const { result: before } = await execute(writer, 'Written by the writer')
    const forger = await bare(1)
    await eventually(() => forger.board.doc().tasks?.[before.taskId], 'the forger never synced')
    for (const [target, label] of [[writer, 'a member machine'], [server.store, 'the hub']]) {
      // Another member continues the target's own current actor and sequence number, as it could after reading them
      // from synced changes. The change reaches the target by sync, carrying the target's actor ID.
      forger.board.update(doc => A.clone(doc, { actor: A.getActorId(target.docHandle.doc()) }))
      const forged = writeTask(forger, `Not written by ${label}`)
      assert.equal(A.getChangesMetaSince(forger.board.doc(), []).find(meta => meta.hash === forged.hash).actor, A.getActorId(target.docHandle.doc()))
      await eventually(() => operationOf(target, forged.taskId), `the change never reached ${label}`)
      assert.equal(target.signatureCache.has(forged.hash), false, `${label} never signs a change it did not make`)
      for (const runtime of [writer, server.store]) {
        await eventually(() => stateOf(runtime, forged.operationId) === 'unattributed', () => `${runtime.role} shows ${stateOf(runtime, forged.operationId)}`)
        assert.equal(signerOf(runtime, forged.operationId).claimed, target.machineKey.machineId, 'its actor names the target machine')
      }
      assert.deepEqual(storedSignatures(server.store.workspace.signatures.doc(), forged.hash), [], 'no signature for it exists anywhere')
      // The target reports that someone else used its actor.
      assert.equal(reviewEntry(target, forged.hash)?.ownActor, true, `${label} reports the change that used its actor`)
      assert.ok(target.status().attribution.ownActor >= 1, 'and counts it in status')
      // Applied, never dropped: the task is on the board.
      assert.equal(target.getDoc().tasks[forged.taskId].title, `Not written by ${label}`)
    }
    // The writer's own next change is still signed, by its own write path.
    const { result: after } = await execute(writer, 'Still the writer’s own')
    const own = await eventually(() => operationOf(server.store, after.taskId), 'the writer’s change never reached the hub')
    await eventually(() => stateOf(server.store, own.operationId) === 'signed', 'the writer’s own change was never attributed')
    assert.equal(signerOf(server.store, own.operationId).machineId, project.keys[0].machineId)
    assert.equal(signerOf(writer, own.operationId).state, 'signed')
    assert.equal(reviewEntry(writer, signerOf(writer, own.operationId).hash)?.ownActor, undefined, 'its own change is not reported as someone else’s use of its actor')
    // Every write path signs its own change: the board's creation change and the record gate's changes on the hub.
    const creation = A.getChangesMetaSince(server.store.docHandle.doc(), [])[0]
    assert.equal(server.store.attribution.stateOf(creation.hash).state, 'signed', 'the creation change is signed by the machine that created the board')
    await eventually(() => writer.attribution.stateOf(creation.hash).state === 'signed', 'a member never verified the creation change')
    const gate = server.store.attribution.recordWriters().get(project.records[0].recordId)
    assert.ok(gate?.length && gate.every(hash => server.store.attribution.stateOf(hash).state === 'signed'), 'the record gate’s change is signed')
  }, { hubOptions: { attribution: unsignedTiming } })
})

it('a membership write-back is signed by the machine that writes it back', { timeout: 60000 }, async () => {
  await withHub(async ({ project, server, replica, bare }) => {
    const reader = await replica(0)
    const vandal = await bare(1)
    const recordId = project.records[2].recordId
    await eventually(() => vandal.board.doc().membership?.[recordId], 'the vandal never synced')
    // Every change that ever wrote the record into the board, from the changes' own entries.
    const writers = runtime => runtime.attribution.recordWriters().get(recordId) ?? []
    await eventually(() => writers(server.store).length, 'the hub never derived the gate’s change')
    const before = writers(server.store).length
    vandal.board.change(doc => { delete doc.membership[recordId] })
    // Every peer that stores the record writes it back; each write-back is that peer's own, signed change.
    await eventually(() => writers(server.store).length > before, 'never written back')
    await eventually(() => writers(server.store).every(hash => server.store.attribution.stateOf(hash).state === 'signed'), 'a write-back change was never attributed')
    await eventually(() => writers(reader).length > before && writers(reader).every(hash => reader.attribution.stateOf(hash).state === 'signed'),
      'the reader never attributed the write-back')
    // The record is one Activity entry listing each change that wrote it; the deletion is its own entry, for review.
    const [shown] = await eventually(() => {
      const entries = server.store.getDoc().activity.filter(entry => entry.kind === 'record' && entry.key === recordId)
      return entries.length === 1 && entries[0].changes.length > before && entries
    }, 'the record was not shown as one entry')
    assert.equal(shown.review, false)
    const deletion = A.getHeads(vandal.board.doc()).find(head => !writers(server.store).includes(head))
    if (deletion) await eventually(() => server.store.getDoc().activity.find(entry => entry.id === deletion)?.kind === 'unrecognised', 'the deletion was not listed on its own')
  })
})

it('a signature-document shard replaced by a list or any other non-map value cannot stop the service; the shard is repaired and its entries written back', { timeout: 90000 }, async () => {
  await withHub(async ({ project, server, replica, bare }) => {
    const writer = await replica(0)
    const { result } = await execute(writer, 'Its signature lives in a shard')
    const operation = await eventually(() => operationOf(server.store, result.taskId), 'never relayed')
    await eventually(() => stateOf(server.store, operation.operationId) === 'signed', 'never attributed')
    const hash = signerOf(server.store, operation.operationId).hash
    const vandal = await bare(2)
    await eventually(() => storedSignatures(vandal.signatures.doc(), hash).length, 'the vandal never received the entry')
    // Well-formed Automerge data of the wrong shape, everywhere the attribution reads the signature document.
    const other = SHARDS.filter(shard => shard !== shardOf(hash))
    vandal.signatures.change(doc => {
      doc[shardOf(hash)] = [1, 2, 3]
      doc[other[0]] = new A.ImmutableString('not a shard')
      doc[other[1]] = 7
      doc[other[2]] = new Uint8Array(64)
      doc[other[3]] = new A.Counter(1)
      doc[other[4]] = [[{ nested: true }]]
      doc[other[5]]['not-a-hash'] = new Uint8Array(64)
      doc[other[5]][`${other[5]}${'0'.repeat(62)}`] = [new Uint8Array(64)]
      doc[other[6]][`${other[6]}${'1'.repeat(62)}`] = new Uint8Array(1 << 20)
      doc.unexpected = { [hash]: new Uint8Array(64) }
    })
    const vandalism = A.getHeads(vandal.signatures.doc())
    await eventually(() => A.hasHeads(server.store.workspace.signatures.doc(), vandalism) && A.hasHeads(writer.workspace.signatures.doc(), vandalism), 'the vandalism never arrived')
    // Both services keep running, and the shard comes back as a map holding the entry, on every peer.
    for (const runtime of [server.store, writer]) {
      await eventually(() => storedSignatures(runtime.workspace.signatures.doc(), hash).length, `${runtime.role} never repaired the shard`)
      assert.equal(stateOf(runtime, operation.operationId), 'signed', 'still attributed where it was verified')
      assert.equal(runtime.status().attribution.failures.count, 0, 'nothing malformed reached a background task as an exception')
    }
    await eventually(() => storedSignatures(vandal.signatures.doc(), hash).length, 'the repair never reached the vandal')
    const { result: next } = await execute(writer, 'Still writing after the vandalism')
    const nextOperation = await eventually(() => operationOf(server.store, next.taskId), 'the service stopped syncing')
    await eventually(() => stateOf(server.store, nextOperation.operationId) === 'signed', 'the service stopped checking')
    const late = await replica(1)
    await eventually(() => stateOf(late, operation.operationId) === 'signed', 'a new replica could not check the change')
    assert.equal(project.keys[0].machineId, signerOf(late, operation.operationId).machineId)
  })
})

it('what is read from the signature document is bounded: only map shards, change-hash keys and 64-byte values', () => {
  const projectId = 'ab'.repeat(32), key = generateMachineKey()
  const base = A.from(createSignaturesData())
  const hash = 'cd'.repeat(32), signature = signChange(key, projectId, hash)
  // Fifty members write concurrently under one hash; the one valid signature is among them.
  let doc = A.clone(base)
  for (let index = 0; index < 50; index++) doc = A.merge(doc, A.change(A.clone(base), d => { d[shardOf(hash)][hash] = new Uint8Array(randomBytes(64)) }))
  assert.ok(storedSignatures(doc, hash).every(value => value.length === 64), 'only 64-byte values are read')
  // Values that are not exactly 64 bytes, and keys that are not change hashes, are never returned.
  const odd = A.change(A.clone(base), d => {
    d[shardOf(hash)][hash] = new Uint8Array(63)
    d.cd.short = signature
  })
  assert.deepEqual(storedSignatures(odd, hash), [])
  assert.deepEqual(storedSignatures(odd, 'short'), [])
  // A shard that is not a map, or is missing, holds nothing.
  for (const value of [[signature], new A.ImmutableString('x'), 7, new A.Counter(1), signature]) {
    assert.deepEqual(storedSignatures(A.change(A.clone(base), d => { d[shardOf(hash)] = value }), hash), [])
  }
  assert.deepEqual(storedSignatures(A.change(A.clone(base), d => { delete d[shardOf(hash)] }), hash), [])
  // Two shard maps written concurrently are both read, so a valid entry is never hidden behind the other.
  const left = A.change(A.clone(base), d => { d[shardOf(hash)] = { [hash]: signature } })
  const right = A.change(A.clone(base), d => { d[shardOf(hash)] = {} })
  const both = A.merge(A.merge(A.clone(base), left), right)
  assert.equal(storedSignatures(both, hash).filter(value => verifyChange(key.publicKey, projectId, hash, value)).length, 1)
})

it('a signature held only in the winning map of many concurrent shard maps is found, and so is one among many concurrent values', () => {
  const projectId = 'ab'.repeat(32), key = generateMachineKey()
  const hash = 'ef'.repeat(32), signature = signChange(key, projectId, hash), shard = shardOf(hash)
  const base = A.from(createSignaturesData())
  // Twelve members replace the shard concurrently; Automerge lists the winner last.
  let doc = A.clone(base)
  for (let index = 0; index < 12; index++) doc = A.merge(doc, A.change(A.clone(base), d => { d[shard] = {} }))
  doc = A.change(doc, d => { d[shard][hash] = signature })
  const listed = A.getBackend(doc).getAll('_root', shard).map(([, id]) => id)
  assert.equal(listed.length, 12)
  assert.equal(listed.at(-1), A.getObjectId(doc[shard]), 'the winner is listed last')
  assert.ok(storedSignatures(doc, hash).some(value => verifyChange(key.publicKey, projectId, hash, value)), 'a signature in the winning shard map is found')
  // Fifty concurrent values under one hash: the valid one is found wherever Automerge lists it.
  let crowded = A.clone(base)
  for (let index = 0; index < 50; index++) crowded = A.merge(crowded, A.change(A.clone(base), d => { d[shard][hash] = index === 49 ? signature : new Uint8Array(randomBytes(64)) }))
  assert.ok(storedSignatures(crowded, hash).some(value => verifyChange(key.publicKey, projectId, hash, value)), 'a valid value among fifty concurrent values is found')
})

it('many concurrent maps for one signature shard hide no signature on any peer; the hub resolves them into one map holding every verified entry', { timeout: 90000 }, async () => {
  await withHub(async ({ project, server, replica, bare }) => {
    const writer = await replica(0)
    const { result } = await execute(writer, 'Its shard is split twelve ways')
    const operation = await eventually(() => operationOf(server.store, result.taskId), 'never relayed')
    await eventually(() => stateOf(server.store, operation.operationId) === 'signed', 'never attributed')
    const hash = signerOf(server.store, operation.operationId).hash, shard = shardOf(hash)
    const vandal = await bare(2)
    await eventually(() => storedSignatures(vandal.signatures.doc(), hash).length, 'the vandal never received the entry')
    // Twelve concurrent replacements of the shard, each an empty map: the entry is in none of them.
    const base = vandal.signatures.doc()
    let split = A.clone(base)
    for (let index = 0; index < 12; index++) split = A.merge(split, A.change(A.clone(base), d => { d[shard] = {} }))
    vandal.signatures.update(doc => A.merge(doc, split))
    const vandalism = A.getHeads(vandal.signatures.doc())
    await eventually(() => A.hasHeads(server.store.workspace.signatures.doc(), vandalism), 'the vandalism never arrived')
    const late = await replica(1)
    for (const runtime of [server.store, writer, late]) {
      await eventually(() => storedSignatures(runtime.workspace.signatures.doc(), hash).some(value => verifyChange(project.keys[0].publicKey, project.projectId, hash, value)),
        `${runtime.role} never found the signature again`)
      await eventually(() => stateOf(runtime, operation.operationId) === 'signed', `${runtime.role} does not show the change signed`)
    }
    // The hub replaces the twelve maps with one that holds the entry, and repairs then stop.
    const signatures = server.store.workspace.signatures
    await eventually(() => A.getBackend(signatures.doc()).getAll('_root', shard).length === 1, 'the hub never resolved the shard')
    assert.ok(storedSignatures(signatures.doc(), hash).length, 'the resolved shard holds the entry')
    await new Promise(resolve => setTimeout(resolve, 1500))
    const settled = A.getHeads(signatures.doc()).join()
    await new Promise(resolve => setTimeout(resolve, 1500))
    assert.equal(A.getHeads(signatures.doc()).join(), settled, 'repairs keep rewriting the signature document')
  })
})

it('reading a signature shard materialises its concurrent values once per change to that shard, not once per read', { timeout: 90000 }, async () => {
  await withHub(async ({ server, replica, bare }) => {
    const writer = await replica(0)
    const { result } = await execute(writer, 'Read many times')
    const operation = await eventually(() => operationOf(server.store, result.taskId), 'never relayed')
    await eventually(() => stateOf(server.store, operation.operationId) === 'signed', 'never attributed')
    const hash = signerOf(server.store, operation.operationId).hash, shard = shardOf(hash)
    const vandal = await bare(2)
    await eventually(() => storedSignatures(vandal.signatures.doc(), hash).length, 'the vandal never received the entry')
    const base = vandal.signatures.doc()
    let junk = A.clone(base)
    for (let index = 0; index < 40; index++) junk = A.merge(junk, A.change(A.clone(base), d => { d[shard] = new Uint8Array(4096) }))
    vandal.signatures.update(doc => A.merge(doc, junk))
    const signatures = server.store.workspace.signatures
    await eventually(() => A.hasHeads(signatures.doc(), A.getHeads(vandal.signatures.doc())), 'the vandalism never arrived')
    await eventually(() => storedSignatures(signatures.doc(), hash).length, 'the entry was never written back')
    const backend = A.getBackend(signatures.doc())
    const getAll = backend.getAll
    let reads = 0
    backend.getAll = function (obj, prop, ...rest) { if (obj === '_root' && prop === shard) reads++; return getAll.call(this, obj, prop, ...rest) }
    try {
      for (let index = 0; index < 100; index++) server.store.attribution.check(hash)
    } finally { backend.getAll = getAll }
    assert.ok(reads <= 1, `the shard's concurrent values were read ${reads} times for 100 reads`)
  })
})

it('an exception in a background attribution task is contained, logged and shown in status, and the work resumes', { timeout: 90000 }, async () => {
  await withHub(async ({ server, replica }) => {
    const writer = await replica(0)
    const add = server.store.signatureCache.add.bind(server.store.signatureCache)
    const errors = []
    const error = console.error
    console.error = (...args) => errors.push(args.join(' '))
    let operation
    try {
      server.store.signatureCache.add = () => { throw new Error('simulated disk failure') }
      const { result } = await execute(writer, 'Checked while the cache fails')
      operation = await eventually(() => operationOf(server.store, result.taskId), 'never relayed')
      const failures = await eventually(() => server.store.status().attribution.failures.count && server.store.status().attribution.failures, 'the failure was never shown')
      assert.match(failures.last.error, /simulated disk failure/)
      assert.ok(errors.some(line => /simulated disk failure/.test(line)), 'and it was logged')
      assert.notEqual(stateOf(server.store, operation.operationId), 'signed', 'nothing unsaved is shown as verified')
    } finally {
      server.store.signatureCache.add = add
      console.error = error
    }
    await eventually(() => stateOf(server.store, operation.operationId) === 'signed', 'checking never resumed')
    // The service is alive and still serving.
    const { result } = await execute(writer, 'After the failure')
    await eventually(() => operationOf(server.store, result.taskId), 'the hub stopped syncing')
  })
})

it('repairs of signature entries are never lost when deletions coincide: every one is put back', { timeout: 90000 }, async () => {
  await withHub(async ({ server, replica, bare }) => {
    const writer = await replica(0)
    const hashes = []
    for (let index = 0; index < 4; index++) {
      const { result } = await execute(writer, `Entry ${index}`)
      const operation = await eventually(() => operationOf(server.store, result.taskId), 'never relayed')
      await eventually(() => stateOf(server.store, operation.operationId) === 'signed', 'never attributed')
      hashes.push(signerOf(server.store, operation.operationId).hash)
    }
    const vandal = await bare(2)
    await eventually(() => hashes.every(hash => storedSignatures(vandal.signatures.doc(), hash).length), 'the vandal never received the entries')
    // The writer is gone, so the hub is the only peer that can put the entries back.
    await writer.close()
    // Separate deletions and overwrites, each its own change, all applied at the hub before its repair runs.
    const edits = hashes.map((hash, index) => A.change(A.clone(vandal.signatures.doc()), doc => {
      if (index % 2) doc[shardOf(hash)][hash] = new Uint8Array(randomBytes(64))
      else delete doc[shardOf(hash)][hash]
    }))
    const signatures = server.store.workspace.signatures
    for (const edit of edits) signatures.update(doc => A.merge(doc, edit))
    const publicKey = server.store.records.membership().machines.find(machine => machine.id === writer.machineKey.machineId).publicKey
    const valid = hash => storedSignatures(signatures.doc(), hash).some(value => verifyChange(publicKey, server.store.manifest.workspaceId, hash, value))
    await eventually(() => hashes.every(valid), () => `not put back: ${hashes.filter(hash => !valid(hash)).join(', ')}`)
  })
})

it('a repair that fails stays pending and is retried until the entry is put back', { timeout: 90000 }, async () => {
  await withHub(async ({ server, replica, bare }) => {
    const writer = await replica(0)
    const { result } = await execute(writer, 'Its entry is deleted while writing fails')
    const operation = await eventually(() => operationOf(server.store, result.taskId), 'never relayed')
    await eventually(() => stateOf(server.store, operation.operationId) === 'signed', 'never attributed')
    const hash = signerOf(server.store, operation.operationId).hash
    const vandal = await bare(2)
    await eventually(() => storedSignatures(vandal.signatures.doc(), hash).length, 'the vandal never received the entry')
    await writer.close()
    // The hub's first attempts to write the entry back fail; each failure is contained.
    const attribution = server.store.attribution
    const write = attribution.writeEntries.bind(attribution)
    let failures = 0
    attribution.writeEntries = entries => {
      if (entries.some(entry => entry.hash === hash) && failures < 2) { failures++; throw new Error('simulated write failure') }
      return write(entries)
    }
    const error = console.error
    console.error = () => {}
    try {
      server.store.workspace.signatures.update(doc => A.merge(doc, A.change(A.clone(vandal.signatures.doc()), d => { delete d[shardOf(hash)][hash] })))
      await eventually(() => failures >= 1, 'the repair was never attempted')
      await eventually(() => storedSignatures(server.store.workspace.signatures.doc(), hash).length, 'the failed repair was dropped instead of retried')
    } finally {
      attribution.writeEntries = write
      console.error = error
    }
  })
})

it('a member asks the hub about every change it has no verdict for, in turn, so one batch cannot starve the rest', { timeout: 120000 }, async () => {
  await withHub(async ({ replica, bare }) => {
    const reader = await replica(1)
    const asked = [], answered = new Map()
    // The hub's answer is held at pending for most changes, so the first batch would stay unresolved for ever.
    reader.attribution.askHub = async hashes => {
      asked.push([...hashes])
      for (const hash of hashes) if (settled.has(hash) && !answered.has(hash)) answered.set(hash, asked.length - 1)
      return { states: Object.fromEntries(hashes.map(hash => [hash, settled.has(hash) ? { state: 'unsigned', relayedBy: null } : { state: 'pending', waitingFor: null }])) }
    }
    const settled = new Set()
    const member = await bare(0)
    member.board.update(doc => {
      let next = doc
      for (let index = 0; index < 1200; index++) next = A.change(next, d => { d.name = new A.ImmutableString(`Unsigned ${index}`) })
      return next
    })
    const unsigned = await eventually(() => {
      const open = [...reader.attribution.unsigned].filter(([, entry]) => entry.reason !== 'checking').map(([hash]) => hash)
      return open.length >= 1200 && open
    }, 'the unsigned changes never reached the reader', 60000)
    // A few are settled by the hub: they leave the rotation.
    for (const hash of unsigned.slice(0, 10)) settled.add(hash)
    const start = asked.length
    await eventually(() => asked.length >= start + 4 && unsigned.slice(0, 10).every(hash => answered.has(hash)), 'the reader stopped asking', 30000)
    const everyone = new Set(asked.slice(start, start + 4).flat())
    assert.ok(unsigned.slice(10).every(hash => everyone.has(hash)), 'every unresolved change is asked about within a bounded number of polls')
    assert.ok(asked.every(batch => batch.length <= 500), 'each poll stays within the hub’s limit')
    // A change the hub settled is never asked about after the poll that settled it.
    assert.ok([...answered].every(([hash, poll]) => asked.slice(poll + 1).every(batch => !batch.includes(hash))), 'settled changes are not asked about again')
  })
})

/** Waits until a runtime's attribution has finished checking, signatures and content alike. */
const checked = runtime => eventually(() => runtime.attribution.summary().checking === 0, `${runtime.role} never finished checking`)

it('the signer line is bound to the content it signed: a later change that edits an existing Activity entry is flagged, and listed with its own signer', { timeout: 90000 }, async () => {
  await withHub(async ({ project, server, replica, bare }) => {
    const writer = await replica(0), reader = await replica(1)
    const { result } = await execute(writer, 'Written and signed by member 0')
    const original = await eventually(() => operationOf(reader, result.taskId), 'never relayed')
    await eventually(() => stateOf(reader, original.operationId) === 'signed', 'never attributed')
    const signedBy = signerOf(reader, original.operationId)
    // Another member edits fields inside that entry: what it says, and when; its own change is signed by its machine.
    const editor = await bare(2)
    await eventually(() => editor.board.doc().operations?.[original.operationId], 'the editor never synced')
    editor.board.change(doc => {
      const event = doc.operations[original.operationId]
      event.payload.title = new A.ImmutableString('Rewritten by member 2')
      event.timestamp = new A.ImmutableString('2020-01-01T00:00:00.000Z')
      delete event.changes
    })
    const edit = A.getHeads(editor.board.doc())[0]
    editor.signatures.change(doc => { doc[shardOf(edit)][edit] = signChange(editor.key, project.projectId, edit) })
    for (const runtime of [reader, server.store, writer]) {
      await eventually(() => A.hasHeads(runtime.docHandle.doc(), [edit]), `the edit never reached ${runtime.role}`)
      await checked(runtime)
      await eventually(() => runtime.attribution.stateOf(edit).state === 'signed', `${runtime.role} never verified the edit’s own signature`)
      const shown = entryOf(runtime, original.operationId)
      assert.deepEqual(shown.changes.map(change => [change.hash, change.machineId]), [[signedBy.hash, project.keys[0].machineId]], 'still the change that wrote the entry, alone')
      // What is shown under the signer is the content as its change wrote it.
      assert.equal(shown.event.payload.title, 'Written and signed by member 0')
      assert.equal(shown.event.timestamp, original.timestamp)
      assert.equal(shown.timestamp, original.timestamp, 'the time shown is the signed one')
      assert.deepEqual(shown.event.changes, original.changes)
      // Member 0 acts as Alice here, which its machine is not certified for: that flag is its own; the edit adds none.
      assert.deepEqual(Object.keys(shown.flags), ['actorMismatch'])
      // The altering change is its own entry, in review, with its own signer, naming what it altered.
      const altering = runtime.getDoc().activity.find(entry => entry.id === edit)
      assert.equal(altering.kind, 'unrecognised')
      assert.deepEqual(altering.altered, [signedBy.hash])
      assert.deepEqual([altering.changes[0].state, altering.changes[0].machineId], ['signed', project.keys[2].machineId])
      assert.ok(reviewEntry(runtime, edit), `${runtime.role} never listed the altering change`)
    }
    // Every peer shows the same thing, and the board itself is not changed by the check.
    assert.equal(server.store.getDoc().operations[original.operationId].payload.title, 'Rewritten by member 2')
    const stable = runtime => JSON.stringify(runtime.getDoc().activity.map(({ changes, ...entry }) => ({ ...entry, changes: changes.map(({ hash, state, machineId }) => [hash, state, machineId]) })))
    assert.equal(new Set([reader, server.store, writer].map(stable)).size, 1)
  })
})

it('a replica that joins after an Activity entry was altered shows the same alteration, from the documents alone', { timeout: 90000 }, async () => {
  await withHub(async ({ project, server, replica, bare }) => {
    const writer = await replica(0)
    const { result } = await execute(writer, 'Altered before the reader joined')
    const original = await eventually(() => operationOf(server.store, result.taskId), 'never relayed')
    const editor = await bare(2)
    await eventually(() => editor.board.doc().operations?.[original.operationId], 'the editor never synced')
    // Unsigned this time, and it edits a nested list inside the entry.
    editor.board.change(doc => { doc.operations[original.operationId].recordIds.push(new A.ImmutableString('task-000000000000000000000000')) })
    const edit = A.getHeads(editor.board.doc())[0]
    await eventually(() => A.hasHeads(server.store.docHandle.doc(), [edit]), 'the edit never reached the hub')
    const late = await replica(1)
    await checked(late)
    const shown = entryOf(late, original.operationId)
    assert.equal(shown.changes[0].state, 'signed')
    assert.deepEqual(shown.event.recordIds, original.recordIds, 'shown as its change wrote it')
    await eventually(() => reviewEntry(late, edit)?.state === 'unattributed', 'the unsigned edit was never listed')
    assert.deepEqual(late.getDoc().activity.find(entry => entry.id === edit).altered, [shown.changes[0].hash])
    await checked(server.store)
    await eventually(() => reviewEntry(server.store, edit)?.state === 'unattributed', 'the hub never resolved the edit')
    // The same on the hub, apart from the replica naming the hub it learned the verdict through (`via`).
    const verdicts = changes => changes?.map(({ hash, state, machineId, claimed }) => [hash, state, machineId, claimed])
    const stable = runtime => JSON.stringify(runtime.getDoc().activity.map(({ changes, alteredLater, ...entry }) => ({ ...entry, changes: verdicts(changes), alteredLater: verdicts(alteredLater) })))
    assert.equal(stable(late), stable(server.store))
  }, { hubOptions: { attribution: unsignedTiming } })
})

it('replacing or deleting an Activity entry, or a signed change that leaves no Activity entry, is its own entry listed for review with its signer, and the original stays shown', { timeout: 90000 }, async () => {
  await withHub(async ({ project, server, replica, bare }) => {
    // Member 0 acts as its own person's Actor, so its entries carry no flag of their own.
    const own = actorFor(project.keys[0].machineId)
    await server.store.execute({ operationId: randomUUID(), actorId: 'alice', type: 'actor.register', payload: { id: own, handle: 'member-zero', kind: 'human' } })
    const writer = await replica(0)
    const first = await execute(writer, 'Replaced later', own), second = await execute(writer, 'Deleted later', own)
    const [replaced, deleted] = await Promise.all([first, second].map(({ result }) => eventually(() => operationOf(server.store, result.taskId), 'never relayed')))
    const editor = await bare(2)
    await eventually(() => editor.board.doc().operations?.[deleted.operationId], 'the editor never synced')
    const sign = () => {
      const hash = A.getHeads(editor.board.doc())[0]
      editor.signatures.change(doc => { doc[shardOf(hash)][hash] = signChange(editor.key, project.projectId, hash) })
      return hash
    }
    editor.board.change(doc => { doc.operations[replaced.operationId] = storageValue({ ...plain(doc.operations[replaced.operationId]), timestamp: '2020-01-01T00:00:00.000Z' }) })
    const replacement = sign()
    editor.board.change(doc => { delete doc.operations[deleted.operationId] })
    const deletion = sign()
    editor.board.change(doc => { doc.name = new A.ImmutableString('Renamed with no Activity entry') })
    const rename = sign()
    await eventually(() => A.hasHeads(server.store.docHandle.doc(), [rename]), 'the edits never reached the hub')
    await checked(server.store)
    const review = hash => reviewEntry(server.store, hash)
    await eventually(() => [replacement, deletion, rename].every(hash => review(hash)?.state === 'signed'), 'not every change was listed with its signer')
    assert.equal(review(replacement).machineId, project.keys[2].machineId)
    const activity = server.store.getDoc().activity
    // The replacement is its own entry; the entry it replaced is still shown, as its own change wrote it.
    const replacing = activity.find(entry => entry.id === replacement)
    assert.equal(replacing.event.timestamp, '2020-01-01T00:00:00.000Z')
    const originals = activity.filter(entry => entry.kind === 'operation' && (entry.key === replaced.operationId || entry.key === deleted.operationId) && entry.id !== replacement)
    assert.deepEqual(originals.map(entry => entry.event.payload.title).sort(), ['Deleted later', 'Replaced later'])
    assert.ok(originals.every(entry => entry.changes.every(change => change.machineId === project.keys[0].machineId)))
    assert.deepEqual(replacing.flags.sameKey, [originals.find(entry => entry.key === replaced.operationId).id])
    assert.deepEqual([activity.find(entry => entry.id === deletion).kind, activity.find(entry => entry.id === rename).kind], ['unrecognised', 'unrecognised'])
    // Ordinary work is never listed: only these three, and the entry whose key another change wrote again.
    // (The hub's own registration of member 0's Actor, made here as Alice, is flagged too, and is not this test's.)
    assert.deepEqual([...new Set(server.store.getDoc().attribution.review.filter(entry => entry.machineId !== project.owner.machineId).map(entry => entry.change))].sort(),
      [replacement, deletion, rename, originals.find(entry => entry.key === replaced.operationId).id].sort())
  })
})

it('a replica asks for the hub’s acknowledgement only once every signature it made is in the signature document it asks about', { timeout: 60000 }, async () => {
  await withHub(async ({ server, replica }) => {
    const writer = await replica(0)
    // The signature stays out of the signature document: the hub holds the board change but not its signature.
    writer.attribution.holdOutbox = true
    const { result } = await execute(writer, 'Not acknowledged without its signature')
    const operation = await eventually(() => operationOf(server.store, result.taskId), 'the change never reached the hub')
    await new Promise(resolve => setTimeout(resolve, 1000))
    assert.equal(writer.status().syncPending, true, 'no acknowledgement covers a change whose signature the hub cannot hold')
    writer.attribution.holdOutbox = false
    await eventually(() => !writer.status().syncPending, 'never acknowledged once the signature was written')
    const hash = signerOf(writer, operation.operationId).hash
    assert.ok(storedSignatures(server.store.workspace.signatures.doc(), hash).length, 'the acknowledged signature heads hold its signature')
  })
})

/** The 64-byte values stored for `hash` in a signature document as of `heads`, read with Automerge's history. */
function signaturesAt(doc, heads, hash) {
  const backend = A.getBackend(doc), values = []
  for (const [type, shard] of backend.getAll('_root', shardOf(hash), heads)) {
    if (type !== 'map') continue
    for (const [kind, value] of backend.getAll(shard, hash, heads)) if (kind === 'bytes' && value.length === 64) values.push(value)
  }
  return values
}

it('a replica asks the hub to acknowledge one pair of heads captured when its outbox is empty, so a change made while it saves is in neither', { timeout: 60000 }, async () => {
  await withHub(async ({ replica }) => {
    const writer = await replica(0)
    const requests = []
    const requestHub = writer.requestHub.bind(writer)
    writer.requestHub = (path, options) => {
      if (path === '/automerge/sync-ack') requests.push(structuredClone(options.body))
      return requestHub(path, options)
    }
    // While the acknowledgement request saves locally, this machine makes another change, whose signature stays
    // in the outbox for the moment.
    const flush = writer.repo.flush.bind(writer.repo)
    let made = null
    writer.repo.flush = documents => {
      if (writer.syncing && !made) {
        writer.attribution.holdOutbox = true
        const prepared = prepareOperation(writer.workspace.handle.doc(), { operationId: randomUUID(), actorId: 'alice', type: 'task.create', payload: { title: 'Made during the save' } },
          { replicaId: writer.manifest.replicaId, timestamp: new Date().toISOString() })
        writer.boardChange(prepared.change)
        made = A.getHeads(writer.workspace.handle.doc())[0]
      }
      return flush(documents)
    }
    await execute(writer, 'Saved before the request')
    await eventually(() => made && requests.length, 'no acknowledgement was requested')
    writer.attribution.holdOutbox = false
    await eventually(() => !writer.status().syncPending, 'never acknowledged once the signature was written')
    const board = writer.workspace.handle.doc(), signatures = writer.workspace.signatures.doc()
    for (const request of requests) {
      const contains = !A.getChangesMetaSince(board, request.heads).some(meta => meta.hash === made)
      if (contains) assert.ok(signaturesAt(signatures, request.signatureHeads, made).length, 'a requested board head includes a change whose signature the requested signature heads lack')
    }
  })
})

it('a write whose signature cannot be saved in the local signature cache is not acknowledged; its retry is, once the signature is saved', { timeout: 60000 }, async () => {
  await withHub(async ({ replica }) => {
    const writer = await replica(0)
    const add = writer.signatureCache.add.bind(writer.signatureCache)
    const error = console.error
    console.error = () => {}
    const request = { operationId: randomUUID(), actorId: 'alice', type: 'task.create', payload: { title: 'Signed, not saved' } }
    let hash
    try {
      writer.signatureCache.add = () => { throw new Error('simulated cache failure') }
      await assert.rejects(writer.execute(request), failure => failure.code === 'STORAGE_FAILED', 'a write whose own signature is only in memory was acknowledged')
      hash = A.getHeads(writer.workspace.handle.doc())[0]
      assert.equal(writer.signatureCache.has(hash), false)
    } finally {
      writer.signatureCache.add = add
      console.error = error
    }
    const receipt = await writer.execute(request)
    assert.equal(receipt.replayed, true)
    assert.equal(receipt.savedLocally, true)
    assert.equal(writer.signatureCache.get(hash)?.machineId, writer.machineKey.machineId, 'the retry is acknowledged only once the signature is saved')
  })
})

it('two keys sharing one 16-byte actor prefix attribute to neither', () => {
  const [one, two] = [generateMachineKey(), generateMachineKey()]
  const machines = [{ id: one.machineId, publicKey: one.publicKey, personId: 'person-one' }, { id: two.machineId, publicKey: two.publicKey, personId: 'person-two' }]
  const index = machineIndex(machines, () => 'f'.repeat(32))
  assert.equal(index.size, 1)
  assert.equal(index.get('f'.repeat(32)).ambiguous, true)
  // Distinct prefixes, and one key certified twice, are not ambiguous.
  const distinct = machineIndex([...machines, { ...machines[0], personId: 'person-three' }])
  assert.equal([...distinct.values()].some(entry => entry.ambiguous), false)
  assert.deepEqual(distinct.get(machinePrefix(one.publicKey)).personIds, ['person-one', 'person-three'])
})

it('an equivocation report is kept across a restart', { timeout: 90000 }, async () => {
  await withHub(async context => {
    const { project, server } = context
    const bundle = await equivocate(context, { refuser: 'second' })
    try {
      const { first, second, reporter } = bundle
      const report = equivocationReport(reporter)
      await eventually(() => report.hashes.every(hash => storedSignatures(server.store.workspace.signatures.doc(), hash).length),
        'the signatures never arrived before the restart')
      await first.close()
      const reopened = await reopenReporter({ project, reporter, memberIndex: 1, server })
      try {
        const kept = reopened.getDoc().attribution.summary.equivocations
        assert.equal(kept.length, 1)
        assert.deepEqual([kept[0].machineId, kept[0].seq, [...kept[0].hashes].sort()], [report.machineId, report.seq, [...report.hashes].sort()])
        assert.equal(kept[0].proven, true, 'its proof is checked again on reading')
      } finally {
        await reopened.close()
      }
    } finally {
      await closeEquivocation(bundle)
    }
  })
})

const equivocationReport = runtime => runtime.getDoc().attribution.summary.equivocations[0]

function equivocationPair(base, actor = machineActor(base)) {
  const one = A.change(A.clone(base, { actor }), doc => { doc.name = new A.ImmutableString('One story') })
  const two = A.change(A.clone(base, { actor }), doc => { doc.name = new A.ImmutableString('Another story') })
  return { one, two, hashes: [A.getHeads(one)[0], A.getHeads(two)[0]], actor }
}

function signConflict(runtime, project, signerKey, hash) {
  runtime.workspace.signatures.change(doc => { doc[shardOf(hash)][hash] = signChange(signerKey, project.projectId, hash) })
}

function mergeConflict(runtime, doc) {
  runtime.docHandle.update(board => A.merge(board, doc))
}

async function syncedMemberReplica(server, project, index, root, link, owned) {
  const directory = join(root, `replica-${index}-${randomUUID()}`)
  const runtime = replicaRuntime(directory, project, index, { hub: server, hubWsUrl: link.url, actors, retryMs: 100, attribution: timing })
  owned[index === 0 ? 'first' : 'second'] = runtime
  await runtime.init()
  await eventually(() => runtime.status().hubConnected && !runtime.status().syncPending, `replica ${index} never synced`)
  return runtime
}

/**
 * Two changes one member key signed under one actor and sequence number. Relay order sets which full replica
 * should refuse: `refuser` `hub` (first change reaches the hub, then the second), `first`, or `second` (that member's
 * link is cut while the other change is published, then restored). Either end of the restored link may refuse,
 * though: a sync message carrying the member's change can reach the hub before the hub's change reaches the
 * member, and the hub then refuses it while the member never sees the hub's. Whichever machine refuses reports
 * (#324), so `prepareReport` is called on both ends and `reporter` is the end that reported.
 */
async function equivocate(context, { refuser = 'second', sign: signNow = true, prepareReport, actor: actorOverride } = {}) {
  const { project, server, root } = context
  const owned = { first: null, second: null, links: [] }
  try {
    const linkFirst = await relay(server)
    owned.links.push(linkFirst)
    const linkSecond = await relay(server)
    owned.links.push(linkSecond)
    const first = await syncedMemberReplica(server, project, 0, root, linkFirst, owned)
    const second = await syncedMemberReplica(server, project, 1, root, linkSecond, owned)
    await eventually(() => A.getHeads(second.docHandle.doc()).join() === A.getHeads(server.store.docHandle.doc()).join(), 'the members never converged on the hub')
    const { one, two, hashes, actor } = equivocationPair(second.docHandle.doc(), actorOverride ?? machineActor(project.keys[0]))
    const sign = (runtime, hash) => signConflict(runtime, project, project.keys[0], hash)
    const reported = ends => eventually(() => ends.find(runtime => equivocationReport(runtime)), 'the equivocation was never reported on either end of the link')
    let reporter
    if (refuser === 'hub') {
      linkSecond.cut()
      if (signNow) {
        sign(first, hashes[0])
        sign(second, hashes[1])
      }
      mergeConflict(first, one)
      await eventually(() => A.hasHeads(server.store.docHandle.doc(), [hashes[0]]), 'the hub never held the first change')
      assert.equal(A.hasHeads(server.store.docHandle.doc(), [hashes[1]]), false, 'the hub saw the second change before refusing it')
      for (const end of [server.store, second]) prepareReport?.(end)
      linkSecond.restore()
      mergeConflict(second, two)
      reporter = await reported([server.store, second])
      assert.equal(A.hasHeads(server.store.docHandle.doc(), [hashes[1]]), false, 'the hub never took in the second change')
      if (signNow) await eventually(() => hashes.every(hash => storedSignatures(server.store.workspace.signatures.doc(), hash).length), 'the signatures never arrived')
    } else {
      const member = refuser === 'first' ? first : second
      const link = refuser === 'first' ? linkFirst : linkSecond
      const local = refuser === 'first' ? one : two
      const remote = refuser === 'first' ? two : one
      const [localHash, remoteHash] = refuser === 'first' ? hashes : [hashes[1], hashes[0]]
      const peer = refuser === 'first' ? second : first
      link.cut()
      if (signNow) sign(member, localHash)
      mergeConflict(member, local)
      await eventually(() => A.hasHeads(member.docHandle.doc(), [localHash]), `member ${refuser} never held its conflicting change`)
      if (signNow) sign(peer, remoteHash)
      mergeConflict(peer, remote)
      await eventually(() => A.hasHeads(server.store.docHandle.doc(), [remoteHash]), 'the hub never held the peer change')
      assert.equal(A.hasHeads(member.docHandle.doc(), [remoteHash]), false, 'the refusing member already held its own change')
      assert.equal(A.hasHeads(server.store.docHandle.doc(), [localHash]), false, 'the refusing member never published its change')
      for (const end of [member, server.store]) prepareReport?.(end)
      link.restore()
      reporter = await reported([member, server.store])
      assert.equal(A.hasHeads(member.docHandle.doc(), [remoteHash]), false, 'the refusing member never accepted the peer change')
    }
    return { first, second, hashes, actor, reporter, sign, links: owned.links }
  } catch (error) {
    await closeEquivocation(owned)
    throw error
  }
}

async function closeEquivocation({ first, second, links } = {}) {
  await Promise.allSettled([first?.close(), second?.close(), ...(links ?? []).map(link => link.close())])
}

async function reopenReporter({ project, reporter, memberIndex, server }) {
  const directory = reporter.directory
  await reporter.close()
  const reopened = reporter.role === 'hub'
    ? hubRuntime(directory, { actors, project })
    : replicaRuntime(directory, project, memberIndex, { hub: server, actors, retryMs: 100, attribution: timing })
  try {
    await reopened.init()
    return reopened
  } catch (error) {
    await Promise.allSettled([reopened.close()])
    throw error
  }
}

it('an equivocation report keeps the signatures that prove it, so it stays proven when they are deleted from the signature document and after a restart', { timeout: 90000 }, async () => {
  await withHub(async context => {
    const { project, server } = context
    const bundle = await equivocate(context, { refuser: 'hub' })
    try {
      const { first, second, hashes, reporter } = bundle
      const report = await eventually(() => equivocationReport(reporter)?.proven && equivocationReport(reporter), 'the equivocation was never proven')
      second.workspace.signatures.change(doc => { for (const hash of hashes) delete doc[shardOf(hash)][hash] })
      const signatures = server.store.workspace.signatures
      await eventually(() => A.hasHeads(signatures.doc(), A.getHeads(second.workspace.signatures.doc())), 'the deletion never arrived')
      await first.close()
      if (reporter !== second) await second.close()
      const reopened = await reopenReporter({ project, reporter, memberIndex: 1, server })
      try {
        const [kept] = reopened.getDoc().attribution.summary.equivocations
        assert.deepEqual([...kept.hashes].sort(), [...report.hashes].sort())
        assert.equal(kept.proven, true, 'the proof was lost with the signature document’s entries')
      } finally {
        await reopened.close()
      }
    } finally {
      await closeEquivocation(bundle)
    }
  })
})

it('an equivocation report shown before both signatures arrived becomes proven when the second one arrives', { timeout: 90000 }, async () => {
  await withHub(async context => {
    const { project, server, bare } = context
    const bundle = await equivocate(context, { refuser: 'second', sign: false })
    try {
      const { first, second, hashes, sign, reporter } = bundle
      const report = await eventually(() => equivocationReport(reporter), 'the equivocation was never reported')
      const held = hashes.find(hash => A.hasHeads(server.store.docHandle.doc(), [hash])), refused = hashes.find(hash => hash !== held)
      const heldOn = held === hashes[0] ? first : second
      sign(heldOn, held)
      await eventually(() => server.store.attribution.stateOf(held).state === 'signed', 'the held change was never checked')
      await first.close()
      await delay(300)
      assert.deepEqual(equivocationReport(reporter).signed, equivocationReport(reporter).hashes.map(hash => hash === held), 'only the held change is signed so far')
      const third = await bare(2)
      await eventually(() => A.getHeads(third.signatures.doc()).join() === A.getHeads(server.store.workspace.signatures.doc()).join(), 'the third member never synced')
      third.signatures.change(doc => { doc[shardOf(refused)][refused] = signChange(project.keys[0], project.projectId, refused) })
      await eventually(() => storedSignatures(server.store.workspace.signatures.doc(), refused).length, 'the second signature never arrived')
      await eventually(() => equivocationReport(reporter).proven, 'the report was not refreshed when its signature arrived', 5000)
      await second.close()
    } finally {
      await closeEquivocation(bundle)
    }
  })
})

it('a reopened replica derives only the changes it has no stored entry for, and shows the same entries', { timeout: 90000 }, async () => {
  await withHub(async ({ root, project, server, replica, bare }) => {
    const directory = join(root, 'reopened-reader')
    let reader = await replica(1, { directory })
    const { result } = await execute(server.store, 'Altered, then the reader reopens')
    const original = await eventually(() => operationOf(reader, result.taskId), 'never relayed')
    const editor = await bare(2)
    await eventually(() => editor.board.doc().operations?.[original.operationId], 'the editor never synced')
    editor.board.change(doc => { doc.operations[original.operationId].payload.title = new A.ImmutableString('Rewritten') })
    const edit = A.getHeads(editor.board.doc())[0]
    await eventually(() => A.hasHeads(reader.docHandle.doc(), [edit]), 'the edit never reached the reader')
    await checked(reader)
    await eventually(() => reviewEntry(reader, edit), 'the edit was never listed')
    const changes = reader.attribution.metas.size
    const before = JSON.stringify(reader.getDoc().activity.map(({ id, kind, event, flags }) => ({ id, kind, event, flags })))
    await reader.close()
    // Count what the reopened replica derives: nothing it derived before.
    const add = ChangeLog.prototype.add
    let derived = 0
    ChangeLog.prototype.add = function (entry) { derived++; return add.call(this, entry) }
    try {
      reader = await replica(1, { directory })
      await checked(reader)
    } finally { ChangeLog.prototype.add = add }
    assert.ok(derived <= reader.attribution.metas.size - changes, `derived ${derived} changes again`)
    const shown = entryOf(reader, original.operationId)
    assert.equal(shown.changes[0].state, 'signed')
    assert.equal(shown.event.payload.title, 'Altered, then the reader reopens', 'shown as signed, as before the restart')
    assert.equal(reader.getDoc().activity.find(entry => entry.id === edit)?.kind, 'unrecognised')
    assert.ok(reviewEntry(reader, edit), 'and still listed for review')
    const after = JSON.stringify(reader.getDoc().activity.filter(entry => before.includes(entry.id)).map(({ id, kind, event, flags }) => ({ id, kind, event, flags })))
    assert.equal(after, before)
  })
})

it('a valid signature among concurrent values for its shard that arrive before its change is kept until its signer is known, and the change is signed when it arrives', { timeout: 90000 }, async () => {
  await withHub(async ({ project, server, replica, bare }) => {
    const late = await replica(0)
    const bob = await bare(1)
    await eventually(() => bob.board.doc().operations && bob.signatures.doc().v, 'Bob never synced')
    // Bob's next change, made but not yet sent; its signature is sent first, as one of two concurrent shard maps.
    const fork = A.change(A.clone(bob.board.doc(), { actor: machineActor(bob.key) }), doc => { doc.actors['early-actor'] = storageValue({ id: 'early-actor', handle: 'early', kind: 'agent', displayName: 'Early' }) })
    const [hash] = A.getHeads(fork), shard = shardOf(hash)
    const valid = signChange(bob.key, project.projectId, hash)
    const base = bob.signatures.doc()
    // An all-zero value sorts before the valid one: picking the lowest would keep it and drop the valid signature.
    const junk = A.change(A.clone(base), doc => { doc[shard] = { [hash]: new Uint8Array(64) } })
    const genuine = A.change(A.clone(base), doc => { doc[shard] = { [hash]: valid } })
    bob.signatures.update(doc => A.merge(A.merge(doc, junk), genuine))
    const signatures = server.store.workspace.signatures
    await eventually(() => A.hasHeads(signatures.doc(), A.getHeads(bob.signatures.doc())), 'the signatures never arrived')
    // The hub makes the shard one map again before the change arrives, keeping both candidates.
    await eventually(() => !server.store.attribution.reader.conflicted(shard), 'the hub never resolved the shard')
    assert.equal(storedSignatures(signatures.doc(), hash).length, 2, 'both candidates are kept while the signer cannot be established')
    bob.board.update(doc => A.merge(doc, fork))
    for (const runtime of [server.store, late]) await eventually(() => runtime.attribution.stateOf(hash).state === 'signed', `${runtime.role} never found the valid signature`)
    // Once its signer is known the hub keeps the valid one only.
    await eventually(() => storedSignatures(signatures.doc(), hash).length === 1, 'the hub never settled the candidates')
    assert.ok(Buffer.from(storedSignatures(signatures.doc(), hash)[0]).equals(valid))
  })
})

it('a change with many candidate signatures has them read once for each state of the signature document, however many times it is looked up, and at most 16 are kept while its signer is unknown', { timeout: 90000 }, async () => {
  await withHub(async ({ project, server, bare }) => {
    const bob = await bare(1)
    await eventually(() => bob.signatures.doc().v, 'Bob never synced')
    const hash = 'ab'.repeat(32), shard = shardOf(hash)
    const base = bob.signatures.doc()
    let merged = A.clone(base)
    for (let index = 0; index < 40; index++) merged = A.merge(merged, A.change(A.clone(base), doc => { doc[shard][hash] = new Uint8Array(randomBytes(64)) }))
    bob.signatures.update(doc => A.merge(doc, merged))
    const signatures = server.store.workspace.signatures
    await eventually(() => A.hasHeads(signatures.doc(), A.getHeads(bob.signatures.doc())), 'the candidates never arrived')
    const reader = server.store.attribution.reader
    assert.equal(reader.values(hash).length, 40)
    const backend = A.getBackend(signatures.doc())
    const getAll = backend.getAll
    let reads = 0
    backend.getAll = function (obj, prop, ...rest) { if (prop === hash) reads++; return getAll.call(this, obj, prop, ...rest) }
    try { for (let index = 0; index < 100; index++) reader.values(hash) } finally { backend.getAll = getAll }
    assert.equal(reads, 0, `the candidates were read ${reads} more times for 100 lookups of one state`)
    // Made one map again while no change of this hash is known: the candidates are kept, at most 16 of them.
    settleShard(server.store.attribution, shard)
    assert.equal(storedSignatures(signatures.doc(), hash).length, 16)
  })
})

it('an equivocation report and the signatures that prove it are kept once saving them succeeds, also when the first save failed', { timeout: 90000 }, async () => {
  await withHub(async context => {
    const { project, server } = context
    const failOnce = (cache, name) => { const save = cache[name].bind(cache); let failed = false; cache[name] = (...args) => { if (!failed) { failed = true; throw new Error(`disk full (${name})`) } return save(...args) } }
    const bundle = await equivocate(context, {
      refuser: 'first',
      prepareReport(runtime) {
        failOnce(runtime.signatureCache, 'addEquivocation')
        failOnce(runtime.signatureCache, 'addEquivocationProof')
      },
    })
    try {
      const { second, hashes, reporter } = bundle
      const cache = reporter.signatureCache
      await eventually(() => equivocationReport(reporter)?.proven, 'the equivocation was never proven')
      await eventually(() => cache.equivocations(10).length === 1 && hashes.every(hash => cache.equivocationProofs(cache.equivocations(10)[0][0]).has(hash)), 'the report or a proof was never saved after its first save failed')
      second.workspace.signatures.change(doc => { for (const hash of hashes) delete doc[shardOf(hash)][hash] })
      const signatures = server.store.workspace.signatures
      await eventually(() => A.hasHeads(signatures.doc(), A.getHeads(second.workspace.signatures.doc())), 'the deletion never arrived')
      await second.close()
      const reopened = await reopenReporter({ project, reporter, memberIndex: 0, server })
      try {
        const [kept] = reopened.getDoc().attribution.summary.equivocations
        assert.ok(kept, 'the report was lost after its first save failed')
        assert.equal(kept.proven, true, 'its proof was lost after its first save failed')
      } finally {
        await reopened.close()
      }
    } finally {
      await closeEquivocation(bundle)
    }
  })
})

it('an equivocation report whose first save failed is saved by the background retry also when no signature proves it', { timeout: 90000 }, async () => {
  await withHub(async context => {
    const failures = new Map()
    const bundle = await equivocate(context, {
      refuser: 'hub',
      sign: false,
      prepareReport(runtime) {
        const cache = runtime.signatureCache, save = cache.addEquivocation.bind(cache)
        failures.set(cache, 0)
        cache.addEquivocation = (...args) => { failures.set(cache, failures.get(cache) + 1); if (failures.get(cache) === 1) throw new Error('disk full (addEquivocation)'); return save(...args) }
      },
    })
    try {
      const { hashes, reporter } = bundle
      const cache = reporter.signatureCache
      await eventually(() => equivocationReport(reporter), 'the conflict was never reported')
      assert.equal(equivocationReport(reporter).proven, false)
      await eventually(() => cache.equivocations(10).length === 1, 'the report was never saved after its first save failed', 10000)
      const held = hashes.find(hash => A.hasHeads(reporter.docHandle.doc(), [hash]))
      assert.ok(held, 'the reporter holds one of the two changes')
      assert.deepEqual(cache.equivocations(10)[0][1].hashes, [held, hashes.find(hash => hash !== held)])
      assert.ok(failures.get(cache) >= 2, 'the save was retried')
    } finally {
      await closeEquivocation(bundle)
    }
  })
})

it('a signature whose first write into the signature document failed is written by the background retry, without another write by its machine', { timeout: 90000 }, async () => {
  await withHub(async ({ server }) => {
    const attribution = server.store.attribution
    const write = attribution.writeEntries.bind(attribution)
    let failures = 0
    attribution.writeEntries = (entries, ...rest) => { if (entries.length && !failures++) throw new Error('signature document unavailable'); return write(entries, ...rest) }
    await execute(server.store, 'Signed once, written later')
    const [hash] = A.getHeads(server.store.docHandle.doc())
    await eventually(() => failures > 0, 'the first write was never tried')
    await eventually(() => storedSignatures(server.store.workspace.signatures.doc(), hash).length === 1, 'the signature was never written after its first write failed', 10000)
    assert.equal(attribution.unwritten, 0)
  })
})

it('past 16 candidates for a change whose signer cannot be established, a signature that could be genuine is kept before any that cannot', async () => {
  const { keptCandidates, MAX_CANDIDATES } = await import('../lib/change-signatures.js')
  const projectId = 'cd'.repeat(32), hash = 'ef'.repeat(32)
  const [bob, carol, mallory] = [generateMachineKey(), generateMachineKey(), generateMachineKey()]
  const genuine = new Uint8Array(signChange(bob, projectId, hash))
  // Values that sort before the genuine one: a lowest-first bound would keep these and drop it.
  const junk = Array.from({ length: 40 }, (_, index) => { const value = new Uint8Array(64); value[0] = 0; value[1] = index; return value })
  const sorted = list => [...list].sort(Buffer.compare)
  const verify = (publicKey, value) => verifyChange(publicKey, projectId, hash, value)
  // The change has not arrived: any known machine may be its signer.
  const kept = keptCandidates({ values: sorted([...junk, genuine]), held: null, possible: [bob.publicKey, carol.publicKey], others: [], verify })
  assert.equal(kept.length, MAX_CANDIDATES)
  assert.ok(Buffer.from(kept[0]).equals(genuine), 'the value that verifies under a possible signer is kept first')
  // A possible signer flooding valid signatures of its own (a signer can make many with nonces of its choosing; Node's
  // Ed25519 makes one, so here a value starting 0x01 stands for one) keeps one place: another's genuine one is kept.
  const flood = Array.from({ length: 20 }, (_, index) => { const value = new Uint8Array(64); value[0] = 1; value[1] = index; return value })
  const floodVerify = (publicKey, value) => (publicKey === mallory.publicKey ? value[0] === 1 : verify(publicKey, value))
  const crowded = keptCandidates({ values: sorted([...flood, genuine]), held: null, possible: [mallory.publicKey, bob.publicKey], others: [], verify: floodVerify })
  assert.equal(crowded.length, MAX_CANDIDATES)
  assert.ok(crowded.some(value => Buffer.from(value).equals(genuine)), 'the genuine signature is dropped by one signer’s many')
  // The change has arrived and names a machine not known yet: a value a known machine signed cannot be its signature,
  // so it goes before any value no known key verifies, which may be the unknown machine's.
  const unknown = junk.slice(0, 20)
  const settled = keptCandidates({ values: sorted([...unknown, genuine]), held: null, possible: [], others: [bob.publicKey], verify })
  assert.equal(settled.length, MAX_CANDIDATES)
  assert.ok(!settled.some(value => Buffer.from(value).equals(genuine)), 'a signature by a machine that cannot be the signer is kept before one that may be')
  // Sixteen other known machines each with a valid signature of their own, ahead of the genuine signer in key order:
  // one value per possible signer is always kept, so the genuine one is not cut at the seventeenth place.
  const crowd = Array.from({ length: MAX_CANDIDATES }, () => generateMachineKey())
  const theirs = crowd.map(key => new Uint8Array(signChange(key, projectId, hash)))
  const many = keptCandidates({ values: sorted([...theirs, genuine]), held: null, possible: [...crowd.map(key => key.publicKey), bob.publicKey], others: [], verify })
  assert.ok(many.some(value => Buffer.from(value).equals(genuine)), 'sixteen other machines’ signatures pushed the genuine one out')
  assert.equal(many.length, MAX_CANDIDATES + 1)
  // The value this peer cached is kept first whatever else is there.
  assert.ok(Buffer.from(keptCandidates({ values: sorted([...junk, genuine]), held: junk[39], possible: [bob.publicKey], others: [], verify })[0]).equals(junk[39]))
})

it('past 16 candidate signatures arriving before their change, the valid one is kept when the hub settles the shard, and the change is signed when it arrives', { timeout: 90000 }, async () => {
  await withHub(async ({ project, server, bare }) => {
    const bob = await bare(1)
    await eventually(() => bob.board.doc().operations && bob.signatures.doc().v, 'Bob never synced')
    const fork = A.change(A.clone(bob.board.doc(), { actor: machineActor(bob.key) }), doc => { doc.actors['late-actor'] = storageValue({ id: 'late-actor', handle: 'late', kind: 'agent', displayName: 'Late' }) })
    const [hash] = A.getHeads(fork), shard = shardOf(hash)
    const valid = signChange(bob.key, project.projectId, hash)
    const base = bob.signatures.doc()
    let merged = A.clone(base)
    // Forty concurrent values that sort before the valid one, then the valid one.
    for (let index = 0; index < 40; index++) {
      const value = new Uint8Array(64); value[1] = index
      merged = A.merge(merged, A.change(A.clone(base), doc => { doc[shard][hash] = value }))
    }
    merged = A.merge(merged, A.change(A.clone(base), doc => { doc[shard][hash] = valid }))
    bob.signatures.update(doc => A.merge(doc, merged))
    const signatures = server.store.workspace.signatures
    await eventually(() => A.hasHeads(signatures.doc(), A.getHeads(bob.signatures.doc())), 'the candidates never arrived')
    // The hub settles the shard in passes, each verifying at most CANDIDATES_PER_PASS candidates of the change.
    assert.ok(settleShard(server.store.attribution, shard) > 1, 'the candidates were all examined in one pass')
    // The change is not in the board, so nothing else will finish examining it: its results are released for eviction.
    assert.ok(!server.store.attribution.examining.has(hash), 'a change examined only for a shard merge stays pinned')
    const kept = storedSignatures(signatures.doc(), hash)
    assert.equal(kept.length, 16)
    assert.ok(kept.some(value => Buffer.from(value).equals(valid)), 'the valid signature was dropped')
    bob.board.update(doc => A.merge(doc, fork))
    await eventually(() => server.store.attribution.stateOf(hash).state === 'signed', 'the hub never found the valid signature')
  })
})

it('a genuine signature behind sixteen identical junk values in a candidate list is read, kept first, and found', { timeout: 90000 }, async () => {
  const projectId = 'cd'.repeat(32), hash = 'ef'.repeat(32), shard = shardOf(hash)
  const key = generateMachineKey()
  const genuine = new Uint8Array(signChange(key, projectId, hash))
  const junk = new Uint8Array(64).fill(7)
  const doc = A.change(A.from(createSignaturesData()), draft => { draft[shard][hash] = [...Array(MAX_CANDIDATES).fill(junk), genuine] })
  // Every position is read and the values made distinct: the genuine one is not hidden behind the first sixteen.
  const values = storedSignatures(doc, hash)
  assert.equal(values.length, 2)
  assert.ok(values.some(value => Buffer.from(value).equals(genuine)), 'the genuine signature was not read')
  const kept = keptCandidates({ values: [...values].sort(Buffer.compare), possible: [key.publicKey], verify: (publicKey, value) => verifyChange(publicKey, projectId, hash, value) })
  assert.ok(Buffer.from(kept[0]).equals(genuine), 'the genuine signature is not kept first')

  // Through a hub: a member's change whose only signature sits behind sixteen copies of one junk value is signed.
  await withHub(async ({ project, server, bare }) => {
    const bob = await bare(1)
    await eventually(() => bob.board.doc().operations && bob.signatures.doc().v, 'Bob never synced')
    const { hash: change } = writeTask(bob, 'Signed behind junk')
    const signature = signChange(bob.key, project.projectId, change)
    bob.signatures.change(draft => { draft[shardOf(change)][change] = [...Array(MAX_CANDIDATES).fill(junk), signature] })
    await eventually(() => server.store.attribution.stateOf(change).state === 'signed', 'the hub never found the genuine signature')
  })
})

it('a change whose signature sits among hundreds of invalid candidates is examined within the per-slice bound, resumed across slices, each value once, and signed', { timeout: 120000 }, async () => {
  // A small memo of checks: the change under examination keeps its results, so no candidate is verified twice.
  await withHub(async ({ project, server, bare }) => {
    const attribution = server.store.attribution
    const slices = []
    const work = attribution.work.bind(attribution)
    attribution.work = () => { const before = attribution.verifications; try { return work() } finally { slices.push(attribution.verifications - before) } }
    const bob = await bare(1)
    await eventually(() => bob.board.doc().operations && bob.signatures.doc().v, 'Bob never synced')
    const { hash: change } = writeTask(bob, 'Signed among many')
    const junk = Array.from({ length: 600 }, (_, index) => { const value = new Uint8Array(64); value[0] = index >> 8; value[1] = index & 255; return value })
    const signature = signChange(bob.key, project.projectId, change)
    const start = attribution.verifications
    bob.signatures.change(draft => { draft[shardOf(change)][change] = [...junk, signature] })
    await eventually(() => attribution.stateOf(change).state === 'signed', 'the hub never found the genuine signature', 60000)
    const examined = slices.filter(count => count > 0)
    assert.ok(Math.max(...examined) <= CANDIDATES_PER_PASS, `a slice verified ${Math.max(...examined)} candidates of one change`)
    assert.ok(examined.length >= Math.ceil(601 / CANDIDATES_PER_PASS), `the examination was not spread across slices: ${examined.length}`)
    assert.ok(attribution.verifications - start <= 601, `${attribution.verifications - start} verifications for 601 distinct values: some were verified again`)
  }, { hubOptions: { attribution: { quietMs: 400, pollMs: 100, checksKept: 40 } } })
})

/**
 * A change by Bob's bare member that the hub holds and has verified, and a second change under its actor and sequence
 * number whose genuine signature Bob stores behind `stored` other values: the hub has not seen the second change.
 */
async function crowdedEquivocation({ project, server, bob }, stored) {
  const base = bob.board.doc()
  const { hash: held } = writeTask(bob, 'Held by the hub')
  bob.signatures.change(doc => { doc[shardOf(held)][held] = signChange(bob.key, project.projectId, held) })
  const other = A.change(A.clone(base, { actor: A.getActorId(base) }), doc => { doc.name = new A.ImmutableString('Refused by the hub') })
  const [refused] = A.getHeads(other)
  const signature = signChange(bob.key, project.projectId, refused)
  const junk = Array.from({ length: stored }, (_, index) => { const value = new Uint8Array(64); value[0] = index >> 8; value[1] = index & 255; return value })
  bob.signatures.change(doc => { doc[shardOf(refused)][refused] = [...junk, signature] })
  await eventually(() => server.store.attribution.stateOf(held).state === 'signed'
    && storedSignatures(server.store.workspace.signatures.doc(), refused).length === stored + 1, 'the hub never held the first change and every value of the second', 60000)
  // The sync message the hub refuses: it carries the second change (noteRefusedMessage).
  const message = { type: 'sync', documentId: server.store.attribution.board.documentId, senderId: 'bob-peer',
    data: A.encodeSyncMessage({ heads: [], need: [], have: [], changes: A.getChanges(base, other) }) }
  return { held, refused, signature, message }
}

it('an equivocation whose refused change has thousands of stored values is proven in bounded passes, shown as being checked until then, and reading it verifies nothing', { timeout: 120000 }, async () => {
  await withHub(async ({ project, server, bare }) => {
    const attribution = server.store.attribution
    const bob = await bare(1)
    await eventually(() => bob.board.doc().operations && bob.signatures.doc().v, 'Bob never synced')
    const stored = 2000
    const { held, refused, signature, message } = await crowdedEquivocation({ project, server, bob }, stored)
    // Every verification, counted by change, and every call to the verifier, a remembered result included.
    const verified = new Map(), keep = attribution.keepCheck.bind(attribution), verifies = attribution.verifies.bind(attribution)
    let calls = 0
    attribution.keepCheck = (hash, ...rest) => { verified.set(hash, (verified.get(hash) ?? 0) + 1); return keep(hash, ...rest) }
    attribution.verifies = (...args) => { calls++; return verifies(...args) }
    const before = attribution.verifications
    assert.equal(attribution.noteRefusedMessage(message, new Error('duplicate seq')), true)
    const inCall = attribution.verifications - before
    assert.ok(inCall <= 2 * CANDIDATES_PER_PASS, `reporting the conflict verified ${inCall} values in one call`)
    const early = attribution.summary().equivocations[0]
    assert.deepEqual(early.hashes, [held, refused])
    assert.equal(early.proven, false, 'shown as proven before its proof was complete')
    assert.equal(early.checking, true, 'not shown as being checked while its proof is incomplete')
    // Reading the report again, with a new cache key each time, calls no verifier at all.
    calls = 0
    for (let index = 0; index < 3; index++) { attribution.version++; attribution.summary() }
    assert.equal(calls, 0, `three reads of the summary called the verifier ${calls} times`)
    // Proven after enough passes, each stored value verified once, and its genuine signature kept as the proof.
    const report = await eventually(() => attribution.summary().equivocations[0].proven && attribution.summary().equivocations[0], 'the report was never proven', 60000)
    assert.deepEqual([report.signed, report.checking], [[true, true], false])
    assert.ok(verified.get(refused) <= stored + 1, `${verified.get(refused)} verifications for ${stored + 1} distinct values: some were verified again`)
    const [key] = attribution.equivocations.keys()
    await eventually(() => server.store.signatureCache.equivocationProofs(key).size === 2, 'the proof was never saved')
    assert.ok(Buffer.from(server.store.signatureCache.equivocationProofs(key).get(refused)).equals(signature), 'the proof kept is not the genuine signature')
    assert.match(reviewView(server.store.getDoc(), 'Board').listing, /signed two different changes with sequence number/)
  })
})

it('a conflicting change whose signatures are still being checked is said to be so on the board and in client review, not unsigned', async () => {
  const { reviewNotice } = await import('../ui-prototype/src/attribution.js')
  const report = { document: 'board', actor: 'ab'.repeat(16), seq: 3, machineId: null, relayedBy: null, hashes: ['ab'.repeat(32), 'cd'.repeat(32)],
    signed: [true, false], proven: false, checking: true }
  const doc = report => ({ attribution: { summary: { equivocations: [report] }, review: [], waiting: [] }, activity: [] })
  const notice = reviewNotice(doc(report).attribution).join('\n')
  assert.match(notice, /conflicts with one already here, and their signatures are still being checked\./)
  assert.doesNotMatch(notice, /signed/)
  const { listing } = reviewView(doc(report), 'Board')
  assert.match(listing, /conflicts with one already here; their signatures are still being checked\./)
  assert.doesNotMatch(listing, /signed/)
  // Once checked, each says which of the two is signed.
  const checked = { ...report, checking: false }
  assert.match(reviewNotice(doc(checked).attribution).join('\n'), /conflicts with one already here, and only one of them is signed\./)
  assert.match(reviewView(doc(checked), 'Board').listing, /conflicts with one already here; only one of them is signed\./)
})

it('a signed change examined for a shard merge is released once the merge is written, so its results can be evicted again', { timeout: 90000 }, async () => {
  await withHub(async ({ project, server, bare }) => {
    const attribution = server.store.attribution
    const bob = await bare(1)
    await eventually(() => bob.board.doc().operations && bob.signatures.doc().v, 'Bob never synced')
    const { hash } = writeTask(bob, 'Signed, then crowded'), shard = shardOf(hash)
    const signature = signChange(bob.key, project.projectId, hash)
    bob.signatures.change(doc => { doc[shard][hash] = signature })
    await eventually(() => attribution.stateOf(hash).state === 'signed', 'the hub never verified the change')
    // Forty values that sort before its signature, in one candidate list that keeps the signature too, so nothing is
    // missing and no repair rewrites the entry while they arrive.
    const junk = Array.from({ length: 40 }, (_, index) => { const value = new Uint8Array(64); value[2] = index + 1; return value })
    bob.signatures.change(doc => { doc[shard][hash] = [...junk, signature] })
    await eventually(() => storedSignatures(server.store.workspace.signatures.doc(), hash).length === 41, 'the values never arrived')
    assert.ok(settleShard(attribution, shard) > 1, 'the values were all examined in one pass')
    assert.equal(attribution.stateOf(hash).state, 'signed')
    assert.ok(!attribution.examining.has(hash), 'a signed change examined for a merge stays pinned after the merge is written')
  })
})

it('a shard whose deferred merge is no longer needed is released, on the hub and on a replica', { timeout: 90000 }, async () => {
  await withHub(async ({ server, replica }) => {
    const junk = Array.from({ length: 40 }, (_, index) => { const value = new Uint8Array(64); value[2] = index + 1; return value })
    // Concurrent values at one shard key, one of them a map with forty values for a change no peer has: its merge takes
    // passes. `winner` is written by the greater actor, so it is the value the shard key reads as.
    const conflict = (handle, shard, hash, actors, winner) => {
      const base = handle.doc()
      const crowded = A.change(A.clone(base, { actor: actors[0] }), doc => { doc[shard] = { [hash]: junk } })
      const other = A.change(A.clone(base, { actor: actors[1] }), doc => { doc[shard] = winner })
      handle.update(doc => A.merge(A.merge(doc, crowded), other))
    }
    // On the hub: a conflicted shard's merge is deferred, then another writer makes the shard one map first.
    const hub = server.store.attribution, hubSignatures = server.store.workspace.signatures
    const hubHash = 'cd'.repeat(32), hubShard = shardOf(hubHash)
    conflict(hubSignatures, hubShard, hubHash, ['a1'.repeat(16), 'a2'.repeat(16)], {})
    hub.reader.changed(hubShard)
    hub.resolveShards.add(hubShard)
    hub.inPass(() => hub.resolveConflictedShards())
    assert.ok(hub.merging.has(hubShard), 'the hub merged the shard in one pass')
    hubSignatures.change(doc => { doc[hubShard] = {} })
    hub.reader.changed(hubShard)
    hub.inPass(() => hub.resolveConflictedShards())
    assert.ok(!hub.resolveShards.has(hubShard))
    assert.ok(!hub.merging.has(hubShard), 'a shard that left the hub’s list stays pinned')
    // On a replica: writing its own signature into a shard that is not a map defers on the merge; once another writer
    // has made the shard a map, the signature is written into it without one.
    const member = await replica(0)
    const own = member.attribution, ownSignatures = member.workspace.signatures
    const memberHash = 'ef'.repeat(32), memberShard = shardOf(memberHash)
    conflict(ownSignatures, memberShard, memberHash, ['b1'.repeat(16), 'b2'.repeat(16)], 'not a map')
    own.reader.changed(memberShard)
    assert.equal(isMapValue(ownSignatures.doc()[memberShard]), false, 'the shard key reads as a map')
    const entry = { hash: `${memberShard}${'01'.repeat(31)}`, machineId: member.machineKey.machineId, signature: new Uint8Array(64).fill(9) }
    assert.throws(() => own.inPass(() => own.writeEntries([entry])), VerificationDeferred)
    assert.ok(own.merging.has(memberShard))
    ownSignatures.change(doc => { doc[memberShard] = {} })
    own.reader.changed(memberShard)
    own.inPass(() => own.writeEntries([entry]))
    assert.ok(!own.merging.has(memberShard), 'a shard written into as a map after its merge was deferred stays pinned')
  })
})

// ---- What must always hold (docs/PARDNER-TRUST-DESIGN.md, section 3): views load, an honest signed change is
// eventually shown as signed, no specific innocent machine is named, and "all signed" is said only when it is so. ----

/** A task.create made on a copy of a bare member's board, not yet on it: its hash is known before anyone receives it. */
function prepared(member, title, base = member.board.doc()) {
  const { change } = prepareOperation(base, { operationId: randomUUID(), actorId: 'alice', type: 'task.create', payload: { title } },
    { replicaId: 'replica-bare', timestamp: new Date().toISOString() })
  const doc = A.change(A.clone(base, { actor: A.getActorId(base) }), change)
  return { doc, hash: A.getHeads(doc)[0] }
}

it('an equivocation under an actor ID of any length is saved, and checking goes on; a report the cache refuses is not retried forever', { timeout: 120000 }, async () => {
  await withHub(async ({ root, project, server, bare }) => {
    const actor = 'ab'.repeat(120)
    const bundle = await equivocate({ root, project, server }, { refuser: 'second', sign: false, actor })
    try {
      const { reporter } = bundle
      const attribution = reporter.attribution
      await eventually(() => attribution.equivocations.size === 1, 'the conflict was never reported')
      await eventually(() => reporter.signatureCache.equivocations(10).length === 1, 'the report was never saved')
      assert.equal(attribution.unsavedReports.size, 0)
      const bob = await bare(2)
      await eventually(() => bob.board.doc().operations && bob.signatures.doc().v, 'Bob never synced')
      const { hash } = writeTask(bob, 'Honest after the report')
      bob.signatures.change(draft => { draft[shardOf(hash)][hash] = signChange(bob.key, project.projectId, hash) })
      await eventually(() => server.store.attribution.stateOf(hash).state === 'signed', 'the honest change was never checked', 10000)
      const cache = reporter.signatureCache
      const save = cache.addEquivocation
      cache.addEquivocation = () => requireValue(false, 'Invalid equivocation report')
      const error = console.error
      console.error = () => {}
      try {
        const report = { ...attribution.equivocations.values().next().value, seq: 99 }
        attribution.equivocations.set('board:refused:99', report)
        attribution.unsavedReports.add('board:refused:99')
        const failures = attribution.failures.count
        assert.doesNotThrow(() => attribution.saveEquivocations())
        assert.equal(attribution.unsavedReports.size, 0, 'a report the cache refuses is retried forever')
        assert.equal(attribution.failures.count, failures + 1)
        assert.ok(reporter.getDoc().attribution.summary.equivocations.some(shown => shown.seq === 99), 'and it is still shown')
      } finally {
        cache.addEquivocation = save
        console.error = error
      }
    } finally {
      await closeEquivocation(bundle)
    }
  })
})

it('any one step of a background slice may keep failing: an honest signed change is still verified within three slices, and a repeating failure redraws nothing', { timeout: 240000 }, async () => {
  await withHub(async ({ project, server, bare }) => {
    const attribution = server.store.attribution
    const member = await bare(0)
    await eventually(() => member.board.doc().operations && member.signatures.doc().v, 'the member never synced')
    let slices = 0
    const slice = attribution.slice.bind(attribution)
    attribution.slice = () => { slices++; return slice() }
    const fault = () => { throw new Error('injected fault') }
    const placeholder = '0'.repeat(64)
    // Each step made to throw at every slice, and given work, so it runs in every slice; then put back.
    const steps = {
      // The board's own immediate derivation throws too, so derivation stays incomplete.
      derive: [() => { attribution.log.slice = fault }, () => { delete attribution.log.slice }],
      'derive-save': [() => { attribution.log.save = fault }, () => { delete attribution.log.save }],
      equivocation: [() => { attribution.saveEquivocations = fault }, () => { delete attribution.saveEquivocations }],
      sign: [() => { attribution.confirmOwn = fault; attribution.uncached.set(placeholder, null) }, () => { attribution.uncached.delete(placeholder); delete attribution.confirmOwn }],
      outbox: [() => { attribution.flushOutbox = fault; attribution.outboxRetry = true }, () => { delete attribution.flushOutbox }],
      repair: [() => { attribution.restoreMissing = fault; attribution.repairs.add(placeholder) }, () => { attribution.repairs.delete(placeholder); delete attribution.restoreMissing }],
      shards: [() => { attribution.resolveConflictedShards = fault; attribution.resolveShards.add(SHARDS[0]) }, () => { delete attribution.resolveConflictedShards }],
    }
    const error = console.error
    console.error = () => {}
    try {
      for (const [step, [arm, disarm]] of Object.entries(steps)) {
        arm()
        try {
          // The signature reaches the hub first, so the change is verified in the first check after it arrives.
          const honest = prepared(member, `Honest while ${step} fails`)
          member.signatures.change(draft => { draft[shardOf(honest.hash)][honest.hash] = signChange(member.key, project.projectId, honest.hash) })
          await eventually(() => storedSignatures(server.store.workspace.signatures.doc(), honest.hash).length, `${step}: the signature never arrived`)
          const failures = attribution.failures.count
          member.board.update(doc => A.merge(doc, honest.doc))
          await eventually(() => attribution.metas.has(honest.hash), `${step}: the change never arrived`)
          const start = slices
          await eventually(() => attribution.stateOf(honest.hash).state === 'signed', `${step}: the honest change was never verified`)
          assert.ok(slices - start <= 3, `${step}: verified only after ${slices - start} slices`)
          await eventually(() => attribution.failures.count > failures, `${step}: the step never ran`)
          if (step === 'derive-save') {
            // It keeps failing every second; only its first failure was announced.
            let updates = 0
            const count = () => updates++
            attribution.on('update', count)
            const before = attribution.failures.count
            await delay(3500)
            attribution.off('update', count)
            assert.ok(attribution.failures.count >= before + 2, 'the step stopped failing')
            assert.equal(updates, 0, 'a failure that repeats redraws the board every second')
          }
        } finally { disarm() }
      }
      // A change whose check throws is checked again later; the rest of its batch is checked at once.
      const poison = prepared(member, 'Its check throws')
      const honest = prepared(member, 'Checked beside it', poison.doc)
      const check = attribution.check.bind(attribution)
      attribution.check = hash => (hash === poison.hash ? fault() : check(hash))
      try {
        member.signatures.change(draft => { draft[shardOf(honest.hash)][honest.hash] = signChange(member.key, project.projectId, honest.hash) })
        await eventually(() => storedSignatures(server.store.workspace.signatures.doc(), honest.hash).length, 'the signature never arrived')
        member.board.update(doc => A.merge(doc, honest.doc))
        await eventually(() => attribution.metas.has(honest.hash), 'the changes never arrived')
        const start = slices
        await eventually(() => attribution.stateOf(honest.hash).state === 'signed', 'a throwing check stopped the rest of its batch')
        assert.ok(slices - start <= 3, `verified only after ${slices - start} slices`)
        assert.ok(attribution.queue.includes(poison.hash), 'the change whose check threw is not checked again')
      } finally { delete attribution.check }
      await eventually(() => attribution.stateOf(poison.hash).state !== 'pending' || attribution.stateOf(poison.hash).reason !== 'checking', 'the throwing change was never checked once it could be')
    } finally { console.error = error }
  })
})

it('a change found in storage after a restart names no relayer, never the machine its actor names; one whose actor names no machine is not left pending', { timeout: 120000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'pardner-relayer-'))
  const project = testProject({ members: 2 })
  const directory = join(root, 'hub')
  const opened = []
  const serve = async () => {
    const server = new AutomergeSyncServer({ store: hubRuntime(directory, { actors, project, retryMs: 100, attribution: unsignedTiming }), env: {}, apiToken: 'relayer-token',
      httpPort: 0, wsPort: 0, logger: {} })
    opened.push(server)
    await server.start()
    await admitMembers(server.store, project)
    return server
  }
  const members = []
  try {
    let server = await serve()
    // Member 0 writes one change under member 1's actor prefix, and one under an actor naming no machine.
    const forger = await bareMember(server, project, 0)
    members.push(forger)
    forger.board.update(doc => A.clone(doc, { actor: machineActor(project.keys[1]) }))
    const forged = writeTask(forger, 'Under another machine’s actor')
    forger.board.update(doc => A.clone(doc, { actor: randomBytes(24).toString('hex') }))
    const stranger = writeTask(forger, 'Under an actor naming no machine')
    await eventually(() => operationOf(server.store, forged.taskId) && operationOf(server.store, stranger.taskId), 'the changes never reached the hub')
    await forger.repo.shutdown()
    await server.stop()
    // Reopened, the hub finds both in its storage: nobody it knows delivered them.
    server = await serve()
    const unknown = await eventually(() => stateOf(server.store, stranger.operationId) === 'unattributed' && signerOf(server.store, stranger.operationId),
      () => `the change naming no machine stayed ${JSON.stringify(signerOf(server.store, stranger.operationId))}`)
    assert.deepEqual([unknown.reason, unknown.relayedBy], ['unknown-signer', null])
    const waiting = await eventually(() => signerOf(server.store, forged.operationId)?.waitingFor && signerOf(server.store, forged.operationId), 'the forged change was never waited for')
    assert.deepEqual([waiting.state, waiting.waitingFor], ['pending', project.keys[1].machineId], 'it waits for the machine its actor names')
    // That machine connects and has nothing to send: the change is unattributed, and the machine is not named as its relayer.
    const victim = await bareMember(server, project, 1)
    members.push(victim)
    const verdict = await eventually(() => stateOf(server.store, forged.operationId) === 'unattributed' && signerOf(server.store, forged.operationId), 'the forged change was never resolved')
    assert.equal(verdict.claimed, project.keys[1].machineId)
    assert.equal(verdict.relayedBy, null, 'the machine whose actor was used is named as the relayer')
    // Every surface says so.
    const doc = server.store.getDoc()
    const { signerLine } = await import('../ui-prototype/src/attribution.js')
    const entry = doc.activity.find(item => item.key === forged.operationId)
    assert.match(signerLine(doc.attribution, entry).text, /^Unattributed: no signature arrived · relayer unknown/)
    assert.match(activityItems(doc).find(item => item.entry === entry.id).signerLine, /^Unattributed: no signature arrived · relayer unknown/)
    assert.match(reviewView(doc, 'Board').listing, /\nUnattributed: its signer isn’t a machine of this project · relayer unknown/)
    assert.doesNotMatch(reviewView(doc, 'Board').listing, /relayed by/)
  } finally {
    await Promise.allSettled(members.map(member => member.repo.shutdown()))
    for (const server of opened.reverse()) await server.stop().catch(() => {})
    await rm(root, { recursive: true, force: true })
  }
})

it('a change whose machine goes offline stays pending, is listed for review as pending once it has waited, and nothing says every change is signed meanwhile', { timeout: 90000 }, async () => {
  const waitingOptions = { attribution: { ...timing, catchUpMs: 1000, pendingNoticeMs: 1500 } }
  await withHub(async ({ server, replica, bare }) => {
    const reader = await replica(1, waitingOptions)
    const member = await bare(0)
    const written = writeTask(member, 'Unsigned, then its machine goes offline')
    await eventually(() => operationOf(server.store, written.taskId), 'the change never reached the hub')
    await member.repo.shutdown()
    const { emptyReview, reviewNotice, waitingLong } = await import('../ui-prototype/src/attribution.js')
    for (const runtime of [server.store, reader]) {
      await eventually(() => stateOf(runtime, written.operationId) === 'pending', `${runtime.role} never saw the change`)
      // Pending, not yet listed: nothing claims every change is signed.
      const early = runtime.getDoc().attribution
      if (!early.waiting.length) {
        assert.doesNotMatch(reviewView(runtime.getDoc(), 'Board').listing, /Every change here is signed/)
        assert.notEqual(emptyReview(early), 'Every change here is signed by a member machine.')
      }
      const listed = await eventually(() => runtime.getDoc().attribution.waiting.find(item => item.change === written.hash), `${runtime.role} never listed the waiting change`)
      assert.deepEqual([listed.state, listed.overdue], ['pending', true])
      const doc = runtime.getDoc()
      assert.ok(!doc.attribution.review.some(item => item.change === written.hash), 'a change waiting for its machine is not flagged')
      assert.equal(stateOf(runtime, written.operationId), 'pending', 'it is never timed into unattributed while its machine is offline')
      assert.ok(waitingLong({ entry: doc.activity.find(item => item.key === written.operationId) }), 'the browser lists it under review')
      assert.match(reviewNotice(doc.attribution).join('\n'), /One change has waited a while for its signature, which may only mean the machine that sent it is offline\. It’s listed under review as pending\./)
      const { listing, waiting } = reviewView(doc, 'Board')
      assert.equal(waiting.length, 1)
      assert.match(listing, /1 change has waited a while for a signature, which may only mean the machine that sent it is offline:\n\nSignature pending · waiting for /)
      assert.doesNotMatch(listing, /Every change here is signed/)
    }
  }, { hubOptions: waitingOptions })
  // Said only when nothing is outstanding.
  const { emptyReview } = await import('../ui-prototype/src/attribution.js')
  assert.equal(emptyReview({ summary: { pending: 0 } }), 'Every change here is signed by a member machine.')
  assert.equal(emptyReview({ summary: { pending: 2, checking: 1 } }), 'Nothing needs review so far, but 2 changes are still waiting for a signature or being checked.')
  assert.equal(emptyReview(null), 'This service checks no signatures.')
})

it('a connected relayer’s missing signature becomes unattributed after the catch-up limit', { timeout: 90000 }, async () => {
  await withHub(async ({ project, server, bare }) => {
    const member = await bare(0)
    await eventually(() => member.board.doc().operations, 'the member never synced')
    const written = writeTask(member, 'Unsigned on a live connection')
    await eventually(() => stateOf(server.store, written.operationId) === 'pending', 'the change never reached the hub')
    await delay(timing.quietMs * 2)
    assert.equal(stateOf(server.store, written.operationId), 'pending', 'it is waited for while the limit lasts')
    const verdict = await eventually(() => stateOf(server.store, written.operationId) === 'unattributed' && signerOf(server.store, written.operationId),
      'the bounded wait never produced a verdict', 10000)
    assert.equal(verdict.relayedBy, project.keys[0].machineId, 'named as the machine that delivered it')
  }, { hubOptions: { attribution: { ...timing, catchUpMs: 2000 } } })
})
