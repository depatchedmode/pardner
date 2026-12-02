import { getBackend } from '@automerge/automerge'

/**
 * Native sync guard (#306). Automerge 3.5.0 builds a full document save inside `generateSyncMessage` for a v2-capable
 * peer that advertises empty heads, or whose missing changes exceed a third of the sender's change count
 * (sync.rs at 4d2a8f6b, `send_doc` and the one-third branch). On the 100,000-operation boards of #283 that save
 * exhausted WASM32 memory. Repo 2.5.6 calls `generateSyncMessage` from a private method, but it emits the very sync
 * state object it will pass in, synchronously, on every update (`sync-state`). The guard edits that object in place:
 *
 * 1. It removes `message-v2` from the peer's capabilities, so neither full-save branch can run. Changes are sent
 *    one by one, as Automerge does for a peer without v2 support.
 * 2. It counts, before serialization, exactly the changes Automerge would select (`get_hashes_to_send`, including the
 *    peer's Bloom filter and need list, less hashes already sent). When that backlog exceeds the budget it marks the
 *    peer read-only for this generation, so the message carries heads, need and have and no changes; and once such a
 *    message has gone out for the same heads it marks it in flight, so the sender stays quiet instead of exchanging
 *    empty messages. Local edits stay saved locally; the runtime reports that automatic catch-up is blocked.
 *
 * The budget applies per document, per peer and per direction, since each sender guards its own messages.
 */

/** Provisional per-message budgets, pending the #306 benchmark: changes, and operations as a proxy for bytes and memory. */
export const SYNC_GUARD_MAX_CHANGES = 20000
export const SYNC_GUARD_MAX_OPS = 200000
const V2 = 'message-v2'
const CACHE_LIMIT = 64

function readLeb128(bytes, offset) {
  let value = 0, shift = 0, byte
  do {
    if (offset >= bytes.length || shift > 28) throw new Error('Invalid Bloom filter')
    byte = bytes[offset++]
    value += (byte & 0x7f) * 2 ** shift
    shift += 7
  } while (byte & 0x80)
  return [value, offset]
}

/** Automerge's Bloom filter (sync/bloom.rs): `contains(hash)` as the sender evaluates it. */
export function bloomFilter(bytes) {
  if (!bytes?.length) return () => false
  let offset = 0, entries, bitsPerEntry, probes
  ;[entries, offset] = readLeb128(bytes, offset)
  ;[bitsPerEntry, offset] = readLeb128(bytes, offset)
  ;[probes, offset] = readLeb128(bytes, offset)
  const bits = bytes.subarray(offset, offset + Math.ceil(entries * bitsPerEntry / 8))
  const modulo = 8 * bits.length
  if (entries === 0) return () => false
  return hash => {
    if (modulo === 0) return true
    const h = Buffer.from(hash, 'hex')
    let x = h.readUInt32LE(0) % modulo, y = h.readUInt32LE(4) % modulo
    const z = h.readUInt32LE(8) % modulo
    for (let probe = 0; probe < probes; probe++) {
      if (probe > 0) { x = (x + y) % modulo; y = (y + z) % modulo }
      const byte = bits[x >> 3]
      if (byte !== undefined && (byte & (1 << (x & 7))) === 0) return false
    }
    return true
  }
}

const opsOf = meta => Math.max(0, meta.maxOp - meta.startOp + 1)

/**
 * The changes `generateSyncMessage` would send to this peer, counted without serializing anything. Returns
 * `{ changes, ops }`, both zero when the message carries no changes (no peer request yet, read-only peer, reset).
 */
