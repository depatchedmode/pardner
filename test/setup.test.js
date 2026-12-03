import { it } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { launchNpm, requiredNodeVersion, runSetup, setupCommands } from '../scripts/setup.js'

const root = fileURLToPath(new URL('..', import.meta.url))

function capture() {
  const chunks = []
  return { chunks, stream: { write(chunk) { chunks.push(String(chunk)) } }, text() { return chunks.join('') } }
}

it('reads the exact Node pin shared with package.json', () => {
  const directory = mkdtempSync(join(tmpdir(), 'pardner-setup-'))
  try {
    writeFileSync(join(directory, '.node-version'), '24.11.1\n')
    assert.equal(requiredNodeVersion(directory), '24.11.1')
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
  const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
  assert.equal(requiredNodeVersion(root), '24.11.1')
  assert.equal(pkg.engines.node, requiredNodeVersion(root))
  assert.equal(pkg.bin.pardner, './bin/pardner.js')
  assert.equal(pkg.scripts.setup, 'node scripts/setup.js')
})

it('stops before install when Node does not match and prints the nvm command', () => {
  const stderr = capture()
  const calls = []
  const status = runSetup({
    directory: root,
    nodeVersion: '22.23.5',
    run(args) { calls.push(args); return 0 },
    stdout: { write() { throw new Error('setup continued') } },
    stderr: stderr.stream,
  })
  assert.equal(status, 1)
  assert.deepEqual(calls, [])
  assert.match(stderr.text(), /Pardner requires Node 24\.11\.1/)
  assert.match(stderr.text(), /This command is running Node 22\.23\.5/)
  assert.match(stderr.text(), /nvm install 24\.11\.1 && nvm use 24\.11\.1/)
})

it('installs both packages, builds the UI, and links pardner', () => {
  const stdout = capture()
  const calls = []
  const status = runSetup({
    directory: root,
    nodeVersion: '24.11.1',
    run(args, directory) { calls.push({ args, directory }); return 0 },
    stdout: stdout.stream,
    stderr: { write() { throw new Error('unexpected stderr') } },
  })
  assert.equal(status, 0)
  assert.deepEqual(setupCommands, [
    ['ci'],
    ['ci', '--prefix', 'ui-prototype'],
    ['run', 'ui:build'],
    ['link'],
  ])
  assert.deepEqual(calls, setupCommands.map(args => ({ args, directory: root })))
  const text = stdout.text()
  assert.match(text, /pardner is on your PATH for Node 24\.11\.1/)
  assert.match(text, /pardner up/)
  assert.match(text, /npm uninstall -g pardner/)
})

it('stops at the first failing step', () => {
  const calls = []
  const status = runSetup({
    directory: root,
    nodeVersion: '24.11.1',
    run(args) {
      calls.push(args)
      return args[0] === 'ci' && args.length === 1 ? 0 : 7
    },
    stdout: { write() { throw new Error('setup reported success') } },
    stderr: { write() {} },
  })
  assert.equal(status, 7)
  assert.deepEqual(calls, [['ci'], ['ci', '--prefix', 'ui-prototype']])
})

it('invokes the npm that belongs to the Node being checked', () => {
  const launch = launchNpm(['link'])
  const sibling = join(dirname(process.execPath), 'npm')
  if (existsSync(sibling)) {
    assert.equal(launch.command, process.execPath)
    assert.match(launch.args[0], /npm-cli\.js$/)
    assert.deepEqual(launch.args.slice(1), ['link'])
  } else {
    assert.equal(launch.command, 'npm')
    assert.deepEqual(launch.args, ['link'])
  }
})

it('tells a checkout to run setup and removes the PATH substitution', () => {
  const readme = readFileSync(join(root, 'README.md'), 'utf8')
  const rehearsal = readFileSync(join(root, 'docs/PARDNER-CLIENT-REHEARSAL.md'), 'utf8')
  assert.match(readme, /npm run setup/)
  assert.match(readme, /npm uninstall -g pardner/)
  assert.doesNotMatch(readme, /node bin\/pardner\.js/)
  assert.match(rehearsal, /npm run setup/)
  assert.doesNotMatch(rehearsal, /node bin\/pardner\.js/)
})
