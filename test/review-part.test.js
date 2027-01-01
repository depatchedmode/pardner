import { it } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { deflateRawSync, inflateRawSync } from 'node:zlib'
import * as A from '@automerge/automerge'
import { readBoardPart } from '../lib/board-part.js'
import { actorId as humanActor } from '../lib/client-identity.js'
import { reviewView } from '../lib/client-review.js'
import { generateMachineKey } from '../lib/machine-key.js'
import { authorOf, changeSigned } from '../lib/signed-board.js'
import { prepareOperation } from '../lib/workspace-commands.js'
import { plain } from '../lib/workspace-schema.js'
import { storageValue } from '../lib/workspace-values.js'
import { projectOf } from '../support/change-encoder.js'
import { admitMembers, hubRuntime, testProject } from '../support/machines.js'
import { actors, eventually, settled } from '../support/signed-hub.js'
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

/** A hub with changes written straight into its board as any member machine could. */
async function withBoard(run) {
  const root = await mkdtemp(join(tmpdir(), 'pardner-review-part-'))
  const project = testProject({ members: 3 })
  // The person each machine may act as, besides the test's Alice, whom none of them may.
  const [owner, member] = [project.owner, project.keys[0]].map(key => humanActor(key.machineId))
  const people = [...actors, { id: owner, handle: 'owner', kind: 'human' }, { id: member, handle: 'member', kind: 'human' }]
  const open = async () => {
    const hub = hubRuntime(join(root, 'hub'), { actors: people, project })
    await hub.init()
    hub.peerMachine = () => project.keys[0].machineId
    return hub
  }
  const board = { project, owner, member, hub: await open() }
  await admitMembers(board.hub, project)
  board.reopen = async () => { await board.hub.close(); board.hub = await open(); return board.hub }
  try { await run(board) } finally { await board.hub.close(); await rm(root, { recursive: true, force: true }) }
}

/** Applies `change` as one change by the machine with `key`, as if `deliverer` (a connected peer) had sent it, or nobody known. */
function write(hub, key, change, deliverer = null) {
  const doc = changeSigned(A.clone(hub.docHandle.doc(), { author: authorOf(key.publicKey) }), key, change, projectOf(hub.docHandle.doc())), [hash] = A.getHeads(doc)
  const { synchronizer } = hub.repo
  synchronizer.delivering = deliverer
  try { hub.docHandle.update(board => A.merge(board, doc)) } finally { synchronizer.delivering = null }
  return hash
}
const act = (hub, actorId, type, payload) => hub.execute({ operationId: randomUUID(), actorId, type, payload })
const operation = (hub, type, payload, actorId = 'alice') => prepareOperation(hub.docHandle.doc(), { operationId: randomUUID(), actorId, type, payload }, { replicaId: 'replica-bare', timestamp: new Date().toISOString() })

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

/** Reports a second change with the actor and sequence number of `hash`, that actor's first, as when a peer's changes are refused for it. */
function conflict(hub, keys, hash) {
  const { actor, author } = hub.attribution.metas.get(hash), key = keys.find(({ publicKey }) => authorOf(publicKey) === author)
  const other = changeSigned(A.init({ attested: true, actor, author }), key, doc => { doc.name = 'Another' })
  hub.attribution.noteRefused({ peerId: PEER, changes: A.saveSince(other, []), error: new Error('duplicate seq') })
}

