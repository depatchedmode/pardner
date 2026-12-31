import assert from 'node:assert/strict'
import { rm, cp, mkdtemp } from 'node:fs/promises'
import { fork } from 'node:child_process'
import { once } from 'node:events'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomBytes, randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import * as A from '@automerge/automerge'
import { actorPrefix, machineActor, machinePrefix, shardOf, signChange, signaturesDocumentUrl } from '../lib/change-signatures.js'
import { actorId as actorFor } from '../lib/client-identity.js'
import { machineKeyPem } from '../lib/machine-key.js'
import { supersededRevisionKey } from '../lib/workspace-schema.js'
import { storageValue } from '../lib/workspace-values.js'
import { operationFingerprint, storedOperationId } from '../lib/operation-identity.js'
import { DurableRepo } from '../lib/durable-repo.js'
import { NodeFSStorageAdapter } from '../lib/nodefs-storage-adapter.js'
import { storedSignatures } from '../lib/change-signatures.js'
import { concurrentTests } from '../support/concurrent-tests.js'
import { hubRuntime, testProject } from '../support/machines.js'
import { actors, eventually, execute, operationOf, relay, sampler, signerOf, stateOf, timing, unsignedTiming, withHub, writeTask } from '../support/signed-hub.js'

// Every change a machine makes is signed and every peer checks it (docs/PARDNER-TRUST-DESIGN.md, section 3).
// Changes are applied first and checked after; none is refused, dropped or hidden.

// Each test has its own hub and replicas and mostly waits for them.
const it = concurrentTests('signed changes', 4)

it('every change carries its machine’s actor prefix, the creation change included, and each load draws a new suffix', { timeout: 60000 }, async () => {
  await withHub(async ({ project, server, replica }) => {
    const prefixOf = key => machinePrefix(key.publicKey)
    const first = A.getChangesMetaSince(server.store.docHandle.doc(), [])[0]
    assert.equal(first.seq, 1)
    assert.equal(actorPrefix(first.actor), prefixOf(project.owner), 'the board’s creation change is the hub machine’s')
    const signatureCreation = A.getChangesMetaSince(server.store.workspace.signatures.doc(), [])[0]
    assert.equal(actorPrefix(signatureCreation.actor), prefixOf(project.owner), 'so is the signature document’s')
    const directory = join(server.store.directory, '..', 'reopened')
    let writer = await replica(0, { directory })
    await execute(writer, 'Before reopening')
    const firstActor = A.getActorId(writer.docHandle.doc())
    await writer.close()
    writer = await replica(0, { directory })
    const { result } = await execute(writer, 'After reopening')
    const secondActor = A.getActorId(writer.docHandle.doc())
    assert.notEqual(secondActor, firstActor, 'a new load, a new suffix')
    assert.equal(actorPrefix(secondActor), prefixOf(project.keys[0]))
    const own = A.getChangesMetaSince(writer.docHandle.doc(), []).filter(meta => actorPrefix(meta.actor) === prefixOf(project.keys[0]))
    assert.ok(own.some(meta => meta.actor === secondActor && meta.seq === 1), 'its sequence starts again at 1')
    await eventually(() => stateOf(server.store, operationOf(server.store, result.taskId)?.operationId) === 'signed', 'the hub never attributed the change')
    for (const meta of A.getChangesMetaSince(server.store.docHandle.doc(), [])) {
      assert.ok([prefixOf(project.owner), ...project.keys.map(prefixOf)].includes(actorPrefix(meta.actor)), `change ${meta.hash} has a machine actor`)
    }
  })
})

