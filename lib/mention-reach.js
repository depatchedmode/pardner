import { HANDLE, unmatchedHandles } from '../shared/mentions.js'
import { canonical, digest } from './workspace-rules.js'

// What the CLI says after it saves a message that may not reach someone (#134): an @handle that names nobody, or a
// recipient whose machines are not connected. It is advice about a message already saved, and never changes it.

/** The operations that carry a message, each with the payload field that holds it. */
const MESSAGES = { 'comment.add': 'text', 'comment.edit': 'text', 'comment.resolve': 'text', 'todo.add': 'text', 'task.handoff': 'message' }

/** One paragraph without its `code spans`: a run of backticks is closed by the next run as long. One pass, whatever the text. */
function withoutSpans(paragraph) {
  const runs = [...paragraph.matchAll(/`+/g)], closedBy = [], next = new Map()
  for (let index = runs.length - 1; index >= 0; index--) {
    const { length } = runs[index][0]
    closedBy[index] = next.get(length)
    next.set(length, index)
  }
  let kept = '', from = 0
  for (let index = 0; index < runs.length; index++) {
    if (closedBy[index] === undefined) continue
    kept += `${paragraph.slice(from, runs[index].index)} `
    index = closedBy[index]
    from = runs[index].index + runs[index][0].length
  }
  return kept + paragraph.slice(from)
}

/** Text without code or links: `@types/node` in code is a package, and `medium.com/@someone` is a page. */
function prose(text) {
  let fence = null
  const lines = text.split('\n').map(line => {
    const [, mark, rest] = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line) ?? []
    if (fence) {
      if (mark?.startsWith(fence) && !rest.trim()) fence = null
      return ''
    }
    if (!mark || (mark[0] === '`' && rest.includes('`'))) return line
    fence = mark
    return ''
  })
  return lines.join('\n').split(/\n[ \t]*\n/).map(withoutSpans).join('\n\n').replace(/https?:\/\/\S+/g, ' ')
}

/** Every handle a saved message notifies, read exactly as lib/workspace-commands.js mentionedActors does: code and links count. */
const notifying = text => new Set([...text.matchAll(HANDLE)].map(match => match[1].toLowerCase()))

/** The message a saved operation carries when it names or notifies anyone, or null when there is nothing to check. */
export function messageToCheck(type, payload, result) {
  const text = Object.hasOwn(MESSAGES, type) ? payload?.[MESSAGES[type]] : null
  if (typeof text !== 'string') return null
  // The receipt of an edit doesn't say who it notified.
  const notifies = result?.mentionIds ? result.mentionIds.length : notifying(text).size
  return notifies || unmatchedHandles(prose(text), {}).length ? text : null
}

/** The Actors a saved message notifies: those its receipt lists, or for an edit, those its text names. */
function recipients(text, result, actors) {
  if (!result.mentionIds) {
    const handles = notifying(text)
    return actors.filter(actor => handles.has(actor.handle))
  }
  const ids = new Set(result.mentionIds)
  return actors.filter(actor => ids.has(`mention-${digest(canonical([result.commentId, actor.id]))}`))
}

// Any member can write any text as a name, and a terminal or an agent reads these warnings.
const clean = name => String(name ?? '').replace(/[\p{C}\s]+/gu, ' ').trim().slice(0, 100) || 'Someone'
const isHandle = handle => /^[a-z][a-z0-9_-]*$/.test(handle)
const list = (items, word = 'and') => items.length < 2 ? items.join('') : `${items.slice(0, -1).join(', ')} ${word} ${items.at(-1)}`

function unmatched(text, known) {
  // A handle stored in a form no @name can match is as good as none.
  const actors = known.filter(actor => isHandle(actor.handle))
  const handles = unmatchedHandles(prose(text), actors)
  if (!handles.length) return []
  // People write the name they know. An Actor is mentioned only by its handle, so name the handle that would work.
  const suggestions = handles.flatMap(handle => {
    const name = handle.toLowerCase()
    return actors.filter(actor => actor.reach?.status !== 'none' && [actor.displayName, actor.displayName?.split(' ')[0]].some(value => value?.toLowerCase() === name))
      .map(actor => ({ typed: handle, handle: actor.handle, displayName: actor.displayName }))
  })
  const one = handles.length === 1
  return [{ code: 'MENTION_UNMATCHED',
    message: `Saved, but ${list(handles.map(handle => `@${handle}`))} ${one ? 'matches no one, so it notifies' : 'match no one, so they notify'} nobody.`
      + suggestions.map(({ handle, displayName }) => ` To reach ${displayName}, write @${handle}.`).join(''),
    details: { handles, suggestions } }]
}

/** How long before `now` a machine was last seen, in words; `pardner client people` says it the same way. */
export function ago(at, now) {
  const minutes = Math.round((now - at) / 60000)
  if (minutes < 1) return 'just now'
  if (minutes < 90) return `${minutes} min ago`
  const hours = Math.round(minutes / 60)
  return hours < 48 ? `${hours} h ago` : `${Math.round(hours / 24)} days ago`
}

function offline({ id, displayName, reach: { machines, lastSeenAt } }, now) {
  const seen = Number.isFinite(lastSeenAt)
  const message = machines === 1
    ? `Saved, but the machine ${displayName} uses ${seen ? `was last seen ${ago(lastSeenAt, now)}` : 'is offline'}. It will get this when it reconnects.`
    : `Saved, but none of the ${machines} machines ${displayName} uses is connected${seen ? `; one was last seen ${ago(lastSeenAt, now)}` : ''}. They will get this as they reconnect.`
  return { code: 'RECIPIENT_OFFLINE', message, details: { actorId: id, lastSeenAt: seen ? new Date(lastSeenAt).toISOString() : null } }
}

/**
 * The warnings for a saved message. `board` is the project's Actors, each with its handle, name and, where a client answered,
 * its `reach` (lib/client-people.js actorReach). `now` is the clock `lastSeenAt` is told against.
 */
export function reachWarnings(text, result, board, now = Date.now()) {
  const actors = board.map(actor => ({ ...actor, displayName: clean(actor.displayName) }))
  const notified = recipients(text, result, actors), having = status => notified.filter(actor => actor.reach?.status === status)
  const unknown = having('unknown'), names = list(unknown.map(actor => actor.displayName))
  return [
    ...unmatched(text, actors),
    ...having('none').map(({ id, displayName }) => ({ code: 'RECIPIENT_HAS_NO_MACHINE',
      message: `Saved, but ${displayName} has no machine in this project now, and can’t get this unless one is added.`, details: { actorId: id } })),
    ...having('offline').map(actor => offline(actor, now)),
    ...(unknown.length ? [{ code: 'RECIPIENT_UNKNOWN',
      message: `Saved, but Pardner can’t get an answer from the computer that hosts this project, so it can’t tell whether ${list(unknown.map(actor => actor.displayName), 'or')} is online. `
        + `${names} will get this once this computer and theirs are both connected.`, details: { actorIds: unknown.map(actor => actor.id) } }] : []),
  ]
}
