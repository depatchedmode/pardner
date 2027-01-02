import { it } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'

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
    assert.match(stdout, /Each takes --token-file FILE/)
    // Pardner wakes no agents itself; their own harness runs them.
    assert.doesNotMatch(stdout, /pardner bridge/)
    // Deleting a comment keeps its text in Activity, so help warns before a secret is assumed gone.
    assert.match(stdout, /pardner comment-delete [^\n]*\n {4}[^\n]*text stays in Activity and history on every replica[^\n]*\n {4}[^\n]*rotate any secret/)
    assert.doesNotMatch(stdout, /\bmc\b|MC_|Mission Control/)
  } finally {
    await rm(prefix, { recursive: true, force: true })
  }
})
