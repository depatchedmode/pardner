import { EventEmitter } from 'node:events'
import { serveRuntime } from '../lib/client-runtime-host.js'

/**
 * Test-only: a project runtime inside this process, for `startClient({ spawnRuntime: sharedRuntime })`. Starting a
 * process, loading the server and warming it up is most of what a client test costs, and a test starts many. The
 * runtime is the same code, reached over the same messages, copied as the IPC channel copies them.
 *
 * It is no stand-in for the process itself: a test that kills a runtime, or is about its process, uses a real one.
 */
export function sharedRuntime() {
  const child = new EventEmitter(), channel = new EventEmitter()
  const copy = message => JSON.parse(JSON.stringify(message))
  channel.connected = true
  channel.send = message => { const sent = copy(message); setImmediate(() => child.emit('message', sent)); return true }
  channel.disconnect = () => {
    if (!channel.connected) return
    channel.connected = false
    setImmediate(() => { channel.emit('disconnect'); child.emit('exit', 0, null) })
  }
  child.send = (message, done) => {
    const sent = copy(message)
    setImmediate(() => { if (channel.connected) channel.emit('message', sent) })
    done?.(null)
    return true
  }
  child.kill = signal => { throw new Error(`A runtime inside the test process cannot be sent ${signal}`) }
  serveRuntime(channel)
  return child
}
