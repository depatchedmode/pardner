import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import { createHash, randomUUID } from 'node:crypto'
import { fork } from 'node:child_process'
import { once } from 'node:events'
import { join } from 'node:path'
import { runInNewContext } from 'node:vm'
import { deflateRawSync } from 'node:zlib'
import * as A from '@automerge/automerge'
import { chunkOrder, decodeSavedChunks } from '../lib/durable-repo.js'
import { decodeDocument } from '../lib/first-download.js'
import { machineKeyPem } from '../lib/machine-key.js'
import { NodeFSStorageAdapter } from '../lib/nodefs-storage-adapter.js'
import { changeSigned, readChanges, saveBoard, signedAs } from '../lib/signed-board.js'
import { BUNDLE, frames, isIntact } from '../lib/stored-chunks.js'
import { prepareOperation } from '../lib/workspace-commands.js'
import { changeClosing, changeLoose, lastSigned } from '../support/change-encoder.js'
import { projectFor } from '../support/machines.js'
import { openRuntime, SOFT_DUE_ACTORS } from '../support/soft-due-board.js'
import { fileHashes, noise, withStorage } from '../support/storage-fixtures.js'
import { machineKey } from '../support/test-key.js'

const sha256 = bytes => createHash('sha256').update(bytes).digest('hex')
const [{ id: actorId }] = SOFT_DUE_ACTORS

/** What a fresh process reports about opening `directory`; `mode` is `normal`, or `full` with only `freePages` of memory left for Automerge. */
async function openInProcess(directory, mode = 'normal', freePages = 64) {
  const child = fork(new URL('../support/open-memory-process.js', import.meta.url), [directory, mode, String(freePages), machineKeyPem(projectFor(directory).owner)], { stdio: ['ignore', 'ignore', 'pipe', 'ipc'] })
  const exited = once(child, 'exit')
  try {
    const [report] = await Promise.race([once(child, 'message'), exited.then(([code, signal]) => { throw new Error(`the open ended early: ${signal ?? code}`) })])
    if (!report.error) child.send('close')
    await exited
    return report
  } finally { child.kill('SIGKILL') }
}

/**
 * A stored board whose operations have random IDs, as every client sends them: `tasks` tasks of long text and `earlier`
 * more operation IDs in one snapshot, then `edits` loose changes. Each edit writes its own ID between two earlier ones.
 * With `bundled`, one more edit closes a bundle, and is stored with every change before it back to the last bundle.
 * Returns the request IDs acknowledged, the board's document ID and its heads.
 */
async function seedLooseBoard(directory, { tasks, edits, earlier = 0, bundled = false }) {
  const requests = [], { owner } = projectFor(directory)
  const runtime = await openRuntime(directory, { compactionIdleMs: 600_000 }).init()
  let documentId, taskId, doc
  try {
    documentId = runtime.docHandle.documentId
    for (let index = 0; index < tasks; index++) {
      const operationId = randomUUID()
      const { result } = await runtime.execute({ operationId, actorId, type: 'task.create', payload: { title: `Task ${index}`, description: noise(100_000, index) } })
      taskId = result.taskId
      requests.push(operationId)
    }
    doc = changeLoose(A.clone(runtime.docHandle.doc()), owner, draft => {
      for (let index = 0; index < earlier; index++) draft.operationRequests[randomUUID()] = new A.ImmutableString(randomUUID())
    })
  } finally { await runtime.close() }
  const adapter = new NodeFSStorageAdapter(join(directory, 'repo'))
  await adapter.removeRange([documentId, 'snapshot'])
  await adapter.removeRange([documentId, 'incremental'])
  await adapter.save([documentId, 'snapshot', sha256(A.getHeads(doc).join(''))], saveBoard(doc))
  for (let index = 0; index < edits + Number(bundled); index++) {
    const before = A.getHeads(doc), closing = index === edits
    let operationId
    doc = (closing ? changeClosing : changeLoose)(doc, owner, draft => {
      operationId = randomUUID()
      prepareOperation(draft, { operationId, actorId, type: 'comment.add', payload: { taskId, text: `Comment ${index}` } },
        { replicaId: 'replica-seed', timestamp: new Date().toISOString() }).change(draft)
    })
    requests.push(operationId)
    const bytes = closing ? A.saveSince(doc, before) : lastSigned(doc, owner)
    await adapter.save([documentId, 'incremental', sha256(bytes)], bytes)
  }
  return { requests, documentId, heads: A.getHeads(doc), publicKey: owner.publicKey }
}

