import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { createServer } from 'node:http'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { promisify } from 'node:util'
import { chromium, webkit } from 'playwright'
import { bootstrapPath, createClientApi, projectConfiguration, takeBootstrapGrant } from '../ui-prototype/src/client-api.js'
import { createConnection } from '../ui-prototype/src/connection.js'
import { collectPageErrors, sameComputerRoute, showTaskActions, withClientWorkspace } from '../support/client-workspace.js'
import { fakeTunnel, holdAdvertisedPort } from '../support/fake-tunnel.js'
import { joinApproved } from '../support/enrollment.js'
import { NetworkGate } from '../support/acceptance/network-gate.js'
import { buildOffer, encodeInvitation } from '../lib/enrollment.js'
import { generateMachineKey } from '../lib/machine-key.js'
import { invitationPrompt } from '../lib/onboarding-invitation.js'
import { startPoll } from '../ui-prototype/src/poll.js'
import { createPresenceReporter, focusByTask, presenceIndex, sortParticipants } from '../ui-prototype/src/presence.js'

const run = promisify(execFile)

// Tests with their own browser, clients and hub mostly wait for a page, so the end of this file runs them a few at a time.
// One that changes what they share, such as a timer or `process.env`, stays on `it`.
const besides = []
const beside = (...given) => { besides.push(given) }
const CLIENT_API = '/pardner/client/v1'

function storage() {
  const values = new Map()
  return { getItem: key => values.get(key) ?? null, setItem: (key, value) => values.set(key, value), removeItem: key => values.delete(key), values }
}

// Deterministic timers and monotonic clock for presence reporting.
function clock() {
  let now = 0, next = 1
  const timers = new Map()
  const settle = async () => { for (let index = 0; index < 20; index++) await new Promise(resolve => setImmediate(resolve)) }
  return {
    now: () => now,
    setTimer: (callback, delay) => { const id = next++; timers.set(id, { at: now + delay, callback }); return id },
    clearTimer: id => timers.delete(id),
    async advance(ms) {
      const end = now + ms
      await settle()
      for (;;) {
        const due = [...timers.entries()].filter(([, timer]) => timer.at <= end).sort((a, b) => a[1].at - b[1].at)[0]
        if (!due) break
        timers.delete(due[0])
        now = Math.max(now, due[1].at)
        due[1].callback()
        await settle()
      }
      now = end
      await settle()
    },
  }
}

function fakePresenceApi() {
  const calls = []
  let sessions = 0
  const api = {
    calls, expire: new Set(),
    startSession: async (projectId, input) => { calls.push(['start', projectId, input]); return { sessionId: `s${++sessions}`, ttlMs: 45000 } },
    report: async (projectId, sessionId, input) => {
      calls.push(['report', sessionId, input])
      if (api.expire.has(sessionId)) throw Object.assign(new Error('expired'), { code: 'SESSION_EXPIRED' })
      return { sessionId, seq: input.seq }
    },
    endSession: async (projectId, sessionId) => { calls.push(['end', sessionId]); return { ended: true } },
  }
  return api
}

it('clears a bootstrap grant from the fragment while keeping other fragment state', () => {
  const replaced = []
  const history = { replaceState: (_state, _title, url) => replaced.push(url) }
  assert.equal(takeBootstrapGrant({ hash: '#grant=abc123&view=board', pathname: '/pardner/', search: '?x=1' }, history), 'abc123')
  assert.deepEqual(replaced, ['/pardner/?x=1#view=board'])
  assert.equal(takeBootstrapGrant({ hash: '#grant=only', pathname: '/pardner/', search: '' }, history), 'only')
  assert.equal(replaced.at(-1), '/pardner/')
  assert.equal(takeBootstrapGrant({ hash: '#view=board', pathname: '/pardner/', search: '' }, history), null)
  assert.equal(replaced.length, 2, 'a fragment without a grant is left in place')
})

it('calls the client API with the session cookie only and preserves backend error codes', async () => {
  const requests = []
  const api = createClientApi({ mode: 'client', clientApiBase: CLIENT_API }, { fetcher: async (url, init) => {
    requests.push({ url, ...init })
    if (url.endsWith('/session?wait=no')) return Response.json({ code: 'AUTH_REQUIRED', error: 'Open Pardner through client up' }, { status: 401 })
    if (url.endsWith('/report')) return new Response('', { status: 410 })
    return Response.json({ ok: true })
  } })
  await assert.rejects(api.session(), { code: 'AUTH_REQUIRED', status: 401 })
  await api.bootstrap('grant-value')
  await assert.rejects(api.report('project a', 'session/1', { seq: 1, active: false, focusTaskIds: [] }), { status: 410 })
  await api.endSession('p', 's')
  assert.equal(requests[1].url, `${CLIENT_API}/bootstrap`)
  assert.deepEqual(JSON.parse(requests[1].body), { grant: 'grant-value' })
  assert.equal(requests[2].url, `${CLIENT_API}/projects/project%20a/sessions/session%2F1/report`)
  assert.equal(requests[3].keepalive, true)
  for (const request of requests) {
    assert.equal(request.credentials, 'same-origin')
    assert.equal(request.headers.Authorization, undefined)
  }
  assert.equal(bootstrapPath({ clientApiBase: CLIENT_API, bootstrapPath: '/bootstrap' }), '/bootstrap')
  assert.equal(bootstrapPath({ clientApiBase: CLIENT_API, bootstrapPath: '//elsewhere.example/x' }), `${CLIENT_API}/bootstrap`)
})

it('gives up a request after its time or when its reader leaves, in a browser without AbortSignal.any', async t => {
  const { any } = AbortSignal
  AbortSignal.any = undefined
  t.after(() => { AbortSignal.any = any })
  const signals = []
  const api = createClientApi({ mode: 'client', clientApiBase: CLIENT_API }, { fetcher: (url, { signal }) => new Promise((_resolve, reject) => {
    signals.push(signal)
    if (signal.aborted) reject(signal.reason); else signal.addEventListener('abort', () => reject(signal.reason))
  }) })
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const leaving = new AbortController()
  const timed = assert.rejects(api.project('p', { signal: leaving.signal }), { code: 'CLIENT_UNREACHABLE' })
  t.mock.timers.tick(9999)
  assert.equal(signals[0].aborted, false)
  t.mock.timers.tick(1)
  await timed
  assert.equal(signals[0].reason.name, 'TimeoutError')
  const left = assert.rejects(api.presence('p', { signal: leaving.signal }), { code: 'CLIENT_UNREACHABLE' })
  leaving.abort()
  await left
  await assert.rejects(api.joinRequests('p', { signal: leaving.signal }), { code: 'CLIENT_UNREACHABLE' })
})

it('keeps session-authenticated drafts and retries bound to project and Actor without token storage', async () => {
  const local = storage(), drafts = storage()
  let sent
  const fetcher = async (url, init) => { sent = { url, ...init }; return Response.json({ code: 'AUTH_REQUIRED', error: 'no' }, { status: 401 }) }
  const project = { id: 'project-a', apiBase: `${CLIENT_API}/projects/project-a/api`, wsPath: `${CLIENT_API}/projects/project-a/ws`, actorId: 'actor-alice' }
  const alice = createConnection(projectConfiguration(project), { storage: local, drafts, fetcher })
  const bobHere = createConnection(projectConfiguration({ ...project, actorId: 'actor-bob' }), { storage: local, drafts, fetcher })
  const otherProject = createConnection(projectConfiguration({ ...project, id: 'project-b' }), { storage: local, drafts, fetcher })
  alice.saveDraft('task-1', { fields: { title: 'Old' }, revisions: { title: ['r1'] }, edited: { title: 'Mine' } })
  alice.savePending({ operationId: 'op-1' })
  assert.equal(alice.draft('task-1').edited.title, 'Mine')
  assert.equal(bobHere.draft('task-1'), null)
  assert.equal(otherProject.draft('task-1'), null)
  assert.equal(otherProject.pending(), null)
  alice.savePreferences({ view: 'board' })
  assert.equal([...local.values.keys()].some(key => key.endsWith(':credential')), false)
  await assert.rejects(alice.request('/automerge/doc'), { code: 'AUTH_REQUIRED' })
  assert.equal(sent.headers.Authorization, undefined)
  assert.equal(sent.headers['X-Pardner-Workspace'], 'project-a')
  assert.equal(sent.credentials, 'same-origin')
  assert.equal(alice.pending().operationId, 'op-1', 'an uncertain request survives an authentication failure')
})

it('reports browser activity only after real interaction and ends the activity lease with the idle window', async () => {
  const time = clock(), api = fakePresenceApi()
  let visible = true
  const reporter = createPresenceReporter({ api, projectId: 'p', now: time.now, setTimer: time.setTimer,
    clearTimer: time.clearTimer, visible: () => visible })
  reporter.start()
  await time.advance(0)
  assert.deepEqual(api.calls.slice(0, 2), [['start', 'p', { kind: 'browser' }],
    ['report', 's1', { seq: 1, active: false, focusTaskIds: [] }]], 'opening the board is idle, not activity')
  await time.advance(5000)
  reporter.interaction()
  reporter.setFocus(['task-1', 'task-1'])
  await time.advance(1000)
  assert.deepEqual(api.calls.at(-1), ['report', 's1', { seq: 2, active: true, activeForMs: 120000, focusTaskIds: ['task-1'] }],
    'interaction and focus coalesce into one report')
  await time.advance(15000)
  assert.deepEqual(api.calls.at(-1)[2], { seq: 3, active: true, activeForMs: 105000, focusTaskIds: ['task-1'] },
    'a heartbeat never extends activity past the last interaction')
  await time.advance(120000)
  assert.equal(api.calls.at(-1)[2].active, false)
  visible = false
  reporter.interaction()
  await time.advance(15000)
  assert.equal(api.calls.at(-1)[2].active, false, 'a hidden page is not active')
  await reporter.stop()
  assert.deepEqual(api.calls.at(-1), ['end', 's1'])
})

it('starts a fresh presence session after expiry instead of resurrecting the old one', async () => {
  const time = clock(), api = fakePresenceApi()
  const reporter = createPresenceReporter({ api, projectId: 'p', now: time.now, setTimer: time.setTimer, clearTimer: time.clearTimer, visible: () => true })
  reporter.start()
  await time.advance(0)
  api.expire.add('s1')
  await time.advance(15000)
  await time.advance(1000)
  const starts = api.calls.filter(call => call[0] === 'start')
  assert.equal(starts.length, 2)
  const reports = api.calls.filter(call => call[0] === 'report')
  assert.deepEqual(reports.at(-1).slice(0, 2), ['report', 's2'])
  assert.equal(reports.at(-1)[2].seq, 1, 'a new session restarts its sequence')
  assert.equal(reports.filter(call => call[1] === 's1').length, 2, 'the expired session is not reported again')
  await reporter.stop()
})

it('indexes presence snapshots, treats absent Actors as offline, and deduplicates task focus', () => {
  const index = presenceIndex({ actors: [
    { actorId: 'alpha', state: 'active', focusTaskIds: ['t1', 't2'], sessions: [{ sessionId: 'a', focusTaskIds: ['t1'] }, { sessionId: 'b', focusTaskIds: ['t1', 't2'] }] },
    { actorId: 'bob', state: 'idle', focusTaskIds: ['t1'], sessions: [] },
  ] })
  assert.deepEqual(focusByTask(index), { t1: ['alpha', 'bob'], t2: ['alpha'] })
  const actors = [{ id: 'carol', displayName: 'Carol' }, { id: 'bob', displayName: 'Bob' }, { id: 'alpha', displayName: 'Alpha' }]
  assert.deepEqual(sortParticipants(actors, index).map(actor => actor.id), ['alpha', 'bob', 'carol'])
  assert.equal(index.has('carol'), false)
})

// Both engines exercise the real local client service.
const peopleDialog = page => page.getByRole('dialog', { name: 'People', exact: true })
async function openPeople(page) {
  await page.getByRole('button', { name: /^People(?:,|$)/ }).click()
  return peopleDialog(page)
}

async function openPerson(people, name) {
  const row = people.locator('.member-list > li').filter({
    has: people.page().locator('.member-name').filter({ hasText: new RegExp(`^${RegExp.escape(name)}(?: \\(you\\))?$`) }),
  })
  await row.locator('summary').click()
  return row
}

const serviceModule = new URL('../lib/client-service.js', import.meta.url)

async function gitProfile(name) {
  const directory = await mkdtemp(join(tmpdir(), `pardner-git-${name.toLowerCase()}-`))
  await run('git', ['init', '-q'], { cwd: directory })
  await run('git', ['config', 'user.name', name], { cwd: directory })
  await run('git', ['config', 'user.email', `${name.toLowerCase()}@example.test`], { cwd: directory })
  return directory
}

