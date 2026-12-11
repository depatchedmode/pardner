import fs from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { NodeFSStorageAdapter } from '../lib/nodefs-storage-adapter.js'

/** Runs with a fresh temporary directory and removes it afterwards. */
export async function withStorage(run) {
  const directory = await fs.mkdtemp(join(tmpdir(), 'pardner-storage-'))
  try {
    await run(directory)
  } finally {
    await fs.rm(directory, { recursive: true, force: true })
  }
}

// Text that does not compress, so chunk sizes follow what was written.
export function noise(length, seed = 209) {
  let text = ''
  while (text.length < length) {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
    text += seed.toString(16)
  }
  return text.slice(0, length)
}

/** The chunks on disk for one document in a storage directory, read by a new adapter: `type/hash:bytes`. */
export async function storedChunks(directory, documentId) {
  const adapter = new NodeFSStorageAdapter(directory)
  const chunks = []
  for (const type of ['snapshot', 'incremental']) {
    for (const { key, data } of await adapter.loadRange([documentId, type])) chunks.push(`${type}/${key[2]}:${data.length}`)
  }
  return chunks
}

/** Every file under a directory with a hash of its bytes. */
export async function fileHashes(directory) {
  const hashes = {}
  for (const entry of await fs.readdir(directory, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue
    const path = join(entry.parentPath, entry.name)
    hashes[path.slice(directory.length + 1)] = createHash('sha256').update(await fs.readFile(path)).digest('hex')
  }
  return hashes
}

/**
 * DurableRepo's idle-compaction timers, held for the test to fire. With a real timer of a few milliseconds, a test
 * that checks what happens before it fires races it on a loaded machine. Every timer the code under test schedules
 * with exactly `delay` ms is recorded instead of started, and clearTimeout drops it; all other timers run as usual.
 * Pass a `delay` nothing else in the test uses as compactionIdleMs. The mocks are restored when the test ends.
 */
export function holdTimers(t, delay) {
  const held = new Set()
  let started = 0
  const { setTimeout: start, clearTimeout: clear } = globalThis
  t.mock.method(globalThis, 'setTimeout', (callback, ms, ...args) => {
    if (ms !== delay) return start(callback, ms, ...args)
    const timer = { run: () => callback(...args), unref() { return this }, ref() { return this }, hasRef: () => false }
    held.add(timer)
    started++
    return timer
  })
  t.mock.method(globalThis, 'clearTimeout', timer => { if (!held.delete(timer)) clear(timer) })
  return {
    /** Timers started and neither fired nor cleared. */
    get pending() { return held.size },
    /** Timers started so far, fired, cleared or pending. */
    get started() { return started },
    /** Fires every held timer, as if the delay had passed; returns how many fired. */
    fire() {
      const due = [...held]
      held.clear()
      for (const timer of due) timer.run()
      return due.length
    },
  }
}
