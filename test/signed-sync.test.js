import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash, randomBytes } from 'node:crypto'
import * as A from '@automerge/automerge'
import { NetworkAdapter } from '@automerge/automerge-repo'
import { generateMachineKey } from '../lib/machine-key.js'
import { authorOf, changeSigned } from '../lib/signed-board.js'
import { SignedRepo, decodeMessage, encodeMessage } from '../lib/signed-sync.js'
import { changeClosing, changeLoose, proofFrame } from '../support/change-encoder.js'
import { eventually } from '../support/signed-hub.js'

// How two machines bring a signed board level (lib/signed-sync.js), over an in-memory link that can be cut or lose
// messages. The sealed connection between real machines is covered by the signed-hub tests.

class Link extends NetworkAdapter {
  constructor() { super(); this.sent = []; this.lose = () => false }
  isReady() { return true }
  whenReady() { return Promise.resolve() }
  connect(peerId) { this.peerId = peerId }
  disconnect() {}
  send(message) {
    const { heads, have, changes } = decodeMessage(message.data), entry = { heads, have, bytes: changes.length }
    this.sent.push(entry)
    if (this.open && !this.lose(entry)) setImmediate(() => this.other.emit('message', message))
  }
}

/** Two machines' repos. `join(doc)` gives both the board `doc`, or the second one nothing, and connects them. */
function pair(t) {
  const repos = [generateMachineKey(), generateMachineKey()].map((key, index) => new SignedRepo({ key, peerId: `peer-${index}`, network: [] }))
  const links = [new Link(), new Link()]
  links.forEach((link, index) => { link.other = links[1 - index]; repos[index].networkSubsystem.addNetworkAdapter(link) })
  t.after(() => Promise.all(repos.map(repo => repo.shutdown())))
  const connect = () => links.forEach((link, index) => { link.open = true; link.emit('peer-candidate', { peerId: `peer-${1 - index}`, peerMetadata: {} }) })
  const cut = () => links.forEach((link, index) => { link.open = false; link.emit('peer-disconnected', { peerId: `peer-${1 - index}` }) })
  const first = repos[0].create({ notes: {} })
  const second = shared => shared ? repos[1].import(A.save(first.doc()), { docId: first.documentId }) : repos[1].adopt(repos[1].empty(), first.documentId)
  return { repos, links, connect, cut, first, second }
}

// Long values are bytes: Automerge keeps text letter by letter, and megabytes of it take seconds.
const write = (board, count, text = index => index) => { for (let index = 0; index < count; index++) board.change(doc => { doc.notes[`${text(index)}`.slice(0, 20) + index] = text(index) }) }
/** One change by changeLoose or changeClosing, which use up the document they get. */
const add = (board, { key }, make, fn) => board.update(doc => A.merge(doc, make(A.clone(doc), key, fn)))
const level = (...boards) => eventually(() => new Set(boards.map(board => A.getHeads(board.doc()).sort().join())).size === 1 && !A.getMissingDeps(boards[1].doc(), []).length, 'the two never held the same changes', 5000)
const sentBytes = link => link.sent.reduce((sum, { bytes }) => sum + bytes, 0)

test('a machine with nothing receives the whole board', async t => {
  const { first, second, connect } = pair(t), board = second(false)
  write(first, 60)
  connect()
  await level(first, board)
  assert.equal(Object.keys(board.doc().notes).length, 60)
})

test('two machines that both wrote while apart end with every change, and send only what the other lacks', async t => {
  const { first, second, connect, cut, links } = pair(t)
  write(first, 600, () => randomBytes(50).toString('hex'))
  const board = second(true), shared = A.getHeads(first.doc())
  // A machine opens its board before it connects.
  await board.whenReady()
  write(first, 3); write(board, 2, index => `b${index}`)
  const lacking = A.saveSince(first.doc(), shared).length
  connect()
  await level(first, board)
  assert.equal(A.getHeads(board.doc()).length, 2)
  assert.equal(sentBytes(links[0]), lacking)
  cut()
  write(first, 5, index => `later${index}`); write(board, 5, index => `too${index}`)
  connect()
  await level(first, board)
})

// Automerge's calls that list single changes leave out a change whose hash starts with a zero byte, and all before it.
test('a change whose hash starts with a zero byte reaches a connected machine, as does everything after it', async t => {
  const { repos, first, second, connect } = pair(t), board = second(true)
  connect()
  await level(first, board)
  for (let round = 0; round < 3; round++) {
    add(first, repos[0], changeClosing, draft => { draft.notes.attempt = randomBytes(8) })
    await level(first, board)
    write(first, 3, index => `round${round}-${index}`)
    await level(first, board)
  }
})

