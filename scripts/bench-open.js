#!/usr/bin/env node
// Board open benchmark (#209), on synthetic data. Each checkout builds its own board through its own write path, since
// two versions need not read each other's files, and every timed open runs in a new process against a fresh copy.
//
//   node scripts/bench-open.js [--sizes 10000] [--runs 5] [--json FILE]
//     [--baseline DIR]   also measure another checkout with its dependencies installed, such as a worktree of origin/main
import { spawn } from 'node:child_process'
import { cp, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises'
import { cpus, loadavg, tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const args = process.argv.slice(2)
const option = (name, fallback = null) => (args.includes(name) ? args[args.indexOf(name) + 1] : fallback)
const ACTORS = Array.from({ length: 4 }, (_, i) => ({ id: `actor-${i}`, handle: `actor${i}`, kind: i < 2 ? 'human' : 'agent' }))
const WORDS = 'review task board change service storage local agent human comment record update project branch test evidence persist merge retry offline queue design'.split(' ')

async function bytes(path) {
  const entries = await readdir(path, { withFileTypes: true, recursive: true })
  const sizes = await Promise.all(entries.filter(entry => entry.isFile()).map(entry => stat(join(entry.parentPath, entry.name))))
  return sizes.reduce((sum, { size }) => sum + size, 0)
}

/** Writes `size` operations, one acknowledged save at a time: a fifth new tasks, and the rest comments and edits on them. */
async function build(checkout, root, size) {
  const load = path => import(pathToFileURL(join(checkout, path)).href)
  const { hubRuntime, testProject } = await load('support/machines.js')
  const { machineKeyPem } = await load('lib/machine-key.js')
  const { taskState } = await load('lib/workspace-schema.js')
  const project = testProject({ members: 0 }), runtime = hubRuntime(join(root, 'hub'), { actors: ACTORS, project })
  let seed = 209
  const random = limit => { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; return Math.floor(seed / 2 ** 32 * limit) }
  const prose = length => { let text = ''; while (text.length < length) text += `${WORDS[random(WORDS.length)]} `; return text.slice(0, length) }
  const tasks = []
  const next = index => {
    const taskId = tasks[random(tasks.length)], kind = index % 20
    if (kind < 4) return { type: 'task.create', payload: { title: prose(45), description: prose(2000) } }
    if (kind < 13) return { type: 'comment.add', payload: { taskId, text: prose(100 + random(500)) } }
    const updates = kind < 17 ? { priority: `p${index % 4}` } : { description: prose(2000) }
    return { type: 'task.update', payload: { taskId, updates, expectedRevisions: taskState(runtime.docHandle.doc(), taskId).revisions } }
  }
  await runtime.init()
  for (let index = 0; index < size; index++) {
    const request = next(index), { result } = await runtime.execute({ operationId: `bench-${index}`, actorId: ACTORS[index % 4].id, ...request })
    if (request.type === 'task.create') tasks.push(result.taskId)
  }
  await runtime.close()
  // A throwaway key, kept beside the board's own directory and never passed as an argument.
  await writeFile(join(root, 'key.pem'), machineKeyPem(project.owner), { mode: 0o600 })
}

/** One open: until the board is readable, until every entry is derived in the background, and three edits after that. */
async function open(checkout, root, directory) {
  const started = performance.now(), since = () => performance.now() - started, rss = () => process.resourceUsage().maxRSS / 1024
  const load = path => import(pathToFileURL(join(checkout, path)).href)
  const { WorkspaceRuntime } = await load('lib/workspace-runtime.js')
  const { machineKeyFromPem } = await load('lib/machine-key.js')
  const runtime = new WorkspaceRuntime({ directory, role: 'hub', actors: ACTORS, machineKey: machineKeyFromPem(await readFile(join(root, 'key.pem'), 'utf8')) })
  await runtime.init()
  runtime.getDoc({ paged: true })
  const sample = { openMs: since(), openMiB: rss() }
  await runtime.attribution.firstPass
  Object.assign(sample, { settledMs: since(), settledMiB: rss() })
  const edits = []
  for (let index = 0; index < 3; index++) {
    const at = performance.now()
    await runtime.execute({ operationId: `after-open-${index}`, actorId: 'actor-0', type: 'task.create', payload: { title: `Edit ${index}` } })
    edits.push(performance.now() - at)
  }
  await runtime.close()
  return { ...sample, editMs: edits.sort((a, b) => a - b)[1] }
}

const worker = params => new Promise((done, fail) => {
  const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', fileURLToPath(import.meta.url), ...params], { stdio: ['ignore', 'pipe', 'inherit'] })
  let output = ''
  child.stdout.on('data', data => { output += data })
  child.on('exit', code => (code ? fail(new Error(`${params[0]} exited ${code}`)) : done(output)))
})

async function main() {
  const runs = Number(option('--runs', 5)), baseline = option('--baseline')
  const arms = [...(baseline ? [['before', resolve(baseline)]] : []), ['after', fileURLToPath(new URL('..', import.meta.url))]]
  const root = await mkdtemp(join(tmpdir(), 'pardner-bench-open-')), samples = []
  const fixtures = new Map()
  const sizes = option('--sizes', '10000').split(',').map(Number)
  try {
    console.log(`Node ${process.version}, ${cpus()[0]?.model}, ${runs} opens of each, median (lowest–highest). Load ${loadavg()[0].toFixed(1)}.\n`)
    console.log('| Operations | Version | Board readable, ms | All entries derived, ms | One edit saved, ms | Peak memory, MiB | On disk, MB |\n| ---: | --- | ---: | ---: | ---: | ---: | ---: |')
    for (const size of sizes) {
      await Promise.all(arms.map(async ([arm, checkout]) => {
        const fixture = await mkdtemp(join(root, `${arm}-`))
        await worker(['--build', checkout, fixture, size])
        fixtures.set(arm, fixture)
      }))
      for (let run = 0; run < runs; run++) for (const [arm, checkout] of run % 2 ? arms.toReversed() : arms) {
        const fixture = fixtures.get(arm), copy = join(fixture, `open-${run}`)
        await cp(join(fixture, 'hub'), copy, { recursive: true })
        samples.push({ size, arm, run, ...JSON.parse(await worker(['--open', checkout, fixture, copy])), diskMB: await bytes(join(fixture, 'hub')) / 1e6 })
        await rm(copy, { recursive: true })
      }
      for (const [arm] of arms) {
        const cell = (name, digits = 0) => {
          const values = samples.filter(sample => sample.size === size && sample.arm === arm).map(sample => sample[name]).sort((a, b) => a - b)
          return `${values[Math.floor(values.length / 2)].toFixed(digits)} (${values[0].toFixed(digits)}–${values.at(-1).toFixed(digits)})`
        }
        console.log(`| ${size.toLocaleString('en-US')} | ${arm} | ${cell('openMs')} | ${cell('settledMs')} | ${cell('editMs', 1)} | ${cell('settledMiB')} | ${cell('diskMB', 1)} |`)
      }
    }
    if (option('--json')) await writeFile(option('--json'), `${JSON.stringify(samples, null, 2)}\n`)
  } finally { await rm(root, { recursive: true, force: true }) }
}

if (args[0] === '--build') await build(args[1], args[2], Number(args[3]))
else if (args[0] === '--open') console.log(JSON.stringify(await open(args[1], args[2], args[3])))
else await main()
