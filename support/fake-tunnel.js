import assert from 'node:assert/strict'
import { connect, createServer } from 'node:net'
import { TUNNEL_LOCAL_PORTS } from '../lib/enrollment.js'
import { listenBetween } from './ports.js'

// Advertised ports this process listens on, each with the relay that currently answers on it, if any.
const held = new Map()

/**
 * Test-only: moves a newly started hub to an advertised port that this process already listens on. A hub picks its
 * advertised port without binding it, because the joining machine binds it on another computer. Here both ends share
 * one computer, so another process could take the port before the join (#436). Call it before the hub has a project.
 */
export async function holdAdvertisedPort(client) {
  const entry = { relay: null }
  const server = createServer(socket => entry.relay ? entry.relay(socket) : socket.destroy())
  const port = await listenBetween(server, ...TUNNEL_LOCAL_PORTS)
  server.unref()
  held.set(port, entry)
  client.registry.update(state => {
    state.share.advertisedPort = port
    state.origins = [...new Set([...state.origins, `http://127.0.0.1:${port}`])]
  })
}

/**
 * Test-only stand-in for lib/tailcat.js, passed to `startClient` as `tunnel`. `serve` hands out a fixed address and
 * `forward` is a plain TCP relay from a port held by `holdAdvertisedPort` to another loopback port, so tests exercise
 * Pardner's side of a shared route with neither tailcat nor a network. `log` counts what was started and holds what is
 * still running.
 */
export const TUNNEL_ADDRESS = `tc${'A'.repeat(60)}`
export function fakeTunnel() {
  const log = { serves: 0, forwards: 0, running: new Set() }
  const handle = stop => {
    let end
    const exited = new Promise(resolve => { end = resolve })
    const tunnel = { pid: null, exited, running: true, async stop() { if (!tunnel.running) return; tunnel.running = false; log.running.delete(tunnel); await stop?.(); end() } }
    log.running.add(tunnel)
    return tunnel
  }
  return { log,
    async serve({ port, keyFile }) { log.serves++; log.served = port; log.keyFile = keyFile; return Object.assign(handle(), { address: TUNNEL_ADDRESS }) },
    async forward({ address, localPort, remotePort }) {
      assert.equal(address, TUNNEL_ADDRESS)
      const port = held.get(localPort)
      assert.ok(port, `Call holdAdvertisedPort for the hub that advertises port ${localPort}`)
      assert.equal(port.relay, null, `Port ${localPort} already carries a forward`)
      log.forwards++
      const sockets = new Set()
      port.relay = socket => {
        const upstream = connect(remotePort, '127.0.0.1')
        for (const end of [socket, upstream]) { sockets.add(end); end.on('error', () => {}); end.once('close', () => sockets.delete(end)) }
        socket.pipe(upstream); upstream.pipe(socket)
        socket.once('close', () => upstream.destroy()); upstream.once('close', () => socket.destroy())
      }
      return handle(() => { port.relay = null; for (const socket of sockets) socket.destroy() })
    } }
}
