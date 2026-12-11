import crypto from 'node:crypto'

const PREFIX = 'pardner-actor-v1'
/** The standalone service's private signing key, beside its workspace data. */
export const ACTOR_CREDENTIAL_KEY_FILE = 'actor-credential.key'

export function createActorToken(key, workspaceId, actorId) {
  const encoded = Buffer.from(actorId, 'utf8').toString('base64url')
  const signature = crypto.createHmac('sha256', key).update(`${workspaceId}\0${actorId}`).digest('base64url')
  return `${PREFIX}.${encoded}.${signature}`
}

export function actorFromToken(key, workspaceId, token) {
  if (typeof token !== 'string') return null
  const [prefix, encoded, signature, extra] = token.split('.')
  if (prefix !== PREFIX || !encoded || !signature || extra !== undefined) return null
  try {
    const actorId = Buffer.from(encoded, 'base64url').toString('utf8')
    if (!actorId || Buffer.from(actorId, 'utf8').toString('base64url') !== encoded) return null
    const supplied = Buffer.from(signature, 'base64url')
    const expected = Buffer.from(createActorToken(key, workspaceId, actorId).split('.').at(-1), 'base64url')
    return supplied.length === expected.length && crypto.timingSafeEqual(supplied, expected) ? actorId : null
  } catch {
    return null
  }
}
