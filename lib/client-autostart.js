import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdir, readFile, readdir, rm } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { atomicWrite } from './atomic-file.js'
import { ensurePrivateFile } from './private-state.js'
import { requireValue } from './schema-primitives.js'

const execute = promisify(execFile)
const cliPath = fileURLToPath(new URL('../bin/pardner.js', import.meta.url))
const launchctl = (...args) => execute('/bin/launchctl', args)

async function programArguments(path) {
  const { stdout } = await execute('/usr/bin/plutil', ['-extract', 'ProgramArguments', 'json', '-o', '-', path])
  return JSON.parse(stdout)
}

function xml(value) {
  requireValue(!/[\x00-\x08\x0b\x0c\x0e-\x1f\ufffe\uffff]/u.test(value), 'Path contains a character not supported in a launchd plist')
  return value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('\r', '&#13;')
}

function plist({ label, node, cli, directory, home, log }) {
  const args = [node, cli, 'client', 'serve', '--data', directory]
  const path = [dirname(node), '/opt/homebrew/bin', '/usr/local/bin', '/usr/bin', '/bin', '/usr/sbin', '/sbin'].join(':')
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>${label}</string>
  <key>ProgramArguments</key>
  <array>
    ${args.map(arg => `<string>${xml(arg)}</string>`).join('\n    ')}
  </array>
  <key>EnvironmentVariables</key>
  <dict><key>PATH</key><string>${xml(path)}</string></dict>
  <key>WorkingDirectory</key><string>${xml(home)}</string>
  <key>Umask</key><integer>63</integer>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>ThrottleInterval</key><integer>10</integer>
  <key>ExitTimeOut</key><integer>30</integer>
  <key>StandardOutPath</key><string>${xml(log)}</string>
  <key>StandardErrorPath</key><string>${xml(log)}</string>
</dict>
</plist>
`
}

// Read only our own file on ordinary up/stop. A separate directory must never operate on the default job.
export async function loginItem(directory, explicit, {
  platform = process.platform, home = homedir(), uid = process.getuid?.(), node = process.execPath, cli = cliPath,
  control = launchctl, readProgram = programArguments, now = Date.now, pause = delay,
} = {}) {
  if (platform !== 'darwin') {
    requireValue(!explicit, 'Client autostart requires macOS. On Linux see the systemd section of docs/PARDNER-HUB-SERVICE.md.', 'UNSUPPORTED_PLATFORM')
    return null
  }
  const suffix = directory === join(home, '.pardner', 'client') ? '' : '.' + createHash('sha256').update(directory).digest('hex').slice(0, 24)
  const label = 'app.pardner.client' + suffix
  const domain = `gui/${uid}`, service = `${domain}/${label}`
  const path = join(home, 'Library', 'LaunchAgents', label + '.plist')
  const log = join(home, 'Library', 'Logs', label + '.log')
  const original = await readFile(path).catch(error => { if (error.code === 'ENOENT') return null; throw error })
  if (!original && !explicit) return null

  async function job() {
    try {
      const { stdout } = await control('print', service)
      const pid = stdout.match(/^\s*pid = (\d+)\s*$/m)?.[1]
      const exited = /^\s*last (?:exit code|terminating signal) = (?!\(never exited\))/m.test(stdout)
      return { loaded: true, pid: pid ? Number(pid) : null, exited: !pid && exited }
    } catch (error) {
      if (error.code === 113 || /Could not find service/i.test(error.stderr)) return { loaded: false, pid: null }
      throw error
    }
  }

  async function prepareLog() {
    await mkdir(dirname(log), { recursive: true })
    ensurePrivateFile(log)
  }

  return {
    label, path, log, node, cli, original, job, prepareLog, now, pause,
    definition: () => plist({ label, node, cli, directory, home, log }),
    install: bytes => atomicWrite(path, bytes),
    remove: () => rm(path, { force: true }),
    async program() {
      const [node, cli] = original ? await readProgram(path) : []
      return { node: node ?? null, checkout: cli ? dirname(dirname(cli)) : null }
    },
    async unload() {
      await control('bootout', service)
      // bootout can return while the process is still exiting. Do not race the old job with a new one.
      const deadline = Date.now() + 30000
      while ((await job()).loaded) {
        requireValue(Date.now() < deadline, `Timed out unloading ${service}`, 'CLIENT_STOP_TIMEOUT')
        await delay(100)
      }
    },
    load: () => control('bootstrap', domain, path),
  }
}

// Setup must leave a fresh registry for the first up, where the person can name the setup agent.
export async function installForFirstStart(directory = join(homedir(), '.pardner', 'client'), system) {
  const entries = await readdir(directory).catch(error => { if (error.code === 'ENOENT') return []; throw error })
  if (entries.length) return false
  const item = await loginItem(directory, true, system)
  if ((await item.job()).loaded) return false
  await item.prepareLog()
  await item.install(item.definition())
  return true
}
