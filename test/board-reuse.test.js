import assert from 'node:assert/strict'
import { it } from 'node:test'
import { ImmutableString } from '@automerge/automerge'
import { addWrittenRecords } from '../lib/change-log.js'
import { actorId } from '../lib/client-identity.js'
import { canonical } from '../lib/workspace-schema.js'
import { eventually, execute, withHub } from '../support/signed-hub.js'

const same = (actual, expected, message) => assert.equal(canonical(actual), canonical(expected), message)
const settled = runtime => eventually(() => !runtime.attribution.unsigned.size && !runtime.attribution.activityStale, 'Activity did not finish checking')

/** The board built from the previous one equals the same board read whole. */
function compare(runtime, message) {
  const reused = runtime.getDoc({ paged: true })
  runtime.boardMemo = null
  runtime.ownComments = null
  runtime.indexedAuthorshipMemo = null
  runtime.activityIndex.db.exec('DELETE FROM memo')
  same(reused, runtime.getDoc({ paged: true }), message)
  return reused
}

it('builds each board from the one before it exactly as it would be read whole', { timeout: 60_000 }, async () => {
  await withHub(async ({ server, replica }) => {
    const runtime = server.store
    const run = async (type, payload) => (await runtime.execute({ operationId: `op-${++count}`, type, actorId: 'alice', payload })).result
    let count = 0
    const step = async (what, act) => {
      const before = runtime.getDoc({ paged: true })
      const result = await act()
      await settled(runtime)
      return { result, before, after: compare(runtime, what) }
    }
    const { taskId } = (await execute(runtime, 'First')).result, { taskId: other } = (await execute(runtime, 'Second')).result
    await settled(runtime)
    const revisions = id => runtime.workspace.taskContext(id).revisions
    const update = (id, updates) => run('task.update', { taskId: id, updates, expectedRevisions: revisions(id) })

    const added = await step('a comment', () => run('comment.add', { taskId, text: 'Look at this @builder' }))
    assert.equal(added.after.tasks[other], added.before.tasks[other], 'an unchanged task is the same object')
    const { commentId } = added.result
    const comment = () => runtime.getDoc({ paged: true }).comments[commentId]
    const edited = await step('an edited comment', () => run('comment.edit', { commentId, text: 'Look again', expectedRevisions: comment().revisionIds }))
    assert.equal(edited.after.comments[commentId].content, 'Look again')
    const retitled = await step('a task field', () => update(taskId, { title: 'Renamed', priority: 'p1' }))
    assert.equal(retitled.after.tasks[taskId].title, 'Renamed')
    assert.equal(retitled.after.comments[commentId], retitled.before.comments[commentId])
    const linked = await step('a linked issue', () => run('task.link-issue', { taskId, repository: 'example/work', number: 7 }))
    assert.equal(linked.after.tasks[taskId].issues.length, 1)
    const { goalId } = (await step('a goal', () => run('goal.create', { title: 'Goal' }))).result
    const { veinId } = (await step('a vein', () => run('vein.create', { title: 'Vein', goalId }))).result
    const inVein = await step('a task in a vein', () => run('task.link-vein', { taskId: other, veinId }))
    assert.deepEqual(inVein.after.tasks[other].veinIds, [veinId])
    const todo = (await step('a to-do', () => run('todo.add', { taskId, to: 'builder', text: 'Do this' }))).result
    await step('a completed to-do', () => run('todo.complete', { commentId: todo.commentId }))

    // Competing edits of one field on two machines: both stay, whichever Automerge picks.
    const peer = await replica(0)
    const expectedRevisions = revisions(taskId)
    const conflicted = await step('concurrent writes to one field', async () => {
      const edit = title => ({ type: 'task.update', actorId: 'alice', payload: { taskId, updates: { title }, expectedRevisions } })
      await Promise.all([runtime.execute({ operationId: 'mine', ...edit('Mine') }), peer.execute({ operationId: 'theirs', ...edit('Theirs') })])
      await eventually(() => runtime.workspace.taskContext(taskId).revisions.title.length === 2, 'the other machine’s edit never arrived')
    })
    assert.deepEqual(conflicted.after.tasks[taskId].conflicts.title.map(choice => choice.value).sort(), ['Mine', 'Theirs'])
    compare(peer, 'the other machine’s board')

    // A change outside the operations every write is made of: everything is read again.
    const altered = await step('a comment changed outside its operation', async () => {
      runtime.boardChange(doc => { doc.commentBodies[commentId].value = new ImmutableString('Changed by hand') })
      await runtime.repo.flush([runtime.docHandle.documentId])
    })
    assert.equal(altered.after.comments[commentId].content, 'Changed by hand')
    assert.ok(altered.after.attribution.comments[commentId]?.changedBy.length)
    const still = await step('an edit after it', () => update(other, { title: 'Later' }))
    assert.ok(still.after.attribution.comments[commentId]?.changedBy.length, 'the warning stays')
    const removed = await step('a deleted comment', () => run('comment.delete', { commentId, expectedRevisions: comment().revisionIds }))
    assert.equal(removed.after.comments[commentId], undefined)
  })
})

it('keeps a comment known to be its author’s own only until a change writes it', { timeout: 60_000 }, async () => {
  await withHub(async ({ project, server, replica }) => {
    const runtime = server.store, owner = actorId(project.owner.machineId)
    await runtime.execute({ operationId: 'register', type: 'actor.register', actorId: 'alice', payload: { id: owner, handle: 'owner', kind: 'human' } })
    const { taskId } = (await execute(runtime, 'Task')).result
    const add = async (operationId, text) => (await runtime.execute({ operationId, type: 'comment.add', actorId: owner, payload: { taskId, text } })).result.commentId
    const first = await add('first', 'Mine'), second = await add('second', 'Also mine')
    await settled(runtime)
    assert.deepEqual(Object.keys(runtime.getDoc({ paged: true }).attribution.comments), [])
    assert.ok([first, second].every(id => runtime.ownComments.ids.has(id)))

    // Another machine rewrites one of them. The other stays known without being read again.
    const peer = await replica(0)
    peer.boardChange(doc => { doc.commentBodies[first].value = new ImmutableString('Not what I said') })
    await eventually(() => runtime.getDoc({ paged: true }).comments[first].content === 'Not what I said', 'the change never arrived')
    await settled(runtime)
    assert.deepEqual(Object.keys(runtime.getDoc({ paged: true }).attribution.comments), [first])
    compare(runtime, 'after another machine’s change')
  })
})

it('gives up on naming what a change wrote when its keys are too long or too many', () => {
  const wrote = (...keys) => ({ effects: keys.map(key => ['deletedComments', key]) })
  const ids = new Set()
  assert.equal(addWrittenRecords(wrote('comment-a:b:c'), ids), true)
  assert.deepEqual([...ids], ['comment-a', 'comment-a:b', 'comment-a:b:c'])
  assert.equal(addWrittenRecords(wrote(':'.repeat(1_000_000)), ids), false)
  assert.equal(addWrittenRecords(wrote(...Array.from({ length: 200 }, (_, index) => `${index}${':x'.repeat(400)}`)), ids), false)
  assert.ok(ids.size < 11_000)
})
