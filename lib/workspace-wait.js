import { diff, getBackend, getChangesMetaSince, getHeads, hasHeads } from '@automerge/automerge'
import { compactOpenTask, newlyAssigned, openWorkCandidates } from './work-read.js'
import { sameHeads } from './heads.js'
import { fieldKey, identifier, object, OperationError, plain, recordOf, requireValue, resolveActor, storedRecord, taskState, threadKind, VALUES_AT, containReads } from './workspace-schema.js'
import { BOARD_MAPS } from './workspace.js'
import { decodeBoardVersion, encodeBoardVersion, validateWaitTimeout } from './board-version.js'

// Comments and mentions have stable metadata keys. Deleting a comment or removing a mention edits other maps.
// Report new keys only, so a replay or a merge that picks a different copy of the same record does not wake a wait.
function addedRecords({ doc, before, patches, board }, kind) {
  const map = `${kind}s`
  const keys = new Set(patches
    .filter(patch => patch.action === 'put' && patch.path.length === 2 && patch.path[0] === map)
    .map(patch => patch.path[1]))
  if (!keys.size) return []
  // Only the previous key's presence matters. Automerge's winning map comes last.
  // Avoid materializing two entire boards on every mention of any Actor.
  const backend = getBackend(doc)
  const previous = backend.getAll('_root', map, before).at(-1)
  const records = []
  for (const key of keys) {
    if (previous?.[0] === 'map' && backend.getAll(previous[1], key, before).length) continue
    try {
      const record = storedRecord(board(), kind, map, key)
      if (record.id === key) records.push(record)
    } catch (error) {
      if (!['NOT_FOUND', 'UNREADABLE'].includes(error.code)) throw error
    }
  }
  return records
}

/**
 * Top-level map `name` as it stood at `heads`, each key read only when asked for. Reading by key keeps competing values
 * apart and costs the same on a long history, where rebuilding the board at those heads replays every change.
 */
function mapAt(backend, name, heads) {
  const [type, map] = backend.getAll('_root', name, heads).at(-1) ?? []
  const held = new Map()
  const valuesAt = key => {
    if (type !== 'map' || typeof key !== 'string') return []
    if (!held.has(key)) held.set(key, backend.getAll(map, key, heads).map(([kind, value]) => (kind === 'map' ? backend.materialize(value, heads) : value)))
    return held.get(key)
  }
  return new Proxy(Object.create(null), {
    // The winning value comes last, as in addedRecords.
    get: (_target, key) => (key === VALUES_AT ? valuesAt : valuesAt(key).at(-1)),
    has: (_target, key) => valuesAt(key).length > 0,
    ownKeys: () => (type === 'map' ? backend.keys(map, heads) : []),
    getOwnPropertyDescriptor: (_target, key) => (valuesAt(key).length ? { value: valuesAt(key).at(-1), enumerable: true, configurable: true, writable: true } : undefined),
  })
}

