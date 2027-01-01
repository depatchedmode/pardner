import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { BOARD_PARTS } from '../lib/board-part.js'
import { startClient } from '../lib/client-service.js'
import { joinApproved } from '../support/enrollment.js'
import { sameComputerRoute } from '../support/client-workspace.js'
import { boardTasks, boardTodos } from '../support/work-oracle.js'

// Before a write, a client checks its own machine's membership in its record store (item 5 of #199): no `/policy`
// call and no cache, so a write never waits on the hub and an enrolled member keeps saving through an outage.

async function participant(root, name) {
  const directory = join(root, name.toLowerCase())
  // An explicit loopback route: the Human invitations here are used by another client on this computer (#162).
  const client = await startClient({ directory, ...await sameComputerRoute(), deviceName: `${name} laptop`, gitDirectory: root })
  const token = client.registry.read().operatorToken
  const request = async (path, body) => {
    const response = await fetch(`${client.url}/pardner/client/v1${path}`, { method: body === undefined ? 'GET' : 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) })
    return { status: response.status, result: await response.json() }
  }
  const call = async (path, body) => {
    const { status, result } = await request(path, body)
    assert.equal(status, 200, `${name} ${path}: ${JSON.stringify(result)}`)
    return result
  }
  await call('/identity', { name, email: `${name.toLowerCase()}@example.test`, operationId: 'identity' })
  return { client, call, request }
}

test('an enrolled member reads, writes, and gets an agent grant without asking the hub', { timeout: 60000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'pardner-local-admission-'))
  const seen = []
  const recorder = createServer((req, res) => { seen.push(`${req.method} ${req.url}`); res.writeHead(503).end() })
  await new Promise(resolve => recorder.listen(0, '127.0.0.1', resolve))
  let alice, bob
  try {
    alice = await participant(root, 'Alice')
    bob = await participant(root, 'Bob')
    const { project } = await alice.call('/projects', { name: 'Offline writes', operationId: 'create' })
    const { invitation } = await alice.call(`/projects/${project.id}/invites`, { purpose: 'human', operationId: 'invite' })
    await joinApproved({ join: body => bob.call('/join', body), approver: alice.call, invitation, operationId: 'join' })
    await alice.client.stop(); alice = null
    // Whatever Bob's client would ask the hub now reaches only this recorder.
    // Record only foreground requests. The separate sync runtime keeps trying its own connection.
    const session = bob.client.hubSession(bob.client.project(project.id))
    session.reset()
    session.route = `http://127.0.0.1:${recorder.address().port}/replica`
    let remote = 0
    const send = bob.client.remote.bind(bob.client)
    bob.client.remote = (...args) => { remote++; return send(...args) }
    const path = `/projects/${project.id}/api/automerge/operations`
    const started = performance.now()
    const saved = await bob.call(path, { type: 'task.create', operationId: 'offline', payload: { title: 'Saved with no hub' } })
    assert.equal(saved.savedLocally, true)
    assert.equal(saved.syncPending, true)
    assert.ok(performance.now() - started < 2000, 'a write does not wait on an unreachable hub')
    const commented = await bob.call(path, { type: 'comment.add', operationId: 'offline-comment', payload: { taskId: saved.result.taskId, text: 'Still local' } })
    assert.equal(commented.savedLocally, true)
    const { doc } = await bob.call(`/projects/${project.id}/api/automerge/doc`)
    assert.deepEqual(doc.heads, commented.heads)
    assert.equal(doc.tasks[saved.result.taskId].title, 'Saved with no hub')
    assert.equal(doc.actors[commented.actorId].displayName, 'Bob')
    const grant = await bob.call(`/projects/${project.id}/agent-grant`, {})
    assert.ok(grant.token)
    assert.equal(remote, 0, 'no board read, write, or grant asked the hub')
    assert.deepEqual(seen, [], 'no /policy or other request left the machine')
  } finally {
    await bob?.client.stop()
    await alice?.client.stop()
    await new Promise(resolve => recorder.close(resolve))
    await rm(root, { recursive: true, force: true })
  }
})

