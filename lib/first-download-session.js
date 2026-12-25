import { FRAME } from './machine-channel.js'
import { HandshakeError, readControl } from './machine-handshake.js'
import { DownloadError, GRANT_MS, OUTSTANDING_PARTS, PART_DEADLINE_MS } from './first-download.js'
import { answerWhileReceiving } from './socket-liveness.js'

/**
 * The first-download session (#306), after a revision-3 welcome. Control messages are sealed JSON (frame type 1);
 * each part is one sealed frame of type 5: a 4-byte big-endian header length, the JSON header and the part's bytes.
 *
 * Receiver → hub: `offer` (optionally `replace` naming a manifest to retire), `part` (`id`, `manifestId`, `ordinal`),
 * `install` (`manifestId`) and `receipt` (the signed receipt). Hub → receiver: `manifest` (the signed offer),
 * `install-grant`, `receipt-result`, `download-error` (`code`, optional request `id` and `retryMs`) and part frames.
 * Every reply names its request's manifest, and a part also its ordinal and request ID. Any other message, a sync
 * frame, or a reply that answers nothing asked cuts the socket.
 */
const SESSION_IDLE_MS = 120000
/** Parts make progress when this much has arrived. The hub's pings are a few bytes and do not add up to it. */
const PROGRESS_BYTES = 16 * 1024
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value)

export function encodePart(header, bytes) {
  const json = Buffer.from(JSON.stringify(header))
  const length = Buffer.alloc(4)
  length.writeUInt32BE(json.length)
  return Buffer.concat([length, json, bytes])
}

export function decodePart(payload) {
  if (payload.length < 4) throw new HandshakeError('CHANNEL_INVALID', 'Malformed part frame')
  const length = payload.readUInt32BE(0)
  if (length > 1024 || 4 + length > payload.length) throw new HandshakeError('CHANNEL_INVALID', 'Malformed part frame')
  let header
  try { header = JSON.parse(payload.subarray(4, 4 + length).toString('utf8')) } catch {}
  if (!object(header) || !Number.isSafeInteger(header.id) || typeof header.manifestId !== 'string' || !Number.isSafeInteger(header.ordinal)) {
    throw new HandshakeError('CHANNEL_INVALID', 'Malformed part frame')
  }
  return { header, bytes: payload.subarray(4 + length) }
}

/**
 * Hub side of one admitted download session. `canServe()` is checked when a request is taken up and again in the
 * same turn as each protected send: when it fails, the socket is cut and nothing more is sent (#306 Q3). `pins` is
 * the project's PinStore and `recipient` the admitted machine.
 */
