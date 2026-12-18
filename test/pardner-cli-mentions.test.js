import { it } from 'node:test'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { startClient } from '../lib/client-service.js'
import { annotateRequests } from '../lib/cli.js'
import { cli, startCliService } from '../support/cli-resources.js'
import { joinApproved } from '../support/enrollment.js'
import { sameComputerRoute } from '../support/client-workspace.js'

async function participant(root, name) {
  const directory = join(root, name.toLowerCase())
  // An explicit loopback route: the Human invitations here are used by another client on this computer (#162).
  const client = await startClient({ directory, ...await sameComputerRoute(), deviceName: `${name} laptop`, gitDirectory: root })
  const token = client.registry.read().operatorToken
  const call = async (path, body) => {
    const response = await fetch(`${client.url}/pardner/client/v1${path}`, { method: body === undefined ? 'GET' : 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) })
    const result = await response.json()
    assert.equal(response.status, 200, `${name} ${path}: ${JSON.stringify(result)}`)
    return result
  }
  await call('/identity', { name, email: `${name.toLowerCase()}@example.test`, operationId: 'identity' })
  return { client, call, directory }
}

it('claims, releases, and acknowledges hub deliveries through a joined machine’s agent CLI', { timeout: 60000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'pardner-cli-delivery-'))
  let alice, bob
  try {
    alice = await participant(root, 'Alice')
    bob = await participant(root, 'Bob')
    const { project } = await alice.call('/projects', { name: 'Agent inbox', operationId: 'create' })
    const { invitation } = await alice.call(`/projects/${project.id}/invites`, { purpose: 'human', operationId: 'invite-bob' })
    await joinApproved({ join: body => bob.call('/join', body), approver: alice.call, invitation, operationId: 'join' })
    // Bob's agent runs on Bob's machine; its delivery calls reach the hub as requests signed by Bob's machine key.
    const grantFile = join(bob.directory, 'agent.json')
    const granted = await cli(bob.directory, ['client', 'agent-grant', '--project', project.id, '--output-file', grantFile])
    assert.equal(granted.code, 0, granted.stdout + granted.stderr)
    const grant = JSON.parse(await readFile(grantFile, 'utf8'))
    const run = async args => {
      const output = await cli(bob.directory, [...args, '--token-file', grantFile])
      assert.equal(output.code, 0, output.stdout + output.stderr)
      return output.result
    }
    const created = await alice.call(`/projects/${project.id}/api/automerge/operations`, { type: 'task.create', operationId: 'task', payload: { title: 'Durable agent inbox' } })
    const taskId = created.result.taskId
    let handle
    while (!handle) {
      handle = (await alice.call(`/projects/${project.id}`)).actors.find(actor => actor.id === grant.actorId)?.handle
      if (!handle) await delay(50)
    }
    const watch = async (boardVersion, timeout = ['--timeout', '8']) => {
      const incoming = once(bob.client.server, 'request', { signal: AbortSignal.timeout(5000) })
      const output = cli(bob.directory, ['wait', '--after', boardVersion, ...timeout, '--token-file', grantFile])
      output.catch(() => {})
      const [request] = await incoming
      assert.equal(request.url, `/pardner/client/v1/projects/${project.id}/api/automerge/wait`)
      return { output }
    }
    const connected = await watch((await run(['status'])).boardVersion)
    await alice.call(`/projects/${project.id}/api/automerge/operations`, { type: 'comment.add', operationId: 'mention', payload: { taskId, text: `@${handle} please work on this` } })
    const notified = await connected.output
    assert.equal(notified.code, 0, notified.stdout + notified.stderr)
    assert.equal(notified.result.events[0].mention.toActorId, grant.actorId)
    const deadline = Date.now() + 10000
    let pending = await run(['mentions', 'pending'])
    while (!pending.mentions.length && Date.now() < deadline) { await delay(50); pending = await run(['mentions', 'pending']) }
    assert.equal(pending.mentions.length, 1)
    assert.deepEqual(notified.result.events.map(event => event.mention.id), [pending.mentions[0].id])
    const claim = await run(['mentions', 'claim-next', '--request-id', 'first-claim'])
    assert.equal(claim.claimed, true)
    assert.equal((await run(['mentions', 'pending'])).mentions.length, 0)
    assert.equal((await run(['mentions', 'claim-next', '--request-id', 'first-claim'])).claimToken, claim.claimToken)
    assert.equal((await run(['mentions', 'claim-next', '--request-id', 'competing-claim'])).claimed, false)
    const released = await run(['mentions', 'release', claim.mention.id, '--claim-token', claim.claimToken])
    assert.equal(released.released, true)
    assert.equal((await run(['mentions', 'pending'])).mentions.length, 1)
    assert.equal((await run(['mentions', 'release', claim.mention.id, '--claim-token', claim.claimToken])).replayed, true)
    const retry = await run(['mentions', 'claim-next', '--request-id', 'second-claim'])
    assert.notEqual(retry.claimToken, claim.claimToken)
    const stale = await cli(bob.directory, ['mentions', 'ack', claim.mention.id, '--claim-token', claim.claimToken, '--token-file', grantFile])
    assert.equal(stale.result.error.code, 'STALE_CLAIM')
    assert.equal((await run(['mentions', 'ack', retry.mention.id, '--claim-token', retry.claimToken])).acknowledged, true)
    assert.equal((await run(['mentions', 'pending'])).mentions.length, 0)
    // Without the hub, new leases are unavailable and say so; accepted work continues and saves locally.
    await alice.client.stop(); alice = null
    const unavailable = await cli(bob.directory, ['mentions', 'claim-next', '--request-id', 'offline-claim', '--token-file', grantFile])
    assert.equal(unavailable.result.error.code, 'HUB_UNAVAILABLE')
    const progress = await run(['comment', taskId, 'Accepted work continues while offline'])
    assert.equal(progress.savedLocally, true)
    assert.equal(progress.syncPending, true)
    const context = await run(['show', taskId])
    assert.ok(context.comments.some(comment => comment.content === 'Accepted work continues while offline'))

    const mismatch = await cli(bob.directory, ['wait', '--actor', project.actorId, '--after', context.boardVersion, '--timeout', '1', '--token-file', grantFile])
    assert.equal(mismatch.code, 1)
    assert.equal(mismatch.result.error.code, 'ACTOR_MISMATCH')
    const offline = await watch(context.boardVersion)
    const offlineMention = await bob.call(`/projects/${project.id}/api/automerge/operations`, {
      type: 'comment.add', operationId: 'offline-mention', payload: { taskId, text: `@${handle} saved on this replica` },
    })
    assert.equal(offlineMention.savedLocally, true)
    assert.equal(offlineMention.syncPending, true)
    const offlineAnswer = await offline.output
    assert.equal(offlineAnswer.code, 0, offlineAnswer.stdout + offlineAnswer.stderr)
    assert.deepEqual(offlineAnswer.result.events.map(event => event.mention.id), offlineMention.result.mentionIds)
    assert.equal((await run(['status'])).boardVersion, offlineAnswer.result.boardVersion)

    const whenStopping = await watch(offlineAnswer.result.boardVersion, [])
    await bob.client.stop()
    const stopped = await whenStopping.output
    assert.equal(stopped.code, 1)
    assert.equal(stopped.result.error.code, 'SERVICE_STOPPING')
  } finally {
    await bob?.client.stop()
    await alice?.client.stop()
    await rm(root, { recursive: true, force: true })
  }
})

