import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import * as A from '@automerge/automerge'
import { CLIENT_API } from '../lib/client-identity.js'
import { ClientPresence } from '../lib/client-presence.js'
import { startClient } from '../lib/client-service.js'
import { shownTasks } from '../lib/work-read.js'
import { Workspace } from '../lib/workspace.js'
import { plain, taskState } from '../lib/workspace-schema.js'
import { storageValue } from '../lib/workspace-values.js'
import { ALICE, BOB, board, run } from '../support/activity-fixture.js'

const alpha = { projectId: 'project-a', actorId: 'alpha', deviceId: 'laptop', principalId: 'alpha-laptop', deviceName: 'Alice’s laptop', harnessId: 'openai-codex' }
const beta = { projectId: 'project-a', actorId: 'beta', deviceId: 'laptop', principalId: 'beta-laptop' }
function fixture(options) {
  let time = 0
  return { presence: new ClientPresence({ now: () => time, ...options }), advance: ms => { time += ms } }
}
const report = (seq, active = true, focusTaskIds = ['task-a']) => ({ seq, active, focusTaskIds })

describe('authenticated ephemeral client presence', () => {
  it('begins idle, becomes active only on a report, and disappears after disconnection', () => {
    const { presence, advance } = fixture()
    const { sessionId } = presence.start(alpha, { kind: 'agent', model: 'Reported model' })
    assert.equal(presence.snapshot('project-a').actors[0].state, 'idle')
    assert.deepEqual(presence.snapshot('project-a').actors[0].focusTaskIds, [])
    presence.report(alpha, sessionId, report(0))
    assert.equal(presence.snapshot('project-a').actors[0].state, 'active')
    advance(45000)
    assert.deepEqual(presence.snapshot('project-a').actors, [])
    assert.throws(() => presence.report(alpha, sessionId, report(1)), { code: 'SESSION_EXPIRED' })
    const fresh = presence.start(alpha)
    assert.notEqual(fresh.sessionId, sessionId)
    assert.equal(presence.snapshot('project-a').actors[0].state, 'idle')
  })

  it('expires activity before a longer live session and preserves its current focus', () => {
    const { presence, advance } = fixture({ ttlMs: 180000 })
    const { sessionId } = presence.start(alpha)
    presence.report(alpha, sessionId, report(0))
    advance(90000)
    assert.equal(presence.snapshot('project-a').actors[0].state, 'idle')
    assert.deepEqual(presence.snapshot('project-a').actors[0].focusTaskIds, ['task-a'])
  })

  it('aggregates one Actor across devices with separate models and deduplicated task markers', () => {
    const { presence } = fixture()
    const desktop = { ...alpha, deviceId: 'desktop', principalId: 'alpha-desktop', deviceName: 'Alice’s desktop' }
    const first = presence.start(alpha, { model: 'Model A', managedBy: 'T3' })
    const second = presence.start(desktop, { model: 'Model B', managedBy: 'T3' })
    presence.report(alpha, first.sessionId, report(0, true, ['task-a', 'task-a']))
    presence.report(desktop, second.sessionId, report(0, false, ['task-b', 'task-a']))
    const [actor] = presence.snapshot('project-a').actors
    assert.equal(actor.actorId, 'alpha')
    assert.equal(actor.state, 'active')
    assert.deepEqual(actor.focusTaskIds, ['task-a', 'task-b'])
    assert.deepEqual(actor.sessions.map(s => s.model).sort(), ['Model A', 'Model B'])
    presence.end(alpha, first.sessionId)
    assert.equal(presence.snapshot('project-a').actors[0].state, 'idle')
  })

  it('rejects different authors, devices, principals and projects for report and end', () => {
    const { presence } = fixture()
    const { sessionId } = presence.start(alpha)
    for (const binding of [beta, { ...alpha, deviceId: 'other' }, { ...alpha, principalId: 'other' }, { ...alpha, projectId: 'other' }]) {
      assert.throws(() => presence.report(binding, sessionId, report(0)), { code: binding.projectId === 'other' ? 'PROJECT_MISMATCH' : 'ACTOR_MISMATCH' })
      assert.throws(() => presence.end(binding, sessionId), { code: binding.projectId === 'other' ? 'PROJECT_MISMATCH' : 'ACTOR_MISMATCH' })
    }
    assert.throws(() => presence.start(alpha, { actorId: 'beta' }), { code: 'ACTOR_MISMATCH' })
    assert.throws(() => presence.report(alpha, sessionId, { ...report(0), projectId: 'other' }), { code: 'PROJECT_MISMATCH' })
    assert.equal(presence.snapshot('project-a').actors[0].state, 'idle')
  })

  it('never leaks sessions into another project or exposes private principal IDs', () => {
    const { presence } = fixture()
    presence.start(alpha, { model: null })
    assert.deepEqual(presence.snapshot('project-b').actors, [])
    const snapshot = presence.snapshot('project-a')
    assert.equal(snapshot.actors[0].sessions[0].model, null)
    assert.equal(JSON.stringify(snapshot).includes('alpha-laptop'), false)
  })

  it('does not extend a lease on duplicate reports and rejects stale or changed replays', () => {
    const { presence, advance } = fixture()
    const { sessionId } = presence.start(alpha)
    presence.report(alpha, sessionId, report(3))
    advance(30000)
    assert.equal(presence.report(alpha, sessionId, report(3)).ttlMs, 15000)
    assert.throws(() => presence.report(alpha, sessionId, report(2)), { code: 'STALE_PRESENCE_REPORT' })
    assert.throws(() => presence.report(alpha, sessionId, report(3, false)), { code: 'STALE_PRESENCE_REPORT' })
    advance(15000)
    assert.deepEqual(presence.snapshot('project-a').actors, [])
  })

  it('validates reports before changing observable activity, model or expiry', () => {
    const { presence, advance } = fixture()
    const { sessionId } = presence.start(alpha)
    presence.report(alpha, sessionId, report(0))
    advance(10000)
    for (const input of [{ ...report(1), active: 'yes' }, { ...report(1), seq: -1 },
      { ...report(1), focusTaskIds: new Array(33).fill('task-a') }, { ...report(1), activeForMs: 300001 },
      { ...report(1), model: '' }]) assert.throws(() => presence.report(alpha, sessionId, input), { code: 'INVALID_ARGUMENT' })
    advance(35000)
    assert.deepEqual(presence.snapshot('project-a').actors, [])
  })

  it('can clear a model without changing Actor identity and bound memory is reclaimed after expiry', () => {
    const { presence, advance } = fixture({ maxSessions: 1 })
    const { sessionId } = presence.start(alpha, { model: 'Model A' })
    presence.report(alpha, sessionId, { ...report(0), model: null })
    assert.equal(presence.snapshot('project-a').actors[0].sessions[0].model, null)
    assert.throws(() => presence.start(beta), { code: 'PRESENCE_LIMIT' })
    advance(45000)
    presence.start(beta)
    assert.equal(presence.snapshot('project-a').actors[0].actorId, 'beta')
  })
})

