import assert from 'node:assert/strict'
import { it } from 'node:test'
import { deflateRawSync, inflateRawSync } from 'node:zlib'
import { change, clone, getHeads, ImmutableString, merge } from '@automerge/automerge'
import { ActivityIndex } from '../lib/activity-index.js'
import { WRITTEN_BUDGET, WrittenRecords } from '../lib/change-log.js'
import { machineActor, signChange } from '../lib/change-signatures.js'
import { actorId } from '../lib/client-identity.js'
import { generateMachineKey } from '../lib/machine-key.js'
import { prepareOperation } from '../lib/workspace-commands.js'
import { canonical } from '../lib/workspace-schema.js'
import { storageValue } from '../lib/workspace-values.js'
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

    // An edit of something else looks for neither comment's writers again, and a new comment's only.
    const read = async act => {
      const before = runtime.activityIndex.generation, looked = new Set(), { writersOf } = runtime
      await act()
      await settled(runtime)
      assert.ok(runtime.activityIndex.generation > before)
      runtime.writersOf = (doc, map, key, ...rest) => { looked.add(key); return writersOf.call(runtime, doc, map, key, ...rest) }
      try { runtime.getDoc({ paged: true }) } finally { delete runtime.writersOf }
      return [...looked]
    }
    assert.deepEqual(await read(() => execute(runtime, 'Unrelated')), [])
    let third
    assert.deepEqual(await read(async () => { third = await add('third', 'Mine too') }), [third])

    // Another machine rewrites one of them outside any operation: all are looked up again, and only that one is listed.
    const peer = await replica(0)
    peer.boardChange(doc => { doc.commentBodies[first].value = new ImmutableString('Not what I said') })
    await eventually(() => runtime.getDoc({ paged: true }).comments[first].content === 'Not what I said', 'the change never arrived')
    await settled(runtime)
    assert.deepEqual(Object.keys(runtime.getDoc({ paged: true }).attribution.comments), [first])
    compare(runtime, 'after another machine’s change')
  })
})

it('lists a comment again when only the verdict on its change is different', { timeout: 60_000 }, async () => {
  await withHub(async ({ project, server }) => {
    const runtime = server.store, { attribution } = runtime, guest = generateMachineKey(), owner = actorId(project.owner.machineId)
    /** Changes made on `key`'s computer from the board as it was at `from`, given to the hub with their signatures. */
    const write = async (key, from, changes) => {
      let doc = clone(from, { actor: machineActor(key) })
      for (const make of changes) {
        doc = change(doc, make(doc))
        const [hash] = getHeads(doc)
        attribution.writeEntries([{ hash, signature: signChange(key, project.projectId, hash) }])
      }
      runtime.docHandle.update(held => merge(held, doc))
      await settled(runtime)
    }
    const prepare = (doc, operation) => prepareOperation(doc, operation, { replicaId: 'replica-other', timestamp: new Date().toISOString() })
    for (const [id, handle] of [[owner, 'owner'], [actorId(guest.machineId), 'guest']]) {
      await runtime.execute({ operationId: `register-${handle}`, type: 'actor.register', actorId: 'alice', payload: { id, handle, kind: 'human' } })
    }
    await runtime.addRecords([project.admit(guest, 9)])
    const { taskId } = (await execute(runtime, 'Task')).result
    await settled(runtime)
    const before = clone(runtime.docHandle.doc())
    const comment = operationId => runtime.execute({ operationId, type: 'comment.add', actorId: owner, payload: { taskId, text: operationId } })
    const ids = []
    for (const operationId of ['first', 'second', 'third']) ids.push((await comment(operationId)).result.commentId)
    await settled(runtime)
    const listed = () => Object.keys(runtime.getDoc({ paged: true }).attribution.comments).sort()
    assert.deepEqual(listed(), [])
    assert.ok(ids.every(id => runtime.ownComments.ids.has(id)))

    // A modified client writes other operations under the IDs of two of them, and writes neither comment.
    const events = Object.values(runtime.getDoc().operations)
    await write(project.keys[0], before, ids.slice(0, 2).map((id, index) => doc => {
      const { event } = prepare(doc, { operationId: `other-${index}`, type: 'task.create', actorId: owner, payload: { title: 'Other' } })
      const key = events.find(({ result }) => result?.commentId === id).operationId
      return draft => { draft.operations[key] = storageValue(event); draft.operationRequests[`other-${index}`] = storageValue(key) }
    }))
    assert.deepEqual(listed(), ids.slice(0, 2).sort())
    compare(runtime, 'after reused operation IDs')

    // A removal reaches this computer before it is on the board, so no change says what it altered.
    await write(guest, runtime.docHandle.doc(), [doc => prepare(doc, { operationId: 'guest', type: 'comment.add', actorId: actorId(guest.machineId), payload: { taskId, text: 'Hello' } }).change])
    assert.deepEqual(listed(), ids.slice(0, 2).sort())
    const heads = getHeads(runtime.docHandle.doc())
    runtime.records.admit([project.remove(guest)])
    attribution.onMembership()
    await settled(runtime)
    assert.deepEqual(getHeads(runtime.docHandle.doc()), heads)
    compare(runtime, 'after a removal')
  })
})

