#!/usr/bin/env node
// #307 / #209. Use the closed signed 10k fixture made by bench-open.js --build.
// Run the parent under the shared large-board advisory lock when sharing a host.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { appendFile, cp, mkdtemp, readFile, readdir, rm, stat } from 'node:fs/promises'
import { cpus, loadavg, tmpdir, totalmem } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { setTimeout as delay } from 'node:timers/promises'

const started = performance.now()
const script = fileURLToPath(import.meta.url)
const here = resolve(fileURLToPath(new URL('..', import.meta.url)))
const cache = 'activity-v4.sqlite'

async function bytes(path) {
  let sum = 0
  for (const entry of await readdir(path, { withFileTypes: true })) {
    const child = join(path, entry.name)
    sum += entry.isDirectory() ? await bytes(child) : (await stat(child)).size
  }
  return sum
}

async function worker(checkout, directory, project, arm, editOnly) {
  const lib = name => import(pathToFileURL(join(checkout, 'lib', name)).href)
  const { WorkspaceRuntime } = await lib('workspace-runtime.js')
  const { machineKeyFromPem } = await lib('machine-key.js')
  const { canonical } = await lib('workspace-schema.js')
  const key = machineKeyFromPem(JSON.parse(await readFile(project, 'utf8')).owner)
  const digest = value => createHash('sha256').update(canonical(value)).digest('hex')
  const loadBefore = loadavg()
  const initAt = performance.now()
  const runtime = new WorkspaceRuntime({ directory, role: 'hub', machineKey: key })
  try {
    await runtime.init()
    const signedOpenMs = performance.now() - started
    const result = { arm, editOnly, signedOpenMs, initMs: performance.now() - initAt, loadBefore,
      reused: runtime.activityIndex?.valid ?? null }
    const attr = runtime.attribution
    const waitForActivity = async () => {
      const waitUntil = performance.now() + 120_000
      while (!attr.log.complete || attr.unsigned.size || attr.activityStale) {
        if (performance.now() >= waitUntil) throw new Error('Activity rebuild did not settle in two minutes')
        await delay(5)
      }
    }
    if (editOnly) {
      const request = { operationId: '209-307-first-ack', actorId: 'actor-0', type: 'task.create', payload: { title: 'First acknowledged edit' } }
      const editAt = performance.now()
      const receipt = await runtime.execute(request)
      result.firstEditMs = performance.now() - editAt
      assert.equal(receipt.savedLocally, true)
      assert.deepEqual(receipt.heads, runtime.repo.persistedHeads.get(runtime.docHandle.documentId))
      if (arm === 'later') await waitForActivity()
    } else {
      const read = () => runtime.getDoc({ paged: arm !== 'control' })
      let view = read()
      const firstReadAt = performance.now()
      const rssMiB = process.resourceUsage().maxRSS / 1024
      await waitForActivity()
      if (view.activityPage?.refreshing || view.attribution.summary.notDerived || view.attribution.summary.checking) view = read()
      result.firstResponseMs = firstReadAt - started
      result.completeResponseMs = performance.now() - started
      result.firstRssMiB = rssMiB
      const { activity, operations, attribution, activityPage, ...board } = view
      const { review, waiting, ...trust } = attribution
      const total = activityPage?.total ?? activity.length
      assert.ok(total >= 10_001)
      assert.equal(attribution.summary.signed, 10_001)
      result.heads = view.heads
      result.total = total
      result.board = digest([board, trust, activity.slice(0, 50)])
      const offset = Math.floor(total / 100) * 50
      if (activityPage) {
        let { cursor } = runtime.activityPage()
        let older, olderAt
        for (let i = 0; i < offset / 50; i++) {
          olderAt = performance.now()
          older = runtime.activityPage({ cursor })
          cursor = older.cursor
        }
        result.olderMs = performance.now() - olderAt
        result.older = digest(older.entries)
      } else {
        const olderAt = performance.now()
        const entries = activity.slice(offset, offset + 50)
        result.olderMs = performance.now() - olderAt
        result.older = digest(entries)
      }
    }
    await runtime.close()
    result.closedBytes = await bytes(directory)
    result.indexBytes = await stat(join(directory, cache)).then(info => info.size, () => 0)
    result.peakRssMiB = process.resourceUsage().maxRSS / 1024
    result.loadAfter = loadavg()
    console.log(JSON.stringify(result))
  } finally { await runtime.close() }
}

