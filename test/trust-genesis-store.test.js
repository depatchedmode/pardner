import test from 'node:test'
import { assertNoText } from '../support/plain-value-assertions.js'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { fork } from 'node:child_process'
import { once } from 'node:events'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { getHeads } from '@automerge/automerge'
import { generateAutomergeUrl } from '@automerge/automerge-repo'
import AutomergeSyncServer from '../automerge-sync-server.js'
import { generateMachineKey, machineKeyPem } from '../lib/machine-key.js'
import { buildRecord, genesisProjectId, verifyRecord } from '../lib/membership.js'
import { RECORD_STORE_FILE, RecordStore } from '../lib/record-store.js'
import { acquireStorageLease } from '../lib/storage-lease.js'
import { WorkspaceRuntime } from '../lib/workspace-runtime.js'
import { plain } from '../lib/workspace-schema.js'
import { operatorClient as client, snapshot } from '../support/client-directory.js'
import { testGenesis } from '../support/genesis.js'
import { admitMembers, hubRuntime, projectFor, replicaRuntime } from '../support/machines.js'
import { trustProject } from '../support/trust-records.js'
import { actorId } from '../lib/client-identity.js'

const actors = [{ id: 'alice', handle: 'alice', kind: 'human' }]

async function eventually(check, message = 'Condition was not met within ten seconds') {
  const end = Date.now() + 10000
  for (;;) {
    const value = await check()
    if (value) return value
    if (Date.now() > end) assert.fail(message)
    await delay(25)
  }
}


test('project creation signs a genesis that verifies from the project ID alone and keeps its membership across restart', { timeout: 60000 }, async () => {
  const directory = await mkdtemp(join(tmpdir(), 'pardner-genesis-'))
  let local
  try {
    local = await client(directory)
    const first = await local.call('/session')
    await local.call('/identity', { name: 'Ada', email: 'ada@example.test', operationId: 'identity' })
    const { project } = await local.call('/projects', { name: 'Trust', operationId: 'create' })
    assert.match(project.id, /^[a-f0-9]{64}$/)
    assert.equal((await local.call('/projects', { name: 'Trust', operationId: 'create' })).project.id, project.id)
    const other = (await local.call('/projects', { name: 'Trust', operationId: 'create-again' })).project
    assert.notEqual(other.id, project.id, 'one person on one machine still gets a distinct project per creation')

    const { identity } = await local.call('/session')
    const { membership } = await local.call(`/projects/${project.id}`)
    assert.equal(membership.projectId, project.id)
    assert.deepEqual(membership.people.map(person => [person.id, person.role, person.displayName]), [[identity.id, 'owner', 'Ada']])
    assert.deepEqual(membership.machines.map(machine => [machine.id, machine.personId]), [[first.device.machineId, identity.id]])
    // The genesis, and the setup agent's label signed by the same machine.
    assert.equal(membership.storedRecords, 2)
    assert.deepEqual(membership.agentNames.map(agent => [agent.machineId, agent.harness]), [[first.device.machineId, 'openai-codex']])
    assert.deepEqual(membership.notStored, [])

    const key = local.service.project(project.id).key
    await local.service.stop()
    local = null

    const store = new RecordStore(join(directory, 'projects', key, RECORD_STORE_FILE), project.id)
    const genesis = store.genesis()
    store.close()
    assert.equal(genesisProjectId(genesis), project.id)
    assert.deepEqual(verifyRecord(genesis, project.id), { valid: true })
    assert.equal(genesis.signer, first.device.machineId)
    assert.equal(genesis.subject, identity.id)

    local = await client(directory)
    assert.deepEqual((await local.call(`/projects/${project.id}`)).membership.machines.map(machine => machine.id), [first.device.machineId])
  } finally {
    await local?.service.stop()
    await rm(directory, { recursive: true, force: true })
  }
})

test('a storage directory from an earlier schema is refused and left byte-identical', { timeout: 30000 }, async () => {
  // Schema 7 is the last before person IDs were derived from keys and certifications carried their machine's consent;
  // schema 8 the last before every change was signed; schema 9 the last whose signature cache held no equivocation reports;
  // schema 10 the last whose signature cache kept no proof with them.
  for (const schemaVersion of [6, 7, 8, 9, 10, 11]) {
    const storage = await mkdtemp(join(tmpdir(), 'pardner-prior-storage-'))
    try {
      ;(await acquireStorageLease(storage)).close()
      await writeFile(join(storage, 'workspace.json'), JSON.stringify({ schemaVersion, role: 'hub', replicaId: 'replica-old', workspaceId: 'a'.repeat(64), url: generateAutomergeUrl(), state: 'ready' }))
      await mkdir(join(storage, 'repo'))
      await writeFile(join(storage, 'repo', 'chunk'), 'prior document bytes')
      await writeFile(join(storage, RECORD_STORE_FILE), 'prior membership records')
      if (schemaVersion >= 9) {
        // A signature cache left by a killed process, write-ahead log included.
        await writeFile(join(storage, 'signatures.sqlite'), 'prior signature cache')
        await writeFile(join(storage, 'signatures.sqlite-wal'), 'prior signature log')
      }
      const before = await snapshot(storage)
      const runtime = new WorkspaceRuntime({ directory: storage, machineKey: generateMachineKey() })
      await assert.rejects(runtime.init(), { code: 'INCOMPATIBLE_SCHEMA', message: /left unchanged.*fresh data directory/s }, `schema ${schemaVersion}`)
      assert.deepEqual(await snapshot(storage), before)
    } finally {
      await rm(storage, { recursive: true, force: true })
    }
  }
})

