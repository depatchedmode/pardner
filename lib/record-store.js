import { DatabaseSync } from 'node:sqlite'
import { HubNoteStore } from './hub-note-store.js'
import { evaluateMembership, recordLimits, verifyRecord } from './membership.js'
import { preparePrivateDatabase } from './private-state.js'
import { transaction } from './sqlite-transaction.js'
import { canonical, requireValue } from './workspace-schema.js'

export const RECORD_STORE_FILE = 'records.sqlite'

/** Adds the machine key an accepted record certifies. */
function certify(keys, record) {
  if (['project.genesis', 'member.add'].includes(record.kind)) keys.add(record.machineId)
  if (record.kind === 'machine.add') keys.add(record.subject)
}

/**
 * Why `record` may not be stored, or null. The genesis needs only the project
 * ID. Any other record must verify under a machine key that an accepted record
 * certifies, and its signer must not already be removed (enforced from arrival).
 * Authority is not checked here: computeMembership decides what a record grants.
 * `verify(record)` is the record's own verification, which depends on the record alone.
 */
function refusal(record, keys, removed, projectId, verify) {
  if (record?.kind !== 'project.genesis') {
    if (record?.projectId !== projectId) return 'Wrong project'
    if (!keys.has(record.signer)) return 'Signer is not a machine certified in this project'
    if (removed.has(record.signer)) return 'Signer was removed before this record arrived'
  }
  return verify(record)
}

/**
 * Every membership record this replica has accepted for one project. The store
 * only grows: there is no update or delete path, and triggers refuse both. A
 * record is committed with synchronous=FULL before admit() returns, so callers
 * act on a record only after it is saved. Tests establish process-crash
 * durability, not power-loss durability.
 */
export class RecordStore {
  constructor(path, projectId) {
    preparePrivateDatabase(path)
    this.database = new DatabaseSync(path)
    try {
      this.database.exec(`
        PRAGMA journal_mode = WAL;
        PRAGMA synchronous = FULL;
        CREATE TABLE IF NOT EXISTS records (record_id TEXT PRIMARY KEY, project_id TEXT NOT NULL, record TEXT NOT NULL);
        CREATE TRIGGER IF NOT EXISTS records_no_update BEFORE UPDATE ON records BEGIN SELECT RAISE(ABORT, 'Membership records only grow'); END;
        CREATE TRIGGER IF NOT EXISTS records_no_delete BEFORE DELETE ON records BEGIN SELECT RAISE(ABORT, 'Membership records only grow'); END;
        CREATE TABLE IF NOT EXISTS equivocations (key TEXT PRIMARY KEY, report TEXT NOT NULL) WITHOUT ROWID;
      `)
      const rows = this.database.prepare('SELECT record_id, project_id, record FROM records').all()
      requireValue(rows.every(row => row.project_id === projectId),
        'This record store belongs to another project; preserve this directory and start a fresh one', 'WORKSPACE_MISMATCH')
      this.projectId = projectId
      this.records = new Map(rows.map(row => [row.record_id, JSON.parse(row.record)]))
      this.hubNotes = new HubNoteStore(this.database, projectId, () => this.membership())
    } catch (error) {
      this.database.close()
      throw error
    }
  }

  /**
   * Reports of a machine that signed two different changes as one (lib/attribution.js), by key: kept so a report outlives
   * the peer that carried the second change. At most `limit` are read.
   */
  equivocations(limit) {
    return this.database.prepare('SELECT key, report FROM equivocations ORDER BY key LIMIT ?').all(limit).map(({ key, report }) => [key, JSON.parse(report)])
  }

  addEquivocation(key, report) { this.database.prepare('INSERT OR IGNORE INTO equivocations (key, report) VALUES (?, ?)').run(key, JSON.stringify(report)) }

  get size() { return this.records.size }
  get(recordId) { return this.records.get(recordId) }
  all() { return [...this.records.values()].sort((a, b) => a.recordId < b.recordId ? -1 : 1) }
  genesis() { return this.all().find(record => record.kind === 'project.genesis') ?? null }