function runWorker(...args) {
  return new Promise((resolveChild, reject) => {
    const child = spawn(process.execPath, [script, '--worker', ...args], { stdio: ['ignore', 'pipe', 'inherit'] })
    let output = ''
    child.stdout.on('data', chunk => { output += chunk })
    child.once('error', reject)
    child.once('close', (code, signal) => {
      if (code !== 0) return reject(new Error(`Activity worker failed (${code ?? signal})`))
      try { resolveChild(JSON.parse(output)) } catch (error) { reject(error) }
    })
  })
}

async function main(fixture, baseline, output, runs = 5) {
  assert.ok(fixture && baseline && output, 'Usage: node scripts/bench-activity.js FIXTURE BASELINE_CHECKOUT RESULTS_JSONL [RUNS]')
  const metadata = JSON.parse(await readFile(join(fixture, 'fixture.json'), 'utf8'))
  assert.deepEqual([metadata.seed, metadata.size, metadata.signed], [209, 10_000, 10_001])
  const root = await mkdtemp(join(tmpdir(), 'pardner-bench-activity-'))
  const original = join(fixture, 'hub')
  const project = join(fixture, 'project.json')
  const valid = join(root, 'valid')
  const stale = join(root, 'stale')
  const directories = { control: original, valid, stale, missing: original }
  const record = value => appendFile(output, `${JSON.stringify(value)}\n`)
  try {
    await record({ node: process.version, cpu: cpus()[0]?.model, cores: cpus().length, memoryGiB: totalmem() / 2 ** 30,
      started: new Date().toISOString(), fixture: metadata })
    await cp(original, valid, { recursive: true })
    await runWorker(here, valid, project, 'warmup', 'read')
    await cp(valid, stale, { recursive: true })
    // A later acknowledged cut supplies the stale index. Restore the original
    // board and signature files without changing this index's contents.
    await runWorker(here, stale, project, 'later', 'edit')
    const laterIndex = join(root, 'later.sqlite')
    await cp(join(stale, cache), laterIndex)
    await rm(stale, { recursive: true })
    await cp(valid, stale, { recursive: true })
    await cp(laterIndex, join(stale, cache))
    const arms = ['control', 'valid', 'stale', 'missing']
    let expected
    for (let run = 0; run < runs; run++) {
      const order = run % 2 ? [...arms].reverse() : arms
      for (const arm of order) for (const phase of ['read', 'edit']) {
        const directory = join(root, 'sample')
        await cp(directories[arm], directory, { recursive: true })
        const sample = await runWorker(arm === 'control' ? baseline : here, directory, project, arm, phase)
        assert.equal(sample.reused, arm === 'control' ? null : arm === 'valid')
        if (phase === 'read') {
          assert.deepEqual(sample.heads, metadata.heads)
          const state = [sample.board, sample.older, sample.total]
          expected ??= state
          assert.deepEqual(state, expected, `${arm} read differs from the control`)
        }
        await record({ run: run + 1, ...sample })
        console.error(`${run + 1}/${runs} ${arm} ${phase}: ${sample.signedOpenMs.toFixed(0)} ms open, load ${sample.loadBefore[0].toFixed(2)}`)
        await rm(directory, { recursive: true })
      }
    }
  } finally { await rm(root, { recursive: true, force: true }) }
}

const args = process.argv.slice(2)
if (args[0] === '--worker') {
  const [, checkout, directory, project, arm, phase] = args
  await worker(checkout, directory, project, arm, phase === 'edit')
} else await main(...args)
