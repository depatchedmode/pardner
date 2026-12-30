import { it } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm, stat } from 'node:fs/promises'
import { DatabaseSync } from 'node:sqlite'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { request as httpRequest } from 'node:http'
import { randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import AutomergeSyncServer from '../automerge-sync-server.js'
import { ACTORS } from '../support/workspace-test.js'
import { FakeCursorCloud } from '../support/fake-cursor-cloud.js'
import { FakeT3 } from '../support/fake-t3-server.js'
import { T3Rejected, T3Unknown } from '../lib/t3-mcp-client.js'

const THREAD = 'thread-pardner'

/** Waits for a step in T3, and fails instead of waiting forever when it never comes. */
async function until(ready, step) {
  for (const deadline = performance.now() + 10_000; !ready(); await delay(5)) assert.ok(performance.now() < deadline, `Timed out waiting for ${step}`)
}

/** Holds the next answer of one T3 call until `release()`; `asked()` waits for T3 to have given it. */
function holdAnswer(transport, method) {
  const ask = transport[method].bind(transport), late = Promise.withResolvers()
  let answered = false
  transport[method] = async (...input) => {
    const reply = await ask(...input)
    answered = true
    await late.promise
    return reply
  }
  return { asked: () => until(() => answered, `the ${method}`), release: () => late.resolve() }
}

/**
 * A real service and control ledger driving the real MCP client over HTTP against
 * a scripted T3. Polling is manual (`/pardner/control/poll`) so each step is
 * deterministic; restarts reopen the same data directory as a new process would.
 */
async function withControl(run, { version, pollMs = 60_000, staleAfterMs = 60_000, cloud = {} } = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'pardner-control-'))
  const t3 = await new FakeT3({ version }).start()
  t3.thread(THREAD)
  const time = { offset: 0 }
  let server
  const open = async () => {
    server = new AutomergeSyncServer({ directory, actors: ACTORS, env: {}, apiToken: 'test-token', httpPort: 0, wsPort: 0, logger: {},
      control: { cloud, pollMs, staleAfterMs, clock: () => Date.now() + time.offset } })
    await server.start()
  }
  const api = async (path, body, headers = {}) => {
    const response = await fetch(`http://127.0.0.1:${server.httpPort}${path}`, { method: body === undefined ? 'GET' : 'POST',
      headers: { Authorization: 'Bearer test-token', 'Content-Type': 'application/json', Connection: 'close', ...headers },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }) })
    return { ...(await response.json()), httpStatus: response.status }
  }
  const ok = async (path, body) => {
    const reply = await api(path, body)
    assert.equal(reply.httpStatus, 200, JSON.stringify(reply))
    return reply.result
  }
  const operation = async (type, payload, actorId = 'alice') => (await api('/automerge/operations', { type, payload, actorId, operationId: randomUUID() })).result
  const restart = async () => { await server.stop(); await open() }
  const poll = () => ok('/pardner/control/poll', {})
  const execution = async id => (await api('/pardner/control')).executions.find(row => row.id === id)
  const session = async () => (await api('/pardner/control')).sessions.find(row => row.threadId === THREAD)
  const setup = async () => {
    const taskId = (await operation('task.create', { title: 'Build the control pane' })).taskId
    await ok('/pardner/control/credential', { origin: t3.origin, pairingCode: t3.issueCode() })
    await ok('/pardner/control/projects', { id: 'pardner', name: 'Pardner', repository: 'depatchedmode/pardner' })
    await ok('/pardner/control/sessions', { projectId: 'pardner', threadId: THREAD, actorId: 'builder', allowedTaskIds: [taskId], allowedFromActorIds: ['alice'] })
    return taskId
  }
  const dispatch = (taskId, id, text = id, overrides = {}) => api('/pardner/control/executions',
    { id, threadId: THREAD, actorId: 'builder', taskId, fromActorId: 'alice', text, ...overrides })
  try {
    await open()
    await run({ directory, t3, api, ok, poll, restart, setup, dispatch, execution, session, operation, time, server: () => server })
  } finally {
    await server?.stop().catch(() => {})
    await t3.stop()
    await rm(directory, { recursive: true, force: true })
  }
}

it('pairs one private credential, records registry identity honestly, and refuses unqualified threads', () => withControl(async ({ directory, t3, api, setup, server }) => {
  const expired = await api('/pardner/control/credential', { origin: t3.origin, pairingCode: 'not-a-code' })
  assert.equal(expired.httpStatus, 502)
  assert.equal(expired.t3Code, 'pairing_rejected')
  const taskId = await setup()
  assert.equal((await stat(join(directory, 't3-credential.json'))).mode & 0o777, 0o600)
  for (const file of ['control.sqlite', 'control.sqlite-wal', 'control.sqlite-shm']) assert.equal((await stat(join(directory, file))).mode & 0o777, 0o600, file)
  const state = await api('/pardner/control')
  assert.equal(JSON.stringify(state).includes([...t3.tokens.keys()][0]), false, 'the token never leaves the service')
  assert.equal(state.credential.status, 'valid')
  assert.ok(state.credential.expiresAt > Date.now() + 29 * 24 * 60 * 60 * 1000)
  const [mapped] = state.sessions
  assert.deepEqual([mapped.provider, mapped.actorId, mapped.project.repository, mapped.identity.runtimeMode], ['t3', 'builder', 'depatchedmode/pardner', 'approval-required'])
  assert.deepEqual(mapped.location, { kind: 'local', host: mapped.location.host, worktreePath: null, branch: null }, 'no worktree is invented for a project-folder thread')
  assert.equal(mapped.identity.environmentId, 'environment-fake')

  t3.thread('thread-broad', { runtimeMode: 'full-access' })
  t3.thread('thread-child', { parentThreadId: THREAD })
  const refusals = [
    [{ threadId: 'thread-broad', actorId: 'reviewer' }, 'UNQUALIFIED_THREAD'],
    [{ threadId: 'thread-child', actorId: 'reviewer' }, 'UNQUALIFIED_THREAD'],
    [{ threadId: THREAD, actorId: 'reviewer' }, 'AMBIGUOUS_ROUTE'],
    [{ threadId: 'thread-broad', actorId: 'alice' }, 'UNKNOWN_ACTOR'],
    [{ threadId: 'thread-broad', actorId: 'reviewer', allowedTaskIds: ['*'] }, 'INVALID_ARGUMENT'],
  ]
  for (const [overrides, code] of refusals) {
    const reply = await api('/pardner/control/sessions', { projectId: 'pardner', allowedTaskIds: [taskId], allowedFromActorIds: ['alice'], ...overrides })
    assert.equal(reply.code, code, JSON.stringify(overrides))
  }
  // Changing control settings needs the local loopback page; a LAN address reaches the gate itself.
  const remote = await new Promise((resolve, reject) => {
    const body = JSON.stringify({ id: 'other', name: 'Other' })
    const req = httpRequest({ host: '127.0.0.1', port: server().httpPort, path: '/pardner/control/projects', method: 'POST',
      headers: { Host: '192.168.1.9', Authorization: 'Bearer test-token', 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) } }, res => {
      let text = ''
      res.on('data', chunk => { text += chunk })
      res.on('end', () => resolve({ status: res.statusCode, ...JSON.parse(text) }))
    })
    req.on('error', reject)
    req.end(body)
  })
  assert.deepEqual([remote.status, remote.code], [403, 'LOCAL_ADMIN_REQUIRED'])
  assert.equal((await api('/pardner/control')).projects.length, 1)
  assert.equal(t3.sends.length, 0)
}))

