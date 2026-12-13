import { requireValue } from './workspace-schema.js'

const PAGE_SIZE = 12
const EXCERPT = 360

// These are retrieval hints, never a verdict on which instruction is in force.
// Preserve the original words, author and revision, including competing directions.
function topic(comment, handoffs, mentions, assignee) {
  if (comment.todo) return comment.todo.completion ? 'completed request' : 'open request'
  const text = comment.content
  if (/\b(correction|corrected|supersed\w*|retract\w*|instead|disregard|replaces?)\b/i.test(text)) return 'possible correction'
  if (handoffs.has(comment.id) || /\b(hand[ -]?off|handing (?:this |it )?off)\b/i.test(text)) return 'handoff'
  if (mentions.has(comment.id) || (assignee && text.trimStart().toLowerCase().startsWith(assignee.toLowerCase() + ','))) return 'directed comment'
  if (/\b(decision|decide|choose|approval|approve|sign[- ]off|blocked|hold off|do not|must)\b/i.test(text)) return 'decision cue'
  if (/\b(evidence|verified|tested|untested|passed|failed|rehearsed|fingerprint|artifact)\b|https?:\/\//i.test(text)) return 'evidence cue'
  return 'comment'
}

function excerpt(value, key = 'text') {
  const text = typeof value === 'string' ? value : JSON.stringify(value)
  return text.length <= EXCERPT ? { [key]: text } : { [key]: text.slice(0, EXCERPT).toWellFormed() + '…', truncated: true }
}

function sources(context, events) {
  const priority = [], highlighted = [], rest = []
  const handoffs = new Set(context.history.filter(e => e.type === 'task.handoff').map(e => e.result?.commentId))
  const mentions = new Set(context.mentions.map(m => m.commentId))
  for (const [field, choices] of Object.entries(context.conflicts)) {
    for (const choice of choices) priority.push({ kind: 'field conflict', field, actorId: choice.actorId,
      revision: choice.operationId, timestamp: choice.timestamp, ...excerpt(choice.value) })
  }
  for (const conflict of context.integrityConflicts) {
    for (const event of conflict.variants) priority.push({ kind: 'operation conflict', ...excerpt(conflict.requestId, 'requestId'),
      actorId: event.actorId, revision: event.operationId, timestamp: event.timestamp, ...excerpt(event.type) })
  }
  for (const c of context.comments) {
    if (c.conflicts.length) {
      for (const choice of c.conflicts) priority.push({ kind: 'comment conflict', commentId: c.id, actorId: choice.actorId,
        ...(c.todo ? { assignee: c.todo.assignee } : {}),
        revision: choice.operationId, timestamp: choice.timestamp, ...excerpt(choice.value) })
      continue
    }
    const kind = topic(c, handoffs, mentions, context.conflicts.assignee ? null : context.task.assignee)
    const entry = { kind, commentId: c.id, actorId: c.actorId, revision: c.revisionId,
      timestamp: events.get(c.revisionId)?.timestamp ?? c.timestamp, ...excerpt(c.content),
      ...(c.todo ? { assignee: c.todo.assignee } : {}) }
    if (kind === 'open request') priority.push(entry)
    else if (kind === 'comment' || kind === 'completed request') rest.push(entry)
    else highlighted.push(entry)
  }
  for (const event of context.history) {
    if (event.type !== 'task.link-commit') continue
    const commit = event.payload.commit
    if (typeof commit?.hash !== 'string' || typeof commit.message !== 'string') continue
    highlighted.push({ kind: 'linked commit', actorId: event.actorId, timestamp: event.timestamp,
      revision: event.operationId, ...excerpt(commit.hash, 'hash'), ...excerpt(commit.message) })
  }
  for (const issue of context.issues) {
    for (const revision of issue.revisions) {
      const event = events.get(revision)
      highlighted.push({ kind: 'linked issue', actorId: event?.actorId, timestamp: event?.timestamp, revision, ...excerpt(issue.url) })
    }
  }
  // Newer evidence is easier to find, but no older item is marked resolved by recency.
  highlighted.sort((a, b) => (b.timestamp ?? '').localeCompare(a.timestamp ?? ''))
  return { items: [...priority, ...highlighted, ...rest.reverse()], highlights: priority.length + highlighted.length }
}

export function taskBrief(context, flags) {
  const { task, revisions, conflicts, boardVersion } = context
  const offset = Number(flags.offset ?? 0)
  requireValue(Number.isSafeInteger(offset) && offset >= 0 && String(offset) === (flags.offset ?? '0'), 'Supply a non-negative integer for --offset')
  requireValue(!offset || flags.after, 'Use --after with the boardVersion from the first brief page')
  const events = new Map(context.history.map(e => [e.operationId, e]))
  const { items, highlights } = sources(context, events)
  requireValue(offset <= items.length, 'Offset exceeds the number of sources')
  // Stop at the end of the highlights on the first page. All other discussion remains reachable.
  const end = Math.min(offset + PAGE_SIZE, offset === 0 && highlights ? highlights : items.length)
  const fields = {}
  for (const field of ['title', 'description', 'assignee', 'outcome']) {
    const [revision] = revisions[field]
    fields[field] = conflicts[field] ? { alternatives: conflicts[field].length }
      : { ...(task[field] == null ? { value: null } : excerpt(task[field], 'value')), revision, actorId: events.get(revision)?.actorId }
  }
  const openRequests = context.comments.filter(c => c.todo && !c.todo.completion).length
  const warnings = []
  if (context.unreadable?.length) warnings.push('Some records could not be read. Inspect the full record before acting.')
  if (!task.description) warnings.push('No description supplied.')
  if (!openRequests) warnings.push('No open to-do. Check the discussion for next steps.')
  if (!task.assignee && !conflicts.assignee) warnings.push('No task assignee.')
  if (!context.evidence.length && !context.issues.length) warnings.push('No commit or issue linked. Check the discussion for evidence.')
  if (context.evidence.length > 1) warnings.push('Multiple linked revisions. Check corrections before choosing one.')
  if (Object.keys(conflicts).length || context.integrityConflicts.length || context.comments.some(c => c.conflicts.length)) {
    warnings.push('Unresolved record conflicts. Check all alternatives before acting.')
  }
  const directions = items.filter(item => item.kind === 'directed comment')
  if (new Set(directions.map(item => item.actorId)).size > 1) {
    warnings.push('Multiple Actors addressed someone in the discussion. Compare their instructions and ask for a decision if they conflict.')
  }
  const nextOffset = end < items.length ? end : null
  if (end < highlights) warnings.push('More highlighted sources remain. Check the next page before acting.')
  const brief = {
    taskId: task.id, boardVersion, state: task.state, fields, openRequests, warnings,
    guidance: 'Quotes are selected by record type and wording. Recency does not resolve a decision.',
    sources: items.slice(offset, end), offset, total: items.length, highlights, nextOffset,
    ...(nextOffset !== null ? { next: `pardner brief ${task.id} --offset ${nextOffset} --after ${boardVersion}` } : {}),
    full: `pardner show ${task.id} --after ${boardVersion}`,
  }
  return { ...brief, listing: renderBrief(brief) }
}

function renderBrief(brief) {
  const { taskId, state, fields, openRequests, warnings, sources, offset, total } = brief
  const field = (name, fallback) => {
    const f = fields[name]
    return f.alternatives ? `[${f.alternatives} alternatives]` : f.value ? `${f.value}  [${f.actorId ?? 'unknown'} · ${f.revision?.slice(0, 12) ?? 'no revision'}]` : fallback
  }
  const lines = [
    `${field('title', 'Untitled')} · ${taskId} · ${state}`,
    field('description', ''), `Assigned to ${field('assignee', 'nobody')} · ${openRequests} open request${openRequests === 1 ? '' : 's'}`,
    ...(state === 'ended' ? [`Outcome ${field('outcome', 'unknown')}`] : []),
    ...warnings, brief.guidance, '',
  ]
  for (const item of sources) {
    lines.push([item.kind, item.field, item.actorId, item.assignee && '→ ' + item.assignee, item.timestamp,
      item.commentId, item.requestId, item.revision?.slice(0, 12)].filter(Boolean).join(' · '),
      `  ${item.hash ? item.hash + ' ' : ''}${item.text.replaceAll('\n', '\n  ')}`)
  }
  lines.push('', `Showing ${sources.length} of ${total} sources (offset ${offset}). Long excerpts end in …`)
  if (brief.next) lines.push(`More sources  ${brief.next}`)
  lines.push(`Full record  ${brief.full}`, '')
  return lines.join('\n').replace(/[\u0000-\u0009\u000b-\u001f\u007f-\u009f]/g, ' ')
}
