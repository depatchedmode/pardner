import { getObjectId } from '@automerge/automerge'
import {
  RECORDS, TASK_FIELDS, OperationError, actorRecord, boardActors, canonical, checkActorNames, checkRevisions, commentAlternatives, commentDeleted,
  digest, fieldKey, identifier, issueLinkIndex, issueLinkKey, issueReference, linkActive, linkAlternatives, normalizeFields, normalizeRecordFields, object, operationEvents, pickupProblem, plain, receiptKey,
  recordAlternatives, recordId, recordOf, recordState, recordValues, requireValue, resolveActor, supersededRevisionKey, taskAlternatives, taskState,
  storedRecord, taskRecord, taskView, text, todoCompletions, veinLinkKey,
} from './workspace-schema.js'
import { storageValue } from './workspace-values.js'
import { operationFingerprint, storedOperationId } from './operation-identity.js'

const register = (value, event, extra = {}) => ({
  value: plain(value), operationId: event.operationId, actorId: event.actorId,
  replicaId: event.replicaId, timestamp: event.timestamp, ...extra,
})

function newTaskValues(doc, fields, event) {
  const values = normalizeFields(doc, {
    description: '', priority: 'p2', outcome: null, assignee: null,
    tags: [], order: Date.parse(event.timestamp), type: 'task', ...fields,
  })
  text(values.title, 'Title')
  return values
}

function supersedeRevisions(draft, field, revisions) {
  for (const revision of revisions) draft.supersededRevisions[supersededRevisionKey(field, revision)] = true
}

function branchOrigins(choices) {
  const branchBaseIds = [...new Set(choices.flatMap(record => record.branchBaseIds ?? []))].sort()
  return branchBaseIds.length ? { branchBaseIds } : {}
}

function mentionedActors(doc, message) {
  const handles = new Set([...message.matchAll(/@([A-Za-z][A-Za-z0-9_-]*)/g)].map(match => match[1].toLowerCase()))
  return boardActors(doc).filter(actor => handles.has(actor.handle)).map(actor => actor.id).sort()
}

function commentParts(doc, taskId, message, event, recipient = null, commentId = recordId('comment', event.operationId)) {
  text(message, 'Comment')
  const recipients = [...new Set([...mentionedActors(doc, message), ...(recipient ? [recipient] : [])])].sort()
  const body = register(message, event, { mentionedActorIds: recipients })
  const mentions = recipients.map(toActorId => {
    const key = digest(canonical([commentId, toActorId]))
    return { id: `mention-${key}`, idempotency_key: key, taskId, commentId, toActorId,
      fromActorId: event.actorId, operationId: event.operationId, timestamp: event.timestamp,
      commentDigest: digest(message) }
  })
  return { commentId, body, mentions }
}

function writeComment(draft, taskId, parts, event, assignedTo = null) {
  draft.comments[parts.commentId] = storageValue({
    id: parts.commentId, taskId, actorId: event.actorId, created_at: event.timestamp, ...(assignedTo ? { assignedTo } : {}),
  })
  draft.commentBodies[parts.commentId] = storageValue(parts.body)
  writeMentions(draft, parts.mentions)
}

function writeMentions(draft, mentions) {
  for (const mention of mentions) {
    if (!Object.hasOwn(draft.mentions, mention.id)) draft.mentions[mention.id] = storageValue(mention)
  }
}

function existingComment(doc, commentId) {
  identifier(commentId, 'Comment ID')
  const comment = Object.hasOwn(doc.comments, commentId) ? plain(doc.comments[commentId]) : null
  requireValue(comment && !commentDeleted(doc, commentId), `Comment not found: ${commentId}`, 'NOT_FOUND')
  return comment
}

function prepareActor(doc, payload, event) {
  const actor = actorRecord(payload)
  checkActorNames(boardActors(doc), actor)
  return { result: { actorId: actor.id }, change: draft => { draft.actors[actor.id] = storageValue(actor) } }
}

function prepareCreate(doc, payload, event) {
  const taskId = recordId('task', event.operationId)
  const { veinIds = [], ...fields } = object(payload, 'Task fields')
  requireValue(Array.isArray(veinIds), 'veinIds must be a list of vein IDs')
  const veins = [...new Set(veinIds)].map(veinId => recordOf(doc, 'vein', veinId).id)
  const values = newTaskValues(doc, fields, event)
  return { taskId, records: [taskId, ...veins], result: { taskId, ...(veins.length ? { veinIds: veins } : {}) },
    changes: createdChanges(values),
    change: draft => {
      writeRecord(draft, 'task', taskId, values, event)
      for (const veinId of veins) draft.veinLinks[veinLinkKey(taskId, veinId)] = storageValue(register(true, event))
    } }
}

