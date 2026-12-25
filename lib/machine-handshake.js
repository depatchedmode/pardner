import { createHash, randomBytes } from 'node:crypto'
import { deflateRawSync, inflateRawSync } from 'node:zlib'
import { publicKeyFromMachineId, verify } from './machine-key.js'
import { computeMembership, RECORD_LIMITS } from './membership.js'
import { canonical } from './workspace-schema.js'
import { deriveChannel, ephemeralKey, FRAME, PHASE_FRAMES, validEphemeral } from './machine-channel.js'

// Byte encoding, transport phases and disclosure rules are specified in docs/PARDNER-CHANNEL-SPEC.md.
export const HANDSHAKE_VERSION = 2
/**
 * The first-download revision (#306). Its hello and transcript add `phase: "download"`, so its signatures and
 * channel keys differ from every v2 session's. A v2-only responder refuses it as a version mismatch. Native sync
 * still runs on a fresh v2 connection; a download session never carries a Repo message.
 */
export const DOWNLOAD_VERSION = 3
export const PHASE_VERSIONS = Object.freeze({ sync: HANDSHAKE_VERSION, download: DOWNLOAD_VERSION })
/**
 * Bounds on the membership records another machine sends during session setup (#316): a welcome's records and a
 * removal refusal's records, on both transports and in both phases, and a member's records sent to a restored hub.
 * They are checked before any record is evaluated. Bytes are those of the records' JSON, as in canonical form.
 * Taking a socket welcome blocks the runtime in one stretch. Measured with scripts/measure-membership-proofs.js on one
 * 4-core VM, two runs each: at the count limit, 314 to 466 ms for a member lacking one record and 997 to 1,716 ms for
 * a joining machine, against 1,694 to 2,278 ms and 2,383 to 3,649 ms in one run there before verified records were
 * remembered and the welcome evaluated once. At 5,000 records a joining machine took up to 3.4 s, past the
 * 2.5-second local acknowledgement bound. At the byte limit, 278 records as large as the per-record limits allow took
 * 329 to 383 ms and 730 to 817 ms. The byte budget holds 9,586 certifications of 1,750 bytes, the largest records a
 * minimal history has: more than twice the count limit.
 */
export const PROOF_MAX_RECORDS = 4000
export const PROOF_MAX_BYTES = 16 * 1024 * 1024
/** The largest session-setup message: a proof and its envelope, which is never larger than one record. */
export const PROOF_MESSAGE_MAX_BYTES = PROOF_MAX_BYTES + RECORD_LIMITS.bytes
export const HELLO_DOMAIN = 'pardner/hello/v2'
const HELD_DOMAIN = 'pardner/records-held/v1'
export const SESSION_DOMAIN = 'pardner/session/v2'
export const REQUEST_DOMAIN = 'pardner/request/v2'
export const CHECKPOINT_DOMAIN = 'pardner/checkpoint/v1'
export const ROLES = ['hub', 'replica', 'peer']
/** HTTP headers of a signed request. */
export const SESSION_HEADER = 'x-pardner-session'
export const SEQUENCE_HEADER = 'x-pardner-seq'
export const SIGNATURE_HEADER = 'x-pardner-signature'
export const HANDSHAKE_TIMEOUT_MS = 10000

const NONCE = /^[A-Za-z0-9_-]{43}$/
const SIGNATURE = /^[A-Za-z0-9_-]{86}$/
const PROJECT_ID = /^[a-f0-9]{64}$/
const RUN = /^[A-Za-z0-9_-]{22}$/
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value)
const bytes = value => Buffer.from(canonical(value), 'utf8')
const digest = (...parts) => parts.reduce((hash, part) => hash.update(part), createHash('sha256')).digest('base64url')

export class HandshakeError extends Error {
  constructor(code, message, details = null) { super(message); this.code = code; if (details) this.details = details }
}
const check = (condition, message, code = 'HANDSHAKE_INVALID') => { if (!condition) throw new HandshakeError(code, message) }

export const newNonce = () => randomBytes(32).toString('base64url')
export const newRun = () => randomBytes(16).toString('base64url')

