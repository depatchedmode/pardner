import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { CLIENT_API } from './client-identity.js'
import { requireValue } from './workspace-schema.js'

const PROJECT_API = new RegExp(`^${CLIENT_API}/projects/([\\w-]+)/api/?$`)
const NO_CREDENTIAL = 'Supply --token-file FILE, an agent’s private credential. Write one with pardner client agent-grant --project ID --output-file FILE.'

/** The client and project that `apiBase` names, or null unless it is a plain HTTP address of a client project. */
function clientProject(apiBase) {
  const url = typeof apiBase === 'string' ? URL.parse(apiBase) : null
  if (!['http:', 'https:'].includes(url?.protocol) || url.username || url.password || url.search || url.hash) return null
  const projectId = PROJECT_API.exec(url.pathname)?.[1]
  const clientUrl = `${url.origin}${CLIENT_API}`
  return projectId ? { url: `${clientUrl}/projects/${projectId}/api`, clientUrl, projectId } : null
}

/**
 * An agent's private credential, as `pardner client agent-grant` writes it: the client and project it is for, the
 * Actor it acts as, and its token. Every board command gets all four from this one file.
 */
export async function agentCredential(path) {
  requireValue(path, NO_CREDENTIAL, 'NO_CONNECTION')
  const file = resolve(path)
  let grant
  try { grant = JSON.parse(await readFile(file, 'utf8')) } catch (error) {
    if (!(error instanceof SyntaxError)) throw error
  }
  const project = clientProject(grant?.apiBase)
  // The token goes into an HTTP header, so it is printable ASCII without spaces.
  requireValue(project && typeof grant.token === 'string' && /^[!-~]+$/.test(grant.token) && typeof grant.actorId === 'string' && grant.actorId,
    `${file} is not an agent credential. Write a new one with pardner client agent-grant --project ID --output-file ${file}.`)
  return { file, token: grant.token, actorId: grant.actorId, ...project }
}

/** Refuses a command that needs the board and was given no credential. */
export function requireCredential(credential) {
  requireValue(credential, NO_CREDENTIAL, 'NO_CONNECTION')
  return credential
}