it('client review prints from its part exactly what it printed from the whole board, over generated histories of every kind of change it lists', { timeout: 300000 }, async () => {
  const seen = { listed: 0, equivocations: 0, narrow: 0, states: new Set(), flags: new Set() }
  for (let seed = 1; seed <= 4; seed++) await withBoard(async board => {
    const { project, owner } = board, { next, pick } = random(seed), label = step => `seed ${seed}, step ${step}`
    let { hub } = board, removed = false
    const [first, second, third] = project.keys
    const stranger = generateMachineKey()
    const tasks = []
    for (let index = 0; index < 3; index++) tasks.push((await act(hub, owner, 'task.create', { title: `Task ${index}` })).result.taskId)
    const events = () => Object.values(plain(hub.docHandle.doc().operations)).filter(event => event?.type === 'comment.add')
    await act(hub, owner, 'comment.add', { taskId: tasks[0], text: 'The first comment' })
    const forged = (change, key = pick([first, second])) => write(hub, key, change, pick([PEER, null]))
    const kinds = {
      honest: () => act(hub, pick([owner, 'alice']), 'comment.add', { taskId: pick(tasks), text: `Comment ${Math.floor(next() * 1000)}` }),
      // By a machine that may not act as Alice.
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
      // By a machine nobody admitted, and by one that is removed on the way.
      stranger: () => write(hub, stranger, operation(hub, 'task.create', { title: 'By a stranger' }).change, pick([PEER, null])),
      leaving: () => forged(operation(hub, 'task.create', { title: 'By a machine that leaves' }).change, third),
      remove: async () => { if (!removed) { removed = true; await hub.addRecords([project.remove(third)]) } },
      conflict: () => { const mine = [...hub.attribution.metas].filter(([hash, meta]) => meta.seq === 1 && hub.attribution.signerOf(hash)).map(([hash]) => hash); if (hub.attribution.equivocations.size < 4) conflict(hub, [project.owner, ...project.keys], pick(mine)) },
    }
    const compare = async step => {
      const printed = await review(hub, step)
      seen.listed += printed.changes.length; seen.equivocations += printed.equivocations.length; if (!printed.full) seen.narrow++
      for (const item of printed.changes) { seen.states.add(item.state); for (const flag of Object.keys(item.flags)) seen.flags.add(flag) }
    }
    const order = [...Object.keys(kinds), ...Array.from({ length: 24 }, () => pick(Object.keys(kinds)))].sort(() => next() - 0.5)
    for (const [index, kind] of order.entries()) {
      try { await kinds[kind]() } catch (error) { if (!error.code) throw error /* The board no longer takes this one. */ }
      await compare(`${label(index)}: ${kind}, straight after`)
      if (index % 4 === 3) { await settled(hub); await compare(`${label(index)}: ${kind}, checked`) }
    }
    hub = await board.reopen()
    await compare(`${label('last')}: just reopened`)
    await settled(hub)
    await compare(`${label('last')}: reopened`)
  })
  assert.deepEqual([...seen.states].sort(), ['removed', 'signed', 'unattributed'])
  for (const flag of ['actorMismatch', 'keyMismatch', 'idMismatch', 'sameKey', 'mismatch', 'alsoWrote', 'unrecognised']) assert.ok(seen.flags.has(flag), `no change was flagged ${flag}`)
  assert.ok(seen.listed > 300 && seen.equivocations > 20 && seen.narrow > 20, `the histories were too ordinary: ${JSON.stringify(seen)}`)
})

it('a board with nothing to review says every change is signed, until one is not', async () => {
  await withBoard(async board => {
    const { hub } = board
    await settled(hub)
    const before = await review(hub, 'nothing to review')
    assert.deepEqual([before.changes, before.full], [[], false])
    assert.match(before.listing, /Every change here is signed by a member machine/)
    const hash = write(hub, generateMachineKey(), operation(hub, 'task.create', { title: 'By a stranger' }).change, PEER)
    for (const label of ['straight after', 'indexed']) {
      const after = await review(hub, label)
      assert.deepEqual(after.changes.map(item => [item.change, item.state]), [[hash, 'unattributed']])
      assert.doesNotMatch(after.listing, /Every change here is signed/)
      await settled(hub)
    }
    // Saved with its relayer, which a restarted service does not know.
    const reopened = await board.reopen()
    await settled(reopened)
    const { listing, full } = await review(reopened, 'reopened')
    assert.match(listing, /relayer unknown/)
    assert.equal(full, false)
  })
})

it('keeps review entries distinct across pages when record keys contain a null character', async () => {
  await withBoard(async ({ hub }) => {
    const keys = ['label\0a', 'label\0b']
    hub.docHandle.change(doc => {
      for (const key of keys) doc.membership[key] = storageValue({ recordId: 'label' })
    })
    await settled(hub)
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
    const hashes = ['First', 'Second'].map(title => write(hub, key, operation(hub, 'task.create', { title }).change))
    await settled(hub)
    const healthy = await review(hub, 'before copying')
    assert.equal(healthy.full, false)
    assert.equal(healthy.changes.length, 2)

    const copied = hub.activityIndex.db.prepare(`UPDATE rows SET body = (SELECT body FROM rows WHERE id = ? AND retired IS NULL)
      WHERE id = ? AND retired IS NULL`).run(...hashes)
    assert.equal(copied.changes, 1)
    assert.equal((await review(hub, 'copied entry')).full, true)
    await settled(hub)
    assert.equal((await review(hub, 'rebuilt index')).full, false)
  })
})

