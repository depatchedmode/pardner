import { EventEmitter } from 'node:events'
import { getHeads, getMissingDeps, hasHeads, init, load, loadIncremental, save, saveSince, topoHistoryTraversal } from '@automerge/automerge'
import { Repo, generateAutomergeUrl, parseAutomergeUrl } from '@automerge/automerge-repo'
import { isHeads, sameHeads } from './heads.js'
import { changeSigned, saveBoard, signedAs } from './signed-board.js'
import { splitValues } from './split-values.js'
import { PROOF, frames } from './stored-chunks.js'

// Syncs signed boards over a Repo's network. Automerge's own sync messages refuse them, so peers say what they hold and
// send each other the rest. A message is a 4-byte length, a JSON header and then whole signed changes:
//   heads  what the sender holds
//   have   on connecting, or when something is missing: a sample of the sender's history, dense near its newest changes
// Whoever gets a `have` sends everything after the newest changes both hold. Changes already held are harmless.

/** A batch ends with the first changes to take it past this. */
const BATCH_BYTES = 1024 * 1024
/** Changes made close together are sent together. */
const SEND_DELAY_MS = 50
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
 * Takes the place of a Repo's synchronizer. Peers sync every document that `allow(documentId)` admits. `shared` holds,
 * for each document and peer, changes both sides have; a peer is in it once it has said what it holds.
 */
export class SignedSync extends EventEmitter {
  constructor(key, allow) {
    super()
    this.key = key
    this.allow = allow
    this.documents = new Map()
    this.connected = new Set()
    /** The peer whose changes are being applied. */
    this.delivering = null
  }

  get peers() { return [...this.connected] }

  addDocument(handle) {
    if (this.documents.has(handle.documentId)) return
    // Every change made through a handle is signed in the same step, so nothing unsigned is ever saved or shown.
    handle.change = fn => handle.update(doc => changeSigned(doc, this.key, fn))
    const document = { handle, shared: new Map(), timer: null }
    this.documents.set(handle.documentId, document)
    handle.on('heads-changed', () => {
      document.timer ??= setTimeout(() => { document.timer = null; for (const peerId of document.shared.keys()) this.send(document, peerId) }, SEND_DELAY_MS)
    })
    // A board that fails to open becomes unavailable. Waiting on for `ready` would keep the process alive for a minute.
    void handle.whenReady(['ready', 'unavailable']).then(() => { if (handle.isReady()) for (const peerId of this.connected) this.greet(document, peerId) }, () => {})
  }

  removeDocument(documentId) {
    clearTimeout(this.documents.get(documentId)?.timer)
    this.documents.delete(documentId)
  }

  addPeer(peerId) {
    this.connected.add(peerId)
    for (const document of this.documents.values()) if (document.handle.isReady()) this.greet(document, peerId)
  }

  removePeer(peerId) {
    this.connected.delete(peerId)
    for (const { shared } of this.documents.values()) shared.delete(peerId)
  }

  greet(document, peerId) {
    if (!this.allow(document.handle.documentId)) return
    const doc = document.handle.doc()
    this.post(document, peerId, { heads: getHeads(doc), have: sample(doc) })
  }

  async receiveMessage({ type, senderId: peerId, documentId, data }) {
    const document = this.documents.get(documentId)
    if (type !== 'sync' || !document || !this.allow(documentId)) return
    await document.handle.whenReady()
    if (!this.connected.has(peerId)) return
    const { heads, have, changes } = decodeMessage(data), { handle, shared } = document
    if (changes.length && !this.apply(handle, peerId, changes)) return
    const doc = handle.doc(), held = hashes => hashes.filter(hash => hasHeads(doc, [hash]))
    if (have) shared.set(peerId, held([...heads, ...have]))
    else if (shared.has(peerId)) shared.set(peerId, [...new Set([...shared.get(peerId), ...held(heads)])])
    this.emit('sync-state', { peerId, documentId, heads })
    if (changes.length) {
      if (getMissingDeps(doc, []).length) this.greet(document, peerId)
      else this.post(document, peerId, { heads: getHeads(doc) })
    }
    this.send(document, peerId)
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

  /** Sends every change a peer lacks, once it has said what it holds. */
  send(document, peerId) {
    const doc = document.handle.doc(), heads = getHeads(doc), shared = document.shared.get(peerId)
    if (!shared || sameHeads(shared, heads)) return
    const changes = saveSince(doc, shared)
    let start = 0, end = 0
    const flush = () => { if (end > start) this.post(document, peerId, { heads }, changes.subarray(start, end)); start = end }
    for (const { type, bytes } of frames(changes)) {
      // A proof stays with what it covers.
      if (type !== PROOF && end - start > BATCH_BYTES) flush()
      end += bytes.length
    }
    flush()
    document.shared.set(peerId, heads)
  }

  post({ handle }, peerId, header, changes) {
    this.emit('message', { type: 'sync', targetId: peerId, documentId: handle.documentId, data: encodeMessage(header, changes) })
  }

  async reevaluateDocumentShare() {}
  metrics() { return {} }
}

/** A Repo of signed boards: the machine with `key` opens them, signs its own changes and syncs them. */
export class SignedRepo extends Repo {
  constructor({ key, allow = () => true, ...options }) {
    super(options)
    this.key = key
    this.synchronizer = new SignedSync(key, allow)
    this.synchronizer.on('message', message => this.networkSubsystem.send(message))
  }

  /** A new board holding `data`. */
  create(data = {}) { return this.adopt(changeSigned(this.empty(), this.key, doc => Object.assign(doc, data))) }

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
