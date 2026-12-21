import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { ACK_IDLE, ackRetryDelay, ackStep } from '../lib/ack-step.js'

// ackStep is the replica's acknowledgement round with the I/O taken out (lib/ack-step.js). These tests drive it
// directly: a few named rounds, then seeded rounds where the board moves, the hub session changes and the hub answers
// with any heads at any point, checked against the rule the lifecycle model calls AckedHeadsPersisted.

const SEEDS = Number(process.env.PARDNER_ACK_SEEDS ?? 64)
const ROUNDS = Number(process.env.PARDNER_ACK_ROUNDS ?? 200)

function random(seed) {
  let state = seed >>> 0
  return () => { state = (Math.imul(state, 1664525) + 1013904223) >>> 0; return state / 2 ** 32 }
}

const head = n => n.toString(16).padStart(64, '0')
const BOARD = [head(1)]
const SIGNED = [head(2)]

function begin(overrides = {}) {
  return ackStep(ACK_IDLE, { type: 'begin', heads: BOARD, signatureHeads: SIGNED, savedLocally: true, signaturesUnwritten: false, ...overrides })
}

function checking() {
  return ackStep(begin().state, { type: 'receipt', current: true, removed: false, receipt: { acknowledged: true, hubHeads: BOARD, hubSignatureHeads: SIGNED } })
}

function confirming() {
  return ackStep(checking().state, { type: 'held', heads: BOARD, board: true, signatures: true })
}

