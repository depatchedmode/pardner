import { it } from 'node:test'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer, connect } from 'node:net'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import * as A from '@automerge/automerge'
import { WebSocket, WebSocketServer } from 'ws'
import AutomergeSyncServer from '../automerge-sync-server.js'
import { HubNetworkAdapter } from '../lib/native-network.js'
import { DownloadClient } from '../lib/first-download-session.js'
import { initiateHandshake, respondHandshake } from '../lib/machine-handshake.js'
import { admitMembers, advertiseRoutes, hubRuntime, replicaRuntime, testProject } from '../support/machines.js'

const actors = [{ id: 'alice', handle: 'alice', kind: 'human' }]
const token = 'slow-link-test-token'

/**
 * Throttled bidirectional TCP proxy with independent bandwidth limit, one-way RTT delay,
 * silent blackhole mode (drops all traffic without closing TCP), and partition mode.
 */
function createThrottledProxy(targetPort) {
  const config = { bytesPerSecond: 0, rttMs: 0, blackhole: false, partitioned: false }
  const stats = { connections: 0, closed: 0, bytesUp: 0, bytesDown: 0 }
  const sockets = new Set()
  const timers = new Set()

  const schedule = (fn, ms) => {
    const timer = setTimeout(() => { timers.delete(timer); fn() }, ms)
    timers.add(timer)
    return timer
  }

  function pipe(src, dst, direction) {
    const inQueue = []
    let inBytes = 0
    let pumpTimer = null
    const MAX_QUEUE = 64 * 1024
    const outQueue = []
    let flushTimer = null

    const flushOut = () => {
      flushTimer = null
      if (dst.destroyed || config.blackhole) return
      const now = performance.now()
      while (outQueue.length && outQueue[0].deliverAt <= now) {
        const item = outQueue.shift()
        if (direction === 'up') stats.bytesUp += item.data.length
        else stats.bytesDown += item.data.length
        dst.write(item.data)
      }
      if (outQueue.length) flushTimer = schedule(flushOut, Math.max(1, outQueue[0].deliverAt - now))
    }

    const enqueueOut = buffer => {
      if (config.blackhole || dst.destroyed) return
      const oneWay = config.rttMs / 2
      if (oneWay <= 0) {
        if (direction === 'up') stats.bytesUp += buffer.length
        else stats.bytesDown += buffer.length
        dst.write(buffer)
        return
      }
      outQueue.push({ data: buffer, deliverAt: performance.now() + oneWay })
      if (!flushTimer) flushTimer = schedule(flushOut, oneWay)
    }

    const pump = () => {
      pumpTimer = null
      if (dst.destroyed || src.destroyed || config.blackhole) return
      if (!config.bytesPerSecond) {
        while (inQueue.length) {
          const chunk = inQueue.shift()
          inBytes -= chunk.length
          enqueueOut(chunk)
        }
        if (inBytes < MAX_QUEUE) src.resume()
        return
      }
      const tickMs = 20
      let budget = Math.max(1, Math.floor(config.bytesPerSecond * (tickMs / 1000)))
      const slices = []
      while (inQueue.length && budget > 0) {
        const chunk = inQueue.shift()
        if (chunk.length <= budget) {
          slices.push(chunk)
          inBytes -= chunk.length
          budget -= chunk.length
        } else {
          slices.push(chunk.subarray(0, budget))
          inQueue.unshift(chunk.subarray(budget))
          inBytes -= budget
          budget = 0
        }
      }
      if (slices.length) enqueueOut(slices.length === 1 ? slices[0] : Buffer.concat(slices))
      if (inBytes < MAX_QUEUE) src.resume()
      if (inQueue.length) pumpTimer = schedule(pump, tickMs)
    }

    src.on('data', chunk => {
      if (config.blackhole) return
      if (!config.bytesPerSecond && config.rttMs <= 0) {
        if (direction === 'up') stats.bytesUp += chunk.length
        else stats.bytesDown += chunk.length
        if (!dst.destroyed) dst.write(chunk)
        return
      }
      inQueue.push(chunk)
      inBytes += chunk.length
      if (inBytes >= MAX_QUEUE) src.pause()
      if (!pumpTimer) pump()
    })

    src.on('end', () => {
      const waitDrain = () => {
        if (config.blackhole || dst.destroyed) return
        if (inQueue.length || outQueue.length) { schedule(waitDrain, 20); return }
        dst.end()
      }
      waitDrain()
    })
  }

  const server = createServer(downstream => {
    if (config.partitioned) { downstream.destroy(); return }
    stats.connections++
    const upstream = connect(targetPort, '127.0.0.1')
    const closeBoth = () => {
      if (!downstream.destroyed) downstream.destroy()
      if (!upstream.destroyed) upstream.destroy()
    }
    sockets.add(downstream)
    sockets.add(upstream)
    downstream.once('close', () => {
      sockets.delete(downstream)
      stats.closed++
      if (!config.blackhole) upstream.destroy()
    })
    upstream.once('close', () => {
      sockets.delete(upstream)
      if (!config.blackhole) downstream.destroy()
    })
    downstream.on('error', closeBoth)
    upstream.on('error', closeBoth)
    pipe(downstream, upstream, 'up')
    pipe(upstream, downstream, 'down')
  })

  return {
    config,
    stats,
    resetStats() { stats.connections = 0; stats.closed = 0; stats.bytesUp = 0; stats.bytesDown = 0 },
    dropAll() { for (const socket of sockets) socket.destroy() },
    async start() {
      await new Promise((resolve, reject) => {
        server.once('error', reject)
        server.listen(0, '127.0.0.1', resolve)
      })
      return server.address().port
    },
    async close() {
      for (const timer of timers) clearTimeout(timer)
      timers.clear()
      for (const socket of sockets) socket.destroy()
      await new Promise(resolve => server.close(resolve))
    },
  }
}

