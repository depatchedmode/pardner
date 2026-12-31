import { it } from 'node:test'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { cp, mkdtemp, readFile, readdir, rename, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import * as A from '@automerge/automerge'
import { WebSocket } from 'ws'
import AutomergeSyncServer from '../automerge-sync-server.js'
import { FRAME, PHASE_FRAMES, channel } from '../lib/machine-channel.js'
import { PROOF_MAX_BYTES, PROOF_MAX_RECORDS, initiateHandshake, proofExcess } from '../lib/machine-handshake.js'
import { decodeDocument, digestOf, manifestId, manifestParts, readManifest, receiptBody, signReceipt } from '../lib/first-download.js'
import { FirstDownloadStaging } from '../lib/first-download-staging.js'
import { DownloadClient } from '../lib/first-download-session.js'
import { signaturesDocumentId } from '../lib/change-signatures.js'
import { DurableRepo } from '../lib/durable-repo.js'
import { NodeFSStorageAdapter } from '../lib/nodefs-storage-adapter.js'
import { admitMembers, hubRuntime, replicaRuntime, saveSignatures, testProject } from '../support/machines.js'

// Resumable first download (#306, docs/PARDNER-FIRST-DOWNLOAD.md): a joining replica installs the hub's saved board
// and signature files through an admitted download session, publishes both together, returns a receipt, and only
// then syncs natively from the installed heads on a fresh connection.

const token = 'first-download-token'
const actors = [{ id: 'alice', handle: 'alice', kind: 'human' }]
const timing = { quietMs: 400, pollMs: 100 }

async function eventually(check, message, timeout = 20000) {
  const deadline = Date.now() + timeout
  for (;;) {
    const value = await check()
    if (value) return value
    assert.ok(Date.now() < deadline, typeof message === 'function' ? message() : message)
    await delay(25)
  }
}

const exists = path => stat(path).then(() => true, () => false)
const task = (runtime, title, actorId = 'alice') => runtime.execute({ operationId: randomUUID(), actorId, type: 'task.create', payload: { title } })
const heads = handle => A.getHeads(handle.doc()).sort()

async function withHub(run, { members = 3 } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'pardner-first-download-'))
  const project = testProject({ members })
  const servers = [], runtimes = []
  const hub = async (directory = join(root, 'hub')) => {
    // A long idle delay keeps each saved edit in its own chunk file, so a download has several parts.
    const server = new AutomergeSyncServer({ store: hubRuntime(directory, { actors, project, retryMs: 100, attribution: timing, compactionIdleMs: 600000 }),
      env: {}, apiToken: token, httpPort: 0, wsPort: 0, logger: {} })
    await server.start()
    await admitMembers(server.store, project)
    servers.push(server)
    return server
  }
  const replica = (server, index, directory, options = {}) => {
    const runtime = replicaRuntime(directory, project, index, { hub: server, actors, retryMs: 100, attribution: timing, ...options })
    runtimes.push(runtime)
    return runtime
  }
  try { await run({ root, project, hub, replica }) } finally {
    await Promise.allSettled(runtimes.map(runtime => runtime.close()))
    await Promise.allSettled(servers.map(server => server.stop()))
    await rm(root, { recursive: true, force: true })
  }
}

/** Saves `count` edits on the hub, each in its own chunk file, and their signatures. */
async function edits(server, count, prefix = 'Hub task') {
  for (let i = 0; i < count; i++) {
    await task(server.store, `${prefix} ${i}`)
    await server.store.repo.flush(server.store.workspace.documents())
  }
  await saveSignatures(server.store)
}

/** Counts the parts the hub serves, and lets a test act after the nth. */
function countParts(server, after = null) {
  const pins = server.store.pins
  const part = pins.part.bind(pins)
  const seen = { count: 0, ordinals: [] }
  pins.part = async (...args) => {
    const bytes = await part(...args)
    seen.count++
    seen.ordinals.push(args[2])
    if (after && seen.count === after.at) await after.run()
    return bytes
  }
  return seen
}