// `route: false` stands for a client started without --public-url; `gate` advertises that gate as this client's address.
async function person(t, startClient, name, agent, { route = true, tunnel, gate } = {}) {
  const directory = await mkdtemp(join(tmpdir(), `pardner-ui-${name.toLowerCase()}-`))
  const gitDirectory = await gitProfile(name)
  const client = await startClient({ directory, ...(gate ? { port: 0, publicUrl: gate.httpUrl } : route ? await sameComputerRoute() : { port: 0 }), deviceName: `${name}’s laptop`, gitDirectory, setupAgent: agent, tunnel })
  t.after(async () => {
    await client.stop()
    await rm(directory, { recursive: true, force: true })
    await rm(gitDirectory, { recursive: true, force: true })
  })
  if (tunnel) await holdAdvertisedPort(client)
  const call = async (path, body, token = client.registry.read().operatorToken) => {
    const response = await fetch(`${client.url}${CLIENT_API}${path}`, { method: body === undefined ? 'GET' : 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }) })
    const result = await response.json()
    assert.equal(response.ok, true, `${path}: ${JSON.stringify(result)}`)
    return result
  }
  return { client, call, directory, open: async () => (await call('/open', {})).url }
}

async function admitPerson(t, startClient, approver, projectId, name, agent) {
  const guest = await person(t, startClient, name, agent)
  await guest.call('/identity', { name, email: `${name.toLowerCase()}@example.test`, operationId: 'identity' })
  const { invitation } = await approver(`/projects/${projectId}/invites`, { purpose: 'human', operationId: `invite-${name}` })
  await joinApproved({ join: body => guest.call('/join', body), approver, invitation, operationId: 'join' })
  return guest
}

async function eventually(read, message, timeout = 20000) {
  const end = Date.now() + timeout
  for (;;) {
    const value = await read()
    if (value) return value
    if (Date.now() > end) assert.fail(message)
    await new Promise(resolve => setTimeout(resolve, 100))
  }
}

for (const engine of [chromium, webkit]) beside(`signs in, starts and joins projects, invites safely, isolates drafts and shows reported presence in ${engine.name()}`,
  { timeout: 180000 }, async t => {
    const { startClient } = await import(serviceModule)
    const alice = await person(t, startClient, 'Alice', { harnessId: 'anthropic-claude-code', name: 'Alpha' })
    const bob = await person(t, startClient, 'Bob', { harnessId: 'openai-codex', name: 'Gamma' })
    const browser = await engine.launch({ headless: true })
    t.after(() => browser.close())
    const errors = []
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 } })
    if (engine === chromium) await context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: alice.client.url })
    const page = await context.newPage()
    collectPageErrors(page, errors)

    // Agent-led opening: the grant leaves the address bar and browser storage holds no credential.
    const openUrl = await alice.open()
    const grant = new URL(openUrl).hash.slice('#grant='.length)
    await page.goto(openUrl)
    await page.getByRole('button', { name: 'Continue as Alice' }).waitFor()
    assert.equal(Boolean(new URL(page.url()).hash), false, 'opening clears the sign-in fragment')
    const stored = await page.evaluate(() => JSON.stringify({ ...localStorage, ...sessionStorage }))
    assert.equal(stored.includes(grant), false)
    assert.equal(await page.getByLabel('Email').inputValue(), 'alice@example.test', 'identity defaults come from Git')
    await page.getByRole('button', { name: 'Continue as Alice' }).click()
    await page.getByLabel('Project name').fill('Shared board')
    await page.getByRole('button', { name: 'Start project' }).click()
    const switcher = page.getByRole('button', { name: 'Project: Shared board. Switch project' })
    await switcher.waitFor()
    assert.equal(await page.evaluate(async () => (await document.fonts.load('14px "Monaspace Neon"'))
      .some(face => face.status === 'loaded')), true, 'Monaspace loads from the local UI build')
    await page.getByRole('button', { name: /^Alice, human, (idle|active), you\. Open People$/ }).waitFor()
    // The owner of a new project, on one machine, is told to pair a second one; the suggestion can be put off.
    const pairing = page.getByRole('status', { name: 'Pair a second machine' })
    await pairing.getByText('If you lose every machine you own, nobody can remove or demote an admin any more', { exact: false }).waitFor({ timeout: 30000 })
    await pairing.getByRole('button', { name: 'Not now' }).click()
    await pairing.waitFor({ state: 'detached' })
    // A registered setup agent is not evidence of activity.
    await page.getByRole('button', { name: 'Alpha, agent, offline. Open People' }).waitFor()
    assert.equal(await page.getByRole('combobox', { name: 'Actor', exact: true }).count(), 0, 'there is no author picker')

    // On a fragment-only navigation the switcher is already visible. Wait for the actual
    // replay and session check before inspecting the URL. Never print the fragment on failure.
    const [replay, session] = await Promise.all([
      page.waitForResponse(response => new URL(response.url()).pathname.endsWith('/bootstrap') && response.request().method() === 'POST'),
      page.waitForResponse(response => new URL(response.url()).pathname === `${CLIENT_API}/session`),
      page.goto(openUrl),
    ])
    assert.equal(replay.status(), 401)
    assert.equal(session.status(), 200)
    await switcher.waitFor()
    assert.equal(Boolean(new URL(page.url()).hash), false, 'reopening clears the used sign-in fragment')

    await page.getByRole('button', { name: 'New task' }).click()
    await page.getByLabel('Title').fill('Draft isolation')
    await page.getByRole('button', { name: 'Create task' }).click()
    const panel = page.getByRole('dialog', { name: 'Task details' })
    await panel.getByRole('heading', { name: 'Draft isolation' }).waitFor()
    const card = page.locator('.task-card', { hasText: 'Draft isolation' })
    await card.getByRole('img', { name: 'Alice, human, active, on this task' }).waitFor({ timeout: 20000 })

    // Invitation text stays out of the DOM until revealed; Copy uses the real invitation.
    assert.equal(await page.getByRole('button', { name: 'Invite', exact: true }).count(), 0, 'invitations start inside People')
    assert.equal(await page.getByRole('button', { name: /^You:/ }).count(), 0, 'your avatar replaces the separate profile button')
    const invitingPeople = await openPeople(page)
    const inviteTrigger = invitingPeople.getByRole('button', { name: 'Invite', exact: true })
    const inviteMenu = page.getByRole('menu', { name: 'Invite', exact: true })
    await inviteTrigger.press('ArrowDown')
    const humanItem = inviteMenu.getByRole('menuitem', { name: /^Human/ })
    await humanItem.waitFor()
    await eventually(() => humanItem.evaluate(element => element === document.activeElement), 'Invite must focus the first item')
    await page.keyboard.press('a')
    const agentItem = inviteMenu.getByRole('menuitem', { name: /^Agent/ })
    await eventually(() => agentItem.evaluate(element => element === document.activeElement), 'Menu typeahead must focus Agent')
    await page.keyboard.press('Escape')
    await inviteMenu.waitFor({ state: 'hidden' })
    await eventually(() => inviteTrigger.evaluate(element => element === document.activeElement), 'Escape must restore focus to Invite')
    await inviteTrigger.press('ArrowDown')
    await humanItem.press('Enter')
    const dialog = page.getByRole('dialog', { name: 'Invite a person' })
    assert.equal(await dialog.getByLabel('Role').inputValue(), 'member', 'the owner chooses the role; member by default')
    assert.equal(await dialog.evaluate(element => element.contains(document.activeElement)), true, 'the invitation dialog takes keyboard focus')
    await dialog.getByRole('button', { name: 'Create invitation' }).click()
    await dialog.getByRole('button', { name: 'Copy invite' }).waitFor()
    await dialog.getByRole('region', { name: 'New invitation' }).getByText(/Expires in \d+ h/).waitFor()
    assert.equal((await page.content()).includes('pardner-invite-v2.'), false)
    let copied
    if (engine === chromium) {
      await dialog.getByRole('button', { name: 'Copy invite' }).click()
      await dialog.getByText(/^Copied\./).waitFor()
      copied = await page.evaluate(() => navigator.clipboard.readText())
    }
    // WebKit does not expose Chromium's clipboard permissions. Exercise its explicit reveal path.
    await dialog.getByText(/^When they request to join, open People/).waitFor()
    await dialog.getByRole('button', { name: 'Show invite text' }).click()
    const invitation = await dialog.getByLabel('Invite text').inputValue()
    assert.match(invitation, /pardner-invite-v2\./)
    if (copied !== undefined) assert.equal(invitation, copied)
    await dialog.getByRole('button', { name: 'Hide invite text' }).click()
    assert.equal((await page.content()).includes(invitation), false)
    await dialog.getByRole('button', { name: 'Close' }).click()
    await eventually(() => inviteTrigger.evaluate(element => element === document.activeElement), 'Closing the invitation must restore focus to Invite')
    await invitingPeople.getByRole('button', { name: 'Close', exact: true }).click()

    // Bob joins with his own identity from his own client.
    const bobContext = await browser.newContext({ viewport: { width: 1280, height: 720 } })
    const bobPage = await bobContext.newPage()
    collectPageErrors(bobPage, errors)
    await bobPage.goto(await bob.open())
    await bobPage.getByRole('button', { name: 'Continue as Bob' }).click()
    await bobPage.getByRole('button', { name: 'Join a project' }).click()
    await bobPage.getByLabel('Invitation').fill(invitation)
    await bobPage.getByRole('button', { name: 'Join project' }).click()
    // Bob waits; Alice opens his request, both screens show one code, and Alice approves it.
    const waiting = bobPage.getByRole('region', { name: 'Waiting for approval' })
    await waiting.getByText('Ask your inviter or an admin to open People to reveal your code.').waitFor({ timeout: 30000 })
    assert.equal(await bobPage.getByRole('group', { name: 'Choose how to begin' }).count(), 0, 'waiting keeps the next approval step in focus')
    // The People button counts the requests waiting for this machine; the panel shows each with its code.
    await page.getByRole('button', { name: 'People, 1 waiting to join' }).click({ timeout: 30000 })
    const requests = page.getByRole('dialog', { name: 'People', exact: true })
    const request = requests.getByRole('listitem', { name: 'Bob wants to join as a member' })
    await request.getByText('bob@example.test · Bob’s laptop').waitFor()
    const approverCode = (await request.locator('.confirmation-code').textContent()).trim()
    assert.match(approverCode, /^\d{4} \d{4}$/)
    await waiting.getByTestId('join-code').getByText(approverCode, { exact: true }).waitFor({ timeout: 30000 })
    await request.getByRole('button', { name: `Approve Bob, code ${approverCode}` }).click()
    await requests.getByText('Approved the request from Bob.', { exact: true }).waitFor({ timeout: 30000 })
    await requests.getByRole('button', { name: 'Close' }).click()
    await bobPage.getByRole('button', { name: 'Project: Shared board. Switch project' }).waitFor({ timeout: 30000 })
    await bobPage.getByRole('button', { name: /^Bob, human, .*, you\. Open People$/ }).waitFor()
    const bobPeople = await openPeople(bobPage)
    const bobInvite = bobPeople.getByRole('button', { name: 'Invite', exact: true })
    await bobInvite.press('ArrowDown')
    const bobInviteMenu = bobPage.getByRole('menu', { name: 'Invite', exact: true })
    const unavailable = bobInviteMenu.getByRole('menuitem', { name: /^Human/ })
    await unavailable.waitFor()
    assert.equal(await unavailable.getAttribute('aria-disabled'), 'true')
    await unavailable.press('Enter')
    assert.equal(await bobPage.getByRole('dialog', { name: 'Invite a person' }).count(), 0)
    await bobPage.keyboard.press('Escape')
    await bobInviteMenu.waitFor({ state: 'hidden' })
    await bobPeople.getByRole('button', { name: 'Close', exact: true }).click()
    const bobAvatar = page.getByRole('button', { name: /^Bob, human, (idle|active)\. Open People$/ })
    await bobAvatar.waitFor({ timeout: 30000 })
    await bobAvatar.hover()
    const preview = page.getByRole('tooltip').filter({ hasText: 'Bob' })
    await preview.getByText('Human', { exact: false }).waitFor()
    await bobAvatar.click()
    const bobRoster = peopleDialog(page)
    const bobRow = await openPerson(bobRoster, 'Bob')
    await bobRow.getByRole('button', { name: 'View profile' }).click()
    const profile = page.getByRole('dialog', { name: 'Bob' })
    await profile.getByText('bob@example.test').waitFor()
    await profile.getByText('Bob’s laptop').first().waitFor()
    await profile.getByText(/Browser$/).first().waitFor()
    await page.keyboard.press('Escape')
    await bobRoster.getByRole('button', { name: 'Close', exact: true }).click()
    await bobAvatar.waitFor()
    assert.equal(await bobAvatar.evaluate(element => element === document.activeElement), true, 'closing returns focus')

    // A draft survives reload and another participant's save of a different field.
    await showTaskActions(panel)
    await panel.getByRole('button', { name: 'Edit task' }).click()
    await panel.getByLabel('Description').fill('Alice draft only')
    await page.reload()
    await panel.getByLabel('Description').waitFor()
    assert.equal(await panel.getByLabel('Description').inputValue(), 'Alice draft only')
    const { project } = await alice.call('/session').then(session => ({ project: session.projects[0] }))
    const taskId = await eventually(async () => {
      const { doc } = await bob.call(`/projects/${project.id}/api/automerge/doc`)
      return Object.values(doc.tasks).find(task => task.title === 'Draft isolation')?.id
    }, 'Bob’s replica did not receive the task')
    const bobContext2 = await bob.call(`/projects/${project.id}/api/automerge/task/${taskId}/context`)
    await bob.call(`/projects/${project.id}/api/automerge/operations`, { operationId: 'bob-rename', type: 'task.update',
      payload: { taskId, updates: { title: 'Renamed by Bob' }, expectedRevisions: { title: bobContext2.revisions.title } } })
    await panel.getByText(/saved a newer title since/).waitFor({ timeout: 30000 })
    assert.equal(await panel.getByLabel('Description').inputValue(), 'Alice draft only')
    await panel.getByRole('button', { name: 'Save changes' }).click()
    await panel.getByText('Task actions', { exact: true }).waitFor()
    await panel.getByRole('heading', { name: 'Renamed by Bob' }).waitFor()
    await panel.locator('.markdown').getByText('Alice draft only', { exact: true }).waitFor()

    // Rebasing a draft onto a collaborator's newer save keeps their value for fields this user never touched.
    await showTaskActions(panel)
    await panel.getByRole('button', { name: 'Edit task' }).click()
    await panel.getByLabel('Description').fill('Alice draft after rebase')
    const bobContext3 = await bob.call(`/projects/${project.id}/api/automerge/task/${taskId}/context`)
    await bob.call(`/projects/${project.id}/api/automerge/operations`, { operationId: 'bob-rename-2', type: 'task.update',
      payload: { taskId, updates: { title: 'Renamed twice by Bob' }, expectedRevisions: { title: bobContext3.revisions.title } } })
    await panel.getByText(/saved a newer title since/).waitFor({ timeout: 30000 })
    await panel.getByRole('button', { name: 'Base my draft on the latest version' }).click()
    assert.equal(await panel.getByLabel('Title').inputValue(), 'Renamed twice by Bob', 'an untouched field follows the latest version')
    assert.equal(await panel.getByLabel('Description').inputValue(), 'Alice draft after rebase', 'the edited field keeps the draft')
    await panel.getByRole('button', { name: 'Save changes' }).click()
    await panel.getByText('Task actions', { exact: true }).waitFor()
    await panel.getByRole('heading', { name: 'Renamed twice by Bob' }).waitFor()
    await panel.locator('.markdown').getByText('Alice draft after rebase', { exact: true }).waitFor()
    const afterRebase = await alice.call(`/projects/${project.id}/api/automerge/doc`)
    assert.equal(afterRebase.doc.tasks[taskId].title, 'Renamed twice by Bob', 'the rebase must not revert Bob’s saved title')

    // Explicit fixture agent report (not a real worker): Alpha's own credential, actual model metadata.
    const agent = await alice.call(`/projects/${project.id}/agent-grant`, {})
    const started = await alice.call(`/projects/${project.id}/sessions`, { kind: 'agent', model: 'claude-opus-5-5', managedBy: 't3' }, agent.token)
    await alice.call(`/projects/${project.id}/sessions/${started.sessionId}/report`, { seq: 1, active: true, focusTaskIds: [taskId] }, agent.token)
    const renamedCard = page.locator('.task-card', { hasText: 'Renamed twice by Bob' })
    await renamedCard.getByRole('img', { name: 'Alpha, agent, active, on this task' }).waitFor({ timeout: 20000 })
    await panel.getByRole('button', { name: 'Alpha, agent, active, on this task. Open profile' }).waitFor()
    await page.getByRole('group', { name: 'People in this project' })
      .getByRole('button', { name: 'Alpha, agent, active. Open People' }).click()
    const alphaRoster = peopleDialog(page)
    const alphaRow = await openPerson(alphaRoster, 'Alice')
    await alphaRow.getByRole('button', { name: 'Alpha', exact: true }).click()
    const alphaProfile = page.getByRole('dialog', { name: 'Alpha' })
    await alphaProfile.getByText('claude-opus-5-5').waitFor()
    await alphaProfile.getByText('Claude Code').first().waitFor()
    await alphaProfile.getByText('T3').waitFor()
    await alphaProfile.getByRole('button', { name: 'Close' }).click()
    await alphaRoster.getByRole('button', { name: 'Close' }).click()
    await alice.call(`/projects/${project.id}/sessions/${started.sessionId}/end`, {}, agent.token)
    await page.getByRole('button', { name: 'Alpha, agent, offline. Open People' }).waitFor({ timeout: 20000 })

    // Project switching keeps each project's draft and selection separate.
    await showTaskActions(panel)
    await panel.getByRole('button', { name: 'Edit task' }).click()
    await panel.getByLabel('Description').fill('Unsaved second draft')
    await switcher.focus()
    await page.keyboard.press('ArrowDown')
    await page.getByRole('menuitemradio', { name: /^Shared board/ }).waitFor()
    assert.equal(await page.getByRole('menuitemradio', { name: /^Shared board/ }).evaluate(element => element === document.activeElement), true)
    await page.keyboard.press('Escape')
    assert.equal(await switcher.evaluate(element => element === document.activeElement), true)
    await switcher.click()
    await page.getByRole('menuitem', { name: 'Start or join a project…' }).click()
    await page.getByLabel('Project name').fill('Side project')
    await page.getByRole('button', { name: 'Start project' }).click()
    await page.getByRole('button', { name: 'Project: Side project. Switch project' }).waitFor({ timeout: 30000 })
    // The switcher also shows while the board opens; a menu opened then closes when the board replaces that screen.
    await page.getByRole('button', { name: /^Project status, / }).waitFor({ timeout: 30000 })
    assert.equal(await page.getByText('Renamed twice by Bob').count(), 0, 'another project’s tasks are not shown')
    await page.getByRole('button', { name: 'Project: Side project. Switch project' }).click()
    await page.getByRole('menuitemradio', { name: /^Shared board/ }).click()
    await switcher.waitFor()
    assert.equal(await panel.getByLabel('Description').inputValue(), 'Unsaved second draft')
    assert.deepEqual(errors, [])
  })

