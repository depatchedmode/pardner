import { createHash } from 'node:crypto'
import { Repo } from '@automerge/automerge-repo'
import { free, getActorId, getHeads, getMissingDeps, init, load, loadIncremental, save, saveSince, stats } from '@automerge/automerge'
import { sameHeads } from './heads.js'
import { guardNativeSync } from './sync-guard.js'

// Sync state only spares a peer a full exchange after a restart, so coalescing per document and peer off
// persistenceQueue avoids fsync and head-of-line stalls while flushing the latest state on shutdown.
export const SYNC_STATE_SAVE_MS = 5000
// Where Automerge keeps a document's own bookkeeping, including the patches of its most recent step.
const AUTOMERGE_STATE = Symbol.for('_am_meta')
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex')
const sizeOf = (chunks, type) => chunks.reduce((sum, chunk) => sum + (chunk.type === type ? chunk.size : 0), 0)
const largest = (chunks, type) => chunks.reduce((max, chunk) => chunk.type === type ? Math.max(max, chunk.size) : max, 0)
// Snapshot serialization can exhaust WASM32 well before the board itself fails to open. Keep it for small
// documents, with headroom above the signed 10k benchmark and below the failing 100k case. A byte guard
// also catches large individual chunks without permanently excluding a long tail of small changes.
const SNAPSHOT_MAX_OPS = 1_000_000
const SNAPSHOT_MAX_BYTES = 32 * 1024 * 1024
// Compact when incremental bytes reach this fraction of snapshot bytes. Lower values keep reopen
// faster; higher values snapshot less often and spend less time on the edit save path.
export const SNAPSHOT_INCREMENTAL_RATIO = 0.25
// Soft-due saves schedule an idle snapshot instead of blocking the acknowledgement. At this
// backstop ratio the save still snapshots inline so worst-case open matches the prior policy.
export const SNAPSHOT_BACKSTOP_RATIO = 1
// After a soft-due save, wait this long with no further saves for that document before compacting.
export const COMPACTION_IDLE_MS = 2000
const PACK_MAX_BYTES = 1024 * 1024
const PACK_MIN_CHUNKS = 8
const PACK_MAX_CHUNKS = 32
// Loose bytes have reached `ratio` of the snapshot bytes, or the snapshot is too small to be worth keeping apart.
const due = (chunks, ratio) => {
  const snapshots = sizeOf(chunks, 'snapshot')
  return snapshots < 1024 || sizeOf(chunks, 'incremental') >= snapshots * ratio
}
const withinByteBudget = chunks => largest(chunks, 'snapshot') + largest(chunks, 'incremental') <= SNAPSHOT_MAX_BYTES

function packInputs(chunks, deltaBytes) {
  const inputs = []
  const maxInputBytes = Math.floor((PACK_MAX_BYTES - deltaBytes) / PACK_MIN_CHUNKS)
  let size = deltaBytes
  for (const chunk of chunks) {
    if (chunk.type !== 'incremental' || chunk.size > maxInputBytes || size + chunk.size > PACK_MAX_BYTES) continue
    inputs.push(chunk)
    size += chunk.size
    if (inputs.length === PACK_MAX_CHUNKS) break
  }
  return inputs.length >= PACK_MIN_CHUNKS ? inputs : []
}

const compactionKey = documentId => [documentId, 'incremental-compaction']
/**
 * The one order in which a document's chunks are decoded, on reopen and when a first download (#306) verifies them:
 * snapshots first, then incrementals, each by key name. Both paths must reach exactly the same heads.
 */
export const CHUNK_TYPES = ['snapshot', 'incremental']
export const chunkOrder = (a, b) => CHUNK_TYPES.indexOf(a.type) - CHUNK_TYPES.indexOf(b.type) || (a.key[2] < b.key[2] ? -1 : a.key[2] > b.key[2] ? 1 : 0)
const chunkName = chunk => `${chunk.type}/${chunk.key[2]}`
// A snapshot is named by the heads it covers, so one at unchanged heads is the same file.
const snapshotName = heads => sha256(heads.join(''))

