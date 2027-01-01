import { createHash } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { getChangesMetaSince, getBackend, getHeads } from '@automerge/automerge'
import { KNOWN_HARNESSES } from '../shared/harness.js'
import { actorId as actorFor } from './client-identity.js'
import { ChangeLog, DamagedDerivation, isoOfSeconds } from './change-log.js'
import { activityView } from './activity.js'
import { verifyRecord } from './membership.js'
import { authorOf, provenBy, readChanges } from './signed-board.js'
import { canonical } from './workspace-schema.js'
import { sameHeads } from './heads.js'

const MAX_REFUSED_CHANGES = 10000
/** And for how many machines it checks whether they made two changes in one place. */
const MAX_REFUSED_MACHINES = 10
const MAX_EQUIVOCATIONS = 100

/** The key an equivocation report is kept under: of fixed length, since Automerge allows an actor ID of any length. */
const reportKey = (actor, seq) => `${createHash('sha256').update(String(actor)).digest('hex')}:${seq}`

/** The machines that are or were members, by author. A key certified more than once is one machine, with each person it was certified for. */
export function machineIndex(machines) {
  const keys = new Map()
  for (const machine of machines) {
    const author = authorOf(machine.publicKey)
    const known = keys.get(author) ?? { machineId: machine.id, publicKey: machine.publicKey, personIds: [], agentsOnly: true }
    if (!known.personIds.includes(machine.personId)) known.personIds.push(machine.personId)
    known.agentsOnly &&= machine.agentsOnly === true
    keys.set(author, known)
  }
  return keys
}

/**
 * The Actor IDs a machine of `machineIndex` may act as: its persons, unless it is agents-only, and their agents. An agent
 * counts under a known harness, or once a machine has labelled it with an agent.name record in `agentNames`.
 */
export function machineActors(machine, agentNames) {
  return new Set(machine.personIds.flatMap(personId => [...(machine.agentsOnly ? [] : [actorFor(personId)]),
    ...[...KNOWN_HARNESSES.keys()].map(harness => actorFor(personId, harness)),
    ...agentNames.filter(label => label.id === actorFor(personId, label.harness)).map(label => label.id)]))
}

function opChange(opId) {
  const at = typeof opId === 'string' ? opId.indexOf('@') : -1
  return at > 0 ? { counter: Number(opId.slice(0, at)), actor: opId.slice(at + 1) } : null
}

/**
 * Who made each change of one project's board (docs/PARDNER-TRUST-DESIGN.md, section 3).
 *
 * Automerge holds and syncs only changes signed by their author (lib/signed-board.js), so a change's state follows from
 * its author alone, and is known the moment it arrives:
 *   signed        by a machine that is or was a member;
 *   removed       by a removed machine, unless the change causally precedes its removal;
 *   unattributed  by a key of no member, or made for another project and carried over.
 * Nothing that Automerge accepts is refused or hidden.
 */
export class ChangeAttribution extends EventEmitter {
  /**
   * What each change wrote is derived in the background, in slices: each reads at most `deriveOps` operations, or one
   * larger change alone, and starts no change after `deriveMs` (lib/change-log.js ChangeLog gives the exact bounds). A
   * local change, or a small batch received, is derived at once when every pending change fits in `deriveOps`.
   */
  constructor({ projectId, key, repo, board, store, activityIndex, membership, records, peerMachine = () => null, deriveOps = 2000, deriveMs = 10,
    now = () => Date.now(), logger = console }) {
    super()
    Object.assign(this, { projectId, key, repo, board, store, activityIndex, membership, records, peerMachine, now, logger })
    // What each change wrote (lib/change-log.js): every Activity entry is derived from its own change.
    this.log = new ChangeLog({ board, store: activityIndex, opsPerSlice: deriveOps, msPerSlice: deriveMs,
      onEntry: hash => this.noteEntry(hash), onDamage: error => this.activityFailure(error) })
    this.machineId = key.machineId
    this.metas = new Map()
    this.order = []
    this.byActor = new Map()
    this.indexed = []
    // Changes that do not descend from this project's own creation: a member of two projects can carry one's into the other.
    this.foreign = new Set()
    // Every change by no machine of this project, or from another project, with the machine that delivered it.
    this.unattributed = new Map()
    this.removedFlags = new Map()
    this.removalEpoch = 0
    this.failures = { count: 0, last: null }
    // The last error each task failed with: a task that keeps failing the same way is announced once (fail()).
    this.failing = new Map()
    // Bumped whenever a change's state may have changed; caches and listeners key on it.
    this.version = 0
    this.closed = false
    this.listeners = []
    // Settles the first time begin()'s background work is all done. Work that arrives later does not wait on it.
    this.firstPass = new Promise(resolve => { this.firstPassDone = resolve })
  }

