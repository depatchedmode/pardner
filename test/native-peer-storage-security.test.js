import { it } from 'node:test'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import fs from 'node:fs/promises'
import { join } from 'node:path'
import * as A from '@automerge/automerge'
import { cbor } from '@automerge/automerge-repo'
import { WebSocket } from 'ws'
import { SYNC_STATE_SAVE_MS } from '../lib/durable-repo.js'
import { NodeFSStorageAdapter } from '../lib/nodefs-storage-adapter.js'
import { withWorkspaceServer } from '../support/workspace-test.js'
import { memberSocket, waitFor } from '../support/resources.js'
import { admitMembers, replicaRuntime } from '../support/machines.js'

const invalidMetadata = [
  ...['../../../../outside', '/tmp/outside', '..\\outside', 'C:\\outside',
    '%2f', '..%2Foutside', '%5c', '%252f', '', '.', '..', 'a\0b', 'CON', 'nul.txt',
    null, 42, [], {}].map(storageId => ({ storageId })),
  null, 'invalid-metadata', [],
]

// A member machine past the handshake: its Automerge frames are still validated before Repo or storage sees them.
const connect = server => memberSocket(server)

it('rejects unsafe native join metadata from enrolled replicas before Repo or storage sees it', { timeout: 15000 }, async () => {
  await withWorkspaceServer(async ({ server, directory }) => {
    const outside = join(directory, 'outside')
    await fs.writeFile(outside, 'keep this file')
    const candidates = []
    const syncWrites = []
    server.automergeWsAdapter.on('peer-candidate', peer => candidates.push(peer))
    const storage = server.store.repo.storageSubsystem
    const saveSyncState = storage.saveSyncState.bind(storage)
    storage.saveSyncState = (...args) => {
      syncWrites.push(args)
      return saveSyncState(...args)
    }
    for (const peerMetadata of invalidMetadata) {
      const ws = await connect(server)
      try {
        const closed = once(ws, 'close', { signal: AbortSignal.timeout(1500) })
        ws.sendSync(cbor.encode({ type: 'join', senderId: ws.peerIdFor('attacker'), peerMetadata, supportedProtocolVersions: ['1'] }))
        // Even queued follow-up frames must not admit this closing connection.
        ws.sendSync(cbor.encode({ type: 'join', senderId: ws.peerIdFor('queued-peer'), peerMetadata: { storageId: 'valid-peer' }, supportedProtocolVersions: ['1'] }))
        const [code] = await closed
        assert.equal(code, 1006)
        assert.deepEqual(candidates, [])
        assert.deepEqual(syncWrites, [])
        assert.equal(server.store.repo.peerMetadataByPeerId.attacker, undefined)
        assert.equal(await fs.readFile(outside, 'utf8'), 'keep this file')
      } finally {
        ws.terminate()
      }
    }
  })
})

it('accepts ephemeral native peers without a storage ID', async () => {
  await withWorkspaceServer(async ({ server }) => {
    for (const peerMetadata of [undefined, {}, { isEphemeral: true }]) {
      const ws = await connect(server)
      try {
        const candidate = once(server.automergeWsAdapter, 'peer-candidate', { signal: AbortSignal.timeout(1500) })
        ws.sendSync(cbor.encode({ type: 'join', senderId: ws.peerIdFor('ephemeral-peer'), ...(peerMetadata ? { peerMetadata } : {}), supportedProtocolVersions: ['1'] }))
        const [peer] = await candidate
        assert.equal(peer.peerId, ws.peerIdFor('ephemeral-peer'))
      } finally {
        const closed = once(ws, 'close')
        ws.close()
        await closed
      }
    }
  })
})

it('valid peers still synchronize and persist decodable sync state in the existing layout', { timeout: 15000 }, async () => {
  await withWorkspaceServer(async ({ server, create, directory }) => {
    const peer = replicaRuntime(join(directory, 'replica'), await admitMembers(server.store), 0, { hub: server, retryMs: 100 })
    try {
      await peer.init()
      const taskId = await create({ title: 'Valid native sync' })
      await waitFor(() => peer.workspace.handle.doc().threads[taskId])
      assert.equal(peer.workspace.taskContext(taskId).task.title, 'Valid native sync')
      const storageId = await peer.repo.storageId()
      const documentId = peer.workspace.handle.documentId
      const statePath = join(directory, 'repo', documentId.slice(0, 2), documentId.slice(2), 'sync-state', storageId)
      await waitFor(async () => (await fs.stat(statePath)).size > 0, { timeoutMs: SYNC_STATE_SAVE_MS + 3000 })
      assert.ok(await server.store.repo.storageSubsystem.loadSyncState(documentId, storageId))
      assert.equal(server.store.repo.storageError, null)
    } finally {
      await peer.close()
    }
  })
})

it('a member whose saved sync state names a change nobody has still catches up, and then goes quiet', { timeout: 20000 }, async () => {
  await withWorkspaceServer(async ({ server, create, directory }) => {
    const project = await admitMembers(server.store), replicaDirectory = join(directory, 'replica')
    const open = () => replicaRuntime(replicaDirectory, project, 0, { hub: server, retryMs: 100 })
    let peer = open()
    try {
      await peer.init()
      await waitFor(() => peer.status().hubConnected && !peer.status().syncPending)
      const { documentId } = peer.workspace.handle, hubStorageId = await server.store.repo.storageId()
      await peer.close()
      const taskId = await create({ title: 'Made while the member was away' })
      // As a crash leaves it when the sync state reached the disk, and the change it names reached neither side's.
      await new NodeFSStorageAdapter(join(replicaDirectory, 'repo')).save([documentId, 'sync-state', hubStorageId],
        A.encodeSyncState({ ...A.initSyncState(), sharedHeads: ['ab'.repeat(32)] }))
      peer = open()
      await peer.init()
      await waitFor(() => peer.workspace.handle.doc().threads[taskId])
      await waitFor(() => !peer.status().syncPending)
      let messages = 0
      peer.repo.networkSubsystem.on('message', () => { messages++ })
      await new Promise(resolve => setTimeout(resolve, 500))
      assert.ok(messages < 20, `${messages} messages in half a second with nothing to sync`)
    } finally {
      await peer.close()
    }
  })
})

it('replicas refuse unsafe storage metadata from the hub without a storage error', { timeout: 15000 }, async () => {
  await withWorkspaceServer(async ({ server, create, directory }) => {
    const replicaDirectory = join(directory, 'replica')
    const peer = replicaRuntime(replicaDirectory, await admitMembers(server.store), 0, { hub: server, retryMs: 100 })
    try {
      await peer.init()
      await waitFor(() => peer.status().hubConnected)
      server.automergeWsAdapter.peerMetadata = { storageId: '../../../../escaped', isEphemeral: false }
      for (const socket of server.nativeWsServer.clients) socket.terminate()
      await waitFor(() => peer.status().hubRefusal?.code === 'CHANNEL_INVALID')
      const taskId = await create({ title: 'Hostile hub' })
      await new Promise(resolve => setTimeout(resolve, 500))
      assert.equal(peer.workspace.handle.doc().threads[taskId], undefined)
      assert.equal(peer.status().hubConnected, false)
      assert.equal(peer.status().storageError, null)
      await assert.rejects(fs.stat(join(replicaDirectory, 'escaped')), { code: 'ENOENT' })
    } finally {
      await peer.close()
    }
  })
})
