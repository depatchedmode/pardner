import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import * as A from '@automerge/automerge'
import { WorkspaceWaits } from '../lib/workspace-wait.js'
import { changedKeys, savedBoard } from '../lib/saved-board.js'
import { BOARD_MAPS, Workspace } from '../lib/workspace.js'
import { encodeBoardVersion } from '../lib/board-version.js'
import { prepareOperation } from '../lib/workspace-commands.js'
import { CONFLICTS, RECORDS, commentAlternatives, createWorkspaceData, linkAlternatives, plain, recordAlternatives, recordIdsOf, taskState } from '../lib/workspace-schema.js'
import { CopyingWaits } from '../support/copying-waits.js'
import { ChangeEncoder } from '../support/change-encoder.js'
import { testGenesis } from '../support/genesis.js'

// Rule: every waiting agent is told exactly what it was told when each wait compared the whole board and copied it
// (support/copying-waits.js), whatever is written, however far memory is ahead of the disk.

const SEEDS = Number(process.env.PARDNER_WAIT_SEEDS ?? 6)
const FIRST_SEED = Number(process.env.PARDNER_WAIT_FIRST_SEED ?? 1)
const STEPS = Number(process.env.PARDNER_WAIT_STEPS ?? 60)
const WATCHED = ['threads', 'threadFields', 'veinLinks', 'supersededRevisions', 'comments', 'mentions']
const actors = [['alice', 'human'], ['bob', 'human'], ['builder', 'agent'], ['reviewer', 'agent']].map(([id, kind]) => ({ id, handle: id, kind }))
const im = value => new A.ImmutableString(value)
/** An integer the command line accepts as a task's order, and Automerge's decoded changes do not. */
const BIG = 2 ** 60
/** What a modified client may write to retire a revision, where Pardner writes `true`: some count, and some do not. */
const MARKS = [() => im(''), () => im('x'), () => new A.Counter(0), () => 0, () => 1, () => false, () => null, () => '', () => new Date(0), () => ({}), () => [], () => BIG]

function random(seed) {
  let state = seed >>> 0
  const next = () => { state = (Math.imul(state, 1664525) + 1013904223) >>> 0; return state / 2 ** 32 }
  return { chance: odds => next() < odds, pick: list => list[Math.floor(next() * list.length)] }
}

const newBoard = () => A.from(createWorkspaceData({ actors, genesis: testGenesis(), now: '2026-11-01T09:00:00.000Z' }), { actor: '0a'.repeat(16) })

/** A board where some agents already watch a vein, its goal and another goal, with a few tasks in them. */
function watchedBoard() {
  const start = { name: 'start', doc: newBoard() }
  const { veinId, goalId } = write(start, 'vein.create', { title: 'Watched', goal: { title: 'Goal' } })
  const other = write(start, 'vein.create', { title: 'Also watched', goal: { title: 'Other goal' } })
  const taskIds = ['One', 'Two', 'Three', 'Four'].map((title, index) => write(start, 'task.create', { title, veinIds: [index < 3 ? veinId : other.veinId] }).taskId)
  return { doc: start.doc, veinId, goalId, otherGoalId: other.goalId, taskIds }
}

/** `doc` with `count` changes made side by side, none of them having seen another. */
const manyHeads = (doc, count, write) => A.applyChanges(A.clone(doc), Array.from({ length: count }, (_, index) =>
  A.getLastLocalChange(A.change(A.clone(doc, { actor: (0xa0000000 + index).toString(16).repeat(4) }), draft => write(draft, index)))))[0]

/** One write as `replica`'s write path makes it: true, or false when the write path refuses it. */
function write(replica, type, payload, actorId = 'alice') {
  replica.writes = (replica.writes ?? 0) + 1
  const timestamp = new Date(Date.UTC(2026, 10, 1, 9) + replica.writes * 1000).toISOString()
  try {
    const prepared = prepareOperation(replica.doc, { type, payload, actorId, operationId: `${replica.name}-${replica.writes}` }, { replicaId: replica.name, timestamp })
    replica.doc = A.change(replica.doc, prepared.change)
    return prepared.event.result
  // What cannot be read refuses writes too, with errors of other kinds (Workspace.apply).
  } catch { return null }
}