/**
 * Writes a new record of `kind` and one register per field. `record` adds to the record itself (a branch's parent);
 * `origin` is carried by every field register (a branch's base).
 */
function writeRecord(draft, kind, id, values, event, { record = {}, origin = {}, outcomeReason } = {}) {
  const { collection, container } = RECORDS[kind]
  draft[collection][id] = storageValue({ id, actorId: event.actorId, created_at: event.timestamp, ...record })
  for (const [field, value] of Object.entries(values)) {
    const extra = field === 'outcome' && outcomeReason ? { ...origin, reason: outcomeReason } : origin
    draft[container][fieldKey(id, field)] = storageValue(register(value, event, extra))
  }
}

function newRecordValues(doc, kind, fields) {
  const values = normalizeRecordFields(doc, kind, { description: '', outcome: null, ...fields })
  text(values.title, 'Title')
  return values
}

const createdChanges = values => Object.entries(values).map(([field, value]) => ({ field, old: null, new: value }))

/** Each field update of record `id`, with the revisions it retires and the branch bookkeeping it carries over from them. */
function recordChanges(doc, kind, id, updates, expected, allowConflict = false, reason) {
  if (reason !== undefined) {
    requireValue(updates.outcome, 'A verdict reason requires an outcome')
    text(reason, 'Verdict reason')
  }
  const current = recordState(doc, kind, id).record
  requireValue(Object.keys(updates).length > 0, `Supply at least one ${kind} field`)
  return Object.entries(updates).map(([field, value]) => {
    const choices = recordAlternatives(doc, kind, id, field)
    const revisions = choices.map(record => record.operationId)
    checkRevisions(revisions, expected?.[field], allowConflict)
    return { field, old: current[field], new: value, ...(field === 'outcome' && reason ? { reason } : {}), revisions, origin: branchOrigins(choices) }
  })
}

function writeRecordFields(draft, kind, id, changes, event) {
  for (const change of changes) {
    const key = fieldKey(id, change.field)
    draft[RECORDS[kind].container][key] = storageValue(register(change.new, event, { ...change.origin, ...(change.reason ? { reason: change.reason } : {}) }))
    supersedeRevisions(draft, key, change.revisions)
  }
}

function prepareGoalCreate(doc, payload, event) {
  const goalId = recordId('goal', event.operationId)
  const values = newRecordValues(doc, 'goal', payload)
  return { records: [goalId], result: { goalId }, changes: createdChanges(values), change: draft => writeRecord(draft, 'goal', goalId, values, event) }
}

function prepareVeinCreate(doc, payload, event) {
  const { goal, ...fields } = object(payload, 'Vein fields')
  requireValue(Boolean(goal) !== Object.hasOwn(fields, 'goalId'), 'Every vein pursues a goal: supply goalId or a new goal', 'GOAL_REQUIRED')
  const veinId = recordId('vein', event.operationId)
  const newGoal = goal ? { goalId: recordId('goal', event.operationId), values: newRecordValues(doc, 'goal', object(goal, 'Goal')) } : null
  const values = newGoal ? { ...newRecordValues(doc, 'vein', fields), goalId: newGoal.goalId } : newRecordValues(doc, 'vein', fields)
  return { records: [veinId, values.goalId], result: { veinId, goalId: values.goalId, ...(newGoal ? { createdGoal: true } : {}) },
    changes: createdChanges(values),
    change: draft => {
      if (newGoal) writeRecord(draft, 'goal', newGoal.goalId, newGoal.values, event)
      writeRecord(draft, 'vein', veinId, values, event)
    } }
}

