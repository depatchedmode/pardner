import { requestShortId } from '../../shared/requests.js'
import { STATE_LABELS } from '../../shared/domain-vocab.js'
import { machineLabel } from './attribution.js'

/** A lookup table read with keys from the board: no prototype, so a status such as `__proto__` names nothing. */
export const table = entries => Object.freeze(Object.assign(Object.create(null), entries))

export const OUTCOME_LABELS = table(STATE_LABELS)

const own = (map, key) => (map && typeof key === 'string' && Object.hasOwn(map, key) ? map[key] : null)
const outcomeLabel = value => (typeof value === 'string' && Object.hasOwn(OUTCOME_LABELS, value) ? OUTCOME_LABELS[value] : String(value ?? ''))
const quote = value => `“${value}”`
const DELETED_NOTE = 'This comment was later deleted'
const EXCERPT_LIMIT = 140
const COMMIT_LIMIT = 100

function actorName(actors, id) {
  const actor = own(actors, id)
  return actor ? actor.displayName || actor.handle || id : id
}

// Inside an entry, every Actor name and every task, goal and vein title is looked up as it is now; everything else
// (the time, the words, the field values and the IDs) is as the entry's change wrote it. A name or title found is a
// part `{ label, current: true }`, which the row marks as current; an ID with nothing to name it is shown as written.
const current = label => ({ label, current: true })
const actorPart = (actors, id) => (own(actors, id) ? current(actorName(actors, id)) : String(id ?? ''))

function formatValue(field, value, lookups) {
  switch (field) {
    case 'outcome': return value === null ? 'No outcome' : outcomeLabel(value)
    case 'assignee': return value ? actorName(lookups.actors, value) : 'Unassigned'
    case 'priority': return String(value ?? '').toUpperCase()
    case 'title': return quote(value ?? '')
    case 'tags': return Array.isArray(value) && value.length ? value.join(', ') : 'none'
    case 'goalId': return own(lookups.goals, value)?.title ?? 'an unknown goal'
    default: return String(value ?? '')
  }
}

/** A field's value as a part: a name or title looked up now is marked current; anything else is plain text. */
function formatPart(field, value, lookups) {
  if (field === 'assignee' && value && own(lookups.actors, value)) return current(actorName(lookups.actors, value))
  if (field === 'goalId' && own(lookups.goals, value)) return current(lookups.goals[value].title)
  return formatValue(field, value, lookups)
}
const partText = parts => parts.map(part => (typeof part === 'string' ? part : part.label)).join('')

const FIELD_NAMES = table({ goalId: 'goal' })
const fieldName = field => String(own(FIELD_NAMES, field) ?? field).toLowerCase()

// An entry's fields as its derivation read them (lib/activity.js showsOf): one per field, the value its change wrote,
// and the previous value only when the board then held it (`oldVerified`). No decision here depends on an unchecked
// value: a field is left out as unchanged only when its derivation found every value it held then to be the one its
// change wrote (`unchanged`), never by comparing two values the event states.
const verifiedOld = change => change?.oldVerified === true
const unchanged = change => change?.unchanged === true

// Unchanged fields are noise; order is only worth mentioning when nothing else moved.
function meaningfulChanges(event) {
  const changes = (Array.isArray(event.changes) ? event.changes : []).filter(change => change && !unchanged(change))
  const rest = changes.filter(change => change.field !== 'order')
  return rest.length ? rest : changes
}

const DETAIL_ORDER = ['outcome', 'assignee', 'priority', 'title', 'tags', 'description', 'type', 'goalId']

/** The detail line of an entry's field changes, as parts. */
function detailParts(changes, lookups) {
  const lines = []
  for (const field of DETAIL_ORDER) {
    const change = changes.find(candidate => candidate.field === field)
    if (!change) continue
    if (field === 'description') lines.push(['Description edited'])
    else if (field === 'tags') lines.push([`Tags: ${formatValue('tags', change.new, lookups)}`])
    else if (field === 'type') lines.push(verifiedOld(change) ? [`Type: ${change.old ?? ''} → ${change.new ?? ''}`] : [`Type: ${change.new ?? ''}`])
    else {
      const name = fieldName(field)
      const label = name[0].toUpperCase() + name.slice(1)
      // A previous value the board did not hold then is not shown: only the value its change wrote.
      if (!verifiedOld(change)) lines.push([`${label}: `, formatPart(field, change.new, lookups)])
      else {
        const before = field === 'goalId' && !change.old ? 'none' : formatPart(field, change.old, lookups)
        lines.push([`${label}: `, before, ' → ', formatPart(field, change.new, lookups)])
      }
    }
  }
  return lines.length ? lines.flatMap((line, index) => (index ? [' · ', ...line] : line)) : null
}

