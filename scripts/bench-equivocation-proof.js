#!/usr/bin/env node
// Equivocation proofs (#237): a hub refuses a change whose genuine signature a member stored behind N other values.
// For each N, prints the longest single synchronous call the hub's attribution made while proving the report (the
// refusal, a background slice, a signature-document patch or a read of the summary, each read with a new cache key
// as a status poll would see it), and the time from the refusal until the report is shown as proven.
// Usage: node scripts/bench-equivocation-proof.js [--sizes 200,2000,20000]
import { performance } from 'node:perf_hooks'
import * as A from '@automerge/automerge'
import { shardOf, signChange, storedSignatures } from '../lib/change-signatures.js'
import { eventually, withHub, writeTask } from '../support/signed-hub.js'

const flag = process.argv.indexOf('--sizes')
const sizes = (flag > 0 ? process.argv[flag + 1] : '200,2000,20000').split(',').map(Number)
const round = ms => Number(ms.toFixed(1))

async function measure(stored) {
  let row
  await withHub(async ({ project, server, bare }) => {
    const attribution = server.store.attribution
    const bob = await bare(1)
    await eventually(() => bob.board.doc().operations && bob.signatures.doc().v, 'Bob never synced')
    const base = bob.board.doc()
    const { hash: held } = writeTask(bob, 'Held by the hub')
    bob.signatures.change(doc => { doc[shardOf(held)][held] = signChange(bob.key, project.projectId, held) })
    const other = A.change(A.clone(base, { actor: A.getActorId(base) }), doc => { doc.name = new A.ImmutableString('Refused by the hub') })
    const [refused] = A.getHeads(other)
    const junk = Array.from({ length: stored }, (_, index) => { const value = new Uint8Array(64); value[0] = index >> 8; value[1] = index & 255; return value })
    bob.signatures.change(doc => { doc[shardOf(refused)][refused] = [...junk, signChange(bob.key, project.projectId, refused)] })
    await eventually(() => attribution.stateOf(held).state === 'signed' && storedSignatures(server.store.workspace.signatures.doc(), refused).length === stored + 1,
      'the hub never held the first change and every value of the second', 600000)
    const longest = { ms: 0, call: null }
    for (const name of ['noteRefusedMessage', 'work', 'noteSignaturePatches', 'summary']) {
      const call = attribution[name].bind(attribution)
      attribution[name] = (...args) => {
        const start = performance.now()
        try { return call(...args) } finally {
          const ms = performance.now() - start
          if (ms > longest.ms) Object.assign(longest, { ms, call: name })
        }
      }
    }
    const message = { type: 'sync', documentId: attribution.board.documentId, senderId: 'bob-peer',
      data: A.encodeSyncMessage({ heads: [], need: [], have: [], changes: A.getChanges(base, other) }) }
    const start = performance.now()
    if (!attribution.noteRefusedMessage(message, new Error('duplicate seq'))) throw new Error('the hub did not report the conflict')
    const refusal = performance.now() - start
    await eventually(() => { attribution.version++; return attribution.summary().equivocations[0]?.proven }, 'the report was never proven', 600000)
    const proven = performance.now() - start
    attribution.version++
    const read = performance.now()
    attribution.summary()
    row = { stored, refusalMs: round(refusal), longestMs: round(longest.ms), longestCall: longest.call, provenMs: round(proven), readMs: round(performance.now() - read) }
  })
  return row
}

const rows = []
for (const stored of sizes) rows.push(await measure(stored))
console.log(`node ${process.version}`)
console.log('| values stored | refusal call ms | longest sync call ms (which) | refusal to proven ms | summary read after proven ms |')
console.log('|---:|---:|---:|---:|---:|')
for (const row of rows) console.log(`| ${row.stored} | ${row.refusalMs} | ${row.longestMs} (${row.longestCall}) | ${row.provenMs} | ${row.readMs} |`)
console.log(JSON.stringify(rows))