function recordEdit(kind, resolving = false) {
  const key = `${kind}Id`
  return (doc, payload, event) => {
    const id = recordOf(doc, kind, payload[key]).id
    if (resolving) requireValue(RECORDS[kind].fields.includes(payload.field), `Choose a valid ${kind} field to resolve`)
    const updates = normalizeRecordFields(doc, kind, resolving ? { [payload.field]: payload.value } : payload.updates)
    const expected = resolving ? { [payload.field]: payload.expectedRevisions } : payload.expectedRevisions
    const changes = recordChanges(doc, kind, id, updates, expected, resolving, payload.reason)
    // A vein's goal move belongs to every goal it may leave and the goal it joins.
    const goals = Object.hasOwn(updates, 'goalId') ? [...recordValues(doc, kind, id, 'goalId'), updates.goalId] : []
    return { records: [id, ...goals], result: { [key]: id }, changes, change: draft => writeRecordFields(draft, kind, id, changes, event) }
  }
}

function linkChange(linking) {
  return (doc, payload, event) => {
    const taskId = taskRecord(doc, payload.taskId).id
    const veinId = recordOf(doc, 'vein', payload.veinId).id
    const links = linkAlternatives(doc, taskId, veinId)
    const revisions = links.map(record => record.operationId)
    if (!linking) {
      requireValue(linkActive(links), 'This task is not part of that vein', 'NOT_FOUND')
      checkRevisions(revisions, payload.expectedRevisions, true)
    }
    const key = veinLinkKey(taskId, veinId)
    return { taskId, records: [taskId, veinId], result: { taskId, veinId }, change: draft => {
      draft.veinLinks[key] = storageValue(register(linking, event))
      supersedeRevisions(draft, key, revisions)
    } }
  }
}

/** Linking adds a revision and retires none, so it reads none of them. */
function prepareIssueLink(doc, payload) {
  const taskId = taskRecord(doc, payload.taskId).id
  const issue = issueReference(payload)
  // Setting a key on a stored text raises nothing and keeps nothing: never acknowledge a link that was not stored.
  if (typeof getObjectId(doc.operations) !== 'string') throw new TypeError('The board’s operations are not a map')
  return { taskId, result: { taskId, ...issue }, change: () => {} }
}

/** Unlinking retires every link revision the board holds now, so it must find all of them. */
function prepareIssueUnlink(doc, payload, event, { issueLinkKeys }) {
  const taskId = taskRecord(doc, payload.taskId).id
  const issue = issueReference(payload)
  const key = issueLinkKey(taskId, issue)
  const links = issueLinkIndex(doc, issueLinkKeys() ?? undefined)[taskId] ?? []
  const revisions = links.find(link => issueLinkKey(taskId, link) === key)?.revisions ?? []
  requireValue(revisions.length > 0, 'This task is not linked to that issue', 'NOT_FOUND')
  checkRevisions(revisions, payload.expectedRevisions, true)
  return { taskId, result: { taskId, ...issue }, change: draft => supersedeRevisions(draft, key, revisions) }
}

function taskEdit(doc, payload, event, updates, expected, resolveField = null) {
  const taskId = payload.taskId
  const changes = recordChanges(doc, 'task', taskId, updates, expected, resolveField !== null, payload.reason)
  return { taskId, result: { taskId }, changes, change: draft => writeRecordFields(draft, 'task', taskId, changes, event) }
}

function prepareUpdate(doc, payload, event) {
  return taskEdit(doc, payload, event, normalizeFields(doc, payload.updates), payload.expectedRevisions)
}

function prepareResolve(doc, payload, event) {
  const { taskId, field, expectedRevisions } = payload
  requireValue(TASK_FIELDS.includes(field), 'Choose a valid task field to resolve')
  return taskEdit(doc, payload, event, normalizeFields(doc, { [field]: payload.value }), { [field]: expectedRevisions }, field)
}

function taskChangeWithComment(doc, payload, event, recipient, updates, message) {
  const { taskId, expectedRevisions } = payload
  const changes = recordChanges(doc, 'task', taskId, updates, expectedRevisions)
  const parts = commentParts(doc, taskId, message, event, recipient)
  return { taskId, result: { taskId, commentId: parts.commentId, mentionIds: parts.mentions.map(mention => mention.id) }, changes,
    change: draft => {
      writeRecordFields(draft, 'task', taskId, changes, event)
      writeComment(draft, taskId, parts, event)
    } }
}

function prepareHandoff(doc, payload, event) {
  const recipient = resolveActor(doc, payload.to)
  return taskChangeWithComment(doc, payload, event, recipient.id, { assignee: recipient.id }, payload.message)
}

