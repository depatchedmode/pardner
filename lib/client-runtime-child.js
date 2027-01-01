import AutomergeSyncServer from '../automerge-sync-server.js'
import { readsActivityPart } from './board-part.js'
import { machineKeyFromPem } from './machine-key.js'
import { shownTasks } from './work-read.js'
import { WorkspaceRuntime } from './workspace-runtime.js'

let server
let queue = Promise.resolve()
let stopping = false
let starting = false, cancelled = false
/**
 * Requests run one at a time, so a stop would otherwise wait behind a start, and a joining replica's start runs its
 * whole first download (#306). Stopping cancels such a start instead: its download ends, the start fails, and its
 * directory lease is released before the stop itself runs.
 */
function cancelStart() {
  if (!starting) return
  cancelled = true
  server?.store.stopController.abort()
}
/** The client is gone: nobody is left to answer, and the next one needs this directory's lease. */
async function stop() {
  if (stopping) return
  stopping = true
  cancelStart()
  await queue.catch(() => {})
  await server?.stop()
  if (process.connected) process.disconnect()
}
async function start({ directory, project, runtimeOptions = {}, machine = {} }) {
  if (project.role === 'hub' && !project.genesis) throw Object.assign(new Error('Project has no signed genesis'), { code: 'INVALID_GENESIS' })
  if (!machine.key) throw Object.assign(new Error('The client did not supply its machine key'), { code: 'MACHINE_KEY_UNAVAILABLE' })
  const store = new WorkspaceRuntime({ directory, role: project.role, actors: project.initialActors, genesis: project.genesis,
    machineKey: machineKeyFromPem(machine.key), projectId: project.id ?? project.genesis?.projectId,
    hubUrl: project.hubUrl, hubWsUrl: project.hubWsUrl, expectedHubId: project.expectedHubId, joining: project.state === 'starting',
    hubOrigin: machine.hubOrigin,
    attribution: { catchUpMs: runtimeOptions.attribution?.catchUpMs },
    compactionIdleMs: runtimeOptions.compactionIdleMs })
  // The parent follows a first download's progress while the start runs (lib/client-runtime.js).
  store.on('hub-route', () => process.send?.({ event: 'hub-route' }))
  store.on('first-download', status => process.send?.({ event: 'first-download', status }))
  server = new AutomergeSyncServer({ store, apiToken: project.internalToken,
    nativeToken: project.internalSocketToken, machineRoutes: machine.routes ?? { http: [], ws: [] },
    logger: { log() {}, warn() {}, error() {} } })
  if (cancelled) store.stopController.abort()
  await server.start()
  if (project.id && project.id !== store.manifest.workspaceId) throw Object.assign(new Error('Project identity mismatch'), { code: 'WORKSPACE_MISMATCH' })
  return { workspaceId: store.manifest.workspaceId, httpPort: server.httpPort, wsPort: server.wsPort }
}
process.on('disconnect', () => { stop().catch(() => { process.exitCode = 1 }) })
/**
 * The queue answers one message at a time, in order. A message that waits for another computer would hold every save
 * and read behind it, and a stop, so it runs outside: `repoint` probes a hub and commits its route synchronously after
 * checking the current note and prior route again.
 */
process.on('message', message => {
  if (message.method === 'stop') cancelStart()
  const work = async () => {
    const { id, method, value } = message
    try {
      let result
      if (method === 'start') {
        starting = true
        try { result = await start(value) } finally { starting = false }
      } else if (method === 'request') {
        const signal = AbortSignal.timeout(15000)
        const response = await fetch(`http://127.0.0.1:${server.httpPort}${value.path}`, {
          method: value.body === undefined ? 'GET' : 'POST', signal,
          headers: { Authorization: `Bearer ${server.apiToken}`, 'Content-Type': 'application/json', ...value.headers },
          ...(value.body === undefined ? {} : { body: JSON.stringify(value.body) }) })
        result = await response.json()
        if (!response.ok) throw Object.assign(new Error(result.error), { code: result.code, details: result.details })
      } else if (method === 'record-ids') {
        result = server.store.records.all().map(({ recordId }) => ({ recordId }))
      } else if (method === 'membership-with') {
        // Who is a member and who was removed, were these records saved too: all a signed session asks.
        const { machines, removedMachines } = server.store.records.membershipWith(value)
        result = { machines: machines.map(({ id, publicKey }) => ({ id, publicKey })), removedMachines }
      } else if (method === 'membership-proof') {
        server.store.checkHubRoute()
        if (server.store.hubRoutes.version() !== value.version) throw Object.assign(new Error('Hub route changed'), { code: 'HUB_UNAVAILABLE' })
        result = server.store.learnRemoval(value.records)
      } else if (method === 'hub-notes') {
        const routes = server.store.hubRoutes
        result = { ...server.store.hubNotes.view(), renewalError: server.store.hubPublisher?.error ?? null,
          ...(routes ? { contact: routes.snapshot(), moveError: routes.error ?? null } : {}) }
      } else if (method === 'repoint') {
        result = await server.store.hubRoutes.move({ ...value, manual: true })
      } else if (method === 'prepare-hub-note') {
        result = server.store.hubPublisher.prepare(value)
      } else if (method === 'publish-hub-note') {
        result = await server.store.publishHubNote(value)
      } else if (method === 'check-hub-route') {
        server.store.checkHubRoute()
        const routes = server.store.hubRoutes
        if (value !== undefined && routes.version() !== value) throw Object.assign(new Error('Hub route changed'), { code: 'HUB_UNAVAILABLE' })
        result = { route: routes.current, hubUrl: server.store.hubUrl, version: routes.version() }
      } else if (method === 'removal-records') {
        result = server.notMember(value).details?.records ?? []
      } else if (method === 'enrollment-membership') {
        result = { records: server.store.records.all(), membership: server.store.membership() }
      } else if (method === 'actor-registration') {
        // Enrollment only needs the Actor and the local save state, not the full board and Activity history.
        result = { registered: server.store.workspace.actors().some(actor => actor.id === value),
          savedLocally: server.store.status().savedLocally }
      } else if (method === 'shown-tasks') {
        result = shownTasks(server.store.workspace, value)
      } else if (method === 'reach') {
        result = { hubConnected: server.store.status().hubConnected,
          actors: server.store.workspace.actors().map(({ id, handle, displayName }) => ({ id, handle, displayName })) }
      } else if (method === 'stop') {
        result = {}; stopping = true; await server?.stop()
      }
      else throw new Error('Unknown runtime command')
      if (process.connected) process.send?.({ id, result })
      if (method === 'stop') process.disconnect?.()
    } catch (error) {
      // Child failures carry string codes only; a fetch timeout is a retryable runtime timeout, not a bare DOMException code.
      const code = typeof error.code === 'string' ? error.code : error.name === 'TimeoutError' ? 'RUNTIME_TIMEOUT' : 'RUNTIME_FAILED'
      if (process.connected) process.send?.({ id, error: { code, message: error.message, details: error.details } })
    }
  }
  // Activity may wait for its index, and a route probe waits for a hub: neither holds the queue.
  if (message.method === 'repoint' || (message.method === 'request' && readsActivityPart(message.value.path))) void work()
  else queue = queue.then(work, work)
})
