import { it } from 'node:test'
import assert from 'node:assert/strict'
import { setTimeout as delay } from 'node:timers/promises'
import { chromium, webkit } from 'playwright'
import { eventually, withClientReplicas, withClientWorkspace } from '../support/client-workspace.js'

const SOCKET = /\/projects\/[^/]+\/ws\?/
const projectRequest = url => /^\/pardner\/client\/v1\/projects\/[^/]+$/.test(url.pathname)

/** Leaving the tab and returning, as the browser reports it: the page shows again, then takes focus, and here the network returns too. */
const comeBack = page => page.evaluate(() => {
  Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'hidden' })
  document.dispatchEvent(new Event('visibilitychange'))
  delete document.visibilityState
  document.dispatchEvent(new Event('visibilitychange'))
  window.dispatchEvent(new Event('focus'))
  window.dispatchEvent(new Event('online'))
})

/**
 * Counts what `page` asks for: connections opened, questions asked over them and whole boards read over HTTP.
 * `silence()` makes the open connection carry nothing either way without closing it; `drop('doc')` or `drop('status')` loses
 * only the messages with a board or a status.
 */
async function watch(page) {
  const seen = { connections: 0, questions: 0, boards: 0 }
  let silenced = 0, delivered = 0
  const dropped = { doc: 0, status: 0 }
  await page.routeWebSocket(SOCKET, socket => {
    const number = ++seen.connections
    const server = socket.connectToServer()
    server.onMessage(message => {
      const content = JSON.parse(message)
      if (number <= silenced || Object.keys(dropped).some(part => number <= dropped[part] && content[part])) return
      socket.send(message)
      delivered = number
    })
    socket.onMessage(message => {
      if (JSON.parse(message).type === 'ping') seen.questions++
      if (number > silenced) server.send(message)
    })
  })
  page.on('request', request => { if (request.url().endsWith('/automerge/doc')) seen.boards++ })
  return {
    seen,
    counts: () => ({ ...seen }),
    /** The board shows before its live connection opens: wait for the first message over it. */
    live: () => eventually(() => delivered === seen.connections && delivered > 0, 'the live connection did not open'),
    silence() { silenced = seen.connections },
    drop(part) { dropped[part] = seen.connections },
  }
}

/** Resolves once the page has re-read the project and its status, which every return does. */
const smallRequests = page => Promise.all([
  page.waitForResponse(response => projectRequest(new URL(response.url()))),
  page.waitForResponse(response => response.url().endsWith('/automerge/status')),
])

/** Keeps every project request open that starts before `later()`; `release()` lets those end with `finish`. */
async function holdProject(page, finish = route => route.continue()) {
  let holding = true, held = 0, release
  const released = new Promise(resolve => { release = resolve })
  await page.route(projectRequest, async route => {
    if (!holding) return route.continue()
    held++
    await released
    await finish(route)
  })
  return { started: () => eventually(() => held > 0, 'the return did not ask for the project'), later() { holding = false }, release }
}

/** The page's notice that it lost its connection, by the button only that notice has. */
const lostNotice = page => page.getByRole('button', { name: 'Retry connection', exact: true })

/** The page's own 5 s polling would notice a lost session or a removal too: leave it unanswered, so only the return can. */
const stopPolling = page => page.route(/\/(presence|join-requests|share)$/, () => {})

for (const engine of [chromium, webkit]) it(`keeps a working connection when the person returns to the tab in ${engine.name()}`, { timeout: 60000 }, async () => {
  await withClientWorkspace(engine, {}, async ({ page, open, operate }) => {
    for (let i = 0; i < 25; i++) await operate('task.create', { title: `Card ${i}` })
    const connection = await watch(page)
    await open()
    await connection.live()
    await page.getByRole('button', { name: 'Card 3', exact: true }).click()
    const draft = page.getByRole('dialog', { name: 'Task details' }).getByLabel('Comment', { exact: true })
    await draft.fill('Half a thought')
    // The person's own presence on this task arrives with the next poll; let it land before comparing.
    await page.getByRole('dialog', { name: 'Task details' }).getByText('Here now', { exact: true }).waitFor()
    const looks = () => page.evaluate(() => ({
      focus: document.activeElement?.tagName, typed: document.activeElement?.value,
      scrolled: [...document.querySelectorAll('*')].filter(node => node.scrollTop || node.scrollLeft).map(node => [node.className, node.scrollTop, node.scrollLeft]),
      text: document.body.innerText,
    }))
    await page.evaluate(() => { for (const node of document.querySelectorAll('*')) if (node.scrollHeight > node.clientHeight + 40) node.scrollTop = 30 })
    const before = await looks(), counted = connection.counts()

    const answered = smallRequests(page)
    await comeBack(page)
    await answered
    await delay(2500)
    assert.deepEqual(connection.counts(), { ...counted, questions: counted.questions + 1 },
      'three events for one return ask the open connection once, and read no board')
    assert.deepEqual(await looks(), before, 'nothing on the page changes')

    // The kept connection still delivers what others write, and a later return asks again.
    await operate('task.create', { title: 'Written after the return' })
    await page.getByRole('button', { name: 'Written after the return', exact: true }).waitFor()
    await comeBack(page)
    await eventually(() => connection.seen.questions === counted.questions + 2, 'a second return did not ask again')
    assert.equal(connection.seen.connections, counted.connections)
  })
})

