import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import { join } from 'node:path'
import { fork } from 'node:child_process'
import { once } from 'node:events'
import { NodeFSStorageAdapter } from '../lib/nodefs-storage-adapter.js'
import { DurableRepo } from '../lib/durable-repo.js'
import { withStorage, noise, storedChunks, fileHashes } from '../support/storage-fixtures.js'

// Automerge names snapshot chunks by a SHA-256 hex hash.
const key = ['abcdef', 'snapshot', 'a1'.repeat(32)]

describe('local persistence qualification', () => {
  it('reports background failures, rejects unsaved flushes, and retries without losing operations', async () => {
    await withStorage(async directory => {
      let fail = false
      const storage = new NodeFSStorageAdapter(directory, { io: {
        ...fs,
        rename: async (...args) => {
          if (fail) throw Object.assign(new Error('disk failure'), { code: 'EIO' })
          return fs.rename(...args)
        },
      } })
      const repo = new DurableRepo({ storage, saveDebounceRate: 0 })
      try {
        await repo.ready
        fail = true
        const failed = once(repo, 'storage-error', { signal: AbortSignal.timeout(2000) })
        const handle = repo.create({ title: 'must survive retry' })
        await failed
        await assert.rejects(repo.flush(), { code: 'EIO' })
        assert.equal(repo.persistedHeads.has(handle.documentId), false)
        fail = false
        await repo.flush()
        assert.equal(repo.storageError, null)
        await repo.shutdown()
        const reopened = new DurableRepo({ storage: new NodeFSStorageAdapter(directory) })
        try {
          assert.equal((await reopened.find(handle.url)).doc().title, 'must survive retry')
        } finally {
          await reopened.shutdown()
        }
      } finally {
        fail = false
        await repo.shutdown()
      }
    })
  })

  it('acknowledged Automerge operations survive SIGKILL and offline cold startup', { timeout: 15000 }, async () => {
    await withStorage(async directory => {
      const children = []
      const start = (url) => {
        const child = fork(new URL('../support/persistence-process.js', import.meta.url),
          [directory, ...(url ? [url] : [])], { stdio: ['ignore', 'pipe', 'pipe', 'ipc'] })
        children.push(child)
        return child
      }
      const receive = async (child) => {
        const [message] = await once(child, 'message', { signal: AbortSignal.timeout(8000) })
        assert.notEqual(message.type, 'error', message.message)
        return message
      }
      const kill = async child => {
        const exited = once(child, 'exit')
        child.kill('SIGKILL')
        await exited
      }
      try {
        const writer = start()
        const receipt = await receive(writer)
        assert.equal(receipt.type, 'saved')
        assert.ok(receipt.compactions >= 2, 'exercise repeated snapshot compaction before termination')
        await kill(writer)
        const reader = start(receipt.url)
        const restored = await receive(reader)
        assert.equal(restored.type, 'loaded')
        assert.deepEqual(restored.heads, receipt.heads)
        assert.equal(restored.doc.counter, 100)
        assert.equal(Object.keys(restored.doc.operations).length, 100)
        for (let index = 0; index < 100; index++) {
          assert.deepEqual(restored.doc.operations[`operation-${index}`], { actor: 'builder', value: index })
        }
        const nextReceipt = receive(reader)
        reader.send('append')
        const savedAgain = await nextReceipt
        assert.equal(savedAgain.type, 'saved-again')
        await kill(reader)
        const finalReader = start(receipt.url)
        const finalState = await receive(finalReader)
        assert.equal(finalState.doc.counter, 101)
        assert.deepEqual(finalState.doc.operations['after-restart'], { actor: 'reviewer', value: 100 })
        assert.deepEqual(finalState.heads, savedAgain.heads)
      } finally {
        await Promise.all(children.filter(child => child.exitCode === null && child.signalCode === null).map(kill))
      }
    })
  })

  it('failed replacement preserves the last acknowledged value in memory and on disk', async () => {
    await withStorage(async directory => {
      let fail = false
      const adapter = new NodeFSStorageAdapter(directory, {
        io: {
          ...fs,
          rename: async (...args) => {
            if (fail) throw Object.assign(new Error('disk failure'), { code: 'EIO' })
            return fs.rename(...args)
          },
        },
      })
      await adapter.save(key, new Uint8Array([1]))
      fail = true
      await assert.rejects(adapter.save(key, new Uint8Array([2])), { code: 'EIO' })
      assert.deepEqual(await adapter.load(key), new Uint8Array([1]))
      assert.deepEqual(await new NodeFSStorageAdapter(directory).load(key), new Uint8Array([1]))
      fail = false
      await adapter.save(key, new Uint8Array([3]))
      assert.deepEqual(await new NodeFSStorageAdapter(directory).load(key), new Uint8Array([3]))
    })
  })

  it('ignores incomplete temporary files left by an interrupted replacement', async () => {
    await withStorage(async directory => {
      const adapter = new NodeFSStorageAdapter(directory)
      await adapter.save(key, new Uint8Array([1]))
      await fs.writeFile(`${adapter.getFilePath(key)}.pardner-tmp-interrupted`, new Uint8Array([9]))
      const chunks = await new NodeFSStorageAdapter(directory).loadRange(['abcdef', 'snapshot'])
      assert.deepEqual(chunks, [{ key, data: new Uint8Array([1]) }])
    })
  })

  it('owns saved bytes independently of caller and reader buffers', async () => {
    await withStorage(async directory => {
      const adapter = new NodeFSStorageAdapter(directory)
      const bytes = new Uint8Array([1])
      await adapter.save(key, bytes)
      bytes[0] = 2
      const loaded = await adapter.load(key)
      assert.deepEqual(loaded, new Uint8Array([1]))
      loaded[0] = 3
      assert.deepEqual(await adapter.load(key), new Uint8Array([1]))
    })
  })

  it('range deletion respects key boundaries in cache as well as on disk', async () => {
    await withStorage(async directory => {
      const adapter = new NodeFSStorageAdapter(directory)
      const neighbor = ['abcdef', 'snapshot-other', 'one']
      await adapter.save(key, new Uint8Array([1]))
      await adapter.save(neighbor, new Uint8Array([2]))
      await adapter.removeRange(['abcdef', 'snapshot'])
      assert.equal(await adapter.load(key), undefined)
      assert.deepEqual(await adapter.load(neighbor), new Uint8Array([2]))
      assert.deepEqual(await adapter.loadRange(['abcdef', 'snapshot']), [])
    })
  })
})