async function storedFiles(directory, documentId) {
  const adapter = new NodeFSStorageAdapter(join(directory, 'repo')), chunks = []
  for (const type of ['snapshot', 'incremental']) for (const { key, data } of await adapter.loadRange([documentId, type])) chunks.push({ key, type, data })
  return chunks.sort(chunkOrder)
}

const downloadedFiles = chunks => chunks.map(({ type, key, data }) => ({ type, name: key[2], bytes: data }))
/** Lists the files as a first download would have fetched them, for a process in `full-download` mode. */
async function downloadList(directory, chunks, heads) {
  const path = join(directory, 'download.json')
  await fs.writeFile(path, JSON.stringify({ heads, files: downloadedFiles(chunks).map(file => ({ ...file, bytes: Buffer.from(file.bytes).toString('base64') })) }))
  return path
}

describe('memory needed to open a stored board', () => {
  it('opens a board with a few hundred loose changes under random operation IDs and a bundle of them in bounded memory, and opening writes nothing', { timeout: 120000 }, async t => {
    await withStorage(async directory => {
      const { requests, documentId, heads, publicKey } = await seedLooseBoard(directory, { tasks: 40, earlier: 10_000, edits: 200, bundled: true })
      const chunks = await storedFiles(directory, documentId)
      assert.equal(chunks.filter(chunk => chunk.type === 'snapshot').length, 1)
      assert.ok(chunks.length > 200, `${chunks.length} stored files`)
      assert.equal(chunks.filter(({ data }) => frames(data).some(({ type }) => type === BUNDLE)).length, 1)
      const before = await fileHashes(join(directory, 'repo'))
      const report = await openInProcess(directory)
      assert.equal(report.error, undefined)
      assert.equal(report.savedLocally, true)
      assert.deepEqual(requests.filter(id => !report.requests.includes(id)), [], 'every acknowledged operation is there')
      t.diagnostic(`${report.megabytes} MB`)
      // The board is about 4 MB of values. An unsigned document would keep a copy of them for each loose change: more than 1,000 MB.
      assert.ok(report.megabytes < 300, `${report.megabytes} MB`)
      assert.deepEqual(await fileHashes(join(directory, 'repo')), before)
      // A first download checks the same files the same way.
      const downloaded = decodeDocument(downloadedFiles(chunks), heads, publicKey)
      assert.deepEqual(Object.keys(downloaded.operationRequests).sort(), report.requests.sort())
      A.free(downloaded)
    })
  })

  it('says that a board too large to open is intact, changes nothing, and still reports a damaged file as damaged', { timeout: 60000 }, async () => {
    await withStorage(async directory => {
      const { documentId, heads } = await seedLooseBoard(directory, { tasks: 12, edits: 12 })
      const files = await storedFiles(directory, documentId)
      const before = await fileHashes(join(directory, 'repo'))
      const { error } = await openInProcess(directory, 'full')
      assert.equal(error?.code, 'OUT_OF_MEMORY')
      assert.match(error.cause, /unreachable/)
      assert.match(error.message, /needs more memory than this version can use\. Its stored files are intact and unchanged\.$/)
      assert.doesNotMatch(error.message, /backup|damaged|validation/i)
      assert.deepEqual(await fileHashes(join(directory, 'repo')), before)
      assert.equal((await openInProcess(directory)).error, undefined, 'the same files open where there is memory')

      const refused = await openInProcess(await downloadList(directory, files, heads), 'full-download')
      assert.equal(refused.error?.code, 'OUT_OF_MEMORY', 'a downloaded copy is not called damaged, and so is not fetched again')
      assert.match(refused.error.message, /The downloaded files are intact\.$/)

      const adapter = new NodeFSStorageAdapter(join(directory, 'repo'))
      const file = adapter.getFilePath(files.at(-1).key)
      const damaged = await fs.readFile(file)
      damaged[damaged.length - 3] ^= 0xff
      await fs.writeFile(file, damaged)
      for (const mode of ['full', 'normal']) assert.equal((await openInProcess(directory, mode)).error?.code, 'DAMAGED_STORAGE', mode)
    })
  })

  it('says the same when memory runs out while a stored file is unpacked, which Automerge reports as an ordinary error', { timeout: 60000 }, async () => {
    await withStorage(async directory => {
      const { documentId, heads } = await seedLooseBoard(directory, { tasks: 40, edits: 1 })
      const files = await storedFiles(directory, documentId)
      const before = await fileHashes(join(directory, 'repo'))
      // The memory left decides where it runs out: in these cases while a packed change is unpacked.
      const causes = []
      for (const free of [106, 110, 114]) {
        const { error } = await openInProcess(directory, 'full', free)
        assert.equal(error?.code, 'OUT_OF_MEMORY', `${free} pages: ${error?.cause}`)
        assert.match(error.message, /Its stored files are intact and unchanged\.$/)
        causes.push(error.cause)
      }
      assert.ok(causes.some(cause => /^RangeError: .*unable to decompresse? compressed chunk$/.test(cause)), causes.join('\n'))
      assert.deepEqual(await fileHashes(join(directory, 'repo')), before)

      const download = await downloadList(directory, files, heads)
      assert.equal((await openInProcess(download, 'full-download', 110)).error?.code, 'OUT_OF_MEMORY')

      // The same shortage with a damaged file is still damage.
      const path = new NodeFSStorageAdapter(join(directory, 'repo')).getFilePath(files.at(-1).key)
      const damaged = await fs.readFile(path)
      damaged[damaged.length - 3] ^= 0xff
      await fs.writeFile(path, damaged)
      assert.equal((await openInProcess(directory, 'full', 110)).error?.code, 'DAMAGED_STORAGE')
    })
  })
})

