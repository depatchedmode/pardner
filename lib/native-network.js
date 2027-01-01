import { NetworkAdapter, cbor } from '@automerge/automerge-repo'
import { FRAME } from './machine-channel.js'
import { HandshakeError } from './machine-handshake.js'
import { isValidPeerMetadata, isValidStorageKeyComponent } from './storage-key.js'

export const ownedPeerId = (machineId, peerId) => `${machineId}/${peerId}`

export function ownsPeerId(machineId, peerId) {
  if (typeof peerId !== 'string' || !peerId.startsWith(`${machineId}/`)) return false
  return /^[A-Za-z0-9_-]{1,128}$/.test(peerId.slice(machineId.length + 1))
}

export function nativeMessage(payload) {
  const message = cbor.decode(payload)
  if (!isValidNativeMessage(message)) throw new HandshakeError('CHANNEL_INVALID', 'Invalid native sync message')
  return message
}

/** Interval between hub WebSocket pings on admitted sync sockets (docs/PARDNER-CHANNEL-SPEC.md). */
export const PEER_PING_MS = 5000
/** Silence limit before the hub terminates an unresponsive sync socket (three five-second pings). */
export const PEER_SILENCE_MS = 15000

export class HubNetworkAdapter extends NetworkAdapter {
  constructor(server, machineId, canServe, { pingIntervalMs = PEER_PING_MS, silenceMs = PEER_SILENCE_MS } = {}) {
    super()
    Object.assign(this, { server, machineId, canServe, pingIntervalMs, silenceMs, sockets: new Map(), admitted: new Set(), keepalive: null })
  }

  isReady() { return true }
  whenReady() { return Promise.resolve() }

  connect(peerId, peerMetadata) {
    this.peerId = peerId
    this.wireId = ownedPeerId(this.machineId, peerId)
    this.peerMetadata = peerMetadata
    clearInterval(this.keepalive)
    const maxMissed = Math.max(2, Math.ceil(this.silenceMs / this.pingIntervalMs))
    this.keepalive = setInterval(() => {
      for (const entry of [...this.admitted]) {
        const { socket } = entry.frames
        if (socket.readyState !== socket.OPEN) continue
        if (++entry.missedPings >= maxMissed) socket.terminate()
        else {
          try { socket.ping() } catch { socket.terminate() }
        }
      }
    }, this.pingIntervalMs)
    this.keepalive.unref()
    this.server.once('close', () => { clearInterval(this.keepalive); this.keepalive = null })
  }

  admit(frames, machineId) {
    const { socket } = frames
    if (socket.readyState !== socket.OPEN) return
    const entry = { frames, machineId, peerId: null, missedPings: 0 }
    this.admitted.add(entry)
    const wire = socket._socket
    // Any incoming wire bytes reset silence, because a large message holds control frames (pongs) back.
    const heard = () => { entry.missedPings = 0 }
    wire?.on('data', heard)
    socket.on('pong', heard)
    socket.on('ping', heard)
    socket.on('message', heard)
    const joinDeadline = setTimeout(() => {
      if (!entry.peerId) socket.terminate()
    }, 5000)
    joinDeadline.unref()
    socket.once('close', () => {
      clearTimeout(joinDeadline)
      wire?.off('data', heard)
      socket.off('pong', heard)
      socket.off('ping', heard)
      socket.off('message', heard)
      this.admitted.delete(entry)
      this.remove(entry)
    })
    frames.attach(({ type, payload }) => {
      if (!this.canServe(machineId)) return socket.terminate()
      if (type !== FRAME.sync && type !== FRAME.syncZstd) throw new HandshakeError('CHANNEL_INVALID', 'Expected a native sync frame')
      const message = nativeMessage(payload)
      if (!entry.peerId) {
        if (message.type !== 'join' || !ownsPeerId(machineId, message.senderId)
          || !message.supportedProtocolVersions?.includes('1')) {
          throw new HandshakeError('CHANNEL_INVALID', 'Invalid native sync join')
        }
        clearTimeout(joinDeadline)
        const previous = this.sockets.get(message.senderId)
        if (previous) {
          this.remove(previous)
          previous.frames.socket.terminate()
        }
        entry.peerId = message.senderId
        this.sockets.set(entry.peerId, entry)
        frames.sendSync(cbor.encode({ type: 'peer', senderId: this.wireId, targetId: entry.peerId,
          peerMetadata: this.peerMetadata, selectedProtocolVersion: '1' }))
        this.emit('peer-candidate', { peerId: entry.peerId, peerMetadata: message.peerMetadata })
        return
      }
      if (message.type === 'join' || message.senderId !== entry.peerId || message.targetId !== this.wireId) {
        throw new HandshakeError('CHANNEL_INVALID', 'Native sync message names another peer')
      }
      // Repo copies an ephemeral message to every other peer of the document. Pardner sends none, so the hub relays none:
      // one small compressed frame would otherwise cost it gigabytes.
      if (message.type === 'ephemeral') throw new HandshakeError('CHANNEL_INVALID', 'The hub relays no ephemeral messages')
      this.emit('message', { ...message, targetId: this.peerId })
    })
  }