it('a change relayed by the hub to another member shows its original signer there, and an Actor its machine may not act as is flagged', { timeout: 60000 }, async () => {
  await withHub(async ({ project, server, replica }) => {
    // Member 0's own human Actor, as the client registers it, and member 1's.
    const own = actorFor(project.keys[0].machineId), other = actorFor(project.keys[1].machineId)
    for (const [id, handle] of [[own, 'member-zero'], [other, 'member-one']]) {
      await server.store.execute({ operationId: randomUUID(), actorId: 'alice', type: 'actor.register', payload: { id, handle, kind: 'human' } })
    }
    const writer = await replica(0), reader = await replica(1)
    const { result } = await execute(writer, 'Written by member 0', own)
    const operation = await eventually(() => operationOf(reader, result.taskId), 'the change never reached the reader')
    const signer = await eventually(() => signerOf(reader, operation.operationId)?.state === 'signed' && signerOf(reader, operation.operationId), 'never attributed')
    assert.equal(signer.machineId, project.keys[0].machineId, 'the writer, not the hub that relayed it')
    assert.equal(signerOf(server.store, operation.operationId).machineId, project.keys[0].machineId)
    assert.equal(signer.actorMismatch, undefined, 'a machine may act as its own person')
    assert.equal(reader.getDoc().attribution.machines[project.keys[0].machineId].personName, 'Member 0')
    // Peers take a machine's word for which of its Actors acted, but not for another person's Actor.
    const { result: claimed } = await execute(writer, 'Claims to be member 1', other)
    const impersonation = await eventually(() => operationOf(reader, claimed.taskId), 'never relayed')
    await eventually(() => signerOf(reader, impersonation.operationId)?.state === 'signed', 'never attributed')
    assert.equal(signerOf(reader, impersonation.operationId).actorMismatch, true)
    assert.equal(signerOf(reader, impersonation.operationId).machineId, project.keys[0].machineId, 'still shown as made by the machine that signed it')
    const review = reader.getDoc().attribution.review
    assert.ok(review.some(entry => entry.change === signerOf(reader, impersonation.operationId).hash && entry.actorMismatch && entry.flags.actorMismatch))
    assert.ok(!review.some(entry => entry.change === signer.hash))
  })
})

it('accepts another Actor completing a to-do and flags a signer writing a different completer than it reports', { timeout: 60000 }, async () => {
  await withHub(async ({ project, server, replica, bare }) => {
    const alice = actorFor(project.keys[0].machineId)
    const bob = actorFor(project.keys[1].machineId)
    for (const [id, handle] of [[alice, 'alice-person'], [bob, 'bob-person']]) {
      await server.store.execute({ operationId: randomUUID(), actorId: 'alice', type: 'actor.register', payload: { id, handle, kind: 'human' } })
    }
    const { result: { taskId } } = await server.store.execute({ operationId: randomUUID(), actorId: 'alice', type: 'task.create', payload: { title: 'Completion policy' } })
    const { result: { commentId } } = await server.store.execute({ operationId: randomUUID(), actorId: 'alice', type: 'todo.add', payload: { taskId, to: bob, text: 'Check the evidence' } })
    const other = await server.store.execute({ operationId: randomUUID(), actorId: 'alice', type: 'todo.add', payload: { taskId, to: bob, text: 'Check the build' } })
    const writer = await replica(0)
    const reader = await replica(1)
    const requestId = randomUUID()
    const payload = { commentId }
    const type = 'todo.complete'
    const actorId = alice
    const done = await writer.execute({ operationId: randomUUID(), type, actorId: alice, payload: { commentId: other.result.commentId } })
    const approved = await eventually(() => reader.getDoc().activity.find(entry => entry.key === done.operationId && entry.changes[0].state === 'signed'), 'valid completion never synced')
    assert.equal(approved.review, false)
    assert.equal(approved.actorId, alice)
    assert.equal(approved.shows.payload.assignee, bob)
    assert.equal(reader.getDoc().comments[other.result.commentId].todo.completion.actorId, alice)
    const member = await bare(0)
    const fingerprint = operationFingerprint({ type, actorId, payload })
    const operationId = storedOperationId(requestId, fingerprint)
    const timestamp = new Date().toISOString()
    const event = { operationId, requestId, type, actorId, fingerprint, payload, taskId, replicaId: 'direct-member',
      timestamp, recordIds: [taskId], result: { taskId, commentId }, changes: [] }
    member.board.change(doc => {
      doc.todoCompletions[commentId] = storageValue({ operationId, actorId: bob, timestamp })
      doc.operations[operationId] = storageValue(event)
      doc.operationRequests[requestId] = storageValue(operationId)
    })
    const [change] = A.getHeads(member.board.doc())
    member.signatures.change(doc => { doc[shardOf(change)][change] = signChange(member.key, project.projectId, change) })
    const entry = await eventually(() => reader.getDoc().activity.find(entry => entry.key === operationId && entry.changes[0].state === 'signed'), 'direct completion never synced')
    assert.equal(entry.changes[0].machineId, project.keys[0].machineId)
    assert.equal(entry.flags.mismatch, true)
    assert.ok(entry.changes[0].mismatch.some(item => item.map === 'todoCompletions' && item.claimed.actorId === alice && item.wrote.actorId === bob))
  })
})

