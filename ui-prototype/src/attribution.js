import { harnessProduct, isHarnessId } from '../../shared/harness.js'
import { isMachineId, isPersonId, machineIdShortForm } from '../../shared/identity.js'

// Who made each change, as this computer's Pardner checked it (lib/activity.js on the service). Every Activity entry
// is derived from one change, and its signer line is that change's own verdict: it means "this machine signed
// exactly this content", and it is the only part of an entry that is verified. What the entry says the change did
// is its author's description, compared with what the change wrote on a best-effort basis: a flag says only that the
// two differ. A change without a valid signature is shown, never hidden. Plain words first: people and machine
// names, never a raw hash as the main label. Names of people and machines are as they are now.

const own = (map, key) => (map && typeof key === 'string' && Object.hasOwn(map, key) ? map[key] : null)

const REASONS = Object.assign(Object.create(null), {
  missing: 'no signature arrived',
  invalid: 'its signature doesn’t check out',
  'unknown-signer': 'its signer isn’t a machine of this project',
  'not-machine': 'it wasn’t made by a Pardner machine',
  'ambiguous-signer': 'its actor names more than one machine',
  checking: 'still being checked',
})

const FLAGS = {
  keyMismatch: 'written under a key other than its own operation ID',
  idMismatch: 'its operation ID doesn’t match its content',
  sameKey: 'another change also wrote this entry',
  alsoWrote: 'the change also altered content outside this entry',
  invalidRecord: 'its record signature doesn’t check out',
  alsoCreated: 'another change also claims to create this board',
  mismatch: 'this description does not match what the change wrote',
  badTime: 'its change’s time can’t be shown',
}

/** A machine as people know it: its person and its name, with a short ID only when it has no name. */
export function machineLabel(attribution, machineId) {
  if (typeof machineId !== 'string' || !machineId) return 'an unknown machine'
  const machine = own(attribution?.machines, machineId)
  const short = machineIdShortForm(machineId)
  if (!machine) return `a machine outside this project (${short})`
  const name = machine.thisMachine ? 'this computer' : machine.name ?? `machine ${short}`
  return machine.personName ? `${machine.personName} · ${name}` : name
}

/** A machine in an entry's sentence, named as it is now, as a part that opens its owner's profile when that is known. */
export function machinePart(attribution, machineId) {
  const machine = own(attribution?.machines, machineId)
  return { label: machineLabel(attribution, machineId), current: true, subject: 'machine', actorId: own(attribution?.personActors, machine?.personId),
    owner: machine?.personName, removed: Boolean(machine?.removed) }
}

/**
 * The machine that relayed an unattributed change, as words: a change no machine is known to have delivered (found in
 * storage after a restart) names none, since the machine its actor names may be the one impersonated.
 */
export const relayedByText = (attribution, change) => (change?.relayedBy ? `relayed by ${machineLabel(attribution, change.relayedBy)}` : 'relayer unknown')

/** Who made a change, as briefly as a signer line allows. */
function changeLabel(attribution, change) {
  if (change?.state === 'signed' || change?.state === 'removed') return machineLabel(attribution, change.machineId)
  if (change?.state === 'unattributed') return change.relayedBy ? `an unsigned change ${relayedByText(attribution, change)}` : 'an unsigned change whose relayer is unknown'
  return 'a change still being checked'
}

/** The Actor a record entry is filed under: the human Actor of the person whose machine signed it, when known. */
const recordActor = (attribution, record) => own(attribution?.personActors, own(attribution?.machines, record?.signer)?.personId) ?? null

/**
 * Activity entries (lib/activity.js) as rows for the list: each keeps its entry, and carries what sorting and
 * filtering use, all of it signed and read from the entry's one reading (`entry.shows`): its time and Actor, the type
 * of its event, its fields as its change wrote them, and the records it names.
 */
