import { isHeads, sameHeads } from './heads.js'

/**
 * The replica's hub persistence acknowledgement as a pure step function: `ackStep(state, event)` returns the next
 * state and the actions the caller performs, with no I/O, clock or timer of its own. `WorkspaceRuntime`
 * (`synchronizeAcknowledgement`) is the only caller in the product: it captures heads, saves the board, asks the hub
 * and records the result, and feeds what it observed back in as the next event. A test or a simulator can drive the
 * same function directly, with any interleaving of events it chooses.
 *
 * One round, in order:
 *
 * - `begin`: the heads this request is about, and whether they are already saved locally. Asks for `save` when they are
 *   not, else for `request`.
 * - `saved`: the local save finished. Asks for `request` with the captured heads.
 * - `receipt`: the hub's answer, whether the hub session is still the one asked (`current`) and whether this machine
 *   has since been removed. A changed session or a removal ends the round leaving the last error in place. An answer
 *   that is not an acknowledgement ends it with the error cleared. An acknowledgement must carry the hub's heads, and
 *   asks to `check` them against the local board.
 * - `held`: the current heads and whether this machine holds the hub's. Asks to `persist` only when the board has not
 *   moved since `begin` and it does; otherwise ends the round.
 * - `persisted`: the second local save finished; the same session and removal facts as `receipt`, and the current
 *   heads. Asks to `record` the captured heads only while still enrolled and the board has still not moved.
 *
 * Every round ends with one `done` action; `clearError` says whether the caller clears its last acknowledgement
 * error. A thrown error ends the round too: the caller reports its message as the acknowledgement error.
 *
 * The module imports nothing but `heads.js`, so it loads without Automerge or any other dependency.
 */
export const ACK_IDLE = Object.freeze({ phase: 'idle' })

export function ackStep(state, event) {
  const expect = phase => requireValue(state.phase === phase, `Acknowledgement event ${event.type} arrived in phase ${state.phase}`, 'ACK_STEP_ORDER')
  switch (event.type) {
    case 'begin': {
      expect('idle')
      const next = { phase: 'saving', heads: event.heads }
      return event.savedLocally ? request(next) : { state: next, actions: [{ type: 'save' }] }
    }
    case 'saved':
      expect('saving')
      return request(state)
    case 'receipt': {
      expect('requesting')
      if (!event.current || event.removed) return done(false)
      const { receipt } = event
      if (!receipt.acknowledged) return done(true)
      requireValue(isHeads(receipt.hubHeads), 'Invalid hub persistence acknowledgement')
      return { state: { ...state, phase: 'checking' }, actions: [{ type: 'check', hubHeads: receipt.hubHeads }] }
    }
    case 'held':
      expect('checking')
      if (!sameHeads(event.heads, state.heads) || !event.board) return done(true)
      return { state: { ...state, phase: 'confirming' }, actions: [{ type: 'persist' }] }
    case 'persisted':
      expect('confirming')
      if (!event.current) return done(false)
      return done(true, !event.removed && sameHeads(event.heads, state.heads) ? [{ type: 'record', heads: state.heads }] : [])
    default:
      throw new TypeError(`Unknown acknowledgement event ${event.type}`)
  }
}

/** The delay before the next round, or null when nothing is pending; an immediate retry only after a clean round. */
export function ackRetryDelay({ pending, again, error, retryMs }) {
  if (!pending) return null
  return again && !error ? 30 : retryMs
}

function request(state) {
  return { state: { ...state, phase: 'requesting' }, actions: [{ type: 'request', heads: state.heads }] }
}

function requireValue(condition, message, code = 'INVALID_ARGUMENT') {
  if (!condition) throw Object.assign(new Error(message), { code })
}

function done(clearError, actions = []) {
  return { state: { phase: 'done' }, actions: [...actions, { type: 'done', clearError }] }
}
