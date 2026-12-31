import { getBackend, getChangesMetaSince, readBundle, saveBundle } from '@automerge/automerge'
import { actorRecord, canonical, digest } from './workspace-schema.js'
import { checkWrites } from './operation-writes.js'
import { BoardAt, LinearBoardCursor, historicalKeys } from './board-history.js'

// What each board change wrote (docs/PARDNER-TRUST-DESIGN.md, section 3). Activity is a log of changes, as a git log
// is a log of commits: every entry is derived from one change, and its signer is the verdict for that same change.
// Nothing shown under a signer is read from a later state of the board, and nothing is selected through an ID
// written inside the content.
//
// The derivation, precisely. Let B be the set of the board's changes and, for a change c, ops(c) its decoded
// operations; the i-th has the ID (startOp(c) + i)@actor(c). A top-level object is one that some change in B made with
// an operation on `_root`; its name is that operation's key.
//   Structure, from ops(c) only: which keys of which top-level maps c wrote (put or made a value at), which it deleted
//   or incremented, which objects outside c it wrote into, and what it wrote at `_root`.
//   Content, from Automerge only: the value at each such key is what Automerge itself reads as of c, with getAll,
//   keys and length at the heads [hash(c)] (test/automerge-history-reads.test.js pins which reads are faithful at a
//   past head). That state holds c and its ancestors and nothing later, and Automerge refuses a change whose
//   operation names an object no change has made yet, so an object c made holds exactly what c put there. A value is
//   accepted only as plain JSON: maps, lists, strings, booleans, null, finite numbers JSON holds exactly, at most
//   MAX_DEPTH deep, each key and list element with exactly one value. Keys are ordinary data, whatever their name
//   (`__proto__` included): objects are built with defineProperty, never through a setter.
//   read(c) classifies each key c wrote:
//     - a map at key K of a top-level object named `operations` is an event, with Automerge's value as of c;
//     - a map at key K of one named `membership` is a record, likewise;
//     - a value at a key of another of the board's top-level maps is a side effect (Pardner writes these), which
//       lib/operation-writes.js compares with the writes its event implies;
//     - anything else is unusual: an operation on `_root` (outside the creating change, or remaking `membership`
//       beside records), a deletion, an increment, a write into an object some other change made, a write into a
//       top-level object of an unknown name, or a value that is not a map where an event or record belongs.
//   kind(c) = creation      if c has no dependencies and wrote records and no event (the board's first change,
//                           with its genesis record; a second such change in B flags every creation),
//             operation     if c wrote exactly one event, it is well-formed (isEvent), and no record,
//             records       if c wrote no event and at least one record,
//             unrecognised  otherwise: also when a value it wrote cannot be read exactly as plain JSON (several
//                           values at one key in c's own state, a counter, bytes, a date, text, a number JSON
//                           cannot hold, nesting too deep), when c cannot be decoded, and when it is larger than
//                           this reads.
//   The entry for c is { hash(c), kind(c), its event as (K, value) or its records as [(K, value)], time(c), the keys
//   of its side effects, how they differ from what its event implies, the unusual operations it made }, and its
//   signer is the verdict for hash(c). Both are functions of c and of its ancestors, so every peer holding c derives
//   the same entry, whenever c reached it, and the entry is plain data: stored and read back, it is the same entry.
// The view (lib/activity.js) then groups entries only where their content is proven equal, and adds flags from the
// entries and the verdicts; it reads no content from anywhere else.

/**
 * Bumped when read() would derive a different entry from the same change: stored entries of other versions are read
 * again (and left where they are). 3: every list capped in an entry says how many it left out, as data. 4: an
 * operation entry is checked against the board as of its change's dependencies, and carries its one reading (`shows`).
 * 5: a value one operation wrote twice at one key (a retried request), and an Actor with several records, are read as
 * any of their values the write path could have read.
 * 6: any Actor can complete a to-do. Its recipient comes from the original request.
 * 7: check pickup declarations against the mention and prior pickup at their own heads.
 * 8: compare verdict reasons with their outcome revisions, including on branches.
 */
export const DERIVATION_VERSION = 8
/** A change with more operations than this is not decoded: it is listed for review as too large to read. */
export const MAX_CHANGE_OPS = 20000
/** Likewise a change whose encoded bytes exceed this. */
export const MAX_CHANGE_BYTES = 8 * 1024 * 1024
/** Values nested deeper than this are not read: the change is unrecognised. */
export const MAX_DEPTH = 32
/** At most this many unusual operations of each sort are described per change; the rest are counted. */
const MAX_DETAIL = 16
/** At most this many written values have the objects inside them indexed (`nested`); the rest are counted. */
const MAX_NESTED = 1000
/** The positive counts among `values`, or null when there are none: how many items capped lists left out. */
const counts = values => {
  const kept = Object.entries(values).filter(([, count]) => count > 0)
  return kept.length ? Object.fromEntries(kept) : null
}
/** The board's top-level maps that Pardner operations write side effects into. */
export const SIDE_EFFECT_MAPS = new Set(['actors', 'threads', 'threadFields', 'branchBases', 'mergedBranches', 'comments', 'commentBodies', 'deletedComments', 'todoCompletions',
  'veinLinks', 'supersededRevisions', 'mentions', 'operationRequests', 'readReceipts'])
