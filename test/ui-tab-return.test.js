import assert from 'node:assert/strict'
import { setTimeout as delay } from 'node:timers/promises'
import { chromium, webkit } from 'playwright'
import { eventually, showTaskActions, withClientReplicas, withClientWorkspace } from '../support/client-workspace.js'
import { joinApproved } from '../support/enrollment.js'
import { concurrentTests } from '../support/concurrent-tests.js'

// Each test has its own browser and board, and mostly waits for a page.
const it = concurrentTests('returning to a tab', 3)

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
 * only the messages with a board or a status. `hold()` keeps everything the service sends on the wire, in order, until `release()`.
 */
async function watch(page) {
  const seen = { connections: 0, questions: 0, boards: 0 }
  let silenced = 0, delivered = 0, holding = false, partial = 0, lost = 0
  const wire = []
  let latest
  const dropped = { doc: 0, status: 0 }
  await page.routeWebSocket(SOCKET, socket => {
    const number = ++seen.connections
    const server = socket.connectToServer()
    latest = socket
    server.onMessage(message => {
      const content = JSON.parse(message)
      if (number <= silenced || Object.keys(dropped).some(part => number <= dropped[part] && content[part])) { lost++; return }
      const deliver = () => { socket.send(message); delivered = number; if (content.changes) partial++ }
      if (holding) wire.push({ content, deliver })
      else deliver()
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
    /** How many updates named only the records that changed. */
    partial: () => partial,
    /** The board shows before its live connection opens: wait for the first message over it. */
    live: () => eventually(() => delivered === seen.connections && delivered > 0, 'the live connection did not open'),
    silence() { silenced = seen.connections },
    drop(part) { dropped[part] = seen.connections },
    close: () => latest.close(),
    keep(part) { dropped[part] = 0 },
    /** Resolves once a message was lost to `silence()` or `drop()`. */
    lost: () => eventually(() => lost > 0, 'the service sent nothing to lose'),
    hold() { holding = true },
    held: matches => eventually(() => wire.some(({ content }) => matches(content)), 'the service did not send it'),
    release() { holding = false; for (const { deliver } of wire.splice(0)) deliver() },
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
    assert.deepEqual(connection.counts(), { ...counted, questions: counted.questions + 2 },
      'three events for one return ask the open connection at the first and once more after the last, and read no board')
    assert.deepEqual(await looks(), before, 'nothing on the page changes')

    // The kept connection still delivers what others write, and a later return asks again.
    await operate('task.create', { title: 'Written after the return' })
    await page.getByRole('button', { name: 'Written after the return', exact: true }).waitFor()
    await comeBack(page)
    await eventually(() => connection.seen.questions >= counted.questions + 3, 'a second return did not ask again')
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
    assert.deepEqual(connection.counts(), { ...counted, questions: counted.questions + 2 })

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

    // The service writes machine names into the board, and boards with the old names may still be on their way: new names
    // take one new connection, and the next return keeps that one.
    renamed = true
    await comeBack(page)
    await eventually(() => connection.seen.connections === counted.connections + 1, 'new names did not take a new connection')
    await connection.live()
    const after = connection.counts()
    const answered = smallRequests(page)
    await comeBack(page)
    await answered
    await delay(1000)
    assert.deepEqual(connection.counts(), { ...after, questions: after.questions + 2 })
  })
})

it('shows new names after the project request of a return ran out of time', { timeout: 60000 }, async () => {
  await withClientWorkspace(chromium, {}, async ({ page, open }) => {
    const connection = await watch(page)
    await stopPolling(page)
    await open()
    await connection.live()
    const counted = connection.counts()
    let failing = 2
    await page.route(projectRequest, async route => {
      if (failing) { failing--; await delay(300); return route.abort('timedout') }
      const response = await route.fetch(), result = await response.json()
      result.actors[0].devices[0].name = 'Renamed laptop'
      await route.fulfill({ response, json: result })
    })
    await comeBack(page)
    await eventually(() => connection.seen.connections === counted.connections + 1, 'the new name did not take a new connection', 10000)
    assert.equal(failing, 0)
    assert.equal(await lostNotice(page).count(), 0)
  })
})

it('shows the name of a new machine when a board without it arrives during the return', { timeout: 120000 }, async () => {
  await withClientReplicas(chromium, { humans: ['Alice', 'Bob'] }, async ({ people: [alice, bob], project, newPage, newcomer }) => {
    const page = await newPage()
    const connection = await watch(page)
    await stopPolling(page)
    let polling = true
    await page.route(projectRequest, async route => { if (polling) await route.continue() })
    await bob.open(page)
    await connection.live()
    await page.getByRole('tab', { name: 'Activity', exact: true }).click()
    polling = false
    connection.hold()
    const carol = await newcomer('Carol')
    const invite = await alice.call(`/projects/${project.id}/invites`, { purpose: 'human', operationId: 'invite-carol' })
    await joinApproved({ join: body => carol.call('/join', body), approver: alice.call, invitation: invite.invitation, operationId: 'join' })
    await carol.call(`/projects/${project.id}/api/automerge/operations`, { operationId: 'by-carol', type: 'task.create', payload: { title: 'By Carol' } })
    await connection.held(({ doc }) => doc && Object.values(doc.tasks).some(task => task.title === 'By Carol'))
    await eventually(async () => (await bob.call(`/projects/${project.id}`)).actors.some(actor => actor.devices?.some(device => device.name === 'Carol’s laptop')), 'the machine did not reach Bob')
    polling = true
    const answered = page.waitForResponse(response => projectRequest(new URL(response.url())))
    await comeBack(page)
    await answered
    connection.release()
    await page.locator('.event', { hasText: 'By Carol' }).getByText('Carol’s laptop').first().waitFor({ timeout: 8000 })
    await delay(1500)
    assert.equal(await page.locator('.event', { hasText: 'By Carol' }).getByText(/· machine /).count(), 0)
  })
})

it('gives a missing board its time once, however often the person returns', { timeout: 60000 }, async () => {
  await withClientWorkspace(chromium, {}, async ({ page, open, operate }) => {
    const connection = await watch(page)
    await open()
    await connection.live()
    connection.drop('doc')
    await operate('task.create', { title: 'Never sent' })
    const missing = page.getByRole('button', { name: 'Never sent', exact: true })
    const began = Date.now()
    while (Date.now() - began < 16000 && !await missing.count()) {
      await comeBack(page)
      await delay(3000)
    }
    assert.equal(await missing.count(), 1, 'returns kept putting off the new connection')
  })
})

for (const [moment, wait] of [['while the return asks', 0], ['after the return has asked', 1000]]) it(`notices a missing board when an older one arrives ${moment}`, { timeout: 60000 }, async () => {
  await withClientWorkspace(chromium, {}, async ({ page, open, operate }) => {
    const connection = await watch(page)
    await open()
    await connection.live()
    connection.hold()
    await operate('task.create', { title: 'On its way' })
    await connection.held(({ doc }) => doc && Object.values(doc.tasks).some(task => task.title === 'On its way'))
    connection.drop('doc')
    await operate('task.create', { title: 'Lost' })
    let answer
    if (!wait) await page.route('**/automerge/status', async route => { const response = await route.fetch(); await new Promise(resolve => { answer = resolve }); await route.fulfill({ response }) }, { times: 1 })
    const status = page.waitForResponse(response => response.url().endsWith('/automerge/status'))
    await comeBack(page)
    if (wait) { await status; await delay(wait) } else await eventually(() => answer, 'the return did not ask for the status')
    connection.release()
    await page.getByRole('button', { name: 'On its way', exact: true }).waitFor()
    answer?.()
    await page.getByRole('button', { name: 'Lost', exact: true }).waitFor({ timeout: 15000 })
  })
})

it('keeps the connection when newer boards arrive after the one a return waits for', { timeout: 60000 }, async () => {
  await withClientWorkspace(chromium, {}, async ({ page, open, operate }) => {
    const connection = await watch(page)
    await open()
    await connection.live()
    const counted = connection.counts()
    // The return is told of a board that the service never sends, because it goes on to a newer one.
    await page.route('**/automerge/status', async route => {
      const response = await route.fetch()
      await route.fulfill({ response, json: { ...await response.json(), heads: ['skipped'] } })
    }, { times: 1 })
    const isStatus = message => message.url().endsWith('/automerge/status')
    let asked = 0, answered = 0
    page.on('request', request => { if (isStatus(request)) asked++ })
    page.on('response', response => { if (isStatus(response)) answered++ })
    await comeBack(page)
    // One return asks twice. Only a page still waiting for the skipped board asks a third time.
    await eventually(() => answered === 2, 'the return did not ask twice')
    await operate('task.create', { title: 'Next' })
    await page.getByRole('button', { name: 'Next', exact: true }).waitFor()
    await operate('task.create', { title: 'Last' })
    await delay(11000)
    assert.equal(asked, 2, 'a newer board ends the wait')
    assert.equal(connection.seen.connections, counted.connections)
    assert.equal(connection.seen.boards, counted.boards)
  })
})

it('keeps the connection when an edit is saved as the wait for a missing board ends', { timeout: 60000 }, async () => {
  await withClientWorkspace(chromium, {}, async ({ page, open, operate }) => {
    const connection = await watch(page)
    await open()
    await connection.live()
    const counted = connection.counts()
    // Both answers name a board the page does not show: the first when an edit overtakes it, the second when the edit's
    // board is still to be sent.
    let asked = 0
    await page.route('**/automerge/status', async route => {
      const response = await route.fetch(), status = await response.json()
      asked++
      await route.fulfill({ response, json: { ...status, heads: [`not shown ${asked}`] } })
    }, { times: 2 })
    await page.evaluate(() => window.dispatchEvent(new Event('focus')))
    await eventually(() => asked === 2, 'the page did not ask again when the wait ended')
    await delay(100)
    await operate('task.create', { title: 'Saved just then' })
    await page.getByRole('button', { name: 'Saved just then', exact: true }).waitFor()
    await delay(3000)
    assert.equal(connection.seen.connections, counted.connections)
    assert.equal(connection.seen.boards, counted.boards)
  })
})

it('uses the status of a return whose project request runs out of time', { timeout: 60000 }, async () => {
  await withClientWorkspace(chromium, {}, async ({ page, open, operate }) => {
    const connection = await watch(page)
    await stopPolling(page)
    let peers = 0
    await page.route('**/automerge/status', async route => {
      const response = await route.fetch(), status = await response.json()
      if (peers) status.syncPeers = { other: { connected: true, lastSeenAt: 1 } }
      await route.fulfill({ response, json: status })
    })
    await open()
    await connection.live()
    connection.drop('status')
    connection.drop('doc')
    peers = 1
    await operate('task.create', { title: 'Never sent' })
    await page.route(projectRequest, async route => { await delay(300); await route.abort('timedout') }, { times: 1 })
    await delay(500)
    await comeBack(page)
    await page.getByRole('button', { name: /^Project status, 1 connected computer/ }).waitFor({ timeout: 5000 })
    await page.getByRole('button', { name: 'Never sent', exact: true }).waitFor({ timeout: 15000 })
  })
})

for (const [answer, late] of [['here', false], ['still on its way', true]]) it(`asks again when the network returns just after the page took focus, with the first answer ${answer}`, { timeout: 60000 }, async () => {
  await withClientWorkspace(chromium, {}, async ({ page, open, operate }) => {
    const connection = await watch(page)
    await open()
    await connection.live()
    const report = type => page.evaluate(name => window.dispatchEvent(new Event(name)), type)
    if (late) connection.hold()
    const status = page.waitForResponse(response => response.url().endsWith('/automerge/status'))
    await report('focus')
    await status
    if (late) await connection.held(({ type }) => type === 'pong')
    connection.silence()
    await report('online')
    if (late) connection.release()
    await operate('task.create', { title: 'Missed just after' })
    await page.getByRole('button', { name: 'Missed just after', exact: true }).waitFor({ timeout: 6000 })
  })
})

for (const [order, first] of [['before', false], ['after', true]]) it(`shows the status a return asked for when an older one arrives ${order} it`, { timeout: 60000 }, async () => {
  await withClientWorkspace(chromium, {}, async ({ page, open, operate }) => {
    const connection = await watch(page)
    await stopPolling(page)
    let peers = 0
    await page.route('**/automerge/status', async route => {
      const response = await route.fetch(), status = await response.json()
      if (peers) { status.syncPeers = { other: { connected: true, lastSeenAt: 1 } }; if (!first) await delay(500) }
      await route.fulfill({ response, json: status })
    })
    await open()
    await connection.live()
    connection.hold()
    await operate('task.create', { title: 'On its way' })
    await connection.held(({ doc }) => doc && Object.values(doc.tasks).some(task => task.title === 'On its way'))
    // Any status the service sends after this one is as new as the answer, and here it would not hold the other computer.
    connection.drop('status')
    peers = 1
    const asked = page.waitForRequest(request => request.url().endsWith('/automerge/status'))
    await page.evaluate(() => window.dispatchEvent(new Event('focus')))
    await asked
    if (first) await page.getByRole('button', { name: /^Project status, 1 connected computer/ }).waitFor({ timeout: 5000 })
    connection.release()
    await page.getByRole('button', { name: /^Project status, 1 connected computer/ }).waitFor({ timeout: 5000 })
    await delay(1000)
    assert.equal(await page.getByRole('button', { name: /^Project status, 1 connected computer/ }).count(), 1)
  })
})

it('does not put the status of a return over a newer one that a refused write read', { timeout: 60000 }, async () => {
  await withClientWorkspace(chromium, {}, async ({ page, open, operate, task }) => {
    const connection = await watch(page)
    await stopPolling(page)
    let peers = 0, holding = false, held, first = true
    await page.route('**/automerge/status', async route => {
      const response = await route.fetch(), status = await response.json()
      if (peers) status.syncPeers = { other: { connected: true, lastSeenAt: 1 } }
      if (holding && first) { first = false; await new Promise(resolve => { held = resolve }) }
      await route.fulfill({ response, json: status })
    })
    const { result: { taskId } } = await operate('task.create', { title: 'Race' })
    await open()
    await connection.live()
    connection.drop('status')
    await page.getByRole('button', { name: 'Race', exact: true }).click()
    const dialog = page.getByRole('dialog', { name: 'Task details' })
    await showTaskActions(dialog)
    await dialog.getByRole('button', { name: 'Edit task', exact: true }).click()
    await dialog.getByLabel('Title', { exact: true }).fill('From this page')
    const { revisions } = await task(taskId)
    await operate('task.update', { taskId, updates: { title: 'From elsewhere' }, expectedRevisions: { title: revisions.title } })
    holding = true
    await comeBack(page)
    await eventually(() => held, 'the return did not ask for the status')
    peers = 1
    await dialog.getByRole('button', { name: 'Save changes', exact: true }).click()
    const newer = page.getByRole('button', { name: /^Project status, 1 connected computer/ })
    await newer.waitFor({ timeout: 5000 })
    held()
    await delay(1000)
    assert.equal(await newer.count(), 1)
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
    assert.deepEqual(connection.counts(), { ...counted, questions: connection.seen.questions }, 'the working connection stays')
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
    assert.deepEqual(connection.counts(), { ...counted, questions: counted.questions + 2 }, 'a busy service is not a lost connection')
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

for (const engine of [chromium, webkit]) it(`starts from a whole board when an update was lost in ${engine.name()}`, { timeout: 60000 }, async () => {
  await withClientWorkspace(engine, {}, async ({ page, open, operate }) => {
    for (let i = 0; i < 12; i++) await operate('task.create', { title: `Card ${i}` })
    const connection = await watch(page), card = title => page.getByRole('button', { name: title, exact: true })
    await open()
    await connection.live()
    await operate('task.create', { title: 'Arrived' })
    await card('Arrived').waitFor()
    await card('Card 3').waitFor()
    assert.ok(connection.partial() > 0, 'an open page is sent only what changed')
    assert.equal(connection.seen.connections, 1)

    // The next update names only its own records. Added to a board without the lost one, it would hide that one for good.
    connection.drop('doc')
    await operate('task.create', { title: 'Lost' })
    await connection.lost()
    assert.equal(await card('Lost').count(), 0)
    connection.keep('doc')
    await operate('task.create', { title: 'Later' })
    await card('Lost').waitFor()
    await card('Later').waitFor()
    // The cards show before the new connection opens, and the notice goes when it does.
    await lostNotice(page).waitFor({ state: 'detached' })
    assert.equal(connection.seen.connections, 2)

    // Updates that never follow would otherwise make the page reconnect about every second.
    const partial = connection.partial()
    await operate('task.create', { title: 'Sent whole' })
    await card('Sent whole').waitFor()
    assert.equal(connection.partial(), partial, 'the new connection is sent whole boards')
    assert.equal(connection.seen.connections, 2)

    connection.silence()
    await comeBack(page)
    await eventually(() => connection.seen.connections === 3, 'the silent connection was not replaced')
    await connection.live()
    await operate('task.create', { title: 'Still sent whole' })
    await card('Still sent whole').waitFor()
    assert.equal(connection.partial(), partial, 'and so is every one after it')
  })
})

/** Opens a task of a small board and returns what the tests of the person's own changes use. */
async function ownChanges({ page, open, operate }) {
  for (let i = 0; i < 6; i++) await operate('task.create', { title: `Card ${i}` })
  const connection = await watch(page)
  await open()
  await connection.live()
  await page.getByRole('button', { name: 'Card 3', exact: true }).click()
  const panel = page.getByRole('dialog', { name: 'Task details' })
  await showTaskActions(panel)
  const edit = panel.getByRole('button', { name: 'Edit task', exact: true })
  const shown = text => panel.getByText(text, { exact: true })
  const add = async text => {
    await panel.getByLabel('Comment', { exact: true }).fill(text)
    await panel.getByRole('button', { name: 'Add comment', exact: true }).click()
  }
  // The card shows the board itself. The open task reads its comments again a moment after the board moves.
  // Its button is also named after who has the task open.
  const card = title => page.locator('.task-card strong').getByText(title, { exact: true })
  const rename = async title => {
    await edit.click()
    await panel.getByLabel('Title', { exact: true }).fill(title)
    await panel.getByRole('button', { name: 'Save changes', exact: true }).click()
  }
  const unlocked = () => eventually(() => edit.isEnabled(), 'the controls stayed locked')
  return { connection, panel, edit, shown, add, card, rename, unlocked }
}

for (const engine of [chromium, webkit]) it(`shows your own change over the connection, and replaces one that does not bring it, in ${engine.name()}`, { timeout: 60000 }, async () => {
  await withClientWorkspace(engine, {}, async ({ page, open, operate }) => {
    const { connection, shown, add, unlocked } = await ownChanges({ page, open, operate })
    const counted = connection.counts()
    await add('Over the connection')
    await shown('Over the connection').waitFor()
    await unlocked()
    assert.deepEqual(connection.counts(), counted, 'the whole board is not read again')

    // The connection stays open and brings nothing: the page reads the board, then takes a new connection.
    const replaced = async (text, connections) => {
      connection.silence()
      await add(text)
      await eventually(() => connection.seen.connections === connections, 'the page kept the connection that stopped')
      await connection.live()
      await shown(text).waitFor()
      await unlocked()
    }
    await replaced('Without the connection', counted.connections + 1)
    assert.ok(connection.seen.boards > counted.boards)
    // Also when that read fails.
    await page.route('**/automerge/doc', route => route.fulfill({ status: 503, contentType: 'application/json', body: '{"error":"Busy"}' }), { times: 1 })
    await replaced('Without the connection or the read', counted.connections + 2)
    await operate('task.create', { title: 'Written later' })
    await page.getByRole('button', { name: 'Written later', exact: true }).waitFor()
  })
})

it('keeps the controls locked until your own change shows, also when the page reconnects meanwhile', { timeout: 60000 }, async () => {
  await withClientWorkspace(chromium, {}, async ({ page, open, operate }) => {
    const { connection, panel, edit, card, rename, unlocked } = await ownChanges({ page, open, operate })
    // The read for the change waits here, and so do those of the connections that are started after it.
    const own = Promise.withResolvers(), others = Promise.withResolvers()
    let started = 0
    await page.route('**/automerge/doc', async route => {
      await (started++ ? others : own).promise
      await route.continue()
    })
    connection.silence()
    const saved = page.waitForResponse('**/automerge/operations')
    await rename('Saved as it closed')
    await saved
    connection.close()
    await eventually(() => started === 1, 'the page did not read the board for the change')
    await eventually(() => started === 2, 'the page did not reconnect by itself')
    await page.evaluate(() => window.dispatchEvent(new Event('focus')))
    await eventually(() => started === 3, 'the return did not start another connection')
    // The editor closes once the service has the change, before the board shows it.
    await showTaskActions(panel)
    assert.equal(await edit.isEnabled(), false)
    own.resolve()
    await unlocked()
    assert.equal(await card('Saved as it closed').count(), 1)
    others.resolve()
    await lostNotice(page).waitFor({ state: 'detached' })
  })
})

it('keeps Retry until the board shows the change it saved', { timeout: 60000 }, async () => {
  await withClientWorkspace(chromium, {}, async ({ page, open, operate }) => {
    const { connection, card, rename } = await ownChanges({ page, open, operate })
    await page.route('**/automerge/operations', route => route.abort(), { times: 1 })
    await rename('Saved by the retry')
    const retry = page.getByRole('button', { name: 'Retry saved request', exact: true })
    await retry.waitFor()
    connection.hold()
    const saved = page.waitForResponse('**/automerge/operations')
    await retry.click()
    await saved
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))))
    assert.equal(await retry.isVisible(), true)
    assert.equal(await card('Saved by the retry').count(), 0)
    connection.release()
    await retry.waitFor({ state: 'hidden' })
    assert.equal(await card('Saved by the retry').count(), 1)
  })
})
