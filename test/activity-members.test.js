import { it } from 'node:test'
import assert from 'node:assert/strict'
import { cp } from 'node:fs/promises'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { change, clone, getHeads, merge } from '@automerge/automerge'
import { activityView } from '../lib/activity.js'
import { machineActor, signChange } from '../lib/change-signatures.js'
import { actorId } from '../lib/client-identity.js'
import { agentNameRecord } from '../lib/enrollment.js'
import { generateMachineKey } from '../lib/machine-key.js'
import { prepareOperation } from '../lib/workspace-commands.js'
import { canonical } from '../lib/workspace-schema.js'
import { storageValue } from '../lib/workspace-values.js'
import { hubRuntime } from '../support/machines.js'
import { eventually, withHub } from '../support/signed-hub.js'
import { forge } from '../support/trust-records.js'

// A membership record renders again only the Activity rows it can alter. Everything a computer then shows must be what
// it would show if it rendered every row from nothing at that same moment.

const same = (actual, expected, message) => assert.equal(canonical(actual), canonical(expected), message)
const stored = value => JSON.parse(JSON.stringify(value))

function random(seed) {
  let state = seed >>> 0
  return () => { state = (Math.imul(state, 1664525) + 1013904223) >>> 0; return state / 2 ** 32 }
}

/** Compares every read of the Activity index with a view rendered now from every change. The index must be current. */
function assertRendered(runtime, message) {
  const { attribution, activityIndex: index } = runtime
  const everything = stored(activityView({ ...attribution.activityRecipe(), entries: attribution.log.entries.values() }))
  const { entries, total } = index.page({ limit: 100_000 })
  const shown = new Map(entries.map(entry => [entry.id, entry]))
  for (const entry of everything) same(shown.get(entry.id) ?? null, entry, `${message}: the entry of ${entry.key ?? entry.id}`)
  same(entries.map(entry => entry.id), everything.map(entry => entry.id), `${message}: every entry once, in order`)
  assert.equal(total, everything.length, message)
  assert.equal(index.counts().review, everything.reduce((sum, entry) => sum + (entry.review ? entry.changes.length : 0), 0), `${message}: review count`)

  const membership = runtime.records.membership()
  const people = new Map([...membership.formerMachines, ...membership.machines].map(machine => [machine.id, machine.personId]))
  const filed = (map, key, entry) => { if (key) map.set(key, [...(map.get(key) ?? []), entry.id]) }
  const byActor = new Map(), bySubject = new Map()
  for (const entry of everything) {
    filed(byActor, entry.kind === 'record' ? !entry.flags.invalidRecord && people.has(entry.record.signer) && actorId(people.get(entry.record.signer)) : entry.actorId, entry)
    for (const subject of new Set([entry.shows?.taskId, ...(entry.shows?.recordIds ?? [])])) filed(bySubject, subject, entry)
  }
  for (const [filter, map] of [['actor', byActor], ['subject', bySubject]]) {
    for (const [value, ids] of map) same(index.page({ [filter]: value, limit: 100_000 }).entries.map(entry => entry.id), ids, `${message}: entries by ${filter}`)
  }
}

/** The board view's warnings, authorship and task History against the reads that use no index. */
function assertBoard(runtime, taskId, message) {
  const board = runtime.getDoc({ paged: true }), full = runtime.getDoc()
  const { review, waiting, ...attribution } = full.attribution
  same(board.attribution, attribution, `${message}: signers, authorship and counts`)
  same(board.unreadable, full.unreadable, `${message}: what could not be read`)
  // The paged board keeps every record that no later change wrote (Workspace.snapshot).
  for (const map of ['actors', 'tasks', 'goals', 'veins', 'comments', 'mentions', 'readReceipts']) same(board[map], full[map], `${message}: ${map}`)
  const history = full.activity.filter(entry => entry.shows?.taskId === taskId || entry.shows?.recordIds?.includes(taskId))
  same(runtime.activityPage({ subject: taskId, limit: 1000 }).entries, history, `${message}: the task’s History`)
  const { revisions, revisionActivity } = runtime.taskContext(taskId, null, true), wrote = new Set(Object.values(revisions).flat())
  same(revisionActivity.map(entry => entry.id).sort(), full.activity.filter(entry => wrote.has(entry.key)).map(entry => entry.id).sort(), `${message}: who wrote its fields`)
}