for (const engine of [chromium, webkit]) beside(`links a second device from the identity step and refuses other invitation kinds there in ${engine.name()}`,
  { timeout: 120000 }, async t => {
    const { startClient } = await import(serviceModule)
    const alice = await person(t, startClient, 'Alice', { harnessId: 'anthropic-claude-code', name: 'Alpha' })
    await alice.call('/identity', { name: 'Alice', email: 'alice@example.test', operationId: 'identity' })
    const { project } = await alice.call('/projects', { name: 'Linked board', operationId: 'create' })
    const human = await alice.call(`/projects/${project.id}/invites`, { purpose: 'human', operationId: 'human' })
    const device = await alice.call(`/projects/${project.id}/invites`, { purpose: 'device', operationId: 'device' })
    const desktop = await person(t, startClient, 'Desktop')
    const browser = await engine.launch({ headless: true })
    t.after(() => browser.close())
    const page = await (await browser.newContext({ viewport: { width: 1280, height: 720 } })).newPage()
    const errors = []
    collectPageErrors(page, errors)
    await page.goto(await desktop.open())
    await page.getByRole('button', { name: 'Link this device instead' }).click()
    const form = page.getByRole('form', { name: 'Link this device' })
    // A Human invitation pasted here is refused before any request, so it stays usable by its recipient.
    await form.getByLabel('My device invitation').fill(human.invitation)
    await form.getByRole('button', { name: 'Link device' }).click()
    await form.getByText('This is a Human invitation. Confirm your identity first, then join with it.').waitFor()
    assert.deepEqual(alice.client.registry.read().invites[human.invite.id].requests, {}, 'a refused paste never reaches the hub')
    await form.getByLabel('My device invitation').fill(device.invitation)
    // Before anything is sent, the page says whose identity this computer joins (#155).
    await form.getByText('This computer will be linked as Alice <alice@example.test> in “Linked board”.').waitFor()
    const operationIds = new Set()
    let unsignedPoll = false, downloadPoll = false, cannotOpen = null, polls = 0
    await page.route(`**${CLIENT_API}/join`, route => {
      operationIds.add(route.request().postDataJSON().operationId)
      polls++
      if (cannotOpen) return route.fulfill(cannotOpen)
      // After approval the client answers each poll with the first download's progress until it installs.
      if (downloadPoll) return route.fulfill({ status: 503, json: { code: 'FIRST_DOWNLOAD_PENDING',
        error: 'The project is downloading; retry this join with the same operation ID to follow it.',
        details: { progress: { state: 'downloading', verifiedParts: 3, fetchedParts: 3, totalParts: 12 },
          join: { state: 'downloading', projectId: project.id, projectName: 'Linked board', purpose: 'device',
            linkingAs: { name: 'Alice', email: 'alice@example.test' } } } } })
      if (!unsignedPoll) return route.continue()
      return route.fulfill({ status: 503, json: { code: 'UNSIGNED_ENROLLMENT_REPLY',
        error: 'The hub may be running an older version of Pardner. Check the version on both computers and try again.' } })
    })
    await form.getByRole('button', { name: 'Link device' }).click()
    const waiting = page.getByRole('region', { name: 'Waiting for approval' })
    await waiting.getByText(/link this computer as Alice <alice@example\.test> in “Linked board”/).waitFor({ timeout: 30000 })
    unsignedPoll = true
    const warning = waiting.getByRole('alert')
    await warning.getByText('Pardner couldn’t verify the hub’s reply', { exact: true }).waitFor()
    await warning.getByText(/Check the version on both computers/).waitFor()
    await waiting.screenshot({ path: join('output', 'playwright', `unsigned-approval-${engine.name()}.png`) })
    unsignedPoll = false
    await warning.waitFor({ state: 'hidden' })
    // Alice approves from her own client after comparing the code.
    const [pending] = (await alice.call(`/projects/${project.id}/join-requests`)).requests
    assert.equal(pending.person.name, 'Alice'); assert.equal(pending.purpose, 'device')
    const { request } = await alice.call(`/projects/${project.id}/join-requests/${pending.id}/code`, {})
    await waiting.getByTestId('join-code').getByText(request.code, { exact: true }).waitFor({ timeout: 30000 })
    downloadPoll = true
    await alice.call(`/projects/${project.id}/join-requests/${pending.id}/approve`, { code: request.code })
    const downloading = page.getByRole('region', { name: 'Downloading the project' })
    await downloading.getByText('3 of 12 parts verified', { exact: true }).waitFor({ timeout: 30000 })
    await downloading.getByText(/Approved to link this computer as Alice <alice@example\.test> in “Linked board”/).waitFor()
    assert.equal(await downloading.getByRole('progressbar', { name: 'Download progress' }).getAttribute('value'), '3')
    await downloading.screenshot({ path: join('output', 'playwright', `first-download-progress-${engine.name()}.png`) })
    // A downloaded project that cannot be opened ends the wait with the reason, whichever answer brings it. It is not an outage.
    const reason = 'Pardner could not open the downloaded project: it needs more memory than this version can use. The downloaded files are intact.'
    const answers = [
      { status: 500, json: { code: 'OUT_OF_MEMORY', error: reason } },
      { status: 503, json: { code: 'LOCAL_SERVICE_UNAVAILABLE', error: `Project runtime failed to start; retrying after 4s. ${reason}`, details: { cause: 'OUT_OF_MEMORY' } } },
      { status: 500, json: { code: 'DAMAGED_STORAGE', error: 'Stored document failed validation and was not opened.' } },
    ]
    for (const answer of answers) {
      cannotOpen = answer
      await form.getByRole('alert').getByText(answer.json.error, { exact: true }).waitFor({ timeout: 10000 })
      assert.equal(await downloading.count(), 0)
      if (answer === answers[0]) await form.screenshot({ path: join('output', 'playwright', `first-download-out-of-memory-${engine.name()}.png`) })
      const asked = polls
      await delay(2000)
      assert.equal(polls, asked, 'the page stops asking')
      // Trying again continues the same join.
      cannotOpen = null
      await form.getByRole('button', { name: 'Link device' }).click()
      await downloading.waitFor()
    }
    downloadPoll = false
    await page.getByRole('button', { name: 'Project: Linked board. Switch project' }).waitFor({ timeout: 30000 })
    await page.getByRole('button', { name: /^Alice, human, .*, you\. Open People$/ }).waitFor()
    assert.equal(desktop.client.registry.read().identity.id, alice.client.registry.read().identity.id, 'the device adopts the sponsor identity')
    assert.equal(alice.client.registry.read().invites[device.invite.id].state, 'redeemed')
    assert.equal(operationIds.size, 1, 'the browser keeps polling the same join attempt')
    assert.deepEqual(errors, [])
  })

