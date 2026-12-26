import { diff, getBackend, getChangesMetaSince, getHeads, hasHeads } from '@automerge/automerge'
import { BOARD_READER, compactOpenTask, isOpenWork, newlyAssigned, openWorkCandidates } from './work-read.js'
import { sameHeads } from './heads.js'
import {
  OUTCOMES, OperationError, RECORDS, SHAPES, fieldKey, identifier, linkActive, object, plain, recordOf, requireValue, resolveActor, storedRecord,
  supersededRevisionKey, taskState, threadKind, veinLinkKey,
} from './workspace-schema.js'
import { decodeBoardVersion, encodeBoardVersion, validateWaitTimeout } from './board-version.js'

const MAX_READ_DEPTH = 32
const ELIGIBILITY_CACHE_MAX = 8
const FAST_SCAN_MAX_CHANGES = 64
const FAST_SCAN_MAX_OPS = 4000
const WATCHED_ROOTS = new Set(['threads', 'threadFields', 'veinLinks', 'supersededRevisions', 'comments', 'mentions'])
const IGNORED_ROOTS = new Set(['membership', 'actors', 'branchBases', 'mergedBranches', 'commentBodies', 'deletedComments', 'todoCompletions', 'operations', 'operationRequests', 'readReceipts'])

const isPlainObject = value => value !== null && typeof value === 'object' && !Array.isArray(value)
const headsKey = heads => JSON.stringify(heads ?? null)
const scopeKey = ({ goal, vein }) => `${goal ?? ''}\u0000${vein ?? ''}`

const KINDS = {
  key: { is: value => typeof value === 'string' },
  text: { is: value => typeof value === 'string', empty: () => '' },
  textOrNull: { is: value => value === null || typeof value === 'string', empty: () => null },
  number: { is: value => Number.isFinite(value) || (typeof value === 'string' && /^-?\d+$/.test(value)), empty: () => 0 },
  boolean: { is: value => typeof value === 'boolean', empty: () => false },
  texts: { is: value => Array.isArray(value) && value.every(item => typeof item === 'string'), empty: () => [] },
  outcome: { is: value => value === null || OUTCOMES.includes(value), empty: () => null },
  map: { is: isPlainObject, empty: () => ({}) },
  changes: { is: value => Array.isArray(value) && value.every(item => isPlainObject(item) && typeof item.field === 'string'), empty: () => [] },
  branch: { is: value => isPlainObject(value) && typeof value.parentId === 'string' && typeof value.name === 'string', empty: () => undefined },
}

function defineProp(target, key, value) {
  Object.defineProperty(target, key, { value, enumerable: true, writable: true, configurable: true })
  return target
}

/**
 * Reads an Automerge value returned by `backend.getAll(..., heads)` as plain JSON without
 * cloning the document or calling `backend.materialize` (which mishandles `__proto__` keys).
 */
function readAutomergeValue(backend, full, heads, depth = 0) {
  if (!full || depth > MAX_READ_DEPTH) return undefined
  const [type, value] = full
  switch (type) {
    case 'str':
    case 'boolean':
      return value
    case 'null':
      return null
    case 'int':
    case 'uint':
    case 'counter':
      return typeof value === 'bigint' ? value.toString() : Object.is(value, -0) ? 0 : value
    case 'f64':
      return Number.isFinite(value) ? (Object.is(value, -0) ? 0 : value) : null
    case 'timestamp':
    case 'bytes':
      return plain(value)
    case 'text':
      return backend.text(value, heads)
    case 'map': {
      const out = {}
      for (const key of backend.keys(value, heads)) {
        const winner = backend.getAll(value, key, heads).at(-1)
        if (!winner) continue
        const child = readAutomergeValue(backend, winner, heads, depth + 1)
        if (child !== undefined) defineProp(out, key, child)
      }
      return out
    }
    case 'list': {
      const len = backend.length(value, heads)
      const out = new Array(len)
      for (let index = 0; index < len; index++) {
        const winner = backend.getAll(value, index, heads).at(-1)
        out[index] = winner ? readAutomergeValue(backend, winner, heads, depth + 1) : null
      }
      return out
    }
    default:
      return undefined
  }
}