  /**
   * Indexes the board. Deriving entries begins with begin(), once the board is open, so it never lengthens opening it.
   * Every listener and background task runs contained (guard()): replicated data never reaches the runtime as an exception.
   */
  start() {
    this.refreshKeys()
    this.on('error', () => {})
    const listen = (emitter, event, task, listener) => {
      const contained = (...args) => this.guard(task, () => listener(...args))
      emitter.on(event, contained)
      this.listeners.push(() => emitter.off(event, contained))
    }
    listen(this.board, 'heads-changed', 'index', () => this.indexBoard())
    listen(this.repo, 'document-persisted', 'activity-index', () => this.scheduleActivityUpdate())
    listen(this.repo.synchronizer, 'refused', 'equivocation', refusal => this.noteRefused(refusal))
    this.equivocations = new Map(this.store.equivocations(MAX_EQUIVOCATIONS))
    this.indexBoard()
    // Entries derived before a restart; every other change is derived in the background, after the board opens.
    try { this.log.load(this.order.map(hash => ({ hash, ...this.metas.get(hash) }))) } catch (error) { this.fail('derive', error) }
    this.logLoaded = true
    this.guard('activity-index', () => this.activityIndex?.restore(this.activityEvidence()))
    // Who relayed a change is not kept, so rows saved before the restart may still name a relayer.
    for (const hash of this.unattributed.keys()) this.activityIndex?.changed(hash)
    return this
  }

  /** Starts deriving in the background. */
  begin() {
    if (this.closed || this.began) return
    this.began = true
    this.schedule()
  }

  /** Stops updating the Activity index, ahead of shutdown. */
  pause() {
    this.paused = true
    if (this.activityIndex?.updating) this.activityIndex.invalidate()
  }

  close() {
    if (this.closed) return
    this.guard('derive', () => this.log.save())
    if (this.activityIndex && !this.activityStale) {
      this.guard('activity-index', () => this.activityIndex.remember(this.activityEvidence()))
    }
    this.closed = true
    for (const remove of this.listeners.splice(0)) remove()
    clearImmediate(this.workTimer)
    clearTimeout(this.workTimer)
    clearTimeout(this.activityTimer)
  }

  // ---- Contained failures ----

  /**
   * Runs `fn` so that nothing it throws reaches the event loop: replicated data can never end the runtime. A failure
   * is logged and kept in status (summary().failures); the work it interrupted is retried later.
   */
  guard(task, fn) {
    try { return fn() } catch (error) {
      this.fail(task, error)
      return undefined
    }
  }

  fail(task, error) {
    const text = String(error?.message ?? error).slice(0, 300)
    this.failures.count++
    this.failures.last = { task, error: text, at: new Date(this.now()).toISOString() }
    this.failedAt = this.now()
    try { this.logger?.error?.(`Pardner attribution: ${task} failed and was contained: ${text}`) } catch { /* Logging is best effort. */ }
    // A step that keeps failing is retried every second (schedule()): each failure is counted and logged, but only a
    // task's first failure with a given error is announced, so a repeating one never redraws the board every second.
    if (this.failing.get(task) === text) return
    this.failing.set(task, text)
    this.version++
    try { this.emit('update') } catch { /* A listener's failure is not this task's. */ }
  }

  // ---- Machines ----

  refreshKeys() {
    const membership = this.membership()
    this.keys = machineIndex([...membership.machines, ...(membership.formerMachines ?? [])])
    this.agentLabels = [...membership.agentNames, ...(membership.formerAgentNames ?? [])]
    this.removed = new Set(membership.removedMachines)
    this.removalRecords = new Map([...this.removed].sort().map(machineId => [machineId, this.recordsRemoving(machineId)]))
  }

  /** Records changed: a machine may now be known, or removed. */
  onMembership() {
    if (this.closed) return
    this.guard('membership', () => {
      const { keys, agentLabels, removalRecords } = this
      this.refreshKeys()
      const settled = this.guard('activity-index', () => this.settledByRecords({ keys, agentLabels, removalRecords }))
      if (settled) for (const hash of settled) this.activityIndex.changed(hash)
      else this.activityIndex?.invalidate()
      for (const hash of this.unattributed.keys()) if (this.signerOf(hash)) this.unattributed.delete(hash)
      this.removalEpoch++
      this.version++
      this.schedule()
    })
  }


