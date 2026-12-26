import { getHeads, getObjectId } from '@automerge/automerge'
import { WORK_STATES } from '../shared/domain-vocab.js'
import { requestItem, requestOrder } from '../shared/requests.js'
import { decodeBoardVersion, encodeBoardVersion } from './board-version.js'
import { sameHeads } from './heads.js'
import {
  OUTCOMES, OperationError, RECORDS, commentDeleted, commentView, dictionary, fieldKey, holds, issueLinkIndex, linkActive, linkAlternatives,
  noteUnreadable, ownValue, plain, recordAlternatives, recordIdsOf, recordValues, requireValue, resolveActor, storedRecord, taskState, todoCompletions, veinLinkIndex,
} from './workspace-schema.js'

/** Internal protocol tag for a head-scoped board reader that avoids cloning Automerge documents. */
export const BOARD_READER = Symbol('boardReader')

function liveBoardReader(view) {
  return {
    [BOARD_READER]: true,
    recordIds: kind => recordIdsOf(view, kind),
    holds: (kind, id) => holds(view, kind, id),
    recordAlternatives: (kind, id, field) => recordAlternatives(view, kind, id, field),
    recordValues: (kind, id, field) => recordValues(view, kind, id, field),
    selectedTitle: (kind, id) => {
      const choices = recordAlternatives(view, kind, id, 'title')
      const preferred = ownValue(view[RECORDS[kind].container], fieldKey(id, 'title'))
      const preferredId = ownValue(preferred, 'operationId')
      const selected = choices.find(record => record.operationId === (preferredId === undefined ? undefined : plain(preferredId))) ?? choices.at(-1)
      if (!selected) {
        noteUnreadable(view, { kind, id, field: 'title', reason: `${RECORDS[kind].label} ${id} holds no readable title, so it reads as empty text` })
        return ''
      }
      return selected.value
    },
    veinLinkKeys: () => Object.keys(view.veinLinks),
    linkActive: (taskId, veinId) => linkActive(linkAlternatives(view, taskId, veinId)),
  }
}

const boardReader = view => (view?.[BOARD_READER] ? view : liveBoardReader(view))

/** Matches per page when the caller names no limit: an ordinary queue arrives whole, a long one in bounded pages. */
export const WORK_PAGE_SIZE = 100
export const WORK_PAGE_MAX = 1000
/** The query parameters of a work read (GET /automerge/work). */
export const WORK_PARAMS = Object.freeze(['kind', 'assignee', 'state', 'outcome', 'vein', 'goal', 'limit', 'cursor'])

const isMapValue = value => value !== null && typeof value === 'object' && !Array.isArray(value) && typeof getObjectId(value) === 'string'

/** Whether a task, goal or vein passes `--state` and `--outcome`; the outcome filter checks every concurrent alternative. */
export function listFilters(kind, { state, outcome }) {
  requireValue(state === undefined || WORK_STATES.includes(state), `Invalid --state "${state}" for ${kind}s. Choose one of: ${WORK_STATES.join(', ')}`)
  requireValue(outcome === undefined || outcome === 'none' || OUTCOMES.includes(outcome), `Invalid --outcome "${outcome}". Choose one of: ${OUTCOMES.join(', ')}, none`)
  return record => {
    const outcomes = record.conflicts.outcome?.map(choice => choice.value) ?? [record.outcome]
    return (!state || record.state === state) && (!outcome || outcomes.includes(outcome === 'none' ? null : outcome))
  }
}

/** `read()`, or `fallback` with the record listed in what the view cannot read, as Workspace.snapshot() does. */
function attempt(view, kind, id, read, fallback = undefined) {
  try { return read() } catch (error) {
    noteUnreadable(view, { kind, id, reason: String(error?.message ?? error).slice(0, 200) })
    return fallback
  }
}

/**
 * Tasks whose selected assignee is `assignee` and that pass the filters, in board order, after task `after`, at most
 * `max`. Only a task with an assignee alternative naming the Actor is read in full. Like the full board read, a task
 * that only a losing concurrent alternative assigns to the Actor is not listed.
 */