it('reopening preserves upstream heads and board views across kills during and immediately after open', { timeout: 20000 }, async () => {
  const { Repo } = await import('@automerge/automerge-repo')
  const { WorkspaceRuntime } = await import('../lib/workspace-runtime.js')
  const { Workspace } = await import('../lib/workspace.js')
  await withStorage(async directory => {
    const runtime = await new WorkspaceRuntime({ directory, actors: [{ id: 'writer', handle: 'writer', kind: 'human' }] }).init()
    let expected, url
    try {
      for (let index = 0; index < 20; index++) {
        const receipt = await runtime.execute({ operationId: `open-${index}`, actorId: 'writer', type: 'task.create',
          payload: { title: `Task ${index}`, description: 'Persist this description. '.repeat(80) } })
        await runtime.execute({ operationId: `comment-${index}`, actorId: 'writer', type: 'comment.add',
          payload: { taskId: receipt.result.taskId, text: 'This acknowledged comment must survive.' } })
      }
      expected = runtime.getDoc()
      url = runtime.docHandle.url
    } finally { await runtime.close() }
    // Independent upstream loader, against identical persisted chunks. Activity is the runtime's own derivation
    // from each change, not part of the stored board, so only the reopened runtime below is compared on it.
    const { activity, ...board } = expected
    assert.ok(activity.length >= 40, 'every operation has an Activity entry')
    const upstream = new Repo({ storage: new NodeFSStorageAdapter(join(directory, 'repo')) })
    try {
      const handle = await upstream.find(url)
      const workspace = new Workspace({ repo: upstream, handle, replicaId: 'comparison' })
      assert.deepEqual(workspace.snapshot(), board)
    } finally { await upstream.shutdown() }
    for (const phase of ['during', 'after', 'derived', 'after']) {
      const child = fork(new URL('../support/open-process.js', import.meta.url), [directory, phase],
        { stdio: ['ignore', 'pipe', 'pipe', 'ipc'] })
      try {
        const [message] = await once(child, 'message', { signal: AbortSignal.timeout(8000) })
        assert.notEqual(message.type, 'error', message.message)
        if (phase === 'during') assert.equal(message.type, 'opening')
        else {
          // The board is whole the moment it opens; its Activity follows once every change is derived again.
          const { activity: _partial, ...opened } = message.snapshot
          assert.deepEqual(opened, board)
          assert.equal(message.status.savedLocally, true)
          if (phase === 'derived') {
            const [derived] = await once(child, 'message', { signal: AbortSignal.timeout(8000) })
            assert.equal(derived.type, 'derived', derived.message)
            assert.deepEqual(derived.activity, activity)
          }
        }
      } finally {
        const exited = once(child, 'exit')
        child.kill('SIGKILL')
        await exited
      }
    }
  })
})