it('a change with no signature is applied everywhere, pending, then unattributed and named with the machine that relayed it', { timeout: 60000 }, async () => {
  await withHub(async ({ project, server, replica, bare }) => {
    const reader = await replica(1)
    const member = await bare(0)
    const states = { hub: new Set(), reader: new Set() }
    const written = writeTask(member, 'Never signed')
    const sample = setInterval(() => {
      const hubOp = operationOf(server.store, written.taskId), readerOp = operationOf(reader, written.taskId)
      if (hubOp) states.hub.add(stateOf(server.store, hubOp.operationId))
      if (readerOp) states.reader.add(stateOf(reader, readerOp.operationId))
    }, 10)
    try {
      await eventually(() => stateOf(reader, written.operationId) === 'unattributed', () => `reader saw ${[...states.reader]}`)
      await eventually(() => stateOf(server.store, written.operationId) === 'unattributed', 'the hub never resolved it')
    } finally { clearInterval(sample) }
    assert.ok(states.hub.has('pending') && states.reader.has('pending'), 'pending first')
    assert.ok(!states.hub.has('signed') && !states.reader.has('signed'))
    const atHub = signerOf(server.store, written.operationId)
    assert.equal(atHub.relayedBy, project.keys[0].machineId, 'the hub names the machine that sent it')
    assert.equal(atHub.claimed, project.keys[0].machineId)
    assert.equal(atHub.reason, 'missing')
    assert.equal(signerOf(reader, written.operationId).relayedBy, project.keys[0].machineId, 'the reader learns it from the hub')
    // Never dropped or hidden: the task is on every board, and every peer holds the same changes.
    assert.equal(reader.getDoc().tasks[written.taskId].title, 'Never signed')
    await eventually(() => A.getHeads(reader.docHandle.doc()).join() === A.getHeads(server.store.docHandle.doc()).join(), 'the peers did not converge')
    assert.ok(reader.getDoc().attribution.review.some(entry => entry.change === written.hash && entry.state === 'unattributed'))
  }, { hubOptions: { attribution: unsignedTiming } })
})

it('a signature that arrives after its change turns pending into attributed, and a bad one is flagged', { timeout: 60000 }, async () => {
  await withHub(async ({ project, server, replica, bare }) => {
    const reader = await replica(1)
    const member = await bare(0)
    // Pending while the signature is held back, then attributed once it arrives.
    const late = writeTask(member, 'Signed late')
    await eventually(() => stateOf(server.store, late.operationId) === 'pending', 'the hub never saw the change')
    await eventually(() => stateOf(reader, late.operationId) === 'pending', 'the reader never saw the change')
    member.signatures.change(doc => { doc[shardOf(late.hash)][late.hash] = signChange(member.key, project.projectId, late.hash) })
    await eventually(() => stateOf(server.store, late.operationId) === 'signed', 'the hub never attributed it')
    await eventually(() => stateOf(reader, late.operationId) === 'signed', 'the reader never attributed it')
    assert.equal(signerOf(reader, late.operationId).machineId, project.keys[0].machineId)
    // A signature made by another key does not count: the signer is read from the actor, never the entry.
    const forged = writeTask(member, 'Badly signed')
    member.signatures.change(doc => { doc[shardOf(forged.hash)][forged.hash] = signChange(project.keys[1], project.projectId, forged.hash) })
    await eventually(() => stateOf(server.store, forged.operationId) === 'unattributed', 'the hub never flagged it')
    assert.equal(signerOf(server.store, forged.operationId).reason, 'invalid')
    await eventually(() => stateOf(reader, forged.operationId) === 'unattributed', 'the reader never flagged it')
    // Random bytes are flagged the same way.
    const junk = writeTask(member, 'Junk signature')
    member.signatures.change(doc => { doc[shardOf(junk.hash)][junk.hash] = new Uint8Array(randomBytes(64)) })
    await eventually(() => signerOf(server.store, junk.operationId)?.reason === 'invalid' && stateOf(server.store, junk.operationId) === 'unattributed', 'junk never flagged')
  }, { hubOptions: { attribution: unsignedTiming } })
})

