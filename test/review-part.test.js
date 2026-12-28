import { it } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { deflateRawSync, inflateRawSync } from 'node:zlib'
import * as A from '@automerge/automerge'
import { readBoardPart } from '../lib/board-part.js'
import { machineActor, shardOf, signChange } from '../lib/change-signatures.js'
import { actorId as humanActor } from '../lib/client-identity.js'
import { reviewView } from '../lib/client-review.js'
import { prepareOperation } from '../lib/workspace-commands.js'
import { plain } from '../lib/workspace-schema.js'
import { WorkspaceRuntime } from '../lib/workspace-runtime.js'
import { storageValue } from '../lib/workspace-values.js'
import { admitMembers, hubRuntime, testProject } from '../support/machines.js'
import { actors, eventually } from '../support/signed-hub.js'
import { withWorkspaceServer } from '../support/workspace-test.js'

// `pardner client review` reads one part of the board (`part=review`, lib/board-part.js). The whole board read is the
// reference: at every state the command must print the same bytes from the part, as text and as data, and never leave
// out a change nobody vouches for.

const wire = value => JSON.parse(JSON.stringify(value))
const PEER = 'peer-of-member-0'

function random(seed) {
  let state = seed >>> 0
  const next = () => { state = (Math.imul(state, 1664525) + 1013904223) >>> 0; return state / 2 ** 32 }
  return { next, pick: list => list[Math.floor(next() * list.length)] }
}

/** A hub whose clock the test moves, with changes written straight into its board as any member machine could. */
async function withBoard(run) {
  const root = await mkdtemp(join(tmpdir(), 'pardner-review-part-'))
  const project = testProject({ members: 3 }), clock = { now: Date.now() }
  // The person each machine may act as, besides the test's Alice, whom none of them may.
  const [owner, member] = [project.owner, project.keys[0]].map(key => humanActor(key.machineId))
  const people = [...actors, { id: owner, handle: 'owner', kind: 'human' }, { id: member, handle: 'member', kind: 'human' }]
  const open = async () => {
    const hub = hubRuntime(join(root, 'hub'), { actors: people, project, attribution: { quietMs: 100, pollMs: 50, catchUpMs: 2000, now: () => clock.now } })
    await hub.init()
    hub.peerMachine = () => project.keys[0].machineId
    return hub
  }
  const board = { project, clock, owner, member, hub: await open() }
  await admitMembers(board.hub, project)
  board.reopen = async () => { await board.hub.close(); board.hub = await open(); return board.hub }
  try { await run(board) } finally { await board.hub.close(); await rm(root, { recursive: true, force: true }) }
}

/** Applies `change` as one change by `actor`, as if `deliverer` (a connected peer) had sent it, or nobody known. */
function write(hub, actor, change, deliverer = null) {
  const doc = A.change(A.clone(hub.docHandle.doc(), { actor }), change), [hash] = A.getHeads(doc)
  if (deliverer) hub.attribution.peers.add(deliverer)
  hub.attribution.delivering = deliverer
  try { hub.docHandle.update(board => A.merge(board, doc)) } finally { hub.attribution.delivering = null }
  return hash
}
const sign = (hub, project, key, hash) => hub.workspace.signatures.change(doc => { doc[shardOf(hash)][hash] = signChange(key, project.projectId, hash) })
const act = (hub, actorId, type, payload) => hub.execute({ operationId: randomUUID(), actorId, type, payload })
const operation = (hub, type, payload, actorId = 'alice') => prepareOperation(hub.docHandle.doc(), { operationId: randomUUID(), actorId, type, payload }, { replicaId: 'replica-bare', timestamp: new Date().toISOString() })
const current = hub => eventually(() => !hub.attribution.activityStale && hub.attribution.summary().checking === 0, 'the changes were never checked')

