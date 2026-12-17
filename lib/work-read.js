import { getHeads, getObjectId } from '@automerge/automerge'
import { WORK_STATES } from '../shared/domain-vocab.js'
import { requestItem, requestOrder } from '../shared/requests.js'
import { decodeBoardVersion, encodeBoardVersion } from './board-version.js'
import { sameHeads } from './heads.js'
import {
  OUTCOMES, OperationError, RECORDS, commentDeleted, commentView, dictionary, holds, issueLinkIndex, noteUnreadable, ownValue, recordAlternatives,
  recordIdsOf, requireValue, resolveActor, storedRecord, taskState, todoCompletion, veinLinkIndex,
} from './workspace-schema.js'

/** Matches per page when the caller names no limit: an ordinary queue arrives whole, a long one in bounded pages. */
export const WORK_PAGE_SIZE = 100
export const WORK_PAGE_MAX = 1000
/** The query parameters of a work read (GET /automerge/work). */
export const WORK_PARAMS = Object.freeze(['kind', 'assignee', 'state', 'outcome', 'vein', 'limit', 'cursor'])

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
 * Comments assigned to `assignee` that are not deleted and that the assignee has not completed (its open requests),
 * in request order, after comment `after`, at most `max`. Every comment's metadata is read; only these are read in full.
 */
function openTodos(view, { assignee }, after, max) {
  const open = []
  for (const key of Object.keys(view.comments)) {
    const comment = attempt(view, 'comment', key, () => (commentDeleted(view, key) ? undefined : storedRecord(view, 'comment', 'comments', key)))
    if (comment?.assignedTo === assignee && !todoCompletion(view, key, assignee)) open.push({ key, id: comment.id, timestamp: comment.created_at })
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

const KINDS = {
  tasks: { filters: ['state', 'outcome', 'vein'], maps: [RECORDS.task.collection, RECORDS.task.container], find: assignedTasks, items: taskItems },
  todos: { filters: [], maps: ['comments', 'commentBodies'], find: openTodos, items: todoItems },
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
 * One page of the tasks assigned to one Actor, or of that Actor's open to-dos, read from the board as it is now
 * without building the board snapshot: the same items, in the same order, as filtering the full board read gives.
 * `query` holds WORK_PARAMS as text. `issues(view)` gives `{ byTask, indexed }`, the issue links of every task and
 * whether an index supplied them; by default they are read from every operation.
 *
 * Every page of one read is pinned to the board version of its first page: `page.cursor` reads the next page, and
 * is refused with BOARD_CHANGED once the board has changed. A limit of `all` returns every match in one page.
 */
export function readWork(workspace, query, { issues = view => ({ byTask: issueLinkIndex(view), indexed: false }) } = {}) {
  const kind = KINDS[Object.hasOwn(KINDS, query.kind) ? query.kind : '']
  requireValue(kind, 'Choose kind=tasks or kind=todos')
  for (const name of ['state', 'outcome', 'vein']) requireValue(query[name] === undefined || kind.filters.includes(name), `${query.kind} take no ${name} filter`)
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
  if (query.kind === 'tasks') requireValue(query.assignee !== '', 'Supply an Actor ID or handle for --assignee')
  const assignee = resolveActor(view, query.assignee).id
  const key = JSON.stringify([query.kind, assignee, query.state ?? null, query.outcome ?? null, query.vein ?? null])
  const after = query.cursor === undefined ? undefined : openCursor(query.cursor, { workspaceId, heads, query: key })
  const found = shown(kind.maps) ? kind.find(view, { assignee, matches, vein: query.vein }, after, limit + 1) : []
  const complete = found.length <= limit
  const { items, index } = kind.items(view, found.slice(0, limit), { issues, tasksShown: shown(KINDS.tasks.maps) })
  const boardVersion = encodeBoardVersion({ workspaceId, heads })
  return {
    [query.kind]: items, boardVersion,
    page: { limit: Number.isFinite(limit) ? limit : null, complete, cursor: complete ? null : encodeCursor(boardVersion, key, found[limit - 1].key), index },
    ...(unreadable.length ? { unreadable } : {}),
  }
}
