import { test } from 'node:test'
import assert from 'node:assert/strict'
import { cp, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import * as A from '@automerge/automerge'
import { ACTIVITY_INDEX_FILE } from '../lib/activity-index.js'
import { deriveAll } from '../lib/change-log.js'
import { activityView } from '../lib/activity.js'
import { OperationError, commentView, issueLinkIndex, linkAlternatives, plain, recordState, taskState } from '../lib/workspace-schema.js'
import { prepareOperation } from '../lib/workspace-commands.js'
import { WorkspaceRuntime } from '../lib/workspace-runtime.js'
import { storageValue } from '../lib/workspace-values.js'
import { ACTORS, ALICE, BOB, actorsOf, board, signedByActor } from '../support/activity-fixture.js'
import { hubRuntime, projectFor } from '../support/machines.js'

// Rule: honest work is never flagged. Over seeded random histories of several replicas working as the real write path
// does (offline periods, concurrent edits of one field, comments and links, retries of one request on two replicas,
// branches and merges, conflicts resolved, then merges), no entry on any replica needs review.

const SEEDS = Number(process.env.PARDNER_REPLICA_SEEDS ?? 12)
const STEPS = Number(process.env.PARDNER_REPLICA_STEPS ?? 160)

function random(seed) {
  let state = seed >>> 0
  return () => { state = (Math.imul(state, 1664525) + 1013904223) >>> 0; return state / 2 ** 32 }
}

// Two machines of Alice's (one also runs her Builder agent) and two of Bob's, each with its own Automerge actor.
const REPLICAS = [
  { name: 'alice-laptop', actor: `${ALICE}${'11'.repeat(8)}`, actorIds: ['alice'] },
  { name: 'alice-desktop', actor: `${ALICE}${'12'.repeat(8)}`, actorIds: ['alice', 'builder'] },
  { name: 'bob-laptop', actor: `${BOB}${'21'.repeat(8)}`, actorIds: ['bob'] },
  { name: 'bob-desktop', actor: `${BOB}${'22'.repeat(8)}`, actorIds: ['bob'] },
]
const HANDLES = ['alice', 'bob', 'builder', 'scout', 'scouter']
const OUTCOMES = [null, 'completed', 'dead-end', 'abandoned']
const WORDS = ['plan', 'draft', 'check', 'ship', 'review', 'fix', 'note', 'idea']

/** One replica's history: its own document, its Automerge actor, the Actors it acts as, and whether it is online. */
function replicas(start) {
  return REPLICAS.map(replica => ({ ...replica, doc: A.clone(start, { actor: replica.actor }), online: true, clock: 0 }))
}

/** A generator of plausible requests for one replica's board as it now is. */
function requests(rand) {
  const pick = list => list[Math.floor(rand() * list.length)]
  // Most work lands on a few busy records, so replicas often edit one field concurrently.
  const busy = list => (rand() < 0.6 ? list[Math.floor(rand() * Math.min(2, list.length))] : pick(list))
  const words = (n = 2) => Array.from({ length: n }, () => pick(WORDS)).join(' ')
  const mention = () => (rand() < 0.4 ? ` @${pick(HANDLES)}` : '')
  const ids = map => Object.keys(map ?? {})
  return (doc, actorId) => {
    const threads = ids(doc.threads), ofKind = kind => threads.filter(id => id.startsWith(`${kind}-`))
    const tasks = ofKind('task'), goals = ofKind('goal'), veins = ofKind('vein')
    const comments = ids(doc.comments).filter(id => !doc.deletedComments[id])
    const own = comments.filter(id => plain(doc.comments[id]).actorId === actorId)
    const choices = []
    // An agent registered on one replica, sometimes also on another while they are apart: one ID twice (with one handle
    // or two), or one handle under two IDs.
    if (rand() < 0.05) choices.push(() => ({ type: 'actor.register', payload: { id: `agent-scout-${Math.floor(rand() * 2)}`, handle: pick(['scout', 'scouter']), kind: 'agent', displayName: 'Scout' } }))
    choices.push(() => ({ type: 'task.create', payload: { title: `Task ${words()}`, ...(veins.length && rand() < 0.3 ? { veinIds: [pick(veins)] } : {}) } }))
    choices.push(() => ({ type: 'goal.create', payload: { title: `Goal ${words()}` } }))
    if (goals.length) choices.push(() => ({ type: 'vein.create', payload: { title: `Vein ${words()}`, goalId: pick(goals) } }))
    if (tasks.length) {
      const taskId = busy(tasks)
      const state = taskState(doc, taskId)
      const field = rand() < 0.5 ? pick(['title', 'outcome']) : pick(['title', 'description', 'outcome', 'priority', 'assignee', 'tags', 'order'])
      const value = { title: `Title ${words()}`, description: words(4), outcome: pick(OUTCOMES), priority: pick(['p0', 'p1', 'p2', 'p3']),
        assignee: rand() < 0.2 ? null : pick(HANDLES), tags: [pick(WORDS), pick(WORDS)], order: Math.floor(rand() * 1000) }[field]
      // A conflict is usually resolved when it is seen: to a new value, or to the one shown.
      if (Object.hasOwn(state.conflicts, field)) {
        const resolve = { type: 'task.resolve', payload: { taskId, field, value: rand() < 0.5 ? value : state.task[field], expectedRevisions: state.revisions[field] } }
        if (rand() < 0.7) return { ...resolve, actorId }
        choices.push(() => resolve)
      } else {
        choices.push(() => ({ type: 'task.update', payload: { taskId, updates: { [field]: value }, expectedRevisions: { [field]: state.revisions[field] } } }))
        choices.push(() => ({ type: 'task.update', payload: { taskId, updates: { [field]: state.task[field] }, expectedRevisions: { [field]: state.revisions[field] } } }))
      }
      choices.push(() => ({ type: 'task.handoff', payload: { taskId, to: pick(HANDLES), message: `Over to you${mention()}`,
        expectedRevisions: { assignee: state.revisions.assignee } } }))
      choices.push(() => ({ type: 'comment.add', payload: { taskId, text: `${words(3)}${mention()}` } }))
      choices.push(() => ({ type: 'task.link-commit', payload: { taskId, commit: { hash: 'abcdef1234567'.slice(0, 7 + Math.floor(rand() * 6)), message: words(3) } } }))
      choices.push(() => ({ type: 'task.link-issue', payload: { taskId, repository: 'example/pardner', number: 1 + Math.floor(rand() * 3) } }))
      const links = issueLinkIndex(doc)[taskId] ?? []
      if (links.length) { const link = pick(links); choices.push(() => ({ type: 'task.unlink-issue', payload: { taskId, repository: link.repository, number: link.number, expectedRevisions: link.revisions } })) }
      if (!state.task.branch_of) choices.push(() => ({ type: 'task.branch', payload: { taskId, name: words(1) } }))
      if (state.task.branch_of && !state.task.merged) {
        const parent = taskState(doc, state.task.branch_of).revisions
        choices.push(() => ({ type: 'task.merge', payload: { branchId: taskId, expectedRevisions: parent } }))
      }
      if (veins.length) {
        const veinId = pick(veins)
        const linked = linkAlternatives(doc, taskId, veinId)
        choices.push(() => ({ type: 'task.link-vein', payload: { taskId, veinId } }))
        if (linked.some(link => link.value === true)) choices.push(() => ({ type: 'task.unlink-vein', payload: { taskId, veinId, expectedRevisions: linked.map(link => link.operationId) } }))
      }
      const visible = comments.filter(id => plain(doc.comments[id]).taskId === taskId)
      if (visible.length) {
        const view = commentView(doc, pick(visible))
        choices.push(() => ({ type: 'read.mark', payload: { taskId, comments: [{ commentId: view.id, revisionId: view.revisionId }] } }))
      }
    }
    if (own.length) {
      const view = commentView(doc, busy(own))
      if (view.conflicts.length) choices.push(() => ({ type: 'comment.resolve', payload: { commentId: view.id, text: rand() < 0.5 ? view.content : `${words(3)}${mention()}`, expectedRevisions: view.revisionIds } }))
      else choices.push(() => ({ type: 'comment.edit', payload: { commentId: view.id, text: `${words(3)}${mention()}`, expectedRevisions: view.revisionIds } }))
      if (rand() < 0.3) choices.push(() => ({ type: 'comment.delete', payload: { commentId: view.id, expectedRevisions: view.revisionIds } }))
    }
    for (const [kind, list] of [['goal', goals], ['vein', veins]]) {
      if (!list.length) continue
      const id = busy(list)
      const state = recordState(doc, kind, id)
      const field = pick(kind === 'goal' ? ['title', 'outcome', 'description'] : ['title', 'outcome', 'description', 'goalId'])
      if (field === 'goalId' && !goals.length) continue
      const value = { title: `${kind} ${words()}`, description: words(4), outcome: pick(OUTCOMES), goalId: pick(goals) }[field]
      if (Object.hasOwn(state.conflicts, field)) {
        const resolve = { type: `${kind}.resolve`, payload: { [`${kind}Id`]: id, field, value: rand() < 0.5 ? value : state.record[field], expectedRevisions: state.revisions[field] } }
        if (rand() < 0.7) return { ...resolve, actorId }
        choices.push(() => resolve)
      }
      else choices.push(() => ({ type: `${kind}.update`, payload: { [`${kind}Id`]: id, updates: { [field]: value }, expectedRevisions: { [field]: state.revisions[field] } } }))
    }
    return { ...pick(choices)(), actorId }
  }
}

/** Runs `request` on `replica` as its write path would: one change, or nothing when the write path refuses it. */
function perform(replica, request, operationId) {
  let prepared
  try {
    prepared = prepareOperation(replica.doc, { ...request, operationId }, { replicaId: `replica-${replica.name}`, timestamp: new Date(Date.UTC(2026, 10, 1, 9) + replica.clock++ * 1000).toISOString() })
  } catch (error) {
    if (error instanceof OperationError || error?.code) return null
    throw error
  }
  if (prepared.replayed) return null
  replica.doc = A.change(replica.doc, prepared.change)
  return A.getHeads(replica.doc)[0]
}

/** Every online replica exchanges everything with every other, as through the hub. */
function syncOnline(all) {
  const online = all.filter(replica => replica.online)
  if (online.length < 2) return
  let merged = A.clone(online[0].doc)
  for (const replica of online.slice(1)) merged = A.merge(merged, replica.doc)
  for (const replica of online) replica.doc = A.merge(replica.doc, merged)
  A.free(merged)
}

function history(seed) {
  const rand = random(seed)
  const all = replicas(board().doc)
  const next = requests(rand)
  let count = 0, retries = 0, refused = 0
  const later = []
  for (let step = 0; step < STEPS; step++) {
    const roll = rand()
    if (roll < 0.08) {
      // An offline period begins or ends; at least one replica stays online.
      const replica = all[Math.floor(rand() * all.length)]
      if (!replica.online || all.filter(other => other.online).length > 1) replica.online = !replica.online
    } else if (roll < 0.25) syncOnline(all)
    else {
      const replica = all[Math.floor(rand() * all.length)]
      const actorId = replica.actorIds[Math.floor(rand() * replica.actorIds.length)]
      let request
      try { request = next(replica.doc, actorId) } catch (error) { if (error instanceof OperationError) continue; throw error }
      const operationId = `op-${seed}-${count++}`
      if (!perform(replica, request, operationId)) { refused++; continue }
      // The same request retried on another of the Actor's replicas, as a client does when its first answer is lost:
      // at once, or a few steps later, against whatever that replica's board then holds.
      if (rand() < 0.15) {
        const twins = all.filter(other => other !== replica && other.actorIds.includes(actorId))
        const twin = twins[Math.floor(rand() * twins.length)]
        if (twin) later.push({ at: step + (rand() < 0.5 ? 0 : 1 + Math.floor(rand() * 12)), twin, request, operationId })
      }
    }
    for (const retry of later.filter(item => item.at <= step)) {
      later.splice(later.indexOf(retry), 1)
      if (perform(retry.twin, retry.request, retry.operationId)) retries++
    }
  }
  for (const replica of all) replica.online = true
  syncOnline(all)
  return { all, retries, refused }
}

const view = doc => activityView({ entries: deriveAll(doc).values(), stateOf: signedByActor(doc), actorsOf, recordValid: () => true })

test('seeded histories of four replicas working offline, concurrently and with retries flag nothing', { timeout: 600000 }, () => {
  let entries = 0, retries = 0, concurrent = 0, resolved = 0, joined = 0
  for (let seed = 1; seed <= SEEDS; seed++) {
    const { all, retries: retried } = history(seed)
    retries += retried
    const [{ doc }] = all
    for (const replica of all) assert.deepEqual(A.getHeads(replica.doc).sort(), A.getHeads(doc).sort(), `seed ${seed}: the replicas did not converge`)
    concurrent += A.getChangesMetaSince(doc, []).filter(meta => meta.deps.length > 1).length
    const shown = view(doc)
    entries += shown.length
    resolved += shown.filter(entry => entry.event?.type?.endsWith('.resolve')).length
    joined += shown.filter(entry => entry.changes.length > 1).length
    // Every replica derives the same entries from the same changes, whichever it holds them in.
    if (seed % 6 === 0) assert.deepEqual(view(all.at(-1).doc), shown, `seed ${seed}: another replica shows other entries`)
    const flagged = shown.filter(entry => entry.review).map(entry => ({ type: entry.event?.type ?? entry.kind, flags: entry.flags,
      differences: entry.changes.flatMap(change => change.mismatch ?? []).map(item => item.text) }))
    assert.deepEqual(flagged, [], `seed ${seed}: honest work is flagged`)
  }
  // The histories are what the rule is about: concurrent work, merges and retries, not one replica alone.
  assert.ok(retries >= SEEDS, `only ${retries} retries`)
  assert.ok(concurrent >= SEEDS, `only ${concurrent} merges of concurrent work`)
  assert.ok(entries > SEEDS * 40, `only ${entries} entries`)
  assert.ok(resolved > 0 && joined > 0, `only ${resolved} conflicts resolved and ${joined} retries shown as one entry`)
})

// Rule: a task, vein or goal reads the same whether the operation index names its operations or every operation on the
// board is read. `runtime.workspace` always reads them all; `runtime` uses the index, unless it cannot stand in for the
// board. Compared as the text a client receives: the same entries, in the same order, with the same unreadable list.

const kindOf = id => id.split('-')[0]
const threadsOf = runtime => Object.keys(runtime.docHandle.doc().threads)
const scanned = (runtime, id) => (kindOf(id) === 'task' ? runtime.workspace.taskContext(id, 'alice') : runtime.workspace[`${kindOf(id)}Context`](id))
const read = (runtime, id, paged = false) => (kindOf(id) === 'task' ? runtime.taskContext(id, 'alice', paged) : runtime.recordContext(kindOf(id), id, paged))

/** Reads each record both ways and returns how many of the answers came from the index. */
function compareReads(runtime, label, ids = threadsOf(runtime)) {
  const { readCurrentOperationIndex } = runtime
  let indexed = 0
  for (const id of ids) {
    const expected = scanned(runtime, id)
    runtime.readCurrentOperationIndex = (...args) => { const answer = readCurrentOperationIndex.apply(runtime, args); if (answer) indexed++; return answer }
    try { assert.equal(JSON.stringify(read(runtime, id)), JSON.stringify(expected), `${label}: ${id}`) } finally { delete runtime.readCurrentOperationIndex }
    // The browser reads a task without its history, and a vein or goal with it.
    const { history, ...task } = expected
    const { revisionActivity, ...shown } = read(runtime, id, true)
    assert.equal(JSON.stringify(shown), JSON.stringify(kindOf(id) === 'task' ? task : expected), `${label}: ${id} in the browser`)
  }
  return indexed
}

const RUNTIMES = {
  'a signing hub': directory => hubRuntime(directory, { actors: ACTORS }),
  'a standalone service': directory => new WorkspaceRuntime({ directory, actors: ACTORS }),
}

for (const [name, open] of Object.entries(RUNTIMES)) test(`one record reads the same from the operation index as from every operation, on ${name}`, { timeout: 600000 }, async () => {
  let checked = 0, indexed = 0
  const seen = { collisions: 0, conflicts: 0, unlinked: 0, deleted: 0, merged: 0, evidence: 0 }
  for (let seed = 1; seed <= 2; seed++) {
    const root = await mkdtemp(join(tmpdir(), 'pardner-record-reads-')), directory = join(root, 'hub')
    let runtime = await open(directory).init()
    try {
      const rand = random(seed), next = requests(rand)
      const all = replicas(runtime.docHandle.doc())
      const receive = replica => runtime.docHandle.update(doc => A.merge(doc, A.clone(replica.doc)))
      const compare = (label, ids = threadsOf(runtime)) => { indexed += compareReads(runtime, `seed ${seed}, ${label}`, ids); checked += ids.length }
      for (let step = 0; step < STEPS; step++) {
        const roll = rand(), replica = all[Math.floor(rand() * all.length)]
        if (roll < 0.08) replica.online = !replica.online
        else if (roll < 0.2) syncOnline(all)
        else {
          const actorId = replica.actorIds[Math.floor(rand() * replica.actorIds.length)]
          const ask = from => { try { return next(from.doc, actorId) } catch (error) { if (error instanceof OperationError) return null; throw error } }
          const request = ask(replica), operationId = `op-${seed}-${step}`
          if (request) perform(replica, request, operationId)
          // The same request on another replica, or another request that reuses its ID.
          const twin = all.find(other => other !== replica && other.actorIds.includes(actorId))
          if (request && twin && rand() < 0.25) perform(twin, rand() < 0.5 ? request : ask(twin) ?? request, operationId)
        }
        // The service receives what one replica holds, and one record is read before that is saved.
        if (rand() < 0.15) {
          receive(replica)
          const ids = threadsOf(runtime)
          if (ids.length) compare(`step ${step}`, [ids[Math.floor(rand() * ids.length)]])
        }
        if (step % 60 === 59) compare(`step ${step}`)
      }
      for (const replica of all) receive(replica)
      compare('everything received')
      await runtime.repo.flush([runtime.docHandle.documentId])
      compare('saved')
      for (const id of threadsOf(runtime).filter(id => kindOf(id) === 'task')) {
        const { integrityConflicts, conflicts, evidence, task, history } = runtime.taskContext(id, 'alice', false)
        seen.collisions += integrityConflicts.length
        seen.conflicts += Object.keys(conflicts).length
        seen.evidence += evidence.length
        seen.merged += task.merged ? 1 : 0
        seen.unlinked += history.filter(event => event.type === 'task.unlink-issue').length
        seen.deleted += history.filter(event => event.type === 'comment.delete').length
      }
      await runtime.close()
      runtime = await open(directory).init()
      compare('reopened')
    } finally {
      await runtime.close()
      await rm(root, { recursive: true, force: true })
    }
  }
  // The index gave every answer, and the histories hold what the rule is about.
  assert.equal(indexed, checked, `only ${indexed} of ${checked} reads used the index`)
  for (const [what, count] of Object.entries(seen)) assert.ok(count > 0, `no ${what} in the histories`)
})

/** Runs `run` with a hub that holds one goal, vein and task, the task with an issue link, a commit and a comment. */
async function withRecords(run) {
  const root = await mkdtemp(join(tmpdir(), 'pardner-record-reads-')), directory = join(root, 'hub'), project = projectFor(directory)
  const opened = []
  const open = async at => { const runtime = hubRuntime(at, { actors: ACTORS, project }); opened.push(runtime); return runtime.init() }
  try {
    const runtime = await open(directory)
    let count = 0
    const execute = (type, payload) => runtime.execute({ operationId: `op-${++count}`, actorId: 'alice', type, payload })
    const { goalId } = (await execute('goal.create', { title: 'Goal' })).result
    const { veinId } = (await execute('vein.create', { title: 'Vein', goalId })).result
    const { taskId } = (await execute('task.create', { title: 'Task', veinIds: [veinId] })).result
    await execute('task.link-issue', { taskId, repository: 'example/pardner', number: 7 })
    await execute('task.link-commit', { taskId, commit: { hash: 'abc1234', message: 'Evidence' } })
    await execute('comment.add', { taskId, text: 'Hello' })
    await run({ root, directory, runtime, open, execute, taskId })
  } finally {
    await Promise.allSettled(opened.map(runtime => runtime.close()))
    await rm(root, { recursive: true, force: true })
  }
}

test('one record reads the same from the index beside operations no write path makes', { timeout: 60000 }, () => withRecords(async ({ runtime, taskId }) => {
  const stored = type => Object.values(plain(runtime.docHandle.doc().operations)).find(event => event.type === type)
  const link = stored('task.link-issue'), commit = stored('task.link-commit')
  const put = (key, event) => runtime.boardChange(doc => { doc.operations[key] = storageValue({ ...event, operationId: event.operationId ?? key }) })
  const check = (label, used = 3) => assert.equal(compareReads(runtime, label), used, `${label}: reads from the index`)
  const step = (label, write, used) => { write(); check(label, used) }
  check('as written')

  // Unreadable entries are listed in the order a scan meets them: JavaScript sorts these two the other way from SQLite.
  step('unreadable entries', () => { for (const key of ['\uE000', '\u{1F600}', 'plain']) put(key, { ...link, operationId: undefined, requestId: key, recordIds: 'not a list' }) })
  step('an entry that is not a map', () => runtime.boardChange(doc => { doc.operations.text = storageValue('not an entry') }))
  step('an entry with no operation ID', () => put('nameless', { ...link, operationId: 7 }))
  // Node cuts a text column off at a NUL character, so this key must not be read back as one.
  step('a key that holds a NUL character', () => put('cut\0off', { ...link, operationId: undefined, requestId: 'cut\0off', recordIds: threadsOf(runtime), result: { ...link.result, number: 8 } }))
  assert.deepEqual(runtime.taskContext(taskId, 'alice', false).issues.map(issue => issue.number), [7, 8])
  step('a link that names its task only in its result', () => put('result-only', { ...link, operationId: undefined, requestId: 'result-only', recordIds: [], result: { ...link.result, number: 9 } }))
  assert.deepEqual(runtime.taskContext(taskId, 'alice', false).issues.map(issue => issue.number), [7, 8, 9])
  step('a commit that is not a map', () => put('bad-commit', { ...commit, operationId: undefined, requestId: 'bad-commit', payload: { ...commit.payload, commit: 'abc1234' } }))
  step('a request ID reused by an operation on nothing', () => put('reused', { ...commit, operationId: undefined, fingerprint: 'other', recordIds: [] }))
  assert.equal(runtime.taskContext(taskId, 'alice', false).integrityConflicts.length, 1)
  step('a stored operation altered', () => runtime.boardChange(doc => { doc.operations[commit.operationId].recordIds = [] }))
  step('a stored operation deleted', () => runtime.boardChange(doc => { delete doc.operations[link.operationId] }))
  // Two keys that name one operation are read together: the index cannot say which, so every operation is read.
  step('an operation under another key', () => put('alias', commit), 0)
  step('that key removed', () => runtime.boardChange(doc => { delete doc.operations.alias }))
  // One that cannot be read in full is listed after the others that sort before it, on every read.
  step('an unreadable operation under another key', () => put('zz', { ...commit, operationId: 'other', requestId: 'zz', recordIds: 'not a list' }), 0)
  step('that operation under its own key', () => put('zz', { ...commit, operationId: 'zz', requestId: 'zz', recordIds: 'not a list' }))
  step('the index damaged', () => runtime.activityIndex.db.exec('DROP TABLE operation_keys'), 0)
  step('operations that are not a map', () => runtime.boardChange(doc => { doc.operations = storageValue('gone') }), 0)
}))

test('one record reads the same from an index that names an operation the board does not hold', { timeout: 60000 }, () => withRecords(async ({ runtime, taskId }) => {
  assert.equal(compareReads(runtime, 'as written'), 3)
  const damage = type => runtime.activityIndex.db.prepare("UPDATE operation_keys SET key = 'gone' WHERE type = ? AND subject = ?").run(type, taskId)
  for (const type of ['comment.add', 'task.link-issue', 'task.link-commit']) {
    assert.equal(damage(type).changes, 1)
    // The read that meets the damage reads every operation instead, and the next one builds the index again.
    assert.equal(compareReads(runtime, `a damaged ${type}`, [taskId]), 0)
    assert.equal(compareReads(runtime, `${type} rebuilt`), 3)
  }
  damage('task.link-issue')
  const issues = () => runtime.getDoc({ paged: true }).tasks[taskId].issues.map(issue => issue.number)
  assert.deepEqual([issues(), issues()], [[7], [7]], 'the board lists the link')
}))

test('rebuilds record history when the operation table is missing on reopen', () => withRecords(async ({ directory, runtime, open, taskId }) => {
  const before = runtime.taskContext(taskId, 'alice', false).history
  assert.equal(before.length, 4)
  await runtime.close()
  const db = new DatabaseSync(join(directory, ACTIVITY_INDEX_FILE))
  try { db.exec('DROP TABLE operation_keys') } finally { db.close() }
  const reopened = await open(directory)
  assert.deepEqual(reopened.taskContext(taskId, 'alice', false).history, before)
  assert.equal(compareReads(reopened, 'rebuilt'), 3)
}))

test('rebuilds record history when one operation row is missing on reopen', () => withRecords(async ({ directory, runtime, open, taskId }) => {
  const before = runtime.taskContext(taskId, 'alice', false).history
  assert.equal(before.length, 4)
  await runtime.close()
  const db = new DatabaseSync(join(directory, ACTIVITY_INDEX_FILE))
  try { assert.equal(db.prepare("DELETE FROM operation_keys WHERE type = 'comment.add'").run().changes, 1) } finally { db.close() }
  const reopened = await open(directory)
  assert.deepEqual(reopened.taskContext(taskId, 'alice', false).history, before)
  assert.equal(compareReads(reopened, 'rebuilt'), 3)
}))

test('reads issue links for task lists through the operation index', () => withRecords(async ({ runtime, taskId }) => {
  const index = runtime.activityIndex
  const issueKeys = index.issueKeys.bind(index)
  let indexed = false
  index.issueKeys = doc => {
    const keys = issueKeys(doc)
    indexed = keys.length > 0
    return keys
  }
  const list = runtime.listPart('tasks')
  assert.equal(list.tasks[taskId].issues.length, 1)
  assert.ok(indexed, 'the issue lookup succeeded without falling back to a full scan')
}))

test('one record reads the same after a restart on an index file damaged where SQLite does not notice', { timeout: 60000 }, () => withRecords(async ({ directory, runtime, open, taskId }) => {
  assert.equal(compareReads(runtime, 'as written'), 3)
  await runtime.close()
  const path = join(directory, ACTIVITY_INDEX_FILE), db = new DatabaseSync(path)
  const { rootpage } = db.prepare("SELECT rootpage FROM sqlite_schema WHERE name = 'operation_subject'").get()
  const { page_size: size } = db.prepare('PRAGMA page_size').get()
  db.close()
  // The task's ID altered in the one index its history is looked up by.
  const bytes = await readFile(path), page = bytes.subarray((rootpage - 1) * size, rootpage * size)
  for (let at; (at = page.indexOf(taskId)) >= 0;) page[at] = 0x58
  await writeFile(path, bytes)
  const damaged = new DatabaseSync(path)
  assert.equal(damaged.prepare('SELECT count(*) AS found FROM operation_keys WHERE subject = ?').get(taskId).found, 0, 'a lookup misses them silently')
  damaged.close()
  const reopened = await open(directory)
  assert.equal(compareReads(reopened, 'reopened'), 3)
  assert.equal(reopened.taskContext(taskId, 'alice', false).history.length, 4)
}))

test('one record reads the same from the index while a save is pending, and after a crash loses that save', { timeout: 60000 }, () => withRecords(async ({ root, directory, runtime, open, execute, taskId }) => {
  assert.equal(compareReads(runtime, 'saved'), 3)
  const entered = Promise.withResolvers(), released = Promise.withResolvers(), save = runtime.repo.saveDocument
  runtime.repo.saveDocument = async (id, doc) => {
    if (id === runtime.docHandle.documentId) { entered.resolve(); await released.promise }
    return save(id, doc)
  }
  const texts = from => from.taskContext(taskId, 'alice', false).history.map(event => event.payload.text).filter(Boolean)
  const pending = execute('comment.add', { taskId, text: 'Not saved yet' })
  try {
    await entered.promise
    assert.equal(compareReads(runtime, 'pending'), 3)
    assert.deepEqual(texts(runtime), ['Hello', 'Not saved yet'])
    // What a crash leaves here: an index that already covers a change the board has lost.
    await cp(directory, join(root, 'crashed'), { recursive: true })
  } finally {
    runtime.repo.saveDocument = save
    released.resolve()
    await pending
  }
  assert.equal(compareReads(runtime, 'saved later'), 3)
  const recovered = await open(join(root, 'crashed'))
  const { value } = recovered.activityIndex.db.prepare("SELECT value FROM metadata WHERE key = 'operation-heads'").get()
  assert.equal(A.hasHeads(recovered.docHandle.doc(), JSON.parse(value)), false, 'the index is ahead of the board')
  assert.equal(compareReads(recovered, 'after the crash'), 3)
  assert.deepEqual(texts(recovered), ['Hello'])
  await recovered.execute({ operationId: 'again', actorId: 'alice', type: 'comment.add', payload: { taskId, text: 'Written again' } })
  assert.equal(compareReads(recovered, 'written again'), 3)
  assert.deepEqual(texts(recovered), ['Hello', 'Written again'])
}))

test('an agent reading a record starts no Activity work on a standalone service', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'pardner-record-reads-'))
  const runtime = await new WorkspaceRuntime({ directory, actors: ACTORS }).init()
  try {
    const { result: { goalId } } = await runtime.execute({ operationId: 'goal', actorId: 'alice', type: 'goal.create', payload: { title: 'Goal' } })
    const { result: { taskId } } = await runtime.execute({ operationId: 'task', actorId: 'alice', type: 'task.create', payload: { title: 'Task' } })
    for (const id of [goalId, taskId]) assert.equal(read(runtime, id).history.length, 1)
    assert.equal(Boolean(runtime.standaloneActivityRequested), false)
  } finally {
    await runtime.close()
    await rm(directory, { recursive: true, force: true })
  }
})