/** Writes no command makes, as a modified client can: each leaves something the board cannot read as it stands. */
function strangeWrite(doc, { pick }, taskIds, linkKeys) {
  const taskId = pick(taskIds), field = pick(['assignee', 'outcome', 'title']), key = `${taskId}:${field}`
  return A.change(doc, draft => pick([
    () => { draft.threadFields[key] = im('corrupt') },
    () => { draft.threadFields[key] = null },
    () => { draft.threadFields[key] = BIG },
    () => { draft.threadFields[`${taskId}:order`] = { operationId: im(`big-${pick([1, 2, 3])}`), value: BIG, actorId: im('bob'), replicaId: im('x'), timestamp: im('x') } },
    () => { for (const id of Object.values(A.getConflicts(doc.threadFields, key) ?? [doc.threadFields[key]]).map(held => held?.operationId).filter(Boolean)) draft.supersededRevisions[`${key}:${id}`] = pick(MARKS)() },
    () => { draft.threadFields[key] = { value: im('builder'), actorId: 7, replicaId: im('x'), timestamp: im('x') } },
    () => { draft.threadFields[key] = { operationId: im('odd'), value: ['builder'], actorId: im('bob'), replicaId: im('x'), timestamp: new Date(0), extra: new A.Counter(3), bytes: new Uint8Array([1, 2]), text: 'text' } },
    () => { draft.threads[taskId] = im('not a map') },
    () => { delete draft.threads[taskId] },
    () => { delete draft.threadFields[key] },
    // An edit inside an older record, which Pardner never makes.
    () => { if (draft.threadFields[key] && typeof draft.threadFields[key] === 'object') draft.threadFields[key].value = im('builder') },
    () => { if (linkKeys.length) draft.veinLinks[pick(linkKeys)] = im('corrupt') },
    () => { draft.mentions['mention-odd'] = { id: 4, toActorId: im('builder') } },
    () => { draft.comments['comment-odd'] = { id: im('comment-odd'), taskId: im(taskId), actorId: 5 } },
    () => { draft.name = im('Renamed') },
  ])())
}

/** One plausible write on `replica`: mostly who holds a task and whether it has ended, which is what waits look for. */
function anyWrite(replica, rand, watched) {
  const { chance, pick } = rand, { doc } = replica
  const { view } = new Workspace({ repo: null, handle: { doc: () => doc }, replicaId: 'reader' }).readable(doc)
  const tasks = recordIdsOf(view, 'task'), veins = recordIdsOf(view, 'vein'), goals = recordIdsOf(view, 'goal')
  const people = actors.map(actor => actor.id), actorId = pick(people)
  // Most work lands on a few records, so machines often change one field while apart.
  const busy = pick(chance(0.6) ? watched.taskIds : tasks), someVein = chance(0.6) ? watched.veinId : pick(veins)
  const act = (type, payload) => write(replica, type, payload, actorId)
  if (chance(0.12)) return act('task.create', { title: `Task ${tasks.length}`, ...(chance(0.5) ? { assignee: pick(people) } : {}), ...(chance(0.6) ? { veinIds: [someVein] } : {}) })
  if (chance(0.08)) { replica.doc = strangeWrite(doc, rand, tasks, Object.keys(view.veinLinks)); return true }
  if (chance(0.06)) return act('vein.create', { title: 'Vein', ...(chance(0.5) ? { goalId: pick(goals) } : { goal: { title: 'Goal' } }) })
  if (chance(0.15)) {
    const kind = pick(['vein', 'goal']), id = kind === 'vein' ? someVein : pick(goals), field = kind === 'vein' && chance(0.4) ? 'goalId' : 'outcome'
    const seen = recordAlternatives(view, kind, id, field), value = field === 'goalId' ? pick(goals) : pick([null, null, 'completed', 'dead-end'])
    const expected = seen.map(choice => choice.operationId)
    return seen.length > 1 ? act(`${kind}.resolve`, { [`${kind}Id`]: id, field, value, expectedRevisions: expected })
      : act(`${kind}.update`, { [`${kind}Id`]: id, updates: { [field]: value }, expectedRevisions: { [field]: expected } })
  }
  if (chance(0.12)) return act('comment.add', { taskId: busy, text: `Please look @${pick(people)}` })
  if (chance(0.15)) {
    const veinId = someVein, links = linkAlternatives(view, busy, veinId)
    return links.some(link => link.value === true) ? act('task.unlink-vein', { taskId: busy, veinId, expectedRevisions: links.map(link => link.operationId) })
      : act('task.link-vein', { taskId: busy, veinId })
  }
  let state
  try { state = taskState(view, busy) } catch { return null }
  const { revisions, conflicts, task } = state
  if (chance(0.1)) return act('task.handoff', { taskId: busy, to: pick(people), message: 'Over to you', expectedRevisions: { assignee: revisions.assignee } })
  if (chance(0.05)) return act('task.branch', { taskId: busy, name: 'Another way' })
  const field = pick(['assignee', 'assignee', 'outcome', 'title'])
  const value = { assignee: pick([null, actorId, ...people]), outcome: task.outcome && chance(0.7) ? null : pick([null, 'completed', 'abandoned']), title: `Renamed ${replica.writes}` }[field]
  return conflicts[field] ? act('task.resolve', { taskId: busy, field, value, expectedRevisions: revisions[field] })
    : act('task.update', { taskId: busy, updates: { [field]: value }, expectedRevisions: { [field]: revisions[field] } })
}

/**
 * A hub whose memory runs ahead of its disk: `doc` is what it holds, and `save(heads)` says that much is on disk now
 * and lets every wait look, all in the same turn.
 */
function hub(doc) {
  const documentId = 'board', repo = Object.assign(new EventEmitter(), { persistedHeads: new Map([[documentId, A.getHeads(doc)]]) })
  const state = { doc }, handle = { documentId, doc: () => state.doc }
  const workspace = new Workspace({ repo, handle, replicaId: 'hub' })
  const store = { repo, docHandle: handle, workspace, manifest: { workspaceId: plain(doc.workspaceId) } }
  return { state, workspace, store, saved: () => repo.persistedHeads.get(documentId),
    async save(heads) { repo.persistedHeads.set(documentId, heads); repo.emit('document-persisted', { documentId, heads }); await new Promise(resolve => setImmediate(resolve)) } }
}

