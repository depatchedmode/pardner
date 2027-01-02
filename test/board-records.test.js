import { it } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { setFlagsFromString } from 'node:v8'
import { runInNewContext } from 'node:vm'
import * as A from '@automerge/automerge'
import { runCommand } from '../lib/cli.js'
import { agentGrant, startClientFront } from '../support/client-front.js'
import { reviewView } from '../lib/client-review.js'
import { Workspace } from '../lib/workspace.js'
import { prepareOperation } from '../lib/workspace-commands.js'
import { commentView, containReads, issueLinkIndex, plain, taskState } from '../lib/workspace-schema.js'
import { storageValue } from '../lib/workspace-values.js'
import { BOB, board, run } from '../support/activity-fixture.js'
import { eventually, execute, settled, withHub } from '../support/signed-hub.js'

// Rule: no record on the board can stop a view loading. Any member can write any well-formed data into any record, so
// every read that hands records to the CLI, the hub or the browser reads each one on its own: a record that is not a
// map, or has no ID it can be known by, is left out; a field holding a value of the wrong kind (including a list with an
// element of the wrong kind) reads as that kind's empty value. Each is listed in `unreadable` with the record and the
// field, and nothing on the board is changed. (Top-level keys: test/board-top-level.test.js.)

/** The kind of each field of each stored record, as the views read it: an independent statement of lib/workspace-schema.js SHAPES. */
const RECORDS = {
  actor: { map: 'actors', fields: { id: 'key', handle: 'text', kind: 'text', displayName: 'text' } },
  task: { map: 'threads', fields: { id: 'text', actorId: 'text', created_at: 'text', branch: 'branch' } },
  goal: { map: 'threads', fields: { id: 'text', actorId: 'text', created_at: 'text' } },
  vein: { map: 'threads', fields: { id: 'text', actorId: 'text', created_at: 'text' } },
  comment: { map: 'comments', fields: { id: 'key', taskId: 'text', actorId: 'text', created_at: 'text', assignedTo: 'text' } },
  mention: { map: 'mentions', fields: { id: 'key', idempotency_key: 'text', taskId: 'text', commentId: 'text', toActorId: 'text', fromActorId: 'text', operationId: 'text', timestamp: 'text', commentDigest: 'text' } },
  operation: { map: 'operations', fields: { operationId: 'key', requestId: 'text', type: 'text', actorId: 'text', replicaId: 'text', timestamp: 'text', fingerprint: 'text', payload: 'map', taskId: 'text', recordIds: 'texts', changes: 'changes', result: 'map' } },
  readReceipt: { map: 'readReceipts', fields: { actorId: 'text', commentId: 'text', revisionId: 'text' } },
}
/** Each revision (one value of a record's field) and what it holds besides its value. */
const REVISION = { operationId: 'key', actorId: 'text', replicaId: 'text', timestamp: 'text', branchBaseIds: 'texts' }
const REVISIONS = {
  task: { map: 'threadFields', values: { title: 'text', description: 'text', outcome: 'outcome', priority: 'text', assignee: 'textOrNull', tags: 'texts', order: 'number', type: 'text' } },
  goal: { map: 'threadFields', values: { title: 'text', description: 'text', outcome: 'outcome' } },
  vein: { map: 'threadFields', values: { title: 'text', description: 'text', outcome: 'outcome', goalId: 'text' } },
  comment: { map: 'commentBodies', values: { text: 'text' }, also: { mentionedActorIds: 'texts' } },
  link: { map: 'veinLinks', values: { value: 'boolean' } },
}
/** Values of the wrong kind for each kind. */
const WRONG = {
  key: [null, 7, ['x'], { x: 1 }],
  text: [null, 7, ['x'], { x: 1 }, true],
  outcome: ['failed', ['completed'], 7],
  textOrNull: [7, ['x'], { x: 1 }],
  number: ['seven', null, [7], { x: 1 }],
  boolean: ['yes', 1, null],
  texts: [7, 'a', { x: 1 }, [7], ['a', null]],
  map: [7, 'a', ['x'], null],
  changes: [7, [7], [{ field: 7 }]],
  branch: [7, { parentId: 7, name: 'x' }],
}
const NOT_MAPS = [null, 7, 'not a record', ['x']]

