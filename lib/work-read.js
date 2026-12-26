import { getHeads, getObjectId } from '@automerge/automerge'
import { requestItem, requestOrder } from '../shared/requests.js'
import { decodeBoardVersion, encodeBoardVersion } from './board-version.js'
import { sameHeads } from './heads.js'
import { WORK_PAGE_MAX, WORK_PAGE_SIZE, WORK_PARAMS, listFilters } from './schema-primitives.js'
import {
  OperationError, RECORDS, commentDeleted, commentView, dictionary, goalSummary, holds, issueLinkIndex, noteUnreadable, ownValue, recordAlternatives,
  recordIdsOf, recordValues, requireValue, resolveActor, storedRecord, storedRecords, taskState, todoCompletions, veinLinkIndex, veinSummary,
} from './workspace-schema.js'

export { WORK_PAGE_MAX, WORK_PAGE_SIZE, WORK_PARAMS, listFilters }

const isMapValue = value => value !== null && typeof value === 'object' && !Array.isArray(value) && typeof getObjectId(value) === 'string'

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

function settledEnded(view, kind, id) {
  const choices = recordAlternatives(view, kind, id, 'outcome')
  return choices.length === 1 && choices[0].value !== null
}

function goalVeinSet(view, goal, veinsShown = true) {
  const veins = new Set()
  if (!veinsShown) return veins
  for (const veinId of recordIdsOf(view, 'vein')) {
    const inGoal = attempt(view, 'vein', veinId, () => holds(view, 'vein', veinId) && recordValues(view, 'vein', veinId, 'goalId').includes(goal), false)
    if (inGoal) veins.add(veinId)
  }
  return veins
}

function isVeinOpen(view, veinId, { veinsShown = true, goalsShown = true, cache } = {}) {
  if (cache?.has(veinId)) return cache.get(veinId)
  const open = attempt(view, 'vein', veinId, () => {
    if (!veinsShown || !holds(view, 'vein', veinId)) return true
    if (settledEnded(view, 'vein', veinId)) return false
    if (!goalsShown) return true
    const readableGoals = recordValues(view, 'vein', veinId, 'goalId').filter(goalId => holds(view, 'goal', goalId))
    if (!readableGoals.length) return true
    return readableGoals.some(goalId => !attempt(view, 'goal', goalId, () => settledEnded(view, 'goal', goalId), false))
  }, true)
  cache?.set(veinId, open)
  return open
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
  const taskVeins = () => ownValue((links ?? attempt(view, 'index', 'veinLinks', () => veinLinkIndex(view), { byTask: dictionary(), byVein: dictionary() })).byTask, taskId) ?? []
  let veinIds
  if (vein !== undefined || goal !== undefined) {
    veinIds = taskVeins()
    if (vein !== undefined && !veinIds.includes(vein)) return false
    if (goal !== undefined) {
      const inGoal = goalVeins ?? goalVeinSet(view, goal, veinsShown)
      if (!veinIds.some(veinId => inGoal.has(veinId))) return false
    }
  }
  const eligibleTask = attempt(view, 'task', taskId, () => {
    const assignees = recordAlternatives(view, 'task', taskId, 'assignee')
    if (assignees.length !== 1 || assignees[0].value !== null) return false
    const outcomes = recordAlternatives(view, 'task', taskId, 'outcome')
    return !outcomes.some(choice => choice.value !== null)
  }, false)
  if (!eligibleTask) return false
  veinIds ??= taskVeins()
  return veinIds.length === 0 || veinIds.some(veinId => isVeinOpen(view, veinId, { veinsShown, goalsShown, cache: veinOpen }))
}

// Both the list and the wait use this scan. Share the indexes across candidates and
// defer reading descriptions, tags and other fields until a row is actually needed.
export function* openWorkCandidates(view, { goal, vein, veinsShown, goalsShown }, ids = recordIdsOf(view, 'task')) {
  const goalVeins = goal === undefined ? undefined : goalVeinSet(view, goal, veinsShown)
  if (goalVeins && !goalVeins.size) return
  const veinOpen = new Map()
  let links
  for (const id of ids) {
    links ??= attempt(view, 'index', 'veinLinks', () => veinLinkIndex(view), { byTask: dictionary(), byVein: dictionary() })
    if (isOpenWork(view, id, { goal, vein, links, goalVeins, veinOpen, veinsShown, goalsShown })) {
      yield { id, veinIds: ownValue(links.byTask, id) ?? [] }
    }
  }
}

