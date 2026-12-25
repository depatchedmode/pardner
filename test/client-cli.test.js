import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer, request as httpRequest } from 'node:http'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { BOARD_PARTS } from '../lib/board-part.js'
import { activityItems } from '../lib/cli.js'
import { startClient } from '../lib/client-service.js'
import { ClientPresence } from '../lib/client-presence.js'
import { verifyHubNote } from '../lib/hub-note.js'
import { invitationData } from '../lib/client-invites.js'
import { actorReference } from '../lib/client-proxy.js'
import { REGISTRY_VERSION } from '../lib/client-registry.js'
import { SCHEMA_VERSION } from '../lib/workspace-schema.js'
import { acquireStorageLease } from '../lib/storage-lease.js'
import { joinApproved } from '../support/enrollment.js'
import { eventually, sameComputerRoute } from '../support/client-workspace.js'
import { blockedNetwork } from '../support/blocked-network.js'
import { unsignedWrite } from '../support/unsigned-peer.js'
import { boardTasks, boardTodos } from '../support/work-oracle.js'

// up and stop must never inspect the developer's login items.
const testHome = await mkdtemp(join(tmpdir(), 'pardner-cli-home-'))
test.after(() => rm(testHome, { recursive: true, force: true }))
const execute = promisify(execFile)
const pardner = async (args, env = {}) => {
  const { stdout, stderr } = await execute(process.execPath, ['bin/pardner.js', ...args], { cwd: process.cwd(), env: { ...process.env, HOME: testHome, ...env } })
  // Node's node:sqlite ExperimentalWarning is not Pardner output.
  assert.ok(!stderr.includes('ExperimentalWarning'), stderr)
  const value = JSON.parse(stdout); assert.equal(value.success, true); return value
}
const pardnerFailure = async (args, env = {}) => {
  const error = await execute(process.execPath, ['bin/pardner.js', ...args], { cwd: process.cwd(), env: { ...process.env, HOME: testHome, ...env } }).then(() => null, error => error)
  assert.ok(error, `Expected pardner ${args.join(' ')} to fail`)
  return JSON.parse(error.stdout).error
}
const connectionOf = async directory => JSON.parse(await readFile(join(directory, 'client-connection.json'), 'utf8'))
const alive = pid => { try { process.kill(pid, 0); return true } catch { return false } }
// Spawned client services are detached, so every test stops them even when an assertion fails.
async function stopSpawned(directory, env = {}) {
  try { await pardner(['client', 'stop', '--data', directory], env) } catch {
    try { const { pid } = await connectionOf(directory); if (pid !== process.pid) process.kill(pid, 'SIGTERM') } catch { /* nothing was started */ }
  }
}
test('CLI performs real identity/create/agent save and writes private launch/invite material only to files', { timeout: 30000 }, async () => {
  const directory = await mkdtemp(join(tmpdir(), 'pardner-cli-client-'))
  let client
  try {
    client = await startClient({ directory, port: 0, setupAgent: { model: 'reported-codex-model', managedBy: 'T3' } })
    const run = async args => {
      const { stdout, stderr } = await execute(process.execPath, ['bin/pardner.js', 'client', ...args, '--data', directory], { cwd: process.cwd(), env: { ...process.env, HOME: testHome } })
      const value = JSON.parse(stdout); assert.equal(value.success, true); return { value, stdout, stderr }
    }
    const refused = async args => {
      const error = await execute(process.execPath, ['bin/pardner.js', 'client', ...args, '--data', directory], { cwd: process.cwd(), env: { ...process.env, HOME: testHome } }).then(() => null, error => error)
      assert.ok(error, `Expected client ${args.join(' ')} to fail`)
      return JSON.parse(error.stdout).error
    }
    await run(['identity', '--name', 'Alice', '--email', 'alice@example.test', '--operation-id', 'identity'])
    const { value: { project } } = await run(['create', '--name', 'CLI board', '--operation-id', 'create'])
    const request = { type: 'task.create', operationId: 'task', payload: { title: 'Agent-authored CLI task' } }
    const { value: saved } = await run(['operation', '--project', project.id, '--request', JSON.stringify(request)])
    assert.equal(saved.savedLocally, true); assert.notEqual(saved.actorId, project.actorId)
    const { value: replay } = await run(['operation', '--project', project.id, '--request', JSON.stringify(request)])
    assert.equal(replay.replayed, true)
    assert.deepEqual(await refused(['operation', '--project', project.id, '--request', '{not json']),
      { code: 'INVALID_ARGUMENT', message: '--request must be valid JSON', details: null })
    assert.deepEqual(await refused(['operation', '--project', project.id]),
      { code: 'INVALID_ARGUMENT', message: 'Supply --request with the operation JSON', details: null })
    const grantFile = join(directory, 'agent.json')
    const grantOutput = await run(['agent-grant', '--project', project.id, '--output-file', grantFile])
    const grant = JSON.parse(await readFile(grantFile, 'utf8'))
    assert.equal(grant.harnessId, 'openai-codex')
    assert.equal(grant.model, 'reported-codex-model')
    assert.equal(grant.managedBy, 'T3')
    assert.ok(!grantOutput.stdout.includes(grant.token))
    assert.equal((await stat(grantFile)).mode & 0o777, 0o600)
    // A name given at grant time selects the agent it names, or is refused; it is never ignored.
    assert.equal((await run(['agent-grant', '--project', project.id, '--name', 'Alice’s Codex', '--output-file', grantFile])).value.actorId, grant.actorId)
    const misnamed = await refused(['agent-grant', '--project', project.id, '--name', 'Overnight Codex', '--output-file', grantFile])
    assert.equal(misnamed.code, 'AGENT_NAME_CONFLICT')
    // Passing both --harness and --name enrolls a missing agent in one command and is idempotent on re-run.
    const claudeGrantFile = join(directory, 'claude-grant.json')
    const enrolled = (await run(['agent-grant', '--project', project.id, '--harness', 'anthropic-claude-code', '--name', 'Lead', '--output-file', claudeGrantFile])).value
    assert.notEqual(enrolled.actorId, grant.actorId)
    assert.equal((await run(['agent-grant', '--project', project.id, '--harness', 'anthropic-claude-code', '--name', 'Lead', '--output-file', claudeGrantFile])).value.actorId, enrolled.actorId)
    assert.equal((await refused(['agent-grant', '--project', project.id, '--harness', 'anthropic-claude-code', '--name', 'Wrong', '--output-file', claudeGrantFile])).code, 'AGENT_NAME_CONFLICT')
    const byClaude = await pardner(['task', 'create', '--title', 'Created via one-command grant', '--token-file', claudeGrantFile])
    assert.equal(byClaude.actorId, enrolled.actorId)
    assert.match(misnamed.message, /^Alice already has a Codex agent in this project named “Alice’s Codex”\./)
    assert.deepEqual(misnamed.details, { actorId: grant.actorId, name: 'Alice’s Codex' })
    const output = join(directory, 'invite.txt')
    // Without --public-url a Human or My device invitation would carry this client's loopback address.
    for (const purpose of ['human', 'device']) {
      const loopbackOnly = await refused(['invite', '--project', project.id, '--purpose', purpose, '--operation-id', `invite-${purpose}`, '--output-file', output])
      assert.equal(loopbackOnly.code, 'PUBLIC_URL_REQUIRED')
      assert.match(loopbackOnly.message, new RegExp(`would point to ${client.url.replaceAll('.', '\\.')}, which only this computer can reach`))
      assert.match(loopbackOnly.message, /Restart this client with `pardner client serve --public-url <https origin>`/)
      await assert.rejects(stat(output), { code: 'ENOENT' })
    }
    // An agent invitation is for an agent on this computer, so the loopback route is fine.
    const { stdout } = await run(['invite', '--project', project.id, '--purpose', 'agent', '--operation-id', 'invite', '--output-file', output])
    const invitation = await readFile(output, 'utf8')
    assert.equal(invitationData(invitation).projectId, project.id)
    assert.ok(!stdout.includes(invitation)); assert.equal((await stat(output)).mode & 0o777, 0o600)
    const launch = join(directory, 'launch.txt')
    const opened = await run(['up', '--output-file', launch])
    assert.ok((await readFile(launch, 'utf8')).includes('#grant=')); assert.ok(!opened.stdout.includes('#grant='))
    assert.equal(opened.value.outputFile, launch); assert.equal(opened.value.expiresInSeconds, 60)
    assert.ok(!opened.stderr.includes('ExperimentalWarning'), opened.stderr)
    const status = await run(['status'])
    assert.ok(!status.stdout.includes(client.registry.read().operatorToken))
    assert.ok(!status.stdout.includes(client.project(project.id).internalToken))
    // The machine ID is reported with the device; no key material is.
    const machineId = client.registry.machineKey.machineId
    assert.equal(status.value.device.machineId, machineId)
    assert.ok(!status.stdout.includes(client.registry.machineKey.publicKey) && !status.stdout.includes('PRIVATE KEY'))
    const { value: shown } = await run(['show', '--project', project.id])
    assert.equal(shown.membership.projectId, project.id)
    assert.deepEqual(shown.membership.machines.map(machine => machine.id), [machineId])
    assert.equal(shown.membership.people[0].role, 'owner')
    assert.deepEqual(shown.membership.notStored, [])
    assert.match((await run(['create', '--name', 'Second', '--operation-id', 'second'])).value.suggestion, /Pair a second machine/)
  } finally { await client?.stop(); await rm(directory, { recursive: true, force: true }) }
})