it('a signature entry deleted from the shared document stays attributed where it was seen, and is written back', { timeout: 60000 }, async () => {
  await withHub(async ({ server, replica, bare }) => {
    const writer = await replica(0), reader = await replica(1)
    const { result } = await execute(writer, 'Keep my signature')
    const operation = await eventually(() => operationOf(reader, result.taskId), 'never relayed')
    await eventually(() => stateOf(reader, operation.operationId) === 'signed', 'never attributed')
    const hash = signerOf(reader, operation.operationId).hash
    // A member deletes the entry from its copy of the shared document.
    const vandal = await bare(2)
    await eventually(() => vandal.signatures.doc()[shardOf(hash)]?.[hash], 'the vandal never received the entry')
    vandal.signatures.change(doc => { delete doc[shardOf(hash)][hash] })
    const deletion = A.getHeads(vandal.signatures.doc())
    await eventually(() => A.hasHeads(server.store.workspace.signatures.doc(), deletion), 'the deletion never reached the hub')
    assert.equal(stateOf(reader, operation.operationId), 'signed', 'still attributed where it was verified')
    assert.equal(stateOf(server.store, operation.operationId), 'signed')
    // The same deletion applied in the reader's own copy: before anything is written back, the cache still attributes it.
    reader.workspace.signatures.change(doc => { delete doc[shardOf(hash)][hash] })
    assert.deepEqual(storedSignatures(reader.workspace.signatures.doc(), hash), [], 'the entry is gone from this copy')
    assert.equal(stateOf(reader, operation.operationId), 'signed', 'the signature cache keeps it attributed')
    await eventually(() => storedSignatures(reader.workspace.signatures.doc(), hash).length, 'the reader did not write it back')
    // Peers that verified it write it back, so a member that never saw it can still check it.
    await eventually(() => server.store.workspace.signatures.doc()[shardOf(hash)]?.[hash], 'the entry was not written back')
    await eventually(() => vandal.signatures.doc()[shardOf(hash)]?.[hash], 'the written-back entry did not reach the vandal')
    const late = await replica(2)
    await eventually(() => stateOf(late, operation.operationId) === 'signed', 'a new replica could not check it')
  })
})

it('a writer’s cut link keeps its change pending for the outage, everywhere, and a slow link never makes one unattributed', { timeout: 90000 }, async () => {
  await withHub(async ({ project, server, replica }) => {
    const path = await relay(server)
    try {
      const writer = await replica(0, { hubWsUrl: path.url }), reader = await replica(1)
      // The board change leaves; its signature does not, and then the link drops.
      writer.attribution.holdOutbox = true
      const { result } = await execute(writer, 'Written before the cut')
      const operation = await eventually(() => operationOf(server.store, result.taskId), 'the change never reached the hub')
      path.cut()
      const states = sampler([server.store, reader], () => operation.operationId)
      try {
        await eventually(() => operationOf(reader, result.taskId), 'the change never reached the reader')
        await delay(timing.quietMs * 4)
        assert.equal(stateOf(server.store, operation.operationId), 'pending', 'the hub waits for the machine that sent it')
        assert.equal(signerOf(server.store, operation.operationId).waitingFor, project.keys[0].machineId)
        assert.equal(stateOf(reader, operation.operationId), 'pending', 'the reader waits too: the hub is still waiting')
        writer.attribution.holdOutbox = false
        writer.attribution.flushOutbox()
        path.restore()
        await eventually(() => stateOf(server.store, operation.operationId) === 'signed', 'never attributed after the link returned')
        await eventually(() => stateOf(reader, operation.operationId) === 'signed', 'the reader never attributed it')
      } finally { states.stop() }
      assert.deepEqual(states.seen.map(set => set.has('unattributed')), [false, false], 'never unattributed during the outage')
      // Every frame now arrives later than the quiet wait, in order: a signature still follows its change.
      path.state.delayMs = timing.quietMs * 1.5
      const writes = []
      for (let index = 0; index < 3; index++) writes.push((await execute(writer, `Slow ${index}`)).result.taskId)
      for (const taskId of writes) {
        const slow = await eventually(() => operationOf(server.store, taskId), 'a slow change never arrived', 30000)
        const seen = sampler([server.store, reader], () => slow.operationId)
        try {
          await eventually(() => stateOf(server.store, slow.operationId) === 'signed' && stateOf(reader, slow.operationId) === 'signed', 'a slow change was never attributed', 30000)
        } finally { seen.stop() }
        assert.deepEqual(seen.seen.map(set => set.has('unattributed')), [false, false], 'a slow link is not an unsigned change')
      }
    } finally { await path.close() }
  })
})

