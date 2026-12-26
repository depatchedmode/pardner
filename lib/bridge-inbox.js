import { DatabaseSync } from 'node:sqlite'
import { randomUUID } from 'node:crypto'
import { canonical, requireValue } from './workspace-schema.js'
import { transaction } from './sqlite-transaction.js'

/** Harness receipt is durable before hub ack; dispatch intent is durable before RPC. */
export class BridgeInbox {
  constructor(path, identity) {
    this.database = new DatabaseSync(path)
    try {
      this.database.exec(`
        PRAGMA journal_mode = WAL;
        PRAGMA synchronous = FULL;
        CREATE TABLE IF NOT EXISTS identity (value TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS claims (actor TEXT PRIMARY KEY, request TEXT NOT NULL, receipt TEXT);
        CREATE TABLE IF NOT EXISTS bridge_status (actor TEXT PRIMARY KEY, state TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS cleanup_approval (id INTEGER PRIMARY KEY CHECK (id = 1), value TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS retirement (id INTEGER PRIMARY KEY CHECK (id = 1), value TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS inbox (
          id TEXT PRIMARY KEY, actor TEXT NOT NULL, mention TEXT NOT NULL, mapping TEXT NOT NULL,
          state TEXT NOT NULL DEFAULT 'queued', prompt TEXT, turn_id TEXT, reason TEXT,
          received_at INTEGER NOT NULL, dispatched_at INTEGER, context_persisted_at INTEGER
        );
      `)
      const saved = this.database.prepare('SELECT value FROM identity').get()
      if (saved) requireValue(saved.value === canonical(identity), 'Bridge inbox belongs to another workspace or replica', 'WORKSPACE_MISMATCH')
      else this.database.prepare('INSERT INTO identity VALUES (?)').run(canonical(identity))
      if (!this.database.prepare('PRAGMA table_info(inbox)').all().some(column => column.name === 'context_persisted_at')) {
        this.database.exec('ALTER TABLE inbox ADD COLUMN context_persisted_at INTEGER')
      }
      this.database.exec(`
        CREATE INDEX IF NOT EXISTS inbox_actor_received ON inbox(actor, received_at, id);
        CREATE INDEX IF NOT EXISTS inbox_dispatching ON inbox(id) WHERE state = 'dispatching';
      `)
      this.statements = {
        recover: this.database.prepare("UPDATE inbox SET state = 'uncertain', reason = 'Bridge stopped during dispatch; reconcile before retry' WHERE state = 'dispatching'"),
        insertClaim: this.database.prepare('INSERT OR IGNORE INTO claims VALUES (?, ?, NULL)'),
        selectClaim: this.database.prepare('SELECT * FROM claims WHERE actor = ?'),
        hasClaim: this.database.prepare('SELECT 1 FROM claims WHERE actor = ?'),
        clearClaim: this.database.prepare('DELETE FROM claims WHERE actor = ?'),
        insertInbox: this.database.prepare('INSERT OR IGNORE INTO inbox (id, actor, mention, mapping, received_at) VALUES (?, ?, ?, ?, ?)'),
        selectMention: this.database.prepare('SELECT mention FROM inbox WHERE id = ?'),
        updateClaimReceipt: this.database.prepare('UPDATE claims SET receipt = ? WHERE actor = ?'),
        rowsAll: this.database.prepare('SELECT * FROM inbox ORDER BY received_at, id'),
        rowsByActor: this.database.prepare('SELECT * FROM inbox WHERE actor = ? ORDER BY received_at, id'),
        upsertStatus: this.database.prepare('INSERT INTO bridge_status VALUES (?, ?) ON CONFLICT(actor) DO UPDATE SET state = excluded.state WHERE state != excluded.state'),
        listStatuses: this.database.prepare('SELECT actor, state FROM bridge_status ORDER BY actor'),
        getCleanupApproval: this.database.prepare('SELECT value FROM cleanup_approval WHERE id = 1'),
        saveCleanupApproval: this.database.prepare('INSERT INTO cleanup_approval VALUES (1, ?) ON CONFLICT(id) DO UPDATE SET value = excluded.value'),
        revokeCleanupApproval: this.database.prepare('DELETE FROM cleanup_approval'),
        getRetirement: this.database.prepare('SELECT value FROM retirement WHERE id = 1'),
        saveRetirement: this.database.prepare('INSERT INTO retirement VALUES (1, ?) ON CONFLICT(id) DO UPDATE SET value = excluded.value'),
        updateReason: this.database.prepare('UPDATE inbox SET reason = ? WHERE id = ? AND reason IS NOT ?'),
        beginPrompt: this.database.prepare("UPDATE inbox SET prompt = ?, reason = NULL, context_persisted_at = NULL WHERE id = ? AND state = 'queued'"),
        beginDispatching: this.database.prepare("UPDATE inbox SET state = 'dispatching', context_persisted_at = ? WHERE id = ? AND state = 'queued'"),
        markUncertain: this.database.prepare("UPDATE inbox SET state = 'uncertain', reason = 'Dispatch response uncertain; reconcile before retry' WHERE id = ?"),
        markAccepted: this.database.prepare("UPDATE inbox SET state = 'accepted', turn_id = ?, reason = NULL, dispatched_at = ? WHERE id = ?"),
        selectState: this.database.prepare('SELECT state FROM inbox WHERE id = ?'),
        markQueued: this.database.prepare("UPDATE inbox SET state = 'queued' WHERE id = ?"),
      }
    } catch (error) { this.database.close(); throw error }
  }