test('list commands distinguish invalid filters from empty results through the desktop client', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'pardner-list-filters-'))
  let client
  try {
    client = await startClient({ directory, port: 0 })
    const setup = (...args) => pardner(['client', ...args, '--data', directory])
    await setup('identity', '--name', 'Alice', '--email', 'alice@example.test')
    const { project } = await setup('create', '--name', 'List filters')
    const grantFile = join(directory, 'agent.json')
    await setup('agent-grant', '--project', project.id, '--output-file', grantFile)
    const args = (...command) => [...command, '--token-file', grantFile]
    const { result: { veinId, goalId } } = await pardner(args('vein', 'create', '--title', 'Edge caching', '--goal', 'Low latency'))

    assert.equal((await pardnerFailure(args('tasks', '--assignee', ''))).code, 'INVALID_ARGUMENT')
    assert.equal((await pardnerFailure(args('tasks', '--assignee', 'missing-actor'))).code, 'UNKNOWN_ACTOR')
    for (const [command, typo, statuses] of [
      ['tasks', 'upnext', ['completed', 'dead-end', 'abandoned', 'none']],
      ['veins', 'ready', ['completed', 'dead-end', 'abandoned', 'none']],
      ['goals', 'done', ['completed', 'dead-end', 'abandoned', 'none']],
    ]) {
      const error = await pardnerFailure(args(command, '--outcome', typo))
      assert.equal(error.code, 'INVALID_ARGUMENT')
      for (const status of statuses) assert.ok(error.message.includes(status), error.message)
      assert.deepEqual((await pardner(args(command, '--outcome', 'abandoned')))[command], [])
    }
    for (const [command, flag, title] of [['tasks', 'vein', 'Edge caching'], ['veins', 'goal', 'Low latency']]) {
      for (const reference of [title, `${flag}-${'0'.repeat(24)}`, 'constructor']) {
        const error = await pardnerFailure(args(command, '--' + flag, reference, '--outcome', 'abandoned'))
        assert.equal(error.code, 'NOT_FOUND')
        assert.ok(error.message.includes(reference))
        assert.ok(error.message.includes(flag + ' ID'))
      }
    }
    assert.deepEqual((await pardner(args('tasks', '--vein', veinId))).tasks, [])
    assert.deepEqual((await pardner(args('veins', '--goal', goalId, '--outcome', 'abandoned'))).veins, [])
    assert.deepEqual((await pardner(args('veins', '--goal', goalId, '--state', 'open'))).veins.map(vein => vein.id), [veinId])
  } finally {
    await client?.stop()
    await rm(directory, { recursive: true, force: true })
  }
})

test('an agent Actor runs coordination commands through the client proxy with --token-file', { timeout: 60000 }, async () => {
  const directory = await mkdtemp(join(tmpdir(), 'pardner-token-file-'))
  let client
  try {
    client = await startClient({ directory, port: 0 })
    const operator = client.registry.read().operatorToken
    const api = async (path, body) => {
      const response = await fetch(`${client.url}/pardner/client/v1${path}`, { method: body === undefined ? 'GET' : 'POST',
        headers: { Authorization: `Bearer ${operator}`, 'Content-Type': 'application/json' }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) })
      assert.equal(response.status, 200); return response.json()
    }
    await api('/identity', { name: 'Alice', email: 'alice@example.test', operationId: 'identity' })
    const { project } = await api('/projects', { name: 'Token file board', operationId: 'create' })
    const grantFile = join(directory, 'agent.json')
    await pardner(['client', 'agent-grant', '--data', directory, '--project', project.id, '--output-file', grantFile])
    const grant = JSON.parse(await readFile(grantFile, 'utf8'))
    assert.equal(grant.apiBase, `${client.url}/pardner/client/v1/projects/${project.id}/api`)
    const created = await pardner(['task', 'create', '--title', 'Agent task through the proxy', '--token-file', grantFile])
    assert.equal(created.actorId, grant.actorId)
    assert.notEqual(created.actorId, project.actorId)
    const taskId = created.result.taskId
    const shown = await pardner(['show', taskId, '--token-file', grantFile])
    assert.equal(shown.history[0].actorId, grant.actorId)
    // A person mentions the agent; the agent's inbox is its own without naming --actor.
    const { actors } = await api(`/projects/${project.id}`)
    const handle = actors.find(actor => actor.id === grant.actorId).handle
    const mention = await api(`/projects/${project.id}/api/automerge/operations`, { type: 'comment.add', operationId: 'mention', payload: { taskId, text: `@${handle} please review` } })
    const env = { PARDNER_ACTOR: grant.actorId }
    const reply = await pardner(['comment', taskId, 'Reviewing now', '--token-file', grantFile], env)
    assert.equal(reply.actorId, grant.actorId)
    for (const [command, scope] of [['activity', []], ['timeline', ['--task', taskId]]]) {
      const args = [command, ...scope, '--token-file', grantFile]
      const all = (await pardner(args, { PARDNER_ACTOR: undefined })).activity
      assert.ok(all.some(entry => entry.operationId === mention.operationId && entry.actorId === project.actorId))
      assert.ok(all.some(entry => entry.operationId === reply.operationId && entry.actorId === grant.actorId))
      const ids = entries => entries.map(entry => entry.entry)
      assert.deepEqual(ids((await pardner(args, env)).activity), ids(all))
      for (const flag of ['--actor', '--agent']) {
        const filtered = (await pardner([...args, flag, project.actorId], env)).activity
        assert.deepEqual(ids(filtered), ids(all.filter(entry => entry.actorId === project.actorId)))
      }
    }
    const mentionId = mention.result.mentionIds[0]
    const pickups = (...args) => pardner(['mentions', ...args, '--token-file', grantFile])
    const { sessionRef } = await pickups('session')
    const second = (await pickups('session')).sessionRef
    assert.notEqual(sessionRef, second)
    const args = ['pick-up', mentionId, '--session-ref', sessionRef, '--operation-id', 'scout-pickup']
    const { result: { pickupId } } = await pickups(...args)
    assert.equal((await pickups(...args)).replayed, true)
    await pickups('pick-up', mentionId, '--session-ref', second)
    await pickups('note', mentionId, '--pickup', pickupId, '--session-ref', second, '--message', 'I will check the network')
    await pickups('step-back', mentionId, '--pickup', pickupId, '--session-ref', sessionRef)
    const history = (await pickups('pickups', mentionId, '--task', taskId)).pickups
    assert.deepEqual(history.map(row => row.payload.action).sort(), ['note', 'start', 'start', 'step-back'])
    assert.equal(new Set(history.map(row => row.signers[0].machineId)).size, 1)
    assert.ok(history.every(row => row.actorId === grant.actorId && row.signers[0].state === 'signed' && !row.review))
    assert.deepEqual(new Set(history.map(row => row.payload.sessionRef)), new Set([sessionRef, second]))
    const pending = await pardner(['mentions', 'pending', '--token-file', grantFile])
    assert.equal(pending.mentions.length, 1)
    const claim = await pardner(['mentions', 'claim-next', '--request-id', 'claim', '--token-file', grantFile])
    assert.equal(claim.claimed, true)
    assert.equal((await pardner(['mentions', 'ack', claim.mention.id, '--claim-token', claim.claimToken, '--token-file', grantFile])).acknowledged, true)
    // The agent's tasks, open work, and to-dos come from the scoped read through the proxy.
    const { result: { veinId: workVeinId, goalId: workGoalId } } = await api(`/projects/${project.id}/api/automerge/operations`,
      { type: 'vein.create', operationId: 'work-vein', payload: { title: 'Work vein', goal: { title: 'Work goal' } } })
    const beforeOpen = await pardner(['open-work', '--goal', workGoalId, '--token-file', grantFile])
    const { result: { taskId: openTaskId } } = await api(`/projects/${project.id}/api/automerge/operations`,
      { type: 'task.create', operationId: 'open-task', payload: { title: 'Unassigned goal task', veinIds: [workVeinId] } })
    await pardner(['task', 'create', '--title', 'Assigned to the agent', '--assignee', handle, '--token-file', grantFile])
    const { result: agentTodo } = await api(`/projects/${project.id}/api/automerge/operations`, { type: 'todo.add', operationId: 'agent-todo', payload: { taskId, to: grant.actorId, text: 'Check the build' } })
    const agentRead = path => fetch(`${grant.apiBase}${path}`, { headers: { Authorization: `Bearer ${grant.token}` } })
    const { doc } = await (await agentRead('/automerge/doc')).json()
    const openWork = await pardner(['open-work', '--goal', workGoalId, '--token-file', grantFile], { PARDNER_ACTOR: undefined })
    assert.deepEqual(openWork.tasks, [{ id: openTaskId, title: 'Unassigned goal task', veinIds: [workVeinId], state: 'open' }])
    assert.equal(openWork.page.complete, true)
    const wake = await pardner(['wait', '--goal', workGoalId, '--after', beforeOpen.boardVersion, '--timeout', '2', '--token-file', grantFile])
    assert.deepEqual(wake.events.filter(event => event.type === 'open-work'), [{ type: 'open-work', task: openWork.tasks[0] }])
    const questions = wake.events.filter(event => event.type === 'mention').map(event => event.mention)
    assert.deepEqual(questions.map(mention => mention.id), agentTodo.mentionIds)
    assert.equal(questions[0].toActorId, grant.actorId)
    assert.equal(questions[0].taskId, taskId)
    assert.equal(wake.boardVersion, openWork.boardVersion)
    const tasks = await pardner(['tasks', '--assignee', handle, '--token-file', grantFile])
    assert.deepEqual(tasks.tasks.map(task => task.title), ['Assigned to the agent'])
    assert.deepEqual(tasks.tasks, boardTasks(doc, { assignee: grant.actorId }))
    const todos = await pardner(['todos', '--limit', '1', '--token-file', grantFile], { PARDNER_ACTOR: undefined })
    assert.deepEqual(todos.todos.map(todo => todo.content), ['Check the build'], 'todos defaults to the credential’s Actor')
    assert.deepEqual(todos.todos, boardTodos(doc, grant.actorId))
    assert.equal(todos.page.complete, true)
    const unsupported = await agentRead(`/automerge/work?kind=tasks&assignee=${grant.actorId}&view=board`)
    assert.equal(unsupported.status, 403)
    assert.equal((await unsupported.json()).code, 'FORBIDDEN')
    // One part of the board through the proxy holds what the whole board does, with this computer's names for its
    // Actors and machines.
    const { doc: whole } = await (await agentRead('/automerge/doc')).json()
    for (const [part, maps] of Object.entries(BOARD_PARTS)) {
      const { doc: read } = await (await agentRead(`/automerge/doc?part=${part}`)).json()
      for (const map of maps) assert.deepEqual(read[map], whole[map], `${part}: ${map}`)
      assert.deepEqual(read.heads, whole.heads)
      if (part === 'activity') {
        assert.deepEqual(activityItems(read), activityItems(whole))
        assert.deepEqual(read.attribution.machines, whole.attribution.machines)
        assert.ok(Object.values(read.attribution.machines).every(machine => machine.name && machine.shortId))
      }
    }
    for (const query of ['part=tasks&view=board', 'part=tasks&actor=anyone', 'limit=1']) {
      const refused = await agentRead(`/automerge/doc?${query}`)
      assert.deepEqual([refused.status, (await refused.json()).code], [403, 'FORBIDDEN'], query)
    }
    // --actor takes an ID or a handle here, never a display name.
    const own = await pardner(['activity', '--actor', handle, '--limit', '100', '--token-file', grantFile])
    assert.deepEqual(own.activity, JSON.parse(JSON.stringify(activityItems(whole, entry => entry.actorId === grant.actorId))))
    // Access that ends while a part is being read refuses what was read, as for the whole board.
    const runtime = await client.runtime(client.project(project.id)), request = runtime.request
    const binding = client.binding
    runtime.request = async (...args) => {
      const read = await request.apply(runtime, args)
      client.binding = () => { throw Object.assign(new Error('Access ended'), { code: 'ACTOR_REVOKED' }) }
      return read
    }
    const ended = await agentRead('/automerge/doc?part=tasks')
    client.binding = binding; runtime.request = request
    assert.equal((await ended.json()).code, 'ACTOR_REVOKED')
    // A file holding only the token works with an explicit --server; the Actor comes from the client session.
    const rawFile = join(directory, 'agent-token')
    await writeFile(rawFile, `${grant.token}\n`, { mode: 0o600 })
    const comment = await pardner(['comment', taskId, 'Done', '--server', grant.apiBase, '--token-file', rawFile])
    assert.equal(comment.actorId, grant.actorId)
    const mismatch = await pardnerFailure(['comment', taskId, 'Pretend', '--actor', project.actorId, '--token-file', grantFile])
    assert.equal(mismatch.code, 'ACTOR_MISMATCH')
    const both = await pardnerFailure(['tasks', '--token', grant.token, '--token-file', grantFile])
    assert.equal(both.code, 'INVALID_ARGUMENT')
  } finally { await client?.stop(); await rm(directory, { recursive: true, force: true }) }
})