for (const engine of [chromium, webkit]) beside(`explains recovery on a joined computer when its sharing route goes down in ${engine.name()}`,
  { timeout: 120000 }, async t => {
    const { startClient } = await import(serviceModule)
    const host = await person(t, startClient, 'Alice', undefined, { tunnel: fakeTunnel() })
    const guest = await person(t, startClient, 'Bob', undefined, { route: false, tunnel: fakeTunnel() })
    const configuredPeer = await person(t, startClient, 'Carol')
    await host.call('/identity', { name: 'Alice', email: 'alice@example.test', operationId: 'identity' })
    await guest.call('/identity', { name: 'Bob', email: 'bob@example.test', operationId: 'identity' })
    await configuredPeer.call('/identity', { name: 'Carol', email: 'carol@example.test', operationId: 'identity' })
    const { project } = await host.call('/projects', { name: 'Shared board', operationId: 'create' })
    const configured = await host.call(`/projects/${project.id}/invites`, { purpose: 'human', operationId: 'configured-invite' })
    await joinApproved({ join: body => configuredPeer.call('/join', body), approver: host.call, invitation: configured.invitation, operationId: 'configured-join' })
    const sharing = `/projects/${project.id}/share`
    await host.call(sharing, { on: true })
    const { invitation } = await host.call(`/projects/${project.id}/invites`, { purpose: 'human', operationId: 'invite' })
    await joinApproved({ join: body => guest.call('/join', body), approver: host.call, invitation, operationId: 'join' })

    const browser = await engine.launch({ headless: true })
    t.after(() => browser.close())
    const page = await browser.newPage({ viewport: { width: 390, height: 844 } })
    await page.goto(await guest.open())
    const trigger = page.getByRole('button', { name: /^Project status, 1 connected computer$/ })
    const details = page.getByRole('dialog', { name: 'Project status' })
    const route = details.getByRole('status')
    await trigger.waitFor()
    assert.deepEqual(await trigger.locator('svg title').allTextContents(), ['1 connected computer'])
    await trigger.click()
    await route.getByText(/Connected through Tailcat/).waitFor({ timeout: 30000 })
    const hostPage = await browser.newPage()
    await hostPage.goto(await host.open())
    await hostPage.getByRole('button', { name: /^Project status, 2 connected computers$/ }).waitFor()
    await hostPage.getByRole('button', { name: 'Tailcat on' }).click()
    await hostPage.getByRole('dialog', { name: 'Tailcat sharing' }).getByRole('button', { name: 'Turn off Tailcat sharing' }).click()
    await hostPage.getByRole('button', { name: /^Project status, 1 connected computer$/ }).waitFor()
    await route.getByText(/Saved work stays here. Pardner retries automatically./).waitFor({ timeout: 30000 })
    await route.getByText(/ask the host to check Tailcat sharing/).waitFor()
    await page.getByRole('button', { name: /^Project status, No peers connected$/ }).waitFor()
    await guest.call(`/projects/${project.id}/api/automerge/operations`, {
      type: 'task.create', operationId: 'offline-task', payload: { title: 'Draft the offline release notes' },
    })
    const waiting = page.getByRole('button', { name: /^Project status, No peers connected, Waiting to replicate$/ })
    await waiting.waitFor()
    assert.deepEqual(await waiting.locator('svg title').allTextContents(), ['No peers connected', 'Waiting to replicate'])
    assert.equal(await route.getByRole('button').count(), 0)
    await page.keyboard.press('Escape')
    await details.waitFor({ state: 'hidden' })
    await page.getByRole('button', { name: /^People/ }).click()
    const people = page.getByRole('dialog', { name: 'People', exact: true })
    await people.getByText(/Showing the last member list/).waitFor()
    assert.equal(await people.getByRole('heading', { name: 'Waiting to join' }).count(), 0,
      'a known hub outage does not repeat the same error in an empty request section')
    await people.getByRole('button', { name: 'Close', exact: true }).click()
    await page.getByRole('button', { name: /Draft the offline release notes/ }).click()
    const panel = page.getByRole('dialog', { name: 'Task details' })
    const taskIndicator = panel.locator('.discussion-title svg')
    await taskIndicator.waitFor()
    assert.deepEqual(await taskIndicator.locator('title').allTextContents(), ['Waiting to replicate'])
    await panel.getByRole('status').getByText('Waiting to replicate', { exact: true }).waitFor()
    await host.call(sharing, { on: true })
    await taskIndicator.waitFor({ state: 'detached', timeout: 45000 })
    await panel.getByRole('button', { name: 'Close', exact: true }).click()
    await trigger.click()
    await route.getByText(/Connected through Tailcat/).waitFor({ timeout: 45000 })
  })

for (const engine of [chromium, webkit]) beside(`opens a member's board, saves to it and says the host is away while the hub is silent in ${engine.name()}`,
  { timeout: 120000 }, async t => {
    const { startClient } = await import(serviceModule)
    const gate = await new NetworkGate({ httpUrl: 'http://127.0.0.1:9' }).start()
    t.after(() => gate.close())
    const alice = await person(t, startClient, 'Alice', undefined, { gate })
    gate.retarget({ httpUrl: alice.client.url })
    await alice.call('/identity', { name: 'Alice', email: 'alice@example.test', operationId: 'identity' })
    const { project } = await alice.call('/projects', { name: 'Host asleep', operationId: 'create' })
    const bob = await person(t, startClient, 'Bob')
    await bob.call('/identity', { name: 'Bob', email: 'bob@example.test', operationId: 'identity' })
    const { invitation } = await alice.call(`/projects/${project.id}/invites`, { purpose: 'human', operationId: 'invite' })
    await joinApproved({ join: body => bob.call('/join', body), approver: alice.call, invitation, operationId: 'join' })
    const browser = await engine.launch({ headless: true })
    t.after(() => browser.close())
    const errors = []
    const page = await (await browser.newContext({ viewport: { width: 1280, height: 720 } })).newPage()
    collectPageErrors(page, errors)

    // The hub's computer sleeps: its connections stay open and carry nothing, and Bob's client has no session with it.
    gate.silence()
    bob.client.hubSession(bob.client.project(project.id)).reset()
    await page.goto(await bob.open())
    // Below the page's own 10 s limit for one request, after which it used to say that the project didn't open.
    await page.getByRole('button', { name: 'New task' }).waitFor({ timeout: 8000 })
    await page.getByRole('button', { name: /^Alice, human/ }).waitFor()
    await page.getByText('Remote presence unavailable', { exact: true }).waitFor({ timeout: 8000 })
    await page.getByRole('button', { name: 'New task' }).click()
    await page.getByLabel('Title').fill('Saved beside a sleeping host')
    await page.getByRole('button', { name: 'Create task' }).click()
    await page.locator('.task-card', { hasText: 'Saved beside a sleeping host' }).waitFor({ timeout: 8000 })
    await page.getByRole('button', { name: 'Project status, No peers connected, Waiting to replicate' }).waitFor({ timeout: 30000 })
    const people = await openPeople(page)
    await people.getByText('Hub offline. Showing the last member list.', { exact: true }).waitFor({ timeout: 8000 })
    await people.getByRole('button', { name: 'Close', exact: true }).click()
    await page.reload()
    await page.locator('.task-card', { hasText: 'Saved beside a sleeping host' }).waitFor({ timeout: 8000 })
    await page.getByText('Remote presence unavailable', { exact: true }).waitFor()
    assert.equal(await page.getByText('did not respond', { exact: false }).count(), 0, 'the local client is not blamed for the hub')

    gate.partition()
    gate.partition(false)
    await page.getByText('Remote presence unavailable', { exact: true }).waitFor({ state: 'detached', timeout: 40000 })
    await page.getByRole('button', { name: 'Project status, 1 connected computer', exact: true }).waitFor({ timeout: 20000 })
    assert.deepEqual(errors, [])
  })

for (const engine of [chromium, webkit]) beside(`names a new computer on the open board although the host answers late, and shows a late refusal, in ${engine.name()}`,
  { timeout: 240000 }, async t => {
    const { startClient } = await import(serviceModule)
    const gate = await new NetworkGate({ httpUrl: 'http://127.0.0.1:9' }).start()
    t.after(() => gate.close())
    const alice = await person(t, startClient, 'Alice', undefined, { gate })
    gate.retarget({ httpUrl: alice.client.url })
    await alice.call('/identity', { name: 'Alice', email: 'alice@example.test', operationId: 'identity' })
    const { project } = await alice.call('/projects', { name: 'Host far away', operationId: 'create' })
    const bob = await admitPerson(t, startClient, alice.call, project.id, 'Bob')
    const joinAndWrite = async name => {
      const guest = await admitPerson(t, startClient, alice.call, project.id, name)
      await guest.call(`/projects/${project.id}/api/automerge/operations`, { operationId: `by-${name}`, type: 'task.create', payload: { title: `By ${name}` } })
      await eventually(async () => Object.values((await bob.call(`/projects/${project.id}/api/automerge/doc`)).doc.tasks).some(task => task.title === `By ${name}`), `the task by ${name} did not reach Bob`)
    }
    await joinAndWrite('Carol')
    // An awake host, further away than a page waits for when it opens a board.
    const forward = gate.forward.bind(gate)
    let away = 400
    t.mock.method(gate, 'forward', (...given) => { setTimeout(() => forward(...given), away) })
    const browser = await engine.launch({ headless: true })
    t.after(() => browser.close())
    const errors = [], page = await (await browser.newContext({ viewport: { width: 1280, height: 720 } })).newPage()
    collectPageErrors(page, errors)
    let connections = 0
    page.on('websocket', () => { connections++ })
    await page.goto(await bob.open())
    await page.getByRole('tab', { name: 'Activity', exact: true }).click()
    const named = (name, timeout) => page.locator('.event', { hasText: `By ${name}` }).getByText(`${name}’s laptop`).first().waitFor({ timeout })
    await named('Carol', 8000)
    // The page reads the board with the new name first, and opens its new connection right after.
    await eventually(() => connections === 2, 'the new name did not take a new connection')
    // The person stays on the board: the page learns of the next computer by itself.
    await joinAndWrite('Dave')
    await named('Dave', 45000)
    await page.getByText('Checking who is here…').waitFor({ state: 'detached' })
    await eventually(() => connections === 3, 'the next new name did not take a new connection')
    await page.waitForTimeout(3000)
    assert.equal(connections, 3, 'the page keeps its connection once it knows the names')

    t.mock.method(alice.client, 'caller', async () => { throw Object.assign(new Error('This machine is not a current member'), { code: 'NOT_MEMBER' }) })
    await page.reload()
    await page.getByText('This project didn’t open.').waitFor({ timeout: 8000 })
    await page.getByText('This machine is not a current member').first().waitFor()
    // Beside sync that is down too, the refusal is no outage. Once it is over, Retry opens the board.
    gate.partition()
    gate.partition(false)
    await page.reload()
    await page.getByText('This project didn’t open.').waitFor({ timeout: 8000 })
    alice.client.caller.mock.restore()
    await page.getByRole('button', { name: 'Retry' }).click()
    await page.getByRole('button', { name: 'New task' }).waitFor({ timeout: 8000 })
    await page.getByText('Checking who is here…').waitFor({ state: 'detached' })
    await page.waitForTimeout(1500)
    assert.equal(await page.getByRole('alert').count(), 0)

    // The host sleeps while the board opens, and refuses once it is back: the open board stays, and says so until that is over.
    gate.silence()
    await page.reload()
    await page.getByRole('button', { name: 'New task' }).click()
    await page.getByLabel('Title').fill('Not lost')
    await page.getByText('Remote presence unavailable', { exact: true }).waitFor({ timeout: 8000 })
    t.mock.method(alice.client, 'caller', async () => { throw Object.assign(new Error('This machine is not a current member'), { code: 'NOT_MEMBER' }) })
    gate.partition()
    gate.partition(false)
    await page.getByRole('alert').getByText('This machine is not a current member').waitFor({ timeout: 45000 })
    assert.equal(await page.getByLabel('Title').inputValue(), 'Not lost')
    // The board's own connection meets the same refusal of a nearby host when the person comes back to the page. It is said once.
    away = 0
    await page.evaluate(() => window.dispatchEvent(new Event('focus')))
    await page.getByRole('alert').getByRole('button', { name: 'Retry connection' }).waitFor({ timeout: 20000 })
    assert.equal(await page.getByText('This machine is not a current member').count(), 1)
    alice.client.caller.mock.restore()
    await page.getByRole('alert').waitFor({ state: 'detached', timeout: 45000 })
    await page.getByRole('button', { name: 'Retry connection' }).waitFor({ state: 'detached', timeout: 45000 })

    // A board opened moments after the host woke does not wait for it, and still says soon that it refuses. The page's
    // presence polls would say so too, only later, so they are kept away here; its next look at the project comes after 15 s.
    away = 400
    await page.route(/\/presence$/, route => route.abort())
    gate.silence()
    assert.equal((await bob.call(`/projects/${project.id}/presence`)).available, false)
    t.mock.method(alice.client, 'caller', async () => { throw Object.assign(new Error('This machine is not a current member'), { code: 'NOT_MEMBER' }) })
    gate.partition()
    gate.partition(false)
    await page.reload()
    await page.getByRole('alert').getByText('This machine is not a current member').waitFor({ timeout: 12000 })
    assert.deepEqual(errors, [])
  })

