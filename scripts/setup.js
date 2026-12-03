#!/usr/bin/env node
import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync, realpathSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('..', import.meta.url))

// Install both packages, build the UI, then symlink this checkout's bin into the active Node prefix.
// npm link forces that symlink. npm install -g . follows install-links and can copy a snapshot that a later npm ci does not refresh.
export const setupCommands = [
  ['ci'],
  ['ci', '--prefix', 'ui-prototype'],
  ['run', 'ui:build'],
  ['link'],
]

export function requiredNodeVersion(directory = root) {
  return readFileSync(join(directory, '.node-version'), 'utf8').trim()
}

export function nodeVersionError(actual, required) {
  return `Pardner requires Node ${required}. This command is running Node ${actual}.\nInstall and use that version, then run npm run setup again:\nnvm install ${required} && nvm use ${required}\n`
}

export function setupComplete(required) {
  return `Setup is complete. pardner is on your PATH for Node ${required}.\nOpen the board with:\npardner up\nRemove that command with this same Node:\nnpm uninstall -g pardner\n`
}

// npm's shim is `#!/usr/bin/env node`, so spawning `npm` can select a different Node than the one checked here.
// Run this Node's npm directly so the install and the link use its prefix.
export function launchNpm(args) {
  const sibling = join(dirname(process.execPath), 'npm')
  if (existsSync(sibling)) return { command: process.execPath, args: [realpathSync(sibling), ...args] }
  if (process.env.npm_execpath) return { command: process.execPath, args: [process.env.npm_execpath, ...args] }
  return { command: 'npm', args }
}

export function runSetup({
  directory = root,
  nodeVersion = process.versions.node,
  run = runNpm,
  stdout = process.stdout,
  stderr = process.stderr,
} = {}) {
  const required = requiredNodeVersion(directory)
  if (nodeVersion !== required) {
    stderr.write(nodeVersionError(nodeVersion, required))
    return 1
  }
  for (const args of setupCommands) {
    const status = run(args, directory)
    if (status !== 0) return status || 1
  }
  stdout.write(setupComplete(required))
  return 0
}

function runNpm(args, directory) {
  const launch = launchNpm(args)
  const result = spawnSync(launch.command, launch.args, { cwd: directory, stdio: 'inherit' })
  if (result.error) {
    process.stderr.write(`${result.error.message}\n`)
    return 1
  }
  return result.status ?? 1
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = runSetup()
}
