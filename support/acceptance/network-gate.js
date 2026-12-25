import { createServer, request } from 'node:http'
import { createServer as createTcpServer, connect } from 'node:net'
import { Transform } from 'node:stream'
import { setTimeout as delay } from 'node:timers/promises'

/**
 * Real sockets cross these gates; partitioning destroys existing connections too. The HTTP listener also relays
 * WebSocket upgrades (a client hub URL carries HTTP and its native socket on one origin); the separate `wsUrl`
 * listener relays raw TCP to the target's socket port, for a standalone hub whose socket has its own port.
 */
export class NetworkGate {
  constructor({ httpUrl, wsUrl }) {
    this.targetHttp = new URL(httpUrl)
    this.targetWs = new URL(wsUrl ?? httpUrl)
    this.connected = true
    this.silent = false
    this.bytesPerSecond = 0
    this.sockets = new Set()
    this.tunnels = new Set()
    this.drops = []
    this.slow = []
    this.holds = []
    this.events = []
    this.http = createServer((incoming, outgoing) => {
      if (!this.connected) { incoming.socket.destroy(); return }
      if (this.silent) return this.hold(incoming)
      const path = incoming.url.split('?')[0]
      const candidates = this.drops.filter(drop => drop.remaining && path.endsWith(drop.path))
      const holds = this.holds.filter(hold => path.endsWith(hold.path))
      const matches = (rule, parsed) => !rule.body || rule.body(parsed)
      // A body matcher needs the request body before forwarding; other requests stream through unchanged.
      if ([...candidates, ...holds].some(rule => rule.body)) {
        const chunks = []
        incoming.on('data', chunk => chunks.push(chunk))
        incoming.on('end', () => {
          const body = Buffer.concat(chunks)
          let parsed = null
          try { parsed = JSON.parse(body.toString()) } catch { /* not JSON */ }
          if (holds.some(hold => matches(hold, parsed))) this.hold(incoming)
          else this.forward(incoming, outgoing, candidates.find(drop => matches(drop, parsed)), body)
        })
      } else if (holds.length) this.hold(incoming)
      else this.forward(incoming, outgoing, candidates[0])
    })
    this.http.on('connection', socket => this.track(socket))
    this.http.on('upgrade', (incoming, socket, head) => {
      this.track(socket)
      if (!this.connected) { socket.destroy(); return }
      if (this.silent) return socket.resume()
      const upstream = connect({ host: this.targetHttp.hostname, port: Number(this.targetHttp.port) })
      this.track(upstream)
      // Re-send the upgrade request with the target as Host, as a reverse proxy would.
      const lines = [`${incoming.method} ${incoming.url} HTTP/${incoming.httpVersion}`]
      for (let i = 0; i < incoming.rawHeaders.length; i += 2) {
        const [name, value] = [incoming.rawHeaders[i], incoming.rawHeaders[i + 1]]
        lines.push(`${name}: ${name.toLowerCase() === 'host' ? this.targetHttp.host : value}`)
      }
      upstream.write(`${lines.join('\r\n')}\r\n\r\n`)
      if (head?.length) upstream.write(head)
      this.tunnel(socket, upstream)
    })
    this.ws = createTcpServer(socket => {
      this.track(socket)
      if (!this.connected) { socket.destroy(); return }
      if (this.silent) return socket.resume()
      const upstream = connect({ host: this.targetWs.hostname, port: Number(this.targetWs.port) })
      this.track(upstream)
      this.tunnel(socket, upstream)
    })
  }

  /** Relays between two sockets, and closes each with the other unless the gate is silent. */
  tunnel(socket, upstream) {
    socket.pipe(this.pace()).pipe(upstream).pipe(this.pace()).pipe(socket)
    for (const [near, far] of [[socket, upstream], [upstream, socket]]) {
      this.tunnels.add(near)
      near.on('close', () => {
        this.tunnels.delete(near)
        if (!this.silent) far.destroy()
      })
    }
  }

  /** One direction of a tunnel, held to `throttle()`'s rate. */
  pace() {
    return new Transform({ transform: (chunk, _encoding, done) => {
      if (!this.bytesPerSecond) return done(null, chunk)
      setTimeout(done, chunk.length / this.bytesPerSecond * 1000, null, chunk)
    } })
  }

  /** A slow link: from now on each direction of every sync socket carries at most this many bytes a second; 0 ends it. */
  throttle(bytesPerSecond) { this.bytesPerSecond = bytesPerSecond }

