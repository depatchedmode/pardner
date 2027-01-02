import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import * as A from '@automerge/automerge'
import { NetworkAdapter } from '@automerge/automerge-repo'
import { DurableRepo } from '../lib/durable-repo.js'
import { generateMachineKey } from '../lib/machine-key.js'
import { NodeFSStorageAdapter } from '../lib/nodefs-storage-adapter.js'
import { changeSigned, signDrafts, signedAs } from '../lib/signed-board.js'
import { encodeMessage } from '../lib/signed-sync.js'
import { createWorkspaceData } from '../lib/workspace-schema.js'
import { ACTORS, BOB, run } from './activity-fixture.js'
import { ChangeEncoder } from './change-encoder.js'
import { testProject } from './machines.js'
import { machineKey } from './test-key.js'

// Test-only (#229): one attempt to receive a member's change that writes the key `__proto__` into a board map, run
// in its own process because a panic inside Automerge's WebAssembly module can leave the module unusable for every
// later call in that process. Prints one JSON line saying what happened.
//
//   apply <where> <value>                 the change is loaded into an existing board
//   replica <directory>                   a DurableRepo replica receives the change, then the member's next change
//                                         built on it, over sync; then a fresh process reopens what it stored
//   reopen <directory> <url> <hash>...    (used by replica) open the stored board and look for those changes

const VALUES = { null: null, string: 'a plain value', number: 1, map: {} }
const describe = error => `${error?.name}: ${error?.message}`
const shareConfig = { announce: async () => true, access: async () => true }
const MEMBER = `${BOB}${'02'.repeat(8)}`, memberKey = generateMachineKey()

const signedBoard = () => changeSigned(A.init(signedAs(machineKey.publicKey)), machineKey,
  doc => Object.assign(doc, createWorkspaceData({ actors: ACTORS, genesis: testProject({ members: 1 }).genesis })))

/**
 * A board with one task; a member's change on top of it writing `__proto__` = `value` into the map at `where`; and
 * the member's next change, built on that one, adding the operation `op-after`.
 */
function proposal(where, value) {
  const { doc, event } = run(signedBoard(), { type: 'task.create', payload: { title: 'Prototype key' } }), base = signDrafts(doc, machineKey)
  const enc = new ChangeEncoder(base, MEMBER, { key: memberKey })
  const operations = enc.root('operations')
  const newEvent = () => enc.value({ obj: operations, key: 'op-proto' }, { ...event, operationId: 'op-proto' })
  const targets = {
    event: () => [newEvent(), ['operations', 'op-proto']],
    existing: () => [A.getObjectId(base.operations[event.operationId]), ['operations', event.operationId]],
    nested: () => [enc.value({ obj: newEvent(), key: 'detail' }, {}), ['operations', 'op-proto', 'detail']],
    operations: () => [operations, ['operations']],
  }
  const [obj, path] = targets[where]()
  enc.value({ obj, key: '__proto__' }, value)
  const first = enc.encode()
  const later = new ChangeEncoder(base, MEMBER, { deps: [first.hash], key: memberKey })
  Object.assign(later, { seq: enc.seq + 1, startOp: enc.startOp + enc.ops.length })
  later.value({ obj: operations, key: 'op-after' }, { ...event, operationId: 'op-after' })
  const next = later.encode()
  // A hash that starts with a zero byte closes a bundle, and Automerge refuses that change without the bundle.
  if ([first, next].some(({ hash }) => hash.startsWith('00'))) return proposal(where, value)
  return { base, path, first, next }
}

/** How the map at `path` in the document's JavaScript view shows the key, and what its prototype is. */
function readBack(doc, path) {
  try {
    const holder = path.reduce((object, key) => object[key], doc)
    const own = Object.getOwnPropertyDescriptor(holder, '__proto__')
    const prototype = Object.getPrototypeOf(holder)
    return { own: Boolean(own), value: own?.value, prototype: prototype === Object.prototype ? 'Object.prototype' : prototype === null ? 'null' : 'other' }
  } catch (error) { return describe(error) }
}

/** Whether Automerge still works in this process: on an unrelated document, and on the board without the change. */
function afterwards(base) {
  const result = {}
  try { result.otherDocument = changeSigned(A.init(signedAs(machineKey.publicKey)), machineKey, draft => { draft.n = 2 }).n === 2 } catch (error) { result.otherDocument = describe(error) }
  try { result.board = A.getHeads(changeSigned(A.clone(base), machineKey, draft => { draft.note = 'later' })).length === 1 } catch (error) { result.board = describe(error) }
  return result
}

