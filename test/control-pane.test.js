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

const THREAD = 'thread-pardner'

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
    while (!slow.held.length) await delay(5)
    assert.equal((await api('/pardner/control/credential', { origin: t3.origin, pairingCode: t3.issueCode() })).httpStatus, 200)
    slow.answer()
    const refused = await earlier
    assert.deepEqual([refused.httpStatus, refused.code], [409, 'CREDENTIAL_CHANGED'])
    assert.equal((await api('/pardner/control')).credential.origin, t3.origin)
    await restart()
    assert.equal((await api('/pardner/control')).credential.origin, t3.origin, 'the saved credential is the one in use')
  } finally { await slow.stop() }
}))

it('keeps mapping, cancelling and reconciling exact when two of each wait for T3 at once', t => withControl(async ({ t3, api, ok, poll, setup, dispatch, execution, server }) => {
  /** Sends every request while T3 is silent, then lets T3 answer them all. */
  const together = async (...requests) => {
    t3.hold()
    const answers = requests.map(([path, body]) => api(`/pardner/control${path}`, body))
    while (t3.held.length < requests.length) await delay(5)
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

  t3.loseNextSendReply = true
  await dispatch(taskId, 'run')
  const send = t3.tool.bind(t3)
  // The poll reconciles a lost reply at once, so hide the message until both requests look for it.
  t3.tool = (client, name, input) => name === 't3_thread_read' && input.view === 'messages' ? { ...send(client, name, input), items: [] } : send(client, name, input)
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
  await dispatch(taskId, 'cut')
  // T3 accepts the submission and never says so.
  t3.holdNextSendReply = true
  const pass = api('/pardner/control/poll', {})
  while (!t3.held.length) await delay(5)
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
  const next = async () => { while (!t3.held.length) await delay(5); return t3.held.shift() }
  await dispatch(taskId, 'late')
  // The pass reads T3's version and the thread, and then reads the thread once more before it submits.
  for (let read = 0; read < 2; read++) (await next())()
  const answer = await next()
  const stopped = server().stop()
  server().control.end()
  answer()
  await stopped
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
  while (!t3.held.length) await delay(5)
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

it('cancels the exact live run after rotating credentials on the same T3 environment', () => withControl(async ({ t3, api, ok, poll, setup, dispatch, execution, server }) => {
  await dispatch(await setup(), 'rotate')
  await poll()
  server().control.wake = () => {}
  const { runId } = await execution('rotate')
  const pair = () => ok('/pardner/control/credential', { origin: t3.origin, pairingCode: t3.issueCode() })
  const cancel = () => api('/pardner/control/executions/cancel', { id: 'rotate' })
  await pair()
  const environment = t3.environmentId
  t3.environmentId = 'different-environment'
  assert.equal((await cancel()).code, 'CREDENTIAL_CHANGED')
  t3.environmentId = environment
  const run = t3.threads.get(THREAD).runs.find(candidate => candidate.runId === runId)
  run.runId = 'different-run'
  assert.equal((await cancel()).code, 'CREDENTIAL_CHANGED')
  assert.equal(t3.interrupts.length, 0)
  run.runId = runId
  const result = await cancel()
  assert.equal(result.httpStatus, 200, JSON.stringify(result))
  assert.deepEqual(t3.interrupts.map(call => call.runId), [runId])
  assert.equal((await execution('rotate')).outcome, 'interrupted')
}))

it('recovers a pending cancellation after credential rotation and restart', () => withControl(async ({ t3, ok, poll, setup, dispatch, execution, server, restart }) => {
  await dispatch(await setup(), 'pending')
  await poll()
  server().control.wake = () => {}
  const { runId } = await execution('pending')
  t3.slowInterrupt = true
  await ok('/pardner/control/executions/cancel', { id: 'pending' })
  const environment = t3.environmentId
  t3.environmentId = 'other'
  await ok('/pardner/control/credential', { origin: t3.origin, pairingCode: t3.issueCode() })
  await poll()
  assert.equal(t3.interrupts.length, 1)
  assert.match((await execution('pending')).reason, /environment changed/)
  t3.environmentId = environment
  await ok('/pardner/control/credential', { origin: t3.origin, pairingCode: t3.issueCode() })
  t3.slowInterrupt = false
  await restart()
  await poll()
  assert.deepEqual(t3.interrupts.map(call => call.runId), [runId, runId])
  assert.equal((await execution('pending')).outcome, 'interrupted')
}))

for (const missing of [true, false]) {
  it(`preserves cancellation when another environment has ${missing ? 'no thread' : 'a matching completed run'}`, () => withControl(async ({ t3, ok, poll, setup, dispatch, execution, server, restart }) => {
    await dispatch(await setup(), 'pending')
    await poll()
    server().control.wake = () => {}
    const { runId } = await execution('pending')
    t3.slowInterrupt = true
    await ok('/pardner/control/executions/cancel', { id: 'pending' })
    const pair = () => ok('/pardner/control/credential', { origin: t3.origin, pairingCode: t3.issueCode() })
    const environment = t3.environmentId
    const original = t3.threads.get(THREAD)
    t3.environmentId = 'other'
    if (missing) t3.threads.delete(THREAD)
    else t3.thread(THREAD, { runs: [{ runId, ordinal: 1, status: 'completed' }] })
    await pair()
    await poll()
    assert.equal((await execution('pending')).state, 'cancel_requested')
    t3.environmentId = environment
    t3.threads.set(THREAD, original)
    t3.slowInterrupt = false
    await pair()
    await restart()
    await poll()
    assert.equal((await execution('pending')).outcome, 'interrupted')
    assert.equal(original.runs[0].status, 'interrupted')
  }))
}

it('keeps unsettled output and unknown requests tied to their original environment', () => withControl(async ({ t3, ok, api, poll, setup, dispatch, execution, server }) => {
  const task = await setup()
  server().control.wake = () => {}
  await dispatch(task, 'done')
  await poll()
  const { runId } = await execution('done')
  t3.say(runId, 'Original output')
  t3.finish(runId)
  t3.loseNextSendReply = true
  const send = t3.tool.bind(t3)
  t3.tool = (client, name, input) => name === 't3_thread_read' && input.view === 'messages' ? { ...send(client, name, input), items: [] } : send(client, name, input)
  await dispatch(task, 'unknown')
  await poll()
  t3.tool = send
  assert.equal((await execution('unknown')).state, 'unknown')
  const before = (await execution('done')).output
  assert.equal(before.settled, false)
  t3.environmentId = 'other'
  t3.say(runId, 'Unrelated output')
  await ok('/pardner/control/credential', { origin: t3.origin, pairingCode: t3.issueCode() })
  await poll()
  assert.equal((await api('/pardner/control/executions/reconcile', { id: 'unknown' })).code, 'CREDENTIAL_CHANGED')
  assert.equal((await execution('unknown')).state, 'unknown')
  assert.deepEqual((await execution('done')).output, before)
}))

for (const outage of ['unavailable', 'different environment', 'lookup failed', 'no matching request']) {
  it(`retries a blocked startup lookup for a known run (${outage})`, () => withControl(async ({ t3, poll, restart, setup, dispatch, execution, server }) => {
    const task = await setup()
    await dispatch(task, 'original')
    await poll()
    server().control.wake = () => {}
    const { runId } = await execution('original')
    const thread = t3.threads.get(THREAD)
    t3.threads.delete(THREAD)
    await poll()
    assert.equal((await execution('original')).state, 'unknown')
    assert.equal((await execution('original')).runId, runId)
    await dispatch(task, 'next')
    t3.threads.set(THREAD, thread)
    const environment = t3.environmentId
    const handle = t3.handle.bind(t3)
    t3.handle = (req, res) => {
      if (req.url !== '/.well-known/t3/environment') return handle(req, res)
      res.writeHead(503).end()
    }
    await restart()
    await poll()
    assert.equal((await execution('original')).state, 'unknown')
    assert.equal((await execution('next')).state, 'queued')
    t3.handle = handle
    if (outage === 'different environment') {
      t3.environmentId = 'other'
      await poll()
      assert.equal((await execution('original')).state, 'unknown')
      t3.environmentId = environment
    }
    if (outage === 'lookup failed') {
      const client = server().control.execution.transport
      const lookup = client.findRequest.bind(client)
      client.findRequest = async () => { throw new Error('Lookup interrupted') }
      await poll()
      assert.equal((await execution('original')).reconciliation.reason, 'Lookup interrupted')
      client.findRequest = lookup
    }
    t3.finish(runId)
    if (outage === 'no matching request') {
      const items = thread.items
      thread.items = []
      await poll()
      assert.match((await execution('original')).reconciliation.reason, /No T3 record/)
      thread.items = items
      await poll()
      assert.equal((await execution('original')).state, 'unknown', 'a verified miss ends automatic recovery')
      assert.equal(t3.sends.length, 1)
      return
    }
    await poll()
    assert.equal((await execution('original')).outcome, 'completed')
    assert.equal((await execution('next')).state, 'running')
    assert.equal(t3.sends.length, 2)
  }))
}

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

for (const mode of ['original credential', 'replacement credential', 'rotation interrupted by restart']) {
  const rotate = mode !== 'original credential'
  it(`recovers an older ledger with ${mode}`, () => withControl(async ({ setup, dispatch, server, t3, poll, ok, api, execution, restart }) => {
    const task = await setup()
    await dispatch(task, 'old')
    await poll()
    const { runId } = await execution('old')
    server().control.execution.database.exec('ALTER TABLE executions DROP COLUMN target')
    await restart()
    await poll()
    assert.equal((await execution('old')).state, 'running')
    if (mode === 'rotation interrupted by restart') {
      // Simulate a stop after the replacement credential was saved but before the ledger was updated.
      server().control.execution.reviewUnverifiableRuns = () => {}
    }
    if (rotate) await ok('/pardner/control/credential', { origin: t3.origin, pairingCode: t3.issueCode() })
    if (mode === 'rotation interrupted by restart') await restart()
    t3.finish(runId)
    await dispatch(task, 'next')
    await poll()
    if (rotate) {
      const old = await execution('old')
      assert.equal(old.state, 'unknown')
      assert.equal(old.runId, runId)
      assert.match(old.reason, /original T3 environment/)
      assert.equal((await execution('next')).state, 'queued')
      const resolve = '/pardner/control/executions/resolve'
      assert.equal((await api(resolve, { id: 'old', decision: 'retry', evidence: 'Changed credential' })).code, 'CREDENTIAL_CHANGED')
      assert.notEqual((await api(resolve, { id: 'old', decision: 'abandon', evidence: '' })).httpStatus, 200)
      await restart()
      await poll()
      assert.equal((await execution('old')).state, 'unknown')
      const evidence = 'Checked the original T3 run and confirmed it finished'
      await ok(resolve, { id: 'old', decision: 'abandon', evidence })
      await poll()
      assert.equal((await execution('old')).evidence, evidence)
    }
    assert.equal((await execution('old')).outcome, rotate ? 'abandoned' : 'completed')
    assert.equal((await execution('next')).state, 'running')
    assert.equal(t3.sends.length, 2)
    assert.equal(t3.interrupts.length, 0)
  }))
}

for (const followUp of ['abandon', 'restart then abandon']) {
  it(`leaves an older run to its owner when T3 accepts a retry after the pairing changed (${followUp})`, () => withControl(async ({ setup, dispatch, server, t3, poll, ok, api, execution, restart }) => {
    const task = await setup()
    await dispatch(task, 'old')
    await poll()
    const { runId } = await execution('old')
    server().control.execution.database.exec('ALTER TABLE executions DROP COLUMN target')
    await restart()
    server().control.wake = () => {}
    const thread = t3.threads.get(THREAD)
    t3.threads.delete(THREAD)
    await poll()
    assert.equal((await execution('old')).state, 'unknown')
    t3.threads.set(THREAD, thread)
    t3.finish(runId)
    const { items } = thread
    thread.items = []
    const resolve = '/pardner/control/executions/resolve'
    await ok(resolve, { id: 'old', decision: 'retry', evidence: 'Reviewed missing request' })
    thread.items = items

    // T3 takes the retry from the original credential, and its reply arrives after the replacement is in use.
    const client = server().control.execution.transport
    const send = client.send.bind(client)
    const sent = Promise.withResolvers(), reply = Promise.withResolvers()
    client.send = async (...args) => {
      const accepted = await send(...args)
      sent.resolve()
      await reply.promise
      return accepted
    }
    const polling = server().control.poll()
    await sent.promise
    assert.equal((await execution('old')).state, 'submitting')
    await ok('/pardner/control/credential', { origin: t3.origin, pairingCode: t3.issueCode() })
    reply.resolve()
    await polling
    await dispatch(task, 'next')
    await poll()

    const old = await execution('old')
    assert.deepEqual([old.state, old.runId, old.submissions], ['unknown', runId, 2])
    assert.match(old.reason, /original T3 environment/)
    assert.equal((await execution('next')).state, 'queued')
    assert.equal((await api(resolve, { id: 'old', decision: 'retry', evidence: 'Changed credential' })).code, 'CREDENTIAL_CHANGED')
    if (followUp === 'restart then abandon') {
      await restart()
      await poll()
      assert.equal((await execution('old')).state, 'unknown')
    }
    await ok(resolve, { id: 'old', decision: 'abandon', evidence: 'Checked the original T3 run and confirmed it finished' })
    await poll()
    assert.deepEqual([(await execution('old')).outcome, (await execution('old')).runId], ['abandoned', runId])
    assert.equal((await execution('next')).state, 'running')
    assert.deepEqual(t3.sends.map(({ message }) => message), ['old', 'old', 'next'])
    assert.equal(t3.interrupts.length, 0)
  }))
}

it('keeps tracking a run accepted after the pairing changed for the same T3 environment', () => withControl(async ({ setup, dispatch, server, t3, poll, ok, execution }) => {
  const task = await setup()
  server().control.wake = () => {}
  await poll()
  await dispatch(task, 'current')
  const client = server().control.execution.transport
  const send = client.send.bind(client)
  const sent = Promise.withResolvers(), reply = Promise.withResolvers()
  client.send = async (...args) => {
    const accepted = await send(...args)
    sent.resolve()
    await reply.promise
    return accepted
  }
  const polling = server().control.poll()
  await sent.promise
  await ok('/pardner/control/credential', { origin: t3.origin, pairingCode: t3.issueCode() })
  reply.resolve()
  await polling
  assert.equal((await execution('current')).state, 'running')
  t3.finish((await execution('current')).runId)
  await poll()
  assert.equal((await execution('current')).outcome, 'completed')
}))

for (const change of ['another server without the thread', 'another server with the same run', 'another address for the same server', 'an unreadable environment']) {
  for (const state of ['running', 'cancel_requested']) {
    it(`lets its owner abandon a ${state} run after ${change}`, () => withControl(async ({ setup, dispatch, server, t3, poll, ok, api, execution, restart }) => {
      const task = await setup()
      server().control.wake = () => {}
      await poll()
      await dispatch(task, 'old')
      await poll()
      const { runId } = await execution('old')
      if (state === 'cancel_requested') {
        t3.slowInterrupt = true
        await ok('/pardner/control/executions/cancel', { id: 'old' })
      }
      const interrupts = t3.interrupts.length
      const resolve = (decision, evidence = 'Checked the original T3 server') => api('/pardner/control/executions/resolve', { id: 'old', decision, evidence })
      assert.equal((await execution('old')).unverified, false)
      assert.equal((await resolve('abandon')).code, 'INVALID_EXECUTION_STATE', 'a run on its own server is cancelled, not abandoned')

      const handle = t3.handle.bind(t3)
      if (change === 'an unreadable environment') {
        t3.handle = (req, res) => req.url === '/.well-known/t3/environment' ? res.writeHead(503).end() : handle(req, res)
      } else {
        let { origin } = t3
        if (change === 'another address for the same server') origin = origin.replace('127.0.0.1', 'localhost')
        else t3.environmentId = 'other'
        if (change === 'another server without the thread') t3.threads.delete(THREAD)
        if (change === 'another server with the same run') t3.thread(THREAD, { runs: [{ runId, ordinal: 1, status: 'completed' }] })
        await ok('/pardner/control/credential', { origin, pairingCode: t3.issueCode() })
      }
      await poll()
      await poll()
      const stranded = await execution('old')
      assert.deepEqual([stranded.state, stranded.outcome, stranded.unverified], [state, null, true], 'another server never decides this run')
      assert.equal((await resolve('retry')).code, 'INVALID_EXECUTION_STATE')
      assert.notEqual((await resolve('abandon', ' ')).httpStatus, 200)
      await ok('/pardner/control/executions/resolve', { id: 'old', decision: 'abandon', evidence: 'Checked the original T3 server' })
      await restart()
      await poll()
      const old = await execution('old')
      assert.deepEqual([old.state, old.outcome, old.runId, old.evidence, old.unverified], ['terminal', 'abandoned', runId, 'Checked the original T3 server', false])
      assert.equal(t3.sends.length, 1)
      assert.equal(t3.interrupts.length, interrupts)
    }))
  }
}

it('keeps a run whose own server answers again before it is abandoned', () => withControl(async ({ setup, dispatch, server, t3, poll, api, execution }) => {
  const task = await setup()
  server().control.wake = () => {}
  await poll()
  await dispatch(task, 'old')
  await poll()
  const handle = t3.handle.bind(t3)
  t3.handle = (req, res) => req.url === '/.well-known/t3/environment' ? res.writeHead(503).end() : handle(req, res)
  await poll()
  assert.equal((await execution('old')).unverified, true)
  t3.handle = handle
  // The page may still show the outage, so the decision checks the server again.
  const refused = await api('/pardner/control/executions/resolve', { id: 'old', decision: 'abandon', evidence: 'It looked gone' })
  assert.equal(refused.code, 'INVALID_EXECUTION_STATE')
  t3.finish((await execution('old')).runId)
  await poll()
  assert.equal((await execution('old')).outcome, 'completed')
}))

for (const failing of ['pairing', 'late acceptance']) {
  it(`reviews an older run on a later poll when the review during ${failing} could not be saved`, () => withControl(async ({ setup, dispatch, server, t3, poll, ok, api, execution, restart }) => {
    const task = await setup()
    await dispatch(task, 'old')
    await poll()
    const { runId } = await execution('old')
    server().control.execution.database.exec('ALTER TABLE executions DROP COLUMN target')
    await restart()
    server().control.wake = () => {}
    await poll()
    const { database } = server().control.execution
    const failWrites = () => database.exec("CREATE TEMP TRIGGER disk_full BEFORE UPDATE ON executions WHEN NEW.state = 'unknown' BEGIN SELECT RAISE(ABORT, 'disk full'); END")
    const pair = () => ok('/pardner/control/credential', { origin: t3.origin, pairingCode: t3.issueCode() })
    if (failing === 'pairing') {
      failWrites()
      await pair()
    } else {
      server().control.execution.move('old', ['running'], { state: 'queued' })
      t3.finish(runId)
      const client = server().control.execution.transport
      const send = client.send.bind(client)
      const sent = Promise.withResolvers(), reply = Promise.withResolvers()
      client.send = async (...args) => { const accepted = await send(...args); sent.resolve(); await reply.promise; return accepted }
      const polling = server().control.poll()
      await sent.promise
      await pair()
      failWrites()
      reply.resolve()
      await polling
    }
    assert.equal((await execution('old')).state, 'running')
    assert.equal((await api('/pardner/control')).credential.status, 'valid')
    assert.equal(server().control.environment.environmentId, t3.environmentId, 'the replacement pairing is complete')
    database.exec('DROP TRIGGER disk_full')
    await poll()
    assert.deepEqual([(await execution('old')).state, (await execution('old')).runId], ['unknown', runId])
    await ok('/pardner/control/executions/resolve', { id: 'old', decision: 'abandon', evidence: 'Checked the original run' })
    assert.equal((await execution('old')).outcome, 'abandoned')
  }))
}
