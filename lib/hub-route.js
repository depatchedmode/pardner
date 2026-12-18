import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { WebSocket } from 'ws'
import { CLIENT_API } from './client-identity.js'
import { manualOrigin, routeLookup } from './hub-address.js'
import { initiateHandshake } from './machine-handshake.js'
import { fetchMachineResponse } from './machine-response.js'
import { SessionClient } from './machine-session.js'
import { isMember } from './membership.js'
import { requireValue } from './workspace-schema.js'

function endpoints(origin, projectId) {
  const hubUrl = origin + CLIENT_API + '/replica/' + projectId
  return { hubUrl, hubWsUrl: hubUrl.replace(/^http/, 'ws') + '/native' }
}

// Probe without attaching a Repo, exchanging board changes, accepting a checkpoint,
// or applying a refusal to the working session.
export async function probeHub(runtime, { hubUrl, hubWsUrl }, lookup, signal) {
  const { machineKey: key, expectedHubId: expectedResponder, records, manifest } = runtime
  const auth = { key, expectedResponder, projectId: records.projectId, role: 'replica',
    membershipWith: offered => records.membershipWith(offered), knownRecords: () => records.all() }
  const http = new SessionClient({ ...auth, route: hubUrl, lookup,
    send: (url, request) => fetchMachineResponse(url, { ...request, signal }) })
  try { await http.session() } finally { http.reset() }
  signal.throwIfAborted()
  const socket = new WebSocket(hubWsUrl, { lookup, followRedirects: false })
  socket.on('error', () => {}) // once() or the handshake owns the failure, including cancellation during connect.
  try {
    await once(socket, 'open', { signal })
    const welcome = await initiateHandshake(socket, { ...auth, route: hubWsUrl, signal,
      checkpoint: manifest.hubCheckpoint ?? null, ownRecords: () => records.all() })
    requireValue(welcome.documentUrl === manifest.url, 'The hub serves another document', 'WORKSPACE_MISMATCH')
  } finally { socket.terminate() }
}

/** The enrollment URLs remain the bootstrap route. A single local SQLite row
 * supersedes both, including the scope used for every future socket. The row
 * never enters the shared records or the membership proof. */
export class HubRoutes {
  constructor(runtime, probe = probeHub) {
    this.probe = probe
    this.runtime = runtime
    const { records, expectedHubId } = runtime
    const db = records.database
    db.exec('CREATE TABLE IF NOT EXISTS local_hub_route (id INTEGER PRIMARY KEY CHECK(id=1), route TEXT NOT NULL)')
    const row = db.prepare('SELECT route FROM local_hub_route WHERE id=1').get()
    this.write = db.prepare('INSERT OR REPLACE INTO local_hub_route VALUES (1, ?)')
    if (row) {
      const route = JSON.parse(row.route)
      requireValue(route.hub === expectedHubId && route.projectId === records.projectId && manualOrigin(route.origin) === route.origin
        && typeof route.manual === 'boolean' && typeof route.id === 'string' && Number.isSafeInteger(route.number) && route.number >= 0,
      'Saved hub route does not match this installation', 'WORKSPACE_MISMATCH')
      this.current = route
      this.lookup = routeLookup(route)
      Object.assign(runtime, endpoints(route.origin, records.projectId))
    }
  }

  version() { return this.current?.id ?? null }

  offer() {
    const { hubNotes, expectedHubId } = this.runtime
    return hubNotes.view().hubs.find(entry => entry.machineId === expectedHubId)
  }

  snapshot() {
    const { expectedHubId: hub, hubUrl } = this.runtime
    return { hub, hubUrl, route: this.current, version: this.version(), number: this.offer()?.number ?? 0 }
  }

  check() {
    const r = this.runtime
    requireValue(r.initialized && !r.stopController.signal.aborted, 'The replica is stopping', 'LOCAL_SERVICE_UNAVAILABLE')
    r.checkHubRoute()
    const members = r.records.membership()
    requireValue(isMember(members, r.expectedHubId) && isMember(members, r.machineKey.machineId),
      'Both machines must still be project members', 'NOT_MEMBER')
  }

  // All validation after the asynchronous probe and the commit run in one turn.
  async move({ hub, origin, number, version, id, manual = false, tailnetId }) {
    this.check()
    const r = this.runtime
    requireValue(hub === r.expectedHubId, 'Use the hub machine ID pinned at enrollment', 'HUB_PIN_UNAVAILABLE')
    if (manual && this.current?.id === id) return this.current
    const route = { id, hub, projectId: r.records.projectId, origin: manualOrigin(origin), number, manual, tailnetId }
    const next = endpoints(route.origin, route.projectId)
    const lookup = routeLookup(route)
    const validate = () => {
      this.check()
      const offer = this.offer()
      requireValue(version === this.version() && number === (offer?.number ?? 0), 'The hub route or note changed during the move', 'HUB_NOTE_SUPERSEDED')
      if (!manual) requireValue(offer?.state === 'active' && offer.notes[0].address === origin && offer.notes[0].tailnetId === tailnetId
        && number > (this.current?.number ?? 0), 'This hub offer is no longer current', 'HUB_NOTE_SUPERSEDED')
    }
    validate()
    const signal = AbortSignal.any([r.stopController.signal, AbortSignal.timeout(15000)])
    try {
      await this.probe(r, next, lookup, signal)
      signal.throwIfAborted()
    } catch {
      const hint = tailnetId ? ' Check the local Tailscale client, active tailnet and peer.' : ''
      requireValue(false, 'Could not authenticate the pinned hub over both HTTP and WebSocket. Kept the previous route.' + hint, 'HUB_UNAVAILABLE')
    }
    validate()
    this.write.run(JSON.stringify(route))
    this.current = route
    this.lookup = lookup
    Object.assign(r, next)
    r.replaceHubSession()
    r.adapter.retry(r.adapter.generation)
    r.adapter.redial()
    r.scheduleSync()
    this.error = null
    this.schedule()
    return route
  }

  schedule() {
    clearTimeout(this.timer)
    const r = this.runtime
    if (this.running || !r.initialized || r.stopController.signal.aborted) return
    const offer = this.offer()
    if (this.error && (offer?.state !== 'active' || this.error.number !== offer.number || offer.number <= (this.current?.number ?? 0))) this.error = null
    if (!offer || offer.number <= (this.current?.number ?? 0) || !offer.notes[0].address
      || !['active', 'scheduled'].includes(offer.state)) return
    const note = offer.notes[0]
    if (offer.state === 'scheduled') {
      this.timer = setTimeout(() => this.schedule(), Math.min(60000, Math.max(1, note.startsAt - Date.now()))).unref()
      return
    }
    if (note.address === this.current?.origin && !this.current.manual && this.current.tailnetId === note.tailnetId) return
    this.running = this.move({ hub: note.signer, origin: note.address, tailnetId: note.tailnetId,
      number: note.number, version: this.version(), id: randomUUID() })
      .catch(error => {
        if (r.stopController.signal.aborted || error.code === 'HUB_NOTE_SUPERSEDED') return
        this.error = { number: note.number, code: error.code, message: error.message }
      })
      .finally(() => {
        this.running = null
        if (!r.stopController.signal.aborted) this.timer = setTimeout(() => this.schedule(), this.error ? 10000 : 0).unref()
      })
  }

  close() { clearTimeout(this.timer) }
}
