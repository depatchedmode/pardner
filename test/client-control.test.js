import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import { startClient } from '../lib/client-service.js'
import { hash } from '../lib/client-identity.js'
import { FakeT3 } from '../support/fake-t3-server.js'
import { eventually } from '../support/client-workspace.js'

const CLIENT_API = '/pardner/client/v1'

// One client hosting one project, with a human browser session, an enrolled agent credential and the operator token.
async function controlClient(t, runtimeOptions) {
  const directory = await mkdtemp(join(tmpdir(), 'pardner-client-control-'))
  const client = await startClient({ directory, port: 0, gitDirectory: directory, runtimeOptions })
  t.after(async () => { await client.stop(); await rm(directory, { recursive: true, force: true }) })
  const operator = client.registry.read().operatorToken
  const call = async (path, body, { token = operator, status = 200 } = {}) => {
    const response = await fetch(`${client.url}${CLIENT_API}${path}`, { method: body === undefined ? 'GET' : 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) })
    const result = await response.json()
    assert.equal(response.status, status, `${path}: ${JSON.stringify(result)}`)
    return result
  }
  await call('/identity', { name: 'Alice', email: 'alice@example.test', operationId: 'identity' })
  const { project } = await call('/projects', { name: 'Control', operationId: 'create' })
  const runtime = await client.runtime(client.project(project.id))
  await runtime.request('/automerge/operations', { operationId: 'register-builder', actorId: project.actorId, type: 'actor.register',
    payload: { id: 'builder', handle: 'builder', kind: 'agent' } })
  // An agent enrolled on this device, as an Agent invitation would leave it.
  const state = client.registry.read()
  client.registry.update(next => {
    next.projects[client.project(project.id).key].people.builder = { id: 'builder', handle: 'builder', kind: 'agent', harnessId: 'codex',
      humanId: state.identity.id, devices: [{ id: state.device.id, name: state.device.name }] }
  })
  const agent = client.auth.agentGrant(project.id, 'builder', state.device.id)
  const human = client.auth.exchange(client.auth.browserGrant(client.url), client.url)
  const control = `/projects/${project.id}/api/pardner/control`
  return { client, project, call, operator, agent, human, control, runtime, directory }
}

test('control is offered to people on this computer and refused to agent credentials', { timeout: 30000 }, async t => {
  const { project, call, agent, human, control } = await controlClient(t)
  assert.equal((await call(`/projects/${project.id}`)).project.controlAvailable, true)
  assert.equal((await call(`/projects/${project.id}`, undefined, { token: human })).project.controlAvailable, true)
  assert.equal((await call(`/projects/${project.id}`, undefined, { token: agent })).project.controlAvailable, false)

  const view = await call(control, undefined, { token: human })
  assert.equal(view.enabled, true)
  assert.equal(view.credential.status, 'missing')

  for (const [path, body] of [[control, undefined], [`${control}/poll`, {}], [`${control}/projects`, { id: 'p', name: 'P' }]]) {
    const refused = await call(path, body, { token: agent, status: 403 })
    assert.equal(refused.code, 'FORBIDDEN')
  }
})

test('control accepts only the real control routes', { timeout: 30000 }, async t => {
  const { call, human, control } = await controlClient(t)
  for (const [path, body] of [[`${control}/poll`, undefined], [`${control}/sessions/delete`, {}], [`${control}/../access`, {}],
    [`${control}x`, {}], [`${control}/executions?actor=x`, {}]]) {
    const refused = await call(path, body, { token: human, status: 403 })
    assert.match(refused.code, /FORBIDDEN|ACTOR_MISMATCH/)
  }
  assert.equal((await call(`${control}/poll`, {}, { token: human })).success, true)
})

test('a stored session of any other kind authenticates nothing', { timeout: 30000 }, async t => {
  const { client, project, call } = await controlClient(t)
  // A registry written by an earlier version may still hold such sessions; they reach neither the board nor control.
  const token = 'stale-session-token'
  client.registry.update(state => { state.sessions[hash(token)] = { id: randomUUID(), kind: 'companion', deviceId: randomUUID(), projectIds: [project.id] } })
  for (const path of ['/session', `/projects/${project.id}`, `/projects/${project.id}/api/pardner/control`]) {
    assert.equal((await call(path, undefined, { token, status: 401 })).code, 'AUTH_REQUIRED')
  }
})