test('an agent reports presence with its agent-grant credential file, and an unrenewed session lapses to offline', { timeout: 60000 }, async t => {
  const directory = await mkdtemp(join(tmpdir(), 'pardner-agent-presence-'))
  let client
  try {
    client = await startClient({ directory, port: 0 })
    let time = 0
    client.presence = new ClientPresence({ now: () => time })
    const operator = client.registry.read().operatorToken
    const api = async (path, body) => {
      const response = await fetch(`${client.url}/pardner/client/v1${path}`, { method: body === undefined ? 'GET' : 'POST',
        headers: { Authorization: `Bearer ${operator}`, 'Content-Type': 'application/json' }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) })
      assert.equal(response.status, 200); return response.json()
    }
    await api('/identity', { name: 'Alice', email: 'alice@example.test', operationId: 'identity' })
    const { project } = await api('/projects', { name: 'Presence board', operationId: 'create' })
    const grantFile = join(directory, 'agent.json')
    await pardner(['client', 'agent-grant', '--data', directory, '--project', project.id, '--output-file', grantFile])
    const grant = JSON.parse(await readFile(grantFile, 'utf8'))
    const agentOf = async () => (await api(`/projects/${project.id}/presence`)).actors.find(actor => actor.actorId === grant.actorId)

    // The obvious guess from the file, a sessions route under apiBase, is not the presence route and starts nothing.
    const guess = await fetch(`${grant.apiBase}/sessions`, { method: 'POST',
      headers: { Authorization: `Bearer ${grant.token}`, 'Content-Type': 'application/json' }, body: '{}' })
    t.diagnostic(`POST {apiBase}/sessions answered ${guess.status} ${(await guess.json()).code}`)
    assert.ok(guess.status >= 400)
    assert.equal(await agentOf(), undefined)

    const { result: { taskId } } = await pardner(['task', 'create', '--title', 'Presence focus', '--token-file', grantFile])
    const started = await pardner(['presence', 'start', '--model', 'claude-opus-5-5', '--managed-by', 'T3', '--token-file', grantFile])
    assert.equal(started.ttlMs, 45000)
    const { sessionId } = started
    assert.equal((await agentOf()).state, 'idle')
    assert.deepEqual((await agentOf()).sessions.map(s => [s.kind, s.model, s.managedBy]), [['agent', 'claude-opus-5-5', 'T3']])

    const report = (seq, state, ...extra) => pardner(['presence', 'report', sessionId, '--seq', String(seq), '--state', state, ...extra, '--token-file', grantFile])
    assert.equal((await report(1, 'active', '--task', taskId)).state, 'active')
    assert.equal((await agentOf()).state, 'active')
    assert.deepEqual((await agentOf()).focusTaskIds, [taskId])

    // Connected without current activity is idle, a successful report, and stays visible while it is renewed.
    time += 1000
    const idle = await report(2, 'idle')
    assert.equal(idle.state, 'idle')
    time += 44999
    assert.equal((await agentOf()).state, 'idle')

    // An unrenewed report lapses: the agent is offline and the old session cannot be renewed.
    time += 1
    assert.equal(await agentOf(), undefined)
    const lapsed = await pardnerFailure(['presence', 'report', sessionId, '--seq', '3', '--state', 'active', '--token-file', grantFile])
    assert.equal(lapsed.code, 'SESSION_EXPIRED')
    assert.equal(await agentOf(), undefined)

    // A file holding only the token works with an explicit --server, as for coordination commands.
    const rawFile = join(directory, 'agent-token')
    await writeFile(rawFile, `${grant.token}\n`, { mode: 0o600 })
    const fresh = await pardner(['presence', 'start', '--server', grant.apiBase, '--token-file', rawFile])
    assert.notEqual(fresh.sessionId, sessionId)
    assert.equal((await agentOf()).state, 'idle')
    assert.equal((await pardner(['presence', 'end', fresh.sessionId, '--token-file', grantFile])).ended, true)
    assert.equal(await agentOf(), undefined)

    // The grant token is a bearer secret: presence output never carries it, whether the command succeeds or is refused.
    const raw = args => execute(process.execPath, ['bin/pardner.js', 'presence', ...args, '--token-file', grantFile], { cwd: process.cwd() })
      .catch(error => ({ stdout: error.stdout, stderr: error.stderr, refused: true }))
    const opened = await raw(['start', '--model', 'claude-opus-5-5'])
    const outputs = [opened, await raw(['report', JSON.parse(opened.stdout).sessionId, '--seq', '1', '--state', 'active', '--task', taskId]),
      await raw(['end', JSON.parse(opened.stdout).sessionId]), await raw(['report', 'session-unknown', '--seq', '1', '--state', 'idle'])]
    assert.deepEqual(outputs.map(output => output.refused ?? false), [false, false, false, true])
    assert.equal(JSON.parse(outputs[3].stdout).success, false)
    for (const { stdout, stderr } of outputs) assert.ok(!`${stdout}${stderr}`.includes(grant.token), 'presence output carries the grant token')
  } finally { await client?.stop(); await rm(directory, { recursive: true, force: true }) }
})