it('does not rewrite a loaded document, but barriers the first edit and retries a failed save', async () => {
  await withStorage(async directory => {
    const writer = new DurableRepo({ storage: new NodeFSStorageAdapter(directory) })
    let url
    try {
      const handle = writer.create({ value: 'acknowledged', padding: 'snapshot'.repeat(1000) })
      url = handle.url
      await writer.flush()
      handle.change(doc => { doc.value = 'incremental' })
      await writer.flush()
    } finally { await writer.shutdown() }
    const storage = new NodeFSStorageAdapter(directory)
    const save = storage.save.bind(storage)
    let writes = 0, fail = true
    storage.save = async (...args) => {
      writes++
      if (fail) throw new Error('injected first-save failure')
      return save(...args)
    }
    const reopened = new DurableRepo({ storage })
    try {
      const handle = await reopened.find(url)
      await reopened.flush()
      assert.equal(writes, 0, 'read-only open must not rewrite stored history')
      assert.equal(handle.doc().value, 'incremental')
      const before = reopened.persistedHeads.get(handle.documentId)
      handle.change(doc => { doc.value = 'after-reopen' })
      await assert.rejects(reopened.flush(), /injected first-save failure/)
      assert.deepEqual(reopened.persistedHeads.get(handle.documentId), before)
      fail = false
      await reopened.flush()
      assert.notDeepEqual(reopened.persistedHeads.get(handle.documentId), before)
      await reopened.shutdown()
      const final = new DurableRepo({ storage: new NodeFSStorageAdapter(directory) })
      try { assert.equal((await final.find(url)).doc().value, 'after-reopen') }
      finally { await final.shutdown() }
    } finally { fail = false; await reopened.shutdown() }
  })
})

it('loads overlapping snapshots and concurrent incremental tails without dropping history', async () => {
  const A = await import('@automerge/automerge')
  const { createHash } = await import('node:crypto')
  await withStorage(async directory => {
    const storage = new NodeFSStorageAdapter(directory)
    const writer = new DurableRepo({ storage })
    const handle = writer.create({ left: 0, right: 0 })
    await writer.flush()
    const base = handle.doc()
    const left = A.change(A.clone(base), doc => { doc.left = 1 })
    const right = A.change(A.clone(base), doc => { doc.right = 2 })
    const expected = A.merge(A.clone(left), right)
    await writer.shutdown()
    const chunks = [['snapshot', A.save(base)], ['snapshot', A.save(left)], ['incremental', A.saveSince(right, A.getHeads(base))]]
    for (const [kind, bytes] of chunks) await storage.save([handle.documentId, kind, createHash('sha256').update(bytes).digest('hex')], bytes)
    const reader = new DurableRepo({ storage: new NodeFSStorageAdapter(directory) })
    try {
      const reopened = await reader.find(handle.url)
      assert.deepEqual(A.getHeads(reopened.doc()), A.getHeads(expected))
      assert.deepEqual(reopened.doc(), expected)
      await reader.flush()
    } finally { await reader.shutdown() }
  })
})

it('reopens a signed board and its signature document without rewriting either, and saves the first edit and its signature', { timeout: 60000 }, async () => {
  const { Repo } = await import('@automerge/automerge-repo')
  const { getHeads } = await import('@automerge/automerge')
  const { shardOf, signaturesDocumentUrl, storedSignatures, verifyChange } = await import('../lib/change-signatures.js')
  const { hubRuntime, testProject } = await import('../support/machines.js')
  const { eventually, operationOf, stateOf } = await import('../support/signed-hub.js')
  const actors = [{ id: 'writer', handle: 'writer', kind: 'human' }]
  const project = testProject({ members: 1 })
  const open = directory => hubRuntime(directory, { actors, project, attribution: { quietMs: 400, pollMs: 100 } }).init()
  const chunks = async directory => (await fs.readdir(join(directory, 'repo'), { recursive: true, withFileTypes: true }))
    .filter(entry => entry.isFile()).map(entry => join(entry.parentPath, entry.name)).sort()
  const signed = (runtime, taskId) => stateOf(runtime, operationOf(runtime, taskId)?.operationId) === 'signed'
  await withStorage(async directory => {
    let first, written
    let runtime = await open(directory)
    try {
      first = await runtime.execute({ operationId: 'signed-before-reopen', actorId: 'writer', type: 'task.create', payload: { title: 'Signed before reopen' } })
      await eventually(() => signed(runtime, first.result.taskId) && storedSignatures(runtime.workspace.signatures.doc(), first.heads[0]).length,
        'the first signature never reached the signature document')
    } finally { await runtime.close() }
    const stored = await chunks(directory)

    runtime = await open(directory)
    try {
      const status = runtime.status()
      assert.equal(status.savedLocally, true)
      assert.equal(status.signatures.savedLocally, true)
      assert.deepEqual(status.heads, first.heads)
      await eventually(() => signed(runtime, first.result.taskId), 'the reopened board lost its signer')
      assert.deepEqual(await chunks(directory), stored, 'reopening rewrote a stored document')

      const second = await runtime.execute({ operationId: 'signed-after-reopen', actorId: 'writer', type: 'task.create', payload: { title: 'Signed after reopen' } })
      assert.equal(second.savedLocally, true)
      assert.deepEqual(runtime.repo.persistedHeads.get(runtime.workspace.handle.documentId), second.heads)
      written = { taskId: second.result.taskId, hash: second.heads[0] }
      // The signature document is saved in the background, then again by close().
      await eventually(() => storedSignatures(runtime.workspace.signatures.doc(), written.hash).length, 'the signature was never written')
    } finally { await runtime.close() }

    // Both documents as an independent upstream loader reads them from disk.
    const upstream = new Repo({ storage: new NodeFSStorageAdapter(join(directory, 'repo')) })
    try {
      const board = await upstream.find(runtime.manifest.url)
      assert.deepEqual(getHeads(board.doc()), [written.hash])
      const signatures = await upstream.find(signaturesDocumentUrl(project.projectId))
      const [signature] = storedSignatures(signatures.doc(), written.hash)
      assert.ok(shardOf(written.hash) in signatures.doc())
      assert.equal(verifyChange(project.owner.publicKey, project.projectId, written.hash, signature), true)
    } finally { await upstream.shutdown() }

    runtime = await open(directory)
    try {
      assert.equal(runtime.getDoc().tasks[written.taskId].title, 'Signed after reopen')
      await eventually(() => signed(runtime, first.result.taskId) && signed(runtime, written.taskId), 'a change lost its signer after the second reopen')
    } finally { await runtime.close() }
  })
})