/** What each view hands out: every field the CLI, the hub or the browser reads, with its kind (`?`: may be absent). */
const VIEWS = {
  actor: { id: 'text', handle: 'text', kind: 'text', displayName: 'text' },
  task: { id: 'text', title: 'text', description: 'text', outcome: 'outcome', priority: 'text', assignee: 'textOrNull', tags: 'texts', order: 'number', type: 'text',
    state: 'text', hasVerdictOutcome: 'boolean', created_at: 'text', updated_at: 'text', created_by: 'text', veinIds: 'texts?', issues: 'list?', revisions: 'revisions?', conflicts: 'map?', branch_of: 'text?', branch_name: 'text?', merged: 'boolean?' },
  goal: { id: 'text', title: 'text', description: 'text', outcome: 'outcome', state: 'text', created_at: 'text', updated_at: 'text', created_by: 'text', revisions: 'revisions?', conflicts: 'map?' },
  vein: { id: 'text', title: 'text', description: 'text', outcome: 'outcome', state: 'text', goalId: 'text', created_at: 'text', updated_at: 'text', created_by: 'text', goalIds: 'texts', taskIds: 'texts',
    readyForVerdict: 'boolean', revisions: 'revisions?', conflicts: 'map?' },
  comment: { id: 'text', taskId: 'text', actorId: 'text', content: 'text', timestamp: 'text', revisionId: 'text', editedBy: 'text', deleted: 'boolean', revisionIds: 'texts', conflicts: 'list', unreadRevisionIds: 'texts?', todo: 'map?' },
  mention: { id: 'text', taskId: 'text', commentId: 'text', toActorId: 'text', fromActorId: 'text', operationId: 'text', timestamp: 'text' },
  operation: { operationId: 'text', requestId: 'text', type: 'text', actorId: 'text', replicaId: 'text', timestamp: 'text', fingerprint: 'text', payload: 'map', taskId: 'text?',
    recordIds: 'texts', changes: 'list', result: 'map' },
  readReceipt: { actorId: 'text', commentId: 'text', revisionId: 'text' },
  contextVein: { id: 'text', title: 'text', outcome: 'outcome', goalId: 'text', linkRevisions: 'texts' },
  commit: { hash: 'text', message: 'text' },
}
const isMap = value => value !== null && typeof value === 'object' && !Array.isArray(value)
const IS = {
  // An integer JSON cannot hold is handed out as its exact digits (test/entry-failures.test.js).
  text: value => typeof value === 'string', textOrNull: value => value === null || typeof value === 'string', number: value => Number.isFinite(value) || /^-?\d+$/.test(value),
  outcome: value => value === null || ['completed', 'dead-end', 'abandoned'].includes(value),
  boolean: value => typeof value === 'boolean',
  texts: value => Array.isArray(value) && value.every(item => typeof item === 'string'), list: Array.isArray, map: isMap,
  revisions: value => isMap(value) && Object.values(value).every(IS.texts),
}

function wellKinded(view, record, label) {
  assert.ok(isMap(record), `${label}: a ${view} that is not a map was handed out: ${JSON.stringify(record)}`)
  for (const [field, spec] of Object.entries(VIEWS[view])) {
    const optional = spec.endsWith('?'), kind = optional ? spec.slice(0, -1) : spec
    if (optional && record[field] === undefined) continue
    assert.ok(IS[kind](record[field]), `${label}: ${view} ${field} handed out as ${JSON.stringify(record[field])}`)
  }
}

/** Every record each read hands out is of the kinds the views read. */
function checkViews({ snapshot, contexts, actors }, label) {
  const collections = { actors: 'actor', tasks: 'task', goals: 'goal', veins: 'vein', comments: 'comment', mentions: 'mention', operations: 'operation', readReceipts: 'readReceipt' }
  for (const [name, view] of Object.entries(collections)) {
    assert.ok(isMap(snapshot[name]), `${label}: the snapshot's ${name} is not a map`)
    for (const [id, record] of Object.entries(snapshot[name])) wellKinded(view, record, `${label} (snapshot ${name} ${id})`)
  }
  for (const actor of actors) wellKinded('actor', actor, `${label} (Actors)`)
  for (const [read, context] of contexts) {
    const where = `${label} (${read})`
    if (context.task) wellKinded('task', context.task, where)
    if (context.goal) wellKinded('goal', context.goal, where)
    if (context.vein) wellKinded('vein', context.vein, where)
    for (const comment of context.comments ?? []) wellKinded('comment', comment, where)
    for (const mention of context.mentions ?? []) wellKinded('mention', mention, where)
    for (const event of context.history ?? []) wellKinded('operation', event, where)
    for (const commit of context.evidence ?? []) wellKinded('commit', commit, where)
    for (const vein of read === 'taskContext' ? context.veins : []) wellKinded('contextVein', vein, where)
    for (const vein of read === 'goalContext' ? context.veins : []) wellKinded('vein', vein, where)
    for (const task of context.tasks ?? []) wellKinded('task', task, where)
    assert.ok(IS.revisions(context.revisions), `${where}: revisions handed out as ${JSON.stringify(context.revisions)}`)
  }
}