it('a joining replica installs both documents from saved files, sends one receipt, then syncs natively both ways', { timeout: 60000 }, async () => {
  await withHub(async ({ root, hub, replica, project }) => {
    const server = await hub()
    await edits(server, 4)
    const served = countParts(server)
    const directory = join(root, 'replica')
    const runtime = replica(server, 0, directory)
    await runtime.init()
    const installed = runtime.manifest.firstDownload
    assert.equal(installed.state, 'installed')
    assert.equal(runtime.manifest.state, 'ready')
    assert.equal(runtime.manifest.url, server.store.manifest.url)
    const boardId = runtime.docHandle.documentId, signaturesId = signaturesDocumentId(project.projectId)
    // The installed pair is exactly the pinned cut, and both documents were decoded from it.
    assert.deepEqual(installed.heads[boardId], heads(server.store.docHandle))
    assert.ok(A.hasHeads(runtime.workspace.signatures.doc(), installed.heads[signaturesId]))
    assert.ok(served.count >= 4, `several parts were served (${served.count})`)
    // The receipt released the pin, its completion was saved, and the staging went.
    await eventually(() => server.store.pins.pins.size === 0, 'the receipt never released the pin')
    assert.equal(server.store.pins.receipts.length, 1)
    await eventually(async () => !await exists(join(directory, 'first-download')), 'the staging was never removed')

    // Native sync now runs on a fresh admitted v2 connection, in both directions, from the installed heads.
    await eventually(() => runtime.status().hubConnected, 'the replica never connected natively')
    const fromHub = await task(server.store, 'After install, on the hub')
    await eventually(() => runtime.getDoc().tasks[fromHub.result.taskId], 'the hub’s later edit never arrived')
    const fromReplica = await runtime.execute({ operationId: randomUUID(), actorId: 'alice', type: 'task.create', payload: { title: 'After install, on the replica' } })
    await eventually(() => server.store.getDoc().tasks[fromReplica.result.taskId], 'the replica’s edit never reached the hub')
    await eventually(() => !runtime.status().syncPending, 'the hub never acknowledged the replica’s exact heads')
    assert.deepEqual(runtime.status().catchUp.blocked, [])
    const after = heads(runtime.docHandle)
    await runtime.close()

    // Offline reopen: the installed copy opens with no hub, keeps every saved head and saves a new edit locally.
    const offline = replica(server, 0, directory, { hubUrl: 'http://127.0.0.1:9', hubWsUrl: 'ws://127.0.0.1:9/automerge' })
    await offline.init()
    assert.deepEqual(heads(offline.docHandle), after)
    const local = await offline.execute({ operationId: randomUUID(), actorId: 'alice', type: 'task.create', payload: { title: 'Offline' } })
    assert.equal(local.status.savedLocally, true)
  })
})

it('a receiver restart resumes the same pin and fetches only the parts it had not verified', { timeout: 60000 }, async () => {
  await withHub(async ({ root, hub, replica }) => {
    const server = await hub()
    await edits(server, 6)
    const directory = join(root, 'replica')
    let first
    const served = countParts(server, { at: 3, run: async () => { await first.close() } })
    first = replica(server, 0, directory)
    await assert.rejects(first.init())
    const kept = await readdir(join(directory, 'first-download', 'parts'))
    assert.ok(kept.length >= 1, `verified parts were kept (${kept.length})`)
    assert.equal(await exists(join(directory, 'repo')), false, 'nothing was published')
    const offer = JSON.parse(await readFile(join(directory, 'first-download', 'manifest.json'), 'utf8'))
    const total = offer.manifest.totals.parts
    served.count = 0

    const second = replica(server, 0, directory)
    await second.init()
    assert.equal(second.manifest.firstDownload.manifestId, manifestId(offer.manifest), 'the same pin resumed')
    assert.ok(served.count <= total - kept.length, `only missing parts were fetched (${served.count} of ${total}, ${kept.length} kept)`)
    assert.deepEqual(second.manifest.firstDownload.heads[second.docHandle.documentId], offer.manifest.documents.find(d => d.id === second.docHandle.documentId).heads)
  })
})

