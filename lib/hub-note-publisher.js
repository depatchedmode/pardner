import { compatibleHubNote, hubNoteAddress, HUB_NOTE_LIFETIME_MS, HUB_NOTE_RENEWAL_MS, signHubNote } from './hub-note.js'
import { automaticHost } from './hub-address.js'
import { isMember } from './membership.js'
import { requireValue } from './workspace-schema.js'

/** Only a serving machine that has already made a promise renews it. A member's copy of
 * another machine's promise never starts a timer, and retirement survives every restart. */
export class HubNotePublisher {
  constructor(runtime, origin) {
    this.runtime = runtime
    this.address = hubNoteAddress(origin)
    // A local gateway may serve the project without advertising its LAN address.
    if (this.address) {
      try { automaticHost(this.address) } catch { this.address = null }
    }
    this.key = runtime.machineKey
    this.error = null
  }

  current() {
    return this.runtime.records.hubNotes.get(this.key.machineId)
  }

  prepare({ action, successor = null, url, tailnetId }, now = Date.now()) {
    const { records, hubNotes, hubState, initialized, stopController } = this.runtime
    requireValue(initialized && !stopController.signal.aborted, 'The local service is not ready', 'LOCAL_SERVICE_UNAVAILABLE')
    requireValue(!hubState.waiting, 'Reconcile this restored hub before publishing a note', 'HUB_WAITING')
    requireValue(['publish', 'renew', 'retire'].includes(action), 'Choose publish, renew or retire')
    const membership = records.membership()
    requireValue(isMember(membership, this.key.machineId), 'This machine is no longer a member', 'NOT_MEMBER')
    requireValue(successor === null || (action === 'retire' && isMember(membership, successor)),
      'A suggested successor must be another current member machine')
    hubNotes.reconcile()
    const [prior, other] = this.current()
    if (action !== 'publish') requireValue(prior && (!prior.retired || other), 'Publish a hub offer first', 'NO_HUB_OFFER')
    if (action === 'renew') {
      requireValue(!other, 'Publish a higher note to resolve the conflicting offers', 'HUB_NOTE_CONFLICT')
      requireValue(compatibleHubNote(prior) && prior.address === this.address,
        'The address or protocol changed. Publish a new offer explicitly.', 'HUB_OFFER_CHANGED')
    }
    const retired = action === 'retire'
    const address = retired ? null : url ?? this.address
    if (action === 'renew') tailnetId = prior.tailnetId
    if (address && !retired) automaticHost(address, tailnetId)
    return signHubNote(this.key, { projectId: records.projectId, number: (prior?.number ?? 0) + 1, address, tailnetId,
      startsAt: now, expiresAt: retired ? null : now + HUB_NOTE_LIFETIME_MS, retired, successor, enrollment: true, leases: true })
  }

  /** The signed start survives restarts. A long outage needs one renewal, never a burst of missed ones. */
  dueAt() {
    const { initialized, stopController, hubState, records } = this.runtime
    if (!initialized || stopController.signal.aborted || hubState.waiting || !isMember(records.membership(), this.key.machineId)) return null
    const [note, other] = this.current()
    if (!note || other || note.retired || !compatibleHubNote(note) || note.address !== this.address) return null
    if (this.retry && note.number >= this.retry.number && note.signature !== this.retry.signature) this.retry = null
    return this.retry ? 0 : note.startsAt + HUB_NOTE_RENEWAL_MS
  }

  schedule() {
    clearTimeout(this.timer)
    const due = this.dueAt()
    if (due === null) return
    // Recheck the wall clock after sleep or a clock adjustment. Never spin on a failed disk write.
    const delay = Math.min(3600000, Math.max(this.error ? 60000 : 0, due - Date.now()))
    this.timer = setTimeout(() => {
      void this.renewIfDue().catch(error => { this.error = error.message }).finally(() => this.schedule())
    }, delay).unref()
  }

  async renewIfDue(now = Date.now()) {
    const due = this.dueAt()
    if (due === null || now < due) return
    const note = this.retry ?? this.prepare({ action: 'renew' }, now)
    try {
      return await this.runtime.publishHubNote(note)
    } catch (error) {
      this.retry = note
      throw error
    }
  }

  published() { this.retry = null; this.error = null; this.schedule() }
  close() { clearTimeout(this.timer) }
}
