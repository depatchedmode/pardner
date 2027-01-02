import express from 'express'
import { createServer } from 'node:http'
import { setTimeout as delay } from 'node:timers/promises'
import { execFile } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { join, resolve } from 'node:path'
import { WebSocket, WebSocketServer } from 'ws'
import { isMachineId } from '../shared/identity.js'
import { manualOrigin, routeLookup } from './hub-address.js'
import { ClientRegistry, REGISTRY_VERSION } from './client-registry.js'
import { ClientRuntime } from './client-runtime.js'
import { ClientAuth } from './client-auth.js'
import { ClientInvites } from './client-invites.js'
import { ClientPresence } from './client-presence.js'
import { ClientShare } from './client-share.js'
import { actorId, actorsFor, agentName, gitDefaults, profile, requireAgentName, requireHarnessId, setupAgent } from './client-identity.js'
import { createProject, enrollAgentHere, joinProject } from './client-projects.js'
import { nativeRequest, projectPaths, workspaceProxy } from './client-proxy.js'
import { atomicWrite } from './atomic-file.js'
import { machineAccess, recordRefusal } from './enrollment.js'
import { machineKeyPem } from './machine-key.js'
import { SessionClient, signedBody, signedHeaders } from './machine-session.js'
import { fetchMachineResponse, signJsonResponse } from './machine-response.js'
import { buildRecord, isMember } from './membership.js'
import { actorReach, nameMachines, peopleView, removalFor, removedMessage } from './client-people.js'
import { AUTOMERGE_PATHS, CLIENT_API, CLIENT_REGISTRY_HEADER, CLIENT_SCHEMA_HEADER, TICKET_PURPOSE } from './sync-protocol.js'
import { OperationError, SCHEMA_VERSION, requireValue, threadKind } from './workspace-schema.js'

/** Native sockets other machines may hold open to one hosted project, admitted or still in their handshake. */
const NATIVE_SOCKET_LIMIT = 512
// The people list, machines list and presence snapshot are read-only views with a fallback when the hub is silent (the
// saved member list, an unreachable hub, no presence), so they stop waiting sooner than other hub requests.
const VIEW_STALL_MS = 3000
// The longest a hosted project that does not start waits between attempts while no one here opens it.
const HOSTED_RETRY_SLOWEST_MS = 60000
// Start failures whose reason a person needs while the client waits to retry: retrying does not change them.
const STORAGE_FAILURES = new Set(['DAMAGED_STORAGE', 'OUT_OF_MEMORY'])
// Opening a board in a page must not depend on another computer: the hub's fresher answer is used only if it takes no
// longer than this. No request of a page waits longer while the hub is known to be silent, so its polls never hold the
// few connections its browser allows, which saving needs too.
const LOCAL_VIEW_MS = 150
// How long a hub that failed to answer counts as silent. A page that stays open asks again well within this.
const HUB_SILENT_MS = 15000
// How long requests to a hub may still take once this client stops.
const HUB_STOP_MS = 1000
/** Whether `principal` is an open page, which asks again every few seconds. A command or an agent asks once, so it waits. */
const isPage = principal => principal.kind === 'human'
const hubAway = details => new OperationError('HUB_UNAVAILABLE', 'Project authority unavailable; retry this attempt', details)
const noPresence = code => ({ actors: [], observedAt: null, available: false, code })
// How long a list of projects waits for one project's runtime. A runtime with nothing else to do answers in a few milliseconds.
const PROMPT_WAIT_MS = 100
const HUB_WAITING = 'This hub was restored or fell behind, and waits to catch up with a current member machine before it serves another machine, '
  + 'accepts sync or enrolls. If no machine holds newer state, run pardner client resume --project ID here.'

/**
 * The task IDs to look up for a presence report's `focusTaskIds`, each once: every entry as the property key it is
 * looked up by, up to the first that cannot name a task, where the report's own check stops too.
 */
function focusKeys(ids) {
  const keys = new Set()
  for (const id of Array.isArray(ids) ? ids : []) {
    let key
    try { key = String(id) } catch { break } // An object with no text form has no key either: the check refuses it.
    if (threadKind(key) !== 'task') break
    keys.add(key)
  }
  return [...keys]
}

export async function startClient(options = {}) {
  requireValue(options.directory, 'Supply a private client directory')
  const registry = await ClientRegistry.open(resolve(options.directory), options)
  const client = new LocalClient(registry, options)
  try { await client.start(); return client } catch (error) { await client.stop(); throw error }
}
export class LocalClient {
  constructor(registry, options) {
    Object.assign(this, { registry, options, runtimes: new Map(), starting: new Map(), startFailures: new Map(), reviveTimers: new Map(), observing: new Map(),
      sockets: new Set(), awaitingRequest: new Set(), upgradeSockets: new Set(), upgrades: new Set(), hubSessions: new Map(), nativeSockets: new Map(),
      downloadProgress: new Map(), joinFailures: new Map(),
      // Member: each project's view reads still running, by view; when its hub last answered and last failed to; the
      // views whose last answer came late; and the requests of pages that wait for a hub now.
      hubReads: new Map(), hubLate: new Set(), hubHeardAt: new Map(), hubSilentAt: new Map(), hubWaits: new Set(),
      // Hub: when each member machine last reached it, in memory only ("last seen where known"), and its open syncs.
      seen: new Map(), recordNames: new Map() })
    this.now = options.now ?? (() => Date.now())
    this.auth = new ClientAuth(registry)
    this.invites = new ClientInvites(this)
    this.share = new ClientShare(this)
    this.presence = new ClientPresence()
    this.livePresence = new Map()
    this.waitShutdown = new AbortController()
    this.hubStop = new AbortController()
    this.suggestedIdentity = gitDefaults(options.gitDirectory ?? registry.read().worktree ?? process.cwd())
    // What a setup prompt tells a computer without Pardner; the commit is filled in at start when this is a Git checkout.
    this.setupNotes = { commit: options.commit ?? null }
  }
  human(principal) { requireValue(this.registry.read().humanAuthority !== false && ['human', 'operator'].includes(principal.kind), 'Human authority required', 'FORBIDDEN') }
  project(id) {
    const project = Object.values(this.registry.read().projects).find(p => p.id === id)
    requireValue(project, 'Project not found', 'NOT_FOUND')
    return project
  }
  binding(project, principal) {
    const state = this.registry.read()
    if (principal.kind === 'agent') requireValue(principal.projectId === project.id, 'Credential belongs to another project', 'PROJECT_MISMATCH')
    const id = principal.kind === 'agent' ? principal.actorId : project.actorId
    if (project.state === 'revoked') requireValue(false, removedMessage(project.removal), 'REVOKED', { removal: project.removal ?? null })
    requireValue(!project.revokedActors?.includes(id) && project.people[id], 'Project membership is not available', 'REVOKED')
    const person = project.people[id]
    return { projectId: project.id, actorId: id, deviceId: principal.deviceId, deviceName: state.device.name,
      principalId: principal.id, harnessId: person.harnessId, kind: person.kind === 'agent' ? 'agent' : 'browser' }
  }
  async runtime(project) {
    if (this.runtimes.get(project.key)?.dead) this.runtimes.delete(project.key)
    if (this.runtimes.has(project.key)) return this.runtimes.get(project.key)
    return this.startRuntime(project).promise
  }
  /**
   * The one start of `project`'s runtime that this client owns: `{ promise, runtime }`, where `runtime` is
   * the starting ClientRuntime. Every caller shares it; it leaves `starting` when it settles, and shutdown stops it.
   * A joining replica's start runs its whole first download (#306), so it may outlive the request that began it.
   */
  startRuntime(project) {
    const key = project.key
    if (this.starting.has(key)) return this.starting.get(key)
    requireValue(!this.stopping, 'Client is stopping', 'SERVICE_STOPPING')
    // A runtime that failed to start is not retried on every poll; callers see the failure until the backoff passes.
    const failed = this.startFailures.get(key)
    const backoff = this.options.restartBackoffMs ?? 5000
    if (failed && Date.now() - failed.at < backoff) {
      const reason = STORAGE_FAILURES.has(failed.code) ? `. ${failed.message}` : ''
      throw Object.assign(new Error(`Project runtime failed to start; retrying after ${Math.ceil((failed.at + backoff - Date.now()) / 1000)}s${reason}`),
        { code: 'LOCAL_SERVICE_UNAVAILABLE', details: { cause: failed.code } })
    }
    if (project.role === 'replica') project = { ...project, expectedHubId: this.hubPin(project) }
    const entry = { runtime: null }
    entry.promise = ClientRuntime.start(this.registry.directory, project, this.options.runtimeOptions, this.runtimeMachine(project), {
      startTimeoutMs: this.options.runtimeStartTimeoutMs, onStarting: runtime => { entry.runtime = runtime },
      onFirstDownload: status => this.downloadProgress.set(key, status) })
      .then(runtime => {
        this.startFailures.delete(key)
        this.runtimes.set(key, runtime)
        runtime.onHubRoute = () => {
          this.hubSessions.get(key)?.reset()
          this.hubSessions.delete(key)
        }
        runtime.child.once('exit', runtime.onHubRoute)
        this.reviveOnExit(key, runtime)
        return runtime
      },
        error => {
          if (error.code !== 'FIRST_DOWNLOAD_PENDING') {
            this.startFailures.set(key, { at: Date.now(), count: (failed?.count ?? 0) + 1, code: error.code ?? 'RUNTIME_FAILED', message: error.message })
            this.retryHosted(key)
          }
          throw error
        })
      .finally(() => { if (this.starting.get(key) === entry) this.starting.delete(key) })
    // A start nobody awaits any more (a join answered pending) still settles quietly.
    entry.promise.catch(() => {})
    this.starting.set(key, entry)
    return entry
  }
  /**
   * The runtime of an approved join's draft project. Its start installs the first download, which may take longer
   * than any request: after `joinWaitMs` this answers `FIRST_DOWNLOAD_PENDING` with the latest progress while the
   * same start continues. A retry of the same join follows that start, and reports how it ended if it failed.
   */
  async joinRuntime(draft) {
    const key = draft.key
    if (this.runtimes.get(key)?.dead) this.runtimes.delete(key)
    if (this.runtimes.has(key)) return this.runtimes.get(key)
    const failure = this.joinFailures.get(key)
    if (failure) { this.joinFailures.delete(key); throw failure }
    const entry = this.startRuntime(draft)
    const wait = new AbortController()
    const outcome = await Promise.race([entry.promise.then(runtime => ({ runtime }), error => ({ error })),
      delay(this.options.joinWaitMs ?? 5000, null, { signal: AbortSignal.any([wait.signal, this.waitShutdown.signal]) }).catch(() => null)])
    wait.abort()
    if (outcome?.runtime) { this.downloadProgress.delete(key); return outcome.runtime }
    if (outcome?.error) throw outcome.error
    requireValue(!this.stopping, 'Client is stopping', 'SERVICE_STOPPING')
    // A start that ends in a refusal after this answer reports it to the next retry; a pending one simply restarts.
    entry.promise.catch(error => { if (error.code !== 'FIRST_DOWNLOAD_PENDING' && !this.stopping) this.joinFailures.set(key, error) })
    throw new OperationError('FIRST_DOWNLOAD_PENDING', 'The project is downloading; retry this join with the same operation ID to follow it.',
      { progress: this.downloadProgress.get(key) ?? { state: 'connecting' }, retryMs: 1000 })
  }