/** A board with one of every record, each written by the real write path. */
function populated() {
  let { doc } = board()
  const step = (request, actorId = 'alice') => { const result = run(doc, { actorId, ...request }); doc = result.doc; return result.event }
  const { taskId } = step({ type: 'task.create', payload: { title: 'Still here', tags: ['one'] } }).result
  const handoff = step({ type: 'task.handoff', payload: { taskId, to: 'bob', message: 'Over to @builder', expectedRevisions: { assignee: taskState(doc, taskId).revisions.assignee } } })
  const { commentId, mentionIds: [mentionId] } = handoff.result
  step({ type: 'read.mark', payload: { taskId, comments: [{ commentId, revisionId: commentView(doc, commentId).revisionId }] } })
  step({ type: 'task.link-commit', payload: { taskId, commit: { hash: 'abc1234def', message: 'Implement it' } } })
  const { goalId } = step({ type: 'goal.create', payload: { title: 'A goal' } }).result
  const { veinId } = step({ type: 'vein.create', payload: { title: 'A vein', goalId } }).result
  step({ type: 'task.link-vein', payload: { taskId, veinId } })
  const { branchId } = step({ type: 'task.branch', payload: { taskId, name: 'experiment' } }).result
  const receipt = Object.keys(doc.readReceipts)[0]
  const operation = Object.keys(doc.operations).find(key => doc.operations[key].type.toString() === 'task.handoff')
  // Where one record of each kind is stored, and the record it belongs to.
  const ids = { actor: 'bob', task: taskId, goal: goalId, vein: veinId, comment: commentId, mention: mentionId, operation, readReceipt: receipt, link: `${taskId}:${veinId}` }
  return { doc, taskId, goalId, veinId, branchId, commentId, ids }
}

const write = (start, change) => A.change(A.clone(start, { actor: `${BOB}${'41'.repeat(8)}` }), change)
const workspaceOf = doc => new Workspace({ handle: { doc: () => doc }, replicaId: 'replica-test', workspaceId: plain(doc.workspaceId) })
/** Every read of `doc` that hands records out: each must return; a record's own context may be refused only as unreadable. */
function readAll(doc, { taskId, goalId, veinId, branchId }, unreadableRecords, label) {
  const workspace = workspaceOf(doc)
  let snapshot
  assert.doesNotThrow(() => { snapshot = workspace.snapshot() }, label)
  assert.doesNotThrow(() => JSON.stringify(snapshot), label)
  const contexts = []
  for (const [read, kind, id, ...args] of [['taskContext', 'task', taskId, 'alice'], ['taskContext', 'task', branchId], ['goalContext', 'goal', goalId], ['veinContext', 'vein', veinId]]) {
    try { contexts.push([read, workspace[read](id, ...args)]) } catch (error) {
      assert.ok(error.code === 'UNREADABLE' && unreadableRecords.has(`${kind}:${id}`), `${label}: ${read} ${id} failed: ${error.code} ${error.message}`)
    }
  }
  const actors = workspace.actors()
  checkViews({ snapshot, contexts, actors }, label)
  // The review list names Actors and tasks from the board.
  const entries = [...Object.keys(snapshot.actors), 'bob'].flatMap(actorId => [taskId, branchId].map(id => ({ id: `${actorId}:${id}`, kind: 'operation', key: id,
    shows: { actorId, type: 'task.update', taskId: id, timestamp: '2026-11-01T09:00:00.000Z', changes: [] } })))
  const reviewDoc = { ...snapshot, activity: entries, attribution: { machines: {}, summary: {}, review: entries.map(entry => ({ change: 'ab'.repeat(32), entry: entry.id, kind: 'operation', state: 'unattributed', reason: 'missing' })) } }
  let review
  assert.doesNotThrow(() => { review = reviewView(reviewDoc, 'Board') }, label)
  assert.ok(!/content can’t be printed/.test(review.listing), `${label}: the review list could not print an entry`)
  return { snapshot, contexts, actors }
}

