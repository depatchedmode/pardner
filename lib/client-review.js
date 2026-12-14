import { machineIdShortForm } from '../shared/identity.js'

// `pardner client review`: the changes of a project that need a person's review (#197), as plain text. Each change is
// listed with the Activity entry derived from it (lib/activity.js) and that change's own signer: unattributed, by a
// removed machine, or in an entry with a flag. Each is applied and on the board; this lists them with what they did
// and who relayed them; changes that have waited long for a signature follow, as pending, unflagged. Only the signer
// is verified: what an entry says is its author's description, compared with what its change wrote on a best-effort
// basis. Names and titles are as they are now.

const REASONS = {
  missing: 'no signature arrived',
  invalid: 'its signature doesn’t check out',
  'unknown-signer': 'its signer isn’t a machine of this project',
  'not-machine': 'it wasn’t made by a Pardner machine',
}

const FLAGS = {
  keyMismatch: 'written under a key other than its own operation ID',
  idMismatch: 'its operation ID doesn’t match its content',
  sameKey: 'another change also wrote this entry’s key',
  alsoWrote: 'it also changed content outside its own entry',
  invalidRecord: 'its record’s own signature doesn’t check out',
  alsoCreated: 'another change also claims to create this board',
  mismatch: 'this description does not match what the change wrote',
  badTime: 'its change’s time can’t be shown',
}

const own = (map, key) => (map && typeof map === 'object' && typeof key === 'string' && Object.hasOwn(map, key) ? map[key] : null)
/** Signed content as words: text as written, anything else as JSON. */
const words = value => (typeof value === 'string' ? value : JSON.stringify(value) ?? String(value))

function machineLabel(attribution, machineId) {
  if (typeof machineId !== 'string' || !machineId) return 'an unknown machine'
  const machine = own(attribution.machines, machineId)
  const short = machineIdShortForm(machineId)
  if (!machine) return `a machine outside this project [${short}]`
  const name = machine.thisMachine ? 'this computer' : machine.name ?? 'unnamed machine'
  return `${machine.personName ? `${machine.personName} · ` : ''}${name} [${short}]`
}

function stateLine(attribution, item) {
  if (item.state === 'removed') return `Made by a removed machine: ${machineLabel(attribution, item.machineId)}`
  // A change no machine is known to have delivered (found in storage after a restart) names no relayer.
  if (item.state === 'unattributed') return `Unattributed: ${own(REASONS, item.reason) ?? 'no valid signature'} · ${item.relayedBy ? `relayed by ${machineLabel(attribution, item.relayedBy)}` : 'relayer unknown'}`
    + (item.ownActor ? ' · it carries this computer’s actor but has no signature here' : '')
  if (item.state === 'pending') return `Signature pending${item.waitingFor ? ` · waiting for ${machineLabel(attribution, item.waitingFor)}` : ''}`
  return `Signed by ${machineLabel(attribution, item.machineId)}`
}

function flagText(item) {
  const parts = []
  if (item.actorMismatch) parts.push('as an Actor this machine isn’t allowed to act as')
  for (const [flag, text] of Object.entries(FLAGS)) if (item.flags?.[flag]) parts.push(text)
  return parts.map(part => ` · ${part}`).join('')
}

/** What a change wrote that is neither one Activity entry nor a record, in a few words. */
function unrecognisedLine(entry) {
  if (entry.oversized) return `a change too large to read (${entry.ops} operations)`
  if (entry.wrote?.empty) return 'a change that wrote nothing'
  const parts = []
  const events = entry.wrote?.events?.length ?? 0, records = entry.wrote?.records?.length ?? 0
  if (events) parts.push(`${events === 1 ? 'an Activity entry that isn’t well formed' : `${events} Activity entries in one change`}`)
  if (records) parts.push(`${records} membership record${records === 1 ? '' : 's'} beside it`)
  const unusual = entry.changes?.[0]?.unusual ?? {}
  if (entry.altered?.length) parts.push(`altered the Activity entry of ${entry.altered.length === 1 ? `change ${entry.altered[0].slice(0, 12)}` : `${entry.altered.length} other changes`}`)
  if (entry.alteredContent?.length) parts.push(`changed content written by ${entry.alteredContent.length === 1 ? `change ${entry.alteredContent[0].slice(0, 12)}` : `${entry.alteredContent.length} other changes`}`)
  for (const { map, key } of unusual.deleted ?? []) parts.push(`deleted ${map} ${key}`)
  for (const { key } of unusual.root ?? []) parts.push(`wrote the board’s top-level ${key}`)
  for (const { map } of unusual.unknownMaps ?? []) parts.push(`wrote into an unknown map ${map}`)
  if (!parts.length) parts.push('a change that left no Activity entry')
  return parts.join('; ')
}

