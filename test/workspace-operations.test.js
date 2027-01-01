import { assertNoText } from '../support/plain-value-assertions.js'
import { OPERATION_TYPES } from '../lib/workspace-commands.js'
import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import fs, { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { getLastLocalChange, save } from '@automerge/automerge'
import { deriveAll } from '../lib/change-log.js'
import { DurableRepo } from '../lib/durable-repo.js'
import { NodeFSStorageAdapter } from '../lib/nodefs-storage-adapter.js'
import { Workspace, createWorkspaceData } from '../lib/workspace.js'
import { testGenesis } from '../support/genesis.js'
import { resolveActor, plain } from '../lib/workspace-schema.js'
import { machineKey } from '../support/test-key.js'

const actors = [
  { id: 'alice', handle: 'alice', kind: 'human' },
  { id: 'bob', handle: 'bob', kind: 'human' },
  { id: 'builder', handle: 'builder', kind: 'agent' },
  { id: 'reviewer', handle: 'reviewer', kind: 'agent' },
]

async function withWorkspaces(run) {
  const resources = []
  const create = async (source, storageOptions) => {
    const directory = await mkdtemp(join(tmpdir(), 'pardner-commands-'))
    const repo = new DurableRepo({ key: machineKey, storage: new NodeFSStorageAdapter(directory, storageOptions) })
    const handle = source ? repo.import(save(source.handle.doc())) : repo.create(createWorkspaceData({ actors, genesis: testGenesis() }))
    const workspace = new Workspace({ repo, handle, replicaId: `replica-${resources.length}` })
    resources.push({ directory, repo })
    return workspace
  }
  try { await run(await create(), create) } finally {
    for (const { repo, directory } of resources) {
      await repo.shutdown()
      await rm(directory, { recursive: true, force: true })
    }
  }
}

function command(workspace, type, payload, actorId = 'alice', operationId = randomUUID()) {
  return workspace.execute({ operationId, type, actorId, payload })
}

async function createTask(workspace, fields = {}) {
  return (await command(workspace, 'task.create', { title: 'Shared work', ...fields })).result.taskId
}

function updatePayload(workspace, taskId, updates) {
  const { revisions } = workspace.taskContext(taskId)
  return { taskId, updates, expectedRevisions: Object.fromEntries(Object.keys(updates).map(field => [field, revisions[field]])) }
}

describe('shared workspace operations', () => {
  it('keeps colliding offline requests visible through resolution, late delivery and reopen', async () => {
    await withWorkspaces(async (left, create) => {
      const taskId = await createTask(left)
      const right = await create(left)
      const late = await create(left)
      const requests = [left, right, late].map((workspace, index) => ({
        operationId: 'deliberate-collision', actorId: 'alice', type: 'task.update',
        payload: updatePayload(workspace, taskId, { title: `Alternative ${index}` }),
      }))
      const receipts = await Promise.all([left, right, late].map((workspace, index) => workspace.execute(requests[index])))
      assert.ok(receipts.every(receipt => receipt.savedLocally))
      assert.equal(new Set(receipts.map(receipt => receipt.operationId)).size, 3)
      left.handle.merge(right.handle)
      const context = left.taskContext(taskId)
      assert.deepEqual(context.conflicts.title.map(choice => choice.value).sort(), ['Alternative 0', 'Alternative 1'])
      assert.deepEqual(context.revisions.title, receipts.slice(0, 2).map(receipt => receipt.operationId).sort())
      assert.equal(context.history.filter(event => event.requestId === 'deliberate-collision').length, 2)
      for (const request of requests) await assert.rejects(left.execute(request), { code: 'OPERATION_INTEGRITY_CONFLICT' })
      await assert.rejects(command(left, 'task.update', updatePayload(left, taskId, { title: 'Implicit overwrite' })), { code: 'CONFLICT_REQUIRES_RESOLUTION' })
      await command(left, 'task.resolve', { taskId, field: 'title', value: 'Resolved', expectedRevisions: context.revisions.title })
      left.handle.merge(late.handle)
      const reopened = await create(left)
      const final = reopened.taskContext(taskId)
      assert.deepEqual(final.conflicts.title.map(choice => choice.value).sort(), ['Alternative 2', 'Resolved'])
      assert.equal(final.history.filter(event => event.requestId === 'deliberate-collision').length, 3)
      assert.equal(Object.values(reopened.snapshot().operations).filter(event => event.requestId === 'deliberate-collision').length, 3)
    })
  })

  it('separates same-ID creations and comment edits while retaining identical cross-replica retries', async () => {
    await withWorkspaces(async (left, create) => {
      const right = await create(left)
      const first = await command(left, 'task.create', { title: 'First' }, 'alice', 'collision')
      const second = await command(right, 'task.create', { title: 'Second' }, 'alice', 'collision')
      assert.notEqual(first.result.taskId, second.result.taskId)
      left.handle.merge(right.handle)
      assert.equal(Object.keys(left.snapshot().tasks).length, 2)
      assert.equal(left.taskContext(first.result.taskId).task.title, 'First')
      assert.equal(left.taskContext(second.result.taskId).task.title, 'Second')
      const taskId = first.result.taskId
      const added = await command(left, 'comment.add', { taskId, text: 'Original' })
      const peer = await create(left)
      const payload = { commentId: added.result.commentId, expectedRevisions: [added.operationId] }
      await command(left, 'comment.edit', { ...payload, text: '@builder left' }, 'alice', 'comment-collision')
      await command(peer, 'comment.edit', { ...payload, text: '@reviewer right' }, 'alice', 'comment-collision')
      left.handle.merge(peer.handle)
      const comment = left.taskContext(taskId).comments[0]
      assert.equal(comment.conflicts.length, 2)
      assert.equal(new Set(comment.revisionIds).size, 2)
      await command(left, 'comment.resolve', { ...payload, text: 'Resolved', expectedRevisions: comment.revisionIds })
      assert.deepEqual(left.taskContext(taskId).comments[0].conflicts, [])
    })
  })

  it('preserves edits and resolves conflicts across concurrent creation retries and late copies', async () => {
    await withWorkspaces(async (left, create) => {
      const right = await create(left)
      const late = await create(left)
      const receipts = await Promise.all([left, right, late].map(workspace =>
        command(workspace, 'task.create', { title: 'One logical task' }, 'alice', 'shared-create')))
      const taskId = receipts[0].result.taskId
      assert.ok(receipts.every(receipt => receipt.savedLocally && receipt.result.taskId === taskId))
      const leftEdit = await command(left, 'task.update', updatePayload(left, taskId, { description: 'Left description', outcome: 'abandoned' }), 'alice', 'edit-a')
      const rightEdit = await command(right, 'task.update', updatePayload(right, taskId, { priority: 'p0', outcome: 'completed' }), 'bob', 'edit_a')
      left.handle.merge(right.handle)
      right.handle.merge(left.handle)
      const context = left.taskContext(taskId)
      assert.equal(context.task.description, 'Left description')
      assert.equal(context.task.priority, 'p0')
      assert.deepEqual(Object.keys(context.conflicts), ['outcome'])
      assert.deepEqual(context.revisions.outcome, [leftEdit.operationId, rightEdit.operationId].sort())
      await command(left, 'task.resolve', { taskId, field: 'outcome', value: 'abandoned', expectedRevisions: context.revisions.outcome }, 'alice', 'resolved')
      const after = await command(left, 'task.update', updatePayload(left, taskId, { outcome: 'dead-end' }), 'alice', 'after-resolution')
      right.handle.merge(left.handle)
      const reopened = await create(right)
      assert.deepEqual(reopened.taskContext(taskId).conflicts, {})
      assert.equal(reopened.taskContext(taskId).task.outcome, 'dead-end')
      reopened.handle.merge(late.handle)
      assert.deepEqual(reopened.taskContext(taskId).conflicts, {}, 'a late creation retry cannot resurrect initial values')
      const lateEdit = await command(late, 'task.update', updatePayload(late, taskId, { outcome: null }), 'builder', 'late-edit')
      reopened.handle.merge(late.handle)
      assert.deepEqual(reopened.taskContext(taskId).revisions.outcome, [after.operationId, lateEdit.operationId].sort())
      assert.equal(reopened.taskContext(taskId).history.filter(event => event.requestId === 'shared-create').length, 1)
      assert.equal((await command(reopened, 'task.create', { title: 'One logical task' }, 'alice', 'shared-create')).replayed, true)
    })
  })

  it('keeps independent pickups from a stale restore, even after the mention was deleted', async () => {
    await withWorkspaces(async (left, create) => {
      const taskId = await createTask(left)
      const added = await command(left, 'comment.add', { taskId, text: 'Can @builder and @bob investigate?' })
      const { commentId, mentionIds: [mentionId, other] } = added.result
      const stale = await create(left)
      const payload = { action: 'start', mentionId, sessionRef: 'session-' + 'a'.repeat(32) }
      const start = (workspace, key, extra = {}) => command(workspace, 'mention.pickup', { ...payload, ...extra }, 'builder', key)
      const { result: { pickupId } } = await start(left, 'original')
      assert.equal(left.taskContext(taskId, 'builder').unreadCount, 1)
      await command(left, 'read.mark', { taskId, comments: [{ commentId, revisionId: added.operationId }] }, 'bob')
      assert.equal(left.taskContext(taskId, 'bob').unreadCount, 0)
      assert.equal(left.taskContext(taskId, 'builder').unreadCount, 1)
      for (const extra of [{ sessionRef: 'private-provider-id' }, { machineId: 'another' }, { actorId: 'alice' },
        { pickupId }, { action: 'note', pickupId, note: ' ' }, { action: 'step-back', pickupId, mentionId: other }]) {
        await assert.rejects(start(left, randomUUID(), extra), { code: 'INVALID_ARGUMENT' })
      }
      await assert.rejects(start(left, 'missing', { mentionId: 'mention-' + '0'.repeat(64) }), { code: 'NOT_FOUND' })
      await command(left, 'comment.delete', { commentId, expectedRevisions: [added.operationId] })
      await assert.rejects(start(left, 'too-late'), /no longer active/)
      assert.equal((await start(left, 'original')).replayed, true)
      await start(stale, 'original')
      await start(stale, 'parallel', { sessionRef: 'session-' + 'b'.repeat(32) })
      left.handle.merge(stale.handle)
      const restored = await create(left)
      await command(restored, 'mention.pickup', { ...payload, action: 'note', pickupId, note: 'We compared the results' }, 'alice')
      await start(restored, 'withdraw', { action: 'step-back', pickupId })
      const context = restored.taskContext(taskId)
      assert.equal(context.mentions.length, 0)
      const history = context.history.filter(event => event.type === 'mention.pickup')
      assert.deepEqual(history.map(event => event.payload.action).sort(), ['note', 'start', 'start', 'step-back'])
      assert.equal(history.find(event => event.payload.action === 'note').actorId, 'alice')
      assert.equal((await start(restored, 'original')).replayed, true)
    })
  })

  it('converges retries of an assigned to-do, including a late retry after completion', async () => {
    await withWorkspaces(async (left, create) => {
      const taskId = await createTask(left)
      const right = await create(left)
      const late = await create(left)
      const request = { operationId: 'todo-across-replicas', type: 'todo.add', actorId: 'builder',
        payload: { taskId, to: 'reviewer', text: 'Review the complete record' } }
      const receipts = await Promise.all([left.execute(request), right.execute(request)])
      assert.equal(receipts[0].operationId, receipts[1].operationId)
      assert.deepEqual(receipts[0].result, receipts[1].result)
      left.handle.merge(right.handle)
      const completionPeer = await create(left)
      const { commentId } = receipts[0].result
      await command(left, 'todo.complete', { commentId }, 'reviewer')
      await command(completionPeer, 'todo.complete', { commentId }, 'bob')
      await late.execute(request)
      left.handle.merge(late.handle)
      left.handle.merge(completionPeer.handle)
      const reopened = await create(left)
      const context = reopened.taskContext(taskId)
      assert.equal(context.task.state, 'open')
      assert.equal(context.comments.length, 1)
      assert.equal(context.mentions.length, 1)
      const { todo } = context.comments[0]
      assert.equal(todo.assignee, 'reviewer')
      assert.deepEqual(todo.completions.map(done => done.actorId).sort(), ['bob', 'reviewer'])
      assert.deepEqual(todo.completion, todo.completions[0])
      assert.equal(context.history.filter(event => event.type === 'todo.complete').length, 2)
      await assert.rejects(command(reopened, 'todo.complete', { commentId }, 'alice'), { code: 'ALREADY_COMPLETED' })
      assert.equal(context.history.filter(event => event.requestId === request.operationId).length, 1)
      assert.equal((await reopened.execute(request)).replayed, true)
    })
  })

  it('preserves comment edits, mentions, resolution and deletion across creation retries', async () => {
    await withWorkspaces(async (left, create) => {
      const taskId = await createTask(left)
      const right = await create(left)
      const [receipt] = await Promise.all([left, right].map(workspace =>
        command(workspace, 'comment.add', { taskId, text: '@builder original' }, 'alice', 'shared-comment')))
      const commentId = receipt.result.commentId
      const leftEdit = await command(left, 'comment.edit', { commentId, text: '@bob left edit', expectedRevisions: [receipt.operationId] }, 'alice', 'edit-a')
      left.handle.merge(right.handle)
      assert.equal(left.taskContext(taskId).comments[0].content, '@bob left edit')
      assert.deepEqual(left.taskContext(taskId).mentions.map(mention => mention.toActorId), ['bob'])
      const rightEdit = await command(right, 'comment.edit', { commentId, text: '@reviewer right edit', expectedRevisions: [receipt.operationId] }, 'alice', 'edit_a')
      left.handle.merge(right.handle)
      const revisions = left.taskContext(taskId).comments[0].revisionIds
      assert.deepEqual(revisions, [leftEdit.operationId, rightEdit.operationId].sort())
      const resolved = await command(left, 'comment.resolve', { commentId, text: 'Agreed', expectedRevisions: [...revisions].reverse() }, 'alice', 'comment-resolution')
      right.handle.merge(left.handle)
      assert.deepEqual(right.taskContext(taskId).comments[0].conflicts, [])
      assert.equal(right.taskContext(taskId).comments[0].content, 'Agreed')
      await command(right, 'comment.delete', { commentId, expectedRevisions: [resolved.operationId] })
      left.handle.merge(right.handle)
      assert.equal(left.taskContext(taskId).comments.length, 0)
      assert.equal(left.taskContext(taskId).mentions.length, 0)
    })
  })

  it('merges a concurrently retried branch without losing edits or resurrecting it', async () => {
    await withWorkspaces(async (left, create) => {
      const taskId = await createTask(left)
      const right = await create(left)
      const late = await create(left)
      const payload = { taskId, name: 'One experiment' }
      const [receipt] = await Promise.all([left, right].map(workspace => command(workspace, 'task.branch', payload, 'alice', 'same-branch')))
      const branchId = receipt.result.branchId
      await command(left, 'task.update', updatePayload(left, branchId, { description: 'Experiment results' }))
      await command(right, 'task.update', updatePayload(right, branchId, { priority: 'p0' }))
      left.handle.merge(right.handle)
      await command(left, 'task.merge', { branchId, expectedRevisions: left.taskContext(taskId).revisions })
      await command(late, 'task.branch', payload, 'alice', 'same-branch')
      left.handle.merge(late.handle)
      right.handle.merge(left.handle)
      for (const workspace of [left, right]) {
        assert.equal(workspace.taskContext(taskId).task.description, 'Experiment results')
        assert.equal(workspace.taskContext(taskId).task.priority, 'p0')
        assert.equal(workspace.taskContext(branchId).task.merged, true)
        assert.equal(workspace.taskContext(branchId).task.outcome, 'completed')
        assert.deepEqual(workspace.taskContext(branchId).conflicts, {})
      }
    })
  })

  it('does not invent branch edits when creation is retried against a different parent base', async () => {
    await withWorkspaces(async (left, create) => {
      const taskId = await createTask(left)
      const right = await create(left)
      // Different local histories make the metadata and field CRDT winners differ.
      await command(left, 'comment.add', { taskId, text: 'F'.repeat(501) }, 'alice', 'filler')
      await command(right, 'task.update', updatePayload(right, taskId, { description: 'B'.repeat(300) }), 'alice', 'parent-edit')
      const payload = { taskId, name: 'Retried experiment' }
      const [receipt] = await Promise.all([left, right].map(workspace => command(workspace, 'task.branch', payload, 'alice', 'branch-create')))
      const branchId = receipt.result.branchId
      await command(right, 'task.update', updatePayload(right, taskId, { description: '' }), 'alice', 'parent-clear')
      left.handle.merge(right.handle)
      assert.deepEqual(left.taskContext(branchId).conflicts, {})
      await command(left, 'task.merge', { branchId, expectedRevisions: left.taskContext(taskId).revisions })
      const reopened = await create(left)
      assert.equal(reopened.taskContext(taskId).task.description, '')
      assert.equal(reopened.taskContext(branchId).task.merged, true)
    })
  })

  it('retains every contributing branch base through edits and conflict resolution', async () => {
    await withWorkspaces(async (left, create) => {
      const taskId = await createTask(left)
      const right = await create(left)
      await command(right, 'task.update', updatePayload(right, taskId, { description: 'Different parent base' }))
      const payload = { taskId, name: 'Divergent experiment' }
      const [receipt] = await Promise.all([left, right].map(workspace => command(workspace, 'task.branch', payload, 'alice', 'branch-create')))
      const branchId = receipt.result.branchId
      await command(left, 'task.update', updatePayload(left, branchId, { description: 'Left proposal' }))
      await command(right, 'task.update', updatePayload(right, branchId, { description: 'Right proposal' }))
      left.handle.merge(right.handle)
      await command(left, 'task.resolve', { taskId: branchId, field: 'description', value: 'Agreed proposal',
        expectedRevisions: left.taskContext(branchId).revisions.description })
      const reopened = await create(left)
      await assert.rejects(command(reopened, 'task.merge', { branchId, expectedRevisions: reopened.taskContext(taskId).revisions }), { code: 'BRANCH_CONFLICT' })
      assert.equal(reopened.taskContext(taskId).task.description, 'Different parent base')
      await command(reopened, 'task.update', updatePayload(reopened, taskId, { description: 'Agreed proposal' }))
      await command(reopened, 'task.merge', { branchId, expectedRevisions: reopened.taskContext(taskId).revisions })
      assert.equal(reopened.taskContext(taskId).task.description, 'Agreed proposal')
    })
  })

  it('keeps repeated task and comment revision storage linear', async () => {
    await withWorkspaces(async (workspace, create) => {
      const taskId = await createTask(workspace)
      const added = await command(workspace, 'comment.add', { taskId, text: 'Original' })
      const commentId = added.result.commentId
      const late = await create(workspace)
      const samples = []
      for (let index = 1; index <= 256; index++) {
        await command(workspace, 'task.update', updatePayload(workspace, taskId, { description: `Edit ${index}` }))
        const taskBytes = getLastLocalChange(workspace.handle.doc()).length
        const [comment] = workspace.taskContext(taskId).comments
        await command(workspace, 'comment.edit', { commentId, text: `Edit ${index}`, expectedRevisions: comment.revisionIds })
        if (index === 128 || index === 256) samples.push({ taskBytes,
          commentBytes: getLastLocalChange(workspace.handle.doc()).length, savedBytes: save(workspace.handle.doc()).length })
      }
      assert.ok(samples[1].taskBytes < samples[0].taskBytes * 1.25, 'task edit size must not grow with its revision history')
      assert.ok(samples[1].commentBytes < samples[0].commentBytes * 1.25, 'comment edit size must not grow with its revision history')
      assert.ok(samples[1].savedBytes < samples[0].savedBytes * 2.5, 'doubling edits must not produce quadratic document growth')
      const reopened = await create(workspace)
      await command(late, 'task.update', updatePayload(late, taskId, { description: 'Late task edit' }))
      await command(late, 'comment.edit', { commentId, text: 'Late comment edit', expectedRevisions: [added.operationId] })
      reopened.handle.merge(late.handle)
      const context = reopened.taskContext(taskId)
      assert.deepEqual(context.conflicts.description.map(choice => choice.value).sort(), ['Edit 256', 'Late task edit'])
      assert.deepEqual(context.comments[0].conflicts.map(choice => choice.value).sort(), ['Edit 256', 'Late comment edit'])
    })
  })

  it('does not resurrect intermediate task or comment revisions when they are replayed late', async () => {
    await withWorkspaces(async (left, create) => {
      const taskId = await createTask(left)
      const added = await command(left, 'comment.add', { taskId, text: 'Original' })
      const commentId = added.result.commentId
      const right = await create(left)
      const requests = [
        { operationId: 'retried-task-edit', actorId: 'alice', type: 'task.update', payload: updatePayload(left, taskId, { description: 'Intermediate' }) },
        { operationId: 'retried-comment-edit', actorId: 'alice', type: 'comment.edit', payload: { commentId, text: 'Intermediate', expectedRevisions: [added.operationId] } },
      ]
      for (const request of requests) await left.execute(request)
      await command(left, 'task.update', updatePayload(left, taskId, { description: 'Latest' }))
      await command(left, 'comment.edit', { commentId, text: 'Latest', expectedRevisions: left.taskContext(taskId).comments[0].revisionIds })
      for (const request of requests) assert.equal((await right.execute(request)).replayed, false)
      left.handle.merge(right.handle)
      const reopened = await create(left)
      const context = reopened.taskContext(taskId)
      assert.equal(context.task.description, 'Latest')
      assert.deepEqual(context.conflicts, {})
      assert.equal(context.comments[0].content, 'Latest')
      assert.deepEqual(context.comments[0].conflicts, [])
    })
  })

  it('rejects Actor ID and handle collisions during registration and bootstrap', async () => {
    await withWorkspaces(async workspace => {
      await command(workspace, 'actor.register', { id: 'actor-carol', handle: 'carol', kind: 'human' })
      for (const payload of [
        { id: 'carol', handle: 'other', kind: 'agent' },
        { id: 'CAROL', handle: 'other', kind: 'agent' },
        { id: 'other', handle: 'actor-carol', kind: 'agent' },
      ]) {
        await assert.rejects(command(workspace, 'actor.register', payload), { code: 'ALREADY_EXISTS' })
        assert.throws(() => createWorkspaceData({ actors: [{ id: 'actor-carol', handle: 'carol', kind: 'human' }, payload], genesis: testGenesis() }), { code: 'ALREADY_EXISTS' })
      }
      assert.equal(resolveActor(workspace.handle.doc(), 'carol').id, 'actor-carol')
    })
  })

  it('rejects ambiguous handles after independently registered Actors merge', async () => {
    await withWorkspaces(async (left, create) => {
      const right = await create(left)
      await command(left, 'actor.register', { id: 'actor-carol', handle: 'carol', kind: 'human' })
      await command(right, 'actor.register', { id: 'carol', handle: 'other', kind: 'agent' })
      left.handle.merge(right.handle)
      assert.throws(() => resolveActor(left.handle.doc(), 'carol'), { code: 'AMBIGUOUS_ACTOR' })
      assert.equal(resolveActor(left.handle.doc(), 'actor-carol').handle, 'carol')
      assert.equal(resolveActor(left.handle.doc(), 'other').id, 'carol')
    })
  })

  it('keeps a comment unread while any concurrent revision remains unseen', async () => {
    await withWorkspaces(async (workspace, create) => {
      const taskId = await createTask(workspace)
      const original = await command(workspace, 'comment.add', { taskId, text: 'Original' })
      const commentId = original.result.commentId
      const peer = await create(workspace)
      const first = await command(workspace, 'comment.edit', { commentId, text: 'Human revision', expectedRevisions: [original.operationId] })
      const second = await command(peer, 'comment.edit', { commentId, text: 'Peer revision', expectedRevisions: [original.operationId] }, 'alice')
      workspace.handle.merge(peer.handle)
      await command(workspace, 'read.mark', { taskId, comments: [{ commentId, revisionId: first.operationId }] })
      assert.equal(workspace.taskContext(taskId, 'alice').unreadCount, 1)
      await command(workspace, 'read.mark', { taskId, comments: [{ commentId, revisionId: second.operationId }] })
      assert.equal(workspace.taskContext(taskId, 'alice').unreadCount, 0)
      assert.equal(workspace.taskContext(taskId, 'builder').unreadCount, 1)
    })
  })
  it('lists each comment\'s unread revisions for its reader without changing unreadCount', async () => {
    await withWorkspaces(async (workspace, create) => {
      const taskId = await createTask(workspace)
      const original = await command(workspace, 'comment.add', { taskId, text: 'Original' })
      const commentId = original.result.commentId
      const doomed = (await command(workspace, 'comment.add', { taskId, text: 'Doomed' })).result.commentId
      const peer = await create(workspace)
      const first = await command(workspace, 'comment.edit', { commentId, text: 'Human revision', expectedRevisions: [original.operationId] })
      // Only the author may edit a comment, so the concurrent revision is Alice's on another replica.
      const second = await command(peer, 'comment.edit', { commentId, text: 'Peer revision', expectedRevisions: [original.operationId] }, 'alice')
      workspace.handle.merge(peer.handle)
      const unread = (observer) => Object.fromEntries(workspace.taskContext(taskId, observer).comments.map(comment => [comment.id, comment.unreadRevisionIds]))
      const { revisionIds } = workspace.taskContext(taskId).comments.find(comment => comment.id === commentId)
      assert.deepEqual(revisionIds.slice().sort(), [first.operationId, second.operationId].sort())
      assert.deepEqual(unread('alice')[commentId], revisionIds, 'the author sees their own comment as raw unread')
      assert.deepEqual(unread(null)[commentId], revisionIds)
      await command(workspace, 'read.mark', { taskId, comments: [{ commentId, revisionId: first.operationId }] })
      assert.deepEqual(unread('alice')[commentId], revisionIds.filter(id => id !== first.operationId))
      assert.deepEqual(unread('bob')[commentId], revisionIds, 'receipts are per Actor')
      await command(workspace, 'comment.delete', { commentId: doomed, expectedRevisions: workspace.taskContext(taskId).comments.find(comment => comment.id === doomed).revisionIds })
      for (const observer of ['alice', 'bob', 'builder', null]) {
        const context = workspace.taskContext(taskId, observer)
        assert.ok(!context.comments.some(comment => comment.id === doomed), 'a deleted comment is absent')
        assert.equal(context.unreadCount, context.comments.filter(comment => comment.unreadRevisionIds.length).length)
      }
    })
  })

  it('rejects old schemas, and only a registered Actor registers another', async () => {
    await withWorkspaces(async workspace => {
      const old = workspace.repo.create({ ...plain(createWorkspaceData({ genesis: testGenesis() })), schemaVersion: 11 })
      const oldBytes = save(old.doc())
      assert.throws(() => new Workspace({ repo: workspace.repo, handle: old, replicaId: 'old' }), { code: 'INCOMPATIBLE_SCHEMA' })
      assert.deepEqual(save(old.doc()), oldBytes, 'refusing schema 11 preserves its bytes')
      const handle = workspace.repo.create(createWorkspaceData({ genesis: testGenesis(), actors: [{ id: 'alice', handle: 'Alice', kind: 'human' }] }))
      const fresh = new Workspace({ repo: workspace.repo, handle, replicaId: 'fresh' })
      await assert.rejects(command(fresh, 'actor.register', { id: 'bob', handle: 'bob', kind: 'human' }, 'bob'), { code: 'UNKNOWN_ACTOR' })
      await command(fresh, 'actor.register', { id: 'builder', handle: 'builder', kind: 'agent' })
      assert.equal(fresh.snapshot().actors.alice.handle, 'alice')
      await assert.rejects(command(fresh, 'actor.register', { id: 'another', handle: 'alice', kind: 'agent' }), { code: 'ALREADY_EXISTS' })
    })
  })

  it('does not acknowledge a storage failure and retries the same logical operation', async () => {
    await withWorkspaces(async (_workspace, create) => {
      let fail = false
      const workspace = await create(null, { io: { ...fs, rename: async (...args) => {
        if (fail) throw Object.assign(new Error('disk full'), { code: 'ENOSPC' })
        return fs.rename(...args)
      } } })
      await workspace.repo.flush()
      const id = randomUUID()
      fail = true
      try {
        await assert.rejects(command(workspace, 'task.create', { title: 'Do not lose this' }, 'alice', id), { code: 'STORAGE_FAILED' })
      } finally { fail = false }
      const receipt = await command(workspace, 'task.create', { title: 'Do not lose this' }, 'alice', id)
      assert.equal(receipt.replayed, true)
      assert.equal(receipt.savedLocally, true)
      assert.equal(Object.keys(workspace.snapshot().tasks).length, 1)
      assert.equal(Object.keys(workspace.handle.doc().operations).length, 1)
    })
  })

  it('atomically hands work to another Actor and safely replays a lost response', async () => {
    await withWorkspaces(async workspace => {
      const taskId = await createTask(workspace)
      const operationId = randomUUID()
      const payload = {
        ...updatePayload(workspace, taskId, { assignee: 'builder' }),
        to: 'builder', message: '@builder implement the request',
      }
      delete payload.updates
      const first = await command(workspace, 'task.handoff', payload, 'alice', operationId)
      const replay = await command(workspace, 'task.handoff', payload, 'alice', operationId)
      assert.equal(first.savedLocally, true)
      assert.equal(first.actorId, 'alice')
      assert.equal(first.replicaId, 'replica-0')
      assert.equal(replay.replayed, true)
      assert.deepEqual(replay.result, first.result)
      const context = workspace.taskContext(taskId, 'builder')
      assert.equal(context.task.assignee, 'builder')
      assert.equal(context.task.state, 'open')
      assert.equal(context.comments.length, 1)
      assert.equal(context.mentions.length, 1)
      assert.equal(context.mentions[0].toActorId, 'builder')
      assert.equal(context.history.filter(event => event.requestId === operationId).length, 1)
      assert.equal(Object.keys(workspace.handle.doc().operations).length, 2)
      await assert.rejects(command(workspace, 'task.handoff', { ...payload, message: 'different' }, 'alice', operationId), { code: 'OPERATION_ID_REUSED' })
    })
  })

  it('returns complete task context and keeps read receipts separate by Actor and revision', async () => {
    await withWorkspaces(async workspace => {
      const description = 'A complete request with context. '.repeat(100)
      const taskId = await createTask(workspace, { description })
      for (let index = 0; index < 6; index++) {
        await command(workspace, 'comment.add', { taskId, text: `Full comment ${index} ${'x'.repeat(600)}` }, 'builder')
      }
      const before = workspace.taskContext(taskId, 'alice')
      assert.equal(before.task.description, description)
      assert.equal(before.comments.length, 6)
      assert.ok(before.comments.every(comment => comment.content.length > 600))
      assert.equal(before.unreadCount, 6)
      await command(workspace, 'read.mark', { taskId, comments: before.comments.map(comment => ({ commentId: comment.id, revisionId: comment.revisionId })) })
      assert.equal(workspace.taskContext(taskId, 'alice').unreadCount, 0)
      assert.equal(workspace.taskContext(taskId, 'bob').unreadCount, 6)
      const comment = before.comments[0]
      await command(workspace, 'comment.edit', { commentId: comment.id, text: 'Updated explanation', expectedRevisions: [comment.revisionId] }, 'builder')
      assert.equal(workspace.taskContext(taskId, 'alice').unreadCount, 1)
    })
  })

  it('validates before mutation and rejects stale writes instead of dropping intervening work', async () => {
    await withWorkspaces(async workspace => {
      await assert.rejects(command(workspace, 'task.create', { title: 'Bad' }, 'unknown'), { code: 'UNKNOWN_ACTOR' })
      await assert.rejects(command(workspace, 'task.create', { title: 'Bad', outcome: 'vanished' }), { code: 'INVALID_ARGUMENT' })
      assert.equal(Object.keys(workspace.handle.doc().operations).length, 0)
      const taskId = await createTask(workspace)
      assert.equal(workspace.taskContext(taskId).task.outcome, null)
      const stale = updatePayload(workspace, taskId, { outcome: 'completed' })
      await command(workspace, 'task.update', updatePayload(workspace, taskId, { outcome: 'abandoned' }), 'builder')
      assert.equal(workspace.taskContext(taskId).task.outcome, 'abandoned')
      await assert.rejects(command(workspace, 'task.update', stale), { code: 'STALE_UPDATE' })
      await assert.rejects(command(workspace, 'task.update', { taskId, updates: { outcome: 'completed' } }), { code: 'REVISION_REQUIRED' })
      assert.equal(workspace.taskContext(taskId).task.outcome, 'abandoned')
      assert.equal(workspace.taskContext(taskId).history.length, 2)
      const before = workspace.handle.heads()
      const context = workspace.taskContext(taskId)
      await assert.rejects(command(workspace, 'task.handoff', {
        taskId, to: 'builder', message: '', expectedRevisions: context.revisions,
      }), { code: 'INVALID_ARGUMENT' })
      assert.deepEqual(workspace.handle.heads(), before, 'an invalid explanation cannot partially change responsibility')
    })
  })

  it('preserves attributed concurrent alternatives and requires explicit resolution', async () => {
    await withWorkspaces(async (left, create) => {
      const taskId = await createTask(left)
      const right = await create(left)
      const leftEdit = await command(left, 'task.update', updatePayload(left, taskId, { outcome: 'abandoned' }), 'builder', 'left-edit')
      const rightEdit = await command(right, 'task.update', updatePayload(right, taskId, { outcome: 'completed' }), 'reviewer', 'right-edit')
      left.handle.merge(right.handle)
      right.handle.merge(left.handle)
      const context = left.taskContext(taskId)
      assert.deepEqual(context.conflicts.outcome.map(value => value.actorId).sort(), ['builder', 'reviewer'])
      assert.deepEqual(context.revisions.outcome, [leftEdit.operationId, rightEdit.operationId].sort())
      await assert.rejects(command(left, 'task.update', updatePayload(left, taskId, { outcome: 'completed' })), { code: 'CONFLICT_REQUIRES_RESOLUTION' })
      await command(left, 'task.resolve', {
        taskId, field: 'outcome', value: 'abandoned', expectedRevisions: context.revisions.outcome,
      }, 'bob')
      right.handle.merge(left.handle)
      assert.deepEqual(right.taskContext(taskId).conflicts, {})
      assert.equal(right.taskContext(taskId).task.outcome, 'abandoned')
      assert.equal(right.taskContext(taskId).history.length, 4)
    })
  })

  it('keeps human/agent read receipts when the same Actor works on separate replicas', async () => {
    await withWorkspaces(async (left, create) => {
      const taskId = await createTask(left)
      await command(left, 'comment.add', { taskId, text: 'First' }, 'builder')
      await command(left, 'comment.add', { taskId, text: 'Second' }, 'reviewer')
      const right = await create(left)
      const comments = left.taskContext(taskId).comments
      await command(left, 'read.mark', { taskId, comments: [{ commentId: comments[0].id, revisionId: comments[0].revisionId }] })
      await command(right, 'read.mark', { taskId, comments: [{ commentId: comments[1].id, revisionId: comments[1].revisionId }] })
      left.handle.merge(right.handle)
      assert.equal(left.taskContext(taskId, 'alice').unreadCount, 0)
      assert.equal(left.taskContext(taskId, 'bob').unreadCount, 2)
      await command(right, 'comment.add', { taskId, text: 'Previously unseen offline comment' }, 'reviewer')
      left.handle.merge(right.handle)
      assert.equal(left.taskContext(taskId, 'alice').unreadCount, 1)
    })
  })

  it('preserves commit evidence and merges branch changes without replacing unrelated parent edits', async () => {
    await withWorkspaces(async workspace => {
      const taskId = await createTask(workspace)
      const { result } = await command(workspace, 'task.branch', { taskId, name: 'Experiment' }, 'builder')
      await command(workspace, 'task.update', updatePayload(workspace, result.branchId, { description: 'A useful experiment' }), 'builder')
      await command(workspace, 'task.update', updatePayload(workspace, taskId, { priority: 'p0' }))
      await command(workspace, 'task.merge', { branchId: result.branchId, expectedRevisions: workspace.taskContext(taskId).revisions }, 'bob')
      await command(workspace, 'task.link-commit', { taskId, commit: { hash: 'abc123abcdef', message: 'Implement the experiment' } }, 'builder')
      const context = workspace.taskContext(taskId)
      assert.equal(context.task.description, 'A useful experiment')
      assert.equal(context.task.priority, 'p0')
      assert.deepEqual(context.evidence, [{ hash: 'abc123abcdef', message: 'Implement the experiment' }])
      assert.equal(workspace.taskContext(result.branchId).task.merged, true)
      await assert.rejects(command(workspace, 'task.merge', { branchId: result.branchId }), { code: 'INVALID_BRANCH' })
    })
  })

  it('keeps deleted comment history while removing its mentions from the active queue', async () => {
    await withWorkspaces(async workspace => {
      const taskId = await createTask(workspace)
      const receipt = await command(workspace, 'comment.add', { taskId, text: '@builder this has been superseded' })
      assert.equal(workspace.taskContext(taskId).mentions.length, 1)
      await command(workspace, 'comment.delete', { commentId: receipt.result.commentId, expectedRevisions: [receipt.operationId] })
      const context = workspace.taskContext(taskId)
      assert.equal(context.comments.length, 0)
      assert.equal(context.mentions.length, 0)
      assert.equal(context.history.length, 3)
      assert.equal(context.history.find(event => event.type === 'comment.add').payload.text, '@builder this has been superseded')
    })
  })
})


describe('plain string storage', () => {
  it('never creates text through any operation, including conflicts, retries, merges and reopen', async () => {
    await withWorkspaces(async (workspace, create) => {
      const seen = new Set()
      const run = async (type, payload, target = workspace) => {
        seen.add(type)
        const result = await command(target, type, payload)
        assertNoText(target.handle.doc())
        return result
      }
      await run('actor.register', { id: 'carol', handle: 'carol', kind: 'human', displayName: 'Carol' })
      const taskId = (await run('task.create', { title: 'Unicode 🐴', description: '', tags: ['one', 'two'] })).result.taskId
      const goalId = (await run('goal.create', { title: 'Goal' })).result.goalId
      const veinId = (await run('vein.create', { title: 'Vein', goalId })).result.veinId
      await run('vein.create', { title: 'Inline', goal: { title: 'Inline goal' } })
      const added = await run('comment.add', { taskId, text: 'Hello @builder' })
      await run('mention.pickup', { action: 'start', mentionId: added.result.mentionIds[0], sessionRef: 'session-' + 'a'.repeat(32) })
      const commentId = added.result.commentId
      const peer = await create(workspace)
      for (const [kind, id] of [['task', taskId], ['goal', goalId], ['vein', veinId]]) {
        for (const target of [workspace, peer]) {
          const context = target[`${kind}Context`](id)
          await run(`${kind}.update`, { [`${kind}Id`]: id, updates: { title: target === workspace ? 'Left' : 'Right' }, expectedRevisions: context.revisions }, target)
        }
      }
      for (const target of [workspace, peer]) {
        await run('comment.edit', { commentId, text: target === workspace ? 'Left @builder' : 'Right @reviewer', expectedRevisions: [added.operationId] }, target)
      }
      workspace.handle.merge(peer.handle)
      for (const [kind, id] of [['task', taskId], ['goal', goalId], ['vein', veinId]]) {
        const context = workspace[`${kind}Context`](id)
        assert.deepEqual(context.conflicts.title.map(choice => choice.value).sort(), ['Left', 'Right'])
        await run(`${kind}.resolve`, { [`${kind}Id`]: id, field: 'title', value: 'Resolved', expectedRevisions: context.revisions.title })
      }
      await run('comment.resolve', { commentId, text: 'Resolved @builder', expectedRevisions: workspace.taskContext(taskId).comments[0].revisionIds })
      await run('read.mark', { taskId, comments: [{ commentId, revisionId: workspace.taskContext(taskId).comments[0].revisionId }] })
      await run('comment.delete', { commentId, expectedRevisions: workspace.taskContext(taskId).comments[0].revisionIds })
      await run('task.link-vein', { taskId, veinId })
      await run('task.unlink-vein', { taskId, veinId, expectedRevisions: workspace.veinContext(veinId).tasks[0].linkRevisions })
      const issue = { taskId, repository: 'example/project', number: 208 }
      await run('task.link-issue', issue)
      await run('task.unlink-issue', { ...issue, expectedRevisions: workspace.taskContext(taskId).issues[0].revisions })
      await run('task.link-commit', { taskId, commit: { hash: 'abcdef123', message: 'Example commit' } })
      const branchId = (await run('task.branch', { taskId, name: 'Experiment' })).result.branchId
      await run('task.update', updatePayload(workspace, branchId, { description: 'Branch description' }))
      await run('task.merge', { branchId, expectedRevisions: workspace.taskContext(taskId).revisions })
      const { commentId: todoId } = (await run('todo.add', { taskId, to: 'alice', text: 'Review this work' })).result
      await run('todo.complete', { commentId: todoId })
      await run('task.handoff', { taskId, to: 'builder', message: 'Please review', expectedRevisions: workspace.taskContext(taskId).revisions })
      assert.deepEqual([...seen].sort(), [...OPERATION_TYPES].sort(), 'exercise every registered operation')
      const request = { operationId: 'plain-retry', type: 'comment.add', actorId: 'alice', payload: { taskId, text: 'Retry' } }
      const retryPeer = await create(workspace)
      await workspace.execute(request)
      await retryPeer.execute(request)
      workspace.handle.merge(retryPeer.handle)
      assert.equal((await workspace.execute(request)).replayed, true)
      const reopened = await create(workspace)
      assertNoText(reopened.handle.doc())
      assert.deepEqual(reopened.snapshot().tasks, workspace.snapshot().tasks)
      assert.equal((await reopened.execute(request)).replayed, true)
      const assertOrdinary = value => {
        if (value && typeof value === 'object') {
          assert.ok(Array.isArray(value) || Object.getPrototypeOf(value) === Object.prototype)
          for (const entry of Object.values(value)) assertOrdinary(entry)
        }
      }
      assertOrdinary(reopened.snapshot())
      assertOrdinary(reopened.taskContext(taskId))
    })
  })
})

it('keeps each concurrent verdict and reason together across merge, retry, resolution and reopen', async () => {
  await withWorkspaces(async (left, create) => {
    const taskId = await createTask(left)
    const { veinId, goalId } = (await command(left, 'vein.create', { title: 'Cache', goal: { title: 'Speed' } })).result
    const right = await create(left)
    for (const [kind, id] of [['task', taskId], ['vein', veinId], ['goal', goalId]]) {
      const context = workspace => workspace[kind + 'Context'](id)
      const target = { [kind + 'Id']: id }
      const expectedRevisions = context(left).revisions
      const a = { ...target, updates: { outcome: 'dead-end' }, reason: 'No improvement', expectedRevisions }
      const b = { ...target, updates: { outcome: 'completed' }, reason: 'Faster on mobile', expectedRevisions }
      await command(left, kind + '.update', a, 'alice', kind)
      assert.equal((await command(left, kind + '.update', a, 'alice', kind)).replayed, true)
      await assert.rejects(command(left, kind + '.update', { ...a, reason: 'Different' }, 'alice', kind), { code: 'OPERATION_ID_REUSED' })
      await command(right, kind + '.update', b, 'bob')
      left.handle.merge(right.handle)
      const merged = context(left)
      const alternatives = merged.conflicts.outcome
      assert.deepEqual(alternatives.map(item => [item.actorId, item.value, item.reason]).sort(),
        [['alice', 'dead-end', a.reason], ['bob', 'completed', b.reason]])
      assert.equal(merged[kind].outcomeReason, alternatives.find(item => item.value === merged[kind].outcome).reason)
      await assert.rejects(command(left, kind + '.update', { ...a, expectedRevisions: merged.revisions }), { code: 'CONFLICT_REQUIRES_RESOLUTION' })
      await command(left, kind + '.resolve', { ...target, field: 'outcome', value: 'completed', reason: 'Mobile was the target',
        expectedRevisions: merged.revisions.outcome })
      right.handle.merge(left.handle)
      const after = context(await create(right))
      assert.deepEqual(after.conflicts, {})
      assert.equal(after[kind].outcomeReason, 'Mobile was the target')
      assert.deepEqual(after.history.filter(event => event.type === kind + '.update').map(event => event.payload.reason).sort(),
        [a.reason, b.reason].sort())
      for (const invalid of [{ updates: { outcome: null } }, { reason: '  ' }, { reason: 3 }, { updates: { title: 'New' } }]) {
        await assert.rejects(command(left, kind + '.update', { ...a, expectedRevisions: after.revisions, ...invalid }), { code: 'INVALID_ARGUMENT' })
      }
      await command(left, kind + '.update', { ...target, updates: { outcome: 'abandoned' }, expectedRevisions: after.revisions })
      assert.equal(context(left)[kind].outcomeReason, undefined)
    }
  })
})

it('copies verdicts when branching and treats a reason correction as an outcome edit on merge', async () => {
  await withWorkspaces(async workspace => {
    const taskId = await createTask(workspace)
    const verdict = (id, reason) => command(workspace, 'task.update', { ...updatePayload(workspace, id, { outcome: 'completed' }), reason })
    await verdict(taskId, 'Passed')
    const { branchId } = (await command(workspace, 'task.branch', { taskId, name: 'Review' })).result
    assert.equal(workspace.taskContext(branchId).task.outcomeReason, 'Passed')
    await verdict(branchId, 'Passed on both platforms')
    await command(workspace, 'task.merge', { branchId, expectedRevisions: workspace.taskContext(taskId).revisions })
    assert.equal(workspace.taskContext(taskId).task.outcomeReason, 'Passed on both platforms')
    const entries = [...deriveAll(workspace.handle.doc()).values()].filter(entry => entry.kind === 'operation')
    assert.ok(entries.some(entry => entry.event.type === 'task.merge'))
    for (const entry of entries) assert.equal(entry.mismatch, undefined, JSON.stringify(entry.mismatch))
  })
})
