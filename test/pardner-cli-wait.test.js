import { it } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { cli, startCliService } from '../support/cli-resources.js'
import { encodeBoardVersion } from '../lib/board-version.js'

it('catches up from board reads and resumes without missing or consuming notifications', { timeout: 60000 }, async () => {
  const directory = await mkdtemp(join(tmpdir(), 'pardner-cli-wait-'))
  let service
  const run = async (...args) => {
    const output = await cli(directory, args, { env: { PARDNER_ACTOR: 'alice' } })
    assert.equal(output.code, 0, output.stdout + output.stderr)
    return output.result
  }
  try {
    service = await startCliService(directory)
    await run('actors', 'register', 'alice', '--handle', 'alice', '--kind', 'human')
    await run('actors', 'register', 'builder', '--handle', 'builder', '--kind', 'agent')
    const { result: { taskId } } = await run('task', 'create', '--title', 'Watch this task')
    const { result: { taskId: otherTask } } = await run('task', 'create', '--title', 'Another task')
    const { result: { goalId } } = await run('goal', 'create', '--title', 'A goal')
    const { result: { veinId } } = await run('vein', 'create', '--title', 'A vein', '--goal', goalId)
    const old = await run('comment', taskId, 'A comment already read by the caller')

    const start = await run('status')
    assert.equal(typeof start.boardVersion, 'string')
    for (const args of [['actors', 'list'], ['tasks'], ['show', taskId], ['comments', taskId], ['branches', taskId],
      ['goals'], ['goal', 'show', goalId], ['veins'], ['vein', 'show', veinId], ['mentions', 'pending'],
      ['activity'], ['timeline'], ['diff', taskId], ['trace', 'task', taskId]]) {
      assert.equal((await run(...args)).boardVersion, start.boardVersion, args.join(' '))
    }

    // An edit can create a mention without creating a new comment.
    await run('comment-edit', old.result.commentId, '@builder please review', '--revisions', JSON.stringify([old.operationId]))
    const unrelated = await run('comment', otherTask, '@alice on a separate task')
    const reply = await run('comment', taskId, '@builder more context', '--operation-id', 'reply')
    const replay = await run('comment', taskId, '@builder more context', '--operation-id', 'reply')
    assert.equal(replay.replayed, true)
    const deleted = await run('comment', taskId, 'This will be deleted before wait starts')
    await run('comment-delete', deleted.result.commentId, '--revisions', JSON.stringify([deleted.operationId]))
    const beforeWait = await run('status')

    // The saved board version names the same history after an ordinary service restart.
    await service.stop()
    service = await startCliService(directory)
    const mentions = await run('wait', '--actor', 'builder', '--after', start.boardVersion, '--timeout', '2')
    assert.equal(mentions.reason, 'matched')
    assert.equal(mentions.boardVersion, beforeWait.boardVersion)
    assert.deepEqual(new Set(mentions.events.map(event => event.mention.commentId)), new Set([old.result.commentId, reply.result.commentId]))
    assert.equal(mentions.events.length, 2)
    assert.ok(mentions.events.every(event => event.type === 'mention' && event.mention.toActorId === 'builder'))
    const pending = await run('mentions', 'pending', '--actor', 'builder')
    assert.deepEqual(new Set(pending.mentions.map(mention => mention.id)), new Set(mentions.events.map(event => event.mention.id)))
    assert.ok(!pending.mentions.some(mention => mention.id === unrelated.result.mentionIds[0]))
    const claim = await run('mentions', 'claim-next', '--actor', 'builder', '--request-id', 'after-wait')
    assert.equal(claim.claimed, true)
    assert.ok(pending.mentions.some(mention => mention.id === claim.mention.id))

    const comments = await run('wait', '--task', taskId, '--after', start.boardVersion, '--timeout', '2')
    assert.equal(comments.reason, 'matched')
    assert.equal(comments.events.length, 2)
    assert.deepEqual(new Set(comments.events.map(event => event.comment.id)), new Set([reply.result.commentId, deleted.result.commentId]))
    assert.ok(comments.events.every(event => event.type === 'comment' && event.comment.taskId === taskId && !Object.hasOwn(event.comment, 'content')))
    const context = await run('show', taskId, '--actor', 'builder')
    assert.equal(context.unreadCount, 2, 'waiting never writes read receipts')
    assert.equal(context.boardVersion, beforeWait.boardVersion, 'waiting never writes to the board')

    const timeout = await cli(directory, ['wait', '--task', taskId, '--after', comments.boardVersion, '--timeout', '0.05'])
    assert.equal(timeout.code, 2, timeout.stdout + timeout.stderr)
    assert.deepEqual(timeout.result, { success: true, reason: 'timeout', events: [], boardVersion: comments.boardVersion })
    assert.equal(timeout.stderr, '')
    const next = await run('comment', taskId, 'Another reply after the timeout')
    const resumed = await run('wait', '--task', taskId, '--after', timeout.result.boardVersion, '--timeout', '2')
    assert.deepEqual(resumed.events.map(event => event.comment.id), [next.result.commentId])
  } finally {
    await service?.stop()
    await rm(directory, { recursive: true, force: true })
  }
})

