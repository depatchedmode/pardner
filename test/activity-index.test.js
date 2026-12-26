import { once } from 'node:events'
import { WebSocket } from 'ws'
import assert from 'node:assert/strict'
import { cp, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { it } from 'node:test'
import { DatabaseSync } from 'node:sqlite'
import { change, clone, from, getHeads, ImmutableString, merge, Counter } from '@automerge/automerge'
import { ACTIVITY_INDEX_FILE, ActivityIndex } from '../lib/activity-index.js'
import { ChangeLog, DERIVATION_VERSION } from '../lib/change-log.js'
import { machineActor, shardOf, signChange } from '../lib/change-signatures.js'
import { actorId as actorFor } from '../lib/client-identity.js'
import { generateMachineKey } from '../lib/machine-key.js'
import { buildRecord } from '../lib/membership.js'
import { prepareOperation } from '../lib/workspace-commands.js'
import { canonical } from '../lib/workspace-schema.js'
import { storageValue } from '../lib/workspace-values.js'
import { SIGNATURE_CACHE_FILE } from '../lib/signature-cache.js'
import { eventually, execute, unsignedTiming, withHub, writeTask } from '../support/signed-hub.js'
import { hubRuntime, replicaRuntime, testProject } from '../support/machines.js'

const same = (actual, expected, message) => assert.equal(canonical(actual), canonical(expected), message)

async function ready(runtime) {
  await eventually(() => !runtime.attribution.unsigned.size && !runtime.attribution.activityStale, 'Activity did not finish checking')
}

function compareViews(runtime) {
  const full = runtime.getDoc()
  const board = runtime.getDoc({ paged: true })
  const { activity, operations, attribution, ...state } = full
  const { activity: page, activityPage, attribution: indexed, ...current } = board
  const { review, waiting, ...attributionSummary } = attribution
  same(current, state, 'current board and links equal the full view')
  same(page, activity.slice(0, 50), 'first page equals the full view')
  assert.equal(activityPage.total, activity.length)
  same(indexed, attributionSummary, 'current writers and trust counts equal the full view')
  return activity
}

it('publishes one contribution when the same change makes the same record twice', async () => {
  const index = new ActivityIndex(':memory:')
  try {
    const log = new ChangeLog({ store: index })
    const hash = 'a'.repeat(64)
    const record = { key: 'fixture', record: { recordId: 'fixture' } }
    log.add({ v: DERIVATION_VERSION, hash, kind: 'records', time: 1, records: [record, record] })
    assert.equal(await index.update(log, { stateOf: () => ({ state: 'signed' }), recordValid: () => true }, () => null), true)
    const { entries, total } = index.page()
    assert.equal(total, 1)
    assert.deepEqual(entries[0].changes.map(change => change.hash), [hash])
    assert.equal(index.writerEntry(hash).id, entries[0].id)
  } finally { index.close() }
})

it('reclaims a retired row from an earlier runtime without waiting for that runtime’s uptime', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'pardner-activity-retired-'))
  const path = join(directory, ACTIVITY_INDEX_FILE)
  let index = new ActivityIndex(path)
  try {
    const log = new ChangeLog({ store: index })
    log.add({ v: DERIVATION_VERSION, hash: 'a'.repeat(64), kind: 'unrecognised', time: 1 })
    await index.update(log, { stateOf: () => ({ state: 'signed' }) }, () => null)
    const born = index.generation
    index.db.prepare("UPDATE rows SET retired = ?, retired_at = ? WHERE born = ?")
      .run(born, Math.floor(performance.now()) + 60_000, born)
    index.close()
    index = new ActivityIndex(path)
    await eventually(() => !index.db.prepare('SELECT 1 FROM rows WHERE retired IS NOT NULL').get(), 'the retired row still exists')
  } finally {
    index.close()
    await rm(directory, { recursive: true, force: true })
  }
})

it('reopens a verified cut before reclaiming interrupted staging rows', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'pardner-activity-staged-'))
  const path = join(directory, ACTIVITY_INDEX_FILE)
  let index = new ActivityIndex(path)
  try {
    const log = new ChangeLog({ store: index })
    const recipe = { stateOf: () => ({ state: 'signed' }) }
    log.add({ v: DERIVATION_VERSION, hash: 'a'.repeat(64), kind: 'unrecognised', time: 1 })
    await index.update(log, recipe, () => null)
    index.remember('matching evidence')
    const original = index.page()
    // A committed staging slice can outlive the process before it publishes.
    index.db.prepare(`INSERT INTO rows (id, scope, born, sort_id, kind, category, sort_ms, review, waiting, body)
      SELECT id, scope, born + 1, sort_id, kind, category, sort_ms, review, waiting, body FROM rows`).run()
    index.close()
    index = new ActivityIndex(path)
    index.restore('matching evidence')
    same(index.page(), original)
    await eventually(() => !index.db.prepare('SELECT 1 FROM rows WHERE born > ?').get(index.generation), 'staging rows were not reclaimed')
    index.restore('different evidence')
    assert.equal(index.page().refreshing, true, 'a different evidence stamp still needs a rebuild')
  } finally {
    index.close()
    await rm(directory, { recursive: true, force: true })
  }
})

it('uses a sort index for board-wide Activity pages, including filtered and actor pages', async () => {
  const index = new ActivityIndex(':memory:')
  try {
    const log = new ChangeLog({ store: index })
    log.add({ v: DERIVATION_VERSION, hash: 'a'.repeat(64), kind: 'unrecognised', time: 1 })
    await index.update(log, { stateOf: () => ({ state: 'signed' }) }, () => null)
    const prepare = index.db.prepare.bind(index.db)
    const plans = []
    index.db.prepare = sql => {
      if (!sql.startsWith('SELECT body, sort_ms, id, row_id')) return prepare(sql)
      const stmt = prepare(sql)
      return { all: (...args) => {
        plans.push(prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...args).map(row => row.detail).join(' '))
        return stmt.all(...args)
      } }
    }
    for (const query of [{}, { show: 'changes' }, { show: 'review' }, { actor: 'alice' }]) index.page(query)
    assert.equal(plans.length, 4)
    for (const plan of plans) assert.doesNotMatch(plan, /TEMP B-TREE/)
    assert.match(plans[0], /activity_time/)
    assert.match(plans[3], /activity_actor/)
  } finally { index.close() }
})

it('keeps the general operation reader while an alias remains and recovers after its removal', () => {
  const index = new ActivityIndex(':memory:')
  try {
    const heads = letter => [letter.repeat(64)]
    const doc = from({ operations: { alternate: { operationId: 'recorded', requestId: 'request', type: 'task.link-issue',
      fingerprint: 'fixture', recordIds: ['task'] } } })
    const changes = () => null
    assert.equal(index.updateOperationKeys(doc, heads('a'), changes), false)
    index.db.exec(`CREATE TRIGGER forbid_rewrite BEFORE DELETE ON operation_keys
      BEGIN SELECT RAISE(ABORT, 'unneeded index rewrite'); END`)
    assert.equal(index.updateOperationKeys(doc, heads('b'), changes), false)
    index.db.exec('DROP TRIGGER forbid_rewrite')
    const repaired = change(doc, next => { delete next.operations.alternate })
    assert.equal(index.updateOperationKeys(repaired, heads('c'), changes), true)
    assert.deepEqual(index.issueKeys(), [])
  } finally { index.close() }
})

