import { it } from 'node:test'
import assert from 'node:assert/strict'
import { rm, cp, mkdtemp } from 'node:fs/promises'
import { fork } from 'node:child_process'
import { once } from 'node:events'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomBytes, randomUUID } from 'node:crypto'
import * as A from '@automerge/automerge'
import { actorId as actorFor } from '../lib/client-identity.js'
import { generateMachineKey, machineKeyPem } from '../lib/machine-key.js'
import { storageValue } from '../lib/workspace-values.js'
import { operationFingerprint, storedOperationId } from '../lib/operation-identity.js'
import { authorOf, changeSigned, signedAs } from '../lib/signed-board.js'
import { BUNDLE, frames } from '../lib/stored-chunks.js'
import { ChangeEncoder, projectOf } from '../support/change-encoder.js'
import { hubRuntime, testProject } from '../support/machines.js'
import { actors, eventually, execute, operationOf, relay, sampler, settled, signerOf, stateOf, withHub, writeTask } from '../support/signed-hub.js'

// Every change a machine makes is signed in the same step, and Automerge takes no other (docs/PARDNER-TRUST-DESIGN.md,
// section 3). A signed change is applied whoever made it; none is dropped or hidden.

/** A copy of `doc` with one more change, made and signed by the machine with `key`, under `actor` if given. */
const changedBy = (doc, key, fn, actor) => changeSigned(A.clone(doc, { author: authorOf(key.publicKey), ...(actor && { actor }) }), key, fn, projectOf(doc))
const rename = name => doc => { doc.name = new A.ImmutableString(name) }
const holds = (runtime, hash) => A.hasHeads(runtime.docHandle.doc(), [hash])
const level = (...runtimes) => eventually(() => new Set(runtimes.map(runtime => A.getHeads(runtime.docHandle.doc()).sort().join())).size === 1, 'the peers did not converge')

it('every change names the machine that made it, the creation change included, and each load draws a new actor', { timeout: 60000 }, async () => {
  await withHub(async ({ project, server, replica }) => {
    const metas = runtime => A.getChangesMetaSince(runtime.docHandle.doc(), [])
    assert.equal(metas(server.store)[0].author, authorOf(project.owner.publicKey), 'the board’s creation change is the hub machine’s')
    const directory = join(server.store.directory, '..', 'reopened')
    let writer = await replica(0, { directory })
    await execute(writer, 'Before reopening')
    const firstActor = A.getActorId(writer.docHandle.doc())
    await writer.close()
    writer = await replica(0, { directory })
    const { result } = await execute(writer, 'After reopening')
    const secondActor = A.getActorId(writer.docHandle.doc())
    assert.notEqual(secondActor, firstActor)
    const own = metas(writer).filter(meta => meta.author === authorOf(project.keys[0].publicKey))
    assert.ok([firstActor, secondActor].every(actor => own.some(meta => meta.actor === actor && meta.seq === 1)), 'its sequence starts again at 1')
    await eventually(() => stateOf(server.store, operationOf(server.store, result.taskId)?.operationId) === 'signed', 'the hub never attributed the change')
    const machines = [project.owner, ...project.keys].map(key => authorOf(key.publicKey))
    assert.ok(metas(server.store).every(meta => machines.includes(meta.author)))
    assert.equal(server.store.attribution.summary().signed, metas(server.store).length)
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
    member.change(doc => {
      doc.todoCompletions[commentId] = storageValue({ operationId, actorId: bob, timestamp })
      doc.operations[operationId] = storageValue(event)
      doc.operationRequests[requestId] = storageValue(operationId)
    })
    const entry = await eventually(() => reader.getDoc().activity.find(entry => entry.key === operationId && entry.changes[0].state === 'signed'), 'direct completion never synced')
    assert.equal(entry.changes[0].machineId, project.keys[0].machineId)
    assert.equal(entry.flags.mismatch, true)
    assert.ok(entry.changes[0].mismatch.some(item => item.map === 'todoCompletions' && item.claimed.actorId === alice && item.wrote.actorId === bob))
  })
})