/** A rename's detail: the title its change replaced and the one it wrote, or only the one it wrote when the board did not then hold the old one. */
const renameDetail = change => [verifiedOld(change) ? `${quote(change.old ?? '')} → ${quote(change.new ?? '')}` : `Now ${quote(change.new ?? '')}`]

const collapse = value => String(value ?? '').replace(/\s+/g, ' ').trim()

/**
 * The words a comment entry's change wrote, always: a comment deleted later keeps what its signer wrote, with a note
 * saying it was deleted and by whom (the Actor of the change that marked it deleted, as named now, when that change
 * is a comment.delete entry; otherwise that the change is listed for review).
 */
function excerptOf(event, lookups) {
  // The words its change wrote into the comment (lib/operation-writes.js), never a payload field.
  const body = event.comment?.text
  const commentId = event.comment?.commentId ?? event.result?.commentId
  if (typeof body !== 'string' || !commentId) return { excerpt: null, deleted: null }
  const text = collapse(body)
  const excerpt = quote(text.length > EXCERPT_LIMIT ? `${text.slice(0, EXCERPT_LIMIT)}…` : text)
  if (lookups.attribution?.authorshipStatus && own(lookups.comments, commentId)) return { excerpt, deleted: null }
  const deletions = own(lookups.deletions, commentId)
  if (Array.isArray(deletions) && deletions.length) return { excerpt, deleted: deletions }
  if (lookups.comments && !own(lookups.comments, commentId)) return { excerpt, deleted: [] }
  return { excerpt, deleted: null }
}

/**
 * The note on a comment's entry when the board now marks it deleted, as parts. Each change that marked it carries its
 * own verdict and review state (lib/workspace-runtime.js currentWriters): only the Actor's own signed, unflagged
 * comment.delete is said to be that Actor's, with the machine that signed it; any other is described neutrally by
 * its signer, and points to Activity. Names are as they are now.
 */
function deletedNote(deletions, lookups) {
  const pending = lookups.attribution?.authorshipStatus
  if (!deletions.length) return [`${DELETED_NOTE}.${pending ? ' Deletion authorship is still being checked.' : ''}`]
  const machine = id => current(machineLabel(lookups.attribution, id))
  const notes = deletions.slice(0, 3).map(deletion => {
    const confirmed = deletion.type === 'comment.delete' && typeof deletion.actorId === 'string' && deletion.state === 'signed' && deletion.review === false
    if (deletion.review !== true && deletion.review !== false) return ['A change still being checked later marked this comment deleted. See Activity.']
    if (confirmed) return [`${DELETED_NOTE} by `, actorPart(lookups.actors, deletion.actorId), ', signed by ', machine(deletion.machineId), '.']
    if (deletion.state === 'signed' || deletion.state === 'removed') return ['A change that needs review, signed by ', machine(deletion.machineId), ', later marked this comment deleted. See Activity.']
    if (deletion.state === 'unattributed') {
      return deletion.relayedBy ? ['An unsigned change relayed by ', machine(deletion.relayedBy), ' later marked this comment deleted. See Activity.']
        : ['An unsigned change whose relayer is unknown later marked this comment deleted. See Activity.']
    }
    return ['A change still being checked later marked this comment deleted. See Activity.']
  })
  const check = pending === 'earlier' ? 'an earlier check' : 'the last check'
  return [...(pending ? [`Deletion authorship from ${check}. `] : []), ...notes.flatMap((note, index) => (index ? [' ', ...note] : note))]
}