it('opens a stored document without announcing every patch, and computes any later diff', async () => {
  const A = await import('@automerge/automerge')
  await withStorage(async directory => {
    const writer = new DurableRepo({ storage: new NodeFSStorageAdapter(directory) })
    let url
    try {
      const handle = writer.create({ tasks: {}, order: [] })
      for (let index = 0; index < 20; index++) {
        handle.change(doc => {
          doc.tasks[`task-${index}`] = { title: `Task ${index}`, labels: ['open', 'storage'] }
          doc.order.unshift(`task-${index}`)
        })
      }
      url = handle.url
      await writer.flush()
    } finally { await writer.shutdown() }
    const reader = new DurableRepo({ storage: new NodeFSStorageAdapter(directory) })
    try {
      const events = []
      reader.findWithProgress(url).handle.on('change', event => events.push(event))
      const handle = await reader.find(url)
      // Pins Automerge 3.2.3: DocHandle's first diff was answered from the patch cache. An event here means the
      // whole document is being diffed on every open again, and lib/durable-repo.js needs another look.
      assert.deepEqual(events, [], 'the whole document was diffed on open')
      const doc = handle.doc()
      const heads = A.getHeads(doc)
      const everything = A.diff(A.load(A.save(doc)), [], heads)
      assert.ok(everything.length > 40)
      // The shortcut was for that one question; the same question asked again is computed.
      assert.deepEqual(A.diff(doc, [], heads), everything)
      handle.change(value => { value.tasks['task-5'].title = 'After reopen' })
      assert.equal(events.length, 1)
      assert.ok(events[0].patches.every(patch => patch.path.slice(0, 3).join('/') === 'tasks/task-5/title'))
      assert.deepEqual(A.diff(handle.doc(), [], heads), everything)
      await reader.flush()
    } finally { await reader.shutdown() }
  })
})

it('reopens a published snapshot and saves later edits while obsolete files cannot be removed', async () => {
  const A = await import('@automerge/automerge')
  await withStorage(async directory => {
    const storageWithBlockedRemoval = () => {
      const storage = new NodeFSStorageAdapter(directory)
      storage.remove = async () => { throw Object.assign(new Error('injected removal failure'), { code: 'EIO' }) }
      return storage
    }
    const writer = new DurableRepo({ storage: storageWithBlockedRemoval() })
    const handle = writer.create({ count: 0 })
    const { url, documentId } = handle
    await writer.flush()
    const [original] = await storedChunks(directory, documentId)
    try {
      handle.change(doc => { doc.count++ })
      await writer.flush()
      assert.deepEqual(writer.persistedHeads.get(documentId), A.getHeads(handle.doc()))
      assert.equal((await storedChunks(directory, documentId)).length, 2)
    } finally { await writer.shutdown() }

    const reopened = new DurableRepo({ storage: storageWithBlockedRemoval() })
    let expected
    try {
      const doc = await reopened.find(url)
      await reopened.flush()
      assert.equal(doc.doc().count, 1)
      assert.deepEqual(reopened.persistedHeads.get(documentId), A.getHeads(doc.doc()))
      for (let edit = 0; edit < 2; edit++) {
        doc.change(value => { value.count++ })
        await reopened.flush()
        expected = A.getHeads(doc.doc())
        assert.deepEqual(reopened.persistedHeads.get(documentId), expected)
      }
      assert.equal((await storedChunks(directory, documentId)).length, 4)
    } finally { await reopened.shutdown() }

    const unreadableJournal = new NodeFSStorageAdapter(directory)
    const load = unreadableJournal.load.bind(unreadableJournal)
    unreadableJournal.load = async key => {
      if (key[1] === 'incremental-compaction') throw Object.assign(new Error('injected journal read failure'), { code: 'EIO' })
      return load(key)
    }
    const recoveredWithUnreadableJournal = new DurableRepo({ storage: unreadableJournal })
    try {
      const found = await recoveredWithUnreadableJournal.find(url)
      await recoveredWithUnreadableJournal.flush()
      assert.equal(found.doc().count, 3)
      assert.deepEqual(recoveredWithUnreadableJournal.persistedHeads.get(documentId), expected)
    } finally { await recoveredWithUnreadableJournal.shutdown() }

    const adapter = new NodeFSStorageAdapter(directory)
    const final = new DurableRepo({ storage: adapter })
    try {
      const doc = await final.find(url)
      await final.flush()
      assert.equal(doc.doc().count, 3)
      assert.deepEqual(final.persistedHeads.get(documentId), expected)
      const cleaned = await storedChunks(directory, documentId)
      assert.equal(cleaned.length, 3)
      assert.ok(!cleaned.includes(original))
      assert.equal(await adapter.load([documentId, 'incremental-compaction']), undefined)
    } finally { await final.shutdown() }
  })
})