function party(key, role, ephemeral) {
  check(ROLES.includes(role), 'Unknown handshake role')
  return { machineId: key.machineId, publicKey: key.publicKey, nonce: newNonce(), role, ...(ephemeral ? { ephemeral } : {}) }
}

function readParty(value, transport) {
  check(object(value) && typeof value.publicKey === 'string' && NONCE.test(value.nonce) && ROLES.includes(value.role), 'Malformed handshake')
  const { machineId, nonce, role } = value
  const publicKey = publicKeyFromMachineId(machineId)
  check(publicKey, 'Malformed handshake')
  check(publicKey === value.publicKey, 'The handshake machine ID does not match its key')
  check(transport === 'ws' ? validEphemeral(value.ephemeral) : value.ephemeral === undefined, 'Invalid ephemeral key')
  return { machineId, publicKey, nonce, role, ...(transport === 'ws' ? { ephemeral: value.ephemeral } : {}) }
}

export function transcript(hello, responder) {
  return { v: hello.v, projectId: hello.projectId, route: hello.route, transport: hello.transport,
    initiator: hello.initiator, responder, checkpoint: hello.checkpoint ?? null, ...(hello.v === DOWNLOAD_VERSION ? { phase: hello.phase } : {}) }
}

/** The phase a transcript authenticates: native sync for v2, a first download for revision 3. */
export const phaseOf = value => value.v === DOWNLOAD_VERSION ? value.phase : 'sync'
const helloDomain = value => value.v === DOWNLOAD_VERSION ? `pardner/hello/v${DOWNLOAD_VERSION}` : HELLO_DOMAIN
const signSide = (key, side, value) => key.sign(`${helloDomain(value)}/${side}`, bytes(value)).toString('base64url')
function verifySide(publicKey, side, value, signature) {
  return typeof signature === 'string' && SIGNATURE.test(signature) && verify(publicKey, `${helloDomain(value)}/${side}`, bytes(value), Buffer.from(signature, 'base64url'))
}

/** The limit `records` exceeds, `records` or `bytes`, or null when it fits; read before any record is evaluated. */
export function proofExcess(records) {
  if (!Array.isArray(records) || records.length > PROOF_MAX_RECORDS) return 'records'
  let bytes = 1
  for (const record of records) {
    bytes += Buffer.byteLength(JSON.stringify(record) ?? 'null') + 1
    if (bytes > PROOF_MAX_BYTES) return 'bytes'
  }
  return null
}

/** The refusal of a proof past the limits: this machine's own, never a removal or an unreachable hub. */
export function proofTooLarge(exceeds) {
  return new HandshakeError('PROOF_TOO_LARGE', `The membership ${exceeds === 'records' ? 'records' : 'data'} offered exceed what this version of Pardner `
    + `accepts in one session (${PROOF_MAX_RECORDS} records, ${PROOF_MAX_BYTES / 1024 / 1024} MiB); none were checked or saved`, { exceeds })
}

/** Throws the proof refusal when `records` exceeds a limit. */
export function boundProof(records) {
  const exceeds = proofExcess(records)
  if (exceeds) throw proofTooLarge(exceeds)
  return records
}

/** The initiator's first message. `checkpoint` is the newest one this machine holds from the responder, if any. */
export function createHello(key, { projectId, route, role, checkpoint = null, ephemeral, phase = 'sync' }) {
  check(PROJECT_ID.test(projectId) && typeof route === 'string' && route.length > 0 && route.length <= 2048, 'Supply the project ID and the route dialled')
  check(phase in PHASE_VERSIONS && (phase === 'sync' || ephemeral), 'Unknown session phase')
  return { type: 'hello', v: PHASE_VERSIONS[phase], projectId, route, transport: ephemeral ? 'ws' : 'http', initiator: party(key, role, ephemeral),
    ...(phase === 'sync' ? {} : { phase }), ...(checkpoint ? { checkpoint } : {}) }
}