export function activityRows(doc) {
  const attribution = doc?.attribution ?? null
  const text = value => (typeof value === 'string' ? value : null)
  const entries = Array.isArray(doc?.activity) ? doc.activity : []
  let labels
  return entries.map(entry => {
    const shows = entry.kind === 'operation' ? entry.shows ?? {} : null
    return {
      ...(entry.kind === 'record' && entry.flags?.invalidRecord ? { claimLabels: labels ??= claimLabels(attribution, entries) } : {}),
      entry, operationId: entry.id, timestamp: text(entry.timestamp) ?? '',
      actorId: shows ? text(shows.actorId) : entry.kind === 'record' && !entry.flags?.invalidRecord ? recordActor(attribution, entry.record) : null,
      type: shows ? text(shows.type) : entry.kind === 'record' ? `record.${text(entry.record?.kind) ?? 'unknown'}` : 'change.other',
      ...(shows ? { changes: Array.isArray(shows.changes) ? shows.changes : [], taskId: text(shows.taskId), recordIds: Array.isArray(shows.recordIds) ? shows.recordIds : [] } : {}),
    }
  })
}

/** A sentence for an entry that cannot be put into words: one entry fails, never the list. */
const UNDESCRIBED = { actor: 'Someone', actorLink: null, parts: [' made a change whose content can’t be put into words'], detail: null, excerpt: null }
const safely = (describe, fallback) => (...args) => { try { return describe(...args) } catch { return fallback } }

/** One change's verdict as parts (see `sentence`) and a tone: `signed`, `pending` or `flag`. */
function changeLine(attribution, change, device = id => machineLabel(attribution, id)) {
  const machine = own(attribution?.machines, change.machineId)
  switch (change.state) {
    case 'signed': {
      const removed = machine?.removed ? ' · machine since removed' : ''
      const mismatch = change.actorMismatch ? ' · as an Actor this machine isn’t allowed to act as' : ''
      return { parts: sentence`Signed by ${device(change.machineId)}${removed}${mismatch}`, tone: change.actorMismatch ? 'flag' : 'signed' }
    }
    case 'removed':
      return { parts: sentence`Made by a removed machine: ${device(change.machineId)}${change.actorMismatch ? ' · as an Actor it isn’t allowed to act as' : ''}`, tone: 'flag' }
    case 'unattributed':
      return { parts: sentence`Unattributed: ${REASONS[change.reason] ?? 'no valid signature'} · ${change.relayedBy ? sentence`relayed by ${device(change.relayedBy)}` : 'relayer unknown'}${change.ownActor ? ' · it carries this computer’s actor but has no signature here' : ''}`, tone: 'flag' }
    default: {
      const waiting = change.waitingFor ? sentence` · waiting for ${device(change.waitingFor)}` : ''
      return { parts: sentence`Signature pending${waiting}`, tone: 'pending' }
    }
  }
}

/**
 * The signer line under an Activity entry: `{ text, tone }`. One part per change the entry lists (several only for
 * one operation retried on two replicas, or one record written back), then the entry's flags. For a membership
 * record the line is the record's own signature, which covers exactly the record shown, followed by any change that
 * wrote it into the board without a valid signature. Null when the service checks no signatures.
 */
export const signerLine = safely(signerLineOf, { text: 'Its signer can’t be shown', parts: ['Its signer can’t be shown'], tone: 'flag' })