it('rejects an oversized first save before publishing any history', async () => {
  await withStorage(async directory => {
    const repo = new DurableRepo({ storage: new NodeFSStorageAdapter(directory), snapshotMaxOps: 1 })
    const handle = repo.create({ left: 1, right: 2 })
    try {
      await assert.rejects(repo.flush(), { code: 'INITIAL_DOCUMENT_TOO_LARGE' })
      assert.equal(repo.persistedHeads.has(handle.documentId), false)
      assert.deepEqual(await storedChunks(directory, handle.documentId), [])
    } finally {
      await assert.rejects(repo.shutdown(), { code: 'INITIAL_DOCUMENT_TOO_LARGE' })
    }
  })
})

it('refuses to open a document with a damaged stored chunk and leaves every chunk as it was', async () => {
  const { Repo } = await import('@automerge/automerge-repo')
  await withStorage(async directory => {
    const writer = new DurableRepo({ storage: new NodeFSStorageAdapter(directory) })
    let url, documentId
    try {
      const handle = writer.create({ padding: noise(8000), tasks: {} });
      ({ url, documentId } = handle)
      await writer.flush()
      for (const name of ['one', 'two', 'three']) {
        handle.change(doc => { doc.tasks[name] = { title: `Task ${name}` } })
        await writer.flush()
      }
    } finally { await writer.shutdown() }
    assert.equal((await storedChunks(directory, documentId)).length, 4)
    // Damage the incremental chunk a loader reads first; the two after it are intact.
    const adapter = new NodeFSStorageAdapter(directory)
    const [first] = await adapter.loadRange([documentId, 'incremental'])
    const file = adapter.getFilePath(first.key)
    const intact = await fs.readFile(file)
    const damaged = Buffer.from(intact)
    damaged[damaged.length - 3] ^= 0xff
    await fs.writeFile(file, damaged)
    const before = await fileHashes(directory)

    const reader = new DurableRepo({ storage: new NodeFSStorageAdapter(directory) })
    const timeout = new AbortController()
    try {
      await assert.rejects(reader.find(url, { signal: timeout.signal }), error => {
        assert.match(error.message, new RegExp(`^Stored document ${documentId} failed validation and was not opened: .+ Its 4 stored chunks are unchanged\\.$`))
        assert.equal(error.code, 'DAMAGED_STORAGE')
        assert.ok(error.cause instanceof Error)
        return true
      })
      // The handle is not left waiting out Repo's one-minute loading timeout, which would hold the process open.
      assert.equal(reader.handles[documentId].inState(['unavailable']), true)
      // A caller's timeout that fires after the failure must not surface as an unhandled rejection, which fails
      // this test and ends a service some seconds after it reported the real error.
      timeout.abort()
      await new Promise(resolve => setImmediate(resolve))
      await reader.flush()
      assert.equal(reader.persistedHeads.has(documentId), false)
    } finally { await reader.shutdown() }
    assert.deepEqual(await fileHashes(directory), before)

    // Why this loader stops: Repo 2.5.1's own loader opens the same files without any of the three saved tasks and
    // without an error, and its next compaction would remove all four chunks, the intact ones included.
    const upstream = new Repo({ storage: new NodeFSStorageAdapter(directory) })
    try { assert.deepEqual(Object.keys((await upstream.find(url)).doc().tasks), []) } finally { await upstream.shutdown() }
    assert.deepEqual(await fileHashes(directory), before)

    await fs.writeFile(file, intact)
    const repaired = new DurableRepo({ storage: new NodeFSStorageAdapter(directory) })
    try { assert.deepEqual(Object.keys((await repaired.find(url)).doc().tasks), ['one', 'three', 'two']) } finally { await repaired.shutdown() }
  })
})