/** Responder: the hello's fields, refused unless it names this project and a route that reaches this responder. */
export function readHello(hello, { projectId, acceptRoute, transport = 'http', phases = ['sync'] }) {
  check(object(hello) && hello.type === 'hello', 'Expected a hello')
  const phase = hello.v === DOWNLOAD_VERSION && transport === 'ws' ? hello.phase : hello.v === HANDSHAKE_VERSION && hello.phase === undefined ? 'sync' : null
  check(phases.includes(phase) && PHASE_VERSIONS[phase] === hello.v, 'Unsupported handshake version; update Pardner on both machines', 'HANDSHAKE_VERSION')
  check(hello.transport === transport && (transport === 'ws' || hello.checkpoint === undefined), 'Wrong handshake transport')
  check(hello.projectId === projectId, 'This hub does not serve that project', 'WRONG_PROJECT')
  check(typeof hello.route === 'string' && hello.route.length <= 2048 && acceptRoute(hello.route), 'The route you dialled does not belong to this hub', 'ROUTE_REJECTED')
  return { v: hello.v, projectId, route: hello.route, transport, initiator: readParty(hello.initiator, transport), checkpoint: object(hello.checkpoint) ? hello.checkpoint : null,
    ...(phase === 'sync' ? {} : { phase }) }
}

/** Responder: its party and signature over the transcript. */
export function answerHello(key, hello, role, ephemeral) {
  const responder = party(key, role, ephemeral)
  check((role === 'hub' && hello.initiator.role === 'replica') || (role === 'peer' && hello.initiator.role === 'peer'), 'Wrong endpoint roles', 'WRONG_ROLE')
  check(responder.machineId !== hello.initiator.machineId, 'A machine cannot open a session with itself')
  const value = transcript(hello, responder)
  return { transcript: value, reply: { type: 'hello-reply', responder, signature: signSide(key, 'responder', value) } }
}

/** Initiator: checks the responder's signature over this connection's transcript and returns its confirmation. */
export function readReply(key, hello, reply, { expectRole } = {}) {
  check(object(reply) && reply.type === 'hello-reply', 'Expected a handshake reply')
  const responder = readParty(reply.responder, hello.transport)
  check(responder.machineId !== hello.initiator.machineId && responder.nonce !== hello.initiator.nonce, 'The responder echoed this machine')
  check(!expectRole || responder.role === expectRole, `Expected a ${expectRole}`, 'WRONG_ROLE')
  const value = transcript(hello, responder)
  check(verifySide(responder.publicKey, 'responder', value, reply.signature), 'The responder’s handshake signature is invalid')
  return { transcript: value, responder, confirm: { type: 'hello-confirm', signature: signSide(key, 'initiator', value) } }
}

/** Responder: checks the initiator's signature over the same transcript. */
export function readConfirm(value, confirm) {
  check(object(confirm) && confirm.type === 'hello-confirm' && verifySide(value.initiator.publicKey, 'initiator', value, confirm.signature),
    'The initiator’s handshake signature is invalid')
}

/** Names a set of saved records by their IDs, each a hash of its whole signed record. */
export function recordsDigest(records) { return digest(HELD_DOMAIN, canonical(records.map(record => record.recordId).sort())) }

/** The initiator's confirmation, naming the records it already holds so the welcome need not repeat them (#421). */
export function confirmHolding(confirm, records) { return records.length ? { ...confirm, holds: recordsDigest(records) } : confirm }

/**
 * The welcome for an initiator whose confirmation said it `holds` some records: without records when those are exactly
 * the hub's. The initiator then judges both machines from its own. A false claim only costs whoever made it the records.
 */
export function welcomeBeyond(welcome, holds) {
  return typeof holds === 'string' && Array.isArray(welcome.records) && recordsDigest(welcome.records) === holds ? { ...welcome, records: [] } : welcome
}

/** An HTTP session's name: the transcript's digest, so it names one handshake and nothing else. */
export function sessionId(value) { return digest(SESSION_DOMAIN, canonical(value)) }

/**
 * Whether `machineId` with `publicKey` is a current member machine in the log
 * `records`, rooted at `projectId` (its genesis must hash to that ID).
 */
export function memberIn(records, projectId, machineId, publicKey) {
  return membershipHasKey(computeMembership(records, { projectId }), machineId, publicKey)
}