function assignedTasks(view, { assignee, matches, vein }, after, max) {
  const ids = recordIdsOf(view, 'task')
  const start = after === undefined ? 0 : ids.indexOf(after) + 1
  requireValue(start > 0 || after === undefined, 'Pass the cursor from the previous page of the same query', 'INVALID_CURSOR')
  const found = []
  let links
  for (let index = start; index < ids.length && found.length < max; index++) {
    const id = ids[index]
    const state = attempt(view, 'task', id, () => (recordAlternatives(view, 'task', id, 'assignee').some(choice => choice.value === assignee) ? taskState(view, id) : undefined))
    if (state?.task.assignee !== assignee) continue
    links ??= attempt(view, 'index', 'veinLinks', () => veinLinkIndex(view), { byTask: dictionary(), byVein: dictionary() })
    const record = { ...state.task, veinIds: ownValue(links.byTask, id) ?? [], revisions: state.revisions, conflicts: state.conflicts }
    if (matches(record) && (!vein || record.veinIds.includes(vein))) found.push({ key: id, record })
  }
  return found
}

/** The issue links of the tasks found, then each task as the full board shows it. */
function taskItems(view, found, { issues }) {
  if (!found.length) return { items: [], index: 'none' }
  const links = attempt(view, 'index', 'issueLinks', () => issues(view), { byTask: dictionary(), indexed: false })
  return { index: links.indexed ? 'current' : 'fallback',
    items: found.map(({ record: { veinIds, revisions, conflicts, ...task } }) => ({ ...task, veinIds, issues: ownValue(links.byTask, task.id) ?? [], revisions, conflicts })) }
}

/**
 * Comments assigned to `assignee` that remain open and have not been deleted,
 * in request order, after comment `after`, at most `max`. Every comment's metadata is read; only these are read in full.
 */
function openTodos(view, { assignee }, after, max) {
  const open = []
  for (const key of Object.keys(view.comments)) {
    const comment = attempt(view, 'comment', key, () => (commentDeleted(view, key) ? undefined : storedRecord(view, 'comment', 'comments', key)))
    if (comment?.assignedTo === assignee && !todoCompletions(view, key).length) open.push({ key, id: comment.id, timestamp: comment.created_at })
  }
  open.sort(requestOrder)
  const start = after === undefined ? 0 : open.findIndex(todo => todo.key === after) + 1
  requireValue(start > 0 || after === undefined, 'Pass the cursor from the previous page of the same query', 'INVALID_CURSOR')
  return open.slice(start, start + max)
}

/** Each to-do as the full board shows it, as a request with its task's title and state when the task can be read. */
function todoItems(view, found, { tasksShown }) {
  const task = taskId => (tasksShown && holds(view, 'task', taskId) ? attempt(view, 'task', taskId, () => taskState(view, taskId).task) : undefined)
  const items = found.flatMap(({ key }) => attempt(view, 'comment', key, () => {
    const comment = commentView(view, key)
    return [requestItem(comment, task(comment.taskId))]
  }, []))
  return { items, index: 'none' }
}

function settledEnded(reader, kind, id) {
  const choices = reader.recordAlternatives(kind, id, 'outcome')
  return choices.length === 1 && choices[0].value !== null
}

function isVeinInGoal(view, reader, veinId, goal, veinsShown = true, memo) {
  if (!veinsShown) return false
  if (memo?.has(veinId)) return memo.get(veinId)
  const inGoal = attempt(view, 'vein', veinId, () => reader.holds('vein', veinId) && reader.recordValues('vein', veinId, 'goalId').includes(goal), false)
  memo?.set(veinId, inGoal)
  return inGoal
}

function goalVeinSet(view, reader, goal, veinsShown = true, cache) {
  if (!veinsShown) return new Set()
  if (cache?.goalVeins?.has(goal)) return cache.goalVeins.get(goal)
  const veins = new Set()
  for (const veinId of reader.recordIds('vein')) {
    if (isVeinInGoal(view, reader, veinId, goal, veinsShown)) veins.add(veinId)
  }
  cache?.goalVeins?.set(goal, veins)
  return veins
}

function isVeinOpen(view, reader, veinId, { veinsShown = true, goalsShown = true, cache } = {}) {
  if (cache?.has(veinId)) return cache.get(veinId)
  const open = attempt(view, 'vein', veinId, () => {
    if (!veinsShown || !reader.holds('vein', veinId)) return true
    if (settledEnded(reader, 'vein', veinId)) return false
    if (!goalsShown) return true
    const readableGoals = reader.recordValues('vein', veinId, 'goalId').filter(goalId => reader.holds('goal', goalId))
    if (!readableGoals.length) return true
    return readableGoals.some(goalId => !attempt(view, 'goal', goalId, () => settledEnded(reader, 'goal', goalId), false))
  }, true)
  cache?.set(veinId, open)
  return open
}

