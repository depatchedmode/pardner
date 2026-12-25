import { it } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { setTimeout as delay } from 'node:timers/promises'
import * as A from '@automerge/automerge'
import { ACTIVITY_INDEX_FILE } from '../lib/activity-index.js'
import { BridgeSource } from '../lib/agent-bridge.js'
import { BOARD_PARTS, readBoardPart } from '../lib/board-part.js'
import { shardOf, signChange } from '../lib/change-signatures.js'
import { activityItems, runCommand } from '../lib/cli.js'
import { actorId as humanActor } from '../lib/client-identity.js'
import { startClient } from '../lib/client-service.js'
import { plain, recordState } from '../lib/workspace-schema.js'
import { storageValue } from '../lib/workspace-values.js'
import { Workspace } from '../lib/workspace.js'
import { ALICE, BOB, everyOperation, run } from '../support/activity-fixture.js'
import { hubRuntime } from '../support/machines.js'
import { eventually, relay, unsignedTiming, withHub, writeTask } from '../support/signed-hub.js'
import { withWorkspaceServer } from '../support/workspace-test.js'

// The commands that list goals, veins, tasks, Actors, branches or Activity read only that part of the board
// (lib/board-part.js). The whole board read is the reference: every part must hold exactly what it shows, in its order,
// at the same heads, whatever any member wrote there.

const wire = value => JSON.parse(JSON.stringify(value))
/** Equal as sent: key order included, since a command prints lists in that order. */
const same = (actual, expected, message) => assert.equal(JSON.stringify(actual), JSON.stringify(expected), message)

function random(seed) {
  let state = seed >>> 0
  const next = () => { state = (Math.imul(state, 1664525) + 1013904223) >>> 0; return state / 2 ** 32 }
  return { next, pick: list => list[Math.floor(next() * list.length)] }
}

const JUNK = [null, 7, 'text', ['x'], { x: 1 }, true, [{ toString: 7 }]]

/** One random write no operation makes: a record, a field of one, or a whole top-level map replaced by any value. */
function vandalise(doc, { next, pick }, actor) {
  const maps = ['actors', 'threads', 'threadFields', 'veinLinks', 'supersededRevisions', 'mergedBranches', 'operations', 'comments']
  const map = pick(maps), roll = next(), junk = storageValue(pick(JUNK))
  return A.change(A.clone(doc, { actor }), draft => {
    if (roll < 0.04) { draft[map] = junk; return }
    const keys = Object.keys(draft[map] ?? {})
    if (!keys.length) return
    const key = pick(keys), record = draft[map][key]
    if (roll < 0.15) draft[map][`${key.split('-')[0]}-extra`] = junk
    else if (roll < 0.3) delete draft[map][key]
    else if (roll < 0.5 || record === null || typeof record !== 'object' || Array.isArray(record)) draft[map][key] = junk
    else record[pick(Object.keys(record).concat('added'))] = junk
  })
}

/** One random ordinary edit by `actor`, or `doc` as it is when the board no longer takes it. */
function edit(doc, { next, pick }, actor) {
  const kind = pick(['task', 'goal', 'vein'])
  const ids = Object.keys(doc.threads ?? {}).filter(id => id.startsWith(`${kind}-`))
  const field = pick(kind === 'task' ? ['title', 'outcome', 'assignee', 'priority'] : ['title', 'outcome'])
  const value = { title: () => `Title ${Math.floor(next() * 1000)}`, outcome: () => pick(['completed', 'abandoned', null]), assignee: () => pick(['alice', 'bob', null]), priority: () => pick(['p0', 'p3']) }[field]()
  try {
    const id = pick(ids), roll = next()
    const request = roll < 0.15 ? { type: 'task.create', payload: { title: 'Another task' } }
      : roll < 0.3 && kind === 'task' ? { type: 'task.branch', payload: { taskId: id, name: 'try' } }
      : roll < 0.45 && kind === 'vein' ? { type: 'task.link-vein', payload: { taskId: pick(Object.keys(doc.threads).filter(item => item.startsWith('task-'))), veinId: id } }
      : { type: `${kind}.update`, payload: { [`${kind}Id`]: id, updates: { [field]: value }, expectedRevisions: { [field]: recordState(doc, kind, id).revisions[field] } } }
    return run(doc, request, { actor, replicaId: `replica-${actor.slice(0, 2)}` }).doc
  } catch { return doc }
}