  forward(incoming, outgoing, drop, body) {
    const upstream = request(new URL(incoming.url, this.targetHttp), {
      method: incoming.method, headers: { ...incoming.headers, host: this.targetHttp.host, connection: 'close' },
    }, response => {
      const slow = this.slow.find(entry => incoming.url.split('?')[0].endsWith(entry.path))
      if (drop?.remaining) {
        drop.remaining--
        response.resume()
        response.on('end', () => {
          this.events.push({ type: 'response-lost', path: incoming.url, at: Date.now() })
          outgoing.destroy()
        })
      } else if (slow) void this.trickle(incoming.url, response, outgoing, slow)
      else {
        outgoing.writeHead(response.statusCode, response.headers)
        response.pipe(outgoing)
      }
    })
    upstream.on('socket', socket => this.track(socket))
    upstream.on('error', () => outgoing.destroy())
    incoming.on('aborted', () => upstream.destroy())
    if (body) upstream.end(body)
    else incoming.pipe(upstream)
  }

  hold(incoming) {
    incoming.resume()
    this.events.push({ type: 'request-held', path: incoming.url, at: Date.now() })
  }

  async trickle(path, response, outgoing, { chunks, gapMs }) {
    const body = Buffer.concat(await response.toArray())
    const started = Date.now()
    outgoing.writeHead(response.statusCode, response.headers)
    const size = Math.ceil(body.length / chunks)
    for (let index = 0; index < chunks && !outgoing.destroyed; index++) {
      if (index) await delay(gapMs)
      outgoing.write(body.subarray(index * size, (index + 1) * size))
    }
    outgoing.end()
    this.events.push({ type: 'response-trickled', path, ms: Date.now() - started, abandoned: outgoing.destroyed, at: Date.now() })
  }

  track(socket) {
    this.sockets.add(socket)
    socket.on('error', () => socket.destroy())
    socket.on('close', () => this.sockets.delete(socket))
  }

  async start() {
    await Promise.all([this.http, this.ws].map(server => new Promise((resolve, reject) => {
      server.once('error', reject)
      server.listen(0, '127.0.0.1', resolve)
    })))
    this.httpUrl = `http://127.0.0.1:${this.http.address().port}`
    this.wsUrl = `ws://127.0.0.1:${this.ws.address().port}/automerge`
    return this
  }

  partition(blocked = true) {
    this.connected = !blocked
    this.silent = false
    this.events.push({ type: blocked ? 'partition' : 'heal', at: Date.now() })
    if (blocked) for (const socket of this.sockets) socket.destroy()
  }

  /**
   * The far machine falls asleep or drops off the network: open connections stay open and carry nothing, and new ones
   * are accepted and never answered. Undo with `partition()`, which closes them, then `partition(false)`.
   */
  silence() {
    this.silent = true
    this.events.push({ type: 'silence', at: Date.now() })
    // Unpiped sockets drain what arrives, so each end sees an open connection that carries nothing.
    for (const socket of this.tunnels) socket.unpipe().resume()
  }

  /**
   * Forwards the next `count` requests whose path ends with `path` (and whose JSON body satisfies `body`, when
   * given) but destroys the connection instead of returning the response.
   */
  loseResponse(path, count = 1, body) {
    this.drops = this.drops.filter(drop => drop.remaining && !(drop.path === path && drop.body === body))
    this.drops.push({ path, remaining: count, body })
  }

  /**
   * A slow link that keeps moving: each response whose path ends with `path` sends its headers at once and its body
   * in `chunks` parts, `gapMs` apart. Its `response-trickled` event says whether the client abandoned it.
   */
  slowResponses(path, { chunks, gapMs }) {
    this.slow.push({ path, chunks, gapMs })
  }

  /**
   * A hub gone silent: each request whose path ends with `path` (and whose JSON body satisfies `body`, when given)
   * is accepted and never answered, until the gate closes.
   */
  holdResponses(path, body) {
    this.holds.push({ path, body })
  }

  retarget({ httpUrl, wsUrl }) {
    this.targetHttp = new URL(httpUrl)
    this.targetWs = new URL(wsUrl ?? httpUrl)
  }

  async close() {
    this.partition()
    await Promise.all([this.http, this.ws].map(server => new Promise(resolve => server.close(resolve))))
  }
}
