// What one received batch of changes does to this process's memory. node received-batch-process.js CHANGES [waiting|apart|board]
// Two Repos open the same stored document, made of large values; one makes CHANGES changes offline, then they connect.
// With `waiting`, the first of the changes arrives last, after all that depend on it. With `apart`, the changes add records,
// and as many of a third machine, made in the same time, arrive before them. With `board`, the document is built as a board is:
// several maps, each with a record of its own for nearly every change.
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import * as A from '@automerge/automerge'
import { NetworkAdapter } from '@automerge/automerge-repo'
import { DurableRepo } from '../lib/durable-repo.js'
import { NodeFSStorageAdapter } from '../lib/nodefs-storage-adapter.js'
import { changeSigned, signedAs } from '../lib/signed-board.js'
import { encodeMessage } from '../lib/signed-sync.js'
import { changeLoose, lastSigned } from './change-encoder.js'
import { machineKey } from './test-key.js'

class Link extends NetworkAdapter {
  isReady() { return true }
  whenReady() { return Promise.resolve() }
  connect(peerId, peerMetadata) {
    Object.assign(this, { peerId, peerMetadata })
    if (this.other.peerId) { this.meet(); this.other.meet() }
  }
  meet() { this.emit('peer-candidate', { peerId: this.other.peerId, peerMetadata: this.other.peerMetadata }) }
  send(message) { setImmediate(() => this.other.emit('message', message)) }
  disconnect() {}
}

const count = Number(process.argv[2]), mode = process.argv[3], holdFirst = mode === 'waiting'
const root = await mkdtemp(join(tmpdir(), 'pardner-batch-'))
const open = peerId => new DurableRepo({ key: machineKey, peerId, storage: new NodeFSStorageAdapter(join(root, peerId)), compactionIdleMs: 600_000,
  shareConfig: { announce: async () => true, access: async () => true } })
try {
  const comment = doc => {
    const id = randomUUID(), text = () => new A.ImmutableString(randomUUID().repeat(6))
    doc.comments[id] = { id: new A.ImmutableString(id), author: text() }
    doc.bodies[id] = { value: text(), at: text() }
    doc.operations[randomUUID()] = { actor: text(), payload: { id: new A.ImmutableString(id), text: text() } }
    doc.requests[randomUUID()] = new A.ImmutableString(id)
  }
  const change = (doc, fn) => changeSigned(doc, machineKey, fn), signed = signedAs(machineKey.publicKey)
  const saved = A.save(change(A.init(signed), doc => {
    if (mode !== 'board') return Object.assign(doc, { records: {}, requests: Object.fromEntries(Array.from({ length: 10_000 }, () => [randomUUID(), new A.ImmutableString(randomUUID().repeat(28))])) })
    Object.assign(doc, { comments: {}, bodies: {}, operations: {}, requests: {} })
    for (let index = 0; index < 8000; index++) comment(doc)
  }))
  let documentId
  for (const peerId of ['sender', 'receiver']) {
    const repo = open(peerId)
    const handle = repo.import(saved, documentId ? { docId: documentId } : undefined)
    documentId = handle.documentId
    await repo.flush([documentId])
    await repo.shutdown()
  }
  const sender = open('sender'), receiver = open('receiver')
  const theirs = await sender.find(documentId), handle = await receiver.find(documentId)
  const startHeads = A.getHeads(handle.doc())
  const edit = mode === 'board' ? comment
    : mode === 'apart' ? doc => { doc.records[randomUUID()] = { text: new A.ImmutableString(randomUUID().repeat(250)) } }
    : doc => { doc.requests[randomUUID()] = new A.ImmutableString('a request') }
  const made = []
  let apart = A.load(saved, signed)
  for (let index = 0; index < count; index++) {
    if (!holdFirst) { theirs.change(edit); continue }
    apart = changeLoose(apart, machineKey, edit)
    made.push(lastSigned(apart, machineKey))
  }
  const heads = () => A.getHeads(holdFirst ? apart : theirs.doc())
  const events = []
  for (const event of ['heads-changed', 'change']) handle.on(event, () => events.push(event))
  const memory = () => process.memoryUsage().external / 1024 / 1024
  const deliver = (heads, changes) => receiver.synchronizer.receiveMessage({ type: 'sync', senderId: 'other', targetId: 'receiver', documentId, data: encodeMessage({ heads }, changes) })
  if (mode === 'apart' || holdFirst) receiver.synchronizer.addPeer('other')
  const before = memory()
  if (mode === 'apart') {
    let third = A.load(saved, signed)
    for (let index = 0; index < count; index++) third = change(third, edit)
    await deliver(A.getHeads(third), A.saveSince(third, startHeads))
    events.length = 0
  }
  if (holdFirst) {
    const [first, ...rest] = made
    for (const changes of [Buffer.concat(rest), first]) await deliver(heads(), changes)
  } else {
    const left = new Link(), right = new Link()
    left.other = right; right.other = left
    sender.networkSubsystem.addNetworkAdapter(left)
    receiver.networkSubsystem.addNetworkAdapter(right)
  }
  const end = Date.now() + 60_000
  while (String(A.getHeads(handle.doc())) !== String(heads()) && Date.now() < end) await new Promise(resolve => setTimeout(resolve, 20))
  const grewMb = Math.round(memory() - before)
  await receiver.flush([documentId])
  const changes = A.getChangesMetaSince(handle.doc(), startHeads).length
  await Promise.all([sender.shutdown(), receiver.shutdown()])
  const again = open('receiver'), reopened = await again.find(documentId)
  console.log(JSON.stringify({ grewMb, changes, events, saved: String(A.getHeads(reopened.doc())) === String(heads()) }))
  await again.shutdown()
} finally {
  await rm(root, { recursive: true, force: true })
}
process.exit(0)
