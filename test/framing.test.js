import { it } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { chromium } from 'playwright'
import { startClient } from '../lib/client-service.js'
import { withClientWorkspace } from '../support/client-workspace.js'

it('denies framing on UI documents, assets, redirects, cached responses and errors', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'pardner-framing-'))
  const client = await startClient({ directory, port: 0 })
  try {
    const get = (path, options) => fetch(`${client.url}${path}`, { redirect: 'manual', ...options })
    const check = (response, status) => {
      assert.equal(response.status, status)
      assert.equal(response.headers.get('content-security-policy'), "frame-ancestors 'none'")
      assert.equal(response.headers.get('x-frame-options'), 'DENY')
    }
    const index = await get('/pardner/')
    check(index, 200)
    const html = await index.text()
    const assets = [...html.matchAll(/(?:src|href)="([^"]+\.(?:js|css))"/g)].map(match => match[1])
    assert.ok(assets.length > 0, 'build the UI before running this test')
    for (const asset of assets) check(await get(new URL(asset, `${client.url}/pardner/`).pathname), 200)
    check(await get('/pardner/index.html'), 200)
    check(await get('/pardner/', { method: 'HEAD' }), 200)
    check(await get('/pardner/', { headers: { 'If-None-Match': index.headers.get('etag'), 'Cache-Control': 'max-age=0' } }), 304)
    // Express writes its own content policy on the redirect; the page it leads to has the client's.
    const redirect = await get('/pardner')
    assert.deepEqual([redirect.status, redirect.headers.get('x-frame-options')], [301, 'DENY'])
    check(await get('/pardner/missing'), 404)
    check(await get('/pardner/', { headers: { Origin: 'https://hostile.example' } }), 403)
  } finally {
    await client.stop()
    await rm(directory, { recursive: true, force: true })
  }
})

it('blocks cross-origin framing while allowing the signed-in top-level UI', { timeout: 60000 }, async () => {
  await withClientWorkspace(chromium, {}, async ({ page, open, url }) => {
    const target = `${url}/pardner/`
    const attacker = createServer((_req, res) => {
      res.setHeader('Content-Type', 'text/html')
      res.end(`<iframe src="${target}"></iframe>`)
    })
    try {
      attacker.listen(0, '127.0.0.1')
      await once(attacker, 'listening')
      await open()
      await page.getByRole('button', { name: 'New task', exact: true }).waitFor()
      const blocked = page.waitForEvent('console', { predicate: message => /frame-ancestors/.test(message.text()) })
      await page.goto(`http://127.0.0.1:${attacker.address().port}/`)
      await blocked
      assert.equal(page.frames().some(frame => frame.url() === target), false)
      assert.equal(await page.frameLocator('iframe').getByRole('button', { name: 'New task', exact: true }).count(), 0)
    } finally {
      await new Promise(resolve => attacker.close(resolve))
    }
  })
})
