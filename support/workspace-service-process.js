import AutomergeSyncServer from '../automerge-sync-server.js'
import { machineKeyFromPem } from '../lib/machine-key.js'
import { WorkspaceRuntime } from '../lib/workspace-runtime.js'

const { directory, key, genesis, actors, token } = JSON.parse(process.argv[2])
const server = new AutomergeSyncServer({
  store: new WorkspaceRuntime({ directory, machineKey: machineKeyFromPem(key), genesis, actors }), apiToken: token, logger: {},
})
try {
  await server.start()
  process.send({ httpPort: server.httpPort, wsPort: server.wsPort, manifest: server.store.manifest })
} catch (error) {
  process.send({ error: error.message, code: error.code })
  process.exitCode = 1
  process.disconnect()
}