function getVeinLinkKeys(reader, cache) {
  if (cache) {
    cache.veinLinkKeys ??= reader.veinLinkKeys()
    return cache.veinLinkKeys
  }
  return reader.veinLinkKeys()
}

function splitLinkKey(key) {
  const colon = key.indexOf(':')
  if (colon <= 0) return null
  const taskId = key.slice(0, colon)
  const rest = key.slice(colon + 1)
  const nextColon = rest.indexOf(':')
  const veinId = nextColon === -1 ? rest : rest.slice(0, nextColon)
  return [taskId, veinId]
}

function collectRawLinksByTask(linkKeys, onlyTasks) {
  const byTask = new Map()
  for (const key of linkKeys) {
    const colon = key.indexOf(':')
    if (colon <= 0) continue
    const taskId = key.slice(0, colon)
    if (onlyTasks && !onlyTasks.has(taskId)) continue
    const rest = key.slice(colon + 1)
    const nextColon = rest.indexOf(':')
    const veinId = nextColon === -1 ? rest : rest.slice(0, nextColon)
    let list = byTask.get(taskId)
    if (!list) { list = []; byTask.set(taskId, list) }
    list.push(veinId)
  }
  return byTask
}

function resolveActiveVeins(reader, taskId, rawVeins, cache) {
  if (cache?.activeVeins?.has(taskId)) return cache.activeVeins.get(taskId)
  let active = []
  if (rawVeins?.length) {
    const seen = new Set()
    for (const veinId of rawVeins) {
      if (seen.has(veinId)) continue
      seen.add(veinId)
      if (reader.linkActive(taskId, veinId)) active.push(veinId)
    }
    if (active.length > 1) active.sort()
  }
  cache?.activeVeins?.set(taskId, active)
  return active
}

function veinLinksForTasks(reader, taskIds, cache) {
  const byTask = dictionary()
  const missing = new Set()
  for (const taskId of taskIds) {
    if (cache?.activeVeins?.has(taskId)) {
      const cached = cache.activeVeins.get(taskId)
      if (cached.length) byTask[taskId] = cached
    } else {
      missing.add(taskId)
    }
  }
  if (missing.size) {
    const rawByTask = collectRawLinksByTask(getVeinLinkKeys(reader, cache), missing)
    for (const taskId of missing) {
      const active = resolveActiveVeins(reader, taskId, rawByTask.get(taskId), cache)
      if (active.length) byTask[taskId] = active
    }
  }
  return { byTask, byVein: dictionary() }
}

function isEligibleTask(view, reader, taskId) {
  return attempt(view, 'task', taskId, () => {
    const assignees = reader.recordAlternatives('task', taskId, 'assignee')
    if (assignees.length !== 1 || assignees[0].value !== null) return false
    const outcomes = reader.recordAlternatives('task', taskId, 'outcome')
    return !outcomes.some(choice => choice.value !== null)
  }, false)
}

/**
 * Whether task `taskId` is eligible open, unassigned work, optionally narrowed to `goal` and/or `vein`:
 * - readable task with `state === 'open'` and a single unambiguous `null` assignee (tasks whose assignee is in
 *   conflict — including `[null, actor]` or `[null, null]` — or unreadable are excluded, because a competing claim
 *   must not be ignored by tie-breaking and `task.update --assignee` requires explicit conflict resolution first);
 * - either has no vein, or at least one of its veins is still open and belongs to an open goal (a vein or goal with
 *   conflicting outcomes counts as open because nobody has settled it).
 *
 * Exported so `pardner open-work` and open-work waking (`wait`) share one eligibility rule. Optional `links`,
 * `goalVeins`, `veinOpen`, `veinsShown` and `goalsShown` let callers scanning many tasks reuse per-read indexes.
 */