/** Contained shape validation matching lib/workspace-schema.js readStored() on a readable view. */
function readShape(shape, value) {
  if (!isPlainObject(value)) return undefined
  const read = { ...value }
  for (const [name, spec] of Object.entries(shape)) {
    const optional = spec.endsWith('?')
    const kind = KINDS[optional ? spec.slice(0, -1) : spec]
    const held = Object.hasOwn(value, name) ? value[name] : undefined
    if ((optional && held === undefined) || kind.is(held)) continue
    if (spec === 'key') return undefined
    const empty = kind.empty()
    if (empty === undefined) delete read[name]
    else read[name] = empty
  }
  return read
}

/**
 * Head-scoped read adapter over Automerge's faithful history APIs (`getAll`, `keys`, `length`, `text`).
 * Implements the BOARD_READER protocol so open-work, assignment, and record scans read exact state
 * and conflicts at past `heads` without `clone(view(doc, heads))`.
 */
class HeadBoard {
  constructor(doc, heads) {
    this[BOARD_READER] = true
    this.backend = getBackend(doc)
    this.heads = heads
    this.rootMaps = new Map()
    this.recordCache = new Map()
    this.threadIdsByKind = null
    this.cachedVeinLinkKeys = null
  }

  rootMap(name) {
    if (this.rootMaps.has(name)) return this.rootMaps.get(name)
    const winner = this.backend.getAll('_root', name, this.heads).at(-1)
    const objId = winner?.[0] === 'map' ? winner[1] : null
    this.rootMaps.set(name, objId)
    return objId
  }

  recordIds(kind) {
    if (!this.threadIdsByKind) {
      this.threadIdsByKind = { task: [], goal: [], vein: [] }
      const mapId = this.rootMap('threads')
      if (mapId) {
        for (const id of this.backend.keys(mapId, this.heads)) {
          const idKind = threadKind(id)
          if (idKind) this.threadIdsByKind[idKind].push(id)
        }
      }
    }
    return this.threadIdsByKind[kind] ?? []
  }

  storedRecord(kind, mapName, id) {
    const mapId = this.rootMap(mapName)
    const winner = mapId ? this.backend.getAll(mapId, id, this.heads).at(-1) : undefined
    requireValue(winner !== undefined, `${kind} not found: ${id}`, 'NOT_FOUND')
    const record = readShape(SHAPES[kind], readAutomergeValue(this.backend, winner, this.heads))
    requireValue(record !== undefined, `${kind} ${id} can’t be read`, 'UNREADABLE', { kind, id })
    return record
  }

  recordOf(kind, id) {
    const cacheKey = `${kind}\u0000${id}`
    const cached = this.recordCache.get(cacheKey)
    if (cached) {
      if (cached.error) throw cached.error
      return cached.record
    }
    try {
      const { collection, label } = RECORDS[kind]
      identifier(id, `${label} ID`)
      requireValue(threadKind(id) === kind, `${label} not found: ${id}`, 'NOT_FOUND')
      const record = this.storedRecord(kind, collection, id)
      this.recordCache.set(cacheKey, { record, error: null })
      return record
    } catch (error) {
      if (error instanceof OperationError) this.recordCache.set(cacheKey, { record: null, error })
      throw error
    }
  }

  holds(kind, id) {
    try { this.recordOf(kind, id); return true } catch (error) {
      if (error instanceof OperationError) return false
      throw error
    }
  }

  isSuperseded(key, operationId) {
    const supMap = this.rootMap('supersededRevisions')
    if (!supMap) return false
    const winner = this.backend.getAll(supMap, supersededRevisionKey(key, operationId), this.heads).at(-1)
    if (!winner) return false
    if (winner[0] === 'boolean') return winner[1]
    return Boolean(readAutomergeValue(this.backend, winner, this.heads))
  }

  alternatives(mapName, key, shape) {
    const mapId = this.rootMap(mapName)
    if (!mapId) return { choices: [], preferredOpId: undefined }
    const entries = this.backend.getAll(mapId, key, this.heads)
    if (!entries.length) return { choices: [], preferredOpId: undefined }
    const byId = new Map()
    let preferredOpId
    for (let index = 0; index < entries.length; index++) {
      const raw = readAutomergeValue(this.backend, entries[index], this.heads)
      if (index === entries.length - 1 && isPlainObject(raw) && Object.hasOwn(raw, 'operationId')) {
        preferredOpId = raw.operationId
      }
      const read = readShape(shape, raw)
      if (read === undefined) continue
      if (this.isSuperseded(key, read.operationId)) continue
      byId.set(read.operationId, read)
    }
    const choices = [...byId.keys()].sort().map(id => byId.get(id))
    return { choices, preferredOpId }
  }