function signerLineOf(attribution, entry, labels) {
  if (!attribution || !entry) return null
  const changes = Array.isArray(entry.changes) ? entry.changes : []
  let lines
  if (entry.kind === 'record') {
    // A record whose own signature fails names a signer it cannot prove: say so, and name who wrote it to the board.
    const invalid = Boolean(entry.flags?.invalidRecord)
    const device = invalid ? (labels ?? claimLabels(attribution, [entry])).device : undefined
    lines = [invalid
      ? { parts: sentence`Not signed by the machine it names, ${device(entry.record?.signer)}`, tone: 'flag' }
      : { parts: [`Signed by ${machineLabel(attribution, entry.record.signer)}`], tone: 'signed' }]
    for (const change of changes) {
      if (!invalid && !['unattributed', 'removed'].includes(change.state)) continue
      const line = changeLine(attribution, change, device)
      // Beside a signature that failed, "Signed by" would read as if the record were signed after all.
      const [opening, ...rest] = line.parts
      const wrote = invalid && change.state === 'signed' ? ['written to the board by ', ...rest] : ['written to the board by a change: ', opening, ...rest]
      lines.push({ ...line, parts: wrote })
    }
  } else {
    lines = changes.length ? changes.map(change => changeLine(attribution, change)) : [{ parts: ['Signature pending'], tone: 'pending' }]
    if (changes.length > 1) lines = lines.map((line, index) => ({ ...line, parts: [...line.parts, ` (${changes[index].replicaId ? 'on another replica, ' : ''}${new Date(changes[index].timestamp).toLocaleString()})`] }))
  }
  // A record's line already opens by saying its signature failed.
  const flags = Object.entries(FLAGS).filter(([flag]) => entry.flags?.[flag] && !(flag === 'invalidRecord' && entry.kind === 'record')).map(([flag, text]) => ({
    text: flag === 'keyMismatch' && entry.kind === 'record' ? 'written under a key other than its own record ID' : text, tone: 'flag' }))
  // What the entry says and what its change wrote, each difference in words (lib/activity.js mismatchText).
  for (const change of changes) for (const item of Array.isArray(change.mismatch) ? change.mismatch : []) if (typeof item?.text === 'string') flags.push({ text: item.text, tone: 'flag' })
  const later = (entry.alteredLater ?? []).length
    ? [{ text: `shown as signed; its stored copy was altered after signing by ${entry.alteredLater.map(change => changeLabel(attribution, change)).join(' and ')}`, tone: 'flag' }] : []
  const all = [...lines, ...flags, ...later]
  const tone = all.some(line => line.tone === 'flag') ? 'flag' : all.every(line => line.tone === 'signed') ? 'signed' : 'pending'
  const parts = [...lines.flatMap((line, index) => (index ? ['; ', ...line.parts] : line.parts)), ...[...flags, ...later].map(line => ` · ${line.text}`)]
  return { text: plainText(parts), parts, tone }
}

/** Whether an Activity entry needs a person's review (lib/activity.js decides; this reads it). */
export const needsReview = row => Boolean(row?.entry?.review)

/**
 * Whether an entry's change has waited long for its signature (the service marks it `overdue`): it is listed under
 * review as pending, never flagged, since the machine that sent it may simply be offline.
 */
export const waitingLong = row => !needsReview(row) && (Array.isArray(row?.entry?.changes) ? row.entry.changes : []).some(change => change?.state === 'pending' && change.overdue === true)

/** What an empty review list says: that every change is signed only when none is still waiting for a signature or being checked. */
export function emptyReview(attribution, { filtered = false } = {}) {
  if (!attribution) return 'This service checks no signatures.'
  const summary = attribution.summary
  if (summary?.activityRefreshing || summary?.review === null || summary?.notDerived > 0) return 'Changes are still being checked for review.'
  // The review list holds flagged and long-waiting changes, and its counts come from a separate read.
  const listed = (summary?.review ?? 0) + (summary?.waiting ?? 0)
  if (filtered) {
    const none = 'No changes to review match the “Performed by” filter.'
    return listed > 0 ? `${none} Choose “Any Actor” to see every change listed for review.` : none
  }
  if (listed > 0) return 'This list doesn’t show every change to review yet.'
  // `pending` counts the changes still being checked as well.
  const outstanding = attribution.summary?.pending ?? 0
  if (!outstanding) return 'Every change here is signed by a member machine.'
  return `Nothing needs review so far, but ${outstanding === 1 ? 'one change is' : `${outstanding.toLocaleString()} changes are`} still waiting for a signature or being checked.`
}

const ROLE = Object.freeze(Object.assign(Object.create(null), { admin: 'an admin', member: 'a member' }))

const RECORD_LABELS = {
  'project.genesis': 'Project creation', 'member.add': 'Member addition', 'member.role': 'Role change',
  'member.remove': 'Member removal', 'machine.add': 'Machine pairing', 'machine.remove': 'Machine removal',
  'agent.name': 'Agent name', profile: 'Profile name',
}

/** One membership record entry as a plain sentence, in the shape describeEvent returns. Names are as they are now. */
export const describeRecord = safely(describeRecordOf, UNDESCRIBED)

