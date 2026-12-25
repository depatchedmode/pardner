import { once } from 'node:events'
import { WebSocket } from 'ws'
import assert from 'node:assert/strict'
import { cp, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { it } from 'node:test'
import { DatabaseSync } from 'node:sqlite'
import { change, from, getHeads, ImmutableString } from '@automerge/automerge'
import { ACTIVITY_INDEX_FILE, ActivityIndex } from '../lib/activity-index.js'
import { ChangeLog, DERIVATION_VERSION } from '../lib/change-log.js'
import { shardOf, signChange } from '../lib/change-signatures.js'
import { prepareOperation } from '../lib/workspace-commands.js'
import { canonical } from '../lib/workspace-schema.js'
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
    const { history, ...legacy } = server.store.workspace.taskContext(taskId, 'alice')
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
      const { issues, evidence, integrityConflicts } = runtime.workspace.taskContext(taskId, 'alice')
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
      const legacy = runtime.workspace[`${kind}Context`](id)
      const { revisionActivity, ...paged } = runtime.recordContext(kind, id, true)
      same(paged, legacy, `${kind}: the board view adds only revisionActivity`)
      assert.equal(legacy.revisionActivity, undefined)
      assert.deepEqual(legacy.revisions.outcome, [outcomes[kind]])
      assert.ok(revisionActivity.some(entry => entry.key === outcomes[kind] && entry.shows.actorId === 'alice'), `${kind}: the outcome's writer is listed`)
    }
  })
})

it('answers an agent’s task, vein and goal reads from the operation index as reading every operation does', { timeout: 45_000 }, async () => {
  await withHub(async ({ server, bare }) => {
    const runtime = server.store
    let count = 0
    const write = async (type, payload, actorId = 'alice') => (await runtime.execute({ operationId: `write-${count++}`, type, actorId, payload })).result
    const { veinId, goalId } = await write('vein.create', { title: 'Vein', goal: { title: 'Goal' } })
    const { taskId } = await write('task.create', { title: 'Task', veinIds: [veinId] })
    const { taskId: other } = await write('task.create', { title: 'Other' })
    await write('comment.add', { taskId, text: 'Hello @builder' })
    await write('task.link-commit', { taskId, commit: { hash: 'abc1234', message: 'Evidence' } })
    await write('task.link-issue', { taskId, repository: 'example/work', number: 7 })

    const reads = () => ({ task: runtime.taskContext(taskId, 'builder'), other: runtime.taskContext(other), vein: runtime.recordContext('vein', veinId), goal: runtime.recordContext('goal', goalId) })
    const everyOperation = () => ({ task: runtime.workspace.taskContext(taskId, 'builder'), other: runtime.workspace.taskContext(other), vein: runtime.workspace.veinContext(veinId), goal: runtime.workspace.goalContext(goalId) })
    const compare = message => same(reads(), everyOperation(), message)
    compare('at the first read')
    assert.deepEqual(reads().task.history.map(event => event.type), ['task.create', 'comment.add', 'task.link-commit', 'task.link-issue'])

    // Another task's operations are not read again for this one.
    const { historyKeys } = ActivityIndex.prototype
    const looked = []
    runtime.activityIndex.historyKeys = function (id) { const keys = historyKeys.call(this, id); looked.push(keys.length); return keys }
    reads()
    assert.deepEqual(looked, [4, 1, 2, 1])

    // A write that is not saved yet is shown, though the index covers only saved boards.
    const save = runtime.repo.saveDocument
    const entered = Promise.withResolvers(), release = Promise.withResolvers()
    runtime.repo.saveDocument = async (id, doc) => { if (id === runtime.docHandle.documentId) { entered.resolve(); await release.promise } return save(id, doc) }
    const pending = write('comment.add', { taskId, text: 'Not saved yet' })
    try {
      await entered.promise
      assert.equal(reads().task.history.length, 5)
      compare('while a write is being saved')
    } finally { release.resolve(); runtime.repo.saveDocument = save }
    await pending
    compare('after it is saved')

    // The same retry key stored as two requests, and an operation rewritten outside the write path.
    const member = await bare(1)
    const at = { replicaId: 'replica-bare', timestamp: new Date().toISOString() }
    const retry = text => prepareOperation(member.board.doc(), { operationId: 'retried', actorId: 'alice', type: 'comment.add', payload: { taskId, text } }, at).change
    const [first, second] = [retry('One request'), retry('Another request')]
    member.board.change(first)
    member.board.change(second)
    await eventually(() => reads().task.integrityConflicts.length === 1, 'the retry conflict never arrived')
    await runtime.repo.flush([runtime.docHandle.documentId])
    compare('with a retry conflict')
    const key = Object.keys(runtime.docHandle.doc().operations).find(key => runtime.docHandle.doc().operations[key].taskId?.toString() === other)
    member.board.change(doc => { doc.operations[key].recordIds = [new ImmutableString(taskId)] })
    await eventually(() => reads().other.history.length === 0, 'the rewritten operation never arrived')
    await runtime.repo.flush([runtime.docHandle.documentId])
    compare('with a rewritten operation')

    runtime.activityIndex.historyKeys = () => { throw new Error('injected history lookup failure') }
    compare('when the index fails')
  })
})