it('keeps a signed change pending while its outgoing signature message waits on a live connection', { timeout: 30000 }, async () => {
  let now = Date.now()
  await withHub(async ({ project, server, replica }) => {
    const link = await relay(server)
    let release = () => {}
    try {
      const hub = server.store
      const writer = await replica(0, { hubWsUrl: link.url })
      const reader = await replica(1)
      writer.attribution.holdOutbox = true
      const { operationId, savedLocally } = await execute(writer, 'Signed before its frame arrived')
      assert.equal(savedLocally, true)
      assert.equal(stateOf(writer, operationId), 'signed')
      await eventually(() => [hub, reader].every(node => stateOf(node, operationId) === 'pending'),
        'the board change did not reach both peers')

      const previousHeads = A.getHeads(writer.workspace.signatures.doc())
      let signatureHeads
      const queued = []
      const send = writer.adapter.send.bind(writer.adapter)
      writer.adapter.send = message => {
        if (message.type === 'sync' && message.documentId === writer.signaturesId) {
          const { heads, changes } = A.decodeSyncMessage(message.data)
          if (signatureHeads?.every(head => heads.includes(head)) && changes.length) {
            queued.push(message)
            return
          }
        }
        send(message)
      }
      release = () => {
        writer.adapter.send = send
        for (const message of queued.splice(0)) send(message)
      }
      writer.attribution.holdOutbox = false
      writer.attribution.flushOutbox()
      signatureHeads = A.getHeads(writer.workspace.signatures.doc())
      assert.notDeepEqual(signatureHeads, previousHeads)
      await eventually(() => queued.length > 0, 'the signature message was never queued')

      now += timing.quietMs * 2
      await hub.attribution.resolve()
      await reader.attribution.resolve()
      assert.deepEqual([hub, reader].map(node => stateOf(node, operationId)), ['pending', 'pending'])

      release()
      await eventually(() => [hub, reader].every(node => stateOf(node, operationId) === 'signed'),
        'both peers must verify the delayed signature')
    } finally {
      release()
      await link.close()
    }
  }, { hubOptions: { attribution: { ...timing, now: () => now } } })
})

it('a write is acknowledged locally with the hub unreachable; the hub’s acknowledgement waits for its signature too', { timeout: 90000 }, async () => {
  await withHub(async ({ project, server, replica }) => {
    const path = await relay(server)
    try {
      const writer = await replica(0, { hubWsUrl: path.url })
      path.cut()
      await eventually(() => !writer.status().hubConnected, 'the link never dropped')
      const { result, savedLocally, syncPending } = await execute(writer, 'Saved while the hub is away')
      assert.equal(savedLocally, true, 'acknowledged locally after the disk barrier')
      assert.equal(syncPending, true)
      assert.equal(stateOf(writer, operationOf(writer, result.taskId).operationId), 'signed', 'signed and shown at once, before any sync')
      // The board change reaches the hub, but the signature document's frames are held back: no acknowledgement yet.
      const send = writer.adapter.send.bind(writer.adapter)
      writer.adapter.send = message => {
        if (message.documentId !== writer.signaturesId) send(message)
      }
      path.restore()
      const operation = await eventually(() => operationOf(server.store, result.taskId), 'the change never reached the hub')
      await delay(500)
      // To the hub this machine now looks like one that never sends its signature; that is never final.
      assert.notEqual(stateOf(server.store, operation.operationId), 'signed')
      assert.equal(writer.status().syncPending, true, 'the hub has not persisted the signature, so nothing is acknowledged')
      assert.notDeepEqual(writer.status().signatures.acknowledgedHeads, writer.status().signatures.heads)
      writer.adapter.send = send
      path.cut()
      path.restore()
      await eventually(() => !writer.status().syncPending, 'never acknowledged')
      assert.deepEqual(writer.status().signatures.acknowledgedHeads, writer.status().signatures.heads)
      assert.ok(A.hasHeads(server.store.workspace.signatures.doc(), writer.status().signatures.heads))
      assert.equal(stateOf(server.store, operation.operationId), 'signed')
    } finally { await path.close() }
  })
})