it('publishes the verified pair even when the transfer connection cannot stay open through verification', { timeout: 60000 }, async t => {
  await withHub(async ({ root, hub, replica, project }) => {
    const server = await hub()
    await edits(server, 2)
    const receiver = project.keys[0].machineId
    const pins = server.store.pins
    const grant = pins.grant
    const grants = t.mock.method(pins, 'grant', function (...args) {
      if (grants.mock.callCount() === 0) {
        // Lose the first publication session too, before its grant reaches the receiver.
        for (const socket of server.downloadSessions.get(receiver) ?? []) socket.terminate()
      }
      return grant.apply(this, args)
    })
    const assemble = FirstDownloadStaging.prototype.assemble
    const assembly = t.mock.method(FirstDownloadStaging.prototype, 'assemble', async function (manifest) {
      const result = await assemble.call(this, manifest)
      if (assembly.mock.callCount() <= 1) {
        // A proxy can close an idle transfer connection while the receiver is decoding its local data.
        await Promise.all([...(server.downloadSessions.get(receiver) ?? [])].map(async socket => {
          const closed = once(socket, 'close')
          socket.terminate()
          await closed
        }))
      }
      return result
    })
    const runtime = replica(server, 0, join(root, 'replica'))
    await runtime.init()
    assert.equal(runtime.manifest.firstDownload.state, 'installed')
    assert.equal(assembly.mock.callCount(), 1, 'a failed connection must not restart completed verification')
    assert.equal(grants.mock.callCount(), 2, 'the receiver requested a fresh grant after losing its publication session')
    await eventually(() => pins.receipts.length === 1, 'the hub never received the receipt')
  })
})

it('replaces a pin retired after verification before publishing', { timeout: 60000 }, async t => {
  await withHub(async ({ root, hub, replica }) => {
    const server = await hub()
    await edits(server, 2)
    const assemble = FirstDownloadStaging.prototype.assemble
    let retired
    t.mock.method(FirstDownloadStaging.prototype, 'assemble', async function (manifest) {
      const result = await assemble.call(this, manifest)
      if (!retired) {
        retired = manifest.id
        await server.store.pins.retireAll()
        await edits(server, 1, 'Saved after verification')
      }
      return result
    })

    const runtime = replica(server, 0, join(root, 'replica'))
    await runtime.init()
    const installed = runtime.manifest.firstDownload
    assert.notEqual(installed.manifestId, retired)
    assert.deepEqual(installed.heads[runtime.docHandle.documentId], heads(server.store.docHandle))
    await eventually(() => server.store.pins.receipts.length === 1, 'the hub never received the receipt')
    assert.equal(server.store.pins.receipts[0].manifestId, installed.manifestId)
  })
})

it('a hub restart keeps its pin; a pin that disappears is replaced and matching parts are reused', { timeout: 60000 }, async () => {
  await withHub(async ({ root, hub, replica }) => {
    const hubDirectory = join(root, 'hub')
    let server = await hub(hubDirectory)
    await edits(server, 5)
    const directory = join(root, 'replica')
    let first
    countParts(server, { at: 2, run: async () => { await first.close() } })
    first = replica(server, 0, directory)
    await assert.rejects(first.init())
    const firstOffer = JSON.parse(await readFile(join(directory, 'first-download', 'manifest.json'), 'utf8'))
    await server.stop()

    // Restart: the persisted pin is offered again, so the same manifest resumes.
    server = await hub(hubDirectory)
    assert.equal(server.store.pins.pins.size, 1)
    let second
    countParts(server, { at: 1, run: async () => { await second.close() } })
    second = replica(server, 0, directory)
    await assert.rejects(second.init())
    const resumed = JSON.parse(await readFile(join(directory, 'first-download', 'manifest.json'), 'utf8'))
    assert.equal(resumed.signature, firstOffer.signature, 'the restarted hub offered the same pin')

    // The pin disappears and the board moves on: the replacement covers later heads and reuses every matching part.
    await server.store.pins.retireAll()
    await edits(server, 1, 'Later')
    const served = countParts(server)
    const third = replica(server, 0, directory)
    await third.init()
    const replacement = third.manifest.firstDownload
    assert.notEqual(replacement.manifestId, manifestId(firstOffer.manifest))
    assert.ok(served.count < firstOffer.manifest.totals.parts + 2, `matching parts were reused (${served.count} fetched)`)
    assert.ok(A.hasHeads(third.docHandle.doc(), heads(server.store.docHandle)), 'the replacement covers the later edit')
  })
})