describe('ackStep', () => {
  it('asks for nothing while a signature is unwritten', () => {
    assert.throws(() => begin({ signaturesUnwritten: true }), { code: 'SIGNATURES_UNWRITTEN' })
  })

  it('saves locally before asking the hub, and asks about the heads captured at begin', () => {
    const first = begin({ savedLocally: false })
    assert.deepEqual(first.actions, [{ type: 'save' }])
    const second = ackStep(first.state, { type: 'saved' })
    assert.deepEqual(second.actions, [{ type: 'request', heads: BOARD, signatureHeads: SIGNED }])
  })

  it('leaves the signature heads out of the request without a signature document', () => {
    const { actions } = begin({ signatureHeads: null })
    assert.deepEqual(actions, [{ type: 'request', heads: BOARD }])
  })

  it('without a signature document, needs and checks only the board heads, and records no signature heads', () => {
    let step = begin({ signatureHeads: null })
    step = ackStep(step.state, { type: 'receipt', current: true, removed: false, receipt: { acknowledged: true, hubHeads: BOARD } })
    assert.deepEqual(step.actions, [{ type: 'check', hubHeads: BOARD }])
    // The runtime has no signature document to check, so what it reports for one decides nothing.
    step = ackStep(step.state, { type: 'held', heads: BOARD, board: true, signatures: false })
    assert.deepEqual(step.actions, [{ type: 'persist' }])
    step = ackStep(step.state, { type: 'persisted', current: true, removed: false, heads: BOARD, signatureHeads: null })
    assert.deepEqual(step.actions, [{ type: 'record', heads: BOARD, signatureHeads: null }, { type: 'done', clearError: true }])
  })

  it('records the requested heads after the hub acknowledges and both saves complete', () => {
    let step = begin()
    step = ackStep(step.state, { type: 'receipt', current: true, removed: false, receipt: { acknowledged: true, hubHeads: BOARD, hubSignatureHeads: SIGNED } })
    assert.deepEqual(step.actions, [{ type: 'check', hubHeads: BOARD, hubSignatureHeads: SIGNED }])
    step = ackStep(step.state, { type: 'held', heads: BOARD, board: true, signatures: true })
    assert.deepEqual(step.actions, [{ type: 'persist' }])
    step = ackStep(step.state, { type: 'persisted', current: true, removed: false, heads: BOARD, signatureHeads: SIGNED })
    assert.deepEqual(step.actions, [{ type: 'record', heads: BOARD, signatureHeads: SIGNED }, { type: 'done', clearError: true }])
  })

  it('does not let an acknowledgement clear work made after begin', () => {
    let step = begin()
    step = ackStep(step.state, { type: 'receipt', current: true, removed: false, receipt: { acknowledged: true, hubHeads: BOARD, hubSignatureHeads: SIGNED } })
    step = ackStep(step.state, { type: 'held', heads: [head(3)], board: true, signatures: true })
    assert.deepEqual(step.actions, [{ type: 'done', clearError: true }])
  })

  it('checks the heads the hub reported, which may be newer than the ones asked about', () => {
    const hubHeads = [head(5)]
    const hubSignatureHeads = [head(6)]
    const step = ackStep(begin().state, { type: 'receipt', current: true, removed: false, receipt: { acknowledged: true, hubHeads, hubSignatureHeads } })
    assert.deepEqual(step.actions, [{ type: 'check', hubHeads, hubSignatureHeads }])
  })

  it('records nothing while this replica lacks the board or signature heads the hub reported', () => {
    for (const held of [{ board: false, signatures: true }, { board: true, signatures: false }]) {
      const step = ackStep(checking().state, { type: 'held', heads: BOARD, ...held })
      assert.deepEqual(step.actions, [{ type: 'done', clearError: true }])
    }
  })

  it('keeps the last error when the hub session changed or this machine was removed, whatever the reply holds', () => {
    // The session and removal are checked before the reply is read, so a refusal, a malformed acknowledgement or no
    // reply at all ends the round the same way.
    const replies = [{ acknowledged: true, hubHeads: BOARD, hubSignatureHeads: SIGNED }, { acknowledged: false },
      { acknowledged: true }, { acknowledged: true, hubHeads: BOARD }, { acknowledged: true, hubHeads: 'x', hubSignatureHeads: SIGNED }, null]
    for (const facts of [{ current: false, removed: false }, { current: true, removed: true }]) {
      for (const receipt of replies) {
        const step = ackStep(begin().state, { type: 'receipt', ...facts, receipt })
        assert.deepEqual(step.actions, [{ type: 'done', clearError: false }], JSON.stringify({ facts, receipt }))
      }
    }
  })

  it('after the second save, keeps the last error on a changed session and records nothing on a removal or a moved board', () => {
    const persisted = facts => ackStep(confirming().state, { type: 'persisted', current: true, removed: false, heads: BOARD, signatureHeads: SIGNED, ...facts }).actions
    assert.deepEqual(persisted({ current: false }), [{ type: 'done', clearError: false }])
    // Unlike at the receipt, a removal seen after the second save clears the error, as before the split.
    assert.deepEqual(persisted({ removed: true }), [{ type: 'done', clearError: true }])
    assert.deepEqual(persisted({ heads: [head(3)] }), [{ type: 'done', clearError: true }])
    assert.deepEqual(persisted({ removed: true, heads: [head(3)] }), [{ type: 'done', clearError: true }])
    // A signature written since does not stop the record, and is not recorded.
    assert.deepEqual(persisted({ signatureHeads: [head(4)] }), [{ type: 'record', heads: BOARD, signatureHeads: SIGNED }, { type: 'done', clearError: true }])
  })

  it('clears the error, records nothing, when the hub does not hold the heads yet', () => {
    const step = ackStep(begin().state, { type: 'receipt', current: true, removed: false, receipt: { acknowledged: false } })
    assert.deepEqual(step.actions, [{ type: 'done', clearError: true }])
  })

  it('refuses an acknowledgement without the hub heads of both documents', () => {
    // Missing, or present but not a list of heads.
    const receipts = [{ hubHeads: BOARD }, { hubSignatureHeads: SIGNED }, { hubHeads: BOARD, hubSignatureHeads: 'x' },
      ...['', 'x', null, {}].map(hubHeads => ({ hubHeads, hubSignatureHeads: SIGNED })),
      ...[null, {}].map(hubSignatureHeads => ({ hubHeads: BOARD, hubSignatureHeads }))]
    for (const receipt of receipts) {
      assert.throws(() => ackStep(begin().state, { type: 'receipt', current: true, removed: false, receipt: { acknowledged: true, ...receipt } }),
        { message: 'Invalid hub persistence acknowledgement' }, JSON.stringify(receipt))
    }
  })

  it('refuses every event outside its own phase', () => {
    const events = {
      begin: { type: 'begin', heads: BOARD, signatureHeads: SIGNED, savedLocally: false, signaturesUnwritten: false },
      saved: { type: 'saved' },
      receipt: { type: 'receipt', current: true, removed: false, receipt: { acknowledged: true, hubHeads: BOARD, hubSignatureHeads: SIGNED } },
      held: { type: 'held', heads: BOARD, board: true, signatures: true },
      persisted: { type: 'persisted', current: true, removed: false, heads: BOARD, signatureHeads: SIGNED },
    }
    // A reply or a save seen from a stale session, or after a removal, is refused outside its phase too.
    for (const type of ['receipt', 'persisted']) {
      events[`${type} from a stale session`] = { ...events[type], current: false }
      events[`${type} after a removal`] = { ...events[type], removed: true }
    }
    // Each phase and the one event it accepts, reached by the round that saves first.
    const phases = [['idle', 'begin']]
    let state = ACK_IDLE
    for (const type of ['begin', 'saved', 'receipt', 'held']) {
      state = ackStep(state, events[type]).state
      phases.push([state.phase, { idle: 'begin', saving: 'saved', requesting: 'receipt', checking: 'held', confirming: 'persisted' }[state.phase], state])
    }
    for (const [phase, accepted, at = ACK_IDLE] of phases) {
      for (const type of Object.keys(events).filter(type => events[type].type !== accepted)) {
        assert.throws(() => ackStep(at, events[type]), { code: 'ACK_STEP_ORDER' }, `${type} in ${phase}`)
      }
      assert.throws(() => ackStep(at, { type: 'acked' }), TypeError, `an unknown event in ${phase}`)
    }
    // The state each way a round ends returns refuses every event, a new begin included: a round is never reused.
    const ends = {
      'stale session at the receipt': ackStep(begin().state, { ...events.receipt, current: false }),
      'not acknowledged': ackStep(begin().state, { ...events.receipt, receipt: { acknowledged: false } }),
      'not held': ackStep(checking().state, { ...events.held, board: false }),
      'stale after the save': ackStep(confirming().state, { ...events.persisted, current: false }),
      recorded: ackStep(confirming().state, events.persisted),
    }
    for (const [name, end] of Object.entries(ends)) {
      assert.equal(end.actions.at(-1).type, 'done', name)
      for (const type of Object.keys(events)) {
        assert.throws(() => ackStep(end.state, events[type]), { code: 'ACK_STEP_ORDER' }, `${type} after ${name}`)
      }
      assert.throws(() => ackStep(end.state, { type: 'acked' }), TypeError, `an unknown event after ${name}`)
    }
  })

  it('retries soon only after a clean round that was asked to run again', () => {
    assert.equal(ackRetryDelay({ pending: false, again: true, error: null, retryMs: 500 }), null)
    assert.equal(ackRetryDelay({ pending: true, again: true, error: null, retryMs: 500 }), 30)
    assert.equal(ackRetryDelay({ pending: true, again: true, error: 'down', retryMs: 500 }), 500)
    assert.equal(ackRetryDelay({ pending: true, again: false, error: null, retryMs: 500 }), 500)
  })
})

