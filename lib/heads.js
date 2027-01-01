/** Compare Automerge head arrays the same way across persistence and sync-ack. */
export function sameHeads(left, right) {
  return JSON.stringify(left ?? null) === JSON.stringify(right ?? null)
}

const HASH = /^[a-f0-9]{64}$/, MAX_HEADS = 10000

/** Whether `value`, from another machine, is a list of change hashes. Automerge throws a bare string for one that is not. */
export const isHeads = value => Array.isArray(value) && value.length <= MAX_HEADS && value.every(hash => typeof hash === 'string' && HASH.test(hash))