  remove(entry) {
    if (!entry.peerId || this.sockets.get(entry.peerId) !== entry) return
    this.sockets.delete(entry.peerId)
    this.emit('peer-disconnected', { peerId: entry.peerId })
  }

  /** The bytes a peer was sent and has not read. */
  unsent(peerId) { return this.sockets.get(peerId)?.frames.socket.bufferedAmount ?? 0 }

  send(message) {
    const entry = this.sockets.get(message.targetId)
    if (!entry || entry.frames.socket.readyState !== entry.frames.socket.OPEN) return
    if (!this.canServe(entry.machineId)) return entry.frames.socket.terminate()
    try { entry.frames.sendSync(cbor.encode({ ...message, senderId: this.wireId })) }
    catch { entry.frames.socket.terminate() }
  }

  disconnect() {
    clearInterval(this.keepalive)
    this.keepalive = null
    for (const entry of [...this.admitted]) entry.frames.socket.terminate()
    for (const socket of this.server.clients) socket.terminate()
  }
}
const isRecord = value => value !== null && typeof value === 'object' &&
  (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null)
const isString = value => typeof value === 'string' && value.length > 0
const isPeerId = value => isString(value) && !Object.hasOwn(Object.prototype, value)
const isStringArray = value => Array.isArray(value) && value.every(isString)
const isStorageIds = value => value === undefined ||
  (Array.isArray(value) && value.every(isValidStorageKeyComponent))

function isValidNativeMessage(message) {
  if (!isRecord(message) || !isPeerId(message.senderId)) return false
  if (message.type === 'join') {
    return isValidPeerMetadata(message.peerMetadata) &&
      (message.peerMetadata === undefined || (isRecord(message.peerMetadata) &&
        (message.peerMetadata.isEphemeral === undefined || typeof message.peerMetadata.isEphemeral === 'boolean'))) &&
      (message.supportedProtocolVersions === undefined || isStringArray(message.supportedProtocolVersions))
  }
  if (!isPeerId(message.targetId)) return false
  if (message.type === 'remote-subscription-change') {
    return isStorageIds(message.add) && isStorageIds(message.remove)
  }
  if (!isValidStorageKeyComponent(message.documentId)) return false
  switch (message.type) {
    case 'sync':
    case 'request':
      return message.data instanceof Uint8Array && message.data.byteLength > 0
    case 'doc-unavailable':
      return true
    case 'ephemeral':
      return message.data instanceof Uint8Array && isString(message.sessionId) &&
        Number.isSafeInteger(message.count) && message.count >= 0
    case 'remote-heads-changed':
      return isRecord(message.newHeads) && Object.entries(message.newHeads).every(([storageId, state]) =>
        isValidStorageKeyComponent(storageId) && isRecord(state) &&
        isStringArray(state.heads) && Number.isFinite(state.timestamp))
    default:
      return false
  }
}
