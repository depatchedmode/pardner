import { NetworkAdapter, cbor } from '@automerge/automerge-repo'
import { FRAME } from './machine-channel.js'
import { HandshakeError, PING_MS } from './machine-handshake.js'
import { isValidPeerMetadata, isValidStorageKeyComponent } from './storage-key.js'

/** A machine from which no byte arrives for this many pings in a row is gone. */
const SILENT_PINGS = 3
/** Silent machines are cut long before this. It leaves a slow link time for the largest welcome (16 MiB at 1 Mbps). */
const JOIN_DEADLINE_MS = 150000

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

export class HubNetworkAdapter extends NetworkAdapter {
  constructor(server, machineId, canServe, { pingMs = PING_MS } = {}) {
    super()
    Object.assign(this, { server, machineId, canServe, pingMs, sockets: new Map(), watched: new Map() })
  }

  /**
   * Pings `socket` and cuts it when its machine goes silent. Any byte on `wire`, the connection under it, counts as
   * life: on a slow link a pong waits behind a long message, for longer than the pings are apart.
   */
  watch(socket, wire) {
    this.watched.set(socket, { wire, bytes: wire.bytesRead, silent: 0 })
    socket.once('close', () => this.watched.delete(socket))
  }

  isReady() { return true }
  whenReady() { return Promise.resolve() }

  connect(peerId, peerMetadata) {
    this.peerId = peerId
    this.wireId = ownedPeerId(this.machineId, peerId)
    this.peerMetadata = peerMetadata
    const keepalive = setInterval(() => {
      // Counted in pings, not by the clock, so a machine is not cut because this process stalled.
      for (const [socket, line] of this.watched) {
        if (socket.readyState !== socket.OPEN) continue
        line.silent = line.wire.bytesRead === line.bytes ? line.silent + 1 : 0
        line.bytes = line.wire.bytesRead
        if (line.silent >= SILENT_PINGS) socket.terminate()
        else socket.ping()
      }
    }, this.pingMs)
    keepalive.unref()
    this.server.once('close', () => clearInterval(keepalive))
  }

  admit(frames, machineId) {
    const { socket } = frames
    const entry = { frames, machineId, peerId: null }
    socket.once('close', () => this.remove(entry))
    const joinDeadline = setTimeout(() => {
      if (!entry.peerId) socket.terminate()
    }, JOIN_DEADLINE_MS)
    joinDeadline.unref()
    socket.once('close', () => clearTimeout(joinDeadline))
    frames.attach(({ type, payload }) => {
      if (!this.canServe(machineId)) return socket.terminate()
      if (type !== FRAME.sync) throw new HandshakeError('CHANNEL_INVALID', 'Expected a native sync frame')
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
        frames.send(FRAME.sync, cbor.encode({ type: 'peer', senderId: this.wireId, targetId: entry.peerId,
          peerMetadata: this.peerMetadata, selectedProtocolVersion: '1' }))
        this.emit('peer-candidate', { peerId: entry.peerId, peerMetadata: message.peerMetadata })
        return
      }
      if (message.type === 'join' || message.senderId !== entry.peerId || message.targetId !== this.wireId) {
        throw new HandshakeError('CHANNEL_INVALID', 'Native sync message names another peer')
      }
      this.emit('message', { ...message, targetId: this.peerId })
    })
  }

  remove(entry) {
    if (!entry.peerId || this.sockets.get(entry.peerId) !== entry) return
    this.sockets.delete(entry.peerId)
    this.emit('peer-disconnected', { peerId: entry.peerId })
  }

  send(message) {
    const entry = this.sockets.get(message.targetId)
    if (!entry || entry.frames.socket.readyState !== entry.frames.socket.OPEN) return
    if (!this.canServe(entry.machineId)) return entry.frames.socket.terminate()
    try { entry.frames.send(FRAME.sync, cbor.encode({ ...message, senderId: this.wireId })) }
    catch { entry.frames.socket.terminate() }
  }

  disconnect() {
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
