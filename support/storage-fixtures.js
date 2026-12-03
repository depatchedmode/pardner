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