test('CLI flags take the names the client shows for Actors and projects, refuse a shared name, and never change who acts', { timeout: 90000 }, async () => {
  const directory = await mkdtemp(join(tmpdir(), 'pardner-cli-names-'))
  let client
  try {
    // The setup agent is named like its person, so "Alice" names two Actors.
    client = await startClient({ directory, ...(await sameComputerRoute()), setupAgent: { name: 'Alice' } })
    const setup = (...args) => pardner(['client', ...args, '--data', directory])
    const refused = (...args) => pardnerFailure(['client', ...args, '--data', directory])
    await setup('identity', '--name', 'Alice', '--email', 'alice@example.test')
    const { project } = await setup('create', '--name', 'Harbor billing')
    const human = (await setup('show', '--project', project.id)).actors.find(entry => entry.kind === 'human')
    // Two more agents of Alice on this computer: "Gamma", and one named with Alice's own handle.
    const joined = {}
    for (const [harness, name] of [['anthropic-claude-code', 'Gamma'], ['cursor', human.handle]]) {
      const invitationFile = join(directory, `${harness}.txt`)
      await setup('invite', '--project', project.id, '--purpose', 'agent', '--output-file', invitationFile)
      joined[harness] = await setup('join', '--invitation-file', invitationFile, '--operation-id', `join-${harness}`, '--harness', harness, '--name', name)
    }
    const grantFile = join(directory, 'agent.json')
    await setup('agent-grant', '--project', project.id, '--output-file', grantFile)
    const grant = JSON.parse(await readFile(grantFile, 'utf8'))
    const { actors } = await setup('show', '--project', project.id)
    const actor = name => actors.find(entry => entry.displayName === name)
    const [codex, gamma, lookalike] = [actors.find(entry => entry.kind === 'agent' && entry.displayName === 'Alice'), actor('Gamma'), actor(human.handle)]
    assert.equal(codex.id, grant.actorId)

    // client list and client join name the agent Actors this person enrolled here, not only the person's own Actor.
    const named = ({ id, handle, displayName }) => ({ id, handle, displayName })
    const listed = (await setup('list')).projects.find(entry => entry.id === project.id)
    assert.equal(listed.actorId, human.id)
    assert.deepEqual(listed.agents.map(named).sort((a, b) => a.id.localeCompare(b.id)), [codex, gamma, lookalike].map(named).sort((a, b) => a.id.localeCompare(b.id)))
    assert.deepEqual(joined.cursor.project.agents.map(agent => agent.id).sort(), [codex.id, gamma.id, lookalike.id].sort())

    // --assignee, --to and handoff --to take a name the client shows, ignoring case; the agent still authors each write.
    const agent = (...args) => pardner([...args, '--token-file', grantFile])
    const agentFailure = (...args) => pardnerFailure([...args, '--token-file', grantFile])
    const created = await agent('task', 'create', '--title', 'Assigned by name', '--assignee', 'gAMMA')
    assert.equal(created.actorId, grant.actorId)
    const taskId = created.result.taskId
    assert.equal((await agent('show', taskId)).task.assignee, gamma.id)
    assert.deepEqual((await agent('tasks', '--assignee', 'Gamma')).tasks.map(task => task.title), ['Assigned by name'])
    const todo = await agent('todo', 'add', taskId, '--to', 'gamma', '--message', 'Check the totals')
    assert.equal(todo.actorId, grant.actorId)
    assert.deepEqual((await agent('todos', '--assignee', 'Gamma')).todos.map(entry => entry.content), ['Check the totals'])
    // An exact handle or ID wins over an Actor whose name is that text.
    const assigned = async () => JSON.stringify({ assignee: (await agent('show', taskId)).revisions.assignee })
    const handoff = await agent('handoff', taskId, '--to', human.handle, '--message', 'Over to you', '--revisions', await assigned())
    assert.equal(handoff.actorId, grant.actorId)
    assert.equal((await agent('show', taskId)).task.assignee, human.id)
    assert.deepEqual((await agent('tasks', '--assignee', human.handle)).tasks.map(task => task.title), ['Assigned by name'])
    assert.equal((await agent('task', 'create', '--title', 'By ID', '--assignee', human.id)).actorId, grant.actorId)

    // A name two Actors share is refused with both, for every flag; nothing is written.
    const candidates = [human, codex].map(({ id, handle, displayName, kind }) => ({ id, handle, displayName, kind })).sort((a, b) => a.id.localeCompare(b.id))
    const written = async () => [(await agent('tasks')).tasks.length, (await agent('comments', taskId)).comments.length]
    const before = await written()
    for (const args of [['task', 'create', '--title', 'Whose?', '--assignee', 'alice'], ['tasks', '--assignee', 'Alice'],
      ['todo', 'add', taskId, '--to', 'ALICE', '--message', 'Whose?'], ['handoff', taskId, '--to', 'Alice', '--message', 'Whose?', '--revisions', await assigned()]]) {
      const error = await agentFailure(...args)
      assert.equal(error.code, 'AMBIGUOUS_ACTOR', args.join(' '))
      assert.deepEqual(error.details.candidates.sort((a, b) => a.id.localeCompare(b.id)), candidates)
    }
    assert.deepEqual(await written(), before)
    assert.equal((await agent('show', taskId)).task.assignee, human.id)
    const unknown = await agentFailure('task', 'create', '--title', 'Nobody', '--assignee', 'Nobody')
    assert.equal(unknown.code, 'UNKNOWN_ACTOR')
    assert.match(unknown.message, /pardner actors list/)

    // A name never selects who acts: naming another Actor where the author goes is refused as before, unique or not.
    for (const author of ['Gamma', 'Alice', gamma.id]) {
      assert.equal((await agentFailure('comment', taskId, `As ${author}`, '--actor', author)).code, 'ACTOR_MISMATCH')
    }
    assert.ok(!(await agent('comments', taskId)).comments.some(comment => comment.content?.startsWith('As ')))

    // --project takes a project's name, ignoring case; an ID wins over a project named with that ID; a shared name is refused.
    const docs = (await setup('create', '--name', 'Docs')).project
    assert.equal((await setup('show', '--project', 'docs')).project.id, docs.id)
    const docsGrant = await setup('agent-grant', '--project', 'DOCS', '--output-file', join(directory, 'docs.json'))
    assert.equal(docsGrant.projectId, docs.id)
    await setup('create', '--name', project.id)
    assert.equal((await setup('show', '--project', project.id)).project.name, 'Harbor billing')
    const twin = (await setup('create', '--name', 'HARBOR BILLING')).project
    const ambiguous = await refused('show', '--project', 'harbor billing')
    assert.equal(ambiguous.code, 'AMBIGUOUS_PROJECT')
    assert.deepEqual(ambiguous.details.candidates.map(entry => entry.id).sort(), [project.id, twin.id].sort())
    assert.equal((await refused('agent-grant', '--project', 'Harbor billing', '--output-file', join(directory, 'none.json'))).code, 'AMBIGUOUS_PROJECT')
    await assert.rejects(stat(join(directory, 'none.json')), { code: 'ENOENT' })
    const missing = await refused('show', '--project', 'Nowhere')
    assert.equal(missing.code, 'NOT_FOUND')
    assert.match(missing.message, /pardner client list/)
  } finally { await client?.stop(); await rm(directory, { recursive: true, force: true }) }
})

test('explicit public gateway produces HTTPS invitations while browser origin stays local', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'pardner-gateway-'))
  let client
  try {
    client = await startClient({ directory, port: 0, publicUrl: 'https://pardner.example.test' })
    const api = async (path, body) => {
      const response = await fetch(`${client.url}/pardner/client/v1${path}`, { method: 'POST', headers: { Authorization: `Bearer ${client.registry.read().operatorToken}`, 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
      assert.equal(response.status, 200); return response.json()
    }
    await api('/identity', { name: 'Alice', email: 'alice@example.test', operationId: 'identity' })
    const { project } = await api('/projects', { name: 'Public gateway', operationId: 'create' })
    const { invitation } = await api(`/projects/${project.id}/invites`, { purpose: 'human', operationId: 'invite' })
    assert.equal(invitationData(invitation).endpoint, 'https://pardner.example.test/pardner/client/v1/enroll')
    assert.match(client.url, /^http:\/\/127.0.0.1:/)
    const config = await fetch(`${client.url}/pardner/config`)
    assert.equal(config.headers.get('content-security-policy'), "frame-ancestors 'none'")
    const wrongHost = await new Promise((resolve, reject) => {
      const request = httpRequest(`${client.url}/pardner/config`, { headers: { Host: 'attacker.example' } }, response => { response.resume(); resolve(response.statusCode) })
      request.on('error', reject); request.end()
    })
    assert.equal(wrongHost, 403)
  } finally { await client?.stop(); await rm(directory, { recursive: true, force: true }) }
})

test('a public gateway may be plain HTTP only on loopback', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'pardner-loopback-gateway-'))
  let client
  try {
    for (const publicUrl of ['http://pardner.example.test', 'http://192.168.1.20:8443', 'https://pardner.example.test/path', 'ftp://127.0.0.1']) {
      await assert.rejects(startClient({ directory, port: 0, publicUrl }), /explicit HTTPS origin, or an HTTP origin on loopback/)
    }
    client = await startClient({ directory, port: 0, publicUrl: 'http://127.0.0.1:47123' })
    const operator = { Authorization: `Bearer ${client.registry.read().operatorToken}`, 'Content-Type': 'application/json' }
    const api = async (path, body) => {
      const response = await fetch(`${client.url}/pardner/client/v1${path}`, { method: 'POST', headers: operator, body: JSON.stringify(body) })
      assert.equal(response.status, 200); return response.json()
    }
    await api('/identity', { name: 'Alice', email: 'alice@example.test', operationId: 'identity' })
    const { project } = await api('/projects', { name: 'Loopback gateway', operationId: 'create' })
    const { invitation } = await api(`/projects/${project.id}/invites`, { purpose: 'human', operationId: 'invite' })
    assert.equal(invitationData(invitation).endpoint, 'http://127.0.0.1:47123/pardner/client/v1/enroll')
    await client.stop()
    client = await startClient({ directory, port: 0, publicUrl: 'http://localhost:47124' })
    assert.equal(client.gatewayUrl, 'http://localhost:47124')
  } finally { await client?.stop(); await rm(directory, { recursive: true, force: true }) }
})

test('programmatic client started from Node input-type mode launches isolated file-based runtimes', { timeout: 30000 }, async () => {
  const directory = await mkdtemp(join(tmpdir(), 'pardner-inline-client-'))
  try {
    const source = `
      import { startClient } from './lib/client-service.js';
      const client = await startClient({ directory: process.argv[1], port: 0 });
      try {
        const call = async (path, body) => {
          const response = await fetch(client.url + '/pardner/client/v1' + path, { method: 'POST', headers: { Authorization: 'Bearer ' + client.registry.read().operatorToken, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
          if (!response.ok) throw Error('Client request failed: ' + response.status);
          return response.json();
        };
        await call('/identity', { name: 'Alice', email: 'alice@example.test', operationId: 'identity' });
        const result = await call('/projects', { name: 'Inline', operationId: 'create' });
        console.log(JSON.stringify({ savedLocally: result.project.status.savedLocally }));
      } finally { await client.stop(); }
    `
    const { stdout } = await execute(process.execPath, ['--input-type=module', '-e', source, directory])
    assert.equal(JSON.parse(stdout).savedLocally, true)
  } finally { await rm(directory, { recursive: true, force: true }) }
})