const listed = (unreadable, kind, id, field) => unreadable.filter(item => item.kind === kind && item.id === id && (field === undefined || item.field === field))
const shownIn = { actor: 'actors', task: 'tasks', goal: 'goals', vein: 'veins', comment: 'comments', operation: 'operations', readReceipt: 'readReceipts' }

it('the table of field kinds covers every field each record on the board holds', () => {
  const { doc, ids } = populated()
  for (const [kind, { map, fields }] of Object.entries(RECORDS)) {
    // Threads of every kind share one map; each is a thread of the kind its ID prefix names.
    for (const [id, record] of Object.entries(plain(doc[map])).filter(([id]) => map !== 'threads' || id.startsWith(`${kind}-`))) {
      for (const field of Object.keys(record)) assert.ok(Object.hasOwn(fields, field), `${kind} ${id} holds ${field}, which the table does not name`)
    }
  }
  for (const [kind, { map, also = {} }] of Object.entries(REVISIONS)) {
    for (const [key, revision] of Object.entries(plain(doc[map]))) {
      for (const field of Object.keys(revision)) assert.ok(field === 'value' || Object.hasOwn(REVISION, field) || Object.hasOwn(also, field), `${kind} revision ${key} holds ${field}, which the table does not name`)
    }
  }
  assert.equal(Object.keys(ids).length, Object.keys(RECORDS).length + 1)
})

it('every record that is not a map, in every collection, is left out and listed, and every view still reads', () => {
  const start = populated()
  const { doc: original, ids } = start
  // A record added beside the others, and one put in place of a record the board refers to.
  const cases = [{ kind: 'actor', map: 'actors', id: 'bad' }, ...Object.entries(RECORDS).map(([kind, { map }]) => ({ kind, map, id: ids[kind] })),
    { kind: 'link', map: 'veinLinks', id: ids.link }]
  for (const { kind, map, id } of cases) {
    for (const junk of NOT_MAPS) {
      const label = `${map}[${id}] as ${JSON.stringify(junk)}`
      const doc = write(original, draft => { draft[map][id] = storageValue(junk) })
      const { snapshot } = readAll(doc, start, new Set([`${kind}:${id}`]), label)
      assert.ok(listed(snapshot.unreadable, kind, id).length >= 1, `${label}: not listed: ${JSON.stringify(snapshot.unreadable)}`)
      assert.ok(!snapshot.unreadable.some(item => item.kind === 'root'), `${label}: a whole map was listed`)
      if (shownIn[kind]) assert.ok(!Object.hasOwn(snapshot[shownIn[kind]], kind === 'operation' ? plain(original.operations[id]).operationId : id), `${label}: still shown`)
      if (kind === 'link') assert.deepEqual(snapshot.veins[start.veinId].taskIds, [], `${label}: the vein still lists the task`)
      if (kind === 'mention') assert.ok(!Object.hasOwn(snapshot.mentions, id) && Object.keys(snapshot.mentions).length === 1, `${label}: the mention is still shown, or the other is not`)
      // Every other collection still loads.
      for (const name of ['tasks', 'goals', 'veins']) assert.ok(Object.keys(snapshot[name]).length > 0 || (kind === name.slice(0, -1)), `${label}: ${name} no longer load`)
    }
  }
  // Nothing on the board is changed: the record is still there, as written.
  const doc = write(original, draft => { draft.actors.bad = null })
  workspaceOf(doc).snapshot()
  assert.equal(doc.actors.bad, null)
})

it('every field of every record holding a value of the wrong kind reads as its empty value and is listed with its record and field, and every view still reads', () => {
  const start = populated()
  const { doc: original, ids } = start
  for (const [kind, { map, fields }] of Object.entries(RECORDS)) {
    // The branch is the task that has a branch field.
    const id = kind === 'task' ? start.branchId : ids[kind]
    for (const [field, spec] of Object.entries(fields)) {
      for (const junk of WRONG[spec]) {
        const label = `${map}[${id}].${field} as ${JSON.stringify(junk)}`
        const doc = write(original, draft => { draft[map][id][field] = storageValue(junk) })
        const { snapshot } = readAll(doc, start, new Set([`${kind}:${id}`]), label)
        assert.equal(listed(snapshot.unreadable, kind, id, spec === 'key' ? undefined : field).length, 1, `${label}: not listed once with its field: ${JSON.stringify(snapshot.unreadable)}`)
        const key = kind === 'operation' && field !== 'operationId' ? plain(original.operations[id]).operationId : id
        if (shownIn[kind]) assert.equal(Object.hasOwn(snapshot[shownIn[kind]], key), spec !== 'key', `${label}: ${spec === 'key' ? 'shown without its ID' : 'left out'}`)
      }
    }
  }
})