it('does not start a board whose stored chunk is damaged, leaves its stored documents as they were, and starts it once the chunk is restored', { timeout: 30000 }, async () => {
  const { WorkspaceRuntime } = await import('../lib/workspace-runtime.js')
  const actors = [{ id: 'writer', handle: 'writer', kind: 'human' }]
  await withStorage(async directory => {
    const runtime = await new WorkspaceRuntime({ directory, actors }).init()
    let documentId
    try {
      for (let index = 0; index < 12; index++) {
        await runtime.execute({ operationId: `damaged-${index}`, actorId: 'writer', type: 'task.create', payload: { title: `Task ${index}` } })
      }
      documentId = runtime.docHandle.documentId
    } finally { await runtime.close() }
    const adapter = new NodeFSStorageAdapter(join(directory, 'repo'))
    const chunks = [...await adapter.loadRange([documentId, 'snapshot']), ...await adapter.loadRange([documentId, 'incremental'])]
    const file = adapter.getFilePath(chunks.at(-1).key)
    const intact = await fs.readFile(file)
    const damaged = Buffer.from(intact)
    damaged[damaged.length - 3] ^= 0xff
    await fs.writeFile(file, damaged)
    const before = await fileHashes(join(directory, 'repo'))

    await assert.rejects(new WorkspaceRuntime({ directory }).init(), /failed validation and was not opened/)
    assert.deepEqual(await fileHashes(join(directory, 'repo')), before)

    await fs.writeFile(file, intact)
    const restored = await new WorkspaceRuntime({ directory }).init()
    try {
      assert.equal(Object.keys(restored.getDoc().tasks).length, 12)
      assert.equal(restored.status().savedLocally, true)
    } finally { await restored.close() }
  })
})

it('does not start a signed board whose signature document has a damaged chunk, and starts it once the chunk is restored', { timeout: 30000 }, async t => {
  const { openRuntime, SOFT_DUE_ACTORS } = await import('../support/soft-due-board.js')
  await withStorage(async directory => {
    const runtime = await openRuntime(directory, { signed: true }).init()
    let boardId, signaturesId
    try {
      for (let index = 0; index < 3; index++) {
        await runtime.execute({ operationId: `signed-${index}`, actorId: SOFT_DUE_ACTORS[0].id, type: 'task.create', payload: { title: `Task ${index}` } })
      }
      boardId = runtime.workspace.handle.documentId
      signaturesId = runtime.workspace.signatures.documentId
    } finally { await runtime.close() }
    const adapter = new NodeFSStorageAdapter(join(directory, 'repo'))
    const chunks = [...await adapter.loadRange([signaturesId, 'snapshot']), ...await adapter.loadRange([signaturesId, 'incremental'])]
    const file = adapter.getFilePath(chunks.at(-1).key)
    const intact = await fs.readFile(file)
    const damaged = Buffer.from(intact)
    damaged[damaged.length - 3] ^= 0xff
    await fs.writeFile(file, damaged)
    const before = await fileHashes(join(directory, 'repo'))

    // Keep the board read in flight through the turn in which the signature load fails.
    const releaseBoardRead = Promise.withResolvers()
    const loadRange = NodeFSStorageAdapter.prototype.loadRange
    t.mock.method(NodeFSStorageAdapter.prototype, 'loadRange', async function (prefix) {
      if (prefix[0] === boardId) await releaseBoardRead.promise
      return loadRange.call(this, prefix)
    })
    const find = DurableRepo.prototype.find
    t.mock.method(DurableRepo.prototype, 'find', function (id, options) {
      const opening = find.call(this, id, options)
      if (id !== `automerge:${signaturesId}`) return opening
      return opening.finally(() => { setImmediate(releaseBoardRead.resolve) })
    })

    await assert.rejects(openRuntime(directory, { signed: true }).init(), error => {
      assert.equal(error.code, 'DAMAGED_STORAGE')
      assert.match(error.message, new RegExp(`^Stored document ${signaturesId} failed validation and was not opened`))
      return true
    })
    assert.deepEqual(await fileHashes(join(directory, 'repo')), before)

    // The failed open released the directory's lease: the same directory opens once the chunk is restored.
    await fs.writeFile(file, intact)
    const restored = await openRuntime(directory, { signed: true }).init()
    try {
      assert.equal(Object.keys(restored.getDoc().tasks).length, 3)
      assert.equal(restored.status().savedLocally, true)
    } finally { await restored.close() }
  })
})