it('rejects wrong and revoked routes before any T3 submission', () => withControl(async ({ t3, ok, poll, setup, dispatch, execution, operation }) => {
  const taskId = await setup()
  const other = (await operation('task.create', { title: 'Unauthorized task' })).taskId
  for (const overrides of [{ actorId: 'reviewer' }, { fromActorId: 'bob' }, { taskId: other }]) {
    const reply = await dispatch(taskId, `wrong-${randomUUID()}`, 'wrong', overrides)
    assert.equal(reply.code, 'ROUTE_REJECTED', JSON.stringify(overrides))
  }
  assert.equal((await dispatch(taskId, 'stranger', 'x', { threadId: 'thread-unmapped' })).code, 'NOT_FOUND')
  await poll()
  assert.equal(t3.sends.length, 0)
  // Revoking the task keeps already queued intent held rather than dispatching it.
  await ok('/pardner/control/sessions/authorize', { threadId: THREAD, allowedTaskIds: [other], allowedFromActorIds: ['alice'] })
  assert.equal((await dispatch(other, 'allowed')).httpStatus, 200)
  await ok('/pardner/control/sessions/authorize', { threadId: THREAD, allowedTaskIds: [taskId], allowedFromActorIds: ['alice'] })
  await poll()
  assert.deepEqual([(await execution('allowed')).state, (await execution('allowed')).reason], ['queued', 'This route is no longer authorized'])
  assert.equal(t3.sends.length, 0)
}))

it('holds follow-ups, shows approval blocks and verdicts, and rebuilds everything after a restart', () => withControl(async ({ t3, api, ok, poll, restart, setup, dispatch, execution, session }) => {
  const taskId = await setup()
  await dispatch(taskId, 'first', 'Implement the pane')
  await dispatch(taskId, 'second', 'Follow up on review')
  await poll()
  const first = await execution('first')
  assert.deepEqual([first.state, first.runId, (await execution('second')).state], ['running', `run:thread:${THREAD}:ordinal:1`, 'queued'])
  assert.deepEqual(t3.sends.map(send => send.mode), ['queue'])

  t3.block(first.runId)
  await poll()
  const blocked = await execution('first')
  assert.equal(blocked.state, 'blocked')
  assert.equal(blocked.approval.decideAt, t3.threads.get(THREAD).link, 'approvals are decided in T3 through its thread link')
  assert.equal((await execution('second')).state, 'queued')
  assert.equal((await api('/pardner/control/executions/verdicts', { id: 'first', kind: 'human', verdict: 'accepted', actorId: 'alice', evidence: 'early' })).code, 'INVALID_EXECUTION_STATE')

  // The controller restarts while the run is blocked: nothing is prompted again.
  await restart()
  await poll()
  assert.equal((await execution('first')).state, 'blocked')
  assert.equal((await execution('second')).state, 'queued')
  assert.equal(t3.sends.length, 1)

  t3.unblock(first.runId)
  t3.say(first.runId, 'Implemented the pane and its tests.')
  t3.finish(first.runId)
  await poll()
  const done = await execution('first')
  assert.deepEqual([done.state, done.completion, done.checker, done.human], ['terminal', 'completed', null, null], 'completion is not acceptance')
  assert.equal(done.output.text, 'Implemented the pane and its tests.')
  assert.equal((await execution('second')).state, 'running', 'the held follow-up is submitted once the thread is free')

  await ok('/pardner/control/executions/artifacts', { id: 'first', kind: 'commit', reference: 'abc1234', actorId: 'builder' })
  assert.equal((await api('/pardner/control/executions/verdicts', { id: 'first', kind: 'checker', verdict: 'accepted', actorId: 'builder', evidence: 'self-check' })).code, 'FORBIDDEN')
  assert.equal((await api('/pardner/control/executions/verdicts', { id: 'first', kind: 'human', verdict: 'accepted', actorId: 'reviewer', evidence: 'agent' })).code, 'FORBIDDEN')
  await ok('/pardner/control/executions/verdicts', { id: 'first', kind: 'checker', verdict: 'accepted', actorId: 'reviewer', evidence: 'Tests pass at abc1234' })
  const checked = await execution('first')
  assert.deepEqual([checked.completion, checked.checker.verdict, checked.human], ['completed', 'accepted', null])
  await ok('/pardner/control/executions/verdicts', { id: 'first', kind: 'human', verdict: 'rejected', actorId: 'alice', evidence: 'Needs a stale-read label' })

  await restart()
  const rebuilt = await execution('first')
  assert.deepEqual([rebuilt.runId, rebuilt.output.text, rebuilt.artifacts[0].reference, rebuilt.checker.verdict, rebuilt.human.verdict],
    [first.runId, 'Implemented the pane and its tests.', 'abc1234', 'accepted', 'rejected'])
  assert.equal((await session()).actorId, 'builder')
  assert.equal((await api('/pardner/control')).credential.status, 'valid')
  t3.finish((await execution('second')).runId)
  await poll()
  assert.equal((await execution('second')).outcome, 'completed', 'a fresh read after restart reconciles the terminal record')
  assert.equal(t3.sends.length, 2)
}))

it('reconciles a lost reply to the exact run without resubmitting, and quarantines what it cannot find', () => withControl(async ({ t3, ok, poll, setup, dispatch, execution, session }) => {
  const taskId = await setup()
  t3.loseNextSendReply = true
  await dispatch(taskId, 'lost')
  await poll()
  const found = await execution('lost')
  assert.deepEqual([found.state, found.runId, found.reconciliation.established], ['running', `run:thread:${THREAD}:ordinal:1`, true])
  assert.equal(t3.sends.length, 1)

  // T3 does not show a message while it is still queued, so this lookup finds nothing.
  t3.finish(found.runId)
  t3.loseNextSendReply = true
  const raw = t3.tool.bind(t3)
  t3.tool = (client, name, input) => name === 't3_thread_read' && input.view === 'messages' ? { ...raw(client, name, input), items: [] } : raw(client, name, input)
  await dispatch(taskId, 'hidden')
  await dispatch(taskId, 'next')
  await poll()
  const hidden = await execution('hidden')
  assert.equal(hidden.state, 'unknown')
  assert.match(hidden.reconciliation.reason, /absence does not prove non-acceptance/)
  assert.equal((await execution('next')).state, 'queued', 'an unresolved outcome blocks context reuse')
  assert.match((await session()).blocker, /Unknown outcome/)
  assert.equal(t3.sends.length, 2)
  // Once T3 shows the message, a later reconciliation establishes the exact run.
  t3.tool = raw
  const reconciled = await ok('/pardner/control/executions/reconcile', { id: 'hidden' })
  assert.deepEqual([reconciled.established, reconciled.runId], [true, `run:thread:${THREAD}:ordinal:2`])
  t3.finish(reconciled.runId)
  await poll()
  assert.equal((await execution('next')).state, 'running')
  assert.equal(t3.sends.length, 3)
}))

