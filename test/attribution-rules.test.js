import { it } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import * as A from '@automerge/automerge'
import { machineActors, machineIndex } from '../lib/attribution.js'
import { ChangeLog } from '../lib/change-log.js'
import { generateMachineKey } from '../lib/machine-key.js'
import { actorId as actorFor } from '../lib/client-identity.js'
import { authorOf, changeSigned } from '../lib/signed-board.js'
import { projectOf } from '../support/change-encoder.js'
import { admitMembers, hubRuntime, replicaRuntime, testProject } from '../support/machines.js'
import { plain } from '../lib/workspace-schema.js'
import { storageValue } from '../lib/workspace-values.js'
import { reviewView } from '../lib/client-review.js'
import { activityItems } from '../lib/cli.js'
import AutomergeSyncServer from '../automerge-sync-server.js'
import { actors, bareMember, entryOf, eventually, execute, operationOf, relay, settled, signerOf, stateOf, withHub, writeTask } from '../support/signed-hub.js'

// The rules that make a signer line mean "this machine signed exactly this content" (docs/PARDNER-TRUST-DESIGN.md,
// section 3), for every peer, even when another member's client writes unusual but well-formed data.

const reviewEntry = (runtime, hash) => runtime.getDoc().attribution.review.find(entry => entry.change === hash)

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
    const deletion = vandal.change(doc => { delete doc.membership[recordId] })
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
    await eventually(() => server.store.getDoc().activity.find(entry => entry.id === deletion)?.kind === 'unrecognised', 'the deletion was not listed on its own')
  })
})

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
    const edit = editor.change(doc => {
      const event = doc.operations[original.operationId]
      event.payload.title = new A.ImmutableString('Rewritten by member 2')
      event.timestamp = new A.ImmutableString('2020-01-01T00:00:00.000Z')
      delete event.changes
    })
    for (const runtime of [reader, server.store, writer]) {
      await eventually(() => A.hasHeads(runtime.docHandle.doc(), [edit]), `the edit never reached ${runtime.role}`)
      await settled(runtime)
      assert.equal(runtime.attribution.stateOf(edit).state, 'signed', 'the edit has its own signer')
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
    const editor = await bare(2, generateMachineKey())
    await eventually(() => editor.board.doc().operations?.[original.operationId], 'the editor never synced')
    // By a stranger this time, and it edits a nested list inside the entry.
    const edit = editor.change(doc => { doc.operations[original.operationId].recordIds.push(new A.ImmutableString('task-000000000000000000000000')) })
    await eventually(() => A.hasHeads(server.store.docHandle.doc(), [edit]), 'the edit never reached the hub')
    const late = await replica(1)
    await settled(late)
    const shown = entryOf(late, original.operationId)
    assert.equal(shown.changes[0].state, 'signed')
    assert.deepEqual(shown.event.recordIds, original.recordIds, 'shown as its change wrote it')
    await eventually(() => reviewEntry(late, edit)?.state === 'unattributed', 'the edit was never listed')
    assert.deepEqual(late.getDoc().activity.find(entry => entry.id === edit).altered, [shown.changes[0].hash])
    await settled(server.store)
    await eventually(() => reviewEntry(server.store, edit)?.state === 'unattributed', 'the hub never resolved the edit')
    // The same on the hub, apart from the machine each had it from.
    const verdicts = changes => changes?.map(({ hash, state, machineId, reason }) => [hash, state, machineId, reason])
    const stable = runtime => JSON.stringify(runtime.getDoc().activity.map(({ changes, alteredLater, ...entry }) => ({ ...entry, changes: verdicts(changes), alteredLater: verdicts(alteredLater) })))
    assert.equal(stable(late), stable(server.store))
  })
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
    const replacement = editor.change(doc => { doc.operations[replaced.operationId] = storageValue({ ...plain(doc.operations[replaced.operationId]), timestamp: '2020-01-01T00:00:00.000Z' }) })
    const deletion = editor.change(doc => { delete doc.operations[deleted.operationId] })
    const rename = editor.change(doc => { doc.name = new A.ImmutableString('Renamed with no Activity entry') })
    await eventually(() => A.hasHeads(server.store.docHandle.doc(), [rename]), 'the edits never reached the hub')
    await settled(server.store)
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

