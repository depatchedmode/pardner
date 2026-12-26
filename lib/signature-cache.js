import { createHash } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { isMachineId } from '../shared/identity.js'
import { preparePrivateDatabase } from './private-state.js'
import { transaction } from './sqlite-transaction.js'
import { requireValue } from './workspace-schema.js'
import { DERIVATION_VERSION } from './change-log.js'

export const SIGNATURE_CACHE_FILE = 'signatures.sqlite'
const HASH = /^[a-f0-9]{64}$/

/**
 * Every change signature this replica has verified, its own included, for one project, the equivocation reports
 * it has made with the signatures that prove them. The verified signatures only grow, and triggers refuse updates
 * and deletes. An entry deleted from the shared
 * signature document does not unattribute a change here, and a writer can put its own entries back.
 *
 * Entries are not re-verified when the file is opened: it is private to this client directory, as the record
 * store is. Each add() is one transaction. The database uses WAL with synchronous=NORMAL: a commit reaches the
 * operating system before add() returns, so it survives a crash of this process, but only a checkpoint is synced
 * to disk. A power loss may drop the newest entries; a dropped entry from another machine is verified again from
 * the signature document, and a dropped entry of this machine's own leaves that change unattributed, never
 * misattributed. Tests establish process-crash durability, not power-loss durability.
 */
export class SignatureCache {
  constructor(path, projectId) {
    preparePrivateDatabase(path)
    this.database = new DatabaseSync(path)
    try {
      this.database.exec(`
        PRAGMA journal_mode = WAL;
        PRAGMA synchronous = NORMAL;
        CREATE TABLE IF NOT EXISTS project (id INTEGER PRIMARY KEY CHECK (id = 1), project_id TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS signatures (hash TEXT PRIMARY KEY, machine_id TEXT NOT NULL, signature BLOB NOT NULL) WITHOUT ROWID;
        CREATE TRIGGER IF NOT EXISTS project_no_update BEFORE UPDATE ON project BEGIN SELECT RAISE(ABORT, 'The signature cache belongs to one project'); END;
        CREATE TRIGGER IF NOT EXISTS project_no_delete BEFORE DELETE ON project BEGIN SELECT RAISE(ABORT, 'The signature cache belongs to one project'); END;
        CREATE TRIGGER IF NOT EXISTS signatures_no_update BEFORE UPDATE ON signatures BEGIN SELECT RAISE(ABORT, 'Verified signatures only grow'); END;
        CREATE TRIGGER IF NOT EXISTS signatures_no_delete BEFORE DELETE ON signatures BEGIN SELECT RAISE(ABORT, 'Verified signatures only grow'); END;
        CREATE TABLE IF NOT EXISTS equivocations (key TEXT PRIMARY KEY, report TEXT NOT NULL) WITHOUT ROWID;
        CREATE TABLE IF NOT EXISTS derived (hash TEXT NOT NULL, version INTEGER NOT NULL, entry TEXT NOT NULL, PRIMARY KEY (hash, version)) WITHOUT ROWID;
        CREATE TRIGGER IF NOT EXISTS derived_no_update BEFORE UPDATE ON derived BEGIN SELECT RAISE(ABORT, 'Derived entries only grow'); END;
        CREATE TRIGGER IF NOT EXISTS derived_no_delete BEFORE DELETE ON derived BEGIN SELECT RAISE(ABORT, 'Derived entries only grow'); END;
        CREATE TRIGGER IF NOT EXISTS equivocations_no_update BEFORE UPDATE ON equivocations BEGIN SELECT RAISE(ABORT, 'Equivocation reports only grow'); END;
        CREATE TRIGGER IF NOT EXISTS equivocations_no_delete BEFORE DELETE ON equivocations BEGIN SELECT RAISE(ABORT, 'Equivocation reports only grow'); END;
        CREATE TABLE IF NOT EXISTS equivocation_proofs (key TEXT NOT NULL, hash TEXT NOT NULL, signature BLOB NOT NULL, PRIMARY KEY (key, hash)) WITHOUT ROWID;
        CREATE TRIGGER IF NOT EXISTS equivocation_proofs_no_update BEFORE UPDATE ON equivocation_proofs BEGIN SELECT RAISE(ABORT, 'Equivocation proofs only grow'); END;
        CREATE TRIGGER IF NOT EXISTS equivocation_proofs_no_delete BEFORE DELETE ON equivocation_proofs BEGIN SELECT RAISE(ABORT, 'Equivocation proofs only grow'); END;
      `)
      this.database.prepare('INSERT OR IGNORE INTO project (id, project_id) VALUES (1, ?)').run(projectId)
      requireValue(this.database.prepare('SELECT project_id FROM project WHERE id = 1').get().project_id === projectId,
        'This signature cache belongs to another project; preserve this directory and start a fresh one', 'WORKSPACE_MISMATCH')
      this.entries = new Map(this.database.prepare('SELECT hash, machine_id, signature FROM signatures').all()
        .map(row => [row.hash, { machineId: row.machine_id, signature: new Uint8Array(row.signature) }]))
      this.evidenceAcc = new BigUint64Array(4)
      for (const [hash, { machineId, signature }] of this.entries) this.mixEvidence(hash, machineId, signature)
      this.insert = this.database.prepare('INSERT OR IGNORE INTO signatures (hash, machine_id, signature) VALUES (?, ?, ?)')
      this.insertReport = this.database.prepare('INSERT OR IGNORE INTO equivocations (key, report) VALUES (?, ?)')
      this.reports = this.database.prepare('SELECT key, report FROM equivocations ORDER BY key LIMIT ?')
      this.insertProof = this.database.prepare('INSERT OR IGNORE INTO equivocation_proofs (key, hash, signature) VALUES (?, ?, ?)')
      this.proofs = this.database.prepare('SELECT hash, signature FROM equivocation_proofs WHERE key = ?')
      this.insertDerived = this.database.prepare('INSERT OR IGNORE INTO derived (hash, version, entry) VALUES (?, ?, ?)')
      this.getDerived = this.database.prepare('SELECT entry FROM derived WHERE hash = ? AND version = ?')
      this.allDerived = this.database.prepare('SELECT hash, entry FROM derived WHERE version = ?')
    } catch (error) {
      this.database.close()
      throw error
    }
  }

