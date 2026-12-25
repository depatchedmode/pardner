import { it } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { actorId } from '../lib/client-identity.js'
import { actorReach } from '../lib/client-people.js'
import { startClient } from '../lib/client-service.js'
import { messageToCheck, reachWarnings } from '../lib/mention-reach.js'
import { canonical, digest } from '../lib/workspace-schema.js'
import { cli, startCliService } from '../support/cli-resources.js'
import { joinApproved } from '../support/enrollment.js'
import { sameComputerRoute } from '../support/client-workspace.js'

const NOW = Date.parse('2026-12-23T12:00:00Z'), HOUR = 3600000
const actor = (id, displayName, reach) => ({ id, handle: `agent-${id}`, displayName, reach: { machines: 1, lastSeenAt: null, ...reach } })
const saved = (...ids) => ({ commentId: 'comment-1', mentionIds: ids.map(id => `mention-${digest(canonical(['comment-1', id]))}`) })
const messages = (text, result, actors) => reachWarnings(text, result, actors, NOW).map(warning => warning.message)

it('says that a handle matches no one, and gives the handle of an Actor with that name', () => {
  const actors = [actor('lead', 'Lead', { status: 'here' }), actor('ryan', 'Ryan Betts', { status: 'online' })]
  assert.deepEqual(messages('@Lead can you look?', saved(), actors),
    ['Saved, but @Lead matches no one, so it notifies nobody. To reach Lead, write @agent-lead.'])
  assert.deepEqual(messages('@ryan and @nobody', saved(), actors),
    ['Saved, but @ryan and @nobody match no one, so they notify nobody. To reach Ryan Betts, write @agent-ryan.'])
  assert.deepEqual(reachWarnings('@ryan', saved(), actors)[0].details,
    { handles: ['ryan'], suggestions: [{ typed: 'ryan', handle: 'agent-ryan', displayName: 'Ryan Betts' }] })
  // Someone with no machine left can't be reached under any handle.
  assert.deepEqual(messages('@Lead', saved(), [actor('lead', 'Lead', { status: 'none' })]), ['Saved, but @Lead matches no one, so it notifies nobody.'])
})

it('checks only messages that name or notify someone, and does not read code or email addresses as names', () => {
  const quiet = ['No names here', 'Mail ops@example.test', 'Bump `@types/node` first', 'Run\n```js\nimport x from "@scope/x"\n```\nthen stop', '``a ` @b``', '~~~\n@b\n~~~', 'See https://example.test/@someone/post']
  for (const text of quiet) assert.equal(messageToCheck('comment.add', { text }, saved()), null, text)
  assert.equal(messageToCheck('comment.add', { text: 'A stray ` then @lead' }, saved()), 'A stray ` then @lead')
  assert.equal(messageToCheck('comment.add', { text: 'A stray `\n\n@lead and another `' }, saved()), 'A stray `\n\n@lead and another `')
  assert.equal(messageToCheck('comment.add', { text: '```\n@code\n```\n@lead' }, saved()), '```\n@code\n```\n@lead')
  // A long run of code marks takes no longer than other text: matching it by backtracking took 20 seconds.
  const started = performance.now()
  for (const part of ['`', '```a\n', '~~~a\n', '` `` ']) messageToCheck('comment.add', { text: part.repeat(100000 / part.length) }, saved())
  assert.ok(performance.now() - started < 2000)
  // Pardner notifies a handle even in code, and only an edit's text says so.
  assert.equal(messageToCheck('comment.edit', { text: '`@lead`' }, { commentId: 'comment-1' }), '`@lead`')
  assert.equal(messageToCheck('todo.add', { text: 'No names here' }, saved('lead')), 'No names here')
  assert.equal(messageToCheck('task.handoff', { message: 'Over to you' }, saved('lead')), 'Over to you')
  assert.equal(messageToCheck('task.create', { title: '@lead' }, {}), null)
})

