import { getBackend } from '@automerge/automerge'
import { isMachineId } from '../shared/identity.js'
import { HUB_NOTE_KEY } from './change-log.js'
import { compatibleHubNote, HUB_NOTE_MAX_BYTES } from './hub-note.js'
import { canonical, requireValue } from './workspace-schema.js'

// One binary slot per machine at the top of the board. A slot can contain both sides of an equivocation. The signed
// envelopes are independent of the machine that relays them.
const PREFIX = HUB_NOTE_KEY
const MAX_SLOT_BYTES = 2 * HUB_NOTE_MAX_BYTES + 3

function readSlot(type, bytes) {
  if (type !== 'bytes' || bytes.length > MAX_SLOT_BYTES) return null
  try {
    const entries = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes))
    if (Array.isArray(entries) && (entries.length === 1 || entries.length === 2)) return entries
  } catch { /* Report a malformed slot without retaining its contents. */ }
  return null
}

function stateOf(notes, machine, now) {
  if (!machine) return 'removed'
  if (notes.length > 1) return 'conflict'
  const [note] = notes
  if (note.retired) return 'retired'
  if (!compatibleHubNote(note)) return 'incompatible'
  if (now < note.startsAt) return 'scheduled'
  if (now >= note.expiresAt) return 'expired'
  return 'active'
}

export class HubNoteReplica {
  constructor(records) {
    this.records = records
    this.store = records.hubNotes
    this.refused = new Map()
  }

  attach(board) {
    this.board = board
    this.reconcile()
  }

  /** Read all concurrent Automerge values. A relay cannot roll back a saved number by deleting or
   * overwriting the slot. A note received ahead of its certification stays available for the next pass. */
  reconcile() {
    const backend = getBackend(this.board.doc())
    const slots = new Set(this.store.signers().map(id => PREFIX + id))
    for (const key of backend.keys('_root')) if (key.startsWith(PREFIX)) slots.add(key)
    const repairs = []
    for (const slot of slots) {
      const signer = slot.slice(PREFIX.length)
      const refuse = reason => {
        const id = isMachineId(signer) ? signer : null
        this.refused.set(id, { machineId: id, reason })
        if (this.refused.size > 100) this.refused.delete(this.refused.keys().next().value)
      }
      if (!isMachineId(signer)) { refuse('Invalid hub note slot'); continue }
      const values = backend.getAll('_root', slot)
      for (const [type, bytes] of values) {
        const notes = readSlot(type, bytes)
        if (!notes) { refuse('Malformed or oversized hub note slot'); continue }
        for (const note of notes) {
          if (note?.signer !== signer) { refuse('Hub note is in another machine’s slot'); continue }
          const { changed, reason } = this.store.admit(note)
          if (reason) refuse(reason)
          else if (changed) this.refused.delete(signer)
        }
      }
      const kept = this.store.get(signer)
      if (!kept.length) continue
      const encoded = Buffer.from(canonical(kept))
      // Identical concurrent repairs need no further write, even if Automerge kept both.
      if (!values.length || values.some(([type, value]) => type !== 'bytes' || !encoded.equals(value))) {
        repairs.push([slot, new Uint8Array(encoded)])
      }
    }
    if (repairs.length) this.board.change(doc => {
      for (const [slot, bytes] of repairs) doc[slot] = bytes
    })
  }

  touched(patches = []) { return patches.some(({ path }) => typeof path[0] === 'string' && path[0].startsWith(PREFIX)) }

  /** Names and membership come from the local record store, never from the offer. */
  view(now = Date.now()) {
    const membership = this.records.membership()
    const machines = new Map(membership.machines.map(machine => [machine.id, machine]))
    const people = new Map(membership.people.map(person => [person.id, person]))
    const hubs = this.store.signers().map(machineId => {
      const notes = this.store.get(machineId)
      const machine = machines.get(machineId), person = people.get(machine?.personId)
      return { machineId, number: notes[0].number, state: stateOf(notes, machine, now), notes,
        person: person ? { id: person.id, name: person.displayName } : null }
    })
    return { hubs, refused: [...this.refused.values()] }
  }

  /** This check runs before a dial as well as when new records arrive on an open connection. */
  checkRoute(machineId) {
    const notes = this.store.get(machineId)
    if (!notes.length) return
    const state = stateOf(notes, this.records.membership().machines.some(machine => machine.id === machineId), Date.now())
    requireValue(state !== 'conflict', 'The hub signed conflicting notes with the same number', 'HUB_NOTE_CONFLICT')
    requireValue(state !== 'incompatible', 'The hub advertises incompatible protocol versions', 'HUB_INCOMPATIBLE')
    requireValue(state !== 'retired', 'The hub retired its offer for this project', 'HUB_RETIRED')
    requireValue(state !== 'removed', 'The hub machine was removed from this project', 'RESPONDER_NOT_MEMBER')
  }
}
