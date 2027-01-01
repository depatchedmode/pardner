import { createRequire } from 'node:module'
import { performance } from 'node:perf_hooks'
import {
  HandshakeError, PROOF_MESSAGE_MAX_BYTES, SEQUENCE_HEADER, SESSION_HEADER, SIGNATURE_HEADER, answerHello, boundProof, confirmHolding, createHello,
  membershipHasKey, provesRemoval, readConfirm, readHello, readReply, revokedError, sessionId, signRequest, verifyRequest, welcomeBeyond,
} from './machine-handshake.js'
import { answerValue, jsonRequestBody, verifyMachineAnswer } from './machine-response.js'
import { publicKeyFromMachineId } from './machine-key.js'
import { computeMembership } from './membership.js'

/**
 * Signed HTTP sessions between machines.
 *
 * A session is the machine handshake carried by two unsigned requests:
 * `POST {route}/session` with the hello returns the signed reply, and
 * `POST {route}/session/confirm` with the confirmation returns the welcome.
 * The session is named by the transcript's digest. Every later request is
 * signed by the calling machine's key over the session, a sequence number,
 * the method, the URL as dialled, the body and the project
 * (machine-handshake.js requestFields), sent in three headers. Responses bind
 * the request, HTTP status and body to the established responder's machine key.
 *
 * Freshness needs no clock between machines: the responder's nonce makes the
 * session new, and each sequence number is accepted once. A window of recent
 * numbers lets concurrent requests arrive out of order. A captured request is
 * useless again in its session, in any other session, and at any other hub.
 * No bearer secret is ever issued: only the machine key authenticates, and the
 * responder re-checks membership on every request, so a removal ends the
 * session at the next request even before the session is dropped.
 *
 * Sessions live in memory: a responder restart ends them, and clients open a
 * new one. Expiry uses this process's monotonic clock only.
 */

export const SESSION_IDLE_MS = 10 * 60000
export const PENDING_MS = 30000
export const SEQUENCE_WINDOW = 1024
const PENDING_LIMIT = 256
const ACTIVE_LIMIT = 1024
// undici is 110 modules, and most processes never call a hub, so the first SessionClient loads it.
const require = createRequire(import.meta.url)

export class SessionServer {
  /**
   * `member(machineId)` returns the machine's certified public key while it is a current member, else null.
   * `refusal(machineId)` is the error for a machine that has proved its key but is not a member, such as a
   * removed one; it is only ever given to a machine that signed this session's transcript or request, so it
   * may say why.
   * `acceptRoute(route)` decides whether a dialled route reaches this responder.
   * `welcome(machineId)` returns the welcome's fields once a session is confirmed; it may throw to refuse.
   */
  constructor({ key, projectId, role = 'hub', acceptRoute, member, refusal = notMember, welcome = () => ({}), now = () => performance.now() }) {
    Object.assign(this, { key, projectId, role, acceptRoute, member, refusal, welcome, now })
    this.pending = new Map()
    this.active = new Map()
  }

  sweep() {
    const now = this.now()
    for (const [id, entry] of this.pending) if (entry.expiresAt <= now) this.pending.delete(id)
    for (const [id, entry] of this.active) if (entry.expiresAt <= now) this.active.delete(id)
  }

  /**
   * Answers any well-formed hello for this project and route, whatever key it names: membership is judged only
   * once the initiator has proved its key (confirm), so an unproven party learns nothing about which keys this
   * project knows. The reply carries no records or document data.
   */
  open(hello) {
    this.sweep()
    const accepted = readHello(hello, { projectId: this.projectId, acceptRoute: this.acceptRoute })
    if (this.pending.size >= PENDING_LIMIT) throw new HandshakeError('TOO_MANY_REQUESTS', 'Too many sessions are being opened; retry shortly')
    const { transcript, reply } = answerHello(this.key, accepted, this.role)
    const id = sessionId(transcript)
    this.pending.set(id, { transcript, expiresAt: this.now() + PENDING_MS })
    return { reply, session: id }
  }