  recordAlternatives(kind, id, field) {
    this.recordOf(kind, id)
    return this.alternatives(RECORDS[kind].container, fieldKey(id, field), SHAPES[`${kind}.${field}`]).choices
  }

  recordValues(kind, id, field) {
    return this.recordAlternatives(kind, id, field).map(choice => choice.value)
  }

  selectedTitle(kind, id) {
    this.recordOf(kind, id)
    const { choices, preferredOpId } = this.alternatives(RECORDS[kind].container, fieldKey(id, 'title'), SHAPES[`${kind}.title`])
    const selected = choices.find(record => record.operationId === preferredOpId) ?? choices.at(-1)
    return selected ? selected.value : ''
  }

  veinLinkKeys() {
    if (this.cachedVeinLinkKeys === null) {
      const mapId = this.rootMap('veinLinks')
      this.cachedVeinLinkKeys = mapId ? this.backend.keys(mapId, this.heads) : []
    }
    return this.cachedVeinLinkKeys
  }

  linkActive(taskId, veinId) {
    const key = veinLinkKey(taskId, veinId)
    return linkActive(this.alternatives('veinLinks', key, SHAPES.link).choices)
  }
}

function readBoardRecord(board, kind, map, key) {
  return board[BOARD_READER] ? board.storedRecord(kind, map, key) : storedRecord(board, kind, map, key)
}

// A task edit or link can affect that task only. A change to a vein, a goal,
// or an entire map can change the eligibility of any number of linked tasks.
function affectedTasks(patches) {
  const ids = new Set()
  for (const { path: [map, key] } of patches) {
    if (!['threads', 'threadFields', 'veinLinks', 'supersededRevisions'].includes(map)) continue
    const id = key?.split(':', 1)[0]
    if (threadKind(id) !== 'task') return undefined
    ids.add(id)
  }
  return ids
}

// Only a change to a task's own fields can assign or reopen it, wherever its veins and goals stand.
function changedTasks(patches) {
  const ids = new Set()
  for (const { path: [map, key] } of patches) {
    if (map !== 'threadFields' && map !== 'supersededRevisions') continue
    if (key === undefined) return undefined
    const id = key.split(':', 1)[0]
    if (threadKind(id) === 'task') ids.add(id)
  }
  return ids
}

function summarizePatches(patches) {
  const addedKeys = { comments: new Set(), mentions: new Set() }
  for (const patch of patches) {
    if (patch.action === 'put' && patch.path.length === 2 && (patch.path[0] === 'comments' || patch.path[0] === 'mentions')) {
      addedKeys[patch.path[0]].add(patch.path[1])
    }
  }
  const affected = affectedTasks(patches)
  return {
    addedKeys,
    affected,
    affectedKey: affected === undefined ? '*' : [...affected].sort().join(','),
    changed: changedTasks(patches),
  }
}

/**
 * Computes the touched keys between `before` and `after` for watched maps.
 * Automerge's `diff(doc, before, after)` scans the whole document whenever `after !== HEAD`
 * (such as during a write burst) or across multiple commits. Decoding just the bounded set
 * of changes in `H(after) \ H(before)` via `backend.getDecodedChangeByHash` avoids that full
 * history scan while falling back to `diff()` on non-ancestor transitions, top-level map
 * replacements, foreign nested edits, or large batches.
 */
