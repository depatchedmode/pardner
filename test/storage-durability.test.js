import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fork } from 'node:child_process'
import { once } from 'node:events'
import { NodeFSStorageAdapter } from '../lib/nodefs-storage-adapter.js'
import { DurableRepo, SNAPSHOT_INCREMENTAL_RATIO, SNAPSHOT_BACKSTOP_RATIO, COMPACTION_IDLE_MS } from '../lib/durable-repo.js'
import { STORAGE_LOCK_PREFIX } from '../lib/storage-lease.js'

// Automerge names snapshot chunks by a SHA-256 hex hash.
const key = ['abcdef', 'snapshot', 'a1'.repeat(32)]

async function withStorage(run) {
  const directory = await fs.mkdtemp(join(tmpdir(), 'pardner-storage-'))
  try {
    await run(directory)
  } finally {
    await fs.rm(directory, { recursive: true, force: true })
  }
}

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

// Text that does not compress, so chunk sizes follow what was written.
function noise(length, seed = 209) {
  let text = ''
  while (text.length < length) {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
    text += seed.toString(16)
  }
  return text.slice(0, length)
}

/** The chunks on disk for one document, read by a new adapter: `type/hash:bytes`. */
async function storedChunks(directory, documentId) {
  const adapter = new NodeFSStorageAdapter(directory)
  const chunks = []
  for (const type of ['snapshot', 'incremental']) {
    for (const { key, data } of await adapter.loadRange([documentId, type])) chunks.push(`${type}/${key[2]}:${data.length}`)
  }
  return chunks
}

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

it('saves a reopened document\'s edits as small chunks, schedules idle compaction at SNAPSHOT_INCREMENTAL_RATIO, and stays readable by Repo', async () => {
  const A = await import('@automerge/automerge')
  const { createHash } = await import('node:crypto')
  const { Repo } = await import('@automerge/automerge-repo')
  await withStorage(async directory => {
    const sha256 = bytes => createHash('sha256').update(bytes).digest('hex')
    const writer = new DurableRepo({ storage: new NodeFSStorageAdapter(directory) })
    let url, documentId
    try {
      // A document made in this process is saved by Repo itself: this is the layout the reopened one must keep.
      // Padding sized so several ~3 KiB edits are required before incremental bytes hit
      // SNAPSHOT_INCREMENTAL_RATIO of the snapshot — same reopen/incremental/compact shape.
      const handle = writer.create({ padding: noise(48000), edits: [] });
      ({ url, documentId } = handle)
      await writer.flush()
      const [snapshot] = await storedChunks(directory, documentId)
      assert.equal(snapshot.split(':')[0], `snapshot/${sha256(A.getHeads(handle.doc()).join(''))}`)
      handle.change(doc => { doc.edits.push('before reopen') })
      await writer.flush()
      const [incremental] = await new NodeFSStorageAdapter(directory).loadRange([documentId, 'incremental'])
      assert.equal(incremental.key[2], sha256(incremental.data))
    } finally { await writer.shutdown() }
    const saved = await storedChunks(directory, documentId)
    assert.equal(saved.length, 2)
    const snapshotBytes = Number(saved[0].split(':')[1])
    assert.ok(snapshotBytes >= 1024, 'the fixture must be large enough not to compact on every save')

    // Long enough that the compaction armed by the save reaching the ratio cannot start before the loop reads its chunks.
    const idleMs = 300
    const reader = new DurableRepo({ storage: new NodeFSStorageAdapter(directory), compactionIdleMs: idleMs })
    let expected
    try {
      const handle = await reader.find(url)
      await reader.flush()
      assert.deepEqual(await storedChunks(directory, documentId), saved, 'a read-only reopen rewrote the document')

      handle.change(doc => { doc.edits.push('first after reopen') })
      await reader.flush()
      const afterFirst = await storedChunks(directory, documentId)
      assert.equal(afterFirst.length, 3)
      assert.deepEqual(afterFirst.filter(chunk => saved.includes(chunk)), saved, 'the first edit rewrote a stored chunk')
      const [added] = afterFirst.filter(chunk => !saved.includes(chunk))
      const [, addedHash, addedBytes] = added.match(/^incremental\/([0-9a-f]{64}):(\d+)$/)
      assert.ok(Number(addedBytes) < 512, `the first edit after a reopen wrote ${addedBytes} bytes`)
      const written = (await new NodeFSStorageAdapter(directory).loadRange([documentId, 'incremental'])).find(chunk => chunk.key[2] === addedHash)
      assert.equal(addedHash, sha256(written.data))

      // Soft-due saves acknowledge an incremental; idle compaction rewrites the snapshot afterwards.
      const incrementalBytes = list => list.slice(1).reduce((sum, chunk) => sum + Number(chunk.split(':')[1]), 0)
      const compacted = new Promise(resolve => reader.on('doc-metrics', metric => { if (metric.type === 'doc-compacted') resolve(metric) }))
      let edits = 0, chunks = afterFirst
      while (incrementalBytes(chunks) < snapshotBytes * SNAPSHOT_INCREMENTAL_RATIO) {
        handle.change(doc => { doc.edits.push(noise(3000, ++edits)) })
        await reader.flush()
        chunks = await storedChunks(directory, documentId)
        assert.ok(chunks.length > 1, `soft-due edit ${edits} must not snapshot on the acknowledgement path`)
        assert.ok(edits < 20)
      }
      // One save before the one that reaches the ratio (the arming save no longer lags a save behind).
      assert.ok(edits > 1, 'the fixture must write incremental chunks before it is soft-due')
      // The save that reached the ratio armed the compaction; no further edit is needed.
      const metric = await Promise.race([compacted, new Promise((_, reject) => setTimeout(() => reject(new Error('never compacted')), idleMs + 5000).unref())])
      assert.deepEqual(metric.savedHeads, A.getHeads(handle.doc()))
      // doc-compacted is emitted before publish finishes; wait for the queue barrier.
      await reader.persistenceQueue
      chunks = await storedChunks(directory, documentId)
      assert.equal(chunks.length, 1)
      const heads = A.getHeads(handle.doc())
      assert.match(chunks[0], new RegExp(`^snapshot/${sha256(heads.join(''))}:`))

      handle.change(doc => { doc.edits.push('after compaction') })
      await reader.flush()
      assert.deepEqual((await storedChunks(directory, documentId)).map(chunk => chunk.split('/')[0]), ['snapshot', 'incremental'])
      expected = handle.doc()
      assert.deepEqual(reader.persistedHeads.get(documentId), A.getHeads(expected))
    } finally { await reader.shutdown() }

    const upstream = new Repo({ storage: new NodeFSStorageAdapter(directory) })
    try {
      const handle = await upstream.find(url)
      assert.deepEqual(A.getHeads(handle.doc()), A.getHeads(expected))
      assert.deepEqual(handle.doc(), expected)
    } finally { await upstream.shutdown() }
  })
})

