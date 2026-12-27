import { diff, getBackend, getChangesMetaSince, getHeads, hasHeads } from '@automerge/automerge'
import { attempt, compactOpenTask, goalVeinSet, isOpenWork, newlyAssigned, openWorkCandidates } from './work-read.js'
import { sameHeads } from './heads.js'
import { changedKeys, savedBoard } from './saved-board.js'
import { dictionary, fieldKey, identifier, object, OperationError, ownValue, plain, recordIdsOf, recordOf, requireValue, resolveActor, storedRecord, taskState, threadKind, veinLinkIndex } from './workspace-schema.js'
import { decodeBoardVersion, encodeBoardVersion, validateWaitTimeout } from './board-version.js'

/** The top-level maps a wait looks for changes in. */
const WATCHED = ['threads', 'threadFields', 'veinLinks', 'supersededRevisions', 'comments', 'mentions']

/** The board as saved at `heads`. Memory is often ahead of the disk, and a wait may only tell of saved work. */
const boardAt = (workspace, doc, heads, copies) => (sameHeads(getHeads(doc), heads) ? workspace.readable(doc).view : savedBoard(doc, heads, copies))

/**
 * What one save changed since the version `before`. Every wait that had seen `before` shares it, so each comparison
 * and each read of the saved board is made once, however many agents wait. Used only while the document stands still,
 * then released.
 */
class SavedChange {
  constructor(workspace, doc, before, after) {
    Object.assign(this, { workspace, doc, before, after, found: new Map(), copies: [] })
  }

  release() { for (const copy of this.copies.splice(0)) copy.free() }

  once(name, find) {
    if (!this.found.has(name)) this.found.set(name, find())
    return this.found.get(name)
  }

  get patches() { return this.once('patches', () => changedKeys(this.doc, this.before, this.after, WATCHED)) }
  // The fast comparison identifies changed keys but cannot tell their order
  // across maps. Only pay for Automerge's ordering for a multi-event result.
  get orderedPatches() { return this.once('ordered', () => diff(this.doc, this.before, this.after)) }

  orderTasks(events, select) {
    if (events.length < 2) return events
    const positions = this.once(select, () => {
      const ids = select(this.orderedPatches)
      return ids && new Map([...ids].map((id, index) => [id, index]))
    })
    if (!positions) return events // Whole-board scans already follow record order.
    return events.sort((a, b) => positions.get(a.task.id) - positions.get(b.task.id))
  }

  get board() { return this.once('board', () => boardAt(this.workspace, this.doc, this.after, this.copies)) }
  get affectedTasks() { return this.once('affectedTasks', () => affectedTasks(this.patches)) }
  get changedTasks() { return this.once('changedTasks', () => changedTasks(this.patches)) }
  added(kind) { return this.once(`added ${kind}`, () => addedRecords(this, kind)) }

  get links() {
    return this.once('links', () => attempt(this.board, 'index', 'veinLinks', () => veinLinkIndex(this.board, this.affectedTasks), { byTask: dictionary() }))
  }

  /**
   * The rows openWorkCandidates() gives for the affected tasks, or for every task when any may be affected. Whether a
   * task is open and which veins a goal holds are read once, whichever waits ask.
   */
  candidates({ goal, vein }) {
    const { board, links, affectedTasks } = this, veinOpen = this.once('veinOpen', () => new Map())
    const veinIds = id => ownValue(links.byTask, id) ?? []
    const inGoal = veinId => this.once(`veins of ${goal}`, () => goalVeinSet(board, goal)).has(veinId)
    const inScope = id => veinIds(id).some(goal === undefined ? veinId => veinId === vein : inGoal)
    const isOpen = id => this.once(`open ${id}`, () => isOpenWork(board, id, { links, veinOpen }))
    // Few tasks are affected, and most scopes hold none of them. Of all tasks, a scope holds few.
    const ids = affectedTasks ? [...affectedTasks].filter(isOpen).filter(inScope)
      : this.once('tasks', () => recordIdsOf(board, 'task')).filter(inScope).filter(isOpen)
    return ids.map(id => ({ id, veinIds: [...veinIds(id)] }))
  }
}

const release = changes => { for (const change of changes.values()) change.release() }