test('a lost message is asked for again when a later change arrives', async t => {
  const { first, second, connect, links } = pair(t), board = second(true)
  connect()
  await level(first, board)
  let lost = 0
  links[0].lose = ({ bytes }) => { if (bytes) lost++; return bytes > 0 }
  write(first, 1, () => 'lost')
  await eventually(() => lost, 'nothing was lost')
  links[0].lose = () => false
  write(first, 1, () => 'after')
  await level(first, board)
  assert.ok(board.doc().notes.lost0)
})

test('two machines end level whichever message between them is lost, once either writes again', async t => {
  const { repos, connect, cut, links } = pair(t), lost = []
  for (const from of [0, 1]) for (const nth of [0, 1, 2]) for (const writer of [0, 1]) {
    const first = repos[0].create({ notes: {} }), board = repos[1].import(A.save(first.doc()), { docId: first.documentId }), boards = [first, board]
    write(first, 1, () => 'a'); write(board, 1, () => 'b')
    let count = 0
    links[from].lose = () => count++ === nth
    connect()
    await new Promise(resolve => setTimeout(resolve, 150))
    write(boards[1 - writer], 1, () => 'c')
    await new Promise(resolve => setTimeout(resolve, 150))
    if (count > nth) lost.push([from, nth, writer])
    links[from].lose = () => false
    write(boards[writer], 1, () => 'd')
    await level(first, board)
    cut()
    repos.forEach(repo => repo.delete(first.documentId))
  }
  assert.ok(lost.length >= 10, `only ${lost.length} messages were lost`)
})

test('a machine that asks again and again without reading is sent the board once', async t => {
  const { repos, first, second, connect, links } = pair(t), board = second(false)
  write(first, 20, () => randomBytes(110_000))
  let unread = 0
  links[0].unsent = () => unread
  links[0].lose = ({ bytes }) => { unread += bytes; return true }
  connect()
  await eventually(() => unread > 2_000_000, 'the board was never sent')
  const once = unread
  for (let count = 0; count < 50; count++) links[1].send({ type: 'sync', senderId: 'peer-1', targetId: 'peer-0', documentId: first.documentId, data: encodeMessage({ heads: [], have: [] }) })
  await new Promise(resolve => setTimeout(resolve, 300))
  assert.equal(unread, once)
  // Once it has read all that, it gets what it asked for.
  unread = 0
  links[0].lose = () => false
  await level(first, board)
  assert.equal(repos[0].synchronizer.peers.length, 1)
})

test('a machine that sends many messages gets few answers, and none while it does not read', async t => {
  const { first, second, connect, links } = pair(t), board = second(true)
  write(first, 20)
  let unread = 0
  links[0].unsent = () => unread
  connect()
  await level(first, board)
  await new Promise(resolve => setTimeout(resolve, 150))
  const ask = () => { for (let count = 0; count < 50; count++) links[1].send({ type: 'sync', senderId: 'peer-1', targetId: 'peer-0', documentId: first.documentId, data: encodeMessage({ heads: ['aa'.repeat(32)] }) }) }
  links[0].sent.length = 0
  ask()
  await new Promise(resolve => setTimeout(resolve, 150))
  assert.deepEqual(links[0].sent.map(({ have }) => Boolean(have)), [true, true])
  links[0].sent.length = 0
  unread = 2_000_000
  ask()
  await new Promise(resolve => setTimeout(resolve, 150))
  assert.equal(links[0].sent.length, 0)
  unread = 0
  await new Promise(resolve => setTimeout(resolve, 150))
  assert.deepEqual(links[0].sent.map(({ have }) => Boolean(have)), [true])
})

test('a machine that writes while much is on its way to it is answered once it has read that, and asks for what was lost', async t => {
  const { first, second, connect, links } = pair(t), board = second(true)
  let unread = 0, answers = 0
  links[0].unsent = () => unread
  connect()
  await level(first, board)
  links[0].lose = ({ bytes }) => { unread += bytes; return bytes > 0 }
  write(first, 15, () => randomBytes(100_000))
  await eventually(() => unread > 1_400_000, 'nothing was lost')
  links[0].other.on('message', () => answers++)
  write(board, 1, () => 'written meanwhile')
  await eventually(() => first.doc().notes['written meanwhile0'], 'the change never arrived')
  await new Promise(resolve => setTimeout(resolve, 150))
  assert.equal(answers, 0)
  links[0].lose = () => false
  unread = 0
  await level(first, board)
  assert.ok(answers)
  assert.equal(Object.keys(board.doc().notes).length, 16)
})