const isAgentId = id => typeof id === 'string' && /^actor-[a-f0-9]{64}$/.test(id)

// Compare the same spacing the browser shows. Double embedded delimiters so
// an entire supplied name stays inside a single pair of quotes.
const visibleName = value => typeof value === 'string' ? value.trim().replace(/\s+/gu, ' ') : ''
// A no-break space keeps an ID on the same line as what it identifies.
const idMark = id => `\u00a0(${id})`
const quotedName = value => `“${value.replace(/[“”]/gu, '$&$&')}”`

// A claim or signer line is a list of parts, so the row can style names without adding punctuation. A known person
// or machine is `{ label, subject, ... }`, which opens its profile; a name only the record states is
// `{ label, proposed: true }`, which opens nothing. As plain text, where styling can't mark them, names are quoted.
const sentence = (strings, ...values) => strings.flatMap((text, i) => [text, values[i] ?? '']).flat().filter(part => part !== '')
const plainText = parts => parts.map(part => (typeof part === 'string' ? part : quotedName(part.label))).join('')
const proposed = label => ({ label, proposed: true })

// Build once for the loaded Activity list. Include former members and unnamed
// people in other claims so a later page can disambiguate an earlier row.
function claimLabels(attribution, entries) {
  const people = attribution?.people ?? {}
  const machines = attribution?.machines ?? {}
  const ids = new Set([...Object.keys(people), ...Object.keys(machines)])
  function includeMachine(id) {
    if (!ids.has(id) && isMachineId(id)) ids.add(id)
  }
  for (const entry of entries) {
    if (entry.kind !== 'record' || !entry.flags?.invalidRecord) continue
    const record = entry.record
    switch (record?.kind) {
      case 'agent.name':
        if (isAgentId(record.subject)) ids.add(record.subject)
        break
      case 'machine.add':
      case 'machine.remove':
        includeMachine(record.subject)
        if (record.kind === 'machine.add' && isPersonId(record.personId)) ids.add(record.personId)
        break
      case 'project.genesis':
      case 'member.add':
      case 'member.remove':
      case 'member.role':
      case 'profile':
        if (!ids.has(record.subject) && isPersonId(record.subject)) ids.add(record.subject)
        break
    }
    if (['agent.name', 'member.add', 'project.genesis'].includes(record?.kind)) includeMachine(record.machineId)
    includeMachine(record?.signer)
    if (!Array.isArray(entry.changes)) continue
    for (const change of entry.changes) {
      if (change?.state === 'signed' || change?.state === 'removed') includeMachine(change.machineId)
      else if (change?.state === 'unattributed') includeMachine(change.relayedBy)
      else includeMachine(change?.waitingFor)
    }
  }
  const endings = new Map()
  for (const id of ids) {
    const short = machineIdShortForm(id)
    if (!endings.has(short)) endings.set(short, [])
    endings.get(short).push(id)
  }
  const suffixes = new Map()
  for (const group of endings.values()) {
    let length = 6
    if (group.length === 1) continue
    while (length < 10 && new Set(group.map(id => id.slice(-length))).size < group.length) length++
    // For unusually long shared endings use a list-local number, ordered by
    // full ID so that sorting the rows never swaps the labels.
    if (new Set(group.map(id => id.slice(-length))).size < group.length) {
      group.sort().forEach((id, index) => suffixes.set(id, `${machineIdShortForm(id)}·${index + 1}`))
    } else {
      for (const id of group) suffixes.set(id, id.slice(-length))
    }
  }
  const short = id => suffixes.get(id) ?? machineIdShortForm(id)
  const outside = id => suffixes.get(id) ?? id.slice(-10)
  function duplicates(labels) {
    const seen = new Set(), repeated = new Set()
    for (const label of labels) {
      if (seen.has(label)) repeated.add(label)
      seen.add(label)
    }
    return repeated
  }
  const directoryName = id => visibleName(own(people, id))
  const deviceName = id => visibleName(machineLabel(attribution, id))
  const repeatedPeople = duplicates(Object.values(people).map(visibleName))
  const repeatedMachines = duplicates(Object.keys(machines).map(deviceName))
  function person(id) {
    const name = directoryName(id)
    if (name) return [{ label: name, subject: 'person', actorId: own(attribution?.personActors, id), shortId: short(id) }, repeatedPeople.has(name) ? idMark(short(id)) : '']
    if (id === undefined) return 'someone'
    return isPersonId(id) ? `an unknown person${idMark(outside(id))}` : 'someone with an invalid person ID'
  }
  function device(id) {
    if (id === undefined) return 'an unknown machine'
    if (!own(machines, id)) return isMachineId(id) ? `a machine outside this project${idMark(outside(id))}` : 'a machine with an invalid ID'
    const label = deviceName(id)
    // Keep a short owner and device name together; longer ones still wrap at their own spaces.
    const { personId, personName, removed } = machines[id]
    return [{ label: label.replaceAll(' · ', '\u00a0·\u00a0'), subject: 'machine', actorId: own(attribution?.personActors, personId), shortId: short(id),
      owner: visibleName(personName), removed: Boolean(removed) }, repeatedMachines.has(label) ? idMark(short(id)) : '']
  }
  return { person, device, short, directoryName }
}