for (const engine of [chromium, webkit]) it(`replaces a connection that no longer answers when the person returns in ${engine.name()}`, { timeout: 60000 }, async () => {
  await withClientWorkspace(engine, {}, async ({ page, open, operate }) => {
    const connection = await watch(page)
    await open()
    await connection.live()
    const counted = connection.counts()
    connection.silence()
    await operate('task.create', { title: 'Missed while away' })
    const missed = page.getByRole('button', { name: 'Missed while away', exact: true })
    await delay(1000)
    assert.equal(await missed.count(), 0, 'the silent connection delivers nothing')

    await comeBack(page)
    await missed.waitFor({ timeout: 8000 })
    await eventually(() => connection.seen.connections === counted.connections + 1, 'no new connection was opened')
    assert.equal(await lostNotice(page).count(), 0)
    await operate('task.create', { title: 'Seen on the new connection' })
    await page.getByRole('button', { name: 'Seen on the new connection', exact: true }).waitFor()
  })
})

for (const engine of [chromium, webkit]) it(`asks again when the person returns before the last return is finished in ${engine.name()}`, { timeout: 60000 }, async () => {
  await withClientWorkspace(engine, {}, async ({ page, open, operate }) => {
    const connection = await watch(page)
    await stopPolling(page)
    await open()
    await connection.live()
    const counted = connection.counts()
    const project = await holdProject(page)
    const status = page.waitForResponse(response => response.url().endsWith('/automerge/status'))
    await comeBack(page)
    await Promise.all([status, project.started()])
    await delay(1000)
    assert.deepEqual(connection.counts(), { ...counted, questions: counted.questions + 1 })

    // The connection has answered that return. Now it dies without closing, and the person returns again.
    connection.silence()
    project.later()
    await operate('task.create', { title: 'Missed between two returns' })
    await comeBack(page)
    await page.getByRole('button', { name: 'Missed between two returns', exact: true }).waitFor({ timeout: 6000 })
    assert.equal(connection.seen.connections, counted.connections + 1)
    assert.equal(await lostNotice(page).count(), 0)
    project.release()
  })
})

it('reads the board again when the connection answers but a newer board never arrives', { timeout: 60000 }, async () => {
  await withClientWorkspace(chromium, {}, async ({ page, open, operate }) => {
    const connection = await watch(page)
    await open()
    await connection.live()
    const counted = connection.counts()
    connection.drop('doc')
    await operate('task.create', { title: 'Never sent' })
    await comeBack(page)
    await page.getByRole('button', { name: 'Never sent', exact: true }).waitFor({ timeout: 20000 })
    assert.equal(connection.seen.connections, counted.connections + 1)
  })
})

for (const engine of [chromium, webkit]) it(`notices an ended browser session when the person returns in ${engine.name()}`, { timeout: 60000 }, async () => {
  await withClientWorkspace(engine, {}, async ({ page, open, client }) => {
    const connection = await watch(page)
    await stopPolling(page)
    await open()
    await connection.live()
    client.registry.update(state => { for (const session of Object.values(state.sessions)) session.revoked = true })
    await comeBack(page)
    await page.getByText('This browser isn’t signed in to your local Pardner client.').waitFor({ timeout: 5000 })
    assert.equal(connection.seen.connections, 1)
  })
})

it('notices a removal when the removed person returns', { timeout: 120000 }, async () => {
  await withClientReplicas(chromium, { humans: ['Alice', 'Bob'] }, async ({ people: [alice, bob], project, newPage }) => {
    const page = await newPage()
    const connection = await watch(page)
    await stopPolling(page)
    // The page's own 15 s project poll waits too, so nothing but the return can tell this page.
    let polling = true
    await page.route(projectRequest, async route => { if (polling) await route.continue() })
    await bob.open(page)
    await connection.live()
    polling = false
    await alice.call(`/projects/${project.id}/revoke`, { kind: 'member', id: bob.client.registry.read().identity.id, operationId: 'remove-bob' })
    await delay(1000)
    const heading = page.getByRole('heading', { name: 'You were removed from “Shared board”' })
    assert.equal(await heading.count(), 0)
    assert.equal(connection.seen.connections, 1, 'the connection is still the first one')
    polling = true
    await comeBack(page)
    await heading.waitFor({ timeout: 10000 })
  })
})