export function serveDownload({ frames, recipient, pins, canServe }) {
  const { socket } = frames
  const controller = new AbortController()
  let queue = Promise.resolve()
  let idle = null
  const stop = () => {
    controller.abort()
    clearTimeout(idle)
    socket.terminate()
  }
  const touch = () => {
    clearTimeout(idle)
    idle = setTimeout(stop, SESSION_IDLE_MS)
    idle.unref?.()
  }
  socket.once('close', () => { controller.abort(); clearTimeout(idle) })
  const send = (type, payload) => {
    if (controller.signal.aborted || socket.readyState !== socket.OPEN) return
    if (!canServe()) return stop()
    try { frames.send(type, payload) } catch { stop() }
  }
  const control = message => send(FRAME.control, Buffer.from(JSON.stringify(message)))
  const failure = (error, fields = {}) => control({ type: 'download-error', ...fields, code: error.code ?? 'DOWNLOAD_FAILED',
    error: error instanceof DownloadError ? error.message : 'The hub could not serve this download', ...(error.details?.retryMs ? { retryMs: error.details.retryMs } : {}) })
  const handle = async message => {
    if (controller.signal.aborted) return
    if (!canServe()) return stop()
    if (message.type === 'offer') {
      try {
        const offer = await pins.offer(recipient, { replace: typeof message.replace === 'string' ? message.replace : null, signal: controller.signal })
        control({ type: 'manifest', manifest: offer.manifest, signature: offer.signature })
      } catch (error) { if (!controller.signal.aborted) failure(error) }
    } else if (message.type === 'part') {
      const { id, manifestId, ordinal } = message
      try {
        const bytes = await pins.part(manifestId, recipient, ordinal)
        send(FRAME.part, encodePart({ id, manifestId, ordinal }, bytes))
      } catch (error) { if (!controller.signal.aborted) failure(error, { id, manifestId, ordinal }) }
    } else if (message.type === 'install') {
      try { control({ type: 'install-grant', manifestId: message.manifestId, grant: pins.grant(message.manifestId, recipient) }) }
      catch (error) { failure(error, { manifestId: message.manifestId }) }
    } else if (message.type === 'receipt') {
      try {
        const result = await pins.receipt({ receipt: message.receipt, signature: message.signature }, recipient)
        control({ type: 'receipt-result', manifestId: message.receipt?.manifestId, result })
      } catch (error) { if (!controller.signal.aborted) failure(error, { manifestId: message.receipt?.manifestId }) }
    }
  }
  touch()
  frames.attach(({ type, payload }) => {
    if (type !== FRAME.control) throw new HandshakeError('CHANNEL_INVALID', 'Expected a download request')
    const message = readControl(payload)
    const valid = (message.type === 'offer' && (message.replace === undefined || typeof message.replace === 'string'))
      || (message.type === 'part' && Number.isSafeInteger(message.id) && typeof message.manifestId === 'string' && Number.isSafeInteger(message.ordinal))
      || (message.type === 'install' && typeof message.manifestId === 'string')
      || (message.type === 'receipt' && object(message.receipt) && typeof message.signature === 'string')
    if (!valid) throw new HandshakeError('CHANNEL_INVALID', 'Unknown download request')
    touch()
    queue = queue.then(() => handle(message)).catch(() => stop())
  })
  return { stop }
}

/**
 * Receiver side: a client for one admitted download session. `welcome` is the result of a revision-3 handshake and
 * `wire` the TCP connection it ran on.
 * Requests are answered in order; parts may be outstanding together. Every wait ends with the socket.
 */
export class DownloadClient {
  constructor(welcome, wire, { partDeadlineMs = PART_DEADLINE_MS } = {}) {
    Object.assign(this, { welcome, frames: welcome.frames, socket: welcome.frames.socket, partDeadlineMs })
    this.parts = new Map()
    this.control = null
    this.nextId = 1
    this.closed = null
    this.frames.attach(frame => this.receive(frame))
    answerWhileReceiving(this.socket, wire)
    let arrived = 0
    wire.on('data', chunk => {
      arrived += chunk.length
      if (arrived < PROGRESS_BYTES) return
      arrived = 0
      // The parts asked for share the link and come one after another, so all of them wait on this progress.
      for (const { timer } of this.parts.values()) timer.refresh()
    })
    this.socket.once('close', () => this.fail(this.frames.failure ?? new HandshakeError('HANDSHAKE_CLOSED', 'The download connection closed')))
  }

  fail(error) {
    this.closed ??= error
    this.control?.reject(this.closed)
    this.control = null
    for (const waiter of this.parts.values()) { clearTimeout(waiter.timer); waiter.reject(this.closed) }
    this.parts.clear()
  }

  receive({ type, payload }) {
    if (type === FRAME.part) {
      const { header, bytes } = decodePart(payload)
      const waiter = this.parts.get(header.id)
      if (!waiter || waiter.manifestId !== header.manifestId || waiter.ordinal !== header.ordinal) {
        throw new HandshakeError('CHANNEL_INVALID', 'A part answers no request')
      }
      this.parts.delete(header.id)
      clearTimeout(waiter.timer)
      waiter.resolve(bytes)
      return
    }
    if (type !== FRAME.control) throw new HandshakeError('CHANNEL_INVALID', 'Unexpected download frame')
    const message = readControl(payload)
    if (message.type === 'refused') throw this.welcome.refusal(payload)
    if (message.type === 'download-error' && Number.isSafeInteger(message.id)) {
      const waiter = this.parts.get(message.id)
      if (!waiter) throw new HandshakeError('CHANNEL_INVALID', 'An error answers no request')
      this.parts.delete(message.id)
      clearTimeout(waiter.timer)
      waiter.reject(new DownloadError(message.code, message.error ?? 'The hub could not serve this part'))
      return
    }
    const waiter = this.control
    if (!waiter || !waiter.accepts.includes(message.type) || (waiter.manifestId && message.manifestId !== waiter.manifestId)) {
      throw new HandshakeError('CHANNEL_INVALID', 'A download reply answers no request')
    }
    this.control = null
    if (message.type === 'download-error') waiter.reject(new DownloadError(message.code, message.error ?? 'The hub refused this request', { retryMs: message.retryMs }))
    else waiter.resolve(message)
  }

