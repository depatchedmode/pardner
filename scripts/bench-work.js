#!/usr/bin/env node
// Scoped work read benchmark (#386). Synthetic data only.
//
// Boards of 100 and 10,000 operations hold the same work for Actor `builder`: 20 assigned tasks, 5 of them
// linked to issues, and 10 to-dos, 2 of them completed. Those operations come first, with fixed operation IDs and
// times, so the matching records are identical at every size; the rest is unrelated history of other Actors.
//
// Every sample starts a project's service behind a client's proxy on a fresh copy of one board in a new process, and reads
// builder's work through the CLI three times, each in a new process: `tasks` (cold, the first read after the service
// opened), `tasks` again (warm) and `todos`. Each sample uses one arm:
//
//   scoped  the CLI as it is: pardner tasks --assignee builder, pardner todos --assignee builder (GET /automerge/work)
//   board   the CLI before #386: GET /automerge/doc (and /automerge/status for tasks), filtered as it filtered them
//           (support/work-oracle.js)
//
// Per read: the bytes of every response (Content-Length), the command's latency inside the CLI process and from spawn
// to exit, the CLI process's peak RSS, the service's peak RSS during the read (Linux VmHWM, reset through
// /proc/self/clear_refs just before the read; null elsewhere), and the board snapshots (Workspace.snapshot()) the
// service built during the read. A scoped read builds none; filtering the full board builds one per /automerge/doc.
//
//   node scripts/bench-work.js [--sizes 100,10000] [--runs 5] [--json FILE]
//
// The last lines on stdout are the summary, one line per size, arm and read, each starting with the size.
import assert from 'node:assert/strict'
import { fork, spawn } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { readFileSync, writeFileSync } from 'node:fs'
import { cp, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { cpus, loadavg, tmpdir, totalmem } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { setTimeout as delay } from 'node:timers/promises'

const script = fileURLToPath(import.meta.url)
const args = process.argv.slice(2)
const option = (name, fallback = null) => (args.includes(name) ? args[args.indexOf(name) + 1] : fallback)
const ACTORS = [
  { id: 'alice', handle: 'alice', kind: 'human' }, { id: 'bob', handle: 'bob', kind: 'human' },
  { id: 'builder', handle: 'builder', kind: 'agent' }, { id: 'reviewer', handle: 'reviewer', kind: 'agent' },
]
const KEY_FILE = 'bench-machine-key.pem'
const READS = [['tasks', 'cold'], ['tasks', 'warm'], ['todos', 'warm']]
const env = () => Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('PARDNER_')))
const mib = kib => Math.round(kib / 102.4) / 10

// ---- Fixture: one board, written by the product's operation path ----