it('recovers a crash before persisting acceptance and repeats a cancellation the crash interrupted', () => withControl(async ({ directory, t3, ok, poll, restart, setup, dispatch, execution, session, api, server }) => {
  const taskId = await setup()
  await dispatch(taskId, 'crashed')
  await poll()
  const { runId } = await execution('crashed')
  await server().stop()
  // As if the process died after T3 accepted but before it saved the run.
  const database = new DatabaseSync(join(directory, 'control.sqlite'))
  database.prepare("UPDATE executions SET state = 'submitting', run_id = NULL WHERE id = 'crashed'").run()
  database.close()
  await restart()
  await poll()
  assert.deepEqual([(await execution('crashed')).state, (await execution('crashed')).runId], ['running', runId])
  assert.equal(t3.sends.length, 1)

  // A crash after saving cancel_requested but before the interrupt was sent.
  await dispatch(taskId, 'held')
  await server().stop()
  const ledger = new DatabaseSync(join(directory, 'control.sqlite'))
  ledger.prepare("UPDATE executions SET state = 'cancel_requested' WHERE id = 'crashed'").run()
  ledger.prepare('INSERT OR IGNORE INTO holds VALUES (?, ?)').run(THREAD, `Cancellation of ${runId} holds queued work`)
  ledger.close()
  t3.say(runId, 'Partial work before cancellation')
  await restart()
  await poll()
  assert.deepEqual(t3.interrupts.map(entry => [entry.runId, entry.stop]), [[runId, undefined]], 'the exact run is interrupted, never with stop')
  const cancelled = await execution('crashed')
  assert.deepEqual([cancelled.state, cancelled.outcome, cancelled.output.text], ['terminal', 'interrupted', 'Partial work before cancellation'])
  assert.equal((await execution('held')).state, 'queued', 'queued work stays held after cancellation')
  assert.match((await session()).blocker, /Cancellation/)

  await ok('/pardner/control/sessions/release', { threadId: THREAD, evidence: 'Confirmed the cancelled run ended' })
  await poll()
  const next = await execution('held')
  assert.equal(next.state, 'running')
  // A delayed cancel of the finished execution cannot reach the newer run.
  assert.equal((await api('/pardner/control/executions/cancel', { id: 'crashed' })).code, 'INVALID_EXECUTION_STATE')
  assert.equal(t3.runById(next.runId).status, 'running')
  assert.equal(t3.interrupts.length, 1)
}))

it('cancels an active run only on a terminal fresh read and preserves its partial output', () => withControl(async ({ t3, ok, poll, setup, dispatch, execution }) => {
  const taskId = await setup()
  await dispatch(taskId, 'long')
  await poll()
  const { runId } = await execution('long')
  t3.say(runId, 'Halfway there')
  t3.slowInterrupt = true
  const requested = await ok('/pardner/control/executions/cancel', { id: 'long' })
  assert.equal(requested.state, 'cancel_requested', 'interrupt_requested is not terminal')
  t3.slowInterrupt = false
  t3.finish(runId, 'interrupted')
  await poll()
  const ended = await execution('long')
  assert.deepEqual([ended.state, ended.outcome, ended.output.text, ended.output.truncated, ended.output.settled], ['terminal', 'interrupted', 'Halfway there', false, false])
  // Output written after T3 reported the end is picked up by the confirming read.
  t3.say(runId, 'Last words')
  await poll()
  assert.deepEqual([(await execution('long')).output.text, (await execution('long')).output.settled], ['Halfway there\n\nLast words', true])
}))

it('refuses verdicts and artifacts for work withdrawn before T3 started a run, and keeps them for a run that failed', () => withControl(async ({ t3, api, ok, poll, setup, dispatch, execution }) => {
  const taskId = await setup()
  await dispatch(taskId, 'active')
  await dispatch(taskId, 'withdrawn')
  await poll()
  assert.deepEqual([(await execution('active')).state, (await execution('withdrawn')).state], ['running', 'queued'])
  const withdrawn = await ok('/pardner/control/executions/cancel', { id: 'withdrawn' })
  assert.deepEqual([withdrawn.state, withdrawn.outcome, withdrawn.reason, withdrawn.runId], ['terminal', 'cancelled', 'Cancelled before submission', null])

  const verdict = await api('/pardner/control/executions/verdicts', { id: 'withdrawn', kind: 'human', verdict: 'accepted', actorId: 'alice', evidence: 'Looks done' })
  assert.deepEqual([verdict.httpStatus, verdict.code], [409, 'INVALID_EXECUTION_STATE'], JSON.stringify(verdict))
  assert.match(verdict.error, /never started a T3 run/)
  const artifact = await api('/pardner/control/executions/artifacts', { id: 'withdrawn', kind: 'note', reference: 'Nothing ran', actorId: 'alice' })
  assert.deepEqual([artifact.httpStatus, artifact.code], [409, 'INVALID_EXECUTION_STATE'], JSON.stringify(artifact))
  const untouched = await execution('withdrawn')
  assert.deepEqual([untouched.verdicts, untouched.artifacts, untouched.human], [[], [], null], 'nothing is recorded')

  // A run that started and then failed has partial work to judge.
  t3.finish((await execution('active')).runId, 'failed')
  await poll()
  assert.equal((await execution('active')).outcome, 'failed')
  await ok('/pardner/control/executions/verdicts', { id: 'active', kind: 'human', verdict: 'rejected', actorId: 'alice', evidence: 'Failed halfway' })
  await ok('/pardner/control/executions/artifacts', { id: 'active', kind: 'note', reference: 'Failure log reviewed', actorId: 'alice' })
  assert.deepEqual([(await execution('active')).human.verdict, (await execution('active')).artifacts.length], ['rejected', 1])
  assert.equal(t3.sends.length, 1, 'the withdrawn intent never reached T3')
}))

it('retries an output capture that failed instead of keeping the failure', () => withControl(async ({ t3, poll, setup, dispatch, execution }) => {
  const taskId = await setup()
  await dispatch(taskId, 'flaky')
  await poll()
  const { runId } = await execution('flaky')
  t3.say(runId, 'Finished the work')
  t3.finish(runId)
  const raw = t3.tool.bind(t3)
  t3.tool = (client, name, input) => {
    if (name === 't3_thread_read' && input.maxCharsPerItem === 4000) throw Object.assign(new Error('busy'), { t3Code: 'invalid_request' })
    return raw(client, name, input)
  }
  await poll()
  const failed = (await execution('flaky')).output
  assert.deepEqual([failed.text, failed.settled], [null, false])
  assert.match(failed.error, /busy/)
  t3.tool = raw
  await poll()
  await poll()
  assert.deepEqual([(await execution('flaky')).output.text, (await execution('flaky')).output.error, (await execution('flaky')).output.settled], ['Finished the work', null, true])
}))

