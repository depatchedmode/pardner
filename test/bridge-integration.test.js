import { it } from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdtemp, rm, mkdir, realpath, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { setTimeout as delay } from 'node:timers/promises'
import AutomergeSyncServer from '../automerge-sync-server.js'
import { AgentBridge, BridgeSource, bridgeConfig, openBridgeInbox, runBridgeCommand } from '../lib/agent-bridge.js'
import { acquireStorageLease } from '../lib/storage-lease.js'
import { withWorkspaceServer } from '../support/workspace-test.js'
import { startClient } from '../lib/client-service.js'
import { projectPaths } from '../lib/client-proxy.js'
import { admitMembers, replicaRuntime } from '../support/machines.js'

async function eventually(check, timeout = 5000) {
  const deadline = Date.now() + timeout
  while (!await check()) {
    assert.ok(Date.now() < deadline, 'Bridge did not reach the expected state')
    await delay(10)
  }
}

// A bridge on a machine that joined a project runs through its client (the client project test below); its delivery
// leases reach the hub as requests signed by that machine (test/pardner-cli-mentions.test.js).
for (const mode of ['co-worktree', 'co-host']) {
  it(`dispatches a real handoff through the local subscription in ${mode} topology`, { timeout: 15000 }, () => withWorkspaceServer(async ({ server, directory, create, context, operation }) => {
    const root = await mkdtemp(join(tmpdir(), 'pardner-bridge-integration-'))
    let replica, bridge, inbox
    try {
      const local = server, dataDirectory = directory
      await writeFile(join(dataDirectory, 'connection.json'), JSON.stringify({ httpUrl: `http://127.0.0.1:${local.httpPort}`, token: 'test-token' }), { mode: 0o600 })
      const taskId = await create()
      const worktree = mode === 'co-worktree' ? root : join(root, 'agent-worktree')
      await mkdir(worktree, { recursive: true })
      const config = { workspaceId: local.store.manifest.workspaceId, replicaId: local.store.manifest.replicaId,
        dataDirectory, inboxDirectory: join(root, 'bridge'), mappings: [{
          actorId: 'builder', enabled: true, adapter: 'codex-app-server', sessionOwner: 'bridge',
          expectedPolicy: { approvalPolicy: 'on-request', approvalsReviewer: 'user', sandbox: { type: 'readOnly' } },
          endpoint: 'ws://127.0.0.1:9001', threadId: 'dedicated-thread', worktree: await realpath(worktree),
          allowedTaskIds: [taskId], allowedFromActorIds: ['alice'],
        }] }
      inbox = await openBridgeInbox(config)
      const harness = new EventEmitter()
      const calls = []
      harness.availability = async () => 'ready'
      harness.dispatch = async (mapping, prompt) => { calls.push({ mapping, prompt }); return `turn-${calls.length}` }
      harness.reconcile = async () => null
      harness.close = () => {}
      const source = new BridgeSource(config)
      // The long fallback interval establishes that notifications drive healthy dispatch.
      bridge = new AgentBridge({ config, inbox, source, adapterFactory: () => harness, retryMs: 60000 })
      await bridge.start()
      await eventually(() => source.socket?.readyState === 1)
      const { revisions } = await context(taskId)
      const began = performance.now()
      const result = await operation('task.handoff', { taskId, to: 'builder', message: 'Review the bounded task',
        expectedRevisions: { assignee: revisions.assignee } })
      assert.equal(result.success, true)
      assert.notEqual(result.requestId, result.operationId, 'Schema5 receipt distinguishes the retry key from stored revision identity')
      await eventually(() => calls.length === 1, 2000)
      assert.ok(performance.now() - began < 2000)
      assert.equal(inbox.rows()[0].state, 'accepted')
      assert.equal(inbox.rows()[0].mention.operationId, result.operationId)
      const delivered = JSON.parse(calls[0].prompt.split('\n\n').at(-1))
      assert.equal(delivered.context.comments.find(comment => comment.id === delivered.mention.commentId).revisionId, result.operationId)
      assert.ok(Number.isFinite(inbox.rows()[0].context_persisted_at))
      assert.equal(calls[0].mapping.worktree, await realpath(worktree))
      assert.ok(calls[0].prompt.includes('Review the bounded task'))
      assert.equal((await source.pending('builder')).mentions.length, 0)
      server.broadcastDocumentUpdate(); server.broadcastDocumentUpdate()
      await bridge.wake()
      assert.equal(calls.length, 1)
      await bridge.stop()
      bridge = new AgentBridge({ config, inbox, source: new BridgeSource(config), adapterFactory: () => harness })
      await bridge.start()
      assert.equal(calls.length, 1)
    } finally {
      await bridge?.stop(); inbox?.close(); await replica?.stop()
      await rm(root, { recursive: true, force: true })
    }
  }))
}

