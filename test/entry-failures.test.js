import { test } from 'node:test'
import assert from 'node:assert/strict'
import * as A from '@automerge/automerge'
import { deriveAll } from '../lib/change-log.js'
import { activityView } from '../lib/activity.js'
import { storageValue } from '../lib/workspace-values.js'
import { ChangeEncoder } from '../support/change-encoder.js'
import { BOB, actorsOf, board, run, signedByActor } from '../support/activity-fixture.js'

// One change's data never stops every other change from being read or shown: it fails as its own entry.

const bob = n => `${BOB}${String(n).padStart(2, '0').repeat(8)}`

test('a change Automerge cannot decode into JavaScript, such as one holding an integer beyond 2^53, is its own entry for review, and every other change is derived', () => {
  const { doc: start } = board()
  const before = run(start, { type: 'task.create', payload: { title: 'Before' } })
  const odd = A.change(A.clone(before.doc, { actor: bob(1) }), draft => { draft.operations['op-big'] = storageValue({ ...before.event, payload: { title: 'Big' } }); draft.operations['op-big'].payload.big = 2 ** 60 })
  const [oddHash] = A.getHeads(odd)
  const after = run(odd, { type: 'goal.create', payload: { title: 'After' } })
  const entries = deriveAll(after.doc)
  assert.equal(entries.size, A.getChangesMetaSince(after.doc, []).length, 'every change has an entry')
  assert.equal(entries.get(oddHash).kind, 'unrecognised')
  assert.equal(entries.get(before.hash).kind, 'operation')
  assert.equal(entries.get(after.hash).event.payload.title, 'After')
})

test('a change whose time is outside what a date can show is shown with an unknown time and flagged, and Activity still reads', () => {
  const { doc: start } = board()
  const created = run(start, { type: 'task.create', payload: { title: 'Timed' } })
  const enc = new ChangeEncoder(created.doc, bob(2), { time: 8640000000001 })
  enc.value({ obj: enc.root('operations'), key: 'op-copy' }, created.event)
  const { doc, hash } = enc.apply()
  const shown = activityView({ entries: deriveAll(doc).values(), stateOf: signedByActor(doc), actorsOf })
  const entry = shown.find(item => item.changes.some(change => change.hash === hash))
  assert.equal(entry.flags.badTime, true)
  assert.equal(entry.review, true)
  // A record written by such a change has no time to show.
  const records = A.change(A.clone(created.doc), draft => { draft.membership['record-x'] = storageValue({ recordId: 'record-x', kind: 'profile' }) })
  const encRecord = new ChangeEncoder(records, bob(3), { time: -8640000000001 })
  encRecord.value({ obj: encRecord.root('membership'), key: 'record-y' }, { recordId: 'record-y', kind: 'profile' })
  const withRecord = encRecord.apply()
  const record = activityView({ entries: deriveAll(withRecord.doc).values(), stateOf: signedByActor(withRecord.doc), actorsOf }).find(item => item.key === 'record-y')
  assert.deepEqual([record.timestamp, record.flags.badTime], [null, true])
})

