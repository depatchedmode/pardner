import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import { renameSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { setImmediate as yieldToIO } from 'node:timers/promises'
import { deflateRawSync, inflateRawSync } from 'node:zlib'
import { activitySteps, activityTime, activityView, showsOf } from './activity.js'
import { DamagedDerivation, DERIVATION_VERSION, isStoredEntry, isStoredRoots, recordIdsOf } from './change-log.js'
import { preparePrivateDatabase } from './private-state.js'
import { transaction } from './sqlite-transaction.js'
import { eventGroup } from '../shared/activity-group.js'
import { OperationError, containReads, noteUnreadable, operationEvents } from './workspace-schema.js'

export const ACTIVITY_INDEX_FILE = 'activity-v4.sqlite'
const PROJECTION_VERSION = 4 // Scope record rows per record key and track incomplete writer effects.
const CURSOR_LIFETIME = 15 * 60_000
const PAGE_SIZE = 50
const SLICE_MS = 8
const MIN_INCREMENTAL_CHANGES = 64
const MAX_INCREMENTAL_RATIO = 0.4
const PRUNE_BATCH = 128
const visible = 'born BETWEEN ? AND ? AND (retired IS NULL OR retired > ?)'
const currentRows = 'born BETWEEN ? AND ? AND retired IS NULL'
const pack = value => deflateRawSync(JSON.stringify(value), { level: 1 })
const unpack = value => JSON.parse(inflateRawSync(value).toString())
const scopeOf = entry => entry.kind === 'operation' ? JSON.stringify(['operation', entry.key]) : 'other'
const recordScopeOf = key => JSON.stringify(['record', key])
const rowScopeOf = entry => entry.kind === 'operation' ? JSON.stringify(['operation', entry.key])
  : entry.kind === 'record' ? recordScopeOf(entry.key) : 'other'
const simpleOperation = entry => entry.kind === 'operation' && !entry.unusual && !entry.replaced?.length
const simpleRecords = entry => entry.kind === 'records' && !entry.unusual && !entry.replaced?.length && entry.records?.length > 0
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

export function openActivityIndex(path) {
  try { return new ActivityIndex(path) } catch (error) {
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
  constructor(path) {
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
        CREATE TABLE IF NOT EXISTS record_keys (
          key TEXT NOT NULL, version INTEGER NOT NULL, hash TEXT NOT NULL,
          PRIMARY KEY (key, version, hash)
        ) WITHOUT ROWID;
        CREATE TABLE IF NOT EXISTS rows (
          row_id INTEGER PRIMARY KEY, id TEXT NOT NULL, scope TEXT NOT NULL, born INTEGER NOT NULL,
          retired INTEGER, retired_at INTEGER, sort_id BLOB NOT NULL,
          actor TEXT, kind TEXT NOT NULL, type TEXT, category TEXT NOT NULL, sort_ms INTEGER NOT NULL,
          review INTEGER NOT NULL, waiting INTEGER NOT NULL, body BLOB NOT NULL
        );
        CREATE INDEX IF NOT EXISTS activity_time ON rows(sort_ms DESC, sort_id DESC, row_id DESC);
        CREATE INDEX IF NOT EXISTS activity_actor ON rows(actor, sort_ms DESC, sort_id DESC, row_id DESC);
        CREATE INDEX IF NOT EXISTS activity_born ON rows(born);
        CREATE INDEX IF NOT EXISTS activity_retired_version ON rows(retired) WHERE retired IS NOT NULL;
        CREATE INDEX IF NOT EXISTS activity_retired ON rows(retired_at) WHERE retired_at IS NOT NULL;
        CREATE INDEX IF NOT EXISTS activity_scope ON rows(scope) WHERE retired IS NULL;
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
        CREATE TABLE IF NOT EXISTS operation_keys (
          key TEXT NOT NULL, request TEXT NOT NULL, subject TEXT NOT NULL, type TEXT NOT NULL, fingerprint TEXT NOT NULL,
          UNIQUE (key, request, subject, fingerprint)
        );
        CREATE INDEX IF NOT EXISTS operation_subject ON operation_keys(subject);
        CREATE INDEX IF NOT EXISTS operation_request ON operation_keys(request);
        CREATE INDEX IF NOT EXISTS operation_type ON operation_keys(type, subject);
        CREATE TABLE IF NOT EXISTS operation_unreadable (key TEXT PRIMARY KEY, body TEXT NOT NULL) WITHOUT ROWID;
        CREATE TABLE IF NOT EXISTS memo (key TEXT PRIMARY KEY, evidence TEXT NOT NULL, body BLOB NOT NULL) WITHOUT ROWID;
        CREATE TABLE IF NOT EXISTS metadata (key TEXT PRIMARY KEY, value TEXT NOT NULL) WITHOUT ROWID;
      `)
      this.derived = this.db.prepare('SELECT body FROM derivations WHERE hash = ? AND version = ?')
      this.putDerived = this.db.prepare('INSERT OR REPLACE INTO derivations VALUES (?, ?, ?, ?, ?, ?)')
      this.putRecordKey = this.db.prepare('INSERT OR IGNORE INTO record_keys VALUES (?, ?, ?)')
      this.group = this.db.prepare('SELECT hash FROM derivations WHERE scope = ? AND version = ? ORDER BY hash')
      this.recordGroup = this.db.prepare('SELECT hash FROM record_keys WHERE key = ? AND version = ? ORDER BY hash')
      this.insert = this.db.prepare(`INSERT INTO rows (id, scope, born, sort_id, actor, kind, type, category, sort_ms, review, waiting, body)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      this.subject = this.db.prepare('INSERT INTO subjects VALUES (?, ?)')
      this.writer = this.db.prepare('INSERT INTO writers VALUES (?, ?, ?)')
      this.findWriter = this.db.prepare(`SELECT w.body FROM writers w JOIN rows r USING (row_id) WHERE w.hash = ? AND ${currentRows}
        ORDER BY r.sort_ms ASC, r.sort_id ASC LIMIT 1`)
      this.flagRow = this.db.prepare('INSERT INTO flagged_rows VALUES (?)')
      this.rootWriter = this.db.prepare('INSERT OR IGNORE INTO root_writers VALUES (?, ?, ?)')
      this.retire = this.db.prepare(`UPDATE rows SET retired = ?, retired_at = ? WHERE scope = ? AND ${currentRows}`)
      this.addBacklink = this.db.prepare('INSERT OR IGNORE INTO backlinks VALUES (?, ?)')
      this.countRows = this.db.prepare(`SELECT count(*) AS total FROM rows WHERE ${currentRows}`)
      this.meta = this.db.prepare('SELECT value FROM metadata WHERE key = ?')
      this.setMeta = this.db.prepare('INSERT OR REPLACE INTO metadata VALUES (?, ?)')
      this.readMemo = this.db.prepare('SELECT evidence, body FROM memo WHERE key = ?')
      this.saveMemo = this.db.prepare('INSERT OR REPLACE INTO memo VALUES (?, ?, ?)')
      const projection = readArray(this.meta.get('projection')?.value)
      const [generation, floor, total] = projection?.length === 3 &&
        projection.every(value => Number.isSafeInteger(value) && value >= 0) &&
        projection[1] <= projection[0] ? projection : [0, 0, 0]
      Object.assign(this, { generation, floor, total, pruneFloor: floor, openedGeneration: generation })
      this.lastVersion = Math.max(generation, this.db.prepare('SELECT coalesce(max(born), 0) AS version FROM rows').get().version)
      this.backlinksIn = this.db.prepare('SELECT 1 FROM derivations JOIN backlinks USING (hash) WHERE floor = ? AND scope = ? LIMIT 1')
      this.hasBacklinkHash = this.db.prepare('SELECT 1 FROM backlinks WHERE floor = ? AND hash = ? LIMIT 1')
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
        if (entry.kind === 'records' || entry.kind === 'creation') {
          for (const { key } of entry.records ?? []) this.putRecordKey.run(key, DERIVATION_VERSION, hash)
        }
      }
    })
  }

  get version() { return `${this.instance}:${this.generation}` }

  changed(hash) { this.dirty.add(hash) }

  restore(evidence) {
    this.published = this.valid = evidence !== null && this.generation > 0 &&
      this.meta.get('evidence')?.value === this.stamp(evidence) &&
      this.countRows.get(...this.cut()).total === this.total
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

  /** Write future rows in slices. Only the publication marker advances readers to the new cut. */
  async update(log, recipe, actorOfRecord) {
    if (this.updating || (this.valid && !this.dirty.size)) return false
    this.updating = true
    const invalidation = this.invalidation
    const dirty = this.dirty
    this.dirty = new Set()
    let restoredDirty = false
    const restoreDirty = () => {
      if (restoredDirty || this.invalidation !== invalidation) return
      restoredDirty = true
      for (const hash of dirty) this.dirty.add(hash)
    }
    try {
      log.save()
      const opScopes = new Set()
      const recordKeys = new Set()
      const maxIncremental = Math.max(MIN_INCREMENTAL_CHANGES, Math.floor(this.total * MAX_INCREMENTAL_RATIO))
      let rebuild = !this.valid || dirty.size > maxIncremental
      if (!rebuild) {
        let sliceUntil = performance.now() + SLICE_MS
        for (const hash of dirty) {
          if (performance.now() >= sliceUntil) {
            await yieldToIO()
            if (!this.db.isOpen || this.invalidation !== invalidation) return false
            sliceUntil = performance.now() + SLICE_MS
          }
          if (!log.entries.has(hash)) continue
          const entry = this.derivedEntry(hash)
          if (simpleOperation(entry)) opScopes.add(scopeOf(entry))
          else if (simpleRecords(entry)) for (const { key } of entry.records) recordKeys.add(key)
          else { rebuild = true; break }
        }
      }
      if (!rebuild && this.hasBacklinks && [...opScopes].some(scope => this.backlinksIn.get(this.floor, scope))) rebuild = true
      if (!rebuild && !opScopes.size && !recordKeys.size) return false

      const version = ++this.lastVersion
      if (rebuild) return await this.rebuild(log, recipe, actorOfRecord, version)

      const work = [
        ...[...opScopes].map(scope => ({ kind: 'operation', scope })),
        ...[...recordKeys].map(key => ({ kind: 'record', scope: recordScopeOf(key), key })),
      ]
      let inserted = 0
      let yielded = false
      const retiredScopes = []
      let index = 0
      while (index < work.length) {
        const until = performance.now() + SLICE_MS
        const prepared = []
        let needRebuild = false
        while (index < work.length && (prepared.length === 0 || performance.now() < until)) {
          const item = work[index++]
          if (item.kind === 'operation') {
            const entries = this.group.all(item.scope, DERIVATION_VERSION)
              .filter(({ hash }) => log.entries.has(hash))
              .map(({ hash }) => this.derivedEntry(hash))
            if (entries.some(entry => !simpleOperation(entry))) { needRebuild = true; break }
            const derivations = new Map(entries.map(entry => [entry.hash, entry]))
            prepared.push({ scope: item.scope, rendered: activityView({ ...recipe, entries }), derivations })
          } else {
            const entries = this.recordGroup.all(item.key, DERIVATION_VERSION)
              .filter(({ hash }) => log.entries.has(hash))
              .map(({ hash }) => this.derivedEntry(hash))
            if (entries.some(entry => !simpleRecords(entry))
              || (this.hasBacklinks && entries.some(entry => this.hasBacklinkHash.get(this.floor, entry.hash)))) {
              needRebuild = true
              break
            }
            const derivations = new Map(entries.map(entry => [entry.hash, entry]))
            const filtered = entries.map(entry => entry.records.length === 1 && entry.records[0].key === item.key
              ? entry : { ...entry, records: entry.records.filter(itemRecord => itemRecord.key === item.key) })
            prepared.push({ scope: item.scope, rendered: activityView({ ...recipe, entries: filtered }), derivations })
          }
        }
        if (needRebuild) return await this.rebuild(log, recipe, actorOfRecord, ++this.lastVersion)
        const isLast = index >= work.length
        if (isLast && !yielded) {
          let total = this.total
          transaction(this.db, () => {
            const now = Math.floor(performance.now())
            for (const { scope, rendered, derivations } of prepared) {
              total -= Number(this.retire.run(version, now, scope, ...this.cut()).changes)
              for (const entry of rendered) {
                this.write(entry, scope, version, actorOfRecord, derivations)
                total++
              }
            }
            this.saveProjection(version, this.floor, total)
          })
          this.generation = version
          this.total = total
          return true
        }
        transaction(this.db, () => {
          for (const { scope, rendered, derivations } of prepared) {
            retiredScopes.push(scope)
            for (const entry of rendered) {
              this.write(entry, scope, version, actorOfRecord, derivations)
              inserted++
            }
          }
        })
        if (!isLast) {
          yielded = true
          await yieldToIO()
          if (!this.db.isOpen || this.invalidation !== invalidation) return false
        }
      }
      let total = this.total + inserted
      transaction(this.db, () => {
        const now = Math.floor(performance.now())
        for (const scope of retiredScopes) total -= Number(this.retire.run(version, now, scope, ...this.cut()).changes)
        this.saveProjection(version, this.floor, total)
      })
      this.generation = version
      this.total = total
      return true
    } catch (error) {
      restoreDirty()
      throw error
    } finally {
      this.updating = false
      if (this.db.isOpen) this.schedulePrune()
    }
  }

  async rebuild(log, recipe, actorOfRecord, version) {
    const invalidation = this.invalidation
    const hashes = [...log.entries.keys()]
    // Changes arriving during the rebuild stay dirty for the next pass.
    this.valid = false
    this.dirty = new Set()
    const derivations = new Map()
    const recordKeyEntries = []
    const read = hash => {
      const entry = this.derivedEntry(hash)
      derivations.set(hash, entry)
      if (entry.kind === 'records' || entry.kind === 'creation') {
        for (const { key } of entry.records ?? []) recordKeyEntries.push([key, hash])
      }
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
          this.write(entry, rowScopeOf(entry), version, actorOfRecord, derivations)
          total++
          step = steps.next()
        } while (step.value && performance.now() < until)
      })
      await yieldToIO()
      if (!this.db.isOpen || this.invalidation !== invalidation) return false
    }
    transaction(this.db, () => {
      for (const [key, hash] of recordKeyEntries) this.putRecordKey.run(key, DERIVATION_VERSION, hash)
      this.saveProjection(version, version, total)
    })
    this.retiredFloors.push({ floor: version, expires: this.continuationExpires })
    Object.assign(this, { floor: version, generation: version, total, hasBacklinks, valid: true, published: true })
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
    const { lastInsertRowid } = this.insert.run(entry.id, scope, version, sortId(entry.id),
      entry.kind === 'record' ? actorOfRecord(entry) : entry.actorId, entry.kind, entry.shows?.type ?? null,
      entry.kind === 'record' ? 'members' : eventGroup(entry.shows), activityTime(entry.timestamp),
      entry.review ? entry.changes.length : 0, entry.review ? 0 : entry.changes.filter(change => change.state === 'pending' && change.overdue).length, pack(this.rowBody(entry)))
    if (flagged) this.flagRow.run(lastInsertRowid)
    for (const hash of new Set(entry.changes.map(change => change.hash))) {
      const derived = derivations.get(hash)
      for (const { key } of derived?.unusual?.root ?? []) this.rootWriter.run(key, hash, lastInsertRowid)
      const incompleteEffects = flagged && (derived?.oversized || Boolean(derived?.wrote?.unreadable?.length))
      this.writer.run(hash, lastInsertRowid, pack({
        id: entry.id, kind: entry.kind, review: entry.review, flags: entry.flags,
        event: entry.event && { actorId: entry.event.actorId, type: entry.event.type, result: { commentId: entry.event.result?.commentId } },
        changes: entry.changes.map(({ hash, state, actorMismatch, unusual }) => ({ hash, state, actorMismatch, unusual: unusual?.foreign && { foreign: unusual.foreign } })),
        effects: flagged ? derived?.effects : undefined,
        ...(incompleteEffects ? { incompleteEffects: true } : {}),
      }))
    }
    for (const subject of new Set([entry.shows?.taskId, ...(entry.shows?.recordIds ?? [])])) {
      if (subject !== undefined) this.subject.run(subject, lastInsertRowid)
    }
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
    if (alias !== undefined && Object.hasOwn(doc.operations, alias) &&
        operationEvents(doc, null, [alias]).some(event => event.operationId !== alias)) return false
    let unreadable = this.operationUnreadable()
    if (known !== next || !unreadable || scoped !== 'true') {
      const keys = unreadable && scoped === 'true' && previous?.every(head => typeof head === 'string' && /^[a-f0-9]{64}$/.test(head))
        ? changesSince(previous) : null
      unreadable = transaction(this.db, () => {
        if (!keys) this.db.exec('DELETE FROM operation_keys; DELETE FROM operation_unreadable')
        const add = this.db.prepare('INSERT OR IGNORE INTO operation_keys VALUES (?, ?, ?, ?, ?)')
        const clear = this.db.prepare('DELETE FROM operation_keys WHERE key = ?')
        const clearUnreadable = this.db.prepare('DELETE FROM operation_unreadable WHERE key = ?')
        const saveUnreadable = this.db.prepare('INSERT INTO operation_unreadable VALUES (?, ?)')
        let aliasedKey
        for (const key of keys ?? Object.keys(doc.operations)) {
          if (keys) { clear.run(key); clearUnreadable.run(key) }
          if (!Object.hasOwn(doc.operations, key)) continue
          const unreadable = []
          const read = containReads({ ...doc }, unreadable)
          for (const event of operationEvents(read, null, [key])) {
            if (event.operationId !== key) aliasedKey ??= key
            for (const subject of new Set(event.recordIds.length ? event.recordIds : [''])) {
              add.run(key, event.requestId, subject, event.type, event.fingerprint)
            }
          }
          if (unreadable.length) saveUnreadable.run(key, JSON.stringify(unreadable))
        }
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
    for (const { body } of this.db.prepare('SELECT body FROM operation_unreadable ORDER BY key').iterate()) {
      const items = readArray(body)
      if (!items || items.some(item => !item || typeof item.kind !== 'string' || typeof item.reason !== 'string')) return null
      for (const item of items) issues.push(item)
    }
    return issues
  }

  issueKeys() {
    return this.db.prepare("SELECT DISTINCT key FROM operation_keys WHERE type = 'task.link-issue'").all().map(row => row.key)
  }

  taskKeys(taskId) {
    const evidenceKeys = this.db.prepare("SELECT DISTINCT key FROM operation_keys WHERE type = 'task.link-commit' AND subject = ?").all(taskId).map(row => row.key)
    const integrityKeys = this.db.prepare(`SELECT DISTINCT key FROM operation_keys WHERE request IN (
      SELECT request FROM operation_keys WHERE request IN (SELECT request FROM operation_keys WHERE subject = ?)
      GROUP BY request HAVING count(DISTINCT json_array(key, fingerprint)) > 1
    )`).all(taskId).map(row => row.key)
    return { evidenceKeys, integrityKeys }
  }

  operationEntries(operationIds) {
    const query = this.db.prepare(`SELECT body FROM rows WHERE scope = ? AND ${currentRows}`)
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

  counts() {
    if (this.totals?.generation !== this.generation) {
      this.totals = { generation: this.generation, value: this.db.prepare(`SELECT coalesce(sum(review), 0) AS review,
        coalesce(sum(waiting), 0) AS waiting FROM rows WHERE ${currentRows}`).get(...this.cut()) }
    }
    return this.totals.value
  }

  page({ cursor, actor, subject, show, type, omit, order, limit = PAGE_SIZE, continuation = true } = {}) {
    const now = Math.floor(performance.now())
    const query = JSON.stringify([actor ?? null, subject ?? null, show ?? null, type ?? null, omit ?? null, order ?? null, limit])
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
    const rows = this.db.prepare(`SELECT body, sort_ms, id, row_id FROM ${source} ${where}${tail}
      ORDER BY sort_ms DESC, sort_id DESC, row_id DESC LIMIT ?`).all(...args, limit)
    const offset = cut.offset + rows.length
    let next = null
    if (continuation && rows.length && offset < cut.total) {
      this.continuationExpires = Math.max(this.continuationExpires, cut.expires)
      const last = rows.at(-1)
      const after = [last.sort_ms, last.id, last.row_id]
      const payload = Buffer.from(JSON.stringify({ ...cut, offset, after })).toString('base64url')
      next = `${payload}.${this.signCursor(payload)}`
    }
    return { entries: rows.map(row => this.readRow(row)), total: cut.total, cursor: next }
  }

  signCursor(payload) { return createHmac('sha256', this.cursorKey).update(payload).digest('base64url') }

  close() {
    clearTimeout(this.pruneTimer)
    if (this.db.isOpen) this.db.close()
  }
}