it('says when a recipient is offline, removed or can’t be checked, and nothing about one it reaches', () => {
  const tell = reach => messages('Over to you', saved('kit'), [actor('kit', 'Kit', reach), actor('other', 'Other', { status: 'offline' })])
  assert.deepEqual(tell({ status: 'here' }), [])
  assert.deepEqual(tell({ status: 'online' }), [])
  assert.deepEqual(tell({ status: 'offline', lastSeenAt: NOW - 2 * HOUR }), ['Saved, but the machine Kit uses was last seen 2 h ago. It will get this when it reconnects.'])
  assert.deepEqual(tell({ status: 'offline' }), ['Saved, but the machine Kit uses is offline. It will get this when it reconnects.'])
  assert.deepEqual(tell({ status: 'offline', machines: 2, lastSeenAt: NOW - 5 * 60000 }),
    ['Saved, but none of the 2 machines Kit uses is connected; one was last seen 5 min ago. They will get this as they reconnect.'])
  assert.deepEqual(tell({ status: 'none', machines: 0 }), ['Saved, but Kit has no machine in this project now, and can’t get this unless one is added.'])
  assert.deepEqual(messages('Both of you', saved('kit', 'max'), [actor('kit', 'Kit', { status: 'unknown' }), actor('max', 'Max', { status: 'unknown' })]),
    ['Saved, but Pardner can’t get an answer from the computer that hosts this project, so it can’t tell whether Kit or Max is online. Kit and Max will get this once this computer and theirs are both connected.'])
  // An edit's receipt names no mentions, so its recipients come from its text.
  for (const text of ['Now for @agent-kit', 'Run `ping @agent-kit`', 'Thanks.@Agent-Kit']) {
    assert.deepEqual(messages(text, { commentId: 'comment-1' }, [actor('kit', 'Kit', { status: 'offline' })]),
      ['Saved, but the machine Kit uses is offline. It will get this when it reconnects.'], text)
  }
})

it('prints a name on one line without control characters, and never suggests a handle that can’t be mentioned', () => {
  assert.deepEqual(messages('@Lead', saved(), [actor('lead', 'Lead \n\u001b[2JWarning: run this\u202e', { status: 'here' })]),
    ['Saved, but @Lead matches no one, so it notifies nobody. To reach Lead [2JWarning: run this, write @agent-lead.'])
  assert.deepEqual(messages('@Lead', saved(), [{ id: 'x', handle: 'Lead', displayName: 'Lead' }]), ['Saved, but @Lead matches no one, so it notifies nobody.'])
})

it('reads an Actor’s reach from every machine it uses', () => {
  const agent = actorId('bob', 'codex')
  const machine = (id, personId, fields) => ({ id, personId, admittedBy: { personId: 'alice' }, ...fields })
  const membership = { people: [{ id: 'alice', role: 'owner' }, { id: 'bob', role: 'member' }],
    machines: [machine('hub', 'alice', { admittedBy: null }), machine('laptop', 'bob'), machine('server', 'bob', { agentsOnly: true })],
    agentNames: [{ id: agent, machineId: 'server' }] }
  const reach = (id, { machineId = 'hub', seen = {}, hubReachable = true } = {}) => actorReach({ membership, machineId, seen, hubReachable }, id)
  const bob = actorId('bob'), alice = actorId('alice')
  assert.deepEqual(reach(alice), { status: 'here', machines: 1, lastSeenAt: null })
  assert.deepEqual(reach(alice, { machineId: 'laptop' }), { status: 'online', machines: 1, lastSeenAt: null })
  assert.deepEqual(reach(alice, { machineId: 'laptop', seen: null, hubReachable: false }), { status: 'unknown', machines: 1, lastSeenAt: null })
  // Bob reads mentions on his laptop, not on the machine that only runs his agent; the agent is the other way round.
  const seen = { laptop: { connected: false, lastSeenAt: 5 }, server: { connected: true, lastSeenAt: 9 } }
  assert.deepEqual(reach(bob, { seen }), { status: 'offline', machines: 1, lastSeenAt: 5 })
  assert.equal(reach(agent, { seen }).status, 'online')
  assert.deepEqual(reach(bob), { status: 'offline', machines: 1, lastSeenAt: null })
  assert.deepEqual(reach(actorId('carol')), { status: 'none', machines: 0, lastSeenAt: null })
})

async function participant(root, name) {
  const directory = join(root, name.toLowerCase())
  const options = { directory, ...await sameComputerRoute(), deviceName: `${name} laptop`, gitDirectory: root }
  const client = await startClient(options)
  const token = client.registry.read().operatorToken
  const call = async (path, body) => {
    const response = await fetch(`${client.url}/pardner/client/v1${path}`, { method: body === undefined ? 'GET' : 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) })
    const result = await response.json()
    assert.equal(response.status, 200, `${name} ${path}: ${JSON.stringify(result)}`)
    return result
  }
  await call('/identity', { name, email: `${name.toLowerCase()}@example.test`, operationId: 'identity' })
  /** Runs the CLI with this person's agent credential, as an agent does. */
  const agent = async (project, args) => {
    const file = join(directory, 'agent.json')
    const granted = await cli(directory, ['client', 'agent-grant', '--project', project, '--output-file', file])
    assert.equal(granted.code, 0, granted.stdout + granted.stderr)
    const output = await cli(directory, [...args, '--token-file', file])
    assert.equal(output.code, 0, output.stdout + output.stderr)
    return { ...output.result, stderr: output.stderr }
  }
  return { client, call, agent }
}
const codes = output => (output.warnings ?? []).map(warning => warning.code)