/** The review as `pardner client review` prints it from the part, compared with the whole board; `full` says the part read every entry. */
async function review(hub, label) {
  const { attribution } = hub, activity = attribution.activity
  let full = false
  attribution.activity = function (...args) { full = true; return activity.apply(this, args) }
  let part
  try { part = wire(await hub.partOfDoc({ part: 'review' })) } finally { attribution.activity = activity }
  const whole = wire(hub.getDoc())
  assert.deepEqual(part.heads, whole.heads, `${label}: the board changed while it was read`)
  const printed = reviewView(part, 'Board')
  assert.equal(printed.listing, reviewView(whole, 'Board').listing, label)
  assert.equal(JSON.stringify(printed), JSON.stringify(reviewView(whole, 'Board')), `${label}, as data`)
  assert.equal(JSON.stringify(part.attribution.summary), JSON.stringify(whole.attribution.summary), `${label}: other counts`)
  assert.deepEqual(Object.keys(part).sort(), ['activity', 'actors', 'attribution', 'heads', 'name', 'part', 'schemaVersion', 'tasks', 'unreadable', 'workspaceId'], label)
  return { ...printed, full, activity: part.activity }
}

/** Reports a second change with the actor and sequence number of `hash`, that actor's first, as when a peer's message is refused for it. */
function conflict(hub, hash) {
  let other = A.change(A.init({ actor: hub.attribution.metas.get(hash).actor }), doc => { doc.name = 'Another' })
  let theirs = A.initSyncState(), ours = A.initSyncState(), message
  ;[ours, message] = A.generateSyncMessage(hub.docHandle.doc(), ours)
  ;[other, theirs] = A.receiveSyncMessage(other, theirs, message)
  ;[theirs, message] = A.generateSyncMessage(other, theirs)
  return hub.attribution.noteRefusedMessage({ type: 'sync', documentId: hub.docHandle.documentId, senderId: PEER, data: message }, new Error('duplicate seq'))
}

