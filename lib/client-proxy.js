import { CLIENT_API } from './client-identity.js'
import { nameMachines } from './client-people.js'
import { BOARD_OPERATION_TYPES } from './workspace-commands.js'
import { AUTOMERGE_PATHS, TICKET_PURPOSE } from './sync-protocol.js'
import { object, requireValue } from './workspace-schema.js'
import { requestWorkspaceWait } from './wait-client.js'
import { WORK_PARAMS } from './work-read.js'

const isPlainObject = value => value !== null && typeof value === 'object' && !Array.isArray(value)

// The query parameters each board read passes on to the project runtime; every other path takes only `actor`.
const forwardedParams = new Map([
  [AUTOMERGE_PATHS.activity, new Set(['cursor', 'performer', 'subject', 'show', 'type', 'kind', 'omit', 'order', 'limit', 'context'])],
  [AUTOMERGE_PATHS.work, new Set(WORK_PARAMS)],
  [AUTOMERGE_PATHS.goals, new Set(['state', 'outcome'])],
  [AUTOMERGE_PATHS.veins, new Set(['goal', 'state', 'outcome'])],
  [AUTOMERGE_PATHS.tasks, new Set(['state', 'outcome', 'vein', 'id'])],
  [AUTOMERGE_PATHS.branches, new Set(['task'])],
])

const getPaths = new Set([
  AUTOMERGE_PATHS.doc, AUTOMERGE_PATHS.activity, AUTOMERGE_PATHS.work, AUTOMERGE_PATHS.actors, AUTOMERGE_PATHS.goals,
  AUTOMERGE_PATHS.veins, AUTOMERGE_PATHS.tasks, AUTOMERGE_PATHS.branches, AUTOMERGE_PATHS.review,
  AUTOMERGE_PATHS.status, AUTOMERGE_PATHS.url, AUTOMERGE_PATHS.deliveries,
])

// POST control routes (automerge-sync-server.js setupControlAPI), each with the body field naming the Actor who makes
// the request, or null. On the other routes `actorId` names the agent being mapped or dispatched to, not the caller.
const controlRoutes = new Map([
  ['/poll', null], ['/credential', null], ['/projects', null],
  ['/sessions', null], ['/sessions/authorize', null], ['/sessions/release', null],
  ['/executions', 'fromActorId'], ['/executions/cancel', null], ['/executions/reconcile', null], ['/executions/resolve', null],
  ['/executions/artifacts', 'actorId'], ['/executions/verdicts', 'actorId'],
  ['/cloud/contexts', null], ['/cloud/contexts/authorize', null], ['/cloud/contexts/release', null],
  ['/cloud/executions', 'fromActorId'], ['/cloud/executions/cancel', 'fromActorId'], ['/cloud/executions/reconcile', null],
  ['/cloud/executions/acceptance', 'fromActorId'], ['/cloud/executions/verdicts', 'actorId'], ['/cloud/executions/freeze', 'fromActorId'],
])
/**
 * The project runtime treats every proxied call as local administration, so the proxy decides who reaches control:
 * only a person (browser session or local operator) on this computer. The caller field must name
 * the signed-in Actor; it is filled in when absent and refused, never rewritten, when it names someone else.
 */
async function controlProxy(client, project, principal, binding, method, path, body) {
  requireValue(client.controlAllowed(principal), 'Control is available only to a person using Pardner on this computer', 'FORBIDDEN')
  if (method === 'GET') {
    requireValue(path === '/pardner/control', 'Unsupported control endpoint', 'FORBIDDEN')
    return (await client.runtime(project)).request(path)
  }
  const route = path.slice('/pardner/control'.length)
  requireValue(method === 'POST' && controlRoutes.has(route), 'Unsupported control endpoint', 'FORBIDDEN')
  const field = controlRoutes.get(route)
  const input = { ...body }
  if (field) {
    assertActor(input[field], binding.actorId)
    input[field] = binding.actorId
  }
  return (await client.runtime(project)).request(path, input)
}
export function assertActor(value, actorId) {
  requireValue(value === undefined || value === null || value === actorId, 'Actor must match authenticated participant', 'ACTOR_MISMATCH')
}

// lib/client-identity.js actorId and actorsFor: `actor-` and 64 hex digits; `human-` or `agent-` and 20 hex digits.
const ID_OR_HANDLE = /^(actor-[0-9a-f]{64}|(human|agent)-[0-9a-f]{20}(-.*)?)$/