const workspaceOf = doc => new Workspace({ handle: { doc: () => doc }, replicaId: 'replica-test', workspaceId: plain(doc.workspaceId) })

it('every part shows exactly the maps the whole board shows, over concurrent edits, conflicts, deletions and records that cannot be read', { timeout: 120000 }, () => {
  const base = everyOperation().doc
  let conflicts = 0, unreadable = 0, branches = 0
  for (let seed = 1; seed <= 60; seed++) {
    const chance = random(seed)
    let left = base, right = base
    for (let round = 0; round < 3; round++) {
      for (let step = 0; step < 4; step++) {
        left = edit(left, chance, `${ALICE}${String(seed).padStart(4, '0')}${'0'.repeat(12)}`)
        right = edit(right, chance, `${BOB}${String(seed).padStart(4, '0')}${'1'.repeat(12)}`)
      }
      // Two boards in three also hold writes no Pardner makes.
      if (seed % 3) right = vandalise(right, chance, `${BOB}${String(seed).padStart(4, '0')}${'2'.repeat(12)}`)
      left = A.merge(A.clone(left), right); right = A.merge(A.clone(right), left)
      const workspace = workspaceOf(left), whole = workspace.snapshot()
      const label = `seed ${seed}, round ${round}`
      for (const [part, maps] of Object.entries(BOARD_PARTS)) {
        const read = workspace.snapshot({ maps })
        for (const map of maps) same(read[map], whole[map], `${label}: ${part} reads other ${map}`)
        same([read.workspaceId, read.heads], [whole.workspaceId, whole.heads], label)
        const extra = Object.keys(read).filter(key => !maps.includes(key))
        assert.deepEqual(extra, ['schemaVersion', 'workspaceId', 'name', 'heads', 'unreadable'], `${label}: ${part} holds a map it did not read`)
        const known = new Set(whole.unreadable.map(item => JSON.stringify(item)))
        for (const item of read.unreadable) assert.ok(known.has(JSON.stringify(item)), `${label}: ${part} lists ${JSON.stringify(item)}`)
      }
      const titled = workspace.snapshot({ maps: ['actors'], titles: new Set([...Object.keys(plain(left.threads ?? {})), undefined, 'task-none']) })
      same(titled.tasks, Object.fromEntries(Object.entries(whole.tasks).map(([id, { title }]) => [id, { title }])), `${label}: other titles`)
      conflicts += Object.values(whole.tasks).filter(task => Object.keys(task.conflicts).length).length
      branches += Object.values(whole.tasks).filter(task => task.branch_of).length
      unreadable += whole.unreadable.length
    }
  }
  assert.ok(conflicts > 20 && unreadable > 50 && branches > 20, `the boards were too ordinary: ${JSON.stringify({ conflicts, unreadable, branches })}`)
})

/**
 * What an older service answers, in front of a current one: the standalone service ignores `part`, and the client
 * refuses it. `asked` lists the board reads that arrived.
 */