it('client review prints from its part exactly what it printed from the whole board, over generated histories of every kind of change it lists', { timeout: 300000 }, async () => {
  const seen = { listed: 0, waiting: 0, equivocations: 0, narrow: 0, states: new Set(), flags: new Set() }
  for (let seed = 1; seed <= 4; seed++) await withBoard(async board => {
    const { project, clock, owner } = board, { next, pick } = random(seed), label = step => `seed ${seed}, step ${step}`
    let { hub } = board, removed = false
    const [first, second, third] = project.keys
    const stranger = Array.from({ length: 16 }, () => Math.floor(next() * 256).toString(16).padStart(2, '0')).join('')
    const tasks = []
    for (let index = 0; index < 3; index++) tasks.push((await act(hub, owner, 'task.create', { title: `Task ${index}` })).result.taskId)
    const events = () => Object.values(plain(hub.docHandle.doc().operations)).filter(event => event?.type === 'comment.add')
    await act(hub, owner, 'comment.add', { taskId: tasks[0], text: 'The first comment' })
    const unsigned = []
    const forged = (change, key = pick([first, second])) => {
      const hash = write(hub, machineActor(key), change, pick([PEER, null]))
      if (next() < 0.6) sign(hub, project, key, hash)
      else unsigned.push([key, hash])
      return hash
    }
    const kinds = {
      honest: () => act(hub, pick([owner, 'alice']), 'comment.add', { taskId: pick(tasks), text: `Comment ${Math.floor(next() * 1000)}` }),
      // Signed or not, by a machine that may not act as Alice.
      someoneElse: () => forged(operation(hub, 'task.create', { title: `Someone else’s ${Math.floor(next() * 1000)}` }).change),
      comment: () => forged(operation(hub, 'comment.add', { taskId: pick(tasks), text: `“Quoted” ${'long '.repeat(40)}` }).change),
      // An Actor the board has no record of, and an entry under a key that is not its own.
      nobody: () => forged(doc => { const key = `op-${randomUUID()}`; doc.operations[key] = storageValue({ ...pick(events()), operationId: key, actorId: pick(['nobody', '__proto__']) }) }),
      wrongKey: () => forged(doc => { doc.operations[`op-${randomUUID()}`] = storageValue(pick(events())) }),
      sameKey: () => { const event = pick(events()); return forged(doc => { doc.operations[event.operationId] = storageValue({ ...event, payload: { ...event.payload, text: 'Other words' } }) }) },
      // The entry says one title, its change writes another.
      saysOther: () => { const { change, event } = operation(hub, 'task.create', { title: 'What it says' }); return forged(doc => { change(doc); doc.threadFields[`${event.taskId}:title`].value = storageValue('What it wrote') }) },
      // Records that cannot be read, among those the listed entries name.
      unreadable: () => forged(doc => { const id = pick(tasks); pick([() => { doc.actors.builder = null }, () => { doc.threads[id] = 7 }, () => { doc.threadFields[`${id}:title`].value = storageValue(['x']) }, () => { delete doc.actors.alice }])() }),
      // Beside its entry it renames the board, which no entry says.
      alsoWrote: () => { const { change } = operation(hub, 'task.create', { title: 'And more' }); return forged(doc => { change(doc); doc.name = storageValue('Renamed beside it') }) },
      nothing: () => forged(doc => { doc.name = storageValue(`Renamed ${Math.floor(next() * 1000)}`) }),
      altered: () => { const { operationId } = pick(events()); return forged(doc => { doc.operations[operationId].payload.text = storageValue('Altered') }) },
      // By no machine, by a machine nobody admitted, and by one that is removed on the way.
      notMachine: () => write(hub, 'abcdef0123456789', operation(hub, 'task.create', { title: 'By no machine' }).change),
      stranger: () => write(hub, `${stranger}${'01'.repeat(8)}`, operation(hub, 'task.create', { title: 'By a stranger' }).change, pick([PEER, null])),
      leaving: () => forged(operation(hub, 'task.create', { title: 'By a machine that leaves' }).change, third),
      remove: async () => { if (!removed) { removed = true; await hub.addRecords([project.remove(third)]) } },
      conflict: () => { const mine = [...hub.attribution.metas].filter(([, meta]) => meta.seq === 1).map(([hash]) => hash); if (hub.attribution.equivocations.size < 4) conflict(hub, pick(mine)) },
      time: () => { clock.now += pick([1500, 61000]) },
      late: () => { if (unsigned.length) { const [key, hash] = unsigned.shift(); sign(hub, project, key, hash) } },
    }
    const compare = async step => {
      const printed = await review(hub, step)
      seen.listed += printed.changes.length; seen.waiting += printed.waiting.length; seen.equivocations += printed.equivocations.length; if (!printed.full) seen.narrow++
      for (const item of [...printed.changes, ...printed.waiting]) { seen.states.add(item.state); for (const flag of Object.keys(item.flags)) seen.flags.add(flag) }
    }
    const order = [...Object.keys(kinds), ...Array.from({ length: 24 }, () => pick(Object.keys(kinds)))].sort(() => next() - 0.5)
    for (const [index, kind] of order.entries()) {
      try { await kinds[kind]() } catch (error) { if (!error.code) throw error /* The board no longer takes this one. */ }
      await compare(`${label(index)}: ${kind}, straight after`)
      if (index % 4 === 3) { await current(hub); await compare(`${label(index)}: ${kind}, checked`) }
    }
    clock.now += 61000
    await eventually(() => hub.attribution.summary().overdue || !hub.attribution.summary().pending, 'nothing became overdue')
    await compare(`${label('last')}: overdue`)
    hub = await board.reopen()
    await compare(`${label('last')}: just reopened`)
    await current(hub)
    await compare(`${label('last')}: reopened`)
  })
  assert.deepEqual([...seen.states].sort(), ['pending', 'removed', 'signed', 'unattributed'])
  for (const flag of ['actorMismatch', 'keyMismatch', 'idMismatch', 'sameKey', 'mismatch', 'alsoWrote', 'unrecognised']) assert.ok(seen.flags.has(flag), `no change was flagged ${flag}`)
  assert.ok(seen.listed > 300 && seen.waiting > 20 && seen.equivocations > 20 && seen.narrow > 20, `the histories were too ordinary: ${JSON.stringify(seen)}`)
})

