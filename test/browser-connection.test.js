import { it } from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { chromium } from 'playwright'
import { withClientWorkspace } from '../support/client-workspace.js'
import { createConnection, loadConfiguration, websocketUrl } from '../ui-prototype/src/connection.js'
import { hubNotice, syncLabel } from '../ui-prototype/src/client-api.js'

function storage() {
  const values = new Map()
  return { getItem: key => values.get(key) ?? null, setItem: (key, value) => values.set(key, value), removeItem: key => values.delete(key) }
}
const config = { workspaceId: 'workspace-a', actorId: 'alice', apiBase: '/projects/workspace-a/api', wsPath: '/', wsPort: 8005 }

it('resolves separate LAN ports and HTTPS same-origin subscription paths without URL credentials', () => {
  assert.equal(websocketUrl(config, 'http://192.168.1.5:8004/pardner/?old=1#token', 'ticket'), 'ws://192.168.1.5:8005/?ticket=ticket')
  assert.equal(websocketUrl({ ...config, wsPath: '/pardner/ws', wsPort: undefined }, 'https://review.example/pardner/', 'fresh'),
    'wss://review.example/pardner/ws?ticket=fresh')
})

it('keeps preferences and pending operations per project and Actor, authenticating with the session cookie', async () => {
  const local = storage(), drafts = storage()
  let request
  const options = { storage: local, drafts, fetcher: async (url, init) => {
    request = { url, ...init }
    return Response.json({ success: true })
  } }
  const first = createConnection(config, options)
  first.savePreferences({ filter: 'alice', statusFilter: 'review' })
  first.savePending({ operationId: 'one', actorId: 'alice' })
  first.saveDraft('task-1', { fields: { title: 'Draft' } })
  const reopened = createConnection(config, options)
  assert.equal(reopened.preferences().statusFilter, 'review')
  assert.equal(reopened.pending().operationId, 'one')
  assert.equal(reopened.draft('task-1').fields.title, 'Draft')
  await reopened.request('/automerge/doc')
  assert.equal(request.url, '/projects/workspace-a/api/automerge/doc')
  assert.equal(request.credentials, 'same-origin')
  assert.equal(request.headers.Authorization, undefined, 'no bearer token leaves the browser')
  assert.equal(request.headers['X-Pardner-Workspace'], 'workspace-a')
  for (const other of [{ ...config, workspaceId: 'workspace-b' }, { ...config, actorId: 'bob' }]) {
    const isolated = createConnection(other, options)
    assert.equal(isolated.pending(), null)
    assert.deepEqual(isolated.preferences(), {})
    assert.equal(isolated.draft('task-1'), null)
  }
})

it('keeps an uncertain operation when a request is rejected', async () => {
  const client = createConnection(config, { storage: storage(), drafts: storage(),
    fetcher: async () => Response.json({ code: 'AUTH_REQUIRED', error: 'Unauthorized' }, { status: 401 }) })
  client.savePending({ operationId: 'keep-this' })
  await assert.rejects(client.request('/automerge/doc'), { code: 'AUTH_REQUIRED' })
  assert.equal(client.pending().operationId, 'keep-this')
})

it('reports an unreachable client in plain words and keeps the pending operation', async () => {
  const cause = new TypeError('Failed to fetch')
  const client = createConnection(config, { storage: storage(), drafts: storage(), fetcher: async () => { throw cause } })
  client.savePending({ operationId: 'retry-this' })
  await assert.rejects(client.request('/automerge/operations', { operationId: 'retry-this' }), error => {
    assert.equal(error.code, 'CLIENT_UNREACHABLE')
    assert.equal(error.cause, cause)
    assert.match(error.message, /local Pardner client did not respond/)
    assert.doesNotMatch(error.message, /Failed to fetch/)
    return true
  })
  assert.equal(client.pending().operationId, 'retry-this')
})