function prepareTodoComplete(doc, payload, event) {
  const comment = existingComment(doc, payload.commentId)
  requireValue(comment.assignedTo, 'This comment is not a to-do', 'NOT_FOUND')
  requireValue(!todoCompletions(doc, comment.id).length, 'This to-do is already complete', 'ALREADY_COMPLETED')
  const { operationId, actorId, timestamp } = event
  return { taskId: comment.taskId, result: { taskId: comment.taskId, commentId: comment.id },
    change: draft => { draft.todoCompletions[comment.id] = storageValue({ operationId, actorId, timestamp }) } }
}

function prepareComment(doc, payload, event) {
  taskRecord(doc, payload.taskId)
  const assignee = event.type === 'todo.add' ? resolveActor(doc, payload.to).id : null
  const parts = commentParts(doc, payload.taskId, payload.text, event, assignee)
  return { taskId: payload.taskId, result: { taskId: payload.taskId, commentId: parts.commentId, mentionIds: parts.mentions.map(mention => mention.id) },
    change: draft => writeComment(draft, payload.taskId, parts, event, assignee) }
}

function prepareCommentEdit(doc, payload, event) {
  const comment = existingComment(doc, payload.commentId)
  requireValue(!comment.assignedTo, 'Assigned to-dos keep their original request', 'FORBIDDEN')
  requireValue(comment.actorId === event.actorId, 'Only the comment author may edit or resolve it', 'FORBIDDEN')
  const choices = commentAlternatives(doc, comment.id)
  checkRevisions(choices.map(record => record.operationId), payload.expectedRevisions, event.type === 'comment.resolve')
  const parts = commentParts(doc, comment.taskId, payload.text, event, null, comment.id)
  return { taskId: comment.taskId, result: { taskId: comment.taskId, commentId: comment.id },
    change: draft => {
      draft.commentBodies[comment.id] = storageValue(parts.body)
      supersedeRevisions(draft, comment.id, choices.map(record => record.operationId))
      writeMentions(draft, parts.mentions)
    } }
}

function prepareCommentDelete(doc, payload, event) {
  const comment = existingComment(doc, payload.commentId)
  requireValue(!comment.assignedTo, 'Assigned to-dos keep their original request', 'FORBIDDEN')
  requireValue(comment.actorId === event.actorId, 'Only the comment author may delete it', 'FORBIDDEN')
  checkRevisions(commentAlternatives(doc, comment.id).map(record => record.operationId), payload.expectedRevisions)
  return { taskId: comment.taskId, result: { taskId: comment.taskId, commentId: comment.id },
    change: draft => { draft.deletedComments[comment.id] = true } }
}

function prepareRead(doc, payload, event) {
  taskRecord(doc, payload.taskId)
  requireValue(Array.isArray(payload.comments), 'Supply the observed comment revisions')
  const receipts = payload.comments.map(value => {
    object(value, 'Comment receipt')
    identifier(value.commentId, 'Comment ID')
    identifier(value.revisionId, 'Comment revision')
    const comment = doc.comments[value.commentId] ? plain(doc.comments[value.commentId]) : null
    const operation = doc.operations[value.revisionId] ? plain(doc.operations[value.revisionId]) : null
    requireValue(comment?.taskId === payload.taskId && operation?.result?.commentId === value.commentId,
      'A read receipt must refer to an observed revision of this task’s comment')
    return { key: receiptKey(event.actorId, value.commentId, value.revisionId),
      value: { actorId: event.actorId, commentId: value.commentId, revisionId: value.revisionId } }
  })
  // Each revision once, so the count of receipts the operation reports is the number it writes.
  requireValue(new Set(receipts.map(receipt => receipt.key)).size === receipts.length, 'Name each observed comment revision once')
  return { taskId: payload.taskId, result: { taskId: payload.taskId, receipts: receipts.length },
    change: draft => { for (const receipt of receipts) draft.readReceipts[receipt.key] = storageValue(receipt.value) } }
}