it('keeps a cursor on its original cut while a member adds and changes the Activity visible at the head', { timeout: 45_000 }, async () => {
  await withHub(async ({ server, replica }) => {
    const writer = await replica(0)
    const created = await execute(writer, 'Page Activity')
    const { taskId } = created.result
    const edit = (operationId, type, payload) => writer.execute({ operationId, type, payload, actorId: 'alice' })
    await edit('link-issue', 'task.link-issue', { taskId, repository: 'example/work', number: 7 })
    for (let i = 0; i < 8; i++) await edit(`history-${i}`, 'comment.add', { taskId, text: `note ${i}` })
    await eventually(() => server.store.getDoc().activity.some(entry => entry.shows?.comment?.text === 'note 7'), 'history did not arrive')
    await ready(server.store)
    const read = async query => {
      const response = await fetch(`http://127.0.0.1:${server.httpPort}/automerge/activity?${new URLSearchParams(query)}`,
        { headers: { Authorization: 'Bearer signed-changes-token' } })
      return { status: response.status, body: await response.json() }
    }
    const query = { subject: taskId, limit: '3', order: 'chronological' }
    const full = compareViews(server.store)
    const expected = full.filter(entry => entry.shows?.recordIds.includes(taskId))
    const first = (await read(query)).body
    same(first.entries, expected.slice(0, 3))

    const receipt = await edit('arriving', 'comment.add', { taskId, text: 'while reading older entries' })
    assert.equal(receipt.savedLocally, true)
    assert.equal((await edit('arriving', 'comment.add', { taskId, text: 'while reading older entries' })).replayed, true)
    await eventually(() => server.store.getDoc().activity.some(entry => entry.key === receipt.operationId), 'new change did not arrive')
    await ready(server.store)
    const backdated = prepareOperation(writer.docHandle.doc(), { operationId: 'backdated', actorId: 'alice', type: 'comment.add',
      payload: { taskId, text: 'An incoming entry that sorts after the cursor' } },
    { replicaId: writer.manifest.replicaId, timestamp: '2000-01-01T00:00:00Z' })
    writer.boardChange(backdated.change)
    await writer.repo.flush([writer.docHandle.documentId])
    await eventually(() => server.store.getDoc().activity.some(entry => entry.key === backdated.event.operationId), 'backdated entry did not arrive')
    await ready(server.store)
    const fresh = (await read(query)).body
    assert.equal(fresh.total, first.total + 2)
    assert.ok(fresh.entries.some(entry => entry.key === receipt.operationId))
    const invalid = await read({ ...query, subject: 'different-task', cursor: first.cursor })
    assert.equal(invalid.status, 409)
    const joined = [...first.entries]
    let cursor = first.cursor
    while (cursor) {
      const { status, body } = await read({ ...query, cursor })
      assert.equal(status, 200)
      assert.equal(body.total, first.total)
      joined.push(...body.entries)
      cursor = body.cursor
    }
    same(joined, expected, 'all original entries appear once, with their original flags and signers')
    const { revisionActivity, ...indexed } = server.store.taskContext(taskId, 'alice', true)
    const { history, ...legacy } = server.store.taskContext(taskId, 'alice', false)
    same(indexed, legacy)
    assert.equal(history.length, fresh.total)
    assert.ok(revisionActivity.some(entry => entry.key === created.operationId))
  })
})

it('keeps a subscribed stale projection off the first acknowledged edit', { timeout: 45_000 }, async () => {
  await withHub(async ({ server }) => {
    const runtime = server.store
    await ready(runtime)
    const ws = new WebSocket(`ws://127.0.0.1:${server.wsPort}/?view=board`, {
      headers: { Authorization: 'Bearer signed-changes-token' },
    })
    try {
      const [initial] = await once(ws, 'message', { signal: AbortSignal.timeout(5000) })
      assert.equal(JSON.parse(initial.toString()).type, 'document-state')
      const observed = []
      ws.on('message', data => { const frame = JSON.parse(data.toString()); if (frame.type === 'document-update') observed.push(frame.doc) })
      const index = runtime.activityIndex
      index.invalidate()
      const update = index.update.bind(index)
      const saves = []
      index.update = (...args) => {
        if (!index.valid) saves.push(runtime.status().savedLocally)
        return update(...args)
      }
      const saveDocument = runtime.repo.saveDocument
      const entered = Promise.withResolvers()
      const release = Promise.withResolvers()
      runtime.repo.saveDocument = async (id, doc) => {
        if (id === runtime.docHandle.documentId) { entered.resolve(); await release.promise }
        return saveDocument(id, doc)
      }
      const edit = execute(runtime, 'Save before projecting to the board')
      try {
        await entered.promise
        const pending = runtime.getDoc({ paged: true })
        assert.ok(Object.values(pending.tasks).some(task => task.title === 'Save before projecting to the board'))
        assert.equal(pending.activityPage.refreshing, true)
        runtime.activityPage()
        assert.deepEqual(saves, [], 'reads leave the previous projection in place while the edit is saving')
      } finally {
        release.resolve()
        runtime.repo.saveDocument = saveDocument
      }
      const receipt = await edit
      assert.equal(receipt.savedLocally, true)
      await eventually(() => observed.some(doc => doc.tasks[receipt.result.taskId]), 'the board subscriber did not see the edit')
      assert.deepEqual(saves, [true], 'the rebuild begins after the board is saved')
    } finally { ws.terminate() }
  })
})

it('refreshes a verdict when its signature arrives and rebuilds on a recently enrolled machine offline', { timeout: 60_000 }, async () => {
  await withHub(async ({ server, project, replica, bare, root }) => {
    const sender = await bare(0)
    const pending = writeTask(sender, 'A signature is still in transit')
    const tracked = () => server.store.activityPage({ subject: pending.taskId }).entries[0]
    const past = await eventually(tracked, 'the unsigned entry never arrived')
    assert.notEqual(past.changes[0].state, 'signed')
    await eventually(() => tracked()?.changes[0].state === 'unattributed', 'the timer did not publish a verdict without a new write')
    sender.signatures.change(doc => { doc[shardOf(pending.hash)][pending.hash] = signChange(sender.key, project.projectId, pending.hash) })
    await eventually(() => tracked()?.changes[0].state === 'signed', 'the Activity signer did not refresh')

    const directory = join(root, 'recipient')
    const recipient = await replica(1, { directory })
    await ready(recipient)
    const expected = compareViews(recipient)
    assert.ok(expected.some(entry => entry.key === pending.operationId))
    await recipient.close()
    await server.stop()
    for (const file of [ACTIVITY_INDEX_FILE, SIGNATURE_CACHE_FILE]) {
      for (const suffix of ['', '-wal', '-shm']) await rm(join(directory, file + suffix), { force: true })
    }
    const reopened = replicaRuntime(directory, project, 1, { hub: server })
    try {
      await reopened.init()
      assert.equal(reopened.status().hubConnected, false)
      await ready(reopened)
      same(compareViews(reopened), expected)
    } finally { await reopened.close() }
  }, { hubOptions: { attribution: unsignedTiming } })
})

