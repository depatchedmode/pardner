import AutomergeSyncServer from '../automerge-sync-server.js'
import { machineKeyFromPem } from './machine-key.js'
import { WorkspaceRuntime } from './workspace-runtime.js'

let server
/**
 * Control pane options from the parent's start message. They are plain data; a test may name a module whose
 * `createTransport()` supplies the Cursor Cloud transport, since a transport object cannot cross the IPC channel.
 */
async function controlOptions(control = {}) {
  if (control === false || !control.cloud?.transportModule) return control
  const { transportModule, ...cloud } = control.cloud
  return { ...control, cloud: { ...cloud, transport: (await import(transportModule)).createTransport() } }
}
let queue = Promise.resolve()
let started = false
let stopping = false
let starting = false, cancelled = false
let stopPromise = null
const inFlight = new Set()
/**
 * Lifecycle commands (`start`, `stop`) serialize on `queue`, while `request` and other runtime calls run concurrently
 * once started so a slow loopback/Control request cannot block unrelated board reads, writes, or status checks.
 * A joining replica's start runs its whole first download (#306); stopping cancels it so its directory lease is
 * released before shutdown runs, and drains all admitted in-flight requests before stopping the server.
 */
function cancelStart() {
  if (!starting) return
  cancelled = true
  server?.store.stopController.abort()
}
function stopServer() {
  stopPromise ??= (async () => {
    stopping = true
    cancelStart()
    await Promise.allSettled(inFlight)
    await server?.stop()
  })()
  return stopPromise
}
async function stop() {
  stopping = true
  cancelStart()
  await queue.catch(() => {})
  await stopServer()
  if (process.connected) process.disconnect()
}
async function start({ directory, project, runtimeOptions = {}, machine = {} }) {
  // A client hub's genesis is signed by the client's machine key; only the standalone service signs its own.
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
  server = new AutomergeSyncServer({ store, apiToken: project.internalToken, env: {}, host: '127.0.0.1', httpPort: 0, wsPort: 0,
    nativeToken: project.internalSocketToken, machineRoutes: machine.routes ?? { http: [], ws: [] }, control: await controlOptions(runtimeOptions.control),
    logger: { log() {}, warn() {}, error() {} } })
  if (cancelled) store.stopController.abort()
  await server.start()
  if (project.id && project.id !== store.manifest.workspaceId) throw Object.assign(new Error('Project identity mismatch'), { code: 'WORKSPACE_MISMATCH' })
  return { workspaceId: store.manifest.workspaceId, httpPort: server.httpPort, wsPort: server.wsPort }
}
process.on('disconnect', () => { stop().catch(() => { process.exitCode = 1 }) })
process.on('message', message => {
  const { id, method, value } = message
  if (method === 'stop') {
    stopping = true
    cancelStart()
  }
  const sendError = error => {
    // Child failures carry string codes only; a fetch timeout is a retryable runtime timeout, not a bare DOMException code.
    const code = typeof error.code === 'string' ? error.code : error.name === 'TimeoutError' ? 'RUNTIME_TIMEOUT' : 'RUNTIME_FAILED'
    if (process.connected) process.send?.({ id, error: { code, message: error.message, details: error.details } })
  }
  const work = async () => {
    try {
      let result
      if (method === 'start') {
        if (stopping) throw Object.assign(new Error('The service is stopping'), { code: 'SERVICE_STOPPING' })
        starting = true
        try {
          result = await start(value)
          started = true
        } finally { starting = false }
      } else if (method === 'request') {
        // Control routes may wait on several sequential T3 calls (10s each); both stay under the parent's 30s IPC timeout.
        const timeout = value.path.startsWith('/pardner/control') ? 25000 : 15000
        const response = await fetch(`http://127.0.0.1:${server.httpPort}${value.path}`, {
          method: value.body === undefined ? 'GET' : 'POST', signal: AbortSignal.timeout(timeout),
          headers: { Authorization: `Bearer ${server.apiToken}`, 'Content-Type': 'application/json', ...value.headers },
          ...(value.body === undefined ? {} : { body: JSON.stringify(value.body) }) })
        result = await response.json()
        if (!response.ok) throw Object.assign(new Error(result.error), { code: result.code, details: result.details ?? (result.t3Code ? { t3Code: result.t3Code } : undefined) })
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
      } else if (method === 'reach') {
        result = { hubConnected: server.store.status().hubConnected,
          actors: server.store.workspace.actors().map(({ id, handle, displayName }) => ({ id, handle, displayName })) }
      } else if (method === 'stop') {
        await stopServer()
        result = {}
      } else throw new Error('Unknown runtime command')
      if (process.connected) process.send?.({ id, result })
      if (method === 'stop') process.disconnect?.()
    } catch (error) {
      sendError(error)
    }
  }
  if (method === 'start' || method === 'stop') {
    queue = queue.then(work, work)
    return
  }
  if (stopping) return sendError(Object.assign(new Error('The service is stopping'), { code: 'SERVICE_STOPPING' }))
  if (!started) return sendError(Object.assign(new Error('Project runtime unavailable'), { code: 'LOCAL_SERVICE_UNAVAILABLE' }))
  // A network probe must not block local writes or shutdown. The route is committed
  // synchronously after checking the current note and prior route again.
  if (method === 'repoint') { void work(); return }
  // Board writes are serialized by Workspace.queue and AutomergeSyncServer handles graceful drain;
  // track concurrent runtime requests so stop() awaits every admitted call before closing the server.
  const task = work()
  inFlight.add(task)
  task.finally(() => inFlight.delete(task))
})