/** Whether Automerge's change store behind `doc` holds `hash`, and whether its JavaScript view shows `operation`. */
function holds(doc, hash, operation) {
  let stored
  try { stored = Boolean(A.getBackend(doc).getChangeByHash(hash)) } catch (error) { stored = describe(error) }
  return { stored, shown: Boolean(doc.operations?.[operation]) }
}

/** A member that sends the replica sync messages, each carrying one change. */
class Member extends NetworkAdapter {
  constructor(documentId) {
    super()
    this.documentId = documentId
    this.connected = new Promise(resolve => { this.ready = resolve })
  }
  isReady() { return true }
  whenReady() { return Promise.resolve() }
  connect(peerId) {
    this.replica = peerId
    this.emit('peer-candidate', { peerId: 'member', peerMetadata: {} })
    this.ready()
  }
  deliver({ hash, bytes }) {
    this.emit('message', { type: 'sync', senderId: 'member', targetId: this.replica, documentId: this.documentId, data: encodeMessage({ heads: [hash] }, bytes) })
  }
  send() {}
  disconnect() {}
}

const until = async (check, ms = 5000) => {
  for (const end = Date.now() + ms; Date.now() < end && !check();) await new Promise(resolve => setTimeout(resolve, 25))
}

const [mode, ...args] = process.argv.slice(2)
const outcome = { mode }
const logged = []
console.log = (...parts) => logged.push(parts.map(part => part?.err ? describe(part.err) : String(part)).join(' '))
process.on('uncaughtException', error => { outcome.uncaught = describe(error) })

if (mode === 'apply') {
  const [where, value] = args
  const { base, path, first } = proposal(where, VALUES[value])
  Object.assign(outcome, { where, value })
  try {
    const doc = A.loadIncremental(A.clone(base), first.bytes)
    outcome.applied = A.getHeads(doc).includes(first.hash)
    outcome.read = readBack(doc, path)
  } catch (error) { outcome.error = describe(error) }
  outcome.afterwards = afterwards(base)
} else if (mode === 'replica') {
  const [directory] = args
  const { base, path, first, next } = proposal('event', null)
  const repo = new DurableRepo({ key: machineKey, storage: new NodeFSStorageAdapter(directory), peerId: 'replica', shareConfig })
  const refused = []
  repo.synchronizer.on('refused', ({ error }) => refused.push(describe(error)))
  const handle = repo.import(A.save(base))
  await repo.flush()
  const member = new Member(handle.documentId)
  repo.networkSubsystem.addNetworkAdapter(member)
  await member.connected
  member.deliver(first)
  await until(() => holds(handle.doc(), first.hash, 'op-proto').stored === true || refused.length || outcome.uncaught)
  outcome.first = { ...holds(handle.doc(), first.hash, 'op-proto'), read: readBack(handle.doc(), path) }
  try { handle.change(draft => { draft.note = 'later' }); outcome.localChange = handle.doc().note === 'later' } catch (error) { outcome.localChange = describe(error) }
  member.deliver(next)
  await until(() => holds(handle.doc(), next.hash, 'op-after').shown || refused.length > 1 || outcome.uncaught)
  outcome.next = { ...holds(handle.doc(), next.hash, 'op-after'), firstShown: Boolean(handle.doc().operations?.['op-proto']) }
  outcome.refused = refused
  outcome.afterwards = afterwards(base)
  try { await repo.flush(); outcome.flushed = true } catch (error) { outcome.flushed = describe(error) }
  try { await repo.shutdown() } catch (error) { outcome.shutdown = describe(error) }
  const reopen = spawnSync(process.execPath, [fileURLToPath(import.meta.url), 'reopen', directory, handle.url, first.hash, next.hash], { encoding: 'utf8', timeout: 20000 })
  try { outcome.reopened = JSON.parse(reopen.stdout.trim().split('\n').at(-1)) } catch { outcome.reopened = `exit ${reopen.status}: ${reopen.stderr.slice(-400)}` }
} else if (mode === 'reopen') {
  const [directory, url, firstHash, nextHash] = args
  const repo = new DurableRepo({ key: machineKey, storage: new NodeFSStorageAdapter(directory), peerId: 'reopened', shareConfig })
  try {
    const doc = (await repo.find(url, { signal: AbortSignal.timeout(5000) })).doc()
    Object.assign(outcome, { first: holds(doc, firstHash, 'op-proto'), next: holds(doc, nextHash, 'op-after'), read: readBack(doc, ['operations', 'op-proto']) })
  } catch (error) { outcome.error = describe(error) }
  outcome.afterwards = afterwards(signedBoard())
  try { await repo.shutdown() } catch (error) { outcome.shutdown = describe(error) }
}
outcome.logged = logged
process.stdout.write(`${JSON.stringify(outcome)}\n`)
process.exit(0)
