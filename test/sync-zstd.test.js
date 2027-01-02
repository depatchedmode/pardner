import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomBytes, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import { createServer as createTcpServer, connect as tcpConnect } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { zstdCompressSync } from 'node:zlib'
import * as A from '@automerge/automerge'
import { WebSocket, WebSocketServer } from 'ws'
import AutomergeSyncServer from '../automerge-sync-server.js'
import { DurableRepo } from '../lib/durable-repo.js'
import {
  channel, compressSyncPayload, decompressSyncPayload, FRAME, MAX_PAYLOAD, PHASE_FRAMES, SYNC_BASE_FRAMES, SYNC_ZSTD_MAX_RATIO,
  SYNC_ZSTD_THRESHOLD,
} from '../lib/machine-channel.js'
import { initiateHandshake, respondHandshake } from '../lib/machine-handshake.js'
import { NodeFSStorageAdapter } from '../lib/nodefs-storage-adapter.js'
import { TicketNetworkAdapter } from '../lib/ticket-network-adapter.js'
import { admitMembers, advertiseRoutes, hubRuntime, replicaRuntime, testProject } from '../support/machines.js'
import { waitFor } from '../support/resources.js'
import { machineKey } from '../support/test-key.js'

const ROUTE = 'https://hub.example/pardner/client/v1/replica/p/native'
const ACTORS = [
  { id: 'alice', handle: 'alice', kind: 'human' },
  { id: 'builder', handle: 'builder', kind: 'agent' },
]

/** Text that compresses well but stays inside `SYNC_ZSTD_MAX_RATIO`. */
const lines = count => Buffer.from(Array.from({ length: count }, (_, i) => `task ${i}: pardner sync change payload\n`).join(''))

async function socketPair() {
  const server = createServer()
  const wss = new WebSocketServer({ server })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const accepted = once(wss, 'connection')
  const client = new WebSocket(`ws://127.0.0.1:${server.address().port}`)
  await once(client, 'open')
  const [socket] = await accepted
  return {
    client,
    socket,
    close: async () => {
      client.terminate()
      socket.terminate()
      wss.close()
      await new Promise(resolve => server.close(resolve))
    },
  }
}

function createCountingProxy(targetPort, { rateBytesPerSec = Infinity, rttMs = 0 } = {}) {
  const oneWayMs = rttMs / 2
  const stats = { hubToReplicaBytes: 0, replicaToHubBytes: 0, connections: 0 }
  const sockets = new Set()

  function pipe(src, dst, direction) {
    if (!Number.isFinite(rateBytesPerSec) && oneWayMs <= 0) {
      src.on('data', chunk => {
        if (direction === 'h2r') stats.hubToReplicaBytes += chunk.length
        else stats.replicaToHubBytes += chunk.length
        if (!dst.destroyed) dst.write(chunk)
      })
      src.on('end', () => { if (!dst.destroyed) dst.end() })
      return
    }
    const queue = []
    let draining = false, ended = false, nextSendAt = 0
    const CHUNK = 4096
    const drain = () => {
      if (draining) return
      draining = true
      const step = () => {
        if (dst.destroyed) { queue.length = 0; draining = false; return }
        if (queue.length === 0) {
          draining = false
          if (ended && !dst.destroyed) dst.end()
          return
        }
        const item = queue[0]
        const now = performance.now()
        const waitMs = Math.max(0, item.deliverAt - now, nextSendAt - now)
        if (waitMs > 0.5) { setTimeout(step, Math.ceil(waitMs)); return }
        const slice = item.buf.length > CHUNK ? item.buf.subarray(0, CHUNK) : item.buf
        if (item.buf.length > CHUNK) item.buf = item.buf.subarray(CHUNK)
        else queue.shift()
        if (direction === 'h2r') stats.hubToReplicaBytes += slice.length
        else stats.replicaToHubBytes += slice.length
        const txMs = Number.isFinite(rateBytesPerSec) ? (slice.length / rateBytesPerSec) * 1000 : 0
        nextSendAt = Math.max(now, nextSendAt) + txMs
        dst.write(slice)
        if (queue.length === 0 && ended && !dst.destroyed) {
          draining = false
          setTimeout(() => { if (!dst.destroyed) dst.end() }, Math.ceil(txMs))
          return
        }
        setTimeout(step, Math.max(0, Math.ceil(nextSendAt - performance.now())))
      }
      step()
    }
    src.on('data', chunk => {
      queue.push({ buf: chunk, deliverAt: performance.now() + oneWayMs })
      drain()
    })
    src.on('end', () => {
      ended = true
      if (!draining && queue.length === 0 && !dst.destroyed) {
        setTimeout(() => { if (!dst.destroyed) dst.end() }, Math.ceil(oneWayMs))
      }
    })
  }

  const server = createTcpServer(client => {
    stats.connections++
    client.setNoDelay(true)
    const upstream = tcpConnect({ host: '127.0.0.1', port: targetPort })
    upstream.setNoDelay(true)
    sockets.add(client)
    sockets.add(upstream)
    const cleanup = () => {
      sockets.delete(client)
      sockets.delete(upstream)
      client.destroy()
      upstream.destroy()
    }
    client.on('error', cleanup)
    upstream.on('error', cleanup)
    client.on('close', cleanup)
    upstream.on('close', cleanup)
    pipe(client, upstream, 'r2h')
    pipe(upstream, client, 'h2r')
  })

  return {
    stats,
    async start() {
      server.listen(0, '127.0.0.1')
      await once(server, 'listening')
      return server.address().port
    },
    async close() {
      for (const socket of sockets) socket.destroy()
      await new Promise(resolve => server.close(resolve))
    },
  }
}