// Rule: a presence report accepts exactly the tasks the board view shows. It looks up only the tasks it names, so what
// it answers is compared here with the whole board view, which is what a report read before.

const MISSING = 'task-000000000000000000000000'
const workspaceOf = doc => new Workspace({ handle: { doc: () => doc }, replicaId: 'replica-test', workspaceId: plain(doc.workspaceId) })
/** Checks `shownTasks` against the board view of `doc`: for each of `ids` alone, and for lists of them. Returns how many are shown. */
function compare(doc, ids, label) {
  const workspace = workspaceOf(doc), { tasks } = JSON.parse(JSON.stringify(workspace.snapshot({ paged: true })))
  const all = list => { const shown = shownTasks(workspace, list); return list.every(id => Object.hasOwn(shown, id)) }
  for (const id of ids) assert.equal(all([id]), Object.hasOwn(tasks, id), `${label}: ${id}`)
  const shown = ids.filter(id => Object.hasOwn(tasks, id))
  assert.equal(all(shown), true, `${label}: every shown task at once`)
  if (shown.length < ids.length) assert.equal(all(ids), false, `${label}: shown tasks and others at once`)
  return shown.length
}

function random(seed) {
  let state = seed >>> 0
  return () => { state = (Math.imul(state, 1664525) + 1013904223) >>> 0; return state / 2 ** 32 }
}
const deep = depth => { let value = 'end'; for (let i = 0; i < depth; i++) value = { value }; return value }