test('a change that waited for the one a machine just sent reaches that machine too', async t => {
  const { repos, first, second, connect } = pair(t), board = second(true), third = generateMachineKey(), since = A.getHeads(first.doc())
  connect()
  await level(first, board)
  await new Promise(resolve => setTimeout(resolve, 100))
  const sent = changeSigned(A.clone(board.doc()), repos[1].key, doc => { doc.notes.sent = 1 })
  const waiting = changeSigned(A.load(A.saveSince(sent, []), { attested: true, author: authorOf(third.publicKey) }), third, doc => { doc.notes.waiting = 1 })
  first.update(doc => A.loadIncremental(doc, A.saveSince(waiting, A.getHeads(sent))))
  assert.deepEqual(A.getHeads(first.doc()), since, 'it waits')
  board.update(doc => A.merge(doc, sent))
  // `sent` arrives just before this machine sends a change of its own, so its answer carries that one and names both.
  await new Promise(resolve => setTimeout(resolve, 15))
  first.change(doc => { doc.notes.other = 1 })
  await level(first, board)
  assert.deepEqual(Object.keys(board.doc().notes).sort(), ['other', 'sent', 'waiting'])
})

test('while a change waits for one that never comes, a machine still sends what it wrote once and is sent none of it back', async t => {
  const { first, second, connect, cut, links } = pair(t), board = second(true), third = generateMachineKey()
  const theirs = changeSigned(A.load(A.saveSince(first.doc(), []), { attested: true, author: authorOf(third.publicKey) }), third, doc => { doc.notes.withheld = 1 }), withheld = A.getHeads(theirs)
  const waiting = changeSigned(theirs, third, doc => { doc.notes.waiting = 1 })
  first.update(doc => A.loadIncremental(doc, A.saveSince(waiting, withheld)))
  assert.deepEqual(A.getMissingDeps(first.doc(), []), withheld)
  await board.whenReady()
  write(board, 50, () => randomBytes(100_000))
  const backlog = A.saveSince(board.doc(), A.getHeads(first.doc())).length
  connect()
  await eventually(() => A.getHeads(first.doc()).join() === A.getHeads(board.doc()).join(), 'they never arrived')
  await new Promise(resolve => setTimeout(resolve, 200))
  assert.deepEqual([sentBytes(links[1]), sentBytes(links[0])], [backlog, 0])
  cut()
})

test('a lost batch is asked for, even when nothing in the next one builds on it', async t => {
  const { repos, first, second, connect, links } = pair(t), board = second(true), base = A.clone(first.doc())
  connect()
  await level(first, board)
  await new Promise(resolve => setTimeout(resolve, 100))
  let lost = 0
  links[0].lose = ({ bytes }) => bytes > 0 && !lost++
  for (const name of ['one', 'two']) {
    const side = changeLoose(A.clone(base), repos[0].key, doc => { doc.notes[name] = randomBytes(1_100_000) })
    first.update(doc => A.merge(doc, side))
  }
  await level(first, board)
  assert.ok(lost >= 2, `${lost} batches`)
  assert.deepEqual(Object.keys(board.doc().notes).sort(), ['one', 'two'])
})

test('a message costs the time its size calls for, whatever its sender said before', async t => {
  const { repos, first, second, connect, links } = pair(t), board = second(true)
  let unread = 2_000_000
  links[0].unsent = () => unread
  write(first, 1000)
  connect()
  await new Promise(resolve => setTimeout(resolve, 100))
  const all = A.getChangesMetaSince(first.doc(), []).map(({ hash }) => hash), from = header => repos[0].synchronizer.receiveMessage({ type: 'sync', senderId: 'peer-1', documentId: first.documentId, data: encodeMessage(header) })
  await from({ heads: all })
  const start = performance.now()
  for (let count = 0; count < 500; count++) await from({ heads: [] })
  await from({ heads: Array(10_000).fill(all[0]), have: Array(10_000).fill(all[0]) })
  assert.ok(performance.now() - start < 1000, `took ${Math.round(performance.now() - start)} ms`)
  unread = 0
  await from({ heads: [], have: [] })
  await level(first, board)
})