// A hub restored from a backup taken after the invitation but before Bob's request no longer holds that request (#420).
for (const engine of [chromium, webkit]) beside(`keeps waiting when a restored hub lost the join request, and names the refusal when it can't be sent again in ${engine.name()}`,
  { timeout: 120000 }, async t => {
    const { startClient } = await import(serviceModule)
    const alice = await person(t, startClient, 'Alice'), bob = await person(t, startClient, 'Bob')
    await alice.call('/identity', { name: 'Alice', email: 'alice@example.test', operationId: 'identity' })
    const { project } = await alice.call('/projects', { name: 'Restored board', operationId: 'create' })
    const { invitation, invite } = await alice.call(`/projects/${project.id}/invites`, { purpose: 'human', operationId: 'invite' })
    const backup = structuredClone(alice.client.registry.read().invites[invite.id])
    const restore = () => alice.client.registry.update(state => { state.invites[invite.id] = structuredClone(backup) })
    const browser = await engine.launch({ headless: true })
    t.after(() => browser.close())
    const page = await (await browser.newContext({ viewport: { width: 1280, height: 720 } })).newPage()
    const errors = []
    collectPageErrors(page, errors)
    await page.goto(await bob.open())
    await page.getByRole('button', { name: 'Continue as Bob' }).click()
    await page.getByRole('button', { name: 'Join a project' }).click()
    await page.getByLabel('Invitation').fill(invitation)
    await page.getByRole('button', { name: 'Join project' }).click()
    const waiting = page.getByRole('region', { name: 'Waiting for approval' })
    await waiting.getByText('Ask your inviter or an admin to open People to reveal your code.').waitFor({ timeout: 30000 })
    const [requestId] = Object.keys(alice.client.registry.read().invites[invite.id].requests)
    // Holds Bob's next poll until the hub's state is set, so no poll lands halfway.
    const holdNextPoll = async () => {
      let arrived, release
      const reached = new Promise(resolve => { arrived = resolve }), gate = new Promise(resolve => { release = resolve })
      await page.route(`**${CLIENT_API}/join`, async route => { arrived(); await gate; await route.continue() }, { times: 1 })
      await reached
      return release
    }

    let release = await holdNextPoll()
    restore()
    const answered = page.waitForResponse(response => response.url().endsWith(`${CLIENT_API}/join`))
    release()
    assert.equal((await answered).status(), 200, 'the poll sends the lost request again instead of reporting an outage')
    assert.equal(alice.client.registry.read().invites[invite.id].requests[requestId]?.state, 'pending')
    await waiting.getByText('Ask your inviter or an admin to open People to reveal your code.').waitFor()
    assert.equal(await waiting.getByText(/unreachable/).count(), 0)

    release = await holdNextPoll()
    restore()
    await alice.call(`/projects/${project.id}/invites/${invite.id}/revoke`, {})
    release()
    const refusal = page.getByRole('alert')
    await refusal.getByText('This invitation was revoked. Ask for a new one.', { exact: true }).waitFor({ timeout: 30000 })
    assert.equal(await waiting.count(), 0, 'a refusal ends the wait')
    assert.deepEqual(errors, [])
  })

for (const engine of [chromium, webkit]) beside(`recovers a loopback-only invitation and keeps the Invite dialog usable through a hub outage in ${engine.name()}`,
  { timeout: 150000 }, async t => {
    const { startClient } = await import(serviceModule)
    const browser = await engine.launch({ headless: true })
    t.after(() => browser.close())
    const errors = []
    const newPage = async () => {
      const page = await (await browser.newContext({ viewport: { width: 1280, height: 720 } })).newPage()
      collectPageErrors(page, errors)
      return page
    }
    const openInvite = async (page, projectName, { item = /^Human/, title = 'Invite a person' } = {}) => {
      await page.getByRole('button', { name: `Project: ${projectName}. Switch project` }).waitFor({ timeout: 30000 })
      await (await openPeople(page)).getByRole('button', { name: 'Invite', exact: true }).click()
      await page.getByRole('menuitem', { name: item }).click()
      return page.getByRole('dialog', { name: title })
    }

    // Carol's client was started without --public-url, so a Human invitation could only be used on her computer.
    const carol = await person(t, startClient, 'Carol', undefined, { route: false, tunnel: fakeTunnel() })
    await carol.call('/identity', { name: 'Carol', email: 'carol@example.test', operationId: 'identity' })
    await carol.call('/projects', { name: 'Loopback board', operationId: 'create' })
    const carolPage = await newPage()
    await carolPage.goto(await carol.open())
    const refusing = await openInvite(carolPage, 'Loopback board')
    assert.equal(await refusing.getByRole('region', { name: 'Invitations for this project' }).count(), 0)
    assert.equal(await refusing.getByRole('alert').count(), 0, 'no alert before the person acts')
    const enableSharing = refusing.getByRole('button', { name: 'Turn on Tailcat' })
    await enableSharing.waitFor()
    assert.deepEqual(carol.client.registry.read().share.projects, [], 'sharing stays off until confirmed')
    assert.equal(await refusing.getByRole('button', { name: 'Copy invite' }).count(), 0)
    assert.equal(Object.keys(carol.client.registry.read().invites).length, 0, 'opening the invite dialog creates no invitation')
    await refusing.getByLabel('Role').selectOption('admin')
    await enableSharing.press('Enter')
    const createInvite = refusing.getByRole('button', { name: 'Create invitation' })
    await createInvite.waitFor()
    await refusing.getByText('Tailcat sharing is on for this project.', { exact: true }).waitFor()
    assert.equal(await createInvite.evaluate(node => node === document.activeElement), true)
    assert.equal(Object.keys(carol.client.registry.read().invites).length, 0, 'enabling a route does not issue an invitation')
    await createInvite.click()
    await refusing.getByRole('button', { name: 'Copy invite' }).waitFor()
    const [created] = Object.values(carol.client.registry.read().invites)
    assert.equal(created.offer.role, 'admin')
    assert.equal(carol.client.registry.read().share.projects.length, 1)
    await refusing.getByRole('button', { name: 'Close' }).click()
    await peopleDialog(carolPage).getByRole('button', { name: 'Close', exact: true }).click()

    // An invitation whose only route is another computer's loopback address names it instead of advising a retry.
    const { port } = await sameComputerRoute()
    const unreachable = `http://127.0.0.1:${port}`
    const loopbackInvitation = encodeInvitation({ projectName: 'Elsewhere', secret: 'i'.repeat(43), offer: buildOffer(generateMachineKey(), {
      projectId: 'a'.repeat(64), offerId: 'offer-unreachable-1', purpose: 'human', role: 'member', routes: [`${unreachable}/pardner/client/v1/enroll`],
      expiresAt: Date.now() + 3600000 }) })
    await carolPage.getByRole('button', { name: 'Project: Loopback board. Switch project' }).click()
    await carolPage.getByRole('menuitem', { name: 'Start or join a project…' }).click()
    await carolPage.getByRole('button', { name: 'Join a project' }).click()
    await carolPage.getByLabel('Invitation').fill(loopbackInvitation)
    await carolPage.getByRole('button', { name: 'Join project' }).click()
    const unreachableAlert = carolPage.getByRole('alert')
    await unreachableAlert.getByText('This invitation points somewhere this computer can’t reach', { exact: true }).waitFor({ timeout: 30000 })
    await unreachableAlert.getByText(`This invitation points to ${unreachable}, which this computer can't reach`, { exact: false }).waitFor()
    assert.doesNotMatch(await unreachableAlert.textContent(), /retry/i)

    const olderHub = createServer((_req, res) => {
      res.setHeader('Content-Type', 'application/json')
      res.end(JSON.stringify({ state: 'pending', requestId: 'unsigned-request' }))
    })
    await new Promise(resolve => olderHub.listen(0, '127.0.0.1', resolve))
    try {
      const olderInvitation = encodeInvitation({ projectName: 'Older board', secret: 'i'.repeat(43), offer: buildOffer(generateMachineKey(), {
        projectId: 'a'.repeat(64), offerId: 'offer-unsigned-1', purpose: 'human', role: 'member',
        routes: [`http://127.0.0.1:${olderHub.address().port}${CLIENT_API}/enroll`], expiresAt: Date.now() + 3600000 }) })
      await carolPage.getByLabel('Invitation').fill(olderInvitation)
      await carolPage.getByRole('button', { name: 'Join project' }).click()
      const versionAlert = carolPage.getByRole('alert')
      await versionAlert.getByText('Pardner couldn’t verify the hub’s reply', { exact: true }).waitFor()
      await versionAlert.getByText(/may be running an older version of Pardner/).waitFor()
    } finally { await new Promise(resolve => olderHub.close(resolve)) }

    // Bob joined Alice's project; with Alice's computer (the hub) down, his Invite dialog explains rather than loading forever.
    // Bob is a member, so since #196 the invitation he may issue is My device (pairing his own machine), issued by the hub.
    const alice = await person(t, startClient, 'Alice')
    await alice.call('/identity', { name: 'Alice', email: 'alice@example.test', operationId: 'identity' })
    const { project } = await alice.call('/projects', { name: 'Outage board', operationId: 'create' })
    const invite = await alice.call(`/projects/${project.id}/invites`, { purpose: 'human', operationId: 'invite-bob' })
    const bob = await person(t, startClient, 'Bob')
    await bob.call('/identity', { name: 'Bob', email: 'bob@example.test', operationId: 'identity' })
    await joinApproved({ join: body => bob.call('/join', body), approver: alice.call, invitation: invite.invitation, operationId: 'join' })
    await alice.client.stop()
    const bobPage = await newPage()
    await bobPage.goto(await bob.open())
    const dialog = await openInvite(bobPage, 'Outage board', { item: /^My device/, title: 'Pair one of your machines' })
    await dialog.getByText('Invitation history', { exact: true }).click()
    const history = dialog.getByRole('region', { name: 'Invitations for this project' })
    await history.getByText('Couldn’t load invitations.').waitFor({ timeout: 20000 })
    await history.getByText('issued by its hub, the computer of the person who started it', { exact: false }).waitFor()
    assert.equal(await dialog.getByRole('alert').count(), 0, 'a failed list is not an alert before any action')
    assert.equal(await history.getByText('Loading…').count(), 0)
    await dialog.getByRole('button', { name: 'Create invitation' }).click()
    const outage = dialog.getByRole('alert')
    await outage.getByText('The project’s hub is unreachable', { exact: true }).waitFor()
    await outage.getByText('Invitations for this project are issued by its hub', { exact: false }).waitFor()
    assert.equal(await dialog.getByText('Project authority unavailable', { exact: false }).count(), 0, 'the raw server message is not the heading')
    assert.equal(await history.getByText('issued by its hub', { exact: false }).count(), 0, 'the list does not repeat the alert')
    await history.getByText('Couldn’t load invitations.').waitFor()

    // When the hub is back, Retry loads the list and the same Create invitation succeeds.
    const hub = await startClient({ directory: alice.directory })
    // Stopped before the fixture removes this directory: after hooks run in the order they were added, so a hook here
    // would run after the removal, which then races the running client and can leave it running.
    try {
      await history.getByRole('button', { name: 'Retry' }).click()
      await history.getByText('None yet.').waitFor({ timeout: 20000 })
      await dialog.getByRole('button', { name: 'Create invitation' }).click()
      await dialog.getByRole('button', { name: 'Copy invite' }).waitFor({ timeout: 20000 })
      assert.equal(await dialog.getByRole('alert').count(), 0)
      assert.deepEqual(errors, [])
    } finally {
      await hub.stop()
    }
  })

// A Git profile with only user.name; global and system config are hidden so the email cannot leak in.
async function startNameOnlyClient(t, startClient, name) {
  const directory = await mkdtemp(join(tmpdir(), `pardner-ui-${name.toLowerCase()}-`))
  const gitDirectory = await mkdtemp(join(tmpdir(), `pardner-git-${name.toLowerCase()}-`))
  await run('git', ['init', '-q'], { cwd: gitDirectory })
  await run('git', ['config', 'user.name', name], { cwd: gitDirectory })
  const saved = { global: process.env.GIT_CONFIG_GLOBAL, nosystem: process.env.GIT_CONFIG_NOSYSTEM }
  process.env.GIT_CONFIG_GLOBAL = '/dev/null'
  process.env.GIT_CONFIG_NOSYSTEM = '1'
  let client
  try { client = await startClient({ directory, ...await sameComputerRoute(), deviceName: `${name}’s laptop`, gitDirectory }) } finally {
    for (const [key, value] of [['GIT_CONFIG_GLOBAL', saved.global], ['GIT_CONFIG_NOSYSTEM', saved.nosystem]]) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value
    }
  }
  t.after(async () => {
    await client.stop()
    await rm(directory, { recursive: true, force: true })
    await rm(gitDirectory, { recursive: true, force: true })
  })
  return client
}

// Fixture Actors registered straight into the project's people, so the header overflows into "+N".
async function addFixturePeople(client, projectId, people) {
  const { actorsFor } = await import(new URL('../lib/client-identity.js', import.meta.url))
  const project = client.project(projectId)
  for (const [index, { name, agent }] of people.entries()) {
    const id = `00000000-0000-4000-8000-00000000000${index + 1}`
    const device = { id: `00000000-0000-4000-9000-00000000000${index + 1}`, name: `${name}’s desk` }
    for (const actor of actorsFor({ id, name, email: `${name.toLowerCase()}@example.test` }, device, agent)) {
      await client.registerActor(project, actor)
    }
  }
}