it('every revision of a field, a comment’s text and a vein link holding a value of the wrong kind, or not a map, reads as empty and is listed, and every view still reads', () => {
  const start = populated()
  const { doc: original, ids, taskId, goalId, veinId, commentId } = start
  const owners = { task: taskId, goal: goalId, vein: veinId, comment: commentId, link: ids.link }
  for (const [kind, { map, values, also = {} }] of Object.entries(REVISIONS)) {
    for (const [field, spec] of Object.entries(values)) {
      const key = kind === 'comment' || kind === 'link' ? owners[kind] : `${owners[kind]}:${field}`
      const named = kind === 'link' ? undefined : field
      const cases = [...NOT_MAPS.map(junk => [`as ${JSON.stringify(junk)}`, draft => { draft[map][key] = storageValue(junk) }]),
        ...WRONG[spec].map(junk => [`value as ${JSON.stringify(junk)}`, draft => { draft[map][key].value = storageValue(junk) }]),
        ...Object.entries({ ...REVISION, ...also }).flatMap(([part, partSpec]) => WRONG[partSpec].map(junk => [`${part} as ${JSON.stringify(junk)}`, draft => { draft[map][key][part] = storageValue(junk) }]))]
      for (const [what, change] of cases) {
        const label = `${map}[${key}] ${what}`
        const doc = write(original, change)
        const { snapshot } = readAll(doc, start, new Set(), label)
        assert.ok(listed(snapshot.unreadable, kind, owners[kind], named).length >= 1, `${label}: not listed: ${JSON.stringify(snapshot.unreadable)}`)
        // The record the revision belongs to is still shown.
        if (shownIn[kind]) assert.ok(Object.hasOwn(snapshot[shownIn[kind]], owners[kind]), `${label}: the ${kind} is no longer shown`)
      }
    }
  }
})

it('a null Actor and a task whose tags are a number are named as unreadable, and the task still reads with no tags', () => {
  const start = populated()
  const doc = write(start.doc, draft => { draft.actors.bad = null; draft.threadFields[`${start.taskId}:tags`].value = 7 })
  const workspace = workspaceOf(doc)
  const snapshot = workspace.snapshot()
  assert.ok(!Object.hasOwn(snapshot.actors, 'bad'))
  assert.deepEqual(snapshot.tasks[start.taskId].tags, [])
  assert.deepEqual(snapshot.unreadable.map(({ kind, id, field }) => `${kind} ${id}${field ? ` ${field}` : ''}`).sort(), [`actor bad`, `task ${start.taskId} tags`])
  assert.match(snapshot.unreadable.find(item => item.field === 'tags').reason, /tags is a number \(7\), not a list of text/)
  const context = workspace.taskContext(start.taskId, 'alice')
  assert.deepEqual(context.task.tags, [])
  assert.ok(context.unreadable.some(item => item.kind === 'task' && item.field === 'tags'))
  assert.ok(workspace.actors().every(actor => typeof actor.id === 'string'))
})

it('a write still names an Actor while the board holds an Actor record that is not a map', async () => {
  const start = populated()
  const doc = write(start.doc, draft => { draft.actors.bad = null })
  let current = doc
  const handle = { doc: () => current, documentId: 'board', change: fn => { current = A.change(current, fn) } }
  const workspace = new Workspace({ repo: { flush: async () => {}, persistedHeads: new Map([['board', []]]) }, handle, replicaId: 'replica-test', workspaceId: plain(doc.workspaceId) })
  const receipt = await workspace.execute({ operationId: randomUUID(), actorId: 'alice', type: 'comment.add', payload: { taskId: start.taskId, text: 'Still possible, @bob' } })
  assert.equal(receipt.actorId, 'alice')
  assert.equal(current.actors.bad, null)
})

