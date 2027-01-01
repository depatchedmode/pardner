import { it } from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import * as A from '@automerge/automerge'
import { signHubNote } from '../lib/hub-note.js'
import { canonical } from '../lib/workspace-schema.js'
import { replicaRuntime } from '../support/machines.js'
import { eventually, settled, withHub } from '../support/signed-hub.js'

const slot = key => 'hub.note:' + key.machineId
const encode = note => new Uint8Array(Buffer.from(canonical([note])))
const entry = (runtime, key, now) => runtime.hubNotes.view(now).hubs.find(hub => hub.machineId === key.machineId)

function offer(project, number, fields = {}, key = project.owner) {
  const startsAt = Date.now()
  return signHubNote(key, { projectId: project.projectId, number, address: 'https://hub.example',
    startsAt, expiresAt: startsAt + 3600000, ...fields })
}

it('weekly renewal advances once after downtime and never reopens a retirement or a conflict', async () => {
  await withHub(async ({ project, server }) => {
    const hub = server.store, publisher = hub.hubPublisher
    const now = Date.now(), week = 7 * 86400000
    assert.equal(publisher.dueAt(), null)
    const first = publisher.prepare({ action: 'publish' }, now)
    await hub.publishHubNote(first)
    assert.equal(first.expiresAt, now + 2 * week)
    assert.equal(publisher.dueAt(), now + week)
    assert.equal(await publisher.renewIfDue(now + week - 1), undefined)
    const second = await publisher.renewIfDue(now + week)
    assert.equal(second.number, 2)
    assert.equal(second.expiresAt, now + 3 * week)
    assert.equal(await publisher.renewIfDue(now - week), undefined)
    const afterSleep = await publisher.renewIfDue(now + 6 * week)
    assert.equal(afterSleep.number, 3)
    assert.equal(afterSleep.expiresAt, now + 8 * week)
    hub.records.hubNotes.admit(offer(project, 3))
    assert.equal(publisher.dueAt(), null)
    assert.throws(() => publisher.prepare({ action: 'renew' }), { code: 'HUB_NOTE_CONFLICT' })
    const retired = publisher.prepare({ action: 'retire', successor: project.keys[0].machineId })
    await hub.publishHubNote(retired)
    assert.equal(retired.number, 4)
    assert.equal(publisher.dueAt(), null)
    assert.equal(await publisher.renewIfDue(now + 10 * week), undefined)
    assert.equal(entry(hub, project.owner).state, 'retired')
  })
})

it('a hub note arrives in the first download, renews after an outage and stays retired across restart and replay', { timeout: 60000 }, async () => {
  await withHub(async ({ root, project, server, replica }) => {
    const hub = server.store, key = project.owner, directory = join(root, 'member')
    const original = offer(project, 1)
    await hub.publishHubNote(original)
    const first = await replica(0, { directory })
    // Read the exact installed cut. A later native sync must not be able to make this check pass.
    const board = first.workspace.handle
    const installed = A.view(board.doc(), first.manifest.firstDownload.heads[board.documentId])
    assert.deepEqual(installed[slot(key)], encode(original))
    assert.deepEqual(entry(first, key).person, { id: project.ownerId, name: 'Owner' })
    assert.equal(entry(first, key, original.startsAt - 1).state, 'scheduled')
    assert.equal(entry(first, key, original.startsAt).state, 'active')
    assert.equal(entry(first, key, original.expiresAt).state, 'expired')
    await first.close()

    const renewal = offer(project, 2)
    await hub.publishHubNote(renewal)
    const member = await replica(0, { directory })
    await eventually(() => entry(member, key)?.number === 2, 'the offline member missed the renewal')
    assert.deepEqual(entry(member, key).notes, [renewal])
    const retirement = offer(project, 3, { retired: true, expiresAt: null })
    await hub.publishHubNote(retirement)
    await eventually(() => entry(member, key)?.state === 'retired' && !member.status().hubConnected, 'the member kept using a retired hub')
    await member.close()

    const offline = replicaRuntime(directory, project, 0, { hubUrl: 'http://127.0.0.1:9', hubWsUrl: 'ws://127.0.0.1:9/automerge' })
    try {
      await offline.init()
      assert.throws(() => offline.nativeRoute(), { code: 'HUB_RETIRED' })
      await assert.rejects(offline.requestHub('/people'), { code: 'HUB_RETIRED' })
      const handle = offline.workspace.handle
      handle.change(doc => { doc[slot(key)] = encode(original) })
      await eventually(() => Buffer.from(encode(retirement)).equals(handle.doc()[slot(key)]), 'a replay displaced the saved retirement')
      assert.deepEqual(entry(offline, key).notes, [retirement])
      assert.equal(entry(offline, key, renewal.expiresAt + 1).state, 'retired')
    } finally { await offline.close() }
  })
})

