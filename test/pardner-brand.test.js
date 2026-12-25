import { it } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import AutomergeSyncServer from '../automerge-sync-server.js'

const exec = promisify(execFile)
const root = fileURLToPath(new URL('..', import.meta.url))

it('installs the local package with the pardner executable and matching help', { timeout: 15000 }, async () => {
  const prefix = await mkdtemp(join(tmpdir(), 'pardner-install-'))
  try {
    await exec('npm', ['install', '--prefix', prefix, '--ignore-scripts', '--offline',
      '--no-audit', '--no-fund', '--package-lock=false', root])
    const { stdout } = await exec(join(prefix, 'node_modules', '.bin', 'pardner'), ['help'])
    assert.match(stdout, /Pardner/)
    assert.match(stdout, /pardner task create/)
    assert.match(stdout, /PARDNER_ACTOR/)
    // A client bridge's reconcile needs its agent credential like every other client bridge command.
    assert.match(stdout, /pardner bridge reconcile [^\n]*\[--token-file FILE\]/)
    // Deleting a comment keeps its text in Activity, so help warns before a secret is assumed gone.
    assert.match(stdout, /pardner comment-delete [^\n]*\n {4}[^\n]*text stays in Activity and history on every replica[^\n]*\n {4}[^\n]*rotate any secret/)
  } finally {
    await rm(prefix, { recursive: true, force: true })
  }
})

it('creates new Pardner storage in PARDNER_DATA_DIR', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'pardner-isolation-'))
  const pardnerDirectory = join(directory, '.pardner')
  const server = new AutomergeSyncServer({
    env: { PARDNER_DATA_DIR: pardnerDirectory }, apiToken: 'test-token',
    httpPort: 0, wsPort: 0, logger: {},
  })
  try {
    await server.start()
    assert.equal(server.store.directory, pardnerDirectory)
    const manifest = JSON.parse(await readFile(join(pardnerDirectory, 'workspace.json'), 'utf8'))
    assert.equal(manifest.url, server.store.docHandle.url)
  } finally {
    await server.stop()
    await rm(directory, { recursive: true, force: true })
  }
})