function membershipClaim(record, { person, device, short, directoryName }, name) {
  const role = own(ROLE, record.role)
  const machine = record.machineId !== undefined ? device(record.machineId) : null
  switch (record.kind) {
    case 'profile':
      if (record.subject === undefined) return null
      return sentence`Claims ${person(record.subject)} was renamed${name ? sentence` to ${proposed(name)}` : ''}.`
    case 'agent.name': {
      const agent = isHarnessId(record.harness) ? `the ${harnessProduct(record.harness)} agent` : 'an agent'
      const id = record.subject === undefined ? ''
        : isAgentId(record.subject) ? idMark(short(record.subject)) : ' (invalid agent ID)'
      return sentence`Claims ${agent}${id}${machine ? sentence` on ${machine}` : ''} was renamed${name ? sentence` to ${proposed(name)}` : ''}.`
    }
    case 'project.genesis':
    case 'member.add': {
      const subject = person(record.subject)
      const alias = name && name !== directoryName(record.subject) ? sentence` under the name ${proposed(name)}` : ''
      const using = machine ? sentence` using ${machine}` : ''
      const action = record.kind === 'project.genesis' ? 'started the project' : `joined${role ? ` as ${role}` : ''}`
      return sentence`Claims ${subject} ${action}${alias}${using}.`
    }
    case 'member.role': return role ? sentence`Claims ${person(record.subject)} was made ${role}.` : sentence`Claims ${person(record.subject)} was given a different role.`
    case 'member.remove': return sentence`Claims ${person(record.subject)} was removed from the project.`
    case 'machine.add': return sentence`Claims ${device(record.subject)} was paired for ${person(record.personId)}${record.agentsOnly === true ? ', for agents only' : ''}.`
    case 'machine.remove': return sentence`Claims ${device(record.subject)} was removed.`
    default: return null
  }
}