test('bare pardner starts a detached client service, writes the launch grant to a file and client stop ends it', { timeout: 60000 }, async () => {
  const directory = await mkdtemp(join(tmpdir(), 'pardner-open-'))
  const data = join(directory, 'client')
  try {
    const launchFile = join(directory, 'launch.txt')
    const opened = await pardner(['--data', data, '--output-file', launchFile])
    const launch = await readFile(launchFile, 'utf8')
    const connection = await connectionOf(data)
    assert.ok(launch.startsWith(`${connection.url}/pardner/#grant=`)); assert.ok(!JSON.stringify(opened).includes('#grant='))
    assert.equal(opened.localUrl, `${connection.url}/pardner/`)
    assert.notEqual(connection.pid, process.pid); assert.ok(alive(connection.pid))
    const session = await fetch(`${connection.url}/pardner/client/v1/session`, { headers: { Authorization: `Bearer ${connection.token}` } })
    assert.equal(session.status, 200)
    assert.equal((await stat(join(data, 'client.log'))).mode & 0o777, 0o600)
    assert.ok(!(await readFile(join(data, 'client.log'), 'utf8')).includes('ExperimentalWarning'))
    // A project runtime child must not keep the service alive after shutdown.
    await pardner(['client', 'identity', '--name', 'Alice', '--email', 'alice@example.test', '--operation-id', 'identity', '--data', data])
    await pardner(['client', 'create', '--name', 'Opened board', '--operation-id', 'create', '--data', data])
    assert.deepEqual(await pardner(['client', 'stop', '--data', data]), { success: true, stopped: true, running: false })
    for (let i = 0; i < 50 && alive(connection.pid); i++) await new Promise(resolve => setTimeout(resolve, 100))
    assert.equal(alive(connection.pid), false, 'the serve process exits after shutdown')
    await assert.rejects(fetch(`${connection.url}/pardner/client/v1/session`, { signal: AbortSignal.timeout(2000) }))
    assert.deepEqual(await pardner(['client', 'stop', '--data', data]), { success: true, stopped: false, running: false })
  } finally { await stopSpawned(data); await rm(directory, { recursive: true, force: true }) }
})

test('pardner up reuses the running client in the per-user default directory', { timeout: 60000 }, async () => {
  const home = await mkdtemp(join(tmpdir(), 'pardner-home-'))
  const data = join(home, '.pardner', 'client'), env = { HOME: home }
  try {
    await pardner(['up', '--output-file', join(home, 'first.txt')], env)
    const first = await connectionOf(data)
    await pardner(['up', '--output-file', join(home, 'second.txt')], env)
    assert.equal((await connectionOf(data)).pid, first.pid)
    const log = await readFile(join(data, 'client.log'), 'utf8')
    assert.equal(log.match(/"serving":true/g).length, 1, 'only one client service was started')
    assert.notEqual(await readFile(join(home, 'first.txt'), 'utf8'), await readFile(join(home, 'second.txt'), 'utf8'))
    assert.equal((await pardner(['client', 'stop'], env)).stopped, true)
  } finally { await stopSpawned(data, env); await rm(home, { recursive: true, force: true }) }
})

test('client shutdown accepts only the operator token, never a browser session', { timeout: 30000 }, async () => {
  const directory = await mkdtemp(join(tmpdir(), 'pardner-shutdown-'))
  let client
  try {
    client = await startClient({ directory, port: 0 })
    const operator = { Authorization: `Bearer ${client.registry.read().operatorToken}`, 'Content-Type': 'application/json' }
    const call = (path, headers) => fetch(`${client.url}/pardner/client/v1${path}`, { method: 'POST', headers, body: '{}' })
    const { url } = await (await call('/open', operator)).json()
    const bootstrap = await fetch(`${client.url}/pardner/client/v1/bootstrap`, { method: 'POST',
      headers: { Origin: client.url, 'Content-Type': 'application/json' }, body: JSON.stringify({ grant: new URL(url).hash.slice('#grant='.length) }) })
    assert.equal(bootstrap.status, 200)
    const cookie = bootstrap.headers.get('set-cookie').split(';')[0]
    const human = await call('/shutdown', { Cookie: cookie, Origin: client.url, 'Content-Type': 'application/json' })
    assert.equal(human.status, 403); assert.equal((await human.json()).code, 'FORBIDDEN')
    assert.equal((await call('/shutdown', { 'Content-Type': 'application/json', Origin: client.url })).status, 401)
    assert.equal(client.stopping, undefined)
    const stopped = await call('/shutdown', operator)
    assert.deepEqual(await stopped.json(), { stopping: true })
    await client.stopPromise
  } finally { await client?.stop(); await rm(directory, { recursive: true, force: true }) }
})

test('client commands name a missing client-connection.json and do not start a workspace', { timeout: 15000 }, async () => {
  const directory = await mkdtemp(join(tmpdir(), 'pardner-no-client-'))
  try {
    const error = await pardnerFailure(['client', 'status', '--data', directory])
    assert.equal(error.code, 'NO_CONNECTION')
    assert.ok(error.message.includes(`No client-connection.json in ${directory}`), error.message)
    assert.match(error.message, /--data/)
    assert.match(error.message, /pardner up/)
    assert.match(error.message, /separate workspace/)
    await assert.rejects(stat(join(directory, 'client.log')), { code: 'ENOENT' })
    await assert.rejects(stat(join(directory, 'client-connection.json')), { code: 'ENOENT' })
    const missing = join(directory, 'missing')
    const gone = await pardnerFailure(['client', 'status', '--data', missing])
    assert.equal(gone.code, 'NO_CONNECTION')
    assert.ok(gone.message.includes(`No client-connection.json in ${missing}`), gone.message)
    await assert.rejects(stat(join(directory, 'client.log')), { code: 'ENOENT' })
  } finally { await rm(directory, { recursive: true, force: true }) }
})

test('a stopped client names its URL and a rejecting port stays PORT_IN_USE', { timeout: 15000 }, async () => {
  const directory = await mkdtemp(join(tmpdir(), 'pardner-client-down-'))
  const other = createServer((_req, res) => { res.writeHead(401).end() })
  try {
    const closedPort = await new Promise(resolve => other.listen(0, '127.0.0.1', () => resolve(other.address().port)))
    await new Promise(resolve => other.close(() => resolve()))
    const closed = `http://127.0.0.1:${closedPort}`
    await writeFile(join(directory, 'client-connection.json'), JSON.stringify({ url: closed, token: 'stale-token' }), { mode: 0o600 })
    const stopped = await pardnerFailure(['client', 'status', '--data', directory])
    assert.equal(stopped.code, 'CLIENT_NOT_RUNNING')
    assert.ok(stopped.message.includes(`Could not reach the Pardner client at ${closed}`), stopped.message)
    assert.ok(stopped.message.includes(`client-connection.json in ${directory}`))
    assert.ok(stopped.message.includes(`pardner up --data ${directory}`))
    assert.doesNotMatch(stopped.message, /Unauthorized|sync server/)
    await new Promise(resolve => other.listen(0, '127.0.0.1', resolve))
    const url = `http://127.0.0.1:${other.address().port}`
    await writeFile(join(directory, 'client-connection.json'), JSON.stringify({ url, token: 'stale-token' }), { mode: 0o600 })
    const foreign = await pardnerFailure(['client', 'status', '--data', directory])
    assert.equal(foreign.code, 'PORT_IN_USE')
    assert.ok(foreign.message.includes(url))
    assert.ok(foreign.message.includes(`client-connection.json in ${directory}`))
    assert.match(foreign.message, /different workspace/)
  } finally { other.close(); await rm(directory, { recursive: true, force: true }) }
})

test('a client that stops between the readiness check and the request reports CLIENT_NOT_RUNNING', { timeout: 30000 }, async () => {
  const directory = await mkdtemp(join(tmpdir(), 'pardner-client-stopping-'))
  const requests = []
  // Answers the readiness check as this client, then drops every request as a client that has just stopped would.
  const service = createServer((req, res) => {
    requests.push([req.method, req.url])
    if (req.method !== 'HEAD') return req.socket.destroy()
    res.setHeader('X-Pardner-Registry-Version', REGISTRY_VERSION)
    res.setHeader('X-Pardner-Schema-Version', SCHEMA_VERSION)
    // A fresh connection for the request, so it is the request itself that meets the closed socket.
    res.setHeader('Connection', 'close')
    res.end()
  })
  try {
    await new Promise(resolve => service.listen(0, '127.0.0.1', resolve))
    const url = `http://127.0.0.1:${service.address().port}`
    await writeFile(join(directory, 'client-connection.json'), JSON.stringify({ url, token: 'test-token' }), { mode: 0o600 })
    const exported = join(directory, 'export.json'), launch = join(directory, 'launch.txt')
    // A project ID, which the CLI sends as given; a project name would first be looked up in the session.
    const projectId = 'a'.repeat(64)
    const commands = [
      [['client', 'status'], ['GET', '/pardner/client/v1/session']],
      [['client', 'list'], ['GET', '/pardner/client/v1/session']],
      [['client', 'export', '--project', projectId, '--output-file', exported], ['GET', `/pardner/client/v1/projects/${projectId}/export`]],
      [['up', '--output-file', launch], ['POST', '/pardner/client/v1/open']],
    ]
    for (const [args, sent] of commands) {
      requests.length = 0
      const error = await pardnerFailure([...args, '--data', directory])
      assert.equal(error.code, 'CLIENT_NOT_RUNNING', `${args.join(' ')}: ${error.code} ${error.message}`)
      assert.ok(error.message.includes(`Could not reach the Pardner client at ${url}`), error.message)
      assert.ok(error.message.includes(`pardner up --data ${directory}`), error.message)
      assert.deepEqual(requests, [['HEAD', '/pardner/client/v1/session'], sent])
    }
    await assert.rejects(stat(exported), { code: 'ENOENT' })
    await assert.rejects(stat(launch), { code: 'ENOENT' })
    await assert.rejects(stat(join(directory, 'client.log')), { code: 'ENOENT' })
  } finally {
    service.close()
    await rm(directory, { recursive: true, force: true })
  }
})

