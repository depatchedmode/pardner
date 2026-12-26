import { readFile, readdir } from 'node:fs/promises'
import { join } from 'node:path'
import { atomicWrite } from './atomic-file.js'
import { identifier, requireValue } from './schema-primitives.js'

export function actorCredentialPath(directory, actorId) {
  return join(directory, 'actor-credentials', `${identifier(actorId, 'Actor credential ID')}.json`)
}

export async function readActorCredential(directory, actorId) {
  let credential
  try { credential = JSON.parse(await readFile(actorCredentialPath(directory, actorId), 'utf8')) } catch (error) {
    if (error.code === 'ENOENT') return null
    throw error
  }
  requireValue(credential?.actorId === actorId && typeof credential.token === 'string' && credential.token,
    `Invalid credential for Actor ${actorId}`, 'INVALID_ARGUMENT')
  return credential
}

export async function resolveStoredActorId(directory, selected) {
  if (!selected) return selected
  const direct = await readActorCredential(directory, selected)
  if (direct) return direct.actorId
  let entries
  try { entries = await readdir(join(directory, 'actor-credentials')) } catch (error) {
    if (error.code === 'ENOENT') return selected
    throw error
  }
  const handle = selected.toLowerCase()
  for (const entry of entries) {
    if (!entry.endsWith('.json')) continue
    const credential = JSON.parse(await readFile(join(directory, 'actor-credentials', entry), 'utf8'))
    if (credential?.handle === handle) return credential.actorId
  }
  return selected
}

export async function saveActorCredential(directory, credential) {
  requireValue(credential && typeof credential.actorId === 'string' && typeof credential.token === 'string' && credential.token,
    'Actor credential is incomplete', 'INVALID_ARGUMENT')
  const path = actorCredentialPath(directory, credential.actorId)
  await atomicWrite(path, JSON.stringify(credential, null, 2))
  return path
}

export async function saveActorCredentialFile(path, credential) {
  requireValue(credential && typeof credential.actorId === 'string' && typeof credential.token === 'string' && credential.token,
    'Actor credential is incomplete', 'INVALID_ARGUMENT')
  await atomicWrite(path, JSON.stringify(credential, null, 2))
  return path
}

/** Uses the selected Actor's stored credential in place of the service credential, when one is stored. */
export async function bindActorCredential(connection, actorId) {
  if (!connection.useStoredActorCredentials || !actorId) return connection
  const credential = await readActorCredential(connection.directory, actorId)
  if (!credential) return connection
  return { ...connection, token: credential.token, actorId: credential.actorId }
}