it('keeps known authorship warnings and reads task evidence from the board when its index fails', { timeout: 45_000 }, async () => {
  await withHub(async ({ server }) => {
    const runtime = server.store
    const { result: { taskId } } = await execute(runtime, 'Authorship fixture')
    const edit = (operationId, type, payload) => runtime.execute({ operationId, type, actorId: 'alice', payload: { taskId, ...payload } })
    const { result: { commentId } } = await edit('comment', 'comment.add', { text: 'Original words' })
    await edit('commit', 'task.link-commit', { commit: { hash: 'abc1234', message: 'Evidence' } })
    await edit('issue', 'task.link-issue', { repository: 'example/work', number: 7 })
    runtime.boardChange(doc => { doc.commentBodies[commentId].value = new ImmutableString('Changed outside its operation') })
    await runtime.repo.flush([runtime.docHandle.documentId])
    await ready(runtime)
    const prior = runtime.getDoc({ paged: true }).attribution
    assert.ok(prior.comments[commentId]?.changedBy?.length)

    const save = runtime.repo.saveDocument
    const entered = Promise.withResolvers(), release = Promise.withResolvers()
    runtime.repo.saveDocument = async (id, doc) => {
      if (id === runtime.docHandle.documentId) { entered.resolve(); await release.promise }
      return save(id, doc)
    }
    const receipt = execute(runtime, 'An unrelated edit')
    try {
      await entered.promise
      const pending = runtime.getDoc({ paged: true }).attribution
      assert.equal(pending.summary.activityRefreshing, true)
      assert.deepEqual(pending.comments[commentId], prior.comments[commentId])
    } finally {
      release.resolve()
      runtime.repo.saveDocument = save
    }
    await receipt
    await ready(runtime)
    const index = runtime.activityIndex
    const lookup = index.taskKeys
    index.taskKeys = () => { throw new Error('injected task evidence lookup failure') }
    try {
      const fallback = runtime.taskContext(taskId, 'alice', true)
      assert.equal(fallback.evidence.length, 1)
      assert.equal(fallback.issues.length, 1)
      assert.ok(runtime.activityPage().entries.length, 'the unrelated Activity projection remains available')
    } finally { index.taskKeys = lookup }
    const context = runtime.taskContext(taskId, 'alice', true)
    assert.equal(context.evidence.length, 1)
    assert.equal(context.issues.length, 1)

    const issueKeys = index.issueKeys
    let failedReads = 0
    index.issueKeys = () => { failedReads++; throw new Error('injected board issue lookup failure') }
    try {
      for (let i = 0; i < 2; i++) assert.equal(runtime.getDoc({ paged: true }).tasks[taskId].issues.length, 1)
      assert.equal(failedReads, 2, 'a fallback result does not suppress same-head retries')
    } finally { index.issueKeys = issueKeys }
    assert.equal(runtime.getDoc({ paged: true }).tasks[taskId].issues.length, 1, 'a read at the same heads can recover')

    index.db.prepare("UPDATE metadata SET value = '[' WHERE key = 'operation-heads'").run()
    assert.equal(runtime.taskContext(taskId, 'alice', true).issues.length, 1, 'malformed operation heads rebuild on demand')
    index.db.prepare("INSERT INTO operation_unreadable VALUES ('test', '{}')").run()
    assert.equal(runtime.taskContext(taskId, 'alice', true).evidence.length, 1, 'malformed diagnostics rebuild at the same heads')
  })
})

it('keeps acknowledged links and evidence visible before a later save finishes', async () => {
  await withHub(async ({ server }) => {
    const runtime = server.store
    const { result: { taskId } } = await execute(runtime, 'Acknowledged evidence')
    const edit = (operationId, type, payload) => runtime.execute({ operationId, type, actorId: 'alice', payload: { taskId, ...payload } })
    assert.equal((await edit('issue', 'task.link-issue', { repository: 'example/work', number: 7 })).savedLocally, true)
    assert.equal((await edit('commit', 'task.link-commit', { commit: { hash: 'abc1234', message: 'Evidence' } })).savedLocally, true)
    const entered = Promise.withResolvers(), release = Promise.withResolvers()
    const save = runtime.repo.saveDocument
    runtime.repo.saveDocument = async (id, doc) => {
      if (id === runtime.docHandle.documentId) { entered.resolve(); await release.promise }
      return save(id, doc)
    }
    const later = execute(runtime, 'Later save')
    try {
      await entered.promise
      const { issues, evidence, integrityConflicts } = runtime.taskContext(taskId, 'alice', false)
      const paged = runtime.taskContext(taskId, 'alice', true)
      assert.equal(issues.length, 1)
      assert.equal(evidence.length, 1)
      same({ issues: paged.issues, evidence: paged.evidence, integrityConflicts: paged.integrityConflicts }, { issues, evidence, integrityConflicts })
      same(runtime.getDoc({ paged: true }).tasks[taskId].issues, issues)
    } finally {
      release.resolve()
      runtime.repo.saveDocument = save
      await later
    }
  })
})

it('retains the published cut and warnings when a replacement cut fails to write', async () => {
  await withHub(async ({ server }) => {
    const runtime = server.store
    const { result: { taskId } } = await execute(runtime, 'Keep a published cut')
    const { result: { commentId } } = await runtime.execute({
      operationId: 'original-comment', type: 'comment.add', actorId: 'alice', payload: { taskId, text: 'Initial text' },
    })
    runtime.boardChange(doc => {
      doc.commentBodies[commentId].value = new ImmutableString('Edited without an event')
      delete doc.branchBases
    })
    await runtime.repo.flush([runtime.docHandle.documentId])
    await ready(runtime)
    const before = runtime.getDoc({ paged: true })
    assert.ok(before.attribution.comments[commentId]?.changedBy.length)
    const rootWriters = doc => doc.unreadable.find(item => item.kind === 'root' && item.id === 'branchBases')?.writers
    assert.ok(rootWriters(before)?.length)
    same(rootWriters(before), rootWriters(runtime.getDoc()), 'a missing root includes its writers')

    runtime.indexedAuthorshipMemo = null
    const index = runtime.activityIndex
    const first = runtime.activityPage({ limit: 1 })
    const expected = runtime.activityPage({ limit: 1, cursor: first.cursor })
    const write = index.write
    index.write = () => { throw new Error('injected projection write failure') }
    try {
      index.invalidate()
      runtime.attribution.scheduleActivityUpdate()
      await eventually(() => runtime.attribution.failures.last?.error === 'injected projection write failure', 'replacement did not run')
      const stale = runtime.getDoc({ paged: true })
      assert.equal(stale.attribution.summary.activityRefreshing, true)
      assert.equal(stale.attribution.authorshipStatus, 'stale')
      same(stale.attribution.comments[commentId], before.attribution.comments[commentId], 'the saved warning memo survives without an in-memory copy')
      same(runtime.activityPage({ limit: 1, cursor: first.cursor }), expected, 'the old cursor remains valid')

      index.discardPublished()
      const lostCut = runtime.getDoc({ paged: true })
      assert.equal(lostCut.attribution.authorshipStatus, 'stale')
      same(rootWriters(lostCut), rootWriters(before))
      assert.equal(lostCut.unreadable.find(item => item.id === 'branchBases').authorshipStatus, 'stale')
      assert.equal(lostCut.attribution.summary.review, before.attribution.summary.review)
      assert.equal(lostCut.attribution.summary.waiting, before.attribution.summary.waiting)
      same(lostCut.attribution.comments[commentId], before.attribution.comments[commentId])

      index.db.exec("DELETE FROM memo WHERE key LIKE 'authorship:%'")
      runtime.indexedAuthorshipMemo = null
      const cold = runtime.getDoc({ paged: true })
      assert.equal(cold.attribution.authorshipStatus, 'unknown')
      assert.equal(cold.attribution.summary.review, null)
      assert.equal(cold.attribution.comments, undefined)
      assert.equal(rootWriters(cold), null)
      assert.equal(cold.unreadable.find(item => item.id === 'branchBases').authorshipStatus, 'unknown')
    } finally { index.write = write }
    await ready(runtime)
    const fresh = runtime.getDoc({ paged: true })
    assert.notEqual(fresh.activityPage.version, before.activityPage.version)
    assert.equal(fresh.attribution.authorshipStatus, undefined)
    same(fresh.attribution.comments[commentId], before.attribution.comments[commentId])
  })
})

