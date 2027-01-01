import { fork, execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { once } from 'node:events'
import { fileURLToPath } from 'node:url'
import { agentGrant } from './client-front.js'

const execute = promisify(execFile)
export const CLI_PATH = fileURLToPath(new URL('../bin/pardner.js', import.meta.url))

export function cliEnvironment(extra = {}) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('PARDNER_')))
  return { ...env, ...extra }
}

/**
 * Runs one command as its own process. A client command gets `directory` as its data directory; a board command gets
 * the credential of `options.actor` at the service started there, unless it names its own.
 */
export async function cli(directory, args, options = {}) {
  const connection = ['up', 'client'].includes(args[0]) ? ['--data', directory]
    : args.includes('--token-file') ? [] : await agentGrant(directory, options.actor ?? 'alice')
  let output
  try {
    output = await execute(process.execPath, [CLI_PATH, '--json', ...connection, ...args], {
      env: cliEnvironment(options.env), cwd: options.cwd, timeout: options.timeout ?? 10000, maxBuffer: 8 * 1024 * 1024,
    })
    output.code = 0
  } catch (error) {
    if (!error.stdout) throw error
    output = error
  }
  const lines = output.stdout.trim().split('\n')
  if (lines.length !== 1) throw new Error(`Expected exactly one JSON result, got: ${output.stdout}`)
  return { ...output, result: JSON.parse(lines[0]) }
}

/** One project service for board commands (support/cli-service-process.js), with `actors` on its board, each `[id, kind]`. */
export async function startCliService(directory, { actors = [['alice', 'human']], reusePort = false } = {}) {
  const child = fork(new URL('./cli-service-process.js', import.meta.url), [JSON.stringify({ directory, reusePort,
    actors: actors.map(([id, kind]) => ({ id, handle: id, kind })) })], { env: cliEnvironment(), stdio: ['ignore', 'pipe', 'pipe', 'ipc'] })
  let stderr = ''
  child.stderr.on('data', chunk => { stderr += chunk })
  const ready = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => { child.kill('SIGKILL'); reject(new Error(`Service startup timed out: ${stderr}`)) }, 15000)
    child.once('error', error => { clearTimeout(timer); reject(error) })
    child.once('exit', code => { clearTimeout(timer); reject(new Error(`Service exited ${code}: ${stderr}`)) })
    child.once('message', message => { clearTimeout(timer); resolve(message) })
  })
  return { ...ready, child, async stop(signal = 'SIGTERM') {
    if (child.exitCode !== null || child.signalCode !== null) return
    const exited = once(child, 'exit')
    const timer = setTimeout(() => child.kill('SIGKILL'), 5000)
    child.kill(signal)
    const [code, actualSignal] = await exited
    clearTimeout(timer)
    if (signal === 'SIGTERM' && (code !== 0 || actualSignal)) throw new Error(`Service did not close cleanly: ${stderr}`)
  } }
}
