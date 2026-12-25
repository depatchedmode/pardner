import { readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { resolve, join } from 'node:path'
import { defaultHttpUrl } from './sync-protocol.js'
import { requireValue } from './workspace-rules.js'

/** Reads a private credential file: the JSON written by client agent-grant, or a file holding only a token. */
async function tokenFile(path) {
  const text = (await readFile(resolve(path), 'utf8')).trim()
  requireValue(text, '--token-file is empty')
  if (!text.startsWith('{')) return { token: text }
  let grant
  try { grant = JSON.parse(text) } catch { throw Object.assign(new Error('--token-file must be valid JSON'), { code: 'INVALID_ARGUMENT' }) }
  requireValue(typeof grant.token === 'string' && grant.token, '--token-file JSON must contain a token')
  return { token: grant.token, actorId: grant.actorId, apiBase: grant.apiBase }
}

/** The standalone service's data directory: --data, otherwise PARDNER_DATA_DIR, otherwise ./.pardner. */
export const standaloneDirectory = (flags, env) => resolve(flags.data ?? env.PARDNER_DATA_DIR ?? '.pardner')

/** The desktop client's data directory when --data names none. */
export const defaultClientDirectory = () => join(homedir(), '.pardner', 'client')

/** Resolve a workspace service connection from flags (including --token-file), env, and connection.json. */
export async function localConnection(flags, env) {
  const directory = standaloneDirectory(flags, env)
  requireValue(!(flags.token && flags['token-file']), 'Supply --token or --token-file, not both')
  const credential = flags['token-file'] ? await tokenFile(flags['token-file']) : {}
  const connectionFile = join(directory, 'connection.json')
  let saved = null
  try { saved = JSON.parse(await readFile(connectionFile, 'utf8')) } catch (error) {
    if (error.code !== 'ENOENT') throw error
  }
  // An explicit URL or token is a chosen target. The default port is not: calling it without
  // connection.json is how a wrong directory used to surface as Unauthorized.
  const explicitUrl = flags.server ?? credential.apiBase ?? env.PARDNER_LOCAL_URL ?? env.PARDNER_SYNC_SERVER
  const explicitToken = credential.token ?? flags.token ?? env.PARDNER_API_TOKEN
  return {
    directory, connectionFile: saved ? connectionFile : null,
    explicitUrl: explicitUrl !== undefined, explicitToken: explicitToken !== undefined,
    url: explicitUrl ?? saved?.httpUrl ?? defaultHttpUrl(env),
    token: explicitToken ?? saved?.token, actorId: credential.actorId,
    tokenFile: flags['token-file'] ? resolve(flags['token-file']) : null,
    // When the token would come from this directory, the CLI uses the selected Actor's own credential from it instead.
    useStoredActorCredentials: saved !== null && explicitToken === undefined,
  }
}

/** Names a missing connection.json before a command contacts a service with no credential and no chosen URL. */
export function requireLocalConnection(connection) {
  requireValue(connection.connectionFile || connection.explicitUrl || connection.explicitToken,
    `No connection.json in ${connection.directory}. Pass --data <dir> or set PARDNER_DATA_DIR to the directory used by \`pardner serve\`. Starting a service in this directory would create a separate workspace.`,
    'NO_CONNECTION')
  return connection
}