function summarizeTransition(doc, backend, before, after, afterIsHead, unsavedHashes) {
  const sinceBefore = getChangesMetaSince(doc, before)
  // Single-change diff directly at HEAD hits Automerge's incremental fast path (< 0.1 ms).
  if (afterIsHead && sinceBefore.length <= 1) return summarizePatches(diff(doc, before, after))

  const afterUnsaved = unsavedHashes ?? (afterIsHead ? new Set() : new Set(getChangesMetaSince(doc, after).map(change => change.hash)))
  const sinceBeforeSet = new Set(sinceBefore.map(change => change.hash))
  // Verify `before` is an ancestor of `after`: H(doc)\H(after) must be a subset of H(doc)\H(before).
  for (const hash of afterUnsaved) {
    if (!sinceBeforeSet.has(hash)) return summarizePatches(diff(doc, before, after))
  }
  const between = sinceBefore.filter(change => !afterUnsaved.has(change.hash))
  if (between.length > FAST_SCAN_MAX_CHANGES) return summarizePatches(diff(doc, before, after))
  let totalOps = 0
  for (const meta of between) {
    totalOps += meta.maxOp - meta.startOp + 1
    if (totalOps > FAST_SCAN_MAX_OPS) return summarizePatches(diff(doc, before, after))
  }

  const watchedMapIds = new Map()
  const ignoredMapIds = new Set()
  for (const name of WATCHED_ROOTS) {
    for (const [type, id] of backend.getAll('_root', name, after)) if (type === 'map') watchedMapIds.set(id, name)
    for (const [type, id] of backend.getAll('_root', name, before)) if (type === 'map') watchedMapIds.set(id, name)
  }
  for (const name of IGNORED_ROOTS) {
    for (const [type, id] of backend.getAll('_root', name, after)) if (type === 'map') ignoredMapIds.add(id)
    for (const [type, id] of backend.getAll('_root', name, before)) if (type === 'map') ignoredMapIds.add(id)
  }

  const addedKeys = { comments: new Set(), mentions: new Set() }
  let affected = new Set()
  let changed = new Set()

  for (const meta of between) {
    const decoded = backend.getDecodedChangeByHash(meta.hash)
    if (!decoded) return summarizePatches(diff(doc, before, after))
    const { actor, startOp, ops } = decoded
    const ownObjs = new Set()
    for (let index = 0; index < ops.length; index++) {
      const op = ops[index]
      if (String(op.action).startsWith('make')) ownObjs.add(`${startOp + index}@${actor}`)
      if (op.obj === '_root') {
        if (WATCHED_ROOTS.has(op.key)) return summarizePatches(diff(doc, before, after))
        continue
      }
      const map = watchedMapIds.get(op.obj)
      if (map !== undefined) {
        const key = typeof op.key === 'string' ? op.key : undefined
        if (map === 'comments' || map === 'mentions') {
          if (op.action !== 'del' && key !== undefined) addedKeys[map].add(key)
        } else {
          if (affected !== undefined) {
            const id = key?.split(':', 1)[0]
            if (threadKind(id) !== 'task') affected = undefined
            else affected.add(id)
          }
          if ((map === 'threadFields' || map === 'supersededRevisions') && changed !== undefined) {
            if (key === undefined) changed = undefined
            else {
              const id = key.split(':', 1)[0]
              if (threadKind(id) === 'task') changed.add(id)
            }
          }
        }
        continue
      }
      if (ignoredMapIds.has(op.obj) || ownObjs.has(op.obj)) continue
      // Foreign mutation into a pre-existing nested object: fall back to exact Automerge diff.
      return summarizePatches(diff(doc, before, after))
    }
  }

  return {
    addedKeys,
    affected,
    affectedKey: affected === undefined ? '*' : [...affected].sort().join(','),
    changed,
  }
}

// Comments and mentions have stable metadata keys. Deleting a comment or removing a mention edits other maps.
// Report new keys only, so a replay or a merge that picks a different copy of the same record does not wake a wait.
function addedRecords(pass, diffState, kind) {
  if (diffState.added.has(kind)) return diffState.added.get(kind)
  const map = `${kind}s`
  const keys = diffState.summary.addedKeys[map]
  if (!keys.size) {
    diffState.added.set(kind, [])
    return []
  }
  // Only the previous key's presence matters. Automerge's winning map comes last.
  // Avoid materializing two entire boards on every mention of any Actor.
  const backend = pass.backend()
  const previous = backend.getAll('_root', map, diffState.before).at(-1)
  const board = pass.afterBoard()
  const records = []
  for (const key of keys) {
    if (previous?.[0] === 'map' && backend.getAll(previous[1], key, diffState.before).length) continue
    try {
      const record = readBoardRecord(board, kind, map, key)
      if (record.id === key) records.push(record)
    } catch (error) {
      if (!['NOT_FOUND', 'UNREADABLE'].includes(error.code)) throw error
    }
  }
  diffState.added.set(kind, records)
  return records
}

