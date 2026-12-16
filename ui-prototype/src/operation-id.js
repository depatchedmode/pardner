export function createOperationId() {
  if (typeof crypto.randomUUID === 'function') return crypto.randomUUID()
  const bytes = crypto.getRandomValues(new Uint8Array(16))
  return Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('')
}

// lib/workspace-schema.js canonical, for the plain JSON a request carries.
const canonical = value => Array.isArray(value) ? `[${value.map(canonical).join(',')}]`
  : value && typeof value === 'object' ? `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${canonical(value[key])}`).join(',')}}`
    : JSON.stringify(value)

const sha256 = async text => Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text))),
  byte => byte.toString(16).padStart(2, '0')).join('')

/**
 * The IDs the board gives a request (lib/operation-identity.js): its stored operation ID, which covers its type, Actor
 * and payload, and the ID of the task a create makes. Null where the browser has no SHA-256 (outside a secure context).
 */
export async function boardIds({ operationId, type, actorId, payload }) {
  if (!globalThis.crypto?.subtle) return null
  const fingerprint = await sha256(canonical(JSON.parse(JSON.stringify({ type, actorId, payload }))))
  const stored = `op-${await sha256(canonical([operationId, fingerprint]))}`
  return { operationId: stored, taskId: `task-${(await sha256(stored)).slice(0, 24)}` }
}