async function eventually(check, message, timeout = 30000) {
  const deadline = performance.now() + timeout
  while (performance.now() < deadline) {
    const value = await check()
    if (value) return value
    await delay(25)
  }
  assert.fail(typeof message === 'function' ? message() : message)
}

function pseudoText(seed, length) {
  let state = seed | 0
  const chars = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789 -_.,;:'
  let out = ''
  for (let i = 0; i < length; i++) {
    state = (Math.imul(state, 1664525) + 1013904223) | 0
    out += chars[(state >>> 0) % chars.length]
  }
  return out
}

async function createTasks(runtime, count, descLen, prefix) {
  for (let i = 0; i < count; i++) {
    await runtime.execute({
      operationId: `${prefix}-${i}`,
      actorId: 'alice',
      type: 'task.create',
      payload: { title: `${prefix} ${i}`, description: pseudoText(i * 7919 + 17, descLen) },
    })
  }
  await runtime.repo.flush(runtime.workspace.documents())
}

it('HubNetworkAdapter only pings admitted sync sockets and terminates a silent admitted peer promptly', { timeout: 10000 }, async () => {
  const project = testProject({ members: 2 })
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 })
  await once(server, 'listening')
  const route = `ws://127.0.0.1:${server.address().port}/`
  const hub = new HubNetworkAdapter(server, project.owner.machineId, () => true, { pingIntervalMs: 120, silenceMs: 360 })
  hub.connect('hub', {})

  let serverSyncSocket = null
  let serverNonSyncSocket = null
  const sockets = []
  server.on('connection', (socket, req) => {
    sockets.push(socket)
    if (req.url === '/download') {
      // Simulate a download or handshaking socket sharing the same WebSocketServer: HubNetworkAdapter must ignore it.
      serverNonSyncSocket = socket
      return
    }
    serverSyncSocket = socket
    void respondHandshake(socket, {
      projectId: project.projectId, key: project.owner, role: 'hub',
      acceptRoute: () => true, admit: async () => ({ records: project.all }),
    }).then(({ frames, initiator }) => hub.admit(frames, initiator.machineId)).catch(() => socket.terminate())
  })

  // Unadmitted socket (e.g. first-download session) with autoPong disabled: must neither receive hub pings nor be terminated.
  const downloadClient = new WebSocket(`${route}download`, { autoPong: false })
  let downloadPings = 0
  downloadClient.on('ping', () => { downloadPings++ })
  await once(downloadClient, 'open')

  // Admitted sync socket with autoPong disabled: HubNetworkAdapter must detect silence and terminate it.
  const silentSync = new WebSocket(route, { autoPong: false })
  await once(silentSync, 'open')
  const welcome = await initiateHandshake(silentSync, {
    key: project.keys[0], projectId: project.projectId, route, role: 'replica', knownRecords: () => project.all,
  })
  const syncClosed = once(silentSync, 'close')
  const { cbor } = await import('@automerge/automerge-repo')
  welcome.frames.send(2, cbor.encode({
    type: 'join', senderId: `${project.keys[0].machineId}/silent-peer`, supportedProtocolVersions: ['1'],
  }))

  try {
    const started = performance.now()
    await syncClosed
    const elapsed = performance.now() - started
    assert.ok(elapsed >= 200 && elapsed < 2000, `expected silent sync socket to close near 360 ms, took ${Math.round(elapsed)} ms`)
    await eventually(() => serverSyncSocket.readyState === WebSocket.CLOSED, 'hub sync socket did not reach CLOSED', 2000)
    // Meanwhile, the non-sync socket on the same WebSocketServer was never pinged or terminated.
    await delay(250)
    assert.equal(downloadClient.readyState, WebSocket.OPEN)
    assert.equal(serverNonSyncSocket.readyState, WebSocket.OPEN)
    assert.equal(downloadPings, 0)
  } finally {
    downloadClient.terminate()
    silentSync.terminate()
    hub.disconnect()
    for (const socket of sockets) socket.terminate()
    await new Promise(resolve => server.close(resolve))
  }
})