it('removal during a transfer cuts the session without another frame, and verified records then refuse the receiver', { timeout: 60000 }, async () => {
  await withHub(async ({ root, hub, replica, project }) => {
    const server = await hub()
    await edits(server, 5)
    const directory = join(root, 'replica')
    countParts(server, { at: 2, run: async () => { await server.store.addRecords([project.remove(project.keys[0])]) } })
    const runtime = replica(server, 0, directory)
    await assert.rejects(runtime.init(), { code: 'REVOKED' })
    assert.equal(await exists(join(directory, 'repo')), false, 'nothing was published')
    assert.ok((await readdir(join(directory, 'first-download', 'parts'))).length >= 1, 'verified parts stay for recovery')
    assert.equal(server.store.pins.pins.size, 0, 'the removed recipient’s pin was retired')
  })
})

it('publication is refused when local records show a removal after the grant, and the verified pair stays staged', { timeout: 60000 }, async () => {
  await withHub(async ({ root, hub, replica, project }) => {
    const server = await hub()
    await edits(server, 2)
    const directory = join(root, 'replica')
    const runtime = replica(server, 0, directory)
    // Between grant and rename this machine learns, from verified records, that it was removed.
    const publish = FirstDownloadStaging.prototype.publish
    FirstDownloadStaging.prototype.publish = function (manifest, options) {
      return publish.call(this, manifest, { ...options, authorize: async () => {
        const grant = await options.authorize()
        runtime.learnRemoval([project.remove(project.keys[0])])
        return grant
      } })
    }
    const refusals = []
    const record = runtime.recordHubRefusal.bind(runtime)
    runtime.recordHubRefusal = error => { refusals.push(error.code); record(error) }
    try {
      // The refused publication is followed by a fresh session, which this machine's own records now refuse.
      await assert.rejects(runtime.init(), { code: 'REVOKED' })
    } finally { FirstDownloadStaging.prototype.publish = publish }
    assert.deepEqual(refusals, ['INSTALL_REFUSED', 'REVOKED'])
    assert.equal(await exists(join(directory, 'repo')), false)
    assert.equal(await exists(join(directory, 'first-download', 'candidate')), true, 'the verified candidate is preserved')
    const marker = JSON.parse(await readFile(join(directory, 'first-download', 'install.json'), 'utf8'))
    assert.equal(marker.state, 'staged')
  })
})

