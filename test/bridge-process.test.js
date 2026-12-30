import { it } from 'node:test'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { spawn, execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { mkdir, mkdtemp, rm, writeFile, realpath } from 'node:fs/promises'
import { createServer } from 'node:http'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { setTimeout as delay } from 'node:timers/promises'
import { WebSocketServer } from 'ws'
import { BridgeInbox } from '../lib/bridge-inbox.js'
import { withWorkspaceServer } from '../support/workspace-test.js'

const execFileAsync = promisify(execFile)

it('SIGKILL during a real CLI dispatch reports a stale bridge, even while a maintenance command holds the inbox, preserves intake and reconciles without another turn/start', { timeout: 90000 }, () => withWorkspaceServer(async ({ directory, server, create, context, operation }) => {
  const root = await mkdtemp(join(tmpdir(), 'pardner-bridge-process-'))
  const harness = new WebSocketServer({ host: '127.0.0.1', port: 0 })
  await once(harness, 'listening')
  // A service that never answers keeps a maintenance command inside source verification.
  const stalled = createServer(() => {})
  stalled.listen(0, '127.0.0.1')
  await once(stalled, 'listening')
  const children = []
  let inbox
  const turns = []
  let dispatchCount = 0
  const worktree = await realpath(root)
  harness.on('connection', socket => socket.on('message', bytes => {
    const message = JSON.parse(bytes.toString())
    if (message.id === undefined) return
    let result = {}
    if (message.method === 'thread/resume') result = { approvalPolicy: 'on-request', approvalsReviewer: 'user', sandbox: { type: 'readOnly' } }
    if (message.method === 'thread/read') result = { thread: { id: 'thread-one', cwd: worktree, status: { type: 'idle' }, turns } }
    if (message.method === 'turn/start') {
      dispatchCount++
      turns.push({ id: 'accepted-before-kill', items: [{ type: 'userMessage', content: message.params.input }] })
      // Hold the reply until the caller is killed; the harness has already accepted it.
      return
    }
    socket.send(JSON.stringify({ id: message.id, result }))
  }))
  async function stop(child, signal) {
    if (child.exitCode !== null || child.signalCode !== null) return
    const exited = once(child, 'exit'); child.kill(signal); await exited
  }
  async function eventually(check) {
    // Only finds a hang: the bridge saves to disk several times before it dispatches, which took over five seconds on a slow disk.
    const deadline = Date.now() + 30000
    while (!check()) { assert.ok(Date.now() < deadline, 'CLI bridge did not reach expected state'); await delay(10) }
  }
  try {
    const taskId = await create()
    const config = { workspaceId: server.store.manifest.workspaceId, replicaId: server.store.manifest.replicaId,
      dataDirectory: directory, inboxDirectory: join(root, 'bridge'), mappings: [{ actorId: 'builder', enabled: true,
        adapter: 'codex-app-server', sessionOwner: 'bridge', endpoint: `ws://127.0.0.1:${harness.address().port}`,
        expectedPolicy: { approvalPolicy: 'on-request', approvalsReviewer: 'user', sandbox: { type: 'readOnly' } },
        threadId: 'thread-one', worktree, allowedTaskIds: [taskId], allowedFromActorIds: ['alice'] }] }
    const configPath = join(root, 'config.json')
    await writeFile(configPath, JSON.stringify(config))
    await writeFile(join(directory, 'connection.json'), JSON.stringify({ httpUrl: `http://127.0.0.1:${server.httpPort}`, token: 'test-token' }), { mode: 0o600 })
    const { revisions } = await context(taskId)
    await operation('task.handoff', { taskId, to: 'builder', message: 'Scoped crash fixture',
      expectedRevisions: { assignee: revisions.assignee } })
    const launch = () => {
      const child = spawn(process.execPath, ['bin/pardner.js', 'bridge', 'run', '--config', configPath], { stdio: ['ignore', 'pipe', 'pipe'] })
      children.push(child); child.stdout.resume(); child.stderr.resume()
      return child
    }
    const status = async () => {
      const { stdout } = await execFileAsync(process.execPath, ['bin/pardner.js', 'bridge', 'status', '--config', configPath])
      const { states, deliveries } = JSON.parse(stdout)
      return { ...Object.fromEntries(states.map(({ scope, state }) => [scope, state])), deliveries }
    }
    const first = launch()
    await eventually(() => dispatchCount === 1)
    const live = await status()
    assert.equal(live.bridge, 'running')
    assert.equal(live.source, 'connected')
    await stop(first, 'SIGKILL')
    const killed = await status()
    assert.match(killed.bridge, /^stale: .*bridge run/)
    assert.match(killed.source, /^unknown: /)
    assert.match(killed['delivery:builder'], /^unknown: /)
    // Process death says nothing about whether the harness accepted the in-flight dispatch.
    assert.deepEqual(killed.deliveries.map(({ state, turnId, dispatchedAt }) => ({ state, turnId, dispatchedAt })),
      [{ state: 'dispatching', turnId: null, dispatchedAt: null }])
    const stalledData = join(root, 'stalled-service')
    await mkdir(stalledData)
    await writeFile(join(stalledData, 'connection.json'), JSON.stringify({ httpUrl: `http://127.0.0.1:${stalled.address().port}`, token: 'test-token' }), { mode: 0o600 })
    const maintenanceConfig = join(root, 'maintenance.json')
    await writeFile(maintenanceConfig, JSON.stringify({ ...config, dataDirectory: stalledData }))
    const verifying = once(stalled, 'request')
    const maintenance = spawn(process.execPath, ['bin/pardner.js', 'bridge', 'approve-cleanup', '--config', maintenanceConfig], { stdio: ['ignore', 'pipe', 'pipe'] })
    children.push(maintenance); maintenance.stdout.resume(); maintenance.stderr.resume()
    await verifying
    // Freeze it while it holds the inbox, so its request timeout cannot release the inbox before status reads it.
    maintenance.kill('SIGSTOP')
    const maintaining = await status()
    assert.match(maintaining.bridge, /^uncertain: /)
    assert.match(maintaining.source, /^unknown: /)
    assert.match(maintaining['delivery:builder'], /^unknown: /)
    await stop(maintenance, 'SIGKILL')
    const afterMaintenance = await status()
    assert.match(afterMaintenance.bridge, /^stale: .*bridge run/)
    assert.match(afterMaintenance.source, /^unknown: /)
    inbox = new BridgeInbox(join(config.inboxDirectory, 'inbox.sqlite'), { workspaceId: config.workspaceId, replicaId: config.replicaId })
    assert.equal(inbox.rows()[0].state, 'dispatching')
    assert.equal((await server.store.pendingDeliveries('builder')).mentions.length, 0)
    const second = launch()
    await eventually(() => inbox.rows()[0].state === 'accepted')
    assert.equal(inbox.rows()[0].turn_id, 'accepted-before-kill')
    assert.equal(dispatchCount, 1)
    await stop(second, 'SIGTERM')
    assert.equal(second.exitCode, 0)
    const stopped = await status()
    assert.equal(stopped.bridge, 'stopped')
    assert.match(stopped.source, /^unknown: /)
  } finally {
    for (const child of children) await stop(child, 'SIGKILL')
    inbox?.close()
    for (const client of harness.clients) client.terminate()
    await new Promise(resolve => harness.close(resolve))
    stalled.closeAllConnections()
    await new Promise(resolve => stalled.close(resolve))
    await rm(root, { recursive: true, force: true })
  }
}))