it('DownloadClient keeps streaming pipelined parts past partDeadlineMs on a slow link and cuts a silent stall', { timeout: 30000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'pardner-slow-download-deadline-'))
  const project = testProject({ members: 2 })
  const hub = new AutomergeSyncServer({
    store: hubRuntime(join(root, 'hub'), { actors, project, retryMs: 100, compactionIdleMs: 600000 }),
    env: {}, apiToken: token, httpPort: 0, wsPort: 0, logger: {},
  })
  let proxy
  try {
    await hub.start()
    await admitMembers(hub.store, project)
    // Several chunks so `fetch` pipelines OUTSTANDING_PARTS (4) concurrently over the throttled link.
    for (let i = 0; i < 6; i++) {
      await hub.store.execute({
        operationId: `chunk-${i}`, actorId: 'alice', type: 'task.create',
        payload: { title: `Chunk ${i}`, description: pseudoText(i * 997, 8000) },
      })
      await hub.store.repo.flush(hub.store.workspace.documents())
    }
    proxy = createThrottledProxy(hub.wsPort)
    const proxyPort = await proxy.start()
    const route = `ws://127.0.0.1:${proxyPort}/automerge`
    advertiseRoutes(hub, { ws: [route] })

    // 1. Slow continuous stream (~35 KB/s) takes > 2s total, well past a 600 ms partDeadlineMs: must complete with 0 timeouts.
    proxy.config.bytesPerSecond = 35 * 1024
    proxy.config.rttMs = 100
    const socket = new WebSocket(route)
    await once(socket, 'open')
    const welcome = await initiateHandshake(socket, {
      key: project.keys[0], projectId: project.projectId, route, role: 'replica', phase: 'download', knownRecords: () => project.all,
    })
    const client = new DownloadClient(welcome, { partDeadlineMs: 600 })
    try {
      const offer = await client.offer()
      const { manifestParts } = await import('../lib/first-download.js')
      const parts = manifestParts(offer.manifest)
      assert.ok(parts.length >= 4, `expected at least 4 parts, got ${parts.length}`)
      const started = performance.now()
      const received = []
      await client.fetch(
        (await import('../lib/first-download.js')).manifestId(offer.manifest),
        parts,
        async (part, bytes) => { received.push({ ordinal: part.ordinal, length: bytes.length }) },
      )
      const elapsed = performance.now() - started
      assert.equal(received.length, parts.length)
      assert.ok(elapsed > 1000, `expected slow stream past partDeadlineMs (600 ms), took ${Math.round(elapsed)} ms`)
    } finally {
      client.close()
    }

    // 2. A blackholed download session with zero wire progress must terminate cleanly near partDeadlineMs.
    proxy.config.bytesPerSecond = 0
    proxy.config.rttMs = 0
    const stalledSocket = new WebSocket(route)
    await once(stalledSocket, 'open')
    const stalledWelcome = await initiateHandshake(stalledSocket, {
      key: project.keys[0], projectId: project.projectId, route, role: 'replica', phase: 'download', knownRecords: () => project.all,
    })
    const stalledClient = new DownloadClient(stalledWelcome, { partDeadlineMs: 400 })
    try {
      const offer = await stalledClient.offer()
      const manifestHash = (await import('../lib/first-download.js')).manifestId(offer.manifest)
      proxy.config.blackhole = true
      const started = performance.now()
      await assert.rejects(stalledClient.part(manifestHash, 0))
      const elapsed = performance.now() - started
      assert.ok(elapsed >= 350 && elapsed < 2500, `expected stall timeout near 400 ms, took ${Math.round(elapsed)} ms`)
    } finally {
      stalledClient.close()
    }
  } finally {
    await proxy?.close()
    await hub.stop()
    await rm(root, { recursive: true, force: true })
  }
})