  /**
   * The changes whose Activity rows new records can alter, or null when only rendering every row again is sure to be
   * right. Without a removal, records only ever add keys and Actors. A change shown as signed by a machine certified
   * for its Actor then keeps that verdict, so what can alter is:
   *   - an operation flagged because its machine was not certified for its Actor, once that Actor is certified;
   *   - a change by an unknown machine, once its key is known;
   *   - a record signed by a machine that was not known;
   *   - an invalid record, once this peer stores it.
   * Reading them holds up everything else, so past the rows a catch-up may replace it is left to a rebuild.
   */
  settledByRecords({ keys, agentLabels, removalRecords }) {
    const index = this.activityIndex
    if (!index?.valid || index.updating || canonical([...removalRecords]) !== canonical([...this.removalRecords])) return null
    for (const [author, known] of keys) if (canonical(known) !== canonical(this.keys.get(author) ?? null)) return null
    const labelled = new Set(agentLabels.map(label => label.id)), labels = new Set(this.agentLabels.map(label => label.id))
    const added = new Map([...this.keys].filter(([author]) => !keys.has(author)))
    if (!labelled.isSubsetOf(labels)) return null
    const actors = new Set([...labels.difference(labelled), ...added.values().flatMap(machine => machineActors(machine, this.agentLabels))])
    const limit = index.maxReplaced
    const settled = new Set(index.flaggedOperationsOf([...actors], limit + 1))
    const unnamed = settled.size > limit ? null : index.unnamedRecords(limit)
    if (!unnamed) return null
    if (added.size) for (const hash of this.unattributed.keys()) if (added.has(this.metas.get(hash).author)) settled.add(hash)
    const machines = new Set(added.values().map(machine => machine.machineId)), stored = new Map(this.records().map(record => [record.recordId, record]))
    for (const { record, flags, changes } of unnamed) {
      // Until its signer becomes known, only being stored can make an invalid record valid. Any member can write many such
      // records, so their signatures are not checked again here.
      const held = flags.invalidRecord && stored.get(record.recordId)
      if (machines.has(record.signer) || (held && canonical(held) === canonical(record))) for (const { hash } of changes) settled.add(hash)
    }
    return settled
  }

  /**
   * A change has its entry: its Activity row is rendered. The writes of a removal's own records decide which changes
   * of the removed machine came after it (removalWrites()), so one of those can alter any row.
   */
  noteEntry(hash) {
    this.activityIndex?.changed(hash)
    const written = this.log.recordIds.get(hash)
    if (written && this.removalRecords.values().some(ids => ids.some(id => written.includes(id)))) this.activityIndex?.invalidate()
  }
  // ---- Indexing ----

  /** Indexes changes the board gained, synchronously. */
  indexBoard() {
    if (this.closed) return
    const doc = this.board.doc()
    const metas = getChangesMetaSince(doc, this.indexed)
    if (!metas.length) return
    this.indexed = getHeads(doc)
    const deliverer = this.repo.synchronizer.delivering, fresh = []
    for (const meta of metas) {
      const { hash, actor, author, seq, startOp, maxOp, time, deps } = meta
      if (this.metas.has(hash)) continue
      fresh.push(meta)
      const entry = { actor, author, seq, startOp, maxOp, time }
      this.metas.set(hash, entry)
      this.order.push(hash)
      const list = this.byActor.get(actor) ?? []
      list.push({ ...entry, hash })
      if (list.length > 1 && list.at(-2).startOp > startOp) list.sort((a, b) => a.startOp - b.startOp)
      this.byActor.set(actor, list)
      // Changes come after the ones they depend on, so those are judged already.
      const native = deps.length ? deps.some(dep => !this.foreign.has(dep))
        : getBackend(doc).getAll('_root', 'workspaceId', [hash]).some(([, value]) => value === this.projectId)
      if (!native) this.foreign.add(hash)
      if (!this.signerOf(hash)) this.unattributed.set(hash, deliverer ? this.peerMachine(deliverer) : null)
    }
    // A change's own entry is derived at once, so a local change, or a small batch received, is shown as it arrives; a
    // large batch, such as a first sync, is left to the background slices.
    if (this.logLoaded && fresh.length) {
      this.log.note(fresh)
      if (this.began && this.log.pendingOps <= this.log.opsPerSlice) this.guard('derive', () => this.log.slice({ ms: Infinity }))
    }
    this.version++
    this.schedule()
  }

