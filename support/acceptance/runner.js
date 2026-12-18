import assert from 'node:assert/strict'
import { mkdir, open, readFile, unlink, writeFile } from 'node:fs/promises'
import { cpus, freemem, loadavg, tmpdir, totalmem } from 'node:os'
import { join } from 'node:path'
import { runWithWatchdog } from '../../scripts/verify-watchdog.js'
import { candidateFingerprint } from './candidate.js'

// Probe the fixture filesystem outside measured operations. fsync latency is a host
// signal, not a measurement of Pardner's own persistence barrier.
async function sample() {
  const path = join(tmpdir(), `pardner-sync-${crypto.randomUUID()}`)
  const file = await open(path, 'wx')
  let syncMs
  try {
    await file.writeFile('probe')
    const start = performance.now()
    await file.sync()
    syncMs = performance.now() - start
  } finally { await file.close(); await unlink(path) }
  const cores = cpus()
  return { at: new Date().toISOString(), freeBytes: freemem(), totalBytes: totalmem(),
    coordinatorRssBytes: process.memoryUsage.rss(), loadAverage: loadavg(), cpuCount: cores.length, syncMs }
}

const save = (path, data) => writeFile(path, JSON.stringify(data, null, 2), { flag: 'wx' })

export async function runSeeds({ output, firstSeed, repeat, worker, candidate }) {
  await save(join(output, 'candidate.json'), candidate)
  const reports = []
  for (let seed = firstSeed; seed < firstSeed + repeat; seed++) {
    const directory = join(output, `seed-${seed}`)
    await mkdir(directory)
    const before = await sample()
    const run = await runWithWatchdog({ command: process.execPath, timeout: 3600,
      args: [worker, '--seed-worker', '--seed', String(seed), '--output', output, '--candidate', candidate.sha256] })
    const after = await sample()
    // Never publish command lines or sockets from the private watchdog record.
    const orphans = (run.orphansAfterExit ?? run.hungProcesses).map(row => row.pid)
    await save(join(directory, 'resources.json'), { before, after, workerPid: run.pid, durationMs: run.durationMs,
      outcome: run.outcome, exitCode: run.exitCode, signal: run.signal, orphans,
      survivors: run.survivorsAfterKill, unverified: run.unverifiedProcesses?.map(row => row.pid) })
    assert.ok(run.outcome === 'completed' && run.exitCode === 0 && !orphans.length && !run.survivorsAfterKill.length,
      `Seed ${seed} failed (${run.outcome}, ${run.error ?? run.signal ?? run.exitCode}). See ${directory}/resources.json`)
    const result = JSON.parse(await readFile(join(directory, 'result.json'), 'utf8'))
    assert.ok(result.seed === seed && result.scenarioPassed === true, `Missing success for seed ${seed}`)
    reports.push(result)
  }
  const finalCandidate = await candidateFingerprint()
  assert.equal(finalCandidate.sha256, candidate.sha256, 'Source or built UI changed during acceptance; this is not a single-candidate run')
  await save(join(output, 'summary.json'), { scenarioPassed: true, candidateSha256: candidate.sha256, repeat, reports })
}
