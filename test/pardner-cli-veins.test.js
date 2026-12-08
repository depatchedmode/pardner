import { it } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { cli, startCliService } from '../support/cli-resources.js'

it('pursues a goal through veins and tasks with the public CLI', { timeout: 30000 }, async () => {
  const directory = await mkdtemp(join(tmpdir(), 'pardner-cli-veins-'))
  const service = await startCliService(directory)
  const attempt = (args, actor = 'alice') => cli(directory, [...args, '--actor', actor])
  const run = async (args, actor) => {
    const output = await attempt(args, actor)
    assert.equal(output.code, 0, output.stdout + output.stderr)
    assert.equal(output.result.success, true)
    return output.result
  }
  try {
    await run(['actors', 'register', 'alice', '--handle', 'alice', '--kind', 'human'])
    await run(['actors', 'register', 'builder', '--handle', 'builder', '--kind', 'agent'])

    const aimless = await attempt(['vein', 'create', '--title', 'Aimless'])
    assert.notEqual(aimless.code, 0)
    assert.equal(aimless.result.error.code, 'GOAL_REQUIRED')

    const caching = await run(['vein', 'create', '--title', 'Edge caching', '--goal', 'p95 under 200ms'])
    const { veinId, goalId } = caching.result
    assert.equal(caching.result.createdGoal, true)
    const rewrite = await run(['vein', 'create', '--title', 'Rewrite hot path', '--goal', goalId])
    assert.equal(rewrite.result.goalId, goalId, 'an existing goal ID links instead of creating')
    const typo = await attempt(['vein', 'create', '--title', 'Typo', '--goal', `goal-${'0'.repeat(24)}`])
    assert.equal(typo.result.error.code, 'NOT_FOUND', 'a mistyped goal ID is not turned into a goal title')

    const shared = (await run(['task', 'create', '--title', 'Add latency instrumentation', '--vein', `${veinId},${rewrite.result.veinId}`], 'builder')).result.taskId
    const solo = (await run(['task', 'create', '--title', 'Cache headers'], 'builder')).result.taskId
    await run(['vein', 'add', veinId, solo], 'builder')

    assert.deepEqual((await run(['tasks', '--vein', veinId])).tasks.map(task => task.id).sort(), [shared, solo].sort())
    assert.deepEqual((await run(['veins', '--goal', goalId])).veins.map(vein => vein.title).sort(), ['Edge caching', 'Rewrite hot path'])
    assert.deepEqual((await run(['goals', '--outcome', 'none'])).goals.map(goal => goal.title), ['p95 under 200ms'])

    const taskContext = await run(['show', solo])
    const removed = await run(['vein', 'remove', veinId, solo, '--revisions', JSON.stringify(taskContext.veins[0].linkRevisions)])
    assert.equal(removed.result.taskId, solo)

    const { revisions } = await run(['show', shared])
    await run(['update', shared, '--outcome', 'dead-end', '--revisions', JSON.stringify({ outcome: revisions.outcome })], 'builder')
    let vein = await run(['vein', 'show', veinId])
    assert.equal(vein.vein.readyForVerdict, true)
    assert.equal(vein.goal.title, 'p95 under 200ms')
    await run(['vein', 'update', veinId, '--outcome', 'dead-end', '--revisions', JSON.stringify({ outcome: vein.revisions.outcome })])
    vein = await run(['vein', 'show', veinId])
    assert.equal(vein.vein.outcome, 'dead-end')
    assert.equal(vein.vein.readyForVerdict, false)

    const goal = await run(['goal', 'show', goalId])
    assert.equal(goal.goal.outcome, null)
    await run(['goal', 'update', goalId, '--outcome', 'completed', '--revisions', JSON.stringify({ outcome: goal.revisions.outcome })])
    assert.deepEqual((await run(['goals', '--outcome', 'completed'])).goals.map(item => item.id), [goalId])
  } finally {
    await service.stop()
    await rm(directory, { recursive: true, force: true })
  }
})

it('joins an open goal by its title and creates a same-titled goal only with --new-goal', { timeout: 30000 }, async () => {
  const directory = await mkdtemp(join(tmpdir(), 'pardner-cli-vein-goals-'))
  const service = await startCliService(directory)
  const attempt = (args, actor = 'alice') => cli(directory, [...args, '--actor', actor])
  const run = async (args, actor) => {
    const output = await attempt(args, actor)
    assert.equal(output.code, 0, output.stdout + output.stderr)
    assert.equal(output.result.success, true)
    return output.result
  }
  const goalsTitled = async title => (await run(['goals'])).goals.filter(goal => goal.title.toLowerCase() === title.toLowerCase())
  try {
    await run(['actors', 'register', 'alice', '--handle', 'alice', '--kind', 'human'])
    await run(['actors', 'register', 'bob', '--handle', 'bob', '--kind', 'human'])

    const original = (await run(['vein', 'create', '--title', 'Edge caching', '--goal', 'p95 under 200ms'])).result
    assert.equal(original.createdGoal, true)
    const joined = (await run(['vein', 'create', '--title', 'Rewrite hot path', '--goal', 'P95 under 200MS'], 'bob')).result
    assert.equal(joined.goalId, original.goalId, 'an open goal title, in any case, joins that goal')
    assert.notEqual(joined.createdGoal, true)
    assert.equal((await goalsTitled('p95 under 200ms')).length, 1)

    const mistyped = await attempt(['vein', 'create', '--title', 'Typo', '--goal', 'goal-2adcfd'])
    assert.notEqual(mistyped.code, 0)
    assert.equal(mistyped.result.error.code, 'NOT_FOUND', 'a malformed goal ID is not turned into a goal title')
    assert.equal((await goalsTitled('goal-2adcfd')).length, 0)

    const forced = (await run(['vein', 'create', '--title', 'Load shedding', '--new-goal', 'p95 under 200ms'], 'bob')).result
    assert.equal(forced.createdGoal, true)
    assert.notEqual(forced.goalId, original.goalId)

    const ambiguous = await attempt(['vein', 'create', '--title', 'Which one', '--goal', 'p95 under 200ms'])
    assert.notEqual(ambiguous.code, 0)
    assert.equal(ambiguous.result.error.code, 'AMBIGUOUS_GOAL')
    assert.deepEqual(ambiguous.result.error.details.goalIds.sort(), [original.goalId, forced.goalId].sort())
    assert.match(ambiguous.result.error.message, /--goal <goal ID>/)

    const duplicate = await run(['goal', 'show', forced.goalId])
    await run(['goal', 'update', forced.goalId, '--outcome', 'abandoned', '--revisions', JSON.stringify({ outcome: duplicate.revisions.outcome })], 'bob')
    const afterEnding = (await run(['vein', 'create', '--title', 'Which one', '--goal', 'p95 under 200ms'])).result
    assert.equal(afterEnding.goalId, original.goalId, 'an ended goal with the same title is not joined')

    // A retry finds the goal its first attempt created and still replays that attempt.
    const retry = ['vein', 'create', '--title', 'Retried', '--goal', 'p99 under 500ms', '--operation-id', 'vein-goal-retry']
    const first = await run(retry)
    assert.equal(first.result.createdGoal, true)
    const again = await run(retry)
    assert.equal(again.replayed, true)
    assert.deepEqual(again.result, first.result)
    assert.equal((await goalsTitled('p99 under 500ms')).length, 1)
  } finally {
    await service.stop()
    await rm(directory, { recursive: true, force: true })
  }
})