it('dispatches a mention through a client project with an agent credential', { timeout: 30000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'pardner-bridge-client-'))
  let client, bridge, inbox
  try {
    client = await startClient({ directory: join(root, 'client'), port: 0 })
    const operator = client.registry.read().operatorToken
    const api = async (path, body) => {
      const response = await fetch(`${client.url}/pardner/client/v1${path}`, { method: body === undefined ? 'GET' : 'POST',
        headers: { Authorization: `Bearer ${operator}`, 'Content-Type': 'application/json' }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) })
      assert.equal(response.status, 200, await response.clone().text()); return response.json()
    }
    await api('/identity', { name: 'Alice', email: 'alice@example.test', operationId: 'identity' })
    const { project } = await api('/projects', { name: 'Bridge board', operationId: 'create' })
    const grant = await api(`/projects/${project.id}/agent-grant`, {})
    const credentialFile = join(root, 'agent.json')
    await writeFile(credentialFile, JSON.stringify({ ...grant, apiBase: `${client.url}${projectPaths(project.id).apiBase}` }), { mode: 0o600 })
    const operate = (type, operationId, payload) => api(`/projects/${project.id}/api/automerge/operations`, { type, operationId, payload })
    const created = await operate('task.create', 'task', { title: 'Bridge through the client' })
    const taskId = created.taskId ?? created.result?.taskId
    assert.ok(taskId, JSON.stringify(created))
    const worktree = join(root, 'agent-worktree')
    await mkdir(worktree, { recursive: true })
    const mapping = { actorId: grant.actorId, enabled: true, adapter: 'codex-app-server', sessionOwner: 'bridge',
      expectedPolicy: { approvalPolicy: 'on-request', approvalsReviewer: 'user', sandbox: { type: 'readOnly' } },
      endpoint: 'ws://127.0.0.1:9001', threadId: 'dedicated-thread', worktree, allowedTaskIds: [taskId], allowedFromActorIds: [project.actorId] }
    const path = join(root, 'bridge.json')
    await writeFile(path, JSON.stringify({ workspaceId: project.id, inboxDirectory: join(root, 'bridge'), mappings: [mapping] }))
    // The CLI's --token-file names the credential; the configuration then needs no service data directory.
    const config = await bridgeConfig(path, { credentialFile })
    assert.equal(config.credentialFile, credentialFile)
    assert.equal(config.replicaId, 'client')
    // Without the credential this is an incomplete standalone configuration; the refusal names the missing flag.
    await assert.rejects(bridgeConfig(path), { code: 'INVALID_ARGUMENT',
      message: 'Supply --token-file FILE for a client bridge, or set replicaId and dataDirectory for a standalone service bridge' })
    // An unreadable configuration is a usage refusal that names the file, not an internal error.
    const malformed = join(root, 'malformed.json')
    await writeFile(malformed, '{ workspaceId: 1 }')
    await assert.rejects(bridgeConfig(malformed, { credentialFile }), error => error.code === 'INVALID_ARGUMENT'
      && error.message.startsWith(`The bridge configuration ${malformed} must be readable JSON (`))
    await assert.rejects(bridgeConfig(join(root, 'missing.json')), error => error.code === 'INVALID_ARGUMENT'
      && error.message.includes('missing.json must be readable JSON (ENOENT'))
    await writeFile(path, JSON.stringify({ workspaceId: 'another-project', inboxDirectory: join(root, 'bridge'), mappings: [mapping] }))
    await assert.rejects(bridgeConfig(path, { credentialFile }), { code: 'WORKSPACE_MISMATCH' })
    await writeFile(path, JSON.stringify({ workspaceId: project.id, inboxDirectory: join(root, 'bridge'), mappings: [{ ...mapping, actorId: project.actorId }] }))
    await assert.rejects(bridgeConfig(path, { credentialFile }), { code: 'ACTOR_MISMATCH' })
    inbox = await openBridgeInbox(config)
    const harness = new EventEmitter(), calls = []
    Object.assign(harness, { availability: async () => 'ready', reconcile: async () => null, close() {},
      dispatch: async (target, prompt) => { calls.push({ mapping: target, prompt }); return `turn-${calls.length}` } })
    const source = new BridgeSource(config)
    assert.equal((await source.verify()).workspaceId, project.id)
    // The long fallback interval establishes that the client project socket drives dispatch.
    bridge = new AgentBridge({ config, inbox, source, adapterFactory: () => harness, retryMs: 60000 })
    await bridge.start()
    await eventually(() => source.socket?.readyState === 1)
    const handle = (await api(`/projects/${project.id}`)).actors.find(actor => actor.id === grant.actorId).handle
    const began = performance.now()
    await operate('comment.add', 'mention', { taskId, text: `@${handle} review through the client` })
    await eventually(() => calls.length === 1, 5000)
    assert.ok(performance.now() - began < 5000)
    assert.equal(inbox.rows()[0].state, 'accepted')
    assert.equal(inbox.rows()[0].mention.toActorId, grant.actorId)
    assert.ok(calls[0].prompt.includes('review through the client'))
    assert.ok(calls[0].prompt.includes(`--token-file`) && calls[0].prompt.includes(credentialFile))
    assert.ok(!calls[0].prompt.includes(grant.token), 'The credential never enters a prompt')
    assert.equal((await source.pending(grant.actorId)).mentions.length, 0)
    await bridge.stop(); bridge = null
    await writeFile(path, JSON.stringify({ workspaceId: project.id, inboxDirectory: join(root, 'bridge'), mappings: [mapping] }))
    inbox.close(); inbox = null
    const status = await runBridgeCommand('status', { config: path, 'token-file': credentialFile })
    assert.equal(status.workspaceId, project.id)
    assert.deepEqual(status.deliveries.map(row => row.state), ['accepted'])
    assert.ok(!JSON.stringify(status).includes(grant.token))
  } finally {
    await bridge?.stop(); inbox?.close(); await client?.stop()
    await rm(root, { recursive: true, force: true })
  }
})

