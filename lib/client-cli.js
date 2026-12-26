import { CLIENT_SERVE_FLAGS } from './cli-options.js'
import { readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import { CLIENT_API, CLIENT_REGISTRY_HEADER, CLIENT_SCHEMA_HEADER, PRIOR_INSTALL, REGISTRY_VERSION } from './client-identity.js'
import { AUTOMERGE_PATHS } from './sync-protocol.js'
import { blockedConnection } from './sync-client.js'
import { SCHEMA_VERSION, requireValue } from './schema-primitives.js'

const START_TIMEOUT_MS = 15000
const fail = (code, message) => Object.assign(new Error(message), { code })

function hubListing({ hubs, refused, renewalError, contact, moveError }) {
  const lines = []
  if (contact) lines.push(`Pinned hub · ${contact.hub} · ${new URL(contact.hubUrl).origin}${contact.route?.manual ? ' · manual' : ''}`)
  if (moveError) lines.push(`Move #${moveError.number} pending · ${moveError.message}`)
  if (renewalError) lines.push(`Renewal failed · ${renewalError}`)
  if (!hubs.length) lines.push('No signed hub notes saved on this computer.')
  for (const { machineId, person, number, state, notes } of hubs) {
    lines.push(`${person?.name ?? 'Former member'} · ${machineId} · #${number} · ${state}`)
    if (state === 'conflict') {
      lines.push('  This machine signed different notes at the same number. Its route is suspended.')
      continue
    }
    const [note] = notes
    if (note.retired) {
      lines.push(`  Retired ${new Date(note.startsAt).toISOString()}${note.successor ? ' · suggested successor ' + note.successor : ''}`)
      continue
    }
    const services = Object.keys(note.services).filter(name => note.services[name]).join(', ')
    lines.push(`  ${note.address ?? 'Private contact'}${note.tailnetId ? ' · tailnet ' + note.tailnetId : ''} · ${services}`,
      `  ${new Date(note.startsAt).toISOString()} to ${new Date(note.expiresAt).toISOString()}`,
      `  Sync v${note.versions.sync} · download v${note.versions.download} · records v${note.versions.records}`)
  }
  for (const item of refused) lines.push(`Refused hub note · ${item.machineId ?? 'unknown machine'} · ${item.reason}`)
  if (hubs.length) lines.push('A hub can read the entire project. A signed offer does not establish current reachability.')
  return lines.join('\n') + '\n'
}

async function readConnection(directory) {
  try { return JSON.parse(await readFile(join(directory, 'client-connection.json'), 'utf8')) } catch (error) {
    if (error.code === 'ENOENT') return null
    throw error
  }
}

/**
 * Classifies the service named by client-connection.json without changing anything. A connection this process may not
 * open says nothing about that service, so it fails rather than let a caller start, stop or replace a client.
 */
async function probe(directory) {
  const connection = await readConnection(directory)
  if (!connection) return { state: 'absent' }
  let response
  try {
    response = await fetch(`${connection.url}${CLIENT_API}/session`, { method: 'HEAD', headers: { Authorization: `Bearer ${connection.token}` },
      signal: AbortSignal.timeout(2000) })
  } catch (error) {
    const blocked = blockedConnection(error, connection.url)
    if (blocked) throw blocked
    return { state: 'unreachable', connection }
  }
  // A stopping client answers 503. This client sends both version headers; any other answer is another process.
  if (response.status === 503) return { state: 'unreachable', connection }
  const registryVersion = response.headers.get(CLIENT_REGISTRY_HEADER)
  const schemaVersion = response.headers.get(CLIENT_SCHEMA_HEADER)
  if (!response.ok || registryVersion === null || schemaVersion === null) return { state: 'foreign', connection }
  return { state: 'running', connection, registryVersion, schemaVersion }
}

function compatibleConnection({ connection, registryVersion, schemaVersion }) {
  requireValue(registryVersion !== null && schemaVersion !== null, PRIOR_INSTALL, 'INCOMPATIBLE_SCHEMA')
  requireValue(registryVersion === String(REGISTRY_VERSION) && schemaVersion === String(SCHEMA_VERSION),
    `The running Pardner client uses registry version ${registryVersion} and board schema ${schemaVersion}. This CLI requires registry version ${REGISTRY_VERSION} and board schema ${SCHEMA_VERSION}. Use the CLI for that service, or stop it with pardner client stop.`,
    'INCOMPATIBLE_SCHEMA')
  return connection
}

const portInUse = (connection, directory) => fail('PORT_IN_USE', `${connection.url} is answering but is not this Pardner client (client-connection.json in ${directory}). Stop that process or start with --http-port. A new --data directory would be a different workspace.`)

function missingClientConnection(directory) {
  return fail('NO_CONNECTION', `No client-connection.json in ${directory}. Pass --data <dir> to the directory used by \`pardner up\`. Starting a client in this directory would create a separate workspace.`)
}

function stoppedClient(directory, connection) {
  return fail('CLIENT_NOT_RUNNING', `Could not reach the Pardner client at ${connection.url} (client-connection.json in ${directory}). Start it again with \`pardner up --data ${directory}\`; that reopens this client.`)
}

/** The child's own JSON failure line names the reason (STORAGE_IN_USE, PORT_IN_USE…); runtime warnings may follow it. */
async function startFailure(path, offset, exited) {
  const lines = (await readFile(path)).subarray(offset).toString('utf8').split('\n').map(line => line.trim()).filter(Boolean)
  for (const line of lines.toReversed()) {
    try {
      const { success, error } = JSON.parse(line)
      if (success === false && error?.code) return fail(error.code, error.message)
    } catch { /* not the result line */ }
  }
  return fail('CLIENT_START_FAILED', `Client service exited (${exited.signal ?? exited.code}): ${lines.at(-1) ?? 'no output'}; see ${path}`)
}

/** Returns the connection of a running client for this directory, starting a detached `client serve` when none answers. */
async function ensureRunning(directory, flags) {
  const first = await probe(directory)
  if (first.state === 'running') return compatibleConnection(first)
  // Another process holds the saved port. --http-port starts this client on that port instead; otherwise name the clash and start nothing.
  if (first.state === 'foreign' && flags['http-port'] === undefined) throw portInUse(first.connection, directory)
  const [{ checkClientDirectory }, { closeSync, constants, openSync }, { spawn }] = await Promise.all([
    import('./client-registry.js'),
    import('node:fs'),
    import('node:child_process'),
  ])
  await checkClientDirectory(directory)
  const logPath = join(directory, 'client.log')
  const log = openSync(logPath, constants.O_WRONLY | constants.O_CREAT | constants.O_APPEND | constants.O_NOFOLLOW, 0o600)
  let child, offset
  try {
    offset = (await readFile(logPath)).length
    const args = [fileURLToPath(new URL('../bin/pardner.js', import.meta.url)), 'client', 'serve', '--data', directory,
      ...CLIENT_SERVE_FLAGS.flatMap(flag => flags[flag] === undefined ? [] : [`--${flag}`, flags[flag]])]
    child = spawn(process.execPath, args, { detached: true, stdio: ['ignore', log, log] })
  } finally { closeSync(log) }
  let exited = null
  child.once('exit', (code, signal) => { exited = { code, signal } })
  child.unref()
  const deadline = Date.now() + START_TIMEOUT_MS
  while (Date.now() < deadline) {
    await delay(150)
    if (exited) throw await startFailure(logPath, offset, exited)
    const current = await probe(directory)
    if (current.state === 'running') return compatibleConnection(current)
  }
  throw fail('CLIENT_START_TIMEOUT', `Client service did not answer within ${START_TIMEOUT_MS / 1000}s; see ${logPath}`)
}

async function connectedClient(directory) {
  const current = await probe(directory)
  if (current.state === 'absent') throw missingClientConnection(directory)
  if (current.state === 'foreign') throw portInUse(current.connection, directory)
  if (current.state !== 'running') throw stoppedClient(directory, current.connection)
  return compatibleConnection(current)
}

/** Asks the running client to shut down, then waits until it has released its storage directory. */
async function stopClient(directory) {
  const current = await probe(directory)
  if (current.state === 'foreign') throw portInUse(current.connection, directory)
  if (current.state !== 'running') return { stopped: false, running: false }
  const response = await fetch(`${current.connection.url}${CLIENT_API}/shutdown`, { method: 'POST', signal: AbortSignal.timeout(5000),
    headers: { Authorization: `Bearer ${current.connection.token}`, 'Content-Type': 'application/json' }, body: '{}' })
  const result = await response.json()
  if (!response.ok) throw fail(result.code, result.error)
  await waitForRelease(directory)
  return { stopped: true, running: false }
}

async function waitForRelease(directory) {
  const { acquireStorageLease } = await import('./storage-lease.js')
  const deadline = Date.now() + START_TIMEOUT_MS
  while (Date.now() < deadline) {
    try { (await acquireStorageLease(directory)).close(); return } catch (error) {
      if (error.code !== 'STORAGE_IN_USE') throw error
    }
    await delay(100)
  }
  throw fail('CLIENT_STOP_TIMEOUT', `Client service did not release ${directory} within ${START_TIMEOUT_MS / 1000}s`)
}

/**
 * The project `reference` names. A project ID (64 hex digits) is used as given, with no lookup; otherwise it is the
 * one project on this client, listed or removed, whose name it is, ignoring case. A name several projects have is
 * refused with each of them, so the caller picks one.
 */
async function projectId(api, reference) {
  if (/^[a-f0-9]{64}$/.test(reference)) return reference
  const { projects, removedProjects } = await api('/session')
  const lower = reference.toLowerCase()
  const named = [...projects, ...removedProjects].filter(project => project.name?.toLowerCase() === lower)
  requireValue(named.length <= 1, `Ambiguous project: ${named.length} projects are named “${reference}”. Pass one’s ID.`, 'AMBIGUOUS_PROJECT',
    { reference, candidates: named.map(({ id, name, role }) => ({ id, name, role })) })
  requireValue(named.length, `Project not found: ${reference}. Run pardner client list to see each project’s ID and name.`, 'NOT_FOUND')
  return named[0].id
}

async function waitForJob(directory, item) {
  const start = item.now()
  let firstPid
  for (;;) {
    const { loaded, pid, exited } = await item.job()
    if (!loaded || exited || (firstPid && pid !== firstPid)) {
      throw fail('CLIENT_START_FAILED', `The login item exited or restarted before Pardner answered. Check ${item.log}.`)
    }
    if (pid) {
      firstPid ??= pid
      const current = await probe(directory)
      if (current.state === 'running' && pid === current.connection.pid) return compatibleConnection(current)
      if (item.now() - start >= 60000) {
        throw fail('CLIENT_STARTING', `Pardner is still starting (PID ${pid}). Run pardner up again. Check ${item.log}.`)
      }
    } else if (item.now() - start >= START_TIMEOUT_MS) {
      throw fail('CLIENT_START_TIMEOUT', `The login item did not launch a process within 15s. Check ${item.log}.`)
    }
    await item.pause(250)
  }
}

function optionWarnings(connection, flags) {
  const warnings = []
  for (const name of CLIENT_SERVE_FLAGS) {
    if (flags[name] === undefined) continue
    let value = flags[name]
    if (name === 'worktree') value = resolve(value)
    if (name === 'public-url' && value.endsWith('/')) value = value.slice(0, -1)
    if (name === 'http-port' && value === '0') continue
    if (connection.settings && connection.settings[name] === value) continue
    const reason = connection.settings ? 'differs from the saved setting' : 'cannot be checked with this client version'
    warnings.push({ message: `--${name} ${reason}. Pardner kept the running client's settings.` })
  }
  return warnings
}

async function startManaged(directory, flags, item) {
  const program = await item.program()
  const warnings = []
  if (program.checkout !== dirname(dirname(item.cli)) || program.node !== item.node) {
    warnings.push({ message: `The login item uses ${program.checkout} with ${program.node}. Run pardner client autostart on with the same --data to switch to this checkout and Node.` })
  }
  try {
    return { connection: await startInstalled(directory, flags, item, warnings), warnings }
  } catch (error) {
    if (warnings.length) error.message = warnings[0].message + ' ' + error.message
    throw error
  }
}

async function startInstalled(directory, flags, item, warnings) {
  const current = await probe(directory)
  if (current.state === 'foreign' && flags['http-port'] === undefined) throw portInUse(current.connection, directory)
  const job = await item.job()
  if (current.state === 'running') {
    if (job.pid !== current.connection.pid) {
      warnings.push({ message: 'Pardner is running outside the login item. Use pardner client autostart on with the same --data to hand it over.' })
    }
    return compatibleConnection(current)
  }
  if (!job.loaded) {
    // Let the ordinary launcher validate and save first-start settings. Never rewrite a different checkout's plist.
    if (CLIENT_SERVE_FLAGS.some(name => flags[name] !== undefined)) {
      await ensureRunning(directory, flags)
      await stopClient(directory)
    }
    const { checkClientDirectory } = await import('./client-registry.js')
    await checkClientDirectory(directory)
    await item.prepareLog()
    await item.load()
  }
  return waitForJob(directory, item)
}

async function unloadJob(directory, item, current, pid) {
  await item.unload()
  if (pid && pid === current.connection?.pid) await waitForRelease(directory)
}

async function autostart(directory, item, action) {
  const { loaded, pid } = await item.job()
  const current = await probe(directory)
  const running = current.state === 'running'
  if (action === 'status') {
    return { label: item.label, installed: Boolean(item.original), loaded, running: Boolean(pid), pid,
      clientRunning: running, ...await item.program(), log: item.original ? item.log : join(directory, 'client.log') }
  }
  if (action === 'off') {
    if (loaded) await unloadJob(directory, item, current, pid)
    await item.remove()
    if (running && loaded) await ensureRunning(directory, {})
    return { installed: false, loaded: false, clientRunning: running }
  }
  if (current.state === 'foreign') throw portInUse(current.connection, directory)
  if (running) compatibleConnection(current)
  const definition = item.definition()
  await item.prepareLog()
  const unchanged = item.original?.toString() === definition
  if (unchanged && loaded && pid && !running) {
    await waitForJob(directory, item)
  } else if (!unchanged || !loaded || !running || current.connection.pid !== pid) {
    const { checkClientDirectory } = await import('./client-registry.js')
    if (!running && !loaded) await checkClientDirectory(directory)
    await item.install(definition)
    let unloaded = false, started = false
    try {
      if (loaded) { await unloadJob(directory, item, current, pid); unloaded = true }
      if (running && current.connection.pid !== pid) await stopClient(directory)
      await checkClientDirectory(directory)
      await item.load()
      started = true
      await waitForJob(directory, item)
    } catch (error) {
      if (error.code === 'CLIENT_STARTING') throw error // Leave a slow, live process under supervision.
      // A failed upgrade must not strand an ordinary client or replace a working login item.
      try {
        if (started) await item.unload()
        if (item.original) await item.install(item.original)
        else await item.remove()
        if (unloaded && item.original) await item.load()
        else if (running && !loaded) await ensureRunning(directory, {})
      } catch (restore) {
        throw fail('AUTOSTART_FAILED', `${error.message} Could not restore the previous service: ${restore.message}`)
      }
      throw error
    }
  }
  return { installed: true, loaded: true, clientRunning: true, label: item.label, log: item.log }
}

export const defaultClientDirectory = () => join(homedir(), '.pardner', 'client')

export async function runClientCommand(command, flags, action, system) {
  const directory = resolve(flags.data ?? defaultClientDirectory())
  const item = ['autostart', 'up', 'stop'].includes(command) && await (await import('./client-autostart.js')).loginItem(directory, command === 'autostart', system)
  if (command === 'autostart') return autostart(directory, item, action)
  if (command === 'stop') {
    if (!item) return stopClient(directory)
    const job = await item.job()
    if (job.loaded) await unloadJob(directory, item, await probe(directory), job.pid)
    const result = await stopClient(directory)
    return { ...result, stopped: Boolean(job.pid) || result.stopped, message: 'Pardner will start again at login or with pardner up.' }
  }
  if (command === 'serve') {
    const { startClient } = await import('./client-service.js')
    const client = await startClient({ directory, port: flags['http-port'] === undefined ? undefined : Number(flags['http-port']),
      publicUrl: flags['public-url'], gitDirectory: flags.worktree, deviceName: flags['device-name'],
      setupAgent: { harnessId: flags.harness, name: flags.name, model: flags.model, managedBy: flags['managed-by'] } })
    const stop = async () => { process.off('SIGINT', stop); process.off('SIGTERM', stop); await client.stop() }
    process.on('SIGINT', stop); process.on('SIGTERM', stop)
    return { serving: true, mode: 'client', localUrl: `${client.url}/pardner/` }
  }
  const managed = command === 'up' && item && await startManaged(directory, flags, item)
  const connection = managed ? managed.connection : command === 'up' ? await ensureRunning(directory, flags) : await connectedClient(directory)
  const api = async (path, body, token = connection.token) => {
    // A client that stops after the check above refuses or drops the connection, which fetch reports as a TypeError.
    // HTTP error answers and timeouts keep their own handling.
    const response = await fetch(`${connection.url}${CLIENT_API}${path}`, { method: body === undefined ? 'GET' : 'POST',
      signal: AbortSignal.timeout(30000), headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }) })
      .catch(error => { throw error instanceof TypeError ? stoppedClient(directory, connection) : error })
    const result = await response.json()
    if (!response.ok) throw Object.assign(new Error(result.error), { code: result.code, details: result.details })
    return result
  }
  const operationId = flags['operation-id'] ?? randomUUID()
  if (command === 'status' || command === 'list') return api('/session')
  if (command === 'identity') return api('/identity', { name: flags.name, email: flags.email, operationId })
  if (command === 'create') return api('/projects', { name: flags.name, operationId })
  if (command === 'join') {
    requireValue(flags['invitation-file'], 'Supply --invitation-file with private invitation data')
    const agent = Object.fromEntries([['harnessId', flags.harness], ['name', flags.name], ['model', flags.model], ['managedBy', flags['managed-by']]].filter(([, value]) => value !== undefined))
    const body = { invitation: (await readFile(flags['invitation-file'], 'utf8')).trim(), operationId, ...(Object.keys(agent).length ? { agent } : {}) }
    // A new machine waits for approval, then downloads the project. Without --wait this reports the state once; run
    // it again with the same operation ID to continue. With --wait it polls the same attempt, printing the
    // confirmation code and the download's progress to stderr as they change.
    const wait = flags.wait === undefined ? 0 : Number(flags.wait)
    requireValue(Number.isFinite(wait) && wait >= 0 && wait <= 3600, '--wait takes a number of seconds up to 3600')
    const deadline = Date.now() + wait * 1000
    let shown = null, progress = null
    for (;;) {
      let result
      try { result = await api('/join', body) } catch (error) {
        if (error.code !== 'FIRST_DOWNLOAD_PENDING' || Date.now() >= deadline) throw error
        const { verifiedParts, totalParts } = error.details?.progress ?? {}
        const line = totalParts ? `Downloading the project: ${verifiedParts} of ${totalParts} parts verified.` : 'Connecting to the project’s hub to download it.'
        if (line !== progress) process.stderr.write(`${progress = line}\n`)
        await delay(500)
        continue
      }
      if (result.project || Date.now() >= deadline) return result
      if (result.join.code && result.join.code !== shown) {
        shown = result.join.code
        process.stderr.write(`Confirmation code: ${shown}. Compare it with the person approving this request.\n`)
      }
      await delay(500)
    }
  }
  if (command === 'up') {
    const { url } = await api('/open', {})
    const outputFile = flags['output-file'] && resolve(flags['output-file'])
    if (outputFile) {
      const { atomicWrite } = await import('./atomic-file.js')
      await atomicWrite(outputFile, url)
    } else {
      const launcher = process.platform === 'darwin' ? 'open' : process.platform === 'win32' ? null : 'xdg-open'
      requireValue(launcher, 'Use --output-file to store a private browser launch URL on this platform', 'LAUNCH_UNAVAILABLE')
      const { spawn } = await import('node:child_process')
      await new Promise((resolve, reject) => {
        const child = spawn(launcher, [url], { stdio: 'ignore' })
        child.once('error', () => reject(Object.assign(new Error('Browser launcher unavailable; retry pardner up with --output-file'), { code: 'LAUNCH_UNAVAILABLE' })))
        child.once('exit', code => code === 0 ? resolve() : reject(Object.assign(new Error('Browser launch failed; run pardner up --output-file FILE and open that address in your browser within 60 seconds'), { code: 'LAUNCH_UNAVAILABLE' })))
      })
    }
    const warnings = [...(managed?.warnings ?? []), ...optionWarnings(connection, flags)]
    // The launch grant expires 60 seconds after it is issued (ClientAuth.browserGrant).
    return { localUrl: `${connection.url}/pardner/`, launchIssued: true,
      ...(warnings.length ? { warnings } : {}),
      ...(outputFile ? { outputFile, expiresInSeconds: 60 } : {}) }
  }
  requireValue(flags.project, 'Supply --project')
  const base = `/projects/${encodeURIComponent(await projectId(api, flags.project))}`
  if (command === 'show') return api(base)
  if (command === 'hubs') {
    const view = await api(`${base}/hubs`)
    return { ...view, listing: hubListing(view) }
  }
  if (command === 'repoint') return api(`${base}/repoint`, { hub: flags.hub, url: flags.url, operationId })
  if (command === 'hub') {
    const actions = ['publish', 'renew', 'retire'].filter(action => flags[action])
    requireValue(actions.length === 1, 'Choose exactly one of --publish, --renew or --retire')
    requireValue(flags.successor === undefined || actions[0] === 'retire', 'Only --retire can suggest a --successor')
    return api(`${base}/hubs`, { action: actions[0], successor: flags.successor ?? null, url: flags.url, tailnetId: flags.tailnet, operationId })
  }
  if (command === 'people') {
    // A readable listing by default; --json gives the same view as data.
    const [{ peopleListing }, view] = await Promise.all([import('./client-people.js'), api(`${base}/people`)])
    return { people: view, listing: peopleListing(view) }
  }
  if (command === 'review') {
    // Changes whose signer couldn't be confirmed, from removed machines, or claiming an Actor their machine may not act as.
    const [{ reviewView }, doc, { project }] = await Promise.all([
      import('./client-review.js'),
      api(`${base}/api${AUTOMERGE_PATHS.review}`),
      api(base),
    ])
    return reviewView(doc, project?.name ?? flags.project)
  }
  if (command === 'leave') return api(`${base}/leave`, { operationId })
  if (command === 'profile') {
    requireValue(flags.name && flags.email, 'Supply --name and --email')
    return api(`${base}/profile`, { name: flags.name, email: flags.email, operationId })
  }
  if (command === 'invites') {
    const query = new URLSearchParams(Object.entries({ limit: flags.limit, offset: flags.offset }).filter(([, value]) => value !== undefined))
    return api(`${base}/invites${query.size ? `?${query}` : ''}`)
  }
  if (command === 'revoke-invite') {
    requireValue(flags.invite, 'Supply --invite INVITE_ID from client invites')
    return api(`${base}/invites/${encodeURIComponent(flags.invite)}/revoke`, {})
  }
  if (command === 'revoke') {
    requireValue(flags.kind && flags.id, 'Supply --kind member|machine|agent and --id')
    return api(`${base}/revoke`, { kind: flags.kind, id: flags.id, operationId })
  }
  if (command === 'role') {
    requireValue(flags.person && flags.role, 'Supply --person PERSON_ID and --role admin|member')
    return api(`${base}/role`, { personId: flags.person, role: flags.role, operationId })
  }
  if (command === 'resume') return api(`${base}/resume`, {})
  if (command === 'share') {
    // Without --on or --off this reports whether the project is shared with other computers.
    requireValue(!(flags.on && flags.off), 'Choose --on or --off')
    return flags.on || flags.off ? api(`${base}/share`, { on: Boolean(flags.on) }) : api(`${base}/share`)
  }
  if (command === 'requests') {
    // Opening the requests adds this approver's nonce to each, so both screens can show the code.
    const { requests } = await api(`${base}/join-requests`)
    return { requests: await Promise.all(requests.map(async request => request.code ? request
      : (await api(`${base}/join-requests/${encodeURIComponent(request.id)}/code`, {})).request)) }
  }
  if (command === 'approve') {
    requireValue(flags.request && flags.code, 'Supply --request REQUEST_ID and --code with the code the joining machine shows')
    return api(`${base}/join-requests/${encodeURIComponent(flags.request)}/approve`, { code: String(flags.code) })
  }
  if (command === 'reject') {
    requireValue(flags.request, 'Supply --request REQUEST_ID')
    return api(`${base}/join-requests/${encodeURIComponent(flags.request)}/reject`, {})
  }
  if (command === 'export') {
    requireValue(flags['output-file'], 'Supply --output-file for the private content export')
    const [{ atomicWrite }, result] = await Promise.all([import('./atomic-file.js'), api(`${base}/export`)])
    await atomicWrite(resolve(flags['output-file']), JSON.stringify(result, null, 2))
    return { projectId: result.workspaceId, format: result.format, savedLocally: result.savedLocally,
      exportFile: resolve(flags['output-file']) }
  }
  if (command === 'invite') {
    requireValue(flags['output-file'], 'Supply --output-file to store the private invitation')
    const [{ atomicWrite }, result] = await Promise.all([
      import('./atomic-file.js'),
      api(`${base}/invites`, { purpose: flags.purpose, operationId,
        ...(flags.role ? { role: flags.role } : {}), ...(flags.person ? { personId: flags.person } : {}) }),
    ])
    await atomicWrite(resolve(flags['output-file']), result.setupPrompt ?? result.invitation)
    return { invite: result.invite, invitationFile: resolve(flags['output-file']) }
  }
  if (command === 'agent-grant') {
    requireValue(flags['output-file'], 'Supply --output-file to store the private agent credential')
    const [{ atomicWrite }, result] = await Promise.all([
      import('./atomic-file.js'),
      api(`${base}/agent-grant`, { ...(flags.harness !== undefined ? { harnessId: flags.harness } : {}), ...(flags.name !== undefined ? { name: flags.name } : {}) }),
    ])
    await atomicWrite(resolve(flags['output-file']), JSON.stringify({ ...result, apiBase: `${connection.url}${CLIENT_API}${base}/api` }))
    return { actorId: result.actorId, projectId: result.projectId, credentialFile: resolve(flags['output-file']) }
  }
  if (command === 'operation') {
    requireValue(flags.request, 'Supply --request with the operation JSON')
    let request
    try { request = JSON.parse(flags.request) } catch { throw fail('INVALID_ARGUMENT', '--request must be valid JSON') }
    const grant = await api(`${base}/agent-grant`, { ...(flags.harness ? { harnessId: flags.harness } : {}) })
    return api(`${base}/api/automerge/operations`, { ...request, operationId: request.operationId ?? operationId }, grant.token)
  }
  requireValue(false, 'Use client serve, up, autostart, stop, status, identity, create, list, show, people, hubs, hub, review, join, invite, invites, revoke-invite, requests, approve, reject, revoke, role, leave, profile, resume, share, export, agent-grant or operation')
}
