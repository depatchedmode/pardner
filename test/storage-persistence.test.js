import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import { join } from 'node:path'
import { fork } from 'node:child_process'
import { once } from 'node:events'
import { NodeFSStorageAdapter } from '../lib/nodefs-storage-adapter.js'
import { DurableRepo } from '../lib/durable-repo.js'
import { changeSigned, signedAs } from '../lib/signed-board.js'
import { withStorage, noise, storedChunks, fileHashes } from '../support/storage-fixtures.js'
import '../support/no-bundles.js'
import { machineKey } from '../support/test-key.js'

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
      const repo = new DurableRepo({ key: machineKey, storage, saveDebounceRate: 0 })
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
        const reopened = new DurableRepo({ key: machineKey, storage: new NodeFSStorageAdapter(directory) })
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

it('reopening preserves the board across kills during and immediately after open', { timeout: 20000 }, async () => {
  const { hubRuntime, projectFor } = await import('../support/machines.js')
  const { machineKeyPem } = await import('../lib/machine-key.js')
  await withStorage(async directory => {
    const runtime = await hubRuntime(directory, { actors: [{ id: 'writer', handle: 'writer', kind: 'human' }] }).init()
    let expected
    try {
      for (let index = 0; index < 20; index++) {
        const receipt = await runtime.execute({ operationId: `open-${index}`, actorId: 'writer', type: 'task.create',
          payload: { title: `Task ${index}`, description: 'Persist this description. '.repeat(80) } })
        await runtime.execute({ operationId: `comment-${index}`, actorId: 'writer', type: 'comment.add',
          payload: { taskId: receipt.result.taskId, text: 'This acknowledged comment must survive.' } })
      }
      expected = runtime.getDoc()
    } finally { await runtime.close() }
    // Activity and who signed are derived from each change after the board opens.
    const { activity, attribution: _signers, ...board } = expected
    assert.ok(activity.length >= 40, 'every operation has an Activity entry')
    for (const phase of ['during', 'after', 'derived', 'after']) {
      const child = fork(new URL('../support/open-process.js', import.meta.url), [directory, machineKeyPem(projectFor(directory).owner), phase],
        { stdio: ['ignore', 'pipe', 'pipe', 'ipc'] })
      try {
        const [message] = await once(child, 'message', { signal: AbortSignal.timeout(8000) })
        assert.notEqual(message.type, 'error', message.message)
        if (phase === 'during') assert.equal(message.type, 'opening')
        else {
          // The board is whole the moment it opens; its Activity follows once every change is derived again.
          const { activity: _partial, attribution: _pending, ...opened } = message.snapshot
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
    const writer = new DurableRepo({ key: machineKey, storage: new NodeFSStorageAdapter(directory) })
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
    const reopened = new DurableRepo({ key: machineKey, storage })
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
      const final = new DurableRepo({ key: machineKey, storage: new NodeFSStorageAdapter(directory) })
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
    const writer = new DurableRepo({ key: machineKey, storage })
    const handle = writer.create({ left: 0, right: 0 })
    await writer.flush()
    const base = handle.doc()
    const left = changeSigned(A.clone(base), machineKey, doc => { doc.left = 1 })
    const right = changeSigned(A.clone(base), machineKey, doc => { doc.right = 2 })
    const expected = A.merge(A.clone(left), right)
    await writer.shutdown()
    const chunks = [['snapshot', A.save(base)], ['snapshot', A.save(left)], ['incremental', A.saveSince(right, A.getHeads(base))]]
    for (const [kind, bytes] of chunks) await storage.save([handle.documentId, kind, createHash('sha256').update(bytes).digest('hex')], bytes)
    const reader = new DurableRepo({ key: machineKey, storage: new NodeFSStorageAdapter(directory) })
    try {
      const reopened = await reader.find(handle.url)
      assert.deepEqual(A.getHeads(reopened.doc()), A.getHeads(expected))
      assert.deepEqual(reopened.doc(), expected)
      await reader.flush()
    } finally { await reader.shutdown() }
  })
})

it('reopens a signed board without rewriting it, and saves the first edit and its signature', { timeout: 60000 }, async () => {
  const { hubRuntime, testProject } = await import('../support/machines.js')
  const { operationOf, settled, stateOf } = await import('../support/signed-hub.js')
  const actors = [{ id: 'writer', handle: 'writer', kind: 'human' }]
  const project = testProject({ members: 1 })
  const create = (runtime, title) => runtime.execute({ operationId: title.replaceAll(' ', '-'), actorId: 'writer', type: 'task.create', payload: { title } })
  await withStorage(async directory => {
    const taskIds = []
    const opened = async check => {
      const runtime = await hubRuntime(directory, { actors, project }).init()
      try {
        await settled(runtime)
        for (const taskId of taskIds) assert.equal(stateOf(runtime, operationOf(runtime, taskId)?.operationId), 'signed')
        await check(runtime)
      } finally { await runtime.close() }
    }
    let first
    await opened(async runtime => { first = await create(runtime, 'Before reopen') })
    taskIds.push(first.result.taskId)
    const stored = await fileHashes(join(directory, 'repo'))

    await opened(async runtime => {
      assert.equal(runtime.status().savedLocally, true)
      assert.deepEqual(runtime.status().heads, first.heads)
      assert.deepEqual(await fileHashes(join(directory, 'repo')), stored, 'reopening rewrote the board')
      const second = await create(runtime, 'After reopen')
      assert.equal(second.savedLocally, true)
      assert.deepEqual(runtime.repo.persistedHeads.get(runtime.workspace.handle.documentId), second.heads)
      taskIds.push(second.result.taskId)
    })
    await opened(runtime => { assert.equal(runtime.getDoc().tasks[taskIds[1]].title, 'After reopen') })
  })
})

it('opens a stored document without announcing every patch, and computes any later diff', async () => {
  const A = await import('@automerge/automerge')
  await withStorage(async directory => {
    const writer = new DurableRepo({ key: machineKey, storage: new NodeFSStorageAdapter(directory) })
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
    const reader = new DurableRepo({ key: machineKey, storage: new NodeFSStorageAdapter(directory) })
    try {
      const events = []
      reader.findWithProgress(url).handle.on('change', event => events.push(event))
      const handle = await reader.find(url)
      // DocHandle's first diff was answered from the patch cache. An event here means the
      // whole document is being diffed on every open again, and lib/durable-repo.js needs another look.
      assert.deepEqual(events, [], 'the whole document was diffed on open')
      const doc = handle.doc()
      const heads = A.getHeads(doc)
      const everything = A.diff(A.load(A.save(doc), signedAs(machineKey.publicKey)), [], heads)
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

it('holds the patches of the current document version only, and still computes a diff between earlier ones', async () => {
  const { openRuntime } = await import('../support/soft-due-board.js')
  const { generateMachineKey } = await import('../lib/machine-key.js')
  const A = await import('@automerge/automerge')
  await withStorage(async directory => {
    const runtime = await openRuntime(directory).init()
    try {
      const handle = runtime.docHandle, heads = [], other = generateMachineKey()
      const copy = () => A.load(A.save(handle.doc()), signedAs(other.publicKey))
      for (let index = 0; index < 5; index++) {
        await runtime.execute({ operationId: `past-${index}`, actorId: 'writer', type: 'task.create', payload: { title: `Task ${index}` } })
        heads.push(A.getHeads(handle.doc()))
        // And one record received from another machine.
        const changes = A.saveSince(changeSigned(copy(), other, doc => { doc.operations[`received-${index}`] = { index } }), heads.at(-1))
        handle.update(doc => A.loadIncremental(doc, changes))
        heads.push(A.getHeads(handle.doc()))
      }
      // Each record keeps the bookkeeping of the version that wrote it (Automerge 3.6.0).
      const records = Object.values(handle.doc().operations)
      assert.equal(records.length, 10)
      assert.equal(records.filter(record => record[Symbol.for('_am_meta')].mostRecentPatch?.patches.length).length, 1, 'only the newest record points at patches')
      for (let index = 1; index < heads.length; index++) {
        const between = A.diff(handle.doc(), heads[index - 1], heads[index])
        assert.ok(between.length > 0)
        assert.deepEqual(between, A.diff(copy(), heads[index - 1], heads[index]))
      }
    } finally { await runtime.close() }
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
    const writer = new DurableRepo({ key: machineKey, storage: storageWithBlockedRemoval() })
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

    const reopened = new DurableRepo({ key: machineKey, storage: storageWithBlockedRemoval() })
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
    const recoveredWithUnreadableJournal = new DurableRepo({ key: machineKey, storage: unreadableJournal })
    try {
      const found = await recoveredWithUnreadableJournal.find(url)
      await recoveredWithUnreadableJournal.flush()
      assert.equal(found.doc().count, 3)
      assert.deepEqual(recoveredWithUnreadableJournal.persistedHeads.get(documentId), expected)
    } finally { await recoveredWithUnreadableJournal.shutdown() }

    const adapter = new NodeFSStorageAdapter(directory)
    const final = new DurableRepo({ key: machineKey, storage: adapter })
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
    const repo = new DurableRepo({ key: machineKey, storage: new NodeFSStorageAdapter(directory), snapshotMaxOps: 1 })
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
  await withStorage(async directory => {
    const writer = new DurableRepo({ key: machineKey, storage: new NodeFSStorageAdapter(directory) })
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

    const reader = new DurableRepo({ key: machineKey, storage: new NodeFSStorageAdapter(directory) })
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

    await fs.writeFile(file, intact)
    const repaired = new DurableRepo({ key: machineKey, storage: new NodeFSStorageAdapter(directory) })
    try { assert.deepEqual(Object.keys((await repaired.find(url)).doc().tasks), ['one', 'three', 'two']) } finally { await repaired.shutdown() }
  })
})

it('does not start a board whose stored chunk is damaged, leaves its stored documents as they were, and starts it once the chunk is restored', { timeout: 30000 }, async () => {
  const { hubRuntime } = await import('../support/machines.js')
  const actors = [{ id: 'writer', handle: 'writer', kind: 'human' }]
  await withStorage(async directory => {
    const runtime = await hubRuntime(directory, { actors }).init()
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

    await assert.rejects(hubRuntime(directory).init(), /failed validation and was not opened/)
    assert.deepEqual(await fileHashes(join(directory, 'repo')), before)

    await fs.writeFile(file, intact)
    const restored = await hubRuntime(directory).init()
    try {
      assert.equal(Object.keys(restored.getDoc().tasks).length, 12)
      assert.equal(restored.status().savedLocally, true)
    } finally { await restored.close() }
  })
})