// A repeatable generator, so a failing history can be run again from its seed.
function random(seed) {
  return limit => {
    seed = (Math.imul(seed, 1103515245) + 12345) >>> 0
    return (seed >>> 8) % limit
  }
}

// Every string on a board is stored whole, not as text to merge letter by letter.
const text = value => new A.ImmutableString(value)
const as = byte => ({ ...signedAs(machineKey.publicKey), actor: byte.repeat(16) })

/**
 * A board-shaped history by `apart` writers that edit apart and merge: random keys, conflicting edits, deletions and
 * lists. `changes` are its signed changes, each in bytes of its own.
 */
function history(seed, apart = 3) {
  const pick = random(seed), changes = []
  const id = () => `${pick(0xffffff).toString(16).padStart(6, '0')}-${pick(0xffffff).toString(16)}`
  const write = (doc, fn) => { const next = changeLoose(doc, machineKey, fn); changes.push(lastSigned(next, machineKey)); return next }
  const base = write(A.init(as('aa')), doc => Object.assign(doc, { operationRequests: {}, tasks: { shared: { title: text(`Shared ${id()}`), order: [1, 2, 3] } } }))
  const writers = [base, A.clone(base, { actor: 'bb'.repeat(16) }), A.clone(base, { actor: 'cc'.repeat(16) })]
  const steps = 25 + pick(30)
  for (let step = 0; step < steps; step++) {
    const who = pick(apart)
    if (pick(4) === 0) writers[who] = A.merge(writers[who], writers[(who + 1 + pick(2)) % 3])
    writers[who] = write(writers[who], doc => {
      doc.operationRequests[id()] = text(noise(20 + pick(3000), step))
      const keys = Object.keys(doc.tasks), roll = pick(6)
      if (roll === 0 || keys.length < 2) doc.tasks[id()] = { title: text(`Task ${step}`), order: [step] }
      else if (roll === 1) delete doc.tasks[keys[pick(keys.length)]]
      else if (roll === 2 && doc.tasks.shared) doc.tasks.shared.order.splice(pick(doc.tasks.shared.order.length + 1), pick(2), step)
      else if (doc.tasks.shared) doc.tasks.shared.title = text(`Shared ${who} ${step}`)
    })
  }
  return { doc: A.merge(A.merge(writers[0], writers[1]), writers[2]), changes, pick }
}