test('client commands say a sandbox blocked them, and up starts no second client', { timeout: 30000 }, async () => {
  const directory = await mkdtemp(join(tmpdir(), 'pardner-client-blocked-'))
  try {
    const connection = JSON.stringify({ url: 'http://127.0.0.1:49199', token: 'test-token' })
    await writeFile(join(directory, 'client-connection.json'), connection, { mode: 0o600 })
    for (const connectError of ['EPERM', 'EACCES']) {
      for (const args of [['up'], ['client', 'status'], ['client', 'list'], ['client', 'stop']]) {
        const error = await pardnerFailure([...args, '--data', directory], blockedNetwork(connectError))
        assert.equal(error.code, 'LOCAL_SERVICE_BLOCKED', `${args.join(' ')}: ${error.code} ${error.message}`)
        assert.ok(error.message.includes('http://127.0.0.1:49199'), error.message)
        assert.doesNotMatch(error.message, /not running|start|pardner up/i)
        assert.deepEqual(error.details, { cause: connectError })
      }
    }
    assert.deepEqual(await readdir(directory), ['client-connection.json'], 'no client was started or prepared')
    assert.equal(await readFile(join(directory, 'client-connection.json'), 'utf8'), connection)
  } finally { await rm(directory, { recursive: true, force: true }) }
})

test('pardner up reports PORT_IN_USE for a stale port held by another process and starts nothing', { timeout: 30000 }, async () => {
  const directory = await mkdtemp(join(tmpdir(), 'pardner-stale-'))
  const other = createServer((_req, res) => res.writeHead(401).end())
  try {
    await new Promise(resolve => other.listen(0, '127.0.0.1', resolve))
    const url = `http://127.0.0.1:${other.address().port}`
    await writeFile(join(directory, 'client-connection.json'), JSON.stringify({ url, token: 'stale-token' }), { mode: 0o600 })
    const error = await pardnerFailure(['up', '--data', directory, '--output-file', join(directory, 'launch.txt')])
    assert.equal(error.code, 'PORT_IN_USE'); assert.ok(error.message.includes(url))
    assert.equal((await pardnerFailure(['client', 'stop', '--data', directory])).code, 'PORT_IN_USE')
    await assert.rejects(stat(join(directory, 'client.log')), { code: 'ENOENT' })
    assert.equal(other.listening, true)
  } finally { other.close(); await rm(directory, { recursive: true, force: true }) }
})

for (const { name, machineId, versions } of [
  { name: 'no Pardner version headers', machineId: 'machine-eh7ddx5bksrgcytl7bkai36se4' },
  { name: 'different board schema', machineId: 'did:key:z6MktwupdmLXVVqTzCw4i46r4uGyosGXRnR3XjN4Zq7oMMsw',
    versions: [REGISTRY_VERSION, SCHEMA_VERSION + 1] },
  { name: 'different registry version', machineId: 'did:key:z6MktwupdmLXVVqTzCw4i46r4uGyosGXRnR3XjN4Zq7oMMsw',
    versions: [REGISTRY_VERSION + 1, SCHEMA_VERSION] },
]) test(`the client CLI refuses a running service with ${name} before sending writes`, { timeout: 30000 }, async () => {
  const directory = await mkdtemp(join(tmpdir(), 'pardner-incompatible-service-'))
  const requests = []
  const service = createServer((req, res) => {
    requests.push([req.method, req.url])
    if (versions) {
      res.setHeader('X-Pardner-Registry-Version', versions[0])
      res.setHeader('X-Pardner-Schema-Version', versions[1])
    }
    res.setHeader('Content-Type', 'application/json')
    res.end(JSON.stringify({ device: { machineId }, url: 'http://127.0.0.1:1/pardner/' }))
  })
  try {
    await new Promise(resolve => service.listen(0, '127.0.0.1', resolve))
    const url = `http://127.0.0.1:${service.address().port}`
    const output = join(directory, 'launch.txt')
    await writeFile(join(directory, 'client-connection.json'), JSON.stringify({ url, token: 'legacy-test-token' }), { mode: 0o600 })
    const commands = [
      ['up', '--output-file', output],
      ['client', 'identity', '--name', 'Alice', '--email', 'alice@example.test'],
      ['client', 'create', '--name', 'Refused project'],
    ]
    for (const args of commands) {
      const error = await pardnerFailure([...args, '--data', directory])
      assert.equal(error.code, versions ? 'INCOMPATIBLE_SCHEMA' : 'PORT_IN_USE')
      if (!versions) {
        assert.match(error.message, /--http-port/)
        assert.match(error.message, /not this Pardner client/)
        assert.doesNotMatch(error.message, /left unchanged/)
      }
    }
    assert.deepEqual(requests, commands.map(() => ['HEAD', '/pardner/client/v1/session']))
    await assert.rejects(stat(output), { code: 'ENOENT' })
    await assert.rejects(stat(join(directory, 'client.log')), { code: 'ENOENT' })
  } finally {
    service.close()
    await rm(directory, { recursive: true, force: true })
  }
})

test('pardner up --http-port reaches this client when the saved port answers without Pardner headers', { timeout: 60000 }, async () => {
  const directory = await mkdtemp(join(tmpdir(), 'pardner-port-clash-'))
  const requests = []
  const foreign = createServer((req, res) => {
    requests.push([req.method, req.url])
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
    res.end('<!doctype html>')
  })
  let client
  try {
    client = await startClient({ directory, port: 0 })
    const savedUrl = client.url
    const savedPort = Number(new URL(savedUrl).port)
    await client.stop()
    client = undefined
    await new Promise((resolve, reject) => foreign.listen(savedPort, '127.0.0.1', error => error ? reject(error) : resolve()))
    const status = await pardnerFailure(['client', 'status', '--data', directory])
    assert.equal(status.code, 'PORT_IN_USE')
    assert.ok(status.message.includes(savedUrl), status.message)
    assert.match(status.message, /not this Pardner client/)
    const blocked = await pardnerFailure(['up', '--data', directory, '--output-file', join(directory, 'blocked.txt')])
    assert.equal(blocked.code, 'PORT_IN_USE')
    // Only commands that start a client can choose another port.
    const identity = ['client', 'identity', '--data', directory, '--name', 'Ada', '--email', 'ada@example.test']
    const unsupported = await pardnerFailure([...identity, '--http-port', '9'])
    assert.equal(unsupported.code, 'INVALID_ARGUMENT')
    assert.match(unsupported.message, /--http-port/)
    assert.equal((await pardnerFailure(identity)).code, 'PORT_IN_USE')
    assert.ok(requests.every(([method, url]) => method === 'HEAD' && url === '/pardner/client/v1/session'))
    await assert.rejects(stat(join(directory, 'client.log')), { code: 'ENOENT' })
    await assert.rejects(stat(join(directory, 'blocked.txt')), { code: 'ENOENT' })
    const output = join(directory, 'launch.txt')
    const started = await pardner(['up', '--data', directory, '--http-port', '0', '--output-file', output])
    const connection = await connectionOf(directory)
    assert.notEqual(Number(new URL(connection.url).port), savedPort)
    assert.equal(started.localUrl, `${connection.url}/pardner/`)
    const launch = new URL(await readFile(output, 'utf8'))
    assert.equal(launch.origin, connection.url)
    assert.equal(launch.pathname, '/pardner/')
    assert.ok(launch.hash.startsWith('#grant='))
    const head = await fetch(`${connection.url}/pardner/client/v1/session`, { method: 'HEAD',
      headers: { Authorization: `Bearer ${connection.token}` }, signal: AbortSignal.timeout(2000) })
    assert.equal(head.status, 200)
    assert.equal(head.headers.get('X-Pardner-Registry-Version'), String(REGISTRY_VERSION))
    assert.equal(head.headers.get('X-Pardner-Schema-Version'), String(SCHEMA_VERSION))
    assert.equal(foreign.listening, true)
    assert.ok(requests.every(([method]) => method === 'HEAD'))
  } finally {
    foreign.close()
    await client?.stop()
    await stopSpawned(directory)
    await rm(directory, { recursive: true, force: true })
  }
})

test('pardner up surfaces why a started client service exited', { timeout: 30000 }, async () => {
  const directory = await mkdtemp(join(tmpdir(), 'pardner-in-use-'))
  const lease = await acquireStorageLease(directory)
  try {
    const error = await pardnerFailure(['up', '--data', directory, '--output-file', join(directory, 'launch.txt')])
    assert.equal(error.code, 'STORAGE_IN_USE')
  } finally { lease.close(); await stopSpawned(directory); await rm(directory, { recursive: true, force: true }) }
})

test('pardner open is no longer a command and starts nothing', { timeout: 30000 }, async () => {
  const directory = await mkdtemp(join(tmpdir(), 'pardner-open-removed-'))
  try {
    const error = await pardnerFailure(['open', '--data', directory, '--output-file', join(directory, 'launch.txt')])
    assert.equal(error.code, 'INVALID_ARGUMENT'); assert.equal(error.message, 'Unknown command: open')
    await assert.rejects(stat(join(directory, 'client.log')), { code: 'ENOENT' })
  } finally { await rm(directory, { recursive: true, force: true }) }
})

