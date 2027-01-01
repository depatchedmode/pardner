#!/usr/bin/env node

import { it } from 'node:test'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { request } from 'node:http'
import { setTimeout as delay } from 'node:timers/promises'
import { WebSocket } from 'ws'
import { cbor } from '@automerge/automerge-repo'

import {
  createTempDir,
  cleanupTempDir,
  createServer,
  withStartedServer,
  httpUrl,
  wsUrl,
  TEST_TOKEN,
  memberSocket,
  mintWsTicket,
} from '../support/resources.js'

/** A native socket that skips the machine handshake is refused and closed before any Automerge data. */
async function expectHandshakeRefusal(url) {
  const socket = await expectWebSocketOpen(url)
  const frames = []
  socket.on('message', (data, binary) => frames.push(binary ? 'binary' : JSON.parse(data.toString()).type))
  const closed = once(socket, 'close')
  socket.send(cbor.encode({ type: 'join', senderId: 'skipped-the-handshake' }))
  assert.equal((await closed)[0], 1006, 'unsolicited binary immediately cuts the unadmitted socket')
  assert.deepEqual(frames, [])
}

function withTempServer(overrides, fn) {
  const storagePath = createTempDir('pardner-sync-test-')
  try {
    return fn(createServer(storagePath, overrides))
  } finally {
    cleanupTempDir(storagePath)
  }
}

function requestWebSocketUpgrade(url, options = {}) {
  const target = new URL(url)

  return new Promise((resolve, reject) => {
    const req = request({
      hostname: target.hostname.replace(/^\[|\]$/g, ''),
      port: target.port,
      path: `${target.pathname}${target.search}`,
      method: 'GET',
      headers: {
        Connection: 'Upgrade',
        Upgrade: 'websocket',
        'Sec-WebSocket-Key': Buffer.alloc(16, 7).toString('base64'),
        'Sec-WebSocket-Version': '13',
        ...(options.origin ? { Origin: options.origin } : {}),
        ...(options.headers || {}),
      },
    })

    const timeout = setTimeout(() => {
      req.destroy(new Error(`Timed out waiting for websocket upgrade response: ${url}`))
    }, 2000)

    let settled = false
    const finish = callback => value => {
      if (settled) return
      settled = true
      clearTimeout(timeout)
      callback(value)
    }

    req.once('response', res => {
      const chunks = []
      res.on('data', chunk => chunks.push(Buffer.from(chunk)))
      res.on('end', () => {
        finish(resolve)({
          statusCode: res.statusCode,
          body: Buffer.concat(chunks).toString('utf8'),
          headers: res.headers,
        })
      })
      res.resume()
    })

    req.once('upgrade', (res, socket, head) => {
      socket.destroy()
      finish(resolve)({
        statusCode: res.statusCode ?? 101,
        body: head.toString('utf8'),
        headers: res.headers,
      })
    })

    req.once('error', finish(reject))
    req.end()
  })
}

async function expectWebSocketOpen(url, options = {}) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url, options)
    const timeout = setTimeout(() => {
      try {
        ws.terminate()
      } catch {
        // Ignore shutdown failures for test timeouts.
      }
      reject(new Error(`Timed out waiting for websocket open: ${url}`))
    }, 2000)

    const fail = message => {
      clearTimeout(timeout)
      try {
        ws.terminate()
      } catch {
        // Ignore shutdown failures after an expected rejection.
      }
      reject(new Error(message))
    }

    ws.once('open', () => {
      clearTimeout(timeout)
      resolve(ws)
    })
    ws.once('unexpected-response', (_req, res) => {
      const chunks = []
      res.on('data', chunk => chunks.push(Buffer.from(chunk)))
      res.on('end', () => {
        fail(
          `Expected websocket open, got HTTP ${res.statusCode}: ${Buffer.concat(chunks).toString('utf8')}`
        )
      })
      res.resume()
    })
    ws.once('error', error => {
      fail(`Expected websocket open, got error: ${error.message}`)
    })
  })
}

it('needs its API token and listens only on this computer', async () => {
  for (const apiToken of [undefined, '']) assert.throws(() => withTempServer({ apiToken }, () => {}), /needs its private API token/)
  await withStartedServer({}, async server => {
    for (const listener of [server.httpServer, server.wsHttpServer]) assert.equal(listener.address().address, '127.0.0.1')
  })
})

it('admits another machine only through the handshake, and takes the API token only as a header', async () => {
  await withStartedServer({}, async server => {
    ;(await memberSocket(server)).terminate()
    await expectHandshakeRefusal(wsUrl(server, '/automerge'))
    await expectHandshakeRefusal(wsUrl(server, `/automerge?token=${TEST_TOKEN}`))
    await expectHandshakeRefusal(wsUrl(server, `/automerge?ticket=${await mintWsTicket(server)}`))
    assert.equal((await requestWebSocketUpgrade(wsUrl(server, `/?token=${TEST_TOKEN}`), { origin: 'http://allowed.example' })).statusCode, 401)
    assert.equal((await fetch(httpUrl(server, `/automerge/doc?token=${TEST_TOKEN}`))).status, 401)
  })
})

