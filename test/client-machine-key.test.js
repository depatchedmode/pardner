import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { chmod, copyFile, mkdir, mkdtemp, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { REGISTRY_VERSION } from '../lib/client-registry.js'
import { startClient } from '../lib/client-service.js'
import { MACHINE_KEY_FILE } from '../lib/machine-key.js'
import { SCHEMA_VERSION } from '../shared/domain-vocab.js'
import { isMachineId } from '../shared/identity.js'
import { acquireStorageLease } from '../lib/storage-lease.js'
import { operatorClient, snapshot } from '../support/client-directory.js'

test('a client directory reports its machine ID, never its key, and keeps the same key across restarts', { timeout: 60000 }, async () => {
  const directory = await mkdtemp(join(tmpdir(), 'pardner-machine-key-'))
  let local
  try {
    local = await operatorClient(directory)
    const session = await local.call('/session')
    assert.ok(isMachineId(session.device.machineId))
    assert.equal(session.device.machineId, local.service.registry.machineKey.machineId)
    assert.doesNotMatch(JSON.stringify(session), /PRIVATE KEY|publicKey/)
    assert.equal((await stat(join(directory, MACHINE_KEY_FILE))).mode & 0o777, 0o600)
    const bytes = await readFile(join(directory, MACHINE_KEY_FILE))
    await local.service.stop()
    local = await operatorClient(directory)
    assert.equal((await local.call('/session')).device.machineId, session.device.machineId)
    assert.deepEqual(await readFile(join(directory, MACHINE_KEY_FILE)), bytes)
  } finally {
    await local?.service.stop()
    await rm(directory, { recursive: true, force: true })
  }
})

test('a missing, exposed or foreign machine key stops startup and is never replaced', { timeout: 60000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'pardner-key-'))
  const directory = join(root, 'client'), elsewhere = join(root, 'elsewhere'), path = join(directory, MACHINE_KEY_FILE)
  try {
    for (const target of [directory, elsewhere]) await (await operatorClient(target)).service.stop()
    const original = await readFile(path)

    await chmod(path, 0o644)
    await assert.rejects(startClient({ directory, port: 0 }), { code: 'MACHINE_KEY_UNAVAILABLE', message: /0600/ })
    assert.deepEqual(await readFile(path), original)
    await chmod(path, 0o600)

    await rename(path, join(root, 'kept.pem'))
    await copyFile(join(elsewhere, MACHINE_KEY_FILE), path)
    await chmod(path, 0o600)
    await assert.rejects(startClient({ directory, port: 0 }), { code: 'MACHINE_KEY_MISMATCH' })
    await rm(path)

    await assert.rejects(startClient({ directory, port: 0 }), { code: 'INCOMPATIBLE_SCHEMA', message: /no machine key.*fresh data directory/s })
    assert.equal((await readdir(directory)).includes(MACHINE_KEY_FILE), false, 'no replacement key is created')

    await rename(join(root, 'kept.pem'), path)
    const restored = await operatorClient(directory)
    assert.ok(isMachineId((await restored.call('/session')).device.machineId))
    await restored.service.stop()
    assert.deepEqual(await readFile(path), original)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('client directories from earlier versions, including the version before DIDs, are refused and left byte-identical', { timeout: 60000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'pardner-prior-client-'))
  try {
    // A version 1 client directory with a schema 5 project, as the previous release left it.
    const prior = async (name, unclean = false) => {
      const directory = join(root, name)
      ;(await acquireStorageLease(directory)).close()
      const registry = JSON.stringify({ version: 1, clientId: randomUUID(), identity: null, device: { id: randomUUID(), name: 'old laptop' }, projects: { old: { key: 'old', id: randomUUID() } } })
      const script = `import { DatabaseSync } from 'node:sqlite'
        const database = new DatabaseSync(${JSON.stringify(join(directory, 'client.sqlite'))})
        database.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL; CREATE TABLE registry (id INTEGER PRIMARY KEY CHECK(id=1), value TEXT NOT NULL)')
        database.prepare('INSERT INTO registry VALUES (1, ?)').run(${JSON.stringify(registry)})
        ${unclean ? "process.kill(process.pid, 'SIGKILL')" : 'database.close()'}`
      spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', '--input-type=module', '-e', script], { stdio: 'ignore' })
      await mkdir(join(directory, 'projects', 'old', 'repo'), { recursive: true })
      await writeFile(join(directory, 'projects', 'old', 'workspace.json'), JSON.stringify({ schemaVersion: 5, role: 'hub', workspaceId: randomUUID() }))
      await writeFile(join(directory, 'projects', 'old', 'repo', 'chunk'), 'prior document bytes')
      return directory
    }
    // A version 2 client directory, with its machine key, from before person IDs were derived from machine keys,
    // version 3 from before signed changes, and version 4 from before DIDs.
    const keyedPrior = async (name, unclean = false, version = 2) => {
      const directory = await prior(name, unclean)
      const donor = join(root, `${name}-donor`)
      await (await operatorClient(donor)).service.stop()
      await copyFile(join(donor, MACHINE_KEY_FILE), join(directory, MACHINE_KEY_FILE))
      await chmod(join(directory, MACHINE_KEY_FILE), 0o600)
      const script = `import { DatabaseSync } from 'node:sqlite'
        const database = new DatabaseSync(${JSON.stringify(join(directory, 'client.sqlite'))})
        database.prepare('UPDATE registry SET value = json_set(value, ?, ${version}, ?, ?, ?, ?) WHERE id = 1')
          .run('$.version', '$.machine.machineId', 'machine-eh7ddx5bksrgcytl7bkai36se4', '$.identity.id', 'person-eh7ddx5bksrgcytl7bkai36se4')
        ${unclean ? "process.kill(process.pid, 'SIGKILL')" : 'database.close()'}`
      spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', '--input-type=module', '-e', script], { stdio: 'ignore' })
      return directory
    }
    const beforeDids = [await keyedPrior('version-four', false, 4), await keyedPrior('version-four-unclean', true, 4)]
    for (const directory of beforeDids) {
      await writeFile(join(directory, 'projects', 'old', 'workspace.json'), JSON.stringify({ schemaVersion: 11, role: 'hub', workspaceId: 'a'.repeat(64) }))
    }
    const lock = 'runtime-lock.sqlite'
    await writeFile(join(beforeDids[0], 'client.log'), 'prior log')
    await rm(join(beforeDids[1], lock))
    for (const directory of beforeDids) {
      const before = await snapshot(directory)
      const launch = spawnSync(process.execPath, ['bin/pardner.js', 'up', '--data', directory, '--output-file', join(directory, 'launch-url')], { encoding: 'utf8', env: { ...process.env, HOME: directory } })
      assert.equal(launch.status, 1, launch.stderr)
      assert.equal(JSON.parse(launch.stdout).error.code, 'INCOMPATIBLE_SCHEMA')
      const after = await snapshot(directory)
      if (!Object.hasOwn(before, lock)) {
        assert.equal((await stat(join(directory, lock))).size, 0)
        delete after[lock]
      }
      assert.deepEqual(after, before)
    }
    await rm(join(beforeDids[1], lock))
    // Version 5 from before task outcomes, and version 6 from before boards kept their own signatures.
    const recent = []
    for (const version of [5, 6]) {
      const directory = join(root, `version-${version}`)
      await (await operatorClient(directory)).service.stop()
      const database = new DatabaseSync(join(directory, 'client.sqlite'))
      database.prepare('UPDATE registry SET value = json_set(value, ?, ?) WHERE id = 1').run('$.version', version)
      database.close()
      recent.push(directory)
    }
    const directories = [await prior('clean'), await prior('unclean', true), await keyedPrior('version-two'), await keyedPrior('version-two-unclean', true),
      await keyedPrior('version-three', false, 3), await keyedPrior('version-three-unclean', true, 3)]
    assert.ok((await readdir(directories[1])).includes('client.sqlite-wal'), 'the unclean registry keeps its write-ahead log')
    assert.ok((await readdir(directories[3])).includes('client.sqlite-wal'), 'the unclean version 2 registry keeps its write-ahead log')
    assert.ok((await readdir(directories[5])).includes('client.sqlite-wal'), 'the unclean version 3 registry keeps its write-ahead log')
    assert.ok((await readdir(beforeDids[1])).includes('client.sqlite-wal'), 'the no-lock version 4 registry still has its write-ahead log')
    for (const directory of [...directories, ...beforeDids, ...recent]) {
      const before = await snapshot(directory)
      await assert.rejects(startClient({ directory, port: 0 }), { code: 'INCOMPATIBLE_SCHEMA', message: /left unchanged.*fresh data directory/s })
      const after = await snapshot(directory)
      if (!Object.hasOwn(before, lock)) {
        assert.equal((await stat(join(directory, lock))).size, 0)
        delete after[lock]
      }
      assert.deepEqual(after, before)
    }
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('the registry version is raised with the board schema, so a directory whose boards no longer open is refused as a whole', () => {
  assert.deepEqual({ REGISTRY_VERSION, SCHEMA_VERSION }, { REGISTRY_VERSION: 7, SCHEMA_VERSION: 15 })
})
