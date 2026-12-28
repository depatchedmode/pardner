import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { once } from 'node:events'
import * as A from '@automerge/automerge'
import { NetworkAdapter } from '@automerge/automerge-repo'
import { DurableRepo } from '../lib/durable-repo.js'
import { NodeFSStorageAdapter } from '../lib/nodefs-storage-adapter.js'
import { bloomFilter, predictedBacklog } from '../lib/sync-guard.js'

// A whole-document save travels as one document chunk (chunk type 0 after the 4-byte magic and 4-byte checksum).
const documentChunks = message => A.decodeSyncMessage(message).changes.filter(change => change[8] === 0).length

class Link extends NetworkAdapter {
  constructor(log) { super(); this.log = log }
  isReady() { return true }
  whenReady() { return Promise.resolve() }
  connect(peerId, peerMetadata) {
    this.peerId = peerId
    this.peerMetadata = peerMetadata
    if (this.other?.peerId) { this.announce(); this.other.announce() }
  }
  announce() { this.emit('peer-candidate', { peerId: this.other.peerId, peerMetadata: this.other.peerMetadata }) }
  pair(other) { this.other = other }
  send(message) {
    if (!this.other || this.cut) return
    this.log.push({ from: this.peerId, type: message.type, data: message.data })
    setImmediate(() => { if (!this.cut) this.other.emit('message', message) })
  }
  disconnect() { this.cut = true; this.emit('peer-disconnected', { peerId: this.other?.peerId }) }
}

function grow(doc, count, key = 'n') {
  for (let i = 0; i < count; i++) doc = A.change(doc, d => { d[key] = (d[key] ?? 0) + 1 })
  return doc
}

async function settle(log, { quietSamples = 1 } = {}) {
  let quiet = 0
  while (quiet < quietSamples) {
    const seen = log.length
    await new Promise(resolve => setTimeout(resolve, 150))
    quiet = log.length === seen ? quiet + 1 : 0
  }
}

