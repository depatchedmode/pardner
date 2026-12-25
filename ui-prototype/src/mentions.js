// Mention helpers for the comment composer and rendered comments.
import { EMAIL_LOCAL, HANDLE } from '../../shared/mentions.js'

export { unmatchedHandles } from '../../shared/mentions.js'

export function mentionHint(handles) {
  if (!handles?.length) return null
  const tagged = handles.map(handle => `@${handle}`)
  const list = tagged.length === 1 ? tagged[0] : `${tagged.slice(0, -1).join(', ')} and ${tagged.at(-1)}`
  return `${list} ${tagged.length === 1 ? 'matches' : 'match'} no Actor and won't notify anyone.`
}

const SKIP = new Set(['code', 'inlineCode', 'link', 'linkReference', 'definition', 'html', 'image', 'imageReference'])

// Remark plugin factory. deliveredHandles is a Set of lowercase handles, or a
// Map of lowercase handle -> label used in the "Notified {label}" title.
export function remarkMentionChips(deliveredHandles) {
  const labelFor = handle => (typeof deliveredHandles?.get === 'function' ? deliveredHandles.get(handle) : undefined) ?? `@${handle}`
  const delivered = handle => deliveredHandles?.has?.(handle) ?? false

  function split(value) {
    const nodes = []
    let last = 0
    for (const match of value.matchAll(HANDLE)) {
      const before = value[match.index - 1]
      const key = match[1].toLowerCase()
      if ((before && EMAIL_LOCAL.test(before)) || !delivered(key)) continue
      if (match.index > last) nodes.push({ type: 'text', value: value.slice(last, match.index) })
      nodes.push({
        type: 'mention',
        data: { hName: 'span', hProperties: { className: ['mention'], title: `Notified ${labelFor(key)}` } },
        children: [{ type: 'text', value: match[0] }],
      })
      last = match.index + match[0].length
    }
    if (!nodes.length) return null
    if (last < value.length) nodes.push({ type: 'text', value: value.slice(last) })
    return nodes
  }

  function walk(node) {
    if (!node.children || SKIP.has(node.type)) return
    node.children = node.children.flatMap(child => {
      if (child.type !== 'text') {
        walk(child)
        return [child]
      }
      return split(child.value) ?? [child]
    })
  }

  return () => walk
}