/** Checks `runtime` whenever its Activity has just become current, or was current when a record arrived. Counts rebuilds. */
function watch(runtime, name) {
  const { attribution, activityIndex: index } = runtime
  const seen = { runtime, name, rebuilds: 0, checks: 0, failure: null }
  const check = when => {
    if (seen.failure || attribution.closed || attribution.activityStale) return
    try { assertRendered(runtime, `${name}, ${when}`); seen.checks++ } catch (error) { seen.failure = error }
  }
  const { rebuild, update } = index
  index.rebuild = function (...args) { seen.rebuilds++; return rebuild.apply(this, args) }
  index.update = async function (...args) { const published = await update.apply(this, args); check('after an update'); return published }
  runtime.on('membership', () => check('after a record'))
  return seen
}

const holds = runtime => canonical([getHeads(runtime.docHandle.doc()).sort(), runtime.records.size])
const quiet = ({ attribution, harvestQueued }) => !harvestQueued && attribution.log.complete && !attribution.activityStale && !attribution.queue.length && !attribution.outbox.length
/** Waits until every computer holds the same board and records, and shows current Activity. */
const settled = runtimes => eventually(() => runtimes.every(runtime => quiet(runtime) && holds(runtime) === holds(runtimes[0])),
  () => `the computers never agreed: ${runtimes.map(runtime => `${quiet(runtime)} ${holds(runtime)}`).join('\n')}`)

const operate = (runtime, by, type, payload) => runtime.execute({ operationId: randomUUID(), actorId: by, type, payload })
const writeRecord = (runtime, record, key = record.recordId) => runtime.boardChange(doc => { doc.membership[key] = storageValue(record) })

/** `from` with one more comment, written on `guest`'s own computer. */
function commentBy(guest, from, taskId, text) {
  const doc = clone(from, { actor: machineActor(guest.key) })
  return change(doc, prepareOperation(doc, { operationId: randomUUID(), actorId: guest.actor, type: 'comment.add', payload: { taskId, text } },
    { replicaId: 'replica-guest', timestamp: new Date().toISOString() }).change)
}