it('explains sign-in, the Git prefill, invitation follow-up and People focus in chromium', { timeout: 180000 }, async t => {
  const { startClient } = await import(serviceModule)
  const client = await startNameOnlyClient(t, startClient, 'Nadia')
  const call = async (path, body) => {
    const response = await fetch(`${client.url}${CLIENT_API}${path}`, { method: body === undefined ? 'GET' : 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${client.registry.read().operatorToken}` },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }) })
    assert.equal(response.ok, true, path)
    return response.json()
  }
  const browser = await chromium.launch({ headless: true })
  t.after(() => browser.close())
  const errors = []
  const page = await (await browser.newContext({ viewport: { width: 1440, height: 900 } })).newPage()
  collectPageErrors(page, errors)

  // Signed out: the person can run the command; a reused link says why it failed.
  const { url: openUrl } = await call('/open', {})
  await page.goto(openUrl.split('#')[0])
  await page.getByText('Run pardner up on this computer, or ask your agent to.', { exact: false }).waitFor()
  assert.equal(await page.getByText('pardner client up').count(), 0)
  await page.goto(openUrl)
  await page.getByRole('button', { name: /^Continue as/ }).waitFor()
  const stranger = await (await browser.newContext()).newPage()
  await stranger.goto(openUrl)
  await stranger.getByText('This sign-in link was already used or is more than 60 seconds old. Links work once.').waitFor()

  // Git supplied only a name, so the note says which field still needs typing.
  assert.equal(await page.getByLabel('Name').inputValue(), 'Nadia')
  assert.equal(await page.getByLabel('Email').inputValue(), '')
  await page.getByText('Name filled in from your Git configuration; enter your email.').waitFor()
  await page.getByLabel('Email').fill('nadia@example.test')
  await page.getByRole('button', { name: 'Continue as Nadia' }).click()
  // With no name given, the setup agent is named after its owner and harness.
  await page.getByText('Your Codex agent is registered as Nadia’s Codex.', { exact: false }).waitFor()
  await page.getByLabel('Project name').fill('Chrome board')
  await page.getByRole('button', { name: 'Start project' }).click()
  await page.getByRole('button', { name: 'Project: Chrome board. Switch project' }).waitFor()
  const projectId = (await call('/session')).projects[0].id

  // The new invitation is not repeated in history; after revoking it, another is one click away.
  await (await openPeople(page)).getByRole('button', { name: 'Invite', exact: true }).click()
  await page.getByRole('menuitem', { name: /^Human/ }).click()
  const dialog = page.getByRole('dialog', { name: 'Invite a person' })
  await dialog.getByRole('button', { name: 'Create invitation' }).click()
  const ready = dialog.getByRole('region', { name: 'New invitation' })
  await ready.getByRole('button', { name: 'Copy invite' }).waitFor()
  await dialog.getByText('Invitation history', { exact: true }).click()
  await dialog.getByText('No other invitations.').waitFor()
  assert.equal(await dialog.locator('.invite-list li').count(), 0, 'the shown invitation is not listed twice')
  await ready.getByText('Send privately. One use.', { exact: false }).waitFor()
  await ready.getByRole('button', { name: 'Show invite text' }).click()
  await ready.getByLabel('Invite text').waitFor()
  assert.equal(await ready.getByText('Send privately. One use.', { exact: false }).count(), 0, 'no hidden note while visible')
  await ready.getByRole('button', { name: 'Revoke this invitation' }).click()
  await ready.getByText('This invitation can no longer be used.', { exact: false }).waitFor()
  assert.equal(await ready.getByText(/Expires/).count(), 0, 'a revoked invitation shows no expiry')
  const firstId = (await call(`/projects/${projectId}/invites`)).invites[0].id
  await ready.getByRole('button', { name: 'Create another invitation' }).click()
  await ready.getByRole('button', { name: 'Copy invite' }).waitFor()
  await ready.getByText(/Expires in \d+ h/).waitFor()
  const { invites } = await call(`/projects/${projectId}/invites`)
  assert.equal(invites.length, 2, 'a fresh operation ID creates a second invitation')
  assert.equal(invites.find(invite => invite.id === firstId).state, 'revoked')
  await dialog.locator('.invite-list li', { hasText: 'Revoked' }).waitFor()
  assert.equal(await dialog.locator('.invite-list li').count(), 1)
  await dialog.getByRole('button', { name: 'Close' }).click()

  await peopleDialog(page).getByRole('button', { name: 'Close', exact: true }).click()

  // Closing a profile returns to People, and closing People returns focus to +N.
  await admitPerson(t, startClient, call, projectId, 'Omar', { harnessId: 'cursor', name: 'Cursor (ci)' })
  await admitPerson(t, startClient, call, projectId, 'Priya', { harnessId: 'openai-codex', name: 'Quill' })
  const more = page.getByRole('button', { name: /more Actors?\. Open People$/ })
  await more.waitFor({ timeout: 30000 })
  await more.click()
  const people = peopleDialog(page)
  const omarRow = await openPerson(people, 'Omar')
  await omarRow.getByRole('button', { name: 'View profile' }).click()
  const profile = page.getByRole('dialog', { name: 'Omar' })
  await profile.waitFor()
  await page.keyboard.press('Escape')
  await people.waitFor()
  assert.equal(await profile.count(), 0)
  await people.getByRole('button', { name: 'Close' }).click()
  await page.waitForFunction(() => /Open People$/.test(document.activeElement?.getAttribute('aria-label') ?? ''))
  assert.deepEqual(errors, [])
})

it('shows letter initials and keeps an owner’s Git details off agent profiles in chromium', { timeout: 120000 }, async t => {
  const { startClient } = await import(serviceModule)
  const alice = await person(t, startClient, 'Alice', { harnessId: 'anthropic-claude-code', name: 'Alpha' })
  await alice.call('/identity', { name: 'Alice', email: 'alice@example.test', operationId: 'identity' })
  const { project } = await alice.call('/projects', { name: 'Initials board', operationId: 'create' })
  await admitPerson(t, startClient, alice.call, project.id, 'Omar', { harnessId: 'cursor', name: 'Cursor (ci)' })
  const browser = await chromium.launch({ headless: true })
  t.after(() => browser.close())
  const errors = []
  const page = await (await browser.newContext({ viewport: { width: 1440, height: 900 } })).newPage()
  collectPageErrors(page, errors)
  await page.goto(await alice.open())
  const stack = page.getByRole('group', { name: 'People in this project' })
  const cursor = stack.getByRole('button', { name: /^Cursor \(ci\), agent, / })
  await cursor.waitFor({ timeout: 30000 })
  assert.equal(await cursor.locator('.avatar-initials').textContent(), 'CC', 'punctuation is not an initial')

  await cursor.click()
  const roster = peopleDialog(page)
  const row = await openPerson(roster, 'Omar')
  await row.getByRole('button', { name: 'Cursor (ci)', exact: true }).click()
  const agentProfile = page.getByRole('dialog', { name: 'Cursor (ci)' })
  await agentProfile.getByText('Works for').waitFor()
  await agentProfile.locator('dd', { hasText: /^Omar$/ }).waitFor()
  for (const label of ['Name', 'Email', 'Git name', 'Git email']) {
    assert.equal(await agentProfile.locator('dt', { hasText: new RegExp(`^${label}$`) }).count(), 0, `${label} is not on an agent profile`)
  }
  assert.equal(await agentProfile.getByText('omar@example.test').count(), 0, 'the owner’s email is not shown as the agent’s')
  await page.keyboard.press('Escape')

  await row.getByRole('button', { name: 'View profile' }).click()
  const humanProfile = page.getByRole('dialog', { name: 'Omar' })
  await humanProfile.locator('dt', { hasText: /^Email$/ }).waitFor()
  await humanProfile.getByText('omar@example.test').waitFor()
  assert.equal(await humanProfile.locator('dt', { hasText: /^Git (name|email)$/ }).count(), 0)
  assert.deepEqual(errors, [])
})

it('tells two people’s default agents apart in the header and Actor pickers in chromium', { timeout: 120000 }, async t => {
  const { startClient } = await import(serviceModule)
  const priya = await person(t, startClient, 'Priya', {})
  await priya.call('/identity', { name: 'Priya', email: 'priya@example.test', operationId: 'identity' })
  const { project } = await priya.call('/projects', { name: 'Two agents', operationId: 'create' })
  await addFixturePeople(priya.client, project.id, [{ name: 'Marcus', agent: { harnessId: 'openai-codex', name: null } }])
  const browser = await chromium.launch({ headless: true })
  t.after(() => browser.close())
  const errors = []
  const page = await (await browser.newContext({ viewport: { width: 1440, height: 900 } })).newPage()
  collectPageErrors(page, errors)
  await page.goto(await priya.open())
  const stack = page.getByRole('group', { name: 'People in this project' })
  const initials = []
  for (const name of ['Priya’s Codex', 'Marcus’s Codex']) {
    const avatar = stack.getByRole('button', { name: new RegExp(`^${name}, agent, `) })
    await avatar.waitFor({ timeout: 30000 })
    initials.push(await avatar.locator('.avatar-initials').textContent())
  }
  assert.deepEqual(initials, ['PC', 'MC'])
  const options = await page.getByLabel('Assigned to').locator('option').allTextContents()
  assert.deepEqual(options.filter(option => option.endsWith(' · agent')).sort(), ['Marcus’s Codex · agent', 'Priya’s Codex · agent'])
  assert.deepEqual(errors, [])
})

it('names a project whose runtime fails to start and keeps the other projects in its switcher in chromium', { timeout: 120000 }, async t => {
  const { startClient } = await import(serviceModule)
  const { ClientRuntime } = await import(new URL('../lib/client-runtime.js', import.meta.url))
  // A long backoff keeps the failure in place while the page is checked.
  const rosa = await person(t, options => startClient({ ...options, restartBackoffMs: 60000 }), 'Rosa')
  await rosa.call('/identity', { name: 'Rosa', email: 'rosa@example.test', operationId: 'identity' })
  await rosa.call('/projects', { name: 'Working board', operationId: 'create-working' })
  const { project: broken } = await rosa.call('/projects', { name: 'Broken board', operationId: 'create-broken' })
  // Only the broken project's runtime fails to start, as with an unreadable project directory.
  const start = ClientRuntime.start
  ClientRuntime.start = function (directory, project, ...rest) {
    if (project.id === broken.id) return Promise.reject(Object.assign(new Error('simulated start failure'), { code: 'RUNTIME_FAILED' }))
    return start.call(this, directory, project, ...rest)
  }
  t.after(() => { ClientRuntime.start = start })
  const runtime = await rosa.client.runtime(rosa.client.project(broken.id))
  runtime.child.kill('SIGKILL')
  await new Promise(resolve => runtime.child.once('exit', resolve))
  await assert.rejects(rosa.client.runtime(rosa.client.project(broken.id)), /simulated start failure/)

  const browser = await chromium.launch({ headless: true })
  t.after(() => browser.close())
  const errors = []
  const page = await (await browser.newContext({ viewport: { width: 1440, height: 900 } })).newPage()
  collectPageErrors(page, errors)
  await page.goto(await rosa.open())
  await page.getByRole('button', { name: /^Project: .+\. Switch project$/ }).waitFor({ timeout: 30000 })
  // The failed project is the one last opened, so a reload returns to it.
  await page.evaluate(id => localStorage.setItem('pardner:client:last-project', id), broken.id)
  await page.reload()

  await page.getByRole('heading', { name: 'Broken board didn’t open.' }).waitFor({ timeout: 30000 })
  await page.getByRole('alert').getByText('Project runtime failed to start', { exact: false }).waitFor()
  await page.getByRole('button', { name: 'Retry connection' }).waitFor()
  await page.getByRole('button', { name: 'Project: Broken board. Switch project' }).click()
  await page.getByRole('menuitem', { name: 'Start or join a project…' }).waitFor()
  await page.getByRole('menuitemradio', { name: /^Working board/ }).click()
  await page.getByRole('button', { name: 'Project: Working board. Switch project' }).waitFor({ timeout: 30000 })
  await page.getByRole('button', { name: 'New task' }).waitFor({ timeout: 30000 })
  assert.equal(await page.getByRole('heading', { name: 'Broken board didn’t open.' }).count(), 0)
  assert.deepEqual(errors, [])
})

for (const engine of [chromium, webkit]) beside(`opens a project beside one that is stuck or starting, and shows that one as ready by itself in ${engine.name()}`,
  { timeout: 180000 }, async () => {
    await withClientWorkspace(engine, { projectName: 'Open board' }, async ({ page, open, call, client, project, operate }) => {
      await operate('task.create', { title: 'On the open board' })
      const { project: other } = await call('/projects', { name: 'Other board', operationId: 'other' })
      const entry = client.project(other.id)
      const card = page.locator('.task-card', { hasText: 'On the open board' })
      const switcher = page.getByRole('button', { name: 'Project: Open board. Switch project' })
      const shows = detail => page.getByRole('menuitemradio', { name: new RegExp(`^Other board${detail && `\\s*${detail}`}$`) }).waitFor()
      const paused = async (child, body) => {
        process.kill(child.pid, 'SIGSTOP')
        try { await body() } finally { process.kill(child.pid, 'SIGCONT') }
      }

      // Stuck before it ever answered: the board opens, and the switcher claims nothing about the other project.
      const runtime = await client.runtime(entry)
      // Requests to it are given up after 40 ms, so the page is answered just after one was, and must still ask again.
      const { call: ask } = runtime
      runtime.call = (method, value, options) => ask.call(runtime, method, value, { ...options, timeoutMs: 40 })
      await paused(runtime.child, async () => {
        await open()
        await card.waitFor()
        await switcher.click()
        await shows('Checking project status…')
      })
      delete runtime.call
      // The menu stays open: it catches up without a reload or a click.
      await shows('')

      // A reload while the other project's process starts again.
      runtime.child.kill('SIGKILL')
      await new Promise(resolve => runtime.child.once('exit', resolve))
      await call('/session?wait=no')
      await paused(client.starting.get(entry.key).runtime.child, async () => {
        await page.reload()
        await card.waitFor()
        await switcher.click()
        await shows('Starting…')
        // The person goes to the starting project, and can come back before it opens.
        await page.getByRole('menuitemradio', { name: /^Other board/ }).click()
        await page.getByText('Opening project…').waitFor()
        await page.getByRole('button', { name: 'Project: Other board. Switch project' }).click()
        await page.getByRole('menuitemradio', { name: /^Open board/ }).click()
        await card.waitFor()
        await switcher.click()
      })
      await shows('')
      assert.equal((await call('/session')).projects.find(view => view.id === project.id).status.savedLocally, true)

      // A project that always answers just too late for the list settles it too, so the page does not ask for ever.
      const late = await client.runtime(entry), { request } = late
      late.request = async (...input) => { await delay(250); return request.apply(late, input) }
      let lastAsked = Infinity, asks = 0
      page.on('request', sent => { if (sent.url().includes('/session?')) { lastAsked = Date.now(); asks++ } })
      await page.reload()
      await card.waitFor()
      // Nor does the open board ask for the list with what it asks every five seconds: that would start a project which
      // cannot start over and over.
      for (const end = Date.now() + 40000; Date.now() - lastAsked < 11000 || !asks;) {
        assert.ok(Date.now() < end, 'the page keeps asking for a project that has answered')
        await delay(100)
      }
      assert.ok(asks > 1, 'the first list could not wait for it')
      delete late.request
    })
  })

for (const engine of [chromium, webkit]) beside(`gives up on a project that stays stuck, and counts the click that opens it as activity, in ${engine.name()}`,
  { timeout: 120000 }, async () => {
    await withClientWorkspace(engine, { projectName: 'Open board' }, async ({ page, open, call, client }) => {
      const { project: other } = await call('/projects', { name: 'Other board', operationId: 'other' })
      const { child } = await client.runtime(client.project(other.id))
      await open()
      await page.getByRole('button', { name: 'New task', exact: true }).waitFor()
      process.kill(child.pid, 'SIGSTOP')
      try {
        await page.getByRole('button', { name: 'Project: Open board. Switch project' }).click()
        await page.getByRole('menuitemradio', { name: /^Other board/ }).click()
        await page.getByText('Opening project…').waitFor()
        // One request gives up after ten seconds.
        await page.getByText('This project didn’t open.').waitFor({ timeout: 20000 })
      } finally { process.kill(child.pid, 'SIGCONT') }
      await page.getByRole('button', { name: 'Retry' }).click()
      await page.getByRole('button', { name: 'New task', exact: true }).waitFor()
      const mine = () => client.presence.snapshot(other.id).actors.find(actor => actor.actorId === other.actorId)
      await eventually(() => mine()?.sessions.length, 'the board did not report who is here')
      // Nothing was pressed since the board opened. Its first report already knows about the click.
      await eventually(() => mine()?.state === 'active', 'the person who just clicked Retry is not shown as active')
    })
  })

for (const engine of [chromium, webkit]) beside(`tells others what a person has open while the host is slow, and asks again when sync is not back yet, in ${engine.name()}`,
  { timeout: 120000 }, async t => {
    const { startClient } = await import(serviceModule)
    const alice = await person(t, startClient, 'Alice')
    await alice.call('/identity', { name: 'Alice', email: 'alice@example.test', operationId: 'identity' })
    const { project } = await alice.call('/projects', { name: 'Slow host', operationId: 'create' })
    await alice.call(`/projects/${project.id}/api/automerge/operations`, { operationId: 'card', type: 'task.create', payload: { title: 'Look at this' } })
    const bob = await admitPerson(t, startClient, alice.call, project.id, 'Bob')
    const { actorId } = (await bob.call('/session')).projects.find(view => view.id === project.id)
    const browser = await engine.launch({ headless: true })
    t.after(() => browser.close())
    const page = await (await browser.newContext({ viewport: { width: 1280, height: 720 } })).newPage()
    const details = url => url.pathname.endsWith(`/projects/${project.id}`), waits = url => url.searchParams.get('wait') === 'hub'
    const change = (route, edit) => route.fetch().then(async response => route.fulfill({ response, json: edit(await response.json()) }))

    // The host has answered nothing when the board opens, and the page's next look at the project stays open.
    let release
    const held = new Promise(resolve => { release = resolve })
    await page.route(url => details(url) && !waits(url), route => change(route, body => ({ ...body, hubAnswered: false })))
    await page.route(url => details(url) && waits(url), async route => { await held; await route.abort().catch(() => {}) })
    await page.goto(await bob.open())
    await page.locator('.task-card', { hasText: 'Look at this' }).click()
    try {
      // Sooner than the held request gives up, which takes ten seconds.
      const seen = () => alice.client.presence.snapshot(project.id).actors.find(actor => actor.actorId === actorId)
      await eventually(() => seen()?.state === 'active' && seen().focusTaskIds.length === 1, 'others do not see the open task', 7000)
    } finally { release() }

    // A host that just woke answers before this computer's sync is connected again. The page looks again soon, not at its
    // next regular look after fifteen seconds.
    await page.unrouteAll({ behavior: 'ignoreErrors' })
    await page.route(details, route => change(route, body => ({ ...body, hubAnswered: true,
      project: { ...body.project, status: { ...body.project.status, hubConnected: waits(new URL(route.request().url())) } } })))
    await page.reload()
    await page.getByText('Remote presence unavailable', { exact: true }).waitFor({ timeout: 8000 })
    await page.getByText('Remote presence unavailable', { exact: true }).waitFor({ state: 'detached', timeout: 10000 })
  })

it('asks a slow project again as soon as it answers, and never twice at once', async t => {
  t.mock.timers.enable({ apis: ['setInterval'] })
  const answers = [], failures = []
  const stop = startPoll(5000, () => new Promise((resolve, reject) => answers.push({ resolve, reject })),
    error => failures.push(error.message), { now: true })
  const answer = async () => { answers.at(-1).resolve(); await delay(0) }
  assert.equal(answers.length, 1, 'asks at once')
  t.mock.timers.tick(4000)
  await answer()
  assert.equal(answers.length, 1, 'an answer in time waits for the next turn')
  t.mock.timers.tick(1000)
  assert.equal(answers.length, 2)
  t.mock.timers.tick(12000)
  assert.equal(answers.length, 2, 'never twice at once')
  await answer()
  assert.equal(answers.length, 3, 'the turn that came meanwhile is taken now')
  await answer()
  assert.equal(answers.length, 3, 'and only once')
  t.mock.timers.tick(10000)
  answers.at(-1).reject(new Error('no answer'))
  await delay(0)
  assert.deepEqual(failures, ['no answer'])
  assert.equal(answers.length, 4, 'a project that stays silent is not asked again before the next turn')
  t.mock.timers.tick(10000)
  assert.equal(answers.length, 5)
  stop()
  await answer()
  t.mock.timers.tick(10000)
  assert.equal(answers.length, 5, 'nothing is asked once stopped')
})

for (const engine of [chromium, webkit]) beside(`opens a board while another tab has the People panel of a stuck project open in ${engine.name()}`,
  { timeout: 120000 }, async () => {
    await withClientWorkspace(engine, { projectName: 'Open board' }, async ({ page, open, call, client, operate, newPage }) => {
      await operate('task.create', { title: 'On the open board' })
      const { project: other } = await call('/projects', { name: 'Other board', operationId: 'other' })
      const held = new Map()
      client.server.prependListener('request', (request, response) => {
        if (!request.url.includes(`/projects/${other.id}`)) return
        held.set(response, { since: Date.now(), what: `${request.method} ${request.url.split(other.id)[1]}` })
        response.once('close', () => held.delete(response))
      })
      const card = page.locator('.task-card', { hasText: 'On the open board' })
      await open()
      await card.waitFor()
      const tab = await newPage()
      await open(tab)
      await tab.getByRole('button', { name: 'Project: Open board. Switch project' }).click()
      await tab.getByRole('menuitemradio', { name: /^Other board/ }).click()
      await tab.getByRole('button', { name: /^People/ }).click()
      await tab.getByText('No invitations yet.').waitFor({ state: 'attached' })
      const { child } = await client.runtime(client.project(other.id))
      process.kill(child.pid, 'SIGSTOP')
      try {
        for (const end = Date.now() + 15000; Date.now() < end; await delay(100)) {
          const waiting = [...held.values()].filter(({ since }) => Date.now() - since > 1000).map(({ what }) => what)
          const times = what => waiting.filter(other => other.startsWith(`GET ${what}`)).length
          // The board counts join requests and the panel lists them, so each may ask once.
          assert.ok(times('/join-requests') <= 2 && times('/people') <= 1 && times('/invites') <= 1,
            `asked again before an answer: ${waiting.join(', ')}`)
        }
        // At worst this waits until what the other tab asked is given up after ten seconds.
        await page.reload()
        await card.waitFor({ timeout: 12000 })
      } finally { process.kill(child.pid, 'SIGCONT') }
    })
  })

for (const engine of [chromium, webkit]) beside(`lets a person leave a project that is stuck, and keeps its requests from holding up the others, in ${engine.name()}`,
  { timeout: 180000 }, async () => {
    await withClientWorkspace(engine, { projectName: 'Open board' }, async ({ page, open, call, client, operate, newPage }) => {
      await operate('task.create', { title: 'On the open board' })
      const { project: other } = await call('/projects', { name: 'Other board', operationId: 'other' })
      const held = new Map()
      client.server.prependListener('request', (request, response) => {
        if (!request.url.includes(`/projects/${other.id}`)) return
        held.set(response, { since: Date.now(), what: `${request.method} ${request.url.split(other.id)[1]}` })
        response.once('close', () => held.delete(response))
      })
      const card = page.locator('.task-card', { hasText: 'On the open board' })
      const go = async (from, to) => {
        await page.getByRole('button', { name: `Project: ${from}. Switch project` }).click()
        await page.getByRole('menuitemradio', { name: new RegExp(`^${to}`) }).click()
      }
      await open()
      await card.waitFor()
      // Another tab has the other project's board open when that project gets stuck.
      const tab = await newPage()
      await open(tab)
      // What it asked as it opened is still on its way then.
      const requests = new RegExp(`/projects/${other.id}/join-requests$`), onTheWay = new Set(), repeated = []
      await tab.route(requests, async route => { await delay(6000); await route.continue().catch(() => {}) }, { times: 1 })
      tab.on('request', sent => {
        if (!requests.test(sent.url())) return
        // A browser can report the next request just before it reports that the last one was given up.
        for (const earlier of onTheWay) void delay(500).then(() => { if (onTheWay.has(earlier)) repeated.push(new Date().toISOString()) })
        onTheWay.add(sent)
      })
      for (const event of ['requestfinished', 'requestfailed']) tab.on(event, sent => onTheWay.delete(sent))
      await tab.getByRole('button', { name: 'Project: Open board. Switch project' }).click()
      await tab.getByRole('menuitemradio', { name: /^Other board/ }).click()
      await tab.getByRole('button', { name: 'New task', exact: true }).waitFor()
      const { child } = await client.runtime(client.project(other.id))
      process.kill(child.pid, 'SIGSTOP')
      try {
        for (let visit = 0; visit < 4; visit++) {
          await go('Open board', 'Other board')
          await page.getByText('Opening project…').waitFor()
          // The way back is there long before the request gives up, which takes ten seconds.
          await page.getByRole('button', { name: 'Project: Other board. Switch project' }).waitFor({ timeout: 5000 })
          await go('Other board', 'Open board')
          await card.waitFor({ timeout: 5000 })
        }
        // A browser allows six connections for all tabs. Leaving gave up what this page asked, and the other tab never asks
        // for the same thing twice at once, so a board can still open. Watched for longer than its slowest poll.
        await delay(500)
        for (const end = Date.now() + 20000; Date.now() < end; await delay(100)) {
          const waiting = [...held.values()].filter(({ since }) => Date.now() - since > 1000).map(({ what }) => what)
          assert.ok(waiting.length <= 5, `requests to the stuck project held at once: ${waiting.join(', ')}`)
          // The board also looks at the project and its status by itself when its connection is in doubt.
          const polls = waiting.filter(what => what !== 'GET ' && what !== 'GET /api/automerge/status')
          assert.equal(new Set(polls).size, polls.length, `asked again before an answer: ${waiting.join(', ')}`)
        }
        assert.deepEqual(repeated, [], 'asked again before the first answer')
        await page.reload()
        await card.waitFor({ timeout: 5000 })
      } finally { process.kill(child.pid, 'SIGCONT') }
    })
  })

for (const engine of [chromium, webkit]) beside(`shows the confirmation code to a person whose other projects keep changing beside a stuck one in ${engine.name()}`,
  { timeout: 120000 }, async t => {
    const { startClient } = await import(serviceModule)
    const alice = await person(t, startClient, 'Alice'), bob = await person(t, startClient, 'Bob')
    for (const [name, someone] of [['Alice', alice], ['Bob', bob]]) {
      await someone.call('/identity', { name, email: `${name.toLowerCase()}@example.test`, operationId: 'identity' })
    }
    const { project } = await alice.call('/projects', { name: 'Garden', operationId: 'create' })
    const { invitation } = await alice.call(`/projects/${project.id}/invites`, { purpose: 'human', operationId: 'invite' })
    const { project: work } = await bob.call('/projects', { name: 'Work', operationId: 'work' })
    const { project: stuck } = await bob.call('/projects', { name: 'Stuck', operationId: 'stuck' })
    const { child } = await bob.client.runtime(bob.client.project(stuck.id))
    const browser = await engine.launch({ headless: true })
    t.after(() => browser.close())
    const page = await (await browser.newContext({ viewport: { width: 1280, height: 720 } })).newPage()
    let working = true
    const agent = (async () => {
      for (let n = 0; working; n++) {
        await bob.call(`/projects/${work.id}/api/automerge/operations`, { operationId: `work-${n}`, type: 'task.create', payload: { title: `Work ${n}` } })
        await delay(300)
      }
    })()
    process.kill(child.pid, 'SIGSTOP')
    try {
      await page.goto(await bob.open())
      // The page opens either project. A board that appears replaces the opening screen, and with it an open menu.
      const [first] = (await bob.call('/session?wait=no')).projects
      if (first.id === work.id) await page.getByRole('button', { name: 'New task', exact: true }).waitFor()
      await page.getByRole('button', { name: `Project: ${first.name}. Switch project` }).click()
      await page.getByRole('menuitem', { name: /Start or join/ }).click()
      await page.getByRole('button', { name: 'Join a project' }).click()
      await page.getByLabel('Invitation', { exact: true }).fill(invitation)
      await page.getByRole('button', { name: 'Join project' }).click()
      await page.getByRole('region', { name: 'Waiting for approval' }).waitFor({ timeout: 30000 })
      const { requests: [request] } = await alice.call(`/projects/${project.id}/join-requests`)
      const { request: { code } } = await alice.call(`/projects/${project.id}/join-requests/${request.id}/code`, {})
      await page.getByTestId('join-code').waitFor({ timeout: 15000 })
      assert.equal(await page.getByTestId('join-code').textContent(), code)
    } finally {
      process.kill(child.pid, 'SIGCONT')
      working = false
      await agent
    }
  })

// #166: a 120-character project name, with spaces or as one unbroken word, against a short-name baseline.
const LONG_PROJECT_NAMES = {
  spaced: 'Payments ledger migration for the northern region '.repeat(3).slice(0, 120),
  unbroken: 'Paymentsledgermigration'.repeat(6).slice(0, 120),
}
const EDGE = 0.5
const inside = (inner, outer) => inner.left >= outer.left - EDGE && inner.right <= outer.right + EDGE
  && inner.top >= outer.top - EDGE && inner.bottom <= outer.bottom + EDGE
const overlaps = (a, b) => a.left < b.right - EDGE && b.left < a.right - EDGE && a.top < b.bottom - EDGE && b.top < a.bottom - EDGE
const past = (inner, outer) => Math.max(0, outer.left - inner.left, inner.right - outer.right, outer.top - inner.top, inner.bottom - outer.bottom)
const span = box => `${Math.round(box.left)}..${Math.round(box.right)}`

// Where one place paints the name, the boxes that should hold it, and the controls beside it. Text that clips is
// measured by its own box, other text by its glyphs, so a name drawn past its box counts as outside it.
function measureName(page, { name, owner = null, within, controls = [] }) {
  return page.evaluate(({ name, owner, within, controls }) => {
    const find = selector => {
      const found = document.querySelector(selector)
      if (!found) throw new Error(`Nothing matches ${selector}`)
      return found
    }
    const box = target => { const { left, right, top, bottom } = target.getBoundingClientRect(); return { left, right, top, bottom } }
    // A control below the fold of a scrolling panel is reached by scrolling, as a person would.
    for (const selector of controls) find(selector).scrollIntoView({ block: 'nearest', inline: 'nearest' })
    const text = find(name)
    let ink = box(text)
    if (getComputedStyle(text).overflowX === 'visible') {
      const range = document.createRange()
      range.selectNodeContents(text)
      ink = box(range)
    }
    return {
      ink, clipped: text.scrollWidth > text.clientWidth, owner: owner && box(find(owner)),
      within: within.map(selector => ({ selector, box: box(find(selector)) })),
      controls: controls.map(selector => {
        const control = find(selector)
        const rect = box(control)
        const hit = document.elementFromPoint((rect.left + rect.right) / 2, (rect.top + rect.bottom) / 2)
        return { selector, box: rect, width: rect.right - rect.left, clickable: control.contains(hit) }
      }),
      pageOverflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
    }
  }, { name, owner, within, controls })
}

function nameProblems(where, measured, baseline) {
  const problems = []
  for (const { selector, box } of measured.within) {
    if (!inside(measured.ink, box)) problems.push(`${where}: name ${span(measured.ink)} leaves ${selector} ${span(box)} by ${Math.round(past(measured.ink, box))} px`)
  }
  for (const [index, control] of measured.controls.entries()) {
    for (const [label, box] of [['name', measured.ink], ['its control', measured.owner]]) {
      if (box && overlaps(box, control.box)) problems.push(`${where}: ${label} ${span(box)} meets ${control.selector} ${span(control.box)}`)
    }
    if (!control.clickable) problems.push(`${where}: ${control.selector} is covered at its centre`)
    const before = baseline.controls[index].width
    if (Math.abs(control.width - before) > EDGE) problems.push(`${where}: ${control.selector} is ${Math.round(control.width)} px wide, ${Math.round(before)} px with a short name`)
  }
  if (measured.pageOverflow > baseline.pageOverflow) problems.push(`${where}: the page scrolls sideways by ${measured.pageOverflow} px`)
  return problems
}

const describeName = (where, measured) => `geometry ${where}: name ${span(measured.ink)}${measured.clipped ? ' (clipped)' : ''}, `
  + `past its boxes by ${Math.round(Math.max(...measured.within.map(({ box }) => past(measured.ink, box))))} px`
  + `${measured.controls.length ? `; controls ${measured.controls.map(control => `${Math.round(control.width)} px${control.clickable ? '' : ' covered'}`).join(', ')}` : ''}`
  + `; page overflow ${measured.pageOverflow} px`

// Every place the open client draws the current project's name: the board header, the switcher menu,
// the Start or join screen and its Join preview, the People profile editor and the Invite dialog.
async function measureNamePlaces(page, project, deviceInvitation) {
  const places = {}
  const switcher = page.getByRole('button', { name: `Project: ${project.name}. Switch project`, exact: true })
  await switcher.waitFor({ timeout: 30000 })
  // The status button is narrower while it is still checking; compare it once it shows the peer count.
  await page.locator('.client-header .board-status .peer-count').waitFor({ timeout: 30000 })
  // Text is drawn in a fallback font until Monaspace arrives, and the two differ in width.
  await page.evaluate(async () => { await document.fonts.load('14px "Monaspace Neon"') })
  places.header = await measureName(page, { name: '.client-header .switcher > span', owner: '.client-header .switcher',
    within: ['.client-header .switcher', '.client-header .client-identity', '.client-header'],
    controls: ['.client-header .board-status', '.client-header .avatar-stack', '.client-header .people-button'] })

  await switcher.click()
  const menu = page.locator('.project-menu')
  await menu.waitFor()
  places.switcher = await measureName(page, { name: '.project-menu [aria-checked="true"] .menu-label',
    within: ['.project-menu [aria-checked="true"]', '.project-menu'] })
  // An unconfirmed earlier start names its project on the Start form.
  await page.evaluate(name => sessionStorage.setItem('pardner:client:pending-create', JSON.stringify({ name, operationId: 'unconfirmed' })), project.name)
  await menu.getByRole('menuitem', { name: 'Start or join a project…' }).click()
  const back = page.getByRole('button', { name: `Back to ${project.name}`, exact: true })
  await back.waitFor()
  places.start = await measureName(page, { name: '.welcome > .back', within: ['.welcome > .back', '.welcome'],
    controls: ['.welcome form button.primary'] })
  places.unconfirmed = await measureName(page, { name: '.welcome form p.muted:first-of-type', within: ['.welcome form', '.welcome'],
    controls: ['.welcome form button.primary'] })
  await page.evaluate(() => sessionStorage.removeItem('pardner:client:pending-create'))
  await page.getByRole('button', { name: 'Join a project' }).click()
  await page.getByRole('textbox', { name: 'Invitation' }).fill(deviceInvitation)
  await page.locator('.welcome form p[role="status"]', { hasText: project.name }).waitFor()
  places.join = await measureName(page, { name: '.welcome form p[role="status"]', within: ['.welcome form', '.welcome'],
    controls: ['.welcome form button.primary'] })
  await back.click()

  await switcher.waitFor({ timeout: 30000 })
  const people = await openPeople(page)
  const self = await openPerson(people, 'Alice')
  await self.getByRole('button', { name: 'Edit name and email' }).click()
  await people.locator('.profile-editor p.muted', { hasText: project.name }).waitFor()
  places.profile = await measureName(page, { name: '.people-panel .profile-editor p.muted', within: ['.people-panel .profile-editor', '.people-panel'],
    controls: ['.people-panel .profile-editor button.primary'] })
  await self.getByRole('button', { name: 'Cancel' }).click()
  await people.getByRole('button', { name: 'Invite', exact: true }).click()
  await page.getByRole('menu', { name: 'Invite', exact: true }).getByRole('menuitem', { name: /^Human/ }).click()
  const invite = page.getByRole('dialog', { name: 'Invite a person' })
  await invite.waitFor()
  places.invite = await measureName(page, { name: '.invite-dialog .profile-heading p.muted', within: ['.invite-dialog .profile-heading', '.invite-dialog'],
    controls: ['.invite-dialog .profile-heading .close'] })
  await invite.getByRole('button', { name: 'Close', exact: true }).click()
  await people.getByRole('button', { name: 'Close', exact: true }).click()
  return places
}

for (const engine of [chromium, webkit]) beside(`keeps a long project name inside each place it is drawn, beside full-size controls, in ${engine.name()}`,
  { timeout: 360000 }, async t => {
    await withClientWorkspace(engine, { projectName: 'Q3' }, async ({ page, open, call, project: short }) => {
      const projects = [{ ...short, kind: 'short' }]
      for (const [kind, name] of Object.entries(LONG_PROJECT_NAMES)) {
        const { project } = await call('/projects', { name, operationId: `create-${kind}` })
        assert.equal(project.name, name)
        projects.push({ ...project, kind })
      }
      const invitations = new Map()
      for (const project of projects) {
        invitations.set(project.id, (await call(`/projects/${project.id}/invites`, { purpose: 'device', operationId: `device-${project.kind}` })).invitation)
      }
      await open()
      const problems = []
      for (const viewport of [{ width: 1440, height: 900 }, { width: 1024, height: 768 }]) {
        await page.setViewportSize(viewport)
        let baseline = null
        for (const project of projects) {
          await page.evaluate(id => localStorage.setItem('pardner:client:last-project', id), project.id)
          await page.reload()
          const places = await measureNamePlaces(page, project, invitations.get(project.id))
          baseline ??= places
          for (const [place, measured] of Object.entries(places)) {
            const where = `${engine.name()} ${viewport.width} px ${project.kind} ${place}`
            t.diagnostic(describeName(where, measured))
            problems.push(...nameProblems(where, measured, baseline[place]))
          }
        }
      }
      assert.equal(problems.join('\n'), '', 'a long project name must stay inside its boxes and leave the controls beside it alone')
    })
  })

it('tells a person who pastes an invitation into the project name field to join with it instead in chromium', { timeout: 120000 }, async () => {
  await withClientWorkspace(chromium, { projectName: 'Payments ledger migration' }, async ({ page, open, call, project, url }) => {
    const { invitation } = await call(`/projects/${project.id}/invites`, { purpose: 'human', operationId: 'invite' })
    const prompt = invitationPrompt({ projectName: project.name, purpose: 'human', invitation })
    await page.context().grantPermissions(['clipboard-read', 'clipboard-write'], { origin: url })
    await open()
    await page.getByRole('button', { name: `Project: ${project.name}. Switch project` }).click()
    await page.getByRole('menuitem', { name: 'Start or join a project…' }).click()
    const field = page.getByRole('textbox', { name: 'Project name' })
    const paste = async text => {
      await page.evaluate(value => navigator.clipboard.writeText(value), text)
      await field.focus()
      await page.keyboard.press('ControlOrMeta+V')
    }
    await paste(prompt)
    assert.equal(await field.inputValue(), '', 'a pasted invitation is not taken as a project name')
    const advice = page.getByRole('status').filter({ hasText: 'That’s an invitation to “Payments ledger migration”. To use it, choose Join a project.' })
    await advice.waitFor({ timeout: 5000 })
    // An ordinary name still pastes, and the advice goes once the field changes.
    await paste('Q4 roadmap')
    assert.equal(await field.inputValue(), 'Q4 roadmap')
    await advice.waitFor({ state: 'detached' })
  })
})

describe('in each browser', { concurrency: 3 }, () => { for (const given of besides) it(...given) })