  send(message) {
    if (this.closed) throw this.closed
    this.frames.send(FRAME.control, Buffer.from(JSON.stringify(message)))
  }

  request(message, accepts, manifestId = null, timeoutMs = null) {
    if (this.closed) return Promise.reject(this.closed)
    if (this.control) return Promise.reject(new Error('A download request is already waiting'))
    return new Promise((resolve, reject) => {
      const timer = timeoutMs && setTimeout(() => { this.socket.terminate() }, timeoutMs)
      const done = fn => value => { clearTimeout(timer); fn(value) }
      this.control = { accepts: [...accepts, 'download-error'], manifestId, resolve: done(resolve), reject: done(reject) }
      try { this.send(message) } catch (error) { this.control = null; clearTimeout(timer); reject(error) }
    })
  }

  offer(replace) {
    return this.request({ type: 'offer', ...(replace ? { replace } : {}) }, ['manifest'], null, 60000)
      .then(({ manifest, signature }) => ({ manifest, signature }))
  }

  part(manifestId, ordinal) {
    if (this.closed) return Promise.reject(this.closed)
    const id = this.nextId++
    return new Promise((resolve, reject) => {
      // A part that makes no progress ends the session; the caller resumes on a fresh, freshly admitted one.
      const timer = setTimeout(() => this.socket.terminate(), this.partDeadlineMs)
      this.parts.set(id, { manifestId, ordinal, resolve, reject, timer })
      try { this.send({ type: 'part', id, manifestId, ordinal }) } catch (error) { this.parts.delete(id); clearTimeout(timer); reject(error) }
    })
  }

  /**
   * Fetches `parts` with at most OUTSTANDING_PARTS waiting, handing each to `save` as it arrives. After a failure no
   * further part is started, and the failure is thrown only once every save already started has finished, so nothing
   * is still writing staged parts when the download, or the runtime closing it, has given up.
   */
  async fetch(manifestId, parts, save) {
    let next = 0
    const worker = async () => {
      while (next < parts.length) {
        const part = parts[next++]
        try {
          await save(part, await this.part(manifestId, part.ordinal))
        } catch (error) {
          next = parts.length
          throw error
        }
      }
    }
    const settled = await Promise.allSettled(Array.from({ length: Math.min(OUTSTANDING_PARTS, parts.length) }, worker))
    const failed = settled.find(result => result.status === 'rejected')
    if (failed) throw failed.reason
  }

  /** The grant to publish, with `fresh()`: true only while this session is open and the grant is under GRANT_MS old. */
  async grant(manifestId) {
    const { grant } = await this.request({ type: 'install', manifestId }, ['install-grant'], manifestId, 30000)
    if (typeof grant !== 'string' || grant.length > 64) throw new HandshakeError('CHANNEL_INVALID', 'Malformed install grant')
    const issued = performance.now()
    return { grant, fresh: () => !this.closed && this.socket.readyState === this.socket.OPEN && performance.now() - issued < GRANT_MS }
  }

  async receipt(signed) {
    const { result } = await this.request({ type: 'receipt', receipt: signed.receipt, signature: signed.signature }, ['receipt-result'],
      signed.receipt.manifestId, 30000)
    if (!['completed', 'conflict', 'unknown-manifest'].includes(result)) throw new HandshakeError('CHANNEL_INVALID', 'Malformed receipt result')
    return result
  }

  close() { this.socket.close(1000) }
}