/**
 * The Actor ID `reference` names among `people` (the project's Actors with the names this client shows), or
 * `reference` itself for the project runtime to resolve: an exact ID or handle always passes unchanged, and otherwise a
 * display name that matches one current Actor, ignoring case, gives that Actor's ID. A name more than one current Actor
 * has is refused with every candidate, so the caller picks one. A removed Actor is reached by ID or handle only.
 */
export function actorReference(people, reference) {
  if (typeof reference !== 'string' || !reference) return reference
  const actors = Object.values(people ?? {})
  const lower = reference.toLowerCase()
  // Text shaped like an ID or a client handle is never read as a name: an Actor this client has not listed yet must not
  // be replaced by one who took that text as a display name.
  if (ID_OR_HANDLE.test(lower) || actors.some(actor => actor.id === reference || actor.handle === lower)) return reference
  // A removed Actor keeps its entry and its name. Matching it would make a name shared with a current Actor ambiguous for good.
  const named = actors.filter(actor => !actor.removed && typeof actor.displayName === 'string' && actor.displayName.toLowerCase() === lower)
  requireValue(named.length <= 1, `Ambiguous Actor: ${named.length} Actors are named “${reference}”. Pass one’s ID or handle.`, 'AMBIGUOUS_ACTOR',
    { reference, candidates: named.map(({ id, handle, displayName, kind }) => ({ id, handle, displayName, kind })) })
  return named[0]?.id ?? reference
}

/** Replaces `key` of `object`, when it holds one, with the Actor `name` gives for it. */
const withActor = (object, key, name) => (isPlainObject(object) && Object.hasOwn(object, key) ? { ...object, [key]: name(object[key]) } : object)