export function membershipHasKey(membership, machineId, publicKey) {
  return membership.machines.some(machine => machine.id === machineId && machine.publicKey === publicKey)
}

// ---- Signed requests (HTTP sessions) ----

/** What a signed request covers: the session, a sequence number, the method, the URL as dialled, the body and the project. */
export function requestFields({ projectId, session, seq, method, url, body }) {
  return { v: HANDSHAKE_VERSION, projectId, session, seq, method: String(method).toUpperCase(), url, body: digest(canonical(body ?? null)) }
}

export function signRequest(key, fields) { return key.sign(REQUEST_DOMAIN, bytes(requestFields(fields))).toString('base64url') }

export function verifyRequest(publicKey, fields, signature) {
  return typeof signature === 'string' && SIGNATURE.test(signature) && verify(publicKey, REQUEST_DOMAIN, bytes(requestFields(fields)), Buffer.from(signature, 'base64url'))
}

// ---- Hub checkpoints (restored-hub detection) ----

/**
 * A hub's signed statement of its state: `run` is chosen at each start,
 * `starts` counts starts and `records` is the size of its grow-only record
 * store. Members keep the newest one they receive and present it when they
 * connect, so a hub restored from an older backup learns that it is stale.
 */
export function signCheckpoint(key, { projectId, run, starts, records }) {
  const body = { v: 1, projectId, hub: key.machineId, run, starts, records }
  return { ...body, signature: key.sign(CHECKPOINT_DOMAIN, bytes(body)).toString('base64url') }
}

export function checkpointValid(checkpoint, { projectId, hub }) {
  if (!object(checkpoint) || checkpoint.v !== 1 || checkpoint.projectId !== projectId || checkpoint.hub !== hub || !RUN.test(checkpoint.run ?? '')
    || !Number.isSafeInteger(checkpoint.starts) || checkpoint.starts < 1 || !Number.isSafeInteger(checkpoint.records) || checkpoint.records < 0) return false
  const { signature, ...body } = checkpoint
  return Object.keys(body).length === 6 && typeof signature === 'string' && SIGNATURE.test(signature)
    && verify(publicKeyFromMachineId(hub), CHECKPOINT_DOMAIN, bytes(body), Buffer.from(signature, 'base64url'))
}

/**
 * Whether `seen` shows state the hub at `current` lacks: a later start, the
 * same start number in another run (one lost to a restore), or more records.
 */
export function aheadOf(seen, current) {
  // Missing state has no trustworthy run counter (including older saved zero sentinels).
  if (!Number.isSafeInteger(current.starts) || current.starts < 1) return seen.records > current.records
  return seen.starts > current.starts || (seen.starts === current.starts && seen.run !== current.run) || seen.records > current.records
}

/** Which of two valid checkpoints from one hub is newer, for a member keeping the newest. */
export function newerCheckpoint(a, b) {
  if (!a) return b
  if (!b) return a
  return b.starts > a.starts || (b.starts === a.starts && b.records > a.records) ? b : a
}

/** Whether `membership`, evaluated from this machine's records and the offered ones, shows `machineId` removed by a member. */
export function provesRemoval(membership, { machineId, responder }) {
  return membership.machines.some(machine => machine.id === responder.machineId) && membership.removedMachines.includes(machineId)
}

export function revokedError(proof) {
  return new HandshakeError('REVOKED', refusalText.REVOKED, { ...proof, verified: true, authenticated: true })
}

const refusalText = {
  HANDSHAKE_VERSION: 'The hub and this machine must run the same Pardner sync protocol. Update both machines.',
  WRONG_PROJECT: 'The connection was refused for this project.',
  ROUTE_REJECTED: 'The connection was refused for this hub route.',
  WRONG_ROLE: 'The connection was refused for this endpoint role.',
  HUB_WAITING: 'The hub is catching up after a restore.',
  NOT_MEMBER: 'This machine was refused access to the project.',
  REVOKED: 'This machine was removed from the project. Its local data is preserved.',
}

const earlyRefusals = new Set(['HANDSHAKE_VERSION', 'WRONG_PROJECT', 'ROUTE_REJECTED', 'WRONG_ROLE'])