it('gives the board and its signature document one shared deadline, so a slow board decode does not use up the second\'s', { timeout: 30000 }, async () => {
  const { openRuntime, SOFT_DUE_ACTORS } = await import('../support/soft-due-board.js')
  await withStorage(async directory => {
    const runtime = await openRuntime(directory, { signed: true }).init()
    let boardId
    try {
      await runtime.execute({ operationId: 'deadline', actorId: SOFT_DUE_ACTORS[0].id, type: 'task.create', payload: { title: 'Deadline' } })
      boardId = runtime.workspace.handle.documentId
    } finally { await runtime.close() }
    // Time runs twenty times faster for the open's deadlines: 8 seconds is 400 ms, 16 seconds 800 ms. The board's
    // load blocks the thread for 600 ms, as a large board's synchronous decode does, before its disk read even starts.
    const timeout = AbortSignal.timeout
    const loadRange = NodeFSStorageAdapter.prototype.loadRange
    let blocked = false
    AbortSignal.timeout = ms => timeout.call(AbortSignal, ms / 20)
    NodeFSStorageAdapter.prototype.loadRange = function (prefix) {
      if (prefix[0] === boardId && !blocked) {
        blocked = true
        const until = performance.now() + 600
        while (performance.now() < until) { /* a synchronous decode */ }
      }
      return loadRange.call(this, prefix)
    }
    const reopened = openRuntime(directory, { signed: true })
    try {
      await reopened.init()
      assert.equal(blocked, true)
      assert.equal(Object.keys(reopened.getDoc().tasks).length, 1)
    } finally {
      AbortSignal.timeout = timeout
      NodeFSStorageAdapter.prototype.loadRange = loadRange
      await reopened.close()
    }
  })
})

