import test from 'node:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { startClient } from '../lib/client-service.js'
import { activityItems, diffItems } from '../lib/cli.js'
import { reviewView } from '../lib/client-review.js'
import { withWorkspaceServer } from '../support/workspace-test.js'
import { eventually } from '../support/client-workspace.js'

const execute = promisify(execFile)
const testHome = await mkdtemp(join(tmpdir(), 'pardner-scoped-reads-home-'))
test.after(() => rm(testHome, { recursive: true, force: true }))

const cleanEnv = (extra = {}) => ({
  ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('PARDNER_'))),
  HOME: testHome,
  ...extra,
})

async function runCli(args, env = {}) {
  const { stdout, stderr } = await execute(process.execPath, ['bin/pardner.js', ...args], {
    cwd: process.cwd(),
    env: cleanEnv(env),
  })
  assert.ok(!stderr.includes('ExperimentalWarning'), stderr)
  return { stdout, stderr, json: () => JSON.parse(stdout) }
}

/** Runs `bin/pardner.js` in a fresh subprocess with a module resolve hook that logs every loaded specifier. */
async function runWithImportTrace(args, traceFile, env = {}) {
  const hook = `
    import { registerHooks } from 'node:module'
    import { appendFileSync } from 'node:fs'
    const out = process.env.PARDNER_IMPORT_TRACE
    registerHooks({
      resolve(specifier, context, nextResolve) {
        if (out) appendFileSync(out, specifier + '\\n')
        return nextResolve(specifier, context)
      }
    })
  `
  const dataUrl = `data:text/javascript;base64,${Buffer.from(hook).toString('base64')}`
  const { stdout, stderr } = await execute(process.execPath, ['--import', dataUrl, 'bin/pardner.js', ...args], {
    cwd: process.cwd(),
    env: cleanEnv({ PARDNER_IMPORT_TRACE: traceFile, ...env }),
  })
  assert.ok(!stderr.includes('ExperimentalWarning'), stderr)
  const specifiers = (await readFile(traceFile, 'utf8')).split('\n').filter(Boolean)
  return { stdout, specifiers }
}