it('allows authorized GET requests and allowlisted preflight requests', async () => {
  await withStartedServer({}, async server => {
    const getResponse = await fetch(httpUrl(server, '/automerge/doc'), {
      headers: {
        Authorization: `Bearer ${TEST_TOKEN}`,
        Origin: 'http://allowed.example',
      },
    })

    assert.equal(getResponse.status, 200)
    assert.equal(getResponse.headers.get('access-control-allow-origin'), 'http://allowed.example')
    assert.equal((await getResponse.json()).success, true)

    const preflightResponse = await fetch(httpUrl(server, '/automerge/doc'), {
      method: 'OPTIONS',
      headers: {
        Origin: 'http://allowed.example',
        'Access-Control-Request-Method': 'GET',
        'Access-Control-Request-Headers': 'Authorization',
      },
    })

    assert.equal(preflightResponse.status, 204)
    assert.equal(
      preflightResponse.headers.get('access-control-allow-origin'),
      'http://allowed.example'
    )
    assert.match(
      preflightResponse.headers.get('access-control-allow-headers') || '',
      /Authorization/
    )
  })
})

it('rejects disallowed origins for GET and preflight requests', async () => {
  await withStartedServer({}, async server => {
    const getResponse = await fetch(httpUrl(server, '/automerge/doc'), {
      headers: {
        Authorization: `Bearer ${TEST_TOKEN}`,
        Origin: 'http://denied.example',
      },
    })

    assert.equal(getResponse.status, 403)
    assert.match((await getResponse.json()).error, /Origin not allowed/)

    const preflightResponse = await fetch(httpUrl(server, '/automerge/doc'), {
      method: 'OPTIONS',
      headers: {
        Origin: 'http://denied.example',
        'Access-Control-Request-Method': 'GET',
      },
    })

    assert.equal(preflightResponse.status, 403)
    assert.match((await preflightResponse.json()).error, /Origin not allowed/)
    assert.equal(server.getSecurityCounters().httpOriginRejected, 2)
  })
})

it('rejects unauthorized HTTP requests and accepts authorized ones', async () => {
  await withStartedServer({}, async server => {
    const unauthorizedResponse = await fetch(httpUrl(server, '/automerge/doc'))
    assert.equal(unauthorizedResponse.status, 401)
    assert.match((await unauthorizedResponse.json()).error, /Unauthorized/)

    const authorizedResponse = await fetch(httpUrl(server, '/automerge/doc'), {
      headers: { Authorization: `Bearer ${TEST_TOKEN}` },
    })
    assert.equal(authorizedResponse.status, 200)
  })
})

it('rejects unauthorized websocket upgrades before the socket opens', async () => {
  await withStartedServer({}, async server => {
    const result = await requestWebSocketUpgrade(wsUrl(server), {
      origin: 'http://allowed.example',
    })

    assert.equal(result.statusCode, 401)
    assert.match(result.body, /Unauthorized/)
  })
})

it('rejects disallowed websocket origins before the socket opens', async () => {
  await withStartedServer({}, async server => {
    const result = await requestWebSocketUpgrade(wsUrl(server), {
      origin: 'http://denied.example',
      headers: { Authorization: `Bearer ${TEST_TOKEN}` },
    })

    assert.equal(result.statusCode, 403)
    assert.match(result.body, /Origin not allowed/)
  })
})

it('consumes websocket tickets after a single successful use and rejects expired tickets', async () => {
  await withStartedServer({ wsTicketTtlMs: 1000 }, async server => {
    const ticketResponse = await fetch(httpUrl(server, '/automerge/ws-ticket'), {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${TEST_TOKEN}`,
        Origin: 'http://allowed.example',
        'Content-Type': 'application/json',
      },
    })
    const firstTicket = (await ticketResponse.json()).ticket

    const firstConnection = await expectWebSocketOpen(wsUrl(server, `/?ticket=${firstTicket}`), {
      origin: 'http://allowed.example',
    })
    firstConnection.close()
    await once(firstConnection, 'close')

    const reusedConnection = await requestWebSocketUpgrade(wsUrl(server, `/?ticket=${firstTicket}`), {
      origin: 'http://allowed.example',
    })
    assert.equal(reusedConnection.statusCode, 401)

    const secondTicketResponse = await fetch(httpUrl(server, '/automerge/ws-ticket'), {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${TEST_TOKEN}`,
        Origin: 'http://allowed.example',
        'Content-Type': 'application/json',
      },
    })
    const secondTicket = (await secondTicketResponse.json()).ticket

    await delay(1100)

    const expiredConnection = await requestWebSocketUpgrade(wsUrl(server, `/?ticket=${secondTicket}`), {
      origin: 'http://allowed.example',
    })
    assert.equal(expiredConnection.statusCode, 401)
  })
})

it('records task-linked commits through attributed HTTP operations', async () => {
  await withStartedServer({}, async server => {
    const send = async (operationId, type, payload) => {
      const response = await fetch(httpUrl(server, '/automerge/operations'), {
        method: 'POST', headers: { Authorization: `Bearer ${TEST_TOKEN}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ operationId, actorId: 'builder', type, payload }),
      })
      assert.equal(response.status, 200)
      const receipt = await response.json()
      assert.equal(receipt.savedLocally, true)
      return receipt
    }
    const created = await send('create-commit-task', 'task.create', { title: 'Task with evidence' })
    const taskId = created.result.taskId
    const commit = { hash: '1234567890abcdef', message: 'Link commit through supported runtime', diff: { shortstat: '1 file changed' } }
    const receipt = await send('link-commit', 'task.link-commit', { taskId, commit })
    const context = server.store.workspace.taskContext(taskId)
    assert.deepEqual(context.evidence, [commit])
    const event = context.history.find(event => event.operationId === receipt.operationId)
    assert.equal(event.actorId, 'builder')
    assert.equal(event.taskId, taskId)
  })
})