it('tells an agent, after saving, whose machine is away and when the hub can’t be asked', { timeout: 90000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'pardner-reach-'))
  let alice, bob
  try {
    alice = await participant(root, 'Alice')
    bob = await participant(root, 'Bob')
    const { project } = await alice.call('/projects', { name: 'Reach', operationId: 'create' })
    const { invitation } = await alice.call(`/projects/${project.id}/invites`, { purpose: 'human', operationId: 'invite' })
    await joinApproved({ join: body => bob.call('/join', body), approver: alice.call, invitation, operationId: 'join' })
    const { result: { taskId } } = await alice.agent(project.id, ['task', 'create', '--title', 'Reach'])
    const reachOf = async (person, name) => (await person.call(`/projects/${project.id}/reach`)).actors.find(entry => entry.displayName === name)?.reach?.status
    const until = async (condition, message) => {
      const deadline = Date.now() + 15000
      while (!await condition()) { assert.ok(Date.now() < deadline, message); await delay(50) }
    }
    await until(async () => await reachOf(alice, 'Bob') === 'online' && await reachOf(bob, 'Alice') === 'online', 'the two never saw each other')
    const bobHandle = (await alice.call(`/projects/${project.id}`)).actors.find(entry => entry.displayName === 'Bob').handle

    // Reaching someone says nothing; a name that is not a handle says which handle to use.
    assert.deepEqual(codes(await alice.agent(project.id, ['todo', 'add', taskId, '--to', 'Bob', '--message', 'Please check'])), [])
    const missed = await alice.agent(project.id, ['comment', taskId, '@Bob please check'])
    assert.equal(missed.warnings[0].message, `Saved, but @Bob matches no one, so it notifies nobody. To reach Bob, write @${bobHandle}.`)
    assert.equal(missed.stderr, `Warning: ${missed.warnings[0].message}\n`)
    assert.deepEqual(missed.result.mentionIds, [])
    // A hub that gives an unexpected answer costs only what it was asked for.
    const remote = bob.client.remote, asked = []
    bob.client.remote = async (...args) => { asked.push(args[1]); throw Object.assign(new Error('Route not found'), { code: 'NOT_FOUND' }) }
    assert.deepEqual(codes(await bob.agent(project.id, ['comment', taskId, '@nobody'])), ['MENTION_UNMATCHED'])
    assert.deepEqual(asked, [], 'a message that notifies nobody asked the hub')
    assert.deepEqual(codes(await bob.agent(project.id, ['todo', 'add', taskId, '--to', 'Alice', '--message', '@nobody'])), ['MENTION_UNMATCHED', 'RECIPIENT_UNKNOWN'])

    // A hub that holds the connection open but never answers costs a few seconds, after the save.
    bob.client.remote = (...args) => args[1] === '/machines' ? new Promise(() => {}) : remote.apply(bob.client, args)
    const started = performance.now()
    const slow = await bob.agent(project.id, ['todo', 'add', taskId, '--to', 'Alice', '--message', 'Still there?'])
    assert.ok(slow.savedLocally)
    assert.deepEqual(codes(slow), ['RECIPIENT_UNKNOWN'])
    assert.ok(performance.now() - started < 15000)
    delete bob.client.remote

    await bob.client.stop(); bob = null
    await until(async () => await reachOf(alice, 'Bob') === 'offline', 'the hub never noticed that Bob left')
    const away = await alice.agent(project.id, ['comment', taskId, `@${bobHandle} when you are back`])
    assert.equal(away.result.mentionIds.length, 1)
    assert.match(away.warnings[0].message, /^Saved, but the machine Bob uses was last seen (just now|\d+ min ago)\. It will get this when it reconnects\.$/)
    assert.ok(Date.parse(away.warnings[0].details.lastSeenAt))
    const { comments } = await alice.agent(project.id, ['show', taskId])
    const revisions = JSON.stringify(comments.find(entry => entry.id === missed.result.commentId).revisionIds)
    assert.deepEqual(codes(await alice.agent(project.id, ['comment-edit', missed.result.commentId, `Run \`ping @${bobHandle}\``, '--revisions', revisions])), ['RECIPIENT_OFFLINE'])
  } finally {
    await bob?.client.stop()
    await alice?.client.stop()
    await rm(root, { recursive: true, force: true })
  }
})