// The payload fields where each board operation names an Actor it is about. The Actor making it is never among them.
const ACTOR_REFERENCES = {
  'task.create': (payload, name) => withActor(payload, 'assignee', name),
  'task.update': (payload, name) => withActor(payload, 'updates', updates => withActor(updates, 'assignee', name)),
  'task.resolve': (payload, name) => (payload?.field === 'assignee' ? withActor(payload, 'value', name) : payload),
  'task.handoff': (payload, name) => withActor(payload, 'to', name),
  'todo.add': (payload, name) => withActor(payload, 'to', name),
}
export async function workspaceProxy(client, project, principal, method, url, body, origin, signal) {
  const binding = client.binding(project, principal)
  const path = url.pathname
  const params = [...url.searchParams.keys()]
  const forwarded = forwardedParams.get(path)
  requireValue(params.every(key => forwarded ? forwarded.has(key) : key === 'actor'), 'Unsupported query parameter', 'FORBIDDEN')
  assertActor(url.searchParams.get('actor'), binding.actorId)
  if (path === '/pardner/control' || path.startsWith('/pardner/control/')) return controlProxy(client, project, principal, binding, method, path, body)
  if (method === 'GET') {
    requireValue(getPaths.has(path) ||
      /^\/automerge\/(task|vein|goal)\/[A-Za-z0-9_-]+\/context$/.test(path), 'Unsupported workspace endpoint', 'FORBIDDEN')
    if (path === AUTOMERGE_PATHS.deliveries && project.role === 'replica') {
      return client.remote(project, '/delivery', { action: 'pending', actorId: binding.actorId })
    }
    const readsBoard = path === AUTOMERGE_PATHS.doc || path === AUTOMERGE_PATHS.actors || path === AUTOMERGE_PATHS.review || forwarded !== undefined
    if (readsBoard && project.role === 'replica') await client.localAdmission(project)
    const query = new URLSearchParams()
    if (forwarded) for (const [key, value] of url.searchParams) query.append(key, key === 'assignee' ? actorReference(client.actors(project), value) : value)
    const taskContext = /^\/automerge\/task\/[^/]+\/context$/.test(path)
    const recordContext = /^\/automerge\/(task|vein|goal)\/[^/]+\/context$/.test(path)
    if (path === AUTOMERGE_PATHS.deliveries || taskContext) query.set('actor', binding.actorId)
    if (principal.kind === 'human' && (path === AUTOMERGE_PATHS.doc || recordContext)) query.set('view', 'board')
    const suffix = query.size ? `?${query}` : ''
    const result = await (await client.runtime(project)).request(path + suffix)
    const current = readsBoard ? client.project(project.id) : null
    if (current) client.binding(current, principal)
    if (path === AUTOMERGE_PATHS.doc) {
      // The board uses local profiles and signed names. Project metadata requests can refresh profiles separately.
      result.doc.actors = { ...result.doc.actors, ...client.actors(current) }
      nameMachines(result.doc.attribution, { project: current, machineId: client.registry.machineKey.machineId, localDevice: client.registry.read().device })
    } else if (path === AUTOMERGE_PATHS.actors) {
      result.actors = { ...result.actors, ...client.actors(current) }
    } else if (path === AUTOMERGE_PATHS.review) {
      result.actors = { ...result.actors, ...client.actors(current) }
      nameMachines(result.attribution, { project: current, machineId: client.registry.machineKey.machineId, localDevice: client.registry.read().device })
    } else if (path === AUTOMERGE_PATHS.activity && result.actors !== undefined) {
      result.actors = { ...result.actors, ...client.actors(current) }
      nameMachines(result.attribution, { project: current, machineId: client.registry.machineKey.machineId, localDevice: client.registry.read().device })
    }
    return result
  }
  requireValue(method === 'POST', 'Unsupported method', 'FORBIDDEN')
  assertActor(body?.actorId, binding.actorId)
  if (path === AUTOMERGE_PATHS.wait) {
    object(body, 'Wait request')
    const runtime = await client.runtime(project)
    // Ordinary IPC calls are serialized with writes and bounded by short response timeouts.
    return requestWorkspaceWait(`http://127.0.0.1:${runtime.connection.httpPort}`, { ...body, actorId: binding.actorId },
      { token: project.internalToken, workspaceId: project.id, signal })
  }
  if (path === AUTOMERGE_PATHS.operations) {
    await client.localAdmission(project, binding.actorId)
    requireValue(BOARD_OPERATION_TYPES.has(body?.type), 'This operation is not available to board credentials', 'FORBIDDEN')
    requireValue(!body.projectId || body.projectId === project.id, 'Operation belongs to another project', 'PROJECT_MISMATCH')
    const references = Object.hasOwn(ACTOR_REFERENCES, body.type) ? ACTOR_REFERENCES[body.type] : null
    const request = references ? { ...body, payload: references(body.payload, reference => actorReference(client.actors(project), reference)) } : body
    return (await client.runtime(project)).request(path, { ...request, actorId: binding.actorId })
  }
  if (path === AUTOMERGE_PATHS.wsTicket) {
    requireValue(!body?.purpose || body.purpose === TICKET_PURPOSE.ui, 'Native replicas require separate enrollment', 'REPLICA_REQUIRED')
    return { success: true, ...client.auth.ticket(binding, origin) }
  }
  if ([AUTOMERGE_PATHS.deliveriesClaim, AUTOMERGE_PATHS.deliveriesAck, AUTOMERGE_PATHS.deliveriesRelease].includes(path)) {
    if (project.role === 'replica') return client.remote(project, '/delivery', { ...body, actorId: binding.actorId, action: path.split('/').at(-1) })
    return (await client.runtime(project)).request(path, { ...body, actorId: binding.actorId })
  }
  requireValue(false, 'Unsupported workspace endpoint', 'FORBIDDEN')
}
/** A signed request from another member machine (`admission` is its access from the records), for the project runtime. */
export async function nativeRequest(client, project, admission, suffix, method, body) {
  const runtime = await client.runtime(project)
  if ([AUTOMERGE_PATHS.syncAck, '/automerge/attribution'].includes(suffix) && method === 'POST') {
    requireValue(body.workspaceId === project.id, 'Wrong project', 'PROJECT_MISMATCH')
    return runtime.request(suffix, body)
  }
  if (suffix === '/people' && method === 'GET') return { people: project.people }
  if (suffix === '/delivery' && method === 'POST') {
    requireValue(admission.actorIds.includes(body.actorId), 'Delivery Actor not admitted on this device', 'ACTOR_MISMATCH')
    if (body.action === 'pending') return runtime.request(`${AUTOMERGE_PATHS.deliveries}?actor=${encodeURIComponent(body.actorId)}`)
    requireValue(['claim', 'ack', 'release'].includes(body.action), 'Unknown delivery action')
    return runtime.request(`${AUTOMERGE_PATHS.deliveries}/${body.action}`, body)
  }
  requireValue(false, 'Unsupported replica endpoint', 'FORBIDDEN')
}
export function projectPaths(id) { return { apiBase: `${CLIENT_API}/projects/${id}/api`, wsPath: `${CLIENT_API}/projects/${id}/ws` } }