/** Two machines: the hub, and one that works apart and is merged now and then. `each(step)` runs after every step. */
async function history(seed, each, steps = STEPS) {
  const rand = random(seed), { doc: start, ...watched } = watchedBoard()
  const here = { name: 'here', doc: A.clone(start, { actor: '0b'.repeat(16) }) }, there = { name: 'there', doc: A.clone(start, { actor: '0c'.repeat(16) }) }
  const third = { name: 'third', doc: A.clone(start, { actor: '0d'.repeat(16) }) }
  const versions = [A.getHeads(here.doc)]
  for (let step = 0; step < steps; step++) {
    const replica = rand.pick([here, here, there, there, third])
    anyWrite(replica, rand, watched)
    if (rand.chance(0.3)) here.doc = A.merge(here.doc, rand.pick([there, third]).doc)
    if (rand.chance(0.15)) { const other = rand.pick([there, third]); other.doc = A.merge(other.doc, here.doc) }
    const heads = A.getHeads(here.doc)
    if (JSON.stringify(heads) !== JSON.stringify(versions.at(-1))) versions.push(heads)
    await each({ doc: here.doc, versions, rand, step, watched })
  }
}

/** What Automerge's own diff says of the top-level maps, in the terms of changedKeys(). */
const diffKeys = (doc, before, after) => A.diff(doc, before, after)
  .filter(({ path }) => path.length >= 2 && WATCHED.includes(path[0]))
  .map(({ action, path }) => JSON.stringify([path[0], path[1], path.length === 2 ? action : 'inside']))
  .filter((key, _index, all) => !JSON.parse(key).includes('inside') || !all.some(other => other !== key && JSON.stringify(JSON.parse(other).slice(0, 2)) === JSON.stringify(JSON.parse(key).slice(0, 2))))

