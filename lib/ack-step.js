import { sameHeads } from './heads.js'

/**
 * The replica's hub persistence acknowledgement as a pure step function: `ackStep(state, event)` returns the next
 * state and the actions the caller performs, with no I/O, clock or timer of its own. `WorkspaceRuntime`
 * (`synchronizeAcknowledgement`) is the only caller in the product: it captures heads, saves documents, asks the hub
 * and records the result, and feeds what it observed back in as the next event. A test or a simulator can drive the
 * same function directly, with any interleaving of events it chooses.
 *
 * One round, in order:
 *
 * - `begin`: the heads this request is about, captured in the step that found the signature outbox empty, and
 *   whether both documents are already saved locally. Throws while a signature is unwritten. Asks for `save` when
 *   either document is unsaved, else for `request`.
 * - `saved`: the local save finished. Asks for `request` with the captured heads.
 * - `receipt`: the hub's answer, whether the hub session is still the one asked (`current`) and whether this machine
 *   has since been removed. A changed session or a removal ends the round leaving the last error in place. An answer
 *   that is not an acknowledgement ends it with the error cleared. An acknowledgement must carry the hub's heads for
 *   both documents, and asks to `check` them against the local documents.
 * - `held`: the current board heads and whether this machine holds the hub's heads for each document. Asks to
 *   `persist` only when the board has not moved since `begin` and both are held; otherwise ends the round.
 * - `persisted`: the second local save finished; the same session and removal facts as `receipt`, and the current
 *   heads of both documents. Asks to `record` the captured heads (never the current ones) only while still enrolled
 *   and the board has still not moved. The current signature heads decide nothing; a signature written since stays
 *   unacknowledged because the captured ones are recorded.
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
      requireValue(!event.signaturesUnwritten, 'This machine’s newest signatures are not yet in the signature document', 'SIGNATURES_UNWRITTEN')
      const next = { phase: 'saving', heads: event.heads, signatureHeads: event.signatureHeads ?? null }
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
      const signed = state.signatureHeads !== null
      requireValue(Array.isArray(receipt.hubHeads) && (!signed || Array.isArray(receipt.hubSignatureHeads)), 'Invalid hub persistence acknowledgement')
      return { state: { ...state, phase: 'checking' },
        actions: [{ type: 'check', hubHeads: receipt.hubHeads, ...(signed ? { hubSignatureHeads: receipt.hubSignatureHeads } : {}) }] }
    }
    case 'held': {
      expect('checking')
      const signaturesHeld = state.signatureHeads === null || event.signatures
      if (sameHeads(event.heads, state.heads) && event.board && signaturesHeld) {
        return { state: { ...state, phase: 'confirming' }, actions: [{ type: 'persist' }] }
      }
      return done(true)
    }
    case 'persisted': {
      expect('confirming')
      if (!event.current) return done(false)
      if (!event.removed && sameHeads(event.heads, state.heads)) {
        // The requested snapshot, never the current heads: a signature written since stays unacknowledged.
        return done(true, [{ type: 'record', heads: state.heads, signatureHeads: state.signatureHeads }])
      }
      return done(true)
    }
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
  const signed = state.signatureHeads !== null
  return { state: { ...state, phase: 'requesting' },
    actions: [{ type: 'request', heads: state.heads, ...(signed ? { signatureHeads: state.signatureHeads } : {}) }] }
}

function requireValue(condition, message, code = 'INVALID_ARGUMENT') {
  if (!condition) throw Object.assign(new Error(message), { code })
}

function done(clearError, actions = []) {
  return { state: { phase: 'done' }, actions: [...actions, { type: 'done', clearError }] }
}