export function predictedBacklog(backend, state) {
  if (state.peerReadOnly || !state.theirHave || !state.theirNeed) return { changes: 0, ops: 0 }
  const first = state.theirHave[0]
  if (first && !first.lastSync.every(hash => backend.getChangeMetaByHash(hash))) return { changes: 0, ops: 0 }
  const sent = state.sentHashes ?? {}
  const need = state.theirNeed.map(hash => backend.getChangeMetaByHash(hash)).filter(Boolean)
  let selected = need
  if (state.theirHave.length) {
    const lastSync = [...new Set(state.theirHave.flatMap(have => have.lastSync))]
    const candidates = backend.getChangesMeta(lastSync)
    const blooms = state.theirHave.map(have => bloomFilter(have.bloom))
    const dependents = new Map()
    const toSend = new Set()
    for (const meta of candidates) {
      for (const dep of meta.deps) {
        const list = dependents.get(dep)
        if (list) list.push(meta.hash)
        else dependents.set(dep, [meta.hash])
      }
      if (blooms.every(contains => !contains(meta.hash))) toSend.add(meta.hash)
    }
    const stack = [...toSend]
    while (stack.length) {
      for (const dependent of dependents.get(stack.pop()) ?? []) if (!toSend.has(dependent)) { toSend.add(dependent); stack.push(dependent) }
    }
    selected = [...need.filter(meta => !toSend.has(meta.hash)), ...candidates.filter(meta => toSend.has(meta.hash))]
  }
  let changes = 0, ops = 0
  for (const meta of selected) {
    if (sent[meta.hash]) continue
    changes++
    ops += opsOf(meta)
  }
  return { changes, ops }
}

/**
 * Installs the guard on a Repo. `onBlocked({ documentId, peerId, changes, ops })` and `onCleared({ documentId, peerId })`
 * report transitions. Returns `{ blocked() }`, the documents and peers whose catch-up is blocked now.
 */
export function guardNativeSync(repo, { maxChanges = SYNC_GUARD_MAX_CHANGES, maxOps = SYNC_GUARD_MAX_OPS, onBlocked = () => {}, onCleared = () => {} } = {}) {
  const blocked = new Map()
  const cache = new Map()
  const backlog = (backend, state, heads) => {
    const key = JSON.stringify([heads, state.theirHeads, state.theirNeed, state.theirHave?.map(have => [have.lastSync, Buffer.from(have.bloom).toString('base64')]),
      Object.keys(state.sentHashes ?? {}).length])
    let value = cache.get(key)
    if (!value) {
      value = predictedBacklog(backend, state)
      if (cache.size >= CACHE_LIMIT) cache.delete(cache.keys().next().value)
      cache.set(key, value)
    }
    return value
  }
  repo.synchronizer.on('sync-state', ({ peerId, documentId, syncState: state }) => {
    // 1. No full-document save, whatever else holds.
    if (Array.isArray(state.theirCapabilities) && state.theirCapabilities.includes(V2)) {
      state.theirCapabilities = state.theirCapabilities.filter(capability => capability !== V2)
    }
    // Until the peer has sent its heads, need and have, Automerge sends it no changes at all.
    if (!state.theirHave || !state.theirNeed) return
    const handle = repo.handles[documentId]
    if (!handle?.isReady()) return
    const backend = getBackend(handle.doc())
    const id = `${documentId}\n${peerId}`
    const previous = blocked.get(id)
    // A read-only mark on a blocked peer is the guard's own, from its previous generation.
    if (previous && state.peerReadOnly) state.peerReadOnly = false
    let over = null
    // A whole document within budget can never exceed it, so most documents are never counted.
    const { numChanges, numOps } = backend.stats()
    if (numChanges > maxChanges || numOps > maxOps) {
      const heads = backend.getHeads()
      const counted = backlog(backend, state, heads)
      if (counted.changes > maxChanges || counted.ops > maxOps) over = { ...counted, heads }
    }
    if (!over) {
      if (previous) {
        blocked.delete(id)
        onCleared({ documentId, peerId })
      }
      return
    }
    // 2. Heads, need and have only. Repo reports the state again right after each generation, so a second report
    // for the same heads means that message has gone out; from the next one on the sender stays quiet.
    state.peerReadOnly = true
    const signature = JSON.stringify([over.heads, state.theirHeads ?? null])
    const repeated = previous?.signature === signature
    if (repeated && previous.sent) {
      state.inFlight = true
      state.haveResponded = true
      state.lastSentHeads = over.heads
    }
    blocked.set(id, { documentId, peerId, changes: over.changes, ops: over.ops, signature, sent: repeated })
    if (!previous) onBlocked({ documentId, peerId, changes: over.changes, ops: over.ops })
  })
  return {
    blocked: () => [...blocked.values()].map(({ documentId, peerId, changes, ops }) => ({ documentId, peerId, changes, ops })),
    forget: peerId => { for (const [id, entry] of blocked) if (entry.peerId === peerId) blocked.delete(id) },
  }
}