describe('a board read as of an older version', () => {
  it('holds what a copy of the document at that version holds, and finds the keys a whole comparison finds', { timeout: 120000 }, async () => {
    let compared = 0, conflicts = 0, exact = 0, beneath = 0
    for (let seed = FIRST_SEED; seed < FIRST_SEED + SEEDS; seed++) {
      await history(seed, ({ doc, versions, rand, step }) => {
        if (step % 5) return
        const heads = rand.pick(versions.slice(-12)), older = rand.pick(versions.slice(0, versions.indexOf(heads) + 1).slice(-6))
        const fork = A.clone(A.view(doc, heads)), workspace = new Workspace({ repo: null, handle: { doc: () => fork }, replicaId: 'copy' })
        try {
          const copy = workspace.readable(A.view(fork, heads)).view, read = savedBoard(doc, heads)
          for (const name of BOARD_MAPS) {
            assert.deepEqual(Object.keys(read[name]).sort(), Object.keys(copy[name]).sort(), name)
            for (const key of Object.keys(copy[name])) {
              assert.deepEqual(plain({ value: read[name][key] }), plain({ value: copy[name][key] }), `${name} ${key}`)
              assert.equal(Boolean(read[name][key]), Boolean(copy[name][key]), `whether ${name} ${key} is true`)
              const several = A.getConflicts(copy[name], key)
              assert.deepEqual(plain(read[name][CONFLICTS](key) ?? null), several ? plain(Object.values(several)) : null, `the values in conflict at ${name} ${key}`)
              compared++
              if (several) conflicts++
            }
          }
          for (const kind of Object.keys(RECORDS)) for (const id of recordIdsOf(copy, kind)) for (const field of RECORDS[kind].fields) {
            const choices = view => { try { return recordAlternatives(view, kind, id, field) } catch (error) { return error.code } }
            assert.deepEqual(choices(read), choices(copy), `${id} ${field}`)
          }
        } finally { A.free(fork) }
        const patches = changedKeys(doc, older, heads, WATCHED)
        // A reading that could not be sure is the whole comparison itself: nested keys, and every map.
        if (patches.some(({ path }) => path.length !== 2 || !WATCHED.includes(path[0]))) return
        // Automerge calls a conflict that ended a put, with the same value picked; both mean the key changed.
        const settled = list => list.map(key => JSON.parse(key)).map(([map, key, action]) => `${map} ${key} ${action === 'conflict' ? 'put' : action}`).sort()
        const found = settled(patches.map(({ action, path }) => JSON.stringify([...path, action]))), whole = settled([...new Set(diffKeys(doc, older, heads))])
        assert.deepEqual(whole.filter(key => !found.includes(key)), [], `seed ${seed} step ${step}: missed`)
        // Automerge leaves out a conflict whose other values changed beneath the one picked. Anything more found must be one.
        const [was, is] = [older, heads].map(at => savedBoard(doc, at)), values = (board, [map, key]) => JSON.stringify(plain(board[map][CONFLICTS](key) ?? [board[map][key] ?? null]))
        for (const { path, action } of patches) if (!whole.includes(settled([JSON.stringify([...path, action])])[0])) {
          assert.ok(action === 'conflict' && values(was, path) !== values(is, path), `seed ${seed} step ${step}: ${path} did not change`)
          beneath++
        }
        exact++
      })
    }
    assert.ok(compared > 1000 && conflicts > 20 && exact > SEEDS * 4 && beneath > 0, JSON.stringify({ compared, conflicts, exact, beneath }))
  })

  it('holds a record as it stood before a later edit inside it, and reports that edit', () => {
    const { doc, taskIds: [taskId] } = watchedBoard(), key = `${taskId}:assignee`, before = A.getHeads(doc)
    const claimed = A.change(doc, draft => { draft.threadFields[key].value = im('builder') })
    const values = heads => recordAlternatives(savedBoard(claimed, heads), 'task', taskId, 'assignee').map(choice => choice.value)
    assert.deepEqual([values(before), values(A.getHeads(claimed))], [[null], ['builder']])
    assert.deepEqual(changedKeys(claimed, before, A.getHeads(claimed), WATCHED).map(({ path }) => path.slice(0, 2)), [['threadFields', key]])
  })

  it('takes a revision for retired by the same marks as a copy does', () => {
    const { doc, taskIds: [taskId] } = watchedBoard(), key = `${taskId}:assignee`
    const [{ operationId }] = recordAlternatives(new Workspace({ repo: null, handle: { doc: () => doc }, replicaId: 'reader' }).readable(doc).view, 'task', taskId, 'assignee')
    const retired = MARKS.map(mark => {
      const marked = A.change(A.clone(doc), draft => { draft.supersededRevisions[`${key}:${operationId}`] = mark() }), heads = A.getHeads(marked)
      const later = A.change(marked, draft => { draft.supersededRevisions[`${key}:${operationId}`] = true }), fork = A.clone(A.view(later, heads))
      const held = view => recordAlternatives(view, 'task', taskId, 'assignee').length
      const read = held(savedBoard(later, heads))
      assert.equal(read, held(new Workspace({ repo: null, handle: { doc: () => fork }, replicaId: 'copy' }).readable(A.view(fork, heads)).view), String(mark))
      return read === 0
    })
    assert.ok(retired.includes(true) && retired.includes(false))
  })

  it('asks the whole comparison about a change holding an integer JavaScript cannot', () => {
    const here = { name: 'here', doc: newBoard() }, before = A.getHeads(here.doc)
    const { taskId } = write(here, 'task.create', { title: 'Big', order: BIG }), after = A.getHeads(here.doc)
    assert.throws(() => A.inspectChange(here.doc, after[0]), /represented/)
    const patches = changedKeys(here.doc, before, after, WATCHED)
    assert.deepEqual(patches, A.diff(here.doc, before, after))
    assert.ok(patches.some(({ path }) => path[0] === 'threads' && path[1] === taskId))
  })

  it('compares two versions whole when one has very many heads, and copies that board only when it is read a lot', () => {
    const { doc, taskIds: [taskId] } = watchedBoard(), key = `${taskId}:assignee`
    const rival = value => ({ operationId: im(`op-${value}`), value: im(value), actorId: im('alice') })
    const wide = manyHeads(doc, 60, (draft, index) => { draft.supersededRevisions[`side-${index}`] = true; if (index < 2) draft.threadFields[key] = rival(`side-${index}`) })
    const heads = A.getHeads(wide), later = A.change(wide, draft => { draft.threadFields[key] = rival('later') }), now = A.getHeads(later)
    assert.equal(heads.length, 60)
    for (const versions of [[A.getHeads(doc), heads], [heads, now]]) assert.deepEqual(changedKeys(later, ...versions, WATCHED), A.diff(later, ...versions))
    const everything = board => plain(Object.fromEntries(BOARD_MAPS.map(name => [name, Object.fromEntries(Object.keys(board[name]).sort().map(id => [id, [board[name][id], board[name][CONFLICTS](id) ?? null]]))])))
    const copies = [], read = savedBoard(later, heads, copies)
    assert.deepEqual(recordAlternatives(read, 'task', taskId, 'assignee').map(choice => choice.value).sort(), ['side-0', 'side-1'])
    assert.equal(copies.length, 0, 'a few reads need no copy')
    const first = everything(read)
    // Reading on is what makes one, and never a second.
    for (let time = 0; time < 30; time++) assert.deepEqual(everything(savedBoard(later, heads, copies)), first)
    assert.equal(copies.length, 0)
    const long = savedBoard(later, heads, copies)
    for (let index = 0; index < 12000; index++) assert.equal(long.threads[`task-none-${index}`], undefined)
    assert.equal(copies.length, 1)
    assert.deepEqual(everything(long), first)
    for (const copy of copies) copy.free()
  })

  it('reports a change to any value of a conflict, whichever is picked', () => {
    const { doc, taskIds: [taskId] } = watchedBoard(), key = `${taskId}:assignee`
    const claim = (value, actor, from = doc) => A.change(A.clone(from, { actor: actor.repeat(16) }), draft => { draft.threadFields[key] = { operationId: im(`op-${value}`), value: im(value), actorId: im('alice') } })
    const [low, middle, high] = [claim('alice', '01'), claim('bob', '02'), claim('builder', '03')]
    const two = A.merge(A.clone(middle), high), three = A.merge(A.clone(two), low)
    assert.equal(A.getBackend(three).getAll(A.getObjectId(three.threadFields), key).length, 3)
    // The one picked is the write with the most history behind it, so the others can change beneath it.
    const busy = A.change(A.clone(doc, { actor: '05'.repeat(16) }), draft => { for (let index = 0; index < 40; index++) draft.readReceipts[`r${index}`] = { index } })
    const picked = A.merge(A.clone(low), claim('builder', '06', busy)), changed = A.merge(A.clone(picked), claim('reviewer', '07', low))
    for (const [older, newer] of [[two, three], [low, three], [picked, changed], [picked, claim('bob', '08', changed)]]) {
      // The same two versions, seen when newer ones exist and when they do not.
      for (const held of [newer, claim('alice', '09', newer)]) {
        const heads = [older, newer].map(A.getHeads), keys = patches => [...new Set(patches.map(({ path }) => JSON.stringify(path.slice(0, 2))))].filter(path => path.includes('threadFields')).sort()
        assert.deepEqual(keys(changedKeys(held, ...heads, WATCHED)), [JSON.stringify(['threadFields', key])])
      }
    }
  })

  it('leaves a key named __proto__ out, and reads a top-level map that is no longer one as empty', () => {
    const start = newBoard(), encoder = new ChangeEncoder(start, '0e'.repeat(16))
    encoder.value({ obj: encoder.root('threads'), key: '__proto__' }, { id: 'hidden' })
    const { doc: named, hash } = encoder.apply()
    const later = A.change(named, draft => { draft.threads = im('gone') }), gone = A.getHeads(later)
    const now = A.change(later, draft => { draft.threads = { 'task-1': { id: im('task-1') } } })
    const read = savedBoard(now, [hash])
    assert.deepEqual([Object.keys(read.threads), Object.hasOwn(read.threads, '__proto__'), read.threads.__proto__], [[], false, undefined])
    assert.deepEqual(Object.keys(savedBoard(now, gone).threads), [])
    assert.deepEqual(Object.keys(savedBoard(now, A.getHeads(now)).threads), ['task-1'])
    // A write to the root is not Pardner's, so the comparison falls back to Automerge's own.
    assert.deepEqual(changedKeys(now, [hash], gone, WATCHED), A.diff(now, [hash], gone))
  })
})

