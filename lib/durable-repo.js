import { createHash } from 'node:crypto'
import { Repo } from '@automerge/automerge-repo'
import { free, getActorId, getHeads, getMissingDeps, hasHeads, init, load, loadIncremental, save, saveSince, stats } from '@automerge/automerge'
import { sameHeads } from './heads.js'
import { countChanges, isIntact, readSnapshot } from './stored-chunks.js'

import { splitValues } from './split-values.js'
import { guardNativeSync } from './sync-guard.js'

// Sync state only spares a peer a full exchange after a restart, so it can be this far behind.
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

// Automerge 3.3 to 3.6 load a snapshot's values as one block of memory, and each later change that writes into the middle
// of that block leaves a dead copy of nearly all of it behind (automerge/automerge#1738, fixed by #1739, in no release yet).
// Every operation writes one value under its own random ID, so a few hundred loose changes after a 10,000-operation
// snapshot need the whole 4 GB WebAssembly has. With an empty snapshot in front, the loader instead applies the real
// snapshot's changes and the loose ones together, in one batch that writes each value once.
//
// One batch has costs of its own. It takes 40% more time than the usual order with no loose changes, 5 to 20% more with
// 20 to 50 of them, and less from 50 to 100 on. Decoding alone, usual order / one batch, on boards with random operation
// IDs (8-core Linux machines):
//   10,000 operations:  1 loose 1.6 / 2.3 s, 134 / 286 MB     100 loose 2.5 / 2.3 s, 1,532 / 286 MB   300 loose 3.7 / 2.8 s, 3,125 / 286 MB
//   25,000 operations: 10 loose 4.9 / 5.3 s, 630 / 575 MB     100 loose 6.3 / 5.7 s, 3,970 / 575 MB   300 loose fails / 6.2 s, 575 MB
//   50,000 operations: 20 loose 15 / 18 s, 1,934 / 1,134 MB    50 loose 28 / 20 s, 4,028 / 1,134 MB   100 loose fails / 20 s, 1,134 MB
// It also needs about as much more memory as 8 loose changes waste. So use it where it saves this much: from about 40
// loose changes at 10,000 operations and 15 at 50,000. All of this, with lib/stored-chunks.js readSnapshot, can go once
// Pardner has an Automerge release with the fix.
const ONE_BATCH_SAVING_BYTES = 512 * 1024 * 1024
const ONE_BATCH_COST_CHANGES = 8
// A member can write anything, such as long text kept letter by letter. One batch needs up to 600 bytes for each of
// Automerge's own operations, where the usual order needs 125, and 6 times the size of the values. A board has about 34
// such operations for each of Pardner's, with 46 bytes of values each. That text has one byte each: 4 million letters need
// 2.4 GB in one batch and 0.5 GB in the usual order, and 15 million do not fit. So a document with much shorter values than
// a board, or one that might not fit in one batch (a board of some 110,000 operations), keeps the usual order.
const ONE_BATCH_MIN_VALUE_BYTES = 16
const ONE_BATCH_MAX_BYTES = 3.25 * 1024 ** 3
const oneBatchBytes = (operations, valueBytes) => 600 * operations + 6 * valueBytes

/** An empty saved document: in front of other chunks, it lets Automerge's strict loader start from any of them. */
function emptySnapshot() {
  const empty = init()
  try { return save(empty) } finally { free(empty) }
}

/**
 * The heads the snapshots record, when these chunks are better decoded in one batch; null for the usual order, which is
 * also what decides about files this cannot read. `saving` is the memory one batch must save to be used, in bytes; with 0
 * it always is.
 */
