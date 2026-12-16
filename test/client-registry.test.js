import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ClientRegistry } from '../lib/client-registry.js'
import { actorId, actorsFor, setupAgent } from '../lib/client-identity.js'
import { actorRecord } from '../lib/workspace-schema.js'

test('private registry serializes concurrent setup, resumes intent, and rejects changed retries', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'pardner-registry-'))
  let registry
  try {
    registry = await ClientRegistry.open(directory)
    await assert.rejects(ClientRegistry.open(directory), { code: 'STORAGE_IN_USE' })
    const initial = registry.read()
    let runs = 0
    const action = async attempt => { runs++; await new Promise(r => setTimeout(r, 10)); return { id: attempt.id } }
    const results = await Promise.all([registry.attempt('create', 'same', { name: 'one' }, action), registry.attempt('create', 'same', { name: 'one' }, action)])
    assert.equal(runs, 1); assert.deepEqual(results[0], results[1])
    await assert.rejects(registry.attempt('create', 'same', { name: 'two' }, action), { code: 'OPERATION_ID_REUSED' })
    let interruptedId
    await assert.rejects(registry.attempt('join', 'interrupted', {}, async (attempt, checkpoint) => { interruptedId = attempt.id; checkpoint({ phase: 'enrolled', receipt: { id: 'receipt' } }); throw new Error('response lost') }), /response lost/)
    registry.close(); registry = await ClientRegistry.open(directory)
    assert.equal(registry.read().device.id, initial.device.id)
    await registry.attempt('join', 'interrupted', {}, async attempt => { assert.equal(attempt.id, interruptedId); assert.equal(attempt.receipt.id, 'receipt'); return true })
    assert.equal((await stat(join(directory, 'client.sqlite'))).mode & 0o777, 0o600)
    assert.equal((await stat(directory)).mode & 0o777, 0o700)
  } finally { registry?.close(); await rm(directory, { recursive: true, force: true }) }
})

test('Actor identity groups by human and harness, never model or device', () => {
  assert.equal(actorId('human-a', 'openai-codex'), actorId('human-a', 'openai-codex'))
  assert.notEqual(actorId('human-a', 'openai-codex'), actorId('human-a', 'anthropic-claude-code'))
  assert.notEqual(actorId('human-a', 'openai-codex'), actorId('human-b', 'openai-codex'))
  assert.notEqual(actorId('human-a'), actorId('human-a', 'openai-codex'))
})

test('Actor IDs keep their exact shape for every harness, and an agent handle fits the Actor handle rule', () => {
  // sha256 of the canonical JSON array, computed outside Pardner: stored Actors and records name these IDs.
  assert.deepEqual([actorId('human-a'), ...['openai-codex', 'anthropic-claude-code', 'cursor', 'devin'].map(harness => actorId('human-a', harness))], [
    'actor-1c333433f82218e5cb1fd71fcfd3616aacd9eeca0f85531fc27e5159a1b20a36',
    'actor-0e30bd4a5503f4ef0ace5aa0c797bdc03d98056c18941ce8266aebfae2e00bc8',
    'actor-3f758e5118d684f90f025454d3b00ba0702f29e29898e9b705d13946d91fc04a',
    'actor-9972de313ac645d55ed460c9fb6310631d74392fdfefc673c6317685b56b30ea',
    'actor-01dc70093918138f0b782c0f8781bb9ec0500d06517601d93784ed584cdc0f9c',
  ])
  const identity = { id: 'human-a', name: 'Maya', email: 'maya@example.test' }, device = { id: 'device-a', name: 'Laptop' }
  for (const harnessId of ['openai-codex', 'anthropic-claude-code', 'cursor', 'devin', 'a'.repeat(32)]) {
    const agent = actorsFor(identity, device, setupAgent({ harnessId }))[1]
    assert.equal(agent.id, actorId('human-a', harnessId))
    assert.equal(actorRecord(agent).handle, agent.handle)
  }
})