it('shows stale reads and holds dispatch for an unqualified T3, an unqualified mode, or an expired credential', () => withControl(async ({ t3, api, ok, poll, setup, dispatch, execution, session, time }) => {
  const taskId = await setup()
  await poll()
  assert.equal((await session()).stale, false)
  assert.match((await session()).holds.join(), /T3 9\.9\.9 is not qualified/)
  await dispatch(taskId, 'waiting')
  await poll()
  assert.equal((await execution('waiting')).state, 'queued')
  assert.equal((await api('/pardner/control/sessions/release', { threadId: THREAD, evidence: 'Reviewed a cancellation' })).code, 'VERSION_ACCEPTANCE_REQUIRED')
  await ok('/pardner/control/sessions/release', { threadId: THREAD, evidence: 'Requalified 9.9.9 with npm run test:t3-qualification', acceptVersion: true })
  await poll()
  assert.equal((await execution('waiting')).state, 'running')
  assert.deepEqual((await api('/pardner/control')).acceptedVersions, ['9.9.9'])

  t3.threads.get(THREAD).runtimeMode = 'full-access'
  await poll()
  assert.match((await session()).holds.join(), /runtime mode is full-access/)

  const observedAt = (await session()).observedAt
  await t3.stop()
  time.offset = 120_000
  await poll()
  const stale = await session()
  assert.deepEqual([stale.stale, stale.observedAt], [true, observedAt])
  assert.match(stale.health.error, /No conclusive T3 reply/)
  assert.equal((await execution('waiting')).stale, true)
  assert.equal((await execution('waiting')).observedAt <= observedAt, true)

  time.offset = 31 * 24 * 60 * 60 * 1000
  assert.equal((await api('/pardner/control')).credential.status, 'expired')
  await poll()
  assert.match((await session()).health.error, /credential is expired/)
}, { version: '9.9.9' }))

it('refuses a retry from a re-paired credential, which T3 would not deduplicate', () => withControl(async ({ t3, api, ok, poll, setup, dispatch, execution }) => {
  const taskId = await setup()
  await dispatch(taskId, 'first')
  await poll()
  t3.finish((await execution('first')).runId)
  // A lost reply on a queued message that reconciliation cannot see yet.
  t3.loseNextSendReply = true
  const raw = t3.tool.bind(t3)
  t3.tool = (client, name, input) => name === 't3_thread_read' && input.view === 'messages' ? { ...raw(client, name, input), items: [] } : raw(client, name, input)
  await dispatch(taskId, 'uncertain')
  await poll()
  assert.equal((await execution('uncertain')).state, 'unknown')
  const before = (await api('/pardner/control')).credential.credentialId
  await ok('/pardner/control/credential', { origin: t3.origin, pairingCode: t3.issueCode() })
  assert.notEqual((await api('/pardner/control')).credential.credentialId, before)
  const retry = await api('/pardner/control/executions/resolve', { id: 'uncertain', decision: 'retry', evidence: 'Try again' })
  assert.equal(retry.code, 'CREDENTIAL_CHANGED')
  await ok('/pardner/control/executions/resolve', { id: 'uncertain', decision: 'abandon', evidence: 'Checked T3 by hand; the run ran once' })
  assert.deepEqual([(await execution('uncertain')).state, (await execution('uncertain')).outcome], ['terminal', 'abandoned'])
  assert.equal(t3.sends.length, 2)
}))

it('defers startup recovery, rather than skipping it, while T3 is unreachable at startup', () => withControl(async ({ directory, t3, poll, restart, setup, dispatch, execution, session, server }) => {
  const taskId = await setup()
  await dispatch(taskId, 'during-outage')
  await poll()
  const { runId } = await execution('during-outage')
  await server().stop()
  const database = new DatabaseSync(join(directory, 'control.sqlite'))
  database.prepare("UPDATE executions SET state = 'submitting', run_id = NULL WHERE id = 'during-outage'").run()
  database.close()
  const port = Number(new URL(t3.origin).port)
  await t3.stop()
  await restart()
  await poll()
  assert.equal((await execution('during-outage')).state, 'unknown')
  assert.match((await session()).health.error, /No conclusive T3 reply/)
  t3.server.listen(port, '127.0.0.1')
  await new Promise(resolve => t3.server.once('listening', resolve))
  await poll()
  assert.deepEqual([(await execution('during-outage')).state, (await execution('during-outage')).runId], ['running', runId])
  assert.equal(t3.sends.length, 1)
}))

it('keeps the pairing asked for last when an earlier one is answered after it', () => withControl(async ({ t3, api, restart }) => {
  const slow = await new FakeT3().start()
  try {
    slow.hold()
    const earlier = api('/pardner/control/credential', { origin: slow.origin, pairingCode: slow.issueCode() })
    await until(() => slow.held.length, 'the earlier pairing to reach T3')
    assert.equal((await api('/pardner/control/credential', { origin: t3.origin, pairingCode: t3.issueCode() })).httpStatus, 200)
    slow.answer()
    const refused = await earlier
    assert.deepEqual([refused.httpStatus, refused.code], [409, 'CREDENTIAL_CHANGED'])
    assert.equal((await api('/pardner/control')).credential.origin, t3.origin)
    await restart()
    assert.equal((await api('/pardner/control')).credential.origin, t3.origin, 'the saved credential is the one in use')
  } finally { await slow.stop() }
}))

it('never repeats an answered cancellation on another T3 server paired meanwhile', () => withControl(async ({ t3, poll, setup, dispatch, execution, server, time }) => {
  const taskId = await setup()
  const other = await new FakeT3().start(), late = Promise.withResolvers()
  try {
    other.thread(THREAD)
    const unrelated = other.foreignRun(THREAD)
    await poll()
    await dispatch(taskId, 'run')
    await poll()
    const { control } = server(), original = control.execution.transport
    // The owner's cancel loses its reply, so a later poll repeats it.
    original.interrupt = async () => { throw new T3Unknown('Lost reply') }
    await assert.rejects(control.cancel('run'), T3Unknown)
    assert.equal((await execution('run')).state, 'cancel_requested')
    let repeated = false
    original.interrupt = () => { repeated = true; return late.promise }
    time.offset = 60_000
    const pass = control.poll()
    await until(() => repeated, 'the cancellation to be repeated')
    await control.pair({ origin: other.origin, pairingCode: other.issueCode() })
    late.reject(new T3Rejected('auth_invalid', 'Revoked'))
    await pass
    await poll()
    assert.deepEqual([unrelated.status, other.interrupts], ['running', []])
    assert.equal((await execution('run')).state, 'running')
  } finally {
    // A failure above must not leave the poll waiting, or the service could not stop.
    late.resolve()
    await other.stop()
  }
}))

for (const removed of [true, false]) {
  it(`never repeats on another T3 server a queue removal that ${removed ? 'worked' : 'failed'} before its reply was lost`, () => withControl(async ({ t3, poll, restart, setup, dispatch, execution, server, time }) => {
    const taskId = await setup()
    const other = await new FakeT3().start()
    try {
      other.thread(THREAD)
      const unrelated = other.foreignRun(THREAD)
      await poll()
      await dispatch(taskId, 'run')
      await poll()
      const { control } = server(), original = control.execution.transport
      const { runId } = await execution('run'), remove = original.cancelQueued.bind(original)
      assert.equal(runId, unrelated.runId, 'both servers name their run the same')
      t3.runById(runId).status = 'queued'
      original.cancelQueued = async (...input) => {
        if (removed) await remove(...input)
        throw new T3Unknown('Lost reply')
      }
      await control.cancel('run')
      const cancelled = await execution('run')
      assert.deepEqual([cancelled.state, cancelled.outcome], removed ? ['terminal', 'cancelled'] : ['running', null])
      await control.pair({ origin: other.origin, pairingCode: other.issueCode() })
      time.offset = 60_000
      await poll()
      await restart()
      await poll()
      assert.deepEqual([unrelated.status, other.interrupts], ['running', []])
    } finally { await other.stop() }
  }))
}