const file = (type, data, name = sha256(data)) => ({ type, data, key: [null, type, name] })
const applied = changes => A.loadIncremental(A.init(as('ee')), new Uint8Array(Buffer.concat(changes)))
const snapshotOf = changes => {
  const doc = applied(changes)
  return file('snapshot', saveBoard(doc), sha256(A.getHeads(doc).join('')))
}
/** The first `count` changes as a snapshot and the others as loose files of one to three changes each, in the stored order. */
function stored({ changes, pick }, count) {
  const loose = []
  for (let at = count; at < changes.length;) {
    const size = 1 + pick(3)
    const held = changes.slice(at, at + size)
    loose.push({ ...file('incremental', Buffer.concat(held)), held })
    at += size
  }
  return [...(count ? [snapshotOf(changes.slice(0, count))] : []), ...loose].sort(chunkOrder)
}

/** A frame of `type` around `content` as Automerge writes one, with the checksum of `covered`. */
function frame(type, content, covered = { type, content }) {
  const header = (kind, bytes) => {
    const size = []
    for (let left = bytes.length; ; left = Math.floor(left / 128)) {
      size.push(left < 128 ? left : left % 128 + 128)
      if (left < 128) return Buffer.from([kind, ...size])
    }
  }
  const checksum = createHash('sha256').update(header(covered.type, covered.content)).update(covered.content).digest().subarray(0, 4)
  return Buffer.concat([Buffer.from([0x85, 0x6f, 0x4a, 0x83]), checksum, header(type, content), content])
}
/** Everything a caller can see of a decode: the document, its conflicts, history and saved bytes, and that it can be changed; or the refusal. */
function outcome(decode, { bytes = false } = {}) {
  let doc
  try { doc = decode() } catch (error) { return { refused: error.code ?? true } }
  const result = { heads: A.getHeads(doc), document: A.toJS(doc),
    conflicts: Object.keys(doc.tasks ?? {}).sort().map(id => [id, A.getConflicts(doc.tasks, id), A.getConflicts(doc.tasks[id], 'title')]).map(entry => JSON.stringify(entry)),
    changes: A.getAllChanges(doc).map(sha256).sort(), next: A.toJS(changeSigned(A.clone(doc), machineKey, draft => { draft.after = 1 })) }
  assert.deepEqual(A.getMissingDeps(doc, []), [], 'a stored board never opens with changes missing')
  // Saved bytes list concurrent changes in the order they were applied, which differs between machines as well.
  if (bytes) result.saved = sha256(saveBoard(doc))
  return result
}
const { publicKey } = machineKey
const opened = (chunks, options) => outcome(() => decodeSavedChunks(chunks, { publicKey }), options)

