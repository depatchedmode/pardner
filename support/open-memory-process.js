import { once } from 'node:events'
import { readFile } from 'node:fs/promises'
import { machineKey } from './test-key.js'

/**
 * Opens a workspace directory in this process and reports how much memory Automerge needed: WebAssembly memory never
 * shrinks, so what is held after the open is the most it used. With `full`, all but `freePages` of that memory is taken
 * before the open. `full-download` decodes files a first download fetched instead; `directory` then names a JSON file
 * listing them.
 * Node runs the module it `--import`s before Automerge loads, so the same file can fill a client's project runtime.
 */
// 64 pages (4 MB) are enough to start, not to load a board.
const [directory, mode, freePages = 64, key] = process.argv.slice(2)
const preloaded = process.env.FILL_AUTOMERGE_MEMORY === 'runtime'
const filled = preloaded ? process.argv[1]?.endsWith('client-runtime-child.js') : mode?.startsWith('full')
if (filled) {
  const { Instance } = WebAssembly
  WebAssembly.Instance = function (module, imports) {
    const instance = new Instance(module, imports)
    const { memory } = instance.exports
    // Pages nothing has touched take address space, not the computer's memory.
    memory?.grow(65536 - (preloaded ? 64 : Number(freePages)) - memory.buffer.byteLength / 65536)
    return instance
  }
}
if (mode && !preloaded) {
  const { WorkspaceRuntime } = await import('../lib/workspace-runtime.js')
  const { machineKeyFromPem } = await import('../lib/machine-key.js')
  const { decodeDocument } = await import('../lib/first-download.js')
  const machineKey = machineKeyFromPem(key)
  const before = process.memoryUsage().external
  let runtime
  try {
    if (mode === 'full-download') {
      const { files, heads } = JSON.parse(await readFile(directory, 'utf8'))
      decodeDocument(files.map(file => ({ ...file, bytes: Buffer.from(file.bytes, 'base64') })), heads, machineKey.publicKey)
      process.send({ decoded: true })
    } else {
      runtime = await new WorkspaceRuntime({ directory, machineKey, compactionIdleMs: 600_000 }).init()
      process.send({ megabytes: Math.round((process.memoryUsage().external - before) / 2 ** 20),
        requests: Object.keys(runtime.workspace.handle.doc().operationRequests), savedLocally: runtime.status().savedLocally })
    }
    await once(process, 'message')
    await runtime?.close()
  } catch (error) { process.send({ error: { code: error.code, message: error.message, cause: String(error.cause?.cause ?? error.cause) } }) }
  // A failed start can leave timers behind; the client stops such a process too.
  process.once('disconnect', () => process.exit())
  process.disconnect()
}