for (const phase of ['interrupt', 'read of a run still active', 'read of a run that ended']) {
  it(`finds how a cancelled run ended after pairing again with the same T3 during the ${phase}`, () => withControl(async ({ t3, poll, setup, dispatch, execution, server, time }) => {
    const taskId = await setup()
    await poll()
    await dispatch(taskId, 'run')
    await poll()
    const { control } = server(), { runId } = await execution('run')
    // Looking the run up by its message finds nothing at first, as when T3 is slow to show it.
    const tool = t3.tool.bind(t3)
    let shown = false
    t3.tool = (client, name, input) => ({ ...tool(client, name, input), ...(input.view === 'messages' && !shown ? { items: [] } : {}) })
    t3.slowInterrupt = phase === 'read of a run still active'
    const answer = holdAnswer(control.execution.transport, phase === 'interrupt' ? 'interrupt' : 'read')
    const cancelled = control.cancel('run')
    try {
      await answer.asked()
      await control.pair({ origin: t3.origin, pairingCode: t3.issueCode() })
    } finally { answer.release() }
    await cancelled
    if (t3.slowInterrupt) t3.finish(runId, 'interrupted')
    await poll()
    shown = true
    time.offset = 60_000
    await poll()
    const ended = await execution('run')
    assert.deepEqual([ended.state, ended.outcome], ['terminal', 'interrupted'])
  }))
}

/** A run started by the paired T3, and another T3 whose thread and run have the same IDs. */
async function withOtherT3({ t3, setup, poll, dispatch, execution, server }, run) {
  const taskId = await setup()
  const other = await new FakeT3().start()
  try {
    other.thread(THREAD)
    const unrelated = other.foreignRun(THREAD)
    await poll()
    await dispatch(taskId, 'run')
    await poll()
    const { runId } = await execution('run')
    assert.equal(runId, unrelated.runId, 'both servers name their run the same')
    await run({ taskId, other, unrelated, runId, pair: to => server().control.pair({ origin: to.origin, pairingCode: to.issueCode() }) })
  } finally { await other.stop() }
}
const abandon = { id: 'run', decision: 'abandon', evidence: 'Checked the run on its own server' }

for (const moved of [false, true]) {
  it(`follows and cancels a run after pairing again with the same T3${moved ? ' at another address' : ''}`, () => withControl(async f => withOtherT3(f, async ({ taskId, runId, pair }) => {
    const { t3, poll, ok, dispatch, execution, restart } = f
    const again = moved ? await new FakeT3().start() : t3
    try {
      // The same T3 keeps its threads when its address changes.
      again.threads = t3.threads
      await pair(again)
      await poll()
      const followed = await execution('run')
      assert.deepEqual([followed.state, followed.unverified], ['running', false])
      await restart()
      await ok('/pardner/control/executions/cancel', { id: 'run' })
      const ended = await execution('run')
      assert.deepEqual([ended.state, ended.outcome, ended.unverified], ['terminal', 'interrupted', false])
      assert.deepEqual(again.interrupts.map(call => call.runId), [runId])
      await ok('/pardner/control/sessions/release', { threadId: THREAD, evidence: 'Reviewed' })
      await dispatch(taskId, 'next')
      await poll()
      assert.equal((await execution('next')).state, 'running')
      assert.equal(t3.sends.length + (moved ? again.sends.length : 0), 2, 'nothing was sent twice')
    } finally { if (moved) await again.stop() }
  })))
}

for (const state of ['running', 'blocked', 'cancel_requested']) {
  for (const answer of ['the same run completed', 'the same run active', 'no such run', 'no such thread']) {
    it(`leaves a ${state} run alone when another T3 shows ${answer}`, () => withControl(async f => withOtherT3(f, async ({ taskId, other, unrelated, runId, pair }) => {
      const { t3, poll, ok, api, dispatch, execution, restart, time } = f
      if (state === 'blocked') t3.block(runId)
      if (state === 'cancel_requested') {
        t3.slowInterrupt = true
        await ok('/pardner/control/executions/cancel', { id: 'run' })
      }
      await poll()
      assert.equal((await execution('run')).state, state)
      if (answer === 'the same run completed') other.finish(runId)
      if (answer === 'no such run') other.threads.get(THREAD).runs = []
      if (answer === 'no such thread') other.threads.clear()
      const asked = t3.interrupts.length
      await pair(other)
      for (const step of ['pairing', 'restart']) {
        if (step === 'restart') await restart()
        time.offset += 60_000
        await poll()
        const left = await execution('run')
        assert.deepEqual([left.state, left.runId, left.unverified, left.approval], [state, runId, true, null], step)
      }
      assert.equal((await api('/pardner/control/executions/cancel', { id: 'run' })).code, 'CREDENTIAL_CHANGED')
      assert.equal((await execution('run')).state, state)
      assert.equal((await api('/pardner/control/executions/resolve', { ...abandon, decision: 'retry' })).code, 'INVALID_EXECUTION_STATE')
      assert.notEqual((await api('/pardner/control/executions/resolve', { ...abandon, evidence: ' ' })).httpStatus, 200)
      await ok('/pardner/control/executions/resolve', abandon)
      const abandoned = await execution('run')
      assert.deepEqual([abandoned.state, abandoned.outcome, abandoned.unverified], ['terminal', 'abandoned', false])
      assert.deepEqual([t3.interrupts.length, other.interrupts.length], [asked, 0], 'neither T3 was asked to stop anything more')

      // Abandoning frees the thread, except for a hold that a cancellation left for its owner.
      if (answer === 'no such thread') other.thread(THREAD)
      else if (answer === 'the same run active') other.finish(runId)
      await dispatch(taskId, 'next')
      await poll()
      assert.equal((await execution('next')).state, state === 'cancel_requested' ? 'queued' : 'running')
    })))
  }
}

it('follows a run again once its own T3 is back, and only then reads its output', () => withControl(async f => withOtherT3(f, async ({ other, runId, pair }) => {
  const { t3, poll, execution, server, time } = f
  t3.say(runId, 'Original')
  other.say(runId, 'Unrelated')
  await pair(other)
  await poll()
  t3.finish(runId)
  await pair(t3)
  server().control.execution.transport.output = async () => { throw new T3Unknown('Lost reply') }
  await poll()
  const ended = await execution('run')
  assert.deepEqual([ended.state, ended.outcome, ended.output.text], ['terminal', 'completed', null])
  await pair(other)
  for (let pass = 0; pass < 3; pass++) { time.offset += 60_000; await poll() }
  assert.equal((await execution('run')).output.text, null)
  await pair(t3)
  await poll()
  assert.equal((await execution('run')).output.text, 'Original')
})))

it('looks again, ever less often, for a run that a newly paired T3 does not show yet', () => withControl(async f => withOtherT3(f, async ({ pair }) => {
  const { t3, poll, execution, time } = f, tool = t3.tool.bind(t3)
  let looks = 0, shown = false
  t3.tool = (client, name, input) => {
    if (input.view !== 'messages') return tool(client, name, input)
    looks++
    return { ...tool(client, name, input), ...(shown ? {} : { items: [] }) }
  }
  await pair(t3)
  for (const [after, expected] of [[0, 1], [59_000, 1], [2_000, 2], [100_000, 2], [30_000, 3]]) {
    time.offset += after
    await poll()
    assert.equal(looks, expected)
    assert.deepEqual([(await execution('run')).state, (await execution('run')).unverified], ['running', true])
  }
  shown = true
  time.offset += 240_000
  await poll()
  assert.equal((await execution('run')).unverified, false)
}), { pollMs: 60_000 }))

