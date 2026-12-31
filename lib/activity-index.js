import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import { renameSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { setImmediate as yieldToIO } from 'node:timers/promises'
import { deflateRawSync, inflateRawSync } from 'node:zlib'
import { activitySteps, activityTime, activityView, showsOf } from './activity.js'
import { DamagedDerivation, DERIVATION_VERSION, WRITTEN_BUDGET, WrittenRecords, isPlainOperation, isStoredEntry, isStoredRoots, recordIdsOf } from './change-log.js'
import { preparePrivateDatabase } from './private-state.js'
import { transaction } from './sqlite-transaction.js'
import { eventGroup } from '../shared/activity-group.js'
import { OperationError, containReads, noteUnreadable, operationEvents } from './workspace-schema.js'

export const ACTIVITY_INDEX_FILE = 'activity-v4.sqlite'
const PROJECTION_VERSION = 4 // Rebuild rows that credited a record's unverified signer.
const CURSOR_LIFETIME = 15 * 60_000
const PAGE_SIZE = 50
const SLICE_MS = 8
// One change's records are written in one step, with the copies other changes wrote. More are left to a rebuild, which works in slices.
const RECORDS_AT_ONCE = 64
// Rendering one waiting change costs more than one row of a rebuild. Past about this share of the board, a rebuild is cheaper.
const REBUILD_SHARE = 0.5
// Replaced rows are retired in the one step that publishes, which holds up edits. Past about this many, that pause is longer than a rebuild's.
const MAX_REPLACED = 1000
const PRUNE_BATCH = 128
/** At most this many small updates are remembered for recordsSince, and at most WRITTEN_BUDGET of what they wrote. */
const MAX_UPDATES = 64
const visible = 'born BETWEEN ? AND ? AND (retired IS NULL OR retired > ?)'
const currentRows = 'born BETWEEN ? AND ? AND retired IS NULL'
const pack = value => deflateRawSync(JSON.stringify(value), { level: 1 })
const unpack = value => JSON.parse(inflateRawSync(value).toString())
const scopeOf = entry => entry.kind === 'operation' ? JSON.stringify(['operation', entry.key]) : 'other'
// A change that added a few membership records at their own IDs and did nothing else.
const addsRecords = entry => entry.kind === 'records' && entry.records?.length > 0 && entry.records.length <= RECORDS_AT_ONCE &&
  !entry.unusual && !entry.replaced?.length && entry.records.every(({ key, record }) => record.recordId === key)
// Match JavaScript's string comparison, including supplementary characters.
const sortId = id => Buffer.from(id, 'utf16le').swap16()

function readArray(text) {
  if (text === undefined) return null
  try {
    const value = JSON.parse(text)
    return Array.isArray(value) ? value : null
  } catch (error) {
    if (error instanceof SyntaxError) return null
    throw error
  }
}

/**
 * Opens the index and compares its operation keys with SQLite's own indexes of them. Every column is held in both, so
 * damage to one place shows here. A lookup would not notice it, and would leave operations out of a task's history.
 */
function checkedIndex(path) {
  const index = new ActivityIndex(path)
  try {
    const { integrity_check: found } = index.db.prepare('PRAGMA integrity_check(operation_keys)').get()
    if (found !== 'ok') throw Object.assign(new Error(found), { errcode: 11 })
    return index
  } catch (error) {
    index.close()
    throw error
  }
}

export function openActivityIndex(path) {
  try { return checkedIndex(path) } catch (error) {
    // SQLITE_CORRUPT and SQLITE_NOTADB. Leave unsafe paths and I/O failures to the caller.
    if (![11, 26].includes(error.errcode & 255)) throw error
    const quarantine = `${path}.damaged-${randomBytes(8).toString('hex')}`
    for (const suffix of ['-wal', '-shm', '-journal', '']) {
      try { renameSync(path + suffix, quarantine + suffix) } catch (failure) {
        if (failure.code !== 'ENOENT') throw failure
      }
    }
    return new ActivityIndex(path)
  }
}

/**
 * Disposable projection for one local runtime. Derivations are keyed by immutable
 * change hash. Rendered rows are versioned separately because new trust evidence
 * or a retry can change the entry shown for an old hash.
 */
export class ActivityIndex {
  constructor(path, { maxReplaced = MAX_REPLACED } = {}) {
    this.maxReplaced = maxReplaced
    preparePrivateDatabase(path)
    this.db = new DatabaseSync(path)
    this.cursorKey = randomBytes(32)
    this.continuationExpires = 0
    this.instance = randomBytes(8).toString('hex')
    this.generation = 0
    this.dirty = new Set()
    this.invalidation = 0
    this.retiredFloors = []
    this.valid = false
    this.published = false
    try {
      this.db.exec(`
        PRAGMA journal_mode = WAL;
        PRAGMA synchronous = NORMAL;
        CREATE TABLE IF NOT EXISTS derivations (
          hash TEXT NOT NULL UNIQUE, version INTEGER NOT NULL, scope TEXT NOT NULL, roots TEXT, record_ids TEXT, body BLOB NOT NULL
        );
        CREATE INDEX IF NOT EXISTS derivation_scope ON derivations(scope);
        CREATE TABLE IF NOT EXISTS rows (
          row_id INTEGER PRIMARY KEY, id TEXT NOT NULL, scope TEXT NOT NULL, born INTEGER NOT NULL,
          retired INTEGER, retired_at INTEGER, sort_id BLOB NOT NULL,
          actor TEXT, kind TEXT NOT NULL, type TEXT, category TEXT NOT NULL, sort_ms INTEGER NOT NULL,
          review INTEGER NOT NULL, waiting INTEGER NOT NULL, body BLOB NOT NULL, subject_count INTEGER
        );
        CREATE INDEX IF NOT EXISTS activity_time ON rows(sort_ms DESC, sort_id DESC, row_id DESC);
        CREATE INDEX IF NOT EXISTS activity_actor ON rows(actor, sort_ms DESC, sort_id DESC, row_id DESC);
        CREATE INDEX IF NOT EXISTS activity_born ON rows(born);
        CREATE INDEX IF NOT EXISTS activity_retired_version ON rows(retired) WHERE retired IS NOT NULL;
        CREATE INDEX IF NOT EXISTS activity_retired ON rows(retired_at) WHERE retired_at IS NOT NULL;
        CREATE INDEX IF NOT EXISTS activity_scope ON rows(scope) WHERE retired IS NULL;
        CREATE TABLE IF NOT EXISTS metadata (key TEXT PRIMARY KEY, value TEXT NOT NULL) WITHOUT ROWID;
        -- The published row count alone cannot certify subject-filtered pages.
        DELETE FROM metadata WHERE key = 'evidence'
          AND NOT EXISTS (SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'subjects');
        CREATE TABLE IF NOT EXISTS subjects (subject TEXT NOT NULL, row_id INTEGER NOT NULL REFERENCES rows ON DELETE CASCADE,
          PRIMARY KEY(subject, row_id)) WITHOUT ROWID;
        CREATE INDEX IF NOT EXISTS subjects_row ON subjects(row_id);
        CREATE TABLE IF NOT EXISTS writers (
          hash TEXT NOT NULL, row_id INTEGER NOT NULL REFERENCES rows ON DELETE CASCADE, body BLOB NOT NULL,
          UNIQUE(hash, row_id)
        );
        CREATE INDEX IF NOT EXISTS writers_row ON writers(row_id);
        CREATE TABLE IF NOT EXISTS flagged_rows (row_id INTEGER PRIMARY KEY REFERENCES rows ON DELETE CASCADE);
        CREATE TABLE IF NOT EXISTS root_writers (key TEXT NOT NULL, hash TEXT NOT NULL, row_id INTEGER NOT NULL REFERENCES rows ON DELETE CASCADE,
          PRIMARY KEY(key, hash, row_id)) WITHOUT ROWID;
        CREATE INDEX IF NOT EXISTS root_writers_row ON root_writers(row_id);
        CREATE TABLE IF NOT EXISTS backlinks (floor INTEGER NOT NULL, hash TEXT NOT NULL, PRIMARY KEY(floor, hash)) WITHOUT ROWID;
        -- Invalidate before recreating either table. Even an interrupted open
        -- must never certify empty replacement tables at the saved heads.
        DELETE FROM metadata WHERE key IN ('operation-heads', 'operation-scoped', 'operation-alias')
          AND (SELECT count(*) FROM sqlite_schema
               WHERE type = 'table' AND name IN ('operation_keys', 'operation_unreadable')) < 2;
        CREATE TABLE IF NOT EXISTS operation_keys (
          key TEXT NOT NULL, request TEXT NOT NULL, subject TEXT NOT NULL, type TEXT NOT NULL, fingerprint TEXT NOT NULL,
          UNIQUE (key, request, subject, fingerprint)
        );
        CREATE INDEX IF NOT EXISTS operation_subject ON operation_keys(subject);
        CREATE INDEX IF NOT EXISTS operation_request ON operation_keys(request);
        CREATE INDEX IF NOT EXISTS operation_type ON operation_keys(type, subject);
        CREATE TABLE IF NOT EXISTS operation_unreadable (key TEXT PRIMARY KEY, body TEXT NOT NULL) WITHOUT ROWID;
        -- SQLite integrity checks accept a cleanly deleted row. Check coverage
        -- once on open, including older caches without a recorded count.
        DELETE FROM metadata WHERE key = 'operation-heads'
          AND (SELECT value FROM metadata WHERE key = 'operation-count') IS NOT CAST((SELECT count(*) FROM operation_keys) AS TEXT);
        CREATE TABLE IF NOT EXISTS memo (key TEXT PRIMARY KEY, evidence TEXT NOT NULL, body BLOB NOT NULL) WITHOUT ROWID;
      `)
      // Older caches have no independent count. Leave it NULL so restore
      // rebuilds them from the log instead of trusting possibly incomplete links.
      if (!this.db.prepare("SELECT 1 FROM pragma_table_info('rows') WHERE name = 'subject_count'").get()) {
        this.db.exec('ALTER TABLE rows ADD COLUMN subject_count INTEGER')
      }
      this.derived = this.db.prepare('SELECT body FROM derivations WHERE hash = ? AND version = ?')
      this.putDerived = this.db.prepare('INSERT OR REPLACE INTO derivations VALUES (?, ?, ?, ?, ?, ?)')
      this.group = this.db.prepare('SELECT hash FROM derivations WHERE scope = ? AND version = ? ORDER BY hash')
      this.insert = this.db.prepare(`INSERT INTO rows (id, scope, born, sort_id, actor, kind, type, category, sort_ms, review, waiting, body, subject_count)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      this.subject = this.db.prepare('INSERT INTO subjects VALUES (?, ?)')
      this.writer = this.db.prepare('INSERT INTO writers VALUES (?, ?, ?)')
      this.findWriter = this.db.prepare(`SELECT w.body FROM writers w JOIN rows r USING (row_id) WHERE w.hash = ? AND ${currentRows}
        ORDER BY r.sort_ms ASC, r.sort_id ASC LIMIT 1`)
      this.flagRow = this.db.prepare('INSERT INTO flagged_rows VALUES (?)')
      this.rootWriter = this.db.prepare('INSERT OR IGNORE INTO root_writers VALUES (?, ?, ?)')
      this.retire = this.db.prepare('UPDATE rows SET retired = ?, retired_at = ? WHERE row_id IN (SELECT value FROM json_each(?))')
      this.addBacklink = this.db.prepare('INSERT OR IGNORE INTO backlinks VALUES (?, ?)')
      // A record row's ID is the hash of the change that first wrote it, a colon, and its key. Any member chooses the
      // key, and SQLite cuts text short at a NUL, so it is read as bytes.
      this.recordRows = this.db.prepare(`SELECT row_id, substr(CAST(id AS BLOB), 66) AS key FROM rows WHERE scope = 'other' AND kind = 'record' AND ${currentRows}`)
      this.rowWriters = this.db.prepare('SELECT hash FROM writers WHERE row_id = ?')
      this.savedAmong = this.db.prepare('SELECT hash FROM derivations WHERE hash IN (SELECT value FROM json_each(?)) AND version = ?')
      this.currentRowIds = this.db.prepare(`SELECT row_id FROM rows WHERE scope = ? AND ${currentRows}`)
      this.dropStaged = this.db.prepare('DELETE FROM rows WHERE row_id IN (SELECT row_id FROM rows WHERE born > ? LIMIT ?)')
      // Only the published cut matters. Retired and interrupted staging rows may still be present.
      // Review reads need the published row count but never filter by subject.
      // Keep the per-row subject check on reopen only.
      this.countRows = this.db.prepare(`SELECT count(*) AS total FROM rows WHERE ${currentRows}`)
      this.coverage = this.db.prepare(`SELECT count(*) AS total,
        count(*) FILTER (WHERE subject_count IS NOT (SELECT count(*) FROM subjects WHERE subjects.row_id = rows.row_id)) AS incomplete
        FROM rows WHERE ${currentRows}`)
      this.meta = this.db.prepare('SELECT value FROM metadata WHERE key = ?')
      this.setMeta = this.db.prepare('INSERT OR REPLACE INTO metadata VALUES (?, ?)')
      this.readMemo = this.db.prepare('SELECT evidence, body FROM memo WHERE key = ?')
      this.saveMemo = this.db.prepare('INSERT OR REPLACE INTO memo VALUES (?, ?, ?)')
      const projection = readArray(this.meta.get('projection')?.value)
      const [generation, floor, total] = projection?.length === 3 &&
        projection.every(value => Number.isSafeInteger(value) && value >= 0) &&
        projection[1] <= projection[0] ? projection : [0, 0, 0]
      Object.assign(this, { generation, floor, total, pruneFloor: floor, openedGeneration: generation })
      this.forgetUpdates()
      this.lastVersion = Math.max(generation, this.db.prepare('SELECT coalesce(max(born), 0) AS version FROM rows').get().version)
      this.backlinksIn = this.db.prepare('SELECT 1 FROM derivations JOIN backlinks USING (hash) WHERE floor = ? AND scope = ? LIMIT 1')
      this.hasBacklinks = Boolean(this.db.prepare('SELECT 1 FROM backlinks WHERE floor = ? LIMIT 1').get(floor))
      if (this.lastVersion) this.schedulePrune()
    } catch (error) {
      this.db.close()
      throw error
    }
  }

  *derivedKeys() {
    for (const { hash, roots, record_ids } of this.db.prepare('SELECT hash, roots, record_ids FROM derivations WHERE version = ? ORDER BY hash').iterate(DERIVATION_VERSION)) {
      try {
        const decodedRoots = roots === null ? [] : JSON.parse(roots)
        const ids = record_ids === null ? [] : JSON.parse(record_ids)
        if (isStoredRoots(decodedRoots) && Array.isArray(ids) && ids.every(id => typeof id === 'string')) yield [hash, decodedRoots, ids]
      } catch (error) {
        if (!(error instanceof SyntaxError)) throw error
        // The board still has this change. Let the change log derive it again.
      }
    }
  }

  derivedEntry(hash) {
    const row = this.derived.get(hash, DERIVATION_VERSION)
    try {
      const entry = row && unpack(row.body)
      if (isStoredEntry(entry, hash)) return entry
    } catch (error) { throw new DamagedDerivation(hash, error) }
    throw new DamagedDerivation(hash)
  }

  addDerived(entries) {
    transaction(this.db, () => {
      for (const [hash, entry] of entries) {
        const ids = recordIdsOf(entry)
        this.putDerived.run(hash, DERIVATION_VERSION, scopeOf(entry), entry.roots ? JSON.stringify(entry.roots) : null,
          ids.length ? JSON.stringify(ids) : null, pack(entry))
      }
    })
  }

  get version() { return `${this.instance}:${this.generation}` }

  changed(hash) { this.dirty.add(hash) }

  restore(evidence) {
    this.published = this.valid = evidence !== null && this.generation > 0 &&
      this.meta.get('evidence')?.value === this.stamp(evidence)
    if (this.valid) {
      const { total, incomplete } = this.coverage.get(...this.cut())
      this.published = this.valid = total === this.total && incomplete === 0
    }
    if (this.valid) this.dirty.clear()
  }

  invalidate() { this.valid = false; this.invalidation++ }

  cut() { return [this.floor, this.generation] }

  discardPublished() {
    if (this.published) this.instance = randomBytes(8).toString('hex')
    this.invalidate()
    this.published = false
    this.cursorKey = randomBytes(32)
    this.continuationExpires = 0
  }

  stamp(evidence) { return `${PROJECTION_VERSION}:${DERIVATION_VERSION}:${evidence}` }

  memo(key, evidence) {
    const row = this.readMemo.get(key)
    if (typeof row?.evidence !== 'string' || (evidence !== undefined && row.evidence !== this.memoRevision(evidence))) return undefined
    const prefix = this.stamp('')
    if (!row.evidence.startsWith(prefix)) return undefined
    const match = /^(\d+):/.exec(row.evidence.slice(prefix.length))
    const generation = Number(match?.[1])
    if (!Number.isSafeInteger(generation) || generation < 1) return undefined
    try { return { generation, value: unpack(row.body) } } catch { return undefined }
  }

  memoRevision(evidence) { return this.stamp(`${this.generation}:${evidence}`) }

  rememberMemo(key, evidence, value) {
    this.saveMemo.run(key, this.memoRevision(evidence), pack(value))
  }

  remember(evidence) {
    const value = evidence === null ? '' : this.stamp(evidence)
    if (this.meta.get('evidence')?.value !== value) this.setMeta.run('evidence', value)
  }

  forgetUpdates() {
    this.updates = []
    this.updatesFrom = this.generation
  }

  /** Remembers what the update published as `version` wrote, or, when that is not known (null), nothing up to it. */
  rememberUpdate(version, records) {
    if (!records) return this.forgetUpdates()
    this.updates.push({ version, records })
    let cost = this.updates.reduce((sum, update) => sum + update.records.cost, 0)
    while (this.updates.length > MAX_UPDATES || cost > WRITTEN_BUDGET) {
      const dropped = this.updates.shift()
      cost -= dropped.records.cost
      this.updatesFrom = dropped.version
    }
  }

  /**
   * The records written by every change whose rows were written again after `generation`: the verdict on any other
   * record's writers is as it was then. Null when that is not known (the projection was rebuilt since). Membership
   * records are left out: they write no task or comment.
   */
  recordsSince(generation) {
    if (!this.published || generation < this.updatesFrom || generation > this.generation) return null
    return new Set(this.updates.filter(update => update.version > generation).flatMap(update => [...update.records]))
  }

  /** Write future rows in slices. Only the publication marker advances readers to the new cut. */
  async update(log, recipe, actorOfRecord) {
    if (this.updating || (this.valid && !this.dirty.size)) return false
    this.updating = true
    try {
      log.save()
      if (this.valid && this.dirty.size <= log.entries.size * REBUILD_SHARE) {
        const published = await this.catchUp(log, recipe, actorOfRecord)
        if (published !== null) return published
        // A rebuild reads every change from the store, and more may have arrived while this one gave way to edits.
        log.save()
      }
      return await this.rebuild(log, recipe, actorOfRecord, ++this.lastVersion)
    } finally {
      this.updating = false
      if (this.db.isOpen) this.schedulePrune()
    }
  }

  /**
   * Renders again only the operations and membership records that the waiting changes belong to, and publishes them
   * together. Returns whether it published, or null when only a rebuild will do (see `plan`).
   */
  async catchUp(log, recipe, actorOfRecord) {
    const invalidation = this.invalidation
    const stopped = () => !this.db.isOpen || this.invalidation !== invalidation
    // Changes arriving from here on wait for the next pass, even when this one already reads them.
    const waiting = this.dirty
    this.dirty = new Set()
    let finished = false
    try {
      let until = performance.now() + SLICE_MS
      // Every change is looked at before any is rendered, so a rebuild never comes on top of wasted rendering.
      const found = { scopes: new Set(), keys: new Set(), records: [], replaced: [] }
      for (const hash of waiting) {
        if (performance.now() >= until) {
          await yieldToIO()
          if (stopped()) return false
          until = performance.now() + SLICE_MS
        }
        if (log.entries.has(hash) && !this.plan(hash, found, log)) return null
      }
      const steps = [...found.scopes, ...found.records]
      if (steps.length) {
        // This cut keeps its floor, so rows left by an update that stopped halfway would show in it.
        while (Number(this.dropStaged.run(this.generation, PRUNE_BATCH).changes) === PRUNE_BATCH) {
          await yieldToIO()
          if (stopped()) return false
        }
        const version = ++this.lastVersion
        const written = { records: new WrittenRecords() }
        let next = 0, total = this.total - found.replaced.length
        while (true) {
          transaction(this.db, () => {
            do {
              const step = steps[next++]
              total += typeof step === 'string' ? this.stage(step, version, log, recipe, actorOfRecord, written) : this.stageRecords(step, version, recipe, actorOfRecord)
            } while (next < steps.length && performance.now() < until)
            if (next < steps.length) return
            this.retire.run(version, Math.floor(performance.now()), JSON.stringify(found.replaced))
            this.saveProjection(version, this.floor, total)
          })
          if (next === steps.length) break
          await yieldToIO()
          if (stopped()) return false
          until = performance.now() + SLICE_MS
        }
        this.generation = version
        this.total = total
        this.rememberUpdate(version, written.records)
      }
      finished = true
      return steps.length > 0
    } finally {
      if (!finished) for (const hash of waiting) this.dirty.add(hash)
    }
  }

  /**
   * Notes what one change needs rendered again, its operation or the records it added, and the rows that this replaces.
   * Returns false when a rebuild is needed: the change can alter other entries, another change wrote into its operation,
   * or too many rows would be replaced.
   */
  plan(hash, found, log) {
    const entry = this.derivedEntry(hash)
    if (!isPlainOperation(entry) && !addsRecords(entry)) return false
    const scope = scopeOf(entry)
    if (found.scopes.has(scope)) return true
    if (this.hasBacklinks && this.backlinksIn.get(this.floor, scope)) return false
    if (entry.kind === 'records') return this.planRecords(entry, found, log)
    found.scopes.add(scope)
    for (const { row_id } of this.currentRowIds.all(scope, ...this.cut())) found.replaced.push(row_id)
    return found.replaced.length <= this.maxReplaced
  }

  /**
   * plan() for a change that added records. A record's row depends only on the changes that wrote its key, so the other
   * records and operations keep theirs. A rebuild is needed when one of those changes did more than add a few records,
   * or there are too many of them to read in one step.
   */
  planRecords(changed, found, log) {
    found.recordRows ??= Map.groupBy(this.recordRows.all(...this.cut()), row => Buffer.from(row.key).toString())
    const onlyAdds = new Map([[changed.hash, true]]), writersOf = new Map()
    let copies = 0
    for (const { key } of changed.records) {
      if (found.keys.has(key)) continue
      found.keys.add(key)
      const rows = found.recordRows.get(key) ?? []
      // The log also knows changes that arrived during this update. Those not saved yet wait for the next one.
      const known = log.recordWriters.get(key) ?? []
      if (known.length > RECORDS_AT_ONCE) return false
      const writers = this.savedAmong.all(JSON.stringify(known), DERIVATION_VERSION)
      for (const { row_id } of rows) writers.push(...this.rowWriters.all(row_id))
      const hashes = [...new Set(writers.map(({ hash }) => hash))]
      copies += hashes.length
      if (copies > RECORDS_AT_ONCE) return false
      for (const hash of hashes) {
        if (!onlyAdds.has(hash)) onlyAdds.set(hash, addsRecords(this.derivedEntry(hash)))
        if (!onlyAdds.get(hash)) return false
      }
      found.replaced.push(...rows.map(({ row_id }) => row_id))
      writersOf.set(key, hashes)
    }
    if (writersOf.size) found.records.push(writersOf)
    return found.replaced.length <= this.maxReplaced
  }

  /**
   * Writes one operation's rows into a future cut, and returns how many. The rows they replace stay current until it is
   * published. Adds what the operation wrote to `written.records`, or sets that to null when its entries do not name it.
   */
  stage(scope, version, log, recipe, actorOfRecord, written) {
    const entries = this.group.all(scope, DERIVATION_VERSION).filter(({ hash }) => log.entries.has(hash))
      .map(({ hash }) => this.derivedEntry(hash))
    if (written.records && !entries.every(entry => isPlainOperation(entry) && written.records.addEntry(entry))) written.records = null
    const derivations = new Map(entries.map(entry => [entry.hash, entry]))
    let count = 0
    for (const entry of activityView({ ...recipe, entries })) {
      this.write(entry, scope, version, actorOfRecord, derivations)
      count++
    }
    return count
  }

  /** stage() for the records that one change added: `writersOf` holds the changes that wrote each key. */
  stageRecords(writersOf, version, recipe, actorOfRecord) {
    const derivations = new Map([...new Set([...writersOf.values()].flat())].map(hash => [hash, this.derivedEntry(hash)]))
    let count = 0
    for (const [key, hashes] of writersOf) {
      const entries = hashes.map(hash => derivations.get(hash)).map(entry => ({ ...entry, records: entry.records.filter(record => record.key === key) }))
      for (const entry of activityView({ ...recipe, entries })) {
        this.write(entry, 'other', version, actorOfRecord, derivations)
        count++
      }
    }
    return count
  }

  async rebuild(log, recipe, actorOfRecord, version) {
    const invalidation = this.invalidation
    const hashes = [...log.entries.keys()]
    // Changes arriving during the rebuild stay dirty for the next pass.
    this.valid = false
    this.dirty = new Set()
    const derivations = new Map()
    const read = hash => {
      const entry = this.derivedEntry(hash)
      derivations.set(hash, entry)
      return entry
    }
    function* entries() { for (const hash of hashes) yield read(hash) }
    const steps = activitySteps({ ...recipe, entries: entries() })
    let total = 0, hasBacklinks = false
    let step = steps.next()
    while (!step.done) {
      const until = performance.now() + SLICE_MS
      while (!step.done && !step.value && performance.now() < until) step = steps.next()
      if (step.value) transaction(this.db, () => {
        do {
          const entry = step.value
          for (const hash of entry.altered ?? []) {
            this.addBacklink.run(version, hash)
            hasBacklinks = true
          }
          this.write(entry, scopeOf(derivations.get(entry.changes[0].hash)), version, actorOfRecord, derivations)
          total++
          step = steps.next()
        } while (step.value && performance.now() < until)
      })
      await yieldToIO()
      if (!this.db.isOpen || this.invalidation !== invalidation) return false
    }
    transaction(this.db, () => this.saveProjection(version, version, total))
    this.retiredFloors.push({ floor: version, expires: this.continuationExpires })
    Object.assign(this, { floor: version, generation: version, total, hasBacklinks, valid: true, published: true })
    this.forgetUpdates()
    return true
  }

  saveProjection(version, floor, total) {
    // A restart may reuse only an explicitly stamped published cut.
    this.remember(null)
    this.setMeta.run('projection', JSON.stringify([version, floor, total]))
  }

  schedulePrune(delay = 0) {
    clearTimeout(this.pruneTimer)
    this.pruneTimer = setTimeout(() => {
      if (!this.db.isOpen || this.updating) return
      try { this.prune() } catch { /* Reclamation is best effort. */ }
    }, delay)
    this.pruneTimer.unref()
  }

  prune() {
    const now = performance.now()
    while (this.retiredFloors[0]?.expires <= now) this.pruneFloor = this.retiredFloors.shift().floor
    const retiredBefore = Math.floor(now < this.continuationExpires ? now - CURSOR_LIFETIME : now)
    const remove = (predicate, cutoff) => Number(this.db.prepare(`DELETE FROM rows WHERE row_id IN (
      SELECT row_id FROM rows WHERE ${predicate} LIMIT ?)`).run(cutoff, PRUNE_BATCH).changes)
    const old = remove('born < ?', this.pruneFloor)
    const retired = remove('retired_at <= ?', retiredBefore)
    // A cursor from another runtime can't authenticate, regardless of that runtime's uptime.
    const previous = remove('retired <= ?', this.openedGeneration)
    const staged = remove('born > ?', this.generation)
    const backlinks = Number(this.db.prepare(`DELETE FROM backlinks WHERE (floor, hash) IN (
      SELECT floor, hash FROM backlinks WHERE floor < ? OR floor > ? LIMIT ?)`).run(this.pruneFloor, this.generation, PRUNE_BATCH).changes)
    if (Math.max(old, retired, previous, staged, backlinks) === PRUNE_BATCH) this.schedulePrune()
    else {
      const next = Math.min(this.retiredFloors[0]?.expires ?? Infinity, this.continuationExpires > now ? this.continuationExpires : Infinity)
      if (Number.isFinite(next)) this.schedulePrune(Math.max(1, Math.ceil(next - now)))
    }
  }

  write(entry, scope, version, actorOfRecord, derivations) {
    const flagged = entry.review || entry.changes.some(change => change.state !== 'signed')
    const subjects = new Set([entry.shows?.taskId, ...(entry.shows?.recordIds ?? [])])
    subjects.delete(undefined)
    const actor = entry.kind === 'record' ? (entry.flags?.invalidRecord ? null : actorOfRecord(entry)) : entry.actorId
    const { lastInsertRowid } = this.insert.run(entry.id, scope, version, sortId(entry.id),
      actor, entry.kind, entry.shows?.type ?? null,
      entry.kind === 'record' ? 'members' : eventGroup(entry.shows), activityTime(entry.timestamp),
      entry.review ? entry.changes.length : 0, entry.review ? 0 : entry.changes.filter(change => change.state === 'pending' && change.overdue).length, pack(this.rowBody(entry)), subjects.size)
    if (flagged) this.flagRow.run(lastInsertRowid)
    for (const hash of new Set(entry.changes.map(change => change.hash))) {
      const derived = derivations.get(hash)
      for (const { key } of derived?.unusual?.root ?? []) this.rootWriter.run(key, hash, lastInsertRowid)
      this.writer.run(hash, lastInsertRowid, pack({
        id: entry.id, kind: entry.kind, review: entry.review, flags: entry.flags,
        event: entry.event && { actorId: entry.event.actorId, type: entry.event.type, result: { commentId: entry.event.result?.commentId } },
        changes: entry.changes.map(({ hash, state, actorMismatch, unusual }) => ({ hash, state, actorMismatch, unusual: unusual?.foreign && { foreign: unusual.foreign } })),
        effects: flagged ? derived?.effects : undefined,
      }))
    }
    for (const subject of subjects) this.subject.run(subject, lastInsertRowid)
  }

  rowBody(entry) {
    if (entry.kind !== 'operation') return entry
    // The signed content already lives in the immutable derivation. A cut
    // keeps the rendered verdicts and the hashes needed to read that content.
    const { event, shows, changes, ...row } = entry
    return { ...row, changes: changes.map(({ shows: ownReading, ...change }) => ownReading ? { ...change, ownReading: true } : change) }
  }

  readRow(row) {
    const entry = unpack(row.body)
    // Read the ID as bytes because node:sqlite truncates TEXT at a NUL in a record key.
    if (typeof entry.id !== 'string' || !Buffer.from(entry.id).equals(row.idBytes)) {
      throw new Error('Activity entry does not match its index row')
    }
    if (entry.kind !== 'operation') return entry
    const first = this.derivedEntry(entry.changes[0].hash)
    return { ...entry, event: first.event, shows: showsOf(first),
      changes: entry.changes.map(({ ownReading, ...change }) => ownReading ? { ...change, shows: showsOf(this.derivedEntry(change.hash)) } : change) }
  }

  /**
   * A lookup of the raw board's operation keys for current issue links, task
   * history and request variants. The signed Activity projection is a different
   * view: it still shows changes whose stored operation was replaced or lost.
   */
  updateOperationKeys(doc, heads, changesSince) {
    const known = this.meta.get('operation-heads')?.value
    const next = JSON.stringify(heads)
    const previous = readArray(known)
    const scoped = this.meta.get('operation-scoped')?.value
    const alias = scoped === 'false' ? this.meta.get('operation-alias')?.value : undefined
    // While a known alias still requires the general reader, rewriting the key index does no useful work.
    // It lists nothing in `doc`: the general reader lists what it cannot read, in its own order.
    if (alias !== undefined && Object.hasOwn(doc.operations, alias) &&
        operationEvents(containReads({ ...doc }, []), null, [alias]).some(event => event.operationId !== alias)) return false
    let unreadable = this.operationUnreadable()
    if (known !== next || !unreadable || scoped !== 'true') {
      const keys = unreadable && scoped === 'true' && previous?.every(head => typeof head === 'string' && /^[a-f0-9]{64}$/.test(head))
        ? changesSince(previous) : null
      unreadable = transaction(this.db, () => {
        let count = keys ? Number(this.meta.get('operation-count').value) : 0
        if (!keys) this.db.exec('DELETE FROM operation_keys; DELETE FROM operation_unreadable')
        const add = this.db.prepare('INSERT OR IGNORE INTO operation_keys VALUES (?, ?, ?, ?, ?)')
        const clear = this.db.prepare('DELETE FROM operation_keys WHERE key = ?')
        const clearUnreadable = this.db.prepare('DELETE FROM operation_unreadable WHERE key = ?')
        const saveUnreadable = this.db.prepare('INSERT INTO operation_unreadable VALUES (?, ?)')
        let aliasedKey
        for (const key of keys ?? Object.keys(doc.operations)) {
          if (keys) { count -= clear.run(key).changes; clearUnreadable.run(key) }
          if (!Object.hasOwn(doc.operations, key)) continue
          const unreadable = []
          const read = containReads({ ...doc }, unreadable)
          for (const event of operationEvents(read, null, [key])) {
            if (event.operationId !== key) aliasedKey ??= key
            for (const subject of new Set(event.recordIds.length ? event.recordIds : [''])) {
              count += add.run(key, event.requestId, subject, event.type, event.fingerprint).changes
            }
          }
          if (unreadable.length) saveUnreadable.run(key, JSON.stringify(unreadable))
        }
        this.setMeta.run('operation-count', String(count))
        this.setMeta.run('operation-heads', next)
        this.setMeta.run('operation-scoped', String(aliasedKey === undefined))
        if (aliasedKey !== undefined) this.setMeta.run('operation-alias', aliasedKey)
        return this.operationUnreadable()
      })
    }
    // Aliased IDs can group values across keys. Use the general board reader in
    // that case so narrowing the keys never changes which value wins.
    if (this.meta.get('operation-scoped')?.value === 'false') return false
    for (const item of unreadable) noteUnreadable(doc, item)
    return true
  }

  operationUnreadable() {
    const issues = []
    for (const { body } of this.db.prepare('SELECT body FROM operation_unreadable').iterate()) {
      const items = readArray(body)
      if (!items || items.some(item => !item || typeof item.kind !== 'string' || typeof item.reason !== 'string')) return null
      for (const item of items) issues.push(item)
    }
    // Each item's ID is its operation's key. List them in the order a scan of the board meets them, which SQLite's
    // own text order is not for every key.
    return issues.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
  }

  /**
   * The keys of board `doc`'s operations that `condition` selects, read as JSON: Node cuts a text column off at a NUL
   * character. Throws when one is not on the board: the index is damaged, and the next read builds it again.
   */
  operationKeys(doc, condition, ...values) {
    const keys = this.db.prepare(`SELECT DISTINCT json_quote(key) AS key FROM operation_keys WHERE ${condition}`).all(...values).map(row => JSON.parse(row.key))
    if (keys.every(key => Object.hasOwn(doc.operations, key))) return keys
    this.setMeta.run('operation-heads', '')
    throw new Error('The operation index names an operation that is not on the board')
  }

  issueKeys(doc) { return this.operationKeys(doc, "type = 'task.link-issue'") }

  /** Every operation that names record `id`: all its history is in these. */
  recordKeys(doc, id) { return this.operationKeys(doc, 'subject = ?', id) }

  taskKeys(doc, taskId) {
    const evidenceKeys = this.operationKeys(doc, "type = 'task.link-commit' AND subject = ?", taskId)
    const integrityKeys = this.operationKeys(doc, `request IN (
      SELECT request FROM operation_keys WHERE request IN (SELECT request FROM operation_keys WHERE subject = ?)
      GROUP BY request HAVING count(DISTINCT json_array(key, fingerprint)) > 1
    )`, taskId)
    return { evidenceKeys, integrityKeys }
  }

  operationEntries(operationIds) {
    const query = this.db.prepare(`SELECT CAST(id AS BLOB) AS idBytes, body FROM rows WHERE scope = ? AND ${currentRows}`)
    return operationIds.flatMap(key => query.all(scopeOf({ kind: 'operation', key }), ...this.cut()).map(row => this.readRow(row)))
  }

  writerEntry(hash) {
    if (!this.published) return null
    const row = this.findWriter.get(hash, ...this.cut())
    return row ? unpack(row.body) : null
  }

  rootWriterHashes(key) {
    if (!this.published) return []
    return this.db.prepare(`SELECT DISTINCT w.hash FROM root_writers w JOIN rows r USING (row_id) WHERE w.key = ? AND ${currentRows}`)
      .all(key, ...this.cut()).map(row => row.hash)
  }

  *flaggedWriterRows() {
    const rows = this.db.prepare(`SELECT w.hash, w.body FROM flagged_rows f CROSS JOIN rows r ON r.row_id = f.row_id
      JOIN writers w ON w.row_id = r.row_id WHERE ${currentRows}
      ORDER BY r.sort_ms DESC, r.sort_id DESC`)
    for (const { hash, body } of rows.iterate(...this.cut())) yield [hash, unpack(body)]
  }

  /**
   * Whether every row is marked for review exactly when the entry it holds says so. page({ show: 'review' }) goes by
   * the mark, so a mark that a damaged file lost would hide the entry. Only entries in flagged_rows can need review.
   */
  reviewMarksHold() {
    return this.db.prepare(`SELECT (r.review > 0) IS TRUE AS marked, r.body FROM flagged_rows f CROSS JOIN rows r ON r.row_id = f.row_id
      WHERE ${currentRows}`).all(...this.cut()).every(({ marked, body }) => Boolean(marked) === Boolean(unpack(body).review))
  }

  /** At most `limit` changes in flagged operation rows of `actors`, whose review state a new membership record can settle. */
  flaggedOperationsOf(actors, limit) {
    return this.db.prepare(`SELECT DISTINCT w.hash FROM flagged_rows f CROSS JOIN rows r ON r.row_id = f.row_id JOIN writers w ON w.row_id = r.row_id
      WHERE r.kind = 'operation' AND r.actor IN (SELECT value FROM json_each(?)) AND ${currentRows} LIMIT ?`)
      .all(JSON.stringify(actors), ...this.cut(), limit).map(row => row.hash)
  }

  /**
   * The current record rows filed under no Actor: the machine that signed the record was not known, or the record is
   * invalid. Null when there are more than `limit`, decided before any is unpacked: any member can write large ones.
   */
  unnamedRecords(limit) {
    const rows = `FROM rows INDEXED BY activity_actor WHERE actor IS NULL AND kind = 'record' AND ${currentRows}`
    if (this.db.prepare(`SELECT 1 ${rows} LIMIT ?`).all(...this.cut(), limit + 1).length > limit) return null
    return this.db.prepare(`SELECT body, CAST(id AS BLOB) AS idBytes ${rows}`).all(...this.cut()).map(row => this.readRow(row))
  }

  counts() {
    if (this.totals?.generation !== this.generation) {
      this.totals = { generation: this.generation, value: this.db.prepare(`SELECT coalesce(sum(review), 0) AS review,
        coalesce(sum(waiting), 0) AS waiting FROM rows WHERE ${currentRows}`).get(...this.cut()) }
    }
    return this.totals.value
  }

  page({ cursor, actor, subject, show, type, kind, omit, order, limit = PAGE_SIZE, continuation = true } = {}) {
    const now = Math.floor(performance.now())
    const query = JSON.stringify([actor ?? null, subject ?? null, show ?? null, type ?? null, kind ?? null, omit ?? null, order ?? null, limit])
    let cut = { floor: this.floor, version: this.generation, expires: now + CURSOR_LIFETIME, offset: 0, query }
    if (cursor) {
      const [payload, signature = '', extra] = cursor.split('.')
      const actual = Buffer.from(signature)
      const expected = Buffer.from(this.signCursor(payload))
      if (extra !== undefined || actual.length !== expected.length || !timingSafeEqual(actual, expected)) {
        throw new OperationError('ACTIVITY_CURSOR_EXPIRED', 'Activity changed or this page expired. Reload Activity to continue.')
      }
      cut = JSON.parse(Buffer.from(payload, 'base64url').toString())
      if (cut.expires <= now || cut.query !== query) {
        throw new OperationError('ACTIVITY_CURSOR_EXPIRED', 'Activity changed or this page expired. Reload Activity to continue.')
      }
    }
    if (!this.published) return { entries: [], total: 0, cursor: null, refreshing: true }
    const args = [cut.floor, cut.version, cut.version]
    const clauses = [visible]
    if (actor) { clauses.push('actor = ?'); args.push(actor) }
    if (subject) { clauses.push('row_id IN (SELECT row_id FROM subjects WHERE subject = ?)'); args.push(subject) }
    if (omit) { clauses.push('type IS NOT ?'); args.push(omit) }
    if (type) { clauses.push('type = ?'); args.push(type) }
    if (kind) { clauses.push('kind = ?'); args.push(kind) }
    if (show === 'changes') clauses.push("category <> 'reads'")
    else if (show === 'review') clauses.push('(review > 0 OR waiting > 0)')
    else if (show) { clauses.push('category = ?'); args.push(show) }
    const where = `WHERE ${clauses.join(' AND ')}`
    if (!cursor) {
      cut.total = clauses.length === 1 ? this.total
        : this.db.prepare(`SELECT count(*) AS total FROM rows ${where}`).get(...args).total
    }
    const tail = cut.after ? ' AND (sort_ms, sort_id, row_id) < (?, ?, ?)' : ''
    if (cut.after) args.push(cut.after[0], sortId(cut.after[1]), cut.after[2])
    // Without a subject, walk the sort index directly so LIMIT stops the read.
    const source = subject ? 'rows' : actor ? 'rows INDEXED BY activity_actor' : 'rows INDEXED BY activity_time'
    const rows = this.db.prepare(`SELECT body, sort_ms, CAST(id AS BLOB) AS idBytes, row_id FROM ${source} ${where}${tail}
      ORDER BY sort_ms DESC, sort_id DESC, row_id DESC LIMIT ?`).all(...args, limit)
    const entries = rows.map(row => this.readRow(row))
    const offset = cut.offset + rows.length
    let next = null
    if (continuation && rows.length && offset < cut.total) {
      this.continuationExpires = Math.max(this.continuationExpires, cut.expires)
      const last = rows.at(-1)
      const after = [last.sort_ms, entries.at(-1).id, last.row_id]
      const payload = Buffer.from(JSON.stringify({ ...cut, offset, after })).toString('base64url')
      next = `${payload}.${this.signCursor(payload)}`
    }
    return { entries, total: cut.total, cursor: next }
  }

  signCursor(payload) { return createHmac('sha256', this.cursorKey).update(payload).digest('base64url') }

  close() {
    clearTimeout(this.pruneTimer)
    if (this.db.isOpen) this.db.close()
  }
}
