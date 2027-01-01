import { change, decodeChange, insertSignatures, readBundle, saveSince, signingRequests } from '@automerge/automerge'
import { sign as cryptoSign } from 'node:crypto'
import { verify } from './machine-key.js'
import { BUNDLE, DOCUMENT, PROOF, frames } from './stored-chunks.js'

// A board is an attested Automerge document: every change carries an Ed25519 signature by its author, the key of the
// machine that made it. Automerge never saves or sends an unsigned change, and refuses one it is given.

/** What Automerge signs: this label, then the change's 32-byte hash. */
const LABEL = 'automerge-change-signature-v1'
const MESSAGE_BYTES = LABEL.length + 32

/** A machine's public key as Automerge names an author: 64 hex characters. */
export const authorOf = publicKey => Buffer.from(publicKey, 'base64url').toString('hex')

/** The options that open or create a board as the machine with `publicKey`. Automerge draws a new actor ID for each. */
export const signedAs = publicKey => ({ attested: true, author: authorOf(publicKey) })

/** Signs every change this machine has made in `doc` and not signed yet, and returns the new document. */
export function signDrafts(doc, key) {
  const inputs = signingRequests(doc).map(({ message }) => {
    if (message.length !== MESSAGE_BYTES || Buffer.from(message.buffer, message.byteOffset, LABEL.length).toString() !== LABEL) throw new Error('Automerge asked for a signature over something other than a change')
    return { message, signature: new Uint8Array(cryptoSign(null, message, key.privateKey)) }
  })
  if (!inputs.length) return doc
  const { doc: signed, outcome } = insertSignatures(doc, inputs)
  // `completed` says only that every signature was looked at; each has its own result.
  const failed = outcome.status === 'completed' ? outcome.insertions.find(({ result }) => !result.ok)?.result.error : outcome.status
  if (failed) throw new Error(`The change could not be signed: ${failed}`)
  return signed
}

/** Makes `fn`'s change in `doc` and signs it, as one step: no one ever sees it unsigned. */
export const changeSigned = (doc, key, fn) => signDrafts(change(doc, fn), key)

/**
 * The changes in `bytes`, as peers send them, in order: `{ actor, seq, hash, deps, proof }`. `proof` is the base64 of the
 * signatures that cover the change, with every other change in its bundle. At most `limit` are read. Throws when the
 * bytes are not whole frames.
 */
export function readChanges(bytes, limit) {
  const changes = []
  let covered = []
  for (const { type, content, bytes: frame } of frames(bytes)) {
    if (type === PROOF) for (const change of covered) change.proof = Buffer.from(content).toString('base64')
    // A peer sends changes and bundles, never a whole document.
    else if (type !== DOCUMENT) {
      if (changes.length >= limit) break
      covered = (type === BUNDLE ? readBundle(frame).changes : [decodeChange(frame)]).slice(0, limit - changes.length)
        .map(({ actor, seq, hash, deps }) => ({ actor, seq, hash, deps, proof: null }))
      changes.push(...covered)
    }
  }
  return changes
}

/**
 * Whether the machine with `publicKey` signed `change`, one of `changes` as readChanges gives them: it signed that
 * change, or a later one by the same actor that builds on it, since a hash covers everything before it.
 */
export function proves(change, changes, publicKey) {
  const byHash = new Map(changes.map(item => [item.hash, item]))
  const buildsOn = item => {
    const queue = [item.hash], seen = new Set(queue)
    for (const hash of queue) {
      if (hash === change.hash) return true
      for (const dep of byHash.get(hash)?.deps ?? []) if (!seen.has(dep)) { seen.add(dep); queue.push(dep) }
    }
    return false
  }
  return changes.some(item => item.actor === change.actor && item.seq >= change.seq && signs(item, publicKey) && buildsOn(item))
}

/** In a proof, each signature comes 34 bytes after the start of the hash it signs. */
function signs({ hash, proof }, publicKey) {
  const bytes = Buffer.from(proof ?? '', 'base64'), message = Buffer.from(hash, 'hex'), at = bytes.indexOf(message)
  return at >= 0 && verify(publicKey, LABEL, message, new Uint8Array(bytes.subarray(at + 34, at + 98)))
}

/**
 * A whole board as bytes: runs of its signed changes. Automerge can also write a document, but for a signed one it builds
 * every column again each time, which takes five times as long, and the result opens a quarter slower.
 */
export const saveBoard = doc => saveSince(doc, [])
