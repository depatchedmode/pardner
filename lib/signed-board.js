import { change, decodeChange, emptyChange, encodeChange, getLastLocalChange, insertSignatures, readBundle, saveSince, signingRequests } from '@automerge/automerge'
import { sign as cryptoSign } from 'node:crypto'
import { verify } from './machine-key.js'
import { BUNDLE, DOCUMENT, PROOF, frames } from './stored-chunks.js'

// A board is an attested Automerge document: every change carries an Ed25519 signature by its author, the key of the
// machine that made it. Automerge never saves or sends an unsigned change, and refuses one it is given.

/** What Automerge signs: this label, then the change's 32-byte hash. */
const LABEL = 'automerge-change-signature-v1'
const MESSAGE_BYTES = LABEL.length + 32
/** What each signature takes in a proof: 32 bytes of hash, 2 more, and 64 of signature. */
const SIGNATURE_BYTES = 98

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

/**
 * Makes `fn`'s change in `doc` for `project` and signs it, as one step: no one ever sees it unsigned. The message of each
 * change names the project it was made for, and the signature covers it: a machine can be a member of several, and another
 * member can carry what it made in one into the next.
 */
export const changeSigned = (doc, key, fn, project) => signDrafts(change(doc, { message: project }, fn), key)

/** Whether a change with `message` was made for `project`. pack() adds to the name. */
export const madeFor = (project, message) => message === project || message?.startsWith(`${project} `) === true

/**
 * Merges what was made side by side in `doc` and returns it packed. Automerge packs older changes together behind a change
 * whose hash starts with a zero byte, and writes the rest one at a time, which takes seconds for thousands of changes by
 * as many actors. So this makes an empty change, and after it another with a number in its message that gives it such a hash.
 */
export function pack(doc, key, project) {
  const merged = emptyChange(doc, { message: project }), { actor, seq, startOp, hash } = decodeChange(getLastLocalChange(merged))
  const next = { actor, seq: seq + 1, startOp, deps: [hash], time: Math.floor(Date.now() / 1000), ops: [] }
  let number = 0
  const message = () => `${project} ${number}`
  while (!decodeChange(encodeChange({ ...next, message: message() })).hash.startsWith('00')) number++
  return signDrafts(emptyChange(merged, { time: next.time, message: message() }), key)
}

/**
 * The changes in `bytes`, as peers send them, in order: `{ actor, seq, hash, deps, proof }`. `proof` holds the signatures
 * that cover the change, with every other change in its bundle. At most `limit` are read, and no proof that is too long for
 * them. Throws when the bytes read are not whole frames.
 */
export function readChanges(bytes, limit) {
  const changes = []
  let covered = [], left = 2 * limit
  for (const { type, content, bytes: frame } of frames(bytes)) {
    // Each change or bundle comes with one proof.
    if (!left--) break
    if (type === PROOF) {
      if (content.length < SIGNATURE_BYTES * (limit + 1)) for (const change of covered) change.proof = content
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

/** How many signatures provenBy() looks for. The newest change proves a machine's whole run, so a genuine one needs few. */
const MAX_CHECKS = 100

/**
 * Which of the `asked` changes the machine with `publicKey` proves, with others it proves on the way, as hashes: each one it
 * signed, and all that one builds on, since a hash covers everything before it. `changes` are all there are, in order, as
 * readChanges gives them, and `made` tells which of them name the machine as their author.
 */
export function provenBy(publicKey, changes, made, asked = changes) {
  const proven = new Set(), building = new Set(asked.map(({ hash }) => hash))
  for (const { hash, deps } of changes) if (deps.some(dep => building.has(dep))) building.add(hash)
  let checks = 0
  for (const change of changes.toReversed()) {
    if (!proven.has(change.hash) && (!made(change) || !building.has(change.hash) || ++checks > MAX_CHECKS || !signs(change, publicKey))) continue
    for (const hash of [change.hash, ...change.deps]) proven.add(hash)
  }
  return proven
}

/** In a proof, each signature comes 34 bytes after the start of the hash it signs. */
function signs({ hash, proof }, publicKey) {
  if (!proof) return false
  const message = Buffer.from(hash, 'hex'), at = Buffer.from(proof.buffer, proof.byteOffset, proof.length).indexOf(message)
  return at >= 0 && verify(publicKey, LABEL, message, proof.slice(at + 34, at + SIGNATURE_BYTES))
}

/**
 * A whole board as bytes: runs of its signed changes. Automerge can also write a document, but for a signed one it builds
 * every column again each time, which takes five times as long, and the result opens a quarter slower.
 */
export const saveBoard = doc => saveSince(doc, [])