it('a crash after the rename finishes publication offline, and the receipt from the marker completes once', { timeout: 60000 }, async () => {
  await withHub(async ({ root, hub, replica, project }) => {
    const server = await hub()
    await edits(server, 2)
    const directory = join(root, 'replica')
    const first = replica(server, 0, directory)
    // The process dies after the rename and before the barrier is recorded.
    const save = FirstDownloadStaging.prototype.saveMarker
    FirstDownloadStaging.prototype.saveMarker = function (marker) {
      if (marker.state !== 'published') return save.call(this, marker)
      void first.close()
      throw Object.assign(new Error('killed after rename'), { code: 'KILLED' })
    }
    try { await assert.rejects(first.init(), { code: 'KILLED' }) } finally { FirstDownloadStaging.prototype.saveMarker = save }
    assert.equal(await exists(join(directory, 'repo')), true, 'the rename happened')
    assert.equal(await exists(join(directory, 'first-download', 'candidate')), false)
    assert.equal(JSON.parse(await readFile(join(directory, 'first-download', 'install.json'), 'utf8')).state, 'staged')
    assert.equal(server.store.pins.pins.size, 1, 'no receipt was sent')

    // Recovering files alone must not let a private join publish without a fresh authenticated welcome.
    const draft = join(root, 'unpublished')
    await cp(directory, draft, { recursive: true })
    const retry = replica(server, 0, draft, { joining: true, expectedHubId: project.owner.machineId })
    retry.discoverDocument = async () => { throw Object.assign(new Error('No welcome'), { code: 'HUB_UNAVAILABLE' }) }
    await assert.rejects(retry.init(), { code: 'HUB_UNAVAILABLE' })
    const mismatch = replica(server, 0, draft, { joining: true, expectedHubId: project.keys[1].machineId })
    await assert.rejects(mismatch.init(), { code: 'WORKSPACE_MISMATCH' })

    // Restart with the hub unreachable: recovery completes publication and the copy opens.
    const offline = replica(server, 0, directory, { hubUrl: 'http://127.0.0.1:9', hubWsUrl: 'ws://127.0.0.1:9/automerge' })
    await offline.init()
    assert.equal(offline.manifest.state, 'ready')
    assert.equal(JSON.parse(await readFile(join(directory, 'first-download', 'install.json'), 'utf8')).state, 'published')
    const installedHeads = offline.manifest.firstDownload.heads
    await offline.close()

    // Back online: the pending receipt, rebuilt from the marker, completes the pin.
    const online = replica(server, 0, directory)
    await online.init()
    await eventually(() => server.store.pins.pins.size === 0, 'the receipt never arrived')
    assert.deepEqual(server.store.pins.receipts[0].heads, installedHeads)
    await eventually(async () => !await exists(join(directory, 'first-download')), 'the staging was never removed')
  })
})

it('receipts: a replay returns the saved result, a conflict changes nothing, and a late receipt cannot release a replacement', { timeout: 60000 }, async () => {
  await withHub(async ({ hub, project }) => {
    const server = await hub()
    await edits(server, 2)
    const pins = server.store.pins
    const recipient = project.keys[1]
    const sign = (offer, changes = {}) => {
      const manifest = offer.manifest
      const marker = { hub: manifest.hub, manifestId: offer.id, attemptId: manifest.attemptId, pinId: manifest.pinId, grant: 'g'.repeat(22),
        heads: Object.fromEntries(manifest.documents.map(document => [document.id, document.heads])), ...changes }
      return signReceipt(recipient, receiptBody({ projectId: project.projectId, recipient: recipient.machineId, marker }))
    }
    const first = await pins.offer(recipient.machineId)
    assert.equal((await pins.offer(recipient.machineId)).id, first.id, 'one offered pin per recipient')
    assert.equal(await pins.receipt(sign(first, { heads: { other: ['00'.repeat(32)] } }), recipient.machineId), 'conflict')
    assert.equal(pins.pins.size, 1, 'a conflicting receipt leaves the pin')
    assert.equal(await pins.receipt(sign(first), recipient.machineId), 'completed')
    assert.equal(pins.pins.size, 0)
    assert.equal(await pins.receipt(sign(first), recipient.machineId), 'completed', 'a replay returns the saved result')
    // A repeat download under the same admitted identity is a new attempt with its own pin (#306 Q4).
    await edits(server, 1, 'Repeat')
    const repeat = await pins.offer(recipient.machineId)
    assert.notEqual(repeat.manifest.attemptId, first.manifest.attemptId)
    assert.equal(await pins.receipt(sign(first), recipient.machineId), 'completed')
    assert.equal(pins.pins.size, 1, 'the late receipt for the first attempt did not release the repeat')
    assert.equal(await pins.receipt(sign({ ...repeat, id: 'ab'.repeat(32) }), recipient.machineId), 'unknown-manifest')
    await assert.rejects(pins.receipt(sign(repeat), project.keys[2].machineId), { code: 'RECEIPT_INVALID' })
  })
})