it('configuration and CLI status require explicit authority, and reconciliation respects the process lock', async () => {
  const root = await mkdtemp(join(tmpdir(), 'pardner-bridge-config-'))
  let inbox, lease
  try {
    const config = { workspaceId: 'workspace', replicaId: 'replica', dataDirectory: join(root, 'data'), inboxDirectory: join(root, 'bridge'),
      mappings: [{ actorId: 'builder', enabled: true, adapter: 'codex-app-server', sessionOwner: 'bridge',
        expectedPolicy: { approvalPolicy: 'on-request', approvalsReviewer: 'user', sandbox: { type: 'readOnly' } },
        endpoint: 'ws://127.0.0.1:9001', threadId: 'thread', worktree: root, allowedTaskIds: ['task-one'], allowedFromActorIds: ['alice'] }] }
    const path = join(root, 'config.json')
    await writeFile(path, JSON.stringify(config))
    assert.equal((await bridgeConfig(path)).mappings[0].worktree, await realpath(root))
    inbox = await openBridgeInbox(config)
    lease = await acquireStorageLease(config.inboxDirectory)
    const status = await runBridgeCommand('status', { config: path })
    assert.deepEqual(status.deliveries, [])
    const approval = { ownerUid: 123, scope: 'fixture-scope', approvedAt: 'fixture-time' }
    inbox.saveCleanupApproval(approval)
    inbox.claim('builder')
    inbox.receive('builder', { mention: { id: 'fixture-delivery', toActorId: 'builder', taskId: 'task-one' } }, config.mappings[0])
    inbox.clearClaim('builder')
    inbox.begin('fixture-delivery', 'fixture prompt'); inbox.accept('fixture-delivery', 'fixture-turn')
    const combined = await runBridgeCommand('status', { config: path })
    assert.deepEqual(combined.cleanupApproval, approval)
    assert.ok(Number.isFinite(combined.deliveries[0].contextPersistedAt))
    inbox.revokeCleanupApproval()
    assert.equal((await runBridgeCommand('status', { config: path })).cleanupApproval, null)
    await assert.rejects(runBridgeCommand('reconcile', { config: path }),
      { code: 'STORAGE_IN_USE', message: /running bridge or bridge command holds the inbox .*; stop it before bridge reconcile$/ })
    for (const modify of [
      c => { c.mappings[0].sessionOwner = 'desktop' },
      c => { c.mappings[0].enabled = undefined },
      c => { c.mappings[0].allowedTaskIds = ['*'] },
      c => { c.mappings[0].endpoint = 'ws://remote.example' },
      c => { c.mappings.push({ ...c.mappings[0], actorId: 'reviewer' }) },
    ]) {
      const invalid = structuredClone(config); modify(invalid)
      await writeFile(path, JSON.stringify(invalid))
      await assert.rejects(bridgeConfig(path))
    }
    await assert.rejects(openBridgeInbox({ ...config, replicaId: 'other' }), { code: 'WORKSPACE_MISMATCH' })
  } finally { lease?.close(); inbox?.close(); await rm(root, { recursive: true, force: true }) }
})

