import { it } from 'node:test'
import assert from 'node:assert/strict'
import { from } from '@automerge/automerge'
import { WorkspaceRuntime } from '../lib/workspace-runtime.js'

for (const [thrown, message] of [
  ['Invalid character at position 0', 'Invalid character at position 0'],
  [new Error('connection failed'), 'connection failed'],
  [null, 'Invalid hub persistence acknowledgement'],
]) {
  it('records a readable acknowledgement failure and uses the retry delay', async () => {
    const runtime = Object.create(WorkspaceRuntime.prototype)
    runtime.stopController = new AbortController()
    runtime.manifest = { workspaceId: "test" }
    runtime.workspace = { handle: { doc: () => from({ value: 1 }) } }
    runtime.localRemoval = () => false
    runtime.status = () => ({ savedLocally: true, syncPending: true })
    runtime.requestHub = async () => { throw thrown }
    runtime.emitStatus = () => {}
    runtime.syncAgain = true
    runtime.retryMs = 1234
    let delay
    runtime.scheduleSync = ms => { delay = ms }

    await runtime.synchronizeAcknowledgement()
    assert.equal(runtime.acknowledgementError, message)
    assert.equal(delay, 1234)
  })
}