/** A project of three people, each on a computer of their own, and the steps a history is made of. */
async function team({ project, server, replica }, pick) {
  const hub = server.store
  const people = [{ key: project.owner, runtime: hub }]
  for (const index of [0, 1]) people.push({ key: project.keys[index], runtime: await replica(index) })
  const runtimes = people.map(person => person.runtime)
  const watched = runtimes.map((runtime, index) => watch(runtime, ['the hub', 'the first member', 'the second member'][index]))
  let count = 0
  const some = list => list[Math.floor(pick() * list.length)]
  const register = async (id, kind) => { await operate(hub, 'alice', 'actor.register', { id, handle: `actor-${++count}`, kind }); await settled(runtimes) }
  for (const person of people) {
    person.id = person.key.machineId // The fixture derives each person's ID from their first machine.
    person.actors = [actorId(person.id)]
    await register(person.actors[0], 'human')
  }
  const tasks = []
  for (let n = 0; n < 3; n++) tasks.push((await operate(hub, people[0].actors[0], 'task.create', { title: `Task ${n}` })).result.taskId)
  await settled(runtimes)

  const label = (person, harnessId, name = `Agent ${++count}`) => agentNameRecord(person.key, project.projectId, person.id, { harnessId, name }, 'A person')
  const profile = (key, id) => project.trust.record(key, 'profile', id, { displayName: `Person ${++count}`, email: 'person@example.test' })
  const comment = (person, by = some(person.actors)) => operate(person.runtime, by, 'comment.add', { taskId: some(tasks), text: `Comment ${++count}` })
  const newAgent = async person => { const harnessId = `helper-${++count}`; await register(actorId(person.id, harnessId), 'agent'); return harnessId }
  const unnamed = [], guests = [], removed = []
  let roleRecord = null

  /** A change by `guest`, from the board as it was at `from`, given to one computer as sync would. */
  const guestWrites = (guest, through, from) => {
    const next = commentBy(guest, from, some(tasks), `Guest ${++count}`)
    through.docHandle.update(held => merge(held, next))
    guest.unsent.push(getHeads(next)[0])
    return next
  }
  const sendSignatures = guest => {
    const { attribution } = some(people).runtime
    attribution.writeEntries(guest.unsent.splice(0).map(hash => ({ hash, signature: signChange(guest.key, project.projectId, hash) })))
  }

  const add = {
    'operations': async () => { for (const person of people) { await comment(person); await retitle(person) } },
    'a new agent': async () => {
      const person = some(people), harnessId = await newAgent(person)
      await hub.addRecords([label(person, harnessId)])
      person.actors.push(actorId(person.id, harnessId))
      person.harness = harnessId
    },
    'an agent that writes before it has a name': async () => {
      const person = some(people), harnessId = await newAgent(person)
      for (let n = 0; n < 3; n++) await comment(person, actorId(person.id, harnessId))
      unnamed.push({ person, harnessId })
    },
    'the name of an agent that already wrote': async () => {
      const { person, harnessId } = unnamed.shift() ?? { person: people[0], harnessId: await newAgent(people[0]) }
      await Promise.all([hub.addRecords([label(person, harnessId)]), comment(some(people))])
      person.actors.push(actorId(person.id, harnessId))
    },
    'a changed name': async () => { const person = some(people); await hub.addRecords([profile(person.key, person.id)]) },
    'an agent named again': async () => { const person = people.find(({ harness }) => harness); if (person) await hub.addRecords([label(person, person.harness)]) },
    'a changed role': async () => {
      const record = project.trust.role(project.owner, people[1].id, roleRecord?.role === 'admin' ? 'member' : 'admin', roleRecord?.recordId ?? null)
      await hub.addRecords([record])
      roleRecord = record
    },
    'two records at once on two computers': async () => {
      const [, first, second] = people, names = [await newAgent(first), await newAgent(second)]
      await Promise.all([comment(first), comment(second)])
      writeRecord(first.runtime, label(first, names[0]))
      writeRecord(second.runtime, label(second, names[1]))
    },
    'one record written by two computers': async () => {
      const record = label(people[1], await newAgent(people[1]))
      for (const { runtime } of people.slice(1)) writeRecord(runtime, record)
    },
    'a guest who writes before anyone holds their record': async () => {
      const guest = { key: generateMachineKey(), unsent: [] }
      guest.actor = actorId(guest.key.machineId)
      await register(guest.actor, 'human')
      guestWrites(guest, some(people).runtime, hub.docHandle.doc())
      if (pick() < 0.5) writeRecord(some(people).runtime, profile(guest.key, guest.key.machineId))
      if (pick() < 0.5) sendSignatures(guest)
      guests.push(guest)
    },
    'the guest’s record': async () => {
      const guest = guests.find(({ admitted }) => !admitted)
      if (!guest) return
      if (pick() < 0.5) sendSignatures(guest)
      await hub.addRecords([project.admit(guest.key, 9)])
      guest.admitted = true
      sendSignatures(guest)
    },
  }
  const full = {
    'a computer for agents only, later a full one': async () => {
      const [, owner] = people, laptop = { key: generateMachineKey(), actor: owner.actors[0], unsent: [] }
      await hub.addRecords([project.trust.pair(owner.key, laptop.key, owner.id, { agentsOnly: true })])
      guestWrites(laptop, owner.runtime, hub.docHandle.doc())
      sendSignatures(laptop)
      await settled(runtimes)
      await hub.addRecords([project.trust.pair(owner.key, laptop.key, owner.id)])
    },
    'a guest removed while they write': async () => {
      const at = guests.findIndex(({ admitted }) => admitted)
      if (at < 0) return
      const [guest] = guests.splice(at, 1), before = clone(hub.docHandle.doc())
      await hub.addRecords([pick() < 0.5 ? project.remove(guest.key) : project.trust.remove(project.owner, guest.key.machineId)])
      guestWrites(guest, some(people).runtime, before)
      sendSignatures(guest)
      removed.push(guest)
    },
    'a removal also written by a computer that had not heard of it': async () => {
      const guest = { key: generateMachineKey(), unsent: [] }, { runtime } = some(people)
      guest.actor = actorId(guest.key.machineId)
      await register(guest.actor, 'human')
      await hub.addRecords([project.admit(guest.key, 9)])
      const before = clone(hub.docHandle.doc()), removal = project.trust.remove(project.owner, guest.key.machineId)
      await hub.addRecords([removal])
      const written = guestWrites(guest, runtime, before)
      sendSignatures(guest)
      await settled(runtimes)
      const verdicts = () => hub.activityPage({ actor: guest.actor }).entries.flatMap(entry => entry.changes.map(({ state }) => state))
      assert.deepEqual(verdicts(), ['removed'])
      // That computer holds the guest's comment, so its copy of the removal shows that the comment came first.
      const late = change(clone(written, { actor: machineActor(generateMachineKey()) }), doc => { doc.membership[removal.recordId] = storageValue(removal) })
      runtime.docHandle.update(held => merge(held, late))
      await settled(runtimes)
      assert.deepEqual(verdicts(), ['signed'])
    },
    'a removed guest admitted again': async () => { if (removed.length) writeRecord(some(people).runtime, project.admit(removed[0].key, 9)) },
    'a record that cannot be read': async () => {
      const { runtime, key, id } = some(people)
      runtime.boardChange(doc => { doc.membership[`broken-${++count}`] = pick() < 0.5 ? 7 : { recordId: 'nothing', of: ['the', 'kind'] } })
      writeRecord(runtime, forge(generateMachineKey(), profile(key, id)))
      writeRecord(runtime, { ...profile(key, id), displayName: 'Not what was signed' })
    },
    'a record at another key': async () => { const { runtime, key, id } = some(people); writeRecord(runtime, profile(key, id), `misfiled-${++count}`) },
    'a deleted record': async () => { some(people).runtime.boardChange(doc => { delete doc.membership[project.records[2].recordId] }) },
  }
  const retitle = ({ runtime, actors }) => {
    const taskId = some(tasks), { title } = runtime.taskContext(taskId, null, true).revisions, value = `Title ${++count}`
    return title.length > 1 ? operate(runtime, actors[0], 'task.resolve', { taskId, field: 'title', value, expectedRevisions: title })
      : operate(runtime, actors[0], 'task.update', { taskId, updates: { title: value }, expectedRevisions: { title } })
  }
  const take = async (name, step) => {
    const before = watched.map(({ rebuilds }) => rebuilds)
    await step()
    await settled(runtimes)
    for (const seen of watched) {
      if (seen.failure) { seen.failure.message = `${name}: ${seen.failure.message}`; throw seen.failure }
      assertRendered(seen.runtime, `${name}: ${seen.name}`)
      assertBoard(seen.runtime, some(tasks), `${name}: ${seen.name}`)
    }
    return watched.map(({ rebuilds }, index) => rebuilds - before[index])
  }
  return { hub, runtimes, watched, people, add, full, take, some }
}

