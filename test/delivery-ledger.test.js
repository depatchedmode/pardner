import { it } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { CLAIM_REQUEST_LIMIT_PER_ACTOR, CLAIM_REQUEST_RETENTION_MS, DeliveryLedger } from '../lib/delivery-ledger.js'

const mention = { id: 'mention-one', toActorId: 'builder', timestamp: '2026-09-04T00:00:00Z', idempotency_key: 'stable-key' }

it('persists leases, safely replays lost responses, rejects stale tokens, and retains acknowledgements', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'pardner-ledger-'))
  const path = join(directory, 'deliveries.sqlite')
  let now = 1000
  let ledger = new DeliveryLedger(path, { clock: () => now })
  try {
    ledger.reconcile([mention], [mention.id])
    const first = ledger.claim('builder', 'request-one', 100)
    assert.equal(first.claimed, true)
    assert.equal(ledger.claim('builder', 'request-two').claimed, false)
    ledger.close()
    ledger = new DeliveryLedger(path, { clock: () => now })
    assert.equal(ledger.claim('builder', 'request-one').claimToken, first.claimToken)
    assert.throws(() => ledger.claim('other', 'request-one'), { code: 'OPERATION_ID_REUSED' })
    now += 101
    assert.throws(() => ledger.release('builder', mention.id, first.claimToken), { code: 'STALE_CLAIM' })
    const next = ledger.claim('builder', 'request-three')
    assert.notEqual(next.claimToken, first.claimToken)
    assert.throws(() => ledger.acknowledge('builder', mention.id, first.claimToken), { code: 'STALE_CLAIM' })
    assert.equal(ledger.acknowledge('builder', mention.id, next.claimToken).acknowledged, true)
    ledger.close()
    ledger = new DeliveryLedger(path, { clock: () => now })
    assert.equal(ledger.acknowledge('builder', mention.id, next.claimToken).replayed, true)
    ledger.reconcile([mention], [mention.id])
    assert.equal(ledger.claim('builder', 'request-four').claimed, false)
  } finally {
    ledger.close()
    await rm(directory, { recursive: true, force: true })
  }
})

it('tombstones removed mentions and never resurrects a cancelled delivery', () => {
  const ledger = new DeliveryLedger(':memory:')
  try {
    ledger.reconcile([mention], [mention.id])
    const claim = ledger.claim('builder', 'request-one')
    ledger.reconcile([mention], [])
    assert.throws(() => ledger.acknowledge('builder', mention.id, claim.claimToken), { code: 'STALE_CLAIM' })
    ledger.reconcile([mention], [mention.id])
    assert.equal(ledger.claim('builder', 'request-two').claimed, false)
  } finally { ledger.close() }
})

it('does not retain empty polls and bounds successful claim request IDs per Actor and time', () => {
  let now = 1000
  const ledger = new DeliveryLedger(':memory:', { clock: () => now })
  try {
    for (let index = 0; index < CLAIM_REQUEST_LIMIT_PER_ACTOR * 2; index++) {
      assert.deepEqual(ledger.claim('builder', `empty-${index}`), { claimed: false, replayed: false })
    }
    assert.equal(ledger.database.prepare('SELECT count(*) AS count FROM claims').get().count, 0)

    ledger.reconcile([mention], [mention.id])
    for (let index = 0; index < CLAIM_REQUEST_LIMIT_PER_ACTOR; index++) {
      const receipt = ledger.claim('builder', `request-${index}`, 100)
      assert.equal(receipt.claimed, true)
      assert.equal(ledger.release('builder', mention.id, receipt.claimToken).released, true)
    }
    assert.throws(() => ledger.claim('builder', 'over-limit', 100), { code: 'TOO_MANY_REQUESTS' })
    assert.equal(ledger.database.prepare('SELECT count(*) AS count FROM claims WHERE actor_id = ?').get('builder').count,
      CLAIM_REQUEST_LIMIT_PER_ACTOR)

    const reviewerMention = { ...mention, id: 'mention-two', toActorId: 'reviewer' }
    ledger.reconcile([mention, reviewerMention], [mention.id, reviewerMention.id])
    assert.equal(ledger.claim('reviewer', 'independent-capacity', 100).claimed, true)

    now += CLAIM_REQUEST_RETENTION_MS + 101
    assert.equal(ledger.claim('builder', 'after-retention', 100).claimed, true)
    assert.equal(ledger.database.prepare('SELECT count(*) AS count FROM claims').get().count, 1)
  } finally { ledger.close() }
})

it('caps retained claim request IDs across all Actors until they expire', () => {
  let now = 1000
  const ledger = new DeliveryLedger(':memory:', { clock: () => now, actorClaimLimit: 4, totalClaimLimit: 6 })
  try {
    const mentions = ['builder', 'reviewer', 'tester'].map(toActorId => ({ ...mention, id: `mention-${toActorId}`, toActorId }))
    ledger.reconcile(mentions, mentions.map(item => item.id))
    const churn = (actor, count) => {
      for (let index = 0; index < count; index++) {
        const receipt = ledger.claim(actor, `${actor}-${index}`, 100)
        assert.equal(receipt.claimed, true)
        ledger.release(actor, receipt.mention.id, receipt.claimToken)
      }
    }
    churn('builder', 4)
    churn('reviewer', 2)
    assert.throws(() => ledger.claim('tester', 'tester-0', 100), { code: 'TOO_MANY_REQUESTS' })
    now += CLAIM_REQUEST_RETENTION_MS + 101
    assert.equal(ledger.claim('tester', 'tester-0', 100).claimed, true)
  } finally { ledger.close() }
})
