import { createCipheriv, createDecipheriv, createHash, createPublicKey, diffieHellman, generateKeyPairSync, hkdfSync, timingSafeEqual } from 'node:crypto'
import { constants as zlibConstants, zstdCompressSync, zstdDecompressSync } from 'node:zlib'
import { canonical } from './workspace-schema.js'

const X25519_SPKI = Buffer.from('302a300506032b656e032100', 'hex')
const ZERO_SHARED_SECRET = Buffer.alloc(32)
const TAG_BYTES = 16
const LAST_COUNTER = (1n << 64n) - 1n
export const MAX_PAYLOAD = 100 * 1024 * 1024 - TAG_BYTES - 1
export const SYNC_ZSTD_THRESHOLD = 1024
export const SYNC_ZSTD_WINDOW_LOG_MAX = 27
/**
 * Largest expansion a receiver accepts from one `FRAME.syncZstd`. Ordinary sync data compresses about 6x. Without a
 * bound, a member could make the hub unpack 95 MiB from each 3 KB frame.
 */
export const SYNC_ZSTD_MAX_RATIO = 64
export const FRAME = Object.freeze({ control: 1, sync: 2, ping: 3, pong: 4, part: 5, syncZstd: 6 })
/**
 * Frame types each phase accepts. Native sync (wire v2) carries Repo messages (optionally zstd-compressed in
 * `FRAME.syncZstd` when negotiated); a first download (revision 3, #306) carries download control messages and file
 * parts, and never a Repo message. Any other type cuts the socket.
 */
export const PHASE_FRAMES = Object.freeze({ sync: Object.freeze([FRAME.control, FRAME.sync, FRAME.syncZstd, FRAME.ping, FRAME.pong]),
  download: Object.freeze([FRAME.control, FRAME.part, FRAME.ping, FRAME.pong]) })
/** Sync-phase frame types allowed before `welcome` negotiates `syncZstd`. */
export const SYNC_BASE_FRAMES = Object.freeze([FRAME.control, FRAME.sync, FRAME.ping, FRAME.pong])

export function ephemeralKey() {
  const { privateKey, publicKey } = generateKeyPairSync('x25519')
  return { privateKey, wireKey: publicKey.export({ type: 'spki', format: 'der' }).subarray(X25519_SPKI.length).toString('base64url') }
}

export function validEphemeral(value) {
  return typeof value === 'string' && /^[A-Za-z0-9_-]{43}$/.test(value)
    && Buffer.from(value, 'base64url').toString('base64url') === value
}

export function channelSecrets(shared, transcriptBytes) {
  const salt = createHash('sha256').update(transcriptBytes).digest()
  return ['initiator', 'responder'].map(side => Buffer.from(hkdfSync('sha256', shared, salt, `pardner/channel/v2/${side}`, 32)))
}

export function deriveChannel(privateKey, remoteKey, transcript, initiating, types = PHASE_FRAMES.sync) {
  const publicKey = createPublicKey({ key: Buffer.concat([X25519_SPKI, Buffer.from(remoteKey, 'base64url')]), type: 'spki', format: 'der' })
  const shared = diffieHellman({ privateKey, publicKey })
  try {
    if (timingSafeEqual(shared, ZERO_SHARED_SECRET)) throw new Error('Invalid X25519 shared secret')
    const [initiator, responder] = channelSecrets(shared, Buffer.from(canonical(transcript)))
    return initiating ? channel(initiator, responder, types) : channel(responder, initiator, types)
  } finally { shared.fill(0) }
}

function nonce(counter) {
  if (counter > LAST_COUNTER) throw new Error('Channel counter exhausted')
  const value = Buffer.alloc(12)
  value.writeBigUInt64BE(counter, 4)
  return value
}

function validType(allowed, type, length) {
  return allowed.has(type)
    && ((type !== FRAME.ping && type !== FRAME.pong) || length === 0)
    && (type !== FRAME.syncZstd || length > 0)
}