export const EVENT_TYPES = new Set(['actor.register', 'task.create', 'task.update', 'task.resolve', 'task.handoff', 'todo.add', 'todo.complete', 'comment.add', 'comment.edit', 'comment.resolve',
  'comment.delete', 'mention.pickup', 'read.mark', 'task.link-commit', 'task.branch', 'task.merge', 'goal.create', 'goal.update', 'goal.resolve', 'vein.create',
  'vein.update', 'vein.resolve', 'task.link-vein', 'task.unlink-vein', 'task.link-issue', 'task.unlink-issue'])
const IDENTIFYING = ['operationId', 'requestId', 'type', 'actorId', 'timestamp', 'fingerprint', 'replicaId']
export const isPlainObject = value => value !== null && typeof value === 'object' && !Array.isArray(value)
/** `value[key]` when it is `value`'s own property, else undefined: a key named like an inherited property is only data. */
export const ownValue = (value, key) => (value !== null && typeof value === 'object' && Object.hasOwn(value, key) ? value[key] : undefined)
/** Sets `key` on `target` as an own data property, whatever its name: never through a setter such as __proto__. */
export function define(target, key, value) {
  Object.defineProperty(target, key, { value, enumerable: true, writable: true, configurable: true })
  return target
}

/** The largest time JavaScript dates hold, in milliseconds either side of 1970. */
const MAX_DATE_MS = 8.64e15
/** Whether `seconds` (a change's time) is a time a date can show. */
export const isShowableTime = seconds => typeof seconds === 'number' && Number.isFinite(seconds) && Math.abs(seconds * 1000) <= MAX_DATE_MS
/** A change's time as an ISO string, or null when it is no time a date can show. */
export const isoOfSeconds = seconds => (isShowableTime(seconds) ? new Date(seconds * 1000).toISOString() : null)
/** Whether `value` is a timestamp string a date can show. */
export const isShowableIso = value => typeof value === 'string' && Number.isFinite(Date.parse(value))

class Unreadable extends Error {}

/**
 * Automerge's value `full` (as getAll returns it) read at `heads`, as plain JSON, or Unreadable when it is not
 * exactly that. Every key and list element is read with getAll, so a key holding several values is found.
 */
function readValue(backend, full, heads, depth) {
  if (depth > MAX_DEPTH) throw new Unreadable('nested too deeply')
  const [type, value] = full
  switch (type) {
    case 'str': case 'boolean': return value
    case 'null': return null
    case 'int': case 'uint': case 'f64':
      if (typeof value === 'number' && Number.isFinite(value) && !Object.is(value, -0) && (type === 'f64' || Number.isSafeInteger(value))) return value
      throw new Unreadable('a number JSON cannot hold exactly')
    case 'map': {
      const out = {}
      for (const key of backend.keys(value, heads)) define(out, key, readAt(backend, value, key, heads, depth + 1))
      return out
    }
    case 'list': {
      const out = [], length = backend.length(value, heads)
      for (let index = 0; index < length; index++) out.push(readAt(backend, value, index, heads, depth + 1))
      return out
    }
    default: throw new Unreadable(`a ${type} value, which is not plain data`)
  }
}

function readAt(backend, obj, prop, heads, depth) {
  const values = backend.getAll(obj, prop, heads)
  if (values.length !== 1) throw new Unreadable(values.length ? 'several values at one key' : 'a key with no value')
  return readValue(backend, values[0], heads, depth)
}

/** The ID of the operation that wrote a value getAll returned (an object's ID is the ID of the operation that made it). */
const writerOf = full => (full.length === 2 ? full[1] : full[2])

/**
 * Reads, as of one change, what it wrote at `key` of top-level map `mapObj`. `{ kept: false }` when no value it wrote
 * is there in its own state (it deleted its own write), else the value, or why it cannot be read exactly.
 */
function readWrite(backend, mapObj, key, heads, isOwn) {
  const values = backend.getAll(mapObj, key, heads)
  if (!values.some(full => isOwn(writerOf(full)))) return { kept: false }
  if (values.length > 1) return { kept: true, reason: 'several values at one key' }
  try { return { kept: true, full: values[0], value: readValue(backend, values[0], heads, 1) } } catch (error) {
    if (error instanceof Unreadable) return { kept: true, full: values[0], reason: error.message }
    throw error
  }
}

/**
 * Where object `obj` sat as of `heads`: its path, and the value of a top-level map that holds it (the register or
 * record it is part of), so a write into it can be told apart from a write into a sibling. Null parts when not known.
 */
function placeOf(backend, obj, heads) {
  let path = null
  try { path = backend.objInfo(obj, heads)?.path ?? null } catch { path = null }
  if (!Array.isArray(path) || path.length < 2) return { path: path?.map(String) ?? null, container: null }
  const objects = (list, prop) => list.flatMap(id => backend.getAll(id, prop, heads).filter(full => full.length === 2).map(full => full[1]))
  for (const container of objects(objects(['_root'], path[0]), path[1])) {
    let frontier = [container]
    for (const prop of path.slice(2)) { frontier = objects(frontier, prop); if (frontier.length > 16) break }
    if (container === obj || frontier.includes(obj)) return { path: path.slice(0, 8).map(String), container }
  }
  return { path: path.slice(0, 8).map(String), container: null }
}

/**
 * Whether `event` has the shape Pardner writes for an operation event: the strings that identify it, a known type,
 * a timestamp a date can show, and the containers it renders from, each its own property. Only the shape: what it
 * says is shown as written.
 */