it('says whether the request behind each pending mention is open, and leaves the mention pending once its to-do is completed', { timeout: 60000 }, async () => {
  const directory = await mkdtemp(join(tmpdir(), 'pardner-cli-requests-'))
  const service = await startCliService(directory)
  const run = async (args, actor) => {
    const output = await cli(directory, [...args, '--actor', actor])
    assert.equal(output.code, 0, output.stdout + output.stderr)
    return output.result
  }
  try {
    for (const [id, kind] of [['alice', 'human'], ['builder', 'agent'], ['reviewer', 'agent']]) await run(['actors', 'register', id, '--handle', id, '--kind', kind], 'alice')
    const { result: { taskId } } = await run(['task', 'create', '--title', 'Release evidence'], 'alice')
    const asked = await run(['todo', 'add', taskId, '--to', 'reviewer', '--message', 'Check the logs'], 'builder')
    const plain = await run(['comment', taskId, '@reviewer the logs are attached'], 'alice')
    const [requestId] = (await run(['todos'], 'reviewer')).todos.map(todo => todo.id)
    assert.equal(requestId, asked.result.commentId)
    const pending = async () => {
      const { mentions } = await run(['mentions', 'pending'], 'reviewer')
      return Object.fromEntries(mentions.map(mention => [mention.commentId, mention]))
    }

    const open = await pending()
    assert.deepEqual(Object.keys(open).sort(), [requestId, plain.result.commentId].sort())
    assert.deepEqual(open[requestId].request, { id: requestId, open: true, assignee: 'reviewer',
      line: `Request ${requestId.slice(8, 16)}, open until reviewer completes it` })
    assert.equal(open[requestId].deliveryState, 'pending')
    assert.ok(!Object.hasOwn(open[plain.result.commentId], 'request'), 'a plain mention is not a request')

    await run(['todo', 'complete', requestId], 'reviewer')
    const completion = (await run(['show', taskId], 'reviewer')).comments.find(comment => comment.id === requestId).todo.completion
    const closed = await pending()
    assert.equal(closed[requestId].deliveryState, 'pending', 'completing a to-do acknowledges no mention')
    assert.deepEqual(closed[requestId].request, { id: requestId, open: false, assignee: 'reviewer', closedAt: completion.timestamp,
      line: `Request ${requestId.slice(8, 16)}, closed by reviewer on ${completion.timestamp.slice(0, 10)}` })
    const { request: _request, ...delivery } = closed[requestId]
    const { request: _open, ...before } = open[requestId]
    assert.deepEqual(delivery, before, 'the mention itself is as the ledger gives it')
    assert.ok(!Object.hasOwn(closed[plain.result.commentId], 'request'))
  } finally {
    await service.stop()
    await rm(directory, { recursive: true, force: true })
  }
})

