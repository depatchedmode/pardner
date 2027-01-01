import { change, decodeChange, emptyChange, encodeChange, getLastLocalChange, insertSignatures, readBundle, saveSince, signingRequests } from '@automerge/automerge'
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
 * Merges what was made side by side in `doc` and returns it packed. Automerge packs older changes together behind a change
 * whose hash starts with a zero byte, and writes the rest one at a time, which takes seconds for thousands of changes by
 * as many actors. So this makes an empty change, and after it another with a message that gives it such a hash.
 */
export function pack(doc, key) {
  const merged = emptyChange(doc), { actor, seq, startOp, hash } = decodeChange(getLastLocalChange(merged))
  const next = { actor, seq: seq + 1, startOp, deps: [hash], time: Math.floor(Date.now() / 1000), ops: [] }
  let message = 0
  while (!decodeChange(encodeChange({ ...next, message: String(message) })).hash.startsWith('00')) message++
  return signDrafts(emptyChange(merged, { time: next.time, message: String(message) }), key)
}

/**
 * The changes in `bytes`, as peers send them, in order: `{ actor, seq, hash, deps, proof }`. `proof` holds the signatures
 * that cover the change, with every other change in its bundle. At most `limit` are read. Throws when the bytes read are
 * not whole frames.
 */
export function readChanges(bytes, limit) {
  const changes = []
  let covered = []
  for (const { type, content, bytes: frame } of frames(bytes)) {
    if (type === PROOF) {
      for (const change of covered) change.proof = content
      covered = []
    // A peer sends changes and bundles, never a whole document.
    } else if (type !== DOCUMENT) {
      if (changes.length >= limit) break
      covered = (type === BUNDLE ? readBundle(frame).changes : [decodeChange(frame)]).slice(0, limit - changes.length)
        .map(({ actor, seq, hash, deps }) => ({ actor, seq, hash, deps, proof: null }))
      changes.push(...covered)
    }
  }
  return changes
}

/** How many signatures provenBy() looks for. Its newest change proves a machine's whole run, so a genuine one needs few. */
const MAX_CHECKS = 100

/**
 * The hashes of those `changes`, as readChanges gives them, that the machine with `publicKey` proves: each one it signed,
 * and all that one builds on, since a hash covers everything before it. `made` tells which changes name it as their author.
 */
export function provenBy(publicKey, changes, made) {
  const proven = new Set()
  let checks = 0
  for (const change of changes.toReversed()) {
    if (!proven.has(change.hash) && (!made(change) || ++checks > MAX_CHECKS || !signs(change, publicKey))) continue
    for (const hash of [change.hash, ...change.deps]) proven.add(hash)
  }
  return proven
}

/** In a proof, each signature comes 34 bytes after the start of the hash it signs. */
function signs({ hash, proof }, publicKey) {
  const bytes = Buffer.from(proof ?? []), message = Buffer.from(hash, 'hex'), at = bytes.indexOf(message)
  return at >= 0 && verify(publicKey, LABEL, message, new Uint8Array(bytes.subarray(at + 34, at + 98)))
}

/**
 * A whole board as bytes: runs of its signed changes. Automerge can also write a document, but for a signed one it builds
 * every column again each time, which takes five times as long, and the result opens a quarter slower.
 */
export const saveBoard = doc => saveSince(doc, [])
