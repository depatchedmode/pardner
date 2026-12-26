import { it } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { chromium } from 'playwright'
import { withStartedServer, httpUrl, TEST_TOKEN } from '../support/resources.js'
import { withClientWorkspace } from '../support/client-workspace.js'

it('denies framing on UI documents, assets, redirects, cached responses and errors', async () => {
  await withStartedServer({}, async server => {
    const get = (path, options) => fetch(httpUrl(server, path), { redirect: 'manual', ...options })
    const check = (response, status) => {
      assert.equal(response.status, status)
      assert.match(response.headers.get('content-security-policy'), /(?:^|;\s*)frame-ancestors 'none'(?:;|$)/)
      assert.equal(response.headers.get('x-frame-options'), 'DENY')
    }
    const index = await get('/pardner/')
    check(index, 200)
    assert.equal(index.headers.get('cache-control'), 'no-cache')
    const html = await index.text()
    const assets = [...html.matchAll(/(?:src|href)="([^"]+\.(?:js|css))"/g)].map(match => match[1])
    assert.ok(assets.length > 0, 'build the UI before running this test')
    for (const asset of assets) {
      const response = await get(new URL(asset, httpUrl(server, '/pardner/')).pathname)
      check(response, 200)
      if (asset.includes('/assets/')) assert.equal(response.headers.get('cache-control'), 'public, max-age=31536000, immutable')
    }
    const indexHtml = await get('/pardner/index.html')
    check(indexHtml, 200)
    assert.equal(indexHtml.headers.get('cache-control'), 'no-cache')
    const config = await get('/pardner/config')
    check(config, 200)
    assert.equal(config.headers.get('cache-control'), 'no-store')
    check(await get('/pardner/', { method: 'HEAD' }), 200)
    check(await get('/pardner/', { headers: { 'If-None-Match': index.headers.get('etag'), 'Cache-Control': 'max-age=0' } }), 304)
    check(await get('/pardner'), 301)
    check(await get('/pardner/missing'), 401)
    check(await get('/pardner/missing', { headers: { Authorization: `Bearer ${TEST_TOKEN}` } }), 404)
    check(await get('/pardner/', { headers: { Origin: 'https://hostile.example' } }), 403)
    check(await get('/pardner/config', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{' }), 400)
  })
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