it('a key certified for two people is one machine, which may act as either', () => {
  const [one, two] = [generateMachineKey(), generateMachineKey()].map(({ machineId, publicKey }) => ({ id: machineId, publicKey }))
  const index = machineIndex([{ ...one, personId: 'person-one', agentsOnly: true }, { ...two, personId: 'person-two' }, { ...one, personId: 'person-three' }])
  assert.equal(index.size, 2)
  const machine = index.get(authorOf(one.publicKey))
  assert.deepEqual([machine.machineId, machine.personIds, machine.agentsOnly], [one.id, ['person-one', 'person-three'], false])
  assert.ok(['person-one', 'person-three'].every(personId => machineActors(machine, []).has(actorFor(personId))))
})

it('a machine acts as its persons’ agents under a known harness or once labelled, never as another person’s agent', () => {
  const alice = { personIds: ['alice'], agentsOnly: false }
  const label = (personId, harness, machineId) => ({ id: actorFor(personId, harness), machineId, displayName: 'Agent', harness })
  const known = ['openai-codex', 'anthropic-claude-code', 'cursor'].map(harness => actorFor('alice', harness))
  assert.deepEqual([...machineActors(alice, [])].sort(), [actorFor('alice'), ...known].sort())
  const labelled = machineActors(alice, [label('alice', 'devin', 'machine-a'), label('bob', 'devin', 'machine-b')])
  assert.deepEqual([...labelled].sort(), [actorFor('alice'), ...known, actorFor('alice', 'devin')].sort(), 'Bob’s Devin is not Alice’s')
  assert.deepEqual([...machineActors({ ...alice, agentsOnly: true }, [label('alice', 'devin', 'machine-a')])].sort(), [...known, actorFor('alice', 'devin')].sort())
})

