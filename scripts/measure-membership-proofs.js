#!/usr/bin/env node
// Measures what a replica pays to take a membership proof during session setup (#316): the proof's canonical bytes,
// and the time to evaluate it the way a welcome is taken (membershipWith, then admit into the record store, then the
// store's membership), on a joining replica that holds nothing and on a member that lacks only the last record written.
//
//   node scripts/measure-membership-proofs.js [--old | --remember-only] [--kinds mixed,chain] [SIZE...]
//
// --old takes the path before #316's verification memory: nothing remembered, and the offered records, then the saved
// set, each evaluated in full. --remember-only remembers verified records but still evaluates twice. Each welcome
// starts with an empty memory, as a newly started process; a member's store has checked its own records first.
//
// Each history mixes what a project accumulates: people admitted by the owner, their profiles, a second device and an
// agent machine per person, agent names, and removals of people and machines. `chain` histories pair each machine
// from the previous one, the longest dependency a history can hold.
import { mkdtempSync, rmSync } from 'node:fs'
import { cpus, tmpdir } from 'node:os'
import { join } from 'node:path'
import { performance } from 'node:perf_hooks'
import { generateMachineKey } from '../lib/machine-key.js'
import { buildRecord, computeMembership, evaluateMembership, rememberValidRecords } from '../lib/membership.js'
import { RecordStore } from '../lib/record-store.js'
import { trustProject } from '../support/trust-records.js'

const args = process.argv.slice(2)
const MODE = args.includes('--old') ? 'old' : args.includes('--remember-only') ? 'remember-only' : 'new'
const KINDS = args.includes('--kinds') ? args[args.indexOf('--kinds') + 1].split(',') : null
const sizes = args.map(Number).filter(Number.isSafeInteger)
const SIZES = sizes.length ? sizes : [10, 100, 1000, 10000]

function* mixed(p) {
  yield p.genesis
  yield p.record(p.owner, 'profile', p.ownerId, { displayName: 'Owner', email: 'owner@example.test' })
  for (let i = 0; ; i++) {
    const key = generateMachineKey(), person = p.person(key), device = generateMachineKey(), agent = generateMachineKey()
    yield p.admit(p.owner, key, { role: i % 10 === 0 ? 'admin' : 'member', name: `Person ${i}` })
    yield p.record(key, 'profile', person, { displayName: `Person ${i}`, email: `person${i}@example.test` })
    yield p.pair(key, device, person)
    yield p.pair(key, agent, person, { agentsOnly: true })
    yield buildRecord(agent, { projectId: p.projectId, kind: 'agent.name', subject: agent.machineId, machineId: agent.machineId,
      displayName: `Agent ${i}`, harness: 'openai-codex' })
    if (i % 10 === 5) yield p.removeMachine(p.owner, device)
    if (i % 10 === 9) yield p.remove(p.owner, person)
  }
}

function* chain(p) {
  yield p.genesis
  let signer = p.owner
  for (;;) {
    const key = generateMachineKey()
    yield p.pair(signer, key, p.ownerId)
    signer = key
  }
}

/** Records as large as the per-record limits allow: owner-signed profiles carrying an unknown 60 KB field. */
function* padded(p) {
  yield p.genesis
  for (let i = 0; ; i++) {
    yield p.record(p.owner, 'profile', p.ownerId, { displayName: `Owner ${i}`, email: '', extra: Array.from({ length: 15 }, () => 'x'.repeat(4000)) })
  }
}

/**
 * A chain beside records the owner signed and that were changed afterwards: their signer is certified, so the record
 * store checks their signatures again on each of its passes, and a chain in record ID order needs many passes.
 */
function* chainBesideForged(p) {
  const links = chain(p)
  yield links.next().value
  for (let i = 0; ; i++) {
    yield links.next().value
    yield { ...p.record(p.owner, 'profile', p.ownerId, { displayName: `Owner ${i}`, email: '' }), displayName: 'Changed' }
  }
}

function history(kind, size) {
  const p = trustProject()
  const records = []
  for (const record of kind(p)) { if (records.length === size) break; records.push(record) }
  const last = records.at(-1)
  // A hub sends its store in record ID order.
  return { projectId: p.projectId, last, records: records.sort((a, b) => a.recordId < b.recordId ? -1 : 1) }
}

const ms = start => Math.round((performance.now() - start) * 10) / 10

/** One welcome as hubHandshake takes it: evaluate the offered records with the store's, save them, evaluate the store. */
function takeWelcome(projectId, records, held) {
  const directory = mkdtempSync(join(tmpdir(), 'pardner-proof-'))
  const store = new RecordStore(join(directory, 'records.sqlite'), projectId)
  rememberValidRecords(MODE !== 'old')
  try {
    if (held.length) store.admit(held)
    store.membership()
    let start = performance.now()
    if (MODE === 'new') store.membershipWith(records)
    else computeMembership([...store.all(), ...records], { projectId })
    const evaluate = ms(start)
    start = performance.now()
    const { accepted, refused } = store.admit(records)
    const admit = ms(start)
    start = performance.now()
    if (MODE === 'new') store.membership()
    else evaluateMembership(store.all(), { projectId })
    const reevaluate = ms(start)
    return `eval ${evaluate} admit ${admit} re ${reevaluate} = ${Math.round((evaluate + admit + reevaluate) * 10) / 10} ms (+${accepted.length} -${refused.length})`
  } finally {
    store.close()
    rmSync(directory, { recursive: true, force: true })
  }
}

console.log(`node ${process.version}, ${cpus().length} x ${cpus()[0]?.model}, ${MODE}`)
console.log('history records bytes B/record machines | sizing ms | computeMembership ms | joining replica | member lacking one record')
const kinds = [['mixed', mixed, SIZES], ['chain', chain, SIZES], ['padded', padded, SIZES.filter(size => size <= 1000)],
  ['chain-beside-forged', chainBesideForged, SIZES.filter(size => size <= 1000)]]
for (const [name, kind, sizes] of kinds.filter(([name]) => !KINDS || KINDS.includes(name))) {
  for (const size of sizes) {
    const { projectId, last, records } = history(kind, size)
    let start = performance.now()
    const bytes = records.reduce((sum, record) => sum + Buffer.byteLength(JSON.stringify(record)) + 1, 1)
    const sizing = ms(start)
    start = performance.now()
    const membership = computeMembership(records, { projectId })
    const compute = ms(start)
    console.log([name, records.length, bytes, Math.round(bytes / records.length), membership.machines.length, '|', sizing, '|', compute,
      '|', takeWelcome(projectId, records, []), '|', takeWelcome(projectId, records, records.filter(record => record !== last))].join(' '))
  }
}