it('a pin keeps serving its exact files after compaction and cleanup remove them from the Repo', { timeout: 60000 }, async () => {
  await withHub(async ({ hub, project }) => {
    const server = await hub()
    await edits(server, 3)
    const recipient = project.keys[1].machineId
    const offer = await server.store.pins.offer(recipient)
    const { repo } = server.store
    for (const document of offer.manifest.documents) {
      for (const file of document.files) await repo.storageAdapter.remove([document.id, file.type, file.name])
    }
    const parsed = readManifest({ manifest: offer.manifest, signature: offer.signature }, { projectId: project.projectId, hub: offer.manifest.hub,
      recipient, board: server.store.docHandle.documentId })
    for (const part of manifestParts(offer.manifest)) {
      assert.equal(digestOf(await server.store.pins.part(offer.id, recipient, part.ordinal)), part.digest)
    }
    assert.equal(parsed.parts.length, offer.manifest.totals.parts)
    await assert.rejects(server.store.pins.part(offer.id, project.keys[2].machineId, 0), { code: 'PIN_GONE' }, 'parts are served only to their recipient')
  })
})

it('a hub without the download revision is refused as a version mismatch and the enrollment stays pending', { timeout: 60000 }, async () => {
  await withHub(async ({ root, hub, replica }) => {
    const server = await hub()
    server.store.pins = null
    const directory = join(root, 'replica')
    await assert.rejects(replica(server, 0, directory).init(), { code: 'HANDSHAKE_VERSION' })
    assert.equal(await exists(join(directory, 'repo')), false)
    assert.equal(JSON.parse(await readFile(join(directory, 'workspace.json'), 'utf8')).state, 'enrolling')
  })
})

it('each phase cuts frames of the other: no Repo message on a download session, no part on a sync session', { timeout: 60000 }, async () => {
  const key = Buffer.alloc(32, 7)
  const sync = channel(key, key), download = channel(key, key, PHASE_FRAMES.download)
  assert.throws(() => sync.seal(FRAME.part, Buffer.from('x')))
  assert.throws(() => download.seal(FRAME.sync, Buffer.from('x')))
  const receiver = channel(key, key, PHASE_FRAMES.download)
  assert.throws(() => receiver.open(channel(key, key).seal(FRAME.sync, Buffer.from('x'))))

  await withHub(async ({ hub, project }) => {
    const server = await hub()
    const route = `ws://127.0.0.1:${server.wsPort}/automerge`
    const socket = new WebSocket(route)
    await once(socket, 'open')
    const closed = once(socket, 'close')
    const welcome = await initiateHandshake(socket, { key: project.keys[0], projectId: project.projectId, route, role: 'replica',
      phase: 'download', knownRecords: () => project.all })
    assert.equal(welcome.phase, 'download')
    welcome.frames.attach(() => {})
    // A Repo join is not a download request: the hub cuts the socket.
    welcome.frames.send(FRAME.control, Buffer.from(JSON.stringify({ type: 'join' })))
    await closed
    assert.equal(server.store.repo.networkSubsystem.adapters.some(adapter => adapter.sockets?.size), false, 'no Repo peer was announced')
  })
})

it('download sessions bound membership proofs before evaluating them', () => {
  assert.equal(proofExcess(Array.from({ length: PROOF_MAX_RECORDS + 1 }, () => ({}))), 'records')
  assert.equal(proofExcess([{ recordId: 'x', payload: 'y'.repeat(PROOF_MAX_BYTES) }]), 'bytes')
  assert.equal(proofExcess([{ recordId: 'x' }]), null)
  assert.equal(proofExcess(null), 'records')
})

