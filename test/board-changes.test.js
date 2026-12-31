import { once } from 'node:events'
import assert from 'node:assert/strict'
import { it } from 'node:test'
import { WebSocket } from 'ws'
import { canonical } from '../lib/workspace-schema.js'
import { boardChanges, withBoardChanges } from '../shared/board-changes.js'
import { eventually, execute, withHub } from '../support/signed-hub.js'

const same = (actual, expected, message) => assert.equal(canonical(actual), canonical(expected), message)
const settled = runtime => eventually(() => !runtime.attribution.unsigned.size && !runtime.attribution.activityStale, 'Activity did not finish checking')

it('sends a page that asks only what changed, and every other page the whole board', { timeout: 45_000 }, async () => {
  await withHub(async ({ server }) => {
    const runtime = server.store
    for (let i = 0; i < 6; i++) await execute(runtime, `Task ${i}`)
    await settled(runtime)
    const open = async query => {
      const ws = new WebSocket(`ws://127.0.0.1:${server.wsPort}/?view=board${query}`, { headers: { Authorization: 'Bearer signed-changes-token' } })
      const page = { ws, frames: [], board: null }
      ws.on('message', data => {
        const frame = JSON.parse(data.toString())
        if (!frame.doc) return
        page.frames.push(frame)
        page.board = withBoardChanges(page.board, frame)
        assert.ok(page.board, 'each update follows the one before it')
      })
      await once(ws, 'message')
      return page
    }
    const pages = [await open('&changes=1'), await open('')]
    try {
      const { result: { taskId } } = await execute(runtime, 'Seventh')
      const { result: { commentId } } = await runtime.execute({ operationId: 'words', type: 'comment.add', actorId: 'alice', payload: { taskId, text: 'Words' } })
      const shows = check => eventually(() => pages.every(page => check(page.board)), 'a page never showed the change')
      await shows(board => board.comments[commentId] && !board.activityPage.refreshing)
      const revisionIds = pages[0].board.comments[commentId].revisionIds
      await runtime.execute({ operationId: 'gone', type: 'comment.delete', actorId: 'alice', payload: { commentId, expectedRevisions: revisionIds } })
      await shows(board => !board.comments[commentId] && !board.activityPage.refreshing)
      const [partial, whole] = pages
      same(partial.board, whole.board)
      assert.ok(whole.frames.every(frame => !frame.changes && Object.keys(frame.doc.tasks).length >= 6))
      assert.equal(partial.frames[0].changes, undefined)
      assert.ok(partial.frames.some(frame => frame.changes && Object.keys(frame.doc.tasks).length === 1))
      assert.deepEqual(partial.frames.at(-1).changes.gone, { comments: [commentId] })
    } finally { for (const { ws } of pages) ws.terminate() }
  })
})

it('compares a board once for all the pages that were shown it', { timeout: 45_000 }, async () => {
  await withHub(async ({ server }) => {
    await execute(server.store, 'Task')
    await settled(server.store)
    const pages = []
    try {
      for (let i = 0; i < 3; i++) {
        const ws = new WebSocket(`ws://127.0.0.1:${server.wsPort}/?view=board&changes=1`, { headers: { Authorization: 'Bearer signed-changes-token' } })
        pages.push(ws)
        await once(ws, 'message')
      }
      const clients = [...server.connectedClients], board = server.store.getDoc({ paged: true })
      for (const [sent, shown] of [['only changes', board], ['a whole board', { ...board, tasks: {} }]]) {
        let compared = 0
        const counted = new Proxy(shown, { get(target, name) { if (name === 'tasks') compared++; return target[name] } })
        for (const client of clients) client.shownBoard = counted
        const frames = Promise.all(pages.map(async ws => JSON.parse((await once(ws, 'message'))[0].toString())))
        server.broadcastDocumentUpdate()
        assert.deepEqual((await frames).map(frame => Boolean(frame.changes)), Array(3).fill(sent === 'only changes'))
        assert.equal(compared, 1, sent)
      }
    } finally { for (const ws of pages) ws.terminate() }
  })
})

it('keeps hostile IDs as data and refuses an update that does not follow the board shown', () => {
  const board = (heads, tasks) => ({ heads, tasks: Object.assign(Object.create(null), tasks), comments: {}, mentions: {}, readReceipts: {} })
  const a = { id: 'a' }, b = { id: 'b' }, c = { id: 'c' }, d = { id: 'd' }
  const first = board(['1'], { a, b, c, d }), second = board(['2'], { a, b, c })
  Object.defineProperty(second.tasks, '__proto__', { value: { id: 'odd' }, enumerable: true })
  const frame = JSON.parse(JSON.stringify(boardChanges(first, second)))
  const next = withBoardChanges(first, frame)
  assert.deepEqual(Object.keys(next.tasks).sort(), ['__proto__', 'a', 'b', 'c'])
  assert.equal(next.tasks.a, a)
  assert.equal(withBoardChanges(null, frame), null)
  assert.equal(withBoardChanges(second, frame), null)
  assert.equal(boardChanges(first, board(['3'], { a: { ...a }, b: { ...b }, c: { ...c }, d })), null, 'a board that mostly changed is sent whole')
})