export function isOpenWork(view, taskId, { goal, vein, links, goalVeins, veinOpen, veinsShown = true, goalsShown = true } = {}) {
  const reader = boardReader(view)
  const taskVeins = () => (links
    ? ownValue(links.byTask, taskId) ?? []
    : ownValue(attempt(view, 'index', 'veinLinks', () => veinLinksForTasks(reader, new Set([taskId])), { byTask: dictionary(), byVein: dictionary() }).byTask, taskId) ?? [])
  let veinIds
  if (vein !== undefined || goal !== undefined) {
    veinIds = taskVeins()
    if (vein !== undefined && !veinIds.includes(vein)) return false
    if (goal !== undefined) {
      if (goalVeins) {
        if (!veinIds.some(veinId => goalVeins.has(veinId))) return false
      } else if (!veinIds.some(veinId => isVeinInGoal(view, reader, veinId, goal, veinsShown))) {
        return false
      }
    }
  }
  if (!isEligibleTask(view, reader, taskId)) return false
  veinIds ??= taskVeins()
  return veinIds.length === 0 || veinIds.some(veinId => isVeinOpen(view, reader, veinId, { veinsShown, goalsShown, cache: veinOpen }))
}

// Both the list and the wait use this scan. Share the indexes across candidates and
// defer reading descriptions, tags and other fields until a row is actually needed.
export function* openWorkCandidates(view, { goal, vein, veinsShown = true, goalsShown = true }, ids, cache) {
  const reader = boardReader(view)
  const smallSet = ids instanceof Set && ids.size <= 32
  const veinOpen = cache?.veinOpen ?? new Map()

  if (smallSet) {
    if (!ids.size) return
    const links = attempt(view, 'index', 'veinLinks', () => veinLinksForTasks(reader, ids, cache), { byTask: dictionary(), byVein: dictionary() })
    const cachedGoalVeins = goal === undefined ? undefined : cache?.goalVeins?.get(goal)
    const veinGoalMemo = new Map()
    for (const id of ids) {
      const veinIds = ownValue(links.byTask, id) ?? []
      if (vein !== undefined && !veinIds.includes(vein)) continue
      if (goal !== undefined) {
        const matchesGoal = cachedGoalVeins
          ? veinIds.some(veinId => cachedGoalVeins.has(veinId))
          : veinIds.some(veinId => isVeinInGoal(view, reader, veinId, goal, veinsShown, veinGoalMemo))
        if (!matchesGoal) continue
      }
      if (!isEligibleTask(view, reader, id)) continue
      if (veinIds.length === 0 || veinIds.some(veinId => isVeinOpen(view, reader, veinId, { veinsShown, goalsShown, cache: veinOpen }))) {
        yield { id, veinIds }
      }
    }
    return
  }

  if (vein !== undefined || goal !== undefined) {
    const goalVeins = goal === undefined ? undefined : goalVeinSet(view, reader, goal, veinsShown, cache)
    if (goalVeins && !goalVeins.size) return
    const linkKeys = attempt(view, 'index', 'veinLinks', () => getVeinLinkKeys(reader, cache), [])
    const candidateSet = new Set()
    for (const key of linkKeys) {
      const parts = splitLinkKey(key)
      if (!parts) continue
      const [taskId, veinId] = parts
      if (vein !== undefined ? veinId === vein : goalVeins.has(veinId)) candidateSet.add(taskId)
    }
    if (!candidateSet.size) return
    const rawByTask = collectRawLinksByTask(linkKeys, candidateSet)
    const scanIds = ids ?? candidateSet
    for (const id of scanIds) {
      if (ids && !candidateSet.has(id)) continue
      const veinIds = attempt(view, 'index', 'veinLinks', () => resolveActiveVeins(reader, id, rawByTask.get(id), cache), [])
      if (vein !== undefined && !veinIds.includes(vein)) continue
      if (goal !== undefined && !veinIds.some(veinId => goalVeins.has(veinId))) continue
      if (!isEligibleTask(view, reader, id)) continue
      if (veinIds.length === 0 || veinIds.some(veinId => isVeinOpen(view, reader, veinId, { veinsShown, goalsShown, cache: veinOpen }))) {
        yield { id, veinIds }
      }
    }
    return
  }

  const linkKeys = attempt(view, 'index', 'veinLinks', () => getVeinLinkKeys(reader, cache), [])
  let rawByTask
  for (const id of ids ?? reader.recordIds('task')) {
    if (!isEligibleTask(view, reader, id)) continue
    rawByTask ??= collectRawLinksByTask(linkKeys)
    const veinIds = attempt(view, 'index', 'veinLinks', () => resolveActiveVeins(reader, id, rawByTask.get(id), cache), [])
    if (veinIds.length === 0 || veinIds.some(veinId => isVeinOpen(view, reader, veinId, { veinsShown, goalsShown, cache: veinOpen }))) {
      yield { id, veinIds }
    }
  }
}

