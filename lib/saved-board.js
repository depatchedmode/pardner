import { Counter, ImmutableString, diff, getBackend, getChangesMetaSince, getHeads, inspectChange } from '@automerge/automerge'
import { CONFLICTS, containReads } from './workspace-schema.js'
import { BOARD_MAPS } from './workspace.js'
import { sameHeads } from './heads.js'

// The board as of an older version, and what differs between two versions, read from the document in memory without
// copying it. A copy costs seconds on a board in normal use, on the thread that answers every other request.
//
// Only Automerge's reads that are faithful at older heads are used: getAll and keys, shown so in
// test/automerge-history-reads.test.js, and materialize for one record, held against a copy of the board in
// test/workspace-wait-parity.test.js. Never getConflicts, which reads today's conflicts whatever version it is given.

/** Decode at most this many operations. Past it compare the two versions whole, which costs the same however many lie between. */
const MAX_DECODED_OPS = 4000
/** A read at old heads costs about 1 µs for each head. Past this many heads compare the two versions whole. */
const MAX_HEADS = 50
/** How many heads all reads of one saved board may look at, when it has more than MAX_HEADS, before it is copied after all. */
const MAX_HEADS_READ = 300000
const EMPTY = Object.freeze(Object.create(null))

/** One value as getAll gives it, as a view of the document at those heads holds it. */
function valueOf(read, [type, value]) {
  if (type === 'map' || type === 'list') return read('materialize', value)
  if (type === 'text') return read('text', value)
  // A view wraps these two, which makes an empty text or a zero count true where a reader tests the value itself.
  if (type === 'str') return new ImmutableString(value)
  if (type === 'counter') return new Counter(value)
  return type === 'timestamp' ? new Date(value) : value
}

/**
 * Map `object` of a saved board, read one key at a time as each is asked for and kept, so many readers share one read.
 * Its values are for lib/workspace-schema.js, which takes a plain copy of each or asks only whether it is there and true.
 */
function savedMap(read, object) {
  const held = new Map()
  let keys
  // An object never holds a key named __proto__ as its own, so a view does not either.
  const values = key => {
    if (!held.has(key)) held.set(key, key === '__proto__' ? [] : read('getAll', object, key).map(full => valueOf(read, full)))
    return held.get(key)
  }
  const conflicts = key => (values(key).length > 1 ? values(key) : undefined)
  const isKey = key => typeof key === 'string'
  const holds = key => isKey(key) && (keys ? keys.has(key) : values(key).length > 0)
  return new Proxy(Object.create(null), {
    // Automerge lists the value it picks last.
    get: (_target, key) => (key === CONFLICTS ? conflicts : isKey(key) ? values(key).at(-1) : undefined),
    has: (_target, key) => holds(key),
    ownKeys: () => [...(keys ??= new Set(read('keys', object).filter(key => key !== '__proto__')))],
    // A getter, so that listing the keys reads no value.
    getOwnPropertyDescriptor: (_target, key) => (holds(key) ? { configurable: true, enumerable: true, get: () => values(key).at(-1) } : undefined),
  })
}

/**
 * The top-level maps of the board as of `heads`, as Workspace.readable() gives them for a copy of the document at those
 * heads: records are read through SHAPES, and a map that is not one reads as empty. Use it before the document changes
 * again. It holds no copy, except when a board with very many heads is read a lot. That copy is added to `copies`, for
 * the caller to free when done reading.
 */
export function savedBoard(doc, heads, copies = []) {
  const board = Object.create(null)
  let backend = getBackend(doc), at = heads, left = heads.length > MAX_HEADS ? MAX_HEADS_READ : Infinity
  const read = (method, ...what) => {
    if ((left -= heads.length) < 0) {
      copies.push(backend = backend.fork(undefined, heads))
      at = undefined
      left = Infinity
    }
    return backend[method](...what, at)
  }
  for (const name of BOARD_MAPS) {
    let map
    const open = () => {
      const winner = read('getAll', '_root', name).at(-1)
      return winner?.[0] === 'map' ? savedMap(read, winner[1]) : EMPTY
    }
    Object.defineProperty(board, name, { enumerable: true, get: () => (map ??= open()) })
  }
  return containReads(board, [])
}

/** The changes named, each with its operations, or undefined when one holds an integer that inspectChange() refuses to read. */
function decode(doc, changes) {
  try { return changes.map(({ hash }) => inspectChange(doc, hash)) } catch { return undefined }
}

/** The keys of top-level maps that the changes between two versions wrote, by map object, or undefined when that is not certain. */
function writtenKeys(doc, before, after) {
  const later = new Set(sameHeads(getHeads(doc), after) ? [] : getChangesMetaSince(doc, after).map(({ hash }) => hash))
  const changes = getChangesMetaSince(doc, before).filter(({ hash }) => !later.has(hash))
  if (changes.reduce((sum, { startOp, maxOp }) => sum + maxOp - startOp + 1, 0) > MAX_DECODED_OPS) return undefined
  const decoded = decode(doc, changes)
  if (!decoded) return undefined
  const backend = getBackend(doc), written = new Map()
  for (const name of BOARD_MAPS) {
    const winner = backend.getAll('_root', name, after).at(-1)
    if (winner?.[0] === 'map') written.set(winner[1], { name, keys: new Set() })
  }
  const made = new Set(decoded.flatMap(({ actor, startOp, ops }) => ops.map((_, index) => `${startOp + index}@${actor}`)))
  for (const { ops } of decoded) {
    for (const { action, obj, key } of ops) {
      // What is inside a record these changes made belongs to a key already found. Pardner only ever replaces a record
      // whole: a write to the root, into an older record or to a counter is another program's, so compare the versions.
      if (made.has(obj)) continue
      if (action === 'inc' || !written.has(obj)) return undefined
      written.get(obj).keys.add(key)
    }
  }
  return written
}

/**
 * What differs between two versions in the top-level maps `names`, as `{ action, path: [map, key] }`: the same keys
 * that Automerge's diff reports. The diff reads the whole board unless it covers exactly the last change received, so
 * read the few changes between the versions instead, and use the diff when they do not tell.
 */
export function changedKeys(doc, before, after, names) {
  const written = Math.max(before.length, after.length) > MAX_HEADS ? undefined : writtenKeys(doc, before, after)
  if (!written) return diff(doc, before, after)
  const backend = getBackend(doc), found = []
  for (const [object, { name, keys }] of written) {
    if (!names.includes(name)) continue
    for (const key of [...keys].sort()) {
      // A value is known by the operation that wrote it; an object's ID is that operation.
      const [was, is] = [before, after].map(heads => backend.getAll(object, key, heads).map(full => (full.length === 2 ? full[1] : full[2])))
      if (sameHeads(was, is)) continue
      const replaced = was.at(-1) !== is.at(-1)
      // In a conflict that stays one, with the same value picked, the diff reports some changes to the others and not
      // all. A wait is told what it always was, so ask the diff.
      if (!replaced && was.length > 1 && is.length > 1) return diff(doc, before, after)
      found.push({ action: !is.length ? 'del' : replaced ? 'put' : 'conflict', path: [name, key] })
    }
  }
  return found
}
