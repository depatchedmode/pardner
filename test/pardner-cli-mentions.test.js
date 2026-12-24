import { it } from 'node:test'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { startClient } from '../lib/client-service.js'
import * as A from '@automerge/automerge'
import { annotateRequests } from '../lib/cli.js'
import { Workspace } from '../lib/workspace.js'
import { plain } from '../lib/workspace-schema.js'
import { board, run } from '../support/activity-fixture.js'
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
    // A task assigned on the hub's machine wakes the agent waiting on its own, with no message.
    const idle = await watch((await run(['status'])).boardVersion)
    await alice.call(`/projects/${project.id}/api/automerge/operations`, { type: 'task.update', operationId: 'assign',
      payload: { taskId, updates: { assignee: grant.actorId }, expectedRevisions: { assignee: [created.operationId] } } })
    const assigned = await idle.output
    assert.equal(assigned.code, 0, assigned.stdout + assigned.stderr)
    assert.deepEqual(assigned.result.events, [{ type: 'assigned', actorId: project.actorId, task: { id: taskId, title: 'Durable agent inbox', veinIds: [], state: 'open' } }])
    assert.equal((await run(['mentions', 'pending'])).mentions.length, 0, 'an assignment is not a delivery')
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
      line: `Request ${requestId.slice(8, 16)}, open for reviewer` })
    assert.equal(open[requestId].deliveryState, 'pending')
    assert.ok(!Object.hasOwn(open[plain.result.commentId], 'request'), 'a plain mention is not a request')

    await run(['todo', 'complete', requestId], 'alice')
    const completion = (await run(['show', taskId], 'reviewer')).comments.find(comment => comment.id === requestId).todo.completion
    const closed = await pending()
    assert.equal(closed[requestId].deliveryState, 'pending', 'completing a to-do acknowledges no mention')
    assert.deepEqual(closed[requestId].request, { id: requestId, open: false, assignee: 'reviewer', closedBy: 'alice', closedAt: completion.timestamp, completions: [completion],
      line: `Request ${requestId.slice(8, 16)}, closed by alice on ${completion.timestamp.slice(0, 10)}` })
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

// A context read leaves out, or reads as empty, what it can't read. Read here, an unreadable completion would look like
// an open request and an unreadable assignee like a plain mention, so each says it can't tell, and the others still read.
it('says it can’t tell a mention’s request status when what it is read from can’t be read', () => {
  let { doc } = board()
  const step = request => { const result = run(doc, request); doc = result.doc; return result.event.result }
  const { taskId } = step({ type: 'task.create', payload: { title: 'Review' } })
  const todo = text => step({ type: 'todo.add', payload: { taskId, to: 'alice', text } }).commentId
  const [done, open, odd] = [todo('Check the notes'), todo('Check the logs'), todo('Check the dates')]
  const plainComment = step({ type: 'comment.add', payload: { taskId, text: 'Thanks @bob' } }).commentId
  for (const commentId of [done, odd]) step({ type: 'todo.complete', payload: { commentId } })
  const mentions = [done, open, odd, plainComment].map(commentId => ({ id: `mention-${commentId}`, taskId, commentId, deliveryState: 'pending' }))
  const annotate = source => annotateRequests(mentions, id => new Workspace({ handle: { doc: () => source }, replicaId: 'replica-test', workspaceId: plain(source.workspaceId) }).taskContext(id))
  const statuses = async source => (await annotate(source)).map(item => item.request === undefined ? 'plain' : item.request.open === null ? 'unknown' : item.request.open ? 'open' : 'closed')
  const damaged = edit => A.change(A.clone(doc), edit)

  return (async () => {
    assert.deepEqual(await statuses(doc), ['closed', 'open', 'closed', 'plain'])
    // The completion of `done` holds an actor that isn't text: it can't be read, so `done` can't be told; the rest can.
    assert.deepEqual(await statuses(damaged(draft => { draft.todoCompletions[done].actorId = 7 })), ['unknown', 'open', 'closed', 'plain'])
    // The assignee of `open` isn't text: read as no assignee, it would look like a plain mention.
    assert.deepEqual(await statuses(damaged(draft => { draft.comments[open].assignedTo = 7 })), ['closed', 'unknown', 'closed', 'plain'])
    // While the completions map can't be read, no to-do's status can be told; a plain mention doesn't depend on it.
    const lost = await annotate(damaged(draft => { draft.todoCompletions = 'gone' }))
    assert.deepEqual(lost.map(item => item.request?.open), [null, null, null, undefined])
    assert.match(lost[0].request.line, /^Can’t tell whether this mention is a request: the board’s todoCompletions is/)
    // While the comments map can't be read, none of them can be told, the plain mention included.
    assert.deepEqual(await statuses(damaged(draft => { draft.comments = 'gone' })), ['unknown', 'unknown', 'unknown', 'unknown'])
  })()
})

it('says a closed request’s date in UTC, and an unreadable completion time in words', async () => {
  const mention = { id: 'mention-a', taskId: 'task-a', commentId: 'comment-a1b2c3d4e5f6' }
  const closedAt = timestamp => ({ comments: [{ id: 'comment-a1b2c3d4e5f6', todo: { assignee: 'reviewer', completion: { actorId: 'reviewer', timestamp } } }] })
  const [late] = await annotateRequests([mention], async () => closedAt('2026-11-01T23:59:00-08:00'))
  assert.equal(late.request.line, 'Request a1b2c3d4, closed by reviewer on 2026-11-02')
  assert.equal(late.request.closedAt, '2026-11-01T23:59:00-08:00')
  const both = closedAt('2026-11-02T12:00:00Z')
  const { todo } = both.comments[0]
  todo.completions = [todo.completion, { actorId: 'bob', timestamp: '2026-11-03T12:00:00Z' }]
  const [merged] = await annotateRequests([mention], async () => both)
  assert.equal(merged.request.line, 'Request a1b2c3d4, closed by reviewer on 2026-11-02 and bob on 2026-11-03')
  assert.deepEqual(merged.request.completions, todo.completions)
  const [odd] = await annotateRequests([mention], async () => closedAt('soon'))
  assert.equal(odd.request.line, 'Request a1b2c3d4, closed by reviewer on an unreadable date')
})