describe('decoding stored files', () => {
  it('gives the document that was saved over generated histories, also when a dependency sits in a later file', () => {
    let early = 0
    for (let seed = 1; seed <= 30; seed++) {
      const apart = seed % 3 === 0 ? 1 : 3, bytes = apart === 1
      const made = history(seed, apart), { changes, pick } = made, expected = outcome(() => applied(changes), { bytes })
      const decoded = new Map(changes.map(bytes => [bytes, readChanges(bytes, 1)[0]]))
      for (const count of new Set([1, 1 + pick(changes.length - 1), changes.length - 1])) {
        const chunks = stored(made, count)
        assert.deepEqual(opened(chunks, { bytes }), expected, `seed ${seed}, ${count} changes in the snapshot`)
        const known = new Set(changes.slice(0, count).map(bytes => decoded.get(bytes).hash))
        for (const bytes of chunks.flatMap(chunk => chunk.held ?? [])) {
          const { hash, deps } = decoded.get(bytes)
          if (deps.some(dep => !known.has(dep))) early++
          known.add(hash)
        }
      }
    }
    assert.ok(early > 50, `${early} changes were stored before a dependency`)
  })

  it('opens overlapping and duplicated files as the same document, and refuses damaged and truncated ones', () => {
    for (let seed = 1; seed <= 20; seed++) {
      const made = history(1000 + seed), { changes, pick } = made, expected = outcome(() => applied(changes))
      const intact = stored(made, 1 + pick(changes.length - 2))
      const replaced = (at, data) => intact.map((chunk, index) => index === at ? { ...chunk, data } : chunk)
      const flipped = at => {
        const data = Buffer.from(intact[at].data)
        data[pick(data.length)] ^= 1 + pick(255)
        return replaced(at, data)
      }
      const truncated = at => replaced(at, intact[at].data.subarray(0, 1 + pick(intact[at].data.length - 1)))
      const at = 1 + pick(intact.length - 1)
      const whole = {
        intact,
        'duplicated file': [...intact, intact[at]],
        'overlapping snapshots': [...intact, snapshotOf(changes.slice(0, 1 + pick(changes.length)))].sort(chunkOrder),
        'one snapshot of everything': [snapshotOf(changes), ...intact].sort(chunkOrder),
      }
      for (const [name, chunks] of Object.entries(whole)) assert.deepEqual(opened(chunks), expected, `seed ${seed}: ${name}`)
      const broken = {
        'damaged file': flipped(at), 'damaged snapshot': flipped(0), 'truncated snapshot': truncated(0),
        'truncated file': truncated(at), 'bytes after a file': replaced(at, Buffer.concat([intact[at].data, Buffer.from([1, 2, 3])])),
      }
      for (const [name, chunks] of Object.entries(broken)) assert.deepEqual(opened(chunks), { refused: true }, `seed ${seed}: ${name}`)
      // A file nothing else depends on can be gone without a trace here; whoever opens the board compares its heads.
      const missing = opened(intact.filter((_, index) => index !== at))
      assert.ok(missing.refused || missing.heads.join() !== expected.heads.join(), `seed ${seed}: missing file`)
    }
  })

  it('knows a whole stored file from a damaged one, and never hangs on a needlessly long length', () => {
    for (let seed = 1; seed <= 20; seed++) {
      const { doc, changes } = history(2000 + seed), change = frames(changes[4])[0]
      const deflated = frame(2, deflateRawSync(change.content), { type: 1, content: change.content })
      assert.deepEqual(A.decodeChange(deflated), A.decodeChange(change.bytes))
      for (const bytes of [saveBoard(doc), deflated, Buffer.concat(changes)]) {
        assert.equal(isIntact(bytes), true)
        const damaged = Buffer.from(bytes)
        damaged[seed * 37 % damaged.length] ^= 0x10
        assert.equal(isIntact(damaged), false)
        assert.equal(isIntact(bytes.subarray(0, -1)), false)
      }
      // Only this can end a loop that would go on for ever.
      const endless = Buffer.concat([change.bytes.subarray(0, 9), Buffer.alloc(150, 0x80), Buffer.alloc(400)])
      assert.equal(runInNewContext('isIntact(endless)', { isIntact, endless }, { timeout: 5000 }), false)
    }
  })
})
