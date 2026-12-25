import { createHash } from 'node:crypto'
import { GOAL_FIELDS, OUTCOMES, TASK_FIELDS, VEIN_FIELDS, WORK_STATES } from '../shared/domain-vocab.js'

// The board's rules that need no board: record kinds and IDs, input checks, list filters and canonical JSON. Every
// `pardner` command loads this file, and most only call a running service over HTTP, so nothing here may import
// Automerge, directly or through another module (test/cli-errors.test.js); lib/workspace-schema.js reads boards.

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

// Automerge's isImmutableString, which knows its text objects by this registered symbol, without loading Automerge.
const BOARD_TEXT = Symbol.for('_am_immutableString')
const isBoardText = value => typeof value === 'object' && value !== null && Object.hasOwn(value, BOARD_TEXT)

export function canonical(value) {
  if (isBoardText(value)) return JSON.stringify(value.toString())
  if (typeof value === 'bigint') return JSON.stringify(value.toString())
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`
  if (value && typeof value === 'object') {
    return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${canonical(value[key])}`).join(',')}}`
  }
  return JSON.stringify(value)
}

/** Matches per page when the caller names no limit: an ordinary queue arrives whole, a long one in bounded pages. */
export const WORK_PAGE_SIZE = 100
export const WORK_PAGE_MAX = 1000

/** Whether a task, goal or vein passes `--state` and `--outcome`; the outcome filter checks every concurrent alternative. */
export function listFilters(kind, { state, outcome }) {
  requireValue(state === undefined || WORK_STATES.includes(state), `Invalid --state "${state}" for ${kind}s. Choose one of: ${WORK_STATES.join(', ')}`)
  requireValue(outcome === undefined || outcome === 'none' || OUTCOMES.includes(outcome), `Invalid --outcome "${outcome}". Choose one of: ${OUTCOMES.join(', ')}, none`)
  return record => {
    const outcomes = record.conflicts.outcome?.map(choice => choice.value) ?? [record.outcome]
    return (!state || record.state === state) && (!outcome || outcomes.includes(outcome === 'none' ? null : outcome))
  }
}
