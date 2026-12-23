// The handle pattern mirrors mentionedActors in lib/workspace-commands.js.
export const HANDLE = /@([A-Za-z][A-Za-z0-9_-]*)/g
export const EMAIL_LOCAL = /[A-Za-z0-9._%+-]/
const HANDLE_CHAR = /[A-Za-z0-9_-]/

// Typed handles with no matching Actor, in first-seen order. While the
// textarea is focused, a handle at the very end of the text may still be
// half-typed, so it is not reported until a terminator follows or focus is lost.
export function unmatchedHandles(text, actors, { focused = false } = {}) {
  const known = new Set(Object.values(actors ?? {}).map(actor => String(actor.handle).toLowerCase()))
  const source = String(text ?? '')
  const seen = new Set()
  const result = []
  for (const match of source.matchAll(HANDLE)) {
    const before = source[match.index - 1]
    if (before && EMAIL_LOCAL.test(before)) continue
    const next = source[match.index + match[0].length]
    if (next === undefined ? focused : HANDLE_CHAR.test(next)) continue
    const key = match[1].toLowerCase()
    if (known.has(key) || seen.has(key)) continue
    seen.add(key)
    result.push(match[1])
  }
  return result
}