it('a failed part fetch settles only after every started save finishes, and starts no further part', async () => {
  // Part 1 arrives and its save is held; part 2 fails, as when closing the runtime ends the session.
  const saving = Promise.withResolvers()
  const held = Promise.withResolvers()
  const requested = []
  const session = { part: (manifestId, ordinal) => {
    requested.push(ordinal)
    return ordinal === 1 ? Promise.resolve(Buffer.from('one')) : Promise.reject(new Error('The download connection closed'))
  } }
  let saved = false
  const fetching = DownloadClient.prototype.fetch.call(session, 'manifest', [1, 2, 3, 4, 5, 6].map(ordinal => ({ ordinal })),
    async () => { saving.resolve(); await held.promise; saved = true })
  let settled = false
  fetching.then(() => { settled = true }, () => { settled = true })
  await saving.promise
  await delay(20)
  assert.equal(settled, false, 'the fetch gave up while a part was still being saved')
  held.resolve()
  await assert.rejects(fetching, /The download connection closed/)
  assert.equal(saved, true)
  assert.deepEqual(requested.sort(), [1, 2, 3, 4], 'only the parts already requested when the first failed')
})

it('a damaged kept part is rehashed away after a restart and fetched again', { timeout: 60000 }, async () => {
  await withHub(async ({ root, hub, replica }) => {
    const server = await hub()
    await edits(server, 4)
    const directory = join(root, 'replica')
    let first
    countParts(server, { at: 3, run: async () => { await first.close() } })
    first = replica(server, 0, directory)
    await assert.rejects(first.init())
    const partsDirectory = join(directory, 'first-download', 'parts')
    const [damaged] = await readdir(partsDirectory)
    await rename(join(partsDirectory, damaged), join(partsDirectory, `${'0'.repeat(63)}1`))
    const served = countParts(server)
    const second = replica(server, 0, directory)
    await second.init()
    assert.ok(served.count >= 1)
    assert.equal(await exists(join(partsDirectory, `${'0'.repeat(63)}1`)), false, 'the damaged part was removed')
  })
})

it('a capture racing a queued compaction pins one consistent cut that decodes to its exact heads', { timeout: 60000 }, async () => {
  await withHub(async ({ hub, project }) => {
    const server = await hub()
    await edits(server, 6)
    // Its signature is still unsaved when the pin is asked for, so the capture waits for the hub's own save of it.
    await task(server.store, 'Signature not saved yet')
    const { repo, pins } = server.store
    const board = server.store.docHandle.documentId
    // The compaction and the capture are both persistence-queue jobs; whichever runs first, the pin is one saved cut.
    const compacted = repo.enqueue(() => repo.compactDocument(board))
    const offer = await pins.offer(project.keys[1].machineId)
    await compacted
    await edits(server, 1, 'After the pin')
    for (const document of offer.manifest.documents) {
      const files = []
      for (const file of document.files) {
        const parts = manifestParts(offer.manifest).filter(part => part.file === file)
        const bytes = Buffer.concat(await Promise.all(parts.map(part => pins.part(offer.id, project.keys[1].machineId, part.ordinal))))
        assert.equal(digestOf(bytes), file.digest)
        files.push({ type: file.type, name: file.name, bytes })
      }
      decodeDocument(files, document.heads)
    }
  })
})

it('a hub restored from a backup retires every pin it held', { timeout: 60000 }, async () => {
  await withHub(async ({ root, hub, project }) => {
    const live = join(root, 'hub')
    const server = await hub(live)
    await edits(server, 2)
    await server.store.pins.offer(project.keys[1].machineId)
    await server.stop()
    const restored = join(root, 'restored')
    await cp(live, restored, { recursive: true })
    const copy = await hub(restored)
    assert.equal(copy.store.hubStatus().waiting, true)
    assert.equal(copy.store.pins.pins.size, 0)
    assert.deepEqual(await readdir(join(restored, 'pins')), [])
  })
})