  /** Confirms a session once the initiator has signed the same transcript. */
  async confirm(id, confirmation) {
    this.sweep()
    const entry = typeof id === 'string' ? this.pending.get(id) : null
    if (!entry) throw new HandshakeError('SESSION_UNKNOWN', 'This session expired or was never opened; open a new one')
    this.pending.delete(id)
    readConfirm(entry.transcript, confirmation)
    const { machineId, publicKey } = entry.transcript.initiator
    if (this.member(machineId) !== publicKey) throw this.refusal(machineId)
    const welcome = await this.welcome(machineId)
    if (this.member(machineId) !== publicKey) throw this.refusal(machineId)
    if (this.active.size >= ACTIVE_LIMIT) this.active.delete(this.active.keys().next().value)
    this.active.set(id, { machineId, publicKey, route: entry.transcript.route, highest: 0, seen: new Set(), expiresAt: this.now() + SESSION_IDLE_MS })
    return { type: 'welcome', ...welcomeBeyond(welcome, confirmation.holds, id) }
  }

  /**
   * The calling machine of a signed request, or a refusal. `suffix` is the
   * path and query below the session's route, as this responder received it,
   * so the signed URL must name this route. Each sequence number is used once.
   */
  verify({ session, seq, signature, method, suffix, body }) {
    const entry = typeof session === 'string' ? this.active.get(session) : null
    if (!entry || entry.expiresAt <= this.now()) {
      if (entry) this.active.delete(session)
      throw new HandshakeError('SESSION_UNKNOWN', 'This machine session expired; open a new one')
    }
    const number = Number(seq)
    if (!Number.isSafeInteger(number) || number < 1 || String(number) !== String(seq)) throw new HandshakeError('AUTH_REQUIRED', 'Supply a request sequence number')
    if (!verifyRequest(entry.publicKey, { projectId: this.projectId, session, seq: number, method, url: entry.route + suffix, body }, signature)) {
      throw new HandshakeError('AUTH_REQUIRED', 'The request signature does not match this session, route and body')
    }
    if (number <= entry.highest - SEQUENCE_WINDOW || entry.seen.has(number)) throw new HandshakeError('REQUEST_REPLAYED', 'This request was already used')
    if (this.member(entry.machineId) !== entry.publicKey) {
      this.active.delete(session)
      throw this.refusal(entry.machineId)
    }
    entry.seen.add(number)
    if (number > entry.highest) {
      entry.highest = number
      for (const value of entry.seen) if (value <= number - SEQUENCE_WINDOW) entry.seen.delete(value)
    }
    entry.expiresAt = this.now() + SESSION_IDLE_MS
    return { machineId: entry.machineId }
  }

  /** Revoke proven non-members; pending sessions expire uniformly without exposing membership. */
  revokeNonMembers() {
    for (const [id, entry] of this.active) if (this.member(entry.machineId) !== entry.publicKey) this.active.delete(id)
  }

  /** Drops every session: a hub that stops serving ends them all. */
  clear() { this.pending.clear(); this.active.clear() }
}

function notMember() {
  return new HandshakeError('NOT_MEMBER', 'This machine is not a current member of the project; nothing is served to it')
}

/**
 * Opens and uses a signed session with a responder at `route`. `send(url,
 * { method, headers, body })` returns the response status, body and
 * signature metadata. `knownRecords()` returns the
 * membership records this machine holds, so the responder must be a member
 * machine in a log rooted at `projectId` that includes them.
 */
export class SessionClient {
  constructor({ key, projectId, route, role = 'replica', expectRole = 'hub', expectedResponder = null, send, lookup, knownRecords = async () => [],
    membershipWith = async offered => computeMembership([...await this.knownRecords(), ...offered], { projectId }),
    onWelcome = () => {}, onRemoval = () => null }) {
    Object.assign(this, { key, projectId, route: route.replace(/\/$/, ''), role, expectRole, expectedResponder, send, lookup, knownRecords, membershipWith, onWelcome, onRemoval })
    this.current = null
    this.opening = null
    this.dispatcher = null
    this.Agent = require('undici').Agent
    // When the handshake in progress last received anything, on this process's monotonic clock.
    this.arrivedAt = 0
  }