it('keeps review counts aligned with Activity when the saved authorship check is older', async () => {
  await withHub(async ({ server }) => {
    const runtime = server.store
    const { result: { taskId } } = await execute(runtime, 'Check without a browser open')
    const { result: { commentId } } = await runtime.execute({
      operationId: 'comment-to-check', type: 'comment.add', actorId: 'alice', payload: { taskId, text: 'Initial comment' },
    })
    await ready(runtime)
    const before = runtime.getDoc({ paged: true })

    runtime.boardChange(doc => {
      doc.commentBodies[commentId].value = new ImmutableString('Changed outside the recorded operation')
    })
    const [editHash] = getHeads(runtime.docHandle.doc())
    await runtime.repo.flush([runtime.docHandle.documentId])
    await ready(runtime)
    const reviewPage = runtime.activityPage({ show: 'review' })
    assert.equal(reviewPage.total, before.attribution.summary.review + 1)
    assert.ok(runtime.getDoc().attribution.comments[commentId].changedBy.some(writer => writer.change === editHash))

    runtime.indexedAuthorshipMemo = null
    runtime.activityIndex.invalidate()
    const stale = runtime.getDoc({ paged: true })
    assert.equal(stale.attribution.authorshipStatus, 'earlier')
    assert.equal(stale.attribution.summary.review, reviewPage.total)
    assert.equal(stale.attribution.summary.reviewFromEarlierCheck, undefined)
    same(stale.attribution.comments[commentId], before.attribution.comments[commentId])

    runtime.activityIndex.discardPublished()
    const lostCut = runtime.getDoc({ paged: true })
    assert.equal(lostCut.attribution.summary.review, before.attribution.summary.review)
    assert.equal(lostCut.attribution.summary.reviewFromEarlierCheck, true)
  })
})

it('checks incomplete authorship memos again and drops a cut damaged during the check', async () => {
  await withHub(async ({ server }) => {
    const runtime = server.store
    const { result: { taskId } } = await execute(runtime, 'Recheck an incomplete memo')
    const { result: { commentId } } = await runtime.execute({
      operationId: 'comment-in-memo', type: 'comment.add', actorId: 'alice', payload: { taskId, text: 'Initial comment' },
    })
    runtime.boardChange(doc => { doc.commentBodies[commentId].value = new ImmutableString('Changed outside Activity') })
    await runtime.repo.flush([runtime.docHandle.documentId])
    await ready(runtime)
    const index = runtime.activityIndex
    const memoKey = `authorship:${runtime.manifest.workspaceId}:${runtime.machineKey.machineId}`
    const evidence = runtime.attribution.activityEvidence()
    index.rememberMemo(memoKey, evidence, {})
    const rechecked = runtime.getDoc({ paged: true })
    assert.equal(rechecked.attribution.authorshipStatus, undefined)
    assert.ok(rechecked.attribution.comments[commentId]?.changedBy.length)

    index.rememberMemo(memoKey, evidence, {
      counts: { review: 0, waiting: 0 },
      writers: { comments: { [commentId]: { changedBy: ['invalid'] } }, deletions: {}, registers: {} },
      roots: {},
    })
    runtime.indexedAuthorshipMemo = null
    const writerEntry = index.writerEntry
    index.writerEntry = () => { throw new Error('damaged writer entry') }
    try {
      const board = runtime.getDoc({ paged: true })
      assert.equal(board.attribution.authorshipStatus, 'unknown')
      assert.equal(board.attribution.summary.review, null)
      assert.equal(board.activityPage.refreshing, true)
      assert.equal(board.activityPage.total, 0)
      assert.notEqual(board.activityPage.version, rechecked.activityPage.version)
      assert.deepEqual(board.activity, [])
    } finally { index.writerEntry = writerEntry }
  })
})

it('admits an edit in the middle of an Activity rebuild and preserves the older cursor', { timeout: 45_000 }, async () => {
  await withHub(async ({ server }) => {
    const runtime = server.store
    for (let i = 0; i < 12; i++) await execute(runtime, `Before rebuild ${i}`)
    await ready(runtime)
    const first = runtime.activityPage({ limit: 2 })
    const older = runtime.activityPage({ limit: 2, cursor: first.cursor })
    const index = runtime.activityIndex
    const saved = Promise.withResolvers()
    const release = Promise.withResolvers()
    const save = runtime.repo.saveDocument
    const write = index.write
    let edit
    runtime.repo.saveDocument = async (id, doc) => {
      if (edit && id === runtime.docHandle.documentId) { saved.resolve(); await release.promise }
      return save(id, doc)
    }
    index.write = (...args) => {
      edit ??= execute(runtime, 'Arrived during the rebuild')
      return write.call(index, ...args)
    }
    index.invalidate()
    runtime.attribution.schedule()
    try {
      await saved.promise
      assert.ok(index.updating, 'the edit reached storage while the rebuild was still staging rows')
      same(runtime.activityPage({ limit: 2, cursor: first.cursor }), older)
    } finally {
      index.write = write
      runtime.repo.saveDocument = save
      release.resolve()
    }
    assert.equal((await edit).savedLocally, true)
    await ready(runtime)
    assert.equal(runtime.activityPage().total, first.total + 1)
    same(runtime.activityPage({ limit: 2, cursor: first.cursor }), older)
  })
})