async function olderService(target, kind) {
  const asked = []
  const server = createServer(async (req, res) => {
    const url = new URL(req.url, target)
    if (url.pathname.endsWith('/automerge/doc')) {
      asked.push(url.search)
      if (kind === 'client' && url.search) {
        return res.writeHead(403, { 'Content-Type': 'application/json' }).end(JSON.stringify({ code: 'FORBIDDEN', error: 'Unsupported query parameter' }))
      }
      url.search = ''
    }
    const answer = await fetch(url, { headers: { Authorization: req.headers.authorization } })
    res.writeHead(answer.status, { 'Content-Type': 'application/json' }).end(await answer.text())
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  return { url: `http://127.0.0.1:${server.address().port}`, asked, close: () => new Promise(resolve => { server.close(resolve); server.closeAllConnections() }) }
}

/** What a command prints, or the error it prints; the service status some print beside a list changes by itself. */
async function printed(args, url, token) {
  try {
    const { status: _status, ...result } = await runCommand([...args, '--server', url, '--token', token], {})
    return result
  } catch (error) { return { code: error.code, message: error.message, details: error.details ?? null } }
}

/** Every command prints the same from a part as from the whole board, as an older service of each kind answers. */
async function compareCommands(url, token, commands, label) {
  const standalone = await olderService(url, 'standalone'), client = await olderService(url, 'client')
  try {
    for (const args of commands) {
      const whole = await printed(args, standalone.url, token)
      const part = await printed(args, url, token)
      same(part, whole, `${label}: ${args.join(' ')}`)
      const wholeReads = client.asked.filter(search => !search).length
      same(await printed(args, client.url, token), whole, `${label}: ${args.join(' ')} against an older client`)
      assert.equal(client.asked.filter(search => !search).length, wholeReads + 1, `${args.join(' ')} reads the whole board once from an older client`)
    }
  } finally { await standalone.close(); await client.close() }
}

const compareActivity = async (store, filters, label) => {
  const heads = A.getHeads(store.docHandle.doc())
  const part = wire(await store.partOfDoc({ part: 'activity', ...filters }))
  same(part.heads, heads, `${label}: the board changed while it was read`)
  const whole = wire(store.getDoc())
  const { subject, performer, type, limit } = filters
  const keep = entry => (!subject || (entry.kind === 'operation' && (entry.shows.taskId === subject || (Array.isArray(entry.shows.recordIds) && entry.shows.recordIds.includes(subject)))))
    && (!performer || entry.actorId === performer) && (!type || entry.shows?.type === type)
  same(activityItems(part), activityItems(whole, keep).slice(0, limit === undefined ? undefined : Number(limit)), `${label}: ${JSON.stringify(filters)}`)
  return part.activity.length
}

it('every command prints from a part exactly what it printed from the whole board: conflicts, flagged and unsigned changes, unreadable records, straight after an edit and after a reopen', { timeout: 300000 }, async () => {
  await withHub(async ({ root, project, server, replica, bare }) => {
    const hub = server.store, url = `http://127.0.0.1:${server.httpPort}`, token = 'signed-changes-token'
    const chance = random(20)
    const act = async (runtime, type, payload, actorId = 'alice') => (await runtime.execute({ operationId: randomUUID(), actorId, type, payload })).result
    const link = await relay(server)
    try {
      const other = await replica(0, { hubWsUrl: link.url })
      const { goalId } = await act(hub, 'goal.create', { title: 'A goal' })
      const { veinId } = await act(hub, 'vein.create', { title: 'A vein', goalId })
      const tasks = []
      for (let index = 0; index < 4; index++) tasks.push((await act(hub, 'task.create', { title: `Task ${index}`, veinIds: index % 2 ? [veinId] : [] })).taskId)
      const { branchId } = await act(hub, 'task.branch', { taskId: tasks[0], name: 'experiment' })
      await act(hub, 'task.link-commit', { taskId: tasks[0], commit: { hash: 'abc1234def', message: 'Implement it' } })
      const asked = await act(hub, 'todo.add', { taskId: tasks[1], to: 'builder', text: 'Check it' })
      await act(hub, 'mention.pickup', { action: 'start', mentionId: asked.mentionIds[0], sessionRef: `session-${'a'.repeat(32)}` }, 'builder')
      const commands = [['goals'], ['goals', '--state', 'open'], ['goals', '--outcome', 'completed'], ['veins'], ['veins', '--goal', goalId], ['veins', '--goal', 'goal-none'], ['tasks'], ['tasks', '--state', 'ended'],
        ['tasks', '--vein', veinId], ['tasks', '--vein', 'vein-none'], ['actors', 'list'], ['branches', tasks[0]], ['branches', branchId], ['activity'], ['activity', '--limit', '3'], ['activity', '--limit', '0'],
        ['activity', '--limit', '100000'], ['activity', '--limit', '1e21'], ['activity', '--actor', 'builder'], ['activity', '--actor', 'BUILDER', '--limit', '1'], ['activity', '--actor', 'nobody'], ['activity', '--actor', 'nobody', '--limit', '0'],
        ['timeline', '--task', tasks[0], '--limit', '100'], ['activity', '--task', goalId, '--actor', 'alice'], ['activity', '--task', 'task-none'], ['diff', tasks[0]], ['diff', branchId], ['diff', 'task-none'],
        ['trace', 'task', tasks[0]], ['trace', 'task', tasks[1]], ['mentions', 'pickups'], ['mentions', 'pickups', asked.mentionIds[0], '--task', tasks[1]], ['mentions', 'pickups', '--task', tasks[0]]]
      const settled = store => eventually(() => store.attribution.summary().checking === 0 && !store.attribution.activityStale, 'the changes were never checked')
      // The index files a membership record under the Actor of the person who signed it; no command lists it as theirs.
      const owner = humanActor(hub.activity().find(entry => entry.kind === 'record').record.signer)
      const everywhere = async (store, label) => {
        for (const filters of [{}, { performer: owner, limit: '1' }, { limit: '1' }, { limit: '7' }, { subject: tasks[0] }, { subject: goalId, limit: '2' }, { performer: 'alice', limit: '4' }, { performer: 'builder' }, { type: 'task.update' }, { type: 'mention.pickup', subject: tasks[1] }]) await compareActivity(store, filters, label)
      }
      await settled(hub)
      assert.ok(hub.activityIndex.page({ actor: owner }).entries.length, 'the owner signed no membership record')
      await compareCommands(url, token, commands, 'an ordinary board')
      await everywhere(hub, 'an ordinary board')

      // Both machines edit the same fields while they are apart.
      await eventually(() => other.status().hubConnected && A.hasHeads(other.docHandle.doc(), A.getHeads(hub.docHandle.doc())), 'the replica never caught up')
      link.cut()
      await eventually(() => !other.status().hubConnected, 'the replica never noticed')
      for (const runtime of [hub, other]) for (const [index, taskId] of tasks.entries()) {
        const field = index % 2 ? 'outcome' : 'title', { revisions } = runtime.workspace.taskContext(taskId)
        await act(runtime, 'task.update', { taskId, updates: { [field]: field === 'title' ? `Named by ${runtime.role}` : runtime === hub ? 'completed' : 'abandoned' }, expectedRevisions: { [field]: revisions[field] } })
        // Straight after an edit the part already holds it, as the whole board does.
        if (runtime === hub) assert.ok(await compareActivity(hub, { subject: taskId, type: 'task.update' }, 'straight after an edit') >= 1)
      }
      link.restore()
      await eventually(() => Object.values(hub.getDoc().tasks).filter(task => Object.keys(task.conflicts).length).length >= 4, 'the edits never met')
      await settled(hub); await settled(other)
      await compareCommands(url, token, commands, 'conflicting edits')
      await everywhere(hub, 'conflicting edits'); await everywhere(other, 'conflicting edits, on the replica')

      // A member machine writes as another person's Actor, sends changes it never signs, and writes over records.
      const member = await bare(1)
      const sign = async hash => { member.signatures.change(doc => { doc[shardOf(hash)][hash] = signChange(member.key, project.projectId, hash) })
        await eventually(() => A.hasHeads(hub.docHandle.doc(), [hash]) && hub.attribution.stateOf(hash).state === 'signed', 'never signed') }
      await sign(writeTask(member, 'Written as someone else').hash)
      const unsigned = writeTask(member, 'Never signed')
      await eventually(() => A.hasHeads(hub.docHandle.doc(), [unsigned.hash]), 'never arrived')
      await compareCommands(url, token, commands, 'an unsigned change')
      await eventually(() => hub.attribution.stateOf(unsigned.hash).state === 'unattributed', 'never given up on')
      await settled(hub)
      assert.ok(hub.getDoc().activity.filter(entry => entry.review).length >= 2, 'nothing is in review')
      await compareCommands(url, token, commands, 'changes in review')
      for (let round = 0; round < 8; round++) {
        const before = A.getHeads(member.board.doc())
        member.board.update(doc => vandalise(doc, chance, A.getActorId(doc)))
        const [hash] = A.getHeads(member.board.doc())
        if (before.includes(hash)) continue
        if (round % 2) await sign(hash)
        else await eventually(() => A.hasHeads(hub.docHandle.doc(), [hash]), 'never arrived')
        await everywhere(hub, `unreadable records ${round}, straight after they arrive`)
      }
      member.board.change(doc => { doc.actors.bad = null; doc.threads['task-bad'] = 7; doc.threadFields[`${tasks[2]}:title`].value = storageValue(['x']); doc.threads[branchId].branch = 7 })
      await sign(A.getHeads(member.board.doc())[0])
      await eventually(() => hub.attribution.summary().pending === 0, 'changes are still pending')
      await settled(hub)
      assert.ok(hub.getDoc().unreadable.length >= 3)
      await compareCommands(url, token, commands, 'unreadable records')
      await everywhere(hub, 'unreadable records')
    } finally { await link.close() }

    // Reopened from disk, before and after its index is current.
    await server.stop()
    const reopened = hubRuntime(join(root, 'hub'), { actors: [], project, retryMs: 100, attribution: unsignedTiming })
    try {
      await reopened.init()
      for (const filters of [{}, { limit: '5' }, { performer: 'alice' }]) await compareActivity(reopened, filters, 'just reopened')
      await eventually(() => !reopened.attribution.activityStale, 'the index never caught up')
      for (const filters of [{}, { limit: '5' }, { performer: 'alice' }]) await compareActivity(reopened, filters, 'reopened')
      const whole = wire(reopened.getDoc())
      for (const part of ['goals', 'veins', 'tasks', 'actors']) {
        const read = wire(await reopened.partOfDoc({ part }))
        for (const map of BOARD_PARTS[part]) same(read[map], whole[map], `reopened: ${part}`)
      }
    } finally { await reopened.close() }
  }, { hubOptions: { attribution: unsignedTiming } })
})

it('Activity is read in full while its index is rebuilt, falls behind or cannot be read', { timeout: 120000 }, async () => {
  await withHub(async ({ server }) => {
    const hub = server.store, index = hub.activityIndex
    const act = title => hub.execute({ operationId: randomUUID(), actorId: 'alice', type: 'task.create', payload: { title } })
    const { result: { taskId } } = await act('First')
    const current = () => eventually(() => !hub.attribution.activityStale, 'the index never caught up')
    let whole = 0
    const activity = hub.activity.bind(hub)
    hub.activity = () => { whole++; return activity() }
    /** How many times the part read every entry itself; the comparison reads them once more. */
    const read = async (label, filters = {}) => { whole = 0; await compareActivity(hub, filters, label); return whole - 1 }
    await current()
    assert.equal(await read('current'), 0, 'a current index is used')
    await act('Second')
    assert.equal(await read('straight after an edit'), 0, 'an edit just saved is waited for')

    hub.attribution.pause()
    index.invalidate()
    assert.equal(await read('being rebuilt'), 1)
    hub.attribution.paused = false
    hub.attribution.scheduleActivityUpdate()
    await current()
    assert.equal(await read('rebuilt'), 0)

    hub.attribution.pause()
    await act('Third')
    assert.equal(await read('behind', { limit: '1' }), 1, 'an index that stays behind is not waited for long')
    hub.attribution.paused = false
    hub.attribution.scheduleActivityUpdate()
    await current()

    index.db.exec("UPDATE rows SET body = x'00'")
    assert.equal(await read('damaged', { subject: taskId }), 1)
    await current()
    assert.equal(await read('repaired', { subject: taskId }), 0)

    const page = index.page
    index.page = () => { throw new Error('disk I/O error') }
    assert.equal(await read('unreadable'), 1)
    index.page = page
  })
})

it('an entry whose stored derivation is damaged is still listed, whichever read finds the damage', { timeout: 120000 }, async () => {
  await withHub(async ({ server }) => {
    const hub = server.store, { db } = hub.activityIndex
    for (let index = 0; index < 6; index++) await hub.execute({ operationId: randomUUID(), actorId: 'alice', type: 'task.create', payload: { title: `Task ${index}` } })
    const current = () => eventually(() => !hub.attribution.activityStale && !hub.attribution.log.unsaved.length, 'the index never caught up')
    await current()
    const read = async filters => wire((await hub.partOfDoc({ part: 'activity', ...filters })).activity)
    const undamaged = await read(), hashOf = entry => entry.changes[0].hash
    const newest = hashOf(undamaged[0]), older = hashOf(undamaged[4])
    const damage = (...hashes) => {
      for (const hash of hashes) assert.equal(db.prepare("UPDATE derivations SET body = x'00' WHERE hash = ?").run(hash).changes, 1)
      hub.attribution.activityMemo = null
    }
    // The newest is found through the index, and the older one only while every entry is read instead.
    damage(newest, older)
    assert.deepEqual(await read({ limit: '3' }), undamaged.slice(0, 3), 'found by this read')
    assert.deepEqual(await read(), undamaged, 'read again')
    await current()
    damage(newest, older)
    assert.deepEqual(await read(), undamaged, 'both found by this read')
    await current()
    // The board page finds it first, and the change is not derived again yet.
    damage(newest)
    hub.getDoc({ paged: true })
    assert.equal(hub.attribution.log.complete, false, 'the board page did not find the damage')
    assert.deepEqual(await read(), undamaged, 'found by another read')
    await current()
    assert.deepEqual(await read(), undamaged, 'repaired')
  })
})

it('a save through the client does not wait behind reads of Activity or of the changes to review whose index has fallen behind', { timeout: 120000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'pardner-activity-wait-'))
  const client = await startClient({ directory: join(root, 'client'), gitDirectory: root })
  let lock
  try {
    const call = async (path, body) => {
      const response = await fetch(`${client.url}/pardner/client/v1${path}`, { method: body === undefined ? 'GET' : 'POST',
        headers: { Authorization: `Bearer ${client.registry.read().operatorToken}`, 'Content-Type': 'application/json' }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) })
      const result = await response.json()
      assert.equal(response.status, 200, `${path}: ${JSON.stringify(result)}`)
      return result
    }
    await call('/identity', { name: 'Alice', email: 'alice@example.test', operationId: 'identity' })
    const { project } = await call('/projects', { name: 'Busy board', operationId: 'create' })
    const api = `/projects/${project.id}/api/automerge`
    const save = title => call(`${api}/operations`, { type: 'task.create', operationId: randomUUID(), payload: { title } })
    const titles = async () => (await call(`${api}/doc?part=activity`)).doc.activity.map(entry => entry.shows?.payload?.title)
    await save('First')
    const runtime = await client.runtime(client.project(project.id))
    await eventually(async () => !(await runtime.request('/automerge/doc?view=board')).doc.activityPage.refreshing, 'the index was never built')
    // Another process holds the index file, so the index stays usable but cannot take in the next changes.
    lock = new DatabaseSync(join(root, 'client', 'projects', client.project(project.id).key, ACTIVITY_INDEX_FILE))
    lock.exec('BEGIN IMMEDIATE')
    await save('Second')
    const began = performance.now()
    assert.ok((await titles()).includes('Second'))
    const wait = performance.now() - began
    assert.ok(wait >= 400, `the read did not wait for its index: ${wait} ms`)
    const reads = Array.from({ length: 10 }, titles), reviews = Array.from({ length: 10 }, () => call(`${api}/doc?part=review`))
    await delay(100) // Until the reads have reached the project service.
    const saving = performance.now()
    await save('Third')
    const saved = performance.now() - saving
    assert.ok(saved < 5 * wait, `the save took ${saved} ms behind reads of ${wait} ms`)
    assert.ok((await Promise.all(reads)).every(read => read.includes('Second')))
    assert.ok((await Promise.all(reviews)).every(({ doc }) => doc.part === 'review' && doc.attribution.review.length === 0))
  } finally {
    lock?.close()
    await client.stop()
    await rm(root, { recursive: true, force: true })
  }
})