it('looking up tasks for a presence report agrees with the board view over concurrent, damaged, deleted and reopened histories', { timeout: 120000 }, () => {
  let shown = 0, hidden = 0, conflicts = 0, lost = 0
  for (let seed = 1; seed <= 8; seed++) {
    const rand = random(seed), pick = list => list[Math.floor(rand() * list.length)]
    const start = board().doc, ids = new Set([MISSING, '', '__proto__', 'constructor', 'task-', 'task-constructor', `task-${'a'.repeat(200)}`])
    const add = id => { if (id) ids.add(id) }
    const replicas = [{ doc: A.clone(start), actor: `${ALICE}${'11'.repeat(8)}`, actorId: 'alice' }, { doc: A.clone(start), actor: `${BOB}${'21'.repeat(8)}`, actorId: 'bob' }]
    for (let step = 0; step < 50; step++) {
      const replica = pick(replicas), { doc, actor, actorId } = replica
      /** One operation, or nothing where the write path refuses it because what it needs is damaged. */
      const act = request => {
        try { const result = run(doc, { actorId, ...request }, { actor, replicaId: `replica-${actorId}` }); replica.doc = result.doc; return result.event.result } catch { return {} }
      }
      /** Any well-formed change a member can write, whether or not the write path would make it. */
      const write = change => { replica.doc = A.change(A.clone(doc, { actor }), change) }
      const { tasks } = workspaceOf(doc).snapshot({ paged: true }), known = Object.keys(tasks)
      // Most work lands on one task, so edits often conflict.
      const taskId = known.length ? (rand() < 0.6 ? known[0] : pick(known)) : null
      const threads = Object.keys(doc.threads ?? {}), kind = rand()
      if (!known.length && threads.length) { /* No task can be read: nothing here works on one. */ }
      else if (kind < 0.2 || !taskId) add(act({ type: 'task.create', payload: { title: `Task ${step}` } }).taskId)
      else if (kind < 0.25) add(act({ type: 'goal.create', payload: { title: `Goal ${step}` } }).goalId)
      else if (kind < 0.3) add(act({ type: 'task.branch', payload: { taskId, name: `branch ${step}` } }).branchId)
      else if (kind < 0.6) {
        const field = pick(['title', 'priority']), revisions = tasks[taskId].revisions[field]
        if (revisions.length === 1) act({ type: 'task.update', payload: { taskId, updates: { [field]: { title: `T ${step}`, priority: 'p0' }[field] }, expectedRevisions: { [field]: revisions } } })
      } else if (kind < 0.68) write(draft => { draft.threads[taskId] = storageValue(pick([null, 7, 'junk', ['x'], { id: 7 }, {}])) })
      else if (kind < 0.76) write(draft => { draft.threadFields[`${taskId}:${pick(['title', 'outcome', 'tags'])}`] = storageValue(pick([null, 7, ['x'], { operationId: 7 }, { operationId: 'op-odd', value: { x: 1 } }])) })
      else if (kind < 0.8) write(draft => { delete draft.threads[taskId] })
      else if (kind < 0.84) write(draft => { for (const key of Object.keys(draft.threadFields)) if (key.startsWith(taskId)) delete draft.threadFields[key] })
      else if (kind < 0.88) { const id = pick(['task-with space', `task-${'b'.repeat(200)}`, 'thing-1', 'task-short']); ids.add(id); write(draft => { draft.threads[id] = storageValue({ id, actorId, created_at: 'now' }) }) }
      else if (kind < 0.9 && rand() < 0.5) write(draft => { draft[pick(['branchBases', 'mergedBranches', 'supersededRevisions', 'veinLinks', 'operations', 'name'])] = pick([null, 7]) })
      if (rand() < 0.25) {
        const [one, two] = replicas
        one.doc = A.merge(one.doc, two.doc); two.doc = A.merge(two.doc, one.doc)
        for (const id of Object.keys(one.doc.threads)) if (Object.keys(attempt(() => taskState(one.doc, id).conflicts) ?? {}).length) conflicts++
      }
      // Reopened from its saved bytes.
      if (rand() < 0.1) replica.doc = A.load(A.save(replica.doc), { actor })
      const count = compare(replica.doc, [...ids], `seed ${seed}, step ${step}`)
      shown += count; hidden += ids.size - count
    }
    // While a map every task is read from holds no map, none is shown; another map's damage hides none of them.
    for (const { doc } of replicas) for (const map of ['threads', 'threadFields', 'comments']) for (const junk of [null, 7, 'text', ['x']]) {
      const damaged = A.change(A.clone(doc), draft => { draft[map] = storageValue(junk) })
      const count = compare(damaged, [...ids], `seed ${seed}, ${map} damaged`)
      if (map !== 'comments') { assert.equal(count, 0); lost++ }
    }
  }
  assert.ok(shown > 1000 && hidden > 1000 && conflicts > 10 && lost, `The histories covered too little: ${JSON.stringify({ shown, hidden, conflicts, lost })}`)
})
const attempt = read => { try { return read() } catch { return undefined } }

