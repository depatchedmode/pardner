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

async function withAlice(test) {
  const directory = await mkdtemp(join(tmpdir(), 'pardner-cli-veins-'))
  const service = await startCliService(directory)
  const attempt = args => cli(directory, [...args, '--actor', 'alice'])
  const run = async args => {
    const output = await attempt(args)
    assert.equal(output.code, 0, output.stdout + output.stderr)
    return output
  }
  try {
    await run(['actors', 'register', 'alice', '--handle', 'alice', '--kind', 'human'])
    await test({ attempt, run })
  } finally {
    await service.stop()
    await rm(directory, { recursive: true, force: true })
  }
}

it('creates a goal from a title already taken by an open goal and names that goal in a warning', { timeout: 30000 }, async () => {
  await withAlice(async ({ run }) => {
    const first = await run(['vein', 'create', '--title', 'Edge caching', '--goal', 'p95 under 200ms'])
    assert.equal(first.result.warnings, undefined)
    const original = first.result.result.goalId

    const retitled = ['vein', 'create', '--title', 'Rewrite hot path', '--goal', 'P95 under 200ms', '--operation-id', 'second-goal']
    const second = await run(retitled)
    assert.equal(second.result.result.createdGoal, true, 'a title always creates a goal')
    const duplicate = second.result.result.goalId
    assert.notEqual(duplicate, original)
    assert.deepEqual(second.result.warnings?.map(({ code, details }) => ({ code, details })),
      [{ code: 'GOAL_TITLE_EXISTS', details: { goalIds: [original] } }])
    assert.match(second.stderr, new RegExp(`Warning: .*${original}`))

    const replay = await run(retitled)
    assert.equal(replay.result.result.goalId, duplicate)
    assert.deepEqual(replay.result.warnings?.[0].details.goalIds, [original], 'a retry does not name the goal it created')

    const joined = await run(['vein', 'create', '--title', 'Trim payloads', '--goal', original])
    assert.equal(joined.result.result.goalId, original, 'an existing goal ID joins that goal')
    assert.equal(joined.result.result.createdGoal, undefined)
    assert.equal(joined.result.warnings, undefined)

    const { revisions } = (await run(['goal', 'show', original])).result
    await run(['goal', 'update', original, '--outcome', 'completed', '--revisions', JSON.stringify({ outcome: revisions.outcome })])
    const third = await run(['vein', 'create', '--title', 'Smaller images', '--goal', 'p95 under 200ms'])
    assert.deepEqual(third.result.warnings?.[0].details.goalIds, [duplicate], 'only open goals are named')
  })
})

it('refuses a goal-ID-shaped --goal that names no goal and creates nothing', { timeout: 30000 }, async () => {
  await withAlice(async ({ attempt, run }) => {
    const typo = await attempt(['vein', 'create', '--title', 'Typo', '--goal', 'goal-2adcfd'])
    assert.notEqual(typo.code, 0, typo.stdout)
    assert.equal(typo.result.error.code, 'NOT_FOUND')
    assert.match(typo.result.error.message, /goal-2adcfd.*pardner goals.*pardner goal create/)
    assert.deepEqual((await run(['goals'])).result.goals, [])
    assert.deepEqual((await run(['veins'])).result.veins, [])
  })
})

it('names every open goal with the title and tells how to move the vein onto one of them', { timeout: 30000 }, async () => {
  await withAlice(async ({ run }) => {
    const first = (await run(['vein', 'create', '--title', 'Edge caching', '--goal', 'p95 under 200ms'])).result.result.goalId
    const second = (await run(['goal', 'create', '--title', 'p95 under 200ms'])).result.result.goalId

    const created = (await run(['vein', 'create', '--title', 'Rewrite hot path', '--goal', 'p95 under 200ms'])).result
    const { veinId, goalId: stray } = created.result
    const [warning] = created.warnings
    assert.equal(warning.code, 'GOAL_TITLE_EXISTS')
    assert.deepEqual([...warning.details.goalIds].sort(), [first, second].sort())
    assert.match(warning.message, new RegExp(`pardner vein show ${veinId}\\b`))
    assert.match(warning.message, new RegExp(`pardner vein update ${veinId} --goal GOAL_ID --revisions`))

    const { revisions } = (await run(['vein', 'show', veinId])).result
    await run(['vein', 'update', veinId, '--goal', first, '--revisions', JSON.stringify({ goalId: revisions.goalId })])
    assert.deepEqual((await run(['vein', 'show', veinId])).result.vein.goalIds, [first])
    assert.equal((await run(['veins'])).result.veins.length, 2, 'moving the vein makes no second vein')
    assert.ok((await run(['goals'])).result.goals.some(goal => goal.id === stray), 'the goal the title created stands')
  })
})

it('joins the goal named by an ID with surrounding whitespace instead of creating a goal', { timeout: 30000 }, async () => {
  await withAlice(async ({ run }) => {
    const goalId = (await run(['vein', 'create', '--title', 'Edge caching', '--goal', 'p95 under 200ms'])).result.result.goalId
    const joined = (await run(['vein', 'create', '--title', 'Rewrite hot path', '--goal', `\t${goalId}  `])).result
    assert.equal(joined.result.goalId, goalId)
    assert.equal(joined.result.createdGoal, undefined)
    assert.deepEqual((await run(['goals'])).result.goals.map(goal => goal.id), [goalId])
  })
})