it('reads one list once while the board stays the same, and again as soon as it changes', async () => {
  await withWorkspaceServer(async ({ server, api, create, update }) => {
    const taskId = await create({ title: 'Before' })
    let reads = 0
    const { workspace } = server.store, snapshot = workspace.snapshot.bind(workspace)
    workspace.snapshot = options => { reads++; return snapshot(options) }
    const titles = async () => Object.values((await api('/automerge/doc?part=tasks')).doc.tasks).map(task => task.title)
    assert.deepEqual(await Promise.all([titles(), titles(), titles()]), [['Before'], ['Before'], ['Before']])
    assert.equal(reads, 1)
    await update(taskId, { title: 'After' })
    assert.deepEqual(await titles(), ['After'])
    assert.equal(reads, 2)
  })
})

it('the standalone service answers parts as its whole board does, from the first read, and refuses a part it does not know', { timeout: 60000 }, async () => {
  await withWorkspaceServer(async ({ server, api, operation, create, update }) => {
    const taskId = await create({ title: 'Shared', assignee: 'builder' })
    await operation('comment.add', { taskId, text: 'Look, @builder' })
    await update(taskId, { priority: 'p1' })
    const commands = [['tasks'], ['actors', 'list'], ['activity', '--limit', '2'], ['activity', '--actor', 'alice'], ['diff', taskId], ['timeline', '--task', taskId], ['trace', 'task', taskId], ['mentions', 'pickups'],
      // IDs too long for the service to take as a filter, or for an address once encoded.
      ...['x'.repeat(5000), '🧭'.repeat(3000)].flatMap(id => [['timeline', '--task', id], ['trace', 'task', id], ['mentions', 'pickups', '--task', id]])]
    const url = `http://127.0.0.1:${server.httpPort}`
    await compareCommands(url, 'test-token', commands, 'before the index is built')
    await eventually(() => server.store.activityIndex.valid && !server.store.activityIndex.dirty.size, 'the index was never built')
    await compareCommands(url, 'test-token', commands, 'standalone')
    await update(taskId, { priority: 'p2' })
    await compareActivity(server.store, { subject: taskId }, 'straight after an edit')
    for (const query of ['part=everything', 'part=__proto__', 'part=', 'part=activity&limit=0', 'part=tasks&part=goals']) {
      const refused = await api(`/automerge/doc?${query}`)
      assert.deepEqual([refused.httpStatus, refused.code], [400, 'INVALID_ARGUMENT'], query)
    }
  })
})