it('rebuilds from signed files offline when the index is absent or belongs to a different cut', async () => {
  const root = await mkdtemp(join(tmpdir(), 'pardner-activity-index-'))
  const directory = join(root, 'replica')
  const project = testProject({ members: 0 })
  const options = { project, actors: [{ id: 'fixture', handle: 'fixture', kind: 'human' }] }
  let runtime = hubRuntime(directory, options)
  try {
    await runtime.init()
    const first = await runtime.execute({ operationId: 'first', type: 'task.create', actorId: 'fixture', payload: { title: 'First' } })
    await ready(runtime)
    compareViews(runtime)
    await runtime.close()
    await cp(join(directory, ACTIVITY_INDEX_FILE), join(root, 'stale.sqlite'))

    runtime = hubRuntime(directory, options)
    await runtime.init()
    assert.equal(runtime.activityIndex.valid, true, 'a matching checkpoint was restored')
    const request = { operationId: 'second', type: 'task.create', actorId: 'fixture', payload: { title: 'Second' } }
    const second = await runtime.execute(request)
    assert.equal(second.savedLocally, true)
    assert.equal((await runtime.execute(request)).replayed, true)
    await ready(runtime)
    const expected = compareViews(runtime)
    await runtime.close()

    for (const file of [ACTIVITY_INDEX_FILE, SIGNATURE_CACHE_FILE]) {
      for (const suffix of ['', '-wal', '-shm']) await rm(join(directory, file + suffix), { force: true })
    }
    await cp(join(root, 'stale.sqlite'), join(directory, ACTIVITY_INDEX_FILE))
    for (const mode of ['stale', 'missing', 'damaged metadata', 'damaged body', 'missing row', 'invalid projection', 'unreadable file']) {
      if (mode === 'missing') await rm(join(directory, ACTIVITY_INDEX_FILE))
      if (mode === 'unreadable file') await writeFile(join(directory, ACTIVITY_INDEX_FILE), 'not a database')
      if (mode.startsWith('damaged')) {
        const db = new DatabaseSync(join(directory, ACTIVITY_INDEX_FILE))
        if (mode === 'damaged metadata') db.prepare('UPDATE derivations SET roots = ? WHERE hash = ?').run('{broken', second.heads[0])
        else db.prepare('UPDATE derivations SET body = ? WHERE hash = ?').run(Buffer.from('broken'), second.heads[0])
        db.close()
      }
      if (mode === 'missing row') {
        const db = new DatabaseSync(join(directory, ACTIVITY_INDEX_FILE))
        db.prepare('DELETE FROM rows WHERE id = ?').run(second.heads[0])
        db.close()
      }
      if (mode === 'invalid projection') {
        const db = new DatabaseSync(join(directory, ACTIVITY_INDEX_FILE))
        db.prepare("UPDATE metadata SET value = '[' WHERE key = 'projection'").run()
        db.close()
      }
      runtime = hubRuntime(directory, options)
      await runtime.init()
      if (mode === 'damaged body') {
        const firstPage = runtime.activityPage()
        assert.equal(firstPage.refreshing, true, 'the damaged row is contained and repaired on demand')
      } else assert.equal(runtime.activityIndex.valid, false, `${mode} cache needs validation`)
      assert.deepEqual(getHeads(runtime.docHandle.doc()), second.heads, 'acknowledged edit survived')
      await ready(runtime)
      const rebuilt = compareViews(runtime)
      same(rebuilt, expected, 'rebuild from the two replicated documents and membership evidence')
      assert.ok(rebuilt.some(entry => entry.key === first.operationId))
      if (mode === 'invalid projection') assert.notEqual(runtime.activityIndex.db.location(), null, 'the repaired checkpoint is stored on disk')
      if (mode === 'unreadable file') assert.ok((await readdir(directory)).some(file => file.startsWith(`${ACTIVITY_INDEX_FILE}.damaged-`)))
      await runtime.close()
    }
  } finally {
    await runtime.close()
    await rm(root, { recursive: true, force: true })
  }
})

it('reads the Activity of the operations that wrote a vein’s and a goal’s fields on the board view', async () => {
  await withHub(async ({ server }) => {
    const runtime = server.store
    const write = (operationId, type, payload) => runtime.execute({ operationId, type, actorId: 'alice', payload })
    const { result: { veinId, goalId } } = await write('vein', 'vein.create', { title: 'Edge caching', goal: { title: 'p95 under 200ms' } })
    const outcomes = {}
    for (const [kind, id] of [['vein', veinId], ['goal', goalId]]) {
      const { revisions } = runtime.recordContext(kind, id, false)
      const receipt = await write(`${kind}-outcome`, `${kind}.update`, { [`${kind}Id`]: id, updates: { outcome: 'dead-end' }, expectedRevisions: { outcome: revisions.outcome } })
      outcomes[kind] = receipt.operationId
    }
    await ready(runtime)
    for (const [kind, id] of [['vein', veinId], ['goal', goalId]]) {
      const legacy = runtime.recordContext(kind, id, false)
      const { revisionActivity, ...paged } = runtime.recordContext(kind, id, true)
      same(paged, legacy, `${kind}: the board view adds only revisionActivity`)
      assert.equal(legacy.revisionActivity, undefined)
      assert.deepEqual(legacy.revisions.outcome, [outcomes[kind]])
      assert.ok(revisionActivity.some(entry => entry.key === outcomes[kind] && entry.shows.actorId === 'alice'), `${kind}: the outcome's writer is listed`)
    }
  })
})

function allPagedActivity(runtime) {
  const entries = []
  let cursor = undefined
  do {
    const page = runtime.activityPage(cursor ? { cursor } : {})
    entries.push(...page.entries)
    cursor = page.cursor
  } while (cursor)
  return entries
}

