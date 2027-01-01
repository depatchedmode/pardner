import { NetworkAdapter, cbor } from '@automerge/automerge-repo'
import { WebSocket } from 'ws'
import { isValidPeerMetadata } from './storage-key.js'
import { FRAME } from './machine-channel.js'
import { HANDSHAKE_TIMEOUT_MS, HandshakeError } from './machine-handshake.js'
import { nativeMessage, ownedPeerId, ownsPeerId } from './native-network.js'

const PROTOCOL_VERSION = '1'
const RETRY_CAP_MS = 4000
/** Three of the hub's five-second pings (native-network.js). */
export const HUB_SILENCE_MS = 15000

/** The replica owns reconnects and exposes a peer only after the welcome and sealed Repo join. */
export class TicketNetworkAdapter extends NetworkAdapter {
  /** `holdMs()` is how long the owner wants the next dial to wait beyond the usual backoff; `redial()` ends the wait. */
  constructor({ getUrl, handshake, socketOptions = () => ({}), retryMs = 1000, connectTimeoutMs = HANDSHAKE_TIMEOUT_MS, silenceMs = HUB_SILENCE_MS, holdMs = () => 0 }) {
    super()
    this.getUrl = getUrl
    this.socketOptions = socketOptions
    this.handshake = handshake
    this.holdMs = holdMs
    this.retryMs = retryMs
    this.connectTimeoutMs = connectTimeoutMs
    this.silenceMs = silenceMs
    this.stopped = true
    this.generation = 0
    this.ready = false
    this.readyPromise = new Promise(resolve => { this.resolveReady = resolve })
    this.state = 'offline'
    this.failures = 0
    this.hurried = false
  }

  isReady() { return this.ready }
  whenReady() { return this.readyPromise }

  markReady() {
    this.ready = true
    this.resolveReady()
  }

  setState(state, error = null) {
    this.state = state
    this.emit('transport-state', { state, error: error?.message ?? null, code: error?.code ?? null, details: error?.details ?? null })
  }

  connect(peerId, peerMetadata) {
    this.disconnect()
    this.stopped = false
    this.peerId = peerId
    this.peerMetadata = peerMetadata
    void this.attempt()
  }

  async attempt() {
    if (this.stopped) return
    const hold = this.holdMs()
    if (hold > 0) {
      clearTimeout(this.retryTimer)
      this.retryTimer = setTimeout(() => { void this.attempt() }, hold)
      return
    }
    const generation = ++this.generation
    this.controller = new AbortController()
    this.setState('connecting')
    this.connectTimer = setTimeout(() => this.retry(generation, new HandshakeError('HANDSHAKE_TIMEOUT', 'WebSocket handshake timed out')), this.connectTimeoutMs)
    // A hub that never answers must not hold up documents that are already available locally.
    this.readyTimer = setTimeout(() => this.markReady(), 1000)
    try {
      const url = await this.getUrl(this.controller.signal)
      if (this.stopped || generation !== this.generation) return
      // Retry timers and errors are owned here so every attempt gets a new URL.
      const socket = new WebSocket(url, this.socketOptions())
      const child = { socket, remotePeerId: null }
      this.child = child
      this.watchSilence(generation, child)
      socket.on('error', error => this.retry(generation, error))
      socket.on('close', () => {
        const error = child.frames?.failure ?? (child.remotePeerId ? null
          : new HandshakeError('HANDSHAKE_CLOSED', 'The hub connection closed before sync started'))
        this.retry(generation, error)
      })
      socket.once('open', async () => {
        try {
          const welcome = await this.handshake(socket, this.controller.signal)
          if (this.stopped || generation !== this.generation || socket.readyState !== WebSocket.OPEN) return
          Object.assign(child, { frames: welcome.frames, machineId: welcome.responder.machineId,
            localId: ownedPeerId(welcome.transcript.initiator.machineId, this.peerId) })
          child.frames.attach(({ type, payload }) => {
            if (type === FRAME.control) return this.retry(generation, welcome.refusal(payload))
            if ((type !== FRAME.sync && type !== FRAME.syncZstd) || !child.joinSent) throw new HandshakeError('CHANNEL_INVALID', 'Unexpected protected frame')
            this.receiveProtected(child, payload)
          })
          child.joinSent = true
          this.sendFrame({ type: 'join', senderId: this.peerId, peerMetadata: this.peerMetadata, supportedProtocolVersions: [PROTOCOL_VERSION] })
        } catch (error) {
          this.retry(generation, error)
        }
      })
    } catch (error) {
      this.retry(generation, error)
    }
  }