/**
 * Shared per-pass cache for one `onPersist` tick (or one standalone check):
 * avoids recomputing transition summaries, `workspace.readable`, head-scoped board readers,
 * `goalVeinSet` / `veinLinks` scans, `openWorkCandidates`, `compactOpenTask`,
 * `addedRecords`, and `newlyAssigned` across concurrent waiters.
 */
function createPass(workspace, doc, after, initialReadable = null) {
  const nowHeads = getHeads(doc)
  const afterIsHead = sameHeads(nowHeads, after)
  const afterKey = headsKey(after)
  let cachedBackend = null
  let cachedReadable = initialReadable
  let cachedAfterBoard = null
  let cachedUnsaved = null
  const diffs = new Map()
  const openWorkCache = { goalVeins: new Map(), veinOpen: new Map(), activeVeins: new Map(), veinLinkKeys: undefined }
  const openWorkResults = new Map()
  const compactTasks = new Map()
  const assignmentResults = new Map()

  const pass = {
    doc,
    after,
    afterIsHead,
    afterKey,
    backend() {
      cachedBackend ??= getBackend(doc)
      return cachedBackend
    },
    readable() {
      cachedReadable ??= workspace.readable(doc).view
      return cachedReadable
    },
    afterBoard() {
      if (cachedAfterBoard === null) {
        cachedAfterBoard = afterIsHead ? pass.readable() : new HeadBoard(doc, after)
      }
      return cachedAfterBoard
    },
    unsavedHashes() {
      if (cachedUnsaved === null) {
        cachedUnsaved = afterIsHead ? new Set() : new Set(getChangesMetaSince(doc, after).map(change => change.hash))
      }
      return cachedUnsaved
    },
    diffState(before) {
      const beforeKey = headsKey(before)
      let entry = diffs.get(beforeKey)
      if (!entry) {
        const summary = summarizeTransition(doc, pass.backend(), before, after, afterIsHead, afterIsHead ? null : pass.unsavedHashes())
        entry = {
          before,
          beforeKey,
          summary,
          added: new Map(),
          earlierMaps: null,
        }
        diffs.set(beforeKey, entry)
      }
      return entry
    },
    openWorkCandidates(scope, affected, affectedKey) {
      const key = `${scopeKey(scope)}\u0000${afterKey}\u0000${affectedKey}`
      let candidates = openWorkResults.get(key)
      if (!candidates) {
        candidates = Array.from(openWorkCandidates(pass.afterBoard(), scope, affected, openWorkCache))
        openWorkResults.set(key, candidates)
      }
      return candidates
    },
    compactOpenTask(candidate) {
      let task
      if (compactTasks.has(candidate.id)) {
        task = compactTasks.get(candidate.id)
      } else {
        task = compactOpenTask(pass.afterBoard(), candidate)
        compactTasks.set(candidate.id, task)
      }
      return task ? { ...task, veinIds: [...task.veinIds] } : undefined
    },
    assignments(actorId, diffState) {
      const key = `${actorId}\u0000${diffState.beforeKey}`
      let events = assignmentResults.get(key)
      if (!events) {
        const ids = diffState.summary.changed
        if (ids?.size === 0) {
          events = []
        } else {
          const backend = pass.backend()
          diffState.earlierMaps ??= backend.getAll('_root', 'threadFields', diffState.before).filter(([type]) => type === 'map')
          const maps = diffState.earlierMaps
          const earlier = (id, field) => {
            const seen = new Set()
            const fKey = fieldKey(id, field)
            for (const [, map] of maps) {
              for (const [type, record] of backend.getAll(map, fKey, diffState.before)) {
                if (type !== 'map') continue
                const opId = backend.getAll(record, 'operationId', diffState.before).at(-1)
                seen.add(opId ? readAutomergeValue(backend, opId, diffState.before) : undefined)
              }
            }
            return seen
          }
          events = newlyAssigned(pass.afterBoard(), actorId, ids, earlier, openWorkCache)
            .map(({ task, actorId: by }) => ({ type: 'assigned', actorId: by, task }))
        }
        assignmentResults.set(key, events)
      }
      return events.map(event => ({ ...event, task: { ...event.task, veinIds: [...event.task.veinIds] } }))
    },
  }
  return pass
}