describe('sync-state isolation and atomicWrite syscall hygiene', () => {
  it('saveSyncState bursts skip fsync and never stall durable flush(), while document saves still fsync before acknowledging', async () => {
    const A = await import('@automerge/automerge')
    await withStorage(async directory => {
      const syncStateFsyncs = []
      const docFsyncs = []
      const syncStateGate = Promise.withResolvers()
      const firstSyncStateEntered = Promise.withResolvers()
      let holdFirstSyncState = true

      const io = {
        ...fs,
        open: async (filePath, ...rest) => {
          const p = String(filePath)
          const isSyncState = p.includes('/sync-state/')
          if (isSyncState && holdFirstSyncState) {
            holdFirstSyncState = false
            firstSyncStateEntered.resolve()
            await syncStateGate.promise
          }
          const handle = await fs.open(filePath, ...rest)
          const origSync = handle.sync.bind(handle)
          handle.sync = async () => {
            if (isSyncState) syncStateFsyncs.push(p)
            else docFsyncs.push(p)
            return origSync()
          }
          return handle
        },
      }
      const adapter = new NodeFSStorageAdapter(directory, { io })
      const repo = new DurableRepo({ storage: adapter })
      try {
        const handle = repo.create({ title: 'durable board', count: 0 })
        await repo.flush()
        const fsyncsAfterCreate = docFsyncs.length
        assert.ok(fsyncsAfterCreate >= 1, 'initial document save must call handle.sync() before flush resolves')

        const syncState = A.initSyncState()
        // Queue a burst of 20 saveSyncState calls while the first sync-state write is blocked at I/O.
        const burst = []
        for (let peer = 0; peer < 20; peer++) {
          burst.push(repo.storageSubsystem.saveSyncState(handle.documentId, `peer-${peer}`, syncState))
        }
        await firstSyncStateEntered.promise

        // A concurrent durable document flush must complete without waiting for the blocked sync-state I/O.
        handle.change(doc => { doc.count = 1 })
        const flushPromise = repo.flush()
        const race = await Promise.race([
          flushPromise.then(() => 'flushed'),
          new Promise(resolve => setTimeout(() => resolve('stalled'), 1500)),
        ])
        assert.equal(race, 'flushed', 'durable flush() must not wait behind blocked sync-state I/O')
        assert.ok(docFsyncs.length > fsyncsAfterCreate, 'durable document flush must call handle.sync() before acknowledging')
        assert.deepEqual(repo.persistedHeads.get(handle.documentId), A.getHeads(handle.doc()))

        syncStateGate.resolve()
        await Promise.all(burst)
        await repo.syncStateQueue
        assert.deepEqual(syncStateFsyncs, [], 'sync-state writes must never call handle.sync()')
      } finally {
        syncStateGate.resolve()
        await repo.shutdown()
      }
    })
  })

  it('coalesces sync-state bursts, flushes pending coalesced state on shutdown, and drops late calls after close', async () => {
    const A = await import('@automerge/automerge')
    await withStorage(async directory => {
      const syncStateWrites = []
      const adapter = new NodeFSStorageAdapter(directory)
      const origSave = adapter.save.bind(adapter)
      adapter.save = async (storageKey, bytes, options) => {
        if (storageKey[1] === 'sync-state') syncStateWrites.push([...storageKey])
        return origSave(storageKey, bytes, options)
      }
      const repo = new DurableRepo({ storage: adapter, syncStateSaveMs: 60_000 })
      const handle = repo.create({ value: 1 })
      await repo.flush()

      const s1 = A.initSyncState()
      const s2 = { ...A.initSyncState(), sharedHeads: A.getHeads(handle.doc()) }
      handle.change(doc => { doc.value = 2 })
      const s3 = { ...A.initSyncState(), sharedHeads: A.getHeads(handle.doc()) }
      assert.notDeepEqual(A.encodeSyncState(s1), A.encodeSyncState(s3))

      // Leading write lands immediately; subsequent updates within syncStateSaveMs coalesce in memory.
      await repo.storageSubsystem.saveSyncState(handle.documentId, 'peer-coalesce', s1)
      await repo.storageSubsystem.saveSyncState(handle.documentId, 'peer-coalesce', s2)
      await repo.storageSubsystem.saveSyncState(handle.documentId, 'peer-coalesce', s3)
      await repo.syncStateQueue
      assert.equal(syncStateWrites.length, 1, 'burst within coalescing window must write only once before shutdown')

      // Shutdown flushes the latest coalesced sync state cleanly.
      await repo.shutdown()
      assert.equal(syncStateWrites.length, 2, 'shutdown must flush the coalesced sync state')
      const reloaded = await new NodeFSStorageAdapter(directory).load([handle.documentId, 'sync-state', 'peer-coalesce'])
      assert.deepEqual(reloaded, A.encodeSyncState(s3))

      // Calls after shutdown are dropped without writing to disk.
      await repo.storageSubsystem.saveSyncState(handle.documentId, 'peer-after-close', s3)
      await repo.syncStateQueue
      assert.equal(syncStateWrites.length, 2, 'sync-state calls after shutdown must be dropped')
      assert.equal(await new NodeFSStorageAdapter(directory).load([handle.documentId, 'sync-state', 'peer-after-close']), undefined)
    })
  })

  it('atomicWrite skips redundant mkdir/rm on success and cleans up temp files on failure', async () => {
    const { atomicWrite, PARDNER_TMP_MARKER } = await import('../lib/atomic-file.js')
    await withStorage(async directory => {
      const target = join(directory, 'nested', 'dir', 'file.bin')
      const calls = { mkdir: 0, rm: 0, sync: 0 }
      let failRename = false
      let failWrite = false
      const io = {
        ...fs,
        mkdir: async (...args) => { calls.mkdir++; return fs.mkdir(...args) },
        rm: async (...args) => { calls.rm++; return fs.rm(...args) },
        open: async (...args) => {
          const handle = await fs.open(...args)
          const origSync = handle.sync.bind(handle)
          const origWrite = handle.writeFile.bind(handle)
          handle.sync = async () => { calls.sync++; return origSync() }
          handle.writeFile = async data => {
            if (failWrite) throw Object.assign(new Error('write failure'), { code: 'EIO' })
            return origWrite(data)
          }
          return handle
        },
        rename: async (...args) => {
          if (failRename) throw Object.assign(new Error('rename failure'), { code: 'EIO' })
          return fs.rename(...args)
        },
      }

      // First write creates the missing directory on ENOENT, fsyncs, and skips post-rename rm.
      await atomicWrite(target, new Uint8Array([1, 2, 3]), io)
      assert.deepEqual(calls, { mkdir: 1, rm: 0, sync: 1 })
      assert.deepEqual(new Uint8Array(await fs.readFile(target)), new Uint8Array([1, 2, 3]))

      // Second write into the existing directory skips both mkdir and rm, still fsyncs.
      await atomicWrite(target, new Uint8Array([4, 5]), io)
      assert.deepEqual(calls, { mkdir: 1, rm: 0, sync: 2 })
      assert.deepEqual(new Uint8Array(await fs.readFile(target)), new Uint8Array([4, 5]))

      // sync: false skips handle.sync() while still writing atomically with mode 0o600 and skipping rm.
      await atomicWrite(target, new Uint8Array([6]), io, { sync: false })
      assert.deepEqual(calls, { mkdir: 1, rm: 0, sync: 2 })
      assert.deepEqual(new Uint8Array(await fs.readFile(target)), new Uint8Array([6]))
      assert.equal((await fs.stat(target)).mode & 0o777, 0o600)

      // Failed rename cleans up the temporary file and preserves the previous target contents.
      failRename = true
      await assert.rejects(atomicWrite(target, new Uint8Array([7]), io), { code: 'EIO' })
      failRename = false
      assert.equal(calls.rm, 1, 'failed rename must remove the temporary file')
      assert.deepEqual(new Uint8Array(await fs.readFile(target)), new Uint8Array([6]))

      // Failed writeFile also cleans up the temporary file.
      failWrite = true
      await assert.rejects(atomicWrite(target, new Uint8Array([8]), io), { code: 'EIO' })
      failWrite = false
      assert.equal(calls.rm, 2, 'failed writeFile must remove the temporary file')

      const entries = await fs.readdir(join(directory, 'nested', 'dir'))
      assert.deepEqual(entries.filter(name => name.includes(PARDNER_TMP_MARKER)), [], 'no temporary files may remain')
    })
  })
})