async function connect(t, leftDoc, rightDoc, budget) {
  const root = await mkdtemp(join(tmpdir(), 'pardner-guard-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const log = [], events = []
  const repos = []
  const open = (name, doc, documentId) => {
    const repo = new DurableRepo({ storage: new NodeFSStorageAdapter(join(root, name)), peerId: name, syncGuard: budget,
      shareConfig: { announce: async () => true, access: async () => true } })
    repos.push(repo)
    repo.on('catch-up-blocked', event => events.push({ side: name, kind: 'blocked', changes: event.changes }))
    repo.on('catch-up-cleared', () => events.push({ side: name, kind: 'cleared' }))
    let handle
    if (doc) {
      handle = documentId ? repo.import(A.save(doc), { docId: documentId }) : repo.import(A.save(doc))
      handle.doneLoading?.()
    }
    return { repo, handle }
  }
  const left = open('left', leftDoc)
  const right = open('right', rightDoc, left.handle.documentId)
  if (!right.handle) right.handle = null
  t.after(async () => { for (const repo of repos) await repo.shutdown() })
  const a = new Link(log), b = new Link(log)
  a.pair(b); b.pair(a)
  const peers = Promise.all([once(left.repo.networkSubsystem, 'peer'), once(right.repo.networkSubsystem, 'peer')])
  left.repo.networkSubsystem.addNetworkAdapter(a)
  right.repo.networkSubsystem.addNetworkAdapter(b)
  await peers
  return { left, right, log, events, documentId: left.handle.documentId }
}

test('the guard reads Automerge Bloom filters with no false negatives', () => {
  let a = grow(A.from({ n: 0 }), 40)
  const b = grow(A.clone(a, { actor: 'bb'.repeat(16) }), 3, 'x')
  let state = A.initSyncState(), message
  ;[state, message] = A.generateSyncMessage(a, state)
  const [have] = A.decodeSyncMessage(message).have
  const contains = bloomFilter(have.bloom)
  for (const hash of A.getChangesMetaSince(a, []).map(meta => meta.hash)) assert.equal(contains(hash), true)
  const missing = A.getChangesMetaSince(b, A.getHeads(a)).map(meta => meta.hash)
  assert.ok(missing.filter(hash => !contains(hash)).length >= 2, 'distinct changes are mostly absent')
})

test('the predicted backlog is exactly what Automerge sends once full saves are disabled', () => {
  const base = grow(A.from({ n: 0 }), 30)
  const cases = {
    'empty peer': [grow(base, 0), A.init()],
    'peer behind': [grow(A.clone(base), 25, 'm'), A.clone(base)],
    'both edited': [grow(A.clone(base), 12, 'm'), grow(A.clone(base, { actor: 'cc'.repeat(16) }), 4, 'x')],
  }
  for (const [name, [ours, theirs]] of Object.entries(cases)) {
    let sender = A.initSyncState(), receiver = A.initSyncState(), message, doc = ours, peer = theirs
    for (let round = 0; round < 6; round++) {
      ;[receiver, message] = A.generateSyncMessage(peer, receiver)
      if (message) { [doc, sender] = A.receiveSyncMessage(doc, sender, message) }
      sender.theirCapabilities = (sender.theirCapabilities ?? []).filter(capability => capability !== 'message-v2')
      const predicted = predictedBacklog(A.getBackend(doc), sender)
      ;[sender, message] = A.generateSyncMessage(doc, sender)
      const sent = message ? A.decodeSyncMessage(message).changes : []
      assert.equal(sent.filter(change => change[8] === 0).length, 0, `${name}: no document chunk`)
      assert.equal(predicted.changes, sent.length, `${name} round ${round}: predicted ${predicted.changes}, sent ${sent.length}`)
      if (message) { [peer, receiver] = A.receiveSyncMessage(peer, receiver, message) }
    }
    assert.deepEqual(A.getHeads(peer).sort(), A.getHeads(doc).sort(), `${name} converges`)
  }
})

test('a peer advertising empty heads gets changes within budget, never a full save', async t => {
  const doc = grow(A.from({ n: 0 }), 60)
  const { left, right, log, events } = await connect(t, doc, null, { maxChanges: 1000, maxOps: 10000 })
  const found = await right.repo.find(left.handle.url, { signal: AbortSignal.timeout(5000) })
  await settle(log)
  assert.deepEqual(A.getHeads(found.doc()).sort(), A.getHeads(left.handle.doc()).sort())
  assert.ok(log.some(entry => entry.data && A.decodeSyncMessage(entry.data).changes.length === 61), 'every change was sent one by one')
  assert.equal(log.filter(entry => entry.data && documentChunks(entry.data)).length, 0, 'no message carried a document chunk')
  assert.deepEqual(events, [])
})

/** A peer played directly with Automerge's sync functions: it starts empty, as a machine missing its copy would. */
class ScriptedPeer extends NetworkAdapter {
  constructor(documentId) { super(); Object.assign(this, { documentId, doc: A.init(), state: A.initSyncState(), received: [] }) }
  isReady() { return true }
  whenReady() { return Promise.resolve() }
  connect(peerId) {
    this.repoPeer = peerId
    this.emit('peer-candidate', { peerId: 'scripted', peerMetadata: {} })
    this.reply('request')
  }
  reply(type = 'sync') {
    const [state, message] = A.generateSyncMessage(this.doc, this.state)
    this.state = state
    if (message) setImmediate(() => this.emit('message', { type, senderId: 'scripted', targetId: this.repoPeer, documentId: this.documentId, data: message }))
  }
  send(message) {
    if (message.type !== 'sync' && message.type !== 'request') return
    this.received.push(message.data)
    ;[this.doc, this.state] = A.receiveSyncMessage(this.doc, this.state, message.data)
    this.reply()
  }
  disconnect() {}
}

test('a peer advertising empty heads over budget is refused before serialization', async t => {
  const root = await mkdtemp(join(tmpdir(), 'pardner-guard-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const repo = new DurableRepo({ storage: new NodeFSStorageAdapter(root), peerId: 'hub', syncGuard: { maxChanges: 20, maxOps: 1000 },
    shareConfig: { announce: async () => true, access: async () => true } })
  t.after(() => repo.shutdown())
  const events = []
  repo.on('catch-up-blocked', event => events.push(event))
  const handle = repo.import(A.save(grow(A.from({ n: 0 }), 60)))
  const peer = new ScriptedPeer(handle.documentId)
  // An empty log can look quiet while the repo is still loading its storage ID.
  const blocked = once(repo, 'catch-up-blocked', { signal: AbortSignal.timeout(5000) })
  repo.networkSubsystem.addNetworkAdapter(peer)
  await blocked
  // The first message may already be logged. Keep watching for a delayed duplicate.
  await settle(peer.received, { quietSamples: 2 })
  assert.deepEqual(events.map(event => event.changes), [61])
  assert.ok(peer.received.length >= 1 && peer.received.length < 6, `the exchange stops (${peer.received.length} messages)`)
  assert.equal(peer.received.filter(message => A.decodeSyncMessage(message).changes.length).length, 0, 'no change was sent')
  assert.deepEqual(A.getHeads(peer.doc), [])
})

for (const direction of ['left to right', 'right to left']) {
  test(`over budget, ${direction}: the sender blocks before serialization, keeps edits and stays quiet`, async t => {
    const base = grow(A.from({ n: 0 }), 10)
    const ahead = grow(A.clone(base), 50, 'm')
    const [leftDoc, rightDoc] = direction === 'left to right' ? [ahead, A.clone(base, { actor: 'dd'.repeat(16) })]
      : [A.clone(base), grow(A.clone(base, { actor: 'ee'.repeat(16) }), 50, 'm')]
    const { left, right, log, events, documentId } = await connect(t, leftDoc, rightDoc, { maxChanges: 20, maxOps: 1000 })
    await settle(log)
    const sender = direction === 'left to right' ? 'left' : 'right'
    assert.deepEqual(events.map(event => [event.side, event.kind]), [[sender, 'blocked']])
    assert.ok(events[0].changes > 20, `counted ${events[0].changes}`)
    assert.equal(log.filter(entry => entry.data && A.decodeSyncMessage(entry.data).changes.length).length, 0, 'no change was sent')
    assert.ok(log.length < 12, `the exchange stops (${log.length} messages)`)
    const behind = direction === 'left to right' ? right.repo.handles[documentId].doc() : left.handle.doc()
    assert.deepEqual(A.getHeads(behind), A.getHeads(base))
  })
}

test('both sides edited and the backlog is small: the first round negotiates, then both converge', async t => {
  const base = grow(A.from({ n: 0 }), 60)
  const leftDoc = grow(A.clone(base), 3, 'l')
  const rightDoc = grow(A.clone(base, { actor: 'ff'.repeat(16) }), 2, 'r')
  const { left, right, log, documentId } = await connect(t, leftDoc, rightDoc, { maxChanges: 20, maxOps: 1000 })
  await settle(log)
  const heads = A.getHeads(left.handle.doc()).sort()
  assert.equal(heads.length, 2)
  assert.deepEqual(A.getHeads(right.repo.handles[documentId].doc()).sort(), heads)
  assert.equal(log.filter(entry => entry.data && documentChunks(entry.data)).length, 0)
})

test('a v2 peer more than a third behind gets the missing changes, not a document save', async t => {
  const base = grow(A.from({ n: 0 }), 10)
  const ahead = grow(A.clone(base), 50, 'm')
  // Without the guard, 50 of 61 changes exceeds a third and Automerge would send one document chunk.
  const { left, right, log, events, documentId } = await connect(t, ahead, A.clone(base, { actor: 'ab'.repeat(16) }), { maxChanges: 1000, maxOps: 10000 })
  await settle(log)
  assert.deepEqual(A.getHeads(right.repo.handles[documentId].doc()), A.getHeads(left.handle.doc()))
  assert.equal(log.filter(entry => entry.data && documentChunks(entry.data)).length, 0)
  assert.ok(log.some(entry => entry.data && A.decodeSyncMessage(entry.data).changes.length >= 45))
  assert.deepEqual(events, [])
})
