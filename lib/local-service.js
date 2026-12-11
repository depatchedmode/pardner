import { mkdir, open, readFile, readdir } from 'node:fs/promises'
import { randomBytes } from 'node:crypto'
import { join } from 'node:path'
import AutomergeSyncServer from '../automerge-sync-server.js'
import { ACTOR_CREDENTIAL_KEY_FILE } from './actor-token.js'
import { WorkspaceRuntime } from './workspace-runtime.js'
import { atomicWrite } from './atomic-file.js'
import { requireValue } from './workspace-schema.js'
import { DEFAULT_HTTP_PORT, DEFAULT_WS_PORT } from './sync-protocol.js'

/** Settings of the retired hand-run hub and replica roles; other machines now join through the client. */
const RETIRED = ['PARDNER_ROLE', 'PARDNER_HUB_URL', 'PARDNER_HUB_WS_URL', 'PARDNER_HUB_TOKEN', 'PARDNER_REPLICA_ID', 'PARDNER_REPLICA_TOKEN', 'PARDNER_REPLICA_CREDENTIALS']
export const STANDALONE_NOTE = 'This is the standalone agent and integration service: one project on this computer, for agents and scripts, '
  + 'with its own data. It serves no other machine. To host a project for others or join one, use the client (pardner up); '
  + 'the client keeps its own projects, so this service’s tasks do not appear there.'

async function readOptional(path) {
  try { return JSON.parse(await readFile(path, 'utf8')) } catch (error) {
    if (error.code === 'ENOENT') return {}
    throw error
  }
}

async function actorCredentialKey(directory, create) {
  const path = join(directory, ACTOR_CREDENTIAL_KEY_FILE)
  try {
    const saved = (await readFile(path, 'utf8')).trim()
    requireValue(/^[a-f0-9]{64}$/.test(saved), 'The standalone Actor credential key is invalid', 'INVALID_CREDENTIAL_KEY')
    return saved
  } catch (error) {
    if (error.code !== 'ENOENT') throw error
  }
  if (!create) {
    // Credentials issued from a lost key cannot be checked. Data from before Actor credentials has no key to restore.
    const issued = await readdir(join(directory, 'actor-credentials')).then(() => true, error => {
      if (error.code === 'ENOENT') return false
      throw error
    })
    requireValue(!issued, 'The standalone Actor credential key is missing; restore actor-credential.key with this service data', 'MISSING_CREDENTIAL_KEY')
    requireValue(false, 'This standalone data directory was made by an earlier Pardner version, before per-Actor credentials, and is left unchanged; '
      + 'start pardner serve with a new data directory', 'INCOMPATIBLE_SCHEMA')
  }
  const created = randomBytes(32).toString('hex')
  await mkdir(directory, { recursive: true })
  let handle
  try {
    handle = await open(path, 'wx', 0o600)
    await handle.writeFile(created)
    await handle.sync()
    return created
  } catch (error) {
    if (error.code === 'EEXIST') return actorCredentialKey(directory, false)
    throw error
  } finally {
    await handle?.close()
  }
}

export async function startLocalService({ directory, flags = {}, env = process.env }) {
  const retired = RETIRED.filter(name => env[name] !== undefined)
  requireValue(!flags.role && !retired.length, `pardner serve no longer hosts a project for other machines or joins one${retired.length ? ` (${retired.join(', ')} is set)` : ''}. `
    + 'Machines sync only through the client, with their machine keys: run pardner up, then create a project or join one with an invitation.', 'RETIRED_OPTION')
  const saved = await readOptional(join(directory, 'connection.json'))
  const manifest = await readOptional(join(directory, 'workspace.json'))
  requireValue(!manifest.role || manifest.role === 'hub', 'This directory holds a hand-run replica made by an earlier Pardner version and is left unchanged. '
    + 'Join the project through the client instead (pardner up, then an invitation).', 'ROLE_MISMATCH')
  const token = flags.token ?? env.PARDNER_API_TOKEN ?? saved.token ?? randomBytes(32).toString('hex')
  const credentialKey = await actorCredentialKey(directory, Object.keys(manifest).length === 0)
  const server = new AutomergeSyncServer({
    store: new WorkspaceRuntime({ directory, role: 'hub' }),
    apiToken: token, actorCredentials: true, actorCredentialKey: credentialKey, env,
    httpPort: flags['http-port'] ?? env.PARDNER_HTTP_PORT ?? saved.httpPort ?? DEFAULT_HTTP_PORT,
    wsPort: flags['ws-port'] ?? env.PARDNER_WS_PORT ?? saved.wsPort ?? DEFAULT_WS_PORT,
    logger: { log: console.error, warn: console.error, error: console.error },
  })
  try {
    await server.start()
    const host = ['0.0.0.0', '::'].includes(server.host) ? '127.0.0.1' : server.host
    const connection = { httpUrl: `http://${host}:${server.httpPort}`, wsUrl: `ws://${host}:${server.wsPort}`,
      httpPort: server.httpPort, wsPort: server.wsPort, token }
    await atomicWrite(join(directory, 'connection.json'), JSON.stringify(connection, null, 2))
    let stopping = false
    const stop = async () => {
      if (stopping) return
      stopping = true
      process.off('SIGINT', stop)
      process.off('SIGTERM', stop)
      try { await server.stop() } catch (error) { console.error(error); process.exitCode = 1 }
    }
    process.on('SIGINT', stop)
    process.on('SIGTERM', stop)
    return { serving: true, mode: 'standalone', workspaceId: server.store.manifest.workspaceId,
      httpUrl: connection.httpUrl, wsUrl: connection.wsUrl, note: STANDALONE_NOTE }
  } catch (error) {
    await server.stop().catch(() => {})
    throw error
  }
}