function preparePickup(doc, payload, event) {
  const problem = pickupProblem(payload)
  requireValue(!problem, problem)
  const { mentionId, action, pickupId = event.operationId } = payload
  const { taskId, commentId, toActorId } = storedRecord(doc, 'mention', 'mentions', mentionId)
  taskRecord(doc, taskId)
  requireValue(storedRecord(doc, 'comment', 'comments', commentId).taskId === taskId &&
    mentionId === `mention-${digest(canonical([commentId, toActorId]))}`, 'Invalid mention target')
  if (action === 'start') {
    requireValue(!commentDeleted(doc, commentId) && commentAlternatives(doc, commentId).some(body => body.mentionedActorIds.includes(toActorId)),
      'This mention is no longer active')
  } else {
    const start = storedRecord(doc, 'operation', 'operations', pickupId)
    requireValue(start.type === 'mention.pickup' && start.payload.action === 'start' && start.payload.mentionId === mentionId,
      'The pickup must refer to this mention')
  }
  // The event itself is the entire declaration. Nothing to lock, replace or expire.
  return { taskId, result: { taskId, commentId, mentionId, toActorId, pickupId }, change: () => {} }
}

function prepareCommit(doc, payload) {
  taskRecord(doc, payload.taskId)
  object(payload.commit, 'Commit')
  requireValue(typeof payload.commit.hash === 'string' && /^[a-f0-9]{7,40}$/i.test(payload.commit.hash), 'Supply a git commit hash')
  text(payload.commit.message, 'Commit message')
  return { taskId: payload.taskId, result: { taskId: payload.taskId, commitHash: payload.commit.hash }, change: () => {} }
}

function prepareBranch(doc, payload, event) {
  const context = taskState(doc, payload.taskId)
  requireValue(Object.keys(context.conflicts).length === 0, 'Resolve parent task conflicts before branching', 'CONFLICT_REQUIRES_RESOLUTION')
  text(payload.name, 'Branch name')
  const taskId = recordId('task', event.operationId)
  const base = Object.fromEntries(TASK_FIELDS.map(field => [field, context.task[field]]))
  const values = newTaskValues(doc, base, event)
  if (context.task.outcomeReason) base.outcomeReason = context.task.outcomeReason
  const baseId = digest(canonical(base))
  return { taskId: payload.taskId, records: [payload.taskId, taskId], result: { taskId, branchId: taskId, parentId: payload.taskId },
    change: draft => {
      if (!Object.hasOwn(draft.branchBases, baseId)) draft.branchBases[baseId] = storageValue(base)
      // A retried creation may observe another parent state. Keep the matching base
      // with each field revision, independently of the metadata's CRDT winner.
      writeRecord(draft, 'task', taskId, values, event, { record: { branch: { parentId: payload.taskId, name: payload.name } }, origin: { branchBaseIds: [baseId] }, outcomeReason: base.outcomeReason })
    } }
}

function prepareMerge(doc, payload, event) {
  const branch = taskRecord(doc, payload.branchId)
  const { task: branchTask, conflicts } = taskState(doc, payload.branchId)
  requireValue(branch.branch && !branchTask.merged, 'Choose an unmerged branch', 'INVALID_BRANCH')
  const parentId = branch.branch.parentId
  const parent = taskView(doc, parentId)
  requireValue(Object.keys(conflicts).length === 0, 'Resolve branch conflicts before merging', 'CONFLICT_REQUIRES_RESOLUTION')
  const updates = {}
  for (const field of TASK_FIELDS) {
    if (field === 'order') continue
    const [revision] = taskAlternatives(doc, branch.id, field)
    // A reason-only correction is a change to the outcome, including in a three-way merge.
    const comparable = task => field === 'outcome' ? canonical([task.outcome, task.outcomeReason ?? null]) : canonical(task[field])
    const baseValues = revision.branchBaseIds.map(id => comparable(doc.branchBases[id]))
    const branchValue = comparable(branchTask)
    if (baseValues.every(base => branchValue === base)) continue
    const parentValue = comparable(parent)
    requireValue(parentValue === branchValue || baseValues.every(base => parentValue === base),
      `Both the parent and branch changed ${field}; reconcile them before merging`, 'BRANCH_CONFLICT', { field, parent: parent[field], branch: branchTask[field] })
    updates[field] = branchTask[field]
  }
  const changes = Object.keys(updates).length ? recordChanges(doc, 'task', parentId, updates, payload.expectedRevisions, false, updates.outcome ? branchTask.outcomeReason : undefined) : []
  // The branch ends completed, whatever outcomes it held: each of them is retired.
  const branchOutcome = taskAlternatives(doc, branch.id, 'outcome')
  const completed = { field: 'outcome', new: 'completed', revisions: branchOutcome.map(record => record.operationId), origin: branchOrigins(branchOutcome) }
  return { taskId: parentId, records: [parentId, branch.id], result: { taskId: parentId, parentId, branchId: branch.id }, changes,
    change: draft => {
      writeRecordFields(draft, 'task', parentId, changes, event)
      draft.mergedBranches[branch.id] = true
      writeRecordFields(draft, 'task', branch.id, [completed], event)
    } }
}