it('keeps a run that the connected T3 turns out to hold when its owner tries to abandon it', () => withControl(async f => withOtherT3(f, async ({ pair }) => {
  const { t3, poll, api, execution } = f, tool = t3.tool.bind(t3)
  let shown = false
  t3.tool = (client, name, input) => ({ ...tool(client, name, input), ...(input.view === 'messages' && !shown ? { items: [] } : {}) })
  await pair(t3)
  await poll()
  assert.equal((await execution('run')).unverified, true)
  shown = true
  assert.equal((await api('/pardner/control/executions/resolve', abandon)).code, 'INVALID_EXECUTION_STATE')
  assert.deepEqual([(await execution('run')).state, (await execution('run')).unverified], ['running', false])
})))

for (const change of ['the service stops', 'another T3 is paired']) {
  it(`does not abandon a run when ${change} while T3 is asked about it`, () => withControl(async f => withOtherT3(f, async ({ other, pair }) => {
    const { t3, poll, execution, restart, server } = f
    await pair(other)
    await poll()
    const { control } = server(), asked = Promise.withResolvers(), late = Promise.withResolvers()
    control.execution.transport.findRequest = () => { asked.resolve(); return late.promise }
    const resolving = assert.rejects(control.resolve('run', 'abandon', abandon.evidence), change === 'the service stops' ? /was not abandoned/ : { code: 'CREDENTIAL_CHANGED' })
    await Promise.race([asked.promise, resolving])
    if (change === 'the service stops') control.end()
    else await pair(t3)
    late.reject(new T3Unknown('Cut short'))
    await resolving
    if (change === 'the service stops') await restart()
    assert.equal((await execution('run')).state, 'running')
  })))
}

it('opens a ledger from before runs were looked up again, and follows its run after a new pairing', () => withControl(async f => withOtherT3(f, async ({ other, runId, pair }) => {
  const { directory, t3, poll, execution, restart, server } = f
  await server().stop()
  const ledger = new DatabaseSync(join(directory, 'control.sqlite'))
  ledger.exec('ALTER TABLE executions DROP COLUMN confirmed')
  ledger.close()
  await restart()
  other.finish(runId)
  await pair(other)
  await poll()
  assert.deepEqual([(await execution('run')).state, (await execution('run')).unverified], ['running', true])
  await pair(t3)
  t3.finish(runId)
  await poll()
  assert.deepEqual([(await execution('run')).state, (await execution('run')).outcome], ['terminal', 'completed'])
})))

for (const method of ['read', 'output']) {
  it(`keeps the ${method === 'read' ? 'end' : 'output'} of a run that its T3 reports while another T3 is paired`, () => withControl(async ({ t3, api, poll, setup, dispatch, execution, server }) => {
    const taskId = await setup()
    const other = await new FakeT3().start()
    let answer
    try {
      await poll()
      await dispatch(taskId, 'run')
      await poll()
      const { control } = server(), { runId } = await execution('run')
      other.thread(THREAD)
      const unrelated = other.foreignRun(THREAD)
      assert.equal(runId, unrelated.runId, 'both servers name their run the same')
      other.say(runId, 'Unrelated')
      t3.say(runId, 'Original')
      t3.finish(runId)
      if (method === 'output') {
        await poll()
        assert.equal((await execution('run')).output.settled, false, 'output is read once more after the run ends')
      }
      answer = holdAnswer(control.execution.transport, method)
      const pass = control.poll()
      await answer.asked()
      await control.pair({ origin: other.origin, pairingCode: other.issueCode() })
      answer.release()
      await pass
      await poll()
      await poll()
      const ended = await execution('run')
      assert.deepEqual([ended.state, ended.outcome], ['terminal', 'completed'])
      if (method === 'output') assert.deepEqual([ended.output.text, ended.output.settled], ['Original', true])
      assert.equal((await api('/pardner/control/executions/cancel', { id: 'run' })).code, 'INVALID_EXECUTION_STATE')
      assert.deepEqual([unrelated.status, other.interrupts], ['running', []])
    } finally {
      answer?.release()
      await other.stop()
    }
  }))
}

it('keeps a submission that its T3 finds while another T3 is paired', () => withControl(async ({ t3, poll, setup, dispatch, execution, server }) => {
  const taskId = await setup()
  const other = await new FakeT3().start()
  other.thread(THREAD)
  await poll()
  const { control } = server(), lookup = holdAnswer(control.execution.transport, 'findRequest')
  try {
    t3.loseNextSendReply = true
    await dispatch(taskId, 'run')
    const pass = control.poll()
    await lookup.asked()
    t3.finish(t3.threads.get(THREAD).runs[0].runId)
    await control.pair({ origin: other.origin, pairingCode: other.issueCode() })
    lookup.release()
    await pass
    await poll()
    const found = await execution('run')
    assert.deepEqual([found.state, found.outcome], ['terminal', 'completed'])
    assert.deepEqual([t3.sends.length, other.sends.length], [1, 0])
  } finally {
    lookup.release()
    await other.stop()
  }
}))

for (const [method, reason] of [['read', /runtime mode is full-access/], ['environment', /T3 9\.9\.9 is not qualified/]]) {
  it(`keeps the review that T3's ${method} reply calls for when T3 is paired again meanwhile`, () => withControl(async ({ t3, poll, setup, dispatch, execution, session, server }) => {
    const taskId = await setup()
    await poll()
    const { control } = server(), answer = holdAnswer(control.execution.transport, method), { version } = t3
    try {
      if (method === 'read') t3.threads.get(THREAD).runtimeMode = 'full-access'
      else t3.version = '9.9.9'
      const pass = control.poll()
      await answer.asked()
      t3.threads.get(THREAD).runtimeMode = 'approval-required'
      t3.version = version
      await control.pair({ origin: t3.origin, pairingCode: t3.issueCode() })
      answer.release()
      await pass
      await dispatch(taskId, 'held')
      await poll()
      assert.equal(control.environment.serverVersion, version, 'the version shown is the paired T3\'s')
      assert.match((await session()).holds.join(), reason)
      assert.equal((await execution('held')).state, 'queued')
      assert.equal(t3.sends.length, 0)
    } finally { answer.release() }
  }))
}

for (const lost of [false, true]) {
  it(`holds a follow-up when the runtime mode changes just before it is sent${lost ? ', after recovering a lost reply' : ''}`, () => withControl(async ({ t3, poll, setup, dispatch, execution, session, server, time }) => {
    const taskId = await setup()
    await poll()
    server().control.wake = () => {}
    const tool = t3.tool.bind(t3)
    let hidden = lost, change = false
    t3.tool = (client, name, input) => {
      const reply = tool(client, name, input)
      if (change && name === 't3_thread_read' && !input.view) {
        change = false
        t3.threads.get(THREAD).runtimeMode = 'full-access'
      }
      return hidden && input.view === 'messages' ? { ...reply, items: [] } : reply
    }
    t3.loseNextSendReply = lost
    await dispatch(taskId, 'first')
    await dispatch(taskId, 'next')
    await poll()
    assert.equal((await execution('first')).state, lost ? 'unknown' : 'running')
    t3.finish(t3.threads.get(THREAD).runs[0].runId)
    hidden = false
    change = true
    time.offset = 300_000
    await poll()
    assert.equal((await execution('first')).state, 'terminal')
    assert.equal((await execution('next')).state, 'queued')
    assert.match((await session()).holds.join(), /runtime mode is full-access/)
    assert.equal(t3.sends.length, 1)
  }))
}

