import { EventEmitter } from 'node:events'
import { getFragmentMetadata, getHeads, getMissingDeps, hasHeads, init, load, loadIncremental, save, saveSince, stats, topoHistoryTraversal } from '@automerge/automerge'
import { Repo, generateAutomergeUrl, parseAutomergeUrl } from '@automerge/automerge-repo'
import { isHeads, sameHeads } from './heads.js'
import { changeSigned, pack, saveBoard, signedAs } from './signed-board.js'
import { splitValues } from './split-values.js'
import { PROOF, frames } from './stored-chunks.js'

// Syncs signed boards over a Repo's network. Automerge's own sync messages refuse them, so peers say what they hold and
// send each other the rest. A message is a 4-byte length, a JSON header and then whole signed changes:
//   heads  what the sender holds; empty in a batch when more follow
//   have   on connecting, or when something is missing: a sample of the sender's history, dense near its newest changes
// Whoever gets a `have` or changes owes an answer: everything after the newest changes both hold, or only its heads when that
// is nothing. A peer that lacks one of those missed a message, and owes a `have`. Changes already held are harmless.

/** A batch ends with the first changes to take it past this. */
const BATCH_BYTES = 1024 * 1024
/** Changes made close together are sent together, and a peer that sends many messages gets one answer in this time. */
const SEND_DELAY_MS = 50
/** A peer with more than this on its way gets nothing new until it has read it, so a peer that stops reading costs one copy of the board. */
const UNSENT_BYTES = BATCH_BYTES
/** Once a peer's changes bring this many new actors and leave this many changes unpacked, they are packed (see pack()). */
const NEW_ACTORS = 100, UNPACKED_CHANGES = 500
/** So is a board with this many heads. A message that names more than 10,000 is refused, and then nothing syncs. */
const MANY_HEADS = 1000
const NO_BYTES = new Uint8Array()

export function encodeMessage(header, changes = NO_BYTES) {
  const json = Buffer.from(JSON.stringify(header)), size = Buffer.alloc(4)
  size.writeUInt32BE(json.length)
  return new Uint8Array(Buffer.concat([size, json, changes]))
}

export function decodeMessage(data) {
  const bytes = Buffer.from(data.buffer, data.byteOffset, data.byteLength), end = 4 + bytes.readUInt32BE(0)
  const { heads, have = null } = JSON.parse(bytes.subarray(4, end).toString())
  if (!isHeads(heads) || !isHeads(have ?? [])) throw new Error('Invalid sync message')
  return { heads, have, changes: data.subarray(end) }
}

/** The newest 16 changes, then ever fewer, and the first. */
function sample(doc) {
  const history = topoHistoryTraversal(doc), picked = []
  for (let back = 1; back <= history.length; back += back < 16 ? 1 : Math.ceil(back / 8)) picked.push(history.at(-back))
  if (history.length) picked.push(history[0])
  return picked
}

/**
 * Takes the place of a Repo's synchronizer. Peers sync every document that `allow(documentId)` admits. A document has for
 * each peer it has met `{ shared, owes, next }`: a set of changes both hold, or null until the peer says what it holds;
 * the answer due to it, 'have', 'heads' or null; and when it may be sent something again.
 */
export class SignedSync extends EventEmitter {
  constructor(key, project, allow) {
    super()
    this.key = key
    this.project = project
    this.allow = allow
    this.documents = new Map()
    this.connected = new Set()
    /** The peer whose changes are being applied. */
    this.delivering = null
    /** How many bytes are on their way to a peer. */
    this.unsent = () => 0
  }

  get peers() { return [...this.connected] }

  addDocument(handle) {
    if (this.documents.has(handle.documentId)) return
    // Every change made through a handle is signed in the same step, so nothing unsigned is ever saved or shown.
    handle.change = fn => handle.update(doc => changeSigned(doc, this.key, fn, this.project))
    const document = { handle, peers: new Map(), timer: null, actors: 0 }
    this.documents.set(handle.documentId, document)
    handle.on('heads-changed', () => this.sendSoon(document))
    // A board that fails to open becomes unavailable. Waiting on for `ready` would keep the process alive for a minute.
    void handle.whenReady(['ready', 'unavailable']).then(() => { if (handle.isReady()) for (const peerId of this.connected) this.meet(document, peerId) }, () => {})
  }

  sendSoon(document) {
    document.timer ??= setTimeout(() => { document.timer = null; for (const peerId of document.peers.keys()) this.send(document, peerId) }, SEND_DELAY_MS)
  }

  removeDocument(documentId) {
    clearTimeout(this.documents.get(documentId)?.timer)
    this.documents.delete(documentId)
  }

  addPeer(peerId) {
    this.connected.add(peerId)
    for (const document of this.documents.values()) if (document.handle.isReady()) this.meet(document, peerId)
  }

  removePeer(peerId) {
    this.connected.delete(peerId)
    for (const { peers } of this.documents.values()) peers.delete(peerId)
  }

  /** Tells a peer, once, what this side holds. */
  meet(document, peerId) {
    if (document.peers.has(peerId) || !this.allow(document.handle.documentId)) return
    document.peers.set(peerId, { shared: null, owes: null, next: 0 })
    this.postHave(document, peerId)
  }

