import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import * as A from '@automerge/automerge'
import { startClient } from '../lib/client-service.js'
import { DurableRepo } from '../lib/durable-repo.js'
import { NodeFSStorageAdapter } from '../lib/nodefs-storage-adapter.js'
import { Workspace, createWorkspaceData } from '../lib/workspace.js'
import { canonical, goalContext, issueLinkIndex, plain, taskContext, veinContext } from '../lib/workspace-schema.js'
import { storageValue } from '../lib/workspace-values.js'
import { testGenesis } from '../support/genesis.js'
import { eventually, execute, withHub } from '../support/signed-hub.js'

const same = (actual, expected, message) => assert.equal(canonical(actual), canonical(expected), message)
const referencePlain = value => JSON.parse(JSON.stringify(value, (_k, v) => (typeof v === 'bigint' ? v.toString() : v)))

describe('plain() direct conversion equivalence and edge cases', () => {
  it('matches JSON.parse(JSON.stringify(value, jsonSafe)) across Automerge and JS edge cases', () => {
    const withProto = Object.assign(Object.create(null), {
      ok: 'yes',
      ['__proto__']: { polluted: true },
      nested: [new A.ImmutableString('imm'), new A.RawString('raw'), undefined, () => {}, Symbol('s'), 2n ** 70n],
    })
    const sparse = []
    sparse[2] = 'third'
    const cases = [
      null,
      true,
      false,
      0,
      -0,
      42,
      -3.14,
      NaN,
      Infinity,
      -Infinity,
      '',
      'hello',
      0n,
      2n ** 80n,
      -(2n ** 64n),
      new A.ImmutableString('stored text'),
      new A.RawString('raw text'),
      new Date('2026-06-01T12:00:00.000Z'),
      new Date(NaN),
      new Uint8Array([1, 2, 3]),
      new String('boxed'),
      new Number(7),
      new Number(NaN),
      new Boolean(false),
      sparse,
      { a: 1, b: undefined, c: () => {}, d: Symbol('x'), e: [undefined, null, 'ok', 99n] },
      { toJSON: () => ({ converted: 123n, skip: undefined, arr: [undefined, new A.ImmutableString('hi')] }) },
      { toJSON: () => undefined, fallback: 1 },
      { toJSON: 7, toString: 7, valueOf: 7 },
      withProto,
    ]
    for (const sample of cases) {
      let refOk = true, refVal
      try { refVal = referencePlain(sample) } catch { refOk = false }
      if (!refOk) {
        assert.throws(() => plain(sample))
      } else {
        assert.deepEqual(plain(sample), refVal)
      }
    }
    const plainProto = plain(withProto)
    assert.equal(Object.getPrototypeOf(plainProto), Object.prototype)
    assert.equal(Object.hasOwn(plainProto, '__proto__'), true)
    assert.deepEqual(plainProto.__proto__, { polluted: true })
    assert.equal(({}).polluted, undefined)

    // Top-level unserializable and circular values match JSON behavior.
    assert.throws(() => plain(undefined), SyntaxError)
    const cyclic = { a: 1 }
    cyclic.self = cyclic
    assert.throws(() => plain(cyclic), TypeError)

    // Automerge draft proxies inside A.change (where list proxies answer hasOwnProperty for symbols)
    const amDoc = A.from({ op: storageValue({ operationId: 'op-1', recordIds: ['t1', 't2'], changes: [{ field: 'title', old: null, new: 'hi' }] }) })
    A.change(amDoc, draft => {
      assert.deepEqual(plain(draft.op), referencePlain(draft.op))
    })
  })
})