it('a board holding records of the wrong kind leaves the hub, Activity, its Actors, the review list and every CLI read command readable, and says what it could not read', { timeout: 300000 }, async () => {
  await withHub(async ({ server, bare }) => {
    const hub = server.store
    const step = async (type, payload) => (await hub.execute({ operationId: randomUUID(), actorId: 'alice', type, payload })).result
    const { taskId } = await step('task.create', { title: 'Still here', tags: ['one'] })
    const { commentId } = await step('comment.add', { taskId, text: 'Over to @builder' })
    const { goalId } = await step('goal.create', { title: 'A goal' })
    const { veinId } = await step('vein.create', { title: 'A vein', goalId })
    await step('task.link-vein', { taskId, veinId })
    const { branchId } = await step('task.branch', { taskId, name: 'experiment' })
    await step('task.link-commit', { taskId, commit: { hash: 'abc1234def', message: 'Implement it' } })
    const member = await bare(1)
    await eventually(() => A.hasHeads(member.board.doc(), A.getHeads(hub.docHandle.doc())), 'the member never synced')
    await startClientFront(server, server.store.directory)
    const grant = await agentGrant(server.store.directory, 'builder')
    const cli = args => runCommand([...args, ...grant])
    const reads = [['tasks'], ['goals'], ['veins'], ['actors', 'list'], ['show', taskId], ['show', branchId], ['comments', taskId], ['goal', 'show', goalId], ['vein', 'show', veinId],
      ['activity', '--limit', '50'], ['timeline', '--limit', '50'], ['diff', taskId], ['trace', 'task', taskId], ['branches', taskId], ['status'], ['mentions', 'pending']]
    const writeSigned = async change => {
      const hash = member.change(change)
      await eventually(() => A.hasHeads(hub.docHandle.doc(), [hash]) && hub.attribution.log.entries.has(hash) && hub.attribution.stateOf(hash).state === 'signed', `change ${hash.slice(0, 12)} never reached the hub`)
      return hash
    }
    const operationKey = type => Object.keys(member.board.doc().operations).find(key => member.board.doc().operations[key].type.toString() === type)
    // First, fields of the wrong kind on records the board refers to, and records that are not maps beside them; then
    // the records themselves replaced by values that are not maps.
    const rounds = [
      {
        change: doc => {
          doc.actors.bad = null
          doc.actors.alice.handle = 7
          doc.threadFields[`${taskId}:tags`].value = 7
          doc.threadFields[`${taskId}:title`].value = storageValue(['x'])
          doc.threadFields[`${taskId}:priority`].timestamp = 9
          doc.threads[branchId].branch = 7
          doc.threadFields[`${goalId}:outcome`].value = storageValue({ x: 1 })
          doc.threadFields[`${veinId}:goalId`].value = 7
          doc.commentBodies[commentId].mentionedActorIds = storageValue([7])
          // An author that is a list whose element cannot be turned into text: nothing may call its toString.
          doc.comments[commentId].actorId = storageValue([{ toString: 7, valueOf: 7 }])
          doc.operations[operationKey('task.link-commit')].payload.commit = 7
          doc.operations[operationKey('comment.add')].recordIds = storageValue(['x', 7])
          doc.operations[operationKey('goal.create')].changes = storageValue([{ field: 7 }])
          doc.threads['task-bad'] = 7
          doc.mentions['mention-bad'] = storageValue('x')
          doc.readReceipts['receipt-bad'] = storageValue([])
        },
        expect: [['actor', 'bad'], ['actor', 'alice', 'handle'], ['task', taskId, 'tags'], ['task', taskId, 'title'], ['task', taskId, 'priority'], ['task', branchId, 'branch'],
          ['goal', goalId, 'outcome'], ['vein', veinId, 'goalId'], ['comment', commentId, 'text'], ['task', 'task-bad'], ['mention', 'mention-bad'], ['readReceipt', 'receipt-bad']],
      },
      {
        change: doc => {
          doc.comments[commentId] = null
          doc.threads[goalId] = 7
          doc.veinLinks[`${taskId}:${veinId}`] = storageValue('x')
          doc.operations[operationKey('task.create')] = storageValue(['x'])
        },
        expect: [['comment', commentId], ['goal', goalId], ['link', `${taskId}:${veinId}`], ['operation', operationKey('task.create')]],
      },
    ]
    for (const [index, { change, expect }] of rounds.entries()) {
      const label = `round ${index + 1}`
      await writeSigned(change)
      let doc
      assert.doesNotThrow(() => { doc = hub.getDoc() }, label)
      assert.doesNotThrow(() => JSON.stringify(doc), label)
      for (const [kind, id, field] of expect) assert.ok(listed(doc.unreadable, kind, id, field).length >= 1, `${label}: ${kind} ${id} ${field ?? ''} is not listed: ${JSON.stringify(doc.unreadable)}`)
      assert.ok(Object.keys(doc.tasks).length > 0 && Array.isArray(doc.activity) && doc.activity.length > 0, `${label}: the board no longer loads`)
      for (const task of Object.values(doc.tasks)) wellKinded('task', task, label)
      for (const actor of await hub.getAgents()) wellKinded('actor', actor, `${label} (getAgents)`)
      // The changes are listed for review, and the review list prints.
      assert.ok(doc.attribution.review.length > 0, `${label}: nothing to review`)
      assert.ok(!/content can’t be printed/.test(reviewView(doc, 'Board').listing), `${label}: the review list could not print an entry`)
      for (const args of reads) {
        try { await cli(args) } catch (error) {
          assert.ok(error.code && error.code !== 'INTERNAL_ERROR' && !/Cannot (read|convert)|is not a function|undefined/.test(error.message), `${label}: ${args.join(' ')} failed: ${error.code} ${error.message}`)
          // Only a record's own read may be refused, and only as unreadable.
          assert.ok(error.code === 'UNREADABLE' && ['goal'].includes(args[0]), `${label}: ${args.join(' ')} was refused: ${error.code} ${error.message}`)
        }
      }
    }
  })
})