function cachedLiveEligibility(nowHeads, scope, liveBoard, cache) {
  const key = `${headsKey(nowHeads)}\u0000${scopeKey(scope)}`
  if (cache?.has(key)) return new Set(cache.get(key))
  const eligible = new Set(Array.from(openWorkCandidates(liveBoard, scope), row => row.id))
  if (cache) {
    if (cache.size >= ELIGIBILITY_CACHE_MAX) cache.delete(cache.keys().next().value)
    cache.set(key, eligible)
    return new Set(eligible)
  }
  return eligible
}

function initialEligibility(doc, heads, scope, liveBoard, cache, initialPass) {
  const now = getHeads(doc)
  if (sameHeads(heads, now)) return cachedLiveEligibility(now, scope, liveBoard, cache)
  const key = `${headsKey(heads)}\u0000${scopeKey(scope)}`
  if (cache?.has(key)) return new Set(cache.get(key))

  // When only a small set of tasks changed between `heads` and `now` (and no vein/goal/root map
  // changed), every other task's eligibility is identical at `heads` and `now`: start from the
  // fast live board read and evaluate only those affected tasks at `heads`.
  const summary = initialPass?.afterIsHead
    ? initialPass.diffState(heads).summary
    : summarizeTransition(doc, getBackend(doc), heads, now, true, null)
  let eligible
  if (summary.affected && summary.affected.size <= 32) {
    eligible = cachedLiveEligibility(now, scope, liveBoard, cache)
    if (summary.affected.size > 0) {
      const headBoard = new HeadBoard(doc, heads)
      const veinOpen = new Map()
      for (const id of summary.affected) {
        if (isOpenWork(headBoard, id, { ...scope, veinOpen })) eligible.add(id)
        else eligible.delete(id)
      }
    }
  } else {
    const headBoard = new HeadBoard(doc, heads)
    eligible = new Set(Array.from(openWorkCandidates(headBoard, scope), row => row.id))
  }
  if (cache) {
    if (cache.size >= ELIGIBILITY_CACHE_MAX) cache.delete(cache.keys().next().value)
    cache.set(key, eligible)
    return new Set(eligible)
  }
  return eligible
}

function openWorkWatch(doc, heads, scope, liveBoard, eligibilityCache, initialPass) {
  const eligible = initialEligibility(doc, heads, scope, liveBoard, eligibilityCache, initialPass)
  return ({ pass, diffState }) => {
    const { affected, affectedKey } = diffState.summary
    if (affected?.size === 0) return []
    const candidates = pass.openWorkCandidates(scope, affected, affectedKey)
    const events = []
    const next = new Set()
    for (const candidate of candidates) {
      next.add(candidate.id)
      if (eligible.has(candidate.id)) continue
      const task = pass.compactOpenTask(candidate)
      if (task) events.push({ type: 'open-work', task })
    }
    // Remember removals even on a non-matching save so a later release wakes us.
    if (affected) for (const id of affected) eligible.delete(id)
    else eligible.clear()
    for (const id of next) eligible.add(id)
    return events
  }
}

function assignmentScan(actorId) {
  return ({ pass, diffState }) => pass.assignments(actorId, diffState)
}

/** One subscription for the project, shared by every open wait. */
export class WorkspaceWaits {
  constructor(store) {
    this.store = store
    this.waiters = new Set()
    this.eligibilityCache = new Map()
    this.onPersist = ({ documentId }) => {
      if (documentId !== store.docHandle.documentId || !this.waiters.size) return
      // Reading and responding must not run on the repository's persistence path.
      this.scheduled ??= setImmediate(() => {
        this.scheduled = null
        if (!this.waiters.size) return
        const { workspace, repo } = store
        const pass = createPass(workspace, workspace.handle.doc(), repo.persistedHeads.get(store.docHandle.documentId))
        for (const waiter of this.waiters) waiter.check(false, pass)
      })
    }
    store.repo.on('document-persisted', this.onPersist)
  }