it('shows what a render from nothing shows after every record, on every computer', { timeout: 600_000 }, async () => {
  for (const seed of [1, 2]) {
    const pick = random(seed)
    await withHub(async context => {
      const { add, full, take, some, watched } = await team(context, pick)
      for (const [name, step] of Object.entries(add)) {
        const rebuilds = await take(`seed ${seed}: ${name}`, step)
        assert.deepEqual(rebuilds, [0, 0, 0], `seed ${seed}: ${name} needs no rebuild on any computer`)
      }
      for (const [name, step] of Object.entries(full)) {
        await take(`seed ${seed}: ${name}`, step)
        for (let n = 0; n < 3; n++) { const next = some(Object.keys(add)); await take(`seed ${seed}: ${name}, then ${next}`, add[next]) }
      }
      assert.ok(watched.every(({ checks }) => checks > 40), `${watched.map(({ checks }) => checks)} checks`)
    })
  }
})

/** A hub on its own, with one agent that wrote before its name record, and that record. */
async function flaggedAgent(run) {
  await withHub(async ({ project, server, root }) => {
    const hub = server.store, person = project.owner.machineId, agent = actorId(person, 'early')
    await operate(hub, 'alice', 'actor.register', { id: agent, handle: 'early', kind: 'agent' })
    const { taskId } = (await operate(hub, agent, 'task.create', { title: 'Before the name' })).result
    await settled([hub])
    const review = runtime => runtime.activityPage({ actor: agent }).entries.map(entry => entry.review)
    assert.deepEqual(review(hub), [true])
    const name = agentNameRecord(project.owner, project.projectId, person, { harnessId: 'early', name: 'Early' }, 'Owner')
    await run({ hub, project, root, agent, taskId, review, name })
  }, { members: 1 })
}

