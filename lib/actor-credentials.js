import { readFile, readdir } from 'node:fs/promises'
import { join } from 'node:path'
import { ACTOR_CREDENTIAL_KEY_FILE, createActorToken } from './actor-token.js'
import { atomicWrite } from './atomic-file.js'
import { identifier, requireValue } from './workspace-schema.js'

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

async function bootstrapCredential(connection, actorId) {
  let entries
  try { entries = await readdir(join(connection.directory, 'actor-credentials')) } catch (error) {
    if (error.code !== 'ENOENT') throw error
    entries = []
  }
  requireValue(entries.length === 0, `No stored credential for Actor ${actorId}`, 'AUTH_REQUIRED')
  const key = (await readFile(join(connection.directory, ACTOR_CREDENTIAL_KEY_FILE), 'utf8')).trim()
  const manifest = JSON.parse(await readFile(join(connection.directory, 'workspace.json'), 'utf8'))
  requireValue(/^[a-f0-9]{64}$/.test(key) && typeof manifest.workspaceId === 'string', 'Standalone Actor credential state is invalid', 'INVALID_CREDENTIAL_KEY')
  return { ...connection, token: createActorToken(key, manifest.workspaceId, actorId), actorId }
}

export async function bindActorCredential(connection, actorId, { bootstrap = false } = {}) {
  if (!connection.useStoredActorCredentials || !actorId) return connection
  const credential = await readActorCredential(connection.directory, actorId)
  if (!credential) return bootstrap ? bootstrapCredential(connection, actorId) : connection
  return { ...connection, token: credential.token, actorId: credential.actorId }
}