it('reports malformed responses and configuration instead of silently spinning', async () => {
  await assert.rejects(loadConfiguration(async () => new Response('<html>failed</html>')), /unreadable response/)
  await assert.rejects(loadConfiguration(async () => Response.json(null)), /unreadable response/)
  await assert.rejects(loadConfiguration(async () => Response.json({ mode: 'client' })), /configuration is incomplete/)
  await assert.rejects(loadConfiguration(async () => Response.json({ mode: 'client', clientApiBase: '//other.example' })), /incomplete/)
  await assert.rejects(loadConfiguration(async () => Response.json({ mode: 'client', clientApiBase: 'https://other.example' })), /incomplete/)
  assert.deepEqual(await loadConfiguration(async () => Response.json({ mode: 'client', clientApiBase: '/pardner/client' })),
    { mode: 'client', clientApiBase: '/pardner/client' })
  // A standalone service has no human board; its configuration only selects the notice. An empty one is broken (#187).
  assert.equal((await loadConfiguration(async () => Response.json({ mode: 'standalone', workspaceId: 'workspace-a' }))).workspaceId, 'workspace-a')
  await assert.rejects(loadConfiguration(async () => Response.json({})), /service configuration is incomplete/)
  await assert.rejects(loadConfiguration(async () => Response.json({ workspaceId: 'workspace-a' })), /service configuration is incomplete/)
  const client = createConnection(config, { storage: { ...storage(), setItem() { throw new Error('blocked') } }, drafts: storage() })
  assert.throws(() => client.savePreferences({ view: 'board' }), /storage is unavailable/)
})

it('shows a restored hub that waits, two copies of one machine and a hub catching up before the save state', () => {
  const synced = { role: 'replica', savedLocally: true, syncPending: false, hubConnected: true }
  assert.equal(syncLabel(synced), null)
  assert.equal(syncLabel({ ...synced, role: 'hub' }), null)
  assert.equal(syncLabel({ ...synced, hubConnected: false }), null)
  assert.equal(syncLabel({ ...synced, hubConnected: false, syncPending: true }), 'Waiting to replicate')
  assert.equal(syncLabel({ ...synced, savedLocally: false, syncPending: true }), null)
  assert.equal(syncLabel({ ...synced, hub: { waiting: true, reason: 'restored' } }),
    'Restored hub · waits for a member machine, or pardner client resume, before serving others')
  assert.equal(syncLabel({ ...synced, duplicateMachines: [{ machineId: 'machine-x', sessions: 2 }] }),
    'Two copies of one machine are connected · check for a running backup')
  assert.equal(hubNotice({ ...synced, duplicateMachines: [{ machineId: 'machine-x', sessions: 1 }] }), null, 'a past report with one copy left is not shown')
  assert.equal(syncLabel({ ...synced, hubRefusal: { code: 'HUB_WAITING', authenticated: false } }), null)
  assert.equal(syncLabel({ ...synced, hubRefusal: { code: 'HUB_WAITING', authenticated: true } }), 'Saved locally · the hub is catching up after a restore')
  assert.match(syncLabel({ ...synced, hubRefusal: { code: 'HANDSHAKE_VERSION' } }), /reported a version mismatch/)
})