it('renders what a computer wrote again as soon as its record arrives', { timeout: 60_000 }, async () => {
  await withHub(async ({ project, server }) => {
    const hub = server.store, { attribution } = hub
    const { taskId } = (await operate(hub, 'alice', 'task.create', { title: 'A task' })).result
    await settled([hub])
    const seen = watch(hub, 'the hub')
    const entry = hash => hub.activityPage({ limit: 1000 }).entries.find(({ id }) => id === hash)
    const write = async (key, actor) => {
      const next = commentBy({ key, actor }, hub.docHandle.doc(), taskId, `As ${actor}`)
      hub.docHandle.update(held => merge(held, next))
      await settled([hub])
      return getHeads(next)[0]
    }
    // Nothing else is waiting for an update, so what the index shows counts as current unless the record changes that.
    const admit = async key => {
      hub.records.admit([project.admit(key, 9)])
      hub.emit('membership')
      if (seen.failure) throw seen.failure
      await settled([hub])
      assertRendered(hub, 'after the record')
    }
    const first = generateMachineKey(), unsigned = await write(first, 'alice')
    assert.equal(entry(unsigned).changes[0].claimed, null)
    await admit(first)
    assert.equal(entry(unsigned).changes[0].claimed, first.machineId)

    const second = generateMachineKey(), own = actorId(second.machineId)
    await operate(hub, 'alice', 'actor.register', { id: own, handle: 'guest', kind: 'human' })
    const signed = await write(second, own)
    // This hub lost the record but kept a signature it had verified, as when one of its files is restored.
    attribution.cache.add([{ hash: signed, machineId: second.machineId, signature: signChange(second, project.projectId, signed) }])
    attribution.settle(signed)
    attribution.schedule()
    await settled([hub])
    assert.equal(entry(signed).flags.actorMismatch, true)
    await admit(second)
    assert.equal(entry(signed).review, false)
    assert.equal(seen.rebuilds, 0)
  }, { members: 1 })
})

it('checks no signature again for records that stay invalid, and clears one that is stored', { timeout: 60_000 }, async () => {
  await withHub(async ({ project, server }) => {
    const hub = server.store, { attribution } = hub, { trust } = project, stranger = generateMachineKey(), guest = generateMachineKey()
    const strange = Array.from({ length: 3 }, () => trust.admit(stranger, generateMachineKey()))
    const profile = trust.record(guest, 'profile', guest.machineId, { displayName: 'Guest', email: 'guest@example.test' })
    // The owner's machine is known, but this is not what it signed.
    const altered = { ...trust.record(project.owner, 'profile', project.owner.machineId, { displayName: 'Owner', email: 'owner@example.test' }), displayName: 'Someone else' }
    for (const record of [...strange, altered, profile]) writeRecord(hub, record)
    await settled([hub])
    const invalid = record => hub.activityPage({ limit: 1000 }).entries.find(({ key }) => key === record.recordId).flags.invalidRecord ?? false
    assert.deepEqual([...strange, altered, profile].map(invalid), [true, true, true, true, true])
    const seen = watch(hub, 'the hub'), checked = [], { activityIndex: index } = hub
    let unpacked = 0
    const arrive = async records => {
      const { recordValid } = attribution, { readRow } = index
      attribution.recordValid = function (record, ...rest) { checked.push(record.recordId); return recordValid.call(this, record, ...rest) }
      try {
        assert.equal(hub.records.admit(records).accepted.length, records.length)
        unpacked = 0
        index.readRow = function (...args) { unpacked++; return readRow.apply(this, args) }
        try { attribution.onMembership() } finally { delete index.readRow }
        await settled([hub])
      } finally { delete attribution.recordValid }
      assertRendered(hub, 'after a record')
    }
    await arrive([agentNameRecord(project.owner, project.projectId, project.owner.machineId, { harnessId: 'other', name: 'Other' }, 'Owner')])
    assert.deepEqual(checked.filter(id => [...strange, altered, profile].some(({ recordId }) => recordId === id)), [])
    // A member may not admit anyone, so the guest stays unknown. Their profile is stored, which makes it a valid record.
    await arrive([trust.admit(project.keys[0], guest), profile])
    assert.equal(attribution.membership().machines.some(({ id }) => id === guest.machineId), false)
    assert.deepEqual([...strange, altered, profile].map(invalid), [true, true, true, true, false])
    // Five records are filed under no Actor. Reading more of them than an update may replace is left to a rebuild.
    for (const [limit, rebuilds] of [[5, 0], [4, 1]]) {
      index.maxReplaced = limit
      await arrive([agentNameRecord(project.owner, project.projectId, project.owner.machineId, { harnessId: `limit-${limit}`, name: 'Other' }, 'Owner')])
      assert.equal(seen.rebuilds, rebuilds, `a limit of ${limit}`)
      assert.equal(unpacked, rebuilds ? 0 : 5, `a limit of ${limit}: records read before the decision`)
    }
    if (seen.failure) throw seen.failure
  }, { members: 1 })
})