/** Decode canonically ordered chunks. For signatures, keep each incremental file in its own apply batch. */
export function decodeSavedChunks(chunks, { actor, staged = false } = {}) {
  const snapshots = chunks.filter(chunk => chunk.type === 'snapshot')
  if (!staged || snapshots.length !== 1) {
    // Overlapping snapshots after interrupted compaction still use Automerge's strict combined loader.
    return load(Buffer.concat(chunks.map(chunk => chunk.data)), { actor })
  }
  const snapshot = snapshots[0]
  let doc = load(snapshot.data, { actor })
  try {
    if (snapshotName(getHeads(doc)) !== snapshot.key[2]) throw new Error('Stored snapshot does not match its heads')
    const empty = init()
    let emptySnapshot
    try { emptySnapshot = save(empty) } finally { free(empty) }
    for (const { key, data, type } of chunks) {
      if (type !== 'incremental') continue
      if (sha256(data) !== key[2]) throw new Error('Stored incremental file does not match its name')
      // Starting with a snapshot lets strict load validate the whole file even if its dependencies are external.
      // loadIncremental alone can stop at a malformed frame without throwing.
      free(load(Buffer.concat([emptySnapshot, data])))
      doc = loadIncremental(doc, data)
    }
    if (getMissingDeps(doc, []).length) throw new Error('Stored document has unresolved change dependencies')
    return doc
  } catch (error) {
    if (!(error instanceof WebAssembly.RuntimeError)) free(doc)
    throw error
  }
}

// A crash can leave both the pack and some of its inputs on disk. The journal is only a cleanup hint:
// prove that each input's exact bytes are in the published pack before removing it. If publication
// never finished, or the hint is damaged, the validated Automerge chunks still suffice to reopen.
function recoverCompactionInputs(chunks, journal) {
  let plan
  try { plan = JSON.parse(Buffer.from(journal).toString()) } catch { return [] }
  if (typeof plan?.snapshot === 'string') {
    // Snapshot bytes differ from the changes they cover. Recover the writer's exact replacement
    // intent, sealed against damage, only when the immutable snapshot it published is present.
    const { snapshot, digest, inputs, checksum } = plan
    if (!Array.isArray(inputs) || sha256(JSON.stringify({ snapshot, digest, inputs })) !== checksum) return []
    const replacement = chunks.find(chunk => chunk.type === 'snapshot' && chunk.key[2] === snapshot)
    if (!replacement || sha256(replacement.data) !== digest) return []
    const covered = new Set(inputs)
    return chunks.filter(chunk => chunk !== replacement && covered.has(chunkName(chunk)))
  }
  if (!Array.isArray(plan?.inputs) || plan.inputs.length > PACK_MAX_CHUNKS) return []
  const pack = chunks.find(chunk => chunk.type === 'incremental' && chunk.key[2] === plan.pack)
  if (!pack || pack.data.length > PACK_MAX_BYTES || sha256(pack.data) !== plan.pack) return []
  const covered = new Set()
  let offset = 0
  for (const input of plan.inputs) {
    const size = input?.size
    if (!Number.isSafeInteger(size) || size <= 0 || offset + size >= pack.data.length) return []
    if (sha256(pack.data.subarray(offset, offset + size)) !== input.hash) return []
    covered.add(input.hash)
    offset += size
  }
  return chunks.filter(chunk => chunk !== pack && chunk.type === 'incremental' &&
    covered.has(chunk.key[2]) && sha256(chunk.data) === chunk.key[2])
}

/**
 * Persistence boundary for the pinned Repo 2.5.1 storage subsystem.
 * Upstream background saves are fire-and-forget and may outlive shutdown.
 * Serialize them with explicit saves, report failures, and drain before closing.
 * Stored documents are decoded here in one validated pass, and saved from here afterwards.
 */