it('updates Activity and operation_keys incrementally across profile, machine add, custom agent label, and machine removals', { timeout: 60_000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'pardner-activity-membership-inc-'))
  const project = testProject({ members: 2 })
  const ownerActor = actorFor(project.owner.machineId)
  const m0Actor = actorFor(project.keys[0].machineId)
  const m1Actor = actorFor(project.keys[1].machineId)
  const customAgent = actorFor(project.keys[1].machineId, 'custom-harness')
  const runtime = hubRuntime(root, {
    project,
    actors: [
      { id: ownerActor, handle: 'owner', kind: 'human' },
      { id: m0Actor, handle: 'member0', kind: 'human' },
      { id: m1Actor, handle: 'member1', kind: 'human' },
      { id: customAgent, handle: 'm1-custom', kind: 'agent' },
    ],
  })
  try {
    await runtime.init()
    await runtime.addRecords(project.records)
    const { result: { taskId } } = await runtime.execute({ operationId: 'seed-task', type: 'task.create', actorId: ownerActor, payload: { title: 'Seed' } })
    await runtime.execute({ operationId: 'seed-issue', type: 'task.link-issue', actorId: ownerActor, payload: { taskId, repository: 'example/work', number: 12 } })
    // Seed 50 signed pre-removal edits by member1 plus 1 custom-harness edit (initially actorMismatch).
    let m1Doc = clone(runtime.docHandle.doc(), { actor: machineActor(project.keys[1]) })
    const m1Sigs = []
    for (let i = 0; i < 50; i++) {
      const prep = prepareOperation(m1Doc, {
        operationId: `m1-pre-${i}`, actorId: m1Actor, type: 'comment.add', payload: { taskId, text: `Pre ${i}` },
      }, { replicaId: 'm1-replica', timestamp: new Date(1_700_000_000_000 + i * 1000).toISOString() })
      m1Doc = change(m1Doc, prep.change)
      const hash = getHeads(m1Doc)[0]
      m1Sigs.push({ hash, machineId: project.keys[1].machineId, signature: signChange(project.keys[1], project.projectId, hash) })
    }
    const customPrep = prepareOperation(m1Doc, {
      operationId: 'm1-custom-op', actorId: customAgent, type: 'comment.add', payload: { taskId, text: 'Custom harness edit' },
    }, { replicaId: 'm1-replica', timestamp: new Date(1_700_000_100_000).toISOString() })
    m1Doc = change(m1Doc, customPrep.change)
    const customHash = getHeads(m1Doc)[0]
    m1Sigs.push({ hash: customHash, machineId: project.keys[1].machineId, signature: signChange(project.keys[1], project.projectId, customHash) })
    runtime.signatureCache.add(m1Sigs)
    runtime.workspace.signatures.change(doc => { for (const { hash, signature } of m1Sigs) doc[shardOf(hash)][hash] = signature })
    runtime.docHandle.update(doc => merge(doc, m1Doc))
    await runtime.repo.flush(runtime.workspace.documents())
    await ready(runtime)
    compareViews(runtime)
    same(allPagedActivity(runtime), runtime.getDoc().activity)
    assert.equal(runtime.getDoc({ paged: true }).attribution.summary.review, 1, 'unlabelled custom harness edit starts flagged')

    // Snapshot base doc BEFORE member1's removal so we can also make 50 concurrent (post-removal) edits.
    let m1PostDoc = clone(runtime.docHandle.doc(), { actor: machineActor(project.keys[1]) })

    // Spy on ActivityIndex.rebuild and block full operation_keys wipe (trigger allows per-key deletes only if keys wiped? No: clean records writes zero deletes).
    let rebuilds = 0
    const origRebuild = runtime.activityIndex.rebuild.bind(runtime.activityIndex)
    runtime.activityIndex.rebuild = (...args) => { rebuilds++; return origRebuild(...args) }
    runtime.activityIndex.db.exec(`CREATE TRIGGER forbid_op_keys_wipe BEFORE DELETE ON operation_keys
      BEGIN SELECT RAISE(ABORT, 'unexpected operation_keys delete'); END`)

    const verifyIncremental = async label => {
      await ready(runtime)
      assert.equal(rebuilds, 0, `${label}: must not trigger full ActivityIndex.rebuild()`)
      compareViews(runtime)
      same(allPagedActivity(runtime), runtime.getDoc().activity, `${label}: all paginated entries match full rebuild`)
      assert.deepEqual(runtime.getDoc({ paged: true }).tasks[taskId].issues.length, 1, `${label}: operation_keys preserved`)
    }

    // 1. Profile update
    const profileRecord = buildRecord(project.owner, {
      projectId: project.projectId, kind: 'profile', subject: project.ownerId, displayName: 'Owner Renamed', email: 'owner@example.test',
    })
    await runtime.addRecords([profileRecord])
    await verifyIncremental('profile update')

    // 2. Machine admission (brand new member with 0 edits)
    const extraKey = generateMachineKey()
    const extraRecord = project.admit(extraKey, 2)
    await runtime.addRecords([extraRecord])
    await verifyIncremental('machine add')

    // 3. Agent label for custom harness clears m1's actorMismatch incrementally
    const labelRecord = buildRecord(project.keys[1], {
      projectId: project.projectId, kind: 'agent.name', subject: customAgent, machineId: project.keys[1].machineId,
      displayName: 'Custom Harness', harness: 'custom-harness',
    })
    await runtime.addRecords([labelRecord])
    await verifyIncremental('custom agent.name label')
    assert.equal(runtime.getDoc({ paged: true }).attribution.summary.review, 0, 'custom harness label cleared actorMismatch')

    // 4. Machine removal with 0 edits (member0)
    await runtime.addRecords([project.remove(project.keys[0])])
    await verifyIncremental('remove machine with 0 edits')
    assert.equal(runtime.getDoc({ paged: true }).attribution.summary.removed, 0)

    // 5. Machine removal with 50 pre-removal edits (member1) — pre-removal edits stay signed
    await runtime.addRecords([project.remove(project.keys[1])])
    await verifyIncremental('remove machine with 50 pre-removal edits')
    assert.equal(runtime.getDoc({ paged: true }).attribution.summary.removed, 0)

    // 6. Now merge 50 concurrent edits by removed member1 (not ancestors of removal write) -> flagged as removed incrementally
    const m1PostSigs = []
    for (let i = 0; i < 50; i++) {
      const prep = prepareOperation(m1PostDoc, {
        operationId: `m1-post-${i}`, actorId: m1Actor, type: 'comment.add', payload: { taskId, text: `Post ${i}` },
      }, { replicaId: 'm1-replica', timestamp: new Date(1_700_000_200_000 + i * 1000).toISOString() })
      m1PostDoc = change(m1PostDoc, prep.change)
      const hash = getHeads(m1PostDoc)[0]
      m1PostSigs.push({ hash, machineId: project.keys[1].machineId, signature: signChange(project.keys[1], project.projectId, hash) })
    }
    runtime.activityIndex.db.exec('DROP TRIGGER forbid_op_keys_wipe')
    runtime.signatureCache.add(m1PostSigs)
    runtime.workspace.signatures.change(doc => { for (const { hash, signature } of m1PostSigs) doc[shardOf(hash)][hash] = signature })
    runtime.docHandle.update(doc => merge(doc, m1PostDoc))
    await runtime.repo.flush(runtime.workspace.documents())
    await verifyIncremental('50 concurrent edits by removed machine')
    assert.equal(runtime.getDoc({ paged: true }).attribution.summary.removed, 50)

    // 7. Admit removal record BEFORE it enters the board (extraKey with 1 edit), then write it to the board -> transitions signed -> removed -> signed incrementally
    const extraActor = actorFor(extraKey.machineId)
    await runtime.execute({ operationId: 'register-extra', type: 'actor.register', actorId: ownerActor, payload: { id: extraActor, handle: 'extra', kind: 'human' } })
    let extraDoc = clone(runtime.docHandle.doc(), { actor: machineActor(extraKey) })
    const extraPrep = prepareOperation(extraDoc, {
      operationId: 'extra-pre-op', actorId: extraActor, type: 'comment.add', payload: { taskId, text: 'Before removal' },
    }, { replicaId: 'extra-replica', timestamp: new Date(1_700_000_300_000).toISOString() })
    extraDoc = change(extraDoc, extraPrep.change)
    const extraHash = getHeads(extraDoc)[0]
    const extraSig = { hash: extraHash, machineId: extraKey.machineId, signature: signChange(extraKey, project.projectId, extraHash) }
    runtime.signatureCache.add([extraSig])
    runtime.workspace.signatures.change(doc => { doc[shardOf(extraHash)][extraHash] = extraSig.signature })
    runtime.docHandle.update(doc => merge(doc, extraDoc))
    await runtime.repo.flush(runtime.workspace.documents())
    await verifyIncremental('extra machine pre-removal edit')
    assert.equal(runtime.attribution.stateOf(extraHash).state, 'signed')

    const removeExtra = project.remove(extraKey)
    runtime.records.admit([removeExtra])
    // Invoke attribution.onMembership() before harvest writes removeExtra into the board (as on a replica ahead of board sync).
    runtime.attribution.onMembership()
    await verifyIncremental('extra machine removed before board write')
    assert.equal(runtime.attribution.stateOf(extraHash).state, 'removed')

    runtime.boardChange(doc => { doc.membership[removeExtra.recordId] = storageValue(removeExtra) })
    await runtime.repo.flush(runtime.workspace.documents())
    await verifyIncremental('extra machine removal written to board reverts pre-removal edit to signed')
    assert.equal(runtime.attribution.stateOf(extraHash).state, 'signed')
  } finally {
    await runtime.close()
    await rm(root, { recursive: true, force: true })
  }
})

