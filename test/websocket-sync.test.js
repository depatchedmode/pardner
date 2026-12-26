import { it } from 'node:test'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { setTimeout as delay } from 'node:timers/promises'
import { WebSocket } from 'ws'
import { withWorkspaceServer } from '../support/workspace-test.js'

async function withSubscribers(count, run) {
  await withWorkspaceServer(async fixture => {
    const clients = []
    try {
      for (let index = 0; index < count; index++) {
        const { ticket } = await fixture.api('/automerge/ws-ticket', {})
        const ws = new WebSocket(`ws://127.0.0.1:${fixture.server.wsPort}/?ticket=${ticket}`, {
          origin: `http://localhost:${fixture.server.httpPort}`,
        })
        const messages = []
        ws.on('message', data => messages.push(JSON.parse(data.toString())))
        const client = { ws, messages, async next(type) {
          const deadline = Date.now() + 3000
          while (true) {
            const index = messages.findIndex(message => message.type === type)
            if (index >= 0) return messages.splice(index, 1)[0]
            assert.ok(Date.now() < deadline, `Missing ${type} message`)
            await delay(10)
          }
        } }
        clients.push(client)
        await once(ws, 'open')
        client.initial = await client.next('document-state')
      }
      await run({ ...fixture, clients })
    } finally {
      await Promise.all(clients.map(async ({ ws }) => {
        if (ws.readyState === WebSocket.CLOSED) return
        const closed = once(ws, 'close')
        ws.close()
        await closed
      }))
    }
  })
}

it('a UI subscriber receives a complete initial snapshot with registered Actors', async () => {
  await withSubscribers(1, async ({ clients }) => {
    const { doc } = clients[0].initial
    assert.deepEqual(doc.tasks, {})
    assert.equal(doc.actors.builder.kind, 'agent')
    assert.equal(doc.actors.alice.kind, 'human')
    assert.ok(Array.isArray(doc.heads))
  })
})

it('HTTP task creation broadcasts the new task and its attributed operation', async () => {
  await withSubscribers(1, async ({ clients, operation }) => {
    const receipt = await operation('task.create', { title: 'Broadcast task' }, 'builder')
    assert.equal(receipt.savedLocally, true)
    const { doc } = await clients[0].next('document-update')
    assert.equal(doc.tasks[receipt.result.taskId].title, 'Broadcast task')
    assert.equal(doc.operations[receipt.operationId].actorId, 'builder')
  })
})

it('HTTP edits broadcast changed fields and their revision IDs', async () => {
  await withSubscribers(1, async ({ clients, create, update }) => {
    const taskId = await create()
    await clients[0].next('document-update')
    const receipt = await update(taskId, { outcome: 'dead-end' }, 'builder')
    const { doc } = await clients[0].next('document-update')
    assert.equal(doc.tasks[taskId].outcome, 'dead-end')
    assert.equal(doc.tasks[taskId].state, 'ended')
    assert.deepEqual(doc.tasks[taskId].revisions.outcome, [receipt.operationId])
    assert.equal(doc.operations[receipt.operationId].payload.updates.outcome, 'dead-end')
  })
})

it('HTTP comments broadcast complete content and author', async () => {
  await withSubscribers(1, async ({ clients, create, operation }) => {
    const taskId = await create()
    await clients[0].next('document-update')
    const receipt = await operation('comment.add', { taskId, text: 'Complete broadcast comment' }, 'reviewer')
    const { doc } = await clients[0].next('document-update')
    assert.equal(doc.comments[receipt.result.commentId].content, 'Complete broadcast comment')
    assert.equal(doc.comments[receipt.result.commentId].actorId, 'reviewer')
  })
})

it('every connected UI subscriber receives the same document broadcast', async () => {
  await withSubscribers(2, async ({ clients, create }) => {
    const taskId = await create({ title: 'Shared broadcast' })
    const messages = await Promise.all(clients.map(client => client.next('document-update')))
    assert.equal(messages[0].doc.tasks[taskId].title, 'Shared broadcast')
    assert.deepEqual(messages[0].doc, messages[1].doc)
  })
})

it('publishes one full board view for a burst of document and attribution notifications', async () => {
  await withSubscribers(2, async ({ server, clients, operation }) => {
    const getDoc = server.store.getDoc.bind(server.store)
    let projections = 0
    server.store.getDoc = () => { projections++; return getDoc() }

    // Reconnect can deliver board and signature changes together.
    server.store.docHandle.emit('change')
    server.store.emit('attribution')
    server.store.docHandle.emit('change')
    assert.equal(projections, 0, 'notifications return before projecting the board')

    const updates = await Promise.all(clients.map(client => client.next('document-update')))
    assert.equal(projections, 1)
    assert.deepEqual(updates[0].doc, updates[1].doc)

    const receipt = await operation('task.create', { title: 'After the burst' }, 'builder')
    assert.equal(receipt.savedLocally, true)
    const { doc } = await clients[0].next('document-update')
    assert.equal(doc.tasks[receipt.result.taskId].title, 'After the burst')
  })
})

