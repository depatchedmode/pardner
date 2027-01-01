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
import { countChanges, isIntact, readSnapshot } from '../lib/stored-chunks.js'
import { projectFor } from '../support/machines.js'
import { openRuntime, SOFT_DUE_ACTORS } from '../support/soft-due-board.js'
import { fileHashes, noise, withStorage } from '../support/storage-fixtures.js'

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
 * Returns the request IDs acknowledged, the board's document ID and its heads.
 */
async function seedLooseBoard(directory, { tasks, edits, earlier = 0 }) {
  const requests = []
  const write = async (runtime, type, payload) => {
    const operationId = randomUUID()
    const { result } = await runtime.execute({ operationId, actorId, type, payload })
    requests.push(operationId)
    return result
  }
  let runtime = await openRuntime(directory, { compactionIdleMs: 600_000 }).init()
  let documentId, taskId, heads
  try {
    documentId = runtime.docHandle.documentId
    for (let index = 0; index < tasks; index++) ({ taskId } = await write(runtime, 'task.create', { title: `Task ${index}`, description: noise(100_000, index) }))
    const doc = A.change(A.clone(runtime.docHandle.doc()), draft => {
      for (let index = 0; index < earlier; index++) draft.operationRequests[randomUUID()] = new A.ImmutableString(randomUUID())
    })
    const bytes = A.save(doc)
    await runtime.close()
    const adapter = new NodeFSStorageAdapter(join(directory, 'repo'))
    await adapter.removeRange([documentId, 'snapshot'])
    await adapter.removeRange([documentId, 'incremental'])
    await adapter.save([documentId, 'snapshot', sha256(A.getHeads(doc).join(''))], bytes)
    runtime = await openRuntime(directory, { compactionIdleMs: 600_000 }).init()
    for (let index = 0; index < edits; index++) await write(runtime, 'comment.add', { taskId, text: `Comment ${index}` })
    heads = A.getHeads(runtime.docHandle.doc())
  } finally { await runtime.close() }
  return { requests, documentId, heads }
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
  it('opens a board with a few hundred loose changes under random operation IDs in bounded memory, and opening writes nothing', { timeout: 120000 }, async () => {
    await withStorage(async directory => {
      const { requests, documentId, heads } = await seedLooseBoard(directory, { tasks: 40, earlier: 10_000, edits: 200 })
      const chunks = await storedFiles(directory, documentId)
      assert.equal(chunks.filter(chunk => chunk.type === 'snapshot').length, 1)
      assert.ok(chunks.length > 200, `${chunks.length} stored files`)
      const before = await fileHashes(join(directory, 'repo'))
      const report = await openInProcess(directory)
      assert.equal(report.error, undefined)
      assert.equal(report.savedLocally, true)
      assert.deepEqual(requests.filter(id => !report.requests.includes(id)), [], 'every acknowledged operation is there')
      // The board is about 4 MB of values. The usual order keeps a copy of them for each loose change: more than 1,000 MB.
      assert.ok(report.megabytes < 300, `${report.megabytes} MB`)
      assert.deepEqual(await fileHashes(join(directory, 'repo')), before)
      // A first download checks the same files the same way.
      const downloaded = decodeDocument(downloadedFiles(chunks), heads)
      assert.deepEqual(Object.keys(downloaded.operationRequests).sort(), report.requests.sort())
      A.free(downloaded)
    })
  })

  it('keeps the usual order for text a member stored letter by letter, which needs far more memory in one batch', { timeout: 60000 }, async () => {
    await withStorage(async directory => {
      let doc = A.from({ notes: 'x'.repeat(1_000_000), operationRequests: {} })
      const chunks = [snapshotOf(A.getAllChanges(doc))]
      for (let index = 0; index < 700; index++) {
        doc = A.change(doc, draft => { draft.operationRequests[randomUUID()] = text('small') })
        chunks.push(file('incremental', A.getLastLocalChange(doc)))
      }
      assert.ok(1_000_000 * (chunks.length - 9) > 512 * 1024 * 1024, 'enough loose changes to use one batch for the values alone')
      // 200 MB are free: the usual order needs about 130, one batch 570.
      const report = await openInProcess(await downloadList(directory, chunks, A.getHeads(doc)), 'full-download', 3200)
      assert.deepEqual(report, { decoded: true })
      A.free(doc)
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
      const { error } = await openInProcess(directory, 'full', 400)
      assert.equal(error?.code, 'OUT_OF_MEMORY')
      assert.match(error.cause, /^RangeError: .*out of memory$/)
      assert.match(error.message, /Its stored files are intact and unchanged\.$/)
      assert.deepEqual(await fileHashes(join(directory, 'repo')), before)

      const download = await downloadList(directory, files, heads)
      const refused = await openInProcess(download, 'full-download', 400)
      assert.equal(refused.error?.code, 'OUT_OF_MEMORY')

      // The same shortage with a damaged file is still damage.
      const path = new NodeFSStorageAdapter(join(directory, 'repo')).getFilePath(files.at(-1).key)
      const damaged = await fs.readFile(path)
      damaged[damaged.length - 3] ^= 0xff
      await fs.writeFile(path, damaged)
      assert.equal((await openInProcess(directory, 'full', 400)).error?.code, 'DAMAGED_STORAGE')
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

/** A board-shaped history by `apart` writers that edit apart and merge: random keys, conflicting edits, deletions and lists. */
function history(seed, apart = 3) {
  const pick = random(seed)
  const id = () => `${pick(0xffffff).toString(16).padStart(6, '0')}-${pick(0xffffff).toString(16)}`
  const base = A.from({ operationRequests: {}, tasks: { shared: { title: text('Shared'), order: [1, 2, 3] } } }, { actor: 'aa'.repeat(16) })
  const writers = [base, A.clone(base, { actor: 'bb'.repeat(16) }), A.clone(base, { actor: 'cc'.repeat(16) })]
  const steps = 25 + pick(30)
  for (let step = 0; step < steps; step++) {
    const who = pick(apart)
    if (pick(4) === 0) writers[who] = A.merge(writers[who], writers[(who + 1 + pick(2)) % 3])
    writers[who] = A.change(writers[who], doc => {
      doc.operationRequests[id()] = text(noise(20 + pick(3000), step))
      const keys = Object.keys(doc.tasks), roll = pick(6)
      if (roll === 0 || keys.length < 2) doc.tasks[id()] = { title: text(`Task ${step}`), order: [step] }
      else if (roll === 1) delete doc.tasks[keys[pick(keys.length)]]
      else if (roll === 2 && doc.tasks.shared) doc.tasks.shared.order.splice(pick(doc.tasks.shared.order.length + 1), pick(2), step)
      else if (doc.tasks.shared) doc.tasks.shared.title = text(`Shared ${who} ${step}`)
    })
  }
  const merged = A.merge(A.merge(writers[0], writers[1]), writers[2])
  return { doc: merged, changes: A.getAllChanges(merged), pick }
}

const file = (type, data, name = sha256(data)) => ({ type, data, key: [null, type, name] })
const snapshotOf = changes => {
  const [doc] = A.applyChanges(A.init(), changes)
  return file('snapshot', A.save(doc), sha256(A.getHeads(doc).join('')))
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
/** A file's one frame without its header. */
function contentOf(data) {
  let start = 9
  while (data[start++] >= 0x80) { /* the rest of the length */ }
  return Buffer.from(data).subarray(start)
}
const actor = 'dd'.repeat(16)
/** Everything a caller can see of a decode: the document, its conflicts, history, saved bytes and next change; or the refusal. */
function outcome(decode, { bytes = false } = {}) {
  let doc
  try { doc = decode() } catch (error) { return { refused: error.code ?? true } }
  const next = A.change(A.clone(doc, { actor: A.getActorId(doc) }), { time: 0 }, draft => { draft.after = 1 })
  const result = { heads: A.getHeads(doc), missing: A.getMissingDeps(doc, []), actor: A.getActorId(doc), document: A.toJS(doc),
    conflicts: Object.keys(doc.tasks ?? {}).sort().map(id => [id, A.getConflicts(doc.tasks, id), A.getConflicts(doc.tasks[id], 'title')]).map(entry => JSON.stringify(entry)),
    changes: A.getAllChanges(doc).map(sha256).sort(), next: A.getHeads(next) }
  // Saved bytes list concurrent changes in the order they were applied, which differs between machines as well.
  if (bytes) result.saved = sha256(A.save(doc))
  return result
}
const usualOrder = (chunks, options) => outcome(() => A.load(Buffer.concat(chunks.map(chunk => chunk.data)), { actor }), options)
const oneBatch = (chunks, options) => outcome(() => decodeSavedChunks(chunks, { actor, oneBatchSaving: 0 }), options)

describe('decoding stored files in one batch', () => {
  it('gives the usual order\'s document over generated histories, also when a dependency sits in a later file', () => {
    let early = 0
    for (let seed = 1; seed <= 30; seed++) {
      const apart = seed % 3 === 0 ? 1 : 3, bytes = apart === 1
      const made = history(seed, apart), { changes, pick } = made
      const decoded = new Map(changes.map(bytes => [bytes, A.decodeChange(bytes)]))
      for (const count of new Set([1, 1 + pick(changes.length - 1), changes.length - 1])) {
        const chunks = stored(made, count)
        const expected = usualOrder(chunks, { bytes })
        assert.deepEqual(oneBatch(chunks, { bytes }), expected, `seed ${seed}, ${count} changes in the snapshot`)
        assert.deepEqual(expected.heads, A.getHeads(made.doc))
        assert.equal(expected.actor, actor)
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

  it('gives the same verdict on damaged, truncated, missing, duplicated and overlapping files', () => {
    const count = {}
    for (let seed = 1; seed <= 20; seed++) {
      const made = history(1000 + seed), { changes, pick } = made
      const half = 1 + pick(changes.length - 2)
      const intact = stored(made, half)
      const replaced = (at, data) => intact.map((chunk, index) => index === at ? { ...chunk, data } : chunk)
      const flipped = at => {
        const data = Buffer.from(intact[at].data)
        data[pick(data.length)] ^= 1 + pick(255)
        return replaced(at, data)
      }
      const loose = () => 1 + pick(intact.length - 1)
      const at = loose()
      const cases = {
        intact,
        'damaged file': flipped(at), 'damaged snapshot': flipped(0),
        'truncated file': replaced(at, intact[at].data.subarray(0, 1 + pick(intact[at].data.length - 1))),
        'truncated snapshot': replaced(0, intact[0].data.subarray(0, 1 + pick(intact[0].data.length - 1))),
        'empty file': replaced(at, Buffer.alloc(0)),
        'bytes after a file': replaced(at, Buffer.concat([intact[at].data, Buffer.from([1, 2, 3])])),
        'missing file': intact.filter((_, index) => index !== at),
        'missing snapshot': intact.slice(1),
        'duplicated file': [...intact, intact[at]],
        'overlapping snapshots': [...intact, snapshotOf(changes.slice(0, 1 + pick(changes.length)))].sort(chunkOrder),
        'one snapshot of everything': [snapshotOf(changes), ...intact].sort(chunkOrder),
        'an empty snapshot': [file('snapshot', A.save(A.init())), ...intact].sort(chunkOrder),
      }
      for (const [name, chunks] of Object.entries(cases)) {
        const expected = usualOrder(chunks)
        assert.deepEqual(oneBatch(chunks), expected, `seed ${seed}: ${name}`)
        // With the threshold it ships with, too.
        assert.deepEqual(outcome(() => decodeSavedChunks(chunks, { actor })), expected, `seed ${seed}: ${name}, usual threshold`)
        // The signature document's stricter checks also give one verdict in both orders.
        const [usual, batch] = [Infinity, 0].map(oneBatchSaving => outcome(() => decodeSavedChunks(chunks, { actor, staged: true, oneBatchSaving })))
        assert.deepEqual(batch, usual, `seed ${seed}: ${name}, signature document`)
        if (name === 'missing file' && expected.missing.length) assert.ok(usual.refused)
        if (name === 'intact') assert.deepEqual(usual, expected)
        const verdict = expected.refused ? 'refused' : expected.missing.length ? 'missing' : 'opened'
        count[`${name}: ${verdict}`] = (count[`${name}: ${verdict}`] ?? 0) + 1
      }
    }
    assert.equal(count['damaged file: refused'], 20)
    assert.equal(count['damaged snapshot: refused'], 20)
    assert.equal(count['overlapping snapshots: opened'], 20)
    assert.ok(count['missing file: missing'] > 0 && count['missing file: opened'] > 0, JSON.stringify(count))
  })

  it('refuses a snapshot whose changes are not the ones it records, as the usual order does', () => {
    const { changes } = history(7)
    const [first, ...loose] = stored({ changes, pick: random(7) }, 10)
    const wrong = Buffer.from(contentOf(first.data))
    wrong[wrong.indexOf(Buffer.from(readSnapshot(first.data).heads[0], 'hex'))] ^= 1
    const chunks = [{ ...first, data: frame(0, wrong) }, ...loose]
    assert.equal(isIntact(chunks[0].data), true, 'its checksum matches, so only the comparison with its heads finds it')
    assert.deepEqual(usualOrder(chunks), { refused: true })
    assert.deepEqual(oneBatch(chunks), { refused: true })
  })

  it('refuses a snapshot naming an ancestor even when a second snapshot includes both changes', () => {
    let doc = A.change(A.init({ actor }), { time: 0 }, draft => { draft.x = text('a'.repeat(100)) })
    const [ancestor] = A.getHeads(doc)
    doc = A.change(doc, { time: 0 }, draft => { draft.x = text('b'.repeat(100)) })
    const [head] = A.getHeads(doc)
    const content = contentOf(A.save(doc))
    const offset = content.indexOf(Buffer.from(head, 'hex'))
    assert.ok(offset >= 0)
    Buffer.from(ancestor, 'hex').copy(content, offset)
    const stale = file('snapshot', frame(0, content), sha256(ancestor))
    assert.ok(isIntact(stale.data))
    assert.deepEqual(readSnapshot(stale.data).heads, [ancestor])

    doc = A.change(doc, { time: 0 }, draft => { draft.y = text('c'.repeat(100)) })
    const newer = snapshotOf(A.getAllChanges(doc))
    const chunks = [stale, newer].sort(chunkOrder)
    assert.deepEqual(usualOrder([stale]), { refused: true })
    assert.throws(() => decodeSavedChunks(chunks), /mismatching heads|does not match its heads/)
  })

  it('refuses a snapshot with a needlessly long number at once, as the usual order does', () => {
    const { doc, changes } = history(8)
    const [first, ...loose] = stored({ changes, pick: random(8) }, 10)
    assert.ok(changes.length - 10 > 8, 'enough loose changes for the usual threshold to read the snapshot')
    // Zero, written with 150 needless bytes.
    const long = [...Array(150).fill(0x80), 0], rest = Array(400).fill(0)
    const contents = { 'actor count': [...long, ...rest], 'actor length': [1, ...long, ...rest], 'head count': [0, ...long, ...rest], 'column size': [0, 0, 1, 1, ...long, ...rest] }
    // Reading never waits for anything, so only this can end a loop that would go on for ever.
    const within = decode => () => runInNewContext('decode()', { decode }, { timeout: 5000 })
    for (const [name, content] of Object.entries(contents)) {
      const chunks = [{ ...first, data: frame(0, Buffer.from(content)) }, ...loose]
      assert.deepEqual(usualOrder(chunks), { refused: true }, name)
      assert.deepEqual(outcome(within(() => decodeSavedChunks(chunks, { actor }))), { refused: true }, name)
      assert.deepEqual(outcome(within(() => decodeSavedChunks(chunks, { actor, oneBatchSaving: 0 }))), { refused: true }, `${name}, one batch`)
      assert.deepEqual(outcome(within(() => decodeDocument(downloadedFiles(chunks), A.getHeads(doc)))), { refused: 'DOWNLOAD_DAMAGED' }, `${name}, first download`)
    }
    const endless = Buffer.concat([Buffer.from(loose[0].data).subarray(0, 9), Buffer.from([...long, ...rest])])
    assert.equal(within(() => countChanges([endless]))(), null)
    assert.equal(within(() => isIntact(endless))(), false)
  })

  it('reads the frames, heads and values of stored files as Automerge writes them', () => {
    for (let seed = 1; seed <= 20; seed++) {
      const { doc, changes } = history(2000 + seed)
      const snapshot = A.save(doc), long = 'long enough to be deflated '.repeat(4000)
      const read = readSnapshot(snapshot), { numOps } = A.stats(doc)
      assert.deepEqual(read.heads, A.getHeads(doc))
      // The document's own operations, and at most two more for each change of these histories: what was replaced or deleted.
      assert.ok(read.operations >= numOps && read.operations <= numOps + 2 * changes.length, `${read.operations} for ${numOps}`)
      const operations = changes.map(bytes => A.decodeChange(bytes).ops.length), some = [changes[0], changes[1], changes[2], changes[4]]
      const expected = { changes: 4, operations: operations[0] + operations[1] + operations[2] + operations[4], bytes: some.reduce((sum, bytes) => sum + contentOf(bytes).length, 0) }
      assert.deepEqual(countChanges([Buffer.concat(some.slice(0, 3)), some[3]]), expected)
      assert.equal(countChanges([snapshot, changes[0]]), null)
      const written = A.save(A.change(A.clone(doc), draft => { draft.long = text(long) }))
      assert.equal(readSnapshot(written).valueBytes, read.valueBytes + long.length)
      // This Automerge writes a change as it is, and reads the deflated ones of other releases.
      const change = contentOf(changes[4]), deflated = frame(2, deflateRawSync(change), { type: 1, content: change })
      assert.deepEqual(A.decodeChange(deflated), A.decodeChange(changes[4]))
      assert.deepEqual(countChanges([deflated]), { changes: 1, operations: operations[4], bytes: change.length })
      for (const bytes of [snapshot, written, deflated, Buffer.concat(changes)]) {
        assert.equal(isIntact(bytes), true)
        const damaged = Buffer.from(bytes)
        damaged[seed * 37 % damaged.length] ^= 0x10
        assert.equal(isIntact(damaged), false)
        assert.equal(isIntact(bytes.subarray(0, -1)), false)
      }
    }
    assert.equal(countChanges([Buffer.from('not a stored file')]), null)
    assert.equal(readSnapshot(Buffer.from('not a stored file')), null)
  })
})
