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

  it('keeps the last error when the hub session changed or this machine was removed', () => {
    for (const facts of [{ current: false, removed: false }, { current: true, removed: true }]) {
      const step = ackStep(begin().state, { type: 'receipt', ...facts, receipt: { acknowledged: true, hubHeads: BOARD, hubSignatureHeads: SIGNED } })
      assert.deepEqual(step.actions, [{ type: 'done', clearError: false }])
    }
  })

  it('clears the error, records nothing, when the hub does not hold the heads yet', () => {
    const step = ackStep(begin().state, { type: 'receipt', current: true, removed: false, receipt: { acknowledged: false } })
    assert.deepEqual(step.actions, [{ type: 'done', clearError: true }])
  })

  it('refuses an acknowledgement without the hub heads of both documents', () => {
    assert.throws(() => ackStep(begin().state, { type: 'receipt', current: true, removed: false, receipt: { acknowledged: true, hubHeads: BOARD } }),
      { message: 'Invalid hub persistence acknowledgement' })
  })

  it('refuses events out of order', () => {
    assert.throws(() => ackStep(ACK_IDLE, { type: 'persisted', current: true, removed: false, heads: BOARD }), { code: 'ACK_STEP_ORDER' })
  })

  it('retries soon only after a clean round that was asked to run again', () => {
    assert.equal(ackRetryDelay({ pending: false, again: true, error: null, retryMs: 500 }), null)
    assert.equal(ackRetryDelay({ pending: true, again: true, error: null, retryMs: 500 }), 30)
    assert.equal(ackRetryDelay({ pending: true, again: true, error: 'down', retryMs: 500 }), 500)
    assert.equal(ackRetryDelay({ pending: true, again: false, error: null, retryMs: 500 }), 500)
  })
})

// A small world for the seeded rounds. The board and signature document are lists of edits whose heads are their last
// edit; the hub holds some prefix of each. Between any two steps the replica may edit, the hub may persist more, the
// hub session may change and this machine may be removed (it rejoins with a new session at the next round). The driver answers each action from that world, as
// WorkspaceRuntime does, and the checks below hold for every seed.
function world(rand) {
  const w = { board: 1, signed: 1, saved: { board: 1, signed: 1 }, hub: { board: 0, signed: 0 }, session: 1, removed: false }
  const heads = n => (n ? [head(n)] : [])
  return {
    w,
    heads,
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
  for (let seed = 1; seed <= SEEDS; seed++) {
    it(`seed ${seed}: records only requested heads the hub holds and nothing newer than begin`, () => {
      const rand = random(seed)
      const { w, heads, jitter, save } = world(rand)
      let acknowledged = { board: 0, signed: 0 }
      const counts = { recorded: 0, refused: 0, stale: 0, thrown: 0 }
      for (let round = 0; round < ROUNDS; round++) {
        if (rand() < 0.3) jitter()
        if (w.removed) { w.removed = false; w.session += 1 }
        const captured = { board: w.board, signed: w.signed }
        // Now and then a signature is still in the outbox when the round begins.
        const unwritten = rand() < 0.05
        const unsaved = w.saved.board !== w.board || w.saved.signed !== w.signed
        let session = null
        let reported = 0
        let heldAtCheck = false
        let enrolled = true
        let step
        try {
          step = ackStep(ACK_IDLE, { type: 'begin', heads: heads(captured.board), signatureHeads: heads(captured.signed), savedLocally: !unsaved, signaturesUnwritten: unwritten })
        } catch (error) {
          assert.equal(error.code, 'SIGNATURES_UNWRITTEN')
          assert.ok(unwritten)
          counts.thrown += 1
          continue
        }
        const trace = []
        let finished = null
        for (let guard = 0; !finished; guard++) {
          assert.ok(guard < 8, 'a round ends within its five steps')
          let event = null
          for (const action of step.actions) {
            trace.push(action.type)
            if (action.type === 'done') { finished = action; break }
            if (rand() < 0.35) jitter()
            if (action.type === 'record') {
              // AckedHeadsPersisted: the snapshot asked about, still current, and held by the hub.
              assert.deepEqual(action.heads, heads(captured.board))
              assert.deepEqual(action.signatureHeads, heads(captured.signed))
              assert.ok(w.hub.board >= captured.board && w.hub.signed >= captured.signed, 'the hub holds what is recorded')
              assert.equal(trace.at(-2), 'persist', 'a local save precedes the record')
              // And this replica already had every change the hub reported holding, so nothing on the hub is missing here.
              assert.ok(heldAtCheck, 'the replica holds the heads the hub reported')
              // Only for the hub session that answered, and only while this machine is still enrolled.
              assert.ok(enrolled, 'the same session answered and confirmed, and this machine was not removed')
              acknowledged = { ...captured }
              counts.recorded += 1
            } else if (action.type === 'save') {
              save()
              event = { type: 'saved' }
            } else if (action.type === 'request') {
              assert.deepEqual(action.heads, heads(captured.board))
              assert.deepEqual(action.signatureHeads, heads(captured.signed))
              session = w.session
              // An honest hub acknowledges only heads it holds, and reports its own heads, which may include a change
              // from another machine this replica has not received yet. Now and then its answer is malformed.
              const holds = w.hub.board >= captured.board && w.hub.signed >= captured.signed
              reported = w.hub.board + (rand() < 0.2 ? 1 : 0)
              const receipt = !holds ? { acknowledged: false }
                : rand() < 0.05 ? { acknowledged: true, hubHeads: heads(reported) }
                  : { acknowledged: true, hubHeads: heads(reported), hubSignatureHeads: heads(w.hub.signed) }
              if (rand() < 0.35) jitter()
              const current = session === w.session
              enrolled = current && !w.removed
              event = { type: 'receipt', receipt, current, removed: current && w.removed }
            } else if (action.type === 'check') {
              // hasHeads: this replica holds the hub's reported heads; histories are linear here.
              heldAtCheck = reported <= w.board && w.hub.signed <= w.signed
              event = { type: 'held', heads: heads(w.board), board: reported <= w.board, signatures: w.hub.signed <= w.signed }
            } else if (action.type === 'persist') {
              save()
              if (rand() < 0.35) jitter()
              const current = session === w.session
              enrolled &&= current && !w.removed
              event = { type: 'persisted', current, removed: current && w.removed, heads: heads(w.board), signatureHeads: heads(w.signed) }
            }
          }
          if (finished) break
          try {
            step = ackStep(step.state, event)
          } catch (error) {
            assert.equal(error.message, 'Invalid hub persistence acknowledgement')
            counts.thrown += 1
            break
          }
        }
        if (finished && !trace.includes('record')) counts[trace.includes('persist') ? 'stale' : 'refused'] += 1
        // syncPending is false only when the acknowledged heads are the current ones; they never run ahead of the hub.
        assert.ok(w.hub.board >= acknowledged.board && w.hub.signed >= acknowledged.signed)
      }
      assert.ok(counts.recorded > 0 && counts.refused > 0, `seed ${seed} reaches both outcomes: ${JSON.stringify(counts)}`)
    })
  }
})