/** The board as it stood at `heads`, for the readers of a Workspace.readable() view. A later claim or resolution can't show in it. */
export function boardAt(workspace, doc, heads) {
  if (sameHeads(getHeads(doc), heads)) return workspace.readable(doc).view
  const backend = getBackend(doc)
  return containReads(Object.fromEntries(BOARD_MAPS.map(name => [name, mapAt(backend, name, heads)])), [])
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

// A common catch-up is a new task between open-work and wait. If no existing
// task or parent changed, subtract the additions instead of forking the whole
// history. Check every threads map that existed at the caller's heads.
function initialEligibility(workspace, doc, heads, scope) {
  const ids = board => new Set(Array.from(openWorkCandidates(board, scope), row => row.id))
  const now = getHeads(doc)
  if (sameHeads(heads, now)) return ids(workspace.readable(doc).view)
  const affected = affectedTasks(diff(doc, heads, now))
  if (affected) {
    const backend = getBackend(doc)
    const maps = backend.getAll('_root', 'threads', heads).filter(([type]) => type === 'map')
    const existed = id => maps.some(([, map]) => backend.getAll(map, id, heads).length > 0)
    if (![...affected].some(existed)) {
      const previous = ids(workspace.readable(doc).view)
      for (const id of affected) previous.delete(id)
      return previous
    }
  }
  return ids(boardAt(workspace, doc, heads))
}

function openWorkWatch(workspace, doc, heads, scope) {
  const eligible = initialEligibility(workspace, doc, heads, scope)
  return ({ patches, board }) => {
    const affected = affectedTasks(patches)
    if (affected?.size === 0) return []
    const events = []
    const next = new Set()
    for (const candidate of openWorkCandidates(board(), scope, affected)) {
      next.add(candidate.id)
      if (eligible.has(candidate.id)) continue
      const task = compactOpenTask(board(), candidate)
      if (task) events.push({ type: 'open-work', task })
    }
    // Remember removals even on a non-matching save so a later release wakes us.
    if (affected) for (const id of affected) eligible.delete(id)
    else eligible.clear()
    for (const id of next) eligible.add(id)
    return events
  }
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

// Compare the operations behind a field, not its value: a task given back and returned between two scans has the same
// assignee at both. Read them from the backend at the old heads, which needs no copy of the board.
function assignmentScan(actorId) {
  return ({ doc, before, patches, board }) => {
    const ids = changedTasks(patches)
    if (ids?.size === 0) return []
    const backend = getBackend(doc)
    const maps = backend.getAll('_root', 'threadFields', before).filter(([type]) => type === 'map')
    const earlier = (id, field) => new Set(maps.flatMap(([, map]) => backend.getAll(map, fieldKey(id, field), before))
      .filter(([type]) => type === 'map').map(([, record]) => plain(backend.materialize(record, before).operationId)))
    return newlyAssigned(board(), actorId, ids, earlier)
      .map(({ task, actorId: by }) => ({ type: 'assigned', actorId: by, task }))
  }
}

/** How long a wait lets edits that are still being saved catch up before it compares the versions already saved. */
const SETTLE_MS = 1000

/** One subscription for the project, shared by every open wait. */
export class WorkspaceWaits {
  constructor(store) {
    this.store = store
    this.waiters = new Set()
    this.onPersist = ({ documentId }) => {
      if (documentId === store.docHandle.documentId && this.waiters.size) this.checkSoon()
    }
    store.repo.on('document-persisted', this.onPersist)
  }

  /** Checks every wait in one pass. Reading and responding must not run on the repository's persistence path. */
  checkSoon() {
    this.scheduled ??= setImmediate(() => {
      this.scheduled = null
      this.changes = new Map()
      try { for (const waiter of this.waiters) waiter.check() } finally { this.changes = null }
    })
  }

  /**
   * What the saves between two versions changed, and the board after them. The waits a save checks mostly share both
   * versions, so they share one comparison and one read of the board, let go once all are checked.
   */
  change(doc, before, after) {
    const key = `${before}>${after}`
    if (this.changes?.has(key)) return this.changes.get(key)
    let board
    const change = { doc, before, patches: diff(doc, before, after), board: () => (board ??= boardAt(this.store.workspace, doc, after)) }
    this.changes?.set(key, change)
    return change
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
    const { taskId, goalId: goal, veinId: vein } = input
    requireValue([taskId, goal, vein].filter(id => id !== undefined).length <= 1, 'Choose only one of --task, --goal or --vein')
    const scans = []
    if (taskId !== undefined) {
      taskState(board, identifier(taskId, 'Task ID'))
      scans.push(change => addedRecords(change, 'comment')
        .filter(comment => comment.taskId === taskId)
        .map(({ id, actorId, created_at: timestamp }) => ({ type: 'comment', comment: { id, taskId, actorId, timestamp } })))
    } else {
      if (goal !== undefined || vein !== undefined) {
        if (goal !== undefined) recordOf(board, 'goal', goal)
        else recordOf(board, 'vein', vein)
        scans.push(openWorkWatch(workspace, doc, scanned, { goal, vein }))
      } else {
        requireValue(input.actorId, 'Supply --actor or PARDNER_ACTOR to wait for mentions', 'ACTOR_REQUIRED')
      }
      // A question or an assignment can come from any task, even when the agent watches one goal or vein.
      if (input.actorId !== undefined) {
        const actorId = resolveActor(board, input.actorId).id
        scans.push(change => addedRecords(change, 'mention')
          .filter(mention => mention.toActorId === actorId)
          .map(mention => ({ type: 'mention', mention })))
        scans.push(assignmentScan(actorId))
      }
    }

    return new Promise((resolve, reject) => {
      let timer, settle, behindSince
      const abort = () => finish(signal.reason)
      const finish = (error, result) => {
        this.waiters.delete(waiter)
        signal.removeEventListener('abort', abort)
        clearTimeout(timer)
        clearTimeout(settle)
        if (error) reject(error)
        else resolve({ ...result, boardVersion: encodeBoardVersion({ workspaceId, heads: scanned }) })
      }
      // An ordinary read can observe in-memory heads before the disk save finishes. Catch up once those heads are saved.
      let versionSaved = input.after === undefined
      const check = (expired = false) => {
        try {
          const after = savedHeads()
          const current = handle.doc()
          if (!versionSaved) {
            const unsaved = sameHeads(getHeads(current), after) ? [] : getChangesMetaSince(current, after)
            versionSaved = scanned.every(head => !unsaved.some(change => change.hash === head))
          }
          if (versionSaved && !sameHeads(scanned, after)) {
            // A later edit is still being saved, and its save checks again. Comparing two past versions costs far more
            // than reaching the current one, so let a burst of edits settle, for a bounded time.
            if (!expired && !sameHeads(getHeads(current), after)) {
              behindSince ??= performance.now()
              const left = behindSince + SETTLE_MS - performance.now()
              if (left > 0) { settle ??= setTimeout(() => { settle = undefined; this.checkSoon() }, left); return }
            }
            behindSince = undefined
            // Collect every match from the same save before advancing the shared cursor.
            const change = this.change(current, scanned, after)
            const events = scans.flatMap(scan => scan(change))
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
      check()
    })
  }
}