export function compactOpenTask(view, { id, veinIds }) {
  const state = attempt(view, 'task', id, () => taskState(view, id))
  if (!state || state.task.state !== 'open' || state.task.assignee !== null || state.conflicts.assignee) return
  return { id: state.task.id, title: state.task.title, veinIds, state: state.task.state }
}

/**
 * Tasks among `ids` that another Actor gave to `assignee` since the caller's version: each is open, every assignee
 * alternative names `assignee`, and someone else assigned it or reopened it. `earlier(id, field)` holds the operations
 * already behind that field at that version. The Actor's own claims are left out, so a wait resumed from a version
 * saved before a claim does not report it back.
 */
export function newlyAssigned(view, assignee, ids, earlier) {
  const found = []
  let links
  for (const id of ids ?? recordIdsOf(view, 'task')) {
    const row = attempt(view, 'task', id, () => {
      const read = field => recordAlternatives(view, 'task', id, field)
      const assignees = read('assignee'), outcomes = read('outcome')
      if (!assignees.length || assignees.some(choice => choice.value !== assignee) || outcomes.some(choice => choice.value !== null)) return
      const byAnother = (choices, known) => choices.find(choice => choice.actorId !== assignee && !known.has(choice.operationId))
      const known = earlier(id, 'outcome')
      // A task's first outcome comes with its creation; only a later one is a reopening.
      const cause = byAnother(assignees, earlier(id, 'assignee')) ?? (known.size ? byAnother(outcomes, known) : undefined)
      return cause && { actorId: cause.actorId, task: taskState(view, id).task }
    })
    if (!row) continue
    links ??= attempt(view, 'index', 'veinLinks', () => veinLinkIndex(view), { byTask: dictionary(), byVein: dictionary() })
    found.push({ actorId: row.actorId, task: { id, title: row.task.title, veinIds: ownValue(links.byTask, id) ?? [], state: row.task.state } })
  }
  return found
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

/** The board's Actors without building the full board snapshot. */
export function readActors(workspace) {
  const raw = workspace.handle.doc()
  const heads = getHeads(raw)
  const { view, unreadable } = workspace.readable(raw)
  const actors = attempt(view, 'index', 'actors', () => Object.fromEntries(storedRecords(view, 'actor', 'actors')), {})
  return { actors, workspaceId: view.workspaceId, heads, boardVersion: encodeBoardVersion({ workspaceId: view.workspaceId, heads }), ...(unreadable.length ? { unreadable } : {}) }
}

/** The board's goals, filtered by `--state` and `--outcome`, without building the full board snapshot. */
export function readGoals(workspace, query = {}) {
  const matches = listFilters('goal', query)
  const raw = workspace.handle.doc()
  const heads = getHeads(raw)
  const { view, unreadable } = workspace.readable(raw)
  const shown = [RECORDS.goal.collection, RECORDS.goal.container].every(map => isMapValue(raw[map]))
  const goals = shown
    ? recordIdsOf(view, 'goal').flatMap(id => {
        const goal = attempt(view, 'goal', id, () => goalSummary(view, id))
        return goal && matches(goal) ? [goal] : []
      })
    : []
  return { goals, workspaceId: view.workspaceId, heads, boardVersion: encodeBoardVersion({ workspaceId: view.workspaceId, heads }), ...(unreadable.length ? { unreadable } : {}) }
}

/** The board's veins, filtered by `--goal`, `--state` and `--outcome`, without building the full board snapshot. */
export function readVeins(workspace, query = {}) {
  const matches = listFilters('vein', query)
  const raw = workspace.handle.doc()
  const heads = getHeads(raw)
  const { view, unreadable } = workspace.readable(raw)
  const goalsShown = [RECORDS.goal.collection, RECORDS.goal.container].every(map => isMapValue(raw[map]))
  requireValue(query.goal === undefined || (goalsShown && holds(view, 'goal', query.goal)),
    `Unknown goal ID "${query.goal}". Run pardner goals to find a goal ID for --goal.`, 'NOT_FOUND')
  const veinsShown = [RECORDS.vein.collection, RECORDS.vein.container].every(map => isMapValue(raw[map]))
  const tasksShown = [RECORDS.task.collection, RECORDS.task.container].every(map => isMapValue(raw[map]))
  const noLinks = () => ({ byTask: dictionary(), byVein: dictionary() })
  const links = !tasksShown ? noLinks() : attempt(view, 'index', 'veinLinks', () => veinLinkIndex(view), noLinks())
  const taskCache = new Map()
  const readTask = taskId => {
    if (!tasksShown) return undefined
    if (!taskCache.has(taskId)) {
      taskCache.set(taskId, attempt(view, 'task', taskId, () => {
        const choices = recordAlternatives(view, 'task', taskId, 'outcome')
        return { hasVerdictOutcome: choices.length > 0 && choices.every(choice => choice.value !== null) }
      }))
    }
    return taskCache.get(taskId)
  }
  const veins = veinsShown
    ? recordIdsOf(view, 'vein').flatMap(id => {
        const vein = attempt(view, 'vein', id, () => veinSummary(view, id, links, readTask))
        return vein && (!query.goal || vein.goalIds.includes(query.goal)) && matches(vein) ? [vein] : []
      })
    : []
  return { veins, workspaceId: view.workspaceId, heads, boardVersion: encodeBoardVersion({ workspaceId: view.workspaceId, heads }), ...(unreadable.length ? { unreadable } : {}) }
}

/** All tasks matching `--state`, `--outcome`, and `--vein`, or a single task's state/conflicts by `id`, without building the full board snapshot. */
export function readTasks(workspace, query = {}, { issues = view => ({ byTask: issueLinkIndex(view), indexed: false }) } = {}) {
  if (query.id !== undefined) {
    const state = workspace.context((view, id) => taskState(view, id), query.id)
    return { ...state, boardVersion: encodeBoardVersion(state) }
  }
  const matches = listFilters('task', query)
  const raw = workspace.handle.doc()
  const heads = getHeads(raw)
  const { view, unreadable } = workspace.readable(raw)
  const veinsShown = [RECORDS.vein.collection, RECORDS.vein.container].every(map => isMapValue(raw[map]))
  requireValue(query.vein === undefined || (veinsShown && holds(view, 'vein', query.vein)),
    `Unknown vein ID "${query.vein}". Run pardner veins to find a vein ID for --vein.`, 'NOT_FOUND')
  const tasksShown = [RECORDS.task.collection, RECORDS.task.container].every(map => isMapValue(raw[map]))
  const found = []
  if (tasksShown) {
    const links = attempt(view, 'index', 'veinLinks', () => veinLinkIndex(view), { byTask: dictionary(), byVein: dictionary() })
    for (const id of recordIdsOf(view, 'task')) {
      const state = attempt(view, 'task', id, () => taskState(view, id))
      if (!state) continue
      const record = { ...state.task, veinIds: ownValue(links.byTask, id) ?? [], revisions: state.revisions, conflicts: state.conflicts }
      if (matches(record) && (!query.vein || record.veinIds.includes(query.vein))) found.push({ key: id, record })
    }
  }
  const { items } = taskItems(view, found, { issues })
  return { tasks: items, workspaceId: view.workspaceId, heads, boardVersion: encodeBoardVersion({ workspaceId: view.workspaceId, heads }), ...(unreadable.length ? { unreadable } : {}) }
}

/** Branches of a task (or tasks with matching `branch_of`), without reading unrelated tasks or building the full board snapshot. */
export function readBranches(workspace, query = {}, { issues = view => ({ byTask: issueLinkIndex(view), indexed: false }) } = {}) {
  const raw = workspace.handle.doc()
  const heads = getHeads(raw)
  const { view, unreadable } = workspace.readable(raw)
  const tasksShown = [RECORDS.task.collection, RECORDS.task.container].every(map => isMapValue(raw[map]))
  const found = []
  if (tasksShown) {
    let links
    for (const id of recordIdsOf(view, 'task')) {
      const stored = attempt(view, 'task', id, () => storedRecord(view, 'task', 'threads', id))
      if (!stored) continue
      if (stored.branch?.parentId !== query.task) continue
      const state = attempt(view, 'task', id, () => taskState(view, id))
      if (!state) continue
      links ??= attempt(view, 'index', 'veinLinks', () => veinLinkIndex(view), { byTask: dictionary(), byVein: dictionary() })
      const record = { ...state.task, veinIds: ownValue(links.byTask, id) ?? [], revisions: state.revisions, conflicts: state.conflicts }
      found.push({ key: id, record })
    }
  }
  const { items } = taskItems(view, found, { issues })
  return { branches: items, workspaceId: view.workspaceId, heads, boardVersion: encodeBoardVersion({ workspaceId: view.workspaceId, heads }), ...(unreadable.length ? { unreadable } : {}) }
}