function describeRecordOf(row, attribution) {
  const { record } = row.entry
  // Describe the claim without asserting that the action happened or that the board writer authored it.
  const label = own(RECORD_LABELS, record.kind)
  if (row.entry.flags?.invalidRecord && label) {
    const name = visibleName(record.displayName)
    const detailParts = membershipClaim(record, row.claimLabels ?? claimLabels(attribution, [row.entry]), name)
    return { actor: 'Unverified membership record', actorLink: null,
      parts: name && !detailParts ? [` · ${label}: `, proposed(name)] : [` · ${label}`],
      detail: detailParts && plainText(detailParts), detailParts, excerpt: null }
  }
  const personActor = id => own(attribution?.personActors, id)
  const person = id => ({ label: own(attribution?.people, id) ?? 'someone', current: true, subject: 'person', actorId: personActor(id) })
  const signerPerson = own(attribution?.machines, record.signer)?.personId
  const actorLink = signerPerson ? person(signerPerson) : null
  const actor = actorLink?.label ?? machineLabel(attribution, record.signer)
  let parts, detailParts = null
  switch (record.kind) {
    case 'project.genesis': parts = [' started the project']; break
    case 'member.add': parts = [' let ', own(attribution?.people, record.subject) ? person(record.subject) : record.displayName ?? 'someone', ` in as ${own(ROLE, record.role) ?? 'a member'}`]; break
    case 'member.role': parts = [' made ', person(record.subject), ` ${own(ROLE, record.role) ?? 'a member'}`]; break
    case 'member.remove':
      parts = record.subject === signerPerson ? [' left the project'] : [' removed ', person(record.subject), ' from the project']
      break
    case 'machine.add':
      parts = record.personId === signerPerson ? [` paired a new machine${record.agentsOnly ? ' for agents only' : ''}`]
        : [' paired a machine for ', person(record.personId), record.agentsOnly ? ', for agents only' : '']
      detailParts = [machinePart(attribution, record.subject)]
      break
    case 'machine.remove': parts = [' removed the machine ', machinePart(attribution, record.subject)]; break
    // Only its record names it here, so it isn't marked as looked up; agents keep the name they joined with.
    case 'agent.name': parts = [' named an agent ', { label: record.displayName ?? '', current: false, subject: 'person', actorId: record.subject }]; break
    case 'profile': parts = [` updated their name to ${record.displayName ?? ''}`]; break
    // Its signer is only what the record claims, so nobody is named as its writer; the signer line names who wrote it.
    default: return { actor: 'Someone', actorLink: null, parts: [' wrote a membership record Pardner doesn’t recognise'],
      detail: typeof record.kind === 'string' && record.kind.trim() ? `Type: ${record.kind}` : null, excerpt: null }
  }
  return { actor, actorLink, parts, detail: detailParts && detailParts.map(part => part.label).join(''), detailParts, excerpt: null }
}

/** A change that wrote neither one Activity entry nor a record, as a sentence: what it altered or wrote. */
export const describeChange = safely(describeChangeOf, UNDESCRIBED)

function describeChangeOf(row, attribution) {
  const { entry } = row
  const [change] = entry.changes
  const claimed = change?.claimed ?? change?.machineId
  const actorLink = claimed ? machinePart(attribution, claimed) : null
  const actor = actorLink?.label ?? 'A machine'
  if (entry.oversized) return { actor, actorLink, parts: [` made a change too large to read (${entry.ops} operations)`], detail: null, excerpt: null }
  if (entry.altered?.length) {
    const others = entry.altered.length - 1
    return { actor, actorLink, parts: [' altered an Activity entry another change signed'], detail: others > 0 ? `and ${others} more` : null, excerpt: null }
  }
  if (entry.wrote?.unreadable?.length) return { actor, actorLink, parts: [' wrote content that can’t be read exactly as plain data'], detail: entry.wrote.unreadable.map(item => String(item?.reason ?? '')).filter(Boolean).slice(0, 3).join('; ') || null, excerpt: null }
  const events = entry.wrote?.events?.length ?? 0
  if (events) return { actor, actorLink, parts: [events === 1 ? ' wrote an Activity entry that isn’t well formed' : ` wrote ${events} Activity entries in one change`], detail: null, excerpt: null }
  if (entry.alteredContent?.length) return { actor, actorLink, parts: [' changed content another change wrote'], detail: null, excerpt: null }
  if (change?.unusual?.deleted?.length) return { actor, actorLink, parts: [' deleted content another change wrote'], detail: null, excerpt: null }
  if (entry.wrote?.empty) return { actor, actorLink, parts: [' made a change that wrote nothing'], detail: null, excerpt: null }
  return { actor, actorLink, parts: [' made a change that left no Activity entry'], detail: null, excerpt: null }
}

const priorCheck = earlier => earlier ? 'At an earlier check' : 'At the last check'