  mixEvidence(hash, machineId, signature) {
    const digest = createHash('sha256').update(hash).update('\u0000').update(machineId).update('\u0000').update(signature).digest()
    for (let i = 0; i < 4; i++) this.evidenceAcc[i] += digest.readBigUInt64LE(i * 8)
  }

  evidence() {
    if (this.evidenceMemo?.size !== this.entries.size) {
      const buffer = Buffer.allocUnsafe(32)
      for (let i = 0; i < 4; i++) buffer.writeBigUInt64LE(this.evidenceAcc[i], i * 8)
      this.evidenceMemo = {
        size: this.entries.size,
        digest: createHash('sha256').update('pardner/sig-evidence/v1\u0000').update(buffer).update(String(this.entries.size)).digest('hex'),
      }
    }
    return this.evidenceMemo.digest
  }

  get size() { return this.entries.size }
  get(hash) { return this.entries.get(hash) }
  has(hash) { return this.entries.has(hash) }
  *[Symbol.iterator]() { yield* this.entries }

  /** Saves verified `{ hash, machineId, signature }` entries in one transaction; an entry already held is kept as it was. */
  add(entries) {
    const fresh = [...new Map(entries.filter(entry => !this.entries.has(entry.hash)).map(entry => [entry.hash, entry])).values()]
    if (!fresh.length) return 0
    for (const { hash, machineId, signature } of fresh) {
      requireValue(HASH.test(hash) && isMachineId(machineId) && signature instanceof Uint8Array && signature.length === 64, 'Invalid signature cache entry')
    }
    transaction(this.database, () => { for (const { hash, machineId, signature } of fresh) this.insert.run(hash, machineId, signature) })
    for (const { hash, machineId, signature } of fresh) {
      const copy = new Uint8Array(signature)
      this.entries.set(hash, { machineId, signature: copy })
      this.mixEvidence(hash, machineId, copy)
    }
    return fresh.length
  }

  /**
   * Equivocation reports (lib/attribution.js), kept so a report survives a restart even when the peer that carried
   * the conflicting change never returns. Only grows, and only the first `limit` are read.
   */
  equivocations(limit) {
    const reports = []
    for (const { key, report } of this.reports.all(limit)) {
      try { reports.push([key, JSON.parse(report)]) } catch { /* A row this version cannot read is left as it is. */ }
    }
    return reports
  }

  addEquivocation(key, report) {
    requireValue(typeof key === 'string' && key.length <= 200, 'Invalid equivocation report')
    this.insertReport.run(key, JSON.stringify(report))
  }

  /**
   * The verified signature of one of a report's two changes, kept with the report so its proof survives the entry
   * being deleted from the signature document and a restart. Each is checked again whenever it is read.
   */
  addEquivocationProof(key, hash, signature) {
    requireValue(typeof key === 'string' && key.length <= 200 && HASH.test(hash) && signature instanceof Uint8Array && signature.length === 64, 'Invalid equivocation proof')
    this.insertProof.run(key, hash, signature)
  }

  /** The signatures kept for report `key`, by change hash. */
  equivocationProofs(key) {
    return new Map(this.proofs.all(key).filter(row => HASH.test(row.hash)).map(row => [row.hash, new Uint8Array(row.signature)]))
  }

  /**
   * The Activity entry derived from each board change (lib/change-log.js), stored under the change's hash, which
   * never changes, so a reopened replica derives only the changes it has no entry for. Only entries of this
   * derivation version, for the hashes in `wanted`, are returned; a row this version cannot read is derived again.
   */
  derivedEntries(wanted) {
    const rows = []
    if (wanted && wanted.size === 0) return rows
    if (wanted && wanted.size <= 512) {
      for (const hash of wanted) {
        if (typeof hash !== 'string' || !HASH.test(hash)) continue
        const row = this.getDerived.get(hash, DERIVATION_VERSION)
        if (!row) continue
        try { rows.push([hash, JSON.parse(row.entry)]) } catch { /* Derived again. */ }
      }
      return rows
    }
    for (const { hash, entry } of this.allDerived.iterate(DERIVATION_VERSION)) {
      if (!HASH.test(hash) || (wanted && !wanted.has(hash))) continue
      try { rows.push([hash, JSON.parse(entry)]) } catch { /* Derived again. */ }
    }
    return rows
  }

  /** Saves `[hash, entry]` rows in one transaction; an entry already held for a change is kept as it was. */
  addDerived(rows) {
    if (!rows.length) return
    for (const [hash, entry] of rows) requireValue(HASH.test(hash) && entry?.hash === hash, 'Invalid derived entry')
    transaction(this.database, () => { for (const [hash, entry] of rows) this.insertDerived.run(hash, entry.v ?? DERIVATION_VERSION, JSON.stringify(entry)) })
  }

  close() { if (this.database.isOpen) this.database.close() }
}