  /** Read-only. The store only grows, so its membership changes only when its size does. */
  evaluation() {
    if (this.computed?.size !== this.records.size) this.computed = { size: this.records.size, ...evaluateMembership(this.all(), { projectId: this.projectId }) }
    return this.computed
  }

  membership() { return this.evaluation().membership }

  /**
   * The membership of the saved records with `offered`, read-only. Kept until the next admit, which adopts it as
   * the store's own evaluation if saving `offered` leaves the store holding exactly the records evaluated here.
   */
  membershipWith(offered) {
    this.provisional = null
    const envelopes = new Set()
    let fits = true, saved = true
    for (const record of offered) {
      if (!recordLimits(record).valid) { fits = saved = false; break }
      const envelope = canonical(record)
      envelopes.add(envelope)
      // Match the complete envelope before reusing the saved result. A record ID alone is a peer's claim.
      if (saved && canonical(this.get(record?.recordId)) !== envelope) saved = false
    }
    if (saved) return this.membership()
    const evaluation = evaluateMembership([...this.all(), ...offered], { projectId: this.projectId })
    if (fits) this.provisional = { held: this.records.size, envelopes, evaluation }
    return evaluation.membership
  }
  removalRecords(machineId, responderId) { return this.evaluation().removalRecords(machineId, responderId) }

  /**
   * Saves each authentic candidate and returns the others with a reason. A
   * record accepted in this batch can certify the signer of another, so
   * candidates are retried until none is accepted; the result does not depend
   * on their order. Only removals already stored before the batch refuse a
   * signer, so a replica that receives a whole log at once keeps a removed
   * admin's earlier admissions. A refused record is not stored; it is
   * reconsidered whenever it is offered again.
   */
  admit(candidates) {
    const provisional = this.provisional, before = this.records.size
    this.provisional = null
    const pending = new Map(), oversized = [], envelopes = new Set()
    for (const record of candidates) {
      const limits = recordLimits(record)
      if (!limits.valid) { oversized.push({ record, reason: limits.reason }); continue }
      const key = canonical(record)
      envelopes.add(key)
      if (canonical(this.records.get(record?.recordId)) !== key) pending.set(key, record)
    }
    if (!pending.size) return { accepted: [], refused: oversized }
    const keys = new Set(), removed = new Set(this.membership().removedMachines)
    for (const record of this.records.values()) certify(keys, record)
    const accepted = [], refused = new Map()
    // A record waiting for its signer's certification is retried on each pass; its signature is checked once (#316).
    const verdicts = new Map()
    const verify = record => {
      if (!verdicts.has(record)) verdicts.set(record, verifyRecord(record, this.projectId, record.kind === 'project.genesis' ? undefined : record.signer).reason ?? null)
      return verdicts.get(record)
    }
    let progress = true
    while (progress) {
      progress = false
      for (const [key, record] of pending) {
        const reason = refusal(record, keys, removed, this.projectId, verify)
        if (reason) { refused.set(key, { record, reason }); continue }
        pending.delete(key)
        refused.delete(key)
        accepted.push(record)
        certify(keys, record)
        progress = true
      }
    }
    if (accepted.length) {
      transaction(this.database, () => {
        const insert = this.database.prepare('INSERT INTO records (record_id, project_id, record) VALUES (?, ?, ?)')
        for (const record of accepted) insert.run(record.recordId, this.projectId, canonical(record))
      })
      for (const record of accepted) this.records.set(record.recordId, record)
    }
    // Every candidate is now saved and they are the records membershipWith evaluated with the same saved set: the
    // store holds exactly that set, so that evaluation is the store's, and evaluating the store again would repeat it.
    if (provisional?.held === before && !oversized.length && !refused.size && envelopes.size === provisional.envelopes.size
      && [...envelopes].every(envelope => provisional.envelopes.has(envelope))) this.computed = { size: this.records.size, ...provisional.evaluation }
    return { accepted, refused: [...oversized, ...refused.values()] }
  }

  close() { if (this.database.isOpen) this.database.close() }
}