it('the same field edited on two disconnected machines keeps both signed alternatives for explicit resolution', { timeout: 90000 }, async () => {
  await withHub(async ({ project, server, replica }) => {
    const left = await relay(server), right = await relay(server)
    try {
      const a = await replica(0, { hubWsUrl: left.url }), b = await replica(1, { hubWsUrl: right.url })
      const { result } = await execute(a, 'Disputed title')
      await eventually(() => b.workspace.snapshot().tasks[result.taskId], 'the task never reached the second machine')
      left.cut(); right.cut()
      await eventually(() => !a.status().hubConnected && !b.status().hubConnected, 'the links never dropped')
      const edit = (runtime, title) => runtime.execute({ operationId: randomUUID(), actorId: 'alice', type: 'task.update',
        payload: { taskId: result.taskId, updates: { title }, expectedRevisions: { title: runtime.workspace.taskContext(result.taskId).revisions.title } } })
      const [fromA, fromB] = [await edit(a, 'Title from A'), await edit(b, 'Title from B')]
      left.restore(); right.restore()
      await eventually(() => Object.keys(server.store.workspace.taskContext(result.taskId).conflicts).includes('title'), 'the alternatives never met')
      const alternatives = server.store.workspace.taskContext(result.taskId).conflicts.title.map(choice => choice.value).sort()
      assert.deepEqual(alternatives, ['Title from A', 'Title from B'], 'both kept; neither silently discarded')
      for (const [receipt, key] of [[fromA, project.keys[0]], [fromB, project.keys[1]]]) {
        await eventually(() => stateOf(server.store, receipt.operationId) === 'signed', 'an alternative was never attributed')
        assert.equal(signerOf(server.store, receipt.operationId).machineId, key.machineId)
      }
      await eventually(() => A.getHeads(a.docHandle.doc()).join() === A.getHeads(b.docHandle.doc()).join(), 'the machines never converged')
    } finally { await left.close(); await right.close() }
  })
})

it('a change from a removed machine, relayed by a member, is applied and flagged; earlier work stays attributed; every peer converges', { timeout: 90000 }, async () => {
  await withHub(async ({ project, server, replica }) => {
    const removed = await replica(0), carrier = await replica(1), observer = await replica(2)
    const { result: before } = await execute(removed, 'Before the removal')
    const earlier = await eventually(() => operationOf(observer, before.taskId), 'never relayed')
    await eventually(() => stateOf(observer, earlier.operationId) === 'signed', 'never attributed')
    await server.store.addRecords([project.remove(project.keys[0])])
    await eventually(() => removed.status().hubRefusal?.code === 'REVOKED', 'the removed machine was never refused')
    // Not yet aware of its removal, it writes on, and a member carries the change and its signature to the hub.
    const { result: after } = await removed.execute({ operationId: randomUUID(), actorId: 'alice', type: 'task.create', payload: { title: 'After the removal' } })
    removed.attribution.flushOutbox()
    carrier.docHandle.update(doc => A.merge(doc, A.clone(removed.docHandle.doc())))
    carrier.workspace.signatures.update(doc => A.merge(doc, A.clone(removed.workspace.signatures.doc())))
    for (const runtime of [server.store, carrier, observer]) {
      const late = await eventually(() => operationOf(runtime, after.taskId), 'the relayed change never arrived')
      await eventually(() => stateOf(runtime, late.operationId) === 'removed', () => `${runtime.role} shows ${stateOf(runtime, late.operationId)}`)
      assert.equal(signerOf(runtime, late.operationId).machineId, project.keys[0].machineId)
      assert.equal(stateOf(runtime, earlier.operationId), 'signed', 'work from before the removal stays attributed')
      assert.equal(runtime.getDoc().tasks[after.taskId].title, 'After the removal', 'applied, not dropped')
      assert.ok(runtime.getDoc().attribution.review.some(entry => entry.state === 'removed' && entry.change === signerOf(runtime, late.operationId).hash))
    }
    await eventually(() => new Set([server.store, carrier, observer].map(runtime => A.getHeads(runtime.docHandle.doc()).join())).size === 1, 'the peers diverged')
  })
})

