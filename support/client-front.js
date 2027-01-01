import { createServer } from 'node:http'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { CLIENT_API } from '../lib/client-identity.js'
import { workspaceProxy } from '../lib/client-proxy.js'
import { atomicWrite } from '../lib/atomic-file.js'
import { requestJson } from '../lib/sync-client.js'

const FRONT_FILE = 'client-front.json'

/**
 * Test-only: what the client puts in front of one project service, for the board commands of any Actor. Requests pass
 * through the product's own proxy (lib/client-proxy.js), which binds each to the Actor of its credential. A test gets
 * an Actor without enrolling a person and an agent for it. `directory` receives the credentials (agentGrant).
 */
export async function startClientFront(server, directory, { port = 0 } = {}) {
  const upstream = `http://127.0.0.1:${server.httpPort}`
  const project = { id: server.store.manifest.workspaceId, role: 'hub', people: {}, internalToken: server.apiToken }
  const client = {
    binding: (_project, { actorId }) => ({ projectId: project.id, actorId }), project: () => project, actors: () => ({}), localAdmission: async () => {},
    registry: { machineKey: server.store.machineKey, read: () => ({ device: { name: 'Test machine' } }) },
    runtime: async () => ({ connection: { httpPort: server.httpPort }, request: (path, body) => requestJson(upstream, path, { token: server.apiToken,
      ...(body === undefined ? {} : { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }) }) }),
  }
  const base = `${CLIENT_API}/projects/${project.id}`
  const answer = async (req, signal) => {
    const url = new URL(req.url, upstream)
    const [, actorId] = /^Bearer actor:(.+)$/.exec(req.headers.authorization ?? '') ?? []
    if (!actorId) throw Object.assign(new Error('Unauthorized'), { code: 'AUTH_REQUIRED', status: 401 })
    if (url.pathname === `${base}/reach`) {
      const { doc } = await requestJson(upstream, '/automerge/doc?part=actors', { token: server.apiToken })
      return { actors: Object.values(doc.actors), observedAt: Date.now() }
    }
    url.pathname = url.pathname.replace(`${base}/api`, '')
    const chunks = []
    for await (const chunk of req) chunks.push(chunk)
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : undefined
    return workspaceProxy(client, project, { kind: 'agent', actorId }, req.method, url, body, null, signal)
  }
  const front = createServer(async (req, res) => {
    const controller = new AbortController()
    res.once('close', () => controller.abort())
    const send = (status, value) => {
      const body = JSON.stringify(value)
      if (!res.destroyed) res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body), Connection: 'close' }).end(body)
    }
    try { send(200, await answer(req, controller.signal)) } catch (error) {
      send(error.status ?? 400, { code: error.code ?? 'INTERNAL_ERROR', error: error.message, details: error.details ?? null })
    }
  })
  await new Promise((resolve, reject) => { front.once('error', reject); front.listen(port, '127.0.0.1', resolve) })
  front.unref() // A test that ends without closing it can still exit.
  const url = `http://127.0.0.1:${front.address().port}`, apiBase = `${url}${base}/api`
  await atomicWrite(join(directory, FRONT_FILE), JSON.stringify({ apiBase }))
  return { url, apiBase, port: front.address().port, close: () => new Promise(resolve => { front.close(resolve); front.closeAllConnections() }) }
}

/** The options that run a board command as `actorId` at the front whose credentials are in `directory`, or none when it has none. */
export async function agentGrant(directory, actorId, { apiBase } = {}) {
  if (!apiBase) {
    try { ({ apiBase } = JSON.parse(readFileSync(join(directory, FRONT_FILE), 'utf8'))) } catch (error) {
      if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return []
      throw error
    }
  }
  const file = join(directory, 'agent-grants', `${actorId}-${new URL(apiBase).port}.json`)
  await atomicWrite(file, JSON.stringify({ token: `actor:${actorId}`, actorId, apiBase }))
  return ['--token-file', file]
}