export function compactOpenTask(view, { id, veinIds }) {
  const reader = boardReader(view)
  return attempt(view, 'task', id, () => {
    const assignees = reader.recordAlternatives('task', id, 'assignee')
    if (assignees.length > 1) return undefined
    if (assignees.length === 1 && assignees[0].value !== null) return undefined
    const outcomes = reader.recordAlternatives('task', id, 'outcome')
    if (outcomes.some(choice => choice.value !== null)) return undefined
    const title = reader.selectedTitle('task', id)
    return { id, title, veinIds, state: 'open' }
  })
}

/**
 * Tasks among `ids` that another Actor gave to `assignee` since the caller's version: each is open, every assignee
 * alternative names `assignee`, and someone else assigned it or reopened it. `earlier(id, field)` holds the operations
 * already behind that field at that version. The Actor's own claims are left out, so a wait resumed from a version
 * saved before a claim does not report it back.
 */
export function newlyAssigned(view, assignee, ids, earlier, cache) {
  const reader = boardReader(view)
  const matched = []
  for (const id of ids ?? reader.recordIds('task')) {
    const row = attempt(view, 'task', id, () => {
      const assignees = reader.recordAlternatives('task', id, 'assignee')
      if (!assignees.length || assignees.some(choice => choice.value !== assignee)) return
      const outcomes = reader.recordAlternatives('task', id, 'outcome')
      if (outcomes.some(choice => choice.value !== null)) return
      const byAnother = (choices, known) => choices.find(choice => choice.actorId !== assignee && !known.has(choice.operationId))
      const known = earlier(id, 'outcome')
      // A task's first outcome comes with its creation; only a later one is a reopening.
      const cause = byAnother(assignees, earlier(id, 'assignee')) ?? (known.size ? byAnother(outcomes, known) : undefined)
      return cause && { id, actorId: cause.actorId, title: reader.selectedTitle('task', id) }
    })
    if (row) matched.push(row)
  }
  if (!matched.length) return []
  const matchedIds = new Set(matched.map(row => row.id))
  const links = attempt(view, 'index', 'veinLinks', () => veinLinksForTasks(reader, matchedIds, cache), { byTask: dictionary(), byVein: dictionary() })
  return matched.map(({ id, actorId, title }) => ({
    actorId,
    task: { id, title, veinIds: ownValue(links.byTask, id) ?? [], state: 'open' },
  }))
}

function openUnassignedTasks(view, scope, after, max) {
  const ids = recordIdsOf(view, 'task')
  const start = after === undefined ? 0 : ids.indexOf(after) + 1
  requireValue(start > 0 || after === undefined, 'Pass the cursor from the previous page of the same query', 'INVALID_CURSOR')
  const found = []
  for (const candidate of openWorkCandidates(view, scope, ids.slice(start))) {
    const record = compactOpenTask(view, candidate)
    if (record) found.push({ key: candidate.id, record })
    if (found.length === max) break
  }
  return found
}

function compactTaskItems(_view, found) {
  return { items: found.map(({ record }) => record), index: 'none' }
}

const KINDS = {
  tasks: { filters: ['state', 'outcome', 'vein'], maps: [RECORDS.task.collection, RECORDS.task.container], find: assignedTasks, items: taskItems, actor: true, resultKey: 'tasks' },
  todos: { filters: [], maps: ['comments', 'commentBodies'], find: openTodos, items: todoItems, actor: true, resultKey: 'todos' },
  open: { filters: ['goal', 'vein'], maps: [RECORDS.task.collection, RECORDS.task.container], find: openUnassignedTasks, items: compactTaskItems, actor: false, resultKey: 'tasks' },
}

function pageLimit(value) {
  if (value === undefined) return WORK_PAGE_SIZE
  if (value === 'all') return Infinity
  requireValue(typeof value === 'string' && /^\d{1,4}$/.test(value) && Number(value) >= 1 && Number(value) <= WORK_PAGE_MAX,
    `Supply --limit between 1 and ${WORK_PAGE_MAX}, or --all for every match`)
  return Number(value)
}

const encodeCursor = (boardVersion, query, after) => Buffer.from(JSON.stringify([1, boardVersion, query, after])).toString('base64url')

/**
 * The position a cursor names, for the same query at the same board version. A cursor from an earlier version is
 * refused with BOARD_CHANGED and the current version, so a change between pages is never read past silently.
 */
