import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import * as A from '@automerge/automerge'
import { ALICE, BOB, everyOperation, run } from '../support/activity-fixture.js'
import { decodeBoardVersion } from '../lib/board-version.js'
import { openWorkCandidates } from '../lib/work-read.js'
import { Workspace } from '../lib/workspace.js'
import { plain, recordAlternatives, recordIdsOf, recordState, storedRecord, taskState, veinLinkIndex } from '../lib/workspace-schema.js'
import { WorkspaceWaits, boardAt } from '../lib/workspace-wait.js'

const alice = { actor: `${ALICE}${'01'.repeat(8)}` }, bob = { actor: `${BOB}${'01'.repeat(8)}`, replicaId: 'replica-bob' }

/** Every kind of operation, then Alice and Bob competing on a task's assignee, title and vein link, then a resolution. */
function contestedBoard() {
  let { doc, task, vein, goal } = everyOperation()
  const free = run(doc, { type: 'task.create', payload: { title: 'Free', description: '' } }, alice)
  doc = run(free.doc, { type: 'task.link-vein', payload: { taskId: free.event.result.taskId, veinId: vein } }, alice).doc
  const id = free.event.result.taskId, revisions = taskState(doc, id).revisions
  const edit = (actorId, updates, options) => run(doc, { actorId, type: 'task.update', payload: { taskId: id, updates,
    expectedRevisions: Object.fromEntries(Object.keys(updates).map(field => [field, revisions[field]])) } }, options).doc
  doc = A.merge(edit('alice', { assignee: 'alice', title: 'By Alice' }, alice), edit('bob', { assignee: 'bob', title: 'By Bob' }, bob))
  doc = run(doc, { type: 'task.resolve', payload: { taskId: id, field: 'assignee', value: null, expectedRevisions: taskState(doc, id).revisions.assignee } }, alice).doc
  return { doc, task, vein, goal, free: id }
}
const workspaceFor = doc => new Workspace({ repo: null, replicaId: 'replica-alice', handle: { doc: () => doc } })

test('a past version reads by key as the whole board rebuilt at that version', () => {
  const { doc, vein, goal } = contestedBoard()
  const workspace = workspaceFor(doc)
  // The order of a map's keys carries no meaning, and differs between the two reads.
  const read = board => plain({
    tasks: recordIdsOf(board, 'task').sort().map(id => taskState(board, id)),
    goals: recordIdsOf(board, 'goal').sort().map(id => recordState(board, 'goal', id)),
    links: veinLinkIndex(board),
    mentions: Object.keys(board.mentions).sort().map(id => storedRecord(board, 'mention', 'mentions', id)),
    comments: Object.keys(board.comments).sort().map(id => storedRecord(board, 'comment', 'comments', id)),
    open: [{}, { goal }, { vein }].map(scope => [...openWorkCandidates(board, scope)].sort((a, b) => a.id.localeCompare(b.id))),
  })
  let conflicts = 0
  for (const { hash } of A.getChangesMetaSince(doc, [])) {
    const fork = A.clone(A.view(doc, [hash]))
    const expected = read(workspace.readable(A.view(fork, [hash])).view)
    A.free(fork)
    assert.deepEqual(read(boardAt(workspace, doc, [hash])), expected)
    conflicts += expected.tasks.filter(task => Object.keys(task.conflicts).length).length
  }
  assert.ok(conflicts > 0)
})

/** Waits on the contested board, whose saves come only when the test says so. */
function heldBoard() {
  const { doc: start, free, vein } = contestedBoard()
  let doc = start
  const repo = Object.assign(new EventEmitter(), { persistedHeads: new Map([['board', A.getHeads(doc)]]) })
  const workspace = new Workspace({ repo, replicaId: 'replica-alice', handle: { documentId: 'board', doc: () => doc } })
  const { workspaceId } = workspace.readable().view
  const waits = new WorkspaceWaits({ repo, workspace, docHandle: { documentId: 'board' }, manifest: { workspaceId } })
  const compared = [], change = waits.change
  waits.change = function (current, before, after) {
    const found = change.call(this, current, before, after)
    if (!compared.includes(found)) compared.push(found)
    return found
  }
  const assign = assignee => {
    doc = run(doc, { type: 'task.update', payload: { taskId: free, updates: { assignee },
      expectedRevisions: { assignee: recordAlternatives(doc, 'task', free, 'assignee').map(choice => choice.operationId) } } }, alice).doc
    return A.getHeads(doc)
  }
  const save = heads => { repo.persistedHeads.set('board', heads); repo.emit('document-persisted', { documentId: 'board' }) }
  return { waits, workspaceId, vein, free, assign, save, compared }
}
const timers = () => process.getActiveResourcesInfo().filter(name => name === 'Timeout').length

test('waits report what is saved, as it stood there, while a later edit is not saved, from one comparison', async () => {
  const { waits, workspaceId, vein, free, assign, save, compared } = heldBoard()
  const waiting = Array.from({ length: 3 }, () => waits.wait({ actorId: 'builder', veinId: vein }, new AbortController().signal))
  const assigned = assign('builder')
  assign('bob')
  // The later edit's save never comes: the waits still answer, at the saved version, as it stood there.
  save(assigned)
  for (const result of await Promise.all(waiting)) {
    assert.equal(result.reason, 'matched')
    assert.deepEqual(result.events.map(event => [event.type, event.actorId, event.task.id]), [['assigned', 'alice', free]])
    assert.deepEqual(decodeBoardVersion(result.boardVersion, workspaceId), assigned)
  }
  assert.equal(compared.length, 1)
  waits.close()
})

test('edits that are caught up in time are compared once, at the last version', async () => {
  const { waits, workspaceId, assign, save, compared } = heldBoard()
  const waiting = waits.wait({ actorId: 'builder' }, new AbortController().signal)
  const saved = ['bob', null, 'bob', 'builder'].map(assign)
  for (const heads of saved) { save(heads); await new Promise(setImmediate) }
  const result = await waiting
  assert.deepEqual(decodeBoardVersion(result.boardVersion, workspaceId), saved.at(-1))
  assert.equal(compared.length, 1)
  waits.close()
})

test('a wait that ends while a later edit is not saved answers from what is saved and leaves no timer', async () => {
  const { waits, assign, save } = heldBoard()
  const before = timers(), controller = new AbortController()
  const short = waits.wait({ actorId: 'builder', timeoutMs: 100 }, controller.signal)
  const aborted = assert.rejects(waits.wait({ actorId: 'bob' }, controller.signal), /stopped here/)
  const assigned = assign('builder')
  assign('bob')
  save(assigned)
  assert.equal((await short).reason, 'matched', 'the last look before a timeout does not wait')
  assert.ok(timers() > before)
  controller.abort(new Error('stopped here'))
  await aborted
  assert.equal(timers(), before)
  waits.close()
})