export class DurableRepo extends Repo {
  constructor({ snapshotMaxOps = SNAPSHOT_MAX_OPS, compactionIdleMs = COMPACTION_IDLE_MS, syncStateSaveMs = SYNC_STATE_SAVE_MS, actorForLoad, stagedLoadDocumentId, syncGuard = {}, ...options }) {
    super(options)
    // Installed before any peer connects: no sync message this Repo generates may build a full document save.
    this.syncGuard = guardNativeSync(this, { ...syncGuard,
      onBlocked: event => this.emit('catch-up-blocked', event), onCleared: event => this.emit('catch-up-cleared', event) })
    this.networkSubsystem.on('peer-disconnected', ({ peerId }) => this.syncGuard.forget(peerId))
    this.persistenceQueue = Promise.resolve()
    this.syncStateQueue = Promise.resolve()
    this.persistedHeads = new Map()
    this.storageError = null
    this.closing = false
    this.compactionIdleMs = compactionIdleMs
    this.syncStateSaveMs = syncStateSaveMs
    if (!this.storageSubsystem) throw new Error('DurableRepo requires storage')
    this.ready = this.networkSubsystem.peerMetadata
    this.ready.catch(error => {
      this.storageError = error
      this.emit('storage-error', error)
    })

    const storage = this.storageSubsystem
    const adapter = options.storage
    // Track the heads and chunks on disk for reopened and newly stored documents alike.
    const stored = new Map()
    // documentId → timeout handle for a soft-due idle compaction that has not started.
    const idleCompaction = new Map()
    const clearIdleCompaction = (documentId, reason) => {
      const timer = idleCompaction.get(documentId)
      if (timer === undefined) return false
      clearTimeout(timer)
      idleCompaction.delete(documentId)
      storage.emit('doc-compaction-dropped', { documentId, reason })
      return true
    }
    this.clearIdleCompaction = clearIdleCompaction
    this.idleCompactionTimers = idleCompaction
    storage.loadDoc = async documentId => {
      const chunks = []
      for (const type of CHUNK_TYPES) {
        for (const { key, data } of await adapter.loadRange([documentId, type])) {
          if (data !== undefined) chunks.push({ key, type, data })
        }
      }
      chunks.sort(chunkOrder)
      if (!chunks.length) return null
      const journal = compactionKey(documentId)
      let plan, compaction = null
      try { plan = await adapter.load(journal) } catch (error) {
        // Leave the unreadable intent in place. This process can still save loose deltas.
        compaction = { state: 'journal-unreadable' }
        this.emit('storage-cleanup-error', { documentId, error })
      }
      const start = performance.now()
      let doc
      const actor = actorForLoad?.(documentId)
      try {
        doc = decodeSavedChunks(chunks, { actor, staged: stagedLoadDocumentId === documentId })
      } catch (error) {
        // Repo's loader would open whatever the chunks before a damaged one hold and report it as saved, and its
        // next compaction would then remove the chunks it never read. Stop instead, with every file as it was.
        //
        // Repo would also leave this handle loading until its one-minute timeout, holding the process open after
        // the error is reported. Mark it as a document this process does not have, as Repo does for one that is
        // neither stored nor offered by a peer.
        const handle = this.handles[documentId]
        handle?.request()
        handle?.unavailable()
        throw Object.assign(new Error(`Stored document ${documentId} failed validation and was not opened: ${error.message}. `
          + `Its ${chunks.length} stored chunks are unchanged.`, { cause: error }), { code: 'DAMAGED_STORAGE' })
      }
      const heads = getHeads(doc)
      if (plan !== undefined) {
        const replaced = recoverCompactionInputs(chunks, plan)
        compaction = { state: 'cleanup-pending', keys: replaced.map(chunk => chunk.key), journal }
      }
      const chunkInfo = ({ key, type, data }) => ({ key, type, size: data.length })
      stored.set(documentId, { heads, actor, chunks: chunks.map(chunkInfo), compaction })
      // DocHandle's first update asks Automerge for every patch from an empty document to these heads, only to
      // announce them in a change event nothing acts on: listeners are added once the handle is ready, and Repo's
      // synchronizer sends its first message from the ready handle either way. Answer that one question from
      // Automerge 3.2.3's patch cache with no patches, and forget the answer as it is read, so that any later
      // diff is computed. If Automerge stops reading this field, the handle diffs the whole document as before.
      const state = doc[AUTOMERGE_STATE]
      if (state && heads.length) {
        state.mostRecentPatch = { before: [], after: heads, get patches() { delete state.mostRecentPatch; return [] } }
      }
      storage.emit('document-loaded', { documentId, durationMillis: performance.now() - start, ...stats(doc) })
      return doc
    }
    this.storageAdapter = adapter
    /**
     * The saved state of a document as `{ heads, chunks, superseded, overlapRetained }`, or null: the heads on disk and
     * every chunk file to decode them. Chunks a published compaction has proved superseded are listed apart; with an
     * unreadable cleanup journal nothing is proved, so every chunk stays. Call it inside the persistence queue
     * (`enqueue`) for a cut that no save, compaction or cleanup can change while the caller protects its files.
     */
    this.savedInventory = documentId => {
      const entry = stored.get(documentId)
      if (!entry) return null
      const superseded = new Set(entry.compaction?.state === 'cleanup-pending' ? entry.compaction.keys.map(key => key.join('/')) : [])
      const chunks = entry.chunks.filter(chunk => !superseded.has(chunk.key.join('/'))).map(chunk => ({ ...chunk, key: [...chunk.key] }))
      return { heads: [...entry.heads], chunks: chunks.sort(chunkOrder), superseded: superseded.size,
        overlapRetained: entry.compaction?.state === 'journal-unreadable' }
    }
    this.hasLoadActor = handle => stored.get(handle.documentId)?.actor === getActorId(handle.doc())
    const cleanUp = async (documentId, entry) => {
      const { keys, journal } = entry.compaction
      try {
        if (keys.length) {
          await adapter.remove(keys[0])
          if (keys.length > 1) {
            const results = await Promise.allSettled(keys.slice(1).map(key => adapter.remove(key)))
            const failed = results.find(result => result.status === 'rejected')
            if (failed) throw failed.reason
          }
        }
        await adapter.remove(journal)
        const removed = new Set(keys)
        entry.chunks = entry.chunks.filter(chunk => !removed.has(chunk.key))
        entry.compaction = null
      } catch (error) {
        this.emit('storage-cleanup-error', { documentId, error })
      }
    }
    const publish = async (documentId, entry, heads, chunk, bytes, replaced = [], plan) => {
      const journal = replaced.length ? compactionKey(documentId) : null
      if (journal) await adapter.save(journal, Buffer.from(JSON.stringify(plan)))
      if (bytes.length) {
        await adapter.save(chunk.key, bytes)
        // A chunk saved again under its own name replaces its entry, so its bytes are never counted twice.
        entry.chunks = [...entry.chunks.filter(stored => stored.type !== chunk.type || stored.key[2] !== chunk.key[2]),
          { ...chunk, size: bytes.length }]
      }
      entry.heads = heads
      if (journal) {
        entry.compaction = { state: 'cleanup-pending', keys: replaced.map(input => input.key), journal }
        await cleanUp(documentId, entry)
      }
    }
    const publishSnapshot = async (documentId, entry, doc, heads, start) => {
      const binary = save(doc)
      const key = [documentId, 'snapshot', snapshotName(heads)]
      storage.emit('doc-compacted', { documentId, durationMillis: performance.now() - start, savedHeads: heads })
      const replaced = entry.chunks.filter(chunk => chunk.type !== 'snapshot' || chunk.key[2] !== key[2])
      const plan = { snapshot: key[2], digest: sha256(binary), inputs: replaced.map(chunkName) }
      await publish(documentId, entry, heads, { key, type: 'snapshot' }, binary, replaced,
        { ...plan, checksum: sha256(JSON.stringify(plan)) })
      clearIdleCompaction(documentId, 'compacted')
    }

    const scheduleIdleCompaction = documentId => {
      if (this.closing) return
      const previous = idleCompaction.get(documentId)
      if (previous !== undefined) clearTimeout(previous)
      const timer = setTimeout(() => {
        idleCompaction.delete(documentId)
        if (this.closing) return
        // persistenceQueue serializes this with saves. A failed compaction leaves every saved chunk in place and
        // puts no saved change at risk, so it is reported on its own rather than as a storage error.
        this.enqueue(() => this.compactDocument(documentId))
          .catch(error => this.emit('storage-compaction-error', { documentId, error }))
      }, this.compactionIdleMs)
      timer.unref?.()
      idleCompaction.set(documentId, timer)
    }

    // Whether an idle snapshot would replace anything: loose chunks must exist, and no snapshot may already cover
    // these heads, or the snapshot would rewrite that same file. Then the soft-due ratio and both budgets.
    const worthCompacting = (entry, doc, heads) => {
      if (!sizeOf(entry.chunks, 'incremental')) return false
      const name = snapshotName(heads)
      if (entry.chunks.some(chunk => chunk.type === 'snapshot' && chunk.key[2] === name)) return false
      return due(entry.chunks, SNAPSHOT_INCREMENTAL_RATIO) && withinByteBudget(entry.chunks) && stats(doc).numOps <= snapshotMaxOps
    }

    this.compactDocument = async documentId => {
      // A compaction queued before shutdown began writes nothing once the store is closing.
      if (this.closing) return
      const handle = this.handles[documentId]
      if (!handle?.isReady()) return
      const doc = handle.doc()
      const entry = stored.get(documentId)
      if (!entry) return
      if (entry.compaction?.state === 'cleanup-pending') await cleanUp(documentId, entry)
      if (entry.compaction) return
      const heads = getHeads(doc)
      // Only the saved heads are compacted. A change not yet saved is written by its own save, which arms again.
      if (!sameHeads(entry.heads, heads) || !worthCompacting(entry, doc, heads)) return
      await publishSnapshot(documentId, entry, doc, heads, performance.now())
    }

    /**
     * Arms the idle compaction for a document this process loaded and has not changed, when its stored chunks are
     * worth compacting. A save only arms it after it writes, so a store that opened soft-due and is only read would
     * otherwise keep its loose chunks, and its slower open, until the next edit. The runtime calls this once its
     * opening work is done. It uses the same timer as a save: a later save re-arms or clears it, and shutdown drops it.
     */
    this.compactWhenIdle = documentId => {
      const handle = this.handles[documentId]
      const entry = stored.get(documentId)
      if (this.closing || !handle?.isReady() || !entry || entry.compaction || idleCompaction.has(documentId)) return false
      const doc = handle.doc()
      const heads = getHeads(doc)
      // Unsaved changes are the next save's to arm or clear.
      if (!sameHeads(entry.heads, heads) || !worthCompacting(entry, doc, heads)) return false
      scheduleIdleCompaction(documentId)
      return true
    }

    this.saveDocument = async (documentId, doc) => {
      const entry = stored.get(documentId) ?? { heads: [], chunks: [], compaction: null }
      stored.set(documentId, entry)
      if (entry.compaction?.state === 'cleanup-pending') await cleanUp(documentId, entry)
      const heads = getHeads(doc)
      // A read-only reopen can resume cleanup. Saving it never rewrites the stored document; only an idle compaction
      // the runtime arms (compactWhenIdle) may later replace its chunks with a snapshot.
      if (sameHeads(entry.heads, heads)) return
      // An initial save has no chunks yet, so it is always hard-due.
      const hardDue = due(entry.chunks, SNAPSHOT_BACKSTOP_RATIO)
      const needsInitialSnapshot = !entry.chunks.length
      const fitsBytes = withinByteBudget(entry.chunks)
      const canCompact = !entry.compaction
      const start = performance.now()
      const withinOpBudget = !hardDue || stats(doc).numOps <= snapshotMaxOps
      if (needsInitialSnapshot && !withinOpBudget) {
        throw Object.assign(new Error('The initial document is too large to save as a snapshot. A stored checkpoint is required.'), {
          code: 'INITIAL_DOCUMENT_TOO_LARGE',
        })
      }
      // Initial checkpoint and the ratio-1.0 backstop still snapshot on the acknowledgement path.
      if (canCompact && hardDue && fitsBytes && withinOpBudget) {
        return publishSnapshot(documentId, entry, doc, heads, start)
      }
      const delta = saveSince(doc, entry.heads)
      // Pack only where no snapshot can replace the chunks: past the backstop or over the byte budget. A soft-due
      // store is snapshotted once idle, so packing it would only rewrite chunks that compaction is about to remove.
      const inputs = canCompact && delta.length > 0 && (hardDue || !fitsBytes) ? packInputs(entry.chunks, delta.length) : []
      let binary = delta
      if (inputs.length) {
        const parts = await Promise.all(inputs.map(async ({ key, size }) => {
          const data = await adapter.load(key)
          if (data?.length !== size || sha256(data) !== key[2]) throw new Error(`Stored incremental chunk changed: ${key.join('/')}`)
          return data
        }))
        binary = Buffer.concat([...parts, delta])
      }
      const key = [documentId, 'incremental', sha256(binary)]
      storage.emit('doc-saved', { documentId, durationMillis: performance.now() - start, sinceHeads: entry.heads, savedHeads: heads })
      const plan = { pack: key[2], inputs: inputs.map(input => ({ hash: input.key[2], size: input.size })) }
      await publish(documentId, entry, heads, { key, type: 'incremental' }, binary, inputs, plan)
      // Acknowledge the incremental first, then compact once the document is idle. Decided on the chunks just
      // published, so the save that brings the store to the soft-due ratio is the one that arms.
      if (!entry.compaction && worthCompacting(entry, doc, heads)) scheduleIdleCompaction(documentId)
      else clearIdleCompaction(documentId, 'not-due')
    }
    storage.saveDoc = (documentId) => this.background(() => this.persistDocument(documentId))
    const originalRemoveDoc = storage.removeDoc.bind(storage)
    const originalSaveSyncState = storage.saveSyncState.bind(storage)
    const pendingSyncStates = new Map()
    const lastSyncStateSave = new Map()
    const dropPendingSyncStatesForDoc = documentId => {
      const prefix = `${documentId}/`
      for (const [key, entry] of pendingSyncStates) {
        if (!key.startsWith(prefix)) continue
        clearTimeout(entry.timer)
        pendingSyncStates.delete(key)
      }
      for (const key of lastSyncStateSave.keys()) {
        if (key.startsWith(prefix)) lastSyncStateSave.delete(key)
      }
    }
    storage.removeDoc = (...args) => this.background(async () => {
      const [documentId] = args
      dropPendingSyncStatesForDoc(documentId)
      stored.delete(documentId)
      await adapter.remove(compactionKey(documentId))
      return originalRemoveDoc(...args)
    })

    const writeSyncState = (documentId, storageId, syncState) =>
      this.enqueueSyncState(() => originalSaveSyncState(documentId, storageId, syncState).catch(() => {}))

    // Coalesce advisory sync-state writes per (documentId, storageId) onto syncStateQueue so they never
    // compete with persistenceQueue or duplicate Repo's per-peer 100 ms throttled writes.
    storage.saveSyncState = async (documentId, storageId, syncState) => {
      if (this.closing) return
      const key = `${documentId}/${storageId}`
      const now = Date.now()
      const last = lastSyncStateSave.get(key)
      const pending = pendingSyncStates.get(key)
      if (!pending && last && last.syncState === syncState && now - last.at < this.syncStateSaveMs) return
      if (!last || now - last.at >= this.syncStateSaveMs) {
        if (pending) {
          clearTimeout(pending.timer)
          pendingSyncStates.delete(key)
        }
        lastSyncStateSave.set(key, { at: now, syncState })
        return writeSyncState(documentId, storageId, syncState)
      }
      if (pending) {
        pending.syncState = syncState
        return
      }
      const entry = { documentId, storageId, syncState, timer: null }
      const delayMs = Math.max(0, this.syncStateSaveMs - (now - last.at))
      entry.timer = setTimeout(() => {
        pendingSyncStates.delete(key)
        if (this.closing) return
        lastSyncStateSave.set(key, { at: Date.now(), syncState: entry.syncState })
        void writeSyncState(entry.documentId, entry.storageId, entry.syncState)
      }, delayMs)
      entry.timer.unref?.()
      pendingSyncStates.set(key, entry)
    }

    this.flushPendingSyncStates = () => {
      const writes = []
      for (const [key, entry] of pendingSyncStates) {
        clearTimeout(entry.timer)
        pendingSyncStates.delete(key)
        lastSyncStateSave.set(key, { at: Date.now(), syncState: entry.syncState })
        writes.push(writeSyncState(entry.documentId, entry.storageId, entry.syncState))
      }
      return Promise.all(writes)
    }

    // Repo 2.5.1 throttles sync-state saves per peer, not per document, so with more than one document per peer
    // (a board and its signature document) only the last document's state in each window was saved. Feed every
    // document's latest state into the same per-(document, storage) coalescer.
    this.synchronizer.on('sync-state', ({ peerId, documentId, syncState }) => {
      const { storageId, isEphemeral } = this.peerMetadataByPeerId[peerId] ?? {}
      if (!storageId || isEphemeral) return
      void storage.saveSyncState(documentId, storageId, syncState)
    })
  }