it('a change signed by a machine of no member is applied everywhere, unattributed, and named with the machine that relayed it', { timeout: 60000 }, async () => {
  await withHub(async ({ project, server, replica, bare }) => {
    const reader = await replica(1)
    const member = await bare(0, generateMachineKey())
    const written = writeTask(member, 'Signed by a stranger')
    for (const [runtime, relayer] of [[server.store, project.keys[0]], [reader, project.owner]]) {
      const { state, reason, relayedBy } = await eventually(() => signerOf(runtime, written.operationId), 'the change never arrived')
      assert.deepEqual([state, reason, relayedBy], ['unattributed', 'unknown-signer', relayer.machineId])
      assert.equal(runtime.getDoc().tasks[written.taskId].title, 'Signed by a stranger', 'never dropped or hidden')
      assert.ok(runtime.getDoc().attribution.review.some(entry => entry.change === written.hash && entry.state === 'unattributed'))
    }
    await level(reader, server.store)
  })
})

it('a change that is unsigned, signed by another key, or continues another machine’s actor is refused, and the hub works on', { timeout: 60000 }, async () => {
  await withHub(async ({ project, server, replica, bare }) => {
    const writer = await replica(0), { taskId } = (await execute(writer, 'Written by the writer')).result
    await eventually(() => operationOf(server.store, taskId), 'never relayed')
    const member = await bare(1), sync = member.repo.synchronizer
    const victim = A.getActorId(writer.docHandle.doc()), before = A.getHeads(server.store.docHandle.doc())
    // Automerge will not hold such changes, so the modified client sends their bytes itself.
    const forge = (actor, key) => {
      const encoder = new ChangeEncoder(member.board.doc(), actor, { key })
      encoder.op({ action: 'set', obj: '_root', key: 'name', value: 'Forged' })
      return encoder.encode().bytes
    }
    const named = [...frames(forge('ab'.repeat(16), project.keys[0]))], other = [...frames(forge('ab'.repeat(16), member.key))]
    const forgeries = { unsigned: named[0].bytes, 'signed by another key': new Uint8Array(Buffer.concat([named[0].bytes, other[1].bytes])), 'another machine’s actor': forge(victim, member.key) }
    for (const [label, bytes] of Object.entries(forgeries)) {
      const { count } = server.store.status().attribution.failures
      for (const peerId of sync.peers) sync.post({ handle: member.board }, peerId, { heads: A.getHeads(member.board.doc()) }, bytes)
      await eventually(() => server.store.status().attribution.failures.count > count, `${label}: never refused`)
      assert.equal(server.store.status().attribution.failures.last.task, 'sync')
      assert.deepEqual(A.getHeads(server.store.docHandle.doc()), before, label)
    }
    assert.equal(server.store.status().attribution.equivocations, 0)
    const honest = writeTask(member, 'Honest after all')
    await eventually(() => stateOf(server.store, honest.operationId) === 'signed', 'the member’s own change was never taken')
  })
})

it('a change made for another project is applied and unattributed here, though a member signed it and whatever it builds on', { timeout: 60000 }, async () => {
  await withHub(async ({ project, server, replica, bare }) => {
    const reader = await replica(1), member = await bare(0), elsewhere = 'ab'.repeat(32), victim = project.keys[2]
    const madeThere = (doc, fn) => changeSigned(A.clone(doc, { author: authorOf(victim.publicKey) }), victim, fn, elsewhere)
    const text = value => new A.ImmutableString(value)
    // Another project's history, and the same after a member brought this project's board into it.
    const other = madeThere(A.init(signedAs(victim.publicKey)), doc => { doc.workspaceId = text(elsewhere) })
    const mixed = madeThere(A.merge(A.clone(other), member.board.doc()), doc => { doc.elsewhere = text('Written in another project') })
    // A board whose creation a member wrote for this project, and what another wrote on it elsewhere.
    const forged = changeSigned(A.init(signedAs(member.key.publicKey)), member.key, doc => { doc.workspaceId = text(project.projectId) }, project.projectId)
    const onForged = madeThere(forged, doc => { doc.said = text('Elsewhere') })
    const unnamed = changeSigned(A.clone(member.board.doc(), { author: authorOf(member.key.publicKey) }), member.key, doc => { doc.unnamed = 1 })
    const carried = [other, mixed, onForged, unnamed].map(doc => A.getHeads(doc)[0])
    for (const doc of [mixed, onForged, unnamed]) member.merge(doc)
    // The member's next change builds on every one of them, and is this project's.
    const { hash } = writeTask(member, 'Written here')
    for (const runtime of [server.store, reader]) {
      await eventually(() => holds(runtime, hash), `${runtime.role} never received the change`)
      assert.deepEqual(carried.map(change => runtime.attribution.stateOf(change).reason), carried.map(() => 'other-project'))
      assert.deepEqual(runtime.attribution.stateOf(hash), { state: 'signed', machineId: member.key.machineId })
      assert.equal(runtime.getDoc().workspaceId, project.projectId)
      await settled(runtime)
      assert.deepEqual(runtime.getDoc().attribution.review.filter(entry => entry.reason === 'other-project').map(entry => entry.change).sort(), carried.toSorted())
    }
  })
})