for (const changeType of ['task-create', 'task-update', 'comment-add']) {
  it(`rejects legacy JSON ${changeType} without changing shared state`, async () => {
    await withSubscribers(2, async ({ clients, create, api }) => {
      const taskId = await create()
      await Promise.all(clients.map(client => client.next('document-update')))
      const before = (await api('/automerge/doc')).doc
      clients[0].ws.send(JSON.stringify({ type: 'document-change', agent: 'builder', change: {
        type: changeType, taskId, updates: { outcome: 'completed' },
        task: { id: 'injected', title: 'Injected task' }, comment: { text: 'Injected comment' },
      } }))
      const error = await clients[0].next('error')
      assert.equal(error.code, 'HTTP_MUTATION_REQUIRED')
      assert.deepEqual((await api('/automerge/doc')).doc, before)
      assert.equal(clients[1].messages.filter(message => message.type === 'document-update').length, 0)
    })
  })
}

it('JSON ping receives a pong without a document mutation', async () => {
  await withSubscribers(1, async ({ clients }) => {
    clients[0].ws.send(JSON.stringify({ type: 'ping' }))
    assert.equal((await clients[0].next('pong')).type, 'pong')
  })
})

it('headless operations skip UI projection and a later subscriber receives their complete state', async () => {
  await withWorkspaceServer(async ({ server, api, operation }) => {
    const getDoc = server.store.getDoc.bind(server.store)
    let projections = 0
    server.store.getDoc = () => { projections++; return getDoc() }
    const created = await operation('task.create', { title: 'Before subscribing' })
    const comment = await operation('comment.add', { taskId: created.result.taskId, text: 'Saved without a UI' })
    assert.equal(created.savedLocally, true)
    assert.equal(comment.savedLocally, true)
    assert.equal(projections, 0)
    const { ticket } = await api('/automerge/ws-ticket', {})
    const ws = new WebSocket(`ws://127.0.0.1:${server.wsPort}/?ticket=${ticket}`)
    try {
      const [bytes] = await once(ws, 'message')
      const { doc } = JSON.parse(bytes.toString())
      assert.equal(doc.tasks[created.result.taskId].title, 'Before subscribing')
      assert.equal(doc.comments[comment.result.commentId].content, 'Saved without a UI')
      assert.equal(projections, 1)
    } finally {
      const closed = once(ws, 'close')
      ws.close()
      await closed
    }
  })
})

it('caches serialized document-state across concurrent subscribers and invalidates on document change', async () => {
  await withWorkspaceServer(async ({ server, api, operation }) => {
    const created = await operation('task.create', { title: 'Cached initial snapshot' })
    const getDoc = server.store.getDoc.bind(server.store)
    let projections = 0
    server.store.getDoc = options => { projections++; return getDoc(options) }

    const connectOne = async () => {
      const { ticket } = await api('/automerge/ws-ticket', {})
      const ws = new WebSocket(`ws://127.0.0.1:${server.wsPort}/?ticket=${ticket}&view=board`, {
        origin: `http://localhost:${server.httpPort}`,
      })
      const [bytes] = await once(ws, 'message')
      return { ws, frame: JSON.parse(bytes.toString()) }
    }

    const first = await connectOne()
    const second = await connectOne()
    const third = await connectOne()
    try {
      assert.equal(projections, 1, 'identical connecting clients reuse cached document-state serialization')
      assert.equal(first.frame.doc.tasks[created.result.taskId].title, 'Cached initial snapshot')
      assert.deepEqual(second.frame, first.frame)
      assert.deepEqual(third.frame, first.frame)
    } finally {
      for (const client of [first, second, third]) {
        const closed = once(client.ws, 'close')
        client.ws.close()
        await closed
      }
    }

    const added = await operation('task.create', { title: 'Invalidates cached state' })
    const fourth = await connectOne()
    const fifth = await connectOne()
    try {
      assert.equal(projections, 2, 'document mutation invalidates cached document-state once and caches the new state')
      assert.equal(fourth.frame.doc.tasks[added.result.taskId].title, 'Invalidates cached state')
      assert.deepEqual(fifth.frame, fourth.frame)
    } finally {
      for (const client of [fourth, fifth]) client.ws.terminate()
    }
  })
})