it('distinguishes invalid board versions and arguments from a normal wait timeout', { timeout: 60000 }, async () => {
  const directory = await mkdtemp(join(tmpdir(), 'pardner-cli-wait-invalid-'))
  let service
  try {
    service = await startCliService(directory)
    const { result: status } = await cli(directory, ['status'])
    for (const [options, code] of [
      [['--timeout', 'zero'], 'INVALID_ARGUMENT'],
      [['--timeout', '0'], 'INVALID_ARGUMENT'],
      [['--timeout', '3000000'], 'INVALID_ARGUMENT'],
      [['--task', 'missing'], 'NOT_FOUND'],
      [['--goal', 'missing'], 'NOT_FOUND'],
      [['--vein', 'missing'], 'NOT_FOUND'],
      [['--task', 'one', '--goal', 'two'], 'INVALID_ARGUMENT'],
      [['--vein', 'one', '--task', 'two'], 'INVALID_ARGUMENT'],
      [['--goal', 'one', '--vein', 'two'], 'INVALID_ARGUMENT'],
      [['--after', 'invalid!'], 'INVALID_BOARD_VERSION'],
      [['--after', encodeBoardVersion({ ...status, workspaceId: 'another-project' })], 'WORKSPACE_MISMATCH'],
      [['--after', encodeBoardVersion({ ...status, heads: ['f'.repeat(64)] })], 'UNKNOWN_BOARD_VERSION'],
      [['--actor', 'unregistered'], 'UNKNOWN_ACTOR'],
      [['--token', 'invalid-test-token'], 'AUTH_REQUIRED'],
      [[], 'ACTOR_REQUIRED'],
    ]) {
      const result = await cli(directory, ['wait', ...options])
      assert.equal(result.code, 1, result.stdout + result.stderr)
      assert.equal(result.result.error.code, code, result.stdout + result.stderr)
    }
  } finally {
    await service?.stop()
    await rm(directory, { recursive: true, force: true })
  }
})

it('waits for newly available work in a goal or vein across a read gap, restart and timeout', { timeout: 60000 }, async () => {
  const directory = await mkdtemp(join(tmpdir(), 'pardner-cli-work-wait-'))
  let service
  const run = async (...args) => {
    const output = await cli(directory, args, { env: { PARDNER_ACTOR: 'alice' } })
    assert.equal(output.code, 0, output.stdout + output.stderr)
    return output.result
  }
  const listen = async (flag, id, after) => {
    const output = await cli(directory, ['wait', flag, id, '--after', after, '--timeout', '1'])
    assert.equal(output.code, 0, output.stdout + output.stderr)
    assert.equal(output.result.reason, 'matched')
    return output.result
  }
  try {
    service = await startCliService(directory)
    await run('actors', 'register', 'alice', '--handle', 'alice', '--kind', 'human')
    const { result: { goalId, veinId } } = await run('vein', 'create', '--title', 'Watch', '--goal', 'Target')
    const { result: { veinId: other } } = await run('vein', 'create', '--title', 'Other', '--goal', 'Different goal')
    const create = (title, ...args) => run('task', 'create', '--title', title, '--vein', veinId, ...args)
    const { result: { taskId: existing } } = await create('Already available')
    const { result: { taskId: assigned } } = await create('Assigned', '--assignee', 'alice')
    const start = await run('open-work', '--goal', goalId)
    const add = () => create('New arrival', '--operation-id', 'same-task')
    const { result: { taskId: added } } = await add()
    assert.equal((await add()).replayed, true)
    await run('task', 'create', '--title', 'Unrelated', '--vein', other)
    const update = async (id, assignee) => {
      const { revisions } = await run('show', id)
      await run('update', id, '--assignee', assignee, '--revisions', JSON.stringify({ assignee: revisions.assignee }))
    }
    await update(assigned, 'none')
    const { result: { taskId: claimed } } = await create('Claimed in the gap')
    await update(claimed, 'alice')
    await service.stop()
    service = await startCliService(directory)
    const answer = await listen('--goal', goalId, start.boardVersion)
    const list = await run('open-work', '--goal', goalId)
    assert.equal(answer.boardVersion, list.boardVersion)
    assert.equal(answer.events.length, 2)
    assert.deepEqual(new Set(answer.events), new Set(list.tasks.filter(task => task.id !== existing).map(task => ({ type: 'open-work', task }))))
    assert.deepEqual(new Set(answer.events.map(event => event.task.id)), new Set([assigned, added]))
    assert.deepEqual(await listen('--vein', veinId, start.boardVersion), answer)
    await run('comment', existing, 'Unrelated save')
    const expired = await cli(directory, ['wait', '--vein', veinId, '--after', answer.boardVersion, '--timeout', '0.05'])
    assert.equal(expired.code, 2)
    assert.deepEqual(expired.result.events, [])
    assert.equal(expired.result.boardVersion, (await run('status')).boardVersion)
    await update(claimed, 'none')
    assert.deepEqual((await listen('--vein', veinId, expired.result.boardVersion)).events.map(event => event.task.id), [claimed])
  } finally {
    await service?.stop()
    await rm(directory, { recursive: true, force: true })
  }
})

