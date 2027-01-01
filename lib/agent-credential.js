import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { CLIENT_API } from './client-identity.js'
import { requireValue } from './workspace-schema.js'

const CLIENT_PROJECT_API = new RegExp(`^(.*${CLIENT_API})/projects/([^/]+)/api/?$`)

/**
 * An agent's private credential, as `pardner client agent-grant` writes it: the client and project it is for, the
 * Actor it acts as, and its token. Every board command gets all four from this one file.
 */
export async function agentCredential(path) {
  const file = resolve(path)
  let grant
  try { grant = JSON.parse(await readFile(file, 'utf8')) } catch (error) {
    if (!(error instanceof SyntaxError)) throw error
  }
  const named = typeof grant?.apiBase === 'string' ? CLIENT_PROJECT_API.exec(grant.apiBase) : null
  requireValue(named && [grant.token, grant.actorId].every(value => typeof value === 'string' && value),
    `${file} is not an agent credential. Write a new one with pardner client agent-grant --project ID --output-file ${file}.`)
  return { file, token: grant.token, actorId: grant.actorId, url: grant.apiBase, clientUrl: named[1], projectId: decodeURIComponent(named[2]) }
}

/** Refuses a command that needs the board and was given no credential. */
export function requireCredential(credential) {
  requireValue(credential, 'Supply --token-file FILE, an agent’s private credential. Write one with pardner client agent-grant --project ID --output-file FILE.', 'NO_CONNECTION')
  return credential
}