test('compressSyncPayload skips small and incompressible payloads and compresses large ones', () => {
  const atThreshold = Buffer.alloc(SYNC_ZSTD_THRESHOLD, 0x41)
  const smallResult = compressSyncPayload(atThreshold)
  assert.equal(smallResult.type, FRAME.sync)
  assert.equal(smallResult.payload, atThreshold)

  const incompressible = randomBytes(SYNC_ZSTD_THRESHOLD * 4)
  const randomResult = compressSyncPayload(incompressible)
  assert.equal(randomResult.type, FRAME.sync)
  assert.equal(randomResult.payload, incompressible)

  const compressible = lines(400)
  const compressedResult = compressSyncPayload(compressible)
  assert.equal(compressedResult.type, FRAME.syncZstd)
  assert.ok(compressedResult.payload.byteLength < compressible.byteLength / 10)
  assert.deepEqual(decompressSyncPayload(compressedResult.payload), compressible)
})

test('a payload that compresses past the accepted ratio is sent plain, and one at the ratio is accepted', () => {
  const repetitive = Buffer.from('the same short line\n'.repeat(5000))
  assert.ok(repetitive.byteLength > zstdCompressSync(repetitive).byteLength * SYNC_ZSTD_MAX_RATIO)
  const plain = compressSyncPayload(repetitive)
  assert.equal(plain.type, FRAME.sync)
  assert.equal(plain.payload, repetitive)

  // Zeros after random bytes: the compressed size barely moves with the zeros, so the ratio can be set exactly.
  const noise = randomBytes(2048)
  const padded = length => Buffer.concat([noise, Buffer.alloc(length - noise.byteLength)])
  const limit = length => zstdCompressSync(padded(length)).byteLength * SYNC_ZSTD_MAX_RATIO
  let length = limit(128 * 1024)
  while (length > limit(length)) length--
  while (length + 1 <= limit(length + 1)) length++
  const atLimit = compressSyncPayload(padded(length))
  assert.equal(atLimit.type, FRAME.syncZstd)
  assert.deepEqual(decompressSyncPayload(atLimit.payload), padded(length))
  assert.equal(compressSyncPayload(padded(length + 1)).type, FRAME.sync)
  assert.throws(() => decompressSyncPayload(zstdCompressSync(padded(length + 1))), { code: 'ERR_BUFFER_TOO_LARGE' })
})