function socketRefusal(message, context) {
  const { code, records } = message
  if (code === 'REVOKED' && context && Array.isArray(records)) {
    const exceeds = proofExcess(records)
    if (exceeds) return proofTooLarge(exceeds)
    const saved = provesRemoval(context.membershipWith(records), context) && context.onRemoval(records)
    if (saved) return revokedError(saved)
  }
  if (earlyRefusals.has(code)) return new HandshakeError(code, refusalText[code])
  if (context && ['HUB_WAITING', 'NOT_MEMBER'].includes(code)) {
    const { responder, projectId, knownRecords, recognized } = context
    const authenticated = recognized || memberIn(knownRecords(), projectId, responder.machineId, responder.publicKey)
    return new HandshakeError(code, refusalText[code], { authenticated })
  }
  return new HandshakeError('HANDSHAKE_REFUSED', 'The hub refused the connection.')
}

/** Sync payloads of these sizes are compressed. The upper limit also bounds what one compressed frame may expand to. */
const DEFLATE_MIN_BYTES = 512
const DEFLATE_MAX_BYTES = 16 * 1024 * 1024

/** Fewer bytes than this in one deadline is no progress: pings, pongs and their answers alone never extend a deadline. */
const PROGRESS_BYTES = 1024

/**
 * Calls `expired` after `ms` in which almost nothing arrived, so a slow link that keeps moving is not cut. `received()`
 * is the count of bytes read from the connection so far. Returns a function that ends the deadline.
 */
export function progressDeadline(ms, received, expired) {
  let timer, seen = received()
  const arm = () => {
    timer = setTimeout(() => {
      const bytes = received()
      if (bytes - seen < PROGRESS_BYTES) return expired()
      seen = bytes
      arm()
    }, ms)
  }
  arm()
  return () => clearTimeout(timer)
}

/** How often each end pings the other (native-network.js pings the machines a hub serves). */
export const PING_MS = 5000

/**
 * The dialling machine pings on its own, as well as answering. While a long message arrives, the hub's pings wait
 * behind it, and without these the hub would hear nothing until the message ends.
 */
function keepHeard(socket) {
  const timer = setInterval(() => {
    if (socket.readyState === socket.OPEN) socket.ping()
    else if (socket.readyState !== socket.CONNECTING) clearInterval(timer)
  }, PING_MS)
  timer.unref()
}

/** One receiver for the life of the socket. Handshake steps can hold one frame
 * while yielding. The ready handler claims that frame before any new dispatch. */
class SocketFrames {
  constructor(socket, timeoutMs, signal, received = () => 0) {
    this.socket = socket
    this.received = received
    // Set once both ends have said, inside the sealed handshake, that they read compressed sync frames.
    this.deflates = false
    const fail = () => this.fail(new HandshakeError('HANDSHAKE_CLOSED', 'The connection closed'))
    const aborted = () => { fail(); socket.terminate() }
    socket.on('message', (data, binary) => this.dispatch(() => {
      check(binary === Boolean(this.channel), 'Unexpected frame format')
      let frame = this.channel ? this.channel.open(data) : { type: FRAME.control, payload: data }
      if (frame.type === FRAME.deflated) {
        check(this.deflates, 'Unexpected compressed frame', 'CHANNEL_INVALID')
        frame = { type: FRAME.sync, payload: inflateRawSync(frame.payload, { maxOutputLength: DEFLATE_MAX_BYTES }) }
      }
      if (this.receive) this.receive(frame)
      else if (this.waiting) {
        const { resolve } = this.waiting
        this.waiting = null
        resolve(frame)
      } else {
        check(!this.queued, 'Unexpected pipelined frame')
        this.queued = frame
      }
    }))
    socket.once('close', fail)
    socket.on('error', fail)
    const endTimeout = timeoutMs === null ? () => {} : progressDeadline(timeoutMs, received, () => {
      this.fail(new HandshakeError('HANDSHAKE_TIMEOUT', 'The handshake did not finish in time'))
      socket.terminate()
    })
    signal?.addEventListener('abort', aborted, { once: true })
    this.clearDeadline = () => {
      endTimeout()
      signal?.removeEventListener('abort', aborted)
    }
  }