  async open(dispatcher) {
    const hello = createHello(this.key, { projectId: this.projectId, route: this.route, role: this.role })
    // Each answer here may carry a membership proof: one larger than any proof is refused before it is parsed.
    const onArrival = () => { this.arrivedAt = performance.now() }
    const request = { method: 'POST', body: { hello }, maxBytes: PROOF_MESSAGE_MAX_BYTES, dispatcher, onArrival }
    const answer = await this.send(`${this.route}/session`, request)
    this.checkDispatcher(dispatcher)
    // Check even an early refusal against the pin. Confirmation and every later answer are bound to this signer.
    if (this.expectedResponder !== null && answer.signer !== this.expectedResponder) {
      throw new HandshakeError('HUB_UNAVAILABLE', 'Could not verify the saved hub identity')
    }
    if (answer.status !== 200) {
      const signer = answer.signer
      const membership = await this.membershipWith([])
      this.checkDispatcher(dispatcher)
      if (!membershipHasKey(membership, signer, publicKeyFromMachineId(signer))) {
        throw new HandshakeError('HUB_UNAVAILABLE', 'The hub did not authenticate its HTTP session reply')
      }
      return this.readAnswer(answer, '/session', request, { machineId: signer }, { expectedStatus: 200 })
    }
    const { reply, session } = verifyMachineAnswer(answer, { ...request, projectId: this.projectId, suffix: '/session' }, answer.signer)
    let authenticated
    try {
      authenticated = readReply(this.key, hello, reply, { expectRole: this.expectRole })
      if (authenticated.responder.machineId !== answer.signer || session !== sessionId(authenticated.transcript)) throw new Error('Wrong session binding')
    } catch {
      throw new HandshakeError('HUB_UNAVAILABLE', 'The hub did not authenticate its HTTP session reply')
    }
    const { responder, confirm } = authenticated
    const saved = await this.membershipWith([])
    if (saved.removedMachines.includes(responder.machineId)) throw new HandshakeError('HUB_UNAVAILABLE', 'The responding machine was removed from this project')
    // Only a responder this machine already knows learns what it holds.
    const known = this.expectedResponder !== null || membershipHasKey(saved, responder.machineId, responder.publicKey)
    const holding = known ? confirmHolding(confirm, await this.knownRecords(), session) : confirm
    this.checkDispatcher(dispatcher)
    const confirmation = { method: 'POST', body: { session, confirm: holding }, maxBytes: PROOF_MESSAGE_MAX_BYTES, dispatcher, onArrival }
    const confirmed = await this.send(`${this.route}/session/confirm`, confirmation)
    this.checkDispatcher(dispatcher)
    const { welcome } = await this.readAnswer(confirmed, '/session/confirm', confirmation, responder, { expectedStatus: 200 })
    const records = Array.isArray(welcome?.records) ? boundProof(welcome.records) : []
    // Judged from what is saved now, which can include a removal that arrived while the responder answered.
    const membership = await this.membershipWith(records)
    if (!membershipHasKey(membership, responder.machineId, responder.publicKey)
      || !membershipHasKey(membership, this.key.machineId, this.key.publicKey)) {
      throw new HandshakeError('HUB_UNAVAILABLE', 'The HTTP welcome did not prove both machines are members of this project')
    }
    this.checkDispatcher(dispatcher)
    await this.onWelcome(welcome, responder)
    return { id: session, seq: 0, responder, dispatcher }
  }

  async readAnswer(answer, suffix, request, responder, { expectedStatus } = {}) {
    // An old gateway can return JSON with any status. A signed service error,
    // even a 5xx, proves we still reached the authenticated responder.
    let body
    try {
      body = verifyMachineAnswer(answer, { ...request, suffix, projectId: this.projectId }, responder.machineId)
    } catch (error) {
      if (this.dispatcher === request.dispatcher) this.reset()
      throw error
    }
    if (body.code === 'REVOKED' && answer.status >= 400) {
      const records = body.details?.records
      const valid = Array.isArray(records) && provesRemoval(await this.membershipWith(boundProof(records)), { machineId: this.key.machineId, responder })
      this.checkDispatcher(request.dispatcher)
      const saved = valid && await this.onRemoval(records)
      if (!saved) throw new HandshakeError('HUB_UNAVAILABLE', 'This machine’s saved records do not prove removal')
      throw revokedError(saved)
    }
    const value = answerValue(answer.status, body)
    if (expectedStatus !== undefined && answer.status !== expectedStatus) {
      throw new HandshakeError('HUB_UNAVAILABLE', 'The hub returned an unexpected HTTP session status')
    }
    return value
  }

  checkDispatcher(dispatcher) {
    if (this.dispatcher !== dispatcher) throw new HandshakeError('HUB_UNAVAILABLE', 'The hub session was replaced')
  }

  /** For `send`, right before a request leaves: refuses it when its session was replaced, and says that nothing was sent. */
  checkUnsent(dispatcher) {
    try { this.checkDispatcher(dispatcher) } catch (error) { throw Object.assign(error, { unsent: true }) }
  }