  schedule() {
    if (this.closed || !this.began) return
    if (!this.log.complete || this.log.unsaved.length) {
      // After a failure the next slice waits a second, so a failure that repeats never spins.
      const backoff = this.failedAt !== undefined && this.now() - this.failedAt < 1000
      if (!this.workTimer) {
        const run = () => { this.workTimer = null; this.guard('derive', () => this.work()); this.guard('derive', () => this.schedule()) }
        this.workTimer = backoff ? setTimeout(run, 1000) : setImmediate(run)
      }
    } else this.firstPassDone()
    this.scheduleActivityUpdate()
  }

  /** One slice of deriving. Announced once all is derived, and at most once a second before that. */
  work() {
    if (this.closed) return
    const derived = this.guard('derive', () => this.log.slice())
    this.guard('derive-save', () => this.log.save())
    if (derived && (this.log.complete || this.now() - (this.announcedAt ?? 0) >= 1000)) {
      this.announcedAt = this.now()
      this.emit('update')
    }
  }

  // ---- Removed machines ----

  /**
   * The board changes that wrote, into the board, a record that removes `machineId`: a machine.remove of it, a
   * member.remove of its person, or, for a key certified for two people, any of its certifications. A signed change
   * by that machine that is not an ancestor of one of them was made after its removal reached the board.
   */
  removalWrites(machineId) {
    return [...new Set(this.recordsRemoving(machineId).flatMap(id => this.recordWriters().get(id) ?? []))].sort()
  }

  /** The IDs of the records that remove `machineId`. */
  recordsRemoving(machineId) {
    const membership = this.membership()
    const former = (membership.formerMachines ?? []).filter(machine => machine.id === machineId)
    const people = new Set(former.map(machine => machine.personId))
    const ids = (membership.removals ?? []).filter(entry => (entry.kind === 'machine.remove' && entry.subject === machineId)
      || (entry.kind === 'member.remove' && people.has(entry.subject))).map(entry => entry.recordId)
    if (former.some(machine => machine.certifiedTwice)) {
      for (const record of this.records()) {
        if ((record.kind === 'machine.add' && record.subject === machineId) || (['member.add', 'project.genesis'].includes(record.kind) && record.machineId === machineId)) ids.push(record.recordId)
      }
    }
    return ids
  }

  recordWriters() { return this.log.recordWriters }

  /** The signed changes by removed `machineId` made after its removal reached the board, kept until records or their writes change. */
  removedAfter(machineId) {
    let flags = this.removedFlags.get(machineId)
    // The changes that wrote a removal are known from their derived entries, so a change derived since counts too.
    if (flags?.epoch !== this.removalEpoch || flags.derived !== this.log.version) {
      const writes = this.removalWrites(machineId)
      if (!flags || canonical(flags.writes) !== canonical(writes)) {
        const doc = this.board.doc()
        const after = writes.length ? getChangesMetaSince(doc, writes) : this.order.map(hash => ({ hash, ...this.metas.get(hash) }))
        flags = { writes, after: new Set(after.filter(meta => this.signerOf(meta.hash) === machineId).map(meta => meta.hash)), seen: this.order.length }
      }
      flags.epoch = this.removalEpoch
      flags.derived = this.log.version
      this.removedFlags.set(machineId, flags)
    }
    // Changes indexed since can never be ancestors of writes already in the board.
    for (; flags.seen < this.order.length; flags.seen++) {
      const hash = this.order[flags.seen]
      if (this.signerOf(hash) === machineId) flags.after.add(hash)
    }
    return flags.after
  }

  /** The machine that made change `hash` for this project, or null. */
  signerOf(hash) { return this.foreign.has(hash) ? null : this.keys.get(this.metas.get(hash)?.author)?.machineId ?? null }

  /** The change whose operation range holds operation `opId`, or null. */
  changeOfOp(opId) {
    const op = opChange(opId)
    const list = op && this.byActor.get(op.actor)
    if (!list) return null
    let low = 0, high = list.length - 1
    while (low <= high) {
      const middle = (low + high) >> 1, meta = list[middle]
      if (op.counter < meta.startOp) high = middle - 1
      else if (op.counter > meta.maxOp) low = middle + 1
      else return meta.hash
    }
    return null
  }