// A task read reuses what an earlier read of the same stored records found, so each answer must still be the board's own.
it('gives a task’s comments, issue links and unreadable records as they are now, however often it is read', () => {
  let { doc } = board()
  const step = (type, payload) => {
    const prepared = prepareOperation(doc, { actorId: 'alice', operationId: randomUUID(), type, payload }, { replicaId: 'replica-alice', timestamp: new Date().toISOString() })
    // Changed in place, not through a clone, so the records the change leaves alone stay the same objects.
    doc = A.change(doc, prepared.change)
    return plain(prepared.event).result
  }
  const damage = edit => { doc = A.change(doc, edit) }
  const workspace = new Workspace({ handle: { doc: () => doc }, replicaId: 'replica-alice', workspaceId: plain(doc.workspaceId) })
  const read = taskId => {
    const { comments, issues, unreadable = [] } = workspace.taskContext(taskId)
    return { comments: comments.map(comment => comment.id).sort(), issues: issues.map(issue => issue.number), unreadable: unreadable.map(item => item.id) }
  }
  const [one, two] = ['One', 'Two'].map(title => step('task.create', { title }).taskId)
  const [first, second] = ['First', 'Second'].map(text => step('comment.add', { taskId: one, text }).commentId)
  const issue = { taskId: one, repository: 'example/repo', number: 7 }
  step('task.link-issue', issue)
  const both = () => { read(one); read(two); return [read(one), read(two)] }
  const comments = [first, second].sort()
  assert.deepEqual(both(), [{ comments, issues: [7], unreadable: [] }, { comments: [], issues: [], unreadable: [] }])
  damage(draft => { draft.comments[first].taskId = two })
  assert.deepEqual(both(), [{ comments: [second], issues: [7], unreadable: [] }, { comments: [first], issues: [], unreadable: [] }])
  damage(draft => { draft.comments[second].taskId = 7; draft.operations.odd = 'text' })
  for (const [index, answer] of both().entries()) {
    assert.deepEqual(answer.comments, index ? [first] : [])
    assert.deepEqual(answer.unreadable.sort(), [second, 'odd'].sort(), 'every read lists what it could not read')
  }
  const listed = keys => {
    const unreadable = []
    issueLinkIndex(containReads({ ...doc }, unreadable, A.getHeads(doc)), keys)
    return unreadable.map(item => item.id)
  }
  assert.deepEqual([listed([]), listed(undefined)], [[], ['odd']], 'a read by known keys does not hide what a full read lists')
  damage(draft => { delete draft.operations.odd })
  step('task.unlink-issue', { ...issue, expectedRevisions: workspace.taskContext(one).issues[0].revisions })
  assert.deepEqual(both().map(answer => answer.issues), [[], []])
})