it('reads a board whole while anything on it cannot be read', { timeout: 60_000 }, async () => {
  await withHub(async ({ server }) => {
    const runtime = server.store, { taskId } = (await execute(runtime, 'Task')).result
    const { commentId } = (await runtime.execute({ operationId: 'comment', type: 'comment.add', actorId: 'alice', payload: { taskId, text: 'Text' } })).result
    await settled(runtime)
    const clean = runtime.getDoc({ paged: true })
    // The comment is still shown, without its text. What could not be read is found only by reading it again.
    runtime.boardChange(doc => { doc.commentBodies[commentId].value = 7; doc.comments.broken = 7 })
    const whole = runtime.workspace.snapshot({ paged: true })
    assert.deepEqual(whole.unreadable.map(({ id }) => id).sort(), ['broken', commentId])
    same(runtime.workspace.snapshot({ paged: true, since: { snapshot: clean, records: new Set(['broken']) } }), whole, 'something new cannot be read')
    runtime.boardChange(doc => { delete doc.comments.broken })
    await settled(runtime)
    const { unreadable } = runtime.getDoc({ paged: true })
    assert.deepEqual(unreadable.map(({ id }) => id), [commentId])
    await execute(runtime, 'Another')
    await settled(runtime)
    assert.deepEqual(compare(runtime, 'after an edit').unreadable, unreadable)
  })
})

it('reads the board whole when the stored entries cannot say what changed', { timeout: 60_000 }, async () => {
  await withHub(async ({ server }) => {
    const runtime = server.store, { db } = runtime.activityIndex, { taskId } = (await execute(runtime, 'One')).result
    const title = () => runtime.getDoc({ paged: true }).tasks[taskId].title
    const rename = async text => {
      await runtime.execute({ operationId: `rename-${text}`, type: 'task.update', actorId: 'alice',
        payload: { taskId, updates: { title: text }, expectedRevisions: runtime.workspace.taskContext(taskId).revisions } })
      await settled(runtime)
    }
    await settled(runtime)
    assert.equal(title(), 'One')

    // Entries that lost the list of what they wrote, and still have the shape of an entry.
    await rename('Two')
    for (const { hash, body } of db.prepare('SELECT hash, body FROM derivations').all()) {
      const { effects, ...entry } = JSON.parse(inflateRawSync(body).toString())
      if (entry.event?.type === 'task.update') db.prepare('UPDATE derivations SET body = ? WHERE hash = ?').run(deflateRawSync(JSON.stringify(entry)), hash)
    }
    assert.equal(title(), 'Two')

    // No entry can be read at all: the board is still shown, and the fault is reported.
    await rename('Three')
    db.exec('ALTER TABLE derivations RENAME TO lost')
    try {
      assert.equal(title(), 'Three')
      assert.equal(runtime.attribution.failing.has('board-reuse'), true)
    } finally { db.exec('ALTER TABLE lost RENAME TO derivations') }
  })
})

it('names what a change wrote only within a fixed size', () => {
  const wrote = (...keys) => ({ effects: keys.map(key => ['deletedComments', key]) })
  const ids = new WrittenRecords()
  assert.equal(ids.addEntry(wrote('comment-a:b:c')), true)
  assert.deepEqual([...ids], ['comment-a', 'comment-a:b', 'comment-a:b:c'])
  for (const damaged of [{}, { effects: [] }, { effects: 'text' }, { effects: [null] }, { effects: ['ab'] }, { effects: [{ 1: 'a' }] }, { effects: [['tasks', 7]] }]) {
    assert.equal(new WrittenRecords().addEntry(damaged), false)
  }
  const keys = (count, text) => Array.from({ length: count }, (_, index) => `${index}${text}`)
  for (const large of [[':'.repeat(1_000_000)], ['x'.repeat(3_000_000)], keys(200, ':x'.repeat(400)), keys(50_000, '')]) {
    const held = new WrittenRecords()
    assert.equal(held.addEntry(wrote(...large)), false)
    assert.ok([...held].reduce((sum, id) => sum + id.length + 64, 0) <= WRITTEN_BUDGET)
  }
  // An ID named again and again is held once, and still ends the work.
  const again = new WrittenRecords()
  let count = 0
  while (again.addEntry(wrote('x'.repeat(10_000)))) count++
  assert.ok(count < 210 && again.size === 1)
})

it('forgets the oldest updates once together they wrote too much', () => {
  const index = Object.assign(Object.create(ActivityIndex.prototype), { published: true, generation: 0 })
  index.forgetUpdates()
  const publish = keys => {
    const records = new WrittenRecords()
    assert.ok(records.addEntry({ effects: keys.map(key => ['tasks', key]) }))
    index.rememberUpdate(++index.generation, records)
  }
  const long = letter => letter.repeat(WRITTEN_BUDGET * 0.4)
  for (const letter of ['a', 'b', 'c']) publish([long(letter)])
  assert.equal(index.recordsSince(0), null, 'what the first update wrote is no longer known')
  assert.deepEqual([...index.recordsSince(1)].map(id => id[0]), ['b', 'c'])
  for (let count = 0; count < 100; count++) publish([`task-${count}`])
  assert.equal(index.updates.length, 64)
  assert.equal(index.recordsSince(index.generation - 65), null)
  assert.equal(index.recordsSince(index.generation - 64).size, 64)
  index.rememberUpdate(++index.generation, null)
  assert.equal(index.recordsSince(index.generation - 1), null)
  assert.equal(index.recordsSince(index.generation).size, 0)
})