test('the record store keeps valid records, refuses tampered and foreign ones, and writes back records removed from the document', { timeout: 30000 }, async () => {
  const directory = await mkdtemp(join(tmpdir(), 'pardner-records-'))
  const owner = generateMachineKey(), member = generateMachineKey()
  const genesis = testGenesis(owner), projectId = genesis.projectId
  const trust = trustProject({ owner, genesis }), memberId = trust.person(member)
  const add = trust.admit(owner, member)
  const forged = { ...buildRecord(owner, { projectId, kind: 'agent.name', subject: 'agent-1', machineId: owner.machineId, displayName: 'Codex', harness: 'openai-codex' }), displayName: 'Forged' }
  const elsewhere = testGenesis(generateMachineKey())
  const foreign = buildRecord(owner, { projectId: elsewhere.projectId, kind: 'profile', subject: owner.machineId, displayName: 'Elsewhere', email: '' })
  const stranger = generateMachineKey()
  const unsigned = buildRecord(stranger, { projectId, kind: 'profile', subject: stranger.machineId, displayName: 'Stranger', email: '' })
  const records = () => plain(runtime.docHandle.doc().membership ?? {})
  const reasons = () => Object.fromEntries(runtime.membership().notStored.map(entry => [entry.recordId, entry.reason]))
  let runtime = new WorkspaceRuntime({ directory, machineKey: owner, genesis, actors })
  try {
    await runtime.init()
    assert.equal(runtime.manifest.workspaceId, projectId)
    runtime.docHandle.change(doc => { for (const record of [add, forged, elsewhere, foreign, unsigned]) doc.membership[record.recordId] = record })
    await eventually(() => runtime.membership().people.some(person => person.id === memberId))
    assert.deepEqual(runtime.membership().machines.map(machine => machine.id).sort(), [owner.machineId, member.machineId].sort())
    assert.deepEqual(reasons(), { [forged.recordId]: 'Invalid signature', [elsewhere.recordId]: 'Wrong project',
      [foreign.recordId]: 'Wrong project', [unsigned.recordId]: 'Signer is not a machine certified in this project' })
    for (const record of [forged, elsewhere, foreign, unsigned]) assert.equal(runtime.records.get(record.recordId), undefined)
    assert.equal(runtime.membership().storedRecords, 2)

    // A member deletes a stored record, then the whole map: both return from the store.
    runtime.docHandle.change(doc => { delete doc.membership[add.recordId] })
    await eventually(() => records()[add.recordId])
    assert.deepEqual(records()[add.recordId], add)
    runtime.docHandle.change(doc => { delete doc.membership })
    await eventually(() => records()[genesis.recordId] && records()[add.recordId])
    assert.equal(runtime.membership().people.some(person => person.id === memberId), true)
    // A written-back record reads back exactly, so the harvest settles instead of rewriting it.
    await delay(50)
    const heads = getHeads(runtime.docHandle.doc())
    await delay(150)
    assert.deepEqual(getHeads(runtime.docHandle.doc()), heads)

    // A removal that disappears from the document still holds, and is written back.
    const removal = trust.remove(owner, memberId)
    runtime.docHandle.change(doc => { doc.membership[removal.recordId] = removal })
    await eventually(() => runtime.membership().removedPeople.includes(memberId))
    runtime.docHandle.change(doc => { delete doc.membership[removal.recordId] })
    await eventually(() => records()[removal.recordId])
    assert.deepEqual(runtime.membership().removedPeople, [memberId])
    // Arrival-time policy: a removed machine's new records are refused, even if correctly signed.
    const late = trust.admit(member, generateMachineKey())
    runtime.docHandle.change(doc => { doc.membership[late.recordId] = late })
    await eventually(() => reasons()[late.recordId])
    assert.equal(reasons()[late.recordId], 'Signer was removed before this record arrived')

    await runtime.close()
    runtime = new WorkspaceRuntime({ directory, machineKey: owner, actors })
    await runtime.init()
    assert.deepEqual(runtime.membership().removedPeople, [memberId])
    assert.equal(runtime.membership().storedRecords, 3)
    assert.equal(reasons()[late.recordId], 'Signer was removed before this record arrived', 'refused records still in the document are reported again after a restart')
    assert.equal(reasons()[forged.recordId], undefined, 'the forged record left the document with the deleted map')
  } finally {
    await runtime.close()
    await rm(directory, { recursive: true, force: true })
  }
})

