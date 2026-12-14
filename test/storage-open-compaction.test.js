import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { NodeFSStorageAdapter } from '../lib/nodefs-storage-adapter.js'
import { STORAGE_LOCK_PREFIX } from '../lib/storage-lease.js'
import { withStorage, fileHashes } from '../support/storage-fixtures.js'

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
      const { openRuntime, seedSoftDueBoard, workspaceChunks } = await support()
      await withStorage(async directory => {
        const seeded = await seedSoftDueBoard(directory, { signed })
        const others = await Promise.all(seeded.documents.filter(id => id !== seeded.boardId).map(id => workspaceChunks(directory, id)))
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
          const chunks = await workspaceChunks(directory, seeded.boardId)
          assert.deepEqual(chunks.map(chunk => chunk.split(':')[0]), [`snapshot/${createHash('sha256').update(seeded.heads.join('')).digest('hex')}`])
          assert.deepEqual(A.getHeads(runtime.workspace.handle.doc()), seeded.heads)
          assert.equal(runtime.status().savedLocally, true)
          // The signature document is a lone snapshot: nothing to fold in, so it is left as it was.
          assert.deepEqual(await Promise.all(seeded.documents.filter(id => id !== seeded.boardId).map(id => workspaceChunks(directory, id))), others)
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
      const { openRuntime, seedSoftDueBoard, workspaceChunks } = await support()
      await withStorage(async directory => {
        let boardId
        if (shape === 'tiny') {
          const fresh = await openRuntime(directory).init()
          try { boardId = fresh.workspace.handle.documentId } finally { await fresh.close() }
          const [snapshot, ...rest] = await workspaceChunks(directory, boardId)
          assert.deepEqual(rest, [])
          assert.ok(Number(snapshot.split(':')[1]) < 1024, 'the fixture must be under the 1 KiB snapshot floor')
        } else {
          ({ boardId } = await seedSoftDueBoard(directory, { due: false }))
          assert.ok((await workspaceChunks(directory, boardId)).some(chunk => chunk.startsWith('incremental/')))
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
    const { openRuntime, seedSoftDueBoard, workspaceChunks } = await support()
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
      const crashed = await workspaceChunks(image, seeded.boardId)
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
        assert.deepEqual((await workspaceChunks(image, seeded.boardId)).map(chunk => chunk.split('/')[0]), ['snapshot'])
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

  it('reports a failed idle compaction in the service status apart from storageError, keeps saving, and clears it once the board compacts', { timeout: 30000 }, async t => {
    const A = await import('@automerge/automerge')
    const { default: AutomergeSyncServer } = await import('../automerge-sync-server.js')
    const { openRuntime, seedSoftDueBoard, workspaceChunks } = await support()
    await withStorage(async directory => {
      const seeded = await seedSoftDueBoard(directory)
      const save = NodeFSStorageAdapter.prototype.save
      // The board's first two snapshot writes fail: the compaction armed at the read-only open, then the one an edit arms.
      let snapshotWrites = 0
      NodeFSStorageAdapter.prototype.save = async function (key, data) {
        if (key[0] === seeded.boardId && key[1] === 'snapshot' && snapshotWrites++ < 2) {
          throw Object.assign(new Error('injected snapshot write failure'), { code: 'EIO' })
        }
        return save.call(this, key, data)
      }
      const logged = t.mock.method(console, 'error', () => {})
      const logLines = () => logged.mock.calls.map(call => call.arguments.join(' ')).filter(line => line.includes(seeded.boardId))
      const runtime = openRuntime(directory, { compactionIdleMs: idleMs })
      const server = new AutomergeSyncServer({ store: runtime, env: {}, apiToken: 'test-token', httpPort: 0, wsPort: 0, logger: {} })
      const api = async (path, body) => (await fetch(`http://127.0.0.1:${server.httpPort}${path}`, {
        method: body === undefined ? 'GET' : 'POST', body: body === undefined ? undefined : JSON.stringify(body),
        headers: { Authorization: 'Bearer test-token', 'Content-Type': 'application/json', Connection: 'close' } })).json()
      // `pardner status` prints this route's JSON as it is.
      const status = () => api('/automerge/status')
      const until = async (check, message) => {
        const deadline = Date.now() + 10_000
        while (!(await check())) {
          assert.ok(Date.now() < deadline, message)
          await settle(20)
        }
      }
      const edit = title => api('/automerge/operations', { operationId: title, actorId: 'writer', type: 'task.create', payload: { title } })
      try {
        await server.start()
        const storageErrors = []
        runtime.repo.on('storage-error', error => storageErrors.push(error))
        await until(async () => (await status()).compaction?.failed?.length, 'the failed compaction never appeared in the service status')
        await runtime.repo.persistenceQueue
        const failed = await status()
        assert.equal(failed.compaction.failed.length, 1)
        const [first] = failed.compaction.failed
        assert.deepEqual(Object.keys(first).sort(), ['documentId', 'failedAt', 'reason'])
        assert.equal(first.documentId, seeded.boardId)
        assert.ok(!Number.isNaN(Date.parse(first.failedAt)))
        // The same message storageError would show for this error, and nothing more.
        assert.equal(first.reason, 'injected snapshot write failure')
        // Agents (lib/agent-bridge.js) and export (lib/client-service.js) gate on these two: neither is blocked.
        assert.equal(failed.storageError, null)
        assert.equal(failed.savedLocally, true)
        assert.deepEqual(storageErrors, [])
        assert.equal(logLines().length, 1, 'one service log line per failed compaction')
        assert.doesNotMatch(logLines()[0], /\n/)
        assert.deepEqual(await workspaceChunks(directory, seeded.boardId), seeded.chunks)
        assert.deepEqual(A.getHeads(runtime.workspace.handle.doc()), seeded.heads)

        // A save while the failure is reported is acknowledged only once it is on disk, as before; its compaction fails too.
        const receipt = await edit('saved-while-failed')
        assert.equal(receipt.savedLocally, true)
        assert.deepEqual(runtime.repo.persistedHeads.get(seeded.boardId), receipt.heads)
        await until(() => logLines().length === 2, 'the second failed compaction was not logged')
        await runtime.repo.persistenceQueue
        const again = await status()
        assert.deepEqual(again.compaction.failed.map(failure => failure.documentId), [seeded.boardId])
        assert.ok(Date.parse(again.compaction.failed[0].failedAt) >= Date.parse(first.failedAt))
        assert.equal(again.storageError, null)
        assert.equal(again.savedLocally, true)
        assert.deepEqual(again.heads, receipt.heads)

        // The next edit's compaction succeeds, and the report clears.
        const seen = compactions(runtime.repo)
        const last = await edit('compacts')
        assert.equal(last.savedLocally, true)
        await untilCompacted(runtime, seen, seeded.boardId)
        assert.equal(snapshotWrites, 3)
        const cleared = await status()
        assert.deepEqual(cleared.compaction, { failed: [] })
        assert.equal(cleared.storageError, null)
        assert.deepEqual((await workspaceChunks(directory, seeded.boardId)).map(chunk => chunk.split('/')[0]), ['snapshot'])
        assert.equal(logLines().length, 2)
      } finally {
        NodeFSStorageAdapter.prototype.save = save
        await server.stop()
      }
    })
  })

  it('compacts once, at the edited heads, when an edit lands in the idle window armed at open', { timeout: 30000 }, async () => {
    const A = await import('@automerge/automerge')
    const { createHash } = await import('node:crypto')
    const { openRuntime, seedSoftDueBoard, workspaceChunks } = await support()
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
        assert.deepEqual((await workspaceChunks(directory, seeded.boardId)).map(chunk => chunk.split(':')[0]),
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