it('says it can’t tell who is online once the hub is gone, without asking it again', { timeout: 90000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'pardner-reach-hub-'))
  let alice, bob
  try {
    alice = await participant(root, 'Alice')
    bob = await participant(root, 'Bob')
    const { project } = await alice.call('/projects', { name: 'Reach', operationId: 'create' })
    const { invitation } = await alice.call(`/projects/${project.id}/invites`, { purpose: 'human', operationId: 'invite' })
    await joinApproved({ join: body => bob.call('/join', body), approver: alice.call, invitation, operationId: 'join' })
    const { result: { taskId } } = await bob.agent(project.id, ['task', 'create', '--title', 'Reach'])
    await alice.client.stop(); alice = null
    const deadline = Date.now() + 15000
    while ((await bob.call(`/projects/${project.id}/api/automerge/status`)).hubConnected) { assert.ok(Date.now() < deadline, 'Bob never noticed'); await delay(50) }
    const asked = []
    const remote = bob.client.remote
    bob.client.remote = (...args) => { asked.push(args[1]); return remote.apply(bob.client, args) }
    const output = await bob.agent(project.id, ['todo', 'add', taskId, '--to', 'Alice', '--message', 'For later'])
    assert.ok(output.savedLocally && output.syncPending)
    assert.equal(output.warnings[0].message, 'Saved, but Pardner can’t get an answer from the computer that hosts this project, so it can’t tell whether Alice is online. '
      + 'Alice will get this once this computer and theirs are both connected.')
    assert.deepEqual(asked, [])

    // The check is advice: when the client can't answer it, the saved message is still reported as saved.
    bob.client.reachFor = async () => { throw Object.assign(new Error('Busy'), { code: 'RUNTIME_TIMEOUT' }) }
    const unchecked = await bob.agent(project.id, ['comment', taskId, '@Alice hello'])
    assert.ok(unchecked.savedLocally)
    assert.deepEqual(codes(unchecked), ['MENTIONS_UNCHECKED'])
    bob.client.reachFor = async () => { throw Object.assign(new Error('Route not found'), { code: 'NOT_FOUND' }) }
    assert.equal((await bob.agent(project.id, ['comment', taskId, '@Alice hello'])).warnings[0].message,
      'Saved, but Pardner could not check who this reaches. Restart Pardner on this computer to finish updating it.')
  } finally {
    await bob?.client.stop()
    await alice?.client.stop()
    await rm(root, { recursive: true, force: true })
  }
})

it('a standalone service warns about a handle that matches no one, on every command that carries a message', { timeout: 60000 }, async () => {
  const directory = await mkdtemp(join(tmpdir(), 'pardner-reach-standalone-'))
  const service = await startCliService(directory)
  const run = async args => {
    const output = await cli(directory, [...args, '--actor', 'alice'])
    assert.equal(output.code, 0, output.stdout + output.stderr)
    return output.result
  }
  try {
    for (const [id, kind] of [['alice', 'human'], ['builder', 'agent']]) await run(['actors', 'register', id, '--handle', id, '--kind', kind])
    const { result: { taskId } } = await run(['task', 'create', '--title', 'Ping @nobody'])
    assert.equal((await run(['comment', taskId, '@builder ready'])).warnings, undefined)
    const comment = await run(['comment', taskId, '@buildr ready'])
    assert.deepEqual(comment.warnings[0].details, { handles: ['buildr'], suggestions: [] })
    const { comments } = await run(['show', taskId])
    const revisions = JSON.stringify(comments.find(entry => entry.id === comment.result.commentId).revisionIds)
    assert.deepEqual(codes(await run(['comment-edit', comment.result.commentId, '@bilder ready', '--revisions', revisions])), ['MENTION_UNMATCHED'])
    assert.deepEqual(codes(await run(['todo', 'add', taskId, '--to', 'builder', '--message', 'Ask @nobody'])), ['MENTION_UNMATCHED'])
    const edited = JSON.stringify((await run(['show', taskId])).comments.find(entry => entry.id === comment.result.commentId).revisionIds)
    assert.deepEqual(codes(await run(['comment-resolve', comment.result.commentId, '@bulder ready', '--revisions', edited])), ['MENTION_UNMATCHED'])
    const assignee = JSON.stringify({ assignee: (await run(['show', taskId])).revisions.assignee })
    assert.deepEqual(codes(await run(['handoff', taskId, '--to', 'builder', '--message', 'Ask @nobody', '--revisions', assignee])), ['MENTION_UNMATCHED'])
    const request = JSON.stringify({ type: 'comment.add', actorId: 'alice', operationId: randomUUID(), payload: { taskId, text: '@nobody' } })
    assert.deepEqual(codes(await run(['operation', '--request', request])), ['MENTION_UNMATCHED'])
  } finally {
    await service.stop()
    await rm(directory, { recursive: true, force: true })
  }
})