  /**
   * Repo 2.5.1 arms the caller's abort signal before it loads, and when the load fails nothing is left awaiting it:
   * a timeout signal then ends the process with an unhandled AbortError seconds after the real error was reported.
   * The caller's signal is passed on only until this find settles.
   *
   * Without a signal this must stay Repo's own promise, untouched. Repo's synchronizer calls find for every sync
   * message it receives, and one more turn of the microtask queue there changes when a change and its signature
   * are applied (test/signed-changes.test.js, the slow link).
   */
  find(id, options = {}) {
    const { signal } = options
    if (!signal) return super.find(id, options)
    const controller = new AbortController()
    const abort = () => controller.abort(signal.reason)
    if (signal.aborted) abort()
    else signal.addEventListener('abort', abort, { once: true })
    return super.find(id, { ...options, signal: controller.signal }).finally(() => signal.removeEventListener('abort', abort))
  }

  enqueue(operation) {
    const result = this.persistenceQueue.then(operation)
    this.persistenceQueue = result.catch(() => {})
    return result
  }

  enqueueSyncState(operation) {
    const result = this.syncStateQueue.then(operation)
    this.syncStateQueue = result.catch(() => {})
    return result
  }

  background(operation) {
    if (this.closing) return Promise.resolve()
    return this.enqueue(operation).catch(error => {
      this.storageError = error
      this.emit('storage-error', error)
    })
  }

  async persistDocument(documentId) {
    // Use the current document, never an older throttled event's snapshot.
    const handle = this.handles[documentId]
    if (!handle?.isReady()) return
    const doc = handle.doc()
    await this.saveDocument(documentId, doc)
    const heads = getHeads(doc)
    const previous = this.persistedHeads.get(documentId)
    this.persistedHeads.set(documentId, heads)
    if (!sameHeads(previous, heads)) {
      this.emit('document-persisted', { documentId, heads })
    }
  }

  async flush(documents = Object.keys(this.handles)) {
    await this.ready
    return this.enqueue(async () => {
      try {
        for (const documentId of documents) await this.persistDocument(documentId)
        this.storageError = null
      } catch (error) {
        this.storageError = error
        throw error
      }
    })
  }

  async shutdown() {
    // Drop pending idle timers before closing so the drop is recorded. A compaction already queued drains below
    // and writes nothing (compactDocument).
    for (const documentId of [...this.idleCompactionTimers.keys()]) {
      this.clearIdleCompaction(documentId, 'shutdown')
    }
    const pendingSync = this.flushPendingSyncStates()
    this.closing = true
    await super.shutdown()
    await this.persistenceQueue
    await pendingSync
    await this.syncStateQueue
  }
}
