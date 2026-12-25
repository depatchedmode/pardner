// A board update as the service sends it to a page that asks for changes (`changes=1`): the whole board, except that
// each collection below holds only the records that differ from the update before it, and `changes` names the board it
// follows and the records that are gone. The page keeps every other record, so one comment on a large board costs one
// comment, not the board.

/** The board's large collections, each keyed by record ID. Everything else is sent whole. */
export const CHANGED_COLLECTIONS = ['tasks', 'comments', 'mentions', 'readReceipts']
const isMap = value => value !== null && typeof value === 'object' && !Array.isArray(value)

/**
 * `doc` as changes since `shown`, the board sent before it, or null when most of it differs and it is sent whole. A
 * record is unchanged when it is the same object (lib/workspace.js snapshot `since`); any other is sent.
 */
export function boardChanges(shown, doc) {
  const partial = { ...doc }, gone = {}
  let sent = 0, total = 0
  for (const name of CHANGED_COLLECTIONS) {
    const before = shown[name], ids = Object.keys(doc[name])
    const changed = ids.filter(id => !Object.hasOwn(before, id) || before[id] !== doc[name][id])
    partial[name] = Object.fromEntries(changed.map(id => [id, doc[name][id]]))
    const missing = Object.keys(before).filter(id => !Object.hasOwn(doc[name], id))
    if (missing.length) gone[name] = missing
    sent += changed.length + missing.length
    total += ids.length
  }
  return sent * 2 > total ? null : { doc: partial, changes: { from: shown.heads, gone } }
}

/** The whole board after `message`, given the one before it from the same socket, or null when it does not follow that one. */
export function withBoardChanges(shown, { doc, changes }) {
  if (!changes) return doc
  if (!shown || !isMap(doc) || !Array.isArray(changes.from) || changes.from.join() !== shown.heads?.join()) return null
  const next = { ...doc }
  for (const name of CHANGED_COLLECTIONS) {
    // No prototype, so an ID such as __proto__ is only a key.
    next[name] = Object.assign(Object.create(null), shown[name], doc[name])
    for (const id of changes.gone?.[name] ?? []) delete next[name][id]
  }
  return next
}