function oneBatchHeads(chunks, snapshots, saving) {
  if (!snapshots.length || chunks.length === 1) return null
  const loose = countChanges(chunks.filter(chunk => chunk.type === 'incremental').map(chunk => chunk.data))
  if (!loose) return null
  const wasteful = loose.changes - ONE_BATCH_COST_CHANGES, forced = saving === 0
  // An interrupted compaction leaves two snapshots. Their names, which are hashes, decide which is loaded first. If that
  // is the older one, each change it lacks wastes memory like a loose one. If it is the newer one, nothing is wasted and
  // one batch takes up to 45% longer, once: the next save removes the files left over. Nothing cheap tells which case
  // it is, so use the one that needs less memory at worst.
  const interrupted = snapshots.length > 1
  if (!forced && !interrupted && wasteful <= 0) return null
  const read = snapshots.map(chunk => readSnapshot(chunk.data))
  if (!read.every(snapshot => snapshot?.heads.length)) return null
  const heads = read.flatMap(snapshot => snapshot.heads)
  if (forced) return heads
  if (!interrupted && read[0].valueBytes * wasteful < saving) return null
  if (read.some(snapshot => snapshot.valueBytes < snapshot.operations * ONE_BATCH_MIN_VALUE_BYTES)) return null
  const total = (key, start) => read.reduce((sum, snapshot) => sum + snapshot[key], start)
  return oneBatchBytes(total('operations', loose.operations), total('valueBytes', loose.bytes)) <= ONE_BATCH_MAX_BYTES ? heads : null
}

function loadOneBatch(chunks, heads, actor) {
  // Automerge verifies the exact heads of only the leading snapshot. In the combined
  // history even a stale ancestor passes hasHeads, so validate each snapshot on its
  // own and release it before loading the next. Never apply loose changes here.
  for (const chunk of chunks) {
    if (chunk.type === 'snapshot') free(load(chunk.data))
  }
  const doc = load(Buffer.concat([emptySnapshot(), ...chunks.map(chunk => chunk.data)]), { actor })
  if (hasHeads(doc, heads)) return doc
  free(doc)
  throw new Error('Stored snapshot does not match its heads')
}

// WebAssembly memory ends at 4 GB. Automerge then usually stops with this trap, and refuses every later call in the process.
let memoryRanOut = false
/**
 * Whether a document failed to load for want of memory, and not because of its files: a damaged length can also ask for
 * more memory than there is, so every file must still match its own checksums.
 */
function ranOutOfMemory(error, chunks) {
  const trapped = error instanceof WebAssembly.RuntimeError && error.message === 'unreachable'
  // Unpacking a deflated column, or asking for more than 2 GB at once, reports the same shortage as an ordinary error.
  const reported = /\b(out of memory|capacity overflow)$/.test(error.message)
  if (!trapped && !reported && !(memoryRanOut && error.message === 'Module terminated')) return false
  if (!chunks.every(chunk => isIntact(chunk.data))) return false
  return memoryRanOut = true
}

/**
 * Decode canonically ordered chunks. For signatures, keep each incremental file in its own apply batch.
 * Throws with the code `OUT_OF_MEMORY` when the files are intact but too large to load; any other error is a failed validation.
 */
export function decodeSavedChunks(chunks, { actor, staged = false, oneBatchSaving = ONE_BATCH_SAVING_BYTES } = {}) {
  try { return decodeChunks(chunks, actor, staged, oneBatchSaving) } catch (error) {
    if (!ranOutOfMemory(error, chunks)) throw error
    throw Object.assign(new Error('The document needs more memory than Automerge can use', { cause: error }), { code: 'OUT_OF_MEMORY' })
  }
}