it('a member that adds creations of another project or format locks nobody out', { timeout: 60000 }, async () => {
  await withHub(async ({ root, project, server, replica, bare }) => {
    const directory = join(root, 'member'), reader = await replica(1, { directory }), member = await bare(0)
    // Each has more operations than this board, so what it wrote is what the board then reads. Which comes first in a
    // file depends on its hash.
    for (let index = 0; index < 8; index++) member.merge(changeSigned(A.init(signedAs(member.key.publicKey)), member.key, doc => {
      for (let count = 0; count < 500; count++) doc.filler = count
      doc.workspaceId = new A.ImmutableString('ab'.repeat(32))
      doc.schemaVersion = 1
    }, project.projectId))
    const { hash: last } = writeTask(member, 'After them')
    await eventually(() => holds(server.store, last) && holds(reader, last), 'never arrived')
    assert.equal(String(server.store.docHandle.doc().workspaceId), 'ab'.repeat(32))
    await reader.close()
    const again = await replica(1, { directory }), joined = await replica(2)
    for (const runtime of [again, joined]) assert.ok(holds(runtime, last))
    // The hub's files open too.
    const copy = join(root, 'copy')
    await server.store.repo.flush()
    await cp(server.store.directory, copy, { recursive: true, filter: source => !source.includes('runtime-lock') })
    const reopened = hubRuntime(copy, { actors, project })
    try { await reopened.init(); assert.ok(holds(reopened, last)) } finally { await reopened.close() }
  })
})