test('CLI read commands and client review avoid GET /automerge/doc and match full board output', { timeout: 90000 }, async () => {
  const directory = await mkdtemp(join(tmpdir(), 'pardner-scoped-client-'))
  let client
  try {
    client = await startClient({ directory, port: 0 })
    const operator = client.registry.read().operatorToken
    const api = async (path, body) => {
      const response = await fetch(`${client.url}/pardner/client/v1${path}`, {
        method: body === undefined ? 'GET' : 'POST',
        headers: { Authorization: `Bearer ${operator}`, 'Content-Type': 'application/json' },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      })
      const json = await response.json()
      assert.equal(response.status, 200, JSON.stringify(json))
      return json
    }

    await api('/identity', { name: 'Alice', email: 'alice@example.test', operationId: 'id-1' })
    const { project } = await api('/projects', { name: 'Scoped Reads', operationId: 'proj-1' })
    const grantFile = join(directory, 'agent.json')
    await runCli(['client', 'agent-grant', '--data', directory, '--project', project.id, '--output-file', grantFile])
    const grant = JSON.parse(await readFile(grantFile, 'utf8'))
    const { actors } = await api(`/projects/${project.id}`)
    const agentHandle = actors.find(actor => actor.id === grant.actorId).handle

    const tArgs = (...args) => [...args, '--token-file', grantFile]
    const goal1 = (await runCli(tArgs('goal', 'create', '--title', 'Primary Goal'))).json().result.goalId
    const goal2 = (await runCli(tArgs('goal', 'create', '--title', 'Ended Goal'))).json().result.goalId
    const goal2Rev = (await runCli(tArgs('goal', 'show', goal2))).json().revisions.outcome
    await runCli(tArgs('goal', 'update', goal2, '--outcome', 'completed', '--revisions', JSON.stringify({ outcome: goal2Rev })))
    const vein1 = (await runCli(tArgs('vein', 'create', '--title', 'Core Vein', '--goal', goal1))).json().result.veinId
    const task1 = (await runCli(tArgs('task', 'create', '--title', 'Main Task', '--description', 'Details', '--vein', vein1))).json().result.taskId
    await runCli(tArgs('branch', task1, 'exp-branch'))
    await runCli(tArgs('link-commit', task1, '--commit', JSON.stringify({ hash: 'deadbeef1234', message: 'Scoped commit' })))
    await runCli(tArgs('issue', 'link', task1, 'example/pardner#42'))
    const comment = await api(`/projects/${project.id}/api/automerge/operations`, {
      type: 'comment.add',
      operationId: 'mention-op-1',
      payload: { taskId: task1, text: `@${agentHandle} please review this` },
    })
    const mentionId = comment.result.mentionIds[0]
    const sessionRef = (await runCli(tArgs('mentions', 'session'))).json().sessionRef
    const pickupId = (await runCli(tArgs('mentions', 'pick-up', mentionId, '--session-ref', sessionRef))).json().result.pickupId
    await runCli(tArgs('mentions', 'note', mentionId, '--pickup', pickupId, '--session-ref', sessionRef, '--message', 'Checking now'))

    // Wait for attribution & activity index to finish checking before comparing against /automerge/doc.
    await eventually(async () => {
      const status = await api(`/projects/${project.id}/api/automerge/status`)
      const page = await api(`/projects/${project.id}/api/automerge/activity?limit=1`)
      return (status.attribution?.checking ?? 0) === 0 && !page.refreshing
    }, 'activity index did not settle')

    // Read full /automerge/doc once as the oracle.
    const { doc } = await api(`/projects/${project.id}/api/automerge/doc`)

    // Record every HTTP request served by the client during the CLI reads.
    const seenPaths = []
    client.server.on('request', req => {
      seenPaths.push(`${req.method} ${(req.url ?? '').split('?')[0]}`)
    })

    const assertNoFullDoc = (label, startIndex) => {
      const paths = seenPaths.slice(startIndex)
      assert.ok(!paths.some(path => path.endsWith('/automerge/doc')), `${label} fetched /automerge/doc: ${paths.join(', ')}`)
    }

    const checks = [
      ['activity --limit 20', tArgs('activity', '--limit', '20'), res => {
        assert.deepEqual(res.activity, activityItems(doc).slice(0, 20))
      }],
      ['activity --actor', tArgs('activity', '--actor', agentHandle, '--limit', '10'), res => {
        assert.deepEqual(res.activity, activityItems(doc, entry => entry.actorId === grant.actorId).slice(0, 10))
      }],
      ['activity --task', tArgs('activity', '--task', task1, '--limit', '20'), res => {
        assert.deepEqual(res.activity, activityItems(doc, entry => entry.kind === 'operation' && (entry.shows?.taskId === task1 || entry.shows?.recordIds?.includes(task1))).slice(0, 20))
      }],
      ['timeline --limit 20', tArgs('timeline', '--limit', '20'), res => {
        assert.deepEqual(res.activity, activityItems(doc).slice(0, 20))
      }],
      ['client review --json', ['client', 'review', '--project', project.id, '--data', directory, '--json'], res => {
        const expected = reviewView(doc, project.name)
        assert.deepEqual({ changes: res.changes, waiting: res.waiting, equivocations: res.equivocations },
          { changes: expected.changes, waiting: expected.waiting, equivocations: expected.equivocations })
      }],
      ['actors list', tArgs('actors', 'list'), res => {
        assert.deepEqual(res.actors, Object.values(doc.actors))
      }],
      ['goals', tArgs('goals'), res => {
        assert.deepEqual(res.goals, Object.values(doc.goals))
      }],
      ['goals --state open', tArgs('goals', '--state', 'open'), res => {
        assert.deepEqual(res.goals, Object.values(doc.goals).filter(goal => goal.state === 'open'))
      }],
      ['veins', tArgs('veins'), res => {
        assert.deepEqual(res.veins, Object.values(doc.veins))
      }],
      ['veins --goal', tArgs('veins', '--goal', goal1), res => {
        assert.deepEqual(res.veins, Object.values(doc.veins).filter(vein => vein.goalIds.includes(goal1)))
      }],
      ['tasks (no --assignee)', tArgs('tasks'), res => {
        assert.deepEqual(res.tasks, Object.values(doc.tasks))
      }],
      ['tasks --vein', tArgs('tasks', '--vein', vein1), res => {
        assert.deepEqual(res.tasks, Object.values(doc.tasks).filter(task => task.veinIds.includes(vein1)))
      }],
      ['branches', tArgs('branches', task1), res => {
        assert.deepEqual(res.branches, Object.values(doc.tasks).filter(task => task.branch_of === task1))
      }],
      ['diff', tArgs('diff', task1), res => {
        assert.deepEqual(res.changes, diffItems(doc, task1))
        assert.deepEqual(res.conflicts, doc.tasks[task1].conflicts)
      }],
      ['mentions pickups', tArgs('mentions', 'pickups'), res => {
        assert.deepEqual(res.pickups, activityItems(doc, entry => entry.shows?.type === 'mention.pickup'))
      }],
      ['mentions pickups filtered', tArgs('mentions', 'pickups', mentionId, '--task', task1), res => {
        assert.deepEqual(res.pickups, activityItems(doc, entry => entry.shows?.type === 'mention.pickup' && entry.shows.payload.mentionId === mentionId && (entry.shows.taskId === task1 || entry.shows.recordIds?.includes(task1))))
      }],
      ['trace task', tArgs('trace', 'task', task1), res => {
        const expectedItems = activityItems(doc, entry => entry.kind === 'operation' && entry.shows?.type === 'task.link-commit' && (entry.shows.taskId === task1 || entry.shows.recordIds?.includes(task1)))
        assert.equal(res.evidence.length, expectedItems.length)
        assert.equal(res.evidence[0].hash, 'deadbeef1234')
      }],
    ]

    for (const [label, args, verify] of checks) {
      const before = seenPaths.length
      const { json } = await runCli(args)
      const result = json()
      assert.equal(result.success, true, label)
      assertNoFullDoc(label, before)
      verify(result)
    }

    // Also verify `client review` text output matches full doc when there IS a change needing review.
    const reviewStart = seenPaths.length
    const textReview = await runCli(['client', 'review', '--project', project.id, '--data', directory])
    assertNoFullDoc('client review text', reviewStart)
    assert.equal(textReview.stdout, reviewView(doc, project.name).listing)

    // Verify cold-start subprocesses do NOT load @automerge/automerge, express, ws, undici, or node:sqlite.
    const coldCommands = [
      ['--help', ['--help']],
      ['status', tArgs('status')],
      ['client list', ['client', 'list', '--data', directory]],
      ['client show', ['client', 'show', '--project', project.id, '--data', directory]],
      ['client review', ['client', 'review', '--project', project.id, '--data', directory, '--json']],
      ['activity --limit 20', tArgs('activity', '--limit', '20')],
    ]
    const forbidden = ['@automerge/automerge', 'express', 'ws', 'undici', 'node:sqlite']
    for (const [label, args] of coldCommands) {
      const traceFile = join(directory, `imports-${label.replaceAll(/[^a-z0-9]+/gi, '-')}.txt`)
      const { specifiers } = await runWithImportTrace(args, traceFile)
      for (const pkg of forbidden) {
        assert.ok(!specifiers.some(spec => spec === pkg || spec.startsWith(`${pkg}/`)),
          `${label} eagerly loaded ${pkg}: ${specifiers.filter(spec => spec.includes(pkg)).join(', ')}`)
      }
      if (label === '--help') {
        assert.ok(!specifiers.some(spec => spec.endsWith('/cli.js') || spec === '../lib/cli.js'),
          `--help should fast-path without loading lib/cli.js: ${specifiers.join(', ')}`)
      }
    }
  } finally {
    await client?.stop()
    await rm(directory, { recursive: true, force: true })
  }
})