export function isEvent(event) {
  const own = field => Object.hasOwn(event, field)
  return isPlainObject(event) && IDENTIFYING.every(field => own(field) && typeof event[field] === 'string')
    && EVENT_TYPES.has(event.type) && isShowableIso(event.timestamp)
    && own('payload') && isPlainObject(event.payload) && own('result') && isPlainObject(event.result)
    && own('recordIds') && Array.isArray(event.recordIds) && event.recordIds.every(id => typeof id === 'string')
    && own('changes') && Array.isArray(event.changes) && event.changes.every(isPlainObject)
    && (!own('taskId') || typeof event.taskId === 'string')
}

/** Whether an event's operation ID is the one its own request ID and content give (lib/workspace-commands.js prepareOperation). */
export function eventIdHolds(event) {
  const fingerprint = digest(canonical({ type: event.type, actorId: event.actorId, payload: event.payload }))
  return event.fingerprint === fingerprint && event.operationId === `op-${digest(canonical([event.requestId, event.fingerprint]))}`
}

const FAST_SKIP = Symbol('fast-skip')

/**
 * Decodes a plain JSON scalar directly from a decoded Automerge `set` op, or returns `FAST_SKIP` on any non-JSON,
 * ambiguous, or unusual datatype/value so the caller falls back to `readValue()` through Automerge WASM.
 */
function readFastScalar(op) {
  if (op.datatype === undefined) {
    if (typeof op.value === 'string' || typeof op.value === 'boolean' || op.value === null) return op.value
    return FAST_SKIP
  }
  if (op.datatype === 'int') {
    // Automerge WASM returns BigInt for `uint` and for `int` equal to Number.MAX_SAFE_INTEGER, which readValue() rejects;
    // fall back to WASM for those boundaries so fast-path acceptance matches readValue() identically.
    if (typeof op.value === 'number' && Number.isSafeInteger(op.value) && op.value < Number.MAX_SAFE_INTEGER && !Object.is(op.value, -0)) return op.value
    return FAST_SKIP
  }
  if (op.datatype === 'float64') {
    if (typeof op.value === 'number' && Number.isFinite(op.value) && !Object.is(op.value, -0)) return op.value
    return FAST_SKIP
  }
  return FAST_SKIP
}

/**
 * Applies a single decoded op targeting an object freshly created by this change. Returns false on any non-trivial
 * pattern (deletions, increments, marks, non-empty pred, duplicate map keys, non-append list inserts, non-JSON types,
 * or nesting beyond MAX_DEPTH) so the owning top-level write falls back unconditionally to Automerge WASM reads.
 */
function applyOwnOp(op, opId, parent, ownNodes) {
  if (op.pred?.length || parent.depth + 1 > MAX_DEPTH) return false
  let value
  if (op.action === 'makeMap') value = {}
  else if (op.action === 'makeList') value = []
  else if (op.action === 'set') {
    value = readFastScalar(op)
    if (value === FAST_SKIP) return false
  } else return false
  if (parent.kind === 'map') {
    const fields = parent.fields ??= new Map()
    if (typeof op.key !== 'string' || op.insert || op.elemId !== undefined || fields.has(op.key)) return false
    fields.set(op.key, value)
  } else if (parent.kind === 'list') {
    if (op.insert !== true || op.elemId !== parent.tail || op.key !== undefined) return false
    parent.value.push(value)
    parent.tail = opId
  } else return false
  if (op.action === 'makeMap') ownNodes.set(opId, { kind: 'map', value, depth: parent.depth + 1, rootWrite: parent.rootWrite })
  else if (op.action === 'makeList') ownNodes.set(opId, { kind: 'list', value, depth: parent.depth + 1, tail: '_head', rootWrite: parent.rootWrite })
  return true
}

/**
 * Verifies the top-level key `(write.mapObj, write.key)` at `heads` with a single `backend.getAll` call, then reuses
 * the fast-reconstructed own-object tree for its subtree without recursive WASM calls; falls back to `readValue()`
 * on any mismatch.
 */
function readWriteFastSubtree(backend, write, heads, isOwn) {
  const values = backend.getAll(write.mapObj, write.key, heads)
  if (!values.some(full => isOwn(writerOf(full)))) return { kept: false }
  if (values.length > 1) return { kept: true, reason: 'several values at one key' }
  const full = values[0]
  const typeMatches = write.kind === 'map' ? full[0] === 'map'
    : write.kind === 'list' ? full[0] === 'list'
    : full[0] !== 'map' && full[0] !== 'list'
  if (typeMatches && writerOf(full) === write.opId) return { kept: true, full, value: write.fastValue }
  try { return { kept: true, full, value: readValue(backend, full, heads, 1) } } catch (error) {
    if (error instanceof Unreadable) return { kept: true, full, reason: error.message }
    throw error
  }
}

/**
 * The entry for one decoded change (see the derivation above), reading its values through `backend`, a document
 * that holds it. `roots` maps each top-level object made by an earlier change to `{ key, type }`; the top-level
 * objects this change makes are returned in `roots` for the next.
 */