  recover() {
    this.statements.recover.run()
  }

  claim(actor) {
    this.statements.insertClaim.run(actor, randomUUID())
    const row = this.statements.selectClaim.get(actor)
    return { requestId: row.request, receipt: row.receipt ? JSON.parse(row.receipt) : null }
  }

  hasClaim(actor) { return Boolean(this.statements.hasClaim.get(actor)) }
  clearClaim(actor) { this.statements.clearClaim.run(actor) }

  receive(actor, receipt, mapping) {
    const { mention } = receipt
    requireValue(mention.toActorId === actor && typeof mention.id === 'string', 'Delivery does not match the mapped Actor', 'ACTOR_MISMATCH')
    transaction(this.database, () => {
      const canonicalMention = canonical(mention)
      this.statements.insertInbox.run(mention.id, actor, canonicalMention, canonical(mapping), Date.now())
      const prior = this.statements.selectMention.get(mention.id)
      requireValue(prior.mention === canonicalMention, 'Delivery ID was reused with different content', 'OPERATION_ID_REUSED')
      this.statements.updateClaimReceipt.run(JSON.stringify(receipt), actor)
    })
  }

  rows(actor) {
    const rows = actor == null ? this.statements.rowsAll.all() : this.statements.rowsByActor.all(actor)
    return rows.map(row => ({ ...row, mention: JSON.parse(row.mention), mapping: JSON.parse(row.mapping) }))
  }

  status(actor, state) {
    this.statements.upsertStatus.run(actor, state)
  }
  statuses() { return this.statements.listStatuses.all() }

  cleanupApproval() {
    const row = this.statements.getCleanupApproval.get()
    return row ? JSON.parse(row.value) : null
  }
  saveCleanupApproval(value) {
    this.statements.saveCleanupApproval.run(JSON.stringify(value))
  }
  revokeCleanupApproval() { this.statements.revokeCleanupApproval.run() }

  retirement() {
    const row = this.statements.getRetirement.get()
    return row ? JSON.parse(row.value) : null
  }
  saveRetirement(value) {
    this.statements.saveRetirement.run(JSON.stringify(value))
  }

  reason(id, reason) { this.statements.updateReason.run(reason, id, reason) }
  begin(id, prompt) {
    const result = this.statements.beginPrompt.run(prompt, id)
    requireValue(result.changes === 1, 'Delivery is no longer queued', 'INVALID_BRIDGE_STATE')
    // Observe only after the prompt's FULL synchronous commit has returned.
    // Keep work queued until both the observation and dispatch intent commit,
    // so a failure here remains retryable without an uncertain harness outcome.
    const prepared = this.statements.beginDispatching.run(Date.now(), id)
    requireValue(prepared.changes === 1, 'Delivery is no longer queued', 'INVALID_BRIDGE_STATE')
  }
  uncertain(id) {
    this.statements.markUncertain.run(id)
  }
  accept(id, turnId) {
    requireValue(typeof turnId === 'string' && turnId.length > 0, 'A harness turn ID is required')
    this.statements.markAccepted.run(turnId, Date.now(), id)
  }
  resolve(id, decision, evidence, turnId) {
    requireValue(typeof evidence === 'string' && evidence.trim(), 'Supply reconciliation evidence')
    const row = typeof id === 'string' ? this.statements.selectState.get(id) : undefined
    requireValue(row?.state === 'uncertain', 'Only uncertain dispatches can be reconciled', 'INVALID_BRIDGE_STATE')
    requireValue(['accepted', 'retry'].includes(decision), 'Use --decision accepted or retry')
    if (decision === 'accepted') this.accept(id, turnId)
    else this.statements.markQueued.run(id)
    this.reason(id, evidence)
  }
  close() { this.database.close() }
}