test('one entry whose payload cannot be turned into words is shown as such, and every other entry is described', async () => {
  const { describeEvent } = await import('../ui-prototype/src/events.js')
  const { activityRows, describeRecord, signerLine } = await import('../ui-prototype/src/attribution.js')
  const odd = { toString: 'not a function', valueOf: 'nor this' }
  const event = { operationId: 'op-x', type: 'task.branch', actorId: odd, timestamp: '2026-01-01T00:00:00.000Z', taskId: 't1', payload: { name: odd, commit: { hash: odd, message: odd } },
    changes: [{ field: 'status', old: odd, new: odd }], result: { veinIds: odd, receipts: odd }, recordIds: [] }
  for (const type of ['task.create', 'task.update', 'task.branch', 'task.link-commit', 'actor.register', 'task.handoff', 'comment.add', 'vein.create', 'read.mark', 'task.link-issue']) {
    assert.doesNotThrow(() => describeEvent({ ...event, type }, { actors: {}, tasks: { t1: { title: odd } } }), type)
  }
  const recordEntry = { id: 'r', kind: 'record', key: 'r', record: { kind: odd, displayName: odd, subject: odd, signer: odd, role: odd }, changes: [{ hash: 'h', state: 'signed', machineId: odd }], flags: {} }
  assert.doesNotThrow(() => activityRows({ activity: [recordEntry], attribution: { machines: {} } }))
  assert.doesNotThrow(() => describeRecord({ entry: recordEntry }, { machines: {} }))
  assert.doesNotThrow(() => signerLine({ machines: {} }, recordEntry))
  // A record whose own signature fails is never called signed by the machine it names; the change that wrote it is named.
  const forged = { id: 'f', kind: 'record', key: 'f', record: { kind: 'profile', subject: 'person-a', signer: 'machine-alice' }, flags: { invalidRecord: true },
    changes: [{ hash: 'h', state: 'signed', machineId: 'machine-mallory' }] }
  const machines = { 'machine-alice': { name: 'Alice laptop', person: 'Alice' }, 'machine-mallory': { name: 'Mallory laptop', person: 'Mallory' } }
  const line = signerLine({ machines }, forged)
  assert.ok(!/^Signed by/.test(line.text), line.text)
  assert.match(line.text, /^Not signed by the machine it names/)
  assert.match(line.text, /; written to the board by .*(machine-mallory|Mallory)/)
  assert.equal(line.tone, 'flag')
})

test('the board view shows every record it can read when one change left another unreadable, and lists the ones it cannot', async () => {
  const { Workspace } = await import('../lib/workspace.js')
  const { doc: start } = board()
  const kept = run(start, { type: 'task.create', payload: { title: 'Kept' } })
  const broken = run(kept.doc, { type: 'task.create', payload: { title: 'Broken' } })
  const huge = run(broken.doc, { type: 'task.create', payload: { title: 'Huge' } })
  const comment = run(huge.doc, { type: 'comment.add', payload: { taskId: kept.event.result.taskId, text: 'Kept words' } })
  const doc = A.change(A.clone(comment.doc, { actor: bob(4) }), draft => {
    draft.threadFields[`${broken.event.result.taskId}:title`] = 5
    draft.threadFields[`${huge.event.result.taskId}:order`] = storageValue({ ...JSON.parse(JSON.stringify(draft.threadFields[`${huge.event.result.taskId}:order`])) })
    draft.threadFields[`${huge.event.result.taskId}:order`].value = 2 ** 60
    draft.comments['comment-orphan'] = storageValue({ id: 'comment-orphan', taskId: kept.event.result.taskId, actorId: 'bob', created_at: '2026-01-01T00:00:00.000Z' })
    draft.operations['op-odd-link'] = storageValue({ type: 'task.link-issue', operationId: 'op-odd-link' })
  })
  const snapshot = new Workspace({ handle: { doc: () => doc }, replicaId: 'replica-test' }).snapshot()
  assert.equal(snapshot.tasks[kept.event.result.taskId].title, 'Kept')
  assert.equal(snapshot.comments[comment.event.result.commentId].content, 'Kept words')
  // Each record and field that can't be read is listed: the comment with no text, the title that is not a revision, and
  // the Activity entry holding none of what an entry holds.
  assert.deepEqual([...new Set(snapshot.unreadable.map(item => `${item.kind} ${item.id}`))].sort(), ['comment comment-orphan', 'operation op-odd-link', `task ${broken.event.result.taskId}`].sort())
  assert.equal(snapshot.tasks[broken.event.result.taskId].title, '', 'a title that is not a revision reads as empty, and the task is still shown')
  assert.equal(snapshot.tasks[huge.event.result.taskId].order, (2n ** 60n).toString(), 'an integer JSON cannot hold is shown as its exact digits')
  assert.doesNotThrow(() => JSON.stringify(snapshot))
})