// A small world for the seeded rounds. The board and signature document are lists of edits whose heads are their last
// edit; the hub holds some prefix of each, and may report one edit of either that this replica has not received. Between
// any two steps the replica may edit, the hub may persist more, the hub session may change and this machine may be
// removed (it rejoins with a new session at the next round). The driver answers each action from that world, as
// WorkspaceRuntime does, and the checks below hold for every seed.
function world(rand) {
  const w = { board: 1, signed: 1, saved: { board: 1, signed: 1 }, hub: { board: 0, signed: 0 }, session: 1, removed: false }
  const heads = n => (n ? [head(n)] : [])
  // hasHeads over linear histories: a document holds the heads of any edit up to its own last one.
  const holds = (n, hubHeads) => hubHeads.every(h => parseInt(h, 16) <= n)
  return {
    w,
    heads,
    holds,
    jitter() {
      const roll = rand()
      if (roll < 0.15) w.board += 1
      else if (roll < 0.25) w.signed += 1
      else if (roll < 0.45) { w.hub.board = Math.min(w.board, w.hub.board + 1 + Math.floor(rand() * 2)); w.hub.signed = Math.min(w.signed, w.hub.signed + 1) }
      else if (roll < 0.48) w.session += 1
      else if (roll < 0.49) w.removed = true
    },
    save() { w.saved = { board: w.board, signed: w.signed } },
  }
}