/** The board's notice: how many changes need review, and any equivocation, in plain words; null when there is nothing. */
export function reviewNotice(attribution) {
  const count = attribution?.summary?.review ?? 0
  const waiting = attribution?.summary?.waiting ?? 0
  const equivocations = attribution?.summary?.equivocations ?? []
  const ownActor = attribution?.summary?.ownActor ?? 0
  if (!count && !waiting && !equivocations.length) return null
  const lines = []
  const refreshing = attribution?.summary?.activityRefreshing
  const check = priorCheck(attribution?.summary?.reviewFromEarlierCheck)
  if (count) lines.push(refreshing
    ? `${check}, ${count === 1 ? 'one change' : `${count} changes`} needed review.`
    : `${count === 1 ? 'One change needs' : `${count} changes need`} review: ${count === 1 ? 'its' : 'their'} signer couldn’t be confirmed, ${count === 1 ? 'it was' : 'they were'} made by a removed machine, ${count === 1 ? 'it claims' : 'they claim'} an Actor ${count === 1 ? 'its' : 'their'} machine isn’t allowed to act as, or ${count === 1 ? 'it wrote' : 'they wrote'} something other than one Activity entry of ${count === 1 ? 'its' : 'their'} own.`)
  // Not proof that another machine used the actor: this computer may have stopped before its signature was saved.
  if (ownActor) lines.push(`${ownActor === 1 ? 'One change carries' : `${ownActor} changes carry`} this computer’s actor but ${ownActor === 1 ? 'has' : 'have'} no signature here: this computer may have lost power or stopped before saving ${ownActor === 1 ? 'its signature' : 'their signatures'}, or another machine used its actor.`)
  if (waiting) lines.push(refreshing
    ? `${check}, ${waiting === 1 ? 'one change was waiting for its signature' : `${waiting} changes were waiting for their signatures`}.`
    : `${waiting === 1 ? 'One change has' : `${waiting} changes have`} waited a while for ${waiting === 1 ? 'its signature' : 'their signatures'}, which may only mean the machine that sent ${waiting === 1 ? 'it' : 'them'} is offline. ${waiting === 1 ? 'It’s' : 'They’re'} listed under review as pending.`)
  for (const report of equivocations) {
    const relayer = machineLabel(attribution, report.relayedBy)
    lines.push(report.proven
      ? `${machineLabel(attribution, report.machineId)} signed two different changes with the same number. Board changes from ${relayer} can’t be applied here until that machine is removed and its copy rebuilt.`
      : `A change claiming to be from ${machineLabel(attribution, report.machineId)} conflicts with one already here, and ${report.signed?.some(Boolean) ? 'only one of them is' : 'neither is'} signed. Board changes from ${relayer} can’t be applied here until the machine that wrote it is removed.`)
  }
  return lines
}

/**
 * For the task panel, which shows comments as they are now: whether a comment's record or current text was written
 * by a change other than its recorded author's own signed operation on it. Such a comment says so, and points to
 * Activity, where that change has its own entry under its own signer.
 */
export const changedBySomeoneElse = (attribution, commentId) => Boolean(own(attribution?.comments, commentId)?.changedBy?.length)

/**
 * Likewise for one alternative of a field or comment with concurrent values (`map` is threadFields or
 * commentBodies; `key` the field or comment key): whether the change that wrote it, or wrote into it,
 * is anything but the operation it records by the Actor it names.
 */
export const alternativeChangedBySomeoneElse = (attribution, map, key, operationId) =>
  Boolean(own(own(attribution?.registers, `${map}:${key}`), operationId)?.changedBy?.length)

export function authorshipNote(attribution, changed, author, link = 'See Activity.') {
  if (attribution?.authorshipStatus) {
    return changed
      ? `${priorCheck(attribution.authorshipStatus === 'earlier')}, this was flagged as changed by someone other than ${author}. Authorship is being rechecked.`
      : 'Authorship is still being checked.'
  }
  return changed ? `Changed by someone other than ${author}. ${link}` : null
}

export function rootAuthorshipNote(attribution, { authorshipStatus, writers }) {
  if (!authorshipStatus) return 'Activity lists the changes that wrote it.'
  if (authorshipStatus === 'unknown' || !writers?.length) return 'Authorship is still being checked.'
  const labels = [...new Set(writers.map(writer => changeLabel(attribution, writer)))]
  return `${priorCheck(authorshipStatus === 'earlier')}, writes were attributed to ${labels.slice(0, 3).join(', ')}${labels.length > 3 ? ', and others' : ''}. Authorship is being rechecked.`
}