async function buildFixture(size, directory) {
  const { WorkspaceRuntime } = await import('../lib/workspace-runtime.js')
  const { recordIdsOf } = await import('../lib/workspace-schema.js')
  const { prepareOperation } = await import('../lib/workspace-commands.js')
  const { machineKeyPem } = await import('../lib/machine-key.js')
  const { testProject } = await import('../support/machines.js')
  const { COMPACTION_IDLE_MS } = await import('../lib/durable-repo.js')
  const began = performance.now()
  await mkdir(directory, { recursive: true })
  const { owner, genesis } = testProject()
  const runtime = new WorkspaceRuntime({ directory, machineKey: owner, genesis, actors: ACTORS })
  await runtime.init()
  await writeFile(join(directory, KEY_FILE), machineKeyPem(owner), { mode: 0o600 })
  try {
    let written = 0
    const write = async (actorId, type, payload) => {
      const prepared = prepareOperation(runtime.docHandle.doc(), { operationId: `bench-work-${written}`, actorId, type, payload },
        { replicaId: 'bench-work', timestamp: new Date(Date.UTC(2026, 0, 1) + written * 1000).toISOString() })
      runtime.docHandle.change(prepared.change)
      await runtime.repo.flush([runtime.docHandle.documentId])
      written++
      return prepared.event.result
    }
    const mine = []
    for (let n = 0; n < 20; n++) mine.push((await write('alice', 'task.create', { title: `Builder task ${n}`, description: `Work item ${n} for the builder.`, assignee: 'builder' })).taskId)
    for (let n = 0; n < 5; n++) await write('alice', 'task.link-issue', { taskId: mine[n], repository: 'example/work', number: 100 + n })
    const todos = []
    for (let n = 0; n < 10; n++) todos.push((await write('alice', 'todo.add', { taskId: mine[n], to: 'builder', text: `Check item ${n}` })).commentId)
    for (const commentId of todos.slice(0, 2)) await write('builder', 'todo.complete', { commentId })
    const matching = written
    let seed = 386
    const random = () => { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; return seed / 2 ** 32 }
    const pick = list => list[Math.floor(random() * list.length)]
    const words = 'review board change service storage local agent human comment record update project branch test evidence merge retry offline queue design read write'.split(' ')
    const prose = length => { let text = ''; while (text.length < length) text += `${pick(words)} `; return text.slice(0, length) }
    const others = []
    while (written < size) {
      const kind = (written - matching) % 10
      const author = pick(['alice', 'bob', 'reviewer'])
      if (kind < 3 || !others.length) {
        others.push((await write(author, 'task.create', { title: prose(40), description: prose(400), assignee: pick(['alice', 'bob', 'reviewer', null]) })).taskId)
      } else if (kind < 7) await write(author, 'comment.add', { taskId: pick(others), text: prose(200) })
      else if (kind < 9) await write(author, 'todo.add', { taskId: pick(others), to: pick(['alice', 'bob', 'reviewer']), text: prose(80) })
      else await write(author, 'task.link-issue', { taskId: pick(others), repository: 'example/other', number: written })
    }
    // A store left soft-due compacts once idle; let that happen now, not during a sample.
    await delay(COMPACTION_IDLE_MS + 1000)
    await runtime.repo.flush()
    const doc = runtime.docHandle.doc()
    return { size, operations: Object.keys(doc.operations).length, matching, tasks: recordIdsOf(doc, 'task').length,
      comments: Object.keys(doc.comments).length, buildSeconds: Math.round((performance.now() - began) / 100) / 10 }
  } finally { await runtime.close() }
}

// ---- Service: one project in this process, counting board snapshots and reporting its peak RSS ----

function memory(field) {
  try { return Number(new RegExp(`^${field}:\\s+(\\d+) kB`, 'm').exec(readFileSync('/proc/self/status', 'utf8'))[1]) } catch { return null }
}

async function serviceWorker(directory) {
  const { Workspace } = await import('../lib/workspace.js')
  const { WorkspaceRuntime } = await import('../lib/workspace-runtime.js')
  const { default: AutomergeSyncServer } = await import('../automerge-sync-server.js')
  const { machineKeyFromPem } = await import('../lib/machine-key.js')
  const { startClientFront } = await import('../support/client-front.js')
  const { COMPACTION_IDLE_MS } = await import('../lib/durable-repo.js')
  let snapshots = 0, marked = 0
  const snapshot = Workspace.prototype.snapshot
  Workspace.prototype.snapshot = function (...callArgs) { snapshots++; return snapshot.apply(this, callArgs) }
  const runtime = new WorkspaceRuntime({ directory, machineKey: machineKeyFromPem(readFileSync(join(directory, KEY_FILE), 'utf8')), actors: ACTORS })
  const server = new AutomergeSyncServer({ store: runtime, apiToken: randomUUID(), logger: {} })
  await server.start()
  await startClientFront(server, directory)
  // Every change found at open is derived, and any compaction the open armed has run, before the first read.
  while (!runtime.attribution.log.complete || runtime.attribution.activityStale) await delay(10)
  await delay(COMPACTION_IDLE_MS + 500)
  process.on('message', message => {
    if (message === 'mark') {
      marked = snapshots
      // Writing 5 resets the peak RSS (VmHWM) to the current RSS (Linux 4.0 and later).
      let reset = false
      try { writeFileSync('/proc/self/clear_refs', '5'); reset = true } catch { /* not Linux */ }
      process.send({ reset, rssKiB: memory('VmRSS') })
    } else if (message === 'measure') process.send({ snapshots: snapshots - marked, peakKiB: memory('VmHWM') })
  })
  process.once('SIGTERM', async () => { await server.stop(); process.disconnect() })
  process.send({ ready: true })
}

// ---- CLI: one read in a new process ----

