import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

// #229 (open): a member can author a change that writes the key `__proto__` into a board map. These tests pin what
// the pinned Automerge does with one today, so an upgrade that changes it fails here and says what changed. Each
// attempt runs in its own process (support/proto-key-process.js).

const script = fileURLToPath(new URL('../support/proto-key-process.js', import.meta.url))
const { version } = JSON.parse(await readFile(new URL('../node_modules/@automerge/automerge/package.json', import.meta.url), 'utf8'))
const stillWorks = { otherDocument: true, board: true }

function attempt(...args) {
  const child = spawnSync(process.execPath, [script, ...args], { encoding: 'utf8', timeout: 30000 })
  const line = child.stdout.trim().split('\n').at(-1)
  assert.ok(line?.startsWith('{'), `Automerge ${version}, ${args.join(' ')}: no outcome (exit ${child.status}, signal ${child.signal})\n${child.stderr}`)
  assert.equal(child.status, 0, `Automerge ${version}, ${args.join(' ')}: exit ${child.status}, signal ${child.signal}\n${child.stderr}`)
  return { outcome: JSON.parse(line), says: `Automerge ${version}, ${args.join(' ')}: ${line}` }
}

test('#229: applying a change that writes __proto__: null at the top level of an event map it creates throws a PanicError; Automerge keeps working', () => {
  const { outcome, says } = attempt('apply', 'event', 'null')
  assert.match(outcome.error ?? '', /^PanicError: /, says)
  assert.equal(outcome.applied, undefined, says)
  assert.deepEqual(outcome.afterwards, stillWorks, says)
})

// The key never reads back as data: Automerge's JavaScript view sets it as the map's prototype instead (a scalar
// string is an ImmutableString object, so it becomes the prototype too; a number is ignored).
const neighbours = [
  ['existing', 'null', 'null'], ['nested', 'null', 'null'], ['operations', 'null', 'null'],
  ['event', 'string', 'other'], ['event', 'number', 'Object.prototype'], ['event', 'map', 'other'],
]
for (const [where, value, prototype] of neighbours) {
  test(`#229: a change writing __proto__: ${value} into the ${where} map applies, but the key does not read back as data`, () => {
    const { outcome, says } = attempt('apply', where, value)
    assert.equal(outcome.error, undefined, says)
    assert.equal(outcome.applied, true, says)
    assert.deepEqual(outcome.read, { own: false, prototype }, says)
    assert.deepEqual(outcome.afterwards, stillWorks, says)
  })
}

test('#229: a replica that receives that change from a member shows it, and later changes still apply, also once reopened', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'pardner-proto-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const { outcome, says } = attempt('replica', directory)
  // Automerge throws the same PanicError, after which that copy of the board refuses every change. SignedSync opens it again.
  assert.equal(outcome.uncaught, undefined, says)
  assert.deepEqual(outcome.refused, [], says)
  assert.deepEqual(outcome.first, { stored: true, shown: true, read: { own: false, prototype: 'null' } }, says)
  assert.equal(outcome.localChange, true, says)
  assert.deepEqual(outcome.next, { stored: true, shown: true, firstShown: true }, says)
  assert.deepEqual(outcome.afterwards, stillWorks, says)
  assert.equal(outcome.flushed, true, says)
  const { reopened } = outcome
  assert.deepEqual([reopened.error, reopened.first, reopened.next], [undefined, { stored: true, shown: true }, { stored: true, shown: true }], says)
  assert.deepEqual(reopened.read, { own: false, prototype: 'null' }, says)
})