test('control binds the requesting Actor to the signed-in person and maps control errors', { timeout: 60000 }, async t => {
  const t3 = await new FakeT3().start()
  t.after(() => t3.stop().catch(() => {}))
  t3.thread('thread-proxy', { title: 'Proxy thread' })
  const { project, call, human, control, runtime } = await controlClient(t, { control: { pollMs: 100 } })
  const me = project.actorId
  const { result: task } = await runtime.request('/automerge/operations', { operationId: randomUUID(), actorId: me, type: 'task.create',
    payload: { title: 'Controlled task' } })

  // Control refusals keep their codes and get the matching HTTP status.
  assert.equal((await call(`${control}/sessions`, { projectId: 'missing', threadId: 'thread-proxy', actorId: 'builder',
    allowedTaskIds: [task.taskId], allowedFromActorIds: [me] }, { token: human, status: 404 })).code, 'NOT_FOUND')

  assert.equal((await call(`${control}/credential`, { origin: t3.origin, pairingCode: t3.issueCode() }, { token: human })).success, true)
  await call(`${control}/projects`, { id: 'proxy', name: 'Proxy' }, { token: human })
  await call(`${control}/sessions`, { projectId: 'proxy', threadId: 'thread-proxy', actorId: 'builder',
    allowedTaskIds: [task.taskId], allowedFromActorIds: [me] }, { token: human })
  assert.equal((await call(`${control}/sessions`, { projectId: 'proxy', threadId: 'thread-proxy', actorId: 'builder',
    allowedTaskIds: [task.taskId], allowedFromActorIds: [me] }, { token: human, status: 409 })).code, 'AMBIGUOUS_ROUTE')

  // Naming another sender is refused, never rewritten.
  const forged = await call(`${control}/executions`, { id: randomUUID(), threadId: 'thread-proxy', actorId: 'builder', taskId: task.taskId,
    fromActorId: 'builder', text: 'Forged' }, { token: human, status: 403 })
  assert.equal(forged.code, 'ACTOR_MISMATCH')
  // An absent sender is the signed-in person.
  const id = randomUUID()
  const dispatched = await call(`${control}/executions`, { id, threadId: 'thread-proxy', actorId: 'builder', taskId: task.taskId, text: 'Do it' }, { token: human })
  assert.equal(dispatched.success, true)
  const execution = await eventually(async () => (await call(control, undefined, { token: human })).executions.find(row => row.id === id))
  assert.equal(execution.intent.fromActorId, me)

  assert.equal((await call(`${control}/executions/verdicts`, { id, kind: 'human', verdict: 'accepted', actorId: 'builder', evidence: 'x' },
    { token: human, status: 403 })).code, 'ACTOR_MISMATCH')
})

