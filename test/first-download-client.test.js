import test from 'node:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { createServer, connect } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { setTimeout as delay } from 'node:timers/promises'
import { startClient } from '../lib/client-service.js'
import { CLIENT_API } from '../lib/client-identity.js'
import { acquireStorageLease } from '../lib/storage-lease.js'
import { CLI_PATH, cliEnvironment } from '../support/cli-resources.js'
import { sameComputerRoute } from '../support/client-workspace.js'

// A joining client's first download (#306) runs under one start that the client service owns. `/join` answers
// FIRST_DOWNLOAD_PENDING with the latest progress while that start continues, so neither the request nor the
// runtime's IPC deadline cuts a long transfer. Stopping the client cancels the start and releases its leases;
// the same join later resumes the same pin, fetches only the missing parts and publishes once.

const execute = promisify(execFile)
// Shortened stand-ins for the previous cutoffs: the runtime start's IPC deadline and a request's own timeout.
const START_DEADLINE_MS = 1500
const REQUEST_TIMEOUT_MS = 2000

/**
 * A TCP route to the hub client that forwards what the hub sends at no more than `bytesPerSecond`, in order, so a
 * first download through it is deliberately slow. The joiner reaches the hub only through it (the hub's public URL).
 */
async function slowRoute(port) {
  const state = { bytesPerSecond: 0 }
  const sockets = new Set()
  const server = createServer(downstream => {
    const upstream = connect(port, '127.0.0.1')
    const close = () => { downstream.destroy(); upstream.destroy() }
    for (const socket of [downstream, upstream]) {
      sockets.add(socket)
      socket.once('close', () => { sockets.delete(socket); close() })
      socket.on('error', close)
    }
    downstream.pipe(upstream)
    const queue = []
    let timer = null
    const pump = () => {
      if (timer || downstream.destroyed) return
      if (!state.bytesPerSecond) { while (queue.length) downstream.write(queue.shift()); return }
      timer = setTimeout(() => {
        timer = null
        let budget = Math.max(1, Math.floor(state.bytesPerSecond / 20))
        while (queue.length && budget > 0 && !downstream.destroyed) {
          const chunk = queue.shift()
          if (chunk.length > budget) queue.unshift(chunk.subarray(budget))
          downstream.write(chunk.subarray(0, budget))
          budget -= Math.min(budget, chunk.length)
        }
        if (queue.length) pump()
      }, 50)
    }
    upstream.on('data', chunk => { queue.push(chunk); pump() })
  })
  const route = await sameComputerRoute()
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(route.port, '127.0.0.1', resolve) })
  return { state, publicUrl: route.publicUrl,
    close: () => { for (const socket of sockets) socket.destroy(); return new Promise(resolve => server.close(resolve)) } }
}