function entryLine(doc, entry) {
  if (!entry) return 'an entry not derived yet'
  try {
    if (entry.kind === 'operation') {
      // The entry's one reading (lib/activity.js showsOf), as every other surface reads it.
      const shows = entry.shows ?? {}
      const actor = own(doc.actors, shows.actorId)?.displayName ?? shows.actorId
      // A task's title as created is what its change wrote; any other title is the task's title now.
      const created = Array.isArray(shows.changes) ? shows.changes.find(change => change?.field === 'title')?.new : undefined
      const task = shows.type === 'task.create' ? created : own(doc.tasks, shows.taskId)?.title ?? null
      const comment = typeof shows.comment?.text === 'string' ? ` — “${words(shows.comment.text).slice(0, 140)}”` : ''
      return `${words(actor)}: ${shows.type}${task ? ` “${words(task)}”` : ''}${comment} at ${shows.timestamp}`
    }
    // The record's own time is not signed: the time shown is when a machine wrote it to the board.
    if (entry.kind === 'record') return `Membership record ${words(entry.record.kind)} of ${words(entry.record.subject)}, ${entry.flags?.invalidRecord ? 'not signed by the machine it names:' : 'signed by'} ${machineLabel(doc.attribution, entry.record.signer)}`
    return `Unrecognised: ${unrecognisedLine(entry)}`
  } catch { return 'an entry whose content can’t be printed' }
}

/** The review as data (`changes`, `waiting`, `equivocations`) and as a listing for people. */
export function reviewView(doc, projectName) {
  const attribution = doc.attribution
  if (!attribution) return { changes: [], waiting: [], equivocations: [], listing: `${projectName}: this service checks no signatures.\n` }
  const entries = new Map((doc.activity ?? []).map(entry => [entry.id, entry]))
  // Each listed change with its entry's flags and review state, and its signer as data (the shape activity prints).
  const listed = review => item => {
    const entry = entries.get(item.entry)
    const { change, entry: entryId, kind, flags, at, ...verdict } = item
    return { ...item, review, signers: [{ hash: change, ...verdict, line: stateLine(attribution, item) }], operations: entry?.kind === 'operation' ? [entry.key] : [] }
  }
  const changes = (attribution.review ?? []).map(listed(true))
  const waiting = (attribution.waiting ?? []).map(listed(false))
  const equivocations = attribution.summary?.equivocations ?? []
  const { checking = 0, pending = 0 } = attribution.summary ?? {}
  const lines = [`${projectName}: ${changes.length === 1 ? '1 change needs' : `${changes.length} changes need`} review`
    + (equivocations.length ? `, ${equivocations.length === 1 ? '1 equivocation' : `${equivocations.length} equivocations`}` : '')]
  if (pending) lines.push(`${pending === 1 ? '1 change is' : `${pending} changes are`} waiting for a signature${checking ? `; ${checking} not checked yet` : ''}.`)
  if (changes.length) lines.push('Only each signer line is verified. What an entry says is its author’s description, checked against what its change wrote where Pardner can. Names and titles are as they are now.')
  const printChange = item => {
    lines.push('', stateLine(attribution, item) + flagText(item))
    lines.push(`  ${entryLine(doc, entries.get(item.entry))}`)
    for (const difference of Array.isArray(item.mismatch) ? item.mismatch : []) if (typeof difference?.text === 'string') lines.push(`  ${difference.text}`)
    lines.push(`  Change ${item.change}${item.at ? ` · ${item.kind === 'record' ? 'written to the board' : 'made'} ${item.at}` : ' · time unknown'}`)
  }
  for (const item of changes) printChange(item)
  if (waiting.length) {
    lines.push('', `${waiting.length === 1 ? '1 change has' : `${waiting.length} changes have`} waited a while for a signature, which may only mean the machine that sent ${waiting.length === 1 ? 'it' : 'them'} is offline:`)
    for (const item of waiting) printChange(item)
  }
  for (const report of equivocations) {
    lines.push('', report.proven
      ? `Equivocation: ${machineLabel(attribution, report.machineId)} signed two different changes with sequence number ${report.seq}.`
      : `Conflicting change: a change claiming to be from ${machineLabel(attribution, report.machineId)} conflicts with one already here; ${report.checking ? 'their signatures are still being checked' : `${report.signed?.some(Boolean) ? 'only one of them is' : 'neither is'} signed`}.`)
    lines.push(`  Board changes from ${machineLabel(attribution, report.relayedBy)} carrying it are refused by Automerge until that machine is removed and its copy rebuilt.`)
    lines.push(`  Changes ${report.hashes.join(' and ')}`)
  }
  // Said only when it is so: no change is still waiting for a signature or being checked.
  if (!changes.length && !equivocations.length) {
    lines.push('', pending ? `Nothing needs review so far, but ${pending === 1 ? '1 change isn’t' : `${pending} changes aren’t`} confirmed yet.`
      : 'Every change here is signed by a member machine.')
  }
  return { changes, waiting, equivocations, listing: `${lines.join('\n')}\n` }
}