it('a write is saved and signed with the hub unreachable, and every peer shows it signed, never unattributed, once the link returns', { timeout: 90000 }, async () => {
  await withHub(async ({ server, replica }) => {
    const path = await relay(server)
    try {
      const writer = await replica(0, { hubWsUrl: path.url }), reader = await replica(1)
      path.cut()
      await eventually(() => !writer.status().hubConnected, 'the link never dropped')
      const { operationId, savedLocally, syncPending } = await execute(writer, 'Saved while the hub is away')
      assert.deepEqual([savedLocally, syncPending], [true, true], 'acknowledged locally after the disk barrier')
      assert.equal(stateOf(writer, operationId), 'signed', 'before any sync')
      const states = sampler([server.store, reader], () => operationId)
      try {
        path.restore()
        await eventually(() => !writer.status().syncPending, 'never acknowledged')
        assert.equal(stateOf(server.store, operationId), 'signed')
        await eventually(() => stateOf(reader, operationId) === 'signed', 'the reader never received it')
      } finally { states.stop() }
      for (const seen of states.seen) assert.ok(!seen.has('unattributed'))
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
    // Not yet aware of its removal, it writes on, and a member carries the change to the hub.
    const { result: after } = await removed.execute({ operationId: randomUUID(), actorId: 'alice', type: 'task.create', payload: { title: 'After the removal' } })
    carrier.docHandle.update(doc => A.merge(doc, removed.docHandle.doc()))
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
    const late = await replica(2, { attribution: { deriveOps: 10 } })
    const seen = new Set()
    await eventually(() => {
      seen.add(stateOf(late, earlier.operationId))
      return late.attribution.log.complete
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

it('a kill right after a write is acknowledged loses neither the change nor its signature', { timeout: 60000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'pardner-signed-kill-'))
  const project = testProject({ members: 1 })
  try {
    const directory = join(root, 'hub')
    const child = fork(new URL('../support/signing-process.js', import.meta.url), [], { execArgv: ['--disable-warning=ExperimentalWarning'], stdio: ['ignore', 'ignore', 'inherit', 'ipc'] })
    child.send({ directory, key: machineKeyPem(project.owner), genesis: project.genesis, actors })
    const [message] = await once(child, 'message')
    assert.equal(message.type, 'saved', message.message)
    assert.equal(message.receipt.savedLocally, true, 'the write was acknowledged after its disk barrier')
    const exited = once(child, 'exit')
    child.send('kill')
    assert.equal((await exited)[1], 'SIGKILL')
    const runtime = hubRuntime(directory, { actors, project })
    await runtime.init()
    try {
      const { operationId } = operationOf(runtime, message.receipt.taskId)
      await eventually(() => stateOf(runtime, operationId) === 'signed', 'the change was never shown as signed')
      assert.equal(signerOf(runtime, operationId).machineId, project.owner.machineId)
    } finally { await runtime.close() }
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

it('two different changes a machine signed under one actor and sequence number are reported once, with the machine named, and sync is not silently broken', { timeout: 60000 }, async () => {
  await withHub(async ({ project, server, bare, replica }) => {
    const watcher = await replica(2)
    const [first, second] = [await bare(0), await bare(1)]
    await level({ docHandle: second.board }, { docHandle: first.board }, server.store)
    const actor = randomBytes(16).toString('hex'), base = second.board.doc()
    const [one, two] = ['One story', 'Another story'].map(name => changedBy(base, project.keys[0], rename(name), actor))
    // Each reaches the hub from a different member at once; whichever arrives second is refused by Automerge.
    first.merge(one)
    second.merge(two)
    const reports = () => server.store.getDoc().attribution.summary.equivocations
    const report = await eventually(() => reports()[0], 'the equivocation was never reported')
    assert.equal(report.machineId, project.keys[0].machineId, 'the machine is named')
    assert.deepEqual([report.actor, report.seq], [actor, 1])
    assert.deepEqual([...report.hashes].sort(), [...A.getHeads(one), ...A.getHeads(two)].sort())
    assert.ok(holds(server.store, report.hashes[0]) && !holds(server.store, report.hashes[1]), 'the one held, then the one refused')
    assert.equal(report.relayedBy, holds(server.store, A.getHeads(one)[0]) ? project.keys[1].machineId : project.keys[0].machineId)
    // The sender's later changes come with the refused one, so they are refused too, and it is not reported again.
    const sender = report.relayedBy === project.keys[0].machineId ? first : second
    let refusals = 0
    server.store.workspace.repo.synchronizer.on('refused', () => refusals++)
    sender.change(rename('A third story'))
    await eventually(() => refusals, 'the later change was never refused')
    assert.deepEqual(reports(), [report])
    assert.equal(server.store.status().attribution.equivocations, 1, 'visible in status')
    // The hub's board and every other member keep syncing; only the conflicting change's sender is affected.
    const { result } = await execute(watcher, 'Still syncing')
    await eventually(() => server.store.workspace.snapshot().tasks[result.taskId], 'sync with other members broke')
  })
})

it('a conflicting change is reported when it arrives in a bundle, where only the signature of a later change covers it', { timeout: 60000 }, async () => {
  await withHub(async ({ project, server, bare }) => {
    const member = await bare(1), [key] = project.keys
    await level({ docHandle: member.board }, server.store)
    const actor = randomBytes(16).toString('hex'), base = member.board.doc(), shared = A.getHeads(base)
    const held = changedBy(base, key, rename('One story'), actor)
    let sent = changedBy(base, key, rename('Another story'), actor)
    const [conflicting] = A.getHeads(sent)
    sent = changeSigned(sent, key, rename('And on'), projectOf(sent))
    // Automerge bundles changes up to one whose hash starts with a zero byte, so the member writes until one does.
    for (let attempt = 0, top = sent; ; attempt++) {
      top = changedBy(sent, member.key, rename(`Attempt ${attempt}`))
      if (A.getHeads(top)[0].startsWith('00')) { sent = top; break }
    }
    assert.ok(frames(A.saveSince(sent, shared)).some(({ type }) => type === BUNDLE))
    server.store.docHandle.update(doc => A.merge(doc, held))
    member.merge(sent)
    const report = await eventually(() => server.store.getDoc().attribution.summary.equivocations[0], 'the equivocation was never reported')
    assert.deepEqual([report.machineId, report.actor, report.seq, report.hashes, report.relayedBy],
      [key.machineId, actor, 1, [A.getHeads(held)[0], conflicting], member.key.machineId])
  })
})