test('channel rejects zip-bombs, corrupted zstd streams, truncated streams, empty frames and wrong phases', () => {
  const sendKey = Buffer.alloc(32, 11), receiveKey = Buffer.alloc(32, 22)

  // Phase isolation: download channel refuses FRAME.syncZstd on both seal and open and cannot enable it.
  const download = channel(sendKey, receiveKey, PHASE_FRAMES.download)
  assert.throws(() => download.enableSyncZstd(), /not allowed in this phase/)
  const validZstd = zstdCompressSync(lines(200))
  assert.throws(() => download.seal(FRAME.syncZstd, validZstd))
  const downloadReceiver = channel(receiveKey, sendKey, PHASE_FRAMES.download)
  const validSyncSender = channel(sendKey, receiveKey, PHASE_FRAMES.sync)
  assert.throws(() => downloadReceiver.open(validSyncSender.seal(FRAME.syncZstd, validZstd)))

  // Empty syncZstd frame is rejected on both seal and open.
  assert.throws(() => channel(sendKey, receiveKey).seal(FRAME.syncZstd, Buffer.alloc(0)))

  // A few KiB that unpack to 105 MiB, or to 95 MiB (inside MAX_PAYLOAD), are rejected by the ratio.
  const bomb = zstdCompressSync(Buffer.alloc(105 * 1024 * 1024))
  assert.ok(bomb.byteLength < 10_000, `expected small zip-bomb payload, got ${bomb.byteLength}`)
  assert.throws(() => decompressSyncPayload(bomb), { code: 'ERR_BUFFER_TOO_LARGE' })
  assert.throws(() => decompressSyncPayload(zstdCompressSync(Buffer.alloc(95 * 1024 * 1024))), { code: 'ERR_BUFFER_TOO_LARGE' })
  // Output past MAX_PAYLOAD is rejected even when the ratio allows it.
  const oversized = zstdCompressSync(Buffer.concat([randomBytes(2 * 1024 * 1024), Buffer.alloc(MAX_PAYLOAD)]))
  assert.ok(oversized.byteLength * SYNC_ZSTD_MAX_RATIO > MAX_PAYLOAD + 2 * 1024 * 1024)
  assert.throws(() => decompressSyncPayload(oversized), { code: 'ERR_BUFFER_TOO_LARGE' })

  const senderBomb = channel(sendKey, receiveKey), receiverBomb = channel(receiveKey, sendKey)
  const sealedBomb = senderBomb.seal(FRAME.syncZstd, bomb)
  const followUp = senderBomb.seal(FRAME.sync, Buffer.from('valid follow-up'))
  assert.throws(() => receiverBomb.open(sealedBomb), { code: 'ERR_BUFFER_TOO_LARGE' })
  // Channel must stay permanently closed after rejecting a zip-bomb.
  assert.throws(() => receiverBomb.open(followUp))
  assert.throws(() => receiverBomb.seal(FRAME.sync, Buffer.from('cannot send')))

  // Corrupt and truncated zstd payloads sealed with valid AEAD tags are rejected and poison the channel.
  const badPayloads = [
    Buffer.from([0x00, 0x01, 0x02, 0x03, 0x04, 0x05]),
    validZstd.subarray(0, 4),
    validZstd.subarray(0, validZstd.length - 1),
  ]
  // Node stops after the first zstd frame, so anything around it would otherwise pass unnoticed.
  const skippable = Buffer.from([0x50, 0x2a, 0x4d, 0x18, 1, 0, 0, 0, 0])
  for (const extra of [Buffer.from([0]), Buffer.alloc(100_000), skippable, validZstd]) badPayloads.push(Buffer.concat([validZstd, extra]))
  badPayloads.push(Buffer.concat([skippable, validZstd]))
  for (const bad of badPayloads) {
    const sender = channel(sendKey, receiveKey), receiver = channel(receiveKey, sendKey)
    const sealed = sender.seal(FRAME.syncZstd, bad)
    const next = sender.seal(FRAME.sync, Buffer.from('after bad'))
    assert.throws(() => receiver.open(sealed))
    assert.throws(() => receiver.open(next))
  }

  // Un-upgraded base sync channel rejects FRAME.syncZstd before enableSyncZstd().
  const baseReceiver = channel(receiveKey, sendKey, SYNC_BASE_FRAMES)
  assert.throws(() => baseReceiver.open(channel(sendKey, receiveKey).seal(FRAME.syncZstd, validZstd)))
})

