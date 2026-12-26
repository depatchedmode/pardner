import { createHash } from 'node:crypto'
import { GOAL_FIELDS, OUTCOMES, SCHEMA_VERSION, TASK_FIELDS, VEIN_FIELDS, WORK_STATES } from '../shared/domain-vocab.js'

export { GOAL_FIELDS, OUTCOMES, SCHEMA_VERSION, TASK_FIELDS, VEIN_FIELDS, WORK_STATES }

/**
 * Each kind of thread. Every thread is one record in `threads` and one register per field in `threadFields`, keyed
 * `id:field`. A thread's kind is the prefix of its ID (recordId), so it is fixed when the thread is created and no
 * later write can change it.
 */
export const RECORDS = {
  task: { collection: 'threads', container: 'threadFields', fields: TASK_FIELDS, label: 'Task' },
  goal: { collection: 'threads', container: 'threadFields', fields: GOAL_FIELDS, label: 'Goal' },
  vein: { collection: 'threads', container: 'threadFields', fields: VEIN_FIELDS, label: 'Vein' },
}
const KIND_PREFIX = new RegExp(`^(${Object.keys(RECORDS).join('|')})-`)
/** The kind of thread `id` names, from its prefix, or null when it names none. */
export const threadKind = id => (typeof id === 'string' ? KIND_PREFIX.exec(id)?.[1] ?? null : null)
// An integer JSON cannot hold (Automerge reads one as a BigInt) is shown as its digits, so one value never stops a view.
const jsonSafe = (key, value) => (typeof value === 'bigint' ? value.toString() : value)
export const plain = value => JSON.parse(JSON.stringify(value, jsonSafe))
/**
 * A dictionary keyed by board data: no prototype, so a key such as `__proto__` or `constructor` is only data, and no
 * write through it can reach a shared prototype. JSON.stringify writes it as an ordinary object.
 */
export const dictionary = () => Object.create(null)
/** `map[key]` when it is `map`'s own property (an Automerge map, a plain object or a dictionary), else undefined. */
export const ownValue = (map, key) => (map !== null && typeof map === 'object' && (typeof key === 'string' || typeof key === 'number') && Object.hasOwn(map, key) ? map[key] : undefined)
export const digest = value => createHash('sha256').update(value).digest('hex')
export const recordId = (prefix, operationId) => `${prefix}-${digest(operationId).slice(0, 24)}`
export const isRecordId = (prefix, value) => new RegExp(`^${prefix}-[a-f0-9]{24}$`).test(value)

export class OperationError extends Error {
  constructor(code, message, details = null) {
    super(message)
    this.name = 'OperationError'
    this.code = code
    this.details = details
  }
}

export function requireValue(condition, message, code = 'INVALID_ARGUMENT', details = null) {
  if (!condition) throw new OperationError(code, message, details)
}

export function identifier(value, name) {
  requireValue(typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(value)
    && !Object.hasOwn(Object.prototype, value), `${name} must be a nonempty identifier`)
  return value
}

export function object(value, name) {
  requireValue(value && typeof value === 'object' && !Array.isArray(value), `${name} must be an object`)
  return value
}

export function text(value, name, allowEmpty = false) {
  requireValue(typeof value === 'string' && (allowEmpty || value.trim().length > 0), `${name} must be text${allowEmpty ? '' : ' with content'}`)
  return value
}

/** Canonical JSON for plain JS values without requiring Automerge WASM. */
export function canonicalJson(value) {
  if (typeof value === 'bigint') return JSON.stringify(value.toString())
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`
  if (value && typeof value === 'object') {
    return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(',')}}`
  }
  return JSON.stringify(value)
}

/** Matches per page when the caller names no limit: an ordinary queue arrives whole, a long one in bounded pages. */
export const WORK_PAGE_SIZE = 100
export const WORK_PAGE_MAX = 1000
/** The query parameters of a work read (GET /automerge/work). */
export const WORK_PARAMS = Object.freeze(['kind', 'assignee', 'state', 'outcome', 'vein', 'goal', 'limit', 'cursor'])

/** Whether a task, goal or vein passes `--state` and `--outcome`; the outcome filter checks every concurrent alternative. */
export function listFilters(kind, { state, outcome }) {
  requireValue(state === undefined || WORK_STATES.includes(state), `Invalid --state "${state}" for ${kind}s. Choose one of: ${WORK_STATES.join(', ')}`)
  requireValue(outcome === undefined || outcome === 'none' || OUTCOMES.includes(outcome), `Invalid --outcome "${outcome}". Choose one of: ${OUTCOMES.join(', ')}, none`)
  return record => {
    const outcomes = record.conflicts.outcome?.map(choice => choice.value) ?? [record.outcome]
    return (!state || record.state === state) && (!outcome || outcomes.includes(outcome === 'none' ? null : outcome))
  }
}