it('says per mention when it cannot read the comment behind it, rather than guessing whether a request is open', async () => {
  const mention = (id, taskId, commentId) => ({ id, taskId, commentId, toActorId: 'reviewer', deliveryState: 'pending' })
  const reads = []
  const readTask = async taskId => {
    reads.push(taskId)
    if (taskId === 'task-missing') throw Object.assign(new Error('Unknown task "task-missing"'), { code: 'NOT_FOUND' })
    return { comments: [{ id: 'comment-plain', taskId }] }
  }
  const mentions = [mention('mention-a', 'task-missing', 'comment-a'), mention('mention-b', 'task-missing', 'comment-b'),
    mention('mention-c', 'task-here', 'comment-gone'), mention('mention-d', 'task-here', 'comment-plain')]
  const annotated = await annotateRequests(mentions, readTask)
  assert.deepEqual(reads, ['task-missing', 'task-here'], 'each task is read once')
  const unread = reason => ({ id: null, open: null, unreadable: reason, line: `Can’t tell whether this mention is a request: ${reason}` })
  assert.deepEqual(annotated.map(item => item.request), [
    unread('Task task-missing can’t be read here: Unknown task "task-missing"'),
    unread('Task task-missing can’t be read here: Unknown task "task-missing"'),
    unread('Comment comment-gone isn’t readable on this replica’s copy of task task-here'),
    undefined,
  ])
  assert.deepEqual(annotated.map(({ request: _request, ...item }) => item), mentions)
})