it('an equivocation report is kept across restarts, and made again when it could not be saved', { timeout: 90000 }, async () => {
  await withHub(async ({ root, project, server, replica }) => {
    const path = await relay(server), directory = join(root, 'reporter')
    const reports = runtime => runtime.getDoc().attribution.summary.equivocations
    const error = console.error
    console.error = () => {}
    try {
      let reporter = await replica(1, { directory, hubWsUrl: path.url })
      path.cut()
      await eventually(() => !reporter.status().hubConnected, 'the link never dropped')
      // Automerge allows an actor ID of any length. Each side holds one of the two changes member 0 signed under this one.
      const actor = 'ab'.repeat(120), base = reporter.docHandle.doc()
      const [here, there] = ['One story', 'Another story'].map(name =>
        changeSigned(A.clone(base, { actor, author: authorOf(project.keys[0].publicKey) }), project.keys[0], doc => { doc.name = new A.ImmutableString(name) }, projectOf(base)))
      reporter.docHandle.update(doc => A.merge(doc, here))
      server.store.docHandle.update(doc => A.merge(doc, there))
      await reporter.repo.flush()
      const failures = reporter.status().attribution.failures.count
      reporter.records.addEquivocation = () => { throw new Error('disk full') }
      path.restore()
      for (const [runtime, hashes] of [[reporter, [here, there]], [server.store, [there, here]]]) {
        const report = await eventually(() => reports(runtime)[0], `${runtime.role} never reported it`)
        assert.deepEqual([report.machineId, report.actor, report.seq, report.hashes], [project.keys[0].machineId, actor, 1, hashes.map(doc => A.getHeads(doc)[0])])
      }
      assert.ok(reporter.status().attribution.failures.count > failures, 'the failed save is counted')
      const reopen = async () => {
        await reporter.close()
        path.cut()
        reporter = replicaRuntime(directory, project, 1, { hub: server, hubWsUrl: path.url, actors, retryMs: 100 })
        await reporter.init()
      }
      await reopen()
      assert.deepEqual(reports(reporter), [], 'it was never saved')
      path.restore()
      const [again] = await eventually(() => reports(reporter).length && reports(reporter), 'never reported again')
      await reopen()
      assert.deepEqual(reports(reporter), [again])
      await reporter.close()
    } finally {
      console.error = error
      await path.close()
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
    const edit = editor.change(doc => { doc.operations[original.operationId].payload.title = new A.ImmutableString('Rewritten') })
    await eventually(() => A.hasHeads(reader.docHandle.doc(), [edit]), 'the edit never reached the reader')
    await settled(reader)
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
      await settled(reader)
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

it('any one step of a background slice may keep failing: an honest change is still shown as signed, a repeating failure redraws nothing, and the work resumes', { timeout: 90000 }, async () => {
  await withHub(async ({ server, bare }) => {
    const { attribution } = server.store, member = await bare(0)
    await settled(server.store)
    const error = console.error, logged = []
    console.error = (...args) => logged.push(args.join(' '))
    try {
      for (const [step, method] of [['derive', 'slice'], ['derive-save', 'save']]) {
        attribution.log[method] = () => { throw new Error(`injected ${step} fault`) }
        const before = attribution.failures.count
        const honest = writeTask(member, `Honest while ${step} fails`)
        try {
          await eventually(() => attribution.metas.has(honest.hash), `${step}: the change never arrived`)
          assert.equal(attribution.stateOf(honest.hash).state, 'signed')
          assert.equal(server.store.getDoc().tasks[honest.taskId].title, `Honest while ${step} fails`)
          await eventually(() => attribution.failures.count > before, `${step}: the step never ran`)
          assert.match(server.store.status().attribution.failures.last.error, new RegExp(`injected ${step} fault`))
          // It keeps failing every second; only its first failure was announced.
          await delay(200)
          let updates = 0
          const count = () => updates++, { count: failures } = attribution.failures
          attribution.on('update', count)
          await delay(2500)
          attribution.off('update', count)
          assert.ok(attribution.failures.count >= failures + 2, `${step}: the step stopped failing`)
          assert.equal(updates, 0, 'a failure that repeats redraws the board every second')
        } finally { delete attribution.log[method] }
        await eventually(() => stateOf(server.store, honest.operationId) === 'signed', `${step}: the work never resumed`)
        await settled(server.store)
      }
      assert.ok(logged.some(line => /injected derive fault/.test(line)))
    } finally { console.error = error }
  })
})

it('a large batch of changes is attributed as it arrives, and read into Activity in slices of bounded size', { timeout: 60000 }, async () => {
  await withHub(async ({ project, server, bare }) => {
    const { attribution } = server.store, { log } = attribution, member = await bare(0)
    await settled(server.store)
    const slices = [], slice = log.slice
    log.slice = function (...args) { const before = this.pendingOps; try { return slice.apply(this, args) } finally { slices.push(before - this.pendingOps) } }
    member.merge(Array.from({ length: 1200 }).reduce((doc, _, index) => changeSigned(doc, member.key, next => { next.name = new A.ImmutableString(`Name ${index}`) }, project.projectId), A.clone(member.board.doc())))
    const [last] = A.getHeads(member.board.doc())
    await eventually(() => attribution.metas.has(last), 'the batch never arrived')
    const { changes, signed } = attribution.summary()
    assert.equal(signed, changes)
    await settled(server.store)
    assert.ok(slices.filter(Boolean).length > 10 && Math.max(...slices) <= 100, `slices of ${slices}`)
    assert.equal(server.store.getDoc().activity.find(entry => entry.id === last).changes[0].state, 'signed')
  }, { hubOptions: { attribution: { deriveOps: 100 } } })
})

it('a change found in storage after a restart names no relayer', { timeout: 60000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'pardner-relayer-'))
  const project = testProject(), directory = join(root, 'hub')
  const server = new AutomergeSyncServer({ store: hubRuntime(directory, { actors, project, retryMs: 100 }), apiToken: 'relayer-token', httpPort: 0, wsPort: 0, logger: {} })
  let member, hub
  try {
    await server.start()
    await admitMembers(server.store, project)
    member = await bareMember(server, project, 0, generateMachineKey())
    const { operationId } = writeTask(member, 'By a stranger')
    assert.equal((await eventually(() => signerOf(server.store, operationId), 'the change never reached the hub')).relayedBy, project.keys[0].machineId)
    await member.repo.shutdown()
    await server.stop()
    hub = hubRuntime(directory, { actors, project })
    await hub.init()
    const { state, reason, relayedBy } = await eventually(() => signerOf(hub, operationId), 'the change was lost')
    assert.deepEqual([state, reason, relayedBy], ['unattributed', 'unknown-signer', null])
    // Every surface says so.
    const doc = hub.getDoc(), line = /^Unattributed: its signer isn’t a machine of this project · relayer unknown/m
    const { signerLine } = await import('../ui-prototype/src/attribution.js')
    const entry = entryOf(hub, operationId)
    assert.match(signerLine(doc.attribution, entry).text, line)
    assert.match(activityItems(doc).find(item => item.entry === entry.id).signerLine, line)
    assert.match(reviewView(doc, 'Board').listing, line)
  } finally {
    await Promise.allSettled([member?.repo.shutdown(), hub?.close(), server.stop()])
    await rm(root, { recursive: true, force: true })
  }
})