  dispatch(receive) {
    if (this.failure || this.socket.readyState !== this.socket.OPEN) return
    try { receive() } catch (error) {
      this.fail(error instanceof HandshakeError ? error : new HandshakeError('CHANNEL_INVALID', 'The sync channel received an invalid frame'))
      this.socket.terminate()
    }
  }

  fail(error) {
    this.failure ??= error
    this.clearDeadline()
    this.queued = null
    this.waiting?.reject(this.failure)
    this.waiting = null
  }

  async next(context) {
    if (this.failure) throw this.failure
    let frame = this.queued
    this.queued = null
    frame ??= await new Promise((resolve, reject) => { this.waiting = { resolve, reject } })
    if (this.failure) throw this.failure
    check(frame.type === FRAME.control, 'Expected a handshake control frame')
    if (frame.payload.length > PROOF_MESSAGE_MAX_BYTES) throw proofTooLarge('bytes')
    const message = readControl(frame.payload)
    if (message.type === 'refused') throw socketRefusal(message, context)
    return message
  }

  send(type, payload) {
    if (this.failure) throw this.failure
    check(this.socket.readyState === this.socket.OPEN, 'The connection closed', 'HANDSHAKE_CLOSED')
    if (this.deflates && type === FRAME.sync && payload.byteLength >= DEFLATE_MIN_BYTES && payload.byteLength <= DEFLATE_MAX_BYTES) {
      // Changes repeat field names, IDs and text. The fastest level already finds most of that.
      const deflated = deflateRawSync(payload, { level: 1 })
      if (deflated.length < payload.byteLength) return this.socket.send(this.channel.seal(FRAME.deflated, deflated))
    }
    if (this.channel) this.socket.send(this.channel.seal(type, payload))
    else this.socket.send(payload.toString('utf8'))
  }

  control(message) { this.send(FRAME.control, Buffer.from(JSON.stringify(message))) }

  protect(key, remote, transcript, initiating) {
    // A frame received ahead of the key transition is never reinterpreted.
    check(!this.queued && !this.failure, 'Frame received before key transition')
    this.phase = phaseOf(transcript)
    this.channel = deriveChannel(key.privateKey, remote.ephemeral, transcript, initiating, PHASE_FRAMES[this.phase])
  }

  attach(receive) {
    if (this.failure) throw this.failure
    this.clearDeadline()
    const queued = this.queued
    this.queued = null
    this.receive = receive
    if (queued) this.dispatch(() => receive(queued))
    if (this.failure) throw this.failure
  }
}

export function readControl(payload) {
  let message
  try { message = JSON.parse(payload.toString('utf8')) } catch {}
  check(object(message), 'Malformed control frame')
  return message
}