it('shows an edit to a concurrent issue link that Automerge didn’t pick, and lists what that edit left unreadable', () => {
  let { doc } = board()
  const write = (type, payload) => { const step = run(doc, { type, payload }); doc = step.doc; return step.event.result }
  const { taskId } = write('task.create', { title: 'One' })
  write('task.link-issue', { taskId, repository: 'example/repo', number: 7 })
  const link = plain(Object.values(doc.operations).find(event => String(event.type) === 'task.link-issue'))
  const put = number => draft => { draft.operations.twice = storageValue({ ...link, operationId: 'twice', fingerprint: `f${number}`, result: { ...link.result, number } }) }
  const sides = { 8: A.change(A.clone(doc), put(8)), 9: A.change(A.clone(doc), put(9)) }
  doc = A.merge(A.merge(doc, sides[8]), sides[9])
  const workspace = new Workspace({ handle: { doc: () => doc }, replicaId: 'replica-alice', workspaceId: plain(doc.workspaceId) })
  const read = () => {
    const { tasks, unreadable } = workspace.snapshot({ paged: true })
    return { task: workspace.taskContext(taskId).issues.map(issue => issue.number), board: tasks[taskId].issues.map(issue => issue.number), unreadable: unreadable.map(item => `${item.id} ${item.field}`) }
  }
  assert.deepEqual(read(), { task: [7, 8, 9], board: [7, 8, 9], unreadable: [] })
  const picked = doc.operations.twice.result.number, before = doc.operations
  const edited = A.change(sides[picked === 8 ? 9 : 8], draft => { draft.operations.twice.result.number = 99; draft.operations.twice.timestamp = 5 })
  doc = A.merge(doc, edited)
  assert.equal(doc.operations, before, 'Automerge gives no new map for this edit')
  assert.deepEqual(read(), { task: [7, picked, 99], board: [7, picked, 99], unreadable: ['twice timestamp'] })
})

it('reads issue links by the operations asked for, and gives each reader its own list of what it could not read', () => {
  const step = run(board().doc, { type: 'task.create', payload: { title: 'One' } }), { taskId } = step.event.result
  const linked = run(step.doc, { type: 'task.link-issue', payload: { taskId, repository: 'example/repo', number: 7 } }), key = linked.event.operationId
  const doc = A.change(linked.doc, draft => { draft.operations.odd = 'text' })
  const read = keys => {
    const unreadable = [], links = issueLinkIndex(containReads({ ...doc }, unreadable, A.getHeads(doc)), keys)
    return { numbers: (links[taskId] ?? []).map(issue => issue.number), unreadable, links }
  }
  assert.deepEqual([[], [key], [], [key, 'odd']].map(keys => read(keys).numbers), [[], [7], [], [7]])
  const [first] = read(undefined).unreadable, { reason } = first
  first.reason = 'changed by a reader'
  assert.deepEqual(read(undefined).unreadable.map(item => item.reason), [reason])
  assert.throws(() => read(undefined).links[taskId].push({}), TypeError)
})

it('shows an issue link again once a damaged operation index is rebuilt', async () => {
  await withHub(async ({ server }) => {
    const hub = server.store, { result: { taskId } } = await execute(hub, 'One')
    const write = (type, payload) => hub.execute({ operationId: randomUUID(), type, actorId: 'alice', payload: { taskId, ...payload } })
    await write('comment.add', { text: 'Any' })
    await write('task.link-issue', { repository: 'example/repo', number: 7 })
    await settled(hub)
    const { db } = hub.activityIndex, read = () => hub.taskContext(taskId, 'alice', false).issues.map(issue => issue.number)
    assert.deepEqual(read(), [7])
    db.exec("DELETE FROM operation_keys WHERE type = 'task.link-issue'")
    assert.deepEqual(read(), [], 'the index does not notice a missing row')
    db.exec("UPDATE operation_keys SET key = 'gone' WHERE type = 'comment.add'")
    assert.deepEqual([read(), read(), read()], [[7], [7], [7]])
  }, { members: 1 })
})

it('lets go of a board whose operations can’t be read once nothing uses it', async () => {
  setFlagsFromString('--expose-gc')
  const collect = runInNewContext('gc')
  const held = (() => {
    const doc = A.change(board().doc, draft => { draft.operations = 'text' })
    new Workspace({ handle: { doc: () => doc }, replicaId: 'replica-alice', workspaceId: plain(doc.workspaceId) }).snapshot()
    return new WeakRef(A.getBackend(doc))
  })()
  await eventually(() => { collect(); return held.deref() === undefined }, 'The board is still in memory')
})