const handlers = {
  'actor.register': prepareActor, 'task.create': prepareCreate, 'task.update': prepareUpdate,
  'task.resolve': prepareResolve, 'task.handoff': prepareHandoff, 'todo.add': prepareComment, 'todo.complete': prepareTodoComplete,
  'comment.add': prepareComment,
  'comment.edit': prepareCommentEdit, 'comment.resolve': prepareCommentEdit, 'comment.delete': prepareCommentDelete,
  'mention.pickup': preparePickup, 'read.mark': prepareRead, 'task.link-commit': prepareCommit, 'task.branch': prepareBranch, 'task.merge': prepareMerge,
  'goal.create': prepareGoalCreate, 'goal.update': recordEdit('goal'), 'goal.resolve': recordEdit('goal', true),
  'vein.create': prepareVeinCreate, 'vein.update': recordEdit('vein'), 'vein.resolve': recordEdit('vein', true),
  'task.link-vein': linkChange(true), 'task.unlink-vein': linkChange(false),
  'task.link-issue': prepareIssueLink, 'task.unlink-issue': prepareIssueUnlink,
}

export const OPERATION_TYPES = Object.freeze(Object.keys(handlers))
/** Operation types accepted from board/session credentials (Actor registration stays hub/CLI). */
export const BOARD_OPERATION_TYPES = new Set(OPERATION_TYPES.filter(type => type !== 'actor.register'))

/** With no Actors yet, only the Actor being registered can author its registration. */
function operationAuthor(doc, request, payload) {
  if (request.type !== 'actor.register' || Object.keys(doc.actors).length > 0 || !request.actorId) return resolveActor(doc, request.actorId).id
  const { id } = actorRecord(payload)
  requireValue(request.actorId === payload.id, `No Actors exist yet, so the first Actor must author its own registration. Use --actor ${id}`, 'UNKNOWN_ACTOR')
  return id
}

/**
 * What `request` would write to `doc`. `issueLinkKeys` gives the key of every operation that may be an issue link, or
 * null when that is not certain; then every operation is read.
 */
export function prepareOperation(doc, request, { replicaId, timestamp, issueLinkKeys = () => null }) {
  object(request, 'Operation')
  const requestId = identifier(request.operationId, 'Operation ID')
  const payload = plain(object(request.payload, 'Operation payload'))
  const handler = Object.hasOwn(handlers, request.type) ? handlers[request.type] : null
  requireValue(handler, `Unknown operation type: ${request.type}`)
  const actorId = operationAuthor(doc, request, payload)
  const fingerprint = operationFingerprint({ type: request.type, actorId, payload })
  const operationId = storedOperationId(requestId, fingerprint)
  const existing = operationEvents(doc, requestId)
  if (existing.length > 1) {
    throw new OperationError('OPERATION_INTEGRITY_CONFLICT', 'This retry key has multiple acknowledged requests; inspect every variant before continuing',
      { requestId, status: 'unresolved', variants: existing.map(plain) })
  }
  if (existing.some(event => event.fingerprint !== fingerprint)) {
    throw new OperationError('OPERATION_ID_REUSED', 'This operation ID already belongs to a different request')
  }
  if (existing.length) return { event: plain(existing[0]), replayed: true }
  const event = { operationId, requestId, type: request.type, actorId, replicaId, timestamp, fingerprint, payload }
  const prepared = handler(doc, payload, event, { issueLinkKeys })
  if (prepared.taskId) event.taskId = prepared.taskId
  event.recordIds = [...new Set(prepared.records ?? (prepared.taskId ? [prepared.taskId] : []))]
  event.changes = (prepared.changes ?? []).map(({ field, old, new: value, reason }) => ({ field, old, new: value, ...(reason ? { reason } : {}) }))
  event.result = prepared.result
  return { event, replayed: false, change: draft => {
    prepared.change(draft)
    draft.operations[operationId] = storageValue(event)
    draft.operationRequests[requestId] = storageValue(operationId)
  } }
}