it('slow-link sync push (50 KB/s) and catch-up (100 KB/s) converge completely with zero keepalive kills', { timeout: 90000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'pardner-slow-sync-'))
  const project = testProject({ members: 2 })
  const hub = new AutomergeSyncServer({
    store: hubRuntime(join(root, 'hub'), { actors, project, retryMs: 100 }),
    env: {}, apiToken: token, httpPort: 0, wsPort: 0, logger: {},
  })
  let wsProxy, replica
  try {
    await hub.start()
    await admitMembers(hub.store, project)
    wsProxy = createThrottledProxy(hub.wsPort)
    const wsProxyPort = await wsProxy.start()
    const wsUrl = `ws://127.0.0.1:${wsProxyPort}/automerge`
    const httpUrl = `http://127.0.0.1:${hub.httpPort}`
    advertiseRoutes(hub, { ws: [wsUrl] })

    replica = replicaRuntime(join(root, 'replica'), project, 0, {
      hub, hubUrl: httpUrl, hubWsUrl: wsUrl, actors, retryMs: 150,
    })
    await replica.init()
    await eventually(() => replica.status().hubConnected && !replica.status().syncPending, 'initial sync')

    // 1. Replica -> Hub push at 50 KB/s + 200 ms RTT (~600 KB compressed -> >11 s transfer, past old 5 s/10 s keepalive cliff).
    wsProxy.config.partitioned = true
    wsProxy.dropAll()
    await eventually(() => !replica.status().hubConnected, 'partition disconnect')
    await createTasks(replica, 45, 16000, 'push')

    wsProxy.resetStats()
    wsProxy.config.bytesPerSecond = 50 * 1024
    wsProxy.config.rttMs = 200
    wsProxy.config.partitioned = false
    replica.adapter.redial()

    const pushStart = performance.now()
    await eventually(
      () => Object.keys(hub.store.getDoc().tasks).length >= 45 && !replica.status().syncPending,
      () => `replica push stalled at ${Object.keys(hub.store.getDoc().tasks).length}/45 tasks (up=${wsProxy.stats.bytesUp}, kills=${wsProxy.stats.closed}, blocked=${JSON.stringify(replica.status().catchUp.blocked)})`,
      45000,
    )
    const pushMs = performance.now() - pushStart
    assert.ok(pushMs > 10000, `expected push to span past 10 s keepalive window, took ${Math.round(pushMs)} ms (up=${wsProxy.stats.bytesUp})`)
    assert.equal(wsProxy.stats.connections, 1, 'push must complete on a single connection')
    assert.equal(wsProxy.stats.closed, 0, 'push must suffer zero mid-transfer keepalive kills')

    // 2. Hub -> Replica catch-up at 100 KB/s + 200 ms RTT (~1.2 MB compressed -> >11 s transfer, exercising outbound drain + heartbeat).
    wsProxy.config.partitioned = true
    wsProxy.dropAll()
    await eventually(() => !replica.status().hubConnected, 'second partition disconnect')
    await createTasks(hub.store, 90, 16000, 'catchup')

    wsProxy.resetStats()
    wsProxy.config.bytesPerSecond = 100 * 1024
    wsProxy.config.rttMs = 200
    wsProxy.config.partitioned = false
    replica.adapter.redial()

    const catchupStart = performance.now()
    await eventually(
      () => Object.keys(replica.getDoc().tasks).length >= 135,
      () => `hub catch-up stalled at ${Object.keys(replica.getDoc().tasks).length}/135 tasks (down=${wsProxy.stats.bytesDown}, kills=${wsProxy.stats.closed}, blocked=${JSON.stringify(hub.store.status().catchUp.blocked)})`,
      45000,
    )
    const catchupMs = performance.now() - catchupStart
    assert.ok(catchupMs > 10000, `expected catch-up to span past 10 s keepalive window, took ${Math.round(catchupMs)} ms (down=${wsProxy.stats.bytesDown})`)
    assert.equal(wsProxy.stats.connections, 1, 'catch-up must complete on a single connection')
    assert.equal(wsProxy.stats.closed, 0, 'catch-up must suffer zero mid-transfer keepalive kills')
  } finally {
    await replica?.close()
    await wsProxy?.close()
    await hub.stop()
    await rm(root, { recursive: true, force: true })
  }
})

