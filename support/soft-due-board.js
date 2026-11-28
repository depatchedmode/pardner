import { join } from 'node:path'
import { getHeads } from '@automerge/automerge'
import { NodeFSStorageAdapter } from '../lib/nodefs-storage-adapter.js'
import { WorkspaceRuntime } from '../lib/workspace-runtime.js'
import { SNAPSHOT_INCREMENTAL_RATIO, SNAPSHOT_BACKSTOP_RATIO } from '../lib/durable-repo.js'
import { hubRuntime } from './machines.js'

export const SOFT_DUE_ACTORS = [{ id: 'writer', handle: 'writer', kind: 'human' }]

// Text that does not compress, so chunk sizes follow what was written.
export function noise(length, seed = 209) {
  let text = ''
  while (text.length < length) {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
    text += seed.toString(16)
  }
  return text.slice(0, length)
}

/** One stored document's chunks, read by a new adapter: `type/hash:bytes`. */
export async function storedChunks(directory, documentId) {
  const adapter = new NodeFSStorageAdapter(join(directory, 'repo'))
  const chunks = []
  for (const type of ['snapshot', 'incremental']) {
    for (const { key, data } of await adapter.loadRange([documentId, type])) chunks.push(`${type}/${key[2]}:${data.length}`)
  }
  return chunks
}

const bytesOf = (chunks, type) => chunks.filter(chunk => chunk.startsWith(`${type}/`)).reduce((sum, chunk) => sum + Number(chunk.split(':')[1]), 0)

/** A runtime for this directory: standalone, or `signed` with the fixture project's owner key. */
export function openRuntime(directory, { signed = false, ...options } = {}) {
  return signed ? hubRuntime(directory, { actors: SOFT_DUE_ACTORS, ...options }) : new WorkspaceRuntime({ directory, actors: SOFT_DUE_ACTORS, ...options })
}

/**
 * A runtime directory whose board is stored soft-due: one snapshot of at least 1 KiB and loose incremental chunks of
 * at least SNAPSHOT_INCREMENTAL_RATIO and below SNAPSHOT_BACKSTOP_RATIO of it, as a board edited since its last
 * snapshot and then only read is left. `due: false` stops after the first loose chunk, below the soft ratio.
 */
export async function seedSoftDueBoard(directory, { signed = false, due = true } = {}) {
  // Idle compaction never fires while seeding; shutdown drops the armed timer.
  const runtime = await openRuntime(directory, { signed, compactionIdleMs: 600_000 }).init()
  try {
    const boardId = runtime.workspace.handle.documentId
    await runtime.execute({ operationId: 'seed-padding', actorId: 'writer', type: 'task.create', payload: { title: 'Padding', description: noise(48000) } })
    let chunks = await storedChunks(directory, boardId)
    for (let index = 0; ; index++) {
      if (index > 20) throw new Error(`the board did not become soft-due: ${chunks.join(', ')}`)
      await runtime.execute({ operationId: `seed-${index}`, actorId: 'writer', type: 'task.create', payload: { title: `Task ${index}`, description: noise(2000, index) } })
      chunks = await storedChunks(directory, boardId)
      const snapshot = bytesOf(chunks, 'snapshot'), incremental = bytesOf(chunks, 'incremental')
      if (chunks.filter(chunk => chunk.startsWith('snapshot/')).length !== 1 || snapshot < 1024 || incremental >= snapshot * SNAPSHOT_BACKSTOP_RATIO) {
        throw new Error(`unexpected seeded layout: ${chunks.join(', ')}`)
      }
      if (!due || incremental >= snapshot * SNAPSHOT_INCREMENTAL_RATIO) break
    }
    const doc = runtime.workspace.handle.doc()
    return { boardId, documents: runtime.workspace.documents(), chunks, heads: getHeads(doc), tasks: Object.keys(runtime.getDoc().tasks).length }
  } finally { await runtime.close() }
}