/**
 * For the edit form's "X saved a newer …": who to credit for each field that changed since the form opened, grouped
 * as `{ by, unconfirmed, fields }`, from the change that wrote the field's current value, not from the newest entry
 * that mentions it. Each current value names the operation that wrote it (`revisions`); it is credited to that
 * operation's Actor, confirmed only when that operation's own entry is signed and unflagged and no other change
 * wrote it or into it (`registers`, from the service), and nothing is still being read. Otherwise it is unconfirmed,
 * credited to the Actor of the change that did write it where that change names one, else to no one.
 * `register` is the register family (`threadFields`).
 */
export function newerAuthors({ fields, id: recordId, revisions = {}, activity = [], attribution = null, register = 'threadFields' }) {
  const reading = Boolean(attribution) && (attribution.summary?.activityRefreshing || (attribution.summary?.notDerived ?? 0) > 0 || (attribution.summary?.checking ?? 0) > 0)
  const groups = []
  const credit = (by, unconfirmed, field) => {
    const group = groups.find(candidate => candidate.by === by && candidate.unconfirmed === unconfirmed)
    if (!group) groups.push({ by, unconfirmed, fields: [field] })
    else if (!group.fields.includes(field)) group.fields.push(field)
  }
  for (const field of fields) {
    const ids = Array.isArray(own(revisions, field)) ? revisions[field] : []
    if (!ids.length) credit(null, true, field)
    for (const id of ids) {
      const changedBy = own(own(attribution?.registers, `${register}:${recordId}:${field}`), id)?.changedBy
      if (Array.isArray(changedBy) && changedBy.length) {
        for (const writer of changedBy) credit(typeof writer?.actorId === 'string' ? writer.actorId : null, true, field)
        continue
      }
      const written = (Array.isArray(activity) ? activity : []).filter(entry => entry?.kind === 'operation' && entry.key === id)
      const [entry] = written
      // The standalone service checks no signatures: its entries are confirmed by what they record.
      const signed = !attribution || entry?.changes?.every(change => change.state === 'signed')
      credit(written.length === 1 ? entry.shows?.actorId ?? null : null, !(written.length === 1 && !entry.review && signed && !reading), field)
    }
  }
  return groups
}

const sameIds = (a, b) => a.length === b.length && [...a].sort().every((id, index) => id === [...b].sort()[index])

/**
 * Copy for an Outcome select refused because the outcome changed since it was read. A select keeps no draft.
 * `read` is the record reread after the refusal (`record`, `revisions`, `activity` holding the entries of the
 * operations that wrote it, and its `register` family); `current` is the outcome revisions the service reported
 * when it refused. The stored value is described only when the reread record holds exactly those revisions, and its
 * author is named only when the change that wrote it is confirmed (`newerAuthors`). `settled` is the Actor already
 * named for this refusal: checking unrelated changes elsewhere does not withdraw it, but a flag on that change or
 * another writer of the value does. Returns `{ heading, detail, by }`, where `by` is the Actor named, if any.
 */
export function staleOutcomeNotice({ read = null, current = null, attribution = null, settled = null, actorLabel, valueLabel }) {
  const detail = 'Your selection was not saved.'
  const ids = read?.revisions?.outcome
  if (!read?.record || !Array.isArray(ids) || !Array.isArray(current) || !sameIds(ids, current)) {
    return { heading: 'Outcome changed since you opened it', detail, by: null }
  }
  if (ids.length > 1) return { heading: 'Outcome is now disputed', detail, by: null }
  const confirmedAuthor = checking => {
    const groups = newerAuthors({
      fields: ['outcome'], id: read.record.id, revisions: read.revisions, activity: read.activity, attribution: checking, register: read.register,
    })
    return groups.length === 1 && !groups[0].unconfirmed ? groups[0].by : null
  }
  const steady = settled && attribution ? confirmedAuthor({ ...attribution, summary: {} }) === settled : false
  const by = confirmedAuthor(attribution) ?? (steady ? settled : null)
  const label = by ? actorLabel(by) : null
  const value = valueLabel(read.record.outcome ?? null)
  return { heading: label ? `${label} changed Outcome to ${value}` : `Outcome now shows ${value}`, detail, by: label ? by : null }
}