it('a relay cannot forge another member’s note or hide one side of a concurrent conflict', { timeout: 60000 }, async () => {
  await withHub(async ({ project, server, replica, bare }) => {
    const hub = server.store, reader = await replica(0), relay = await bare(1), signer = project.keys[2]
    const before = hub.records.all()
    const left = offer(project, 1, {}, signer)
    const right = offer(project, 1, { address: 'https://elsewhere.example' }, signer)
    const put = note => doc => { doc[slot(signer)] = encode(note) }
    relay.change(put({ ...left, number: 100 }))
    await eventually(() => hub.hubNotes.view().refused.some(item => item.machineId === signer.machineId), 'forgery not reported')
    assert.equal(entry(hub, signer), undefined)

    // Send both changes together so a reader that inspects only the winning value misses the conflict.
    relay.merge(A.merge(relay.fork(put(left)), relay.fork(put(right))))
    for (const runtime of [hub, reader]) {
      await eventually(() => entry(runtime, signer)?.state === 'conflict', 'equal-number offers were silently resolved')
      assert.deepEqual(new Set(entry(runtime, signer).notes), new Set([left, right]))
      assert.throws(() => runtime.hubNotes.checkRoute(signer.machineId), { code: 'HUB_NOTE_CONFLICT' })
    }
    const next = offer(project, 2, {}, signer)
    relay.change(put(next))
    await eventually(() => entry(reader, signer)?.state === 'active', 'a higher signed note did not resolve the conflict')
    assert.deepEqual(entry(reader, signer).notes, [next])
    relay.change(put({ ...next, number: 99 }))
    await eventually(() => hub.hubNotes.view().refused.some(item => item.machineId === signer.machineId), 'forged overwrite not reported')
    await eventually(() => Buffer.from(encode(next)).equals(relay.board.doc()[slot(signer)]), 'valid note was not restored')
    assert.ok(hub.hubNotes.view().refused.some(item => item.machineId === signer.machineId), 'the repair hid the refusal')
    assert.deepEqual(hub.records.all(), before, 'a hub offer cannot change the membership proof')
  })
})

it('only an authentic note in its own slot is left out of Activity', { timeout: 60000 }, async () => {
  await withHub(async ({ project, server, bare }) => {
    const hub = server.store, member = await bare(0), [, , signer, other] = [...project.keys, project.owner], note = offer(project, 1, {}, signer)
    const written = {
      note: doc => { doc[slot(signer)] = encode(note) },
      text: doc => { doc['hub.note:junk'] = new A.ImmutableString('Any text at all') },
      bytes: doc => { doc[slot(signer)] = new Uint8Array(Buffer.from('Any text at all')) },
      altered: doc => { doc[slot(signer)] = encode({ ...note, number: 7 }) },
      'another machine’s': doc => { doc[slot(other)] = encode(note) },
      'another project’s': doc => { doc[slot(signer)] = encode(offer({ ...project, projectId: 'ab'.repeat(32) }, 1, {}, signer)) },
      'with hidden text': doc => { doc[slot(signer)] = new Uint8Array(Buffer.from(canonical([note]).replace('{', '{"kind":"Any text at all",'))) },
      'with something else': doc => { doc[slot(signer)] = encode(note); doc.junk = 1 },
    }
    for (const [label, write] of Object.entries(written)) {
      const hash = member.change(write)
      await eventually(() => hub.attribution.metas.has(hash), `${label}: never arrived`)
      await settled(hub)
      const shown = [hub.getDoc().activity.some(item => item.changes.some(change => change.hash === hash)), hub.getDoc().attribution.review.some(item => item.change === hash)]
      assert.deepEqual(shown, label === 'note' ? [false, false] : [true, true], label)
    }
  })
})

it('a hub that writes several deleted notes back at once lists none of that for review', { timeout: 60000 }, async () => {
  await withHub(async ({ project, server, bare }) => {
    const hub = server.store, member = await bare(0), notes = project.keys.map(key => offer(project, 1, {}, key))
    for (const [index, key] of project.keys.entries()) member.change(doc => { doc[slot(key)] = encode(notes[index]) })
    await eventually(() => hub.hubNotes.view().hubs.length === project.keys.length, 'the notes never arrived')
    const deleted = member.change(doc => { for (const key of project.keys) delete doc[slot(key)] })
    await eventually(() => hub.attribution.metas.has(deleted) && project.keys.every(key => hub.docHandle.doc()[slot(key)]), 'never written back')
    await settled(hub)
    assert.deepEqual(hub.getDoc().attribution.review.map(item => item.change), [deleted])
  })
})

it('publication waits for the board to reach disk and a failed save can be retried', { timeout: 30000 }, async t => {
  await withHub(async ({ project, server }) => {
    const hub = server.store, id = hub.workspace.handle.documentId
    const save = hub.repo.saveDocument, blocked = Promise.withResolvers(), release = Promise.withResolvers()
    const write = t.mock.method(hub.repo, 'saveDocument', async (documentId, doc) => {
      if (documentId === id && doc[slot(project.owner)]) {
        blocked.resolve()
        await release.promise
      }
      return save(documentId, doc)
    })
    const published = hub.publishHubNote(offer(project, 1))
    try {
      await Promise.race([blocked.promise, published.then(() => assert.fail('publication returned before the save'))])
      assert.equal(hub.status().savedLocally, false)
    } finally { release.resolve(); write.mock.restore() }
    await published
    const persisted = hub.repo.persistedHeads.get(id)
    assert.ok(A.view(hub.workspace.handle.doc(), persisted)[slot(project.owner)])

    const next = offer(project, 2)
    const fail = t.mock.method(hub.repo, 'saveDocument', async (documentId, doc) => {
      if (documentId === id) throw Object.assign(new Error('injected storage failure'), { code: 'EIO' })
      return save(documentId, doc)
    })
    try { await assert.rejects(hub.publishHubNote(next)) } finally { fail.mock.restore() }
    assert.deepEqual(hub.repo.persistedHeads.get(id), persisted)
    await hub.publishHubNote(next)
    const saved = A.view(hub.workspace.handle.doc(), hub.repo.persistedHeads.get(id))
    assert.deepEqual(saved[slot(project.owner)], encode(next))
  })
})