it('clears a record that was written before its signer was known, once the signer is', { timeout: 60_000 }, async () => {
  await withHub(async ({ project, server }) => {
    const hub = server.store, guest = generateMachineKey(), id = guest.machineId
    const profile = project.trust.record(guest, 'profile', id, { displayName: 'Guest', email: 'guest@example.test' })
    writeRecord(hub, profile)
    await settled([hub])
    const invalid = () => hub.activityPage({ limit: 1000 }).entries.find(({ key }) => key === profile.recordId).flags.invalidRecord ?? false
    assert.equal(invalid(), true)
    const seen = watch(hub, 'the hub')
    assert.equal(hub.records.admit([project.admit(guest, 9)]).accepted.length, 1)
    hub.attribution.onMembership()
    await settled([hub])
    // The profile is not stored here, so only its signature under the key that is now known makes it valid.
    assert.equal(hub.attribution.records().some(({ recordId }) => recordId === profile.recordId), false)
    assert.equal(invalid(), false)
    assertRendered(hub, 'after the signer’s record')
    assert.equal(seen.rebuilds, 0)
    if (seen.failure) throw seen.failure
  }, { members: 1 })
})

it('leaves more flagged work than one update may replace to a rebuild', { timeout: 60_000 }, async () => {
  for (const limit of [2, 1]) await flaggedAgent(async ({ hub, agent, review, name }) => {
    await operate(hub, agent, 'task.create', { title: 'Also before the name' })
    await settled([hub])
    const { activityIndex: index } = hub, seen = watch(hub, 'the hub')
    index.maxReplaced = limit
    hub.records.admit([name])
    hub.emit('membership')
    assert.equal(index.valid, limit === 2, 'decided without looking at every change')
    await settled([hub])
    assert.equal(seen.rebuilds, limit === 2 ? 0 : 1)
    assert.deepEqual(review(hub), [false, false])
    if (seen.failure) throw seen.failure
  })
})

it('renders everything again when a record arrives while an update is running', { timeout: 60_000 }, async () => {
  await flaggedAgent(async ({ hub, agent, review, name }) => {
    const { activityIndex: index } = hub, { floor } = index, write = index.write
    let admitted
    // The update has already read the old verdict when the record arrives.
    index.write = function (...args) { admitted ??= hub.records.admit([name]) && hub.emit('membership'); return write.apply(this, args) }
    try { await operate(hub, agent, 'task.create', { title: 'While it updates' }); await settled([hub]) } finally { index.write = write }
    assert.ok(admitted)
    assert.notEqual(index.floor, floor)
    assert.deepEqual(review(hub), [false, false])
    assertRendered(hub, 'after a record during an update')
  })
})

it('shows the right verdicts after a crash between a record and its Activity, and keeps the index over a normal restart', { timeout: 60_000 }, async () => {
  await flaggedAgent(async ({ hub, project, root, review, name }) => {
    const { attribution, directory } = hub, copies = {}
    const copy = async when => { copies[when] = join(root, when); await cp(directory, copies[when], { recursive: true }) }
    const update = attribution.scheduleActivityUpdate
    attribution.scheduleActivityUpdate = () => {}
    await hub.addRecords([name])
    assert.deepEqual(review(hub), [true], 'Activity has not caught up yet')
    await copy('killed')
    attribution.scheduleActivityUpdate = update
    attribution.schedule()
    await settled([hub])
    assert.deepEqual(review(hub), [false])
    const reopen = async (path, check) => {
      const runtime = hubRuntime(path, { project })
      try {
        await runtime.init()
        const seen = watch(runtime, path)
        await check(runtime, seen)
        await settled([runtime])
        assert.deepEqual(review(runtime), [false])
        assertRendered(runtime, path)
        return seen.rebuilds
      } finally { await runtime.close() }
    }
    assert.equal(await reopen(copies.killed, runtime => assert.equal(runtime.activityIndex.valid, false, 'the saved index does not count')), 1)
    await hub.close()
    assert.equal(await reopen(directory, runtime => assert.equal(runtime.activityIndex.valid, true, 'the saved index is current')), 0)
  })
})