function openCursor(cursor, { workspaceId, heads, query }) {
  const invalid = () => new OperationError('INVALID_CURSOR', 'Pass the cursor from the previous page of the same query')
  let value
  try { value = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')) } catch { throw invalid() }
  if (!Array.isArray(value) || value.length !== 4 || value[0] !== 1 || !value.slice(1).every(part => typeof part === 'string') || value[2] !== query) throw invalid()
  const [, boardVersion, , after] = value
  let pinned
  try { pinned = decodeBoardVersion(boardVersion, workspaceId) } catch (error) { throw error.code === 'INVALID_BOARD_VERSION' ? invalid() : error }
  requireValue(sameHeads(pinned, heads), 'The board changed after the first page. Read again from the first page.', 'BOARD_CHANGED',
    { boardVersion: encodeBoardVersion({ workspaceId, heads }), cursorBoardVersion: boardVersion })
  return after
}

/**
 * One page of the tasks assigned to one Actor, that Actor's open to-dos, or open unassigned tasks in compact rows,
 * read from the board as it is now without building the board snapshot: the same items, in the same order, as
 * filtering the full board read gives. `query` holds WORK_PARAMS as text. `issues(view)` gives `{ byTask, indexed }`,
 * the issue links of every task and whether an index supplied them; by default they are read from every operation.
 *
 * Every page of one read is pinned to the board version of its first page: `page.cursor` reads the next page, and
 * is refused with BOARD_CHANGED once the board has changed. A limit of `all` returns every match in one page.
 */
export function readWork(workspace, query, { issues = view => ({ byTask: issueLinkIndex(view), indexed: false }) } = {}) {
  const kind = KINDS[Object.hasOwn(KINDS, query.kind) ? query.kind : '']
  requireValue(kind, 'Choose kind=tasks, kind=todos or kind=open')
  for (const name of ['assignee', 'state', 'outcome', 'vein', 'goal']) {
    if (name === 'assignee' && kind.actor) continue
    requireValue(query[name] === undefined || kind.filters.includes(name), `${query.kind} take no ${name} filter`)
  }
  const limit = pageLimit(query.limit)
  const raw = workspace.handle.doc()
  const heads = getHeads(raw)
  const { view, unreadable } = workspace.readable(raw)
  const workspaceId = view.workspaceId
  // A collection whose top-level maps cannot be read is shown empty (Workspace.snapshot()).
  const shown = maps => maps.every(map => isMapValue(raw[map]))
  const matches = query.kind === 'tasks' ? listFilters('task', query) : null
  const veinsShown = shown([RECORDS.vein.collection, RECORDS.vein.container])
  requireValue(query.vein === undefined || (veinsShown && holds(view, 'vein', query.vein)),
    `Unknown vein ID "${query.vein}". Run pardner veins to find a vein ID for --vein.`, 'NOT_FOUND')
  const goalsShown = shown([RECORDS.goal.collection, RECORDS.goal.container])
  requireValue(query.goal === undefined || (goalsShown && holds(view, 'goal', query.goal)),
    `Unknown goal ID "${query.goal}". Run pardner goals to find a goal ID for --goal.`, 'NOT_FOUND')
  let assignee = null
  if (kind.actor) {
    if (query.kind === 'tasks') requireValue(query.assignee !== '', 'Supply an Actor ID or handle for --assignee')
    assignee = resolveActor(view, query.assignee).id
  }
  const key = JSON.stringify([query.kind, assignee, query.state ?? null, query.outcome ?? null, query.vein ?? null, query.goal ?? null])
  const after = query.cursor === undefined ? undefined : openCursor(query.cursor, { workspaceId, heads, query: key })
  const found = shown(kind.maps) ? kind.find(view, { assignee, matches, vein: query.vein, goal: query.goal, veinsShown, goalsShown }, after, limit + 1) : []
  const complete = found.length <= limit
  const { items, index } = kind.items(view, found.slice(0, limit), { issues, tasksShown: shown(KINDS.tasks.maps) })
  const boardVersion = encodeBoardVersion({ workspaceId, heads })
  return {
    [kind.resultKey]: items, boardVersion,
    page: { limit: Number.isFinite(limit) ? limit : null, complete, cursor: complete ? null : encodeCursor(boardVersion, key, found[limit - 1].key), index },
    ...(unreadable.length ? { unreadable } : {}),
  }
}