// Comments and mentions have stable metadata keys. Deleting a comment or removing a mention edits other maps.
// Report new keys only, so a replay or a merge that picks a different copy of the same record does not wake a wait.
function addedRecords(change, kind) {
  const { doc, before, patches, board } = change
  const map = `${kind}s`
  const additions = patches => new Set(patches
    .filter(patch => patch.action === 'put' && patch.path.length === 2 && patch.path[0] === map)
    .map(patch => patch.path[1]))
  const keys = additions(patches)
  if (!keys.size) return []
  // Only the previous key's presence matters. Automerge's winning map comes last.
  const backend = getBackend(doc)
  const previous = backend.getAll('_root', map, before).at(-1)
  const records = []
  for (const key of keys.size > 1 ? additions(change.orderedPatches) : keys) {
    if (previous?.[0] === 'map' && backend.getAll(previous[1], key, before).length) continue
    try {
      const record = storedRecord(board, kind, map, key)
      if (record.id === key) records.push(record)
    } catch (error) {
      if (!['NOT_FOUND', 'UNREADABLE'].includes(error.code)) throw error
    }
  }
  return records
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

// The tasks that were eligible at the caller's heads. If no vein or goal changed since, only the affected tasks can
// differ from the board in memory, so read just those at the older heads.
function initialEligibility(workspace, doc, heads, scope) {
  const ids = (board, only) => new Set(Array.from(openWorkCandidates(board, scope, only), row => row.id))
  const now = getHeads(doc)
  const affected = sameHeads(heads, now) ? new Set() : affectedTasks(changedKeys(doc, heads, now, WATCHED))
  const copies = []
  try {
    if (!affected) return ids(savedBoard(doc, heads, copies))
    const eligible = ids(workspace.readable(doc).view)
    if (!affected.size) return eligible
    for (const id of affected) eligible.delete(id)
    for (const id of ids(savedBoard(doc, heads, copies), affected)) eligible.add(id)
    return eligible
  } finally { for (const copy of copies) copy.free() }
}

function openWorkWatch(workspace, doc, heads, scope) {
  const eligible = initialEligibility(workspace, doc, heads, scope)
  return change => {
    const affected = change.affectedTasks
    if (affected?.size === 0) return []
    const { board } = change
    const events = []
    const next = new Set()
    for (const candidate of change.candidates(scope)) {
      next.add(candidate.id)
      if (eligible.has(candidate.id)) continue
      const task = compactOpenTask(board, candidate)
      if (task) events.push({ type: 'open-work', task })
    }
    // Remember removals even on a non-matching save so a later release wakes us.
    if (affected) for (const id of affected) eligible.delete(id)
    else eligible.clear()
    for (const id of next) eligible.add(id)
    return change.orderTasks(events, affectedTasks)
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
  return change => {
    const ids = change.changedTasks
    if (ids?.size === 0) return []
    const { doc, before } = change
    const backend = getBackend(doc)
    const objects = values => values.filter(([type]) => type === 'map').map(([, object]) => object)
    const earlier = (id, field) => new Set(objects(backend.getAll('_root', 'threadFields', before))
      .flatMap(map => objects(backend.getAll(map, fieldKey(id, field), before)))
      .map(record => plain(backend.materialize(record, before).operationId)))
    const events = newlyAssigned(change.board, actorId, ids, earlier)
      .map(({ task, actorId: by }) => ({ type: 'assigned', actorId: by, task }))
    return change.orderTasks(events, changedTasks)
  }
}

/** One subscription for the project, shared by every open wait. */
export class WorkspaceWaits {
  constructor(store) {
    this.store = store
    this.waiters = new Set()
    this.onPersist = ({ documentId }) => {
      if (documentId !== store.docHandle.documentId || !this.waiters.size) return
      // Reading and responding must not run on the repository's persistence path.
      this.scheduled ??= setImmediate(() => {
        this.scheduled = null
        const changes = new Map()
        for (const waiter of this.waiters) waiter.check({ changes })
        release(changes)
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
    const { taskId, goalId: goal, veinId: vein } = input
    requireValue([taskId, goal, vein].filter(id => id !== undefined).length <= 1, 'Choose only one of --task, --goal or --vein')
    const scans = []
    if (taskId !== undefined) {
      taskState(board, identifier(taskId, 'Task ID'))
      scans.push(change => change.added('comment')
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
        scans.push(change => change.added('mention')
          .filter(mention => mention.toActorId === actorId)
          .map(mention => ({ type: 'mention', mention: plain(mention) })))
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
      // Waits checked for the same save pass the same `changes`, and share what they find in it.
      const check = ({ expired = false, changes: shared } = {}) => {
        const changes = shared ?? new Map()
        try {
          const after = savedHeads()
          const current = handle.doc()
          if (!versionSaved) {
            const unsaved = sameHeads(getHeads(current), after) ? [] : getChangesMetaSince(current, after)
            versionSaved = scanned.every(head => !unsaved.some(change => change.hash === head))
          }
          if (versionSaved && !sameHeads(scanned, after)) {
            // Collect every match from the same save before advancing the shared cursor.
            const versions = JSON.stringify([scanned, after])
            if (!changes.has(versions)) changes.set(versions, new SavedChange(workspace, current, scanned, after))
            const change = changes.get(versions)
            const events = scans.flatMap(scan => scan(change))
            scanned = after
            if (events.length) return finish(null, { reason: 'matched', events })
          }
          if (expired) finish(null, { reason: 'timeout', events: [] })
        } catch (error) { finish(error) } finally { if (!shared) release(changes) }
      }
      const waiter = { check, finish }
      this.waiters.add(waiter)
      signal.addEventListener('abort', abort, { once: true })
      if (timeout !== undefined) timer = setTimeout(() => check({ expired: true }), timeout)
      check()
    })
  }
}