it('handles 65-200 change reconnect batches incrementally in slices without breaking cursors or losing concurrent edits', { timeout: 60_000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'pardner-activity-batch-inc-'))
  const project = testProject({ members: 0 })
  const ownerActor = actorFor(project.owner.machineId)
  const runtime = hubRuntime(root, {
    project,
    actors: [{ id: ownerActor, handle: 'owner', kind: 'human' }],
  })
  try {
    await runtime.init()
    runtime.attribution.paused = true
    const { result: { taskId } } = await runtime.execute({ operationId: 'batch-task', type: 'task.create', actorId: ownerActor, payload: { title: 'Batch board' } })
    let seq = 0
    for (let i = 0; i < 400; i++) {
      const prep = prepareOperation(runtime.docHandle.doc(), {
        operationId: `base-${i}`, actorId: ownerActor, type: 'comment.add', payload: { taskId, text: `Base ${i}` },
      }, { replicaId: runtime.manifest.replicaId, timestamp: new Date(1_700_000_000_000 + (++seq) * 1000).toISOString() })
      runtime.boardChange(prep.change)
    }
    await runtime.repo.flush(runtime.workspace.documents())
    runtime.attribution.paused = false
    runtime.attribution.schedule()
    await ready(runtime)
    const beforePage1 = runtime.activityPage({ limit: 10 })
    const beforePage2 = runtime.activityPage({ limit: 10, cursor: beforePage1.cursor })

    let rebuilds = 0
    const origRebuild = runtime.activityIndex.rebuild.bind(runtime.activityIndex)
    runtime.activityIndex.rebuild = (...args) => { rebuilds++; return origRebuild(...args) }

    // Merge 120 changes (> 64, <= 40% of 402 -> incremental sliced catchup, not rebuild)
    runtime.attribution.paused = true
    let branchDoc = clone(runtime.docHandle.doc(), { actor: machineActor(project.owner) })
    const sigs = []
    for (let i = 0; i < 120; i++) {
      const prep = prepareOperation(branchDoc, {
        operationId: `reconnect-${i}`, actorId: ownerActor, type: 'comment.add', payload: { taskId, text: `Reconnect ${i}` },
      }, { replicaId: 'reconnected-peer', timestamp: new Date(1_700_000_000_000 + (++seq) * 1000).toISOString() })
      branchDoc = change(branchDoc, prep.change)
      const hash = getHeads(branchDoc)[0]
      sigs.push({ hash, machineId: project.owner.machineId, signature: signChange(project.owner, project.projectId, hash) })
    }
    runtime.signatureCache.add(sigs)
    runtime.workspace.signatures.change(doc => { for (const { hash, signature } of sigs) doc[shardOf(hash)][hash] = signature })
    runtime.docHandle.update(doc => merge(doc, branchDoc))
    await runtime.repo.flush(runtime.workspace.documents())
    while (!runtime.attribution.log.complete) runtime.attribution.log.slice({ ms: Infinity })
    runtime.attribution.log.save()
    assert.equal(runtime.activityIndex.dirty.size, 120)

    // Inject a concurrent live edit during incremental update to prove dirty-set swap preserves it.
    let liveEdit
    const origWrite = runtime.activityIndex.write
    runtime.activityIndex.write = function (...args) {
      if (!liveEdit) {
        const prep = prepareOperation(runtime.docHandle.doc(), {
          operationId: 'live-during-batch', actorId: ownerActor, type: 'comment.add', payload: { taskId, text: 'Arrived mid-batch' },
        }, { replicaId: runtime.manifest.replicaId, timestamp: new Date(1_700_000_000_000 + (++seq) * 1000).toISOString() })
        runtime.boardChange(prep.change)
        liveEdit = prep.event.operationId
      }
      return origWrite.apply(this, args)
    }
    try {
      await runtime.attribution.refreshActivity()
    } finally {
      runtime.activityIndex.write = origWrite
    }
    await runtime.repo.flush(runtime.workspace.documents())
    runtime.attribution.paused = false
    runtime.attribution.schedule()
    await ready(runtime)

    assert.equal(rebuilds, 0, '120-change reconnect batch must stay incremental on a 402-row board')
    same(runtime.activityPage({ limit: 10, cursor: beforePage1.cursor }), beforePage2, 'existing cursor stayed on its original cut')
    compareViews(runtime)
    const all = allPagedActivity(runtime)
    same(all, runtime.getDoc().activity)
    assert.ok(all.some(entry => entry.key === liveEdit), 'concurrent edit during sliced catchup was not lost')
    assert.equal(all.length, beforePage1.total + 121)

    // Exceeding the 40% proportional threshold falls back to rebuild cleanly.
    const bigBatch = 250 // > 40% of 523
    runtime.attribution.paused = true
    let bigDoc = clone(runtime.docHandle.doc(), { actor: machineActor(project.owner) })
    const bigSigs = []
    for (let i = 0; i < bigBatch; i++) {
      const prep = prepareOperation(bigDoc, {
        operationId: `big-${i}`, actorId: ownerActor, type: 'comment.add', payload: { taskId, text: `Big ${i}` },
      }, { replicaId: 'reconnected-peer', timestamp: new Date(1_700_000_000_000 + (++seq) * 1000).toISOString() })
      bigDoc = change(bigDoc, prep.change)
      const hash = getHeads(bigDoc)[0]
      bigSigs.push({ hash, machineId: project.owner.machineId, signature: signChange(project.owner, project.projectId, hash) })
    }
    runtime.signatureCache.add(bigSigs)
    runtime.workspace.signatures.change(doc => { for (const { hash, signature } of bigSigs) doc[shardOf(hash)][hash] = signature })
    runtime.docHandle.update(doc => merge(doc, bigDoc))
    await runtime.repo.flush(runtime.workspace.documents())
    runtime.attribution.paused = false
    runtime.attribution.schedule()
    await ready(runtime)
    assert.equal(rebuilds, 1, 'batch exceeding 40% proportional threshold falls back to rebuild')
    compareViews(runtime)
  } finally {
    await runtime.close()
    await rm(root, { recursive: true, force: true })
  }
})