  session() {
    if (this.current) return Promise.resolve(this.current)
    if (this.opening) return this.opening
    // Keep healthy sockets across requests. Only this session can use these connections,
    // so replacing it also forces a new lookup even if the old gateway keeps answering 502.
    const dispatcher = new this.Agent(this.lookup ? { connect: { lookup: this.lookup } } : {})
    this.dispatcher = dispatcher
    this.opening = this.open(dispatcher).then(session => {
      this.checkDispatcher(dispatcher)
      this.opening = null
      this.current = session
      return session
    }, error => {
      if (this.dispatcher === dispatcher) this.reset()
      throw error
    })
    return this.opening
  }

  /**
   * The session, for a caller that gives up once nothing has arrived for `stallMs`. The handshake itself goes on: other
   * callers may be more patient, and the next request then finds the session open.
   */
  async sessionWithin(stallMs) {
    const session = this.session()
    if (stallMs === undefined || this.current) return session
    const asked = performance.now()
    let timer
    const stalled = new Promise((_resolve, reject) => {
      const check = () => {
        const left = Math.max(asked, this.arrivedAt) + stallMs - performance.now()
        if (left > 0) timer = setTimeout(check, left)
        else reject(new HandshakeError('HUB_UNAVAILABLE', 'Project authority unavailable; retry this attempt', { cause: `Nothing arrived for ${stallMs} ms` }))
      }
      check()
    })
    try { return await Promise.race([session, stalled]) } finally { clearTimeout(timer) }
  }

  /**
   * Sends a signed request for `suffix` below the route; a session the responder no longer knows is reopened once.
   * A `stallMs` limit covers opening the session too. It and other `options` pass through to `send`.
   */
  async request(suffix, { method = 'GET', body, ...options } = {}) {
    for (let refused = false; ;) {
      const session = await this.sessionWithin(options.stallMs)
      this.checkDispatcher(session.dispatcher)
      const seq = ++session.seq
      const url = this.route + suffix
      // A read signs no body; a write signs the body as the responder will parse it (JSON drops undefined fields).
      const signed = ['GET', 'HEAD'].includes(method) ? null : jsonRequestBody(body ?? {})
      const signature = signRequest(this.key, { projectId: this.projectId, session: session.id, seq, method, url, body: signed })
      const request = { ...options, dispatcher: session.dispatcher, method, ...(signed === null ? {} : { body: signed }),
        headers: { [SESSION_HEADER]: session.id, [SEQUENCE_HEADER]: String(seq), [SIGNATURE_HEADER]: signature } }
      // A gateway can return an HTML error page (send rejects) or JSON (readAnswer
      // rejects). In either case the next caller must authenticate the replacement.
      // Never replay a write on the strength of an unverified transport error.
      let answer
      try {
        answer = await this.send(url, request)
      } catch (error) {
        // Another request already found that this session is over, and opened the next one, before this request left.
        if (error.unsent && this.dispatcher !== null) continue
        if (error.code === 'HUB_UNAVAILABLE' && this.current === session) this.reset()
        throw error
      }
      const stale = this.dispatcher !== session.dispatcher
      try {
        const value = await this.readAnswer(answer, suffix, request, session.responder)
        this.checkDispatcher(session.dispatcher)
        return value
      } catch (error) {
        if (error.code !== 'SESSION_UNKNOWN') {
          if (stale) this.checkDispatcher(session.dispatcher)
          throw error
        }
        // The responder signed that it did not take this request, so it is safe to send again. Another request on the same
        // session may have heard this first and be opening the next one already: then use that one.
        if (this.dispatcher === session.dispatcher) this.reset()
        else if (this.dispatcher === null) this.checkDispatcher(session.dispatcher)
        if (refused) throw error
        refused = true
      }
    }
  }

  /** Detach first. In-flight requests may finish draining, but their answers are stale. */
  reset() {
    const dispatcher = this.dispatcher
    this.current = this.opening = this.dispatcher = null
    void dispatcher?.close().catch(() => {})
  }
}

/** The body a signed request covers, as the responder parsed it: none for a read. */
export function signedBody(method, body) { return ['GET', 'HEAD'].includes(String(method).toUpperCase()) ? null : body ?? {} }

/** The signed-request headers of an incoming HTTP request, or null when it carries none. */
export function signedHeaders(headers) {
  const session = headers[SESSION_HEADER], seq = headers[SEQUENCE_HEADER], signature = headers[SIGNATURE_HEADER]
  return typeof session === 'string' && typeof seq === 'string' && typeof signature === 'string' ? { session, seq, signature } : null
}