test('handshake negotiates syncZstd cleanly and stays backward-compatible with uncompressed peers', async () => {
  const project = testProject()
  const large = lines(400)
  const small = Buffer.from('tiny sync')

  for (const [clientZstd, hubZstd, expected] of [
    [true, true, true],
    [false, true, false],
    [true, false, false],
    [false, false, false],
  ]) {
    const pair = await socketPair()
    try {
      const responding = respondHandshake(pair.socket, {
        key: project.owner, projectId: project.projectId, role: 'hub', acceptRoute: () => true,
        admit: async () => ({ records: project.all }), syncZstd: hubZstd,
      })
      const client = await initiateHandshake(pair.client, {
        key: project.keys[0], projectId: project.projectId, route: ROUTE, role: 'replica',
        expectRole: 'hub', knownRecords: () => project.all, syncZstd: clientZstd,
      })
      const hub = await responding
      assert.equal(client.syncZstd, expected)
      assert.equal(hub.syncZstd, expected)

      const hubReceived = []
      const clientReceived = []
      hub.frames.attach(frame => hubReceived.push(frame))
      client.frames.attach(frame => clientReceived.push(frame))

      client.frames.sendSync(small)
      client.frames.sendSync(large)
      hub.frames.sendSync(small)
      hub.frames.sendSync(large)

      await waitFor(() => hubReceived.length === 2 && clientReceived.length === 2)
      assert.equal(hubReceived[0].type, FRAME.sync)
      assert.deepEqual(hubReceived[0].payload, small)
      assert.equal(hubReceived[1].type, expected ? FRAME.syncZstd : FRAME.sync)
      assert.deepEqual(hubReceived[1].payload, large)

      assert.equal(clientReceived[0].type, FRAME.sync)
      assert.deepEqual(clientReceived[0].payload, small)
      assert.equal(clientReceived[1].type, expected ? FRAME.syncZstd : FRAME.sync)
      assert.deepEqual(clientReceived[1].payload, large)
    } finally {
      await pair.close()
    }
  }
})

test('a non-member sending FRAME.syncZstd before welcome is cut without decompression', async () => {
  const project = testProject()
  // A bomb is refused either way. Only a valid frame shows whether the decompressor was reached: unpacked, it would
  // fail as HANDSHAKE_INVALID, for not being a control message.
  for (const payload of [zstdCompressSync(lines(200)), zstdCompressSync(Buffer.alloc(105 * 1024 * 1024))]) {
    const pair = await socketPair()
    try {
      const responding = respondHandshake(pair.socket, {
        key: project.owner, projectId: project.projectId, role: 'hub', acceptRoute: () => true,
        admit: async () => { assert.fail('must not reach admit') },
      }).catch(error => error)

      // Perform only hello/reply manually, then send a FRAME.syncZstd frame instead of hello-confirm.
      const { createHello, readReply } = await import('../lib/machine-handshake.js')
      const { deriveChannel, ephemeralKey } = await import('../lib/machine-channel.js')
      const eph = ephemeralKey()
      const hello = createHello(project.stranger, { projectId: project.projectId, route: ROUTE, role: 'replica', ephemeral: eph.wireKey })
      pair.client.send(JSON.stringify(hello))
      const [rawReply] = await once(pair.client, 'message')
      const { transcript, responder } = readReply(project.stranger, hello, JSON.parse(rawReply.toString('utf8')), { expectRole: 'hub' })
      const rawChannel = deriveChannel(eph.privateKey, responder.ephemeral, transcript, true, PHASE_FRAMES.sync)
      const closed = once(pair.client, 'close', { signal: AbortSignal.timeout(3000) })
      pair.client.send(rawChannel.seal(FRAME.syncZstd, payload))
      await closed
      const err = await responding
      assert.equal(err.code, 'CHANNEL_INVALID')
    } finally {
      await pair.close()
    }
  }
})