it('keeps mapping, cancelling and reconciling exact when two of each wait for T3 at once', t => withControl(async ({ t3, api, ok, poll, setup, dispatch, execution, server }) => {
  /** Sends every request while T3 is silent, then lets T3 answer them all. */
  const together = async (...requests) => {
    t3.hold()
    const answers = requests.map(([path, body]) => api(`/pardner/control${path}`, body))
    await until(() => t3.held.length === requests.length, 'every request to reach T3')
    t3.answer()
    return Promise.all(answers)
  }
  const taskId = await setup()
  t3.thread('thread-second')
  const mapping = { projectId: 'pardner', threadId: 'thread-second', actorId: 'reviewer', allowedTaskIds: [taskId], allowedFromActorIds: ['alice'] }
  const mapped = await together(['/sessions', mapping], ['/sessions', mapping])
  assert.deepEqual(mapped.map(answer => answer.httpStatus).sort(), [200, 409])
  assert.equal(mapped.find(answer => answer.httpStatus === 409).code, 'AMBIGUOUS_ROUTE')
  assert.equal((await api('/pardner/control')).sessions.length, 2)

  // Dispatch wakes the poller, which reconciles a lost reply at once, so hide the message until both requests look for it.
  const send = t3.tool.bind(t3)
  t3.tool = (client, name, input) => name === 't3_thread_read' && input.view === 'messages' ? { ...send(client, name, input), items: [] } : send(client, name, input)
  t3.loseNextSendReply = true
  await dispatch(taskId, 'run')
  await poll()
  assert.equal((await execution('run')).state, 'unknown')
  t3.tool = send
  const reconciled = await together(['/executions/reconcile', { id: 'run' }], ['/executions/reconcile', { id: 'run' }])
  assert.deepEqual(reconciled.map(answer => answer.httpStatus), [200, 200])
  assert.deepEqual(reconciled.map(answer => answer.result.established).sort(), [false, true])
  assert.equal((await execution('run')).state, 'running')

  // Both HTTP requests enter the controller, but only one interrupt reaches T3.
  const cancel = t.mock.method(server().control.execution, 'cancel')
  t3.hold()
  const requests = [1, 2].map(() => api('/pardner/control/executions/cancel', { id: 'run' }))
  await t.waitFor(() => cancel.mock.callCount() === 2 && t3.held.length === 1)
  t3.answer()
  const cancelled = await Promise.all(requests)
  assert.equal(t3.interrupts.length, 1)
  assert.deepEqual(cancelled.map(answer => answer.httpStatus), [200, 200])
  const ended = await execution('run')
  assert.deepEqual([ended.state, ended.outcome], ['terminal', 'interrupted'])
  assert.deepEqual(ended.transitions.map(step => step.to_state), ['queued', 'submitting', 'unknown', 'running', 'cancel_requested', 'terminal'])
  assert.equal(t3.sends.length, 1, 'nothing was submitted twice')
  await ok('/pardner/control/poll', {})
}))

it('stops without waiting for a T3 that hangs, and recovers the submission it cut off', () => withControl(async ({ t3, api, poll, restart, setup, dispatch, execution, server }) => {
  const taskId = await setup()
  // T3 accepts the submission and never says so. Dispatch wakes the poller, which can submit at once.
  t3.holdNextSendReply = true
  await dispatch(taskId, 'cut')
  const pass = api('/pardner/control/poll', {})
  await until(() => t3.held.length, 'the submission to reach T3')
  const began = performance.now()
  const stopped = server().stop()
  server().control.end()
  await stopped
  assert.ok(performance.now() - began < 8000)
  assert.equal((await pass).httpStatus, 200)
  t3.answer()
  await restart()
  await poll()
  assert.equal((await execution('cut')).state, 'running')
  assert.equal(t3.sends.length, 1, 'the cut-off submission was found, not repeated')
}))

it('looks again, ever less often, for a submission that T3 records only after the first look', () => withControl(async ({ t3, poll, restart, setup, dispatch, execution, session, time }) => {
  const taskId = await setup()
  let looks = 0, recorded = false
  const tool = t3.tool.bind(t3)
  t3.tool = (client, name, input) => {
    const reply = tool(client, name, input)
    if (name !== 't3_thread_read' || input.view !== 'messages') return reply
    looks++
    return recorded ? reply : { ...reply, items: [] }
  }
  t3.loseNextSendReply = true
  await dispatch(taskId, 'late')
  await poll()
  await restart()
  await poll()
  assert.equal((await execution('late')).state, 'unknown')
  const first = looks
  // Polls are a minute apart here, and each look waits twice as long as the one before.
  const later = async minutes => { time.offset = minutes * 60_000; await poll(); return looks - first }
  assert.deepEqual([await later(0), await later(1), await later(2), await later(3)], [0, 1, 1, 2])
  assert.match((await session()).blocker, /Unknown outcome/)
  recorded = true
  await later(7)
  const found = await execution('late')
  assert.deepEqual([found.state, found.runId], ['running', `run:thread:${THREAD}:ordinal:1`])
  assert.equal(t3.sends.length, 1, 'it was found, not repeated')
}))

it('submits nothing once a stop has begun, so the work is still queued for the next start', () => withControl(async ({ t3, poll, restart, setup, dispatch, execution, server }) => {
  const taskId = await setup()
  await poll()
  t3.hold()
  const next = async () => { await until(() => t3.held.length, 'the next read to reach T3'); return t3.held.shift() }
  await dispatch(taskId, 'late')
  // The pass reads T3's version and the thread, and then reads the thread once more before it submits.
  for (let read = 0; read < 2; read++) (await next())()
  const answer = await next()
  const stopped = server().stop()
  server().control.end()
  answer()
  await stopped
  assert.equal(t3.sends.length, 0, 'nothing was submitted before the restart')
  t3.answer()
  await restart()
  await poll()
  assert.deepEqual((await execution('late')).transitions.map(step => step.to_state), ['queued', 'submitting', 'running'])
  assert.equal(t3.sends.length, 1)
}))

it('ends a pairing its caller gave up on when the service closes, and never saves it afterwards', () => withControl(async ({ directory, t3, server }) => {
  const { control } = server()
  const ends = pairing => assert.rejects(Promise.race([pairing, delay(5000, null, { ref: false }).then(() => { throw new Error('still waiting') })]), { name: 'T3Unknown' })
  t3.hold()
  const waiting = ends(control.pair({ origin: t3.origin, pairingCode: t3.issueCode() }))
  await until(() => t3.held.length, 'the pairing to reach T3')
  let approve
  control.pairClient = () => new Promise(resolve => { approve = () => resolve({ token: 'late', expiresIn: 60 }) })
  const approvedLate = ends(control.pair({ origin: t3.origin, pairingCode: 'x' }))
  await server().stop()
  await waiting
  approve()
  await approvedLate
  await assert.rejects(stat(join(directory, 't3-credential.json')), { code: 'ENOENT' })
}))