/** Every kind of wait, held open on both implementations; each starts again from the version it was given. */
class Agents {
  constructor(board) {
    this.board = board
    this.stop = new AbortController()
    this.kinds = [WorkspaceWaits, CopyingWaits].map(Kind => new Kind(board.store))
    this.open = new Map()
    this.told = { events: 0, types: new Set(), ahead: 0 }
  }

  start(name, input) {
    const pair = { input, results: this.kinds.map(() => null) }
    this.open.set(name, pair)
    this.kinds.forEach((waits, index) => {
      const done = result => { pair.results[index] = result }
      try { waits.wait(input, this.stop.signal).then(done, error => done({ error: error.code ?? error.message })) } catch (error) { done({ error: error.code ?? error.message }) }
    })
  }

  /** Checks that both told every agent the same, and returns the names of the waits that ended. */
  check(message) {
    const ended = []
    for (const [name, { input, results: [now, before] }] of this.open) {
      assert.deepEqual(now, before, `${message}: ${name} ${JSON.stringify(input)}`)
      if (!now) continue
      ended.push(name)
      for (const event of now.events ?? []) { this.told.events++; this.told.types.add(event.type) }
      if (now.events?.length && JSON.stringify(A.getHeads(this.board.state.doc)) !== JSON.stringify(this.board.saved())) this.told.ahead++
    }
    return ended
  }

  close() { this.stop.abort(new Error('over')); for (const waits of this.kinds) waits.close() }
}