test('a member sending a zip-bomb or corrupted zstd frame to the live hub closes only its own socket', { timeout: 20000 }, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pardner-sync-zstd-sec-'))
  const server = new AutomergeSyncServer({
    store: hubRuntime(dir, { actors: ACTORS }),
    apiToken: 'test-token',
    httpPort: 0,
    wsPort: 0,
    logger: {},
  })
  try {
    await server.start()
    const project = await admitMembers(server.store)
    const route = `ws://127.0.0.1:${server.wsPort}/automerge`

    const connectMember = async key => {
      const socket = new WebSocket(route)
      await once(socket, 'open')
      const welcome = await initiateHandshake(socket, {
        key, projectId: project.projectId, route, role: 'replica', expectRole: 'hub', knownRecords: () => project.all,
      })
      assert.equal(welcome.syncZstd, true)
      welcome.frames.attach(() => {})
      return { socket, frames: welcome.frames }
    }

    const healthy = await connectMember(project.keys[0])
    try {
      const bomb = zstdCompressSync(Buffer.alloc(95 * 1024 * 1024))
      const corrupt = Buffer.from([0x28, 0xb5, 0x2f, 0xfd, 0xff, 0xff, 0xff])
      for (const hostilePayload of [bomb, corrupt]) {
        const hostile = await connectMember(project.keys[0])
        try {
          const closed = once(hostile.socket, 'close', { signal: AbortSignal.timeout(5000) })
          hostile.frames.send(FRAME.syncZstd, hostilePayload)
          const [code] = await closed
          assert.equal(code, 1006)
        } finally {
          hostile.socket.terminate()
        }
      }
      assert.equal(healthy.socket.readyState, WebSocket.OPEN)
      const pong = once(healthy.socket, 'pong', { signal: AbortSignal.timeout(5000) })
      healthy.socket.ping()
      await pong
    } finally {
      healthy.socket.terminate()
    }
  } finally {
    await server.stop()
    await rm(dir, { recursive: true, force: true })
  }
})