/** An entry that cannot be put into words, as one entry: its signer line and details are still shown. */
const UNDESCRIBED = { actor: 'Someone', actorCurrent: false, parts: [' made a change whose content can’t be put into words'], detail: null, detailParts: null, excerpt: null }

/**
 * One Activity entry as a sentence, from its one reading (`entry.shows`, lib/activity.js showsOf): its fields as its
 * change wrote them and the comment text its change wrote. Whatever it holds, this never throws: an entry whose
 * content cannot be put into words says so, and every other entry is still described.
 */
export function describeEvent(event, lookups = {}, options = {}) {
  try { return describeEventParts(event, lookups, options) } catch { return UNDESCRIBED }
}

function describeEventParts(event, lookups = {}, { within = null } = {}) {
  const actor = actorName(lookups.actors, event.actorId)
  const actorCurrent = Boolean(own(lookups.actors, event.actorId))
  const payload = event.payload ?? {}
  const result = event.result ?? {}

  const todo = id => typeof id === 'string' ? `to-do ${requestShortId(id)}` : 'a to-do'
  const task = id => {
    if (within && id === within) return 'this task'
    const record = own(lookups.tasks, id)
    return record ? { subject: 'task', id, label: record.title, current: true } : { subject: 'task', id, label: 'an unknown task', missing: true }
  }
  const named = (subject, map, fallback) => id => {
    const record = own(map, id)
    return record ? { subject, id, label: record.title, current: true } : { subject, id, label: fallback, missing: true }
  }
  const vein = named('vein', lookups.veins, 'an unknown vein')
  const goal = named('goal', lookups.goals, 'an unknown goal')
  const outcome = key => ({ status: key, label: outcomeLabel(key) })

  const changes = meaningfulChanges(event)
  const only = field => changes.length === 1 && changes[0].field === field ? changes[0] : null

  let parts = []
  let detail = null
  let excerpt = null
  const say = (...pieces) => { parts = pieces }
  const detailLine = (list, values) => detailParts(list, values)

  switch (event.type) {
    case 'task.create': {
      const values = Object.fromEntries((Array.isArray(event.changes) ? event.changes : []).map(change => [change.field, change.new]))
      const pick = field => (Object.hasOwn(values, field) ? values[field] : payload[field])
      const veinIds = Array.isArray(result.veinIds) ? result.veinIds : Array.isArray(payload.veinIds) ? payload.veinIds : []
      say(' created ', task(event.taskId))
      detail = [
        [outcomeLabel(pick('outcome') ?? 'open')],
        [String(pick('priority') ?? 'p2').toUpperCase()],
        pick('assignee') ? ['Assigned to ', actorPart(lookups.actors, pick('assignee'))] : ['Unassigned'],
        ...veinIds.map(id => ['Vein: ', own(lookups.veins, id) ? current(lookups.veins[id].title) : 'an unknown vein']),
      ].flatMap((line, index) => (index ? [' · ', ...line] : line))
      break
    }
    case 'task.update': {
      const [first] = changes
      if (!changes.length) say(' saved ', task(event.taskId), ' with no changes')
      else if (changes.length > 1) { say(' edited ', task(event.taskId)); detail = detailLine(changes, lookups) }
      else if (first.field === 'outcome') {
        if (first.new === null) say(' reopened ', task(event.taskId))
        else say(' marked ', task(event.taskId), ' ', outcome(first.new))
      }
      else if (first.field === 'assignee') {
        if (first.new) say(' assigned ', task(event.taskId), ' to ', actorPart(lookups.actors, first.new))
        else say(' unassigned ', task(event.taskId))
      } else if (first.field === 'priority') say(' changed the priority of ', task(event.taskId), ` to ${formatValue('priority', first.new)}`)
      else if (first.field === 'title') { say(' renamed ', task(event.taskId)); detail = renameDetail(first) }
      else if (first.field === 'description') say(' edited the description of ', task(event.taskId))
      else if (first.field === 'tags') { say(' changed the tags on ', task(event.taskId)); detail = [`Tags: ${formatValue('tags', first.new)}`] }
      else if (first.field === 'order') say(' reordered ', task(event.taskId))
      else if (first.field === 'type') say(' changed the type of ', task(event.taskId), ` to ${first.new ?? ''}`)
      else say(' edited ', task(event.taskId))
      break
    }
    case 'task.resolve':
    case 'goal.resolve':
    case 'vein.resolve': {
      const field = payload.field ?? event.changes?.[0]?.field ?? 'field'
      const change = (Array.isArray(event.changes) ? event.changes : []).find(candidate => candidate.field === field)
      const kind = event.type.split('.')[0]
      const target = kind === 'task' ? task(event.taskId) : kind === 'goal' ? goal(result.goalId) : vein(result.veinId)
      const prefix = kind === 'task' ? '' : `${kind} `
      say(` resolved conflicting ${fieldName(field)} on ${prefix}`, target)
      if (change) detail = field === 'description' ? ['Kept the chosen version'] : ['Kept ', formatPart(field, change.new, lookups)]
      break
    }
    case 'task.handoff': {
      const assignee = (Array.isArray(event.changes) ? event.changes : []).find(change => change.field === 'assignee')
      const recipientId = assignee?.new
      const recipient = recipientId && own(lookups.actors, recipientId) ? current(actorName(lookups.actors, recipientId)) : String(payload.to ?? (recipientId ?? 'someone'))
      say(' handed ', task(event.taskId), ' to ', recipient)
      break
    }
    case 'todo.add':
      say(' assigned ', todo(event.comment?.commentId), ' on ', task(event.taskId), ...(payload.to ? [' to ', actorPart(lookups.actors, payload.to)] : []))
      break
    case 'mention.pickup': {
      const verb = payload.action === 'start' ? ' picked up a mention for ' : payload.action === 'step-back'
        ? ' stepped back from a pickup for ' : ' added a note to a pickup for '
      say(verb, actorPart(lookups.actors, payload.toActorId), ' on ', task(event.taskId))
      const short = id => typeof id === 'string' ? id.slice(-10) : 'unknown'
      detail = `Pickup ${short(payload.pickupId)} · Mention ${short(payload.mentionId)} · Reported session ${short(payload.sessionRef)}`
      excerpt = typeof payload.note === 'string' ? payload.note : null
      break
    }
    case 'todo.complete':
      say(' completed ', todo(payload.commentId), ...(payload.assignee ? [' for ', actorPart(lookups.actors, payload.assignee)] : []),
        ' on ', task(event.taskId))
      break
    case 'task.branch':
      say(` started branch ${quote(payload.name ?? '')} from `, task(event.taskId))
      break
    case 'task.merge':
      say(' merged ', own(lookups.tasks, result.branchId) ? current(lookups.tasks[result.branchId].title) : 'an unknown branch', ' into ', task(event.taskId))
      detail = detailLine(changes, lookups)
      break
    case 'task.link-commit': {
      const commit = payload.commit ?? {}
      const hash = String(commit.hash ?? result.commitHash ?? '').slice(0, 7)
      say(` linked commit ${hash} to `, task(event.taskId))
      const line = String(commit.message ?? '').split('\n')[0].trim()
      if (line) detail = [quote(line.length > COMMIT_LIMIT ? `${line.slice(0, COMMIT_LIMIT)}…` : line)]
      break
    }
    case 'task.link-vein':
      say(' added ', task(event.taskId), ' to vein ', vein(result.veinId))
      break
    case 'task.unlink-vein':
      say(' removed ', task(event.taskId), ' from vein ', vein(result.veinId))
      break
    case 'task.link-issue':
    case 'task.unlink-issue': {
      const reference = `${result.repository ?? payload.repository ?? ''}#${result.number ?? payload.number ?? ''}`
      if (event.type === 'task.link-issue') say(` linked issue ${reference} to `, task(event.taskId))
      else say(` unlinked issue ${reference} from `, task(event.taskId))
      break
    }
    case 'comment.add':
    case 'comment.edit':
    case 'comment.resolve': {
      const verb = { 'comment.add': ' commented on ', 'comment.edit': ' edited a comment on ', 'comment.resolve': ' kept one version of a comment on ' }[event.type]
      say(verb, task(event.taskId))
      break
    }
    case 'comment.delete':
      say(' deleted a comment on ', task(event.taskId))
      break
    case 'read.mark': {
      // Receipts are per revision; the sentence counts comments. An entry without its list counts its receipts.
      const marked = Array.isArray(payload.comments) ? payload.comments.map(receipt => receipt?.commentId).filter(id => typeof id === 'string') : null
      const count = marked ? new Set(marked).size : Number(result.receipts) || 0
      if (count > 0) say(` read ${count} comment${count === 1 ? '' : 's'} on `, task(event.taskId))
      else say(' marked ', task(event.taskId), ' as read')
      break
    }
    case 'goal.create':
      say(' created goal ', goal(result.goalId))
      break
    case 'goal.update': {
      const [first] = changes
      if (changes.length === 1 && first.field === 'outcome') {
        if (first.new === null) say(' reopened goal ', goal(result.goalId))
        else say(' marked goal ', goal(result.goalId), ' ', outcome(first.new))
      }
      else if (changes.length === 1 && first.field === 'title') { say(' renamed goal ', goal(result.goalId)); detail = renameDetail(first) }
      else if (changes.length === 1 && first.field === 'description') say(' edited the description of goal ', goal(result.goalId))
      else { say(' edited goal ', goal(result.goalId)); detail = detailLine(changes, lookups) }
      break
    }
    case 'vein.create':
      say(' started vein ', vein(result.veinId), result.createdGoal ? ' for new goal ' : ' for goal ', goal(result.goalId))
      break
    case 'vein.update': {
      const [first] = changes
      if (changes.length === 1 && first.field === 'outcome') {
        if (first.new === null) say(' reopened vein ', vein(result.veinId))
        else say(' marked vein ', vein(result.veinId), ' ', outcome(first.new))
      }
      else if (changes.length === 1 && first.field === 'goalId') say(' moved vein ', vein(result.veinId), ' to goal ', goal(first.new))
      else if (changes.length === 1 && first.field === 'title') { say(' renamed vein ', vein(result.veinId)); detail = renameDetail(first) }
      else if (changes.length === 1 && first.field === 'description') say(' edited the description of vein ', vein(result.veinId))
      else { say(' edited vein ', vein(result.veinId)); detail = detailLine(changes, lookups) }
      break
    }
    case 'actor.register': {
      // The Actor registered is named as it is now; its kind is the one the signed payload registered.
      const id = result.actorId
      const name = own(lookups.actors, id) ? current(actorName(lookups.actors, id)) : String(payload.displayName || payload.handle || id || 'an unknown actor')
      const article = payload.kind === 'agent' ? 'an agent' : 'a human'
      if (id && id === event.actorId) say(` joined as ${article}`)
      else say(' registered ', name, ` as ${article}`)
      break
    }
    default:
      say(` recorded ${event.type}`, ...(event.taskId ? [' on ', task(event.taskId)] : []))
  }

  if (['comment.add', 'comment.edit', 'comment.resolve', 'task.handoff', 'todo.add'].includes(event.type)) {
    const found = excerptOf(event, lookups)
    excerpt = found.excerpt
    if (found.deleted) detail = deletedNote(found.deleted, lookups)
  }
  // `detail` stays plain text; `detailParts` marks the names and titles in it that are looked up now.
  let parted = Array.isArray(detail) ? detail : detail === null ? null : [detail]
  const reason = changes.find(change => change.field === 'outcome')?.reason
  if (typeof reason === 'string' && reason) parted = [...(parted ? [...parted, ' · '] : []), `Reason: ${reason}`]
  return { actor, actorCurrent, parts, detail: parted ? partText(parted) : null, detailParts: parted, excerpt }
}

export function eventText(description) {
  const sentence = description.actor + description.parts.map(part => (typeof part === 'string' ? part : part.label)).join('')
  return [sentence, description.detail, description.excerpt].filter(Boolean).join(' — ')
}

const stamp = event => {
  const time = Date.parse(event.timestamp)
  return Number.isNaN(time) ? 0 : time
}

export function sortEvents(events) {
  if (events.length <= 1) return [...events]
  const keyed = events.map(event => ({ event, ts: stamp(event), id: String(event.operationId) }))
  keyed.sort((a, b) => b.ts - a.ts || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0))
  return keyed.map(item => item.event)
}