it('first download of a compacted 650+ KB board completes at 50 KB/s without keepalive kills', { timeout: 60000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'pardner-slow-first-dl-'))
  const project = testProject({ members: 2 })
  const hub = new AutomergeSyncServer({
    store: hubRuntime(join(root, 'hub'), { actors, project, retryMs: 100, compactionIdleMs: 600000 }),
    env: {}, apiToken: token, httpPort: 0, wsPort: 0, logger: {},
  })
  let wsProxy, replica
  try {
    await hub.start()
    await admitMembers(hub.store, project)
    await createTasks(hub.store, 35, 20000, 'dl')
    await hub.store.repo.enqueue(() => hub.store.repo.compactDocument(hub.store.docHandle.documentId))
    await hub.store.repo.flush(hub.store.workspace.documents())

    wsProxy = createThrottledProxy(hub.wsPort)
    const wsProxyPort = await wsProxy.start()
    const wsUrl = `ws://127.0.0.1:${wsProxyPort}/automerge`
    const httpUrl = `http://127.0.0.1:${hub.httpPort}`
    advertiseRoutes(hub, { ws: [wsUrl] })

    wsProxy.config.bytesPerSecond = 50 * 1024
    wsProxy.config.rttMs = 200

    const started = performance.now()
    replica = replicaRuntime(join(root, 'replica'), project, 0, {
      hub, hubUrl: httpUrl, hubWsUrl: wsUrl, actors, retryMs: 150,
    })
    await replica.init()
    const elapsed = performance.now() - started

    assert.equal(replica.manifest.firstDownload.state, 'installed')
    assert.equal(replica.manifest.firstDownload.attempts, undefined)
    assert.equal(replica.firstDownloadStatus.attempts, undefined)
    assert.ok(elapsed > 10000, `expected download > 10 s on 50 KB/s link, took ${Math.round(elapsed)} ms`)
    assert.deepEqual(A.getHeads(replica.docHandle.doc()).sort(), A.getHeads(hub.store.docHandle.doc()).sort())
    // Exactly 2 download connections (1 for fetching parts, 1 for grant+receipt) plus 1 native sync connection after install.
    assert.ok(wsProxy.stats.connections <= 3, `expected no mid-transfer download retries, saw ${wsProxy.stats.connections} connections`)
    await eventually(() => hub.store.pins.pins.size === 0, 'receipt releases pin')
  } finally {
    await replica?.close()
    await wsProxy?.close()
    await hub.stop()
    await rm(root, { recursive: true, force: true })
  }
})

it('a silently blackholed sync connection is detected by both sides, terminated, and cleanly reconnected', { timeout: 60000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'pardner-blackhole-'))
  const project = testProject({ members: 2 })
  const hub = new AutomergeSyncServer({
    store: hubRuntime(join(root, 'hub'), { actors, project, retryMs: 100 }),
    env: {}, apiToken: token, httpPort: 0, wsPort: 0, logger: {},
  })
  let wsProxy, replica
  try {
    await hub.start()
    await admitMembers(hub.store, project)
    wsProxy = createThrottledProxy(hub.wsPort)
    const wsProxyPort = await wsProxy.start()
    const wsUrl = `ws://127.0.0.1:${wsProxyPort}/automerge`
    const httpUrl = `http://127.0.0.1:${hub.httpPort}`
    advertiseRoutes(hub, { ws: [wsUrl] })

    replica = replicaRuntime(join(root, 'replica'), project, 0, {
      hub, hubUrl: httpUrl, hubWsUrl: wsUrl, actors, retryMs: 150,
    })
    await replica.init()
    await eventually(() => replica.status().hubConnected && !replica.status().syncPending, 'initial sync')
    const memberId = project.keys[0].machineId
    assert.equal(hub.syncSessions.get(memberId)?.size, 1)

    // Silently blackhole TCP in both directions (no FIN/RST).
    const blackholedAt = performance.now()
    wsProxy.config.blackhole = true
    await eventually(
      () => !hub.syncSessions.has(memberId) && !replica.status().hubConnected,
      () => `blackhole not detected (hubSessions=${hub.syncSessions.get(memberId)?.size ?? 0}, replicaConnected=${replica.status().hubConnected})`,
      25000,
    )
    const detectedMs = performance.now() - blackholedAt
    assert.ok(detectedMs < 22000, `blackhole detection took ${Math.round(detectedMs)} ms`)

    // Restore link and verify clean reconnect + sync of a new edit.
    wsProxy.config.blackhole = false
    wsProxy.dropAll()
    const created = await replica.execute({
      operationId: randomUUID(), actorId: 'alice', type: 'task.create', payload: { title: 'After blackhole' },
    })
    await eventually(
      () => replica.status().hubConnected && Boolean(hub.store.getDoc().tasks[created.result.taskId]) && !replica.status().syncPending,
      'replica never reconnected and synced after blackhole recovery',
      20000,
    )
  } finally {
    await replica?.close()
    await wsProxy?.close()
    await hub.stop()
    await rm(root, { recursive: true, force: true })
  }
})