for (const engine of [chromium, webkit]) it(`reconnects at once when the person returns while a retry is waiting in ${engine.name()}`, { timeout: 60000 }, async () => {
  await withClientWorkspace(engine, {}, async ({ page, open, operate }) => {
    const connection = await watch(page)
    await open()
    await connection.live()
    // Refuse new connections, so the page waits longer and longer between its own retries.
    let refused = 0, refusing = true
    await page.route('**/automerge/ws-ticket', route => (refusing
      ? (refused++, route.fulfill({ status: 503, contentType: 'application/json', body: JSON.stringify({ code: 'SERVICE_STOPPING', error: 'The service is stopping' }) }))
      : route.continue()))
    connection.silence()
    await comeBack(page)
    await eventually(() => refused === 4, 'the page did not keep retrying')
    assert.equal(await lostNotice(page).count(), 1)
    refusing = false
    await operate('task.create', { title: 'Written while disconnected' })
    // The next retry of its own is 8 s away.
    const began = Date.now()
    await comeBack(page)
    await page.getByRole('button', { name: 'Written while disconnected', exact: true }).waitFor({ timeout: 5000 })
    await eventually(() => connection.seen.connections === 2, 'the return did not reconnect', 5000)
    assert.ok(Date.now() - began < 5000)
    await eventually(async () => await lostNotice(page).count() === 0, 'the notice stayed after reconnecting')
  })
})

it('refreshes the status line and the names of machines when the connection stays open', { timeout: 60000 }, async () => {
  await withClientWorkspace(chromium, {}, async ({ page, open }) => {
    const connection = await watch(page)
    let peers = 0, renamed = false
    // The hub does not announce which machines are connected; the page learns it from a status it asks for.
    await page.route('**/automerge/status', async route => {
      const response = await route.fetch(), status = await response.json()
      if (peers) status.syncPeers = { other: { connected: true, lastSeenAt: 1 } }
      await route.fulfill({ response, json: status })
    })
    await page.route(projectRequest, async route => {
      const response = await route.fetch(), result = await response.json()
      if (renamed) result.actors[0].devices[0].name = 'Renamed laptop'
      await route.fulfill({ response, json: result })
    })
    await open()
    await connection.live()
    const counted = connection.counts()
    peers = 1
    // The service may send a status for another reason at any moment: only the one this return asks for may count.
    connection.drop('status')
    await comeBack(page)
    await page.getByRole('button', { name: /^Project status, 1 connected computer/ }).waitFor({ timeout: 5000 })
    assert.equal(connection.seen.boards, counted.boards)

    // The service writes machine names into the board, so new names need the board, once, over the same connection.
    renamed = true
    await comeBack(page)
    await eventually(() => connection.seen.boards === counted.boards + 1, 'the board was not read again for the new name')
    await delay(500)
    const answered = smallRequests(page)
    await comeBack(page)
    await answered
    await delay(500)
    assert.equal(connection.seen.boards, counted.boards + 1)
    assert.equal(connection.seen.connections, counted.connections)
  })
})

for (const [ending, finish] of [
  ['answer', route => route.continue()],
  // What a page sees when the time for a request ends in the middle of its answer.
  ['cut off answer', route => route.fulfill({ status: 200, contentType: 'application/json', body: '{"project":' })],
]) it(`does not let the late ${ending} to one return undo what a later one showed`, { timeout: 60000 }, async () => {
  await withClientWorkspace(chromium, {}, async ({ page, open }) => {
    const connection = await watch(page)
    await stopPolling(page)
    let peers = 0
    await page.route('**/automerge/status', async route => {
      const response = await route.fetch(), status = await response.json()
      status.syncPeers = Object.fromEntries(Array.from({ length: peers }, (_, i) => [`other${i}`, { connected: true, lastSeenAt: 1 }]))
      await route.fulfill({ response, json: status })
    })
    await open()
    await connection.live()
    const counted = connection.counts()
    connection.drop('status')
    const project = await holdProject(page, finish)
    peers = 1
    const status = page.waitForResponse(response => response.url().endsWith('/automerge/status'))
    await comeBack(page)
    await Promise.all([status, project.started()])
    peers = 2
    project.later()
    await comeBack(page)
    const newer = page.getByRole('button', { name: /^Project status, 2 connected computers/ })
    await newer.waitFor({ timeout: 5000 })
    const late = page.waitForResponse(response => projectRequest(new URL(response.url())))
    project.release()
    await late
    await delay(1000)
    assert.equal(await newer.count(), 1)
    assert.equal(await lostNotice(page).count(), 0)
    assert.deepEqual(connection.counts(), { ...counted, questions: counted.questions + 2 }, 'the working connection stays')
  })
})

it('keeps an answering connection when a small request runs out of time, and reports a service that answers nothing', { timeout: 60000 }, async () => {
  await withClientWorkspace(chromium, {}, async ({ page, open }) => {
    const connection = await watch(page)
    await stopPolling(page)
    await open()
    await connection.live()
    const counted = connection.counts()
    await page.route(projectRequest, async route => { await delay(300); await route.abort('timedout') })
    await comeBack(page)
    await delay(1500)
    assert.deepEqual(connection.counts(), { ...counted, questions: counted.questions + 1 }, 'a busy service is not a lost connection')
    assert.equal(await lostNotice(page).count(), 0)

    connection.silence()
    await comeBack(page)
    await lostNotice(page).waitFor({ timeout: 5000 })
    await page.getByText('The local Pardner client did not respond.', { exact: false }).waitFor()
    await page.unroute(projectRequest)
    await comeBack(page)
    await eventually(async () => await lostNotice(page).count() === 0, 'the page did not recover once the service answered')
  })
})
