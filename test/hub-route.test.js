import test from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { automaticHost, manualOrigin, publicAddress, routeLookup } from '../lib/hub-address.js'
import { HubRoutes } from '../lib/hub-route.js'
import { signHubNote, verifyHubNote } from '../lib/hub-note.js'
import { generateMachineKey } from '../lib/machine-key.js'

const projectId = 'a'.repeat(64)
const origin = 'https://relay.example.test'
const tailnet = { origin: 'https://studio.team.ts.net', tailnetId: 't-123' }
const resolveAll = (lookup, host) => new Promise((resolve, reject) => {
  lookup(host, { all: true }, (err, rows) => err ? reject(err) : resolve(rows.map(row => row.address)))
})

test('automatic contact filters literals and every DNS answer at connect time, including after a public answer', async () => {
  for (const address of ['127.0.0.1', '10.0.0.1', '100.77.1.2', '169.254.169.254', '172.16.1.2', '192.168.1.1',
    '0.0.0.0', '198.18.0.1', '192.0.2.1', '224.0.0.1', '::', '::1', '::ffff:127.0.0.1', 'fc00::1', 'fe80::1',
    '2001:db8::1', '2002:7f00:1::1', '64:ff9b::1', 'ff02::1']) {
    assert.equal(publicAddress(address), false, address)
    assert.throws(() => routeLookup({ origin: 'https://' + (address.includes(':') ? '[' + address + ']' : address) }))
  }
  for (const value of ['http://public.test', 'https://user@hub.test', 'https://hub.test#private', 'https://hub.test/path',
    'https://hub.test?query', 'http://192.168.1.1']) assert.throws(() => manualOrigin(value))
  for (const value of ['https://host.local', 'https://intranet', 'https://server.home.arpa', 'http://localhost']) {
    assert.throws(() => automaticHost(value))
  }
  for (const value of ['https://192.168.1.4', 'http://127.0.0.1:4444']) {
    assert.equal(routeLookup({ origin: manualOrigin(value), manual: true }), undefined)
  }
  const ips = ['8.8.8.8', '2606:4700:4700::1111']
  const lookup = routeLookup({ origin }, { resolve: async () => ips.map(address => ({ address })) })
  assert.deepEqual(await resolveAll(lookup, 'relay.example.test'), ips)
  ips.push('10.1.2.3')
  await assert.rejects(resolveAll(lookup, 'relay.example.test'), /outside public/)
  await assert.rejects(resolveAll(lookup, 'different.test'), /Unexpected/)
})

test('the signed scope requires a matching active tailnet and exact peer on each connection, with no DNS fallback', async () => {
  const key = generateMachineKey()
  const note = signHubNote(key, { projectId, startsAt: 1, expiresAt: 2, number: 1, address: tailnet.origin, tailnetId: tailnet.tailnetId })
  assert.ok(verifyHubNote(note, projectId).valid)
  assert.equal(verifyHubNote({ ...note, tailnetId: 't-456' }, projectId).valid, false)
  assert.throws(() => automaticHost(origin, 't-123'))
  const peer = { DNSName: 'studio.team.ts.net.', TailscaleIPs: ['100.77.1.2', 'fd7a:115c:a1e0::1'], InNetworkMap: true }
  const local = { BackendState: 'Running', TUN: true, CurrentTailnet: { StableID: 't-123', MagicDNSSuffix: 'team.ts.net' }, Peer: { key: peer } }
  let status = local
  const lookup = routeLookup(tailnet, { resolve: () => assert.fail('used DNS'), status: async () => status })
  const dial = () => resolveAll(lookup, 'studio.team.ts.net')
  assert.deepEqual(await dial(), peer.TailscaleIPs)
  for (const change of [{ BackendState: 'Stopped' }, { TUN: false }, { CurrentTailnet: { ...local.CurrentTailnet, StableID: 't-456' } },
    { CurrentTailnet: { ...local.CurrentTailnet, MagicDNSSuffix: 'other.ts.net' } }, { Peer: {} }]) {
    status = { ...local, ...change }
    await assert.rejects(dial(), /tailnet|visible/)
  }
  for (const change of [{ InNetworkMap: false }, { DNSName: 'other.team.ts.net.' }, { TailscaleIPs: ['192.168.1.1'] },
    { TailscaleIPs: ['100.100.100.100'] }, { TailscaleIPs: ['100.115.92.1'] }, { TailscaleIPs: ['fd7a:115c:a1e0::53'] }]) {
    status = { ...local, Peer: { key: { ...peer, ...change } } }
    await assert.rejects(dial(), /visible/)
  }
})

test('a move survives reopen, resists late probes and yields only to a higher active note', async t => {
  const database = new DatabaseSync(':memory:')
  const hub = 'saved-hub'
  let number = 1, state = 'active', resets = 0
  const runtime = { initialized: true, stopController: new AbortController(), expectedHubId: hub, machineKey: { machineId: 'member' },
    records: { database, projectId, membership: () => ({ machines: [{ id: hub }, { id: 'member' }] }) },
    hubNotes: { view: () => ({ hubs: [{ machineId: hub, number, state, notes: [{ signer: hub, number, address: origin }] }] }) },
    checkHubRoute() { if (state === 'retired') throw new Error('retired') },
    adapter: { retry() {}, redial() {} }, replaceHubSession() { resets++ }, scheduleSync() {} }
  let probe = Promise.resolve()
  const routes = new HubRoutes(runtime, () => probe)
  t.after(() => { routes.close(); database.close() })
  const manual = { hub, origin: 'https://192.168.0.3', number, version: null, manual: true, id: 'manual' }
  const slow = Promise.withResolvers()
  probe = slow.promise
  const first = routes.move({ ...manual, id: 'late' })
  probe = Promise.resolve()
  await routes.move(manual)
  slow.resolve()
  await assert.rejects(first, { code: 'HUB_NOTE_SUPERSEDED' })
  await routes.move(manual)
  assert.equal(resets, 1)
  const reopened = { ...runtime, hubUrl: 'old', hubWsUrl: 'old' }
  assert.equal(new HubRoutes(reopened).current.id, 'manual')
  assert.ok(reopened.hubUrl.startsWith(manual.origin + '/'))
  assert.ok(reopened.hubWsUrl.startsWith('wss://192.168.0.3/'))
  const pending = Promise.withResolvers()
  probe = pending.promise
  number++
  routes.schedule()
  number++
  pending.resolve()
  await routes.running
  assert.equal(routes.current.id, 'manual')
  probe = Promise.reject(new Error('not up yet'))
  routes.schedule()
  await routes.running
  assert.equal(routes.current.id, 'manual')
  probe = Promise.resolve()
  routes.schedule()
  await routes.running
  assert.equal(routes.current.origin, origin)
  assert.equal(routes.current.manual, false)
  assert.equal(resets, 2)
  state = 'retired'
  await assert.rejects(routes.move({ ...manual, id: 'again', version: routes.version(), number }), /retired/)
  state = 'active'
  const interrupted = Promise.withResolvers()
  probe = interrupted.promise
  const stop = routes.move({ ...manual, id: 'cancelled', version: routes.version(), number })
  runtime.stopController.abort()
  interrupted.resolve()
  await assert.rejects(stop, { code: 'HUB_UNAVAILABLE' })
  assert.equal(new HubRoutes(reopened).current.origin, origin)
  assert.equal(resets, 2)
})