it('replaces the startup hint with one diagnosis when the client fails to load or JavaScript is off', { timeout: 60000 }, async () => {
  const shell = await readFile(new URL('../ui-prototype/index.html', import.meta.url), 'utf8')
  // Chromium still parses <noscript> as raw text when Playwright disables JavaScript, so the JavaScript-off rule is checked in the shell itself.
  const noscript = shell.match(/<noscript><style>([^<]*)<\/style>/)?.[1] ?? ''
  assert.match(noscript, /#startup-hint\b[^{]*\{\s*display:\s*none/, 'the noscript rule hides the startup hint')
  const origin = 'http://pardner.test'
  const browser = await chromium.launch({ headless: true })
  try {
    const page = await browser.newPage()
    // Serve only the static shell; the client bundle request fails as it does when the build is missing.
    await page.route(`${origin}/**`, route => new URL(route.request().url()).pathname === '/'
      ? route.fulfill({ contentType: 'text/html', body: shell })
      : route.abort())
    await page.goto(`${origin}/`)
    await page.getByText('Pardner could not finish loading').waitFor()
    assert.equal(await page.getByText('If this page does not open').isVisible(), false, 'stale startup hint hidden after a load failure')
    await page.close()
  } finally {
    await browser.close()
  }
})

it('keeps a healthy WebSocket open on tab return and reconnects cleanly when dropped', { timeout: 60000 }, async () => {
  await withClientWorkspace(chromium, {}, async ({ page, open, client, project }) => {
    const cdp = await page.context().newCDPSession(page)
    await cdp.send('Network.enable')
    let docFetches = 0, wsCreated = 0, wsClosed = 0, recording = false
    cdp.on('Network.requestWillBeSent', ev => {
      if (recording && ev.request.url.includes('/automerge/doc')) docFetches++
    })
    cdp.on('Network.webSocketCreated', () => { if (recording) wsCreated++ })
    cdp.on('Network.webSocketClosed', () => { if (recording) wsClosed++ })

    await open()
    await page.evaluate(() => new Promise(resolve => setTimeout(resolve, 150)))

    // Returning to a tab with an OPEN WebSocket must not tear down the socket or refetch /automerge/doc.
    recording = true
    await page.evaluate(() => {
      window.dispatchEvent(new Event('focus'))
      document.dispatchEvent(new Event('visibilitychange'))
      window.dispatchEvent(new Event('online'))
    })
    await page.evaluate(() => new Promise(resolve => setTimeout(resolve, 400)))
    recording = false
    assert.equal(wsClosed, 0, 'healthy WebSocket stays open on tab return')
    assert.equal(wsCreated, 0, 'no duplicate WebSocket opened on tab return')
    assert.equal(docFetches, 0, 'no redundant /automerge/doc fetch on tab return')

    // Dropping the live socket still surfaces disconnected state and reconnects immediately on tab return.
    for (const socket of [...client.sockets]) if (socket.clientProject === project.id) socket.terminate()
    await page.getByText(/Live updates disconnected/).waitFor({ timeout: 10000 })
    recording = true
    await page.evaluate(() => {
      window.dispatchEvent(new Event('focus'))
      document.dispatchEvent(new Event('visibilitychange'))
    })
    await page.getByText(/Live updates disconnected/).waitFor({ state: 'hidden', timeout: 15000 })
    recording = false
    assert.ok(wsCreated >= 1, 'dropped WebSocket reconnects on tab return')
  })
})

it('skips redundant GET /automerge/doc on writes while WS is open and falls back when WS is closed', { timeout: 60000 }, async () => {
  await withClientWorkspace(chromium, {}, async ({ page, open, operate, client, project }) => {
    await operate('task.create', { title: 'Write lifecycle task' })
    let docFetches = 0, counting = false
    page.on('request', req => { if (counting && req.url().includes('/automerge/doc')) docFetches++ })

    await open()
    await page.getByRole('button', { name: /Write lifecycle task/ }).click()
    await page.getByLabel('Comment', { exact: true }).waitFor()

    // While WS is open, submitting a comment updates via WS document-update without calling GET /automerge/doc.
    counting = true
    await page.getByLabel('Comment', { exact: true }).fill('Live WS comment')
    await page.getByRole('button', { name: 'Add comment', exact: true }).click()
    await page.locator('article.comment').getByText('Live WS comment', { exact: true }).waitFor()
    await page.waitForFunction(() => !document.querySelector('button[disabled]')?.textContent?.includes('Add comment'))
    counting = false
    assert.equal(docFetches, 0, 'open WS write skips redundant GET /automerge/doc')

    // When WS is closed and reconnect is blocked, submitting a write falls back to GET /automerge/doc.
    await page.route('**/automerge/ws-ticket', route => route.abort('failed'))
    for (const socket of [...client.sockets]) if (socket.clientProject === project.id) socket.terminate()
    await page.getByText(/Live updates disconnected/).waitFor({ timeout: 10000 })
    docFetches = 0
    counting = true
    await page.getByLabel('Comment', { exact: true }).fill('Offline-WS fallback comment')
    await page.getByRole('button', { name: 'Add comment', exact: true }).click()
    await page.locator('article.comment').getByText('Offline-WS fallback comment', { exact: true }).waitFor()
    counting = false
    assert.ok(docFetches >= 1, 'closed WS write falls back to GET /automerge/doc')
    await page.unroute('**/automerge/ws-ticket')
  })
})