async function cliMember(root, clients, name, deviceName) {
  const directory = join(root, name)
  // An explicit loopback route: Alice's Human invitation is used by another client on this computer (#162).
  const client = await startClient({ directory, ...await sameComputerRoute(), deviceName, gitDirectory: root })
  clients.push(client)
  const call = async (path, body, { token = client.registry.read().operatorToken, expected = 200 } = {}) => {
    const response = await fetch(`${client.url}/pardner/client/v1${path}`, { method: body === undefined ? 'GET' : 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) })
    const result = await response.json(); assert.equal(response.status, expected, result.code); return result
  }
  await call('/identity', { name, email: `${name.toLowerCase()}@example.test`, operationId: 'identity' })
  const text = async args => (await execute(process.execPath, ['bin/pardner.js', 'client', ...args, '--data', directory], { cwd: process.cwd() })).stdout
  const json = async args => { const value = JSON.parse(await text([...args, '--json'])); assert.equal(value.success, true); return value }
  return { client, call, text, json, directory }
}

test('client hub publishes, retries the same signed offer, renews and retires only on the hosting machine', { timeout: 90000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'pardner-cli-hub-'))
  const clients = []
  try {
    const alice = await cliMember(root, clients, 'Alice', 'Studio'), bob = await cliMember(root, clients, 'Bob', 'Workshop')
    const { project } = await alice.call('/projects', { name: 'Hub notes', operationId: 'create' })
    const base = `/projects/${project.id}`
    const { invitation } = await alice.call(`${base}/invites`, { purpose: 'human', operationId: 'invite-bob' })
    await joinApproved({ join: body => bob.call('/join', body), approver: alice.call, invitation, operationId: 'join' })
    const successor = bob.client.registry.machineKey.machineId
    const command = ['hub', '--project', project.id]
    const refused = (...args) => pardnerFailure(['client', ...command, ...args, '--data', alice.directory])
    for (const args of [[], ['--publish', '--renew'], ['--publish', '--successor', successor], ['--retire', '--successor', 'invalid'],
      ['--publish', '--public-url', 'https://other.example']]) {
      assert.equal((await refused(...args)).code, 'INVALID_ARGUMENT')
    }
    assert.equal((await refused('--renew')).code, 'NO_HUB_OFFER')
    assert.equal((await pardnerFailure(['client', ...command, '--publish', '--data', bob.directory])).code, 'HUB_REQUIRED')
    const { token } = await alice.call(`${base}/agent-grant`, {})
    const body = { action: 'publish', operationId: 'publish' }
    assert.equal((await alice.call(`${base}/hubs`, body, { token, expected: 403 })).code, 'FORBIDDEN')
    assert.equal((await alice.call(`${base}/hubs`, { ...body, startsAt: 0 }, { expected: 400 })).code, 'INVALID_ARGUMENT')

    // Lose the runtime's reply after its disk write. The retry must reuse that signed note.
    const runtime = await alice.client.runtime(alice.client.project(project.id))
    const call = runtime.call.bind(runtime)
    const drop = t.mock.method(runtime, 'call', async (method, ...args) => {
      const result = await call(method, ...args)
      if (method === 'publish-hub-note') throw Object.assign(new Error('Reply lost'), { code: 'RUNTIME_TIMEOUT' })
      return result
    })
    const publish = ['--publish', '--operation-id', 'publish']
    assert.equal((await refused(...publish)).code, 'RUNTIME_TIMEOUT')
    drop.mock.restore()
    const listing = ['hubs', '--project', project.id]
    const [saved] = (await alice.json(listing)).hubs[0].notes
    const { note } = await alice.json([...command, ...publish])
    assert.deepEqual(note, saved)
    assert.equal(verifyHubNote(note, project.id).valid, true)
    assert.equal(note.signer, alice.client.registry.machineKey.machineId)
    assert.equal(note.number, 1)
    assert.equal(note.expiresAt - note.startsAt, 14 * 24 * 60 * 60 * 1000)
    assert.deepEqual(note.services, { store: true, forward: true, enrollment: true, leases: true })
    assert.equal(note.address, null)
    assert.ok(!JSON.stringify(note).includes(alice.client.url))
    const failedRenewal = t.mock.method(runtime, 'call', async (method, ...args) => {
      const result = await call(method, ...args)
      return method === 'hub-notes' ? { ...result, renewalError: 'Disk full' } : result
    })
    const text = await alice.text(listing)
    failedRenewal.mock.restore()
    assert.match(text, /Renewal failed · Disk full/)
    assert.match(text, /Private contact/)
    assert.ok(!text.includes(alice.client.url))
    assert.equal((await refused('--renew', '--operation-id', 'publish')).code, 'OPERATION_ID_REUSED')
    const { note: renewed } = await alice.json([...command, '--renew'])
    assert.equal(renewed.number, 2)
    assert.equal(renewed.expiresAt - renewed.startsAt, 14 * 24 * 60 * 60 * 1000)
    const { note: retired } = await alice.json([...command, '--retire', '--successor', successor, '--operation-id', 'retire'])
    assert.equal(retired.number, 3)
    assert.equal(retired.retired, true)
    assert.equal(retired.successor, successor)
    assert.equal((await refused('--retire', '--operation-id', 'retire')).code, 'OPERATION_ID_REUSED')
    assert.equal((await refused('--renew')).code, 'NO_HUB_OFFER')
    assert.deepEqual((await alice.json([...command, ...publish])).note, note)
    assert.deepEqual((await alice.json(listing)).hubs[0].notes, [retired])
  } finally {
    for (const client of clients.reverse()) await client.stop()
    await rm(root, { recursive: true, force: true })
  }
})

test('client people lists people, machines, agents and removed entries in words; leave and invites work from the CLI', { timeout: 90000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'pardner-cli-people-'))
  const clients = []
  try {
    const alice = await cliMember(root, clients, 'Alice', 'Studio'), bob = await cliMember(root, clients, 'Bob', 'Workshop')
    const { project } = await alice.call('/projects', { name: 'CLI people', operationId: 'create' })
    const output = join(root, 'invite.txt')
    await alice.json(['invite', '--project', project.id, '--purpose', 'human', '--operation-id', 'invite-bob', '--output-file', output])
    await joinApproved({ join: body => bob.call('/join', body), approver: alice.call, invitation: await readFile(output, 'utf8'), operationId: 'join' })
    // The listing is plain text by default, and the same view as data with --json.
    const listing = await alice.text(['people', '--project', project.id])
    assert.match(listing, /^CLI people: 2 people, 2 machines, 2 agents\n/)
    assert.match(listing, /\nAlice \(you\) · Owner · alice@example\.test\n {2}Started the project\n {2}Machines:\n {4}Studio \[Machine ID [1-9A-HJ-NP-Za-km-z]{6}\] · this machine · hosts the project\n/)
    assert.match(listing, /\nBob · Member · bob@example\.test\n {2}Let in by Alice\n {2}Machines:\n {4}Workshop \[Machine ID [1-9A-HJ-NP-Za-km-z]{6}\] · /)
    const data = await alice.json(['people', '--project', project.id])
    assert.deepEqual(data.people.people.map(person => person.name), ['Alice', 'Bob'])
    const aliceStatus = await alice.json(['status'])
    for (const person of data.people.people) {
      const [machine] = person.machines
      assert.equal(person.id, machine.id)
      assert.equal(machine.shortId, machine.id.slice(-6))
      assert.ok(listing.includes(`Person ID: ${person.id}`))
      assert.ok(listing.includes(`[Machine ID ${machine.id.slice(-6)}]`))
    }
    assert.equal(aliceStatus.device.machineId, data.people.people[0].machines[0].id)
    assert.equal(aliceStatus.identity.id, data.people.people[0].id)
    assert.equal(data.listing, undefined)
    // Invitations are listed, newest first, with who issued and used each, and can be revoked.
    await alice.json(['invite', '--project', project.id, '--purpose', 'device', '--operation-id', 'invite-device', '--output-file', join(root, 'device.txt')])
    const { invites } = await alice.json(['invites', '--project', project.id])
    assert.deepEqual(invites.map(entry => [entry.purpose, entry.state, entry.issuedBy.name]), [['device', 'issued', 'Alice'], ['human', 'redeemed', 'Alice']])
    assert.equal(invites[1].usedBy.name, 'Bob')
    const revoked = await alice.json(['revoke-invite', '--project', project.id, '--invite', invites[0].id])
    assert.equal(revoked.invite.state, 'revoked')
    // Bob leaves from the CLI; Alice's listing then shows him as having left, and Bob's client lists the project as removed.
    const left = await bob.json(['leave', '--project', project.id, '--operation-id', 'leave'])
    assert.equal(left.left, true)
    assert.match(await alice.text(['people', '--project', project.id]), /\nRemoved\n {2}Bob · was member · left the project · machines: Workshop\n/)
    const status = await bob.json(['list'])
    assert.deepEqual(status.projects, [])
    assert.deepEqual(status.removedProjects.map(entry => [entry.name, entry.removal.left, entry.message]),
      [['CLI people', true, 'You left this project. Its copy on this computer stays saved here.']])
  } finally {
    for (const client of clients.reverse()) await client.stop()
    await rm(root, { recursive: true, force: true })
  }
})