it('looks an Actor up again when --actor comes to name another between the two reads', async () => {
  const actors = (first, second) => ({ [first]: { id: first, handle: 'builder', kind: 'agent' }, [second]: { id: second, handle: 'other', kind: 'agent' } })
  const entry = actorId => ({ id: `change-of-${actorId}`, kind: 'operation', actorId, shows: { actorId, recordIds: [] }, changes: [], flags: {}, review: false, timestamp: null })
  const asked = []
  const server = createServer((req, res) => {
    const query = new URL(req.url, 'http://localhost').searchParams
    asked.push(query.toString())
    const base = { part: query.get('part'), workspaceId: 'a'.repeat(64), heads: ['b'.repeat(64)] }
    const doc = query.get('part') === 'actors' ? { ...base, actors: actors('one', 'two') }
      : { ...base, actors: actors('two', 'one'), tasks: {}, activity: ['one', 'two'].filter(id => !query.has('performer') || query.get('performer') === id).map(entry) }
    res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ success: true, doc }))
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  try {
    const { activity } = await runCommand(['activity', '--actor', 'builder', '--server', `http://127.0.0.1:${server.address().port}`, '--token', 'x'], {})
    assert.deepEqual(activity.map(item => item.entry), ['change-of-two'])
    assert.deepEqual(asked, ['part=actors', 'part=activity&performer=one&limit=20', 'part=activity'])
  } finally { server.close(); server.closeAllConnections() }
})