async function cliWorker(arm, command, directory) {
  const { runCommand } = await import('../lib/cli.js')
  const { agentCredential } = await import('../lib/agent-credential.js')
  const { agentGrant } = await import('../support/client-front.js')
  const { requestJson } = await import('../lib/sync-client.js')
  const { canonical, resolveActor } = await import('../lib/workspace-schema.js')
  const { encodeBoardVersion } = await import('../lib/board-version.js')
  const { boardTasks, boardTodos } = await import('../support/work-oracle.js')
  let bytes = 0
  const send = globalThis.fetch
  globalThis.fetch = async (...callArgs) => {
    const response = await send(...callArgs)
    bytes += Number(response.headers.get('content-length') ?? 0)
    return response
  }
  // The CLI before #386: the full board read, then the filter it applied.
  const grant = await agentGrant(directory, 'builder')
  const boardRead = async () => {
    const credential = await agentCredential(grant[1])
    const api = path => requestJson(credential.url, path, { token: credential.token, closeConnection: true, signal: AbortSignal.timeout(10000) })
    const doc = (await api('/automerge/doc')).doc
    const assignee = resolveActor(doc, 'builder').id
    if (command === 'todos') return { todos: boardTodos(doc, assignee), boardVersion: encodeBoardVersion(doc) }
    return { tasks: boardTasks(doc, { assignee }), status: await api('/automerge/status'), boardVersion: encodeBoardVersion(doc) }
  }
  const at = performance.now()
  const result = arm === 'scoped' ? await runCommand([command, '--assignee', 'builder', ...grant]) : await boardRead()
  const ms = performance.now() - at
  const items = result[command]
  console.log(JSON.stringify({ ms, bytes, cliPeakKiB: process.resourceUsage().maxRSS, count: items.length, itemBytes: Buffer.byteLength(JSON.stringify(items)),
    digest: createHash('sha256').update(canonical(items)).digest('hex'), boardVersion: result.boardVersion, index: result.page?.index ?? null }))
}

// ---- Orchestration ----

function child(childArgs) {
  return new Promise((resolveChild, reject) => {
    const started = performance.now()
    const proc = spawn(process.execPath, [script, ...childArgs], { stdio: ['ignore', 'pipe', 'pipe'], env: env() })
    let stdout = '', stderr = ''
    proc.stdout.on('data', chunk => { stdout += chunk })
    proc.stderr.on('data', chunk => { stderr += chunk })
    proc.once('error', reject)
    proc.once('close', code => {
      if (code !== 0) return reject(new Error(`${childArgs.join(' ')} failed (${code}): ${stderr.slice(-2000)}`))
      try { resolveChild({ ...JSON.parse(stdout), processMs: performance.now() - started }) } catch (error) { reject(error) }
    })
  })
}

async function startService(directory) {
  const service = fork(script, ['--service', directory], { stdio: ['ignore', 'ignore', 'pipe', 'ipc'], env: env() })
  let stderr = ''
  service.stderr.on('data', chunk => { stderr = (stderr + chunk).slice(-4000) })
  const next = () => new Promise((resolveMessage, reject) => {
    const exited = code => reject(new Error(`Service exited (${code}): ${stderr}`))
    service.once('exit', exited)
    service.once('message', message => { service.off('exit', exited); resolveMessage(message) })
  })
  await Promise.race([next(), delay(180000, null, { ref: false }).then(() => {
    service.kill('SIGKILL')
    throw new Error(`Service did not start in 3 minutes: ${stderr}`)
  })])
  return {
    ask: message => { const reply = next(); service.send(message); return reply },
    async stop() {
      if (service.exitCode !== null || service.signalCode !== null) return
      const exited = new Promise(resolveExit => service.once('exit', resolveExit))
      service.kill('SIGTERM')
      const timer = setTimeout(() => service.kill('SIGKILL'), 15000)
      await exited
      clearTimeout(timer)
    },
  }
}

const median = values => {
  const sorted = values.filter(Number.isFinite).sort((a, b) => a - b)
  if (!sorted.length) return null
  const mid = Math.floor(sorted.length / 2)
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2
}
const round = value => (value === null ? 'n/a' : value >= 100 ? Math.round(value) : Math.round(value * 10) / 10)
const spread = values => `${round(median(values))}[${round(Math.min(...values))}-${round(Math.max(...values))}]`