it('work a machine signed before its removal stays attributed on a replica that derives the removal only after showing that work', { timeout: 90000 }, async () => {
  await withHub(async ({ project, server, replica }) => {
    const removed = await replica(0)
    const { result: before } = await execute(removed, 'Before the removal')
    const earlier = await eventually(() => operationOf(server.store, before.taskId), 'never relayed')
    await eventually(() => stateOf(server.store, earlier.operationId) === 'signed', 'never attributed')
    await server.store.addRecords([project.remove(project.keys[0])])
    // A replica that joins now learns the removal from its records at once, but derives the change that wrote the
    // removal into the board last, in small slices; meanwhile it is asked what it shows, again and again.
    const late = await replica(2, { attribution: { quietMs: 400, pollMs: 100, deriveOps: 10 } })
    const seen = new Set()
    await eventually(() => {
      seen.add(stateOf(late, earlier.operationId))
      return late.attribution.summary().checking === 0 && late.attribution.log.complete
    }, 'the late replica never finished deriving')
    assert.equal(stateOf(late, earlier.operationId), 'signed', `earlier work is shown as ${stateOf(late, earlier.operationId)} (seen: ${[...seen].join(', ')})`)
  })
})

it('a restored backup running beside its original, in one process, never reuses an actor and sequence number', { timeout: 90000 }, async () => {
  await withHub(async ({ root, project, server, replica }) => {
    const directory = join(root, 'original'), backup = join(root, 'backup')
    const original = await replica(0, { directory })
    await execute(original, 'Before the backup')
    await original.close()
    await cp(directory, backup, { recursive: true })
    const [first, second] = [await replica(0, { directory }), await replica(0, { directory: backup })]
    assert.notEqual(A.getActorId(first.docHandle.doc()), A.getActorId(second.docHandle.doc()), 'two handles of one document, two actors')
    const tasks = []
    for (let index = 0; index < 3; index++) {
      tasks.push((await execute(first, `Original ${index}`)).result.taskId, (await execute(second, `Backup ${index}`)).result.taskId)
    }
    await eventually(() => tasks.every(taskId => server.store.workspace.snapshot().tasks[taskId]), 'the hub never merged both copies')
    await eventually(() => tasks.every(taskId => first.workspace.snapshot().tasks[taskId] && second.workspace.snapshot().tasks[taskId]), 'the copies never merged')
    const seen = new Map()
    for (const meta of A.getChangesMetaSince(server.store.docHandle.doc(), [])) {
      const key = `${meta.actor}:${meta.seq}`
      assert.ok(!seen.has(key), `actor and sequence number ${key} used twice`)
      seen.set(key, meta.hash)
    }
    for (const taskId of tasks) await eventually(() => stateOf(server.store, operationOf(server.store, taskId).operationId) === 'signed', 'a copy’s change was never attributed')
    assert.ok(server.duplicates.has(project.keys[0].machineId), 'two live copies of one machine are reported')
  })
})