  /**
   * Drops a connection on which nothing arrives for `silenceMs`. A hub that sleeps or loses its network closes nothing,
   * so its socket would otherwise look open for good. The hub's own pings normally break the silence. When they stop,
   * or the route never passes them on, this end pings before it gives up. Any bytes count, since a long message holds
   * pings back. While a long inbound message holds the hub's pings back, this end sends an unsolicited WebSocket pong
   * (RFC 6455 §5.5.3) over the idle reverse path so the hub knows the replica is actively receiving.
   */
  watchSilence(generation, child) {
    const { socket } = child
    let wire
    const heartbeatMs = Math.max(50, Math.floor(this.silenceMs / 3))
    let lastOutbound = performance.now()
    const notedOutbound = () => { lastOutbound = performance.now() }
    const heard = () => {
      if (this.child !== child) return
      clearTimeout(child.silenceTimer)
      child.silenceTimer = setTimeout(() => {
        socket.ping()
        notedOutbound()
        child.silenceTimer = setTimeout(() => this.retry(generation, new Error('The hub stopped answering')), this.silenceMs / 3)
      }, this.silenceMs * 2 / 3)
      if (socket.readyState === WebSocket.OPEN && socket.bufferedAmount === 0 && performance.now() - lastOutbound >= heartbeatMs) {
        lastOutbound = performance.now()
        try { socket.pong() } catch {}
      }
    }
    child.notedOutbound = notedOutbound
    child.onWireData = heard
    // ws auto-pongs every hub ping, so no extra heartbeat is needed while the connection is idle.
    socket.on('ping', notedOutbound)
    socket.once('upgrade', response => { wire = child.wire = response.socket })
    // ws has its own listener by now. One added sooner would take the bytes that came with the upgrade away from it.
    socket.once('open', () => {
      notedOutbound()
      wire.on('data', heard)
      socket.once('close', () => wire?.off('data', heard))
      heard()
    })
  }

  receiveProtected(child, payload) {
    if (!child.remotePeerId) {
      const message = cbor.decode(payload)
      if (message?.type !== 'peer' || !ownsPeerId(child.machineId, message.senderId) || message.targetId !== child.localId
        || message.selectedProtocolVersion !== PROTOCOL_VERSION || !isValidPeerMetadata(message.peerMetadata)) {
        throw new HandshakeError('CHANNEL_INVALID', 'The hub sent an invalid peer announcement')
      }
      this.connected(child, message)
      return
    }
    const message = nativeMessage(payload)
    if (message.type === 'join' || message.senderId !== child.remotePeerId || message.targetId !== child.localId) {
      throw new HandshakeError('CHANNEL_INVALID', 'Native sync message names another peer')
    }
    this.emit('message', { ...message, targetId: this.peerId })
  }

  connected(child, message) {
    child.remotePeerId = message.senderId
    this.emit('peer-candidate', { peerId: message.senderId, peerMetadata: message.peerMetadata })
    clearTimeout(this.connectTimer)
    this.failures = 0
    this.hurried = false
    this.markReady()
    this.setState('connected')
  }

  sendFrame(message) {
    const child = this.child
    if (!child?.frames || child.socket.readyState !== WebSocket.OPEN) return
    try {
      child.frames.sendSync(cbor.encode({ ...message, senderId: child.localId }))
      child.notedOutbound?.()
    }
    catch (error) { this.retry(this.generation, error) }
  }

  retry(generation, error = null) {
    if (this.stopped || generation !== this.generation) return
    this.generation++
    this.controller?.abort()
    clearTimeout(this.connectTimer)
    this.dropChild()
    this.markReady()
    this.setState('offline', error)
    clearTimeout(this.retryTimer)
    const delay = Math.min(Math.max(this.retryMs, RETRY_CAP_MS), this.retryMs * 2 ** Math.min(this.failures++, 8))
    this.retryTimer = setTimeout(() => {
      this.hurried = false
      void this.attempt()
    }, delay)
  }

  /** Dials now if the adapter is waiting between attempts. */
  redial() {
    if (this.stopped || this.state !== 'offline') return
    clearTimeout(this.retryTimer)
    void this.attempt()
  }

  /**
   * The hub answered a request on another connection, so it is reachable: dials now instead of waiting out the backoff.
   * Only once between two dials of the backoff, so a route that carries requests but no sockets is not dialled each time.
   */
  hubAnswered() {
    if (this.hurried || this.stopped || this.state !== 'offline') return
    this.hurried = true
    this.redial()
  }

  dropChild() {
    clearTimeout(this.readyTimer)
    if (!this.child) return
    const { socket, remotePeerId, silenceTimer, wire, onWireData } = this.child
    clearTimeout(silenceTimer)
    wire?.off('data', onWireData)
    this.child = null
    socket.removeAllListeners()
    // ws reports cancellation of a pending handshake as an error after listeners are gone.
    socket.on('error', () => {})
    socket.terminate()
    if (remotePeerId) this.emit('peer-disconnected', { peerId: remotePeerId })
  }

  disconnect(error = null) {
    this.stopped = true
    this.generation++
    this.controller?.abort()
    clearTimeout(this.connectTimer)
    clearTimeout(this.retryTimer)
    this.dropChild()
    if (error) this.markReady()
    this.setState('offline', error)
  }

  /** The bytes the hub was sent and has not read. */
  unsent(peerId) { return this.child?.remotePeerId === peerId ? this.child.socket.bufferedAmount : 0 }

  send(message) {
    if ('data' in message && message.data?.byteLength === 0) throw new Error('Tried to send a zero-length message')
    this.sendFrame(message)
  }
}