export async function initiateHandshake(socket, { key, projectId, route, role, expectRole = 'hub', expectedResponder = null, checkpoint = null,
  knownRecords = () => [], membershipWith = offered => computeMembership([...knownRecords(), ...offered], { projectId }),
  ownRecords = () => [], onRemoval = () => null, timeoutMs = HANDSHAKE_TIMEOUT_MS, received, signal, phase = 'sync' }) {
  signal?.throwIfAborted()
  const frames = new SocketFrames(socket, timeoutMs, signal, received)
  keepHeard(socket)
  const ephemeral = ephemeralKey()
  const hello = createHello(key, { projectId, route, role, checkpoint, ephemeral: ephemeral.wireKey, phase })
  frames.control(hello)
  const { transcript: value, responder, confirm } = readReply(key, hello, await frames.next(), { expectRole })
  check(!expectedResponder || responder.machineId === expectedResponder, 'The hub answered with another machine key', 'RESPONDER_NOT_MEMBER')
  // A first download can recognize the enrollment signer before it has any records. An existing pin
  // must never let a removed machine ask for those records while claiming to be restoring a backup.
  if (expectedResponder) check(!membershipWith([]).removedMachines.includes(responder.machineId),
    'The responding machine was removed from this project', 'RESPONDER_NOT_MEMBER')
  frames.protect(ephemeral, responder, value, true)
  frames.control({ ...confirmHolding(confirm, knownRecords()), ...(phase === 'sync' ? { deflate: true } : {}) })
  const context = { knownRecords, membershipWith, projectId, machineId: key.machineId, responder, onRemoval, recognized: Boolean(expectedResponder) }
  let message = await frames.next(context)
  if (message.type === 'membership-request') {
    // Recheck at disclosure, since a removal can arrive while we wait for the request.
    check(membershipHasKey(membershipWith([]), responder.machineId, responder.publicKey) || (context.recognized && !knownRecords().length),
      'The responding machine is not a member of this project', 'RESPONDER_NOT_MEMBER')
    context.recognized = true
    frames.control({ type: 'membership', records: ownRecords() })
    message = await frames.next(context)
  }
  check(message.type === 'welcome' && Array.isArray(message.records), 'Expected a welcome')
  const membership = membershipWith(boundProof(message.records))
  check(membership.machines.some(machine => machine.id === responder.machineId),
    'The responding machine is not a member of this project', 'RESPONDER_NOT_MEMBER')
  if (membership.removedMachines.includes(key.machineId)) throw socketRefusal({ code: 'REVOKED', records: message.records }, context)
  check(membership.machines.some(machine => machine.id === key.machineId), 'This machine has no admission in the welcome', 'NOT_MEMBER')
  context.recognized = true
  frames.deflates = phase === 'sync' && message.deflate === true
  return { responder, transcript: value, phase, records: message.records, checkpoint: message.checkpoint ?? null,
    documentUrl: message.documentUrl ?? null, frames, refusal: payload => {
      if (payload.length > PROOF_MESSAGE_MAX_BYTES) return proofTooLarge('bytes')
      const message = readControl(payload)
      check(message.type === 'refused', 'Unexpected protected control frame', 'CHANNEL_INVALID')
      return socketRefusal(message, context)
    } }
}

export async function respondHandshake(socket, { key, projectId, role, acceptRoute, admit,
  canWelcome = () => true, timeoutMs = HANDSHAKE_TIMEOUT_MS, phases = ['sync'] }) {
  // The hub gives a machine `timeoutMs` in all, whatever it sends: until it is admitted, it could be anyone.
  const frames = new SocketFrames(socket, timeoutMs)
  let confirmed = false
  try {
    const hello = readHello(await frames.next(), { projectId, acceptRoute, transport: 'ws', phases })
    const ephemeral = ephemeralKey()
    const { transcript: value, reply } = answerHello(key, hello, role, ephemeral.wireKey)
    frames.control(reply)
    frames.protect(ephemeral, hello.initiator, value, false)
    const confirm = await frames.next()
    readConfirm(value, confirm)
    confirmed = true
    const welcome = await admit({ hello, transcript: value, requestMembership: async () => {
      frames.control({ type: 'membership-request' })
      const message = await frames.next()
      check(message.type === 'membership' && Array.isArray(message.records), 'Expected membership records')
      return boundProof(message.records)
    } })
    check(!frames.queued, 'Protected traffic arrived before the welcome', 'CHANNEL_INVALID')
    check(canWelcome(hello.initiator), 'The hub stopped serving this session', 'HANDSHAKE_CLOSED')
    const deflate = phaseOf(value) === 'sync' && confirm.deflate === true
    frames.control({ type: 'welcome', ...welcomeBeyond(welcome, confirm.holds), ...(deflate ? { deflate } : {}) })
    frames.deflates = deflate
    return { initiator: hello.initiator, transcript: value, phase: phaseOf(value), frames }
  } catch (error) {
    if (!frames.failure && error.code !== 'HANDSHAKE_CLOSED') {
      if (confirmed) frames.control(refusalFrame(error))
      else if (!frames.channel) frames.control({ type: 'refused', code: refusalCode(error) })
    }
    throw error
  }
}

function refusalCode(error) { return error instanceof HandshakeError ? error.code : 'HANDSHAKE_REFUSED' }

export function refusalFrame(error) {
  const code = refusalCode(error)
  return { type: 'refused', code, ...(code === 'REVOKED' && error.details?.records ? { records: error.details.records } : {}) }
}
