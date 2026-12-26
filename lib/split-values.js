import { getBackend, getObjectId } from '@automerge/automerge'

/**
 * Works around a memory defect in Automerge 3.3 to 3.6 (automerge/automerge#1738; the fix, PR #1739, is in no release
 * yet). Automerge loads a saved document's values into one block. Inserting a value in the middle splits the block, and
 * the left part keeps the memory of the whole. The changes of one sync message are inserted in ascending order, so each
 * can leave one more dead copy of nearly every value: on a board of 10,000 operations 100 changes in one message took
 * 1.2 GB, and 100 on a board of 50,000 passed WebAssembly's 4 GB, which ends the process, again each time the peer
 * reconnects.
 *
 * Split into many small blocks beforehand, the same values leave only small copies. Splitting from the end to the start
 * leaves none: what is cut off each time is short, and the part that keeps the memory of the whole is always the first.
 *
 * Once a fixed Automerge release is adopted, delete this file and its call in lib/durable-repo.js.
 */

/** Smaller messages hold a few changes, which cannot waste much. An ordinary change takes 1 to 2 KB. */
const LARGE_MESSAGE = 4 * 1024
/** Splits to make, half of them in each group below. Fewer leave larger copies; more take longer and save little. */
const SPLITS = 512
/** A received batch can leave a large block of its own, so a document that gained this many changes is split again. */
const SPLIT_AGAIN = 100

/** The number of changes each document had when it was last split. */
const splitAt = new WeakMap()

const isMap = value => value !== null && typeof value === 'object' && !Array.isArray(value)
/** At most `count` of the list, evenly spaced. */
const some = (list, count) => { const step = Math.ceil(list.length / count); return list.filter((_, index) => index % step === 0) }

/**
 * Where to split, last place first: an object's ID and a key in it. Automerge keeps the values object by object, in the
 * order in which the objects were made, and by key in each. The document's own maps come early and get an entry with nearly
 * every change. The records in them follow, and a record that another machine made meanwhile belongs between them.
 */
function places(doc) {
  const maps = Object.values(doc).filter(isMap)
  const entries = maps.flatMap(map => Object.keys(map).map(key => [map, key]))
  const records = maps.flatMap(map => Object.values(map).filter(isMap))
  return [...some(entries, SPLITS / 2), ...some(records, SPLITS / 2).map(record => [record, Object.keys(record).at(-1) ?? ''])]
    // Dates, counters and the like are no maps of the document and have no ID. A key is copied, so a very long one is left out.
    .map(([map, key]) => [getObjectId(map), key]).filter(([id, key]) => id && key.length < 1000)
    .map(([id, key]) => ({ id, key, made: parseInt(id) }))
    .sort((a, b) => b.made - a.made || (a.id === b.id ? (a.key < b.key ? 1 : -1) : a.id < b.id ? 1 : -1))
}

/**
 * Splits the values of a document that is about to receive `message`, if the message is large. A key is put next to each of
 * the places in one transaction, which is then rolled back: the document stays as it was, and so do the splits.
 */
export function splitValues(doc, message) {
  if (message.length < LARGE_MESSAGE) return
  const backend = getBackend(doc), { numChanges } = backend.stats()
  if (numChanges - splitAt.get(backend) < SPLIT_AGAIN) return
  splitAt.set(backend, numChanges)
  try {
    for (const { id, key } of places(doc)) backend.put(id, `${key}\0`, 0, 'int')
  } catch (error) {
    // WebAssembly ran out of memory: the document is damaged, and must not be used again.
    if (error instanceof WebAssembly.RuntimeError) throw error
  }
  backend.rollback()
}
