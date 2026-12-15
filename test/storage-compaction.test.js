import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import { join } from 'node:path'
import { once } from 'node:events'
import { NodeFSStorageAdapter } from '../lib/nodefs-storage-adapter.js'
import { DurableRepo, SNAPSHOT_INCREMENTAL_RATIO, SNAPSHOT_BACKSTOP_RATIO, COMPACTION_IDLE_MS } from '../lib/durable-repo.js'
import { withStorage, noise, storedChunks, holdTimers } from '../support/storage-fixtures.js'

// compactionIdleMs for a repo whose idle-compaction timers the test holds and fires (holdTimers): used by nothing else.
const HELD_IDLE_MS = 987_654

it('saves a reopened document\'s edits as small chunks, schedules idle compaction at SNAPSHOT_INCREMENTAL_RATIO, and stays readable by Repo', async t => {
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

    // Held, so the compaction armed by the save reaching the ratio cannot start before the loop reads its chunks.
    const idle = holdTimers(t, HELD_IDLE_MS)
    const reader = new DurableRepo({ storage: new NodeFSStorageAdapter(directory), compactionIdleMs: HELD_IDLE_MS })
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
      assert.equal(idle.pending, 1, 'the save that reached the ratio armed one idle compaction')
      idle.fire()
      const metric = await Promise.race([compacted, new Promise((_, reject) => setTimeout(() => reject(new Error('never compacted')), 30_000).unref())])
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

  it('arms idle compaction on the save that reaches SNAPSHOT_INCREMENTAL_RATIO, and compacts with no further edit', async t => {
    const A = await import('@automerge/automerge')
    const { createHash } = await import('node:crypto')
    await withStorage(async directory => {
      const idle = holdTimers(t, HELD_IDLE_MS)
      const repo = new DurableRepo({ storage: new NodeFSStorageAdapter(directory), compactionIdleMs: HELD_IDLE_MS })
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
        assert.equal(idle.fire(), 1)
        await repo.persistenceQueue
        assert.deepEqual(compacted.map(metric => metric.savedHeads), [heads], 'the store was never compacted')
        const sha256 = bytes => createHash('sha256').update(bytes).digest('hex')
        assert.deepEqual((await storedChunks(directory, documentId)).map(chunk => chunk.split(':')[0]), [`snapshot/${sha256(heads.join(''))}`])
      } finally {
        await repo.shutdown()
      }
    })
  })

  it('acknowledges a soft-due save without writing a snapshot, then compacts after idle', async t => {
    await withStorage(async directory => {
      const { url, documentId } = await seedSoftDueStore(directory)
      const idle = holdTimers(t, HELD_IDLE_MS)
      const repo = new DurableRepo({ storage: new NodeFSStorageAdapter(directory), compactionIdleMs: HELD_IDLE_MS })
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
        const compacted = once(repo, 'doc-metrics', { signal: AbortSignal.timeout(30_000) })
        assert.equal(idle.fire(), 1, 'the soft-due save armed one idle compaction')
        assert.equal((await compacted)[0].type, 'doc-compacted')
        await repo.persistenceQueue
        const afterIdle = await storedChunks(directory, documentId)
        assert.equal(afterIdle.length, 1)
        assert.match(afterIdle[0], /^snapshot\//)
      } finally {
        await repo.shutdown()
      }
    })
  })

  it('saves soft-due edits as loose chunks without packing, and leaves them to idle compaction', async t => {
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

      const idle = holdTimers(t, HELD_IDLE_MS)
      const compacting = new DurableRepo({ storage: new NodeFSStorageAdapter(directory), compactionIdleMs: HELD_IDLE_MS })
      try {
        const handle = await compacting.find(url)
        await compacting.flush()
        handle.change(doc => { doc.edits.push('arm idle after loose chunks') })
        await compacting.flush()
        const compactedMetric = new Promise((resolve, reject) => {
          const timer = setTimeout(() => reject(new Error('timed out waiting for idle compaction')), 30_000)
          const onMetric = metric => {
            if (metric.type !== 'doc-compacted') return
            clearTimeout(timer)
            compacting.off('doc-metrics', onMetric)
            resolve()
          }
          compacting.on('doc-metrics', onMetric)
        })
        assert.equal(idle.fire(), 1, 'the save armed one idle compaction')
        await compactedMetric
        await compacting.persistenceQueue
        const compacted = await storedChunks(directory, documentId)
        assert.equal(compacted.length, 1)
        assert.match(compacted[0], /^snapshot\//)
      } finally {
        await compacting.shutdown()
      }
    })
  })

  it('lists a document whose idle compaction failed until a later compaction of it succeeds, not when another document compacts', async t => {
    await withStorage(async directory => {
      const idle = holdTimers(t, HELD_IDLE_MS)
      const storage = new NodeFSStorageAdapter(directory)
      const save = storage.save.bind(storage)
      let failing = null
      storage.save = async (key, data) => {
        if (key[0] === failing && key[1] === 'snapshot') throw Object.assign(new Error('injected snapshot write failure'), { code: 'EIO' })
        return save(key, data)
      }
      const repo = new DurableRepo({ storage, compactionIdleMs: HELD_IDLE_MS })
      const layout = async documentId => (await storedChunks(directory, documentId)).map(chunk => chunk.split('/')[0])
      try {
        /** A new document, edited until a save arms its idle compaction. */
        const softDue = async () => {
          const handle = repo.create({ padding: noise(48000), edits: [] })
          await repo.flush()
          for (let edits = 1; !repo.idleCompactionTimers.has(handle.documentId); edits++) {
            assert.ok(edits < 20, 'the document never became soft-due')
            handle.change(doc => { doc.edits.push(noise(3000, edits)) })
            await repo.flush()
          }
          return handle
        }
        const failed = await softDue(), other = await softDue()
        failing = failed.documentId
        const errors = []
        repo.on('storage-compaction-error', event => errors.push(event))
        // The timers fire in the order they were armed: the failing compaction runs first, then the other succeeds.
        assert.equal(idle.fire(), 2)
        await repo.persistenceQueue
        assert.deepEqual(errors.map(event => event.documentId), [failed.documentId])
        assert.deepEqual(await layout(other.documentId), ['snapshot'], 'the other document compacted')
        const [failure] = repo.compactionFailures()
        assert.deepEqual(repo.compactionFailures(), [{ documentId: failed.documentId, failedAt: failure.failedAt, reason: 'injected snapshot write failure' }])
        assert.ok(!Number.isNaN(Date.parse(failure.failedAt)))
        assert.equal(repo.storageError, null)
        assert.ok((await layout(failed.documentId)).includes('incremental'), 'the failed compaction kept every saved chunk')

        failing = null
        failed.change(doc => { doc.edits.push('re-arm after the failure') })
        await repo.flush()
        assert.equal(idle.fire(), 1)
        await repo.persistenceQueue
        assert.deepEqual(repo.compactionFailures(), [])
        assert.deepEqual(await layout(failed.documentId), ['snapshot'])
      } finally {
        await repo.shutdown()
      }
    })
  })

  it('postpones idle compaction when another save arrives during the idle window', async t => {
    await withStorage(async directory => {
      const { url, documentId } = await seedSoftDueStore(directory)
      const idle = holdTimers(t, HELD_IDLE_MS)
      const repo = new DurableRepo({ storage: new NodeFSStorageAdapter(directory), compactionIdleMs: HELD_IDLE_MS })
      try {
        const handle = await repo.find(url)
        await repo.flush()
        let compactions = 0
        repo.on('doc-metrics', metric => {
          if (metric.type === 'doc-compacted') compactions++
        })
        handle.change(doc => { doc.edits.push('arm idle') })
        await repo.flush()
        assert.deepEqual([idle.started, idle.pending], [1, 1], 'the save armed idle compaction')
        handle.change(doc => { doc.edits.push('postpone idle') })
        await repo.flush()
        // The later save cleared the armed timer and started a new one: a full idle interval from that save.
        assert.deepEqual([idle.started, idle.pending], [2, 1], 'the later save must restart the idle window, not add a second timer')
        assert.equal(compactions, 0, 'compaction must not run during the postponed window')
        assert.ok((await storedChunks(directory, documentId)).length > 1)
        idle.fire()
        await repo.persistenceQueue
        assert.equal(compactions, 1, 'compaction must run after the reset idle window')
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

  it('lets a later flush wait behind a slow idle compaction snapshot save', async t => {
    await withStorage(async directory => {
      const { url, documentId } = await seedSoftDueStore(directory)
      const idle = holdTimers(t, HELD_IDLE_MS)
      let releaseSnapshot
      const snapshotGate = new Promise(resolve => { releaseSnapshot = resolve })
      const snapshotReached = Promise.withResolvers()
      let snapshotSaves = 0
      const storage = new NodeFSStorageAdapter(directory)
      const save = storage.save.bind(storage)
      storage.save = async (key, data) => {
        if (key[1] === 'snapshot') {
          snapshotSaves += 1
          snapshotReached.resolve()
          await snapshotGate
        }
        return save(key, data)
      }
      const repo = new DurableRepo({ storage, compactionIdleMs: HELD_IDLE_MS })
      try {
        const handle = await repo.find(url)
        await repo.flush()
        assert.equal(snapshotSaves, 0, 'reopen must not write a snapshot')
        handle.change(doc => { doc.edits.push('arm slow idle') })
        await repo.flush()
        const compacted = once(repo, 'doc-metrics', { signal: AbortSignal.timeout(30_000) })
        assert.equal(idle.fire(), 1, 'the save armed one idle compaction')
        assert.equal((await compacted)[0].type, 'doc-compacted')
        // doc-compacted is emitted before adapter.save; wait until the wrap holds it.
        await snapshotReached.promise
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

  it('re-arms idle compaction while a fired compact is queued, drops the pending timer on shutdown, and reopens', async t => {
    const A = await import('@automerge/automerge')
    await withStorage(async directory => {
      const seeded = await seedSoftDueStore(directory)
      const idle = holdTimers(t, HELD_IDLE_MS)
      let holdNextIncremental = false
      let releaseIncremental
      const incrementalGate = new Promise(resolve => { releaseIncremental = resolve })
      const incrementalReached = Promise.withResolvers()
      let releaseSnapshot
      const snapshotGate = new Promise(resolve => { releaseSnapshot = resolve })
      const snapshotReached = Promise.withResolvers()
      let snapshotSaves = 0
      let compactAfterShutdown = 0
      const storage = new NodeFSStorageAdapter(directory)
      const save = storage.save.bind(storage)
      storage.save = async (key, data) => {
        if (key[1] === 'incremental' && holdNextIncremental) {
          holdNextIncremental = false
          incrementalReached.resolve()
          await incrementalGate
        }
        if (key[1] === 'snapshot') {
          snapshotSaves += 1
          snapshotReached.resolve()
          await snapshotGate
        }
        return save(key, data)
      }
      const repo = new DurableRepo({ storage, compactionIdleMs: HELD_IDLE_MS })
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
      await incrementalReached.promise
      // The first idle timer fires and enqueues compactDocument behind the held flush.
      assert.equal(idle.fire(), 1, 'the first save armed one idle compaction')
      assert.equal(repo.idleCompactionTimers.has(seeded.documentId), false, 'fired timer clears before compact runs')
      // Completing the held flush re-arms while the fired compact is still queued behind it.
      const dropped = once(repo.storageSubsystem, 'doc-compaction-dropped', { signal: AbortSignal.timeout(30_000) })
      releaseIncremental()
      await secondFlush
      assert.equal(repo.idleCompactionTimers.has(seeded.documentId), true, 'soft-due flush must re-arm while compact remains queued')
      assert.equal(idle.pending, 1)
      // Hold the compact's snapshot so shutdown observes a pending timer with a fired job still draining.
      await snapshotReached.promise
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
      assert.equal(idle.pending, 0, 'shutdown must clear the re-armed timer')
      await repo.persistenceQueue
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

  it('drops a pending idle compaction on shutdown and reopens the soft-due store', async t => {
    const A = await import('@automerge/automerge')
    await withStorage(async directory => {
      const seeded = await seedSoftDueStore(directory)
      const idle = holdTimers(t, HELD_IDLE_MS)
      const repo = new DurableRepo({ storage: new NodeFSStorageAdapter(directory), compactionIdleMs: HELD_IDLE_MS })
      const handle = await repo.find(seeded.url)
      await repo.flush()
      handle.change(doc => { doc.edits.push('arm pending idle') })
      await repo.flush()
      const before = await storedChunks(directory, seeded.documentId)
      assert.ok(before.length > 1)
      const heads = A.getHeads(handle.doc())
      assert.equal(idle.pending, 1, 'the save armed idle compaction')
      const dropped = once(repo.storageSubsystem, 'doc-compaction-dropped', { signal: AbortSignal.timeout(30_000) })
      await repo.shutdown()
      const [event] = await dropped
      assert.equal(event.documentId, seeded.documentId)
      assert.equal(event.reason, 'shutdown')
      assert.equal(idle.pending, 0, 'shutdown must clear the pending timer')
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

  it('compacts only saved heads: an edit unsaved when the idle timer fires waits for its own save to arm again', async t => {
    const A = await import('@automerge/automerge')
    const { createHash } = await import('node:crypto')
    await withStorage(async directory => {
      const seeded = await seedSoftDueStore(directory)
      const idle = holdTimers(t, HELD_IDLE_MS)
      const repo = new DurableRepo({ storage: new NodeFSStorageAdapter(directory), compactionIdleMs: HELD_IDLE_MS })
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
        assert.equal(idle.fire(), 1)
        await repo.persistenceQueue
        assert.equal(repo.idleCompactionTimers.has(seeded.documentId), false, 'the idle timer fired')
        assert.deepEqual(compacted, [], 'the idle compaction wrote heads that no save had written')
        assert.deepEqual(await storedChunks(directory, seeded.documentId), before)
        storage.saveDoc = saveDoc
        // The edit's own save writes it and arms the compaction again, which then snapshots the saved heads.
        await repo.flush()
        assert.equal(repo.idleCompactionTimers.has(seeded.documentId), true, 'the save did not arm again')
        assert.equal(idle.fire(), 1)
        await repo.persistenceQueue
        assert.deepEqual(compacted.map(metric => metric.savedHeads), [unsaved], 'the saved edit was never compacted')
        const name = createHash('sha256').update(unsaved.join('')).digest('hex')
        assert.deepEqual((await storedChunks(directory, seeded.documentId)).map(chunk => chunk.split(':')[0]), [`snapshot/${name}`])
      } finally {
        storage.saveDoc = saveDoc
        await repo.shutdown()
      }
    })
  })

  it('writes nothing for an idle compaction still queued when shutdown begins, and reopens the store soft-due', async t => {
    const A = await import('@automerge/automerge')
    await withStorage(async directory => {
      const seeded = await seedSoftDueStore(directory)
      const idle = holdTimers(t, HELD_IDLE_MS)
      const repo = new DurableRepo({ storage: new NodeFSStorageAdapter(directory), compactionIdleMs: HELD_IDLE_MS })
      const handle = await repo.find(seeded.url)
      await repo.flush()
      handle.change(doc => { doc.edits.push('arm idle before shutdown') })
      await repo.flush()
      const before = await storedChunks(directory, seeded.documentId)
      const heads = A.getHeads(handle.doc())
      const compacted = []
      repo.on('doc-metrics', metric => { if (metric.type === 'doc-compacted') compacted.push(metric) })
      // Hold the persistence queue, so the fired timer's compaction is still queued when shutdown begins.
      const holding = Promise.withResolvers()
      const gate = Promise.withResolvers()
      const held = repo.enqueue(() => { holding.resolve(); return gate.promise })
      await holding.promise
      const release = gate.resolve
      assert.equal(idle.fire(), 1)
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

  it('recovers through the journal when idle compaction is interrupted during cleanup', async t => {
    const A = await import('@automerge/automerge')
    await withStorage(async directory => {
      const seeded = await seedSoftDueStore(directory)
      const idle = holdTimers(t, HELD_IDLE_MS)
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
      const repo = new DurableRepo({ storage, compactionIdleMs: HELD_IDLE_MS })
      let expectedHeads
      let expectedCount
      try {
        const found = await repo.find(seeded.url)
        await repo.flush()
        found.change(doc => { doc.edits.push('arm idle crash') })
        const cleanupFailed = once(repo, 'storage-cleanup-error', { signal: AbortSignal.timeout(30_000) })
        await repo.flush()
        expectedHeads = A.getHeads(found.doc())
        expectedCount = found.doc().edits.length
        // Wait specifically for idle compaction; the arming flush already emitted doc-saved.
        const compacted = new Promise((resolve, reject) => {
          const timer = setTimeout(() => reject(new Error('timed out waiting for idle compaction')), 30_000)
          const onMetric = metric => {
            if (metric.type !== 'doc-compacted') return
            clearTimeout(timer)
            repo.off('doc-metrics', onMetric)
            resolve(metric)
          }
          repo.on('doc-metrics', onMetric)
        })
        assert.equal(idle.fire(), 1)
        await compacted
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