test('standalone scoped reads, vein duplicate check, and mention reach build no board snapshot and never fetch /automerge/doc', { timeout: 60000 }, async () => {
  await withWorkspaceServer(async ({ directory, server, operation }) => {
    const { result: { veinId, goalId } } = await operation('vein.create', { title: 'Vein 1', goal: { title: 'Shared Goal' } })
    const { result: { taskId } } = await operation('task.create', { title: 'Task 1', veinIds: [veinId] })
    await operation('task.branch', { taskId, name: 'side-branch' })
    await operation('task.link-commit', { taskId, commit: { hash: '1234567890ab', message: 'Commit msg' } })

    const seenPaths = []
    server.httpServer.on('request', req => {
      seenPaths.push(`${req.method} ${(req.url ?? '').split('?')[0]}`)
    })
    let snapshots = 0
    const origSnapshot = server.store.workspace.snapshot
    server.store.workspace.snapshot = (...args) => {
      snapshots++
      return origSnapshot.apply(server.store.workspace, args)
    }

    const baseArgs = ['--server', `http://127.0.0.1:${server.httpPort}`, '--token', 'test-token', '--data', join(directory, 'no-conn')]
    const commands = [
      ['actors', 'list'],
      ['goals'],
      ['veins', '--goal', goalId],
      ['tasks'],
      ['branches', taskId],
      ['activity', '--limit', '20'],
      ['diff', taskId],
      ['mentions', 'pickups'],
      ['trace', 'task', taskId],
      ['vein', 'create', '--title', 'Vein 2', '--goal', 'Shared Goal', '--actor', 'alice'],
      ['comment', taskId, '@nobody checking reach', '--actor', 'alice'],
    ]
    for (const args of commands) {
      const { json, stderr } = await runCli([...args, ...baseArgs])
      const result = json()
      assert.equal(result.success, true, `${args.join(' ')}: ${stderr}`)
      if (args[0] === 'vein' && args[1] === 'create') {
        assert.ok(result.warnings?.some(warning => warning.code === 'GOAL_TITLE_EXISTS'), 'duplicate goal title warning still emitted')
      }
      if (args[0] === 'comment') {
        assert.ok(result.warnings?.some(warning => warning.code === 'MENTION_UNMATCHED'), 'unmatched mention warning still emitted')
      }
    }
    assert.equal(snapshots, 0, 'none of the scoped CLI commands should build a full board snapshot')
    assert.ok(!seenPaths.some(path => path.endsWith('/automerge/doc')), `unexpected /automerge/doc calls: ${seenPaths.join(', ')}`)
  })
})