it('a presence report hides a task whose stored data is nested too deeply to read, as the board view does', () => {
  let { doc } = board()
  const created = run(doc, { type: 'task.create', payload: { title: 'Readable' } }), other = run(created.doc, { type: 'task.create', payload: { title: 'Too deep' } })
  const good = created.event.result.taskId, bad = other.event.result.taskId
  // Read from a plain copy of the board: Automerge itself does not have to hold a value this deep for the read to refuse it.
  doc = other.doc
  const workspace = workspaceOf(doc), readable = workspace.readable.bind(workspace)
  workspace.readable = raw => { const read = readable(raw); read.view.threads = { ...read.view.threads, [bad]: { ...plain(doc.threads[bad]), odd: deep(20000) } }; return read }
  const { tasks } = workspace.snapshot({ paged: true })
  assert.deepEqual([Object.hasOwn(tasks, good), Object.hasOwn(tasks, bad)], [true, false])
  assert.deepEqual(shownTasks(workspace, [good]), { [good]: true })
  assert.deepEqual(shownTasks(workspace, [bad]), {})
})

/** A client hosting one project, and a presence session in it. */
async function hosted(t, options = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'pardner-presence-'))
  const client = await startClient({ directory, port: 0, ...options })
  t.after(async () => { await client.stop(); await rm(directory, { recursive: true, force: true }) })
  const raw = async (path, body) => {
    const response = await fetch(`${client.url}${CLIENT_API}${path}`, { method: body === undefined ? 'GET' : 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${client.registry.read().operatorToken}` },
      ...(body === undefined ? {} : { body: typeof body === 'string' ? body : JSON.stringify(body) }) })
    return { status: response.status, body: await response.json() }
  }
  const call = async (path, body) => { const { status, body: result } = await raw(path, body); assert.equal(status, 200, `${path}: ${JSON.stringify(result)}`); return result }
  await call('/identity', { name: 'Alice', email: 'alice@example.test', operationId: 'identity' })
  const { project } = await call('/projects', { name: 'Presence', operationId: 'create' }), path = `/projects/${project.id}`
  const { sessionId } = await call(`${path}/sessions`, { kind: 'browser' })
  const operate = async (type, payload, operationId) => (await call(`${path}/api/automerge/operations`, { operationId, type, payload })).result
  return { client, project, raw, call, path, sessionId, operate, runtime: () => client.runtime(client.project(project.id)) }
}

it('a presence report accepts and refuses the same focus as a read of the whole board, without reading it', { timeout: 60000 }, async t => {
  const { raw, call, path, sessionId, operate, runtime } = await hosted(t)
  const { taskId } = await operate('task.create', { title: 'First' }, 'first'), { taskId: second } = await operate('task.create', { title: 'Second' }, 'second')
  const { goalId } = await operate('goal.create', { title: 'A goal' }, 'goal'), { veinId } = await operate('vein.create', { title: 'A vein', goalId }, 'vein')
  const { doc } = await (await runtime()).request('/automerge/doc?view=board')
  const requests = []
  const live = await runtime(), request = live.request.bind(live)
  live.request = (...args) => { requests.push(args[0]); return request(...args) }

  const refused = 'Focus must name tasks in this project', tooMany = 'Supply at most 32 focused task IDs', notText = 'Supply a nonempty task ID of at most 256 characters'
  const cases = {
    none: [[], null], one: [[taskId], null], two: [[second, taskId], null], twice: [[taskId, taskId], null], 'exactly 32': [Array(32).fill(taskId), null],
    unknown: [[MISSING], refused], 'known, then unknown': [[taskId, MISSING], refused], 'unknown, then known': [[MISSING, taskId], refused],
    goal: [[goalId], refused], vein: [[veinId], refused], empty: [[''], refused], padded: [[` ${taskId}`], refused],
    proto: [['__proto__'], refused], constructor: [['constructor'], refused], hasOwnProperty: [['hasOwnProperty'], refused],
    number: [[7], refused], null: [[null], refused], boolean: [[true], refused], object: [[{ id: taskId }], refused],
    // A list of one ID is looked up as that ID, and then refused as not being text.
    nested: [[[taskId]], notText], 'nested twice': [[[[taskId]]], notText], 'nested pair': [[[taskId, second]], refused], 'nested unknown': [[[MISSING]], refused],
    '33 known': [Array(33).fill(taskId), tooMany], 'a long list of known': [Array(20000).fill(taskId), tooMany], 'a long list ending unknown': [[...Array(20000).fill(taskId), MISSING], refused],
    'a long list of unknown': [Array.from({ length: 20000 }, (_, index) => `task-${index}`), refused],
    missing: [undefined, refused], 'not a list': [taskId, refused], 'a map': [{ 0: taskId, length: 1 }, refused], 'null list': [null, refused],
  }
  let seq = 0
  for (const [name, [focusTaskIds, message]] of Object.entries(cases)) {
    // What a report answered when it read the whole board.
    const board = Array.isArray(focusTaskIds) && focusTaskIds.every(id => Object.hasOwn(doc.tasks, id))
    assert.equal(board, message !== refused, `${name}: the board view disagrees with this case`)
    const before = (await call(`${path}/presence`)).actors[0]?.focusTaskIds
    const answer = await raw(`${path}/sessions/${sessionId}/report`, { seq: ++seq, active: true, focusTaskIds })
    assert.deepEqual([answer.status, answer.body.code ?? null, answer.body.error ?? null], message ? [400, 'INVALID_ARGUMENT', message] : [200, null, null], name)
    assert.deepEqual((await call(`${path}/presence`)).actors[0].focusTaskIds, message ? before : [...new Set(focusTaskIds)].sort(), `${name}: who is shown where`)
  }
  // An entry with no text form cannot be looked up at all: after a known task it fails, after an unknown one it is not reached.
  const textless = { toString: 1, valueOf: 1 }
  const failed = await raw(`${path}/sessions/${sessionId}/report`, { seq: ++seq, active: true, focusTaskIds: [taskId, textless] })
  assert.equal(failed.status, 500); assert.equal(failed.body.code, 'INTERNAL_ERROR')
  assert.equal((await raw(`${path}/sessions/${sessionId}/report`, { seq: ++seq, active: true, focusTaskIds: [MISSING, textless] })).body.error, refused)
  assert.deepEqual(requests.filter(value => value.includes('/doc')), [], 'A report must not read the board')

  // A task counts from the moment its creation is acknowledged.
  for (let index = 0; index < 5; index++) {
    const made = await operate('task.create', { title: `Just made ${index}` }, `made-${index}`)
    assert.equal((await raw(`${path}/sessions/${sessionId}/report`, { seq: ++seq, active: true, focusTaskIds: [made.taskId] })).status, 200)
  }
})

it('a presence report that names no task still needs the project runtime: it restarts a dead one and fails while it cannot start', { timeout: 60000 }, async t => {
  const { client, project, raw, path, sessionId, runtime } = await hosted(t, { restartBackoffMs: 60000 })
  const report = seq => raw(`${path}/sessions/${sessionId}/report`, { seq, active: true, focusTaskIds: [] })
  const dead = await runtime()
  dead.child.kill('SIGKILL'); await once(dead.child, 'exit')
  assert.equal((await report(1)).status, 200)
  const revived = await runtime()
  assert.notEqual(revived, dead)
  revived.child.kill('SIGKILL'); await once(revived.child, 'exit')
  client.startFailures.set(client.project(project.id).key, { at: Date.now(), code: 'TEST_FAILURE' })
  const refused = await report(2)
  assert.equal(refused.status, 503); assert.equal(refused.body.code, 'LOCAL_SERVICE_UNAVAILABLE')
})