async function main() {
  const sizes = option('--sizes', '100,10000').split(',').map(Number)
  const runs = Number(option('--runs', '5'))
  const root = await mkdtemp(join(tmpdir(), 'pardner-bench-work-'))
  const samples = [], fixtures = []
  try {
    for (const size of sizes) {
      const fixture = await child(['--build', String(size), join(root, `board-${size}`)])
      assert.equal(fixture.operations, size)
      fixtures.push(fixture)
      console.error(`built ${JSON.stringify(fixture)}`)
    }
    for (let run = 1; run <= runs; run++) {
      for (const size of sizes) {
        for (const arm of run % 2 ? ['scoped', 'board'] : ['board', 'scoped']) {
          const directory = join(root, 'sample')
          await cp(join(root, `board-${size}`), directory, { recursive: true })
          const service = await startService(directory)
          try {
            for (const [command, read] of READS) {
              const load = loadavg()[0]
              const mark = await service.ask('mark')
              const cli = await child(['--cli', arm, command, directory])
              const measured = await service.ask('measure')
              const serviceIncreaseKiB = mark.reset && measured.peakKiB !== null ? measured.peakKiB - mark.rssKiB : null
              samples.push({ run, size, arm, command, read, load, ...cli, serviceIncreaseKiB, servicePeakKiB: measured.peakKiB, snapshots: measured.snapshots })
            }
          } finally {
            await service.stop()
            await rm(directory, { recursive: true, force: true })
          }
        }
      }
      console.error(`run ${run}/${runs} done, load ${loadavg()[0].toFixed(2)}`)
    }
  } finally { await rm(root, { recursive: true, force: true }) }
  if (option('--json')) writeFileSync(option('--json'), `${JSON.stringify({ fixtures, samples }, null, 2)}\n`)

  const cell = (size, arm, command, read) => samples.filter(s => s.size === size && s.arm === arm && s.command === command && s.read === read)
  const checks = []
  for (const command of ['tasks', 'todos']) {
    const digests = new Set(samples.filter(s => s.command === command).map(s => s.digest))
    checks.push(`${command}: ${digests.size === 1 ? 'same items in every arm, read and size' : `DIFFERENT items (${digests.size} digests)`}`)
  }
  const scopedSnapshots = samples.filter(s => s.arm === 'scoped').reduce((sum, s) => sum + s.snapshots, 0)
  checks.push(`snapshots during scoped reads: ${scopedSnapshots}`)
  console.log(`env node ${process.version} ${process.platform}-${process.arch}, ${cpus().length} x ${cpus()[0]?.model}, ${Math.round(totalmem() / 2 ** 30)} GiB, runs ${runs}`)
  console.log(`fixtures ${fixtures.map(f => `${f.operations} ops/${f.tasks} tasks/${f.comments} comments built in ${f.buildSeconds}s`).join('; ')}`)
  console.log(`checks ${checks.join('; ')}`)
  console.log('size arm read: cli ms median[min-max] | spawn-exit ms | response bytes | item bytes | cli peak MiB | service peak +MiB | snapshots | index')
  for (const size of sizes) {
    for (const arm of ['scoped', 'board']) {
      for (const [command, read] of READS) {
        const s = cell(size, arm, command, read)
        console.log(`${size} ${arm} ${command}-${read}: ${spread(s.map(x => x.ms))} | ${round(median(s.map(x => x.processMs)))} | ${round(median(s.map(x => x.bytes)))} | ${round(median(s.map(x => x.itemBytes)))}`
          + ` | ${round(median(s.map(x => mib(x.cliPeakKiB))))} | ${round(median(s.map(x => (x.serviceIncreaseKiB === null ? null : mib(x.serviceIncreaseKiB)))))}`
          + ` | ${[...new Set(s.map(x => x.snapshots))].join('/')} | ${[...new Set(s.map(x => x.index))].join('/')}`)
      }
    }
  }
  assert.ok(checks.every(line => !line.includes('DIFFERENT')) && scopedSnapshots === 0, 'The scoped read differed from the full board read or built a snapshot')
}

if (args[0] === '--build') console.log(JSON.stringify(await buildFixture(Number(args[1]), args[2])))
else if (args[0] === '--service') await serviceWorker(args[1])
else if (args[0] === '--cli') await cliWorker(args[1], args[2], args[3])
else await main()