test('a machine merges a board with very many heads, even when Automerge has packed every change', async t => {
  const { repos, first, second, connect } = pair(t), board = second(true), { key } = repos[1], parts = []
  add(first, repos[0], changeClosing, draft => { draft.notes.start = randomBytes(8) })
  connect()
  await level(first, board)
  // A hash that starts with one zero byte makes a pack of its own. Only the actor ID differs, so one is found by hashing alone.
  const actor = 'ab'.repeat(16), startOp = Math.max(...A.getChangesMetaSince(first.doc(), []).map(({ maxOp }) => maxOp)) + 1
  const bytes = Buffer.from(A.encodeChange({ actor, seq: 1, startOp, time: 0, deps: A.getHeads(first.doc()), ops: [], extra_bytes: [1, 32, ...Buffer.from(authorOf(key.publicKey), 'hex')] }))
  const at = bytes.indexOf(Buffer.from(actor, 'hex'))
  while (parts.length < 1000) {
    randomBytes(16).copy(bytes, at)
    const hash = createHash('sha256').update(bytes.subarray(8)).digest()
    if (hash[0] || !hash[1]) continue
    hash.copy(bytes, 4, 0, 4)
    parts.push(Buffer.concat([bytes, proofFrame([[hash.toString('hex'), key]])]))
  }
  repos[1].synchronizer.post({ handle: board }, 'peer-0', { heads: [] }, new Uint8Array(Buffer.concat(parts)))
  await eventually(() => A.stats(first.doc()).numChanges > 1000, 'they never arrived')
  await level(first, board)
  assert.ok(A.getHeads(first.doc()).length <= 2, `${A.getHeads(first.doc()).length} heads`)
})

test('thousands of changes written side by side reach every machine, which then holds few heads', async t => {
  const { repos, first, second, connect } = pair(t), base = first.doc(), since = A.getHeads(base), parts = []
  for (let index = 0; index < 1000; index++) parts.push(A.saveSince(changeSigned(A.clone(base, {}), repos[0].key, doc => { doc.notes[index] = index }), since))
  const board = second(true)
  connect()
  await level(first, board)
  repos[1].synchronizer.post({ handle: board }, 'peer-0', { heads: [] }, new Uint8Array(Buffer.concat(parts)))
  await eventually(() => Object.keys(board.doc().notes).length === 1000, 'they never came back')
  await level(first, board)
  assert.ok(A.getHeads(first.doc()).length <= 2)
  const changes = A.stats(first.doc()).numChanges
  await new Promise(resolve => setTimeout(resolve, 200))
  assert.equal(A.stats(first.doc()).numChanges, changes, 'packed once')
})

test('a large history is sent in batches of about 1 MB, each of whole changes', async t => {
  const { repos, first, second, connect, links } = pair(t), board = second(false)
  for (let index = 0; index < 30; index++) add(first, repos[0], changeLoose, draft => { draft.notes[index] = randomBytes(110_000) })
  connect()
  await level(first, board)
  const batches = links[0].sent.filter(({ bytes }) => bytes)
  assert.ok(batches.length >= 3, `${batches.length} batches`)
  assert.ok(batches.every(({ bytes }) => bytes < 1.5 * 1024 * 1024))
  assert.equal(sentBytes(links[1]), 0, 'and nothing is sent back')
})

test('two level machines go quiet', async t => {
  const { first, second, connect, links } = pair(t), board = second(true)
  write(first, 20)
  connect()
  await level(first, board)
  await new Promise(resolve => setTimeout(resolve, 200))
  const counts = links.map(link => link.sent.length)
  await new Promise(resolve => setTimeout(resolve, 300))
  assert.deepEqual(links.map(link => link.sent.length), counts)
  assert.ok(counts.every(count => count < 8), `sent ${counts}`)
})

test('a machine is not served a board it may not have', async t => {
  const repo = new SignedRepo({ key: generateMachineKey(), peerId: 'hub', network: [], allow: () => false }), link = new Link()
  t.after(() => repo.shutdown())
  const board = repo.create({ notes: {} })
  repo.networkSubsystem.addNetworkAdapter(link)
  Object.assign(link, { open: true, other: { emit() {} } })
  link.emit('peer-candidate', { peerId: 'stranger', peerMetadata: {} })
  link.emit('message', { type: 'sync', senderId: 'stranger', targetId: 'hub', documentId: board.documentId, data: encodeMessage({ heads: [], have: [] }) })
  await new Promise(resolve => setTimeout(resolve, 200))
  assert.deepEqual(link.sent, [])
})

test('a message with malformed hashes is refused', () => {
  for (const header of [{}, { heads: 'x' }, { heads: ['zz'] }, { heads: [], have: [1] }, { heads: Array(10001).fill('ab'.repeat(32)) }]) assert.throws(() => decodeMessage(encodeMessage(header)), /Invalid sync message/)
  const { heads, have, changes } = decodeMessage(encodeMessage({ heads: ['ab'.repeat(32)] }, new Uint8Array([1, 2])))
  assert.deepEqual([heads, have, [...changes]], [['ab'.repeat(32)], null, [1, 2]])
})
