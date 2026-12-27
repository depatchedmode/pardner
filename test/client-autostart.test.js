import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import fs, { chmod, mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { runCommand } from '../lib/cli.js'
import { runClientCommand } from '../lib/client-cli.js'
import { installForFirstStart, loginItem } from '../lib/client-autostart.js'

// Only the supervisor is fake. Run the actual command from the plist against a disposable client.
async function fixture(t) {
  const home = await mkdtemp(join(tmpdir(), 'pardner-login-'))
  const data = join(home, 'data & <test>'), output = join(home, 'launch.txt')
  const calls = []
  let child
  const argsOf = async path => {
    const xml = await readFile(path, 'utf8')
    return [...xml.match(/<array>([^]*?)<\/array>/)[1].matchAll(/<string>(.*?)<\/string>/g)]
      .map(([, arg]) => arg.replaceAll('&lt;', '<').replaceAll('&gt;', '>').replaceAll('&amp;', '&'))
  }
  const system = {
    platform: 'darwin', home, uid: 8123,
    ...(process.platform === 'darwin' ? {} : { readProgram: argsOf }), // Exercise plutil on Mac.
    async control(command, target, path) {
      calls.push(command)
      if (command === 'bootstrap') {
        assert.equal(target, 'gui/8123')
        assert.equal(path, item.path)
        assert.ok(!child)
        assert.equal((await stat(item.log)).mode & 0o777, 0o600)
        if (system.fail) throw new Error('bootstrap denied')
        const [node, ...args] = await argsOf(path)
        assert.deepEqual(args.slice(1, 5), ['client', 'serve', '--data', data])
        child = spawn(node, args, { cwd: home, env: { ...process.env, HOME: home }, stdio: 'ignore' })
        await once(child, 'spawn')
        return
      }
      assert.equal(target, 'gui/8123/' + item.label)
      if (command === 'print') {
        if (!child) throw Object.assign(new Error('not loaded'), { code: 113 })
        return { stdout: 'state = running\n\tpid = ' + child.pid + '\n' }
      }
      assert.equal(command, 'bootout')
      const exit = once(child, 'exit')
      child.kill('SIGTERM')
      await exit
      child = null
    },
  }
  const item = await loginItem(data, true, system)
  const run = (command, action, options = {}) => runCommand([
    ...command === 'up' ? ['up'] : ['client', command], ...action ? [action] : [], '--data', data,
    ...Object.entries(options).flatMap(([key, value]) => ['--' + key, value]),
  ], process.env, system)
  const manage = action => run('autostart', action)
  const up = options => run('up', null, { 'output-file': output, ...options })
  const connection = async () => JSON.parse(await readFile(join(data, 'client-connection.json'), 'utf8'))
  t.after(async () => {
    if (child?.exitCode === null && !child.signalCode) {
      const exit = once(child, 'exit')
      child.kill('SIGKILL')
      await exit
    }
    await runClientCommand('stop', { data }, null, { platform: 'linux' })
    await rm(home, { recursive: true, force: true })
  })
  return { home, data, calls, item, system, run, manage, up, connection }
}

test('autostart validates the action and flags, and directs unsupported systems to systemd', async t => {
  const { system, data } = await fixture(t)
  for (const args of [[], ['bad'], ['on', 'off'], ['status', '--name', 'Amy']]) {
    await assert.rejects(runCommand(['client', 'autostart', ...args, '--data', data], process.env, system), { code: 'INVALID_ARGUMENT' })
  }
  await assert.rejects(runClientCommand('autostart', { data: tmpdir() }, 'on', { platform: 'linux' }),
    { code: 'UNSUPPORTED_PLATFORM', message: /systemd.*PARDNER-HUB-SERVICE/ })
})

test('login item keeps the same client settings, pauses on stop, resumes on up and hands back on off', { timeout: 60000 }, async t => {
  const { home, data, calls, item, system, run, manage, up, connection } = await fixture(t)
  const standard = await loginItem(join(home, '.pardner', 'client'), true, system)
  assert.equal(standard.label, 'app.pardner.client')
  assert.notEqual(item.label, standard.label)
  assert.notEqual(item.label, (await loginItem(join(home, 'other'), true, system)).label)
  await up({ 'http-port': '0', 'public-url': 'https://hub.example.test', worktree: home,
    'device-name': 'Studio', name: 'Build', harness: 'cursor', model: 'model-a', 'managed-by': 'T3' })
  const first = await connection()
  assert.deepEqual(calls, [])
  await item.prepareLog()
  await chmod(item.log, 0o644)
  await manage('on')
  const current = await connection()
  assert.equal(current.url, first.url)
  assert.equal(current.settings.worktree, home)
  assert.notEqual(current.pid, first.pid)
  const xml = await readFile(item.path, 'utf8')
  assert.match(xml, /data &amp; &lt;test&gt;/)
  assert.match(xml, /<key>KeepAlive<\/key><true\/>/)
  assert.match(xml, /<key>RunAtLoad<\/key><true\/>/)
  assert.match(xml, /<key>Umask<\/key><integer>63<\/integer>/)
  assert.ok(!xml.includes(current.token))
  assert.doesNotMatch(xml, /SuccessfulExit|machine-key|model-a|hub.example/)
  assert.equal((await stat(item.path)).mode & 0o777, 0o600)
  const status = await manage('status')
  assert.deepEqual(status, { installed: true, loaded: true, running: true, clientRunning: true, pid: current.pid,
    label: item.label, node: process.execPath, checkout: process.cwd(), log: item.log })
  await manage('on')
  await up()
  assert.equal((await connection()).pid, current.pid)
  assert.equal(calls.filter(c => c === 'bootstrap').length, 1)
  assert.match((await run('stop')).message, /again at login/)
  const stopped = await manage('status')
  assert.ok(stopped.installed && !stopped.loaded && !stopped.running && !stopped.clientRunning)
  await up()
  const resumed = await connection()
  assert.equal((await manage('status')).pid, resumed.pid)
  assert.equal(calls.filter(c => c === 'bootstrap').length, 2)
  await manage('off')
  const ordinary = await connection()
  assert.notEqual(ordinary.pid, resumed.pid)
  assert.equal(ordinary.url, first.url)
  assert.equal(ordinary.settings.worktree, home)
  const off = await manage('status')
  assert.ok(!off.installed && !off.loaded && !off.running && off.clientRunning)
  await manage('off')
  assert.equal((await connection()).pid, ordinary.pid)
  await run('stop')
  const db = new DatabaseSync(join(data, 'client.sqlite'), { readOnly: true })
  try {
    const state = JSON.parse(db.prepare('SELECT value FROM registry WHERE id=1').get().value)
    assert.equal(state.device.name, 'Studio')
    assert.deepEqual(state.setupAgent, { name: 'Build', harnessId: 'cursor', model: 'model-a', managedBy: 'T3' })
    assert.equal(state.publicUrl, 'https://hub.example.test')
  } finally { db.close() }
})

test('up waits for the replacement client’s settings when the old port answers before publication', { timeout: 60000 }, async t => {
  const { data, run, up, connection } = await fixture(t)
  await up({ 'http-port': '0', 'public-url': 'https://first.example.test' })
  const first = await connection()
  await run('stop')

  // Let the first probe of the replacement see the previous file, as it can just before the atomic rename.
  const read = fs.readFile
  let stale = true
  t.mock.method(fs, 'readFile', async (path, options) => {
    const bytes = await read(path, options)
    if (stale && path === join(data, 'client-connection.json') && JSON.parse(bytes).pid !== first.pid) {
      stale = false
      return JSON.stringify(first)
    }
    return bytes
  })
  syncBuiltinESMExports()
  try {
    const opened = await up({ 'public-url': 'https://replacement.example.test' })
    assert.equal(opened.warnings, undefined, 'up must compare its flags with the replacement settings')
    assert.equal(stale, false)
  } finally {
    t.mock.restoreAll()
    syncBuiltinESMExports()
  }
  const replacement = await connection()
  assert.equal(replacement.url, first.url)
  assert.equal(replacement.settings['public-url'], 'https://replacement.example.test')
  assert.notEqual(replacement.pid, first.pid)
})

test('up warns about a different checkout, on replaces it, and off after stop stays stopped', { timeout: 60000 }, async t => {
  const { home, item, system, run, manage, up } = await fixture(t)
  const previous = join(home, 'older & checkout')
  await symlink(process.cwd(), previous, 'dir')
  system.cli = join(previous, 'bin', 'pardner.js')
  await manage('on')
  delete system.cli
  const result = await up()
  assert.ok(result.warnings[0].message.includes(previous))
  assert.equal((await manage('status')).checkout, previous)
  await manage('on')
  assert.equal((await manage('status')).checkout, process.cwd())
  await run('stop')
  assert.equal((await manage('off')).clientRunning, false)
  await assert.rejects(readFile(item.path), { code: 'ENOENT' })
})

test('failed bootstrap restores the detached service and removes the failed login item', { timeout: 60000 }, async t => {
  const { system, up, manage, connection } = await fixture(t)
  await up()
  const first = await connection()
  system.fail = true
  await assert.rejects(manage('on'), /bootstrap denied/)
  const status = await manage('status')
  assert.ok(!status.installed && !status.loaded && status.clientRunning)
  assert.equal((await connection()).url, first.url)
})

test('autostart refuses a foreign data directory before installing anything', async t => {
  const { data, manage, calls, item } = await fixture(t)
  await mkdir(data)
  await writeFile(join(data, 'user.txt'), 'keep me')
  await assert.rejects(manage('on'), { code: 'INCOMPATIBLE_SCHEMA' })
  await assert.rejects(readFile(item.path), { code: 'ENOENT' })
  assert.deepEqual(calls, ['print'])
})

test('setup leaves first up free to save flags and subsequent up warns about differences', { timeout: 60000 }, async t => {
  const { home, data, system, calls, manage, up, run, connection } = await fixture(t)
  assert.equal(await installForFirstStart(data, system), true)
  assert.ok(!calls.includes('bootstrap'))
  await assert.rejects(stat(data), { code: 'ENOENT' })
  const before = await manage('status')
  assert.ok(before.installed && !before.loaded && !before.running)
  const options = { name: 'Alpha', harness: 'cursor', model: 'a', 'managed-by': 'T3', worktree: home,
    'device-name': 'Mac', 'public-url': 'https://hub.example.test/', 'http-port': '0' }
  const first = await up(options)
  assert.equal(first.warnings, undefined)
  assert.equal((await manage('status')).pid, (await connection()).pid)
  assert.equal(await installForFirstStart(data, system), false)
  assert.equal((await up(options)).warnings, undefined)
  const changed = await up({ name: 'Beta', harness: 'openai-codex', 'http-port': '12' })
  assert.equal(changed.warnings.length, 3)
  for (const name of ['name', 'harness', 'http-port']) assert.ok(changed.warnings.some(w => w.message.includes('--' + name)))
  assert.equal((await run('status')).setupAgent.name, 'Alpha')
  await run('stop')
  const restarted = await up({ 'public-url': 'https://new.example.test', name: 'Alpha' })
  assert.equal(restarted.warnings, undefined)
  assert.equal((await connection()).settings['public-url'], 'https://new.example.test')
  assert.equal((await connection()).settings.worktree, home)
  assert.equal(calls.filter(c => c === 'bootstrap').length, 2)
})

test('a slow login item gets 60 seconds and stays loaded, but an exit or changed PID fails early', async t => {
  const { system, manage, up, item } = await fixture(t)
  let now = 0, loaded = false, mode = 'slow'
  system.now = () => now
  system.pause = async ms => { now += ms }
  system.control = async command => {
    if (command === 'bootstrap') { loaded = true; return }
    if (command === 'bootout') { loaded = false; return }
    assert.equal(command, 'print')
    if (!loaded) throw Object.assign(new Error('not loaded'), { code: 113 })
    if (mode === 'exit' && now > 1000) return { stdout: 'last exit code = 0\n' }
    return { stdout: 'pid = ' + (mode === 'restart' && now > 1000 ? 444 : 333) }
  }
  await assert.rejects(manage('on'), { code: 'CLIENT_STARTING', message: /still starting.*pardner up again/ })
  assert.equal(now, 60000)
  assert.ok(loaded)
  await stat(item.path)
  for (mode of ['exit', 'restart']) {
    now = 0
    await assert.rejects(up(), { code: 'CLIENT_START_FAILED', message: /exited or restarted/ })
    assert.ok(now < 15000)
  }
})

test('a sandbox that blocks the client leaves a running login item alone', { timeout: 60000 }, async t => {
  const { calls, item, run, manage, up, connection } = await fixture(t)
  await up({ 'http-port': '0' })
  await manage('on')
  const running = await connection(), definition = await readFile(item.path, 'utf8')
  calls.length = 0
  const connect = globalThis.fetch
  globalThis.fetch = async () => { throw new TypeError('fetch failed', { cause: Object.assign(new Error('connect EPERM'), { code: 'EPERM', syscall: 'connect' }) }) }
  try {
    for (const attempt of [() => manage('on'), () => manage('off'), () => manage('status'), () => run('stop'), () => up()]) {
      await assert.rejects(attempt, { code: 'LOCAL_SERVICE_BLOCKED' })
    }
  } finally { globalThis.fetch = connect }
  assert.deepEqual([...new Set(calls)], ['print'])
  assert.equal(await readFile(item.path, 'utf8'), definition)
  assert.deepEqual(await connection(), running)
  assert.equal((await manage('status')).clientRunning, true)
})

test('up opens an existing ordinary client without silently switching owners', { timeout: 60000 }, async t => {
  const { home, data, system, up, calls, connection } = await fixture(t)
  await installForFirstStart(data, system)
  await runClientCommand('up', { data, 'output-file': join(home, 'ordinary.txt') }, null, { platform: 'linux' })
  const before = await connection()
  const opened = await up()
  assert.equal(opened.launchIssued, true)
  assert.match(opened.warnings[0].message, /outside the login item.*autostart on/)
  assert.equal((await connection()).pid, before.pid)
  assert.ok(!calls.includes('bootstrap') && !calls.includes('bootout'))
})