export function readChange(change, roots, backend, options = null) {
  const { actor, startOp, ops, hash, deps = [] } = change
  const heads = [hash]
  const fast = options?.fast !== false
  const cursor = fast ? (options?.cursor ?? null) : null
  const canUseCursor = Boolean(cursor && cursor.matchesDeps(deps))
  const isOwn = opId => {
    const at = typeof opId === 'string' ? opId.indexOf('@') : -1
    const counter = at > 0 ? Number(opId.slice(0, at)) : NaN
    return at > 0 && opId.slice(at + 1) === actor && counter >= startOp && counter < startOp + ops.length
  }
  const made = [], ownRoots = new Map(), parents = new Map(), written = new Map(), foreign = new Map(), replaced = []
  const ownNodes = new Map(), dirtyTopKeys = new Set()
  const unusual = { count: 0, root: [], deleted: [], foreign: [], unknownMaps: [], notMaps: [], other: [] }
  const note = (list, item) => { unusual.count++; if (list.length < MAX_DETAIL && !list.some(entry => canonical(entry) === canonical(item))) list.push(item) }
  const creation = deps.length === 0
  const rootWrites = new Map()
  let duplicateRootWrite = false, rootHasPred = false
  for (let index = 0; index < ops.length; index++) {
    const op = ops[index], opId = `${startOp + index}@${actor}`
    const makes = String(op.action).startsWith('make')
    if (op.obj === '_root') {
      // A top-level object, whoever made it, is read as one of the board's maps, never as content of this change.
      const rootKey = String(op.key)
      if (rootWrites.has(rootKey)) duplicateRootWrite = true
      if (op.pred?.length || typeof op.key !== 'string' || op.insert || op.elemId !== undefined) rootHasPred = true
      if (makes) {
        const type = op.action === 'makeMap' ? 'map' : 'other'
        made.push([opId, rootKey, type])
        ownRoots.set(opId, { key: rootKey, type })
      }
      rootWrites.set(rootKey, op.action)
      if (!creation) note(unusual.root, { key: rootKey, action: op.action })
      continue
    }
    if (makes) parents.set(opId, op.obj)
    const root = roots.get(op.obj) ?? ownRoots.get(op.obj)
    if (!root) {
      // Inside an object this change made: content, reconstructed directly when clean or read through Automerge below.
      // Inside one another change made: unusual, and every such object is kept.
      if (!parents.has(op.obj)) { unusual.count++; foreign.set(op.obj, true) }
      else if (fast) {
        const parent = ownNodes.get(op.obj)
        if (parent) {
          if (parent.rootWrite.dirty || !applyOwnOp(op, opId, parent, ownNodes)) {
            parent.rootWrite.dirty = true
            if (makes) ownNodes.set(opId, { kind: 'dirty', rootWrite: parent.rootWrite })
          }
        }
      }
      continue
    }
    const key = String(op.key)
    const writeKey = `${op.obj}\u0000${key}`
    if (root.type !== 'map') { note(unusual.notMaps, { map: root.key, action: op.action }); continue }
    if (op.action === 'del' || op.action === 'inc') {
      dirtyTopKeys.add(writeKey)
      const prev = written.get(writeKey)
      if (prev) prev.dirty = true
      note(unusual.deleted, { map: root.key, key, action: op.action })
      continue
    }
    if ((root.key === 'operations' || root.key === 'membership')) {
      if (op.action !== 'makeMap') {
        dirtyTopKeys.add(writeKey)
        const prev = written.get(writeKey)
        if (prev) prev.dirty = true
        note(unusual.other, { map: root.key, key, action: op.action })
        continue
      }
      if (op.pred?.length) replaced.push({ map: root.key, key, pred: [...op.pred] })
    } else if (!SIDE_EFFECT_MAPS.has(root.key)) { note(unusual.unknownMaps, { map: root.key, key }); continue }
    const existing = written.get(writeKey)
    if (existing) {
      existing.dirty = true
      if (makes) ownNodes.set(opId, { kind: 'dirty', rootWrite: existing })
      continue
    }
    const write = {
      map: root.key, mapObj: op.obj, key, opId, pred: op.pred ?? [],
      dirty: !fast || dirtyTopKeys.has(writeKey) || typeof op.key !== 'string' || Boolean(op.insert) || op.elemId !== undefined,
      kind: null, fastValue: undefined,
    }
    if (!write.dirty) {
      if (op.action === 'makeMap') {
        write.kind = 'map'
        write.fastValue = {}
        ownNodes.set(opId, { kind: 'map', value: write.fastValue, depth: 1, rootWrite: write })
      } else if (op.action === 'makeList') {
        write.kind = 'list'
        write.fastValue = []
        ownNodes.set(opId, { kind: 'list', value: write.fastValue, depth: 1, tail: '_head', rootWrite: write })
      } else if (op.action === 'set') {
        const value = readFastScalar(op)
        if (value === FAST_SKIP) write.dirty = true
        else { write.kind = 'scalar'; write.fastValue = value }
      } else {
        write.dirty = true
        if (makes) ownNodes.set(opId, { kind: 'dirty', rootWrite: write })
      }
    } else if (makes) {
      ownNodes.set(opId, { kind: 'dirty', rootWrite: write })
    }
    written.set(writeKey, write)
  }
  // Warning text and the first 16 differences depend on enumeration order, including
  // nested maps. Populate each shared object in the order backend.keys would return.
  for (const node of ownNodes.values()) {
    if (!node.fields || node.rootWrite.dirty) continue
    for (const key of historicalKeys(node.fields.keys())) define(node.value, key, node.fields.get(key))
  }
  for (const obj of foreign.keys()) unusual.foreign.push({ obj, ...placeOf(backend, obj, heads) })
  // Content: each key's value as Automerge reads it as of this change (or reconstructed directly when provably clean).
  const events = [], records = [], effects = [], unreadable = [], appliedWrites = []
  const hasForeign = foreign.size > 0
  const hasUnusual = unusual.count > 0
  let allWritesCleanForCursor = !hasForeign && !hasUnusual
  // How many items each capped list leaves out, as data: stored and read back, an entry says the same.
  let unreadableMore = 0, nestedMore = 0
  for (const write of written.values()) {
    const canSkipGetAll = fast && !write.dirty && !hasForeign && !hasUnusual && (
      (ownRoots.has(write.mapObj) && !duplicateRootWrite && !rootHasPred && write.pred.length === 0) ||
      (canUseCursor && cursor.predMatches(write.map, write.mapObj, write.key, write.pred))
    )
    let read
    if (canSkipGetAll) {
      read = { kept: true, kind: write.kind, opId: write.opId, value: write.fastValue }
    } else {
      allWritesCleanForCursor = false
      read = fast && !write.dirty && !hasForeign
        ? readWriteFastSubtree(backend, write, heads, isOwn)
        : readWrite(backend, write.mapObj, write.key, heads, isOwn)
    }
    if (!read.kept) { note(unusual.deleted, { map: write.map, key: write.key, action: 'not kept' }); continue }
    if (read.reason) { if (unreadable.length < MAX_DETAIL) unreadable.push({ map: write.map, key: write.key, reason: read.reason }); else unreadableMore++; continue }
    const isMap = read.kind ? read.kind === 'map' : read.full[0] === 'map'
    const isList = read.kind ? read.kind === 'list' : read.full[0] === 'list'
    const objId = read.kind ? (isMap || isList ? read.opId : null) : (isMap || isList ? read.full[1] : null)
    if (write.map === 'operations' || write.map === 'membership') {
      ;(write.map === 'operations' ? events : records).push({ key: write.key, value: read.value, objId: isMap ? objId : null })
    } else effects.push({ map: write.map, key: write.key, value: read.value, objId })
    if (canSkipGetAll) appliedWrites.push({ map: write.map, key: write.key, writer: write.opId, value: read.value })
  }
  // A records change may make `membership` again first: a write-back after it was vandalised. It writes nothing else:
  // a side effect beside records is unusual. The board's creation writes only what a new board holds (creationOnly).
  if (!creation && records.length && !events.length) {
    unusual.root = unusual.root.filter(entry => !(entry.key === 'membership' && entry.action === 'makeMap'))
    for (const { map, key } of effects) note(unusual.other, { map, key, action: 'beside records' })
    unusual.count = unusual.root.length + unusual.deleted.length + unusual.foreign.length + unusual.unknownMaps.length + unusual.notMaps.length + unusual.other.length
  }
  const registered = creation ? creationOnly(effects, rootWrites, note, unusual) : []
  const plainRecords = records.every(record => isPlainObject(record.value))
  let kind
  if (unreadable.length) kind = 'unrecognised'
  else if (creation && records.length && !events.length && plainRecords) kind = 'creation'
  else if (creation) kind = 'unrecognised'
  else if (events.length === 1 && !records.length && isEvent(events[0].value)) kind = 'operation'
  else if (!events.length && records.length && plainRecords) kind = 'records'
  else kind = 'unrecognised'
  const entry = { v: DERIVATION_VERSION, hash, kind, time: isShowableTime(change.time) ? change.time : null, ops: ops.length }
  if (!isShowableTime(change.time)) entry.badTime = true
  if (made.length) entry.roots = made
  if (effects.length) entry.effects = effects.map(({ map, key }) => [map, key])
  // The objects this change made inside each value it wrote at a top-level map key, by operation counter, so a later
  // write into one is known to alter that value (objInfo gives no path inside a value that lost to a concurrent one).
  const nested = []
  for (const { map, key, objId } of effects) {
    if (!objId) continue
    const inside = new Set([objId])
    for (const [child, parent] of parents) if (inside.has(parent)) inside.add(child)
    inside.delete(objId)
    if (!inside.size) continue
    if (nested.length < MAX_NESTED) nested.push([map, key, Number(objId.split('@')[0]), [...inside].map(id => Number(id.split('@')[0]))])
    else nestedMore++
  }
  if (nested.length) entry.nested = nested
  if (kind === 'operation') {
    const [{ key, value: event, objId }] = events
    // The objects of the event's own tree, by operation counter, so a later write into one is known to alter it.
    const own = new Set([objId])
    for (const [child, parent] of parents) if (own.has(parent)) own.add(child)
    // Whether its operation ID is the one its own content gives, and whether its side effects are exactly the writes
    // its event implies: facts about the change, computed once.
    // ... and its one reading, which every renderer shows. What its event says about the board when it ran is read
    // as of its own dependencies: the state its write path read.
    const before = canUseCursor ? cursor.view(backend) : new BoardAt(backend, deps)
    const { mismatch, shows } = checkWrites(event, effects, { before })
    Object.assign(entry, { key, event, shows, idHolds: eventIdHolds(event), eventObjects: [...own].map(id => Number(id.split('@')[0])) })
    if (mismatch.length) entry.mismatch = mismatch
  }
  if (cursor) {
    if (canUseCursor && allWritesCleanForCursor && rootWrites.size === 0 && unusual.count === 0 && unreadable.length === 0 && replaced.length === 0 && (kind === 'operation' || kind === 'records')) {
      cursor.advance(hash, appliedWrites)
    } else if (creation && kind === 'creation' && allWritesCleanForCursor && !duplicateRootWrite && !rootHasPred && unusual.count === 0 && unreadable.length === 0 && replaced.length === 0) {
      cursor.seed(hash, ownRoots, appliedWrites)
    } else {
      cursor.reset()
    }
  }
  if (kind === 'records' || kind === 'creation') entry.records = records.map(({ key, value }) => ({ key, record: value }))
  if (kind === 'creation' && registered.length) entry.registered = registered
  if (kind === 'unrecognised') {
    // What it wrote, as Automerge reads it, so review shows it under its own signer.
    const more = counts({ events: events.length - MAX_DETAIL, records: records.length - MAX_DETAIL, unreadable: unreadableMore })
    entry.wrote = { events: events.slice(0, MAX_DETAIL).map(({ key, value }) => ({ key, value })),
      records: records.slice(0, MAX_DETAIL).map(({ key, value }) => ({ key, value })),
      ...(unreadable.length ? { unreadable } : {}), ...(ops.length ? {} : { empty: true }), ...(more ? { more } : {}) }
  }
  if (replaced.length) entry.replaced = replaced.slice(0, MAX_DETAIL)
  const more = counts({ replaced: replaced.length - MAX_DETAIL, nested: nestedMore })
  if (more) entry.more = more
  if (unusual.count) entry.unusual = Object.fromEntries(Object.entries(unusual).filter(([, list]) => (Array.isArray(list) ? list.length : list)))
  return entry
}