  // ---- What a change's state is ----
  stateOf(hash) {
    const machineId = this.signerOf(hash)
    if (!machineId) return { state: 'unattributed', reason: this.foreign.has(hash) ? 'other-project' : 'unknown-signer', relayedBy: this.unattributed.get(hash) ?? null }
    return { state: this.removed.has(machineId) && this.removedAfter(machineId).has(hash) ? 'removed' : 'signed', machineId }
  }

  /** The Actor IDs a machine may act as; see machineActors. */
  actorsOf(machineId) {
    if (this.actorSets?.keys !== this.keys) this.actorSets = { keys: this.keys, sets: new Map() }
    if (!this.actorSets.sets.has(machineId)) {
      const machine = [...this.keys.values()].find(entry => entry.machineId === machineId)
      this.actorSets.sets.set(machineId, machine ? machineActors(machine, this.agentLabels) : new Set())
    }
    return this.actorSets.sets.get(machineId)
  }

  // ---- What Activity shows ----

  get activityStale() {
    const index = this.activityIndex
    return index && (!index.valid || index.updating || index.dirty.size > 0 || !this.log.complete)
  }

  scheduleActivityUpdate() {
    if (this.closed || this.paused || !this.began || this.activityUpdatePending ||
        !this.log.complete || this.log.unsaved.length || !this.activityStale) return
    this.activityUpdatePending = true
    const backoff = Math.max(0, (this.activityRetryAt ?? 0) - this.now())
    // Read the queue on the next turn, after the current edit has enqueued its flush.
    this.activityTimer = setTimeout(async () => {
      const barrier = this.repo.persistenceQueue
      await barrier
      // The save's receipt resumes before this synchronous CPU work.
      await new Promise(resolve => setImmediate(resolve))
      if (this.closed || this.paused || !this.log.complete || this.log.unsaved.length || !this.activityStale) {
        this.activityUpdatePending = false
        return
      }
      if (!sameHeads(this.repo.persistedHeads.get(this.board.documentId), getHeads(this.board.doc()))) {
        this.activityUpdatePending = false
        if (barrier !== this.repo.persistenceQueue) this.scheduleActivityUpdate()
        return
      }
      const before = this.activityIndex.generation
      try {
        const index = await this.refreshActivity()
        if (this.closed || this.paused) return
        if (!this.activityStale) this.guard('activity-checkpoint', () => index.remember(this.activityEvidence()))
        if (index.generation !== before || !this.activityStale) {
          this.activityRetryDelay = 0
          this.activityRetryAt = 0
        }
        if (index.generation !== before) this.guard('activity-notify', () => this.emit('activity'))
      } catch (error) {
        if (!this.closed && !this.paused) this.activityFailure(error, { discard: false })
      } finally {
        this.activityUpdatePending = false
        this.scheduleActivityUpdate()
      }
    }, backoff)
    this.activityTimer.unref()
  }

  activityFailure(error, { discard = true } = {}) {
    if (discard) this.activityIndex?.discardPublished()
    if (error instanceof DamagedDerivation) {
      const meta = this.metas.get(error.hash)
      if (meta) this.log.rederive({ ...meta, hash: error.hash })
    }
    this.activityRetryDelay = Math.min(30_000, (this.activityRetryDelay || 500) * 2)
    this.activityRetryAt = this.now() + this.activityRetryDelay
    this.fail('activity-index', error)
    this.schedule()
  }

  activityRecipe(records = this.records()) {
    return { stateOf: hash => this.stateOf(hash), actorsOf: machineId => this.actorsOf(machineId),
      recordValid: record => this.recordValid(record, records), changeOfObject: objId => this.changeOfOp(objId) }
  }

  activityEvidence() {
    if (!this.log.complete) return null
    return canonical([this.projectId, this.machineId, getHeads(this.board.doc()).sort(), this.records().map(record => record.recordId).sort()])
  }

  async refreshActivity() {
    const index = this.activityIndex
    const machines = this.membership()
    const people = new Map([...(machines.formerMachines ?? []), ...machines.machines].map(machine => [machine.id, machine.personId]))
    const actorOfRecord = entry => {
      const person = people.get(entry.record?.signer)
      return person ? actorFor(person) : null
    }
    await index.update(this.log, this.activityRecipe(), actorOfRecord)
    return index
  }

