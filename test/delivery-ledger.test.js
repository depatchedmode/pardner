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

it('uses partial and composite indexes in query plans and preserves exact ordering and expiry semantics', () => {
  let now = 10_000
  const ledger = new DeliveryLedger(':memory:', { clock: () => now })
  try {
    const planOf = name => ledger.database.prepare(`EXPLAIN QUERY PLAN ${ledger.statements[name].sourceSQL}`).all().map(row => row.detail).join(' | ')
    assert.match(planOf('deleteNullClaims'), /SEARCH claims USING INDEX claims_null_delivery/)
    assert.match(planOf('deleteExpiredClaims'), /SEARCH claims USING INDEX claims_expiry/)
    assert.match(planOf('nextPendingForActor'), /SEARCH deliveries USING INDEX deliveries_pending_actor/)
    assert.doesNotMatch(planOf('nextPendingForActor'), /TEMP B-TREE/)
    assert.match(planOf('nextExpiredClaimForActor'), /SEARCH deliveries USING INDEX deliveries_claimed_actor/)
    assert.match(planOf('pendingForActor'), /deliveries_pending_actor.*deliveries_claimed_actor/)
    assert.match(planOf('pendingAll'), /deliveries_pending_order.*deliveries_claimed_expiry/)

    // Interleave pending, active claimed, expired claimed, and same-timestamp tie-breaks across two actors.
    const items = [
      { id: 'm-02-b', toActorId: 'builder', timestamp: '2026-09-04T00:00:02Z' },
      { id: 'm-02-a', toActorId: 'builder', timestamp: '2026-09-04T00:00:02Z' },
      { id: 'm-01-exp', toActorId: 'builder', timestamp: '2026-09-04T00:00:01Z' },
      { id: 'm-03-live', toActorId: 'builder', timestamp: '2026-09-04T00:00:03Z' },
      { id: 'm-01-rev', toActorId: 'reviewer', timestamp: '2026-09-04T00:00:01Z' },
    ]
    ledger.reconcile(items, items.map(item => item.id))

    // Claim m-01-exp with a short TTL (100ms), then m-02-a with a long TTL (10_000ms).
    const first = ledger.claim('builder', 'req-1', 100)
    assert.equal(first.mention.id, 'm-01-exp')
    const second = ledger.claim('builder', 'req-2', 10_000)
    assert.equal(second.mention.id, 'm-02-a')

    // Before expiry: neither claimed row appears in pending; remaining pending rows sort by (created_at, id).
    assert.deepEqual(ledger.pending('builder').map(item => item.id), ['m-02-b', 'm-03-live'])
    assert.deepEqual(ledger.pending(null).map(item => item.id), ['m-01-rev', 'm-02-b', 'm-03-live'])

    // Advance clock past m-01-exp's lease but not m-02-a's: m-01-exp must sort ahead of m-02-b in both pending() and claim().
    now += 100
    assert.deepEqual(ledger.pending('builder').map(item => item.id), ['m-01-exp', 'm-02-b', 'm-03-live'])
    assert.deepEqual(ledger.pending(null).map(item => item.id), ['m-01-exp', 'm-01-rev', 'm-02-b', 'm-03-live'])
    const reclaimed = ledger.claim('builder', 'req-3', 5000)
    assert.equal(reclaimed.mention.id, 'm-01-exp')
    assert.notEqual(reclaimed.claimToken, first.claimToken)

    // Next claim takes m-02-b, then m-03-live, while m-02-a remains actively claimed.
    assert.equal(ledger.claim('builder', 'req-4', 5000).mention.id, 'm-02-b')
    assert.equal(ledger.claim('builder', 'req-5', 5000).mention.id, 'm-03-live')
    assert.equal(ledger.claim('builder', 'req-6', 5000).claimed, false)

    // Legacy null-delivery claim rows are cleaned up via claims_null_delivery without affecting active claims.
    ledger.database.prepare('INSERT INTO claims (request_id, actor_id, delivery_id, token, expires_at) VALUES (?, ?, NULL, NULL, NULL)')
      .run('legacy-null', 'builder')
    assert.equal(ledger.claim('builder', 'req-7', 5000).claimed, false)
    assert.equal(ledger.database.prepare('SELECT count(*) AS count FROM claims WHERE delivery_id IS NULL').get().count, 0)
  } finally { ledger.close() }
})