it('a change that waits long for its signature is listed as soon as the clock says so, and leaves the list once it is signed', { timeout: 60000 }, async () => {
  await withBoard(async board => {
    const { project, clock, member } = board, [key] = project.keys
    let { hub } = board
    await current(hub)
    assert.match((await review(hub, 'nothing waits')).listing, /Every change here is signed by a member machine/)

    const hash = write(hub, machineActor(key), operation(hub, 'task.create', { title: 'Its machine went offline' }, member).change)
    const flagged = write(hub, machineActor(key), doc => { doc.name = storageValue('Renamed') })
    await current(hub)
    await eventually(() => hub.attribution.stateOf(hash).waitingFor, 'nothing was waited for')
    clock.now += 59000
    hub.attribution.noteOverdue()
    await current(hub)
    const before = await review(hub, 'not yet overdue')
    assert.deepEqual([before.waiting, before.full], [[], false])
    assert.match(before.listing, /^2 changes are waiting for a signature\.$/m)

    // Nothing is written between the two reads: only the clock moves.
    const { heads } = await hub.partOfDoc({ part: 'review' })
    clock.now += 2000
    hub.attribution.noteOverdue()
    const after = await review(hub, 'straight after it became overdue')
    assert.deepEqual(after.waiting.map(item => [item.change, item.overdue]), [[hash, true]])
    assert.deepEqual((await hub.partOfDoc({ part: 'review' })).heads, heads)
    assert.match(after.listing, /1 change has waited a while for a signature[\s\S]*“Its machine went offline”/)
    assert.deepEqual(after.changes.map(item => [item.change, item.state, item.overdue]), [[flagged, 'pending', true]], 'one that needs review anyway is listed there')
    await current(hub)
    assert.equal((await review(hub, 'overdue, and indexed')).full, false)

    // The index on disk says it was overdue; a restarted service has only just seen it.
    hub = await board.reopen()
    await current(hub)
    assert.deepEqual((await review(hub, 'reopened')).waiting, [])
    clock.now += 61000
    await eventually(() => hub.attribution.summary().overdue === 2, 'never overdue again')
    assert.equal((await review(hub, 'overdue again')).waiting.length, 1)

    sign(hub, project, key, hash)
    await review(hub, 'straight after its signature arrived')
    await eventually(() => hub.attribution.stateOf(hash).state === 'signed', 'never signed')
    assert.deepEqual((await review(hub, 'signed')).waiting, [])
    await current(hub)
    const signed = await review(hub, 'signed, and indexed')
    assert.deepEqual([signed.waiting, signed.full, signed.changes.length], [[], false, 1])
  })
})

it('keeps review entries distinct across pages when record keys contain a null character', async () => {
  await withBoard(async ({ hub }) => {
    const keys = ['label\0a', 'label\0b']
    hub.docHandle.change(doc => {
      for (const key of keys) doc.membership[key] = storageValue({ recordId: 'label' })
    })
    await current(hub)
    const query = { show: 'review', limit: 1 }
    const first = hub.activityPage(query)
    assert.equal(first.total, 2)
    assert.ok(first.cursor)
    const second = hub.activityPage({ ...query, cursor: first.cursor })
    assert.deepEqual([...first.entries, ...second.entries].map(entry => entry.key), [keys[1], keys[0]])
    assert.equal(second.cursor, null)
    assert.equal((await review(hub, 'complete record keys')).full, false)
  })
})