function decodeChunks(chunks, actor, staged, oneBatchSaving) {
  const snapshots = chunks.filter(chunk => chunk.type === 'snapshot')
  const heads = oneBatchHeads(chunks, snapshots, oneBatchSaving)
  if (!staged || snapshots.length !== 1) {
    // Overlapping snapshots after interrupted compaction still use Automerge's strict combined loader.
    return heads ? loadOneBatch(chunks, heads, actor) : load(Buffer.concat(chunks.map(chunk => chunk.data)), { actor })
  }
  const snapshot = snapshots[0]
  let doc = heads ? null : load(snapshot.data, { actor })
  try {
    if (snapshotName(heads ?? getHeads(doc)) !== snapshot.key[2]) throw new Error('Stored snapshot does not match its heads')
    const empty = emptySnapshot()
    for (const { key, data, type } of chunks) {
      if (type !== 'incremental') continue
      if (sha256(data) !== key[2]) throw new Error('Stored incremental file does not match its name')
      // Starting with a snapshot lets strict load validate the whole file even if its dependencies are external.
      // loadIncremental alone can stop at a malformed frame without throwing.
      free(load(Buffer.concat([empty, data])))
      if (!heads) doc = loadIncremental(doc, data)
    }
    doc ??= loadOneBatch(chunks, heads, actor)
    if (getMissingDeps(doc, []).length) throw new Error('Stored document has unresolved change dependencies')
    return doc
  } catch (error) {
    if (doc && !(error instanceof WebAssembly.RuntimeError)) free(doc)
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
    // A large sync message can take gigabytes of memory unless the document's values are split first (lib/split-values.js).
    // That leaves document and message as they were. The runtime opens its documents before it connects to any peer.
    const receiveMessage = this.synchronizer.receiveMessage.bind(this.synchronizer)
    this.synchronizer.receiveMessage = message => {
      // The ID is the peer's word: `constructor` and the like name no document.
      const handle = Object.hasOwn(this.handles, message.documentId) && this.handles[message.documentId]
      if (message.data && handle && handle.isReady()) splitValues(handle.doc(), message.data)
      return receiveMessage(message)
    }
    this.persistenceQueue = Promise.resolve()
    this.persistedHeads = new Map()
    this.storageError = null
    this.closing = false
    this.compactionIdleMs = compactionIdleMs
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
        // neither stored nor offered by a peer. Out of memory, Automerge usually refuses even that and the process
        // would end before it could report the error; whoever started it ends it instead.
        if (error.code === 'OUT_OF_MEMORY') {
          throw Object.assign(new Error('Pardner could not open this project: it needs more memory than this version can use. '
            + 'Its stored files are intact and unchanged.', { cause: error }), { code: error.code, details: { documentId } })
        }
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
        for (const key of keys) await adapter.remove(key)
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
    const removeDoc = storage.removeDoc.bind(storage)
    storage.removeDoc = documentId => this.background(async () => {
      for (const [key, entry] of unsaved) if (entry.documentId === documentId) unsaved.delete(key)
      stored.delete(documentId)
      await adapter.remove(compactionKey(documentId))
      return removeDoc(documentId)
    })

    // A crash can leave a sync state that names changes the saved document lost. Automerge then fetches them one round
    // trip at a time, or, if the peer lost them too, exchanges messages without end. Without it, the two sides compare
    // their histories once. Repo can ask while the document is still loading, and waits for these states before it syncs.
    const loadSyncState = storage.loadSyncState.bind(storage)
    storage.loadSyncState = async (documentId, storageId) => {
      const syncState = await loadSyncState(documentId, storageId)
      const handle = this.handles[documentId]
      if (!syncState || !handle) return
      if (!handle.isReady()) await handle.whenReady(['ready', 'requesting', 'unavailable']).catch(() => {})
      return handle.isReady() && hasHeads(handle.doc(), syncState.sharedHeads) ? syncState : undefined
    }

    // Each sync state is a file synced to disk, and Repo asks for up to ten a second per peer. Keep only the latest per
    // document and peer, and write each after the saves queued by then, so an edit waits for at most one.
    // Repo's own throttle is per peer and drops all but one document's state, so each document's is also taken from its event.
    const saveSyncState = storage.saveSyncState.bind(storage)
    const unsaved = new Map()
    let timer = null
    this.syncStateSaves = Promise.resolve()
    const saveSyncStates = async () => {
      for (const key of [...unsaved.keys()]) {
        await this.persistenceQueue
        if (this.closing) return
        if (!unsaved.has(key)) continue
        const { documentId, storageId, syncState } = unsaved.get(key)
        unsaved.delete(key)
        // No saved change is at risk, so a failure is reported on its own rather than as a storage error.
        try { await saveSyncState(documentId, storageId, syncState) } catch (error) { this.emit('sync-state-error', { documentId, error }) }
      }
      timer = null
      if (unsaved.size) scheduleSyncStates()
    }
    const scheduleSyncStates = () => {
      timer ??= setTimeout(() => { this.syncStateSaves = saveSyncStates() }, syncStateSaveMs).unref()
    }
    storage.saveSyncState = async (documentId, storageId, syncState) => {
      if (this.closing) return
      unsaved.set(`${documentId}/${storageId}`, { documentId, storageId, syncState })
      scheduleSyncStates()
    }
    this.synchronizer.on('sync-state', ({ peerId, documentId, syncState }) => {
      const { storageId, isEphemeral } = this.peerMetadataByPeerId[peerId] ?? {}
      if (storageId && !isEphemeral) void storage.saveSyncState(documentId, storageId, syncState)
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
    this.closing = true
    try {
      await super.shutdown()
      await this.persistenceQueue
    } finally {
      await this.syncStateSaves
    }
  }
}