it('the agent bridge asks for Actors alone, and reads the whole board only from an older client', async () => {
  await withWorkspaceServer(async ({ server, create }) => {
    const taskId = await create({ title: 'A parent' })
    for (const kind of ['current', 'standalone', 'client']) {
      const front = kind === 'current' ? null : await olderService(`http://127.0.0.1:${server.httpPort}`, kind)
      const source = new BridgeSource({ mappings: [] }), asked = []
      source.connection = async () => ({ url: front?.url ?? `http://127.0.0.1:${server.httpPort}`, token: 'test-token' })
      const api = source.api.bind(source)
      source.api = path => { asked.push(path); return api(path) }
      try {
        const doc = await source.actors()
        same(doc.actors, wire(server.store.getDoc()).actors, kind)
        assert.equal(Object.hasOwn(doc, 'operations'), kind !== 'current')
        assert.deepEqual(asked, kind === 'client' ? ['/automerge/doc?part=actors', '/automerge/doc'] : ['/automerge/doc?part=actors'])
        assert.equal((await source.tasks()).tasks[taskId].title, 'A parent')
      } finally { source.close(); await front?.close() }
    }
  })
})

it('asks an older client again only when it refuses the part, and passes every other failure on', async () => {
  const asked = []
  const failing = code => path => { asked.push(path); return Promise.reject(Object.assign(new Error(code), { code })) }
  await assert.rejects(readBoardPart(failing('AUTH_REQUIRED'), 'goals'), { code: 'AUTH_REQUIRED' })
  assert.deepEqual(asked.splice(0), ['/automerge/doc?part=goals'])
  await assert.rejects(readBoardPart(failing('FORBIDDEN'), 'activity', { subject: '', performer: undefined, limit: 3 }), { code: 'FORBIDDEN' })
  assert.deepEqual(asked, ['/automerge/doc?part=activity&limit=3', '/automerge/doc'])
})

it('asks for all of Activity when its filters are too long to send, and leaves the limit out with them', async () => {
  const asked = [], request = async path => { asked.push(path); return { doc: {} } }
  for (const subject of ['x'.repeat(5000), '🧭'.repeat(3000), 'x'.repeat(4000)]) await readBoardPart(request, 'activity', { subject, limit: 3 })
  assert.deepEqual(asked, ['/automerge/doc?part=activity', '/automerge/doc?part=activity', `/automerge/doc?part=activity&subject=${'x'.repeat(4000)}&limit=3`])
})