it('the review is read from every entry whenever the Activity index may lack one', { timeout: 60000 }, async () => {
  await withBoard(async ({ project, hub, owner }) => {
    const index = hub.activityIndex, [key] = project.keys
    const forged = title => write(hub, key, operation(hub, 'task.create', { title }).change)
    const unattributed = write(hub, generateMachineKey(), operation(hub, 'task.create', { title: 'By a stranger' }).change)
    const signed = forged('As someone else')
    const resume = async () => { hub.attribution.paused = false; hub.attribution.scheduleActivityUpdate(); await settled(hub) }
    const narrow = async label => { await settled(hub); const { full, changes } = await review(hub, label); assert.deepEqual([full, changes.length], [false, 2], label) }
    const whole = async (label, count = 2) => { const { full, changes } = await review(hub, label); assert.deepEqual([full, changes.length], [true, count], label) }
    await narrow('current')

    hub.attribution.pause()
    index.invalidate()
    await whole('being rebuilt')
    await resume(); await narrow('rebuilt')

    hub.attribution.pause()
    forged('Written while the index is behind')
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
    await settled(hub)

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
    await settled(hub)
    assert.equal((await review(hub, 'repaired')).full, false)
    // What its change wrote, as derived earlier: derived again before the answer, never left out of it.
    index.db.exec("UPDATE derivations SET body = x'00' WHERE hash IN (SELECT id FROM rows WHERE review > 0 AND retired IS NULL LIMIT 2)")
    await whole('damaged derivations', 3)
    await settled(hub)
    const derived = await review(hub, 'derived again')
    assert.deepEqual([derived.full, derived.changes.length], [false, 3])

    const { page } = index
    index.page = () => { throw new Error('disk I/O error') }
    await whole('unreadable', 3)
    index.page = page
    await settled(hub)

    index.published = false
    await whole('not published', 3)
  })
})

it('asks a client of any earlier version for the whole board, and only for a part it refuses', async () => {
  const answers = {
    'no parts': () => Promise.reject(Object.assign(new Error('Unsupported query parameter'), { code: 'FORBIDDEN' })),
    'other parts': () => Promise.reject(Object.assign(new Error('Choose part=goals, veins, tasks, actors, activity'), { code: 'INVALID_ARGUMENT' })),
  }
  for (const [label, refuse] of Object.entries(answers)) {
    const whole = { doc: { activity: [], operations: {} } }, asked = []
    const read = await readBoardPart(async path => { asked.push(path); return path.includes('?') ? refuse() : whole }, 'review')
    assert.equal(read, whole.doc, label)
    assert.deepEqual(asked, ['/automerge/doc?part=review', '/automerge/doc'], label)
  }
  await assert.rejects(readBoardPart(() => Promise.reject(Object.assign(new Error('Removed'), { code: 'REVOKED' })), 'review'), { code: 'REVOKED' })
  // Every service that knows parts knows this one, so what it refuses here is a filter, and the whole board is no answer.
  const filtered = []
  await assert.rejects(readBoardPart(path => { filtered.push(path); return answers['other parts']() }, 'activity', { subject: 'x' }), { code: 'INVALID_ARGUMENT' })
  assert.deepEqual(filtered, ['/automerge/doc?part=activity&subject=x'])
})

it('answers over HTTP as the whole board does', async () => {
  await withWorkspaceServer(async ({ api, create }) => {
    await create({ title: 'Anything' })
    const { doc: part } = await api('/automerge/doc?part=review'), { doc: whole } = await api('/automerge/doc')
    assert.deepEqual([part.part, part.operations, part.comments], ['review', undefined, undefined])
    assert.deepEqual(reviewView(part, 'Board'), reviewView(whole, 'Board'))
    assert.equal(part.attribution.review.length, 1)
  })
})
