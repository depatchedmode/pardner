import AutomergeSyncServer from '../automerge-sync-server.js'
import { readsActivityPart } from './board-part.js'
import { controlWaits } from './control-pane.js'
import { machineKeyFromPem } from './machine-key.js'
import { shownTasks } from './work-read.js'
import { WorkspaceRuntime } from './workspace-runtime.js'

let server
/**
 * Control pane options from the parent's start message. They are plain data; a test may name a module whose
 * `createTransport()` supplies the Cursor Cloud transport, since a transport object cannot cross the IPC channel.
 */
async function controlOptions(control = {}) {
  if (control === false) return false
  if (!control.cloud?.transportModule) return { ...control, cancellationPending }
  const { transportModule, ...cloud } = control.cloud
  return { ...control, cancellationPending, cloud: { ...cloud, transport: (await import(transportModule)).createTransport() } }
}
let queue = Promise.resolve()
let stopping = false
let controlEnded = false
let starting = false, cancelled = false
// Wait for earlier local work and a free Control slot. Never put a remote wait on the local queue.
const outside = new Map(), line = []
const OUTSIDE_LIMIT = 8
const LINE_TIMEOUT_MS = 8000

// A poll can run between dispatch and the HTTP handler that withdraws it. Keep the
// intent local until that cancellation is handled, refused, or removed on shutdown.
function cancellationPending(id) {
  return line.some(place => place.cancelId === id) || [...outside.values()].some(place => place.cancelId === id)
}

function drainControl() {
  while (outside.size < OUTSIDE_LIMIT && line[0]?.ready) {
    // Pairing already resolves overlapping credentials by request order. Other T3 operations
    // depend on the preceding decisions, including a dispatch that only writes the local ledger.
    const next = line[0]
    for (const active of outside.values()) {
      // T3 and Cloud otherwise overlap, but the first mapping of an agent decides which of them it belongs to.
      if (active.mapsActor && active.mapsActor === next.mapsActor) return
      if (active.kind === 'cloud' && next.kind === 'cloud') {
        // Only independent contexts may overlap. Execution-only calls derive their context in the handler.
        if (active.contextId && next.contextId && active.contextId !== next.contextId) continue
        return
      }
      if (active.kind === 'cloud' || next.kind === 'cloud') continue
      if (active.kind !== 'pair' || next.kind !== 'pair') return
    }
    const { timer, work } = line.shift()
    clearTimeout(timer)
    const running = work().finally(() => {
      outside.delete(running)
      drainControl()
    })
    outside.set(running, next)
  }
}

function waitInLine({ id, value }, work) {
  const kind = value.path.startsWith('/pardner/control/cloud/') ? 'cloud'
    : value.path === '/pardner/control/credential' ? 'pair' : 't3'
  const refuse = (code, message) => {
    if (process.connected) process.send?.({ id, error: { code, message } })
  }
  const stop = () => refuse('SERVICE_STOPPING', 'Pardner is stopping, so this request was not started')
  if (controlEnded) return stop()
  const cancelId = value.path === '/pardner/control/executions/cancel' ? value.body?.id : null
  const contextId = value.path.startsWith('/pardner/control/cloud/contexts') || value.path === '/pardner/control/cloud/executions'
    ? value.body?.contextId : null
  const mapsActor = ['/pardner/control/sessions', '/pardner/control/cloud/contexts'].includes(value.path) ? value.body?.actorId : null
  const place = { kind, contextId, cancelId, mapsActor, work, stop, ready: false }
  place.timer = setTimeout(() => {
    line.splice(line.indexOf(place), 1)
    refuse('CONTROL_BUSY', 'Earlier Control requests are still waiting for an answer, so this one was not started. Try again when they finish.')
    drainControl()
  }, LINE_TIMEOUT_MS)
  line.push(place)
  // Capture the tail at arrival. A cancellation must see its dispatch, even behind a backlog.
  const ready = () => { place.ready = true; drainControl() }
  queue.then(ready, ready)
}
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
/** Whatever still waits for T3 is answered now, so a stop does not wait for it. Saves already accepted are untouched. */
function endControl(graceMs) {
  controlEnded = true
  for (const place of line.splice(0)) {
    clearTimeout(place.timer)
    place.stop()
  }
  server?.control?.end(graceMs)
}
/** The client is gone: nobody is left to answer, and the next one needs this directory's lease. */
async function stop() {
  if (stopping) return
  stopping = true
  cancelStart()
  endControl(0)
  await queue.catch(() => {})
  await server?.stop()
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
/**
 * The queue answers one message at a time, in order. A message that waits for another computer would hold every save
 * and read behind it, and a stop, so it runs outside: `repoint` probes a hub and commits its route synchronously after
 * checking the current note and prior route again; Control has its own ordered line so waiting for T3 cannot block board saves.
 */
const waitsForControl = ({ method, value }) => method === 'request' && controlWaits(value.path)
process.on('message', message => {
  if (message.method === 'stop') cancelStart()
  if (message.method === 'stop' || message.method === 'end-control') endControl()
  if (message.method === 'end-control') return
  const work = async () => {
    const { id, method, value } = message
    try {
      let result
      if (method === 'start') {
        starting = true
        try { result = await start(value) } finally { starting = false }
      } else if (method === 'request') {
        const signal = waitsForControl(message) ? undefined : AbortSignal.timeout(value.path.startsWith('/pardner/control') ? 25000 : 15000)
        const response = await fetch(`http://127.0.0.1:${server.httpPort}${value.path}`, {
          method: value.body === undefined ? 'GET' : 'POST', signal,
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
      } else if (method === 'shown-tasks') {
        result = shownTasks(server.store.workspace, value)
      } else if (method === 'reach') {
        result = { hubConnected: server.store.status().hubConnected,
          actors: server.store.workspace.actors().map(({ id, handle, displayName }) => ({ id, handle, displayName })) }
      } else if (method === 'stop') {
        result = {}; stopping = true; await server?.stop()
        // The requests that end answered go out before the channel closes.
        await Promise.allSettled(outside.keys())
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
  // Activity may wait for its index. Neither it nor a route probe uses a Control slot.
  if (message.method === 'repoint' || (message.method === 'request' && readsActivityPart(message.value.path))) void work()
  else if (!waitsForControl(message)) queue = queue.then(work, work)
  else waitInLine(message, work)
})