/**
 * Compresses a native sync payload with zstd when above `threshold` bytes and smaller than the raw payload.
 * Small or incompressible payloads, and payloads that shrink past the ratio receivers accept, stay plain `FRAME.sync`.
 */
export function compressSyncPayload(payload, { threshold = SYNC_ZSTD_THRESHOLD } = {}) {
  if (!(payload instanceof Uint8Array) || payload.byteLength > MAX_PAYLOAD) throw new Error('Invalid outgoing frame')
  if (payload.byteLength <= threshold) return { type: FRAME.sync, payload }
  const compressed = zstdCompressSync(payload)
  if (compressed.byteLength < payload.byteLength && payload.byteLength <= compressed.byteLength * SYNC_ZSTD_MAX_RATIO) {
    return { type: FRAME.syncZstd, payload: compressed }
  }
  return { type: FRAME.sync, payload }
}

/**
 * Decompresses a `FRAME.syncZstd` payload after AEAD authentication, enforcing `MAX_PAYLOAD`, `SYNC_ZSTD_MAX_RATIO`
 * and `ZSTD_d_windowLogMax` before any CBOR or Automerge decoding runs. The payload is exactly one zstd frame: Node
 * stops after the first and ignores what follows, so leftover bytes are refused here.
 */
export function decompressSyncPayload(payload) {
  if (!(payload instanceof Uint8Array) || payload.byteLength === 0 || payload.byteLength > MAX_PAYLOAD) {
    throw new Error('Invalid compressed sync frame')
  }
  const maxOutputLength = Math.min(MAX_PAYLOAD, payload.byteLength * SYNC_ZSTD_MAX_RATIO)
  const { buffer: decompressed, engine } = zstdDecompressSync(payload, {
    info: true,
    maxOutputLength,
    params: { [zlibConstants.ZSTD_d_windowLogMax]: SYNC_ZSTD_WINDOW_LOG_MAX },
  })
  if (engine.bytesWritten !== payload.byteLength || decompressed.byteLength === 0 || decompressed.byteLength > maxOutputLength) {
    throw new Error('Invalid decompressed sync frame')
  }
  return decompressed
}

export function channel(sendKey, receiveKey, types = PHASE_FRAMES.sync) {
  const allowed = new Set(types)
  let sent = 0n, received = 0n, failed = false
  return {
    enableSyncZstd() {
      if (failed || !allowed.has(FRAME.sync)) throw new Error('Sync compression is not allowed in this phase')
      allowed.add(FRAME.syncZstd)
    },
    seal(type, payload) {
      try {
        if (failed || payload.byteLength > MAX_PAYLOAD || !validType(allowed, type, payload.byteLength)) throw new Error('Invalid outgoing frame')
        const cipher = createCipheriv('chacha20-poly1305', sendKey, nonce(sent++), { authTagLength: TAG_BYTES })
        const kind = cipher.update(Buffer.of(type))
        const data = cipher.update(payload)
        cipher.final()
        return Buffer.concat([kind, data, cipher.getAuthTag()])
      } catch (error) { failed = true; throw error }
    },
    open(frame) {
      try {
        if (failed || frame.length < TAG_BYTES + 1 || frame.length > MAX_PAYLOAD + TAG_BYTES + 1) throw new Error('Invalid frame length')
        const decipher = createDecipheriv('chacha20-poly1305', receiveKey, nonce(received++), { authTagLength: TAG_BYTES })
        decipher.setAuthTag(frame.subarray(-TAG_BYTES))
        const data = decipher.update(frame.subarray(0, -TAG_BYTES))
        decipher.final()
        const type = data[0], rawPayload = data.subarray(1)
        if (!validType(allowed, type, rawPayload.length)) throw new Error('Unknown or malformed frame type')
        const payload = type === FRAME.syncZstd ? decompressSyncPayload(rawPayload) : rawPayload
        return { type, payload }
      } catch (error) { failed = true; throw error }
    },
  }
}