it('a task missing from the local replica does not starve later context and dispatches once after sync', { timeout: 15000 }, () => withWorkspaceServer(async ({ server, create, context, operation }) => {
  const root = await mkdtemp(join(tmpdir(), 'pardner-bridge-context-'))
  let replica, bridge, inbox
  try {
    const second = await create()
    await operation('comment.add', { taskId: second, text: '@builder complete local context' })
    const secondMention = (await context(second)).mentions[0]
    const dataDirectory = join(root, 'replica')
    replica = new AutomergeSyncServer({ store: replicaRuntime(dataDirectory, await admitMembers(server.store), 0, { hub: server }),
      apiToken: 'test-token', env: {}, httpPort: 0, wsPort: 0, logger: {} })
    await replica.start()
    replica.store.adapter.disconnect()
    await writeFile(join(dataDirectory, 'connection.json'), JSON.stringify({ httpUrl: `http://127.0.0.1:${replica.httpPort}`, token: 'test-token' }))
    const first = await create()
    await operation('comment.add', { taskId: first, text: '@builder context still on the hub' })
    const firstMention = (await context(first)).mentions[0]
    const mapping = { actorId: 'builder', enabled: true, worktree: root, threadId: 'thread',
      allowedTaskIds: [first, second], allowedFromActorIds: ['alice'] }
    const config = { workspaceId: replica.store.manifest.workspaceId, replicaId: replica.store.manifest.replicaId,
      dataDirectory, inboxDirectory: join(root, 'inbox'), mappings: [mapping] }
    inbox = await openBridgeInbox(config)
    const source = new BridgeSource(config), harness = new EventEmitter(), calls = []
    Object.assign(harness, { availability: async () => 'ready', reconcile: async () => null, close() {},
      dispatch: async (_mapping, prompt) => { calls.push(JSON.parse(prompt.split('\n\n').at(-1)).mention.id); return `turn-${calls.length}` } })
    bridge = new AgentBridge({ config, inbox, source, adapterFactory: () => harness })
    // The hub can deliver a receipt before its task reaches the local replica.
    inbox.receive('builder', { mention: firstMention }, mapping)
    assert.equal((await source.doc()).tasks[first], undefined)
    await assert.rejects(source.context(firstMention), { status: 404, code: 'NOT_FOUND' })
    inbox.receive('builder', { mention: secondMention }, mapping)
    assert.deepEqual(inbox.rows().map(row => row.id), [firstMention.id, secondMention.id])
    await bridge.dispatch(mapping)
    assert.deepEqual(calls, [secondMention.id])
    const waiting = inbox.rows().find(row => row.id === firstMention.id)
    assert.equal(waiting.state, 'queued')
    assert.equal(waiting.reason, 'waiting: originating context has not arrived or the mention was withdrawn')
    await bridge.dispatch(mapping)
    assert.deepEqual(calls, [secondMention.id])
    const adapter = replica.store.adapter
    adapter.connect(adapter.peerId, adapter.peerMetadata)
    await eventually(async () => (await source.doc()).tasks[first])
    await bridge.dispatch(mapping); await bridge.dispatch(mapping)
    assert.deepEqual(calls, [secondMention.id, firstMention.id])
    assert.ok(inbox.rows().every(row => row.state === 'accepted'))
  } finally {
    await bridge?.stop(); inbox?.close(); await replica?.stop()
    await rm(root, { recursive: true, force: true })
  }
}))

it('BridgeSource.actors uses GET /automerge/actors and falls back to /automerge/doc only on 404', () => withWorkspaceServer(async ({ server, directory }) => {
  await writeFile(join(directory, 'connection.json'), JSON.stringify({ httpUrl: `http://127.0.0.1:${server.httpPort}`, token: 'test-token' }), { mode: 0o600 })
  const source = new BridgeSource({
    workspaceId: server.store.manifest.workspaceId,
    replicaId: server.store.manifest.replicaId,
    dataDirectory: directory,
    inboxDirectory: join(directory, 'unused-inbox'),
    mappings: [],
  })
  try {
    const requestedPaths = []
    const originalApi = source.api.bind(source)
    source.api = (path, ...rest) => { requestedPaths.push(path); return originalApi(path, ...rest) }

    const fast = await source.actors()
    const full = await source.doc()
    assert.deepEqual(requestedPaths, ['/automerge/actors', '/automerge/doc'])
    assert.deepEqual(fast.actors, full.actors)
    assert.equal(fast.tasks, undefined, 'fast /automerge/actors response must not fetch board tasks')

    // Simulate a legacy server without /automerge/actors returning 404.
    requestedPaths.length = 0
    source.api = (path, ...rest) => {
      requestedPaths.push(path)
      if (path === '/automerge/actors') return Promise.reject(Object.assign(new Error('Not Found'), { status: 404 }))
      return originalApi(path, ...rest)
    }
    const fallback = await source.actors()
    assert.deepEqual(requestedPaths, ['/automerge/actors', '/automerge/doc'])
    assert.deepEqual(fallback.actors, full.actors)
  } finally {
    source.close()
  }
}))