it('currentWriters(index) matches full currentWriters() across clean, unsigned, actor-mismatch, removed, conflicted, foreign, deleted, and unreadable comments', { timeout: 60_000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'pardner-activity-comment-writers-'))
  const project = testProject({ members: 1 })
  const ownerActor = actorFor(project.owner.machineId)
  const m0Actor = actorFor(project.keys[0].machineId)
  const runtime = hubRuntime(root, {
    project,
    actors: [
      { id: ownerActor, handle: 'owner', kind: 'human' },
      { id: m0Actor, handle: 'member0', kind: 'human' },
    ],
  })
  try {
    await runtime.init()
    await runtime.addRecords(project.records)
    const { result: { taskId } } = await runtime.execute({ operationId: 'cw-task', type: 'task.create', actorId: ownerActor, payload: { title: 'Comment writers' } })

    // 1. Clean comments (including an edited one)
    const clean = await runtime.execute({ operationId: 'cw-clean', type: 'comment.add', actorId: ownerActor, payload: { taskId, text: 'Clean' } })
    const cleanId = clean.result.commentId
    const cleanRev = runtime.workspace.handle.doc().commentBodies[cleanId].operationId
    await runtime.execute({ operationId: 'cw-clean-edit', type: 'comment.edit', actorId: ownerActor, payload: { commentId: cleanId, text: 'Clean edited', expectedRevisions: [cleanRev] } })

    // 2. Actor-mismatch comment (owner machine acting as m0Actor)
    const mismatch = await runtime.execute({ operationId: 'cw-mismatch', type: 'comment.add', actorId: m0Actor, payload: { taskId, text: 'Wrong machine' } })

    // 3. Deleted comment
    const toDelete = await runtime.execute({ operationId: 'cw-del', type: 'comment.add', actorId: ownerActor, payload: { taskId, text: 'Delete me' } })
    const delId = toDelete.result.commentId
    await runtime.execute({ operationId: 'cw-del-op', type: 'comment.delete', actorId: ownerActor, payload: { commentId: delId, expectedRevisions: [toDelete.operationId] } })

    // 4. Foreign write mutating commentBodies[id].value in place
    const foreignBody = await runtime.execute({ operationId: 'cw-foreign-body', type: 'comment.add', actorId: ownerActor, payload: { taskId, text: 'Before foreign body' } })
    runtime.boardChange(doc => { doc.commentBodies[foreignBody.result.commentId].value = new ImmutableString('Mutated body') })

    // 5. Foreign write mutating comments[id].actorId in place
    const foreignAuthor = await runtime.execute({ operationId: 'cw-foreign-author', type: 'comment.add', actorId: ownerActor, payload: { taskId, text: 'Before foreign author' } })
    runtime.boardChange(doc => { doc.comments[foreignAuthor.result.commentId].actorId = new ImmutableString(m0Actor) })

    // 6. Conflicted concurrent overwrite on doc.comments[id]
    const conflicted = await runtime.execute({ operationId: 'cw-conflict', type: 'comment.add', actorId: ownerActor, payload: { taskId, text: 'Conflicted comment' } })
    let forkDoc = clone(runtime.docHandle.doc(), { actor: machineActor(project.keys[0]) })
    forkDoc = change(forkDoc, doc => { doc.comments[conflicted.result.commentId] = { id: conflicted.result.commentId, taskId, actorId: new ImmutableString(m0Actor), created_at: new ImmutableString('2025-01-01T00:00:00Z') } })
    const forkHash = getHeads(forkDoc)[0]
    const forkSig = { hash: forkHash, machineId: project.keys[0].machineId, signature: signChange(project.keys[0], project.projectId, forkHash) }
    runtime.signatureCache.add([forkSig])
    runtime.workspace.signatures.change(doc => { doc[shardOf(forkHash)][forkHash] = forkSig.signature })
    runtime.docHandle.update(doc => merge(doc, forkDoc))

    // 7. Removed machine post-removal comment
    await runtime.addRecords([project.remove(project.keys[0])])
    let removedDoc = clone(runtime.docHandle.doc(), { actor: machineActor(project.keys[0]) })
    const remPrep = prepareOperation(removedDoc, {
      operationId: 'cw-removed', actorId: m0Actor, type: 'comment.add', payload: { taskId, text: 'After removal' },
    }, { replicaId: 'm0-replica', timestamp: new Date().toISOString() })
    removedDoc = change(removedDoc, remPrep.change)
    const remHash = getHeads(removedDoc)[0]
    const remSig = { hash: remHash, machineId: project.keys[0].machineId, signature: signChange(project.keys[0], project.projectId, remHash) }
    runtime.signatureCache.add([remSig])
    runtime.workspace.signatures.change(doc => { doc[shardOf(remHash)][remHash] = remSig.signature })
    runtime.docHandle.update(doc => merge(doc, removedDoc))

    // 8. Unsigned comment (merged without signature -> pending)
    let unsignedDoc = clone(runtime.docHandle.doc(), { actor: machineActor(generateMachineKey()) })
    const unsPrep = prepareOperation(unsignedDoc, {
      operationId: 'cw-unsigned', actorId: ownerActor, type: 'comment.add', payload: { taskId, text: 'Unsigned comment' },
    }, { replicaId: 'stranger', timestamp: new Date().toISOString() })
    unsignedDoc = change(unsignedDoc, unsPrep.change)
    runtime.docHandle.update(doc => merge(doc, unsignedDoc))

    await runtime.repo.flush(runtime.workspace.documents())
    await eventually(() => runtime.attribution.log.complete && !runtime.attribution.activityStale, 'Activity did not settle')

    const indexedWriters = runtime.currentWriters(runtime.activityIndex)
    const fullWriters = runtime.currentWriters()
    same(indexedWriters, fullWriters, 'flagged-only currentWriters(index) matches full currentWriters()')
    assert.equal(indexedWriters.comments[cleanId], undefined, 'clean edited comment is not listed')
    assert.ok(indexedWriters.comments[mismatch.result.commentId]?.changedBy.length)
    assert.ok(indexedWriters.comments[foreignBody.result.commentId]?.changedBy.length)
    assert.ok(indexedWriters.comments[foreignAuthor.result.commentId]?.changedBy.length)
    assert.ok(indexedWriters.comments[conflicted.result.commentId]?.changedBy.length)
    assert.ok(indexedWriters.comments[remPrep.event.result.commentId]?.changedBy.length)
    assert.ok(indexedWriters.comments[unsPrep.event.result.commentId]?.changedBy.length)
    assert.ok(indexedWriters.deletions[delId]?.length)

    // 9. Unreadable write (Automerge Counter in doc.comments) exercises incompleteEffects fallback
    runtime.boardChange(doc => { doc.comments['counter-comment'] = new Counter(1) })
    await runtime.repo.flush(runtime.workspace.documents())
    await eventually(() => runtime.attribution.log.complete && !runtime.attribution.activityStale, 'Activity did not settle after unreadable write')
    same(runtime.currentWriters(runtime.activityIndex), runtime.currentWriters(), 'incompleteEffects fallback matches full currentWriters()')
    assert.ok(runtime.currentWriters(runtime.activityIndex).comments['counter-comment']?.changedBy.length)
  } finally {
    await runtime.close()
    await rm(root, { recursive: true, force: true })
  }
})