test('board reads and writes are refused locally after machine removal, including after a restart', { timeout: 60000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'pardner-local-removal-'))
  let alice, bob
  try {
    alice = await participant(root, 'Alice')
    bob = await participant(root, 'Bob')
    const { project } = await alice.call('/projects', { name: 'Local removal', operationId: 'create' })
    const { invitation } = await alice.call(`/projects/${project.id}/invites`, { purpose: 'human', operationId: 'invite' })
    await joinApproved({ join: body => bob.call('/join', body), approver: alice.call, invitation, operationId: 'join' })
    await alice.call(`/projects/${project.id}/revoke`, { kind: 'machine', id: bob.client.registry.machineKey.machineId, operationId: 'remove-bob' })
    const path = `/projects/${project.id}/api/automerge/operations`
    const readPath = `/projects/${project.id}/api/automerge/doc`
    const deadline = Date.now() + 15000
    let refused
    for (;;) {
      const { status, result } = await bob.request(readPath)
      if (status === 403) refused = result
      if (refused) break
      assert.ok(Date.now() < deadline, 'the removed machine kept reading')
      await new Promise(resolve => setTimeout(resolve, 100))
    }
    assert.equal(refused.code, 'REVOKED')
    const write = await bob.request(path, { type: 'task.create', operationId: 'after-removal', payload: { title: 'After removal' } })
    assert.equal(write.status, 403)
    assert.equal(write.result.code, 'REVOKED')
    const pickup = await bob.request(path, { type: 'mention.pickup', operationId: 'pickup-after-removal',
      payload: { action: 'start', mentionId: 'mention-' + '0'.repeat(64), sessionRef: 'session-' + 'a'.repeat(32) } })
    assert.equal(pickup.status, 403)
    assert.equal(pickup.result.code, 'REVOKED')
    const workPath = `/projects/${project.id}/api/automerge/work?kind=todos&assignee=anyone`
    const work = await bob.request(workPath)
    assert.equal(work.status, 403)
    assert.equal(work.result.code, 'REVOKED')
    for (const part of Object.keys(BOARD_PARTS)) {
      const read = await bob.request(`${readPath}?part=${part}`)
      assert.deepEqual([read.status, read.result.code, read.result.doc], [403, 'REVOKED', undefined], `${part} was read after removal`)
    }
    await alice.client.stop(); alice = null
    const directory = bob.client.registry.directory
    await bob.client.stop()
    bob = { ...bob, client: await startClient({ directory, port: 0 }) }
    const token = bob.client.registry.read().operatorToken
    const after = await fetch(`${bob.client.url}/pardner/client/v1${path}`, { method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ type: 'task.create', operationId: 'after-restart', payload: { title: 'Still refused' } }) })
    assert.equal(after.status, 403)
    const afterRead = await fetch(`${bob.client.url}/pardner/client/v1${readPath}`, { headers: { Authorization: `Bearer ${token}` } })
    assert.equal(afterRead.status, 403)
    const afterPart = await fetch(`${bob.client.url}/pardner/client/v1${readPath}?part=tasks`, { headers: { Authorization: `Bearer ${token}` } })
    assert.equal(afterPart.status, 403)
    const afterWork = await fetch(`${bob.client.url}/pardner/client/v1${workPath}`, { headers: { Authorization: `Bearer ${token}` } })
    assert.equal(afterWork.status, 403)
  } finally {
    await bob?.client.stop()
    await alice?.client.stop()
    await rm(root, { recursive: true, force: true })
  }
})

test('an enrolled replica reopened while its hub is down lists the work it saved locally through the scoped read', { timeout: 90000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'pardner-local-work-'))
  let alice, bob
  try {
    alice = await participant(root, 'Alice')
    bob = await participant(root, 'Bob')
    const { project } = await alice.call('/projects', { name: 'Offline work', operationId: 'create' })
    const { invitation } = await alice.call(`/projects/${project.id}/invites`, { purpose: 'human', operationId: 'invite' })
    await joinApproved({ join: body => bob.call('/join', body), approver: alice.call, invitation, operationId: 'join' })
    await alice.client.stop(); alice = null
    const path = `/projects/${project.id}/api/automerge`
    const first = await bob.call(`${path}/operations`, { type: 'task.create', operationId: 'offline-first', payload: { title: 'Saved with no hub' } })
    const actor = first.actorId
    const mine = await bob.call(`${path}/operations`, { type: 'task.create', operationId: 'offline-mine', payload: { title: 'Mine, saved locally', assignee: actor } })
    const todo = await bob.call(`${path}/operations`, { type: 'todo.add', operationId: 'offline-todo', payload: { taskId: first.result.taskId, to: actor, text: 'Finish offline' } })
    assert.equal(todo.syncPending, true)

    // Reopen Bob's client from its directory while the hub stays down, then read through the CLI as Bob's agent.
    const directory = bob.client.registry.directory
    await bob.client.stop(); bob = null
    bob = { client: await startClient({ directory, port: 0 }) }
    const operator = bob.client.registry.read().operatorToken
    const grantResponse = await fetch(`${bob.client.url}/pardner/client/v1/projects/${project.id}/agent-grant`, { method: 'POST',
      headers: { Authorization: `Bearer ${operator}`, 'Content-Type': 'application/json' }, body: '{}' })
    assert.equal(grantResponse.status, 200)
    const grant = await grantResponse.json()
    const tokenFile = join(root, 'agent-grant.json')
    const apiBase = `${bob.client.url}/pardner/client/v1/projects/${project.id}/api`
    await writeFile(tokenFile, JSON.stringify({ ...grant, apiBase }), { mode: 0o600 })
    const pardner = async args => {
      const { stdout } = await promisify(execFile)(process.execPath, ['bin/pardner.js', ...args, '--token-file', tokenFile])
      const value = JSON.parse(stdout); assert.equal(value.success, true); return value
    }
    const tasks = await pardner(['tasks', '--assignee', actor])
    const todos = await pardner(['todos', '--assignee', actor])
    assert.deepEqual(tasks.tasks.map(task => task.id), [mine.result.taskId])
    assert.deepEqual(todos.todos.map(entry => [entry.id, entry.title]), [[todo.result.commentId, 'Saved with no hub']])
    assert.equal(tasks.status.savedLocally, true)
    assert.equal(tasks.status.syncPending, true, 'saved locally, not acknowledged by the hub')
    const board = await fetch(`${apiBase}/automerge/doc`, { headers: { Authorization: `Bearer ${grant.token}` } })
    const { doc } = await board.json()
    assert.deepEqual(tasks.tasks, boardTasks(doc, { assignee: actor }))
    assert.deepEqual(todos.todos, boardTodos(doc, actor))
  } finally {
    await bob?.client.stop()
    await alice?.client.stop()
    await rm(root, { recursive: true, force: true })
  }
})