it('Cloud API reserves a separate provider context, authorizes intent, and never enables dispatch implicitly', async () => withControl(async f => {
  const taskId = await f.setup()
  const mapping = { contextId: 'cloud', projectId: 'pardner', actorId: 'reviewer', allowedTaskIds: [taskId], allowedFromActorIds: ['alice'], repository: 'https://github.com/depatchedmode/pardner', startingRef: 'main' }
  const context = await f.ok('/pardner/control/cloud/contexts', mapping)
  assert.match(context.agentId, /^bc-/)
  const intent = { executionId: 'cloud-a', contextId: 'cloud', actorId: 'reviewer', taskId, fromActorId: 'alice', text: 'Review' }
  const rejected = await f.api('/pardner/control/cloud/executions', { ...intent, taskId: 'wrong' })
  assert.equal(rejected.httpStatus, 403)
  await f.ok('/pardner/control/cloud/executions', intent)
  let snapshot = await f.poll()
  assert.equal(snapshot.cloud.dispatchEnabled, false); assert.equal(snapshot.cloud.executions[0].submissions, 0)
  assert.equal(snapshot.cloud.contexts[0].location.kind, 'cloud'); assert.equal('worktreePath' in snapshot.cloud.contexts[0].location, false)
  assert.equal((await f.api('/pardner/control/cloud/executions/cancel', { ...intent, fromActorId: 'bob' })).httpStatus, 403)
  await f.restart(); snapshot = await f.poll()
  assert.equal(snapshot.cloud.executions[0].state, 'queued'); assert.equal(snapshot.cloud.executions[0].runId, null)
  await f.ok('/pardner/control/cloud/executions/cancel', intent)
  snapshot = await f.poll(); assert.equal(snapshot.cloud.executions[0].outcome, 'WITHDRAWN')
  assert.equal(snapshot.cloud.executions[0].submissions, 0)
}))

it('Cloud service freezes exact cancelled evidence before the next run, with separate authorized verdicts', async () => {
  const transport = new FakeCursorCloud()
  await withControl(async f => {
    const taskId = await f.setup()
    await f.ok('/pardner/control/cloud/contexts', { contextId: 'cloud', projectId: 'pardner', actorId: 'reviewer', allowedTaskIds: [taskId], allowedFromActorIds: ['alice'], repository: 'https://github.com/depatchedmode/pardner', startingRef: 'main' })
    const authority = { actorId: 'reviewer', taskId, fromActorId: 'alice' }
    const intent = { executionId: 'a', contextId: 'cloud', ...authority, text: 'Review' }
    await f.ok('/pardner/control/cloud/executions', intent); await f.poll()
    await f.ok('/pardner/control/cloud/executions', { ...intent, executionId: 'b', text: 'Follow up' }); await f.poll()
    assert.equal(transport.submissions.length, 1)
    await f.ok('/pardner/control/cloud/executions/cancel', { executionId: 'a', ...authority })
    await f.restart(); let snapshot = await f.poll()
    assert.equal(snapshot.cloud.executions[0].outcome, 'CANCELLED'); assert.equal(snapshot.cloud.executions[1].state, 'queued')
    const frozen = await f.ok('/pardner/control/cloud/executions/freeze', { executionId: 'a', ...authority, commit: 'a'.repeat(40), diff: 'fixture diff', tests: 'fixture checker: passed' })
    assert.equal(frozen.runId, 'run-1')
    const verdict = { executionId: 'a', kind: 'checker', verdict: 'accepted', actorId: 'reviewer', evidence: 'same Actor' }
    assert.equal((await f.api('/pardner/control/cloud/executions/verdicts', verdict)).httpStatus, 403)
    await f.ok('/pardner/control/cloud/executions/verdicts', { ...verdict, actorId: 'builder', evidence: 'independent fixture check' })
    await f.ok('/pardner/control/cloud/executions/verdicts', { ...verdict, kind: 'human', actorId: 'alice', evidence: 'simulated human record; no real human acceptance' })
    await f.ok('/pardner/control/cloud/contexts/release', { contextId: 'cloud', evidence: 'reviewed partial effects' }); await f.poll()
    snapshot = await f.poll()
    assert.equal(snapshot.cloud.executions[1].runId, 'run-2')
    assert.equal(snapshot.cloud.executions[0].evidence.sha256, frozen.sha256)
    assert.deepEqual(snapshot.cloud.executions[0].verdicts.map(v => v.kind), ['checker', 'human'])
    assert.equal(transport.submissions.length, 2)
  }, { cloud: { transport, dispatchEnabled: true } })
})

it('discards a late environment and refuses the superseded pairing summary', () => withControl(async ({ server, t3 }) => {
  const control = server().control
  control.wake = () => {}
  const started = Promise.withResolvers(), late = Promise.withResolvers()
  control.pairClient = async ({ pairingCode }) => ({ token: pairingCode })
  control.transportFactory = ({ token }) => ({ credentialId: token, environment: async () => {
    if (token === 'first') { started.resolve(); return late.promise }
    return { environmentId: token }
  } })
  const pair = pairingCode => control.pair({ origin: t3.origin, pairingCode })
  const earlier = pair('first')
  await started.promise
  await pair('second')
  late.resolve({ environmentId: 'first' })
  await assert.rejects(earlier, { code: 'CREDENTIAL_CHANGED' })
  assert.equal(control.environment.environmentId, 'second')
}))

it('ignores an old poll rejection after replacing a pairing', () => withControl(async ({ server, t3, setup, poll }) => {
  await setup()
  await poll()
  const control = server().control
  control.wake = () => {}
  const started = Promise.withResolvers(), late = Promise.withResolvers()
  control.execution.transport.read = () => { started.resolve(); return late.promise }
  const earlier = control.pollThread(THREAD)
  await started.promise
  await control.pair({ origin: t3.origin, pairingCode: t3.issueCode() })
  late.reject(Object.assign(new Error('old credential'), { code: 'auth_invalid' }))
  await earlier
  assert.equal(control.credentialStatus(), 'valid')
  assert.ok(control.recovering.has(THREAD))
  assert.equal(control.health.has(THREAD), false)
}))

for (const history of ['immediate', 'delayed', 'delayed across restart']) {
  it(`recovers a lost retry reply for a previously known run (${history})`, () => withControl(async ({ t3, ok, poll, restart, setup, dispatch, execution, server, time }) => {
    const task = await setup()
    server().control.wake = () => {}
    await poll()
    await dispatch(task, 'original')
    await poll()
    const { runId } = await execution('original')
    const thread = t3.threads.get(THREAD)
    t3.threads.delete(THREAD)
    await poll()
    assert.equal((await execution('original')).state, 'unknown')
    t3.threads.set(THREAD, thread)
    t3.finish(runId)

    // The owner sees no request, but T3 still deduplicates the retry against the completed run.
    const items = thread.items
    thread.items = []
    await ok('/pardner/control/executions/resolve', { id: 'original', decision: 'retry', evidence: 'Reviewed missing request' })
    if (history === 'immediate') thread.items = items
    t3.loseNextSendReply = true
    await poll()
    assert.equal(thread.runs.length, 1)
    assert.equal(t3.sends.length, 2)
    if (history !== 'immediate') {
      assert.equal((await execution('original')).state, 'unknown')
      if (history === 'delayed across restart') {
        await restart()
        await poll()
      }
      thread.items = items
      await poll()
      assert.equal((await execution('original')).state, 'unknown', 'respect the retry delay')
      time.offset += 120_000
      await poll()
    }
    const recovered = await execution('original')
    assert.deepEqual([recovered.runId, recovered.outcome], [runId, 'completed'])
    await dispatch(task, 'next')
    await poll()
    assert.equal((await execution('next')).state, 'running')
    assert.deepEqual(t3.sends.map(send => send.message), ['original', 'original', 'next'])
  }))
}