/** The root keys the board's creation writes (lib/workspace-schema.js createWorkspaceData), each with its kind of value. */
const CREATION_ROOT = { schemaVersion: 'set', workspaceId: 'set', name: 'set', created_at: 'set', membership: 'makeMap', actors: 'makeMap', operations: 'makeMap',
  ...Object.fromEntries([...SIDE_EFFECT_MAPS].filter(map => map !== 'actors').map(map => [map, 'makeMap'])) }

/**
 * The board's creation writes the root keys a new board holds, its genesis record, and the Actors it starts with;
 * anything else it writes is unusual. Returns the Actors it registered, as written.
 */
function creationOnly(effects, rootWrites, note, unusual) {
  for (const [key, action] of rootWrites) if (!Object.hasOwn(CREATION_ROOT, key) || CREATION_ROOT[key] !== action) note(unusual.other, { key, action, beside: 'creation' })
  const registered = []
  for (const { map, key, value } of effects) {
    if (map === 'actors' && isActorRecord(value) && value.id === key) registered.push(value)
    else note(unusual.other, { map, key, action: 'beside creation' })
  }
  return registered
}

function isActorRecord(value) {
  try { return canonical(actorRecord(value)) === canonical(value) } catch { return false }
}

/** The entry for a change too large to decode: listed for review with what is known without reading it. */
export function oversizedEntry(meta, bytes = null) {
  return { v: DERIVATION_VERSION, hash: meta.hash, kind: 'unrecognised', time: isShowableTime(meta.time) ? meta.time : null, ...(isShowableTime(meta.time) ? {} : { badTime: true }),
    ops: meta.maxOp - meta.startOp + 1, oversized: true, ...(bytes ? { bytes } : {}) }
}