test('a membership record of no recognised type names no writer and shows no raw value', async () => {
  const { describeRecord } = await import('../ui-prototype/src/attribution.js')
  const attribution = { people: { 'person-a': 'Alice' }, machines: { 'machine-alice': { name: 'Alice laptop', personId: 'person-a', personName: 'Alice' } } }
  for (const kind of [undefined, null, {}, '', 'member.badge']) {
    const described = describeRecord({ entry: { kind: 'record', record: { kind, signer: 'machine-alice' } } }, attribution)
    const text = [described.actor, ...described.parts, described.detail ?? ''].join('')
    assert.equal([described.actor, ...described.parts].join(''), 'Someone wrote a membership record Pardner doesn’t recognise')
    assert.doesNotMatch(text, /Alice|undefined|null|\[object/)
    assert.equal(described.actorLink, null)
    assert.equal(described.detail, kind === 'member.badge' ? 'Type: member.badge' : null)
  }
})

test('a record written under another key is said to differ from its record ID, an operation from its operation ID', async () => {
  const { signerLine } = await import('../ui-prototype/src/attribution.js')
  const line = kind => signerLine({ machines: {} }, { kind, record: { signer: 'machine-alice' }, flags: { keyMismatch: true },
    changes: [{ hash: 'h', state: 'signed', machineId: 'machine-bob' }] })
  const record = line('record')
  assert.match(record.text, /written under a key other than its own record ID/)
  assert.doesNotMatch(record.text, /operation ID/)
  assert.equal(record.tone, 'flag')
  assert.match(line('operation').text, /written under a key other than its own operation ID/)
})

test('invalid membership records have no performer and never name the claimed signer as author', async () => {
  const { activityRows, describeRecord, signerLine } = await import('../ui-prototype/src/attribution.js')
  const attribution = { people: { a: 'Alice' }, personActors: { a: 'actor-a' },
    machines: { laptop: { personId: 'a', personName: 'Alice' }, other: { personName: 'Bob' } } }
  for (const kind of ['profile', 'member.add', 'member.role', 'member.remove', 'machine.add', 'machine.remove', 'agent.name', 'project.genesis', 'member.badge']) {
    const entry = { kind: 'record', record: { kind, signer: 'laptop', displayName: 'River' },
      flags: { invalidRecord: true }, changes: [{ state: 'signed', machineId: 'other' }] }
    const [row] = activityRows({ attribution, activity: [entry] })
    assert.equal(row.actorId, null, kind)
    const description = describeRecord(row, attribution)
    assert.equal(description.actorLink, null)
    assert.doesNotMatch(JSON.stringify(description), /Alice|Bob/)
    if (kind !== 'member.badge') assert.equal(description.actor, 'Unverified membership record')
    if (kind === 'profile') assert.deepEqual(description.parts.at(-1), { label: 'River', proposed: true })
    assert.match(signerLine(attribution, entry).text, /^Not signed by the machine it names, “Alice.*; written to the board by “Bob/)
    if (kind === 'profile') {
      entry.flags = {}
      const [valid] = activityRows({ attribution, activity: [entry] })
      assert.equal(valid.actorId, 'actor-a')
      assert.equal(describeRecord(valid, attribution).actor, 'Alice')
    }
  }
})

test('unverified membership claims show the affected person, role or machine without crediting a performer', async () => {
  const { activityRows, describeRecord } = await import('../ui-prototype/src/attribution.js')
  const attribution = { people: { c: 'Carol', d: 'Dana' }, machines: { m: { name: 'Tablet' } } }
  for (const [record, expected] of [
    [{ kind: 'member.role', subject: 'c', role: 'admin' }, 'Claims “Carol” was made an admin.'],
    [{ kind: 'member.role', subject: 'd', role: 'member' }, 'Claims “Dana” was made a member.'],
    [{ kind: 'member.role', subject: 'c', role: 'unknown' }, 'Claims “Carol” was given a different role.'],
    [{ kind: 'member.add', displayName: 'River', role: 'member' }, 'Claims someone joined as a member under the name “River”.'],
    [{ kind: 'member.add', displayName: 'River', role: 'admin' }, 'Claims someone joined as an admin under the name “River”.'],
    [{ kind: 'member.remove', subject: 'd' }, 'Claims “Dana” was removed from the project.'],
    [{ kind: 'machine.add', subject: 'm', personId: 'c', agentsOnly: true }, 'Claims “Tablet” was paired for “Carol”, for agents only.'],
    [{ kind: 'machine.remove', subject: 'm' }, 'Claims “Tablet” was removed.'],
  ]) {
    const entry = { kind: 'record', record, flags: { invalidRecord: true }, changes: [] }
    const [row] = activityRows({ attribution, activity: [entry] })
    const description = describeRecord(row, attribution)
    assert.equal(row.actorId, null)
    assert.equal(description.actor, 'Unverified membership record')
    assert.equal(description.detail, expected)
  }
})

test('matching proposed names do not hide the subject of an unverified claim', async () => {
  const { describeRecord } = await import('../ui-prototype/src/attribution.js')
  const attribution = { people: { c: 'Carol', d: 'Dana' }, machines: { m: { name: 'Tablet' }, n: { name: 'Laptop' } } }
  const detail = record => describeRecord({ entry: { record, flags: { invalidRecord: true } } }, attribution).detail
  const agentId = 'actor-' + 'a'.repeat(64)
  assert.match(detail({ kind: 'agent.name', subject: agentId }), /aaaaaa/)
  for (const displayName of ['River', undefined]) {
    for (const kind of ['profile', 'member.add', 'project.genesis']) {
      const claim = (subject, machineId) => detail({ kind, subject, machineId, displayName })
      assert.match(claim('c', 'm'), /Carol/)
      assert.match(claim('d', 'm'), /Dana/)
      if (kind !== 'profile') assert.notEqual(claim('c', 'm'), claim('c', 'n'))
    }
    const agent = (machineId, harness) => detail({ kind: 'agent.name', machineId, harness, displayName })
    assert.match(agent('m', 'openai-codex'), /Codex.*Tablet/)
    assert.match(agent('n', 'anthropic-claude-code'), /Claude Code.*Laptop/)
  }
})

test('unverified claims distinguish people absent from the directory by short ID', async () => {
  const { describeRecord } = await import('../ui-prototype/src/attribution.js')
  const { generateMachineKey } = await import('../lib/machine-key.js')
  const { machineId: id } = generateMachineKey()
  for (const kind of ['member.add', 'member.remove', 'member.role', 'profile', 'project.genesis', 'machine.add']) {
    const record = kind === 'machine.add' ? { kind, personId: id } : { kind, subject: id }
    const { detail } = describeRecord({ entry: { record, flags: { invalidRecord: true } } }, {})
    assert.ok(detail?.includes(id.slice(-6)), kind)
    assert.ok(!detail.includes(id), kind)
  }
})

test('unverified claims separate proposed names, missing IDs and malformed IDs from known people', async () => {
  const { describeRecord } = await import('../ui-prototype/src/attribution.js')
  const detail = record => describeRecord({ entry: { record, flags: { invalidRecord: true } } }, { people: { c: 'Carol' } }).detail
  for (const kind of ['member.add', 'project.genesis']) {
    const record = { kind, displayName: 'Carol' }
    assert.match(detail(record), /someone .*under the name “Carol”/)
    assert.match(detail({ ...record, subject: 'c' }), /Claims “Carol” /)
    for (const subject of ['bad-id', 0, {}, [], null]) {
      assert.match(detail({ ...record, subject }), /invalid person ID.*under the name “Carol”/)
    }
  }
  assert.match(detail({ kind: 'machine.add', personId: 42 }), /invalid person ID/)
})

test('unverified claims distinguish duplicate people, devices and overlapping ID endings', async () => {
  const { activityRows, describeRecord } = await import('../ui-prototype/src/attribution.js')
  const ids = ['did:key:z6MkjkfFEX7NCnmPEhBUxEVHgLdZXZyyZ7vGfbNm52mConj6',
    'did:key:z6MkjkfFEX7NCnmPEhBUxEVHgLdZXZyyZ7vGfbNm53mConj6']
  const machines = Object.fromEntries(ids.map(id => [id, { personName: 'Alex', name: 'Laptop' }]))
  const people = Object.fromEntries(ids.map(id => [id, 'Alex']))
  for (const attribution of [{}, { people, machines }]) {
    for (const kind of ['member.role', 'machine.remove', 'agent.name']) {
      const activity = ids.map(id => ({ kind: 'record', flags: { invalidRecord: true },
        record: { kind, subject: kind === 'agent.name' ? undefined : id, machineId: id, role: 'admin' } }))
      const rows = activityRows({ attribution, activity })
      const details = rows.map(row => describeRecord(row, attribution).detail)
      assert.notEqual(details[0], details[1], kind)
      for (const [i, id] of ids.entries()) {
        assert.ok(details[i].includes(id.slice(-7)))
        assert.ok(!details[i].includes(id))
        assert.equal(rows[i].actorId, null)
      }
    }
  }
})

test('the warning and claim distinguish identically named machines with the same labels', async () => {
  const { activityRows, describeRecord, signerLine } = await import('../ui-prototype/src/attribution.js')
  const machines = { first111111: { name: 'Laptop', personName: 'Alex' }, other222222: { name: 'Laptop', personName: 'Alex' } }
  const attribution = { machines }
  const entry = { kind: 'record', flags: { invalidRecord: true },
    record: { kind: 'machine.remove', subject: 'first111111', signer: 'first111111' },
    changes: [{ state: 'signed', machineId: 'other222222' }] }
  const [row] = activityRows({ activity: [entry], attribution })
  assert.match(describeRecord(row, attribution).detail, /Laptop”\u00a0\(111111\)/)
  for (const labels of [undefined, row.claimLabels]) {
    const line = signerLine(attribution, entry, labels)
    assert.match(line.text, /Not signed by the machine it names, “Alex\u00a0·\u00a0Laptop”\u00a0\(111111\); written to the board by “Alex\u00a0·\u00a0Laptop”\u00a0\(222222\)/)
    assert.equal(line.tone, 'flag')
  }
})

test('malformed machine and agent IDs are distinct from missing IDs', async () => {
  const { describeRecord } = await import('../ui-prototype/src/attribution.js')
  const detail = record => describeRecord({ entry: { record, flags: { invalidRecord: true } } }, {}).detail
  for (const kind of ['machine.add', 'machine.remove', 'agent.name', 'member.add', 'project.genesis']) {
    const field = kind.startsWith('machine.') ? 'subject' : 'machineId'
    assert.doesNotMatch(detail({ kind }), /invalid/)
    for (const value of [42, 0, null, '', {}, [], true, false, 'bad-id']) {
      assert.match(detail({ kind, [field]: value }), /machine with an invalid ID/)
      assert.match(detail({ kind: 'agent.name', subject: value }), /invalid agent ID/)
    }
  }
})

test('a malformed ID in another row cannot lengthen a displayed ID', async () => {
  const { activityRows, describeRecord } = await import('../ui-prototype/src/attribution.js')
  const { generateMachineKey } = await import('../lib/machine-key.js')
  for (const [kind, id] of [['member.remove', generateMachineKey().machineId], ['agent.name', 'actor-' + 'a'.repeat(64)]]) {
    const activity = [id, id.slice(1)].map(subject => ({ kind: 'record', flags: { invalidRecord: true }, record: { kind, subject } }))
    const first = entries => describeRecord(activityRows({ activity: entries, attribution: {} })[0], {}).detail
    assert.equal(first(activity), first(activity.slice(0, 1)))
    assert.ok(!first(activity).includes(id))
  }
})

test('a proposed name is compared with the directory name before adding identity labels', async () => {
  const { describeRecord } = await import('../ui-prototype/src/attribution.js')
  const attribution = { people: { first111111: 'Alex', other222222: 'Alex' } }
  for (const kind of ['member.add', 'project.genesis']) {
    const detail = (displayName, subject = 'first111111') =>
      describeRecord({ entry: { flags: { invalidRecord: true }, record: { kind, displayName, subject } } }, attribution).detail
    assert.doesNotMatch(detail('Alex'), /under the name/)
    assert.match(detail('Alex (111111)'), /under the name “Alex \(111111\)”/)
    assert.match(detail('someone with an invalid person ID', 'bad'), /under the name “someone with an invalid person ID”/)
  }
})

test('directory names cannot be mistaken for generated labels or missing people', async () => {
  const { describeRecord, signerLine } = await import('../ui-prototype/src/attribution.js')
  const people = { first111111: ' Alex  Lee ', second222222: 'Alex Lee', third: 'Alex Lee (111111)', fourth: 'someone' }
  const machines = Object.fromEntries(Object.entries(people).map(([id, name]) => [id, { name }]))
  const directory = { people, machines }
  const entry = subject => ({ kind: 'record', record: { kind: 'member.add', subject, signer: subject, displayName: 'Alex Lee' },
    flags: { invalidRecord: true }, changes: [] })
  const claim = subject => describeRecord({ entry: entry(subject) }, directory).detail
  assert.equal(claim('first111111'), 'Claims “Alex Lee”\u00a0(111111) joined.')
  assert.notEqual(claim('first111111'), claim('third'))
  assert.notEqual(claim('fourth'), claim(undefined))
  assert.notEqual(signerLine(directory, entry('first111111')).text, signerLine(directory, entry('third')).text)
})

test('a claim links the people and machines it concerns, and never a name it only proposes', async () => {
  const { activityRows, describeRecord, signerLine } = await import('../ui-prototype/src/attribution.js')
  const attribution = { people: { a: 'Alice' }, personActors: { a: 'actor-a' }, machines: { laptop: { personId: 'a', personName: 'Alice', name: 'Laptop' } } }
  const entry = { kind: 'record', flags: { invalidRecord: true }, changes: [{ state: 'signed', machineId: 'laptop' }],
    record: { kind: 'member.add', subject: 'a', machineId: 'laptop', signer: 'laptop', displayName: 'River. Signed by Alice' } }
  const [row] = activityRows({ attribution, activity: [entry] })
  const names = parts => parts.filter(part => typeof part !== 'string')
  assert.deepEqual(names(describeRecord(row, attribution).detailParts).map(part => [part.label, part.subject, part.actorId, part.proposed]), [
    ['Alice', 'person', 'actor-a', undefined], ['River. Signed by Alice', undefined, undefined, true], ['Alice\u00a0·\u00a0Laptop', 'machine', 'actor-a', undefined]])
  assert.deepEqual(names(signerLine(attribution, entry, row.claimLabels).parts).map(part => [part.subject, part.actorId]), [['machine', 'actor-a'], ['machine', 'actor-a']])
  entry.record = { kind: 'member.role', subject: 'nobody', role: 'admin' }
  assert.deepEqual(names(describeRecord({ entry }, attribution).detailParts), [])
})

test('a valid record links the people, agents and machines it concerns', async () => {
  const { describeChange, describeRecord } = await import('../ui-prototype/src/attribution.js')
  const attribution = { people: { a: 'Alice', b: 'Bobby' }, personActors: { a: 'actor-a', b: 'actor-b' },
    machines: { laptop: { personId: 'a', personName: 'Alice', name: 'Laptop' }, desk: { personId: 'b', personName: 'Bobby', name: 'Desk', removed: true } } }
  const links = record => {
    const { actorLink, parts, detailParts } = describeRecord({ entry: { kind: 'record', record: { signer: 'laptop', ...record } } }, attribution)
    return [actorLink, ...parts, ...(detailParts ?? [])].filter(part => part && typeof part !== 'string').map(part => [part.label, part.subject, part.actorId, part.current])
  }
  const alice = ['Alice', 'person', 'actor-a', true]
  // Someone let in is named as they are now, or, when nobody knows them, as the record wrote it.
  assert.deepEqual(links({ kind: 'member.add', subject: 'b', displayName: 'Bob' }), [alice, ['Bobby', 'person', 'actor-b', true]])
  assert.deepEqual(links({ kind: 'member.add', subject: 'gone', displayName: 'Bob' }), [alice])
  assert.deepEqual(links({ kind: 'member.role', subject: 'b', role: 'admin' }), [alice, ['Bobby', 'person', 'actor-b', true]])
  assert.deepEqual(links({ kind: 'agent.name', subject: 'actor-agent', displayName: 'Helper' }), [alice, ['Helper', 'person', 'actor-agent', false]])
  assert.deepEqual(links({ kind: 'machine.add', subject: 'desk', personId: 'b' }), [alice, ['Bobby', 'person', 'actor-b', true], ['Bobby · Desk', 'machine', 'actor-b', true]])
  assert.deepEqual(links({ kind: 'machine.remove', subject: 'desk' }), [alice, ['Bobby · Desk', 'machine', 'actor-b', true]])
  // A person nobody knows now is still described, and opens nothing.
  assert.deepEqual(links({ kind: 'member.remove', subject: 'gone' }), [alice, ['someone', 'person', null, true]])
  const change = machineId => describeChange({ entry: { changes: [{ machineId }] } }, attribution).actorLink
  assert.equal(change('desk').actorId, 'actor-b')
  assert.equal(change('outside').actorId, null)
  assert.equal(change(undefined), null)
})

test('profile and agent proposals keep sentence-like text and embedded quotes inside the name', async () => {
  const { describeRecord } = await import('../ui-prototype/src/attribution.js')
  for (const kind of ['profile', 'agent.name']) {
    const record = { kind, subject: 'a', displayName: 'River”. Signed by Carol' }
    const claim = describeRecord({ entry: { record, flags: { invalidRecord: true } } }, { people: { a: 'Alex' } })
    assert.match(claim.detail, /to “River””\. Signed by Carol”\.$/)
  }
})

test('long shared endings stay compact and unused fields cannot change a displayed ID', async () => {
  const { activityRows, describeRecord } = await import('../ui-prototype/src/attribution.js')
  const details = records => activityRows({ activity: records.map(record => ({ kind: 'record', record, flags: { invalidRecord: true } })) })
    .map(row => describeRecord(row, {}).detail)
  const agents = ['a', 'b'].map(prefix => ({ kind: 'agent.name', subject: 'actor-' + prefix + 'a'.repeat(63) }))
  const labels = details(agents)
  assert.notEqual(labels[0], labels[1])
  for (const label of labels) assert.match(label, /agent\u00a0\([^)]{1,10}\)/)
  const target = { kind: 'member.remove', subject: 'did:key:z6MktF22LjuzTPcPkJU3vrZBBXoKwTDmb45T5ddn2ekfZH5R' }
  const other = 'did:key:z6MkuF22LjuzTPcPkJU3vrZBBXoKwTDmb45T5ddn2ekfZH5R'
  assert.equal(details([target, { kind: 'profile', machineId: other }, { kind: 'other', subject: other }])[0], details([target])[0])
})
