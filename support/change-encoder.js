import * as A from '@automerge/automerge'
import { createHash, sign } from 'node:crypto'
import { authorOf, changeSigned } from '../lib/signed-board.js'

// Test-only: changes written by encoding Automerge operations directly, as a modified client can, rather than through
// Automerge's JavaScript API. Each operation's ID is (startOp + its index)@actor, so `op()` returns the ID later
// operations name it by. Values are written as Pardner writes them (strings as plain scalars, never text) unless an
// operation is given in full.

const isObject = value => value !== null && typeof value === 'object'

/** The project the changes of `doc` were made for, as its first one names it. */
export const projectOf = doc => A.getChangesMetaSince(doc, [])[0]?.message ?? undefined

/** The frame Automerge keeps after signed changes: its header, how many signatures it holds, then each signed hash with its signature, by hash. */
export function proofFrame(signers) {
  const entries = [...signers].sort(([a], [b]) => (a < b ? -1 : 1)).map(([hash, key]) => Buffer.concat([Buffer.from(hash, 'hex'), Buffer.from([0, 64]),
    sign(null, Buffer.concat([Buffer.from('automerge-change-signature-v1'), Buffer.from(hash, 'hex')]), key.privateKey)]))
  const content = Buffer.concat([Buffer.from([entries.length]), ...entries]), length = content.length
  const body = Buffer.concat([Buffer.from([4, ...(length < 128 ? [length] : [length % 128 + 128, length >> 7])]), content])
  return Buffer.concat([Buffer.from('856f4a83', 'hex'), createHash('sha256').update(body).digest().subarray(0, 4), body])
}

/** The change `doc`'s machine made last, as `key` signed it: the change and its proof, never in a bundle with others. */
export function lastSigned(doc, key) {
  const bytes = A.getLastLocalChange(doc)
  return new Uint8Array(Buffer.concat([bytes, proofFrame([[A.decodeChange(bytes).hash, key]])]))
}

/**
 * Makes `fn`'s change in `doc`, which is used up, such that it can be sent alone. A change whose hash starts with a zero
 * byte closes a bundle, and Automerge refuses it without that bundle: then `fn` is called again, and must write something else.
 */
export const changeLoose = (doc, key, fn) => changeUntil(doc, key, fn, false)
/** The same, such that the change closes a bundle: `fn` is called some 256 times. */
export const changeClosing = (doc, key, fn) => changeUntil(doc, key, fn, true)
function changeUntil(doc, key, fn, closing) {
  for (;;) {
    const next = changeSigned(A.clone(doc, { actor: A.getActorId(doc) }), key, fn, projectOf(doc))
    const done = A.getHeads(next).some(hash => hash.startsWith('00')) === closing
    A.free(done ? doc : next)
    if (done) return next
  }
}

export class ChangeEncoder {
  /**
   * A change by `actor` on top of `doc`'s current heads (or `deps`), with the next free operation counter, for the project
   * `doc` is of; with `key`, authored and signed by that machine.
   */
  constructor(doc, actor, { deps = A.getHeads(doc), time = 1794000000, key = null } = {}) {
    const metas = A.getChangesMetaSince(doc, [])
    this.doc = doc
    this.actor = actor
    this.deps = deps
    this.time = time
    this.key = key
    this.project = projectOf(doc)
    this.seq = metas.filter(meta => meta.actor === actor).reduce((max, meta) => Math.max(max, meta.seq), 0) + 1
    this.startOp = metas.reduce((max, meta) => Math.max(max, meta.maxOp), 0) + 1
    this.ops = []
  }

  /** The ID the next operation will have. */
  get nextId() { return `${this.startOp + this.ops.length}@${this.actor}` }

  /** Appends one operation as decodeChange describes it; returns its ID. */
  op(op) {
    const id = this.nextId
    this.ops.push({ pred: [], ...op })
    return id
  }

  /** The object ID of the top-level map `name` in the document. */
  root(name) { return A.getObjectId(this.doc[name]) }

  /**
   * Writes `value` at `where` (`{ obj, key }` for a map, `{ obj, elemId, insert }` for a list): maps and lists as
   * objects, strings as scalars, integers as `int`, other numbers as `float64`. Returns the ID of the operation that
   * wrote it (for an object, its object ID).
   */
  value(where, value, pred = []) {
    if (Array.isArray(value)) {
      const list = this.op({ action: 'makeList', ...where, pred })
      let after = '_head'
      for (const item of value) after = this.value({ obj: list, elemId: after, insert: true }, item)
      return list
    }
    if (isObject(value)) {
      const map = this.op({ action: 'makeMap', ...where, pred })
      for (const [key, item] of Object.entries(value)) this.value({ obj: map, key }, item)
      return map
    }
    if (typeof value === 'number') return this.op({ action: 'set', ...where, value, datatype: Number.isInteger(value) ? 'int' : 'float64', pred })
    return this.op({ action: 'set', ...where, value, pred })
  }

  /** The encoded change and its hash. With a key, the bytes are the change and the frame that holds its signature. */
  encode() {
    // An actor's first change names its author.
    const named = this.key && this.seq === 1 ? { extra_bytes: [1, 32, ...Buffer.from(authorOf(this.key.publicKey), 'hex')] } : {}
    const bytes = A.encodeChange({ ...named, actor: this.actor, seq: this.seq, startOp: this.startOp, time: this.time, message: this.project ?? null, deps: this.deps, ops: this.ops })
    const { hash } = A.decodeChange(bytes)
    return { bytes: this.key ? new Uint8Array(Buffer.concat([bytes, proofFrame([[hash, this.key]])])) : bytes, hash }
  }

  /** Applies the change to a copy of the document: `{ doc, hash }`. */
  apply(doc = this.doc) {
    const { bytes, hash } = this.encode()
    const [next] = A.applyChanges(A.clone(doc), [bytes])
    return { doc: next, hash }
  }
}