/** The entry for a change that could not be decoded or read: listed for review, with why. One change never stops the rest. */
export function unreadableEntry(meta, error) {
  return { v: DERIVATION_VERSION, hash: meta.hash, kind: 'unrecognised', time: isShowableTime(meta.time) ? meta.time : null, ...(isShowableTime(meta.time) ? {} : { badTime: true }),
    ops: meta.maxOp - meta.startOp + 1, wrote: { events: [], records: [], unreadable: [{ reason: `could not be read: ${String(error?.message ?? error).slice(0, 200)}` }] } }
}

/** Whether an entry is one well-formed operation that wrote only new values at keys of the board's maps: its `effects` and its event name them all. */
export const isPlainOperation = entry => entry?.kind === 'operation' && !entry.unusual && !entry.replaced?.length

/** What the records written by remembered changes may hold together, in characters. An ordinary operation costs under 2,000. */
export const WRITTEN_BUDGET = 2 ** 21
/** What each ID costs besides its characters. */
const WRITTEN_ID_COST = 64

/** The IDs of the records that some plain operations wrote, up to WRITTEN_BUDGET: any member can write long keys, or many. */
export class WrittenRecords extends Set {
  cost = 0

  /**
   * Adds every record whose stored data the operation of `entry` wrote. Each key starts with the ID of the record it
   * belongs to (`<id>`, `<id>:<field>`, `<id>:<field>:<revision>`); an ID can hold a colon, so every prefix is added.
   * False when what it wrote is not known, and this set is then incomplete: the budget is spent, or the entry names
   * nothing. Every operation writes its request ID beside its event, so an entry without `effects` is damaged.
   */
  addEntry(entry) {
    if (!Array.isArray(entry.effects) || !entry.effects.length) return false
    for (const effect of entry.effects) {
      if (!Array.isArray(effect) || typeof effect[1] !== 'string') return false
      const key = effect[1]
      for (let at = key.indexOf(':'); at !== -1; at = key.indexOf(':', at + 1)) if (!this.spend(key.slice(0, at))) return false
      if (!this.spend(key)) return false
    }
    return true
  }

  // An ID already held costs the same again, so the budget bounds the work as well as the memory.
  spend(id) {
    this.cost += id.length + WRITTEN_ID_COST
    if (this.cost > WRITTEN_BUDGET) return false
    this.add(id)
    return true
  }
}

