// Preloaded into a CLI process (`node --import`) to refuse every outgoing connection as a sandbox does: connect() fails
// with TEST_CONNECT_ERROR, in the shape Node gives it, and the connection is never opened.
import { Socket } from 'node:net'

const code = process.env.TEST_CONNECT_ERROR
if (code) Socket.prototype.connect = function (...args) {
  const [{ host = '127.0.0.1', port } = {}] = args.flat()
  const error = Object.assign(new Error(`connect ${code} ${host}:${port}`), { code, syscall: 'connect', address: host, port })
  process.nextTick(() => this.destroy(error))
  return this
}

export const blockedNetwork = connectError => ({ NODE_OPTIONS: `--import=${import.meta.url}`, TEST_CONNECT_ERROR: connectError })