it('wakes an idle Actor for a question or an assignment anywhere, without widening task or Actor-less waits', { timeout: 60000 }, async () => {
  const directory = await mkdtemp(join(tmpdir(), 'pardner-cli-idle-'))
  const service = await startCliService(directory)
  const run = async (...args) => {
    const output = await cli(directory, args, { env: { PARDNER_ACTOR: 'alice' } })
    assert.equal(output.code, 0, output.stdout + output.stderr)
    return output.result
  }
  try {
    await run('actors', 'register', 'alice', '--handle', 'alice', '--kind', 'human')
    await run('actors', 'register', 'builder', '--handle', 'builder', '--kind', 'agent')
    const { result: { goalId, veinId } } = await run('vein', 'create', '--title', 'Watched', '--goal', 'Our goal')
    const { result: { taskId } } = await run('task', 'create', '--title', 'Watched task', '--vein', veinId)
    const { result: { taskId: outside } } = await run('task', 'create', '--title', 'Elsewhere')
    const { boardVersion } = await run('open-work', '--goal', goalId)
    const question = await run('comment', outside, '@builder can you review this?')
    const args = ['--after', boardVersion, '--timeout', '1', '--actor', 'builder']
    const direct = await run('wait', ...args)
    assert.deepEqual(direct.events.map(event => event.mention.commentId), [question.result.commentId])
    assert.deepEqual(await run('wait', '--goal', goalId, ...args), direct)
    assert.deepEqual(await run('wait', '--vein', veinId, ...args), direct)
    for (const filter of [['--goal', goalId], ['--vein', veinId, '--actor', 'alice'], ['--task', taskId, '--actor', 'builder']]) {
      const result = await cli(directory, ['wait', ...filter, '--after', boardVersion, '--timeout', '0.05'])
      assert.equal(result.code, 2, result.stdout + result.stderr)
      assert.deepEqual(result.result.events, [])
      assert.equal(result.result.boardVersion, direct.boardVersion)
    }
    // Assigning is enough: no to-do and no mention. The agent's own claim of other work is not reported back to it.
    const { revisions } = await run('show', outside)
    await run('update', outside, '--assignee', 'builder', '--revisions', JSON.stringify({ assignee: revisions.assignee }))
    const { revisions: open } = await run('show', taskId)
    await run('update', taskId, '--assignee', 'builder', '--actor', 'builder', '--revisions', JSON.stringify({ assignee: open.assignee }))
    const waiting = ['--after', direct.boardVersion, '--timeout', '1', '--actor', 'builder']
    const given = await run('wait', '--goal', goalId, ...waiting)
    assert.deepEqual(given.events, [{ type: 'assigned', actorId: 'alice', task: { id: outside, title: 'Elsewhere', veinIds: [], state: 'open' } }])
    assert.deepEqual(await run('wait', ...waiting), given)
  } finally {
    await service.stop()
    await rm(directory, { recursive: true, force: true })
  }
})