describe('agents that wait', () => {
  it('are told the same as when every wait copied the board, over overlapping writes from three machines', { timeout: 240000 }, async () => {
    const total = { events: 0, types: new Set(), ahead: 0 }
    for (let seed = FIRST_SEED; seed < FIRST_SEED + SEEDS; seed++) {
      let board, agents
      try {
        await history(seed, async ({ doc, versions, rand, step, watched: { veinId, goalId, otherGoalId, taskIds: [taskId] } }) => {
          if (!board) { board = hub(doc); agents = new Agents(board) }
          board.state.doc = doc
          const scopes = { ...Object.fromEntries(actors.map(({ id }) => [id, { actorId: id }])), task: { taskId }, vein: { veinId }, goal: { goalId }, 'other goal': { goalId: otherGoalId },
            'vein and actor': { veinId, actorId: 'builder' }, 'goal and actor': { goalId, actorId: 'reviewer' } }
          for (const [name, scope] of Object.entries(scopes)) if (!agents.open.has(name)) agents.start(name, scope)
          await new Promise(resolve => setImmediate(resolve))
          const saved = versions.findIndex(heads => JSON.stringify(heads) === JSON.stringify(board.saved()))
          // The disk catches up to some version between the last saved one and memory, or not at all.
          if (rand.chance(0.7)) await board.save(rand.pick(versions.slice(Math.max(saved, 0)).slice(-4)))
          for (const name of agents.check(`seed ${seed} step ${step}`)) {
            const { results: [{ boardVersion }] } = agents.open.get(name)
            // Go on from the version just given, from an older one, from one only in memory, or from none.
            const from = heads => encodeBoardVersion({ workspaceId: board.store.manifest.workspaceId, heads })
            const after = rand.pick([boardVersion, boardVersion, from(rand.pick(versions)), from(versions.at(-1)), undefined])
            agents.start(name, { ...scopes[name], ...(after ? { after } : {}) })
            await new Promise(resolve => setImmediate(resolve))
          }
        })
        await board.save(A.getHeads(board.state.doc))
        agents.check(`seed ${seed} at the end`)
        for (const type of agents.told.types) total.types.add(type)
        total.events += agents.told.events; total.ahead += agents.told.ahead
      } finally { agents?.close() }
    }
    assert.deepEqual([...total.types].sort(), ['assigned', 'comment', 'mention', 'open-work'])
    assert.ok(total.events > SEEDS * 20 && total.ahead > SEEDS * 2, JSON.stringify({ events: total.events, ahead: total.ahead }))
  })

  it('keeps the event order when one save releases a task and creates another', async () => {
    const { doc, veinId } = watchedBoard(), here = { name: 'here', doc }
    const { taskId } = write(here, 'task.create', { title: 'Old', veinIds: [veinId], assignee: 'bob' })
    const board = hub(here.doc), agents = new Agents(board)
    try {
      agents.start('both', { veinId })
      const { revisions } = taskState(board.store.workspace.readable(here.doc).view, taskId)
      assert.ok(write(here, 'task.update', { taskId, updates: { assignee: null }, expectedRevisions: { assignee: revisions.assignee } }))
      assert.ok(write(here, 'task.create', { title: 'New', veinIds: [veinId] }))
      board.state.doc = here.doc
      await board.save(A.getHeads(here.doc))
      assert.deepEqual(agents.check('two tasks'), ['both'])
      assert.equal(agents.open.get('both').results[0].events.length, 2)
    } finally { agents.close() }
  })

  it('gives each waiter its own mention when memory is ahead of disk', async () => {
    const { doc, taskIds: [taskId] } = watchedBoard(), here = { name: 'here', doc }, board = hub(doc)
    const waits = new WorkspaceWaits(board.store), stop = new AbortController()
    try {
      const first = waits.wait({ actorId: 'builder' }, stop.signal)
      const second = waits.wait({ actorId: 'builder' }, stop.signal)
      assert.ok(write(here, 'comment.add', { taskId, text: 'Please look @builder' }))
      here.doc = A.change(here.doc, draft => {
        draft.mentions[Object.keys(draft.mentions)[0]].extra = { tags: ['original'] }
      })
      const saved = A.getHeads(here.doc)
      assert.ok(write(here, 'comment.add', { taskId, text: 'Later' }))
      board.state.doc = here.doc
      await board.save(saved)
      const [a, b] = await Promise.all([first, second])
      assert.deepEqual(a.events, b.events)
      a.events[0].mention.extra.tags.push('changed')
      assert.deepEqual(b.events[0].mention.extra.tags, ['original'])
      a.events[0].mention.fromActorId = 'changed'
      assert.equal(b.events[0].mention.fromActorId, 'alice')
    } finally { stop.abort(); waits.close() }
  })

  it('gives each waiter its own list of veins for the same new task', async () => {
    const { doc, veinId, goalId } = watchedBoard(), here = { name: 'here', doc }, board = hub(doc)
    const waits = new WorkspaceWaits(board.store), stop = new AbortController()
    try {
      const first = waits.wait({ goalId }, stop.signal)
      const second = waits.wait({ veinId }, stop.signal)
      const { taskId } = write(here, 'task.create', { title: 'Available', veinIds: [veinId] })
      board.state.doc = here.doc
      await board.save(A.getHeads(here.doc))
      const [a, b] = await Promise.all([first, second])
      assert.equal(a.events[0].task.id, taskId)
      assert.equal(b.events[0].task.id, taskId)
      a.events[0].task.veinIds.push('other')
      assert.deepEqual(b.events[0].task.veinIds, [veinId])
    } finally { stop.abort(); waits.close() }
  })

  it('are told of a task given back, and not of one that was open all along', { timeout: 60000 }, async () => {
    const { doc, veinId, taskIds: [taskId] } = watchedBoard(), here = { name: 'here', doc }, board = hub(doc), agents = new Agents(board)
    const workspaceId = board.store.manifest.workspaceId, start = encodeBoardVersion({ workspaceId, heads: board.saved() })
    const change = async updates => {
      const { revisions } = taskState(new Workspace({ repo: null, handle: { doc: () => here.doc }, replicaId: 'reader' }).readable(here.doc).view, taskId), [field] = Object.keys(updates)
      assert.ok(write(here, 'task.update', { taskId, updates, expectedRevisions: { [field]: revisions[field] } }))
      board.state.doc = here.doc
      await board.save(A.getHeads(here.doc))
      return agents.check(JSON.stringify(updates))
    }
    try {
      agents.start('there from the start', { veinId })
      assert.deepEqual(await change({ title: 'Renamed' }), [])
      agents.start('back after the new title', { veinId, after: start })
      assert.deepEqual(await change({ assignee: 'bob' }), [])
      assert.deepEqual(await change({ assignee: null }), ['there from the start', 'back after the new title'])
      assert.deepEqual(agents.open.get('there from the start').results[0].events.map(({ task }) => task.id), [taskId])
    } finally { agents.close() }
  })

  it('go on waiting past a task whose order is an integer JavaScript cannot hold, and are told of work saved with it', { timeout: 60000 }, async () => {
    const { doc, veinId } = watchedBoard(), here = { name: 'here', doc }, board = hub(doc), agents = new Agents(board)
    const save = async heads => { board.state.doc = here.doc; await board.save(heads); return agents.check('after a large order').sort() }
    const turn = () => new Promise(resolve => setImmediate(resolve))
    try {
      agents.start('builder', { actorId: 'builder' }); agents.start('vein', { veinId })
      const from = encodeBoardVersion({ workspaceId: board.store.manifest.workspaceId, heads: board.saved() })
      write(here, 'task.create', { title: 'Big', order: BIG })
      assert.deepEqual(await save(A.getHeads(here.doc)), [])
      const { taskId } = write(here, 'task.create', { title: 'For builder', order: BIG + 1024, assignee: 'builder' })
      const { taskId: openId } = write(here, 'task.create', { title: 'For anyone', order: -BIG, veinIds: [veinId] }), saved = A.getHeads(here.doc)
      write(here, 'task.create', { title: 'Only in memory', order: BIG })
      assert.deepEqual(await save(saved), ['builder', 'vein'])
      const told = name => agents.open.get(name).results[0].events?.map(({ type, task }) => [type, task.id])
      assert.deepEqual([told('builder'), told('vein')], [[['assigned', taskId]], [['open-work', openId]]])
      // An agent that comes back with the version it held before the first of them.
      agents.start('back', { actorId: 'builder', after: from })
      await turn()
      assert.ok(agents.check('coming back').includes('back'))
      assert.deepEqual(told('back'), [['assigned', taskId]])
    } finally { agents.close() }
  })

  it('are told the same on a board with a thousand heads, and the copy it needs is freed', { timeout: 60000 }, async () => {
    const { doc: start, veinId, goalId, taskIds: [taskId] } = watchedBoard(), here = { name: 'here', doc: start }
    for (let index = 0; index < 40; index++) write(here, 'task.create', { title: `Task ${index}`, veinIds: [veinId] })
    const doc = here.doc, board = hub(doc), agents = new Agents(board)
    const prototype = Object.getPrototypeOf(A.getBackend(doc)), { fork, free } = prototype, copies = { made: 0, freed: 0 }
    const from = heads => encodeBoardVersion({ workspaceId: board.store.manifest.workspaceId, heads })
    const scopes = { vein: { veinId }, goal: { goalId, actorId: 'builder' }, reviewer: { actorId: 'reviewer' }, task: { taskId } }
    try {
      for (const [name, scope] of Object.entries(scopes)) agents.start(name, scope)
      const wide = manyHeads(doc, 1000, (draft, index) => { draft.supersededRevisions[`side-${index}`] = true }), heads = A.getHeads(wide)
      here.doc = wide
      const { taskId: openId } = write(here, 'task.create', { title: 'For anyone', veinIds: [veinId] })
      board.state.doc = here.doc
      prototype.fork = function (...args) { copies.made++; return fork.apply(this, args) }
      prototype.free = function () { copies.freed++; return free.call(this) }
      await board.save(heads)
      assert.deepEqual(agents.check('saved with many heads'), [], 'the task is only in memory')
      await board.save(A.getHeads(here.doc))
      assert.deepEqual(agents.check('saved after them'), ['vein', 'goal'])
      assert.deepEqual(agents.open.get('vein').results[0].events.map(({ task }) => task.id), [openId])
      // Agents that come back with the version that has many heads, and a change to the vein, so every task is read there.
      write(here, 'vein.update', { veinId, updates: { title: 'Another name' }, expectedRevisions: { title: recordAlternatives(new Workspace({ repo: null, handle: { doc: () => here.doc }, replicaId: 'reader' }).readable(here.doc).view, 'vein', veinId, 'title').map(choice => choice.operationId) } })
      board.state.doc = here.doc
      for (const name of ['vein', 'goal']) agents.start(name, { ...scopes[name], after: from(heads) })
      await new Promise(resolve => setImmediate(resolve))
      assert.deepEqual(agents.check('coming back').sort(), ['goal', 'vein'])
      const before = copies.made, waits = new WorkspaceWaits(board.store), stop = new AbortController()
      assert.equal((await waits.wait({ veinId, after: from(heads) }, stop.signal)).reason, 'matched')
      assert.equal(copies.made, before + 1)
      // One that looks by itself, when a save has happened and nothing has told it yet.
      board.store.repo.persistedHeads.set('board', A.getHeads(doc))
      const alone = waits.wait({ veinId, timeoutMs: 1 }, stop.signal)
      board.store.repo.persistedHeads.set('board', heads)
      assert.equal((await alone).reason, 'timeout')
      assert.equal(copies.made, before + 2, 'the version it starts from has one head, and needs no copy')
      waits.close()
      assert.equal(copies.made, copies.freed)
    } finally { Object.assign(prototype, { fork, free }); agents.close() }
  })

  it('share one reading of a save, copy no board, and survive a read that fails', { timeout: 60000 }, async () => {
    const start = newBoard(), here = { name: 'here', doc: A.clone(start) }
    const { veinId, goalId } = write(here, 'vein.create', { title: 'Vein', goal: { title: 'Goal' } })
    const tasks = Array.from({ length: 20 }, (_, index) => write(here, 'task.create', { title: `Task ${index}`, veinIds: [veinId] }).taskId)
    const { commentId } = write(here, 'comment.add', { taskId: tasks[0], text: 'First' })
    const calls = { fork: 0, diff: 0, getAll: 0, materialize: 0 }, prototype = Object.getPrototypeOf(A.getBackend(here.doc)), original = {}
    let failing = null
    for (const name of Object.keys(calls)) {
      original[name] = prototype[name]
      prototype[name] = function (...args) { calls[name]++; if (failing?.(name, args)) throw new Error('unreadable storage'); return original[name].apply(this, args) }
    }
    const revision = view => ({ rename: recordAlternatives(view, 'vein', veinId, 'title'), comment: commentAlternatives(view, commentId) })
    const seen = what => revision(new Workspace({ repo: null, handle: { doc: () => here.doc }, replicaId: 'reader' }).readable(here.doc).view)[what].map(choice => choice.operationId)
    // What agents are not told of, and the last two may change which tasks are open anywhere.
    const saves = {
      create: () => write(here, 'task.create', { title: 'Saved', assignee: 'alice', veinIds: [veinId] }),
      rename: () => write(here, 'vein.update', { veinId, updates: { title: `Vein ${here.writes}` }, expectedRevisions: { title: seen('rename') } }),
      comment: () => write(here, 'comment.edit', { commentId, text: `Edit ${here.writes}`, expectedRevisions: seen('comment') }),
    }
    const count = async (waiters, kind, ahead) => {
      const board = hub(here.doc), waits = new WorkspaceWaits(board.store), stop = new AbortController()
      const scopes = [{ actorId: 'builder' }, { actorId: 'reviewer' }, { veinId }, { goalId, actorId: 'bob' }]
      const open = Array.from({ length: waiters }, (_, index) => waits.wait(scopes[index % scopes.length], stop.signal).catch(() => 'waiting'))
      assert.ok(saves[kind](), kind)
      const saved = A.getHeads(here.doc)
      if (ahead) write(here, 'task.create', { title: 'Only in memory', assignee: 'builder', veinIds: [veinId] })
      board.state.doc = here.doc
      Object.assign(calls, { fork: 0, diff: 0, getAll: 0, materialize: 0 })
      await board.save(saved)
      const used = { ...calls }
      stop.abort()
      assert.deepEqual(new Set(await Promise.all(open)), new Set(['waiting']), 'nobody is told of work that is only in memory')
      waits.close()
      return used
    }
    try {
      for (const kind of Object.keys(saves)) for (const ahead of [true, false]) {
        const few = await count(4, kind, ahead), many = await count(32, kind, ahead), message = `32 waits read what 4 read: ${JSON.stringify({ kind, ahead, few, many })}`
        assert.deepEqual([few.fork, few.diff, many.fork, many.diff], [0, 0, 0, 0], message)
        // The board holds a little more by the second save. When memory is what was saved, each agent also reads the
        // assignee and the outcome of the one task that changed.
        const more = kind === 'create' && !ahead ? 28 * 2 : 8
        assert.ok(few.getAll > 0 && many.getAll - few.getAll <= more && many.materialize - few.materialize <= 4, message)
      }

      // One wait's failed read ends that wait only; the others read again and are told.
      const board = hub(here.doc), waits = new WorkspaceWaits(board.store), stop = new AbortController()
      const first = waits.wait({ actorId: 'builder' }, stop.signal), second = waits.wait({ actorId: 'builder' }, stop.signal)
      const { taskId } = write(here, 'task.create', { title: 'For builder', assignee: 'builder' })
      const saved = A.getHeads(here.doc)
      write(here, 'task.create', { title: 'Later' })
      board.state.doc = here.doc
      failing = (name, [, , heads]) => name === 'getAll' && Array.isArray(heads) && !(failing = null)
      const failed = assert.rejects(first, /unreadable storage/)
      await board.save(saved)
      await failed
      assert.deepEqual((await second).events.map(event => event.task.id), [taskId])

      // Stopping between the save and the look at it ends every wait, and leaves nothing to look.
      const third = waits.wait({ actorId: 'builder' }, stop.signal), refused = assert.rejects(third, { code: 'SERVICE_STOPPING' })
      const looked = board.save(A.getHeads(here.doc))
      waits.close()
      await Promise.all([refused, looked])
      assert.equal(board.store.repo.listenerCount('document-persisted'), 0)
    } finally { Object.assign(prototype, original) }
  })
})