async function person(directory, name, options) {
  const client = await startClient({ directory, deviceName: `${name}’s laptop`, gitDirectory: directory, ...options })
  const request = async (path, body, timeoutMs = 30000) => {
    const started = performance.now()
    const response = await fetch(`${client.url}${CLIENT_API}${path}`, { method: body === undefined ? 'GET' : 'POST',
      signal: AbortSignal.timeout(timeoutMs), headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${client.registry.read().operatorToken}` },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }) })
    return { status: response.status, result: await response.json(), ms: performance.now() - started }
  }
  const call = async (path, body) => {
    const { status, result } = await request(path, body)
    assert.equal(status, 200, `${name} ${path}: ${JSON.stringify(result)}`)
    return result
  }
  await call('/identity', { name, email: `${name.toLowerCase()}@example.test`, operationId: 'identity' })
  return { client, request, call, directory }
}

const leaseFree = async directory => { (await acquireStorageLease(directory)).close(); return true }

test('a slow first download continues past the old deadlines under one start, stops promptly, and resumes once', { timeout: 120000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'pardner-first-download-client-'))
  const hubRoute = await sameComputerRoute()
  const slow = await slowRoute(hubRoute.port)
  const aliceDirectory = join(root, 'alice'), bobDirectory = join(root, 'bob')
  const clients = []
  t.after(async () => {
    await Promise.allSettled(clients.map(client => client.stop()))
    await slow.close()
    await rm(root, { recursive: true, force: true })
  })
  // A long idle delay keeps each saved edit in its own chunk file, so the download has many parts.
  const alice = await person(aliceDirectory, 'Alice', { port: hubRoute.port, publicUrl: slow.publicUrl, runtimeOptions: { compactionIdleMs: 600000 } })
  clients.push(alice.client)
  const { project } = await alice.call('/projects', { name: 'Large board', operationId: 'create' })
  // Incompressible text gives the saved board enough bytes for a slow transfer. The tasks after the large first one
  // stay in files of their own beside it, each a part. One in 256 changes is stored with many before it, and then folded
  // into the snapshot: go on until there are enough files again.
  const repo = join(aliceDirectory, 'projects', alice.client.project(project.id).key, 'repo')
  const loose = async () => (await readdir(repo, { recursive: true })).filter(name => /[/\\]incremental[/\\]./.test(name)).length
  for (let i = 0; i < 20 || await loose() < 12; i++) {
    await alice.call(`/projects/${project.id}/api/automerge/operations`, { operationId: `task-${i}`, type: 'task.create',
      payload: { title: `Task ${i}`, description: randomBytes(i ? 300 : 14000).toString('hex') } })
  }
  const { invitation } = await alice.call(`/projects/${project.id}/invites`, { purpose: 'human', operationId: 'invite' })

  const bobOptions = { port: 0, joinWaitMs: 300, runtimeStartTimeoutMs: START_DEADLINE_MS }
  let bob = await person(bobDirectory, 'Bob', bobOptions)
  clients.push(bob.client)
  const body = { invitation, operationId: 'join' }
  const { join: waiting } = await bob.call('/join', body)
  const opened = await alice.call(`/projects/${project.id}/join-requests/${waiting.requestId}/code`, {})
  await alice.call(`/projects/${project.id}/join-requests/${waiting.requestId}/approve`, { code: opened.request.code })
  // Approval registers Bob's Actor on the hub; nothing changes the board after this, so the pin holds these heads.
  const hubHeads = (await alice.call(`/projects/${project.id}/api/automerge/status`)).heads.sort()

  // Every poll answers promptly with the latest progress while the one start keeps downloading past its deadline.
  slow.state.bytesPerSecond = 8 * 1024
  const began = performance.now()
  const seen = []
  let entry = null
  for (;;) {
    const { status, result, ms } = await bob.request('/join', body, REQUEST_TIMEOUT_MS)
    assert.equal(status, 503, JSON.stringify(result))
    assert.equal(result.code, 'FIRST_DOWNLOAD_PENDING')
    assert.ok(ms < 1500, `a poll waited ${Math.round(ms)} ms`)
    assert.equal(result.details.join.state, 'downloading')
    assert.equal(result.details.join.projectId, project.id)
    seen.push(result.details.progress)
    assert.equal(bob.client.starting.size, 1, 'one start owns the download')
    assert.equal(bob.client.runtimes.size, 0)
    const current = [...bob.client.starting.values()][0]
    entry ??= current
    assert.equal(current, entry, 'every poll follows the same start')
    assert.equal(current.runtime.child.pid, entry.runtime.child.pid)
    const { verifiedParts = 0, totalParts } = result.details.progress
    if (performance.now() - began > 2 * START_DEADLINE_MS && totalParts && verifiedParts > (seen[0].verifiedParts ?? 0)
      && verifiedParts < totalParts - 1) break
    assert.ok(!totalParts || verifiedParts < totalParts, `the download finished before the test could interrupt it (${JSON.stringify(seen.at(-1))})`)
    await delay(100)
  }
  const progress = seen.at(-1)
  assert.ok(progress.totalParts >= 4, `the download has several parts (${progress.totalParts})`)
  const advancing = seen.map(entry => entry.verifiedParts ?? 0)
  assert.deepEqual(advancing, [...advancing].sort((a, b) => a - b), 'progress never goes backwards')
  assert.ok(advancing.at(-1) > advancing[0], 'polls see the transfer advance')

  // Duplicate requests of the same operation follow the same start.
  const duplicates = await Promise.all([bob.request('/join', body, REQUEST_TIMEOUT_MS), bob.request('/join', body, REQUEST_TIMEOUT_MS)])
  assert.deepEqual(duplicates.map(answer => answer.result.code), ['FIRST_DOWNLOAD_PENDING', 'FIRST_DOWNLOAD_PENDING'])
  // A different operation for the same invitation cannot begin a second enrollment or download.
  const other = await bob.request('/join', { invitation, operationId: 'join-again' }, REQUEST_TIMEOUT_MS)
  assert.notEqual(other.status, 200, JSON.stringify(other.result))
  assert.notEqual(other.result.code, 'FIRST_DOWNLOAD_PENDING')
  assert.equal(bob.client.starting.size, 1)
  assert.equal([...bob.client.starting.values()][0], entry)

  // Stopping the client cancels the download promptly and releases the client's and the project's leases.
  const attempt = Object.values(bob.client.registry.read().attempts).find(entry => entry.approved)
  assert.equal(attempt.approved.projectId, project.id)
  const draftDirectory = join(bobDirectory, 'projects', attempt.id)
  const child = entry.runtime.child
  const stopping = performance.now()
  await bob.client.stop()
  const stopMs = performance.now() - stopping
  t.diagnostic(`polls ${seen.length} over ${Math.round(stopping - began)} ms (start deadline ${START_DEADLINE_MS} ms); `
    + `${progress.verifiedParts} of ${progress.totalParts} parts verified at the last poll; stop took ${Math.round(stopMs)} ms`)
  assert.ok(stopMs < 3000, `stopping took ${Math.round(stopMs)} ms`)
  assert.ok(child.exitCode !== null || child.signalCode !== null, 'the runtime process exited')
  assert.equal(await leaseFree(bobDirectory), true)
  assert.equal(await leaseFree(draftDirectory), true)
  const draft = JSON.parse(await readFile(join(draftDirectory, 'workspace.json'), 'utf8'))
  assert.equal(draft.state, 'enrolling')
  assert.equal(draft.firstDownload.state, 'downloading')

  // A restart resumes through the real CLI with the same operation: it waits through the pending answers, fetches
  // only the parts it had not verified from the same pin, and publishes the exact heads with one receipt.
  slow.state.bytesPerSecond = 32 * 1024
  bob = await person(bobDirectory, 'Bob', bobOptions)
  clients.push(bob.client)
  const invitationFile = join(root, 'invitation.txt')
  await writeFile(invitationFile, invitation)
  const { stdout, stderr } = await execute(process.execPath, [CLI_PATH, 'client', 'join', '--invitation-file', invitationFile, '--wait', '60',
    '--operation-id', 'join', '--data', bobDirectory], { env: cliEnvironment(), timeout: 70000 })
  const joined = JSON.parse(stdout)
  assert.equal(joined.success, true, stdout)
  assert.equal(joined.project.id, project.id)
  assert.match(stderr, /Downloading the project: \d+ of \d+ parts verified\./)

  const status = await bob.call(`/projects/${project.id}/api/automerge/status`)
  const installed = status.firstDownload
  assert.equal(installed.manifestId, progress.manifestId, 'the restart resumed the same pin')
  assert.equal(installed.totalParts, progress.totalParts)
  assert.equal(installed.verifiedParts, installed.totalParts)
  assert.ok(installed.fetchedParts <= installed.totalParts - progress.verifiedParts,
    `the restart fetched ${installed.fetchedParts} of ${installed.totalParts} parts after ${progress.verifiedParts} were verified`)
  assert.ok(installed.fetchedParts > 0)
  t.diagnostic(`after restart: fetched ${installed.fetchedParts} of ${installed.totalParts} parts (${installed.totalBytes} bytes)`)
  const workspace = JSON.parse(await readFile(join(draftDirectory, 'workspace.json'), 'utf8'))
  assert.equal(workspace.state, 'ready')
  const boardId = workspace.url.replace(/^automerge:/, '')
  assert.deepEqual([...workspace.firstDownload.heads[boardId]].sort(), hubHeads)
  const receiptsFile = join(aliceDirectory, 'projects', alice.client.project(project.id).key, 'pins', 'receipts.json')
  const deadline = Date.now() + 20000
  let receipts = []
  while (Date.now() < deadline) {
    receipts = JSON.parse(await readFile(receiptsFile, 'utf8').catch(() => '[]'))
    if (receipts.length) break
    await delay(100)
  }
  assert.equal(receipts.length, 1)
  assert.equal(receipts[0].manifestId, installed.manifestId)
  assert.equal(receipts[0].recipient, bob.client.registry.machineKey.machineId)
  assert.deepEqual(receipts[0].heads, workspace.firstDownload.heads)
  assert.equal(bob.client.starting.size, 0)
  assert.equal(bob.client.runtimes.size, 1)
})
