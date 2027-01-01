// Browser helpers for local client mode (docs/PARDNER-ONBOARDING-CONTRACT.md).
// Authentication is an HttpOnly session cookie; nothing here stores a credential.

import { harnessProduct } from '../../shared/harness.js'
import { hubNotice, syncStatusText } from './sync-status.js'

export { hubNotice }

const GRANT_KEY = 'grant'
let capturedGrant = null

/** Remove one fragment parameter from the address bar, keeping the rest, and return its value. */
function takeFragmentValue(key, location, history) {
  const params = new URLSearchParams(location.hash.slice(1))
  if (!params.has(key)) return null
  const value = params.get(key)
  params.delete(key)
  const rest = params.toString()
  history.replaceState(null, '', location.pathname + location.search + (rest ? `#${rest}` : ''))
  return value || null
}

/** Remove a one-time bootstrap grant from the address bar and return it. */
export function takeBootstrapGrant(location = window.location, history = window.history) {
  return takeFragmentValue(GRANT_KEY, location, history)
}

/** Called before the first render so the grant never stays visible while config loads. */
export function captureBootstrapGrant(location, history) {
  const grant = takeBootstrapGrant(location, history)
  if (grant) capturedGrant = grant
  return grant
}

export function consumeCapturedGrant() {
  const grant = capturedGrant
  capturedGrant = null
  return grant
}

/**
 * What a pasted invitation offers, read locally before anything is sent: its purpose, project name and, for a
 * machine invitation, the person this computer would be linked as (#155). Null without one complete invitation.
 */
export function invitationPreview(text) {
  const matches = typeof text === 'string' ? text.trim().match(/^pardner-invite-v2\.([A-Za-z0-9_-]+)$/gm) : null
  if (matches?.length !== 1) return null
  try {
    const encoded = matches[0].slice('pardner-invite-v2.'.length).replaceAll('-', '+').replaceAll('_', '/')
    const { offer, projectName, person } = JSON.parse(new TextDecoder().decode(Uint8Array.from(atob(encoded), c => c.charCodeAt(0))))
    if (!['human', 'agent', 'device'].includes(offer?.purpose)) return null
    return { purpose: offer.purpose, role: offer.role ?? null, projectName: typeof projectName === 'string' ? projectName : null,
      person: person && typeof person.name === 'string' ? { name: person.name, email: typeof person.email === 'string' ? person.email : null } : null }
  } catch { return null }
}