it('recovers both signed changes when one review row holds the other entry', async () => {
  await withBoard(async ({ project, hub }) => {
    const [key] = project.keys
    // Both changes need review only for their Actor. Copying a body preserves every count and review mark.
    const hashes = ['First', 'Second'].map(title => {
      const hash = write(hub, machineActor(key), operation(hub, 'task.create', { title }).change)
      sign(hub, project, key, hash)
      return hash
    })
    await eventually(() => hashes.every(hash => hub.attribution.stateOf(hash).state === 'signed'), 'never signed')
    await current(hub)
    const healthy = await review(hub, 'before copying')
    assert.equal(healthy.full, false)
    assert.equal(healthy.changes.length, 2)

    const copied = hub.activityIndex.db.prepare(`UPDATE rows SET body = (SELECT body FROM rows WHERE id = ? AND retired IS NULL)
      WHERE id = ? AND retired IS NULL`).run(...hashes)
    assert.equal(copied.changes, 1)
    assert.equal((await review(hub, 'copied entry')).full, true)
    await current(hub)
    assert.equal((await review(hub, 'rebuilt index')).full, false)
  })
})

it('the review is read from every entry whenever the Activity index may lack one', { timeout: 60000 }, async () => {
  await withBoard(async ({ project, hub, owner }) => {
    const index = hub.activityIndex, [key] = project.keys
    const forged = title => write(hub, machineActor(key), operation(hub, 'task.create', { title }).change)
    const signedLater = hash => sign(hub, project, key, hash)
    const unattributed = write(hub, 'abcdef0123456789', operation(hub, 'task.create', { title: 'By no machine' }).change)
    const signed = forged('As someone else')
    signedLater(signed)
    await eventually(() => hub.attribution.stateOf(unattributed).state === 'unattributed', 'never given up on')
    const resume = async () => { hub.attribution.paused = false; hub.attribution.scheduleActivityUpdate(); await current(hub) }
    const narrow = async label => { await current(hub); const { full, changes } = await review(hub, label); assert.deepEqual([full, changes.length], [false, 2], label) }
    const whole = async (label, count = 2) => { const { full, changes } = await review(hub, label); assert.deepEqual([full, changes.length], [true, count], label) }
    await narrow('current')

    hub.attribution.pause()
    index.invalidate()
    await whole('being rebuilt')
    await resume(); await narrow('rebuilt')

    hub.attribution.pause()
    signedLater(forged('Written while the index is behind'))
    await eventually(() => hub.attribution.summary().pending === 0, 'never signed')
    await whole('behind', 3)
    await act(hub, owner, 'task.create', { title: 'Another' })
    await resume()
    assert.equal((await review(hub, 'caught up')).full, false)

    // An entry found damaged a moment ago by another reader is derived again now; a long derivation is not waited for.
    const { log, metas } = hub.attribution, { opsPerSlice } = log
    log.rederive({ hash: unattributed, ...metas.get(unattributed) })
    log.opsPerSlice = 0
    await whole('much left to derive', 2)
    log.opsPerSlice = opsPerSlice
    await whole('one change left to derive', 3)
    hub.attribution.schedule()
    await current(hub)

    // Entries that the index lost, or no longer marks for review, without any read failing. The signed one is listed only
    // for its flag, so no count of unconfirmed changes misses it.
    const says = (hash, change) => {
      const { row_id, body } = index.db.prepare('SELECT row_id, body FROM rows WHERE id = ? AND retired IS NULL').get(hash)
      index.db.prepare('UPDATE rows SET body = ? WHERE row_id = ?').run(deflateRawSync(JSON.stringify({ ...JSON.parse(inflateRawSync(body)), ...change })), row_id)
    }
    const marked = value => hash => index.db.prepare('UPDATE rows SET review = ? WHERE id = ?').run(value, hash)
    for (const [kind, hash] of [['unattributed', unattributed], ['signed', signed]]) {
      const damages = { 'lost entry': () => index.db.prepare('DELETE FROM rows WHERE review > 0 AND id = ?').run(hash), 'entry no longer marked': marked(0),
        'entry with a damaged mark': marked(-125), 'entry that no longer says so itself': id => says(id, { review: false }) }
      for (const [damage, apply] of Object.entries(damages)) {
        const label = `${kind}: ${damage}`
        index.db.exec('BEGIN')
        apply(hash)
        await whole(label, 3)
        index.db.exec('ROLLBACK')
        assert.equal((await review(hub, `${label}, back again`)).full, false)
      }
    }

    index.db.exec("UPDATE rows SET body = x'00' WHERE review > 0")
    await whole('a damaged entry', 3)
    await current(hub)
    assert.equal((await review(hub, 'repaired')).full, false)
    // What its change wrote, as derived earlier: derived again before the answer, never left out of it.
    index.db.exec("UPDATE derivations SET body = x'00' WHERE hash IN (SELECT id FROM rows WHERE review > 0 AND retired IS NULL LIMIT 2)")
    await whole('damaged derivations', 3)
    await current(hub)
    const derived = await review(hub, 'derived again')
    assert.deepEqual([derived.full, derived.changes.length], [false, 3])

    const { page } = index
    index.page = () => { throw new Error('disk I/O error') }
    await whole('unreadable', 3)
    index.page = page
    await current(hub)

    index.published = false
    await whole('not published', 3)
  })
})