test('client review lists the changes whose signer could not be confirmed, in words, with who relayed them', { timeout: 90000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'pardner-cli-review-'))
  const clients = []
  let peer
  try {
    const start = async (name, deviceName) => {
      const directory = join(root, name)
      const client = await startClient({ directory, ...await sameComputerRoute(), deviceName, gitDirectory: root,
        runtimeOptions: { attribution: { catchUpMs: 1500 } } })
      clients.push(client)
      const call = async (path, body) => {
        const response = await fetch(`${client.url}/pardner/client/v1${path}`, { method: body === undefined ? 'GET' : 'POST',
          headers: { Authorization: `Bearer ${client.registry.read().operatorToken}`, 'Content-Type': 'application/json' }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) })
        const result = await response.json(); assert.equal(response.status, 200, JSON.stringify(result)); return result
      }
      await call('/identity', { name, email: `${name.toLowerCase()}@example.test`, operationId: 'identity' })
      const text = async args => (await execute(process.execPath, ['bin/pardner.js', 'client', ...args, '--data', directory], { cwd: process.cwd() })).stdout
      const json = async args => { const value = JSON.parse(await text([...args, '--json'])); assert.equal(value.success, true); return value }
      return { client, call, text, json }
    }
    const alice = await start('Alice', 'Studio'), bob = await start('Bob', 'Workshop')
    const { project } = await alice.call('/projects', { name: 'CLI review', operationId: 'create' })
    const output = join(root, 'invite.txt')
    await alice.json(['invite', '--project', project.id, '--purpose', 'human', '--operation-id', 'invite-bob', '--output-file', output])
    await joinApproved({ join: body => bob.call('/join', body), approver: alice.call, invitation: await readFile(output, 'utf8'), operationId: 'join' })
    await bob.call(`/projects/${project.id}/api/automerge/operations`, { type: 'task.create', operationId: 'signed', payload: { title: 'Signed on the workshop' } })
    // Said once nothing is still waiting for a signature or being checked, and only then.
    let early
    await eventually(async () => {
      const text = await alice.text(['review', '--project', project.id])
      if (/Every change here is signed/.test(text)) return /^CLI review: 0 changes need review\n[\s\S]*Every change here is signed by a member machine\.\n$/.test(text)
      early ??= text
      return false
    }, 'the review never said every change is signed', 30000)
    if (early) assert.match(early, /\nNothing needs review so far, but (1 change isn’t|\d+ changes aren’t) confirmed yet\.\n$/)
    // A modified client on Bob's machine writes a change it never signs.
    const bobActor = bob.client.project(project.id).actorId
    const { url: boardUrl } = await alice.call(`/projects/${project.id}/api/automerge/url`)
    peer = await unsignedWrite({ key: bob.client.registry.machineKey, projectId: project.id, boardUrl, actorId: bobActor, title: 'Never signed',
      nativeUrl: `${alice.client.url.replace(/^http/, 'ws')}/pardner/client/v1/replica/${project.id}/native` })
    const listing = await eventually(async () => {
      const text = await alice.text(['review', '--project', project.id])
      return text.startsWith('CLI review: 1 change needs review') && text
    }, 'the unsigned change was never listed', 30000)
    assert.match(listing, /\nUnattributed: no signature arrived · relayed by Bob · Workshop \[[1-9A-HJ-NP-Za-km-z]{6}\]\n {2}Bob: task\.create “Never signed” at /)
    assert.match(listing, /\n {2}Change [a-f0-9]{64}/, 'the change hash only as a detail')
    const data = await alice.json(['review', '--project', project.id])
    assert.equal(data.changes.length, 1)
    assert.equal(data.changes[0].state, 'unattributed')
    assert.deepEqual(data.changes[0].operations, [peer.operationId])
    // As every CLI item: its entry's flags, its review state, and its signer as data.
    assert.deepEqual([typeof data.changes[0].flags, data.changes[0].review, data.changes[0].signers.map(signer => [signer.hash, signer.state])], ['object', true, [[data.changes[0].change, 'unattributed']]])
    assert.equal(data.listing, undefined)
    // It reads only its part of the board, and prints the same from a service that knows other parts but not this one.
    const runtime = await alice.client.runtime(alice.client.project(project.id)), { request } = runtime, asked = []
    let older = false
    runtime.request = async (...args) => {
      if (args[0].startsWith('/automerge/doc')) asked.push(args[0])
      if (older && args[0].includes('part=review')) throw Object.assign(new Error('Choose part=goals, veins, tasks, actors, activity'), { code: 'INVALID_ARGUMENT' })
      return request.apply(runtime, args)
    }
    const print = async () => [await alice.text(['review', '--project', project.id]), await alice.text(['review', '--project', project.id, '--json'])]
    const narrow = await print()
    assert.deepEqual(asked.splice(0), ['/automerge/doc?part=review', '/automerge/doc?part=review'])
    older = true
    assert.deepEqual(await print(), narrow)
    assert.deepEqual(asked, ['/automerge/doc?part=review', '/automerge/doc', '/automerge/doc?part=review', '/automerge/doc'])
    runtime.request = request
  } finally {
    await peer?.repo.shutdown()
    for (const client of clients.reverse()) await client.stop()
    await rm(root, { recursive: true, force: true })
  }
})

test('text shaped like an Actor ID or client handle is never read as a display name', () => {
  const id = `actor-${'a'.repeat(64)}`, human = `human-${'b'.repeat(20)}`, agent = `agent-${'b'.repeat(20)}-openai-codex`
  // The Actors those texts name are not in this client's list yet; three others took the texts as display names.
  const people = Object.fromEntries([id, human, agent].map((displayName, index) => [`actor-${String(index).repeat(64)}`,
    { id: `actor-${String(index).repeat(64)}`, handle: `human-${String(index).repeat(20)}`, kind: 'human', displayName }]))
  for (const reference of [id, human, agent, human.toUpperCase()]) assert.equal(actorReference(people, reference), reference)
  // An ordinary name still resolves, and a prefix alone does not make text ID-shaped.
  people.gamma = { id: `actor-${'c'.repeat(64)}`, handle: `agent-${'c'.repeat(20)}-openai-codex`, kind: 'agent', displayName: 'agent-smith' }
  assert.equal(actorReference(people, 'Agent-Smith'), people.gamma.id)
})

test('a removed Actor’s display name does not match, so a current Actor who shares it is not ambiguous', () => {
  const former = { id: `actor-${'a'.repeat(64)}`, handle: `human-${'a'.repeat(20)}`, kind: 'human', displayName: 'Sam', removed: true }
  const current = { id: `actor-${'b'.repeat(64)}`, handle: `human-${'b'.repeat(20)}`, kind: 'human', displayName: 'Sam' }
  assert.equal(actorReference({ former, current }, 'sam'), current.id)
  // Alone, the removed Actor's name passes through for the project to refuse as unknown; the ID and handle still reach it.
  assert.equal(actorReference({ former }, 'Sam'), 'Sam')
  for (const reference of [former.id, former.handle]) assert.equal(actorReference({ former, current }, reference), reference)
  // Two current Actors with one name are still refused with both candidates.
  const twin = { ...current, id: `actor-${'c'.repeat(64)}`, handle: `human-${'c'.repeat(20)}` }
  assert.throws(() => actorReference({ former, current, twin }, 'Sam'),
    error => error.code === 'AMBIGUOUS_ACTOR' && error.details.candidates.length === 2)
})

test('client repoint refuses another endpoint and recovers pending edits with the original pin after restart', { timeout: 90000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'pardner-cli-move-'))
  const clients = []
  try {
    const alice = await cliMember(root, clients, 'Alice', 'Studio'), bob = await cliMember(root, clients, 'Bob', 'Workshop')
    const { project } = await alice.call('/projects', { name: 'Move', operationId: 'create' })
    const base = '/projects/' + project.id
    const { invitation } = await alice.call(base + '/invites', { purpose: 'human', operationId: 'invite' })
    await joinApproved({ join: body => bob.call('/join', body), approver: alice.call, invitation, operationId: 'join' })
    const hub = alice.client.registry.machineKey.machineId
    const listing = ['hubs', '--project', project.id]
    const args = ['repoint', '--project', project.id, '--hub', hub, '--url']
    const original = (await bob.json(listing)).contact
    const publish = ['hub', '--project', project.id, '--publish', '--url', 'https://studio.team.ts.net', '--tailnet', 't-test']
    const { note } = await alice.json(publish)
    assert.equal(note.tailnetId, 't-test')
    assert.ok(verifyHubNote(note, project.id).valid)
    const wait = async read => {
      for (let i = 0; i < 200; i++) {
        if (await read()) return
        await new Promise(resolve => setTimeout(resolve, 50))
      }
      assert.fail('Timed out waiting for the moved hub')
    }
    await wait(async () => (await bob.call(base + '/hubs')).contact.number === note.number)
    await alice.client.stop()
    const saved = await bob.call(base + '/api/automerge/operations', { type: 'task.create', operationId: 'pending', payload: { title: 'In transit' } })
    assert.ok(saved.savedLocally && saved.syncPending)
    const moved = await startClient({ directory: alice.directory, ...await sameComputerRoute() })
    clients.push(moved)
    assert.notEqual(moved.url, alice.client.url)
    const failure = command => pardnerFailure(['client', ...command, '--data', bob.directory])
    assert.equal((await failure([...args, bob.client.url])).code, 'HUB_UNAVAILABLE')
    assert.equal((await failure([...args.slice(0, 4), bob.client.registry.machineKey.machineId, '--url', moved.url])).code, 'HUB_PIN_UNAVAILABLE')
    assert.equal((await bob.json(listing)).contact.hubUrl, original.hubUrl)
    const command = [...args, moved.url, '--operation-id', 'move']
    const result = await bob.json(command)
    assert.equal(result.origin, moved.url)
    assert.deepEqual(await bob.json(command), result)
    await bob.client.stop()
    const reopened = await startClient({ directory: bob.directory, port: 0 })
    clients.push(reopened)
    const { contact } = await bob.json(listing)
    assert.equal(contact.route.origin, moved.url)
    assert.equal(contact.route.manual, true)
    assert.equal(contact.hub, hub)
    const runtime = await reopened.runtime(reopened.project(project.id))
    await wait(async () => {
      const status = await runtime.request('/automerge/status')
      return status.hubConnected && !status.syncPending
    })
    const hosted = await moved.runtime(moved.project(project.id))
    assert.equal((await hosted.request('/automerge/doc')).doc.tasks[saved.result.taskId].title, 'In transit')
    assert.ok(await reopened.remote(reopened.project(project.id), '/people'))
  } finally {
    for (const client of clients.reverse()) await client.stop()
    await rm(root, { recursive: true, force: true })
  }
})
