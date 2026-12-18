import { HUB_NOTE_MAX_BYTES, verifyHubNote } from './hub-note.js'
import { isMember } from './membership.js'
import { transaction } from './sqlite-transaction.js'
import { canonical, requireValue } from './workspace-schema.js'

// Two different statements at the same number suffice to prove a conflict. Keep the same pair
// regardless of arrival order, even if a signer issues more than two statements at that number.
function encode(notes) {
  return '[' + [...new Set(notes.map(canonical))].sort().slice(0, 2).join(',') + ']'
}

function validRow({ signer, notes }, projectId) {
  if (typeof notes !== 'string' || notes.length > 2 * HUB_NOTE_MAX_BYTES + 3) return false
  let saved
  try { saved = JSON.parse(notes) } catch { return false }
  return Array.isArray(saved) && saved.length >= 1 && saved.length <= 2
    && saved.every(note => verifyHubNote(note, projectId).valid && note.signer === signer && note.number === saved[0].number)
    && encode(saved) === notes
}

/**
 * One row per signer in this project's records.sqlite. Renewals never enter the membership proof.
 * Keep the highest number across expiry, retirement and removal. A caller considering a route must
 * check current membership and the lifetime of its promise separately.
 */
export class HubNoteStore {
  constructor(database, projectId, membership) {
    Object.assign(this, { database, projectId, membership })
    database.exec('CREATE TABLE IF NOT EXISTS hub_notes (signer TEXT PRIMARY KEY, notes TEXT NOT NULL) WITHOUT ROWID')
    for (const row of database.prepare('SELECT signer, notes FROM hub_notes').iterate()) {
      requireValue(validRow(row, projectId), 'Invalid saved hub notes. Preserve this directory and restore a complete backup.', 'WORKSPACE_MISMATCH')
    }
    this.read = database.prepare('SELECT notes FROM hub_notes WHERE signer = ?')
    this.write = database.prepare('INSERT INTO hub_notes (signer, notes) VALUES (?, ?) ON CONFLICT(signer) DO UPDATE SET notes = excluded.notes')
  }

  signers() { return this.database.prepare('SELECT signer FROM hub_notes ORDER BY signer').all().map(row => row.signer) }
  get(signer) { return JSON.parse(this.read.get(signer)?.notes ?? '[]') }

  admit(note) {
    const result = verifyHubNote(note, this.projectId)
    if (!result.valid) return { changed: false, reason: result.reason }
    const { signer, number } = note
    if (!isMember(this.membership(), signer)) return { changed: false, reason: 'The hub note signer is not a current project member' }
    return transaction(this.database, () => {
      const current = this.read.get(signer)?.notes
      const saved = current ? JSON.parse(current) : []
      const highest = saved[0]?.number ?? 0
      if (number < highest) return { changed: false }
      const next = encode(number === highest ? [...saved, note] : [note])
      if (next === current) return { changed: false }
      this.write.run(signer, next)
      return { changed: true }
    })
  }
}