it('a pin leaves out only chunks a published compaction proved superseded, and the rest decode to the saved heads', { timeout: 30000 }, async () => {
  const directory = await mkdtemp(join(tmpdir(), 'pardner-inventory-'))
  const storage = new NodeFSStorageAdapter(directory)
  const remove = storage.remove.bind(storage)
  let failCleanup = true
  storage.remove = async key => {
    if (failCleanup && key[1] !== 'incremental-compaction') throw Object.assign(new Error('injected cleanup failure'), { code: 'EIO' })
    return remove(key)
  }
  const repo = new DurableRepo({ storage, compactionIdleMs: 600000 })
  try {
    const handle = repo.import(A.save(A.from({ edits: [] })))
    await repo.flush()
    for (let i = 0; i < 4; i++) {
      handle.change(doc => { doc.edits.push(`edit ${i}`) })
      await repo.flush()
    }
    // A small document snapshots on every save; each replacement's cleanup failed, so the replaced chunks remain.
    await repo.enqueue(() => repo.compactDocument(handle.documentId))
    const inventory = repo.savedInventory(handle.documentId)
    const onDisk = [...await storage.loadRange([handle.documentId, 'snapshot']), ...await storage.loadRange([handle.documentId, 'incremental'])]
    assert.ok(inventory.superseded > 0 && onDisk.length > inventory.chunks.length, 'superseded chunks stay on disk and out of the pin')
    assert.equal(inventory.chunks.length, onDisk.length - inventory.superseded, 'only the proven superseded chunks are left out')
    const files = await Promise.all(inventory.chunks.map(async chunk => ({ type: chunk.type, name: chunk.key[2], bytes: await storage.load(chunk.key) })))
    assert.deepEqual(A.getHeads(decodeDocument(files, inventory.heads)).sort(), [...inventory.heads].sort())
    assert.deepEqual([...inventory.heads].sort(), A.getHeads(handle.doc()).sort())
  } finally {
    failCleanup = false
    await repo.shutdown()
    await rm(directory, { recursive: true, force: true })
  }
})

it('signature reopen and download verification reject incomplete incremental files even with matching file hashes', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'pardner-signature-reopen-'))
  const storage = new NodeFSStorageAdapter(directory)
  const documentId = signaturesDocumentId('a'.repeat(64))
  const url = `automerge:${documentId}`
  const snapshot = A.from({ entries: [] })
  const base = { type: 'snapshot', name: digestOf(A.getHeads(snapshot).join('')), bytes: A.save(snapshot) }
  const first = A.change(snapshot, doc => { doc.entries.push('first') })
  const second = A.change(first, doc => { doc.entries.push('second'.repeat(200)) })
  const firstBytes = A.saveSince(first, A.getHeads(snapshot))
  const lastBytes = A.saveSince(second, A.getHeads(first))
  const packedBytes = Buffer.concat([firstBytes, lastBytes])
  const delta = bytes => ({ type: 'incremental', name: digestOf(bytes), bytes })
  const heads = A.getHeads(second)
  const actor = '13'.repeat(24)
  const verify = files => decodeDocument(files, heads, { staged: true })
  const reopen = async files => {
    await storage.removeRange([documentId, 'incremental'])
    for (const { type, name, bytes } of files) await storage.save([documentId, type, name], bytes)
    const repo = new DurableRepo({ storage, actorForLoad: () => actor, stagedLoadDocumentId: documentId })
    try {
      const handle = await repo.find(url, { signal: AbortSignal.timeout(2000) })
      return { heads: A.getHeads(handle.doc()), entries: [...handle.doc().entries], actor: A.getActorId(handle.doc()) }
    } finally {
      await repo.shutdown()
    }
  }
  try {
    const complete = [base, delta(lastBytes), delta(packedBytes)]
    const verified = verify(complete)
    assert.deepEqual(A.getHeads(verified), heads)
    A.free(verified)
    assert.deepEqual(await reopen(complete), { heads, entries: [...second.entries], actor })

    // Its filename still matches its bytes, but the last frame in the pack is truncated.
    const truncated = [base, delta(packedBytes.subarray(0, -1))]
    assert.throws(() => verify(truncated), { code: 'DOWNLOAD_DAMAGED' })
    await assert.rejects(reopen(truncated), { code: 'DAMAGED_STORAGE' })

    const missingDependency = [base, delta(lastBytes)]
    assert.throws(() => verify(missingDependency), /unresolved change dependencies/)
    await assert.rejects(reopen(missingDependency), /unresolved change dependencies/)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})