test('hub-replica 600-task catch-up is smaller compressed on LAN, converges cleanly over 100 KB/s 200ms RTT, and stays backward-compatible', { timeout: 90000 }, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'pardner-sync-zstd-'))
  const hubDir = join(dir, 'hub')
  const server = new AutomergeSyncServer({
    store: hubRuntime(hubDir, { actors: ACTORS }),
    apiToken: 'test-token',
    httpPort: 0,
    wsPort: 0,
    logger: {},
  })
  const proxies = []
  const replicas = []
  try {
    await server.start()
    const project = await admitMembers(server.store, undefined)

    const addTasks = async (count, prefix) => {
      for (let i = 0; i < count; i++) {
        const res = await server.store.execute({
          operationId: randomUUID(),
          actorId: 'alice',
          type: 'task.create',
          payload: {
            title: `${prefix} task #${i + 1}: Sync compression regression test`,
            description: `Detailed regression test task ${i + 1} verifying zstd frame compression, convergence, and slow-link catch-up across enrolled replicas.`,
            priority: ['p0', 'p1', 'p2', 'p3'][i % 4],
          },
        })
        assert.equal(res.savedLocally, true)
      }
    }

    // Seed 3 replicas with 5 base tasks so each performs realistic incremental catch-up of 600 tasks.
    await addTasks(5, 'seed')
    const dirs = [join(dir, 'rep-plain'), join(dir, 'rep-zstd-lan'), join(dir, 'rep-zstd-slow')]
    for (let i = 0; i < dirs.length; i++) {
      const seedRep = replicaRuntime(dirs[i], project, 0, { hub: server, retryMs: 50 })
      await seedRep.init()
      await waitFor(() => Object.keys(seedRep.workspace.handle.doc().threads ?? {}).length === 5, { timeoutMs: 15000 })
      await seedRep.close()
    }

    // Add 600 tasks while all replicas are offline.
    await addTasks(600, 'batch')
    const expectedCount = 605
    const expectedHeads = A.getHeads(server.store.workspace.handle.doc()).sort()

    const syncViaProxy = async (replicaDir, { rateBytesPerSec = Infinity, rttMs = 0, disableZstd = false } = {}) => {
      const proxy = createCountingProxy(server.wsPort, { rateBytesPerSec, rttMs })
      proxies.push(proxy)
      const port = await proxy.start()
      const wsUrl = `ws://127.0.0.1:${port}/automerge`
      advertiseRoutes(server, { ws: [wsUrl] })

      if (disableZstd) {
        // Simulate an older replica peer that does not advertise zstd support in hello-confirm.
        let negotiated = null
        const adapter = new TicketNetworkAdapter({
          retryMs: 100,
          getUrl: async () => wsUrl,
          handshake: async (socket, signal) => {
            const welcome = await initiateHandshake(socket, {
              key: project.keys[0],
              projectId: project.projectId,
              route: wsUrl,
              role: 'replica',
              expectRole: 'hub',
              knownRecords: () => project.all,
              signal,
              syncZstd: false,
            })
            negotiated = welcome.syncZstd
            return welcome
          },
        })
        const repo = new DurableRepo({ key: machineKey, storage: new NodeFSStorageAdapter(join(replicaDir, 'repo')), network: [adapter] })
        const t0 = performance.now()
        try {
          const handle = await repo.find(server.store.docHandle.url)
          await waitFor(() => {
            const doc = handle.doc()
            if (!doc || Object.keys(doc.threads ?? {}).length < expectedCount) return false
            const heads = A.getHeads(doc).sort()
            return heads.length === expectedHeads.length && heads.every((h, idx) => h === expectedHeads[idx])
          }, { timeoutMs: 30000, intervalMs: 10 })
          const wallMs = performance.now() - t0
          assert.equal(negotiated, false)
          await Promise.all(Object.values(repo.handles).map(h => h.whenReady()))
          return {
            totalBytes: proxy.stats.hubToReplicaBytes + proxy.stats.replicaToHubBytes,
            connections: proxy.stats.connections,
            wallMs,
          }
        } finally {
          await repo.shutdown()
          await proxy.close()
        }
      }

      const replica = replicaRuntime(replicaDir, project, 0, { hub: server, hubWsUrl: wsUrl, retryMs: 100 })
      replicas.push(replica)
      const t0 = performance.now()
      await replica.init()
      await waitFor(() => {
        const doc = replica.workspace?.handle?.doc()
        if (!doc || Object.keys(doc.threads ?? {}).length < expectedCount) return false
        const heads = A.getHeads(doc).sort()
        return heads.length === expectedHeads.length && heads.every((h, idx) => h === expectedHeads[idx])
      }, { timeoutMs: 30000, intervalMs: 10 })
      const wallMs = performance.now() - t0
      await replica.close()
      await proxy.close()
      return {
        totalBytes: proxy.stats.hubToReplicaBytes + proxy.stats.replicaToHubBytes,
        connections: proxy.stats.connections,
        wallMs,
      }
    }

    // 1. Plain uncompressed peer (backward compatibility baseline)
    const plain = await syncViaProxy(dirs[0], { disableZstd: true })
    // 2. Zstd peer on LAN
    const zstdLan = await syncViaProxy(dirs[1])
    // 3. Zstd peer on 100 KB/s, 200 ms RTT slow link
    const zstdSlow = await syncViaProxy(dirs[2], { rateBytesPerSec: 100 * 1024, rttMs: 200 })

    const ratio = plain.totalBytes / zstdLan.totalBytes
    t.diagnostic(`605 tasks: plain ${plain.totalBytes} bytes, zstd ${zstdLan.totalBytes} bytes, ${ratio.toFixed(3)}x`)
    // Automerge packs what it sends, and signatures and random IDs do not shrink: 1.09 to 1.15 times as measured.
    assert.ok(ratio > 1.05, `expected a smaller transfer, got ${ratio.toFixed(2)}x (plain=${plain.totalBytes}, zstd=${zstdLan.totalBytes})`)
    assert.equal(zstdLan.connections, 1)
    assert.equal(zstdSlow.connections, 1, 'slow-link catch-up must converge on a single WS connection without keepalive drops')
    assert.ok(zstdSlow.wallMs < 15000, `expected slow-link catch-up <15s, took ${zstdSlow.wallMs.toFixed(0)}ms`)
  } finally {
    for (const replica of replicas) await replica.close().catch(() => {})
    for (const proxy of proxies) await proxy.close().catch(() => {})
    await server.stop().catch(() => {})
    await rm(dir, { recursive: true, force: true })
  }
})