describe('presence report validation via lightweight has-tasks IPC', () => {
  it('validates empty, valid, duplicate, invalid, non-task, and unreadable task IDs without fetching the board snapshot', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'pardner-fast-presence-'))
    const client = await startClient({ directory: dir, port: 0 })
    try {
      const conn = JSON.parse(await readFile(join(dir, 'client-connection.json'), 'utf8'))
      const headers = { Authorization: `Bearer ${conn.token}`, 'Content-Type': 'application/json' }
      const api = async (path, body) => {
        const res = await fetch(`${conn.url}/pardner/client/v1${path}`, {
          method: body === undefined ? 'GET' : 'POST', headers,
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        })
        return { status: res.status, body: await res.json() }
      }
      await api('/identity', { name: 'Presence Tester', email: 'presence@example.com', operationId: randomUUID() })
      const { body: { project } } = await api('/projects', { name: 'Presence Test', operationId: randomUUID() })
      const op = (type, payload) => api(`/projects/${project.id}/api/automerge/operations`, {
        operationId: randomUUID(), actorId: project.actorId, type, payload,
      })
      const { body: { result: { taskId } } } = await op('task.create', { title: 'Focused task' })
      const { body: { result: { goalId } } } = await op('goal.create', { title: 'A goal' })
      const { body: { result: { veinId } } } = await op('vein.create', { title: 'A vein', goalId })

      // Spy on the runtime IPC channel: presence reports must never request /automerge/doc,
      // and empty focusTaskIds must not even call IPC at all.
      const rt = await client.runtime(client.project(project.id))
      const calls = []
      const origCall = rt.call.bind(rt)
      rt.call = (method, value, opts) => {
        calls.push({ method, value })
        return origCall(method, value, opts)
      }

      const { body: { sessionId } } = await api(`/projects/${project.id}/sessions`, { kind: 'browser' })

      // 1. Empty focusTaskIds: zero IPC calls
      const r0 = await api(`/projects/${project.id}/sessions/${sessionId}/report`, { seq: 0, active: true, focusTaskIds: [] })
      assert.equal(r0.status, 200)
      assert.deepEqual(calls, [], 'empty focusTaskIds must not invoke runtime IPC')

      // 2. Valid and duplicate focusTaskIds: uses has-tasks IPC with deduplicated IDs, never /automerge/doc
      const r1 = await api(`/projects/${project.id}/sessions/${sessionId}/report`, { seq: 1, active: true, focusTaskIds: [taskId, taskId] })
      assert.equal(r1.status, 200)
      assert.deepEqual(calls, [{ method: 'has-tasks', value: [taskId] }])

      const { body: snap } = await api(`/projects/${project.id}/presence`)
      assert.deepEqual(snap.actors[0].focusTaskIds, [taskId])

      // 3. Invalid / non-task / malformed focusTaskIds all rejected with INVALID_ARGUMENT
      for (const bad of [
        null,
        'not-an-array',
        [123],
        ['__proto__'],
        ['task-000000000000000000000000'],
        [veinId],
        [goalId],
        [taskId, 'task-000000000000000000000000'],
        new Array(33).fill(taskId),
      ]) {
        const res = await api(`/projects/${project.id}/sessions/${sessionId}/report`, { seq: 2, active: true, focusTaskIds: bad })
        assert.equal(res.status, 400, `expected 400 for ${JSON.stringify(bad)}`)
        assert.equal(res.body.code, 'INVALID_ARGUMENT', `expected INVALID_ARGUMENT for ${JSON.stringify(bad)}`)
      }
      assert.ok(calls.every(c => c.method === 'has-tasks'), 'presence validation never fetched /automerge/doc')
    } finally {
      await client.stop()
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('Workspace.hasTasks rejects unreadable or deleted tasks and corrupted top-level maps', () => {
    let doc = A.from(createWorkspaceData({ actors: [{ id: 'alice', handle: 'alice', kind: 'human' }], genesis: testGenesis() }))
    const handle = { doc: () => doc, documentId: 'board', change: fn => { doc = A.change(doc, fn) } }
    const ws = new Workspace({ repo: { flush: async () => {}, persistedHeads: new Map([['board', []]]) }, handle, replicaId: 'replica-1', workspaceId: plain(doc.workspaceId), change: handle.change })
    const goodId = 'task-aaaaaaaaaaaaaaaaaaaaaaaa'
    const corruptId = 'task-bbbbbbbbbbbbbbbbbbbbbbbb'
    handle.change(d => {
      d.threads[goodId] = storageValue({ id: goodId, actorId: 'alice', created_at: '2026-01-01T00:00:00.000Z' })
      d.threads[corruptId] = null
    })
    assert.equal(ws.hasTasks([]), true)
    assert.equal(ws.hasTasks([goodId]), true)
    assert.equal(ws.hasTasks([corruptId]), false, 'unreadable task record must fail')
    assert.equal(ws.hasTasks([goodId, corruptId]), false)
    assert.equal(ws.hasTasks(['vein-aaaaaaaaaaaaaaaaaaaaaaaa']), false)
    handle.change(d => { delete d.threads[goodId] })
    assert.equal(ws.hasTasks([goodId]), false, 'deleted task must fail')
    handle.change(d => {
      d.threads[goodId] = storageValue({ id: goodId, actorId: 'alice', created_at: '2026-01-01T00:00:00.000Z' })
      d.threadFields = 7
    })
    assert.equal(ws.hasTasks([goodId]), false, 'corrupted threadFields map must fail')
  })
})