export function bootstrapPath(config) {
  return typeof config.bootstrapPath === 'string' && /^\/(?!\/)[^?#\\]*$/.test(config.bootstrapPath)
    ? config.bootstrapPath : `${config.clientApiBase}/bootstrap`
}

const unreachable = cause => Object.assign(
  new Error('The local Pardner client did not respond. Check that it is still running, then retry.'),
  { code: 'CLIENT_UNREACHABLE', cause })

/**
 * A signal that aborts after `ms`, or when `signal` does. AbortSignal.any over AbortSignal.timeout would say the same, but
 * WebKit can lose that timeout, so the request never ends, and Safari before 17.4 has no AbortSignal.any.
 */
function timeLimit(ms, signal) {
  const controller = new AbortController()
  const abort = () => controller.abort(signal.reason)
  const timer = setTimeout(() => controller.abort(new DOMException('The request timed out', 'TimeoutError')), ms)
  if (signal?.aborted) abort(); else signal?.addEventListener('abort', abort, { once: true })
  return { signal: controller.signal, clear() { clearTimeout(timer); signal?.removeEventListener('abort', abort) } }
}

export function createClientApi(config, { fetcher = (...args) => fetch(...args) } = {}) {
  const base = config.clientApiBase
  const call = async (path, body, { keepalive = false, absolute = false, timeoutMs = 10000, signal } = {}) => {
    let response, result = null
    const limit = keepalive ? null : timeLimit(timeoutMs, signal)
    try {
      response = await fetcher(absolute ? path : `${base}${path}`, {
        method: body === undefined ? 'GET' : 'POST',
        credentials: 'same-origin',
        cache: 'no-store',
        headers: body === undefined ? {} : { 'Content-Type': 'application/json' },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        ...(keepalive ? { keepalive: true } : { signal: limit.signal }),
      })
      try { result = await response.json() } catch { /* handled below */ }
    } catch (failure) { throw unreachable(failure) } finally { limit?.clear() }
    if (!response.ok) {
      throw Object.assign(new Error(result?.error || `The local client refused the request (${response.status}).`),
        { code: result?.code ?? (response.status === 401 ? 'AUTH_REQUIRED' : undefined), status: response.status, details: result?.details ?? null })
    }
    if (!result || typeof result !== 'object' || Array.isArray(result)) {
      throw new Error('The local Pardner client returned an unreadable response. Retry.')
    }
    return result
  }
  const id = value => encodeURIComponent(value)
  return {
    bootstrap: grant => call(bootstrapPath(config), { grant }, { absolute: true }),
    // Without waiting for any project; one marked `settled: false` has not answered yet, so ask again. `waitedMs` is how
    // long the caller has been asking: an answer to a question from that time settles the project, an older one does not.
    session: ({ waitedMs } = {}) => call(`/session?wait=no${waitedMs === undefined ? '' : `&waited=${Math.round(waitedMs)}`}`),
    setIdentity: ({ name, email, operationId }) => call('/identity', { name, email, operationId }),
    createProject: ({ name, operationId }) => call('/projects', { name, operationId }),
    join: ({ invitation, operationId }) => call('/join', { invitation, operationId }),
    // `waitForHost` gives a host on another computer a few seconds, instead of answering from the copy saved here.
    // `signal` gives up a request whose answer nobody needs any more, and with it the browser connection it holds.
    project: (projectId, { waitForHost = false, signal } = {}) => call(`/projects/${id(projectId)}${waitForHost ? '?wait=hub' : ''}`, undefined, { signal }),
    presence: (projectId, { signal } = {}) => call(`/projects/${id(projectId)}/presence`, undefined, { signal }),
    invites: (projectId, { limit, offset } = {}) => {
      const query = new URLSearchParams(Object.entries({ limit, offset }).filter(([, value]) => value !== undefined).map(([key, value]) => [key, String(value)]))
      return call(`/projects/${id(projectId)}/invites${query.size ? `?${query}` : ''}`)
    },
    createInvite: (projectId, { purpose, operationId, role, personId }) => call(`/projects/${id(projectId)}/invites`,
      { purpose, operationId, ...(role ? { role } : {}), ...(personId ? { personId } : {}) }),
    people: projectId => call(`/projects/${id(projectId)}/people`),
    share: projectId => call(`/projects/${id(projectId)}/share`),
    // Starting the route can take a while on a slow network.
    setShare: (projectId, on) => call(`/projects/${id(projectId)}/share`, { on }, { timeoutMs: 45000 }),
    removeMember: (projectId, { kind, id: subject, operationId }) => call(`/projects/${id(projectId)}/revoke`, { kind, id: subject, operationId }),
    changeRole: (projectId, { personId, role, operationId }) => call(`/projects/${id(projectId)}/role`, { personId, role, operationId }),
    leave: (projectId, { operationId }) => call(`/projects/${id(projectId)}/leave`, { operationId }),
    editProfile: (projectId, { name, email, operationId }) => call(`/projects/${id(projectId)}/profile`, { name, email, operationId }),
    joinRequests: (projectId, { signal } = {}) => call(`/projects/${id(projectId)}/join-requests`, undefined, { signal }),
    revealCode: (projectId, requestId) => call(`/projects/${id(projectId)}/join-requests/${id(requestId)}/code`, {}),
    approveRequest: (projectId, requestId, code) => call(`/projects/${id(projectId)}/join-requests/${id(requestId)}/approve`, { code }),
    rejectRequest: (projectId, requestId) => call(`/projects/${id(projectId)}/join-requests/${id(requestId)}/reject`, {}),
    revokeInvite: (projectId, inviteId) => call(`/projects/${id(projectId)}/invites/${id(inviteId)}/revoke`, {}),
    startSession: (projectId, input) => call(`/projects/${id(projectId)}/sessions`, input),
    report: (projectId, sessionId, input) => call(`/projects/${id(projectId)}/sessions/${id(sessionId)}/report`, input),
    endSession: (projectId, sessionId) =>
      call(`/projects/${id(projectId)}/sessions/${id(sessionId)}/end`, {}, { keepalive: true }),
  }
}

/**
 * Starts each task it is given at once, until one has had no answer for `silentMs`: then tasks start one at a time, in
 * order, until one of a `kind` that had none is answered. Another kind says nothing: who is here can be known without
 * the process that is silent. An error is an answer too, unless it says that nothing answered. Returns what the task does.
 */
export function createTurns({ silentMs = 4000 } = {}) {
  const waiting = [], unanswered = new Set()
  let running = 0
  const startNext = () => { while (waiting.length && !(unanswered.size && running)) waiting.shift()() }
  const answered = kind => { if (unanswered.has(kind)) unanswered.clear() }
  const start = async (kind, task) => {
    running++
    const timer = setTimeout(() => unanswered.add(kind), silentMs)
    try {
      const result = await task()
      answered(kind)
      return result
    } catch (error) {
      if (error.code !== 'CLIENT_UNREACHABLE') answered(kind)
      throw error
    } finally {
      clearTimeout(timer)
      running--
      startNext()
    }
  }
  return (kind, task) => new Promise(resolve => {
    waiting.push(() => resolve(start(kind, task)))
    startNext()
  })
}

/** Board configuration for one project, authenticated by the session cookie. */
export function projectConfiguration(project) {
  return {
    workspaceId: project.id,
    apiBase: project.apiBase,
    wsPath: project.wsPath,
    authentication: 'session',
    actorId: project.actorId,
  }
}

const MANAGERS = { t3: 'T3' }
export const harnessLabel = harnessId => harnessId ? harnessProduct(harnessId) : null
export const managerLabel = managedBy => managedBy ? MANAGERS[String(managedBy).toLowerCase()] ?? managedBy : null

export function syncLabel(status) {
  return syncStatusText(status)
}