/** Whether a stored entry has the shape this version derives. */
export function isStoredEntry(entry, hash) {
  return isPlainObject(entry) && entry.v === DERIVATION_VERSION && entry.hash === hash && ['creation', 'operation', 'records', 'unrecognised'].includes(entry.kind)
    && (entry.kind !== 'operation' || (typeof entry.key === 'string' && isPlainObject(entry.event)))
    && (entry.records === undefined || Array.isArray(entry.records))
    && (entry.roots === undefined || isStoredRoots(entry.roots))
}

export const isStoredRoots = roots => Array.isArray(roots) && roots.every(root => Array.isArray(root) && root.length === 3 && root.every(part => typeof part === 'string'))
export const recordIdsOf = entry => (entry.records ?? []).map(({ key, record }) => typeof record?.recordId === 'string' ? record.recordId : key)

export class DamagedDerivation extends Error {
  constructor(hash, cause) {
    super(`Cannot read the stored derivation for ${hash}`, { cause })
    this.hash = hash
  }
}

/**
 * Derives and keeps the entry of every board change: incrementally, in slices bounded by operations and time, never by
 * a count of changes, and resumable, since each entry is stored under its change hash (which never changes) as it is
 * derived. A reopened replica derives the changes it has no entry for.
 *
 * The bounds of one slice, exactly. One change is derived whole (its decoding, its values and its write check cannot
 * be split), so each slice derives at least one change, and:
 *   - operations: the changes it derives hold at most `opsPerSlice` operations together, unless the first alone holds
 *     more; that one is derived on its own, and holds at most MAX_CHANGE_OPS (a larger one is not decoded: it becomes
 *     an entry of its own without being read). It decodes at most one bundle first: at most 500 changes and
 *     `opsPerSlice` operations, or that one change alone;
 *   - time: it starts no change once `msPerSlice` has passed, so it lasts at most `msPerSlice` plus the time of one
 *     bundle's decoding and one change's derivation. That last term has no bound in milliseconds: it grows with the
 *     change (at most MAX_CHANGE_OPS operations and MAX_CHANGE_BYTES bytes, values at most MAX_DEPTH deep) and with
 *     what its write check reads of the board as of its dependencies (the alternatives of each field it writes, every
 *     Actor for a comment's @handles). scripts/signing-benchmark.js reports the longest slice of a first full check.
 * A caller that passes `ms: Infinity` (a local change, or a small batch received, derived at once when every pending
 * change fits in `opsPerSlice`) is bounded by operations alone.
 */
export class ChangeLog {
  constructor({ board, store = null, opsPerSlice = 2000, msPerSlice = 10, onEntry = () => {}, onDamage, now = () => performance.now(), fast = true }) {
    Object.assign(this, { board, store, opsPerSlice, msPerSlice, onEntry, now, fast })
    this.entries = new DerivedEntries(store, onDamage)
    this.roots = new Map()
    this.recordWriters = new Map()
    this.recordIds = new Map()
    // Changes with no entry yet, in the order they were indexed (causal order), with their operation counts: the
    // ones before `cursor` are done.
    this.pending = []
    this.cursor = 0
    this.pendingOps = 0
    this.queued = new Set()
    // Changes decoded in a bundle but not derived yet, because a slice ran out of time first.
    this.decoded = new Map()
    this.unsaved = []
    this.linearCursor = fast ? new LinearBoardCursor() : null
    this.version = 0
  }

  /** Loads stored entries for the changes `metas` lists; returns the hashes still to derive. */
  load(metas) {
    const wanted = new Set(metas.map(meta => meta.hash))
    try {
      if (this.store?.derivedKeys) {
        for (const [hash, roots, ids] of this.store.derivedKeys()) {
          if (!wanted.has(hash)) continue
          this.entries.set(hash, undefined)
          this.indexMetadata(hash, roots, ids)
        }
      } else {
        for (const [hash, entry] of this.store?.derivedEntries?.(wanted) ?? []) {
          if (!wanted.has(hash) || !isStoredEntry(entry, hash)) continue
          this.entries.set(hash, entry)
          this.indexMetadata(hash, entry.roots ?? [], recordIdsOf(entry))
        }
      }
    } finally {
      this.note(metas)
      this.version++
    }
  }

  indexMetadata(hash, roots, ids) {
    for (const [objId, key, type] of roots) this.roots.set(objId, { key, type })
    if (ids.length) this.recordIds.set(hash, ids)
    for (const id of ids) {
      if (!this.recordWriters.has(id)) this.recordWriters.set(id, [])
      this.recordWriters.get(id).push(hash)
    }
  }

  rederive(meta) {
    const { hash } = meta
    this.entries.delete(hash)
    for (const id of this.recordIds.get(hash) ?? []) this.recordWriters.set(id, this.recordWriters.get(id).filter(writer => writer !== hash))
    this.recordIds.delete(hash)
    this.linearCursor?.reset()
    this.note([meta])
    this.version++
  }

  /** Queues every change in `metas` that has no entry. */
  note(metas) {
    for (const meta of metas) {
      if (this.entries.has(meta.hash) || this.queued.has(meta.hash)) continue
      this.queued.add(meta.hash)
      const ops = meta.maxOp - meta.startOp + 1
      this.pending.push({ hash: meta.hash, ops, meta })
      this.pendingOps += ops
    }
  }