it('asks a service of any earlier version for the whole board, and only for a part it refuses', async () => {
  const answers = {
    // Knows no parts: the client refuses the parameter, the standalone service ignores it.
    'no parts, client': () => Promise.reject(Object.assign(new Error('Unsupported query parameter'), { code: 'FORBIDDEN' })),
    'no parts, standalone': whole => whole,
    'other parts': () => Promise.reject(Object.assign(new Error('Choose part=goals, veins, tasks, actors, activity'), { code: 'INVALID_ARGUMENT' })),
  }
  for (const [label, refuse] of Object.entries(answers)) {
    const whole = { doc: { activity: [], operations: {} } }, asked = []
    const read = await readBoardPart(async path => { asked.push(path); return path.includes('?') ? refuse(whole) : whole }, 'review')
    assert.equal(read, whole.doc, label)
    assert.deepEqual(asked, label === 'no parts, standalone' ? ['/automerge/doc?part=review'] : ['/automerge/doc?part=review', '/automerge/doc'], label)
  }
  await assert.rejects(readBoardPart(() => Promise.reject(Object.assign(new Error('Removed'), { code: 'REVOKED' })), 'review'), { code: 'REVOKED' })
  // Every service that knows parts knows this one, so what it refuses here is a filter, and the whole board is no answer.
  const filtered = []
  await assert.rejects(readBoardPart(path => { filtered.push(path); return answers['other parts']() }, 'activity', { subject: 'x' }), { code: 'INVALID_ARGUMENT' })
  assert.deepEqual(filtered, ['/automerge/doc?part=activity&subject=x'])
})

it('answers over HTTP as the whole board does, and a service without a machine key says that it checks no signatures', async () => {
  await withWorkspaceServer(async ({ api, create }) => {
    await create({ title: 'Anything' })
    const { doc: part } = await api('/automerge/doc?part=review'), { doc: whole } = await api('/automerge/doc')
    assert.deepEqual([part.part, part.operations, part.comments], ['review', undefined, undefined])
    assert.deepEqual(reviewView(part, 'Board'), reviewView(whole, 'Board'))
    assert.equal(part.attribution.review.length, 1)
  })
  const directory = await mkdtemp(join(tmpdir(), 'pardner-review-part-')), runtime = new WorkspaceRuntime({ directory, actors })
  try {
    await runtime.init()
    await act(runtime, 'alice', 'task.create', { title: 'Anything' })
    const part = await runtime.partOfDoc({ part: 'review' })
    assert.deepEqual(reviewView(part, 'Board'), reviewView(runtime.getDoc(), 'Board'))
    assert.match(reviewView(part, 'Board').listing, /this service checks no signatures/)
  } finally { await runtime.close(); await rm(directory, { recursive: true, force: true }) }
})