it('a kill between the board’s save and the signature’s save loses nothing, and the entry is re-created at start-up', { timeout: 60000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'pardner-signed-kill-'))
  const project = testProject({ members: 1 })
  try {
    const directory = join(root, 'hub')
    const child = fork(new URL('../support/signing-process.js', import.meta.url), [], { execArgv: ['--disable-warning=ExperimentalWarning'], stdio: ['ignore', 'ignore', 'inherit', 'ipc'] })
    child.send({ directory, key: machineKeyPem(project.owner), genesis: project.genesis, actors, holdSignatures: true })
    const [message] = await once(child, 'message')
    assert.equal(message.type, 'saved', message.message)
    assert.equal(message.receipt.savedLocally, true, 'the write was acknowledged after its disk barrier')
    const exited = once(child, 'exit')
    child.send('kill')
    assert.equal((await exited)[1], 'SIGKILL')
    // On disk: the board holds the change, and the signature document does not hold its signature.
    const copy = join(root, 'inspect')
    await cp(join(directory, 'repo'), copy, { recursive: true })
    const inspect = new DurableRepo({ storage: new NodeFSStorageAdapter(copy) })
    const board = await inspect.find(message.url)
    const hash = A.getHeads(board.doc()).find(head => A.getChangesMetaSince(board.doc(), []).some(meta => meta.hash === head))
    assert.ok(board.doc().threads[message.receipt.taskId], 'the acknowledged change survived')
    const signatures = await inspect.find(signaturesDocumentUrl(project.projectId))
    assert.deepEqual(storedSignatures(signatures.doc(), hash), [], 'killed before the signature document was saved')
    await inspect.shutdown()
    // Reopened, the writer puts its own entry back from its signature cache: the same bytes it would sign again.
    const runtime = hubRuntime(directory, { actors, project, attribution: timing })
    await runtime.init()
    try {
      const [restored] = await eventually(() => storedSignatures(runtime.workspace.signatures.doc(), hash).length && storedSignatures(runtime.workspace.signatures.doc(), hash),
        'the entry was not written back')
      assert.deepEqual(Buffer.from(restored), Buffer.from(signChange(project.owner, project.projectId, hash)))
      const operation = operationOf(runtime, message.receipt.taskId)
      await eventually(() => stateOf(runtime, operation.operationId) === 'signed', 'the change was never shown as signed')
    } finally { await runtime.close() }
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

it('two different signed changes with one actor and sequence number are reported, with the machine named, and sync is not silently broken', { timeout: 60000 }, async () => {
  await withHub(async ({ project, server, bare, replica }) => {
    const watcher = await replica(2)
    const [first, second] = [await bare(0), await bare(1)]
    await eventually(() => A.getHeads(second.board.doc()).join() === A.getHeads(server.store.docHandle.doc()).join(), 'the second member never synced')
    // Member 0's key signs two different changes made under one actor and sequence number.
    const base = second.board.doc(), actor = machineActor(project.keys[0])
    const one = A.change(A.clone(base, { actor }), doc => { doc.name = new A.ImmutableString('One story') })
    const two = A.change(A.clone(base, { actor }), doc => { doc.name = new A.ImmutableString('Another story') })
    const [hashOne, hashTwo] = [A.getHeads(one)[0], A.getHeads(two)[0]]
    for (const [hash, member] of [[hashOne, first], [hashTwo, second]]) {
      member.signatures.change(doc => { doc[shardOf(hash)][hash] = signChange(project.keys[0], project.projectId, hash) })
    }
    await eventually(() => [hashOne, hashTwo].every(hash => storedSignatures(server.store.workspace.signatures.doc(), hash).length), 'the signatures never arrived')
    // Each reaches the hub from a different member at once; whichever arrives second is refused by Automerge.
    first.board.update(doc => A.merge(doc, one))
    second.board.update(doc => A.merge(doc, two))
    const report = await eventually(() => server.store.getDoc().attribution.summary.equivocations[0], 'the equivocation was never reported')
    assert.equal(report.machineId, project.keys[0].machineId, 'the machine is named')
    assert.equal(report.proven, true, 'both changes carry valid signatures: proof')
    assert.deepEqual([...report.hashes].sort(), [hashOne, hashTwo].sort())
    assert.equal(report.seq, 1)
    assert.ok([project.keys[0].machineId, project.keys[1].machineId].includes(report.relayedBy))
    assert.equal(server.store.status().attribution.equivocations, 1, 'visible in status')
    // The hub's board and every other member keep syncing; only the conflicting change's sender is affected.
    const { result } = await execute(watcher, 'Still syncing')
    await eventually(() => server.store.workspace.snapshot().tasks[result.taskId], 'sync with other members broke')
  })
})
