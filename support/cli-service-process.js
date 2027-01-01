import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import AutomergeSyncServer from '../automerge-sync-server.js'
import { atomicWrite } from '../lib/atomic-file.js'
import { machineKeyFromPem, machineKeyPem } from '../lib/machine-key.js'
import { WorkspaceRuntime } from '../lib/workspace-runtime.js'
import { startClientFront } from './client-front.js'
import { testProject } from './machines.js'

// Test-only: one project service with the client's front (support/client-front.js), as its own process. Its machine
// key is saved beside its data, so a restart opens the same project.
const { directory, actors, reusePort } = JSON.parse(process.argv[2])
const savedPath = join(directory, 'cli-service.json')
let saved = null
try { saved = JSON.parse(await readFile(savedPath, 'utf8')) } catch (error) { if (error.code !== 'ENOENT') throw error }
const { owner, genesis } = saved ? { owner: machineKeyFromPem(saved.key), genesis: undefined } : testProject()
const server = new AutomergeSyncServer({ store: new WorkspaceRuntime({ directory, machineKey: owner, genesis, actors }), apiToken: randomUUID(), logger: {} })
await server.start()
const front = await startClientFront(server, directory, { port: reusePort ? saved.port : 0 })
await atomicWrite(savedPath, JSON.stringify({ key: machineKeyPem(owner), port: front.port }))
process.on('SIGTERM', async () => { await front.close(); await server.stop(); process.disconnect?.() })
process.send({ workspaceId: server.store.manifest.workspaceId, url: front.url, apiBase: front.apiBase, httpUrl: `http://127.0.0.1:${server.httpPort}`, token: server.apiToken })
