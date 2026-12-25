// The waits as they were before they shared one reading of each save: every wait compares the two versions with
// Automerge's diff and copies the whole board when memory is ahead of the disk. test/workspace-wait-parity.test.js
// checks that lib/workspace-wait.js tells every agent the same.
import { clone, diff, free, getBackend, getChangesMetaSince, getHeads, hasHeads, view } from '@automerge/automerge'
import { compactOpenTask, newlyAssigned, openWorkCandidates } from '../lib/work-read.js'
import { sameHeads } from '../lib/heads.js'
import { fieldKey, identifier, object, OperationError, plain, recordOf, requireValue, resolveActor, storedRecord, taskState, threadKind } from '../lib/workspace-schema.js'
import { decodeBoardVersion, encodeBoardVersion, validateWaitTimeout } from '../lib/board-version.js'

// Comments and mentions have stable metadata keys. Deleting a comment or removing a mention edits other maps.
// Report new keys only, so a replay or a merge that picks a different copy of the same record does not wake a wait.
function addedRecords(workspace, { doc, before, after, patches }, kind) {
  const map = `${kind}s`
  const keys = new Set(patches
    .filter(patch => patch.action === 'put' && patch.path.length === 2 && patch.path[0] === map)
    .map(patch => patch.path[1]))
  if (!keys.size) return []
  // Only the previous key's presence matters. Automerge's winning map comes last.
  // Avoid materializing two entire boards on every mention of any Actor.
  const backend = getBackend(doc)
  const previous = backend.getAll('_root', map, before).at(-1)
  const { view: current } = workspace.readable(sameHeads(getHeads(doc), after) ? doc : view(doc, after))
  const records = []
  for (const key of keys) {
    if (previous?.[0] === 'map' && backend.getAll(previous[1], key, before).length) continue
    try {
      const record = storedRecord(current, kind, map, key)
      if (record.id === key) records.push(record)
    } catch (error) {
      if (!['NOT_FOUND', 'UNREADABLE'].includes(error.code)) throw error
    }
  }
  return records
}

// getConflicts on an Automerge view reads today's conflicts. Even a clone can
// share nested materialized objects with its source. Rematerialize from the fork
// so a later claim or resolution cannot change who was eligible at these heads.
function atSavedHeads(workspace, doc, heads, read) {
  if (sameHeads(getHeads(doc), heads)) return read(workspace.readable(doc).view)
  const fork = clone(view(doc, heads))
  try { return read(workspace.readable(view(fork, heads)).view) }
  finally { free(fork) }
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
  return atSavedHeads(workspace, doc, heads, ids)
}

function openWorkWatch(workspace, doc, heads, scope) {
  const eligible = initialEligibility(workspace, doc, heads, scope)
  return ({ doc: current, after, patches }) => {
    const affected = affectedTasks(patches)
    if (affected?.size === 0) return []
    return atSavedHeads(workspace, current, after, board => {
      const events = []
      const next = new Set()
      for (const candidate of openWorkCandidates(board, scope, affected && [...affected])) {
        next.add(candidate.id)
        if (eligible.has(candidate.id)) continue
        const task = compactOpenTask(board, candidate)
        if (task) events.push({ type: 'open-work', task })
      }
      // Remember removals even on a non-matching save so a later release wakes us.
      if (affected) for (const id of affected) eligible.delete(id)
      else eligible.clear()
      for (const id of next) eligible.add(id)
      return events
    })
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
function assignmentScan(workspace, actorId) {
  return ({ doc, before, after, patches }) => {
    const ids = changedTasks(patches)
    if (ids?.size === 0) return []
    const backend = getBackend(doc)
    const maps = backend.getAll('_root', 'threadFields', before).filter(([type]) => type === 'map')
    const earlier = (id, field) => new Set(maps.flatMap(([, map]) => backend.getAll(map, fieldKey(id, field), before))
      .filter(([type]) => type === 'map').map(([, record]) => plain(backend.materialize(record, before).operationId)))
    return atSavedHeads(workspace, doc, after, board => newlyAssigned(board, actorId, ids, earlier))
      .map(({ task, actorId: by }) => ({ type: 'assigned', actorId: by, task }))
  }
}

/** One subscription for the project, shared by every open wait. */
export class CopyingWaits {
  constructor(store) {
    this.store = store
    this.waiters = new Set()
    this.onPersist = ({ documentId }) => {
      if (documentId !== store.docHandle.documentId || !this.waiters.size) return
      // Reading and responding must not run on the repository's persistence path.
      this.scheduled ??= setImmediate(() => {
        this.scheduled = null
        for (const waiter of this.waiters) waiter.check()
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
      scans.push(change => addedRecords(workspace, change, 'comment')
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
        scans.push(change => addedRecords(workspace, change, 'mention')
          .filter(mention => mention.toActorId === actorId)
          .map(mention => ({ type: 'mention', mention })))
        scans.push(assignmentScan(workspace, actorId))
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
      const check = (expired = false) => {
        try {
          const after = savedHeads()
          const current = handle.doc()
          if (!versionSaved) {
            const unsaved = sameHeads(getHeads(current), after) ? [] : getChangesMetaSince(current, after)
            versionSaved = scanned.every(head => !unsaved.some(change => change.hash === head))
          }
          if (versionSaved && !sameHeads(scanned, after)) {
            // Collect every match from the same save before advancing the shared cursor.
            const change = { doc: current, before: scanned, after, patches: diff(current, scanned, after) }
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