test('a record saved to the store survives a process kill before it is used, and is written back on restart', { timeout: 30000 }, async () => {
  const directory = await mkdtemp(join(tmpdir(), 'pardner-record-kill-'))
  const owner = generateMachineKey()
  const genesis = testGenesis(owner), trust = trustProject({ owner, genesis }), member = generateMachineKey()
  const record = trust.admit(owner, member)
  let runtime
  try {
    const child = fork(new URL('../support/record-store-process.js', import.meta.url), [JSON.stringify({ directory, key: machineKeyPem(owner), genesis, record })],
      { execArgv: ['--disable-warning=ExperimentalWarning'], stdio: ['ignore', 'ignore', 'inherit', 'ipc'] })
    const [code, signal] = await once(child, 'exit')
    assert.equal(signal, 'SIGKILL', `the child exited with ${code} before the kill point`)

    const store = new RecordStore(join(directory, RECORD_STORE_FILE), genesis.projectId)
    assert.deepEqual(store.get(record.recordId), record)
    store.close()

    runtime = new WorkspaceRuntime({ directory, machineKey: owner, actors })
    await runtime.init()
    assert.deepEqual(plain(runtime.docHandle.doc().membership[record.recordId]), record)
    assert.equal(runtime.membership().people.some(person => person.id === trust.person(member)), true)
    assertNoText(runtime.docHandle.doc())
  } finally {
    await runtime?.close()
    await rm(directory, { recursive: true, force: true })
  }
})

test('an enrolled replica stores the genesis it synced and reopens offline with its membership', { timeout: 30000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'pardner-replica-records-'))
  const token = 'records-test-token'
  const project = projectFor(join(root, 'hub'), { members: 1 })
  const service = (directory, settings) => new AutomergeSyncServer({ apiToken: token, httpPort: 0, wsPort: 0, logger: {},
    store: settings ? replicaRuntime(directory, project, 0, { ...settings, actors, retryMs: 100 }) : hubRuntime(directory, { actors, retryMs: 100 }) })
  let hub = service(join(root, 'hub')), replica
  try {
    await hub.start()
    await admitMembers(hub.store, project)
    const settings = { hubUrl: `http://127.0.0.1:${hub.httpPort}`, hubWsUrl: `ws://127.0.0.1:${hub.wsPort}/automerge` }
    replica = service(join(root, 'replica'), settings)
    await replica.start()
    // The replica holds the owner's machine and its own, certified by the genesis and the owner's admission.
    const owner = hub.store.membership().machines
    assert.deepEqual(owner.map(machine => machine.id).sort(), [project.owner.machineId, project.keys[0].machineId].sort())
    assert.deepEqual(replica.store.membership().machines, owner)
    assert.equal(replica.store.manifest.workspaceId, hub.store.manifest.workspaceId)
    await replica.stop()
    await hub.stop()
    hub = null

    const started = Date.now()
    replica = service(join(root, 'replica'), settings)
    await replica.start()
    assert.ok(Date.now() - started < 6000, 'the cached replica must open offline within six seconds')
    assert.deepEqual(replica.store.membership().machines, owner)
    const saved = await (await fetch(`http://127.0.0.1:${replica.httpPort}/automerge/operations`, { method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ operationId: randomUUID(), actorId: 'alice', type: 'task.create', payload: { title: 'Offline' } }) })).json()
    assert.equal(saved.savedLocally, true)
  } finally {
    await replica?.stop()
    await hub?.stop()
    await rm(root, { recursive: true, force: true })
  }
})

test('records entering through the hub gate are stored as plain values, for every record kind', { timeout: 30000 }, async () => {
  const directory = await mkdtemp(join(tmpdir(), 'pardner-gate-plain-'))
  const owner = generateMachineKey(), genesis = testGenesis(owner)
  const runtime = new WorkspaceRuntime({ directory, role: 'hub', machineKey: owner, actors, genesis })
  try {
    await runtime.init()
    const projectId = genesis.projectId, bob = generateMachineKey(), spare = generateMachineKey(), carol = generateMachineKey()
    const trust = trustProject({ owner, genesis }), bobId = trust.person(bob)
    const records = [
      trust.admit(owner, bob),
      trust.admit(owner, carol),
      trust.role(owner, bobId, 'admin'),
      trust.pair(owner, spare, bobId),
      buildRecord(bob, { projectId, kind: 'agent.name', subject: actorId(bobId, 'openai-codex'), machineId: bob.machineId, displayName: 'Bob’s Codex', harness: 'openai-codex' }),
      buildRecord(bob, { projectId, kind: 'profile', subject: bobId, displayName: 'Bob Example', email: 'bob@example.test' }),
      trust.removeMachine(owner, spare),
      trust.remove(owner, trust.person(carol)),
    ]
    // One record per gate call, as the hub's routes send them.
    for (const record of records) await runtime.addRecords([record])
    const doc = runtime.docHandle.doc()
    for (const record of records) assert.deepEqual(plain(doc.membership[record.recordId]), record)
    assert.deepEqual(new Set(records.map(record => record.kind)), new Set(['member.add', 'member.role', 'machine.add', 'agent.name', 'profile', 'machine.remove', 'member.remove']))
    assertNoText(doc)
  } finally {
    await runtime.close()
    await rm(directory, { recursive: true, force: true })
  }
})