  get complete() { return this.cursor >= this.pending.length }
  get remaining() { return this.pending.length - this.cursor }

  /**
   * Derives pending changes, in order, one at a time (always at least one), and stops before a change that would take
   * the slice past its operation budget or once its time budget is used: both are checked before every change after
   * the first (see the class for the exact bounds). A change too large to decode, or one that cannot be decoded or
   * read, becomes an entry of its own. Returns how many were derived.
   */
  slice({ ops: budget = this.opsPerSlice, ms = this.msPerSlice } = {}) {
    const started = this.now()
    let derived = 0, used = 0, backend = null
    while (!this.complete && (derived === 0 || (used + this.pending[this.cursor].ops <= budget && this.now() - started < ms))) {
      const item = this.pending[this.cursor]
      if (item.ops <= MAX_CHANGE_OPS && !this.decoded.has(item.hash)) this.decodeFrom(this.cursor, budget)
      const change = this.decoded.get(item.hash)
      this.decoded.delete(item.hash)
      let entry
      if (item.ops > MAX_CHANGE_OPS) { this.linearCursor?.reset(); entry = oversizedEntry(item.meta) }
      else if (change.oversized) { this.linearCursor?.reset(); entry = oversizedEntry(item.meta, change.bytes) }
      else if (change.error) { this.linearCursor?.reset(); entry = unreadableEntry(item.meta, change.error) }
      else {
        backend ??= getBackend(this.board.doc())
        try { entry = readChange(change, this.roots, backend, { cursor: this.linearCursor, fast: this.fast }) } catch (error) {
          this.linearCursor?.reset()
          entry = unreadableEntry(item.meta, error)
        }
      }
      this.add(entry)
      this.cursor++
      this.queued.delete(item.hash)
      this.pendingOps -= item.ops
      derived++
      used += item.ops
    }
    if (this.cursor > 1024 && this.cursor * 2 > this.pending.length) { this.pending = this.pending.slice(this.cursor); this.cursor = 0 }
    // Keep the cursor across slices, never alongside a completed Activity index.
    if (this.complete) this.linearCursor?.reset()
    if (derived) this.version++
    return derived
  }

  /**
   * Decodes the pending changes from `start` in one bundle: up to 500 changes or `budget` operations (at least one),
   * stopping before a change too large to decode. A bundle too large in bytes, or one Automerge cannot decode, is
   * decoded one change at a time, so the change at fault is found and every other is read.
   */
  decodeFrom(start, budget) {
    const window = []
    let ops = 0
    for (let index = start; index < this.pending.length; index++) {
      const item = this.pending[index]
      if (item.ops > MAX_CHANGE_OPS || (window.length && (ops + item.ops > budget || window.length >= 500))) break
      window.push(item)
      ops += item.ops
    }
    const doc = this.board.doc()
    const one = item => {
      try {
        const bytes = saveBundle(doc, [item.hash])
        if (bytes.length > MAX_CHANGE_BYTES) return { oversized: true, bytes: bytes.length }
        return readBundle(bytes).changes.find(change => change.hash === item.hash) ?? { error: new Error('the change is not in its own bundle') }
      } catch (error) { return { error } }
    }
    let changes = null
    if (window.length > 1) {
      try {
        const bytes = saveBundle(doc, window.map(item => item.hash))
        if (bytes.length <= MAX_CHANGE_BYTES) changes = new Map(readBundle(bytes).changes.map(change => [change.hash, change]))
      } catch { changes = null }
    }
    for (const item of window) this.decoded.set(item.hash, changes?.get(item.hash) ?? one(item))
  }

  add(entry) {
    this.entries.set(entry.hash, entry)
    this.indexMetadata(entry.hash, entry.roots ?? [], recordIdsOf(entry))
    this.unsaved.push([entry.hash, entry])
    this.onEntry(entry.hash)
  }

  /** Stores the entries derived since the last save, in one transaction; a lost save only means deriving them again. */
  save() {
    if (!this.unsaved.length || !this.store?.addDerived) { this.unsaved.length = 0; return }
    const rows = this.unsaved.splice(0)
    try {
      this.store.addDerived(rows)
      if (this.store.derivedEntry) for (const [hash] of rows) this.entries.set(hash, undefined)
    } catch (error) { this.unsaved = rows.concat(this.unsaved); throw error }
  }
}

// Keep hash membership and root metadata resident, with bodies read on demand.
class DerivedEntries extends Map {
  constructor(store, onDamage) {
    super()
    this.store = store
    this.onDamage = onDamage
  }

  get(hash) {
    try { return super.get(hash) ?? (this.has(hash) ? this.store.derivedEntry(hash) : undefined) } catch (error) {
      if (!(error instanceof DamagedDerivation) || !this.onDamage) throw error
      this.onDamage(error)
      return undefined
    }
  }
  *values() { for (const [, entry] of this.entries()) yield entry }
  *entries() {
    for (const hash of this.keys()) {
      const entry = this.get(hash)
      if (entry) yield [hash, entry]
    }
  }
  [Symbol.iterator]() { return this.entries() }
}

/** Every change's entry for a whole document at once, in memory: for tests and one-off checks. */
export function deriveAll(doc, { fast = true } = {}) {
  const log = new ChangeLog({ board: { doc: () => doc }, opsPerSlice: Infinity, msPerSlice: Infinity, fast })
  log.note(getChangesMetaSince(doc, []))
  while (!log.complete) log.slice()
  return log.entries
}