/** A project with one task, a T3 that has stopped answering, and one Control request waiting for it. */
async function waitingOnT3(t, runtimeOptions) {
  const t3 = await new FakeT3().start()
  t.after(() => t3.stop())
  const context = await controlClient(t, runtimeOptions)
  const { client, project, call, control } = context
  const board = `/projects/${project.id}/api/automerge`
  const save = (type, payload) => call(`${board}/operations`, { operationId: randomUUID(), type, payload })
  const { taskId } = (await save('task.create', { title: 'Saved beside T3' })).result
  const comments = async () => (await call(`${board}/task/${taskId}/context`)).comments.map(comment => comment.content)
  /** Sends a pairing and reports how it ended, without failing the test. */
  const pair = async origin => {
    const response = await fetch(`${client.url}${CLIENT_API}${control}/credential`, { method: 'POST',
      headers: { Authorization: `Bearer ${client.registry.read().operatorToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ origin: origin ?? t3.origin, pairingCode: t3.issueCode() }) })
    return { status: response.status, ...await response.json() }
  }
  t3.hold()
  const waiting = { answered: false }
  waiting.answer = pair().finally(() => { waiting.answered = true })
  await eventually(() => t3.held.length === 1)
  return { ...context, t3, board, save, taskId, comments, pair, waiting }
}

test('saves and reads are answered, in order, while a Control request waits for T3', { timeout: 60000 }, async t => {
  const { call, control, board, runtime, project, taskId, save, comments, t3, waiting } = await waitingOnT3(t)
  await save('comment.add', { taskId, text: 'first' })
  assert.equal((await call(`${board}/status`)).savedLocally, true)
  assert.equal((await call(control)).credential.status, 'missing')
  // Sent without waiting for each other: the runtime still answers its other messages one at a time, in order.
  const texts = Array.from({ length: 20 }, (_, index) => `ordered ${index}`), finished = []
  await Promise.all(texts.map(text => runtime.request('/automerge/operations', { operationId: randomUUID(), actorId: project.actorId,
    type: 'comment.add', payload: { taskId, text } }).then(() => finished.push(text))))
  assert.deepEqual(finished, texts)
  assert.deepEqual(await comments(), ['first', ...texts])
  assert.equal(waiting.answered, false, 'the Control request is still waiting')
  t3.answer()
  assert.equal((await waiting.answer).result.status, 'valid')
  assert.equal((await call(control)).credential.status, 'valid')
})

test('stopping the client answers a waiting Control request, keeps accepted saves, and does not wait for T3', { timeout: 60000 }, async t => {
  const { client, runtime, directory, project, taskId, waiting } = await waitingOnT3(t)
  const saves = Array.from({ length: 5 }, (_, index) => runtime.request('/automerge/operations', { operationId: `last-${index}`,
    actorId: project.actorId, type: 'comment.add', payload: { taskId, text: `last ${index}` } }))
  const began = performance.now()
  await client.stop()
  assert.ok(performance.now() - began < 8000, 'T3 would have held the stop for ten seconds or more')
  assert.equal((await Promise.all(saves)).length, 5)
  const answer = await waiting.answer
  assert.deepEqual([answer.status, answer.code], [504, 'T3_UNKNOWN'])
  assert.deepEqual([runtime.child.exitCode, runtime.child.signalCode], [0, null], 'the runtime ended by itself')

  const reopened = await startClient({ directory, port: 0, gitDirectory: directory })
  try {
    const again = await reopened.runtime(reopened.project(project.id))
    const { comments } = await again.request(`/automerge/task/${taskId}/context`)
    assert.deepEqual(comments.map(comment => comment.content), Array.from({ length: 5 }, (_, index) => `last ${index}`))
    assert.equal((await again.request('/pardner/control')).credential.status, 'missing')
  } finally { await reopened.stop() }
})

test('an answer from T3 that arrives while the client stops is reported as it was saved', { timeout: 60000 }, async t => {
  const { client, runtime, directory, project, t3, waiting } = await waitingOnT3(t)
  const stopped = client.stop()
  t3.answer()
  const answer = await waiting.answer
  await stopped
  assert.ok([200, 504].includes(answer.status), JSON.stringify(answer))
  assert.deepEqual([runtime.child.exitCode, runtime.child.signalCode], [0, null])
  const reopened = await startClient({ directory, port: 0, gitDirectory: directory })
  try {
    const view = await (await reopened.runtime(reopened.project(project.id))).request('/pardner/control')
    assert.equal(view.credential.status, answer.status === 200 ? 'valid' : 'missing')
  } finally { await reopened.stop() }
})

test('a project runtime whose client disappears ends without waiting for T3', { timeout: 60000 }, async t => {
  const { runtime, waiting } = await waitingOnT3(t)
  const exited = new Promise(resolve => runtime.child.once('exit', resolve))
  const began = performance.now()
  runtime.child.disconnect()
  assert.equal(await exited, 0)
  assert.ok(performance.now() - began < 8000)
  assert.equal((await waiting.answer).code, 'LOCAL_SERVICE_UNAVAILABLE')
})

test('more Control requests than may wait for T3 at once wait in line, and all are carried out', { timeout: 60000 }, async t => {
  const { call, control, save, taskId, pair, t3, waiting } = await waitingOnT3(t)
  const more = Array.from({ length: 19 }, () => pair())
  await eventually(() => t3.held.length === 8)
  await call(`${control}/projects`, { id: 'local', name: 'Local' })
  await save('comment.add', { taskId, text: 'beside twenty' })
  assert.equal(waiting.answered, false)
  assert.equal(t3.held.length, 8, 'the others have not reached T3')
  t3.answer()
  // Of pairings side by side the one asked for last stays, so an earlier one may be told that it was replaced.
  for (const answer of await Promise.all([waiting.answer, ...more])) assert.ok(answer.status === 200 || answer.code === 'CREDENTIAL_CHANGED', JSON.stringify(answer))
  assert.equal((await call(control)).credential.status, 'valid')
})

test('a Control request that gets no place beside a silent T3 is refused, and never reaches T3', { timeout: 60000 }, async t => {
  const { pair, t3, waiting } = await waitingOnT3(t)
  const more = Array.from({ length: 7 }, () => pair())
  await eventually(() => t3.held.length === 8)
  const began = performance.now()
  const refused = await pair()
  assert.deepEqual([refused.status, refused.code], [429, 'CONTROL_BUSY'])
  assert.ok(performance.now() - began < 10000, 'the page listens for ten seconds')
  assert.equal(t3.held.length, 8)
  t3.answer()
  await Promise.all([waiting.answer, ...more])
  assert.equal((await pair()).status, 200)
})

test('stopping the client refuses Control requests that still wait in line', { timeout: 60000 }, async t => {
  const { client, pair, t3, waiting } = await waitingOnT3(t)
  const more = Array.from({ length: 9 }, () => pair())
  await eventually(() => t3.held.length === 8)
  await delay(300)
  const began = performance.now()
  await client.stop()
  assert.ok(performance.now() - began < 8000)
  const answers = await Promise.all([waiting.answer, ...more])
  assert.equal(answers.filter(answer => answer.status === 504 && answer.code === 'T3_UNKNOWN').length, 8)
  assert.equal(answers.filter(answer => answer.status === 503 && answer.code === 'SERVICE_STOPPING').length, 2)
  assert.equal(t3.held.length, 8, 'the refused requests never reached T3')
})

test('a caller timeout does not release Control capacity before the handler finishes', { timeout: 60000 }, async t => {
  const { pair, t3, waiting, save, taskId } = await waitingOnT3(t)
  const others = Array.from({ length: 7 }, () => pair())
  await eventually(() => t3.held.length === 8)
  // Each exchange stays below T3's 10s deadline, but together they exceed the caller's 25s.
  const handle = t3.handle.bind(t3)
  let registrations = 0
  const released = Promise.withResolvers()
  t.after(() => released.resolve())
  t3.handle = async (req, res) => {
    if (req.url.endsWith('/register')) registrations++
    if (req.url.endsWith('/decision')) await delay(8500)
    if (req.url.endsWith('/token')) await released.promise
    return handle(req, res)
  }
  await delay(8500)
  t3.answer()
  const answers = await Promise.all([waiting.answer, ...others])
  const next = pair()
  await save('comment.add', { taskId, text: 'still writable' })
  await delay(100)
  const startedEarly = registrations
  released.resolve()
  const result = await next
  assert.ok(answers.every(answer => answer.code === 'RUNTIME_TIMEOUT'))
  assert.equal(startedEarly, 0)
  assert.equal(result.status, 200)
})

async function mappedControl(t) {
  const t3 = await new FakeT3().start()
  t.after(() => t3.stop())
  const threadId = 'thread-backlog'
  t3.thread(threadId)
  const { project, call, control, runtime } = await controlClient(t)
  const fromActorId = project.actorId
  const { result: { taskId } } = await runtime.request('/automerge/operations', {
    operationId: randomUUID(), actorId: fromActorId, type: 'task.create', payload: { title: 'Withdraw before submission' }
  })
  await call(`${control}/credential`, { origin: t3.origin, pairingCode: t3.issueCode() })
  await call(`${control}/projects`, { id: 'local', name: 'Local' })
  await call(`${control}/sessions`, { projectId: 'local', threadId, actorId: 'builder',
    allowedTaskIds: [taskId], allowedFromActorIds: [fromActorId] })

  const dispatch = id => runtime.request('/pardner/control/executions', { id, threadId, taskId, fromActorId, actorId: 'builder', text: 'Do it' })
  const save = () => runtime.request('/automerge/operations', { operationId: randomUUID(), actorId: fromActorId,
    type: 'comment.add', payload: { taskId, text: 'During pairing' } })
  return { t3, threadId, runtime, dispatch, save }
}

test('an immediate cancellation waits for its dispatch behind earlier local reads', { timeout: 30000 }, async t => {
  const { t3, runtime, dispatch } = await mappedControl(t)
  const id = 'withdraw'
  const reads = Array.from({ length: 10 }, () => runtime.request('/pardner/control'))
  const [queued, cancelled] = await Promise.all([dispatch(id), runtime.request('/pardner/control/executions/cancel', { id }), ...reads])
  assert.equal(queued.result.state, 'queued')
  assert.equal(cancelled.result.outcome, 'cancelled')
  await runtime.request('/pardner/control/poll', {})
  assert.equal(t3.sends.length, 0)
})

for (const saturated of [false, true]) {
  test(`orders dispatch after ${saturated ? 'eight stalled pairings followed by immediate cancellation' : 'a pending credential replacement'}`, { timeout: 30000 }, async t => {
    const { t3, threadId, runtime, dispatch, save } = await mappedControl(t)
    const other = await new FakeT3().start()
    t.after(() => other.stop())
    other.environmentId = 'replacement'
    other.thread(threadId)
    other.hold()
    const count = saturated ? 8 : 1
    const pairings = Promise.allSettled(Array.from({ length: count }, () => runtime.request('/pardner/control/credential',
      { origin: other.origin, pairingCode: saturated ? 'invalid' : other.issueCode() })))
    await eventually(() => other.held.length === count)
    const id = 'ordered'
    const requests = [dispatch(id)]
    if (saturated) requests.push(runtime.request('/pardner/control/executions/cancel', { id }))
    const results = Promise.allSettled(requests)
    await save()
    await delay(600)
    const before = t3.sends.length
    other.answer()
    const paired = await pairings
    const [queued, cancelled] = await results
    await runtime.request('/pardner/control/poll', {})
    assert.equal(before, 0, 'nothing reached the old server while pairing')
    assert.equal(queued.value.result.state, 'queued')
    assert.equal(t3.sends.length, 0)
    if (saturated) {
      assert.ok(paired.every(answer => answer.status === 'rejected'))
      assert.equal(cancelled.value.result.outcome, 'cancelled')
      assert.equal(other.sends.length, 0)
    } else {
      assert.equal(paired[0].status, 'fulfilled')
      assert.equal(other.sends.length, 1)
    }
  })
}

test('a waiting cancellation keeps the background poller from sending queued work', { timeout: 30000 }, async t => {
  const { t3, runtime, dispatch, save } = await mappedControl(t)
  const other = await new FakeT3().start()
  t.after(() => other.stop())
  other.hold()
  const id = 'queued'
  const requests = Promise.allSettled([
    dispatch(id),
    runtime.request('/pardner/control/credential', { origin: other.origin, pairingCode: 'invalid' }),
    runtime.request('/pardner/control/executions/cancel', { id })
  ])
  await eventually(() => other.held.length === 1)
  await save()
  await delay(600)
  other.answer()
  const [queued, pairing, cancelled] = await requests
  assert.equal(queued.value.result.state, 'queued')
  assert.equal(pairing.status, 'rejected')
  assert.equal(cancelled.value.result.outcome, 'cancelled')
  assert.equal(t3.sends.length, 0)
})

for (const saturated of [false, true]) {
  test(`Cloud dispatch respects earlier revocation with ${saturated ? 'eight occupied slots' : 'free slots'}`, { timeout: 30000 }, async t => {
    const cloud = { transportModule: new URL('../support/fake-cursor-cloud.js', import.meta.url).href, dispatchEnabled: true }
    const { runtime, project } = await controlClient(t, { control: { pollMs: 50, cloud } })
    const request = (path, body) => runtime.request(`/pardner/control/${path}`, body)
    const fromActorId = project.actorId
    const create = async title => (await runtime.request('/automerge/operations', {
      operationId: randomUUID(), actorId: fromActorId, type: 'task.create', payload: { title }
    })).result.taskId
    const taskId = await create('Revoke this task')
    const allowed = await create('Keep this task')
    await request('projects', { id: 'local', name: 'Local' })
    const route = { contextId: 'context', actorId: 'builder', allowedFromActorIds: [fromActorId] }
    await request('cloud/contexts', { ...route, allowedTaskIds: [taskId], projectId: 'local',
      repository: 'https://example.com/test', startingRef: 'main' })
    const t3 = await new FakeT3().start()
    t.after(() => t3.stop())
    t3.hold()
    const count = saturated ? 8 : 0
    const pairings = Promise.allSettled(Array.from({ length: count }, () => request('credential', { origin: t3.origin, pairingCode: 'invalid' })))
    await eventually(() => t3.held.length === count)
    const revoke = request('cloud/contexts/authorize', { ...route, allowedTaskIds: [allowed] })
    const dispatch = request('cloud/executions', { contextId: route.contextId, executionId: 'revoked',
      actorId: route.actorId, fromActorId, taskId, text: 'Should never run' })
    const results = Promise.allSettled([revoke, dispatch])
    if (saturated) await delay(250)
    const before = await runtime.request('/pardner/control')
    t3.answer()
    await pairings
    const [revoked, rejected] = await results
    assert.deepEqual(revoked.value.result.allowedTaskIds, [allowed])
    assert.deepEqual(before.cloud.executions, [])
    assert.equal(rejected.reason?.code, 'ROUTE_REJECTED')
    assert.deepEqual((await runtime.request('/pardner/control')).cloud.executions, [])
  })
}

for (const contested of [true, false]) {
  test(`${contested ? 'the first of two mappings for one agent keeps it' : 'mappings for different agents do not wait for each other'} across T3 and Cloud`, { timeout: 30000 }, async t => {
    const cloud = { transportModule: new URL('../support/fake-cursor-cloud.js', import.meta.url).href }
    const { runtime, project } = await controlClient(t, { control: { pollMs: 60000, cloud } })
    const request = (path, body) => runtime.request(`/pardner/control/${path}`, body)
    const operate = (type, payload) => runtime.request('/automerge/operations', { operationId: randomUUID(), actorId: project.actorId, type, payload })
    await operate('actor.register', { id: 'reviewer', handle: 'reviewer', kind: 'agent' })
    const { taskId } = (await operate('task.create', { title: 'Mapped once' })).result
    const t3 = await new FakeT3().start()
    t.after(() => t3.stop())
    t3.thread('mapped')
    await request('credential', { origin: t3.origin, pairingCode: t3.issueCode() })
    await request('projects', { id: 'local', name: 'Local' })
    const authorization = { projectId: 'local', allowedTaskIds: [taskId], allowedFromActorIds: [project.actorId] }
    t3.hold()
    const first = request('sessions', { ...authorization, threadId: 'mapped', actorId: 'builder' })
    await eventually(() => t3.held.length > 0)
    const second = request('cloud/contexts', { ...authorization, contextId: 'context', actorId: contested ? 'builder' : 'reviewer',
      repository: 'https://example.com/test', startingRef: 'main' })
    const settled = Promise.allSettled([first, second])
    // An independent mapping finishes while T3 is still silent; a contested one waits for the first decision.
    if (contested) await delay(250)
    else await second
    t3.answer()
    const [mapped, registered] = await settled
    assert.equal(mapped.value?.result.actorId, 'builder')
    if (contested) assert.equal(registered.reason?.code, 'AMBIGUOUS_ROUTE')
    else assert.equal(registered.value.result.actorId, 'reviewer')
  })
}