  async receiveMessage({ type, senderId: peerId, documentId, data }) {
    const document = this.documents.get(documentId)
    if (type !== 'sync' || !document || !this.allow(documentId)) return
    await document.handle.whenReady()
    if (!this.connected.has(peerId)) return
    this.meet(document, peerId)
    const { heads, have, changes } = decodeMessage(data), { handle } = document, peer = document.peers.get(peerId)
    const before = new Set(getHeads(handle.doc())), awaited = getMissingDeps(handle.doc(), [])
    if (changes.length && !this.apply(handle, peerId, changes)) return
    const doc = handle.doc()
    if (have) peer.shared = null
    peer.shared ??= new Set()
    for (const hash of new Set([...(have ?? []), ...heads])) if (hasHeads(doc, [hash])) peer.shared.add(hash)
    // The peer also holds what it just sent. That is all that is new, unless it brought something other changes waited for.
    const missing = new Set(getMissingDeps(doc, []))
    if (awaited.every(hash => missing.has(hash))) for (const hash of getHeads(doc)) if (!before.has(hash)) peer.shared.add(hash)
    if (changes.length) this.packNew(document)
    // A change that waits for one it builds on is missing something this peer may never have, so only its heads count.
    if (!have && !hasHeads(doc, heads)) peer.owes = 'have'
    else if (have || changes.length) peer.owes ??= 'heads'
    this.emit('sync-state', { peerId, documentId, heads })
    this.send(document, peerId)
  }

  packNew(document) {
    const { handle } = document, doc = handle.doc(), { numActors } = stats(doc), many = getHeads(doc).length >= MANY_HEADS
    if (!many && numActors - document.actors < NEW_ACTORS) return
    document.actors = numActors
    if (many || getFragmentMetadata(doc, 0).length >= UNPACKED_CHANGES) handle.update(doc => pack(doc, this.key, this.project))
  }

  /** Automerge takes all of `changes` or, when one is unsigned, wrongly signed or in conflict, none. */
  apply(handle, peerId, changes) {
    this.delivering = peerId
    try {
      handle.update(doc => {
        splitValues(doc, changes)
        try { return loadIncremental(doc, changes) } catch (error) {
          // A map key named `__proto__` can stop Automerge after it took the changes and before it shows them (#229).
          // This copy is then useless, but what it holds opens again.
          if (error.name !== 'PanicError') throw error
          return load(saveBoard(doc), signedAs(this.key.publicKey))
        }
      })
      return true
    } catch (error) {
      // WebAssembly ran out of memory: the document is damaged, and must not be used again.
      if (error instanceof WebAssembly.RuntimeError) throw error
      this.emit('refused', { peerId, documentId: handle.documentId, changes, error })
      return false
    } finally { this.delivering = null }
  }

  /** Sends a peer every change it lacks, once it has said what it holds, and the answer due to it: now, or as soon as it may be sent something. */
  send(document, peerId) {
    const peer = document.peers.get(peerId)
    // Applying a peer's changes can end its connection.
    if (!peer) return
    if (performance.now() < peer.next || this.unsent(peerId) > UNSENT_BYTES) return this.sendSoon(document)
    const doc = document.handle.doc(), heads = getHeads(doc), { shared, owes } = peer, level = !shared || sameHeads([...shared], heads)
    if (level && !owes) return
    const changes = level ? NO_BYTES : saveSince(doc, [...shared])
    Object.assign(peer, { shared: shared && new Set(heads), owes: null, next: performance.now() + SEND_DELAY_MS })
    if (owes === 'have') this.postHave(document, peerId)
    else if (owes && !changes.length) this.post(document, peerId, { heads })
    let start = 0, end = 0
    const flush = () => { if (end > start) this.post(document, peerId, { heads: end < changes.length ? [] : heads }, changes.subarray(start, end)); start = end }
    for (const { type, bytes } of frames(changes)) {
      // A proof stays with what it covers.
      if (type !== PROOF && end - start > BATCH_BYTES) flush()
      end += bytes.length
    }
    flush()
  }

  postHave(document, peerId) {
    const doc = document.handle.doc()
    this.post(document, peerId, { heads: getHeads(doc), have: sample(doc) })
  }

  post({ handle }, peerId, header, changes) {
    this.emit('message', { type: 'sync', targetId: peerId, documentId: handle.documentId, data: encodeMessage(header, changes) })
  }

  async reevaluateDocumentShare() {}
  metrics() { return {} }
}

/** A Repo of signed boards: the machine with `key` opens them, signs the changes it makes for `project` and syncs them. */
export class SignedRepo extends Repo {
  constructor({ key, project, allow = () => true, ...options }) {
    super(options)
    this.key = key
    this.project = project
    this.synchronizer = new SignedSync(key, project, allow)
    this.synchronizer.on('message', message => this.networkSubsystem.send(message))
    this.synchronizer.unsent = peerId => this.networkSubsystem.adapters.reduce((sum, adapter) => sum + (adapter.unsent?.(peerId) ?? 0), 0)
  }

  /** A new board holding `data`. */
  create(data = {}) { return this.adopt(changeSigned(this.empty(), this.key, doc => Object.assign(doc, data), this.project)) }

  /** A board from `bytes` that saveBoard() gave. */
  import(bytes, { docId } = {}) { return this.adopt(load(bytes, signedAs(this.key.publicKey)), docId) }

  empty() { return init(signedAs(this.key.publicKey)) }

  adopt(doc, docId = parseAutomergeUrl(generateAutomergeUrl()).documentId) {
    const handle = super.import(save(init()), { docId })
    handle.update(() => doc)
    handle.doneLoading()
    return handle
  }
}