describe('idle snapshot compaction', () => {
  const incrementalBytes = list => list.slice(1).reduce((sum, chunk) => sum + Number(chunk.split(':')[1]), 0)

  /** Grow a board past the soft-due ratio with idle compaction disabled, then shut down. */
  async function seedSoftDueStore(directory) {
    const writer = new DurableRepo({
      storage: new NodeFSStorageAdapter(directory),
      compactionIdleMs: 60_000,
    })
    const handle = writer.create({ padding: noise(48000), edits: [] })
    const { url, documentId } = handle
    await writer.flush()
    const [snapshot] = await storedChunks(directory, documentId)
    const snapshotBytes = Number(snapshot.split(':')[1])
    assert.ok(snapshotBytes >= 1024)
    let edits = 0
    let chunks = await storedChunks(directory, documentId)
    while (incrementalBytes(chunks) < snapshotBytes * SNAPSHOT_INCREMENTAL_RATIO) {
      handle.change(doc => { doc.edits.push(noise(3000, ++edits)) })
      await writer.flush()
      chunks = await storedChunks(directory, documentId)
      assert.ok(chunks.length > 1, 'soft-due growth must stay on the incremental path')
      assert.ok(edits < 30)
    }
    const heads = (await import('@automerge/automerge')).getHeads(handle.doc())
    const editCount = handle.doc().edits.length
    await writer.shutdown()
    assert.ok((await storedChunks(directory, documentId)).length > 1)
    return { url, documentId, snapshotBytes, heads, editCount }
  }

  it('arms idle compaction on the save that reaches SNAPSHOT_INCREMENTAL_RATIO, and compacts with no further edit', async () => {
    const A = await import('@automerge/automerge')
    const { createHash } = await import('node:crypto')
    await withStorage(async directory => {
      const idleMs = 300
      const repo = new DurableRepo({ storage: new NodeFSStorageAdapter(directory), compactionIdleMs: idleMs })
      try {
        const handle = repo.create({ padding: noise(48000), edits: [] })
        const { documentId } = handle
        await repo.flush()
        const [snapshot] = await storedChunks(directory, documentId)
        const snapshotBytes = Number(snapshot.split(':')[1])
        assert.ok(snapshotBytes >= 1024)
        const compacted = []
        repo.on('doc-metrics', metric => { if (metric.type === 'doc-compacted') compacted.push(metric) })
        let edits = 0, chunks = [snapshot]
        while (incrementalBytes(chunks) < snapshotBytes * SNAPSHOT_INCREMENTAL_RATIO) {
          assert.equal(repo.idleCompactionTimers.has(documentId), false, `armed below the soft-due ratio after edit ${edits}`)
          handle.change(doc => { doc.edits.push(noise(3000, ++edits)) })
          await repo.flush()
          assert.deepEqual(compacted, [], `soft-due edit ${edits} snapshotted on the acknowledgement path`)
          chunks = await storedChunks(directory, documentId)
          assert.ok(edits < 20)
        }
        assert.ok(edits > 2, 'the fixture must write incremental chunks before it is soft-due')
        assert.equal(repo.idleCompactionTimers.has(documentId), true, 'the save that reached the ratio did not arm idle compaction')
        const heads = A.getHeads(handle.doc())
        const deadline = Date.now() + idleMs + 5000
        while (!compacted.length) {
          assert.ok(Date.now() < deadline, 'the store was never compacted')
          await new Promise(resolve => setTimeout(resolve, 10))
        }
        await repo.persistenceQueue
        assert.deepEqual(compacted.map(metric => metric.savedHeads), [heads])
        const sha256 = bytes => createHash('sha256').update(bytes).digest('hex')
        assert.deepEqual((await storedChunks(directory, documentId)).map(chunk => chunk.split(':')[0]), [`snapshot/${sha256(heads.join(''))}`])
      } finally {
        await repo.shutdown()
      }
    })
  })

  it('acknowledges a soft-due save without writing a snapshot, then compacts after idle', async () => {
    await withStorage(async directory => {
      const { url, documentId } = await seedSoftDueStore(directory)
      const idleMs = 40
      const repo = new DurableRepo({ storage: new NodeFSStorageAdapter(directory), compactionIdleMs: idleMs })
      try {
        const handle = await repo.find(url)
        await repo.flush()
        const snapshotBefore = (await storedChunks(directory, documentId)).filter(chunk => chunk.startsWith('snapshot/'))
        handle.change(doc => { doc.edits.push('soft-due ack') })
        const saved = once(repo, 'doc-metrics', { signal: AbortSignal.timeout(2000) })
        await repo.flush()
        assert.equal((await saved)[0].type, 'doc-saved')
        const afterSave = await storedChunks(directory, documentId)
        assert.ok(afterSave.length > 1, 'soft-due acknowledgement must not replace the snapshot')
        assert.deepEqual(afterSave.filter(chunk => chunk.startsWith('snapshot/')), snapshotBefore)
        assert.equal((await once(repo, 'doc-metrics', { signal: AbortSignal.timeout(idleMs + 2000) }))[0].type, 'doc-compacted')
        await repo.persistenceQueue
        const afterIdle = await storedChunks(directory, documentId)
        assert.equal(afterIdle.length, 1)
        assert.match(afterIdle[0], /^snapshot\//)
      } finally {
        await repo.shutdown()
      }
    })
  })

  it('saves soft-due edits as loose chunks without packing, and leaves them to idle compaction', async () => {
    await withStorage(async directory => {
      const { url, documentId, snapshotBytes } = await seedSoftDueStore(directory)
      const adapter = new NodeFSStorageAdapter(directory)
      const incrementals = list => list.filter(chunk => chunk.startsWith('incremental/'))
      // An idle window longer than the test, so only the save path writes.
      const repo = new DurableRepo({ storage: new NodeFSStorageAdapter(directory), compactionIdleMs: 60_000 })
      try {
        const handle = await repo.find(url)
        await repo.flush()
        let chunks = await storedChunks(directory, documentId)
        // Enough loose chunks that a packing save would merge them (PACK_MIN_CHUNKS is 8).
        for (let edit = 1; incrementals(chunks).length < 12; edit++) {
          const before = chunks
          handle.change(doc => { doc.edits.push(`small soft-due edit ${edit}`) })
          await repo.flush()
          chunks = await storedChunks(directory, documentId)
          const added = chunks.filter(chunk => !before.includes(chunk))
          assert.equal(added.length, 1, `soft-due edit ${edit} must add exactly one chunk`)
          assert.match(added[0], /^incremental\//)
          assert.ok(Number(added[0].split(':')[1]) < 512, `soft-due edit ${edit} wrote ${added[0]}`)
          assert.deepEqual(before.filter(chunk => !chunks.includes(chunk)), [], `soft-due edit ${edit} removed a stored chunk`)
          assert.equal(await adapter.load([documentId, 'incremental-compaction']), undefined, 'a soft-due save must not journal a pack')
          const loose = chunks.filter(chunk => chunk.startsWith('incremental/')).reduce((sum, chunk) => sum + Number(chunk.split(':')[1]), 0)
          assert.ok(loose < snapshotBytes * SNAPSHOT_BACKSTOP_RATIO, 'the store must stay below the backstop')
          assert.ok(edit < 40)
        }
      } finally {
        await repo.shutdown()
      }

      const idleMs = 40
      const compacting = new DurableRepo({ storage: new NodeFSStorageAdapter(directory), compactionIdleMs: idleMs })
      try {
        const handle = await compacting.find(url)
        await compacting.flush()
        handle.change(doc => { doc.edits.push('arm idle after loose chunks') })
        await compacting.flush()
        await new Promise((resolve, reject) => {
          const timer = setTimeout(() => reject(new Error('timed out waiting for idle compaction')), idleMs + 2000)
          const onMetric = metric => {
            if (metric.type !== 'doc-compacted') return
            clearTimeout(timer)
            compacting.off('doc-metrics', onMetric)
            resolve()
          }
          compacting.on('doc-metrics', onMetric)
        })
        await compacting.persistenceQueue
        const compacted = await storedChunks(directory, documentId)
        assert.equal(compacted.length, 1)
        assert.match(compacted[0], /^snapshot\//)
      } finally {
        await compacting.shutdown()
      }
    })
  })

  it('postpones idle compaction when another save arrives during the idle window', async () => {
    await withStorage(async directory => {
      const { url, documentId } = await seedSoftDueStore(directory)
      const idleMs = 80
      const repo = new DurableRepo({ storage: new NodeFSStorageAdapter(directory), compactionIdleMs: idleMs })
      try {
        const handle = await repo.find(url)
        await repo.flush()
        let compactedAt = 0
        repo.on('doc-metrics', metric => {
          if (metric.type === 'doc-compacted') compactedAt = Date.now()
        })
        handle.change(doc => { doc.edits.push('arm idle') })
        await repo.flush()
        const armedAt = Date.now()
        await new Promise(resolve => setTimeout(resolve, idleMs / 2))
        handle.change(doc => { doc.edits.push('postpone idle') })
        await repo.flush()
        assert.equal(compactedAt, 0, 'compaction must not run during the postponed window')
        assert.ok((await storedChunks(directory, documentId)).length > 1)
        await new Promise(resolve => setTimeout(resolve, idleMs + 50))
        await repo.persistenceQueue
        assert.ok(compactedAt > 0, 'compaction must run after the reset idle window')
        assert.ok(compactedAt - armedAt >= idleMs, 'the postponed window must wait a full idle interval after the later save')
        assert.equal((await storedChunks(directory, documentId)).length, 1)
      } finally {
        await repo.shutdown()
      }
    })
  })

  it('compacts inline at the SNAPSHOT_BACKSTOP_RATIO save', async () => {
    await withStorage(async directory => {
      const writer = new DurableRepo({
        storage: new NodeFSStorageAdapter(directory),
        compactionIdleMs: 60_000,
      })
      try {
        const handle = writer.create({ padding: noise(12000), edits: [] })
        const { documentId } = handle
        await writer.flush()
        let snapshotBytes = Number((await storedChunks(directory, documentId))[0].split(':')[1])
        assert.ok(snapshotBytes >= 1024)
        let edits = 0, chunks = await storedChunks(directory, documentId), sawInline = false
        while (!sawInline) {
          handle.change(doc => { doc.edits.push(noise(4000, ++edits)) })
          const metrics = []
          const onMetric = metric => metrics.push(metric.type)
          writer.on('doc-metrics', onMetric)
          await writer.flush()
          writer.off('doc-metrics', onMetric)
          chunks = await storedChunks(directory, documentId)
          if (chunks.length === 1) {
            assert.ok(metrics.includes('doc-compacted'), 'backstop save must compact on the acknowledgement path')
            sawInline = true
            break
          }
          assert.ok(!metrics.includes('doc-compacted'))
          assert.ok(edits < 80)
        }
        assert.ok(edits > 2)
      } finally {
        await writer.shutdown()
      }
    })
  })

  it('lets a later flush wait behind a slow idle compaction snapshot save', async () => {
    await withStorage(async directory => {
      const { url, documentId } = await seedSoftDueStore(directory)
      const idleMs = 40
      let releaseSnapshot
      const snapshotGate = new Promise(resolve => { releaseSnapshot = resolve })
      let snapshotSaves = 0
      const storage = new NodeFSStorageAdapter(directory)
      const save = storage.save.bind(storage)
      storage.save = async (key, data) => {
        if (key[1] === 'snapshot') {
          snapshotSaves += 1
          await snapshotGate
        }
        return save(key, data)
      }
      const repo = new DurableRepo({ storage, compactionIdleMs: idleMs })
      try {
        const handle = await repo.find(url)
        await repo.flush()
        assert.equal(snapshotSaves, 0, 'reopen must not write a snapshot')
        handle.change(doc => { doc.edits.push('arm slow idle') })
        await repo.flush()
        assert.equal((await once(repo, 'doc-metrics', { signal: AbortSignal.timeout(idleMs + 2000) }))[0].type, 'doc-compacted')
        // doc-compacted is emitted before adapter.save; wait until the wrap holds it.
        const started = Date.now()
        while (snapshotSaves === 0 && Date.now() - started < 1000) {
          await new Promise(resolve => setTimeout(resolve, 5))
        }
        assert.equal(snapshotSaves, 1, 'idle compaction must reach the snapshot save')
        handle.change(doc => { doc.edits.push('queued behind compact') })
        let flushed = false
        const flushWhileCompacted = repo.flush().then(() => { flushed = true })
        await new Promise(resolve => setTimeout(resolve, 50))
        assert.equal(flushed, false, 'a flush must wait while the snapshot save is held')
        releaseSnapshot()
        await flushWhileCompacted
        await repo.persistenceQueue
        const chunks = await storedChunks(directory, documentId)
        assert.ok(chunks.some(chunk => chunk.startsWith('snapshot/')))
        assert.ok(chunks.some(chunk => chunk.startsWith('incremental/')), 'the queued edit must land after compaction')
      } finally {
        releaseSnapshot()
        await repo.shutdown()
      }
    })
  })

  it('re-arms idle compaction while a fired compact is queued, drops the pending timer on shutdown, and reopens', async () => {
    const A = await import('@automerge/automerge')
    await withStorage(async directory => {
      const seeded = await seedSoftDueStore(directory)
      const idleMs = 40
      let holdNextIncremental = false
      let releaseIncremental
      const incrementalGate = new Promise(resolve => { releaseIncremental = resolve })
      let heldIncremental = false
      let releaseSnapshot
      const snapshotGate = new Promise(resolve => { releaseSnapshot = resolve })
      let snapshotSaves = 0
      let compactAfterShutdown = 0
      const storage = new NodeFSStorageAdapter(directory)
      const save = storage.save.bind(storage)
      storage.save = async (key, data) => {
        if (key[1] === 'incremental' && holdNextIncremental) {
          holdNextIncremental = false
          heldIncremental = true
          await incrementalGate
        }
        if (key[1] === 'snapshot') {
          snapshotSaves += 1
          await snapshotGate
        }
        return save(key, data)
      }
      const repo = new DurableRepo({ storage, compactionIdleMs: idleMs })
      const handle = await repo.find(seeded.url)
      await repo.flush()
      // Arm the idle timer with a fast soft-due save (no hold yet).
      handle.change(doc => { doc.edits.push('arm first idle') })
      await repo.flush()
      assert.equal(repo.idleCompactionTimers.has(seeded.documentId), true)
      // Start a second soft-due flush and hold its incremental save so the idle timer can fire first.
      holdNextIncremental = true
      handle.change(doc => { doc.edits.push('re-arm while compact queued') })
      const secondFlush = repo.flush()
      const started = Date.now()
      while (!heldIncremental && Date.now() - started < 1000) {
        await new Promise(resolve => setTimeout(resolve, 5))
      }
      assert.equal(heldIncremental, true, 'second flush must reach its incremental save')
      // Wait for the first idle timer to fire and enqueue compactDocument behind the held flush.
      await new Promise(resolve => setTimeout(resolve, idleMs + 30))
      assert.equal(repo.idleCompactionTimers.has(seeded.documentId), false, 'fired timer clears before compact runs')
      // Completing the held flush re-arms while the fired compact is still queued behind it.
      const dropped = once(repo.storageSubsystem, 'doc-compaction-dropped', { signal: AbortSignal.timeout(2000) })
      releaseIncremental()
      await secondFlush
      assert.equal(repo.idleCompactionTimers.has(seeded.documentId), true, 'soft-due flush must re-arm while compact remains queued')
      // Hold the compact's snapshot so shutdown observes a pending timer with a fired job still draining.
      const waitCompact = Date.now()
      while (snapshotSaves === 0 && Date.now() - waitCompact < 1000) {
        await new Promise(resolve => setTimeout(resolve, 5))
      }
      assert.equal(snapshotSaves, 1, 'fired compact must still run from the queue after the re-arming flush')
      assert.equal(repo.idleCompactionTimers.has(seeded.documentId), true, 're-armed timer must remain while compact drains')
      const heads = A.getHeads(handle.doc())
      const shuttingDown = repo.shutdown()
      const [event] = await dropped
      assert.equal(event.documentId, seeded.documentId)
      assert.equal(event.reason, 'shutdown')
      releaseSnapshot()
      await shuttingDown
      repo.on('doc-metrics', metric => {
        if (metric.type === 'doc-compacted') compactAfterShutdown += 1
      })
      await new Promise(resolve => setTimeout(resolve, idleMs + 50))
      assert.equal(compactAfterShutdown, 0, 'no compaction may run after the store closes')
      assert.equal(repo.idleCompactionTimers.size, 0)

      const reader = new DurableRepo({ storage: new NodeFSStorageAdapter(directory) })
      try {
        const found = await reader.find(seeded.url)
        await reader.flush()
        assert.deepEqual(A.getHeads(found.doc()), heads)
        assert.ok(found.doc().edits.includes('re-arm while compact queued'))
      } finally {
        await reader.shutdown()
      }
    })
  })

  it('drops a pending idle compaction on shutdown and reopens the soft-due store', async () => {
    const A = await import('@automerge/automerge')
    await withStorage(async directory => {
      const seeded = await seedSoftDueStore(directory)
      const idleMs = 500
      const repo = new DurableRepo({ storage: new NodeFSStorageAdapter(directory), compactionIdleMs: idleMs })
      const handle = await repo.find(seeded.url)
      await repo.flush()
      handle.change(doc => { doc.edits.push('arm pending idle') })
      await repo.flush()
      const before = await storedChunks(directory, seeded.documentId)
      assert.ok(before.length > 1)
      const heads = A.getHeads(handle.doc())
      const dropped = once(repo.storageSubsystem, 'doc-compaction-dropped', { signal: AbortSignal.timeout(2000) })
      await repo.shutdown()
      const [event] = await dropped
      assert.equal(event.documentId, seeded.documentId)
      assert.equal(event.reason, 'shutdown')
      assert.deepEqual(await storedChunks(directory, seeded.documentId), before, 'shutdown must not run the pending compaction')

      const reader = new DurableRepo({ storage: new NodeFSStorageAdapter(directory) })
      try {
        const found = await reader.find(seeded.url)
        await reader.flush()
        assert.deepEqual(A.getHeads(found.doc()), heads)
        assert.deepEqual(await storedChunks(directory, seeded.documentId), before, 'a read-only reopen must not compact')
      } finally {
        await reader.shutdown()
      }
    })
  })

  it('compacts only saved heads: an edit unsaved when the idle timer fires waits for its own save to arm again', async () => {
    const A = await import('@automerge/automerge')
    const { createHash } = await import('node:crypto')
    await withStorage(async directory => {
      const seeded = await seedSoftDueStore(directory)
      const idleMs = 40
      const repo = new DurableRepo({ storage: new NodeFSStorageAdapter(directory), compactionIdleMs: idleMs })
      const storage = repo.storageSubsystem
      const saveDoc = storage.saveDoc
      try {
        const handle = await repo.find(seeded.url)
        await repo.flush()
        handle.change(doc => { doc.edits.push('arm idle') })
        await repo.flush()
        assert.equal(repo.idleCompactionTimers.has(seeded.documentId), true)
        const before = await storedChunks(directory, seeded.documentId)
        const compacted = []
        repo.on('doc-metrics', metric => { if (metric.type === 'doc-compacted') compacted.push(metric) })
        // Repo's own background save of the next edit does nothing, so the edit is unsaved when the timer fires.
        storage.saveDoc = () => Promise.resolve()
        handle.change(doc => { doc.edits.push('unsaved when the timer fires') })
        const unsaved = A.getHeads(handle.doc())
        await new Promise(resolve => setTimeout(resolve, idleMs * 3 + 50))
        await repo.persistenceQueue
        assert.equal(repo.idleCompactionTimers.has(seeded.documentId), false, 'the idle timer fired')
        assert.deepEqual(compacted, [], 'the idle compaction wrote heads that no save had written')
        assert.deepEqual(await storedChunks(directory, seeded.documentId), before)
        storage.saveDoc = saveDoc
        // The edit's own save writes it and arms the compaction again, which then snapshots the saved heads.
        await repo.flush()
        assert.equal(repo.idleCompactionTimers.has(seeded.documentId), true, 'the save did not arm again')
        const deadline = Date.now() + idleMs + 5000
        while (!compacted.length) {
          assert.ok(Date.now() < deadline, 'the saved edit was never compacted')
          await new Promise(resolve => setTimeout(resolve, 10))
        }
        await repo.persistenceQueue
        assert.deepEqual(compacted.map(metric => metric.savedHeads), [unsaved])
        const name = createHash('sha256').update(unsaved.join('')).digest('hex')
        assert.deepEqual((await storedChunks(directory, seeded.documentId)).map(chunk => chunk.split(':')[0]), [`snapshot/${name}`])
      } finally {
        storage.saveDoc = saveDoc
        await repo.shutdown()
      }
    })
  })

  it('writes nothing for an idle compaction still queued when shutdown begins, and reopens the store soft-due', async () => {
    const A = await import('@automerge/automerge')
    await withStorage(async directory => {
      const seeded = await seedSoftDueStore(directory)
      const idleMs = 40
      const repo = new DurableRepo({ storage: new NodeFSStorageAdapter(directory), compactionIdleMs: idleMs })
      const handle = await repo.find(seeded.url)
      await repo.flush()
      handle.change(doc => { doc.edits.push('arm idle before shutdown') })
      await repo.flush()
      const before = await storedChunks(directory, seeded.documentId)
      const heads = A.getHeads(handle.doc())
      const compacted = []
      repo.on('doc-metrics', metric => { if (metric.type === 'doc-compacted') compacted.push(metric) })
      // Hold the persistence queue, so the fired timer's compaction is still queued when shutdown begins.
      let release
      const held = repo.enqueue(() => new Promise(resolve => { release = resolve }))
      await new Promise(resolve => setTimeout(resolve, idleMs * 3 + 50))
      assert.equal(repo.idleCompactionTimers.has(seeded.documentId), false, 'the idle timer fired and queued its compaction')
      const shuttingDown = repo.shutdown()
      release()
      await held
      await shuttingDown
      assert.deepEqual(compacted, [], 'a compaction queued before shutdown wrote a snapshot while the store closed')
      assert.deepEqual(await storedChunks(directory, seeded.documentId), before)

      const reader = new DurableRepo({ storage: new NodeFSStorageAdapter(directory), compactionIdleMs: 600_000 })
      try {
        const found = await reader.find(seeded.url)
        await reader.flush()
        assert.deepEqual(A.getHeads(found.doc()), heads)
        assert.deepEqual(await storedChunks(directory, seeded.documentId), before)
        assert.equal(reader.compactWhenIdle(seeded.documentId), true, 'the reopened store is no longer soft-due')
      } finally {
        await reader.shutdown()
      }
    })
  })

  it('recovers through the journal when idle compaction is interrupted during cleanup', async () => {
    const A = await import('@automerge/automerge')
    await withStorage(async directory => {
      const seeded = await seedSoftDueStore(directory)
      const idleMs = 30
      const storage = new NodeFSStorageAdapter(directory)
      const remove = storage.remove.bind(storage)
      let removed = 0
      storage.remove = async key => {
        // Fail only while replacing a snapshot so soft-due packing cleanup is undisturbed.
        if (key[1] === 'snapshot' && removed++ === 0) {
          throw Object.assign(new Error('injected idle compaction cleanup failure'), { code: 'EIO' })
        }
        return remove(key)
      }
      const repo = new DurableRepo({ storage, compactionIdleMs: idleMs })
      let expectedHeads
      let expectedCount
      try {
        const found = await repo.find(seeded.url)
        await repo.flush()
        found.change(doc => { doc.edits.push('arm idle crash') })
        const cleanupFailed = once(repo, 'storage-cleanup-error', { signal: AbortSignal.timeout(idleMs + 2000) })
        await repo.flush()
        expectedHeads = A.getHeads(found.doc())
        expectedCount = found.doc().edits.length
        // Wait specifically for idle compaction; the arming flush already emitted doc-saved.
        await new Promise((resolve, reject) => {
          const timer = setTimeout(() => reject(new Error('timed out waiting for idle compaction')), idleMs + 2000)
          const onMetric = metric => {
            if (metric.type !== 'doc-compacted') return
            clearTimeout(timer)
            repo.off('doc-metrics', onMetric)
            resolve(metric)
          }
          repo.on('doc-metrics', onMetric)
        })
        // Cleanup failure is reported on the repo; the published snapshot and journal remain.
        const [cleanupError] = await cleanupFailed
        assert.equal(cleanupError.error.code, 'EIO')
        assert.ok(await new NodeFSStorageAdapter(directory).load([seeded.documentId, 'incremental-compaction']))
        assert.ok((await storedChunks(directory, seeded.documentId)).some(chunk => chunk.startsWith('snapshot/')))
      } finally {
        await repo.shutdown()
      }

      const recovered = new DurableRepo({ storage: new NodeFSStorageAdapter(directory) })
      try {
        const found = await recovered.find(seeded.url)
        await recovered.flush()
        assert.equal(found.doc().edits.length, expectedCount)
        assert.deepEqual(A.getHeads(found.doc()), expectedHeads)
        assert.deepEqual(recovered.persistedHeads.get(seeded.documentId), expectedHeads)
        assert.equal(await new NodeFSStorageAdapter(directory).load([seeded.documentId, 'incremental-compaction']), undefined)
      } finally {
        await recovered.shutdown()
      }
    })
  })

  it('does not snapshot a document again at the heads its snapshot already covers', async () => {
    await withStorage(async directory => {
      const writer = new DurableRepo({ storage: new NodeFSStorageAdapter(directory) })
      const handle = writer.create({ count: 0 })
      try {
        await writer.flush()
        const [snapshot, ...rest] = await storedChunks(directory, handle.documentId)
        assert.deepEqual(rest, [])
        assert.ok(Number(snapshot.split(':')[1]) < 1024)
        const file = new NodeFSStorageAdapter(directory).getFilePath([handle.documentId, 'snapshot', snapshot.split('/')[1].split(':')[0]])
        const { ino } = await fs.stat(file)
        const seen = []
        writer.on('doc-metrics', metric => { if (metric.type === 'doc-compacted') seen.push(metric) })
        await writer.enqueue(() => writer.compactDocument(handle.documentId))
        assert.deepEqual(seen, [], 'a snapshot under 1 KiB with nothing loose was written again')
        assert.equal((await fs.stat(file)).ino, ino)
        // The entry still counts that one snapshot once: the next edit of a tiny document snapshots inline.
        handle.change(doc => { doc.count++ })
        await writer.flush()
        assert.deepEqual((await storedChunks(directory, handle.documentId)).map(chunk => chunk.split('/')[0]), ['snapshot'])
      } finally { await writer.shutdown() }
    })
  })

  it('exports the idle and backstop policy constants used by the soft-due path', () => {
    assert.equal(SNAPSHOT_INCREMENTAL_RATIO, 0.25)
    assert.equal(SNAPSHOT_BACKSTOP_RATIO, 1)
    assert.equal(COMPACTION_IDLE_MS, 2000)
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

it('reopens both sides of interrupted incremental packing and preserves a pinned checkpoint', async () => {
  const A = await import('@automerge/automerge')
  const { createHash } = await import('node:crypto')
  const { Repo, generateAutomergeUrl, parseAutomergeUrl } = await import('@automerge/automerge-repo')
  await withStorage(async directory => {
    const url = generateAutomergeUrl()
    const { documentId } = parseAutomergeUrl(url)
    const adapter = new NodeFSStorageAdapter(directory)
    const digest = bytes => createHash('sha256').update(bytes).digest('hex')
    let doc = A.from({ count: 0 })
    const snapshot = A.save(doc)
    assert.ok(snapshot.length < 1024)
    await adapter.save([documentId, 'snapshot', digest(A.getHeads(doc).join(''))], snapshot)
    const append = async change => {
      const heads = A.getHeads(doc)
      doc = A.change(doc, change)
      const delta = A.saveSince(doc, heads)
      await adapter.save([documentId, 'incremental', digest(delta)], delta)
    }
    for (let index = 0; index < 8; index++) await append(value => { value.count++ })
    const acknowledged = A.getHeads(doc)
    const original = await storedChunks(directory, documentId)
    A.free(doc)

    const pin = join(directory, 'pinned')
    const checkpoint = new NodeFSStorageAdapter(pin)
    for (const kind of ['snapshot', 'incremental']) {
      for (const { key } of await adapter.loadRange([documentId, kind])) {
        const target = checkpoint.getFilePath(key)
        await fs.mkdir(join(target, '..'), { recursive: true })
        await fs.link(adapter.getFilePath(key), target)
      }
    }
    const run = async (failure, expectedHeads, expectedCount) => {
      const storage = new NodeFSStorageAdapter(directory)
      const save = storage.save.bind(storage)
      const remove = storage.remove.bind(storage)
      let removed = 0
      if (failure === 'publish') storage.save = async (key, data) => {
        if (key[1] === 'incremental') throw Object.assign(new Error('before pack publication'), { code: 'EIO' })
        return save(key, data)
      }
      if (failure === 'cleanup') storage.remove = async key => {
        if (key[1] === 'incremental' && removed++ > 0) throw Object.assign(new Error('during pack cleanup'), { code: 'EIO' })
        return remove(key)
      }
      const repo = new DurableRepo({ storage, snapshotMaxOps: 8 })
      try {
        const handle = await repo.find(url)
        await repo.flush()
        assert.equal(handle.doc().count, expectedCount)
        assert.deepEqual(repo.persistedHeads.get(documentId), expectedHeads)
        if (!failure) return
        handle.change(value => { value.count++ })
        if (failure === 'publish') {
          await assert.rejects(repo.flush(), { code: 'EIO' })
          assert.deepEqual(repo.persistedHeads.get(documentId), expectedHeads)
        } else {
          await repo.flush()
          assert.deepEqual(repo.persistedHeads.get(documentId), A.getHeads(handle.doc()))
          assert.ok(removed > 1, 'cleanup stopped after replacing at least one input')
        }
        return A.getHeads(handle.doc())
      } finally {
        await repo.shutdown().catch(error => {
          if (!failure || error.code !== 'EIO') throw error
        })
      }
    }
    await run('publish', acknowledged, 8)
    assert.deepEqual(await storedChunks(directory, documentId), original)
    const staged = await new NodeFSStorageAdapter(directory).load([documentId, 'incremental-compaction'])
    assert.ok(staged, 'publication stopped after the cleanup plan was saved')
    const recoveredHeads = await run('cleanup', acknowledged, 8)
    await run(null, recoveredHeads, 9)
    const compacted = await storedChunks(directory, documentId)
    assert.equal(compacted.length, 2, 'the original snapshot and the new pack')
    assert.equal(await adapter.load([documentId, 'incremental-compaction']), undefined)
    const stock = new Repo({ storage: new NodeFSStorageAdapter(directory) })
    const pinned = new DurableRepo({ storage: checkpoint })
    try {
      assert.deepEqual(A.getHeads((await stock.find(url)).doc()), recoveredHeads)
      assert.deepEqual(await storedChunks(pin, documentId), original)
      assert.deepEqual(A.getHeads((await pinned.find(url)).doc()), acknowledged)
    } finally {
      await stock.shutdown()
      await pinned.shutdown()
    }
  })
})

/** Every file under a directory with a hash of its bytes. */
async function fileHashes(directory) {
  const { createHash } = await import('node:crypto')
  const hashes = {}
  for (const entry of await fs.readdir(directory, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue
    const path = join(entry.parentPath, entry.name)
    hashes[path.slice(directory.length + 1)] = createHash('sha256').update(await fs.readFile(path)).digest('hex')
  }
  return hashes
}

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

describe('idle compaction of a store opened soft-due', () => {
  const idleMs = 40
  const settle = ms => new Promise(resolve => setTimeout(resolve, ms))
  const support = () => import('../support/soft-due-board.js')
  /** Every doc-compacted event the runtime's repo reports, from now on. */
  const compactions = repo => {
    const seen = []
    repo.on('doc-metrics', metric => { if (metric.type === 'doc-compacted') seen.push(metric) })
    return seen
  }
  async function untilCompacted(runtime, seen, documentId) {
    const deadline = Date.now() + 10_000
    while (!seen.some(metric => metric.documentId === documentId)) {
      assert.ok(Date.now() < deadline, 'the opened store was never compacted')
      await settle(10)
    }
    // doc-compacted is emitted before publication finishes; the queue barrier covers the rest.
    await runtime.repo.persistenceQueue
  }
  /** The first background pass, after which the runtime arms what is worth compacting. */
  const firstPass = runtime => Promise.resolve(runtime.attribution?.firstPass ?? runtime.changeLogPass)
  /** The first background pass, then two idle windows: an armed compaction has fired and drained by then. */
  async function pastIdle(runtime) {
    await firstPass(runtime)
    await settle(idleMs * 2 + 100)
    await runtime.repo.persistenceQueue
  }

  for (const signed of [false, true]) {
    it(`compacts a soft-due board opened without an edit once idle${signed ? ', after the first signature check' : ''}, and reopens it unchanged`, { timeout: 30000 }, async () => {
      const A = await import('@automerge/automerge')
      const { createHash } = await import('node:crypto')
      const { openRuntime, seedSoftDueBoard, storedChunks } = await support()
      await withStorage(async directory => {
        const seeded = await seedSoftDueBoard(directory, { signed })
        const others = await Promise.all(seeded.documents.filter(id => id !== seeded.boardId).map(id => storedChunks(directory, id)))
        const runtime = openRuntime(directory, { signed, compactionIdleMs: idleMs })
        let firstPassAt = null
        try {
          await runtime.init()
          const seen = compactions(runtime.repo)
          void firstPass(runtime).then(() => { firstPassAt = performance.now() })
          await untilCompacted(runtime, seen, seeded.boardId)
          assert.ok(firstPassAt !== null, 'compaction was armed before the first background pass settled')
          assert.deepEqual(seen.map(metric => metric.documentId), [seeded.boardId], 'only the soft-due board is compacted')
          assert.deepEqual(seen[0].savedHeads, seeded.heads)
          const chunks = await storedChunks(directory, seeded.boardId)
          assert.deepEqual(chunks.map(chunk => chunk.split(':')[0]), [`snapshot/${createHash('sha256').update(seeded.heads.join('')).digest('hex')}`])
          assert.deepEqual(A.getHeads(runtime.workspace.handle.doc()), seeded.heads)
          assert.equal(runtime.status().savedLocally, true)
          // The signature document is a lone snapshot: nothing to fold in, so it is left as it was.
          assert.deepEqual(await Promise.all(seeded.documents.filter(id => id !== seeded.boardId).map(id => storedChunks(directory, id))), others)
          assert.equal(await new NodeFSStorageAdapter(join(directory, 'repo')).load([seeded.boardId, 'incremental-compaction']), undefined)
        } finally { await runtime.close() }

        const reopened = await openRuntime(directory, { signed }).init()
        try {
          assert.deepEqual(A.getHeads(reopened.workspace.handle.doc()), seeded.heads)
          assert.equal(Object.keys(reopened.getDoc().tasks).length, seeded.tasks)
        } finally { await reopened.close() }
      })
    })
  }

  it('does not rewrite the compacted store on a second open', { timeout: 30000 }, async () => {
    const { openRuntime, seedSoftDueBoard } = await support()
    await withStorage(async directory => {
      const seeded = await seedSoftDueBoard(directory)
      const first = openRuntime(directory, { compactionIdleMs: idleMs })
      try {
        await first.init()
        await untilCompacted(first, compactions(first.repo), seeded.boardId)
      } finally { await first.close() }
      const before = await fileHashes(join(directory, 'repo'))
      const second = openRuntime(directory, { compactionIdleMs: idleMs })
      try {
        await second.init()
        const seen = compactions(second.repo)
        await pastIdle(second)
        assert.equal(second.repo.idleCompactionTimers.size, 0)
        assert.deepEqual(seen, [])
      } finally { await second.close() }
      assert.deepEqual(await fileHashes(join(directory, 'repo')), before)
    })
  })

  for (const shape of ['tiny', 'not-due']) {
    it(`leaves a ${shape === 'tiny' ? 'board stored as one snapshot under 1 KiB' : 'board below the soft-due ratio'} byte-identical when opened read-only`, { timeout: 30000 }, async () => {
      const { openRuntime, seedSoftDueBoard, storedChunks } = await support()
      await withStorage(async directory => {
        let boardId
        if (shape === 'tiny') {
          const fresh = await openRuntime(directory).init()
          try { boardId = fresh.workspace.handle.documentId } finally { await fresh.close() }
          const [snapshot, ...rest] = await storedChunks(directory, boardId)
          assert.deepEqual(rest, [])
          assert.ok(Number(snapshot.split(':')[1]) < 1024, 'the fixture must be under the 1 KiB snapshot floor')
        } else {
          ({ boardId } = await seedSoftDueBoard(directory, { due: false }))
          assert.ok((await storedChunks(directory, boardId)).some(chunk => chunk.startsWith('incremental/')))
        }
        const before = await fileHashes(join(directory, 'repo'))
        const runtime = openRuntime(directory, { compactionIdleMs: idleMs })
        try {
          await runtime.init()
          const seen = compactions(runtime.repo)
          await firstPass(runtime)
          assert.equal(runtime.repo.idleCompactionTimers.size, 0, 'nothing worth compacting was armed')
          await pastIdle(runtime)
          assert.deepEqual(seen, [])
        } finally { await runtime.close() }
        assert.deepEqual(await fileHashes(join(directory, 'repo')), before)
      })
    })
  }

  it('recovers a store whose open-time compaction stopped during cleanup', { timeout: 30000 }, async () => {
    const A = await import('@automerge/automerge')
    const { openRuntime, seedSoftDueBoard, storedChunks } = await support()
    await withStorage(async directory => {
      const seeded = await seedSoftDueBoard(directory)
      const image = await fs.mkdtemp(join(tmpdir(), 'pardner-crash-image-'))
      // The first removal of a replaced chunk stops: the journal, the new snapshot and every old chunk are on disk.
      const remove = NodeFSStorageAdapter.prototype.remove
      let reached, release
      const stopped = new Promise(resolve => { reached = resolve })
      const gate = new Promise(resolve => { release = resolve })
      NodeFSStorageAdapter.prototype.remove = async function (key) {
        if (key[0] === seeded.boardId && ['snapshot', 'incremental'].includes(key[1])) {
          NodeFSStorageAdapter.prototype.remove = remove
          reached()
          await gate
        }
        return remove.call(this, key)
      }
      const runtime = openRuntime(directory, { compactionIdleMs: idleMs })
      try {
        await runtime.init()
        await Promise.race([stopped, settle(10_000).then(() => { throw new Error('the opened store was never compacted') })])
        // The disk as a crash at this moment leaves it, without this process's storage lock.
        await fs.cp(directory, image, { recursive: true, filter: source => !source.includes(STORAGE_LOCK_PREFIX) })
      } finally {
        NodeFSStorageAdapter.prototype.remove = remove
        release()
        await runtime.close()
      }
      const crashed = await storedChunks(image, seeded.boardId)
      assert.ok(crashed.length === seeded.chunks.length + 1 && seeded.chunks.every(chunk => crashed.includes(chunk)), 'both chunk sets are on disk')
      assert.ok(await new NodeFSStorageAdapter(join(image, 'repo')).load([seeded.boardId, 'incremental-compaction']), 'the journal is on disk')

      const recovered = openRuntime(image, { compactionIdleMs: idleMs })
      try {
        await recovered.init()
        const seen = compactions(recovered.repo)
        assert.deepEqual(A.getHeads(recovered.workspace.handle.doc()), seeded.heads)
        assert.equal(Object.keys(recovered.getDoc().tasks).length, seeded.tasks)
        await pastIdle(recovered)
        assert.deepEqual(seen, [], 'the published snapshot already covers the heads')
        assert.deepEqual((await storedChunks(image, seeded.boardId)).map(chunk => chunk.split('/')[0]), ['snapshot'])
        assert.equal(await new NodeFSStorageAdapter(join(image, 'repo')).load([seeded.boardId, 'incremental-compaction']), undefined)
      } finally {
        await recovered.close()
        await fs.rm(image, { recursive: true, force: true })
      }
    })
  })

  it('does not compact at open while a compaction journal cannot be read', { timeout: 30000 }, async () => {
    const { openRuntime, seedSoftDueBoard } = await support()
    await withStorage(async directory => {
      const seeded = await seedSoftDueBoard(directory)
      const before = await fileHashes(join(directory, 'repo'))
      const load = NodeFSStorageAdapter.prototype.load
      NodeFSStorageAdapter.prototype.load = async function (key) {
        if (key[1] === 'incremental-compaction') throw Object.assign(new Error('injected journal read failure'), { code: 'EIO' })
        return load.call(this, key)
      }
      const runtime = openRuntime(directory, { compactionIdleMs: idleMs })
      try {
        await runtime.init()
        const seen = compactions(runtime.repo)
        await firstPass(runtime)
        assert.equal(runtime.repo.idleCompactionTimers.has(seeded.boardId), false, 'armed while the journal is unread')
        await pastIdle(runtime)
        assert.deepEqual(seen, [])
      } finally {
        NodeFSStorageAdapter.prototype.load = load
        await runtime.close()
      }
      assert.deepEqual(await fileHashes(join(directory, 'repo')), before)
    })
  })

  it('reports a failed idle compaction of a read-only session on its own, with no storage error, and compacts when armed again', { timeout: 30000 }, async () => {
    const A = await import('@automerge/automerge')
    const { openRuntime, seedSoftDueBoard, storedChunks } = await support()
    await withStorage(async directory => {
      const seeded = await seedSoftDueBoard(directory)
      const save = NodeFSStorageAdapter.prototype.save
      let snapshotWrites = 0
      NodeFSStorageAdapter.prototype.save = async function (key, data) {
        if (key[0] === seeded.boardId && key[1] === 'snapshot' && snapshotWrites++ === 0) {
          throw Object.assign(new Error('injected snapshot write failure'), { code: 'EIO' })
        }
        return save.call(this, key, data)
      }
      const runtime = openRuntime(directory, { compactionIdleMs: idleMs })
      try {
        await runtime.init()
        const failed = once(runtime.repo, 'storage-compaction-error', { signal: AbortSignal.timeout(10_000) })
        const storageErrors = []
        runtime.repo.on('storage-error', error => storageErrors.push(error))
        const [event] = await failed
        assert.equal(event.documentId, seeded.boardId)
        assert.equal(event.error.code, 'EIO')
        await runtime.repo.persistenceQueue
        assert.deepEqual(storageErrors, [])
        assert.equal(runtime.repo.storageError, null)
        // Agents and export read these: nothing saved is at risk, so neither is blocked.
        assert.equal(runtime.status().storageError, null)
        assert.equal(runtime.status().savedLocally, true)
        assert.deepEqual(await storedChunks(directory, seeded.boardId), seeded.chunks)
        assert.deepEqual(runtime.repo.persistedHeads.get(seeded.boardId), seeded.heads)
        assert.deepEqual(A.getHeads(runtime.workspace.handle.doc()), seeded.heads)

        const seen = compactions(runtime.repo)
        runtime.compactOpenedDocuments()
        await untilCompacted(runtime, seen, seeded.boardId)
        assert.equal(snapshotWrites, 2)
        assert.deepEqual((await storedChunks(directory, seeded.boardId)).map(chunk => chunk.split('/')[0]), ['snapshot'])
        assert.equal(runtime.status().storageError, null)
      } finally {
        NodeFSStorageAdapter.prototype.save = save
        await runtime.close()
      }
    })
  })

  it('compacts once, at the edited heads, when an edit lands in the idle window armed at open', { timeout: 30000 }, async () => {
    const A = await import('@automerge/automerge')
    const { createHash } = await import('node:crypto')
    const { openRuntime, seedSoftDueBoard, storedChunks } = await support()
    await withStorage(async directory => {
      const seeded = await seedSoftDueBoard(directory)
      const windowMs = 400
      const runtime = openRuntime(directory, { compactionIdleMs: windowMs })
      try {
        await runtime.init()
        const seen = compactions(runtime.repo)
        const persisted = []
        runtime.repo.on('document-persisted', event => { if (event.documentId === seeded.boardId) persisted.push(event.heads) })
        await firstPass(runtime)
        const armed = runtime.repo.idleCompactionTimers.get(seeded.boardId)
        assert.ok(armed !== undefined, 'the soft-due store was armed at open')
        const receipt = await runtime.execute({ operationId: 'inside-window', actorId: 'writer', type: 'task.create', payload: { title: 'Inside the idle window' } })
        assert.equal(receipt.savedLocally, true)
        assert.deepEqual(persisted, [receipt.heads])
        const rearmed = runtime.repo.idleCompactionTimers.get(seeded.boardId)
        assert.ok(rearmed !== undefined && rearmed !== armed, 'the edit re-arms the same timer')
        await untilCompacted(runtime, seen, seeded.boardId)
        await settle(windowMs + 100)
        await runtime.repo.persistenceQueue
        assert.equal(seen.length, 1)
        assert.deepEqual(seen[0].savedHeads, receipt.heads)
        assert.deepEqual(runtime.repo.persistedHeads.get(seeded.boardId), receipt.heads)
        assert.deepEqual(A.getHeads(runtime.workspace.handle.doc()), receipt.heads)
        assert.deepEqual((await storedChunks(directory, seeded.boardId)).map(chunk => chunk.split(':')[0]),
          [`snapshot/${createHash('sha256').update(receipt.heads.join('')).digest('hex')}`])
      } finally { await runtime.close() }
    })
  })

  it('settles the first change-log pass, and arms, when a local change completes the log while a background slice is pending', { timeout: 30000 }, async () => {
    const { ChangeLog } = await import('../lib/change-log.js')
    const { openRuntime, SOFT_DUE_ACTORS } = await support()
    await withStorage(async directory => {
      // More operations than one slice derives (about a hundred a task), so the open leaves the log to background slices.
      const seed = await openRuntime(directory).init()
      try {
        for (let index = 0; index < 30; index++) {
          await seed.execute({ operationId: `seed-${index}`, actorId: SOFT_DUE_ACTORS[0].id, type: 'task.create', payload: { title: `Task ${index}` } })
        }
      } finally { await seed.close() }
      // Background slices derive one change each and then hold the last one, as a slice still pending would.
      const slice = ChangeLog.prototype.slice
      ChangeLog.prototype.slice = function (options = {}) {
        if (options.ms === Infinity) return slice.call(this, options)
        return this.remaining > 1 ? slice.call(this, { ...options, ops: 0 }) : 0
      }
      const runtime = openRuntime(directory, { compactionIdleMs: idleMs })
      try {
        await runtime.init()
        const log = runtime.changeLog
        const deadline = Date.now() + 10_000
        while (log.remaining > 1) {
          assert.ok(Date.now() < deadline, 'the background slices did not reach the last change')
          await settle(5)
        }
        assert.equal(log.complete, false, 'the open derived every change inline')
        assert.ok(runtime.changeLogTimer, 'a background slice is pending')
        assert.ok(log.pendingOps <= log.opsPerSlice)
        let armed = 0
        const compact = runtime.compactOpenedDocuments.bind(runtime)
        runtime.compactOpenedDocuments = () => { armed++; return compact() }
        // This change and the held one fit in one slice, so the change derives both inline and completes the log.
        await runtime.execute({ operationId: 'inline', actorId: SOFT_DUE_ACTORS[0].id, type: 'task.create', payload: { title: 'Inline' } })
        assert.equal(log.complete, true)
        await Promise.race([runtime.changeLogPass, settle(5000).then(() => { throw new Error('the first change-log pass never settled') })])
        await settle(0)
        assert.equal(armed, 1, 'the open-time arming did not run')
      } finally {
        ChangeLog.prototype.slice = slice
        await runtime.close()
      }
    })
  })

  it('arms nothing when a soft-due board with a damaged chunk refuses to open', { timeout: 30000 }, async () => {
    const { openRuntime, seedSoftDueBoard } = await support()
    await withStorage(async directory => {
      const seeded = await seedSoftDueBoard(directory)
      const adapter = new NodeFSStorageAdapter(join(directory, 'repo'))
      const [first] = await adapter.loadRange([seeded.boardId, 'incremental'])
      const file = adapter.getFilePath(first.key)
      const damaged = Buffer.from(await fs.readFile(file))
      damaged[damaged.length - 3] ^= 0xff
      await fs.writeFile(file, damaged)
      const before = await fileHashes(join(directory, 'repo'))
      const runtime = openRuntime(directory, { compactionIdleMs: idleMs })
      await assert.rejects(runtime.init(), /failed validation and was not opened/)
      assert.equal(runtime.repo.idleCompactionTimers.size, 0)
      await settle(idleMs * 2 + 100)
      assert.deepEqual(await fileHashes(join(directory, 'repo')), before)
    })
  })
})