  /**
   * Activity: every derived entry with the verdict for its own change (lib/activity.js). A pure function of the
   * board's changes and the verified records, recomputed only when one of them changes. A change not
   * derived yet is not shown.
   */
  activity() {
    const records = this.records()
    const key = `${this.version}:${this.removalEpoch}:${this.log.version}:${records.length}`
    if (this.activityMemo?.key === key) return this.activityMemo.value
    const value = activityView({ entries: this.log.entries.values(), ...this.activityRecipe(records) })
    this.activityMemo = { key, value }
    return value
  }

  /**
   * Whether a membership record, as a change wrote it, is a valid record of this project: the one this peer stored
   * under its ID, or one whose own signature verifies under its signer's key (or, for the genesis, its own).
   */
  recordValid(record, records = this.records()) {
    if (this.storedRecords?.records !== records) this.storedRecords = { records, byId: new Map(records.map(stored => [stored.recordId, canonical(stored)])), checked: new Map() }
    const text = canonical(record)
    if (this.storedRecords.byId.get(record?.recordId) === text) return true
    if (!this.storedRecords.checked.has(text)) {
      const signer = [...this.keys.values()].find(entry => entry.machineId === record?.signer)
      this.storedRecords.checked.set(text, verifyRecord(record, this.projectId, signer?.machineId).valid)
    }
    return this.storedRecords.checked.get(text)
  }

  /**
   * The changes that need a person's review, one item per change, each with the entry it belongs to: unattributed,
   * by a removed machine, or in an entry with a flag (lib/activity.js). `entries` may leave out entries that list none.
   */
  review(entries = this.activity()) {
    const items = []
    for (const entry of entries) {
      if (!entry.review) continue
      for (const { hash, timestamp, ...change } of entry.changes) {
        // A change's time that a date cannot show is unknown here, never a failure of the whole review.
        items.push({ change: hash, entry: entry.id, kind: entry.kind, ...change, flags: entry.flags, at: isoOfSeconds(this.metas.get(hash)?.time) })
      }
    }
    return items.sort((a, b) => String(b.at).localeCompare(String(a.at)) || a.change.localeCompare(b.change))
  }
  /** Counts of each state, without visiting every change, so the board's status stays cheap however long its history is. */
  summary() {
    const key = `${this.version}:${this.removalEpoch}:${this.failures.count}:${this.log.version}`
    if (this.summaryCache?.key === key) return this.summaryCache.value
    const changes = this.metas.size, unattributed = this.unattributed.size
    const removed = [...this.removed].reduce((sum, machineId) => sum + this.removedAfter(machineId).size, 0)
    const value = { changes, signed: changes - removed - unattributed, removed, unattributed, equivocations: [...this.equivocations.values()],
      failures: { count: this.failures.count, last: this.failures.last } }
    this.summaryCache = { key, value }
    return value
  }

  // ---- Equivocation ----

  /**
   * Automerge refuses changes that carry a second change at an actor and sequence number this board already holds
   * ("duplicate seq"), with everything sent beside it. When both are signed by the actor's machine, the machine itself
   * made them: that is proof of equivocation, and is reported. Any other refusal is logged.
   */
  noteRefused({ peerId, changes, error }) {
    let found = false
    const refused = readChanges(changes, MAX_REFUSED_CHANGES)
    // An actor's changes are held in order, from sequence number 1, and have one author.
    const heldAt = ({ actor, seq }) => this.byActor.get(actor)?.[seq - 1], machineOf = ({ actor }) => this.keys.get(this.byActor.get(actor)?.[0].author)
    const conflicts = refused.filter(change => machineOf(change) && ![undefined, change.hash].includes(heldAt(change)?.hash))
    for (const machine of [...new Set(conflicts.map(machineOf))].slice(0, MAX_REFUSED_MACHINES)) {
      const made = change => machineOf(change) === machine, asked = conflicts.filter(made), proven = provenBy(machine.publicKey, refused, made, asked)
      for (const change of asked) {
        if (!proven.has(change.hash)) continue
        found = true
        const { actor, seq, hash } = change, key = reportKey(actor, seq)
        // Kept to a bounded number: each report names a machine to remove, and a few already say what to do.
        if (this.equivocations.has(key) || this.equivocations.size >= MAX_EQUIVOCATIONS) continue
        const report = { actor, seq, machineId: machine.machineId, hashes: [heldAt(change).hash, hash], relayedBy: this.peerMachine(peerId), detectedAt: new Date(this.now()).toISOString() }
        this.equivocations.set(key, report)
        this.guard('equivocation', () => this.store.addEquivocation(key, report))
        this.version++
        this.emit('update')
      }
    }
    if (!found) this.fail('sync', error)
  }
}