  async discardRuntime(key, runtime) {
    await runtime.stop()
    if (this.runtimes.get(key) === runtime) this.runtimes.delete(key)
  }
  /**
   * Other machines may not wake a project runtime: their first request is unauthenticated (the handshake's hello),
   * so routes for them use only a runtime that is running. A hosted project's runtime that dies is restarted here
   * after the backoff instead, so its members are not left waiting for activity on this computer.
   */
  liveRuntime(project) {
    const runtime = this.runtimes.get(project.key)
    requireValue(runtime && !runtime.dead && project.state === 'ready', 'This project’s runtime is restarting; retry shortly', 'HUB_UNAVAILABLE')
    return runtime
  }
  reviveOnExit(key, runtime) {
    runtime.child.once('exit', () => this.retryHosted(key))
  }
  /**
   * Starts a hosted project again after the backoff, and again while that fails, each wait twice the last up to
   * `HOSTED_RETRY_SLOWEST_MS`: its members cannot start it, and nobody may be using it on this computer.
   */
  retryHosted(key) {
    const hosted = () => {
      const project = this.stopping ? null : Object.values(this.registry.read().projects).find(entry => entry.key === key)
      return project?.role === 'hub' && project.state === 'ready' ? project : null
    }
    if (this.reviveTimers.has(key) || !hosted()) return
    const backoff = this.options.restartBackoffMs ?? 5000
    const wait = Math.min(backoff * 2 ** Math.max((this.startFailures.get(key)?.count ?? 0) - 1, 0), Math.max(backoff, HOSTED_RETRY_SLOWEST_MS))
    const timer = setTimeout(() => {
      this.reviveTimers.delete(key)
      const project = hosted()
      // A start refused here because another one failed meanwhile is tried again too.
      if (project) this.runtime(project).catch(() => this.retryHosted(key))
    }, wait)
    timer.unref()
    this.reviveTimers.set(key, timer)
  }
  /**
   * What a project's runtime needs from this client: its machine key, sent over the runtime's IPC channel only, and
   * for a hosted project the routes other machines dial, so the handshake can refuse a route this hub never served.
   * Every origin this client has advertised stays a route, since enrolled machines keep the one they were given.
   * Only the configured public URL is a candidate for publication in a hub note.
   */
  runtimeMachine(project) {
    const id = project.id ?? project.genesis?.projectId
    const origins = this.registry.read().origins ?? []
    const routes = project.role !== 'hub' ? { http: [], ws: [] } : {
      http: origins.map(origin => `${origin}${CLIENT_API}/replica/${id}`),
      ws: origins.map(origin => `${origin.replace(/^http/, 'ws')}${CLIENT_API}/replica/${id}/native`) }
    return { key: machineKeyPem(this.registry.machineKey), routes, hubOrigin: project.role === 'hub' ? this.options.publicUrl ?? null : null }
  }
  /** The origin other machines dial for `project`: its shared route while sharing is on, else this client's --public-url or own address. */
  gatewayFor(project) { return this.share.originFor(project.id) ?? this.gatewayUrl }
  /** Earlier published projects kept the verified signer only in their own approved join attempt. Never learn it by dialing. */
  hubPin(project) {
    let pin = project.expectedHubId
    if (pin === undefined && project.state === 'ready' && project.enrollmentId) {
      const approval = Object.values(this.registry.read().attempts).find(attempt => attempt.id === project.enrollmentId)?.approved
      if (approval?.projectId === project.id) pin = approval.signer
    }
    requireValue(isMachineId(pin), 'Missing or invalid hub identity. Restore this client directory from a complete backup.', 'HUB_PIN_UNAVAILABLE')
    return pin
  }
  /** This machine's signed session with the hub of a joined project (lib/machine-session.js). */
  hubSession(project, { hubUrl = project.hubUrl, route, version = null } = {}) {
    let session = this.hubSessions.get(project.key)
    if (!session || session.version !== version) {
      session?.reset()
      session = new SessionClient({ key: this.registry.machineKey, projectId: project.id, route: hubUrl, lookup: routeLookup(route), role: 'replica', expectRole: 'hub',
        expectedResponder: this.hubPin(project),
        send: async (url, request) => {
          await (await this.runtime(project)).call('check-hub-route', version)
          // Another request may have ended this session, and closed its connections, during that check.
          session.checkUnsent(request.dispatcher)
          return fetchMachineResponse(url, { ...request, signal: this.hubStop.signal })
        },
        onRemoval: async records => {
          const proof = await (await this.runtime(project)).call('membership-proof', { records, version })
          // The request that opened this session may have stopped waiting, so the removal is recorded here too.
          if (proof) this.removed(project, proof.removal)
          return proof
        },
        // The runtime holds the records and has checked them, so only their names and its verdict come here.
        knownRecords: async () => (await this.runtime(project)).call('record-ids'),
        membershipWith: async offered => (await this.runtime(project)).call('membership-with', offered) })
      session.version = version
      this.hubSessions.set(project.key, session)
    }
    return session
  }
  /**
   * A signed request to the hub of a joined project. A hub that says this machine is no longer a member marks the
   * project removed here; its local data stays saved.
   */
  async remote(project, suffix, body, stallMs) {
    const answer = await this.ask(project, suffix, body, stallMs)
    // A view read that began before this request may miss what it changed, so nobody new shares one.
    this.hubReads.delete(project.key)
    return answer
  }
  async ask(project, suffix, body, stallMs) {
    const runtime = await this.runtime(project)
    const contact = await runtime.call('check-hub-route')
    const session = this.hubSession(project, contact), asked = performance.now()
    try {
      const answer = await session.request(suffix, { method: body === undefined ? 'GET' : 'POST', body, stallMs })
      await runtime.call('check-hub-route', contact.version)
      this.hubHeard(project)
      return answer
    }
    catch (error) {
      if (error.code !== 'HUB_UNAVAILABLE') this.hubHeard(project)
      // A request sent before the hub woke says nothing about a hub that has answered another one since.
      else if (!(this.hubHeardAt.get(project.key) > asked)) this.hubSilentAt.set(project.key, performance.now())
      if (this.hubSilent(project)) for (const wait of this.hubWaits) if (wait.key === project.key) wait.hurry()
      // Only a removal revokes: a hub that does not know this machine yet (one restored from an older backup) is not one.
      if (error.code !== 'REVOKED' || !error.details?.verified) throw error
      session.reset()
      throw this.removed(project, error.details?.removal)
    }
  }
  hubHeard(project) { this.hubHeardAt.set(project.key, performance.now()); this.hubSilentAt.delete(project.key) }
  hubSilent(project) { return performance.now() - (this.hubSilentAt.get(project.key) ?? -Infinity) < HUB_SILENT_MS }
  /**
   * `answer`, a request to the hub that began at `startedAt`, for a page that gives it `waitMs`. Once the hub is known to
   * be silent every page stops waiting almost at once. An error whose `details.pending` is set means only that no answer
   * came yet; the request itself goes on.
   */
  async forPage(project, answer, waitMs = Infinity, startedAt = performance.now()) {
    let timer, wait
    const late = new Promise((_resolve, reject) => {
      let end = Infinity
      const by = time => {
        if (time >= end) return
        end = time
        clearTimeout(timer)
        timer = setTimeout(() => reject(hubAway({ pending: !this.hubSilent(project) })), Math.max(0, end - performance.now()))
      }
      by(startedAt + (this.hubSilent(project) ? LOCAL_VIEW_MS : waitMs))
      wait = { key: project.key, hurry: () => by(performance.now() + LOCAL_VIEW_MS) }
    })
    this.hubWaits.add(wait)
    try { return await Promise.race([answer, late]) } finally { clearTimeout(timer); this.hubWaits.delete(wait) }
  }
  /**
   * What `read` gets from the hub for a view named `name`. For a `page` the read goes on to its end after the page stops
   * waiting (`waitMs` from its start), and every page that asks for the same view meanwhile shares it, so repeated opens
   * and polls never pile up on a silent hub, and the requests a page opens with do not each wait in turn. What a read
   * brings after that is for the pages that share it then, or ask again: an old answer or refusal is never repeated.
   * While the hub's last answer took longer than VIEW_STALL_MS, no page waits for the next one either: it would not come in
   * time, and each waiting page holds one of the few connections its browser allows.
   */
  async hubView(project, name, read, { page = false, waitMs } = {}) {
    if (!page) return read()
    if (!this.hubReads.has(project.key)) this.hubReads.set(project.key, new Map())
    const reads = this.hubReads.get(project.key)
    if (!reads.has(name)) {
      const startedAt = performance.now(), view = `${project.key} ${name}`
      const answered = () => { this.hubLate[performance.now() - startedAt > VIEW_STALL_MS ? 'add' : 'delete'](view) }
      const answer = read().finally(() => reads.delete(name))
      answer.then(answered, error => { if (error.code !== 'HUB_UNAVAILABLE') answered() })
      reads.set(name, { answer, startedAt })
    }
    const { answer, startedAt } = reads.get(name)
    const late = waitMs !== undefined && this.hubLate.has(`${project.key} ${name}`)
    return this.forPage(project, answer, late ? Math.min(waitMs, LOCAL_VIEW_MS) : waitMs, startedAt)
  }
  /**
   * The project's `people` as the hub lists them, which are saved here whenever they arrive, or else the saved list.
   * `answered` says whether the hub gave this list.
   */
  async people(project, waiting) {
    if (project.role !== 'replica') return { people: project.people, answered: true }
    try {
      const people = await this.hubView(project, 'people', async () => {
        const { people } = await this.ask(project, '/people', undefined, VIEW_STALL_MS)
        this.registry.update(state => { state.projects[project.key].people = people })
        return people
      }, waiting)
      return { people, answered: true }
    } catch (error) {
      if (error.code !== 'HUB_UNAVAILABLE') throw error
      return { people: project.people, answered: false }
    }
  }
  /**
   * Who is here, as the hub reports it. `available: false` says the hub gave no answer; null, only for a page that gives
   * it `waitMs`, that it has not answered yet.
   */
  async presenceNow(project, binding, waiting) {
    if (project.role === 'hub') return { ...this.presence.snapshot(project.id), available: true }
    const body = { binding: { actorId: binding.actorId, principalId: binding.principalId }, action: 'snapshot', sessionId: null, input: {} }
    try {
      return await this.hubView(project, `presence ${binding.actorId}`, () => this.ask(project, '/presence', body, VIEW_STALL_MS), waiting)
    } catch (error) {
      if (error.code !== 'HUB_UNAVAILABLE') throw error
      return error.details?.pending && waiting.waitMs !== undefined ? null : noPresence(error.code)
    }
  }
  /** A list only the hub keeps. A command waits for it as for any other request to the hub; a page polls it. */
  hubList(project, principal, suffix, range = {}) {
    const body = { action: 'list', ...range }, page = isPage(principal)
    return this.hubView(project, `${suffix} ${JSON.stringify(body)}`, () => this.ask(project, suffix, body, page ? VIEW_STALL_MS : undefined), { page })
  }
  /**
   * Records that this machine is no longer a member of `project`, keeping the project listed as removed (#154), and
   * returns the REVOKED error to throw. `removal` says who removed what, where the hub or the records know it.
   */
  removed(project, removal = null) {
    const updated = this.registry.update(state => {
      const p = state.projects[project.key]
      p.state = 'revoked'
      if (removal || !p.removal) p.removal = removal ?? null
      return p.removal
    })
    // Boards open on this project lose their live socket too; their next request is answered REVOKED.
    for (const socket of this.sockets) if (socket.clientProject === project.id) socket.terminate()
    return Object.assign(new Error(removedMessage(updated)), { code: 'REVOKED', details: { removal: updated } })
  }
  /**
   * The Actors this project shows, with each person's current name and email from their profile records, and removed
   * people and the devices of removed machines marked, so a removed device never looks like an offline one (#175).
   */
  actors(project, people = project.people) {
    const records = this.recordNames.get(project.id)
    if (!records) return people
    const { names, removedMachines } = records
    return Object.fromEntries(Object.entries(people).map(([id, entry]) => {
      const actor = entry.devices?.some(device => removedMachines.has(device?.machineId))
        ? { ...entry, devices: entry.devices.map(device => removedMachines.has(device?.machineId) ? { ...device, removed: true } : device) } : entry
      const person = names.get(actor.humanId)
      if (!person) return [id, actor]
      const named = actor.kind === 'human' && !person.removed
        ? { ...actor, displayName: person.name, gitIdentity: { ...actor.gitIdentity, name: person.name, ...(person.email ? { email: person.email } : {}) } } : actor
      return [id, person.removed ? { ...named, removed: true } : named]
    }))
  }
  /** Remembers each person's record name and removal, and the removed machines, for `actors`, which the board's socket frames read synchronously. */
  rememberNames(projectId, membership) {
    const names = new Map()
    for (const person of membership.people ?? []) names.set(person.id, { name: person.displayName, email: person.email ?? null })
    for (const person of membership.formerPeople ?? []) names.set(person.id, { name: person.displayName, email: person.email ?? null, removed: true })
    this.recordNames.set(projectId, { names, removedMachines: new Set(membership.removedMachines ?? []) })
  }
  /** Local writes require current membership and Actor access in this machine's own record store. */
  async localAdmission(project, actor) {
    const membership = await this.membership(project.id)
    const access = machineAccess(membership, this.registry.machineKey.machineId)
    if (!access) throw this.removed(project, removalFor(membership, this.registry.machineKey.machineId))
    requireValue(!actor || access.actorIds.includes(actor), 'This machine’s records do not let it act as that Actor', 'ACTOR_REVOKED')
    return access
  }
  /** Enrollment waits while a restored hub catches up (docs/PARDNER-CLIENT-RECOVERY.md). */
  async hubServing(project) {
    const status = await (await this.runtime(project)).request(AUTOMERGE_PATHS.status)
    requireValue(!status.hub?.waiting, HUB_WAITING, 'HUB_WAITING')
  }
  /** Hub: enrolls an agent named by a member machine with human authority for its own person, with no invitation. */
  async enrollAgent(project, machineId, { record, agent } = {}) {
    await this.hubServing(project)
    const access = machineAccess(await this.membership(project.id), machineId)
    requireValue(access, 'This machine was removed from the project', 'REVOKED')
    requireValue(access.humanAllowed,
      'This computer is admitted for agents only; join an Agent invitation here to enroll another agent', 'FORBIDDEN')
    const reported = setupAgent(agent)
    requireValue(reported.name, 'Supply a name for the agent')
    const human = Object.values(project.people).find(actor => actor.kind === 'human' && actor.humanId === access.personId)
    const identity = { id: access.personId, name: human?.gitIdentity?.name ?? human?.displayName, email: human?.gitIdentity?.email }
    const id = actorId(access.personId, reported.harnessId)
    requireAgentName(identity, reported, project.people[id])
    requireValue(record?.kind === 'agent.name' && record.signer === machineId && record.machineId === machineId && record.harness === reported.harnessId
      && record.displayName === agentName(identity, reported) && record.subject === id, 'The agent label does not match this request', 'INVALID_ARGUMENT')
    await this.gate(project, [record])
    const admission = Object.values(project.admissions).find(entry => entry.machineId === machineId && entry.state === 'active')
    const device = admission?.device ?? { ...this.registry.read().device, machineId }
    for (const person of actorsFor(identity, device, reported)) await this.registerActor(project, person)
    return { people: this.project(project.id).people, actorId: id }
  }
  async registerActor(project, person) {
    const runtime = await this.runtime(project)
    const { registered } = await runtime.call('actor-registration', person.id)
    if (!registered) await runtime.request(AUTOMERGE_PATHS.operations, {
      operationId: `enroll-${person.id}`, actorId: project.actorId, type: 'actor.register',
      payload: { id: person.id, handle: person.handle, kind: person.kind, displayName: person.kind === 'human' ? person.gitIdentity.name : person.harnessId } })
    this.registry.update(state => {
      const old = state.projects[project.key].people[person.id]
      state.projects[project.key].people[person.id] = old ? { ...old, devices: [...new Map([...old.devices, ...person.devices].map(d => [d.id, d])).values()] } : person
    })
  }
  async projectView(project, principal) {
    const binding = this.binding(project, principal)
    return this.describe(project, principal, binding, await this.observe(project))
  }
  /**
   * projectView for a list, where one project must not hold up the others: a runtime that is starting, busy or stuck
   * delays it by PROMPT_WAIT_MS at most. The view then holds what that runtime last said, or that it has not said
   * anything yet, with `settled: false` so that the reader asks again. Only its status and this machine's role are
   * remembered, and only to be shown: who may read the list comes from the registry each time, and a board request
   * or a change is still checked against the project's own records.
   *
   * `waitedMs` is how long the reader has been asking. A project may never answer within the wait, only soon after it, so
   * its answer to an earlier question settles the view too, but only to one asked since this reader began: to anyone else
   * it may be older than something they know of.
   */
  async promptView(project, principal, waitedMs = 0) {
    const binding = this.binding(project, principal), { key } = project, since = performance.now() - waitedMs
    // Everyone who asks while the runtime is silent shares one question, so asking again adds nothing to its queue.
    let answer = this.observing.get(key)
    if (!answer) {
      const askedAt = performance.now()
      answer = this.observe(project).then(observed => {
        this.observing.delete(key)
        // Kept with the runtime that said it, so it goes when that runtime does. A question that ran out of time, or whose
        // runtime died or was replaced meanwhile, says nothing about the project now. A failed start does, until the next one.
        const runtime = this.runtimes.get(key)
        if (!runtime) return observed.startFailed && !this.starting.has(key) ? observed : null
        if (runtime !== observed.saidBy) return null
        runtime.observed = { ...observed, askedAt }
        return observed
      })
      this.observing.set(key, answer)
    }
    // A start always takes longer than the wait.
    if (!this.starting.has(key)) {
      const wait = new AbortController()
      const observed = await Promise.race([answer, delay(PROMPT_WAIT_MS, null, { signal: wait.signal }).catch(() => null)])
      wait.abort()
      if (observed) return this.describe(project, principal, binding, observed)
    }
    const runtime = this.runtimes.get(key)
    const known = runtime?.observed ?? { memberRole: null,
      status: { savedLocally: false, syncPending: true, available: false, error: runtime ? 'CHECKING' : 'STARTING' } }
    const view = this.describe(project, principal, binding, known)
    return !runtime?.dead && known.askedAt >= since ? view : { ...view, settled: false }
  }
  /**
   * What only the project's runtime can say: its status, and this machine's role from its records. It never rejects.
   * `saidBy` is the runtime that answered both, if one did; an error it sent back is an answer, and silence is not.
   * `startFailed` says that there was no runtime to ask, because it did not start.
   */
  async observe(project) {
    let status, saidBy = null, startFailed = false
    const failed = error => { if (!error.replied || error.code === 'RUNTIME_TIMEOUT') saidBy = null }
    try {
      saidBy = await this.runtime(project).catch(error => { startFailed = true; throw error })
      status = await saidBy.request(AUTOMERGE_PATHS.status)
    } catch (error) { failed(error); status = { savedLocally: false, syncPending: true, error: error.code, available: false } }
    // This machine's role from its own record store; a just-joined replica may not hold its admission record yet.
    let memberRole = null
    try { memberRole = machineAccess(await this.membership(project.id), this.registry.machineKey.machineId)?.role ?? null } catch (error) { failed(error) /* Reported by status. */ }
    return { status, memberRole, saidBy, startFailed }
  }
  describe(project, principal, binding, { status, memberRole }) {
    // The agent Actors this computer's person has enrolled on this device, which `actorId` (the person's) does not name.
    const { identity, device } = this.registry.read()
    const agents = Object.values(project.people ?? {}).filter(person => person.kind === 'agent' && person.humanId === identity?.id
      && person.devices?.some(entry => entry.id === device.id) && !project.revokedActors?.includes(person.id))
      .map(({ id, handle, displayName, harnessId }) => ({ id, handle, displayName, harnessId }))
    return { id: project.id, name: project.name, role: project.role, actorId: binding.actorId, agents, memberRole,
      ...projectPaths(project.id), authentication: 'session', workspaceId: project.id, status,
      share: this.share.view(project), configuredRoute: project.role === 'hub' && Boolean(this.options.publicUrl) }
  }
  /** The projects `principal` may use, each with a settled view, or with `prompt` without waiting for any of them (promptView). */
  async session(principal, { prompt = false, waitedMs } = {}) {
    const state = this.registry.read()
    const projects = Object.values(state.projects).filter(project => project.id && project.state === 'ready' &&
      (principal.kind !== 'agent' || project.id === principal.projectId))
    // A project this machine was removed from stays listed as removed, never silently dropped (#154).
    const removedProjects = principal.kind === 'agent' ? [] : Object.values(state.projects).filter(project => project.id && project.state === 'revoked')
      .map(project => ({ id: project.id, name: project.name, role: project.role, removal: project.removal ?? null, message: removedMessage(project.removal) }))
    // Until an identity is confirmed, the setup agent has only the name it was given, if any.
    const setupAgent = { ...state.setupAgent, name: state.identity ? agentName(state.identity, state.setupAgent) : state.setupAgent.name }
    return { identity: state.identity, device: { ...state.device, machineId: state.machine.machineId }, suggestedIdentity: this.suggestedIdentity, setupAgent,
      projects: await Promise.all(projects.map(project => prompt ? this.promptView(project, principal, waitedMs) : this.projectView(project, principal))), removedProjects }
  }
  /** The project's membership as computed from this client's grow-only record store, read-only. */
  async membership(projectId) {
    const membership = await (await this.runtime(this.project(projectId))).request('/automerge/membership')
    this.rememberNames(projectId, membership)
    return membership
  }
  /** The hub's membership when this client is a replica: the hub's gate decides, and this copy may not have synced yet. */
  async authoritativeMembership(project) {
    return project.role === 'hub' ? this.membership(project.id) : this.remote(project, '/membership')
  }
  /**
   * Which machine signed a request to a hosted project, and what it may do. The project runtime checks the signature
   * against its session and its records; the machine must be a current member, and the Actors it may act as, and
   * whether it may act as its person, come from that machine's records. Its admission adds the device it enrolled.
   */
  async caller(project, runtime, req) {
    const signed = signedHeaders(req.headers)
    requireValue(signed, 'Sign this request with this machine’s key: open a machine session first', 'AUTH_REQUIRED')
    const { machineId } = await runtime.request('/automerge/machine/verify', { ...signed, method: req.method, suffix: req.url, body: signedBody(req.method, req.body) })
    const membership = await this.membership(project.id)
    const access = machineAccess(membership, machineId)
    if (!access) {
      // The removed machine is told who removed it, and whether its person left (#154).
      const removal = removalFor(membership, machineId)
      requireValue(false, removedMessage(removal), 'REVOKED', { records: await runtime.call('removal-records', machineId) })
    }
    const admission = Object.values(project.admissions).find(entry => entry.machineId === machineId)
    this.touch(project, machineId)
    return { id: admission?.id ?? machineId, device: admission?.device ?? { id: machineId, name: machineId }, ...access }
  }
  /** Hub: notes that `machineId` reached it now with a signed request. */
  touch(project, machineId) {
    this.seen.set(`${project.id}:${machineId}`, this.now())
  }
  /**
   * Hub: `{ [machineId]: { connected, lastSeenAt } }` for the project's machines it has seen since it started. Only
   * the project runtime knows which machine a sync socket belongs to (after its handshake), so it reports the live
   * sync sessions; signed requests seen here add to when a machine was last seen.
   */
  async seenFor(project) {
    let peers = {}
    try { peers = (await (await this.runtime(project)).request(AUTOMERGE_PATHS.status)).syncPeers ?? {} } catch { /* Last seen from requests only. */ }
    const result = {}
    for (const [key, at] of this.seen) if (key.startsWith(`${project.id}:`)) result[key.slice(project.id.length + 1)] = { connected: false, lastSeenAt: at }
    for (const [machineId, peer] of Object.entries(peers)) {
      result[machineId] = { connected: peer.connected === true, lastSeenAt: Math.max(result[machineId]?.lastSeenAt ?? 0, peer.lastSeenAt ?? 0) || null }
    }
    return result
  }
  /** Who `machineId` is in the project, for deciding which invitations it may see and revoke. */
  async viewer(project, machineId) {
    const membership = await this.membership(project.id)
    const access = machineAccess(membership, machineId)
    requireValue(access, 'This machine was removed from the project', 'REVOKED')
    return { ...access, machineIds: membership.machines.filter(machine => machine.personId === access.personId).map(machine => machine.id) }
  }
  /**
   * Sends new records through this hub's gate (WorkspaceRuntime.addRecords). A removal ends the removed machine's
   * sessions at once: the project runtime closes its sync socket and drops its signed sessions, and here its
   * admission is marked revoked, its presence ends, and invitations its machine issued are revoked.
   */
  async gate(project, records) {
    const result = await (await this.runtime(project)).request('/automerge/membership/records', { records })
    this.rememberNames(project.id, result.membership)
    if (records.some(record => ['member.remove', 'machine.remove'].includes(record.kind))) this.afterRemoval(project, result.membership)
    return result
  }
  afterRemoval(project, membership) {
    this.rememberNames(project.id, membership)
    const ended = this.registry.update(state => {
      const p = state.projects[project.key], ended = []
      for (const admission of Object.values(p.admissions)) {
        if (admission.state === 'active' && !isMember(membership, admission.machineId)) {
          // Kept so the removed machine is told who removed it, and whether its person left (#154).
          Object.assign(admission, { state: 'revoked', removal: removalFor(membership, admission.machineId) })
          ended.push(admission.id)
        }
      }
      for (const invite of Object.values(state.invites)) {
        if (invite.projectId === project.id && invite.state === 'issued' && !isMember(membership, invite.issuerId)) Object.assign(invite, { state: 'revoked', revokedAt: this.now() })
      }
      return ended
    })
    for (const [sessionId, binding] of this.livePresence) {
      if (binding.projectId !== project.id || !ended.some(id => binding.principalId.startsWith(`${id}:`))) continue
      try { this.presence.end(binding, sessionId) } catch { /* Already expired. */ }
      this.livePresence.delete(sessionId)
    }
  }
  /** Records this machine signed itself go to the hub's gate; on the hub they are checked and gated here. */
  async submitRecords(project, records) {
    if (project.role === 'replica') return this.remote(project, '/records', { records }, 15000)
    return this.acceptRecords(project, this.registry.machineKey.machineId, records)
  }
  /** Hub: removals, role changes and agent labels a member machine signed, each refused with a reason a person can act on. */
  async acceptRecords(project, machineId, records) {
    requireValue(Array.isArray(records) && records.length >= 1 && records.length <= 4, 'Supply one to four records')
    const membership = await this.membership(project.id)
    for (const record of records) {
      requireValue(record?.signer === machineId && record.projectId === project.id, 'Submit only records this machine signed for this project', 'FORBIDDEN')
      const refusal = recordRefusal(membership, record)
      requireValue(!refusal, ...(refusal ?? []))
    }
    const { recordIds } = await this.gate(project, records)
    return { recordIds }
  }
  async presenceAction(project, binding, action, sessionId, input = {}, page = false) {
    for (const [id, entry] of this.livePresence) if (entry.expiresAt <= Date.now()) this.livePresence.delete(id)
    if (action === 'snapshot') return this.presenceNow(project, binding, { page })
    if (project.role === 'replica') {
      const body = { binding: { actorId: binding.actorId, principalId: binding.principalId }, action, sessionId, input }
      if (!page) return this.remote(project, '/presence', body)
      // A page reports again at its next heartbeat, and its polls notice when the hub is back.
      if (this.hubSilent(project)) throw hubAway()
      return this.forPage(project, this.remote(project, '/presence', body, VIEW_STALL_MS))
    }
    if (action === 'start') {
      requireValue(input.kind === undefined || input.kind === binding.kind, 'Presence kind must match the authenticated Actor', 'ACTOR_MISMATCH')
      requireValue(input.harnessId === undefined || input.harnessId === binding.harnessId, 'Harness must match admitted Actor', 'ACTOR_MISMATCH')
      const result = this.presence.start(binding, { ...input, kind: binding.kind, harnessId: binding.harnessId })
      this.livePresence.set(result.sessionId, { ...binding, expiresAt: Date.now() + result.ttlMs })
      return result
    }
    if (action === 'report') {
      // Asked even when no task is named: a report is accepted only while the project's runtime answers.
      const shown = await (await this.runtime(project)).call('shown-tasks', focusKeys(input.focusTaskIds))
      requireValue(Array.isArray(input.focusTaskIds) && input.focusTaskIds.every(id => Object.hasOwn(shown, id)), 'Focus must name tasks in this project', 'INVALID_ARGUMENT')
      const result = this.presence.report(binding, sessionId, input)
      this.livePresence.set(sessionId, { ...binding, expiresAt: Date.now() + result.ttlMs })
      return result
    }
    requireValue(action === 'end', 'Unknown presence action')
    const result = this.presence.end(binding, sessionId)
    this.livePresence.delete(sessionId)
    return result
  }
  /**
   * Removes a person (`member.remove`) or one machine (`machine.remove`), signed by this machine and recorded by the
   * hub's gate, or revokes one of this machine's own agents locally. A machine is named by its machine ID, or by the
   * device ID its profile lists.
   */
  async revoke(project, principal, input) {
    this.human(principal)
    const state = this.registry.read()
    requireValue(['member', 'machine', 'device', 'agent'].includes(input.kind), 'Choose member, machine or agent')
    requireValue(typeof input.id === 'string' && input.id.length <= 200, 'Supply --id')
    // The ID is resolved and checked before the attempt is recorded, so a wrong kind of ID leaves the operation ID free (#152).
    const resolved = input.kind === 'member' ? await this.personFor(project, input.id) : input.kind === 'agent' ? input.id : this.machineFor(project, input.id)
    return this.registry.attempt(`revoke:${project.id}:${state.identity.id}`, input.operationId, { kind: input.kind, id: resolved }, async () => {
      if (input.kind === 'agent') return this.revokeAgent(project, input.id)
      const subject = resolved
      if (input.kind !== 'member') {
        // Removing the machine that hosts the project would cut every member off from it.
        const membership = await this.membership(project.id)
        const owner = membership.people.find(person => person.role === 'owner')
        const host = membership.machines.find(machine => machine.admittedBy === null && machine.personId === owner?.id)
        requireValue(subject !== host?.id, 'This machine hosts the project, so it can’t be removed.', 'FORBIDDEN')
      }
      const record = buildRecord(this.registry.machineKey, { projectId: project.id, kind: input.kind === 'member' ? 'member.remove' : 'machine.remove', subject })
      await this.submitRecords(project, [record])
      // Removing your own person is leaving: this machine goes with it.
      if (input.kind === 'member' && subject === state.identity.id) this.removed(project, { kind: 'person', left: true, by: { personId: subject, name: state.identity.name } })
      return { removed: true, kind: input.kind === 'member' ? 'member' : 'machine', id: subject, recordId: record.recordId,
        ...(input.kind === 'member' && subject === state.identity.id ? { left: true } : {}) }
    })
  }
  /** A person ID for `member` removal: a person ID, or the human Actor ID a profile shows; an agent's ID is refused with advice. */
  async personFor(project, id) {
    const actor = project.people[id]
    requireValue(actor?.kind !== 'agent', 'That is an agent’s ID. To remove a person, use their person ID from pardner client people; to stop one of your agents on this computer, use --kind agent.', 'INVALID_ARGUMENT')
    const personId = actor?.kind === 'human' ? actor.humanId : id
    const membership = await this.membership(project.id)
    requireValue(!membership.removedPeople.includes(personId), 'That person was already removed from this project', 'NOT_FOUND')
    requireValue(membership.people.some(person => person.id === personId),
      'No current member has that ID. Use the person ID that pardner client people lists.', 'NOT_FOUND')
    return personId
  }
  machineFor(project, id) {
    if (isMachineId(id)) return id
    const devices = Object.values(project.people).flatMap(person => person.devices ?? [])
    const machineId = devices.find(device => device.id === id)?.machineId
    requireValue(machineId, 'No machine with that ID in this project. Use the machine ID that client show lists.', 'NOT_FOUND')
    return machineId
  }
  /** Agent grants are this machine's own: revoking one ends its sessions here. Joining a new Agent invitation here restores it. */
  revokeAgent(project, id) {
    const state = this.registry.read(), person = project.people[id]
    requireValue(person?.kind === 'agent', 'No agent with that ID in this project', 'NOT_FOUND')
    requireValue(person.humanId === state.identity.id, 'Agent belongs to another human', 'FORBIDDEN')
    this.registry.update(state => {
      for (const session of Object.values(state.sessions)) if (session.projectId === project.id && session.actorId === id) session.revoked = true
      const p = state.projects[project.key]; p.revokedActors ??= []; if (!p.revokedActors.includes(id)) p.revokedActors.push(id)
    })
    for (const socket of this.sockets) if (socket.clientProject === project.id && socket.clientActor === id) socket.terminate()
    for (const [sessionId, binding] of this.livePresence) {
      if (binding.projectId !== project.id || binding.actorId !== id) continue
      try { this.presence.end(binding, sessionId) } catch { /* Already expired. */ }
      this.livePresence.delete(sessionId)
    }
    return { revoked: true, kind: 'agent', id }
  }
  /** A lost reply must retry the exact signed promise, including its original number and dates. */
  async publishHubNote(project, principal, input) {
    this.human(principal)
    const binding = this.binding(project, principal)
    requireValue(project.role === 'hub', 'Only the computer hosting this project can publish a hub note', 'HUB_REQUIRED')
    const access = await this.localAdmission(project, binding.actorId)
    requireValue(access.humanAllowed && project.people[binding.actorId].kind === 'human', 'Human authority required', 'FORBIDDEN')
    requireValue(input && Object.keys(input).every(key => ['action', 'successor', 'operationId', 'url', 'tailnetId'].includes(key)), 'Unexpected hub note fields')
    const { action, successor = null, operationId } = input
    requireValue(['publish', 'renew', 'retire'].includes(action), 'Choose publish, renew or retire')
    requireValue(successor === null || (action === 'retire' && isMachineId(successor)), 'Only retirement can suggest a successor machine ID')
    requireValue(action === 'publish' || (input.url === undefined && input.tailnetId === undefined), 'Only publication can announce a new address')
    const request = { action, successor, ...(input.url === undefined ? {} : { url: manualOrigin(input.url) }),
      ...(input.tailnetId === undefined ? {} : { tailnetId: input.tailnetId }) }
    requireValue(!Object.hasOwn(request, 'tailnetId') || (typeof request.tailnetId === 'string' && (request.url || this.options.publicUrl)),
      'Supply a tailnet ID and an HTTPS origin')
    return this.registry.attempt(`hub-note:${project.id}`, operationId, request, async (attempt, checkpoint) => {
      const runtime = await this.runtime(project)
      const note = attempt.note ?? await runtime.call('prepare-hub-note', request)
      if (!attempt.note) checkpoint({ note })
      return runtime.call('publish-hub-note', note)
    })
  }
  /** Owner only: a `member.role` naming the head of the person's role chain, so concurrent changes stay ordered. */
  async changeRole(project, principal, input) {
    this.human(principal)
    requireValue(['admin', 'member'].includes(input.role), 'Choose the admin or member role')
    requireValue(typeof input.personId === 'string', 'Supply --person')
    return this.registry.attempt(`role:${project.id}`, input.operationId, { personId: input.personId, role: input.role }, async () => {
      const target = (await this.authoritativeMembership(project)).people.find(person => person.id === input.personId)
      requireValue(target, 'That person is not a current member of this project', 'NOT_FOUND')
      const record = buildRecord(this.registry.machineKey, { projectId: project.id, kind: 'member.role', subject: input.personId,
        role: input.role, replaces: target.roleRecord ?? null })
      await this.submitRecords(project, [record])
      return { personId: input.personId, role: input.role, recordId: record.recordId }
    })
  }
  /** Leaves the project: this machine signs `member.remove` for its own person. The owner can't leave. */
  async leave(project, principal, input) {
    this.human(principal)
    const state = this.registry.read()
    return this.revoke(project, principal, { kind: 'member', id: state.identity.id, operationId: input.operationId })
  }
  /**
   * Sets this person's display name and email in the project with a `profile` record, signed by this machine, and
   * keeps them as this computer's identity for projects it starts or joins later. Agent names are not changed.
   */
  async editProfile(project, principal, input) {
    this.human(principal)
    const identity = profile(input)
    const state = this.registry.read()
    return this.registry.attempt(`profile:${project.id}`, input.operationId, identity, async () => {
      const record = buildRecord(this.registry.machineKey, { projectId: project.id, kind: 'profile', subject: state.identity.id,
        displayName: identity.name, email: identity.email })
      await this.submitRecords(project, [record])
      this.registry.update(next => { next.identity = { ...next.identity, ...identity } })
      return { personId: state.identity.id, ...identity, recordId: record.recordId }
    })
  }
  /**
   * The People view of `project` from this machine's records (lib/client-people.js), with live presence and, from the
   * hub, when each machine was last seen. It opens offline; the hub re-checks every action taken from it.
   */
  async peopleFor(project, principal) {
    this.binding(project, principal)
    const state = this.registry.read()
    const membership = await this.membership(project.id)
    const machineId = this.registry.machineKey.machineId
    if (project.role === 'replica' && membership.removedMachines.includes(machineId)) throw this.removed(project, removalFor(membership, machineId))
    const page = isPage(principal)
    let hubReachable = true
    const lastSeen = async () => {
      if (project.role === 'hub') return this.seenFor(project)
      try { return (await this.hubView(project, 'machines', () => this.ask(project, '/machines', undefined, VIEW_STALL_MS), { page })).machines } catch (error) {
        if (error.code !== 'HUB_UNAVAILABLE') throw error
        hubReachable = false
        return null
      }
    }
    const whoIsHere = this.presenceAction(project, this.binding(project, principal), 'snapshot', null, {}, page)
      .catch(error => { if (error.code === 'REVOKED') throw error; return null })
    // Asked together: a silent hub makes each take its whole limit.
    const [seen, presence] = await Promise.all([lastSeen(), whoIsHere])
    return peopleView({ membership, project: this.registry.read().projects[project.key], machineId, localDevice: state.device,
      presence: presence?.available === false ? null : presence, seen, hubReachable, now: this.now() })
  }
  /**
   * The project's Actors, each with whether a message saved here can reach it now (lib/client-people.js actorReach). A hub
   * that syncing has already lost is not asked again, and one that gives no usable answer soon can't say who is online.
   * `namesOnly` asks it nothing, for a message that notifies nobody.
   */
  async reachFor(project, principal, { namesOnly = false } = {}) {
    this.binding(project, principal)
    if (project.role === 'replica') await this.localAdmission(project)
    const { hubConnected, actors } = await (await this.runtime(project)).call('reach')
    const membership = await this.membership(project.id)
    let seen = null
    if (project.role === 'hub') seen = await this.seenFor(project)
    else if (hubConnected && !namesOnly) {
      // One request may open a session first, and each step has its own limit, so the whole check has one too.
      const asked = this.remote(project, '/machines', undefined, VIEW_STALL_MS).then(answer => answer.machines, error => {
        if (error.code === 'REVOKED') throw error
        return null
      })
      let timer
      try { seen = await Promise.race([asked, new Promise(resolve => { timer = setTimeout(resolve, VIEW_STALL_MS, null) })]) } finally { clearTimeout(timer) }
    }
    const view = { membership, machineId: this.registry.machineKey.machineId, seen, hubReachable: seen !== null }
    const people = this.actors(project)
    return { observedAt: this.now(), actors: actors.map(actor => ({ ...actor, displayName: people[actor.id]?.displayName ?? actor.displayName, reach: actorReach(view, actor.id) })) }
  }
  async start() {
    this.options.publicUrl ??= this.registry.read().publicUrl
    if (this.options.publicUrl) {
      const publicUrl = new URL(this.options.publicUrl)
      // Plain HTTP is accepted only for a gateway on this machine's loopback (a local relay or test network gate).
      const loopback = publicUrl.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(publicUrl.hostname)
      requireValue((publicUrl.protocol === 'https:' || loopback) && publicUrl.pathname === '/' && !publicUrl.search && !publicUrl.hash && !publicUrl.username && !publicUrl.password,
        'Public gateway must be an explicit HTTPS origin, or an HTTP origin on loopback')
      this.options.publicUrl = publicUrl.origin
    }
    const app = express()
    this.app = app
    app.disable('x-powered-by')
    app.use((req, res, next) => {
      res.set({ 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer', 'X-Frame-Options': 'DENY', 'Content-Security-Policy': "frame-ancestors 'none'" })
      if (this.stopping) return res.set('Connection', 'close').status(503).json({ code: 'SERVICE_STOPPING', error: 'Client is stopping' })
      res.once('finish', () => { if (this.stopping) this.server.closeIdleConnections() })
      // The shared listener (lib/client-share.js) has already checked this request's host and path.
      if (req.pardnerShare) return next()
      const remoteRoute = req.path === `${CLIENT_API}/enroll` || req.path.startsWith(`${CLIENT_API}/replica/`)
      const allowedHosts = this.url ? [new URL(this.url).host, ...(remoteRoute && this.options.publicUrl ? [new URL(this.options.publicUrl).host] : [])] : []
      if (this.url && !allowedHosts.includes(req.headers.host)) return res.status(403).json({ code: 'ORIGIN_REJECTED', error: 'Open the configured client address' })
      if (req.headers.origin && req.headers.origin !== this.url) return res.status(403).json({ code: 'ORIGIN_REJECTED', error: 'Origin not allowed' })
      next()
    })
    app.use(express.json({ limit: '1mb' }))
    const handle = fn => (req, res, next) => Promise.resolve().then(() => fn(req, res)).catch(next)
    app.get('/pardner/config', (_req, res) => res.json({ mode: 'client', clientApiBase: CLIENT_API }))
    app.post(['/bootstrap', `${CLIENT_API}/bootstrap`], handle(async (req, res) => {
      requireValue(req.headers.origin === this.url, 'Browser origin required', 'ORIGIN_REJECTED')
      const token = this.auth.exchange(req.body.grant, req.headers.origin)
      res.setHeader('Set-Cookie', `${this.auth.cookieName}=${token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=31536000${this.url.startsWith('https:') ? '; Secure' : ''}`)
      res.json(await this.session(this.auth.authenticate({ headers: { authorization: `Bearer ${token}` } }), { prompt: true }))
    }))
    // The enrollment point: a new machine stores its join request and polls it with its recipient proof.
    app.post(`${CLIENT_API}/enroll`, handle(async (req, res) => {
      // The genesis names the owner; only a caller holding the invitation or its request's recipient proof gets it.
      // Any other caller reaches the handlers, which refuse it alike on either listener whether or not its offer exists.
      const proven = this.invites.proven(req.body)
      if (proven) {
        if (req.pardnerShare) requireValue(this.share.on(proven.projectId), 'Invalid invitation', 'AUTH_REQUIRED')
        const { genesis } = this.project(proven.projectId)
        signJsonResponse(req, res, this.registry.machineKey, proven.projectId, req.originalUrl, { genesis })
      }
      if (req.body?.action === 'status') return res.json(this.invites.requestStatus(req.body.offerId, req.body.requestId, req.body.recipientProof))
      if (req.body?.action === 'agent') return res.json(this.invites.enrolledAgent(req.body))
      requireValue(req.body?.action === 'request', 'Unknown enrollment action')
      res.json(await this.invites.request(req.body))
    }))
    // Routes for other machines. A session opens with the machine handshake; every other request is signed.
    app.use(`${CLIENT_API}/replica/:id`, handle(async (req, res) => {
      const project = this.project(req.params.id)
      requireValue(project.role === 'hub', 'This service is not the authority', 'HUB_REQUIRED')
      signJsonResponse(req, res, this.registry.machineKey, project.id, req.url)
      const runtime = this.liveRuntime(project)
      if (req.method === 'POST' && ['/session', '/session/confirm'].includes(req.path)) return res.json(await runtime.request(req.path, req.body ?? {}))
      const admission = await this.caller(project, runtime, req)
      if (req.path === '/presence' && req.method === 'POST') {
        const id = req.body.binding?.actorId
        requireValue(admission.actorIds.includes(id), 'Presence Actor not admitted on device', 'ACTOR_MISMATCH')
        requireValue(typeof req.body.binding?.principalId === 'string', 'Presence principal required')
        const person = project.people[id]
        const binding = { projectId: project.id, actorId: id, deviceId: admission.device.id, deviceName: admission.device.name,
          principalId: `${admission.id}:${req.body.binding.principalId}`, harnessId: person.harnessId, kind: person.kind === 'agent' ? 'agent' : 'browser' }
        return res.json(await this.presenceAction(project, binding, req.body.action, req.body.sessionId, req.body.input))
      }
      if (req.path === '/membership' && req.method === 'GET') return res.json(await this.membership(project.id))
      if (req.path === '/machines' && req.method === 'GET') return res.json({ machines: await this.seenFor(project) })
      if (req.path === '/records' && req.method === 'POST') {
        requireValue(admission.humanAllowed || req.body.records?.every(record => record?.kind === 'agent.name'), 'Human authority required', 'FORBIDDEN')
        return res.json(await this.acceptRecords(project, admission.machineId, req.body.records))
      }
      if (req.path === '/agents' && req.method === 'POST') {
        return res.json(req.body?.offerId !== undefined || req.body?.secret !== undefined
          ? await this.invites.redeemAgent(project, admission.machineId, req.body)
          : await this.enrollAgent(project, admission.machineId, req.body))
      }
      if (req.path === '/invites' && req.method === 'POST') {
        requireValue(admission.humanAllowed, 'Human authority required', 'FORBIDDEN')
        if (req.body.action === 'routes') return res.json(this.invites.routesFor(project, req.body.purpose, { remote: true }))
        if (req.body.action === 'issue') return res.json(await this.invites.registerRemote(project, admission, req.body.offer, req.body.secret))
        const viewer = await this.viewer(project, admission.machineId)
        if (req.body.action === 'list') return res.json(await this.invites.listFor(project, viewer, req.body))
        requireValue(req.body.action === 'revoke', 'Unknown invitation action')
        return res.json(this.invites.revokeFor(project, viewer, req.body.inviteId))
      }
      if (req.path === '/join-requests' && req.method === 'POST') {
        requireValue(admission.humanAllowed, 'Human authority required', 'FORBIDDEN')
        const { action, requestId } = req.body
        if (action === 'list') return res.json(await this.invites.pendingFor(project, admission.machineId))
        if (action === 'nonce') return res.json(await this.invites.setNonce(project, admission.machineId, requestId, req.body.nonce))
        if (action === 'approve') return res.json(await this.invites.approve(project, admission.machineId, requestId, req.body.record))
        requireValue(action === 'reject', 'Unknown join request action')
        return res.json(await this.invites.reject(project, admission.machineId, requestId))
      }
      res.json(await nativeRequest(this, project, admission, req.path, req.method, req.body))
    }))
    app.use(CLIENT_API, (req, _res, next) => {
      try {
        req.principal = this.auth.authenticate(req)
        if (!['GET', 'HEAD'].includes(req.method) && !req.headers.authorization) requireValue(req.headers.origin === this.url && req.is('application/json'), 'Same-origin JSON required', 'ORIGIN_REJECTED')
        next()
      } catch (error) { next(error) }
    })
    app.post(`${CLIENT_API}/open`, handle(async (req, res) => {
      requireValue(req.principal.kind === 'operator', 'Local operator authority required', 'FORBIDDEN')
      this.human(req.principal)
      res.json({ url: `${this.url}/pardner/#grant=${this.auth.browserGrant(this.url)}` })
    }))
    app.head(`${CLIENT_API}/session`, (_req, res) => res.set({
      [CLIENT_REGISTRY_HEADER]: String(REGISTRY_VERSION), [CLIENT_SCHEMA_HEADER]: String(SCHEMA_VERSION),
    }).end())
    app.get(`${CLIENT_API}/session`, handle(async (req, res) => res.json(await this.session(req.principal, { prompt: req.query.wait === 'no', waitedMs: Number(req.query.waited) || 0 }))))
    // Only the local operator token (client-connection.json) may stop the service; browser cookie sessions cannot.
    app.post(`${CLIENT_API}/shutdown`, handle(async (req, res) => {
      requireValue(req.principal.kind === 'operator', 'Local operator authority required', 'FORBIDDEN')
      res.once('finish', () => { this.stop() })
      res.json({ stopping: true })
    }))
    app.post(`${CLIENT_API}/identity`, handle(async (req, res) => {
      this.human(req.principal)
      const identity = profile(req.body)
      await this.registry.attempt(`identity:${this.registry.read().clientId}`, req.body.operationId, identity, async () => {
        this.registry.update(state => {
          requireValue(!state.identity || (state.identity.name === identity.name && state.identity.email === identity.email),
            `This client already has an identity (${state.identity?.name} <${state.identity?.email}>); it can't be changed. To use a different identity, start a separate client directory.`,
            'IDENTITY_EXISTS', state.identity && { identity: { name: state.identity.name, email: state.identity.email } })
          // A person's ID belongs to the machine they first join or start a project with: this one.
          state.identity ??= { id: this.registry.machineKey.machineId, ...identity }
        })
        return true
      })
      res.json(await this.session(req.principal))
    }))
    app.post(`${CLIENT_API}/projects`, handle(async (req, res) => res.json(await createProject(this, req.principal, req.body))))
    app.post(`${CLIENT_API}/join`, handle(async (req, res) => res.json(await joinProject(this, req.principal, req.body))))
    app.get(`${CLIENT_API}/projects/:id`, handle(async (req, res) => {
      const project = this.project(req.params.id), binding = this.binding(project, req.principal)
      let membership
      try { membership = await this.membership(project.id) } catch (error) { membership = { available: false, code: error.code ?? 'RUNTIME_FAILED' } }
      // The records may hold this machine's removal before the hub refuses it.
      const machineId = this.registry.machineKey.machineId
      if (project.role === 'replica' && membership.removedMachines?.includes(machineId)) throw this.removed(project, removalFor(membership, machineId))
      // A page needs this member's own runtime to open the board, and never the hub, whose answers count only if they come
      // almost at once. A command asks once, so it gives the hub a few seconds, and so does a page that asks again for them.
      if (project.role === 'replica') await this.runtime(project)
      const page = isPage(req.principal), waits = !page || req.query.wait === 'hub'
      const waiting = { page, waitMs: waits ? undefined : LOCAL_VIEW_MS }
      // The people list can be long and keep arriving for many seconds. It is saved here when it is complete, so a page
      // that waits is answered without it and asks again.
      const forPeople = page && waits ? { page, waitMs: VIEW_STALL_MS } : waiting
      const asked = Promise.all([this.people(project, forPeople), this.presenceNow(project, binding, waiting)])
      // Sync can come back during a longer wait, so the status is read after it.
      if (waits) await asked
      const [view, [{ people, answered }, presence]] = await Promise.all([this.projectView(project, req.principal), asked])
      res.json({ project: view, actors: Object.values(this.actors(project, people)), presence,
        hubAnswered: answered && presence?.available === true, membership })
    }))
    app.get(`${CLIENT_API}/projects/:id/export`, handle(async (req, res) => {
      requireValue(req.principal.kind === 'operator', 'Local operator authority required', 'FORBIDDEN')
      const project = this.project(req.params.id), runtime = await this.runtime(project)
      const { doc } = await runtime.request(AUTOMERGE_PATHS.doc)
      const status = await runtime.request(AUTOMERGE_PATHS.status)
      requireValue(status.savedLocally && !status.storageError, 'Local storage is not confirmed saved', 'STORAGE_FAILED')
      res.json({ format: 'pardner-workspace-view-v1', workspaceId: project.id, exportedAt: new Date().toISOString(),
        savedLocally: true, doc, restoreRequires: 'Complete cold client backup; this readable content view is not a replica or credential backup' })
    }))
    app.post(`${CLIENT_API}/projects/:id/revoke`, handle(async (req, res) => {
      const project = this.project(req.params.id); this.binding(project, req.principal)
      res.json(await this.revoke(project, req.principal, req.body))
    }))
    app.post(`${CLIENT_API}/projects/:id/role`, handle(async (req, res) => {
      const project = this.project(req.params.id); this.binding(project, req.principal)
      res.json(await this.changeRole(project, req.principal, req.body))
    }))
    app.get(`${CLIENT_API}/projects/:id/hubs`, handle(async (req, res) => {
      const project = this.project(req.params.id)
      const binding = this.binding(project, req.principal)
      await this.localAdmission(project, binding.actorId)
      const view = await (await this.runtime(project)).call('hub-notes')
      if (req.principal.kind !== 'operator') delete view.contact
      res.json(view)
    }))
    app.post(`${CLIENT_API}/projects/:id/repoint`, handle(async (req, res) => {
      const project = this.project(req.params.id)
      requireValue(req.principal.kind === 'operator', 'Use the local client command to repoint this machine', 'FORBIDDEN')
      requireValue(project.role === 'replica' && project.state === 'ready', 'Only an enrolled member can repoint a hub')
      const { hub, url, operationId } = req.body
      requireValue(hub === this.hubPin(project), 'Supply the pinned hub machine ID', 'HUB_PIN_UNAVAILABLE')
      const origin = manualOrigin(url)
      const result = await this.registry.attempt(`repoint:${project.id}`, operationId, { hub, origin }, async (attempt, checkpoint) => {
        const runtime = await this.runtime(project)
        const { number, version } = attempt.previous ?? (await runtime.call('hub-notes')).contact
        if (!attempt.previous) checkpoint({ previous: { number, version } })
        return runtime.call('repoint', { hub, origin, number, version, id: attempt.id })
      })
      res.json({ hub: result.hub, origin: result.origin, number: result.number })
    }))
    app.post(`${CLIENT_API}/projects/:id/hubs`, handle(async (req, res) => {
      const note = await this.publishHubNote(this.project(req.params.id), req.principal, req.body)
      res.json({ note })
    }))
    // The operator of a restored hub confirms that no machine holds newer state, so the hub serves again.
    app.post(`${CLIENT_API}/projects/:id/resume`, handle(async (req, res) => {
      const project = this.project(req.params.id); this.binding(project, req.principal); this.human(req.principal)
      requireValue(project.role === 'hub', 'Only the computer that hosts a project waits after a restore', 'HUB_REQUIRED')
      res.json({ hub: await (await this.runtime(project)).request('/automerge/hub/resume', {}) })
    }))
    // Sharing a hosted project with other computers: its state, and the switch (lib/client-share.js).
    app.get(`${CLIENT_API}/projects/:id/share`, handle(async (req, res) => {
      const project = this.project(req.params.id); this.binding(project, req.principal); this.human(req.principal)
      res.json({ share: this.share.view(project) })
    }))
    app.post(`${CLIENT_API}/projects/:id/share`, handle(async (req, res) => {
      const project = this.project(req.params.id), binding = this.binding(project, req.principal); this.human(req.principal)
      requireValue(project.people[binding.actorId].kind === 'human', 'Human authority required', 'FORBIDDEN')
      res.json({ share: await this.share.set(project, req.body.on) })
    }))
    app.get(`${CLIENT_API}/projects/:id/people`, handle(async (req, res) => {
      const project = this.project(req.params.id); this.human(req.principal)
      res.json(await this.peopleFor(project, req.principal))
    }))
    // Agents read this too, after they save a message, so it holds no more than names and when a machine was last seen.
    app.get(`${CLIENT_API}/projects/:id/reach`, handle(async (req, res) => res.json(await this.reachFor(this.project(req.params.id), req.principal, { namesOnly: req.query.names === 'only' }))))
    app.post(`${CLIENT_API}/projects/:id/leave`, handle(async (req, res) => {
      const project = this.project(req.params.id); this.binding(project, req.principal)
      res.json(await this.leave(project, req.principal, req.body))
    }))
    app.post(`${CLIENT_API}/projects/:id/profile`, handle(async (req, res) => {
      const project = this.project(req.params.id); this.binding(project, req.principal)
      res.json(await this.editProfile(project, req.principal, req.body))
    }))
    // Join requests this machine may approve: list them, fix the code, then approve with the code both screens show, or reject.
    const approver = req => {
      const project = this.project(req.params.id), binding = this.binding(project, req.principal); this.human(req.principal)
      requireValue(project.people[binding.actorId].kind === 'human', 'Human authority required', 'FORBIDDEN')
      return project
    }
    app.get(`${CLIENT_API}/projects/:id/join-requests`, handle(async (req, res) => res.json(await this.invites.approverRequests(approver(req), req.principal))))
    app.post(`${CLIENT_API}/projects/:id/join-requests/:requestId/code`, handle(async (req, res) =>
      res.json(await this.invites.revealCode(approver(req), req.params.requestId))))
    app.post(`${CLIENT_API}/projects/:id/join-requests/:requestId/approve`, handle(async (req, res) =>
      res.json(await this.invites.approveRequest(approver(req), req.params.requestId, req.body.code))))
    app.post(`${CLIENT_API}/projects/:id/join-requests/:requestId/reject`, handle(async (req, res) =>
      res.json(await this.invites.rejectRequest(approver(req), req.params.requestId))))
    app.post(`${CLIENT_API}/projects/:id/agent-grant`, handle(async (req, res) => {
      requireValue(req.principal.kind === 'operator', 'Local operator authority required', 'FORBIDDEN')
      const project = this.project(req.params.id), state = this.registry.read()
      if (project.state === 'revoked') requireValue(false, removedMessage(project.removal), 'REVOKED', { removal: project.removal ?? null })
      const harnessId = requireHarnessId(req.body.harnessId ?? state.setupAgent.harnessId)
      const id = actorId(state.identity.id, harnessId)
      requireValue((req.body.actorId === undefined || req.body.actorId === id) &&
        (req.body.humanId === undefined || req.body.humanId === state.identity.id), 'Agent must belong to the local human', 'ACTOR_MISMATCH')
      const given = setupAgent({ harnessId, name: req.body.name ?? null, model: req.body.model ?? null, managedBy: req.body.managedBy ?? null })
      const person = project.people[id]
      requireValue(!project.revokedActors?.includes(id), 'This agent was revoked on this computer. Join a new Agent invitation here to restore it.', 'ACTOR_REVOKED')
      const enrolledHere = person?.kind === 'agent' && person.humanId === state.identity.id && person.harnessId === harnessId &&
        person.devices?.some(device => device.id === state.device.id)
      if (enrolledHere) {
        requireAgentName(state.identity, given, person)
        await this.localAdmission(project, id)
      } else {
        requireValue(req.body.harnessId !== undefined && given.name,
          'Harness is not enrolled on this device; pass --harness and --name to enroll it, or join an Agent invitation first', 'FORBIDDEN')
        requireAgentName(state.identity, given, person)
        await enrollAgentHere(this, project, given)
      }
      const updated = this.project(project.id)
      const reporting = updated.agentReporting?.[id] ?? (harnessId === state.setupAgent.harnessId ? state.setupAgent : {})
      res.json({ token: this.auth.agentGrant(updated.id, id, state.device.id), actorId: id, projectId: updated.id,
        harnessId, ...(reporting.model ? { model: reporting.model } : {}), ...(reporting.managedBy ? { managedBy: reporting.managedBy } : {}) })
    }))
    app.get(`${CLIENT_API}/projects/:id/invites`, handle(async (req, res) => {
      const project = this.project(req.params.id); this.binding(project, req.principal); this.human(req.principal)
      requireValue(project.people[this.binding(project, req.principal).actorId].kind === 'human', 'Human authority required', 'FORBIDDEN')
      const page = { limit: req.query.limit, offset: req.query.offset }
      res.json(project.role === 'replica' ? await this.hubList(project, req.principal, '/invites', page)
        : await this.invites.listFor(project, await this.viewer(project, this.registry.machineKey.machineId), page))
    }))
    app.post(`${CLIENT_API}/projects/:id/invites`, handle(async (req, res) => {
      const project = this.project(req.params.id); this.binding(project, req.principal)
      res.json(await this.invites.issue(project, req.principal, req.body))
    }))
    app.post(`${CLIENT_API}/projects/:id/invites/:inviteId/revoke`, handle(async (req, res) => {
      const project = this.project(req.params.id); this.binding(project, req.principal); this.human(req.principal)
      requireValue(project.people[this.binding(project, req.principal).actorId].kind === 'human', 'Human authority required', 'FORBIDDEN')
      res.json(project.role === 'replica' ? await this.remote(project, '/invites', { action: 'revoke', inviteId: req.params.inviteId }) :
        this.invites.revokeFor(project, await this.viewer(project, this.registry.machineKey.machineId), req.params.inviteId))
    }))
    app.get(`${CLIENT_API}/projects/:id/presence`, handle(async (req, res) => {
      const project = this.project(req.params.id)
      res.json(await this.presenceAction(project, this.binding(project, req.principal), 'snapshot', null, {}, isPage(req.principal)))
    }))
    app.post(`${CLIENT_API}/projects/:id/sessions`, handle(async (req, res) => {
      const project = this.project(req.params.id)
      res.json(await this.presenceAction(project, this.binding(project, req.principal), 'start', null, req.body, isPage(req.principal)))
    }))
    app.post(`${CLIENT_API}/projects/:id/sessions/:sessionId/:action`, handle(async (req, res) => {
      const project = this.project(req.params.id)
      requireValue(['report', 'end'].includes(req.params.action), 'Unknown session route', 'NOT_FOUND')
      res.json(await this.presenceAction(project, this.binding(project, req.principal), req.params.action, req.params.sessionId, req.body, isPage(req.principal)))
    }))
    app.use(`${CLIENT_API}/projects/:id/api`, handle(async (req, res) => {
      const project = this.project(req.params.id)
      requireValue(!req.headers['x-pardner-workspace'] || req.headers['x-pardner-workspace'] === project.id, 'Wrong workspace', 'WORKSPACE_MISMATCH')
      const url = new URL(req.url, this.url)
      const proxy = signal => workspaceProxy(this, project, req.principal, req.method, url, req.body, req.headers.origin ?? null, signal)
      if (req.method !== 'POST' || url.pathname !== AUTOMERGE_PATHS.wait) return res.json(await proxy())

      if (res.destroyed) return
      const disconnected = new AbortController()
      res.once('close', () => disconnected.abort())
      const signal = AbortSignal.any([this.waitShutdown.signal, disconnected.signal])
      try {
        signal.throwIfAborted()
        const result = await proxy(signal)
        signal.throwIfAborted()
        this.binding(this.project(project.id), this.auth.authenticate(req))
        res.json(result)
      } catch (error) { if (!res.destroyed) throw error }
    }))
    const uiDirectory = this.options.uiDirectory ?? fileURLToPath(new URL('../ui-prototype/dist', import.meta.url))
    // The build names each asset by its content, so a browser may keep it; every other answer stays `no-store`.
    app.use('/pardner/assets', express.static(join(uiDirectory, 'assets'), { setHeaders: res => res.set('Cache-Control', 'public, max-age=31536000, immutable') }))
    app.use('/pardner', express.static(uiDirectory))
    app.use((_req, res) => res.status(404).json({ code: 'NOT_FOUND', error: 'Route not found' }))
    app.use((error, _req, res, _next) => {
      const status = { AUTH_REQUIRED: 401, FORBIDDEN: 403, ACTOR_MISMATCH: 403, PROJECT_MISMATCH: 403, REPLICA_REQUIRED: 403,
        REVOKED: 403, ACTOR_REVOKED: 403, ORIGIN_REJECTED: 403, NOT_FOUND: 404, SESSION_EXPIRED: 410, INVITE_EXPIRED: 410, INVITE_USED: 409,
        RECORD_REFUSED: 403, JOIN_REJECTED: 403, REQUEST_EXPIRED: 410, REQUEST_CLOSED: 409, CODE_REQUIRED: 409, CODE_MISMATCH: 409, CODE_COLLISION: 409,
        MACHINE_REMOVED: 403, PERSON_REMOVED: 403, ALREADY_MEMBER: 409, TOO_MANY_REQUESTS: 429,
        OPERATION_ID_REUSED: 409, STALE_UPDATE: 409, STALE_PRESENCE_REPORT: 409, IDENTITY_EXISTS: 409, IDENTITY_MISMATCH: 409,
        HUB_REQUIRED: 409, WORKSPACE_MISMATCH: 409, BOARD_CHANGED: 409, AGENT_NAME_CONFLICT: 409, PUBLIC_URL_REQUIRED: 409, TUNNEL_UNAVAILABLE: 503, INVALID_INVITATION: 400,
        INVITATION_UNREACHABLE: 409, PRESENCE_LIMIT: 429, FIRST_DOWNLOAD_IN_PROGRESS: 409,
        // Machine handshake and signed-request refusals, as the project runtime reports them.
        SESSION_UNKNOWN: 401, REQUEST_REPLAYED: 401, NOT_MEMBER: 403, ROUTE_REJECTED: 403, WRONG_PROJECT: 403, NO_MACHINES: 403,
        HANDSHAKE_INVALID: 400, HANDSHAKE_VERSION: 400, RESPONDER_NOT_MEMBER: 502, MACHINE_KEY_UNAVAILABLE: 500,
        // Service-side conditions are 5xx so browser and CLI retries keep their operation identity.
        HUB_UNAVAILABLE: 503, HUB_WAITING: 503, UNSIGNED_ENROLLMENT_REPLY: 503, LOCAL_SERVICE_UNAVAILABLE: 503,
        SERVICE_STOPPING: 503, REGISTRATION_PENDING: 503, RUNTIME_TIMEOUT: 503, FIRST_DOWNLOAD_PENDING: 503,
        RUNTIME_FAILED: 500, INTERNAL_ERROR: 500, DAMAGED_STORAGE: 500, OUT_OF_MEMORY: 500, STORAGE_FAILED: 507, STORAGE_IN_USE: 503 }[error.code] ?? (error.code ? 400 : 500)
      res.status(status).json({ code: error.code ?? 'INTERNAL_ERROR', error: error.code ? error.message : 'Client request failed', ...(error.details ? { details: error.details } : {}) })
    })
    // A browser can open a connection without sending a request. Node's idle
    // keep-alive cleanup can miss these sockets when the listener closes.
    this.server = createServer((req, res) => {
      this.awaitingRequest.delete(req.socket)
      app(req, res)
    })
    this.server.on('connection', socket => {
      if (this.stopping) return socket.destroy()
      this.awaitingRequest.add(socket)
      socket.once('close', () => this.awaitingRequest.delete(socket))
    })
    this.websockets = new WebSocketServer({ noServer: true })
    this.server.on('upgrade', (req, socket, head) => this.onUpgrade(req, socket, head))
    const port = this.options.port ?? this.registry.read().port
    await new Promise((resolve, reject) => {
      this.server.once('error', error => reject(error.code === 'EADDRINUSE'
        ? Object.assign(new Error(`Port ${port} is in use by another process; choose another --http-port`), { code: 'PORT_IN_USE' }) : error))
      this.server.listen(port, '127.0.0.1', resolve)
    })
    this.url = `http://127.0.0.1:${this.server.address().port}`
    this.gatewayUrl = this.options.publicUrl ?? this.url
    // Hosted projects accept the handshake on every origin this client has given to an enrolled machine.
    await this.share.prepare()
    if (!this.setupNotes.commit) this.setupNotes.commit = await new Promise(resolve => execFile('git', ['-C', fileURLToPath(new URL('..', import.meta.url)), 'rev-parse', 'HEAD'],
      { timeout: 5000 }, (error, stdout) => resolve(error ? null : stdout.trim())))
    this.registry.update(state => { state.port = this.server.address().port; state.publicUrl = this.options.publicUrl ?? null
      if (this.options.gitDirectory) state.worktree = resolve(this.options.gitDirectory)
      state.origins = [...new Set([...(state.origins ?? []), this.url, this.gatewayUrl, this.share.origin])] })
    const { operatorToken, device, setupAgent: agent, port: savedPort, publicUrl, worktree } = this.registry.read()
    await atomicWrite(join(this.registry.directory, 'client-connection.json'), JSON.stringify({
      url: this.url, token: operatorToken, pid: process.pid,
      // Let up compare options without opening the live database or printing private values.
      settings: { 'http-port': String(savedPort), 'public-url': publicUrl, worktree, 'device-name': device.name,
        harness: agent.harnessId, name: agent.name, model: agent.model, 'managed-by': agent.managedBy },
    }))
    await Promise.all(Object.values(this.registry.read().projects).filter(p => p.state === 'ready').map(async p => { try { await this.runtime(p) } catch { /* One failed project must not prevent other projects opening. */ } }))
    // Routes come back in the background: a slow or absent network must not hold up the local board.
    void this.share.start()
  }
  onUpgrade(req, socket, head) {
    this.awaitingRequest.delete(socket)
    // The caller can hang up at any point, even before a refusal is written. Unhandled, that error ends this process.
    socket.on('error', () => {})
    if (this.stopping) { socket.destroy(); return }
    this.upgradeSockets.add(socket)
    socket.once('close', () => this.upgradeSockets.delete(socket))
    const work = this.upgrade(req, socket, head).catch(() => {
      if (!socket.destroyed) socket.end('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n', () => socket.destroy())
    }).finally(() => { this.upgrades.delete(work) })
    this.upgrades.add(work)
  }
  async upgrade(req, socket, head) {
    // A socket from the shared listener was checked there: it is a shared project's machine socket on the advertised host.
    requireValue(!this.stopping && (req.pardnerShare || ([new URL(this.url).host, ...(req.url.startsWith(`${CLIENT_API}/replica/`) && this.options.publicUrl ? [new URL(this.options.publicUrl).host] : [])].includes(req.headers.host) && (!req.headers.origin || req.headers.origin === this.url))), 'Wrong origin', 'AUTH_REQUIRED')
    const url = new URL(req.url, this.url)
    const browser = url.pathname.match(/^\/pardner\/client\/v1\/projects\/([^/]+)\/ws$/)
    const native = url.pathname.match(/^\/pardner\/client\/v1\/replica\/([^/]+)\/native$/)
    requireValue(browser || native, 'Unknown socket', 'AUTH_REQUIRED')
    const project = this.project((browser ?? native)[1])
    let socketActorId = null
    if (browser) {
      const principal = this.auth.authenticate(req), binding = this.binding(project, principal)
      this.auth.consume(url.searchParams.get('ticket'), project.id, req.headers.origin ?? null, binding.principalId)
      socketActorId = binding.actorId
    } else {
      // Another machine is admitted by the machine handshake, which the project runtime runs on this socket before
      // any document data; this client only carries the socket to it, and only to a project it hosts and runs.
      requireValue(project.role === 'hub', 'This project is not hosted here', 'AUTH_REQUIRED')
      this.liveRuntime(project)
      requireValue((this.nativeSockets.get(project.id) ?? 0) < NATIVE_SOCKET_LIMIT, 'Too many machine connections', 'TOO_MANY_REQUESTS')
    }
    // Only an authenticated socket may start or wake a project runtime.
    const runtime = await this.runtime(project)
    const ticket = await runtime.request(AUTOMERGE_PATHS.wsTicket, native ? { purpose: TICKET_PURPOSE.replica } : { purpose: TICKET_PURPOSE.ui },
      native ? { 'x-pardner-native-token': project.internalSocketToken } : {})
    requireValue(!this.stopping && !socket.destroyed, 'Client is stopping', 'SERVICE_STOPPING')
    const upstream = new WebSocket(`ws://127.0.0.1:${runtime.connection.wsPort}/${native ? 'automerge' : ''}?ticket=${ticket.ticket}${browser ? '&view=board' : ''}${browser && url.searchParams.get('changes') === '1' ? '&changes=1' : ''}`,
      { autoPong: !native })
    // The upstream is tracked from creation so a handshake the client abandons, or that ws aborts, cannot leak it.
    this.sockets.add(upstream)
    const abandon = () => { upstream.terminate(); this.sockets.delete(upstream) }
    await new Promise((resolve, reject) => {
      const gone = () => { abandon(); reject(Object.assign(new Error('Client socket closed during upgrade'), { code: 'SOCKET_CLOSED' })) }
      const settle = fn => (...args) => { socket.off('close', gone); clearTimeout(timer); fn(...args) }
      const timer = setTimeout(settle(gone), 15000)
      socket.once('close', gone)
      if (socket.destroyed) return settle(gone)()
      upstream.once('error', settle(error => { abandon(); reject(error) }))
      upstream.once('close', settle(() => { abandon(); reject(Object.assign(new Error('Upstream closed during upgrade'), { code: 'SERVICE_STOPPING' })) }))
      upstream.once('open', () => {
        try {
          requireValue(!this.stopping && !socket.destroyed, 'Client is stopping', 'SERVICE_STOPPING')
          // Bind forwarding before returning from open: its packet can also contain the initial document.
          // ws aborts an invalid handshake by destroying the socket without calling back; `gone` cleans up then.
          this.websockets.handleUpgrade(req, socket, head, settle(downstream => {
            this.sockets.add(downstream)
            downstream.clientProject = project.id; downstream.clientActor = socketActorId; downstream.viaShare = req.pardnerShare === true
            if (native) {
              this.nativeSockets.set(project.id, (this.nativeSockets.get(project.id) ?? 0) + 1)
              downstream.once('close', () => this.nativeSockets.set(project.id, this.nativeSockets.get(project.id) - 1))
              let lastUpstreamActivity = performance.now()
              const markUpstreamActivity = () => { lastUpstreamActivity = performance.now() }
              upstream.on('ping', data => { if (downstream.readyState === WebSocket.OPEN) downstream.ping(data) })
              downstream.on('pong', data => {
                markUpstreamActivity()
                if (upstream.readyState === WebSocket.OPEN) upstream.pong(data)
              })
              downstream.on('message', markUpstreamActivity)
              // While a large inbound frame streams over a slow external link, forward wire progress to the local hub.
              const forwardProgress = () => {
                if (upstream.readyState !== WebSocket.OPEN || performance.now() - lastUpstreamActivity < 4000) return
                lastUpstreamActivity = performance.now()
                try { upstream.pong() } catch {}
              }
              downstream._socket?.on('data', forwardProgress)
              downstream.once('close', () => downstream._socket?.off('data', forwardProgress))
            }
            upstream.on('message', (data, binary) => {
              if (downstream.readyState !== WebSocket.OPEN) return
              if (browser && !binary) {
                try {
                  const frame = JSON.parse(data.toString())
                  if (frame.doc?.actors) frame.doc.actors = { ...frame.doc.actors, ...this.actors(this.project(project.id)) }
                  if (frame.doc?.attribution) nameMachines(frame.doc.attribution, { project: this.project(project.id), machineId: this.registry.machineKey.machineId, localDevice: this.registry.read().device })
                  downstream.send(JSON.stringify(frame)); return
                } catch { /* Pass non-document frames unchanged. */ }
              }
              downstream.send(data, { binary })
            })
            downstream.on('message', (data, binary) => { if (upstream.readyState === WebSocket.OPEN) upstream.send(data, { binary }) })
            const close = () => { upstream.terminate(); downstream.terminate(); this.sockets.delete(upstream); this.sockets.delete(downstream) }
            upstream.on('close', code => {
              if (!native || code === 1006) return close()
              // Let queued protected refusals reach the replica before closing the outer socket.
              if (code === 1005) downstream.close()
              else downstream.close(code)
            })
            downstream.on('close', close); upstream.on('error', close); downstream.on('error', close)
            resolve()
          }))
        } catch (error) { settle(() => { abandon(); reject(error) })() }
      })
    })
  }
  stop() {
    this.stopPromise ??= this.shutdown()
    return this.stopPromise
  }
  async shutdown() {
    this.stopping = true
    this.waitShutdown.abort(new OperationError('SERVICE_STOPPING', 'The local Pardner client stopped while waiting'))
    // A start still running, such as a first download, is cancelled rather than awaited; its directory lease goes with it.
    const starts = [...this.starting.values()]
    for (const entry of starts) void entry.runtime?.stop()
    for (const timer of this.reviveTimers.values()) clearTimeout(timer)
    for (const socket of this.awaitingRequest) socket.destroy()
    for (const socket of this.upgradeSockets) socket.destroy()
    for (const socket of this.sockets) socket.terminate()
    await this.share.stop()
    // The listener closes once every request here is answered, and one may be waiting for a silent hub.
    const hubLimit = setTimeout(() => this.hubStop.abort(), HUB_STOP_MS)
    if (this.server?.listening) await new Promise(resolve => this.server.close(resolve))
    clearTimeout(hubLimit)
    // What still waits on a hub now is a view's read that nobody waits for any more.
    this.hubStop.abort()
    this.websockets?.close()
    await Promise.allSettled([...this.upgrades])
    await Promise.allSettled(starts.map(entry => entry.promise))
    await Promise.all([...this.runtimes.values()].map(runtime => runtime.stop()))
    this.registry.close()
  }
}