  close() {
    this.stopError = new OperationError('SERVICE_STOPPING', 'The local Pardner service stopped while waiting')
    this.store.repo.off('document-persisted', this.onPersist)
    clearImmediate(this.scheduled)
    for (const waiter of this.waiters) waiter.finish(this.stopError)
  }

  wait(input, signal) {
    signal.throwIfAborted()
    if (this.stopError) throw this.stopError
    object(input, 'Wait request')
    const timeout = validateWaitTimeout(input.timeoutMs)
    const { workspace, repo, manifest: { workspaceId } } = this.store
    const { handle } = workspace
    const savedHeads = () => repo.persistedHeads.get(handle.documentId)
    const doc = handle.doc()
    let scanned = input.after === undefined ? savedHeads() : decodeBoardVersion(input.after, workspaceId)
    requireValue(hasHeads(doc, scanned), 'This replica does not have that board version. Use the same replica or wait for it to sync.', 'UNKNOWN_BOARD_VERSION')
    const { view: board } = workspace.readable(doc)
    const initialPass = createPass(workspace, doc, savedHeads(), board)
    const { taskId, goalId: goal, veinId: vein } = input
    requireValue([taskId, goal, vein].filter(id => id !== undefined).length <= 1, 'Choose only one of --task, --goal or --vein')
    const scans = []
    if (taskId !== undefined) {
      taskState(board, identifier(taskId, 'Task ID'))
      scans.push(({ pass, diffState }) => addedRecords(pass, diffState, 'comment')
        .filter(comment => comment.taskId === taskId)
        .map(({ id, actorId, created_at: timestamp }) => ({ type: 'comment', comment: { id, taskId, actorId, timestamp } })))
    } else {
      if (goal !== undefined || vein !== undefined) {
        if (goal !== undefined) recordOf(board, 'goal', goal)
        else recordOf(board, 'vein', vein)
        scans.push(openWorkWatch(doc, scanned, { goal, vein }, board, this.eligibilityCache, initialPass))
      } else {
        requireValue(input.actorId, 'Supply --actor or PARDNER_ACTOR to wait for mentions', 'ACTOR_REQUIRED')
      }
      // A question or an assignment can come from any task, even when the agent watches one goal or vein.
      if (input.actorId !== undefined) {
        const actorId = resolveActor(board, input.actorId).id
        scans.push(({ pass, diffState }) => addedRecords(pass, diffState, 'mention')
          .filter(mention => mention.toActorId === actorId)
          .map(mention => ({ type: 'mention', mention })))
        scans.push(assignmentScan(actorId))
      }
    }

    return new Promise((resolve, reject) => {
      let timer
      const abort = () => finish(signal.reason)
      const finish = (error, result) => {
        this.waiters.delete(waiter)
        signal.removeEventListener('abort', abort)
        clearTimeout(timer)
        if (error) reject(error)
        else resolve({ ...result, boardVersion: encodeBoardVersion({ workspaceId, heads: scanned }) })
      }
      // An ordinary read can observe in-memory heads before the disk save finishes. Catch up once those heads are saved.
      let versionSaved = input.after === undefined
      const check = (expired = false, sharedPass = null) => {
        try {
          const pass = sharedPass ?? createPass(workspace, handle.doc(), savedHeads())
          const { after } = pass
          if (!versionSaved) {
            const unsaved = pass.unsavedHashes()
            versionSaved = scanned.every(head => !unsaved.has(head))
          }
          if (versionSaved && !sameHeads(scanned, after)) {
            // Collect every match from the same save before advancing the shared cursor.
            const diffState = pass.diffState(scanned)
            const events = scans.flatMap(scan => scan({ pass, diffState }))
            scanned = after
            if (events.length) return finish(null, { reason: 'matched', events })
          }
          if (expired) finish(null, { reason: 'timeout', events: [] })
        } catch (error) { finish(error) }
      }
      const waiter = { check, finish }
      this.waiters.add(waiter)
      signal.addEventListener('abort', abort, { once: true })
      if (timeout !== undefined) timer = setTimeout(() => check(true), timeout)
      check(false, initialPass)
    })
  }
}