describe('ackStep over seeded rounds', () => {
  // Outcomes are counted over every seed: one seed's rounds need not reach them all.
  const totals = { recorded: 0, refused: 0, stale: 0, thrown: 0, keptError: 0 }
  let seedsRun = 0
  for (let seed = 1; seed <= SEEDS; seed++) {
    it(`seed ${seed}: records only requested heads the hub holds and nothing newer than begin`, () => {
      const rand = random(seed)
      const { w, heads, holds, jitter, save } = world(rand)
      let acknowledged = { board: 0, signed: 0 }
      for (let round = 0; round < ROUNDS; round++) {
        if (rand() < 0.3) jitter()
        if (w.removed) { w.removed = false; w.session += 1 }
        const captured = { board: w.board, signed: w.signed }
        // Now and then a signature is still in the outbox when the round begins.
        const unwritten = rand() < 0.05
        const unsaved = w.saved.board !== w.board || w.saved.signed !== w.signed
        let session = null
        let receipt = null
        let reported = { board: 0, signed: 0 }
        let heldAtCheck = false
        let boardAtSave = null
        let last = null
        let enrolled = true
        let step
        try {
          step = ackStep(ACK_IDLE, { type: 'begin', heads: heads(captured.board), signatureHeads: heads(captured.signed), savedLocally: !unsaved, signaturesUnwritten: unwritten })
        } catch (error) {
          assert.equal(error.code, 'SIGNATURES_UNWRITTEN')
          assert.ok(unwritten)
          totals.thrown += 1
          continue
        }
        const trace = []
        let finished = null
        for (let guard = 0; !finished; guard++) {
          assert.ok(guard < 8, 'a round ends within its five steps')
          let event = null
          for (const action of step.actions) {
            trace.push(action.type)
            if (action.type === 'done') {
              // The last error stays only when the hub session changed, or when this machine was removed by the time the
              // hub answered; a removal seen after the second save clears it, as before the split.
              const keep = (last.type === 'receipt' && (!last.current || last.removed)) || (last.type === 'persisted' && !last.current)
              assert.equal(action.clearError, !keep, `clearError after ${last.type}`)
              if (keep) totals.keptError += 1
              finished = action
              break
            }
            if (rand() < 0.35) jitter()
            if (action.type === 'record') {
              // AckedHeadsPersisted: the snapshot asked about, still current, and held by the hub.
              assert.deepEqual(action.heads, heads(captured.board))
              assert.deepEqual(action.signatureHeads, heads(captured.signed))
              assert.ok(w.hub.board >= captured.board && w.hub.signed >= captured.signed, 'the hub holds what is recorded')
              assert.equal(trace.at(-2), 'persist', 'a local save precedes the record')
              assert.equal(boardAtSave, captured.board, 'the board had not moved by the second save')
              // And this replica already had every change the hub reported holding, so nothing on the hub is missing here.
              assert.ok(heldAtCheck, 'the replica holds the heads the hub reported')
              // Only for the hub session that answered, and only while this machine is still enrolled.
              assert.ok(enrolled, 'the same session answered and confirmed, and this machine was not removed')
              acknowledged = { ...captured }
              totals.recorded += 1
            } else if (action.type === 'save') {
              save()
              event = { type: 'saved' }
            } else if (action.type === 'request') {
              assert.deepEqual(action.heads, heads(captured.board))
              assert.deepEqual(action.signatureHeads, heads(captured.signed))
              session = w.session
              // An honest hub acknowledges only heads it holds, and reports its own heads, which may include a change
              // from another machine this replica has not received yet. Now and then its answer is malformed.
              const persisted = w.hub.board >= captured.board && w.hub.signed >= captured.signed
              reported = { board: w.hub.board + (rand() < 0.2 ? 1 : 0), signed: w.hub.signed + (rand() < 0.2 ? 1 : 0) }
              receipt = !persisted ? { acknowledged: false }
                : rand() < 0.05 ? { acknowledged: true, hubHeads: heads(reported.board) }
                  : { acknowledged: true, hubHeads: heads(reported.board), hubSignatureHeads: heads(reported.signed) }
              if (rand() < 0.35) jitter()
              const current = session === w.session
              enrolled = current && !w.removed
              event = { type: 'receipt', receipt, current, removed: current && w.removed }
            } else if (action.type === 'check') {
              // The step asks about the heads the hub reported, and the driver answers for those heads, as the runtime does.
              assert.deepEqual(action.hubHeads, receipt.hubHeads)
              assert.deepEqual(action.hubSignatureHeads, receipt.hubSignatureHeads)
              heldAtCheck = reported.board <= w.board && reported.signed <= w.signed
              event = { type: 'held', heads: heads(w.board), board: w.board === captured.board && holds(w.board, action.hubHeads), signatures: holds(w.signed, action.hubSignatureHeads) }
            } else if (action.type === 'persist') {
              save()
              if (rand() < 0.35) jitter()
              const current = session === w.session
              enrolled &&= current && !w.removed
              boardAtSave = w.board
              event = { type: 'persisted', current, removed: current && w.removed, heads: heads(w.board), signatureHeads: heads(w.signed) }
            }
          }
          if (finished) break
          last = event
          try {
            step = ackStep(step.state, event)
          } catch (error) {
            // Only an acknowledgement from the current session, to a machine still enrolled, is read at all.
            assert.equal(error.message, 'Invalid hub persistence acknowledgement')
            assert.ok(event.type === 'receipt' && event.current && !event.removed, 'a stale or removed reply is never read')
            totals.thrown += 1
            break
          }
        }
        if (finished && !trace.includes('record')) totals[trace.includes('persist') ? 'stale' : 'refused'] += 1
        // syncPending is false only when the acknowledged heads are the current ones; they never run ahead of the hub.
        assert.ok(w.hub.board >= acknowledged.board && w.hub.signed >= acknowledged.signed)
      }
      seedsRun += 1
    })
  }

  it('the seeded rounds reach every outcome', t => {
    if (seedsRun < SEEDS) return t.skip('only some seeds ran')
    for (const [outcome, count] of Object.entries(totals)) assert.ok(count > 0, `no round reached ${outcome}: ${JSON.stringify(totals)}`)
  })
})