describe('indexed and unindexed single-record contexts and issue link scans', () => {
  it('returns identical taskContext, veinContext, and goalContext across indexed, paged, unpaged, pending-save, and alias-fallback paths', { timeout: 60_000 }, async () => {
    await withHub(async ({ server }) => {
      const runtime = server.store
      const runOp = (operationId, type, payload) => runtime.execute({ operationId, actorId: 'alice', type, payload })
      const { result: { goalId } } = await runOp('g1', 'goal.create', { title: 'Goal One', description: 'Top goal' })
      const { result: { goalId: goal2 } } = await runOp('g2', 'goal.create', { title: 'Goal Two' })
      const { result: { veinId } } = await runOp('v1', 'vein.create', { title: 'Vein One', goalId })
      const { result: { veinId: vein2 } } = await runOp('v2', 'vein.create', { title: 'Vein Two', goalId: goal2 })
      const { result: { taskId } } = await runOp('t1', 'task.create', { title: 'Task One', veinIds: [veinId], tags: ['a', 'b'] })
      const { result: { taskId: task2 } } = await runOp('t2', 'task.create', { title: 'Task Two', veinIds: [vein2] })
      await runOp('c1', 'comment.add', { taskId, text: 'Hello @bob' })
      const { result: { commentId: c2 } } = await runOp('c2', 'comment.add', { taskId, text: 'Will delete' })
      await runOp('c2-del', 'comment.delete', { commentId: c2, expectedRevisions: [runtime.workspace.taskContext(taskId).comments[1].revisionId] })
      await runOp('c3', 'comment.add', { taskId: task2, text: 'Comment on other task @bob' })
      await runOp('commit1', 'task.link-commit', { taskId, commit: { hash: '1234567abcdef', message: 'Fix thing' } })
      const link1 = await runOp('issue1', 'task.link-issue', { taskId, repository: 'depatchedmode/pardner', number: 101 })
      await runOp('issue2', 'task.link-issue', { taskId, repository: 'depatchedmode/pardner', number: 102 })
      await runOp('issue3', 'task.link-issue', { taskId: task2, repository: 'depatchedmode/pardner', number: 103 })
      // Unlink issue 101 and verify stale / not-found errors
      await assert.rejects(() => runOp('unlink-bad', 'task.unlink-issue', {
        taskId, repository: 'depatchedmode/pardner', number: 101, expectedRevisions: ['wrong-rev'],
      }), { code: 'STALE_UPDATE' })
      await runOp('unlink1', 'task.unlink-issue', {
        taskId, repository: 'depatchedmode/pardner', number: 101, expectedRevisions: [link1.operationId],
      })
      await assert.rejects(() => runOp('unlink-missing', 'task.unlink-issue', {
        taskId, repository: 'depatchedmode/pardner', number: 101, expectedRevisions: [link1.operationId],
      }), { code: 'NOT_FOUND' })

      await eventually(() => !runtime.attribution.unsigned.size && !runtime.attribution.activityStale && runtime.activityIndex.published, 'activity did not settle')

      // 1. Compare pre-filtered issueLinkIndex against unfiltered full scan
      const { view } = runtime.workspace.readable()
      same(issueLinkIndex(view), issueLinkIndex(view, Object.keys(view.operations)), 'pre-filtered issueLinkIndex matches full scan')
      same(issueLinkIndex(view, undefined, taskId)[taskId], issueLinkIndex(view, Object.keys(view.operations))[taskId], 'task-scoped issueLinkIndex matches full scan')

      // 2. Compare indexed runtime contexts (unpaged & paged) against unindexed Workspace direct fallback
      const directTask = runtime.workspace.taskContext(taskId, 'alice')
      const unpagedTask = runtime.taskContext(taskId, 'alice', false)
      const { revisionActivity: taskRevAct, ...pagedTask } = runtime.taskContext(taskId, 'alice', true)
      same(unpagedTask, directTask, 'indexed unpaged taskContext equals unindexed fallback')
      const { history: _h, ...unpagedNoHistory } = unpagedTask
      same(pagedTask, unpagedNoHistory, 'paged taskContext equals unpaged taskContext minus history')
      assert.ok(Array.isArray(taskRevAct) && taskRevAct.length > 0)
      assert.deepEqual(unpagedTask.issues.map(i => i.number), [102])
      assert.equal(unpagedTask.evidence.length, 1)
      assert.equal(unpagedTask.comments.length, 1)

      const directVein = runtime.workspace.veinContext(veinId)
      const unpagedVein = runtime.recordContext('vein', veinId, false)
      const { revisionActivity: veinRevAct, ...pagedVein } = runtime.recordContext('vein', veinId, true)
      same(unpagedVein, directVein, 'indexed unpaged veinContext equals unindexed fallback')
      same(pagedVein, unpagedVein, 'paged veinContext equals unpaged veinContext')
      assert.ok(Array.isArray(veinRevAct) && veinRevAct.length > 0)
      assert.deepEqual(unpagedVein.tasks.map(t => t.id), [taskId])

      const directGoal = runtime.workspace.goalContext(goalId)
      const unpagedGoal = runtime.recordContext('goal', goalId, false)
      const { revisionActivity: goalRevAct, ...pagedGoal } = runtime.recordContext('goal', goalId, true)
      same(unpagedGoal, directGoal, 'indexed unpaged goalContext equals unindexed fallback')
      same(pagedGoal, unpagedGoal, 'paged goalContext equals unpaged goalContext')
      assert.ok(Array.isArray(goalRevAct) && goalRevAct.length > 0)
      assert.deepEqual(unpagedGoal.veins.map(v => v.id), [veinId])

      // 3. Hand-crafted issue link whose result.taskId is not in recordIds triggers safe fallback
      runtime.boardChange(doc => {
        doc.operations['op-handcrafted-issue'] = storageValue({
          operationId: 'op-handcrafted-issue', requestId: 'req-handcrafted', type: 'task.link-issue',
          actorId: 'alice', replicaId: runtime.manifest.replicaId, timestamp: '2026-06-02T00:00:00.000Z',
          fingerprint: 'fp-handcrafted', payload: { taskId, repository: 'depatchedmode/pardner', number: 777 },
          recordIds: [], changes: [], result: { taskId, repository: 'depatchedmode/pardner', number: 777 },
        })
      })
      await runtime.repo.flush([runtime.docHandle.documentId])
      const afterCraft = runtime.taskContext(taskId, 'alice', false)
      assert.deepEqual(afterCraft.issues.map(i => i.number), [102, 777])
      same(afterCraft, runtime.workspace.taskContext(taskId, 'alice'), 'handcrafted issue link matches direct fallback')
    })
  })
})
