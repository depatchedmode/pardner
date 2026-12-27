import { it } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { chromium, webkit } from 'playwright'
import { collectPageErrors, eventually, showTaskActions, withClientReplicas, withClientWorkspace } from '../support/client-workspace.js'
import { startCliService } from '../support/cli-resources.js'
import { storedOperationIdFromRequest, taskIdForRequest } from '../lib/operation-identity.js'

for (const engine of [chromium, webkit]) it(`switches board views by keyboard in ${engine.name()}`,
  { timeout: 30000 }, async () => {
    await withClientWorkspace(engine, {}, async ({ page, open, operate }) => {
      await open()
      const views = page.getByRole('tablist', { name: 'Workspace views' })
      const tasks = views.getByRole('tab', { name: 'Tasks', selected: true })
      await tasks.focus()
      await page.keyboard.press('ArrowRight')
      const goals = views.getByRole('tab', { name: 'Goals', selected: true })
      await goals.waitFor()
      assert.equal(await goals.evaluate(node => node === document.activeElement), true)
      await page.getByRole('tabpanel', { name: 'Goals' }).waitFor()
      assert.equal(await page.getByLabel('Assigned to').count(), 0)

      await page.keyboard.press('End')
      await views.getByRole('tab', { name: 'Activity', selected: true }).waitFor()
      await page.getByRole('tabpanel', { name: 'Activity' }).getByRole('heading', { name: 'Activity' }).waitFor()
      await page.getByLabel('Show', { exact: true }).waitFor()

      await page.keyboard.press('Home')
      await tasks.waitFor()
      await page.getByRole('tabpanel', { name: 'Tasks' }).getByRole('heading', { name: /^Open/ }).waitFor()
      assert.equal(await page.getByRole('tabpanel').count(), 1)
      const board = page.getByRole('tabpanel', { name: 'Tasks' })
      await board.getByRole('status').getByText('No tasks yet. Use New task to add the first one.', { exact: true }).waitFor()
      await operate('task.create', { title: 'Default card' })
      await operate('task.create', { title: 'Urgent task', priority: 'p0' })
      await board.getByRole('button', { name: 'Default card', exact: true }).waitFor()
      await board.getByRole('button', { name: /Urgent task.*p0/i }).waitFor()
      assert.equal(await board.getByText('No tasks yet.').count(), 0)
      await page.getByLabel('State filter', { exact: true }).selectOption('ended')
      await board.getByRole('status').getByText('No tasks match these filters.').waitFor()
      await board.getByRole('button', { name: 'Clear filters', exact: true }).press('Enter')
      await board.getByRole('button', { name: 'Default card', exact: true }).waitFor()
      assert.ok(await tasks.evaluate(element => element === document.activeElement))

      await page.setViewportSize({ width: 320, height: 750 })
      const collapsed = page.getByRole('button', { name: 'Filters', expanded: false, exact: true })
      const status = page.getByRole('combobox', { name: 'State filter', exact: true })
      await collapsed.waitFor()
      assert.equal(await status.count(), 0)
      await collapsed.press('Enter')
      await status.waitFor()
      await page.keyboard.press(engine === webkit ? 'Alt+Tab' : 'Tab')
      assert.ok(await page.getByRole('combobox', { name: 'Assigned to' }).evaluate(node => node === document.activeElement))
      await status.selectOption('ended')
      await page.getByRole('button', { name: 'Filters, 1 active', expanded: true }).press('Enter')
      await page.getByRole('button', { name: 'Filters, 1 active', expanded: false }).waitFor()
      assert.equal(await status.count(), 0)
      await board.getByRole('status').getByText('No tasks match these filters.').waitFor()
      await board.getByRole('button', { name: 'Clear filters', exact: true }).press('Enter')
      await collapsed.waitFor()
      assert.ok(await tasks.evaluate(element => element === document.activeElement))
      await page.setViewportSize({ width: 1440, height: 900 })
      await status.waitFor()
      assert.equal(await status.inputValue(), '')
    })
  })

/** Waits until the hub stores `status` for vein `veinId`; a save that never lands fails after ten seconds. */
async function eventuallyStatus(host, veinId, status) {
  const deadline = Date.now() + 10000
  for (;;) {
    const stored = (await host.show('vein', veinId)).vein.outcome
    if (stored === status) return
    assert.ok(Date.now() < deadline, `vein status stayed ${stored}, expected ${status}`)
    await new Promise(resolve => setTimeout(resolve, 50))
  }
}

for (const uuidAvailable of [true, false]) it(
  `uses shared browser operations with crypto.randomUUID ${uuidAvailable ? 'available' : 'unavailable'}`,
  { timeout: 120000 },
  async () => {
    // Alice's client hosts the board; Bob joins it from his own client. Builder is a seeded agent.
    await withClientReplicas(chromium, { humans: ['Alice', 'Bob'], actors: [{ id: 'builder', handle: 'builder', kind: 'agent' }] },
      async ({ people: [host, guest], browser, errors }) => {
    const tasks = async () => Object.values((await host.doc()).tasks)
    try {
      const pages = []
      // Live updates showing the raced vein outcome are held, not lost, until released.
      let delayedVeinId, releaseVeinUpdates = () => { delayedVeinId = undefined }
      for (const person of [host, guest]) {
        const context = await browser.newContext({ viewport: { width: 1440, height: 1000 } })
        if (!uuidAvailable) await context.addInitScript(() => {
          Object.defineProperty(crypto, 'randomUUID', { value: undefined })
        })
        const page = await context.newPage()
        if (person === host) await page.routeWebSocket(/\/projects\/[^/]+\/ws\?/, socket => {
          const server = socket.connectToServer()
          const held = []
          releaseVeinUpdates = () => {
            delayedVeinId = undefined
            for (const message of held.splice(0)) socket.send(message)
          }
          server.onMessage(message => {
            if (delayedVeinId && JSON.parse(message).doc?.veins[delayedVeinId]?.outcome === 'dead-end') held.push(message)
            else socket.send(message)
          })
        })
        collectPageErrors(page, errors)
        await person.open(page)
        pages.push(page)
      }
      const [alice, bob] = pages
      await alice.getByRole('button', { name: 'New task', exact: true }).click()
      assert.equal(await alice.getByLabel('Title', { exact: true }).evaluate(input => input === document.activeElement), true,
        'opening New task focuses the title')
      assert.deepEqual(await alice.getByLabel('Priority', { exact: true }).locator('option').allTextContents(), ['P0', 'P1', 'P2', 'P3'])
      await alice.getByLabel('Title', { exact: true }).fill('   ')
      await alice.getByRole('button', { name: 'Create task', exact: true }).click()
      await alice.getByRole('alert').getByText('Enter a title that is not only spaces.', { exact: true }).waitFor()
      assert.equal((await tasks()).length, 0, 'a blank title never reaches the service')
      await alice
        .getByLabel('Title', { exact: true })
        .fill('Coordinate the first release')
      await alice
        .getByLabel('Description', { exact: true })
        .fill(
          'Keep human decisions and agent progress together, including while offline.',
        )
      await alice
        .getByRole('button', { name: 'Create task', exact: true })
        .click()
      await alice
        .getByRole('heading', {
          name: 'Coordinate the first release',
          exact: true,
        })
        .waitFor()
      await bob
        .getByRole('button', { name: /Coordinate the first release/ })
        .click()
      await alice.getByLabel('Comment', { exact: true }).fill('   ')
      assert.equal(await alice.getByRole('button', { name: 'Add comment', exact: true }).isDisabled(), true)
      await showTaskActions(alice.getByRole('dialog', { name: 'Task details' }))
      await alice.getByRole('button', { name: 'Hand off work', exact: true }).click()
      assert.equal(await alice.getByRole('button', { name: 'Hand off', exact: true }).isDisabled(), true)
      assert.equal(await alice.getByLabel('Assigned to').count(), 1)
      await alice.getByRole('tab', { name: 'Activity', exact: true }).click()
      assert.equal(await alice.getByLabel('Assigned to').count(), 0, 'board filters are hidden off the Tasks view')
      assert.equal(await alice.getByLabel('State filter').count(), 0)
      await alice.getByRole('tab', { name: 'Tasks', exact: true }).click()
      await alice
        .getByLabel('Comment', { exact: true })
        .fill('The requirements are ready for @builder.')
      await alice
        .getByRole('button', { name: 'Add comment', exact: true })
        .click()
      await bob
        .getByText('The requirements are ready for @builder.', { exact: true })
        .waitFor()
      const heading = (page) => page.getByRole('heading', { name: /^Comments \d/ })
      const headingText = async (page) => (await heading(page).textContent()).replace(/\s+/g, ' ').trim()
      await bob.getByText('Comments 1 · 1 new', { exact: true }).waitFor()
      // Alice's comments and new count arrive in the same task-context response, so wait for her rendered comment first.
      await alice.locator('article.comment').getByText('The requirements are ready for @builder.', { exact: true }).waitFor()
      assert.equal(await headingText(alice), 'Comments 1', 'authors are not told their own comment is new')
      assert.equal(await alice.getByText('New', { exact: true }).count(), 0)
      assert.equal(await bob.getByText('New', { exact: true }).count(), 1)
      assert.equal(await alice.getByRole('button', { name: 'Mark all read', exact: true }).count(), 0)
      await bob.getByRole('button', { name: 'Mark all read', exact: true }).press('Enter')
      await bob.getByText('Comments 1', { exact: true }).waitFor()
      assert.equal(await headingText(bob), 'Comments 1')
      assert.equal(await bob.getByRole('button', { name: 'Mark all read', exact: true }).count(), 0)
      assert.ok(await heading(bob).evaluate(element => element === document.activeElement))
      assert.equal(await bob.getByText('New', { exact: true }).count(), 0)
      await bob.getByLabel('Comment', { exact: true }).fill('Seen')
      await bob.getByRole('button', { name: 'Add comment', exact: true }).click()
      await alice.getByText('Comments 2 · 1 new', { exact: true }).waitFor()
      assert.equal(await alice.getByText('New', { exact: true }).count(), 1)
      assert.equal(await alice.locator('.comment.is-new', { hasText: 'Seen' }).count(), 1, 'the tag sits on Bob\'s comment')
      // Bob's board updates after his save answers; wait for its heading, which must not count his own comment as new.
      await bob.getByText('Comments 2', { exact: true }).waitFor()
      assert.equal(await headingText(bob), 'Comments 2', 'Bob sees no new count for his own comment')
      assert.equal(await bob.locator('.mention', { hasText: '@builder' }).count(), 1, 'a delivered mention is chipped')
      await alice.getByLabel('Comment', { exact: true }).fill('ping @buildr ')
      await alice.getByText("@buildr matches no Actor and won't notify anyone.", { exact: true }).waitFor()
      assert.equal(await alice.getByRole('button', { name: 'Add comment', exact: true }).isDisabled(), false)
      await alice.getByLabel('Comment', { exact: true }).fill('ping @bui')
      assert.equal(await alice.locator('.mention-hint').count(), 0, 'a half-typed handle is not flagged')
      await alice.getByLabel('Comment', { exact: true }).fill('')
      await showTaskActions(alice.getByRole('dialog', { name: 'Task details' }))
      await alice
        .getByRole('button', { name: 'Edit task', exact: true })
        .click()
      await alice
        .getByLabel('Title', { exact: true })
        .fill('A stale local draft')
      const taskId = (await tasks())[0].id
      const original = await host.task(taskId)
      await host.operate('task.update', { taskId, updates: { title: 'A newer agent title' }, expectedRevisions: { title: original.revisions.title } }, 'builder')
      await alice
        .getByRole('heading', { name: 'A newer agent title', exact: true })
        .waitFor()
      assert.equal(
        await alice.getByLabel('Title', { exact: true }).inputValue(),
        'A stale local draft',
      )
      await alice
        .getByRole('button', { name: 'Save changes', exact: true })
        .click()
      await alice
        .getByRole('alert')
        .getByText(/draft is preserved/)
        .waitFor()
      assert.equal(
        (await host.task(taskId)).task.title,
        'A newer agent title',
      )
      await alice
        .getByRole('button', { name: 'Cancel edit', exact: true })
        .click()
      await alice.getByLabel('Recipient', { exact: true }).selectOption('builder')
      await alice.getByLabel('Handoff message', { exact: true }).fill('Please implement and record the evidence.')
      await host.operate('task.update', { taskId, updates: { assignee: 'builder' }, expectedRevisions: { assignee: (await host.task(taskId)).revisions.assignee } })
      await alice.getByRole('button', { name: 'Use latest task details', exact: true }).waitFor()
      assert.equal(await alice.getByRole('button', { name: 'Hand off', exact: true }).isDisabled(), true)
      assert.equal(await alice.getByLabel('Handoff message', { exact: true }).inputValue(), 'Please implement and record the evidence.')
      await alice.getByRole('button', { name: 'Use latest task details', exact: true }).click()
      await alice.getByRole('button', { name: 'Hand off', exact: true }).click()
      await bob
        .getByText('Please implement and record the evidence.', { exact: true })
        .waitFor()
      assert.equal((await host.task(taskId)).task.assignee, 'builder')
      let lost = false
      const attempts = []
      await alice.route('**/automerge/operations', async route => {
        const operation = route.request().postDataJSON()
        if (operation.type === 'comment.add') attempts.push(operation)
        if (!lost && operation.type === 'comment.add') {
          lost = true
          assert.equal((await route.fetch()).status(), 200)
          await route.abort('failed')
        } else await route.continue()
      })
      await alice.getByLabel('Comment', { exact: true }).fill('Confirm exactly once after a lost response')
      await alice.getByRole('button', { name: 'Add comment', exact: true }).click()
      await alice.getByRole('button', { name: 'Retry saved request', exact: true }).click()
      await alice.getByRole('button', { name: 'Retry saved request', exact: true }).waitFor({ state: 'hidden' })
      assert.equal(await alice.getByLabel('Comment', { exact: true }).inputValue(), '')
      assert.equal((await host.task(taskId)).comments.filter(comment => comment.content === 'Confirm exactly once after a lost response').length, 1)
      assert.equal(attempts.length, 2)
      assert.deepEqual(attempts[0], attempts[1])
      await alice.unroute('**/automerge/operations')

      await alice.route('**/automerge/operations', route => route.fulfill({
        status: 400, contentType: 'application/json',
        body: JSON.stringify({ code: 'AMBIGUOUS_ACTOR', error: 'Ambiguous Actor: choose another reference' }),
      }))
      await alice.getByLabel('Comment', { exact: true }).fill('Preserve this draft after Actor rejection')
      await alice.getByRole('button', { name: 'Add comment', exact: true }).click()
      await alice.getByRole('alert').getByText(/Ambiguous Actor/).waitFor()
      assert.equal(await alice.getByRole('button', { name: 'Retry saved request', exact: true }).count(), 0)
      assert.equal(await alice.getByLabel('Comment', { exact: true }).inputValue(), 'Preserve this draft after Actor rejection')
      await alice.unroute('**/automerge/operations')

      let releaseSnapshot, captureSnapshot
      const released = new Promise(resolve => { releaseSnapshot = resolve })
      const captured = new Promise(resolve => { captureSnapshot = resolve })
      await alice.route('**/automerge/doc', async route => {
        const response = await route.fetch()
        captureSnapshot(await response.json())
        await released
        await route.fulfill({ response })
      })
      try {
        await alice.getByLabel('Comment', { exact: true }).fill('Save while another Actor creates work')
        await alice.getByRole('button', { name: 'Add comment', exact: true }).click()
        const oldSnapshot = await captured
        const created = await host.operate('task.create', { title: 'Arrived during an HTTP refresh' }, 'builder')
        const newCard = alice.getByRole('button', { name: /Arrived during an HTTP refresh/ })
        await newCard.waitFor()
        assert.equal(oldSnapshot.doc.tasks[created.result.taskId], undefined)
        releaseSnapshot()
        // This action waits for refresh() to finish and the write controls to unlock.
        await showTaskActions(alice.getByRole('dialog', { name: 'Task details' }))
        await alice.getByRole('button', { name: 'Edit task', exact: true }).click()
        assert.equal(await newCard.isVisible(), true, 'an older HTTP response must not replace the WebSocket update')
        await alice.getByRole('button', { name: 'Cancel edit', exact: true }).click()
      } finally {
        releaseSnapshot()
        await alice.unroute('**/automerge/doc')
      }
      const output = resolve('output/playwright')
      await mkdir(output, { recursive: true })
      await alice.getByRole('button', { name: 'Close', exact: true }).click()
      await host.operate('task.create', { title: 'Review the handoff evidence', assignee: guest.actorId })
      await alice
        .getByRole('button', { name: /Review the handoff evidence/ })
        .waitFor()
      const vein = (await host.operate('vein.create', { title: 'Evidence-first reviews', goal: { title: 'Ship the first release' } })).result
      const reviewTask = (await tasks()).find(task => task.title === 'Review the handoff evidence')
      await host.operate('task.link-vein', { veinId: vein.veinId, taskId: reviewTask.id })
      await host.operate('todo.add', { taskId: reviewTask.id, to: guest.actorId, text: 'Check the evidence' })
      await host.operate('task.update', { taskId: reviewTask.id, updates: { outcome: 'dead-end' },
        expectedRevisions: { outcome: (await host.task(reviewTask.id)).revisions.outcome } })
      await alice.getByRole('region', { name: 'Ended' })
        .getByRole('button', { name: /Review the handoff evidence/ }).waitFor()
      await alice.getByLabel('State filter').selectOption('open')
      await alice.getByRole('tab', { name: 'Goals', exact: true }).click()
      const goal = alice.getByRole('article', { name: 'Ship the first release' })
      await goal.getByText('Ready for a verdict', { exact: true }).waitFor()
      const veinRow = goal.locator(`li[data-vein-id="${vein.veinId}"]`)
      const veinStatus = alice.getByLabel('Outcome of vein Evidence-first reviews', { exact: true })
      assert.equal(await veinStatus.inputValue(), '')
      assert.match(await veinRow.textContent(), /1 task/)
      assert.match(await veinRow.textContent(), /1 open to-do/)
      assert.equal(await veinRow.locator('.record-status').textContent(), 'Open', 'state is shown separately from the editable verdict')
      await alice.screenshot({ path: join(output, 'pardner-goals.png'), fullPage: true })

      // A pending request disables the record selects, and Retry still works.
      let lostVerdict = false
      await alice.route('**/automerge/operations', async route => {
        if (!lostVerdict && route.request().postDataJSON().type === 'vein.update') {
          lostVerdict = true
          await route.abort('failed')
        } else await route.continue()
      })
      await veinStatus.selectOption('completed')
      const retryVerdict = veinRow.getByRole('button', { name: 'Retry saved request', exact: true })
      await retryVerdict.waitFor()
      assert.equal(await veinStatus.isDisabled(), true, 'pending request disables the vein select')
      assert.equal(await alice.getByLabel('Outcome of goal Ship the first release', { exact: true }).isDisabled(), true)
      await retryVerdict.press('Enter')
      await goal.getByText('Ready for a verdict', { exact: true }).waitFor({ state: 'hidden' })
      await alice.waitForFunction(() => document.activeElement?.getAttribute('aria-label') === 'Outcome of vein Evidence-first reviews')
      await alice.unroute('**/automerge/operations')
      assert.equal((await host.show('vein', vein.veinId)).vein.outcome, 'completed')
      assert.equal(await veinStatus.inputValue(), 'completed')
      await veinStatus.selectOption('')
      await goal.getByText('Ready for a verdict', { exact: true }).waitFor()
      await veinStatus.selectOption('completed')
      await goal.getByText('Ready for a verdict', { exact: true }).waitFor({ state: 'hidden' })
      await alice.waitForFunction(() => document.activeElement?.getAttribute('aria-label') === 'Outcome of vein Evidence-first reviews')

      // A stale change from Bob's client lands in the vein row, never a task panel.
      // The write can be rejected before the live update reaches the browser.
      delayedVeinId = vein.veinId
      let raced = false
      await alice.route('**/automerge/operations', async route => {
        if (raced) return route.continue()
        raced = true
        const current = (await host.show('vein', vein.veinId)).revisions.outcome
        const holds = async (person, revisions) => JSON.stringify((await person.show('vein', vein.veinId)).revisions.outcome) === JSON.stringify(revisions)
        await eventually(() => holds(guest, current), 'Bob did not receive the current vein outcome')
        const { operationId } = await guest.operate('vein.update', { veinId: vein.veinId, updates: { outcome: 'dead-end' }, expectedRevisions: { outcome: current } })
        await eventually(() => holds(host, [operationId]), 'Bob’s outcome did not reach the host')
        await route.continue()
      })
      await veinStatus.selectOption('abandoned')
      const staleVerdict = veinRow.getByRole('alert')
      await staleVerdict.getByText('Your selection was not saved.', { exact: true }).waitFor()
      // While the live update is held back the author may still be unconfirmed, but the stored outcome is named.
      await staleVerdict.getByText(/^(Outcome now shows Dead end|Bob · human changed Outcome to Dead end)$/).waitFor()
      const staleText = await staleVerdict.innerText()
      assert.doesNotMatch(staleText, /draft/)
      assert.doesNotMatch(staleText, /refresh its context/)
      assert.equal(await alice.locator('.side-panel [role="alert"]').count(), 0)
      // Once updates flow again the reread vein names who saved it.
      releaseVeinUpdates()
      await staleVerdict.getByText('Bob · human changed Outcome to Dead end', { exact: true }).waitFor({ timeout: 30000 })
      await staleVerdict.getByRole('button', { name: 'Dismiss', exact: true }).click()
      assert.equal(await veinStatus.inputValue(), 'dead-end', 'the select falls back to the stored value')
      await veinStatus.selectOption('completed')
      await veinRow.getByRole('alert').waitFor({ state: 'hidden' })
      await alice.unroute('**/automerge/operations')
      // The alert clears when the value changes, before the save answers: wait for the stored value.
      await eventuallyStatus(host, vein.veinId, 'completed')

      // A task panel open over Goals must not make "Status" ambiguous.
      await alice.getByRole('tab', { name: 'Tasks', exact: true }).click()
      await alice.getByLabel('State filter').selectOption('ended')
      await alice.getByRole('button', { name: /Review the handoff evidence/ }).click()
      await showTaskActions(alice.getByRole('dialog', { name: 'Task details' }))
      await alice.getByLabel('Outcome', { exact: true }).waitFor()
      await alice.getByRole('tab', { name: 'Goals', exact: true }).click()
      assert.equal(await alice.getByLabel('Outcome', { exact: true }).count(), 1)
      await alice.getByRole('button', { name: 'Close', exact: true }).click()
      await alice.getByRole('tab', { name: 'Tasks', exact: true }).click()
      await alice.getByLabel('State filter').selectOption('open')
      await alice.getByRole('tab', { name: 'Goals', exact: true }).click()

      const goalStatus = alice.getByLabel('Outcome of goal Ship the first release', { exact: true })
      await goalStatus.focus()
      await goalStatus.selectOption('completed')
      await alice.waitForFunction(() => document.activeElement?.getAttribute('aria-label') === 'Outcome of goal Ship the first release')
      const [goalId] = (await host.show('vein', vein.veinId)).vein.goalIds
      assert.equal((await host.show('goal', goalId)).goal.outcome, 'completed')
      assert.equal((await host.show('vein', vein.veinId)).vein.outcome, 'completed', 'achieving a goal leaves its veins alone')
      assert.equal(await veinStatus.inputValue(), 'completed')
      await alice.screenshot({ path: join(output, 'pardner-goals-achieved.png'), fullPage: true })

      await goalStatus.selectOption('')
      await goalStatus.evaluate(element => element.value === '')
      await veinStatus.selectOption('')
      await goal.getByText('Ready for a verdict', { exact: true }).waitFor()
      await goal.getByRole('button', { name: 'Evidence-first reviews', exact: true }).click()
      await alice.getByRole('button', { name: /Review the handoff evidence.*Evidence-first reviews/ }).waitFor()
      assert.equal(await alice.getByLabel('State filter').inputValue(), '', 'showing a vein clears filters that could hide its tasks')
      assert.equal(await alice.getByRole('button', { name: /Arrived during an HTTP refresh/ }).count(), 0,
        'the vein filter hides tasks outside the vein')
      await alice.getByLabel('Vein', { exact: true }).selectOption('')
      await alice.getByRole('button', { name: /Arrived during an HTTP refresh/ }).first().waitFor()
      await alice.screenshot({
        path: join(output, 'pardner-desktop.png'),
        fullPage: true,
      })
      await bob.setViewportSize({ width: 390, height: 844 })
      await bob.screenshot({
        path: join(output, 'pardner-mobile.png'),
        fullPage: true,
      })
      assert.equal(
        await bob.evaluate(
          () => document.documentElement.scrollWidth <= window.innerWidth,
        ),
        true,
      )
      assert.deepEqual(errors, [])
    } catch (error) {
      for (const context of browser?.contexts() || []) {
        for (const page of context.pages())
          console.error(await page.locator('body').innerText())
      }
      console.error(errors)
      throw error
    }
    })
  },
)

// Reads one pixel column of an element screenshot; used to see scroll shadows.
async function pixelColumn(page, locator, x) {
  const png = (await locator.screenshot()).toString('base64')
  return page.evaluate(async ({ png, x }) => {
    const image = new Image()
    image.src = `data:image/png;base64,${png}`
    await image.decode()
    const canvas = document.createElement('canvas')
    canvas.width = image.width
    canvas.height = image.height
    const context = canvas.getContext('2d')
    context.drawImage(image, 0, 0)
    const column = x < 0 ? image.width + x : x
    const { data } = context.getImageData(column, Math.floor(image.height / 2), 1, 1)
    return [data[0], data[1], data[2]]
  }, { png, x })
}

const MARKDOWN_FIXTURE = [
  '# Heading one',
  '',
  '## Heading two',
  '',
  '### Heading three',
  '',
  'Descriptions and comments use the same reading scale.',
  '',
  '- Keep related changes together.',
  '  - Leave room for a nested list.',
  '- Check each change before sharing it.',
  '',
  '> A quoted decision from the review.',
  '',
  '- [ ] Write the failing assertion first',
  '- [x] Keep **bold** and `code` inline in a task item',
  '',
  `| ${Array.from({ length: 12 }, (_, index) => `Measurement${String(index + 1).padStart(2, '0')}`).join(' | ')} |`,
  `|${' --- |'.repeat(12)}`,
  `| ${Array.from({ length: 12 }, (_, index) => `value${index + 1}`).join(' | ')} |`,
  '',
  '```',
  `const line = '${'x'.repeat(200)}'`,
  '```',
  '',
  '```',
  'short()',
  '```',
].join('\n')

for (const engine of [chromium, webkit]) it(`uses one type size with quieter authored headings in ${engine.name()}`, { timeout: 60000 }, async () => {
  await withClientWorkspace(engine, { contextOptions: { viewport: { width: 1440, height: 900 } } }, async ({ page, operate, open }) => {
    const { result: { taskId } } = await operate('task.create', { title: 'Render the Markdown fixture', description: MARKDOWN_FIXTURE })
    await operate('comment.add', { taskId, text: MARKDOWN_FIXTURE })
    await open()
    await page.getByRole('button', { name: /Render the Markdown fixture/ }).click()
    const panel = page.getByRole('dialog', { name: 'Task details' })
    const description = panel.locator('.markdown').first()
    const comment = panel.locator('.comment .markdown')
    await comment.getByRole('heading', { name: 'Heading one' }).waitFor()
    const styles = target => target.evaluate(root => {
      const pick = (selector, ...properties) => {
        const style = getComputedStyle(root.querySelector(selector))
        return Object.fromEntries(properties.map(property => [property, style[property]]))
      }
      return {
        prose: pick('p', 'fontSize', 'lineHeight'),
        list: pick('ul', 'paddingInlineStart', 'marginBlockStart'),
        nestedList: pick('ul ul', 'paddingInlineStart', 'marginBlockStart'),
        listItem: pick('ul > li + li', 'marginBlockStart'),
        h1: pick('h1', 'fontSize', 'fontWeight', 'lineHeight', 'marginTop'),
        h2: pick('h2', 'fontSize', 'fontWeight', 'lineHeight'),
        h3: pick('h3', 'fontSize', 'fontWeight', 'color'),
        quote: pick('blockquote', 'borderLeftWidth', 'borderLeftStyle', 'color', 'paddingLeft'),
        td: pick('td', 'borderTopWidth', 'borderLeftWidth', 'paddingTop', 'paddingLeft', 'borderCollapse'),
        th: pick('th', 'backgroundColor'),
        pre: pick('pre', 'backgroundImage', 'backgroundAttachment'),
        checkbox: pick('input[type=checkbox]', 'width', 'minHeight', 'paddingLeft'),
        muted: getComputedStyle(document.documentElement).getPropertyValue('--muted').trim(),
        mutedColor: (() => { const probe = document.createElement('span'); probe.style.color = 'var(--muted)'; root.append(probe); const color = getComputedStyle(probe).color; probe.remove(); return color })(),
      }
    })
    const fromDescription = await styles(description)
    assert.deepEqual(await styles(comment), fromDescription, 'descriptions and comments render Markdown identically')
    const size = value => parseFloat(value)
    const composerType = await panel.getByRole('textbox', { name: 'Comment', exact: true }).evaluate(node => {
      const { fontSize, lineHeight } = getComputedStyle(node)
      return { fontSize, lineHeight }
    })
    const discussionType = await panel.locator('.task-discussion').evaluate(node => {
      const style = selector => getComputedStyle(node.querySelector(selector))
      return {
        headingSize: style('h3').fontSize,
        headingColor: style('h3').color,
        countSize: style('h3 span').fontSize,
        countColor: style('h3 span').color,
        dateSize: style('time').fontSize,
        countFigures: style('h3 span').fontVariantNumeric,
        dateOffset: style('time').marginBlockStart,
      }
    })
    assert.equal(composerType.fontSize, fromDescription.prose.fontSize, 'composing and reading use the same body size')
    assert.equal(composerType.lineHeight, fromDescription.prose.lineHeight, 'composing and reading use the same leading')
    assert.deepEqual([
      await page.locator('body').evaluate(node => getComputedStyle(node).fontSize),
      discussionType.headingSize, discussionType.countSize, discussionType.dateSize,
      fromDescription.h1.fontSize, fromDescription.h2.fontSize, fromDescription.h3.fontSize,
      fromDescription.prose.fontSize, composerType.fontSize,
    ], Array(9).fill('14px'))
    assert.equal(await panel.getByRole('heading', { name: 'Render the Markdown fixture', exact: true })
      .evaluate(node => getComputedStyle(node).fontSize), '17.5px')
    assert.equal(discussionType.countColor, fromDescription.mutedColor, 'the count is muted')
    assert.notEqual(discussionType.countColor, discussionType.headingColor)
    assert.equal(discussionType.countFigures, 'tabular-nums')
    assert.equal(discussionType.dateOffset, '0px', 'comment dates align to the author line')
    assert.ok(size(fromDescription.prose.lineHeight) >= size(fromDescription.prose.fontSize) * 1.5)
    assert.ok(size(fromDescription.list.paddingInlineStart) < 40, 'bullets use less indentation than the browser default')
    assert.equal(fromDescription.nestedList.paddingInlineStart, fromDescription.list.paddingInlineStart)
    assert.ok(size(fromDescription.list.marginBlockStart) > size(fromDescription.listItem.marginBlockStart), 'item spacing is smaller than the gap between text blocks')
    assert.ok(await description.evaluate(node => Boolean(node.compareDocumentPosition(document.querySelector('section[aria-label="GitHub issues"]')) & Node.DOCUMENT_POSITION_FOLLOWING)),
      'task instructions precede issue management in reading order')
    assert.ok(Number(fromDescription.h1.fontWeight) >= 700 && Number(fromDescription.h2.fontWeight) >= 700, 'h1 and h2 are bold')
    assert.equal(fromDescription.h3.color, fromDescription.mutedColor, 'h3 is muted')
    assert.ok(size(fromDescription.quote.borderLeftWidth) >= 2 && fromDescription.quote.borderLeftStyle === 'solid')
    assert.equal(fromDescription.quote.color, fromDescription.mutedColor, 'blockquote text is muted')
    assert.equal(fromDescription.td.borderTopWidth, '1px')
    assert.equal(fromDescription.td.borderLeftWidth, '1px')
    assert.ok(size(fromDescription.td.paddingTop) >= 6 && size(fromDescription.td.paddingLeft) >= 10, 'cells have at least 6×10px padding')
    assert.notEqual(fromDescription.th.backgroundColor, 'rgba(0, 0, 0, 0)', 'header cells are tinted')
    assert.match(fromDescription.pre.backgroundImage, /gradient/)
    assert.match(fromDescription.pre.backgroundAttachment, /local/)

    for (const target of [description, comment]) {
      assert.equal(await target.getByRole('table').count(), 1, 'the wrapped table keeps table semantics')
      const scroll = await target.locator('.md-table').evaluate(wrapper => ({
        overflows: wrapper.scrollWidth > wrapper.clientWidth, overflowX: getComputedStyle(wrapper).overflowX,
        table: getComputedStyle(wrapper.querySelector('table')).display,
      }))
      assert.deepEqual(scroll, { overflows: true, overflowX: 'auto', table: 'table' }, 'a wide table scrolls inside .md-table')
      const [long, short] = await target.locator('pre').all()
      assert.equal(await long.evaluate(pre => pre.scrollWidth > pre.clientWidth), true)
      assert.equal(await short.evaluate(pre => pre.scrollWidth > pre.clientWidth), false)
      // Compare with the code background itself: a sampled pixel inside the block
      // can land on glyph antialiasing, which varies with the platform's fonts.
      const codeBackground = await short.evaluate(pre => getComputedStyle(pre).backgroundColor.match(/\d+/g).slice(0, 3).map(Number))
      const shortEdge = await pixelColumn(page, short, -3)
      const longEdge = await pixelColumn(page, long, -3)
      assert.deepEqual(shortEdge, codeBackground, 'a short code block shows no scroll shadow')
      assert.ok(Math.max(...longEdge.map((channel, index) => Math.abs(channel - codeBackground[index]))) >= 8,
        `an overflowing code block shows a scroll shadow (${longEdge} vs ${codeBackground})`)
    }
    assert.equal(await panel.evaluate(aside => aside.scrollWidth <= aside.clientWidth), true, 'wide Markdown never widens the panel')
    const output = resolve('output/playwright')
    await mkdir(output, { recursive: true })
    await description.screenshot({ path: join(output, `pardner-markdown-${engine.name()}.png`) })

    for (const width of [1440, 375]) {
      await page.setViewportSize({ width, height: 900 })
      for (const target of [description, comment]) {
        const items = await target.locator('li.task-list-item').evaluateAll(list => list.map(item => {
          const checkbox = item.querySelector('input[type=checkbox]')
          const text = [...item.childNodes].find(node => node.nodeType === Node.TEXT_NODE && node.textContent.trim())
          const range = document.createRange()
          range.selectNodeContents(text)
          const line = range.getClientRects()[0]
          const box = checkbox.getBoundingClientRect()
          const li = item.getBoundingClientRect()
          return { checkbox: { left: box.left, right: box.right, top: box.top, width: box.width, height: box.height },
            text: { left: line.left, top: line.top, height: line.height }, li: { left: li.left, right: li.right, top: li.top } }
        }))
        assert.equal(items.length, 2)
        for (const { checkbox, text, li } of items) {
          const where = `at ${width}: ${JSON.stringify({ checkbox, text, li })}`
          assert.ok(checkbox.width <= 16, `checkbox is at most 16px wide ${where}`)
          assert.ok(checkbox.right <= text.left, `checkbox sits left of its text ${where}`)
          assert.ok(Math.abs((checkbox.top + checkbox.height / 2) - (text.top + text.height / 2)) <= 4, `checkbox shares the first line ${where}`)
          assert.ok(checkbox.left >= li.left && checkbox.right <= li.right && checkbox.top >= li.top - 4, `checkbox stays inside its item ${where}`)
        }
      }
    }
    // The signed-in Actor's own presence on this task arrives with a presence poll (every 5 s), and its avatar is a
    // Tab stop between Close and Task actions. Wait for it, so the order checked does not depend on how fast we got here.
    const here = panel.getByRole('button', { name: 'Alice, human, active, on this task. Open profile', exact: true })
    await here.waitFor({ timeout: 15000 })
    const close = panel.getByRole('button', { name: 'Close', exact: true })
    await close.focus()
    await page.keyboard.press(engine === webkit ? 'Alt+Tab' : 'Tab')
    assert.ok(await here.evaluate(element => element === document.activeElement))
    await page.keyboard.press(engine === webkit ? 'Alt+Tab' : 'Tab')
    assert.ok(await panel.getByText('Task actions', { exact: true }).evaluate(element => element === document.activeElement))
    for (const name of ['Table', 'Code block']) {
      await page.keyboard.press(engine === webkit ? 'Alt+Tab' : 'Tab')
      const region = description.getByRole('region', { name, exact: true })
      assert.ok(await region.evaluate(element => element === document.activeElement))
      await page.keyboard.press('ArrowRight')
      await page.waitForFunction(label => document.activeElement?.getAttribute('aria-label') === label && document.activeElement.scrollLeft > 0, name, { timeout: 3000 })
      await page.keyboard.press('ArrowLeft')
      await page.waitForFunction(() => document.activeElement.scrollLeft === 0, null, { timeout: 3000 })
    }
    assert.equal(await description.locator('pre').last().getAttribute('tabindex'), null, 'short code does not add a tab stop')
  })
})

// Runs `count` seeding operations a batch at a time.
async function seed(count, operation, batch = 25) {
  for (let start = 0; start < count; start += batch)
    await Promise.all(Array.from({ length: Math.min(batch, count - start) }, (_, offset) => operation(start + offset)))
}

for (const engine of [chromium, webkit]) it(`keeps the app frame in the viewport and scrolls its regions in ${engine.name()}`, { timeout: 120000 }, async () => {
  await withClientWorkspace(engine, { contextOptions: { viewport: { width: 1024, height: 700 } } }, async ({ page, operate, open }) => {
    const created = []
    await seed(40, async index => created.push((await operate('task.create', {
      title: `Backlog task ${index + 1}`, description: 'Seeded to overflow one column.',
    })).result.taskId))
    await seed(260, index => operate('comment.add', { taskId: created[0], text: `Activity event ${index + 1}` }))
    await seed(12, index => operate('vein.create', {
      title: `Vein ${index + 1}`, goal: { title: `Goal ${index + 1}`, description: 'Seeded to overflow the goals view.' },
    }))
    await open()
    await page.getByRole('button', { name: /Backlog task 40/ }).waitFor()
    const nav = name => page.getByRole('tablist', { name: 'Workspace views' }).getByRole('tab', { name, exact: true })
    const frame = () => page.evaluate(() => {
      const top = selector => document.querySelector(selector).getBoundingClientRect().top
      const newTask = document.querySelector('.new-task-fab').getBoundingClientRect()
      return {
        fits: document.scrollingElement.scrollHeight <= innerHeight + 1,
        scrollHeight: document.scrollingElement.scrollHeight, innerHeight,
        scrollY, header: top('header'), nav: top('nav'), newTask: newTask.top, newTaskBottom: newTask.bottom,
      }
    })
    const assertFrame = async where => {
      const state = await frame()
      assert.equal(state.fits, true, `document stays within the viewport ${where}: ${JSON.stringify(state)}`)
      assert.equal(state.scrollY, 0, `the document never scrolls ${where}`)
      assert.ok(state.header >= 0 && state.nav >= 0 && state.newTask >= 0, `header, nav and New task stay visible ${where}: ${JSON.stringify(state)}`)
      assert.ok(state.innerHeight - state.newTaskBottom >= 16, `New task stays inset from the bottom ${where}`)
    }
    const scrollMain = () => page.locator('main').evaluate(main => { main.scrollTop = 1e6; return main.scrollTop })

    for (const [width, height] of [[1024, 700], [1440, 900], [1920, 1080]]) {
      await page.setViewportSize({ width, height })
      const at = view => `on ${view} at ${width}×${height}`
      await nav('Tasks').click()
      await assertFrame(at('Tasks'))
      const backlog = page.getByRole('region', { name: 'Open' })
      assert.ok(await backlog.evaluate(column => { column.scrollTop = 1e6; return column.scrollTop }) > 0, `the long column scrolls inside itself ${at('Tasks')}`)
      await assertFrame(`after scrolling a column ${at('Tasks')}`)
      assert.ok(await backlog.evaluate(column => {
        const lastCard = column.querySelector('.task-card:last-child').getBoundingClientRect()
        const action = document.querySelector('.new-task-fab').getBoundingClientRect()
        return lastCard.bottom < action.top
      }), 'the last card can scroll clear of the floating action')
      assert.equal(await backlog.getByRole('heading').evaluate(heading => {
        const column = heading.parentElement.getBoundingClientRect()
        return Math.abs(heading.getBoundingClientRect().top - column.top) < 40
      }), true, 'the column heading stays in view while its cards scroll')
      const board = await page.locator('.board').evaluate(board => {
        const overflows = board.scrollWidth > board.clientWidth
        board.scrollLeft = 1e6
        return { overflows, scrolled: board.scrollLeft > 0, page: document.scrollingElement.scrollWidth <= innerWidth }
      })
      if (width === 1024) assert.deepEqual(board, { overflows: false, scrolled: false, page: true }, 'the four lanes fit the full-width board')

      await nav('Goals').click()
      await page.getByRole('article', { name: 'Goal 12' }).waitFor()
      await assertFrame(at('Goals'))
      assert.ok(await scrollMain() > 0, `the goals region scrolls ${at('Goals')}`)
      await assertFrame(`after scrolling ${at('Goals')}`)

      await nav('Activity').click()
      await page.getByText(/commented on/).first().waitFor()
      assert.equal(await page.locator('main').evaluate(main => main.scrollTop), 0, 'a view switch starts at the top')
      assert.ok(await page.locator('.activity article').count() >= 100)
      if (width === 1024) assert.equal(await page.locator('.activity article').count(), 100, 'Activity pages at 100 rows')
      await assertFrame(at('Activity'))
      assert.equal(await page.evaluate(() => document.scrollingElement.scrollWidth <= innerWidth), true, `no sideways overflow with the Activity filters ${at('Activity')}`)
      assert.ok(await scrollMain() > 0, `the activity region scrolls ${at('Activity')}`)
      await assertFrame(`after scrolling ${at('Activity')}`)
      if (width === 1024) {
        await page.getByRole('button', { name: 'Show older activity', exact: true }).click()
        await page.locator('.activity article').nth(100).waitFor()
        assert.ok(await page.locator('.activity article').count() > 100)
        assert.ok(await scrollMain() > 0, `the activity region still scrolls ${at('Activity')}`)
        await assertFrame(`after paging ${at('Activity')}`)
      }
    }

    await page.setViewportSize({ width: 320, height: 700 })
    await nav('Tasks').click()
    const createTask = page.getByRole('button', { name: 'New task', exact: true })
    const initialPosition = await box(createTask)
    await page.evaluate(() => window.scrollTo(0, document.scrollingElement.scrollHeight))
    await page.waitForFunction(() => scrollY > 0)
    assert.deepEqual(await box(createTask), initialPosition, 'the floating action does not move when the phone board scrolls')
    const lastCard = page.getByRole('region', { name: 'Open' }).locator('.task-card:last-child')
    assert.ok((await box(lastCard)).bottom < initialPosition.top, 'the last phone card can scroll clear of the floating action')

    // A request lost before the service saw it stays pending across a reload.
    await page.setViewportSize({ width: 1024, height: 700 })
    await page.route('**/automerge/operations', route => route.abort('failed'))
    await nav('Tasks').click()
    await page.getByRole('button', { name: 'New task', exact: true }).click()
    await page.getByLabel('Title', { exact: true }).fill('Lost before the service saw it')
    await page.getByRole('button', { name: 'Create task', exact: true }).click()
    await page.getByRole('button', { name: 'Retry saved request', exact: true }).waitFor()
    await page.unroute('**/automerge/operations')
    await page.reload()
    await page.getByText('A request is awaiting confirmation.').waitFor()
    for (const view of ['Tasks', 'Goals', 'Activity']) {
      await nav(view).click()
      if (view === 'Activity') await page.locator('.activity article').first().waitFor()
      await assertFrame(`with the pending notice on ${view} at 1024×700`)
      if (view !== 'Tasks') assert.ok(await scrollMain() > 0)
      await assertFrame(`after scrolling with the pending notice on ${view} at 1024×700`)
    }
    await page.screenshot({ path: join(resolve('output/playwright'), `pardner-frame-${engine.name()}.png`), fullPage: true })
  })
})

for (const engine of [chromium, webkit]) it(`never overflows sideways at mid widths and never leaves a panel sliver in ${engine.name()}`, { timeout: 120000 }, async () => {
  await withClientWorkspace(engine, { contextOptions: { viewport: { width: 1440, height: 900 } } }, async ({ page, operate, open, actorId }) => {
    const longTitle = `Evidence-first reviews for the companion devices ${'and their long-running agent handoffs '.repeat(3)}`.slice(0, 120)
    assert.equal(longTitle.length, 120)
    const { result: { veinId } } = await operate('vein.create', { title: longTitle, goal: { title: 'Ship the first release' } })
    const review = await operate('task.create', { title: 'Review the handoff evidence', veinIds: [veinId] })
    await operate('todo.add', { taskId: review.result.taskId, to: actorId, text: 'Read the release evidence' })
    await operate('task.create', { title: 'Coordinate the first release', outcome: 'completed' })
    await operate('task.create', { title: 'Plan the next milestone' })
    await open()
    await page.getByRole('button', { name: /Review the handoff evidence/ }).waitFor()
    const vein = page.getByLabel('Vein', { exact: true })
    const widths = [...Array.from({ length: 101 }, (_, index) => 320 + index * 16), 761, 767, 768, 839, 840, 867]
    const sweep = async when => {
      const overflowing = []
      for (const width of widths) {
        await page.setViewportSize({ width, height: 900 })
        const scrollWidth = await page.evaluate(() => document.scrollingElement.scrollWidth)
        if (scrollWidth > width) overflowing.push(`${width}→${scrollWidth}`)
      }
      assert.deepEqual(overflowing, [], `the page never scrolls sideways ${when}`)
    }
    await sweep('with no vein selected')
    await page.setViewportSize({ width: 1440, height: 900 })
    assert.equal(await vein.getAttribute('title'), 'All veins')
    await vein.selectOption(veinId)
    assert.equal(await vein.getAttribute('title'), longTitle, 'the Vein select names the full selected vein')
    await sweep('with the long vein selected')

    for (const width of [1024, 1440, 1920]) {
      await page.setViewportSize({ width, height: 900 })
      const filters = await page.getByRole('navigation', { name: 'Workspace views' }).evaluate(nav => {
        const style = getComputedStyle(nav)
        return {
          right: nav.getBoundingClientRect().right - parseFloat(style.paddingRight),
          labels: [...nav.querySelectorAll('label')].map(label => {
            const box = label.getBoundingClientRect()
            return { left: box.left, right: box.right, select: label.querySelector('select').getBoundingClientRect().width }
          }),
        }
      })
      const where = `at ${width}: ${JSON.stringify(filters)}`
      assert.equal(filters.labels.length, 4)
      for (const [index, label] of filters.labels.entries()) {
        assert.ok(label.select <= 191, `filter selects keep their share ${where}`)
        if (index) assert.ok(label.left - filters.labels[index - 1].right <= 10, `filters form one group ${where}`)
      }
      assert.ok(Math.abs(filters.labels.at(-1).right - filters.right) <= 1, `filters sit at the right of the nav ${where}`)
    }

    await page.setViewportSize({ width: 768, height: 1024 })
    await page.getByRole('button', { name: /Review the handoff evidence/ }).click()
    const panel = page.getByRole('dialog', { name: 'Task details' })
    await panel.getByRole('heading', { name: 'Review the handoff evidence', exact: true }).waitFor()
    const close = panel.getByRole('button', { name: 'Close', exact: true })
    await close.waitFor()
    const closeBox = await close.boundingBox()
    assert.ok(closeBox.x + closeBox.width <= 768, `Close sits inside the viewport at 768: ${JSON.stringify(closeBox)}`)
    for (const width of [761, 768, 800, 839, 840, 867, 1024]) {
      await page.setViewportSize({ width, height: 900 })
      const { innerWidth, panelWidth } = await panel.evaluate(aside => ({ innerWidth, panelWidth: aside.getBoundingClientRect().width }))
      const sliver = innerWidth - panelWidth
      assert.ok(sliver === 0 || sliver >= 160, `the board beside the panel is 0 or ≥ 160px at ${width}, got ${sliver}`)
    }
  })
})

// Box of a locator, or null when it is absent.
const box = locator => locator.evaluate(element => {
  const { top, bottom, left, right } = element.getBoundingClientRect()
  return { top, bottom, left, right }
})

for (const engine of [chromium, webkit]) it(`shows errors where the work is in ${engine.name()}`, { timeout: 120000 }, async () => {
  await withClientWorkspace(engine, { contextOptions: { viewport: { width: 1440, height: 900 } } }, async ({ page, task, operate, open }) => {
    const { result: { taskId } } = await operate('task.create', { title: 'Route errors to the work' })
    await open()
    const panel = page.getByRole('dialog', { name: 'Task details' })
    const alert = page.getByRole('alert')

    // Blank title: a compact field error attached to its input.
    await page.getByRole('button', { name: 'New task', exact: true }).click()
    const title = page.getByLabel('Title', { exact: true })
    const description = page.getByLabel('Description', { exact: true })
    const before = await box(description)
    await title.fill('   ')
    await page.getByRole('button', { name: 'Create task', exact: true }).click()
    await alert.getByText('Enter a title that is not only spaces.', { exact: true }).waitFor()
    assert.equal(await title.getAttribute('aria-invalid'), 'true')
    const [input, fieldError, after] = [await box(title), await box(alert), await box(description)]
    const lineHeight = await alert.evaluate(element => parseFloat(getComputedStyle(element).lineHeight))
    assert.ok(fieldError.top >= input.bottom && fieldError.top - input.bottom <= 8, `the field error sits ≤ 8px below its input: ${JSON.stringify({ input, fieldError })}`)
    assert.ok(fieldError.bottom - fieldError.top <= lineHeight + 1, 'the field error is one line')
    assert.ok(after.top - before.top <= lineHeight + 8, `the field error adds at most one line: ${before.top} → ${after.top}`)
    assert.notEqual(await title.evaluate(element => getComputedStyle(element).borderTopColor),
      await description.evaluate(element => getComputedStyle(element).borderTopColor), 'the invalid input has a danger border')
    await page.getByRole('button', { name: 'Close', exact: true }).click()

    // Error, notice and warning have distinct, tokenised tones; the notice is not red.
    const tones = await page.evaluate(() => Object.fromEntries(['error', 'notice', 'notice warning'].map(className => {
      const probe = document.createElement('div')
      probe.className = className
      document.querySelector('.board-content').append(probe)
      const style = getComputedStyle(probe)
      const tone = { border: style.borderBottomColor, background: style.backgroundColor, color: style.color }
      probe.remove()
      return [className, tone]
    })))
    assert.equal(new Set(Object.values(tones).map(tone => tone.border)).size, 3, `distinct borders: ${JSON.stringify(tones)}`)
    assert.notEqual(tones.notice.color, tones.error.color, 'the notice does not use the error colour')
    assert.notEqual(tones.notice.background, tones.error.background, 'the notice does not use the error background')

    const openTask = async () => {
      await page.getByRole('button', { name: /Route errors to the work|A newer agent title/ }).click()
      await panel.getByLabel('Comment', { exact: true }).waitFor()
    }
    for (const width of [375, 1440]) {
      await page.setViewportSize({ width, height: 900 })
      // STALE_UPDATE renders inside the edit form, above Save changes, and Cancel edit clears it.
      await openTask()
      await showTaskActions(panel)
      await panel.getByRole('button', { name: 'Edit task', exact: true }).click()
      await panel.getByLabel('Title', { exact: true }).fill(`A stale local draft at ${width}`)
      const { revisions } = await task(taskId)
      await operate('task.update', { taskId: taskId, updates: { title: `A newer agent title ${width}` }, expectedRevisions: { title: revisions.title } })
      await panel.getByRole('heading', { name: `A newer agent title ${width}`, exact: true }).waitFor()
      await panel.getByRole('button', { name: 'Save changes', exact: true }).click()
      await alert.getByText(/draft is preserved/).waitFor()
      assert.equal(await panel.getByRole('alert').count(), 1, `the stale error renders inside the panel at ${width}`)
      assert.equal(await panel.getByRole('region', { name: 'Edit task' }).getByRole('alert').count(), 1, `the stale error renders inside the edit form at ${width}`)
      const save = await box(panel.getByRole('button', { name: 'Save changes', exact: true }))
      const cancel = await box(panel.getByRole('button', { name: 'Cancel edit', exact: true }))
      const notice = await box(alert)
      assert.ok(notice.bottom <= save.top && notice.bottom <= cancel.top, `the error sits above Save/Cancel at ${width}: ${JSON.stringify({ notice, save, cancel })}`)
      assert.equal(await alert.getByRole('button', { name: 'Dismiss', exact: true }).count(), 1, 'a non-pending error can be dismissed')
      await panel.getByRole('button', { name: 'Cancel edit', exact: true }).click()
      assert.equal(await alert.count(), 0, `Cancel edit clears the error at ${width}`)
      await panel.getByRole('button', { name: 'Close', exact: true }).click()
    }

    // A lost response keeps Retry inside the panel, then on the page after Escape; it replays exactly once.
    await page.setViewportSize({ width: 375, height: 812 })
    await openTask()
    const attempts = []
    let dropped = 0
    await page.route('**/automerge/operations', async route => {
      const operation = route.request().postDataJSON()
      if (operation.type === 'comment.add') attempts.push(operation)
      if (operation.type === 'comment.add' && dropped === 0) {
        dropped++
        assert.equal((await route.fetch()).status(), 200)
        await route.abort('failed')
      } else if (operation.type === 'comment.add' && dropped === 1) {
        dropped++
        await route.abort('failed')
      } else await route.continue()
    })
    await panel.getByLabel('Comment', { exact: true }).fill('Replay this comment once')
    await panel.getByRole('button', { name: 'Add comment', exact: true }).click()
    await panel.getByRole('alert').getByRole('button', { name: 'Retry saved request', exact: true }).waitFor()
    const lostText = await panel.getByRole('alert').innerText()
    assert.match(lostText, /local Pardner client did not respond/, 'a lost response names the local client')
    assert.ok(!lostText.includes('Failed to fetch'), `no raw browser error: ${lostText}`)
    assert.equal(await page.getByRole('button', { name: 'Dismiss', exact: true }).count(), 0, 'a pending error cannot be dismissed')
    const commentForm = panel.getByRole('button', { name: 'Add comment', exact: true }).locator('xpath=ancestor::form')
    assert.equal(await commentForm.getByRole('alert').count(), 1, 'the comment error renders in the comment form')
    await page.keyboard.press('Escape')
    await panel.waitFor({ state: 'detached' })
    await page.getByText('A request is awaiting confirmation.').waitFor()
    assert.equal(await alert.count(), 0, 'Escape clears the error but not the pending request')
    await page.getByRole('button', { name: 'Retry saved request', exact: true }).click()
    // The second attempt is lost before the service sees it: the page slot keeps Retry in flow under the header.
    await alert.getByRole('button', { name: 'Retry saved request', exact: true }).waitFor()
    const slot = await page.locator('.board-content > .error').evaluate(element => ({
      position: getComputedStyle(element).position, top: element.getBoundingClientRect().top,
      header: document.querySelector('header').getBoundingClientRect().bottom,
    }))
    assert.notEqual(slot.position, 'fixed', 'the page error is in normal flow')
    assert.ok(slot.top >= slot.header - 1, `the page error sits under the header: ${JSON.stringify(slot)}`)
    assert.equal(await page.getByRole('button', { name: 'Dismiss', exact: true }).count(), 0)
    const retry = page.getByRole('button', { name: 'Retry saved request', exact: true })
    const { promise: refreshReleased, resolve: releaseRefresh } = Promise.withResolvers()
    const holdRefresh = async route => {
      await refreshReleased
      await route.continue()
    }
    await page.route('**/automerge/doc', holdRefresh)
    try {
      const refreshing = page.waitForRequest('**/automerge/doc')
      await retry.click()
      await refreshing
      await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))))
      assert.equal(await retry.isVisible(), true, 'retry stays visible while the confirmed board is loading')
    } finally {
      releaseRefresh()
      await page.unroute('**/automerge/doc', holdRefresh)
    }
    await retry.waitFor({ state: 'hidden' })
    assert.equal((await task(taskId)).comments.filter(comment => comment.content === 'Replay this comment once').length, 1)
    assert.equal(attempts.length, 3)
    assert.deepEqual(attempts[0], attempts[2])
    await page.unroute('**/automerge/operations')

    // AMBIGUOUS_ACTOR: Dismiss clears the alert and keeps the draft.
    await openTask()
    assert.equal(await panel.getByLabel('Comment', { exact: true }).inputValue(), '', 'a successful retry from the board clears the submitted draft')
    await page.route('**/automerge/operations', route => route.fulfill({
      status: 400, contentType: 'application/json',
      body: JSON.stringify({ code: 'AMBIGUOUS_ACTOR', error: 'Ambiguous Actor: choose another reference' }),
    }))
    await panel.getByLabel('Comment', { exact: true }).fill('Keep this draft')
    await panel.getByRole('button', { name: 'Add comment', exact: true }).click()
    await commentForm.getByRole('alert').getByText(/Ambiguous Actor/).waitFor()
    await alert.getByRole('button', { name: 'Dismiss', exact: true }).click()
    assert.equal(await alert.count(), 0, 'Dismiss clears the error')
    assert.equal(await panel.getByLabel('Comment', { exact: true }).inputValue(), 'Keep this draft')
    await page.unroute('**/automerge/operations')
  })
})

for (const engine of [chromium, webkit]) it(`moves focus into panels and back to their opener in ${engine.name()}`, { timeout: 120000 }, async () => {
  await withClientWorkspace(engine, { contextOptions: { viewport: { width: 1440, height: 900 } } }, async ({ page, doc, task, operate, open }) => {
    const { result: { taskId } } = await operate('task.create', { title: 'Keep focus where the work is' })
    await operate('task.create', { title: 'A neighbouring card' })
    await open()

    const panel = page.getByRole('dialog', { name: 'Task details' })
    const heading = panel.getByRole('heading', { level: 2 })
    const focused = () => page.evaluate(() => {
      const element = document.activeElement
      return { tag: element?.tagName, text: element?.textContent?.trim(), taskId: element?.dataset?.taskId, label: element?.getAttribute('aria-label') }
    })
    const waitForFocus = (predicate, arg) => page.waitForFunction(predicate, arg, { timeout: 5000 })
    const card = page.locator(`.task-card[data-task-id="${taskId}"]`)

    // The initial focus move finishes before the new controls can receive their first input.
    const initialFocus = await page.evaluateHandle(() => {
      const state = { headingFocused: false }
      const observer = new MutationObserver(() => {
        const heading = document.querySelector('[aria-label="Task details"] .panel-heading h2:has(bdi)')
        if (!heading) return
        state.headingFocused = document.activeElement === heading
        observer.disconnect()
      })
      observer.observe(document.body, { childList: true, subtree: true })
      return state
    })
    await card.click()
    await heading.getByText('Keep focus where the work is', { exact: true }).waitFor()
    assert.equal(await initialFocus.evaluate(state => state.headingFocused), true, 'focus is set when Task details mounts')
    await initialFocus.dispose()
    assert.equal(await card.getAttribute('aria-current'), 'true', 'the open card is current')
    const neighbour = page.getByRole('button', { name: /A neighbouring card/ })
    assert.equal(await neighbour.getAttribute('aria-current'), null)
    // Buttons transition their border colour, so wait for it to settle.
    await page.waitForFunction(() => document.getAnimations().length === 0)
    const borders = await page.evaluate(id => ({
      open: getComputedStyle(document.querySelector(`.task-card[data-task-id="${id}"]`)).borderTopColor,
      other: getComputedStyle([...document.querySelectorAll('.task-card')].find(card => card.dataset.taskId !== id)).borderTopColor,
      selectedWidth: getComputedStyle(document.querySelector(`.task-card[data-task-id="${id}"]`)).borderInlineStartWidth,
    }), taskId)
    assert.match(borders.open, /^rgb\((\d+), \1, \1\)$/, 'the selected border is neutral')
    assert.equal(borders.selectedWidth, '3px', 'the selected card has a heavier leading edge')
    assert.notEqual(borders.open, borders.other)
    await page.keyboard.press('Escape')
    await waitForFocus(id => document.activeElement?.dataset.taskId === id, taskId)
    await card.click()
    await waitForFocus(() => document.activeElement?.matches('.side-panel h2'))
    await panel.getByRole('button', { name: 'Close', exact: true }).click()
    await waitForFocus(id => document.activeElement?.dataset.taskId === id, taskId)

    // New task focuses Title; Close returns to New task.
    await page.getByRole('button', { name: 'New task', exact: true }).click()
    await waitForFocus(() => document.activeElement?.name === 'title')
    await page.getByRole('dialog', { name: 'New task' }).getByRole('button', { name: 'Close', exact: true }).click()
    await waitForFocus(() => document.activeElement?.textContent === 'New task')

    // Edit task focuses Title; Cancel edit and Save changes return to Task actions; a failed Save focuses Save changes.
    await card.click()
    await waitForFocus(() => document.activeElement?.matches('.side-panel h2'))
    const editTask = panel.getByRole('button', { name: 'Edit task', exact: true })
    await showTaskActions(panel)
    await editTask.click()
    await waitForFocus(() => document.activeElement?.name === 'title' && Boolean(document.activeElement.closest('.editor')))
    await panel.getByRole('button', { name: 'Cancel edit', exact: true }).click()
    await waitForFocus(() => document.activeElement?.textContent.trim() === 'Task actions')
    await showTaskActions(panel)
    await editTask.click()
    await panel.getByLabel('Title', { exact: true }).fill('Keep focus where the work is, edited')
    await panel.getByRole('button', { name: 'Save changes', exact: true }).click()
    await heading.getByText('Keep focus where the work is, edited', { exact: true }).waitFor()
    await waitForFocus(() => document.activeElement?.textContent.trim() === 'Task actions')
    await showTaskActions(panel)
    await editTask.click()
    await panel.getByLabel('Title', { exact: true }).fill('A stale draft')
    const { revisions } = await task(taskId)
    await operate('task.update', { taskId, updates: { title: 'A newer title' }, expectedRevisions: { title: revisions.title } })
    await heading.getByText('A newer title', { exact: true }).waitFor()
    await panel.getByRole('button', { name: 'Save changes', exact: true }).click()
    await page.getByRole('alert').getByText(/draft is preserved/).waitFor()
    await waitForFocus(() => document.activeElement?.textContent === 'Save changes')
    await panel.getByRole('button', { name: 'Cancel edit', exact: true }).click()
    await page.keyboard.press('Escape')

    // An Activity button is an opener too.
    await page.getByRole('navigation', { name: 'Workspace views' }).getByRole('tab', { name: 'Activity', exact: true }).click()
    const activityButton = page.locator('.activity article button[data-task-id]').first()
    const activityLabel = await activityButton.textContent()
    await activityButton.click()
    await waitForFocus(() => document.activeElement?.matches('.side-panel h2'))
    await page.keyboard.press('Escape')
    await waitForFocus(text => document.activeElement?.closest('.activity') && document.activeElement.textContent === text, activityLabel)
    await page.getByRole('navigation', { name: 'Workspace views' }).getByRole('tab', { name: 'Tasks', exact: true }).click()

    // After creating a task its card becomes the opener.
    await page.getByRole('button', { name: 'New task', exact: true }).click()
    await page.getByLabel('Title', { exact: true }).fill('Created with focus kept')
    await page.getByRole('button', { name: 'Create task', exact: true }).click()
    await heading.getByText('Created with focus kept', { exact: true }).waitFor()
    await waitForFocus(() => document.activeElement?.matches('.side-panel h2'))
    const createdId = Object.values((await doc()).tasks).find(task => task.title === 'Created with focus kept').id
    await page.keyboard.press('Escape')
    await waitForFocus(id => document.activeElement?.dataset.taskId === id, createdId)
  })
})

const focusIsVisible = () => {
  const element = document.activeElement
  const box = element.getBoundingClientRect()
  return element.contains(document.elementFromPoint((box.left + box.right) / 2, (box.top + box.bottom) / 2))
}

async function assertPanelCoversNewTask(panel, action, position) {
  assert.deepEqual(await box(action), position, 'New task stays in the same corner when the panel opens')
  assert.ok(await panel.evaluate((element, { left, right, top, bottom }) => {
    const bounds = element.getBoundingClientRect()
    return bounds.left <= left && bounds.right >= right && bounds.top <= top && bounds.bottom >= bottom
      && element.contains(document.elementFromPoint((left + right) / 2, (top + bottom) / 2))
  }, position), 'the panel covers New task and receives pointer input above it')
  assert.equal(await action.evaluate(element => {
    element.focus()
    return element === document.activeElement
  }), false, 'the covered button cannot receive keyboard focus')
}

for (const engine of [chromium, webkit]) it(`keeps focus visible beside desktop task panels in ${engine.name()}`, { timeout: 60000 }, async () => {
  await withClientWorkspace(engine, {}, async ({ page, operate, open }) => {
    await operate('task.create', { title: 'Read the release checklist' })
    const { result: { taskId } } = await operate('task.create', { title: 'Archive completed release', outcome: 'completed' })
    await open()
    const card = page.getByRole('button', { name: /Read the release checklist/ })
    const panel = page.getByRole('dialog', { name: 'Task details' })
    const lastCard = page.getByRole('button', { name: /Archive completed release/ })
    const action = page.locator('.new-task-fab')
    const position = await box(action)
    await card.press('Enter')
    await panel.getByRole('heading', { name: 'Read the release checklist' }).focus()
    await assertPanelCoversNewTask(panel, action, position)
    await page.keyboard.press(engine === webkit ? 'Alt+Shift+Tab' : 'Shift+Tab')
    assert.ok(await lastCard.evaluate(element => element === document.activeElement))
    await page.waitForFunction(focusIsVisible, null, { timeout: 3000 })
    assert.ok(await lastCard.evaluate(element => {
      const card = element.getBoundingClientRect()
      const board = element.closest('.board').getBoundingClientRect()
      return card.left >= board.left && card.right <= board.right
    }), 'keyboard focus reveals the full card')
    await page.keyboard.press('Enter')
    await panel.getByRole('heading', { name: 'Archive completed release' }).waitFor()

    const selectionIsVisible = () => {
      const card = document.querySelector('.task-card[aria-current]')
      const bounds = card.getBoundingClientRect()
      const board = card.closest('.board').getBoundingClientRect()
      return bounds.left >= board.left && bounds.right <= board.right
    }
    await page.setViewportSize({ width: 1024, height: 768 })
    await page.waitForFunction(selectionIsVisible, null, { timeout: 3000 })
    const board = page.locator('.board')
    assert.equal(await board.evaluate(element => element.clientWidth), 512)

    await board.evaluate(element => { element.scrollLeft = 0 })
    await operate('comment.add', { taskId, text: 'Keep the board wherever I scrolled it.' })
    await panel.getByText('Keep the board wherever I scrolled it.', { exact: true }).waitFor()
    assert.equal(await board.evaluate(element => element.scrollLeft), 0)

    await showTaskActions(panel)
    await panel.getByRole('combobox', { name: 'Outcome', exact: true }).selectOption('')
    await page.getByRole('region', { name: 'Open', exact: true }).getByRole('button', { name: 'Archive completed release', exact: true }).waitFor()
    await page.waitForFunction(selectionIsVisible, null, { timeout: 3000 })
  })
})

for (const engine of [chromium, webkit]) it(`keeps focus in full-width task panels in ${engine.name()}`, { timeout: 60000 }, async () => {
  await withClientWorkspace(engine, {
    contextOptions: { viewport: { width: 320, height: 700 } },
    actors: [{ id: 'reviewer', displayName: 'Alexandria Montgomery with a long display name for board reviews' }],
  }, async ({ page, operate, open }) => {
    const { result: { taskId } } = await operate('task.create', { title: 'Review the release checklist', assignee: 'reviewer' })
    const repository = `release-team/${'stagingbuild'.repeat(8)}`
    await operate('task.link-issue', { taskId, repository, number: 77 })
    await operate('task.create', { title: 'A neighbouring card' })
    await open()
    const newTask = page.getByRole('button', { name: 'New task', exact: true })
    const newTaskBox = await box(newTask)
    assert.equal(await page.locator('header').getByRole('button', { name: 'New task', exact: true }).count(), 0)
    assert.ok(newTaskBox.bottom <= 684 && newTaskBox.top >= 600, 'New task is inset near the bottom at 320px')
    const card = page.getByRole('button', { name: /Review the release checklist/ })
    const panel = page.getByRole('dialog', { name: 'Task details' })
    const contextRoute = '**/automerge/task/*/context*'
    let release
    const held = new Promise(resolve => { release = resolve })
    await page.route(contextRoute, async route => {
      await held
      await route.continue()
    })
    try {
      await card.press('Enter')
      await panel.getByRole('status').getByText('Opening task…').waitFor()
      await assertPanelCoversNewTask(panel, page.locator('.new-task-fab'), newTaskBox)
      await page.waitForFunction(() => document.activeElement?.closest('.side-panel[aria-modal="true"]'))
      await page.waitForFunction(() => document.querySelector('.task-card')?.closest('[inert]'))
    } finally {
      release()
    }

    const heading = panel.getByRole('heading', { name: 'Review the release checklist' })
    await heading.waitFor()
    const hasPanelFocus = () => Boolean(document.activeElement?.closest('.side-panel'))
    const keys = engine === webkit ? ['Alt+Shift+Tab', 'Alt+Tab'] : ['Shift+Tab', 'Tab']
    for (const key of keys) {
      await heading.focus()
      await page.keyboard.press(key)
      assert.ok(await page.evaluate(hasPanelFocus), `${key} stays within the full-width panel`)
      await page.waitForFunction(focusIsVisible, null, { timeout: 3000 })
    }
    const issue = panel.getByRole('textbox', { name: 'Link GitHub issue' })
    const comment = panel.getByRole('textbox', { name: 'Comment', exact: true })
    const reference = panel.getByRole('link', { name: repository + '#77', exact: true })
    await reference.waitFor()
    assert.ok(await panel.evaluate(element => element.scrollWidth <= element.clientWidth), 'the full issue reference stays inside the panel')
    await issue.focus()
    await page.keyboard.press(keys[1])
    assert.ok(await comment.evaluate(element => element === document.activeElement), 'Tab reaches the pinned composer after the task content')
    await page.waitForFunction(focusIsVisible, null, { timeout: 3000 })
    await page.keyboard.press(keys[1])
    assert.ok(await heading.evaluate(element => element === document.activeElement))
    await page.waitForFunction(focusIsVisible, null, { timeout: 3000 })

    const taskActions = panel.getByText('Task actions', { exact: true })
    const editTask = panel.getByRole('button', { name: 'Edit task', exact: true })
    await taskActions.waitFor()
    assert.equal(await editTask.count(), 0, 'editing is hidden when Task actions is closed')
    await taskActions.press('Enter')
    await editTask.press('Enter')
    const assignee = panel.getByRole('combobox', { name: 'Assignee' })
    assert.equal(await assignee.inputValue(), 'reviewer')
    assert.ok(await panel.evaluate(element => element.scrollWidth <= element.clientWidth), 'a long assignee does not widen the panel')
    await panel.getByRole('button', { name: 'Cancel edit', exact: true }).click()
    await page.waitForFunction(() => document.activeElement?.textContent?.trim() === 'Task actions')

    assert.equal(await panel.locator('.discussion-title svg').count(), 0, 'a hosted task shows no routine save notice')
    const close = panel.getByRole('button', { name: 'Close', exact: true })
    const titleBox = await box(heading)
    const closeBox = await box(close)
    assert.ok(titleBox.right <= closeBox.left, 'the title and Close do not overlap at 320px')
    assert.ok(titleBox.top < closeBox.bottom && titleBox.bottom > closeBox.top, 'the title and Close share one row')
    assert.equal(await close.textContent(), '')
    assert.deepEqual(await close.evaluate(element => {
      const style = getComputedStyle(element)
      return [style.width, style.height, style.borderRadius]
    }), ['44px', '44px', '50%'])
    await comment.fill('A draft that stays open')
    await page.setViewportSize({ width: 1440, height: 900 })
    await page.waitForFunction(() => !document.querySelector('.task-card')?.closest('[inert]'))
    assert.equal(await panel.locator('.discussion-title svg').count(), 0)
    await page.setViewportSize({ width: 844, height: 390 })
    await page.waitForFunction(() => document.querySelector('.side-panel')?.getAttribute('aria-modal') === 'true')
    assert.deepEqual(await panel.evaluate(element => {
      const bounds = element.getBoundingClientRect()
      return [bounds.top, bounds.width, bounds.height, element.getAttribute('aria-modal')]
    }), [0, 844, 390, 'true'], 'the landscape panel fills the viewport and makes the board inert')
    assert.equal(await comment.inputValue(), 'A draft that stays open')
    await page.setViewportSize({ width: 839, height: 900 })
    await page.waitForFunction(() => document.activeElement?.closest('.side-panel[aria-modal="true"]'))
    await comment.press('Escape')
    assert.equal(await comment.inputValue(), 'A draft that stays open')
    await panel.getByRole('button', { name: 'Close', exact: true }).click()
    await page.waitForFunction(() => document.activeElement?.textContent.includes('Review the release checklist'))
    assert.ok(await card.evaluate(element => element === document.activeElement))
    await card.press('Enter')
    assert.equal(await comment.inputValue(), 'A draft that stays open')
    await issue.focus()
    await page.keyboard.press('Escape')
    await panel.waitFor({ state: 'detached' })
    await page.getByRole('button', { name: /A neighbouring card/ }).press('Enter')
    assert.equal(await comment.inputValue(), '', 'drafts are private to their task')
    await panel.getByRole('button', { name: 'Close', exact: true }).click()
    await card.press('Enter')
    assert.equal(await comment.inputValue(), 'A draft that stays open', 'Escape outside the composer keeps its draft')
    await panel.getByRole('button', { name: 'Close', exact: true }).click()

    const createPosition = await box(newTask)
    await newTask.click()
    const create = page.getByRole('dialog', { name: 'New task' })
    await page.waitForFunction(() => document.activeElement?.name === 'title' && document.activeElement.closest('[aria-modal="true"]'))
    await assertPanelCoversNewTask(create, page.locator('.new-task-fab'), createPosition)
    assert.ok(await card.evaluate(element => element.closest('[inert]') !== null))
    await create.getByRole('button', { name: 'Close', exact: true }).click()
    await page.waitForFunction(() => document.activeElement?.textContent === 'New task')
  })
})

for (const engine of [chromium, webkit]) it(`retries a failed task read without closing the panel in ${engine.name()}`, { timeout: 60000 }, async () => {
  await withClientWorkspace(engine, { contextOptions: { viewport: { width: 390, height: 700 } } }, async ({ page, operate, open }) => {
    await operate('task.create', { title: 'Recover the release checklist', description: 'Verify the sign-off.' })
    await open()
    const card = page.getByRole('button', { name: /Recover the release checklist/ })
    const panel = page.getByRole('dialog', { name: 'Task details' })
    const alert = panel.getByRole('alert')
    const retry = alert.getByRole('button', { name: 'Retry', exact: true })
    let attempts = 0
    let release
    const held = new Promise(resolve => { release = resolve })
    await page.route('**/automerge/task/*/context*', async route => {
      assert.equal(route.request().method(), 'GET')
      attempts++
      if (attempts < 3) return route.abort('failed')
      await held
      await route.continue()
    })

    await card.press('Enter')
    await alert.getByText('Couldn’t open task', { exact: true }).waitFor()
    assert.equal(await panel.getByText('Opening task…').count(), 0)
    await retry.press('Enter')
    await alert.getByText('Couldn’t open task', { exact: true }).waitFor()
    assert.equal(attempts, 2, 'a failed retry returns to the error state')
    try {
      await retry.press('Enter')
      await panel.getByRole('status').getByText('Opening task…').waitFor()
      assert.equal(await alert.count(), 0)
    } finally {
      release()
    }
    await panel.getByText('Verify the sign-off.', { exact: true }).waitFor()
    await page.waitForFunction(() => document.activeElement?.textContent === 'Recover the release checklist')
    assert.equal(attempts, 3)
    assert.equal(await retry.count(), 0)
  })
})

it('keeps editable fields and selection visually distinct', { timeout: 60000 }, async () => {
  await withClientWorkspace(chromium, {}, async ({ page, newPage, operate, open }) => {
    await operate('task.create', { title: 'Check the release notes' })
    await operate('task.create', { title: 'A neighbouring card' })
    await open()
    const card = page.getByRole('button', { name: /Check the release notes/ })
    const neighbour = page.getByRole('button', { name: /A neighbouring card/ })
    const panel = page.getByRole('dialog', { name: 'Task details' })
    await card.click()
    for (const label of ['Comment', 'Link GitHub issue']) {
      const field = panel.getByRole('textbox', { name: label, exact: true })
      const ratio = await field.evaluate(element => {
        const luminance = color => {
          const [red, green, blue] = color.match(/[\d.]+/g).slice(0, 3).map(value => {
            const channel = Number(value) / 255
            return channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4
          })
          return 0.2126 * red + 0.7152 * green + 0.0722 * blue
        }
        const border = luminance(getComputedStyle(element).borderTopColor)
        const pane = luminance(getComputedStyle(element.closest('.side-panel')).backgroundColor)
        return (Math.max(border, pane) + 0.05) / (Math.min(border, pane) + 0.05)
      })
      assert.ok(ratio >= 3, `${label} border contrasts with the panel at ${ratio.toFixed(2)}:1`)
    }

    await page.emulateMedia({ forcedColors: 'active' })
    assert.ok(await page.evaluate(() => matchMedia('(forced-colors: active)').matches))
    const leadingEdge = locator => locator.evaluate(element => parseFloat(getComputedStyle(element).borderInlineStartWidth))
    assert.ok(await leadingEdge(card) > await leadingEdge(neighbour), 'the current card has a distinct edge')
    const decoration = tab => tab.evaluate(element => getComputedStyle(element).textDecorationLine)
    assert.equal(await decoration(page.getByRole('tab', { name: 'Tasks', selected: true })), 'underline')
    assert.equal(await decoration(page.getByRole('tab', { name: 'Goals', selected: false })), 'none')

    const tablet = await newPage({ hasTouch: true, isMobile: true, viewport: { width: 1024, height: 800 } })
    await open(tablet)
    assert.ok(await tablet.evaluate(() => matchMedia('(any-pointer: coarse)').matches))
    await tablet.getByRole('button', { name: /Check the release notes/ }).tap()
    const comment = tablet.getByRole('dialog', { name: 'Task details' }).getByRole('textbox', { name: 'Comment', exact: true })
    assert.equal(await comment.evaluate(element => getComputedStyle(element).fontSize), '14px')
  })
})

for (const engine of [chromium, webkit]) it(`keeps the composer pinned during a long discussion in ${engine.name()}`, { timeout: 60000 }, async () => {
  await withClientWorkspace(engine, {
    contextOptions: { viewport: { width: 320, height: 700 } },
    actors: [{ id: 'reviewer', kind: 'human', displayName: 'Maya Chen' }],
  }, async ({ page, operate, open, task }) => {
    const { result: { taskId } } = await operate('task.create', { title: 'Review the release checklist' })
    for (let index = 1; index <= 12; index++) {
      await operate('comment.add', { taskId, text: `Review note ${index}. Verify the staging build before handing it to the next reviewer.` }, index === 1 ? 'reviewer' : undefined)
    }
    await open()
    await page.getByRole('button', { name: /Review the release checklist/ }).click()
    const panel = page.getByRole('dialog', { name: 'Task details' })
    const comment = panel.getByRole('textbox', { name: 'Comment', exact: true })
    const add = panel.getByRole('button', { name: 'Add comment', exact: true })
    const body = panel.locator('.task-panel-body')
    const closeButton = panel.getByRole('button', { name: 'Close', exact: true })
    await comment.waitFor()
    assert.equal(await panel.getByRole('button', { name: 'Write comment', exact: true }).count(), 0)
    for (const viewport of [{ width: 1440, height: 900 }, { width: 320, height: 700 }, { width: 844, height: 390 }]) {
      await page.setViewportSize(viewport)
      await page.waitForFunction(() => {
        const panel = document.querySelector('.side-panel')
        return (panel.getAttribute('aria-modal') === 'true') === (innerWidth < 840 || innerHeight < 600)
      })
      await body.evaluate(element => { element.scrollTop = 0 })
      const fieldPosition = await box(comment)
      const buttonPosition = await box(add)
      const closePosition = await box(closeButton)
      assert.ok(fieldPosition.top >= 0 && buttonPosition.bottom <= viewport.height, 'the composer is immediately visible')
      assert.ok(await body.evaluate(element => {
        element.scrollTop = element.scrollHeight
        return element.scrollTop > 0
      }), 'the discussion scrolls inside the panel')
      assert.deepEqual(await box(comment), fieldPosition, 'scrolling leaves the comment field in place')
      assert.deepEqual(await box(add), buttonPosition, 'scrolling leaves Add comment in place')
      assert.ok((await box(body)).bottom <= fieldPosition.top, 'the composer leaves room for the last content')
      assert.deepEqual(await box(closeButton), closePosition, 'scrolling leaves Close in place')
      assert.ok(closePosition.top >= 0 && closePosition.bottom <= (await box(body)).top, 'Close stays above the scrollable content')
    }
    await page.setViewportSize({ width: 320, height: 700 })
    await comment.fill('The staging build is ready.')
    let release
    const held = new Promise(resolve => { release = resolve })
    await page.route('**/automerge/operations', async route => {
      await held
      await route.continue()
    })
    try {
      await add.press('Enter')
      await page.waitForFunction(() => [...document.querySelectorAll('.side-panel button')].some(button => button.textContent.trim() === 'Add comment' && button.disabled))
      await comment.fill('A second update is in progress.')
    } finally {
      release()
    }
    await panel.locator('article.comment').getByText('The staging build is ready.', { exact: true }).waitFor()
    assert.equal((await task(taskId)).comments.filter(item => item.content === 'The staging build is ready.').length, 1)
    assert.equal(await comment.inputValue(), 'A second update is in progress.', 'the receipt only clears the submitted text')

    const unread = panel.locator('article.comment').filter({ has: page.getByText('New', { exact: true }) })
    const stripe = () => unread.evaluate(element => {
      const style = getComputedStyle(element, '::before')
      return { width: style.width, atLeft: style.left === '-12px', atRight: style.right === '-12px' }
    })
    assert.deepEqual(await stripe(), { width: '2px', atLeft: true, atRight: false })
    await page.evaluate(() => { document.documentElement.dir = 'rtl' })
    assert.deepEqual(await stripe(), { width: '2px', atLeft: false, atRight: true })
    const note = panel.getByText('Review note 1. Verify the staging build before handing it to the next reviewer.', { exact: true })
    const beforeRead = await box(note)
    await panel.getByRole('button', { name: 'Mark all read', exact: true }).click()
    await unread.waitFor({ state: 'hidden' })
    const afterRead = await box(note)
    assert.equal(afterRead.left, beforeRead.left, 'marking a comment read keeps the same text edge')
    assert.equal(afterRead.right, beforeRead.right, 'marking a comment read keeps the same text width')
  })
})

it('marks only new comments by others read and counts each comment once in Activity', { timeout: 120000 }, async () => {
  await withClientWorkspace(chromium, { actors: [{ id: 'carol', kind: 'human', displayName: 'Carol Moreno' }] }, async ({ page, task, operate, open }) => {
    const { taskId } = (await operate('task.create', { title: 'Catch up on the review' })).result
    for (const text of ['Mine first', 'Mine second']) await operate('comment.add', { taskId, text })
    for (const text of ['Carol first', 'Carol second', 'Carol third']) await operate('comment.add', { taskId, text }, 'carol')
    const receipts = async texts => (await task(taskId)).comments.filter(comment => texts.includes(comment.content))
      .flatMap(comment => comment.revisionIds.map(revisionId => ({ commentId: comment.id, revisionId })))
    const sorted = list => [...list].sort((a, b) => a.revisionId.localeCompare(b.revisionId))
    const sent = []
    let beforeSave = null
    await page.route('**/automerge/operations', async route => {
      const operation = route.request().postDataJSON()
      if (operation.type !== 'read.mark') return route.continue()
      sent.push(operation)
      if (sent.length === 1) {
        // The service saves the first attempt, but its response is lost.
        assert.equal((await route.fetch()).status(), 200)
        return route.abort('failed')
      }
      const run = beforeSave
      beforeSave = null
      await run?.()
      return route.continue()
    })
    await open()
    await page.locator(`.task-card[data-task-id="${taskId}"]`).click()
    const panel = page.getByRole('dialog', { name: 'Task details' })
    const markAll = panel.getByRole('button', { name: 'Mark all read', exact: true })
    const retry = panel.getByRole('button', { name: 'Retry saved request', exact: true })

    await panel.getByText('Comments 5 · 3 new', { exact: true }).waitFor()
    await markAll.click()
    await retry.click()
    await retry.waitFor({ state: 'hidden' })
    await panel.getByText('Comments 5', { exact: true }).waitFor()
    assert.equal(sent.length, 2)
    assert.deepEqual(sent[1], sent[0], 'Retry replays the saved request')
    assert.deepEqual(sorted(sent[0].payload.comments), sorted(await receipts(['Carol first', 'Carol second', 'Carol third'])),
      'Mark all read sends receipts only for the three new revisions by Carol')

    for (const text of ['Carol fourth', 'Carol fifth']) await operate('comment.add', { taskId, text }, 'carol')
    await panel.getByText('Comments 7 · 2 new', { exact: true }).waitFor()
    const observed = await receipts(['Carol fourth', 'Carol fifth'])
    const [fifth] = await receipts(['Carol fifth'])
    // Carol revises her fifth comment after Alice saw it and before Alice's receipts are saved.
    beforeSave = () => operate('comment.edit', { commentId: fifth.commentId, text: 'Carol fifth, revised', expectedRevisions: [fifth.revisionId] }, 'carol')
    await markAll.click()
    await panel.getByText('Comments 7 · 1 new', { exact: true }).waitFor()
    assert.deepEqual(sorted(sent[2].payload.comments), sorted(observed), 'earlier reads get no further receipts')
    await panel.locator('article.comment.is-new').getByText('Carol fifth, revised', { exact: true }).waitFor()

    const revised = await receipts(['Carol fifth, revised'])
    await markAll.click()
    await panel.getByText('Comments 7', { exact: true }).waitFor()
    assert.equal(sent.length, 4)
    assert.deepEqual(sent[3].payload.comments, revised, 'the revision that arrived later is read on its own')

    await page.getByRole('tab', { name: 'Activity', exact: true }).click()
    await page.getByLabel('Show', { exact: true }).selectOption({ label: 'Read receipts' })
    const activity = page.locator('.activity')
    await activity.getByText(/read 3 comments on/).waitFor()
    const reads = (await activity.locator('article').allInnerTexts()).map(text => /read \d+ comments?|marked .* as read/.exec(text)?.[0]).filter(Boolean)
    assert.deepEqual(reads, ['read 1 comment', 'read 2 comments', 'read 3 comments'], 'one entry per Mark all read, none for its retry')
  })
})

it('describes Activity and task History as plain sentences', { timeout: 120000 }, async () => {
  await withClientWorkspace(chromium, { contextOptions: { viewport: { width: 1440, height: 900 } }, actors: [{ id: 'carol', kind: 'human', displayName: 'Carol Moreno' }, { id: 'builder', kind: 'agent', displayName: 'Builder' }] }, async ({ page, task, operate, open }) => {
    const as = (actor, type, payload) => operate(type, payload, actor)
    const { taskId } = (await as('carol', 'task.create', { title: 'Ship the release', assignee: 'carol' })).result
    const revisions = async fields => Object.fromEntries(Object.entries((await task(taskId)).revisions).filter(([field]) => fields.includes(field)))
    await as('carol', 'task.update', { taskId, updates: { outcome: 'abandoned' }, expectedRevisions: await revisions(['outcome']) })
    await as('carol', 'comment.add', { taskId, text: 'Looks fine to me' })
    await as('carol', 'task.link-issue', { taskId, repository: 'acme/lantern-checkout', number: 418 })
    await as('carol', 'task.handoff', { taskId, to: 'builder', message: 'Over to you', expectedRevisions: await revisions(['assignee']) })
    await as('builder', 'task.link-commit', { taskId, commit: { hash: 'a1b2c3d4e5f6', message: 'feat: ship it' } })
    const { veinId } = (await as('carol', 'vein.create', { title: 'Launch plan', goal: { title: 'Launch well' } })).result
    await open()
    await page.getByRole('navigation', { name: 'Workspace views' }).getByRole('tab', { name: 'Activity', exact: true }).click()
    const activity = page.locator('.activity')
    await activity.getByText('Carol Moreno marked Ship the release Abandoned', { exact: false }).first().waitFor()
    const visible = await activity.innerText()
    assert.ok(!visible.includes('task.update'), `raw operation types stay out of view: ${visible}`)
    assert.ok(!/ · (human|agent)/.test(visible), `no kind suffix in Activity: ${visible}`)
    assert.match(visible, /Carol Moreno marked Ship the release Abandoned/)
    assert.match(visible, /Carol Moreno handed Ship the release to Builder/)
    assert.match(visible, /Builder linked commit a1b2c3d to Ship the release/)
    assert.equal(await activity.locator('article[title]').count(), 0, 'no row shows the raw type as a tooltip')
    const veinRow = activity.locator('article', { hasText: 'started vein' })
    await veinRow.getByRole('button', { name: 'Launch plan', exact: true }).click()
    await page.getByLabel('Vein', { exact: true }).waitFor()
    assert.equal(await page.getByLabel('Vein', { exact: true }).inputValue(), veinId)
    assert.equal(await page.locator('.board').count(), 1, 'the vein subject shows Tasks')

    await page.getByRole('navigation', { name: 'Workspace views' }).getByRole('tab', { name: 'Activity', exact: true }).click()
    await activity.locator('article button[data-task-id]').first().click()
    const history = page.locator('.side-panel section', { has: page.getByRole('heading', { name: 'History', exact: true }) })
    await history.getByRole('heading', { name: 'History', exact: true }).waitFor()
    const rows = history.locator('.event')
    await rows.first().waitFor()
    const text = await history.innerText()
    assert.ok(!text.includes('null →') && !text.includes('order:') && !text.includes('"builder"'), `History has no raw values: ${text}`)
    assert.ok(!/commented on/.test(text), 'History has no comment.add rows')
    assert.equal(await history.locator('button').count(), 0, 'History subjects are plain text')
    assert.match(await rows.first().innerText(), /linked commit a1b2c3d/, 'the newest event comes first')
    assert.match(await rows.last().innerText(), /created this task/)
    assert.match(text, /Carol Moreno linked issue acme\/lantern-checkout#418 to this task/)
    assert.ok(!text.includes('task.link-issue'), 'History names the issue, not the operation type')
    await page.getByRole('dialog', { name: 'Task details' })
      .getByRole('button', { name: 'Unlink acme/lantern-checkout#418', exact: true }).waitFor()
    const commentTime = page.locator('.side-panel .comment-head time').first()
    const historyFormat = await commentTime.evaluate(element => new Date(element.dateTime).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' }))
    assert.equal(await commentTime.innerText(), historyFormat, 'comments use the History time format')
  })
})

it('credits each newer field to the Actor who saved it', { timeout: 120000 }, async () => {
  await withClientWorkspace(chromium, { contextOptions: { viewport: { width: 1440, height: 900 } }, actors: [{ id: 'carol', kind: 'human', displayName: 'Carol Moreno' }, { id: 'builder', kind: 'agent', displayName: 'Builder' }] }, async ({ page, task, operate, open }) => {
    const as = (actor, type, payload) => operate(type, payload, actor)
    const { taskId } = (await as('carol', 'task.create', { title: 'Split the credit' })).result
    await open()
    const panel = page.getByRole('dialog', { name: 'Task details' })
    await page.locator(`.task-card[data-task-id="${taskId}"]`).click()
    await showTaskActions(panel)
    await panel.getByRole('button', { name: 'Edit task', exact: true }).click()
    await panel.getByLabel('Description', { exact: true }).fill('My draft')
    await as('carol', 'task.update', { taskId, updates: { outcome: 'abandoned' }, expectedRevisions: { outcome: (await task(taskId)).revisions.outcome } })
    await as('builder', 'task.update', { taskId, updates: { tags: ['release'] }, expectedRevisions: { tags: (await task(taskId)).revisions.tags } })
    const notice = panel.locator('.draft-notice p').first()
    await notice.getByText(/Builder/).waitFor({ timeout: 30000 })
    assert.match(await notice.innerText(), /^Carol Moreno[^;]* saved a newer outcome; Builder[^;]* saved newer tags since/)
  })
})

it('filters, groups and pages the Activity feed', { timeout: 120000 }, async () => {
  await withClientWorkspace(chromium, { contextOptions: { viewport: { width: 1440, height: 900 } }, actors: [{ id: 'reviewer', kind: 'agent', displayName: 'Reviewer' }] }, async ({ page, task, operate, open, actorId }) => {
    const as = (actor, type, payload) => operate(type, payload, actor === 'alice' ? undefined : actor)
    const { taskId } = (await as('alice', 'task.create', { title: 'Page this feed', outcome: 'abandoned' })).result
    const revisions = async () => (await task(taskId)).revisions
    const { assignee } = await revisions()
    await as('reviewer', 'task.handoff', { taskId, to: actorId, message: 'Approved', expectedRevisions: { assignee } })
    for (let start = 0; start < 150; start += 25)
      await Promise.all(Array.from({ length: 25 }, (_, offset) => as('reviewer', 'comment.add', { taskId, text: `Review note ${start + offset + 1}` })))
    for (let index = 0; index < 30; index++) {
      const { result } = await as('alice', 'comment.add', { taskId, text: `Alice note ${index + 1}` })
      const comment = (await task(taskId)).comments.find(candidate => candidate.id === result.commentId)
      await as('reviewer', 'read.mark', { taskId, comments: [{ commentId: comment.id, revisionId: comment.revisionIds[0] }] })
    }
    await open()
    const views = page.getByRole('navigation', { name: 'Workspace views' })
    await views.getByRole('tab', { name: 'Activity', exact: true }).click()
    const activity = page.locator('.activity')
    const articles = activity.locator('article')
    await activity.getByText(/Showing 100 of/).waitFor()
    assert.equal(await articles.count(), 100)
    assert.equal(await activity.getByText(/read \d+ comment/).count(), 0, 'read receipts are hidden by default')
    await activity.getByRole('heading', { name: 'Today', exact: true }).waitFor()
    assert.equal(await page.getByLabel('Assigned to').count(), 0, 'board filters stay off Activity')
    assert.equal(await page.getByLabel('State filter').count(), 0)
    assert.equal(await page.evaluate(() => document.scrollingElement.scrollWidth <= innerWidth), true)

    await page.getByLabel('Performed by', { exact: true }).selectOption({ label: 'Reviewer · agent' })
    await page.getByLabel('Show', { exact: true }).selectOption({ label: 'Assignments, to-dos and outcomes' })
    await articles.first().waitFor()
    assert.equal(await articles.count(), 1)
    assert.match(await articles.first().innerText(), /handed Page this feed/)
    await page.getByLabel('Performed by', { exact: true }).selectOption('')
    await page.getByLabel('Show', { exact: true }).selectOption({ label: 'Read receipts' })
    await activity.getByText(/read 1 comment/).first().waitFor()
    await page.getByLabel('Show', { exact: true }).selectOption({ label: 'Actors registered' })
    await page.getByLabel('Performed by', { exact: true }).selectOption({ label: 'Reviewer · agent' })
    await activity.getByText('No activity matches these filters.').waitFor()
    await page.getByLabel('Performed by', { exact: true }).selectOption('')
    await page.getByLabel('Show', { exact: true }).selectOption({ label: 'All changes' })

    await articles.nth(99).waitFor()
    assert.equal(await articles.count(), 100, 'changing a filter resets paging')
    await page.getByRole('button', { name: 'Show older activity', exact: true }).click()
    await articles.nth(100).waitFor()
    assert.ok(await articles.count() > 100)
    assert.equal(await articles.nth(100).evaluate(article => article === document.activeElement), true, 'focus moves to the first newly revealed row')

    // A panel opened from a row keeps its opener when new operations arrive.
    const row = activity.locator('article button[data-task-id]').first()
    const opener = await row.elementHandle()
    await row.click()
    await page.locator('.side-panel .panel-heading h2:has(bdi)').waitFor()
    const before = await articles.count()
    await as('alice', 'comment.add', { taskId, text: 'Arrived while the panel was open' })
    await page.waitForFunction(count => document.querySelectorAll('.activity article').length > count, before)
    await page.keyboard.press('Escape')
    await page.waitForFunction(element => document.activeElement === element, opener)
  })
})

for (const engine of [chromium, webkit]) it(`keeps Activity readable with an unknown time and shows full local timestamps in ${engine.name()}`, async () => {
  await withClientWorkspace(engine, {}, async ({ page, open, operate }) => {
    await operate('task.create', { title: 'Dated task' })
    await page.route(url => url.pathname.endsWith('/automerge/activity'), async route => {
      const response = await route.fetch()
      const feed = await response.json()
      // A change whose time cannot be represented as a date has a null timestamp.
      feed.entries.push({ id: 'undated', kind: 'unrecognised', timestamp: null, flags: { badTime: true }, changes: [] })
      await route.fulfill({ response, json: { ...feed, total: feed.total + 1 } })
    })
    await open()
    await page.getByRole('tab', { name: 'Activity', exact: true }).click()
    const activity = page.locator('.activity')
    await activity.getByText('Time unknown', { exact: true }).waitFor({ timeout: 10000 })
    const time = activity.locator('article').filter({ hasText: 'Dated task' }).locator('time')
    const expected = await time.evaluate(element => new Date(element.dateTime).toLocaleString())
    assert.equal(await time.getAttribute('title'), expected)
  })
})

it('refreshes expanded Activity after more than a page of comments arrives', async () => {
  await withClientWorkspace(chromium, {}, async ({ page, open, operate }) => {
    const { result: { taskId } } = await operate('task.create', { title: 'Activity catch-up' })
    const comment = text => operate('comment.add', { taskId, text })
    for (const text of ['Original A', 'Original B', 'Original C', 'Original D']) await comment(text)
    await page.route(url => url.pathname.endsWith('/automerge/activity'), route => {
      const url = new URL(route.request().url())
      url.searchParams.set('limit', '2')
      return route.continue({ url: url.href })
    })
    await open()
    const tab = name => page.getByRole('tab', { name, exact: true })
    const activity = page.locator('.activity')
    const older = activity.getByRole('button', { name: 'Show older activity' })
    await tab('Activity').click()
    await older.click()
    await activity.locator('article').nth(3).waitFor()
    await tab('Tasks').click()
    for (const text of ['Arrived A', 'Arrived B', 'Arrived C']) await comment(text)
    await tab('Activity').click()
    for (const text of ['Arrived A', 'Arrived B', 'Arrived C']) await activity.getByText(text, { exact: false }).waitFor()
    assert.equal(await activity.locator('article').count(), 4, 'the loaded depth is preserved')
    await older.click()
    await activity.locator('article').nth(5).waitFor()
    const rows = await activity.locator('article').evaluateAll(items => items.map(item => item.dataset.operationId))
    assert.equal(new Set(rows).size, rows.length, 'the fresh continuation has no duplicates')
  })
})

for (const engine of [chromium, webkit]) it(`shows stale and unknown authorship without clearing saved warnings in ${engine.name()}`, { timeout: 45_000 }, async () => {
  await withClientWorkspace(engine, {}, async ({ page, open, operate }) => {
    const { result: { taskId } } = await operate('task.create', { title: 'Authorship during recovery' })
    const { result: { commentId } } = await operate('comment.add', { taskId, text: 'A comment with an authorship check' })
    let status = 'stale'
    await page.routeWebSocket(/\/projects\/[^/]+\/ws\?/, socket => {
      const server = socket.connectToServer()
      server.onMessage(message => {
        const packet = JSON.parse(message)
        const attribution = packet.doc?.attribution
        if (!attribution) return socket.send(message)
        attribution.authorshipStatus = status
        attribution.summary.activityRefreshing = true
        attribution.summary.review = status === 'unknown' ? null : status === 'earlier' ? 2 : 1
        attribution.comments = status === 'unknown' ? undefined : { [commentId]: { changedBy: [{ change: 'fixture' }] } }
        packet.doc.unreadable = [
          { kind: 'root', id: 'goals', authorshipStatus: status, writers: status === 'unknown' ? null : [{ state: 'signed', machineId: attribution.machineId }] },
          { kind: 'root', id: 'veins', concurrent: true, authorshipStatus: 'unknown', writers: null },
        ]
        socket.send(JSON.stringify(packet))
      })
    })

    await open()
    const notice = page.getByText('At the last check, one change needed review.', { exact: true })
    await notice.waitFor()
    const rootNotice = page.locator('.unreadable-notice p')
    await rootNotice.filter({ hasText: /goals\. At the last check, writes were attributed to .*this computer/ }).waitFor()
    await rootNotice.filter({ hasText: /veins\. Authorship is still being checked\./ }).waitFor()
    await page.getByRole('button', { name: /Authorship during recovery/ }).click()
    const comment = page.locator('article.comment').filter({ hasText: 'A comment with an authorship check' })
    const warning = comment.getByText(/At the last check, this was flagged as changed by someone other than its author/)
    await warning.waitFor()

    status = 'earlier'
    await operate('task.create', { title: 'Refresh the review count' })
    await comment.getByText(/At an earlier check, this was flagged as changed by someone other than its author/).waitFor()
    const newerNotice = page.getByText('At the last check, 2 changes needed review.', { exact: true })
    await newerNotice.waitFor()

    status = 'unknown'
    await operate('task.create', { title: 'Refresh the visible board packet' })
    await comment.getByText('Authorship is still being checked.', { exact: true }).waitFor()
    await warning.waitFor({ state: 'hidden' })
    await newerNotice.waitFor({ state: 'hidden' })
    await page.getByText('Checking changes for review…', { exact: true }).waitFor()
  })
})

for (const engine of [chromium, webkit]) it(`finishes Show older when a new Activity version arrives in ${engine.name()}`, { timeout: 45_000 }, async () => {
  await withClientWorkspace(engine, {}, async ({ page, open, operate }) => {
    const { result: { taskId } } = await operate('task.create', { title: 'Paging through writes' })
    const comment = text => operate('comment.add', { taskId, text })
    for (const text of ['Earlier A', 'Earlier B', 'Earlier C', 'Earlier D', 'Earlier E']) await comment(text)
    const requested = Promise.withResolvers(), release = Promise.withResolvers()
    const firstVersion = Promise.withResolvers(), update = Promise.withResolvers()
    let version, writing = false, nextCursor = 'hold'
    page.on('websocket', socket => socket.on('framereceived', ({ payload }) => {
      const received = JSON.parse(payload.toString()).doc?.activityPage?.version
      if (!received) return
      if (writing && received !== version) update.resolve()
      version = received
      firstVersion.resolve()
    }))
    await page.route(url => url.pathname.endsWith('/automerge/activity'), async route => {
      const url = new URL(route.request().url())
      url.searchParams.set('limit', '2')
      if (url.searchParams.has('cursor') && nextCursor === 'hold') {
        nextCursor = null
        requested.resolve()
        await release.promise
      } else if (url.searchParams.has('cursor') && nextCursor === 'expire') {
        nextCursor = null
        return route.fulfill({ status: 409, json: { code: 'ACTIVITY_CURSOR_EXPIRED', error: 'The cursor expired' } })
      }
      return route.continue({ url: url.href })
    })
    await open()
    await firstVersion.promise
    await page.getByRole('tab', { name: 'Activity', exact: true }).click()
    const activity = page.locator('.activity')
    const older = activity.getByRole('button', { name: 'Show older activity' })
    const rows = activity.locator('article')
    await older.click()
    await requested.promise
    try {
      writing = true
      await comment('Written while the older page was loading')
      await update.promise
      await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))))
    } finally { release.resolve() }
    await rows.nth(3).waitFor()
    await activity.getByText('Written while the older page was loading', { exact: false }).waitFor()
    assert.equal(await rows.count(), 4, 'the original click still expands the feed')

    nextCursor = 'expire'
    await older.click()
    await rows.nth(5).waitFor()
    assert.equal(await activity.getByRole('alert').count(), 0, 'an expired cursor refreshes the loaded depth and adds the requested page')

    nextCursor = 'expire'
    await comment('Written before a depth refill expired')
    await activity.getByText('Written before a depth refill expired', { exact: false }).waitFor()
    assert.equal(await rows.count(), 6, 'an expired refill restarts its chain and keeps the loaded depth')
    assert.equal(await activity.getByRole('alert').count(), 0)
  })
})

for (const engine of [chromium, webkit]) it(`keeps Hand off work collapsed until asked in ${engine.name()}`, { timeout: 120000 }, async () => {
  await withClientWorkspace(engine, { contextOptions: { viewport: { width: 1440, height: 900 } }, actors: [{ id: 'builder', handle: 'builder', kind: 'agent', displayName: 'Builder' }] }, async ({ page, task, operate, open, actorId }) => {
    const { result: { taskId } } = await operate('task.create', { title: 'Hand off on request' })
    await open()
    const panel = page.getByRole('dialog', { name: 'Task details' })
    const opener = panel.getByRole('button', { name: 'Hand off work', exact: true })
    await page.getByRole('button', { name: /Hand off on request/ }).click()
    await panel.getByText('Task actions', { exact: true }).waitFor()
    assert.equal(await panel.getByLabel('Recipient', { exact: true }).count(), 0, 'the form is closed on open')
    const commentsTop = await panel.getByRole('heading', { name: 'Comments', exact: true }).evaluate(element => element.getBoundingClientRect().top)
    assert.ok(commentsTop < 900, `Comments are in the first screen: ${commentsTop}`)

    await showTaskActions(panel)
    await opener.click()
    await page.waitForFunction(() => document.activeElement?.getAttribute('aria-label') === 'Recipient')
    await panel.getByLabel('Recipient', { exact: true }).selectOption('builder')
    await panel.getByLabel('Handoff message', { exact: true }).fill('Half-written note')
    await panel.getByRole('button', { name: 'Cancel', exact: true }).click()
    await page.waitForFunction(() => document.activeElement?.textContent?.trim() === 'Task actions')
    await showTaskActions(panel)
    await opener.click()
    assert.equal(await panel.getByLabel('Recipient', { exact: true }).inputValue(), '')
    assert.equal(await panel.getByLabel('Handoff message', { exact: true }).inputValue(), '')
    await panel.getByRole('button', { name: 'Cancel', exact: true }).click()

    await showTaskActions(panel)
    await opener.click()
    await panel.getByLabel('Recipient', { exact: true }).selectOption('builder')
    await panel.getByLabel('Handoff message', { exact: true }).fill('Please take this.')
    await panel.getByRole('button', { name: 'Hand off', exact: true }).click()
    await panel.getByText('Handed off to Builder.', { exact: true }).waitFor()
    assert.equal(await panel.getByLabel('Recipient', { exact: true }).count(), 0)
    await page.waitForFunction(() => document.activeElement?.textContent?.trim() === 'Task actions')
    await showTaskActions(panel)
    await opener.click()
    assert.equal(await panel.getByLabel('Recipient', { exact: true }).inputValue(), '')
    assert.equal(await panel.getByText(/^Handed off to/).count(), 0, 'reopening clears the confirmation')
    await panel.getByRole('button', { name: 'Cancel', exact: true }).click()

    // A lost response keeps Retry reachable, even after the form is cancelled.
    let lost = false
    await page.route('**/automerge/operations', async route => {
      const operation = route.request().postDataJSON()
      if (!lost && operation.type === 'task.handoff') {
        lost = true
        await route.fetch()
        await route.abort('failed')
      } else await route.continue()
    })
    await showTaskActions(panel)
    await opener.click()
    await panel.getByLabel('Recipient', { exact: true }).selectOption(actorId)
    await panel.getByLabel('Handoff message', { exact: true }).fill('Back to you, once.')
    await panel.getByRole('button', { name: 'Hand off', exact: true }).click()
    const retry = panel.getByRole('button', { name: 'Retry saved request', exact: true })
    await retry.waitFor()
    await panel.getByRole('button', { name: 'Cancel', exact: true }).click()
    const pageRetry = page.getByRole('button', { name: 'Retry saved request', exact: true })
    await pageRetry.waitFor()
    await pageRetry.click()
    await pageRetry.waitFor({ state: 'hidden' })
    const comments = (await task(taskId)).comments.filter(comment => comment.content.includes('Back to you, once.'))
    assert.equal(comments.length, 1)
  })
})

for (const engine of [chromium, webkit]) it(`preserves the handoff draft when another Actor changes the assignment in ${engine.name()}`, { timeout: 90000 }, async () => {
  await withClientWorkspace(engine, { actors: [{ id: 'builder', handle: 'builder', kind: 'agent', displayName: 'Builder' }] }, async ({ page, task, operate, open }) => {
    const { result: { taskId } } = await operate('task.create', { title: 'Pass the work on' })
    await open()
    await page.getByRole('button', { name: 'Pass the work on', exact: true }).click()
    const panel = page.getByRole('dialog', { name: 'Task details' })
    await showTaskActions(panel)
    await panel.getByRole('button', { name: 'Hand off work' }).click()
    await panel.getByLabel('Recipient').selectOption('builder')
    await panel.getByLabel('Handoff message').fill('The draft explanation')
    await operate('task.update', { taskId, updates: { assignee: 'builder' }, expectedRevisions: { assignee: (await task(taskId)).revisions.assignee } })
    await panel.getByText(/This task changed while you were writing/).waitFor()
    const handoff = panel.getByRole('button', { name: 'Hand off', exact: true })
    assert.equal(await handoff.isDisabled(), true)
    await panel.getByRole('button', { name: 'Use latest task details' }).click()
    assert.equal(await panel.getByLabel('Handoff message').inputValue(), 'The draft explanation')
    assert.equal(await panel.getByLabel('Recipient').inputValue(), 'builder')
    await handoff.click()
    await panel.getByText('Handed off to Builder.').waitFor()
    const result = await task(taskId)
    assert.equal(result.task.assignee, 'builder')
    assert.equal(result.task.state, 'open')
  })
})

for (const engine of [chromium, webkit]) it(`keeps typed drafts safe from Escape in ${engine.name()}`, { timeout: 120000 }, async () => {
  await withClientWorkspace(engine, { contextOptions: { viewport: { width: 1440, height: 900 } } }, async ({ page, operate, open }) => {
    const { result: { taskId } } = await operate('task.create', { title: 'Do not lose the draft', description: 'Original description' })
    await open()
    const panel = page.getByRole('dialog', { name: 'Task details' })
    const card = page.locator(`.task-card[data-task-id="${taskId}"]`)
    const comment = panel.getByLabel('Comment', { exact: true })

    await card.click()
    await comment.fill('Half-written thought')
    await comment.press('Escape')
    assert.equal(await panel.count(), 1, 'Escape in a field with text keeps the panel')
    assert.equal(await comment.inputValue(), 'Half-written thought')

    await showTaskActions(panel)
    await panel.getByRole('button', { name: 'Edit task', exact: true }).click()
    const description = panel.locator('.editor textarea')
    await description.fill('Edited description')
    await description.press('Escape')
    assert.equal(await description.inputValue(), 'Edited description', 'the editor stays')
    await page.getByRole('button', { name: 'Cancel edit', exact: true }).click()

    await comment.fill('')
    await comment.press('Escape')
    await panel.waitFor({ state: 'detached' })
    await page.waitForFunction(id => document.activeElement?.dataset.taskId === id, taskId)
  })
})

for (const engine of [chromium, webkit]) it(`changes a task's outcome in place from Task details in ${engine.name()}`, { timeout: 180000 }, async () => {
  await withClientWorkspace(engine, { contextOptions: { viewport: { width: 1440, height: 900 } } }, async ({ page, task, operate, open }) => {
    const { result: { taskId } } = await operate('task.create', { title: 'Approve release notes', outcome: 'abandoned' })
    await open()
    const panel = page.getByRole('dialog', { name: 'Task details' })
    const select = panel.getByLabel('Outcome', { exact: true })
    const status = panel.locator('.task-identifiers > strong')
    const posts = []
    page.on('request', request => {
      if (request.method() === 'POST' && request.url().endsWith('/automerge/operations') && request.postDataJSON().type === 'task.update') posts.push(request.postDataJSON())
    })
    const openTask = async () => {
      await page.getByRole('button', { name: /Approve release notes/ }).click()
      await status.waitFor()
      assert.equal(await select.isVisible(), false)
      await showTaskActions(panel)
      await select.waitFor()
    }
    const close = () => panel.getByRole('button', { name: 'Close', exact: true }).click()

    for (const width of [1440, 375]) {
      await page.setViewportSize({ width, height: width === 375 ? 812 : 900 })
      await operate('task.update', { taskId, updates: { outcome: 'abandoned' }, expectedRevisions: { outcome: (await task(taskId)).revisions.outcome } })
      posts.length = 0
      await openTask()
      assert.equal(await select.inputValue(), 'abandoned')
      assert.equal(await select.count(), 1)
      assert.equal(await status.textContent(), 'Abandoned', `the state stays visible at ${width}`)
      const selectBox = await box(select)
      assert.ok(selectBox.bottom - selectBox.top >= (width === 375 ? 44 : 40), `Status keeps its control height at ${width}px`)
      if (width === 375) {
        const [labelBox, panelOverflow] = [await box(panel.locator('label.status-field')),
          await panel.evaluate(element => element.scrollWidth - element.clientWidth)]
        assert.ok(panelOverflow <= 0, 'the panel does not overflow sideways')
        assert.ok(selectBox.top > labelBox.top, 'the select sits below its label')
        assert.ok(Math.abs(selectBox.left - labelBox.left) < 1 && Math.abs(selectBox.right - labelBox.right) < 1,
          'the select spans the label width')
      }
      await select.focus()
      await select.selectOption('completed')
      await page.waitForFunction(() => document.querySelector('.column[aria-label="Ended"] .task-card'))
      // The card moves when the select changes; the stored status follows once the save answers.
      for (const deadline = Date.now() + 10000; (await task(taskId)).task.outcome !== 'completed';) {
        assert.ok(Date.now() < deadline, 'the status was never saved')
        await new Promise(resolve => setTimeout(resolve, 50))
      }
      await select.locator('option:checked', { hasText: 'Completed' }).waitFor({ state: 'attached', timeout: 10000 })
      await status.filter({ hasText: /^Completed$/ }).waitFor()
      await panel.getByText(/marked .*Completed/).first().waitFor()
      assert.equal(await page.locator('.column[aria-label="Ended"] .task-card', { hasText: 'Approve release notes' }).count(), 1)
      assert.equal(await panel.getByRole('region', { name: 'Edit task' }).count(), 0, 'no editor opens')
      await page.waitForFunction(() => document.activeElement === document.querySelector('.side-panel select[aria-label="Outcome"]'), null, { timeout: 3000 })
      assert.equal(posts.length, 1, `exactly one task.update at ${width}`)
      await close()
    }

    // Mutual exclusion with Edit and Hand off.
    await operate('task.update', { taskId, updates: { outcome: 'abandoned' }, expectedRevisions: { outcome: (await task(taskId)).revisions.outcome } })
    await page.setViewportSize({ width: 1440, height: 900 })
    await page.getByRole('button', { name: /Approve release notes/ }).click()
    await showTaskActions(panel)
    await select.waitFor()
    await panel.getByRole('button', { name: 'Edit task', exact: true }).click()
    assert.equal(await panel.getByLabel('Outcome', { exact: true }).count(), 1)
    assert.equal(await panel.getByRole('region', { name: 'Edit task' }).getByLabel('Outcome', { exact: true }).count(), 1)
    assert.equal(await status.textContent(), 'Abandoned', 'the state stays visible while editing')
    await panel.getByRole('button', { name: 'Cancel edit', exact: true }).click()
    await showTaskActions(panel)
    await panel.getByRole('button', { name: 'Hand off work', exact: true }).click()
    assert.equal(await select.count(), 0, 'the inline select is hidden during a handoff')
    await close()
  })
})

for (const engine of [chromium, webkit]) it(`reconciles a retried edit and keeps later draft text in ${engine.name()}`, { timeout: 90000 }, async () => {
  await withClientWorkspace(engine, {}, async ({ page, task, operate, open }) => {
    const { result: { taskId } } = await operate('task.create', { title: 'Original title' })
    await open()
    const card = page.locator('.task-card', { hasText: 'Original title' })
    await card.click()
    const panel = page.getByRole('dialog', { name: 'Task details' })
    const edit = panel.getByRole('button', { name: 'Edit task', exact: true })
    const title = panel.getByRole('textbox', { name: 'Title', exact: true })
    const save = panel.getByRole('button', { name: 'Save changes', exact: true })
    const retry = page.getByRole('button', { name: 'Retry saved request', exact: true })
    const panelRetry = panel.getByRole('button', { name: 'Retry saved request', exact: true })
    const operations = '**/automerge/operations'
    const attempts = []
    let release
    const held = new Promise(resolve => { release = resolve })
    // The first attempt never reaches the service: a write that lands is confirmed from the board without Retry.
    await page.route(operations, async route => {
      const operation = route.request().postDataJSON()
      attempts.push(operation)
      if (attempts.length === 1) {
        await route.abort('failed')
      } else {
        await held
        await route.continue()
      }
    })
    try {
      await showTaskActions(panel)
      await edit.click()
      await title.fill('Saved through retry')
      await save.click()
      await panelRetry.waitFor()
      await panelRetry.press('Enter')
      await panelRetry.and(page.locator('[aria-disabled="true"]')).waitFor()
      assert.ok(await panelRetry.evaluate(node => node === document.activeElement), 'Retry keeps focus during the request')
      await panel.evaluate(node => {
        node.addEventListener('focusin', event => {
          if (event.target.matches('h2')) node.dataset.headingFocused = 'yes'
        }, { once: true })
      })
      await page.keyboard.press('Enter')
    } finally { release() }
    await panel.getByRole('heading', { name: 'Saved through retry', exact: true }).waitFor()
    await title.waitFor({ state: 'detached' })
    await page.waitForFunction(() => document.activeElement?.textContent.trim() === 'Task actions')
    assert.equal(await panel.getAttribute('data-heading-focused'), null, 'focus did not detour through the panel heading')
    assert.equal(attempts.length, 2)
    assert.deepEqual(attempts[0], attempts[1])
    assert.equal((await task(taskId)).task.title, 'Saved through retry')
    await page.unroute(operations)

    // The pending request and the newer title both survive closing the pane and reloading.
    await page.route(operations, route => route.abort('failed'))
    await showTaskActions(panel)
    await edit.click()
    await title.fill('Title in the saved request')
    await save.click()
    await panelRetry.waitFor()
    await title.fill('Title typed after the request')
    await panel.getByRole('button', { name: 'Close', exact: true }).click()
    await panel.waitFor({ state: 'detached' })
    await page.unroute(operations)
    await page.reload()
    await retry.press('Enter')
    const savedCard = page.getByRole('button', { name: 'Title in the saved request', exact: true })
    await savedCard.waitFor()
    await page.waitForFunction(() => document.activeElement?.textContent === 'Tasks')
    await savedCard.click()
    await title.waitFor()
    assert.equal(await title.inputValue(), 'Title typed after the request')
    assert.equal(await panel.getByText(/since you started editing/).count(), 0)
    await save.click()
    await panel.getByRole('heading', { name: 'Title typed after the request', exact: true }).waitFor()
    await title.waitFor({ state: 'detached' })
    assert.equal((await task(taskId)).task.title, 'Title typed after the request')
  })
})

for (const engine of [chromium, webkit]) it(`recovers the inline Outcome select from a stale change and a lost response in ${engine.name()}`, { timeout: 180000 }, async () => {
  await withClientWorkspace(engine, { contextOptions: { viewport: { width: 1440, height: 900 } }, actors: [{ id: 'builder', kind: 'agent', displayName: 'Builder' }] }, async ({ page, task, operate, open }) => {
    const { result: { taskId } } = await operate('task.create', { title: 'Approve release notes', outcome: 'abandoned' })
    await open()
    const panel = page.getByRole('dialog', { name: 'Task details' })
    const select = panel.getByLabel('Outcome', { exact: true })
    await page.getByRole('button', { name: /Approve release notes/ }).click()
    await showTaskActions(panel)
    await select.waitFor()

    // Stale: another Actor changes status while the request is held.
    let release
    const held = new Promise(resolve => { release = resolve })
    await page.route('**/automerge/operations', async route => {
      if (route.request().postDataJSON().type === 'task.update') await held
      await route.continue()
    })
    const change = select.selectOption('completed')
    const { revisions } = await task(taskId)
    await operate('task.update', { taskId: taskId, updates: { outcome: 'dead-end' }, expectedRevisions: { outcome: revisions.outcome } })
    release()
    await change
    const alert = panel.getByRole('alert')
    await alert.getByText('Your selection was not saved.', { exact: true }).waitFor()
    // Signatures can still be checking, so the author is named once that write is confirmed.
    await alert.getByText('Alice · human changed Outcome to Dead end', { exact: true }).waitFor({ timeout: 30000 })
    assert.equal(await alert.getByText(/draft/).count(), 0, 'an Outcome select keeps no draft')
    await alert.getByRole('button', { name: 'Dismiss', exact: true }).waitFor()
    await page.waitForFunction(() => document.querySelector('.side-panel select')?.value === 'dead-end')
    assert.equal(await select.inputValue(), 'dead-end')
    assert.equal((await task(taskId)).task.outcome, 'dead-end')
    await alert.getByRole('button', { name: 'Dismiss', exact: true }).click()
    await page.unroute('**/automerge/operations')

    // Lost request: Retry replays the same operation exactly once. A lost reply is confirmed from the board instead.
    const attempts = []
    let lost = false
    await page.route('**/automerge/operations', async route => {
      const operation = route.request().postDataJSON()
      if (operation.type === 'task.update') attempts.push(operation)
      if (operation.type === 'task.update' && !lost) {
        lost = true
        await route.abort('failed')
      } else await route.continue()
    })
    await select.selectOption('completed')
    const retry = panel.getByRole('button', { name: 'Retry saved request', exact: true })
    await retry.waitFor()
    assert.equal(await alert.getByRole('button', { name: 'Dismiss', exact: true }).count(), 0, 'a pending request cannot be dismissed')
    await retry.click()
    await retry.waitFor({ state: 'hidden' })
    await page.waitForFunction(() => document.querySelector('.side-panel select')?.value === 'completed')
    assert.equal(attempts.length, 2)
    assert.deepEqual(attempts[0], attempts[1])
    assert.equal((await task(taskId)).task.outcome, 'completed')
    await page.unroute('**/automerge/operations')

    // A saved request outlives a reload. Replayed after another change, it still gets the select's copy. That change
    // claims Builder but is written through Alice's runtime, so it is flagged and nobody is credited with it.
    let unsent = false
    await page.route('**/automerge/operations', async route => {
      if (!unsent && route.request().postDataJSON().type === 'task.update') {
        unsent = true
        await route.abort('failed')
      } else await route.continue()
    })
    await select.selectOption('abandoned')
    await retry.waitFor()
    await page.unroute('**/automerge/operations')
    const latest = (await task(taskId)).revisions.outcome
    await operate('task.update', { taskId, updates: { outcome: 'dead-end' }, expectedRevisions: { outcome: latest } }, 'builder')
    await page.reload()
    await page.getByRole('button', { name: 'Retry saved request', exact: true }).click()
    const refused = page.getByRole('alert').filter({ hasText: 'Your selection was not saved.' })
    await refused.getByText('Outcome now shows Dead end', { exact: true }).waitFor()
    assert.doesNotMatch(await refused.innerText(), /draft|refresh its context|Builder/)
    assert.equal((await task(taskId)).task.outcome, 'dead-end')
  })
})

/** Live board updates for `page`, held back while `hold()` is in force and delivered in order by `release()`. */
async function heldLiveUpdates(page) {
  let holding = false
  const held = []
  await page.routeWebSocket(/\/projects\/[^/]+\/ws\?/, socket => {
    const server = socket.connectToServer()
    server.onMessage(message => (holding ? held.push([socket, message]) : socket.send(message)))
  })
  return {
    hold() { holding = true },
    release() {
      holding = false
      for (const [socket, message] of held.splice(0)) socket.send(message)
    },
  }
}

/** Routes each `type` request on `page`: the service applies it and the browser never gets the reply. */
async function loseReplies(page, type, { reachService = true } = {}) {
  const attempts = []
  let lose = true
  await page.route('**/automerge/operations', async route => {
    const operation = route.request().postDataJSON()
    if (operation.type !== type) return route.continue()
    attempts.push(operation)
    if (!lose) return route.continue()
    if (reachService) assert.equal((await route.fetch()).status(), 200)
    await route.abort('failed')
  })
  return { attempts, deliver() { lose = false } }
}

const nextFrames = page => page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))))

/** Waits for `retry` to go away by itself; a failure says what the page still shows. */
const clearsAlone = (page, retry, what) => retry.waitFor({ state: 'hidden', timeout: 10000 })
  .catch(async () => assert.fail(`${what}, but the page still shows: ${(await page.getByRole('alert').allInnerTexts()).join(' | ')}`))

for (const engine of [chromium, webkit]) it(`settles a task edit whose reply was lost once the board shows its own write in ${engine.name()}`, { timeout: 180000 }, async () => {
  await withClientWorkspace(engine, { actors: [{ id: 'builder', kind: 'agent', displayName: 'Builder' }] }, async ({ page, task, operate, open }) => {
    const { result: { taskId } } = await operate('task.create', { title: 'Check the release notes' })
    const live = await heldLiveUpdates(page)
    await open()
    const panel = page.getByRole('dialog', { name: 'Task details' })
    const select = panel.getByLabel('Outcome', { exact: true })
    const retry = page.getByRole('button', { name: 'Retry saved request', exact: true })
    await page.getByRole('button', { name: /Check the release notes/ }).click()
    await showTaskActions(panel)

    // The Outcome select's write lands, its reply is lost, then the board shows it: no Retry is needed and edits go on.
    let lost = await loseReplies(page, 'task.update')
    live.hold()
    await select.selectOption('completed')
    await retry.waitFor()
    live.release()
    await clearsAlone(page, retry, 'the saved edit should clear once the board shows its own write')
    assert.equal(await page.getByRole('alert').count(), 0)
    assert.equal(lost.attempts.length, 1, 'nothing is sent again')
    assert.deepEqual((await task(taskId)).revisions.outcome, [storedOperationIdFromRequest(lost.attempts[0])])
    await page.unroute('**/automerge/operations')
    await select.selectOption('abandoned')
    await eventually(async () => (await task(taskId)).task.outcome === 'abandoned', 'a later edit is saved')

    // The edit form's write lands and its reply is lost: the form closes on the confirmed title, as after a reply.
    lost = await loseReplies(page, 'task.update')
    await showTaskActions(panel)
    await panel.getByRole('button', { name: 'Edit task', exact: true }).click()
    await panel.getByLabel('Title', { exact: true }).fill('Release notes checked')
    await panel.getByRole('button', { name: 'Save changes', exact: true }).click()
    await clearsAlone(page, retry, 'the saved title edit should clear once the board shows its own write')
    await panel.getByLabel('Title', { exact: true }).waitFor({ state: 'detached' })
    await panel.getByRole('heading', { name: 'Release notes checked', exact: true }).waitFor()
    assert.equal(lost.attempts.length, 1)
    assert.deepEqual((await task(taskId)).revisions.title, [storedOperationIdFromRequest(lost.attempts[0])])
    await page.unroute('**/automerge/operations')

    // With live updates held, Retry is still the way to confirm it: the same request, written once.
    lost = await loseReplies(page, 'task.update')
    live.hold()
    await showTaskActions(panel)
    await select.selectOption('dead-end')
    await retry.waitFor()
    lost.deliver()
    await retry.click()
    await retry.waitFor({ state: 'hidden' })
    live.release()
    assert.equal(lost.attempts.length, 2)
    assert.deepEqual(lost.attempts[0], lost.attempts[1])
    assert.deepEqual((await task(taskId)).revisions.outcome, [storedOperationIdFromRequest(lost.attempts[0])])
    await page.unroute('**/automerge/operations')

    // Builder sets the same outcome while Alice's request never reached the service: that is not her write, so the
    // saved request and its Retry stay.
    lost = await loseReplies(page, 'task.update', { reachService: false })
    await select.selectOption('completed')
    await retry.waitFor()
    const { revisions } = await task(taskId)
    await operate('task.update', { taskId, updates: { outcome: 'completed' }, expectedRevisions: { outcome: revisions.outcome } }, 'builder')
    await page.waitForFunction(() => document.querySelector('.side-panel select')?.value === 'completed')
    await nextFrames(page)
    assert.equal(await retry.count(), 1, 'a matching value from another Actor keeps the saved request')
    lost.deliver()
    await retry.click()
    await retry.waitFor({ state: 'hidden' })
    assert.equal(lost.attempts.length, 2)
    assert.deepEqual(lost.attempts[0], lost.attempts[1])
    assert.equal((await task(taskId)).task.outcome, 'completed')
  })
})

for (const engine of [chromium, webkit]) it(`never creates a task twice when the Create task reply is lost in ${engine.name()}`, { timeout: 180000 }, async () => {
  await withClientWorkspace(engine, { actors: [{ id: 'builder', kind: 'agent', displayName: 'Builder' }] }, async ({ page, doc, operate, open, actorId }) => {
    const live = await heldLiveUpdates(page)
    await open()
    const form = page.getByRole('dialog', { name: 'New task' })
    const details = page.getByRole('dialog', { name: 'Task details' })
    const create = form.getByRole('button', { name: 'Create task', exact: true })
    const retry = page.getByRole('button', { name: 'Retry saved request', exact: true })
    const titled = async title => Object.values((await doc()).tasks).filter(task => task.title === title)
    const startTask = async title => {
      await page.getByRole('button', { name: 'New task', exact: true }).click()
      await form.getByLabel('Title', { exact: true }).fill(title)
      await create.click()
      await retry.waitFor()
    }

    // The create lands and its reply is lost. Create task again is refused; once the board shows the new task, the
    // saved request clears and its details open, as after a reply.
    let lost = await loseReplies(page, 'task.create')
    live.hold()
    await startTask('Draft the launch checklist')
    await create.click()
    await form.getByRole('alert').getByText('Resolve the saved request before starting another change.', { exact: true }).waitFor()
    live.release()
    await clearsAlone(page, retry, 'the saved create should clear once the board shows its own task')
    await details.getByRole('heading', { name: 'Draft the launch checklist', exact: true }).waitFor()
    assert.equal(await form.count(), 0)
    assert.equal(lost.attempts.length, 1, 'nothing is sent again')
    assert.deepEqual((await titled('Draft the launch checklist')).map(task => task.id), [taskIdForRequest(lost.attempts[0])])
    await details.getByRole('button', { name: 'Close', exact: true }).click()
    await page.unroute('**/automerge/operations')

    // With live updates held, Retry confirms it with the same request and still one task.
    lost = await loseReplies(page, 'task.create')
    live.hold()
    await startTask('Book the venue')
    lost.deliver()
    await retry.click()
    await details.getByRole('heading', { name: 'Book the venue', exact: true }).waitFor()
    live.release()
    assert.equal(lost.attempts.length, 2)
    assert.deepEqual(lost.attempts[0], lost.attempts[1])
    assert.deepEqual((await titled('Book the venue')).map(task => task.id), [taskIdForRequest(lost.attempts[0])])
    await details.getByRole('button', { name: 'Close', exact: true }).click()
    await page.unroute('**/automerge/operations')

    // Alice's create never reached the service and Builder creates a task with the same title: that is not her task, so
    // the saved request stays until Retry, which creates hers once.
    lost = await loseReplies(page, 'task.create', { reachService: false })
    await startTask('Order the banners')
    await operate('task.create', { title: 'Order the banners' }, 'builder')
    await page.getByRole('button', { name: /Order the banners/ }).waitFor()
    await nextFrames(page)
    assert.equal(await retry.count(), 1, 'a task with the same title from another Actor keeps the saved request')
    await create.click()
    await form.getByRole('alert').getByText('Resolve the saved request before starting another change.', { exact: true }).waitFor()
    lost.deliver()
    await retry.click()
    await details.getByRole('heading', { name: 'Order the banners', exact: true }).waitFor()
    assert.equal(lost.attempts.length, 2)
    assert.deepEqual(lost.attempts[0], lost.attempts[1])
    const banners = await titled('Order the banners')
    assert.deepEqual(banners.map(task => task.created_by).sort(), [actorId, 'builder'].sort())
    assert.equal(banners.find(task => task.created_by === actorId).id, taskIdForRequest(lost.attempts[0]))
  })
})

for (const engine of [chromium, webkit]) it(`keeps the New task draft until it is created or discarded in ${engine.name()}`, { timeout: 180000 }, async () => {
  await withClientWorkspace(engine, { contextOptions: { viewport: { width: 1440, height: 900 } } }, async ({ page, doc, operate, open }) => {
    await operate('task.create', { title: 'Existing card' })
    await open()
    const panel = page.getByRole('dialog', { name: 'New task' })
    const title = panel.getByLabel('Title', { exact: true })
    const description = panel.locator('textarea')
    const tags = panel.getByLabel('Tags, separated by commas')
    const priority = panel.getByLabel('Priority', { exact: true })
    const create = panel.getByRole('button', { name: /^(Create task|Creating…)$/ })
    const discard = panel.getByRole('button', { name: 'Discard draft', exact: true })
    const newTask = page.getByRole('button', { name: 'New task', exact: true })
    const close = () => panel.getByRole('button', { name: 'Close', exact: true }).click()
    const titleFocused = () => page.waitForFunction(() => document.activeElement?.getAttribute('name') === 'title')
    const retry = page.getByRole('button', { name: 'Retry saved request', exact: true })
    const taskCount = async title => Object.values((await doc()).tasks).filter(task => task.title === title).length

    // 1. Close and reopen restores the draft and focuses Title.
    await newTask.click()
    assert.equal(await discard.count(), 0, 'a pristine form has no Discard draft')
    await title.fill('Drafted title')
    await description.fill('Drafted description')
    await tags.fill('a, b')
    await priority.selectOption('p1')
    await close()
    await panel.waitFor({ state: 'detached' })
    await newTask.click()
    await titleFocused()
    assert.equal(await title.inputValue(), 'Drafted title')
    assert.equal(await description.inputValue(), 'Drafted description')
    assert.equal(await tags.inputValue(), 'a, b')
    assert.equal(await priority.inputValue(), 'p1')

    // 2. Opening a card keeps the draft.
    await close()
    await page.locator('.task-card', { hasText: 'Existing card' }).click()
    await page.getByRole('dialog', { name: 'Task details' }).waitFor()
    await page.getByRole('dialog', { name: 'Task details' }).getByRole('button', { name: 'Close', exact: true }).click()
    await newTask.click()
    assert.equal(await title.inputValue(), 'Drafted title')

    // 3. Discard draft resets, keeps the panel open on Title, and the button goes away.
    await discard.click()
    await titleFocused()
    assert.equal(await title.inputValue(), '')
    assert.equal(await description.inputValue(), '')
    assert.equal(await tags.inputValue(), '')
    assert.equal(await priority.inputValue(), 'p2')
    assert.equal(await discard.count(), 0)
    await close()
    await newTask.click()
    assert.equal(await title.inputValue(), '')

    // 6. A definitive rejection keeps the draft editable.
    await title.fill('Rejected title')
    await page.route('**/automerge/operations', route => route.fulfill({
      status: 400, contentType: 'application/json',
      body: JSON.stringify({ code: 'INVALID_ARGUMENT', error: 'Send a valid JSON request.' }),
    }))
    await create.click()
    await panel.getByRole('alert').waitFor()
    assert.equal(await title.getAttribute('readonly'), null, 'the Title stays editable after a rejection')
    assert.equal(await title.inputValue(), 'Rejected title')
    await page.unroute('**/automerge/operations')

    // 7. While saving the form is busy and locked.
    let release
    const gate = new Promise(resolve => { release = resolve })
    await page.route('**/automerge/operations', async route => { await gate; await route.continue() })
    await title.fill('Busy title')
    await create.click()
    await panel.getByRole('button', { name: 'Creating…', exact: true }).waitFor()
    assert.equal(await panel.locator('form').getAttribute('aria-busy'), 'true')
    assert.equal(await create.isDisabled(), true)
    assert.notEqual(await title.getAttribute('readonly'), null)
    release()
    await page.getByRole('dialog', { name: 'Task details' }).waitFor()
    await page.unroute('**/automerge/operations')
    await page.getByRole('dialog', { name: 'Task details' }).getByRole('button', { name: 'Close', exact: true }).click()

    // 4. After a successful create the draft is gone.
    await newTask.click()
    assert.equal(await title.inputValue(), '')
    assert.equal(await discard.count(), 0)

    // 5. A pending create locks the fields; a page Retry after closing creates exactly one task and clears the draft.
    await page.route('**/automerge/operations', route => route.abort('failed'))
    await title.fill('Pending title')
    await create.click()
    await panel.getByRole('button', { name: 'Retry saved request', exact: true }).waitFor()
    assert.notEqual(await title.getAttribute('readonly'), null)
    assert.equal(await priority.isDisabled(), true)
    assert.equal(await panel.getByRole('button', { name: 'Retry saved request', exact: true }).isEnabled(), true)
    await close()
    await page.unroute('**/automerge/operations')
    await retry.click()
    await retry.waitFor({ state: 'hidden' })
    await page.getByRole('dialog', { name: 'Task details' }).getByRole('button', { name: 'Close', exact: true }).click()
    assert.equal(await taskCount('Pending title'), 1)
    await newTask.click()
    assert.equal(await title.inputValue(), '')
    assert.equal(await discard.count(), 0)
  })
})
for (const engine of [chromium, webkit]) it(`closes New task with Escape without losing work and names who is creating in ${engine.name()}`, { timeout: 180000 }, async () => {
  await withClientWorkspace(engine, { contextOptions: { viewport: { width: 1440, height: 900 } } }, async ({ page, operate, open }) => {
    await operate('task.create', { title: 'Existing card' })
    await open()
    const panel = page.getByRole('dialog', { name: 'New task' })
    const title = panel.getByLabel('Title', { exact: true })
    const priority = panel.getByLabel('Priority', { exact: true })
    const newTask = page.getByRole('button', { name: 'New task', exact: true })
    const line = panel.locator('#new-task-actor')
    const create = panel.getByRole('button', { name: 'Create task', exact: true })
    const details = page.getByRole('dialog', { name: 'Task details' })
    const focusIsNewTask = () => page.waitForFunction(() => document.activeElement?.textContent === 'New task')

    // 1. Empty Title + Escape closes the panel and returns focus to New task.
    const position = await box(newTask)
    await newTask.click()
    await title.focus()
    await assertPanelCoversNewTask(panel, page.locator('.new-task-fab'), position)
    await page.keyboard.press('Escape')
    await panel.waitFor({ state: 'detached' })
    await focusIsNewTask()
    assert.deepEqual(await box(newTask), position)

    // 2. Text in Title with focus there keeps the panel.
    await newTask.click()
    await title.fill('x')
    await title.press('Escape')
    assert.equal(await panel.count(), 1, 'Escape in a Title with text keeps the panel')

    // 3. Focus on Priority with text: closes, and the draft is restored.
    await priority.focus()
    await page.keyboard.press('Escape')
    await panel.waitFor({ state: 'detached' })
    await newTask.click()
    assert.equal(await title.inputValue(), 'x')
    await title.fill('')

    // 5. The Actor line names who is creating: the signed-in person.
    assert.equal((await line.textContent()).trim(), 'Creating as Alice · human')
    await page.keyboard.press('Escape')
    await panel.waitFor({ state: 'detached' })

    // 4 and 7. A pending create survives Escape; the pre-flight alert has no suffix, a network alert does.
    await page.route('**/automerge/operations', route => route.abort('failed'))
    await newTask.click()
    await title.fill('Pending one')
    await create.click()
    const retry = page.getByRole('button', { name: 'Retry saved request', exact: true })
    await retry.waitFor()
    assert.match(await page.getByRole('alert').first().textContent(), /Your last confirmed data remains available\./, 'a network error keeps the suffix')
    await title.blur()
    await page.keyboard.press('Escape')
    await panel.waitFor({ state: 'detached' })
    await retry.waitFor()
    await page.locator('.task-card', { hasText: 'Existing card' }).click()
    await details.getByLabel('Comment', { exact: true }).fill('Blocked by pending')
    await details.getByRole('button', { name: 'Add comment', exact: true }).click()
    const resolve = page.getByRole('alert').filter({ hasText: 'Resolve the saved request before starting another change.' })
    await resolve.waitFor()
    assert.ok(!(await resolve.textContent()).includes('Your last confirmed data remains available.'), 'a pre-flight alert has no suffix')
    await page.unroute('**/automerge/operations')
  })
})
for (const engine of [chromium, webkit]) it(`closes New task when an Activity task opens in ${engine.name()}`, { timeout: 120000 }, async () => {
  await withClientWorkspace(engine, { contextOptions: { viewport: { width: 1440, height: 900 } } }, async ({ page, operate, open }) => {
    await operate('task.create', { title: 'Activity subject' })
    await open()
    await page.getByRole('navigation', { name: 'Workspace views' }).getByRole('tab', { name: 'Activity', exact: true }).click()
    await page.getByRole('button', { name: 'New task', exact: true }).click()
    await page.getByRole('dialog', { name: 'New task' }).waitFor()
    await page.locator('.activity article button[data-task-id]').first().click({ force: true })
    await page.getByRole('dialog', { name: 'Task details' }).waitFor()
    assert.equal(await page.getByRole('dialog', { name: 'New task' }).count(), 0, 'the two panels never stack')
  })
})
for (const engine of [chromium, webkit]) it(`explains an oversized description in the create slot in ${engine.name()}`, { timeout: 120000 }, async () => {
  await withClientWorkspace(engine, { contextOptions: { viewport: { width: 1440, height: 900 } } }, async ({ page, open }) => {
    await open()
    await page.getByRole('button', { name: 'New task', exact: true }).click()
    const panel = page.getByRole('dialog', { name: 'New task' })
    await panel.getByLabel('Title', { exact: true }).fill('Too big')
    await panel.locator('textarea').fill('x'.repeat(110 * 1000))
    await panel.getByRole('button', { name: 'Create task', exact: true }).click()
    await panel.getByRole('alert').getByText('This change is larger than the 100 kB request limit. Shorten it and try again.').waitFor()
    assert.equal(await panel.getByRole('button', { name: 'Retry saved request', exact: true }).count(), 0, 'a definitive rejection offers no Retry')
    assert.equal(await panel.getByLabel('Title', { exact: true }).getAttribute('readonly'), null)
    assert.equal(await panel.locator('textarea').getAttribute('readonly'), null, 'the draft stays editable')
  })
})

/** Opens task `title`'s panel and returns its comment controls and a reader of the comments the service stored. */
async function commentOn(page, task, taskId, title) {
  await page.getByRole('button', { name: new RegExp(title) }).click()
  const panel = page.getByRole('dialog', { name: 'Task details' })
  return { panel, comment: panel.getByLabel('Comment', { exact: true }), add: panel.getByRole('button', { name: 'Add comment', exact: true }),
    stored: async () => (await task(taskId)).comments.map(entry => entry.content) }
}

for (const engine of [chromium, webkit]) it(`clears a saved request refused with FORBIDDEN and keeps the draft in ${engine.name()}`, { timeout: 120000 }, async () => {
  await withClientWorkspace(engine, {}, async ({ page, operate, open, task }) => {
    const { result: { taskId } } = await operate('task.create', { title: 'Rotate API keys' })
    await open()
    const { panel, comment, add, stored } = await commentOn(page, task, taskId, 'Rotate API keys')
    await page.route('**/automerge/operations', route => route.fulfill({ status: 403, contentType: 'application/json',
      body: JSON.stringify({ code: 'FORBIDDEN', error: 'Only the author can do that.' }) }))
    await comment.fill('Sent after a refusal')
    await add.click()
    await panel.getByRole('alert').getByText('Only the author can do that.', { exact: true }).waitFor()
    assert.equal(await page.getByRole('button', { name: 'Retry saved request', exact: true }).count(), 0, 'FORBIDDEN leaves nothing to retry')
    assert.equal(await comment.inputValue(), 'Sent after a refusal')
    await page.unroute('**/automerge/operations')
    await add.click()
    await eventually(async () => (await stored()).includes('Sent after a refusal'), 'the change after FORBIDDEN was never saved')
  })
})

for (const engine of [chromium, webkit]) for (const [code, status, reason] of [
  ['OPERATION_INTEGRITY_CONFLICT', 409, 'This retry key has multiple acknowledged requests; inspect every variant before continuing'],
  ['REVOKED', 403, 'This machine was removed from the project; nothing is served to it. Its local data is preserved.'],
]) it(`shows a saved request refused with ${code} and lets the person discard it in ${engine.name()}`, { timeout: 120000 }, async () => {
  await withClientWorkspace(engine, {}, async ({ page, operate, open, task }) => {
    const { result: { taskId } } = await operate('task.create', { title: 'Rotate API keys' })
    await open()
    const { panel, comment, add, stored } = await commentOn(page, task, taskId, 'Rotate API keys')
    const retry = page.getByRole('button', { name: 'Retry saved request', exact: true })
    const newTask = page.getByRole('button', { name: 'New task', exact: true })
    const sent = []
    await page.route('**/automerge/operations', route => {
      sent.push(route.request().postDataJSON())
      return route.fulfill({ status, contentType: 'application/json', body: JSON.stringify({ code, error: reason }) })
    })
    await comment.fill(`Refused with ${code}`)
    await add.click()
    const refusal = panel.getByRole('alert').filter({ hasText: reason })
    await refusal.waitFor()
    assert.equal(await retry.count(), 0, `${code} refuses every retry, so none is offered`)
    await refusal.getByRole('button', { name: 'Discard saved request', exact: true }).waitFor()

    // After a reload the board still names the refused change and the reason, and holds other changes.
    await page.reload()
    const notice = page.locator('.notice').filter({ hasText: 'A saved request was refused:' })
    await notice.getByText('Comment on “Rotate API keys”', { exact: false }).waitFor()
    await notice.getByText(reason, { exact: true }).waitFor()
    await notice.getByText(`Retry key ${sent[0].operationId}`, { exact: false }).waitFor()
    assert.equal(await retry.count(), 0)
    assert.equal(await newTask.isDisabled(), true, 'other changes wait until the person discards the refused request')
    await comment.fill('Typed before discarding')
    await add.click()
    const held = panel.getByRole('alert').filter({ hasText: 'Resolve the saved request before starting another change.' })
    await held.waitFor()

    // Discarding sends nothing, keeps the draft, and lets the next change through with its own operation ID.
    await page.unroute('**/automerge/operations')
    await held.getByRole('button', { name: 'Discard saved request', exact: true }).click()
    await held.waitFor({ state: 'detached' })
    assert.equal(await notice.count(), 0)
    assert.equal(await comment.inputValue(), 'Typed before discarding', 'discarding keeps the draft')
    assert.equal(await newTask.isEnabled(), true)
    await add.click()
    await eventually(async () => (await stored()).includes('Typed before discarding'), 'the change after discarding was never saved')
    assert.equal(sent.length, 1, 'the refused request was sent once and never replayed')
    assert.equal((await stored()).includes(`Refused with ${code}`), false)
  })
})

for (const engine of [chromium, webkit]) for (const kind of ['comment', 'handoff']) it(`shows the text of a refused ${kind} wherever it can be discarded in ${engine.name()}`, { timeout: 120000 }, async () => {
  await withClientWorkspace(engine, { actors: [{ id: 'builder', handle: 'builder', kind: 'agent', displayName: 'Builder' }] }, async ({ page, operate, open, task }) => {
    const { result: { taskId } } = await operate('task.create', { title: 'Rotate API keys' })
    await open()
    const { panel, comment, add } = await commentOn(page, task, taskId, 'Rotate API keys')
    await page.route('**/automerge/operations', route => route.fulfill({ status: 409, contentType: 'application/json',
      body: JSON.stringify({ code: 'OPERATION_INTEGRITY_CONFLICT', error: 'This retry key has multiple acknowledged requests' }) }))
    const text = `The ${kind} the service refused\n\nwith a second paragraph`
    const label = kind === 'comment' ? 'Comment you sent' : 'Handoff message you sent'
    if (kind === 'comment') {
      await comment.fill(text)
      await add.click()
    } else {
      await showTaskActions(panel)
      await panel.getByRole('button', { name: 'Hand off work', exact: true }).click()
      await panel.getByLabel('Recipient', { exact: true }).selectOption('builder')
      await panel.getByLabel('Handoff message', { exact: true }).fill(text)
      await panel.getByRole('button', { name: 'Hand off', exact: true }).click()
    }
    const refusal = panel.getByRole('alert').filter({ hasText: 'This retry key has multiple acknowledged requests' })
    await refusal.getByRole('button', { name: 'Discard saved request', exact: true }).waitFor()
    assert.equal(await refusal.getByLabel(label, { exact: true }).inputValue(), text, 'the alert offering Discard shows what was sent')

    await page.reload()
    const notice = page.locator('.notice').filter({ hasText: 'A saved request was refused:' })
    await notice.getByRole('button', { name: 'Discard saved request', exact: true }).waitFor()
    const shown = notice.getByLabel(label, { exact: true })
    assert.equal(await shown.inputValue(), text, 'after a reload the notice still shows what was sent')
    assert.equal(await shown.isEditable(), false, 'the sent text is shown read-only, for copying')
  })
})

for (const engine of [chromium, webkit]) it(`keeps typing live while a submit receipt is delayed in ${engine.name()}`, { timeout: 120000 }, async () => {
  await withClientWorkspace(engine, {}, async ({ page, open, operate, task }) => {
    const { result: { taskId } } = await operate('task.create', { title: 'Type while saving' })
    await open()
    await page.getByRole('button', { name: /Type while saving/ }).click()
    const panel = page.getByRole('dialog', { name: 'Task details' })
    await showTaskActions(panel)
    await panel.getByRole('button', { name: 'Edit task', exact: true }).click()
    const title = panel.getByLabel('Title', { exact: true })

    // Hold the operations request so post-submit typing is observable while the
    // client is waiting on its receipt (busy).
    let releaseReceipt
    const receiptGate = new Promise(resolve => { releaseReceipt = resolve })
    await page.route('**/automerge/operations', async route => {
      await receiptGate
      await route.continue()
    })

    const submitted = 'Saved while the receipt waits'
    await title.fill(submitted)
    await panel.getByRole('button', { name: 'Save changes', exact: true }).click()
    // Edit keeps the "Save changes" label while busy; return to the still-editable title and append.
    await title.focus()
    await title.evaluate(input => {
      const end = input.value.length
      input.setSelectionRange(end, end)
    })

    const afterSubmit = 'abcdefghijklmnopqrstuvwxyzabcdefghijklmn'
    assert.equal(afterSubmit.length, 40)
    let soFar = submitted
    for (const char of afterSubmit) {
      await title.pressSequentially(char, { delay: 0 })
      await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))))
      soFar += char
      assert.equal(await title.inputValue(), soFar, `keystroke '${char}' after submit must appear within one frame`)
      assert.equal(await title.evaluate(input => input.readOnly), false, 'edit title must never be readOnly while typing after submit')
    }

    releaseReceipt()
    await eventually(async () => (await task(taskId)).task.title === submitted, 'submit receipt must land with the submitted title; nothing submitted was lost')
    // Post-submit typing dirties the draft, so edit mode stays open with those keystrokes kept.
    assert.equal(await title.inputValue(), soFar, 'every character typed after submit remains after the receipt')
    assert.equal(await title.evaluate(input => input.readOnly), false, 'the field stays editable after the receipt')
  })
})

for (const engine of [chromium, webkit]) it(`shows the standalone service page as an agent service with no board in ${engine.name()}`, { timeout: 60000 }, async () => {
  const directory = await mkdtemp(join(tmpdir(), 'pardner-standalone-page-'))
  const service = await startCliService(directory)
  const browser = await engine.launch({ headless: true })
  try {
    const page = await browser.newPage()
    const errors = []
    collectPageErrors(page, errors)
    await page.goto(`${service.httpUrl}/pardner/`)
    await page.getByText('This is the standalone agent and integration service, for agents and scripts on this computer. It serves no other machine.', { exact: true }).waitFor()
    await page.getByText('People use the Pardner client: run pardner up. The client keeps its own projects, so this service’s tasks do not appear there.', { exact: true }).waitFor()
    assert.equal(await page.locator('input, select, textarea, button').count(), 0, 'no token, pairing or Actor controls')
    assert.equal(await page.getByRole('region', { name: /Open/ }).count(), 0, 'no board')
    assert.deepEqual(errors, [])
  } finally {
    await browser.close()
    await service.stop()
    await rm(directory, { recursive: true, force: true })
  }
})

for (const engine of [chromium, webkit]) it(`lists every vein ready for a verdict under Shared judgments in ${engine.name()}`, { timeout: 120000 }, async () => {
  await withClientWorkspace(engine, { actors: [{ id: 'builder', kind: 'agent', displayName: 'Builder' }, { id: 'reviewer', kind: 'agent', displayName: 'Reviewer' }] },
    async ({ page, open, operate, show, doc, actorId }) => {
      // Alice views the board. Builder creates every vein and task, and Reviewer is assigned each task.
      const { result: { veinId: release, goalId } } = await operate('vein.create', { title: 'Release checks', goal: { title: 'Ship the first release' } }, 'builder')
      const docs = (await operate('vein.create', { title: 'Docs pass', goalId }, 'builder')).result.veinId
      const going = (await operate('vein.create', { title: 'Still going', goalId }, 'builder')).result.veinId
      const task = async (title, veinId) => {
        const { result: { taskId } } = await operate('task.create', { title, assignee: 'reviewer' }, 'builder')
        await operate('task.link-vein', { veinId, taskId }, 'builder')
        return taskId
      }
      const ended = [await task('Check the logs', release), await task('Check the notes', release), await task('Write the guide', docs), await task('Draft the post', going)]
      await task('Edit the post', going)
      const { result: { taskId: unrelated } } = await operate('task.create', { title: 'Unrelated work' }, 'builder')
      await operate('todo.add', { taskId: unrelated, to: actorId, text: 'Look at the unrelated work.' }, 'builder')

      await open()
      await page.getByRole('button', { name: 'My to-dos' }).click()
      const inbox = page.getByRole('region', { name: 'My to-dos' })
      const judgments = page.getByRole('region', { name: 'Shared judgments' })
      await inbox.locator('li[data-request-id]').waitFor()
      await judgments.getByText('No vein is waiting for a verdict.', { exact: true }).waitFor()
      assert.ok(await inbox.evaluate((requests, shared) => Boolean(requests.compareDocumentPosition(shared) & Node.DOCUMENT_POSITION_FOLLOWING),
        await judgments.elementHandle()), 'Shared judgments follows the assigned requests')

      for (const taskId of ended) {
        const { revisions } = await show('task', taskId)
        await operate('task.update', { taskId, updates: { outcome: 'completed' }, expectedRevisions: { outcome: revisions.outcome } }, 'reviewer')
      }
      const veins = (await doc()).veins
      const order = [release, docs].sort((a, b) => veins[a].created_at.localeCompare(veins[b].created_at) || a.localeCompare(b))
      const items = judgments.locator('li[data-judgment-vein-id]')
      const listed = () => items.evaluateAll(entries => entries.map(entry => entry.dataset.judgmentVeinId))
      await eventually(async () => (await listed()).join() === order.join())
      const itemText = async veinId => (await judgments.locator(`li[data-judgment-vein-id="${veinId}"]`).innerText()).replace(/\s+/g, ' ')
      const releaseReason = 'All 2 readable linked tasks have an outcome, and no competing edit clears any of them. The vein has no outcome yet.'
      for (const part of ['Release checks', releaseReason]) assert.ok((await itemText(release)).includes(part), `${part} in: ${await itemText(release)}`)
      for (const part of ['Docs pass', 'Its one readable linked task has an outcome, and no competing edit clears it. The vein has no outcome yet.']) {
        assert.ok((await itemText(docs)).includes(part), `${part} in: ${await itemText(docs)}`)
      }
      assert.equal(await judgments.getByText('Still going').count(), 0, 'a vein with an open task is not listed')
      assert.equal(await judgments.getByText(/approved/i).count(), 0)
      assert.equal(await inbox.getByText('Release checks').count(), 0, 'a shared judgment is not an assigned request')
      assert.equal(await inbox.locator('li[data-request-id]').count(), 1)
      if (process.env.PARDNER_TODO_SCREENSHOTS) await page.screenshot({ path: `${process.env.PARDNER_TODO_SCREENSHOTS}/judgments-${engine.name()}.png` })

      // By keyboard, from My to-dos to the second listed vein on Goals: focus lands on that vein, not the first.
      const focused = locator => locator.evaluate(element => element === document.activeElement)
      assert.equal(order[1], docs)
      const openDocs = judgments.getByRole('button', { name: 'Docs pass · Open in Goals', exact: true })
      await page.getByRole('button', { name: 'My to-dos' }).focus()
      for (let step = 0; step < 60 && !await focused(openDocs); step++) await page.keyboard.press(engine === webkit ? 'Alt+Tab' : 'Tab')
      assert.ok(await focused(openDocs), 'the vein takes focus by keyboard')
      await page.keyboard.press('Enter')
      await page.getByRole('tab', { name: 'Goals', selected: true }).waitFor()
      const goalsView = page.getByRole('region', { name: 'Goals' })
      await eventually(() => page.evaluate(() => document.activeElement?.closest('li[data-vein-id]')?.dataset.veinId), 'a vein on Goals takes focus')
      assert.equal(await page.evaluate(() => document.activeElement.closest('li[data-vein-id]').dataset.veinId), docs)
      assert.ok(await focused(goalsView.locator(`li[data-vein-id="${docs}"] .vein-title`)))
      for (const [veinId, reason] of [[docs, 'Its one readable linked task has an outcome, and no competing edit clears it. The vein has no outcome yet.'], [release, releaseReason]]) {
        const rowText = (await goalsView.locator(`li[data-vein-id="${veinId}"]`).innerText()).replace(/\s+/g, ' ')
        for (const part of ['Ready for a verdict', reason]) assert.ok(rowText.includes(part), `${part} in: ${rowText}`)
      }
      if (process.env.PARDNER_TODO_SCREENSHOTS) await page.screenshot({ path: `${process.env.PARDNER_TODO_SCREENSHOTS}/judgments-goals-${engine.name()}.png` })

      // Giving the vein an outcome takes it off the list.
      await page.getByRole('tab', { name: 'Tasks' }).click()
      await eventually(async () => (await listed()).join() === order.join())
      const { revisions } = await show('vein', release)
      await operate('vein.update', { veinId: release, updates: { outcome: 'completed' }, expectedRevisions: { outcome: revisions.outcome } }, 'builder')
      await eventually(async () => (await listed()).join() === docs)
    })
})

for (const engine of [chromium, webkit]) it(`saves verdict reasons together with task, vein and goal outcomes in ${engine.name()}`,
  { timeout: 90000 }, async () => {
    await withClientWorkspace(engine, { contextOptions: { viewport: { width: 375, height: 812 } } }, async ({ page, open, operate, task, show }) => {
      const { result: { veinId, goalId } } = await operate('vein.create', { title: 'Cache queries', goal: { title: 'Faster search' } })
      const { result: { taskId } } = await operate('task.create', { title: 'Time queries', veinIds: [veinId] })
      await open()
      await page.getByRole('button', { name: /Time queries/ }).click()
      const panel = page.getByRole('dialog', { name: 'Task details' })
      await showTaskActions(panel)
      await panel.getByRole('button', { name: 'Add reason' }).click()
      const reason = panel.getByLabel('Verdict reason')
      await reason.fill('Latency fell by half.')
      const save = panel.getByRole('button', { name: 'Save outcome' })
      assert.equal(await save.isDisabled(), true)
      await panel.getByLabel('Outcome', { exact: true }).selectOption('completed')
      assert.equal((await task(taskId)).task.outcome, null)
      await save.click()
      await panel.locator('.task-context .outcome-reason').getByText('Latency fell by half.').waitFor()
      assert.equal((await task(taskId)).task.outcomeReason, 'Latency fell by half.')
      await panel.getByRole('button', { name: 'Edit reason' }).click()
      assert.equal(await reason.inputValue(), 'Latency fell by half.')
      await reason.fill('')
      await save.click()
      await panel.getByRole('button', { name: 'Add reason' }).waitFor()
      assert.equal((await task(taskId)).task.outcomeReason, undefined)
      await panel.getByRole('button', { name: 'Close', exact: true }).click()

      await page.getByRole('tab', { name: 'Goals', exact: true }).click()
      for (const [kind, id, title] of [['vein', veinId, 'Cache queries'], ['goal', goalId, 'Faster search']]) {
        const row = page.locator(`[data-${kind}-id="${id}"]`)
        await row.getByRole('button', { name: `Add reason for ${kind} ${title}` }).click()
        await row.getByLabel(`Outcome of ${kind} ${title}`).selectOption('dead-end')
        const text = `Evidence for ${kind}\n${'w'.repeat(90)}`
        await row.getByLabel('Verdict reason').fill(text)
        await row.getByRole('button', { name: 'Save outcome' }).click()
        await row.locator(':scope > .outcome-reason').filter({ hasText: `Evidence for ${kind}` }).waitFor()
        assert.equal((await show(kind, id))[kind].outcomeReason, text)
        assert.ok(await row.evaluate(node => node.scrollWidth <= node.clientWidth))
      }

      const edit = page.getByRole('button', { name: 'Edit reason for goal Faster search' })
      await edit.click()
      await page.getByLabel('Verdict reason').fill('Still checking.')
      await page.reload()
      await page.getByRole('tab', { name: 'Goals', exact: true }).click()
      await page.getByText('Restored your unsaved draft.', { exact: false }).waitFor()
      assert.equal(await page.getByLabel('Verdict reason').inputValue(), 'Still checking.')
      await operate('goal.update', { goalId, updates: { outcome: 'completed' }, reason: 'New measurement.',
        expectedRevisions: { outcome: (await show('goal', goalId)).revisions.outcome } })
      await page.getByRole('button', { name: 'Base on latest outcome' }).waitFor()
      assert.equal(await page.getByRole('button', { name: 'Save outcome' }).count(), 0)
      await page.getByRole('button', { name: 'Cancel', exact: true }).click()
      await edit.click()
      assert.equal(await page.getByLabel('Verdict reason').inputValue(), 'New measurement.')
    })
  })

for (const engine of [chromium, webkit]) it(`returns keyboard focus to Activity after retrying a hidden to-do in ${engine.name()}`,
  { timeout: 60000 }, async () => {
    await withClientWorkspace(engine, {}, async ({ page, open, operate, actorId }) => {
      const { result: { taskId } } = await operate('task.create', { title: 'Focus me' })
      await operate('todo.add', { taskId, to: actorId, text: 'Check details' })
      await open()
      await page.getByRole('button', { name: 'My to-dos' }).click()
      await page.route('**/automerge/operations', route => route.abort('failed'), { times: 1 })
      await page.getByRole('button', { name: /^Mark to-do/ }).press('Enter')
      const retry = page.getByRole('button', { name: 'Retry saved request' })
      await retry.waitFor()
      const activity = page.getByRole('tab', { name: 'Activity', exact: true })
      await activity.click()
      await retry.press('Enter')
      await retry.waitFor({ state: 'detached' })
      await eventually(() => activity.evaluate(tab => document.activeElement === tab), 'Activity should regain focus', 5000)
    })
  })

for (const engine of [chromium, webkit]) it(`refreshes idle Activity after a same-zone clock correction in ${engine.name()}`,
  { timeout: 60000 }, async () => {
    await withClientWorkspace(engine, {}, async ({ page, open, operate, project }) => {
      await operate('task.create', { title: 'Check the day' })
      const noon = await page.evaluate(() => new Date().setHours(12, 0, 0, 0))
      await page.clock.setFixedTime(noon)
      await open()
      await page.getByRole('button', { name: 'Not now', exact: true }).click()
      await page.getByRole('tab', { name: 'Activity', exact: true }).click()
      const heading = page.locator('.activity .day').first()
      assert.equal(await heading.innerText(), 'Today')
      const tomorrow = await page.evaluate(() => new Date().setHours(36, 0, 0, 0))
      // Let presence settle, then change only wall time, leaving the midnight timer and focus alone.
      const poll = () => page.waitForResponse(res => new URL(res.url()).pathname.endsWith('/' + project.id + '/presence'))
      await poll()
      await page.clock.setFixedTime(tomorrow)
      await poll()
      await eventually(async () => await heading.innerText() === 'Yesterday', 'a forward correction should update Today', 3000)
      await page.clock.setFixedTime(noon)
      await poll()
      await eventually(async () => await heading.innerText() === 'Today', 'a backward correction should restore Today', 3000)
    })
  })

it('refreshes Activity dates and tooltip times after a time zone change', { timeout: 60000 }, async () => {
  await withClientWorkspace(chromium, {}, async ({ page, open, operate, project }) => {
    const cdp = await page.context().newCDPSession(page)
    await cdp.send('Emulation.setTimezoneOverride', { timezoneId: 'America/Vancouver' })
    await operate('task.create', { title: 'Zone change' })
    await page.route(url => url.pathname.endsWith('/automerge/activity'), async route => {
      const response = await route.fetch()
      const feed = await response.json()
      for (const entry of feed.entries) entry.timestamp = '2024-06-15T17:00:00.000Z'
      await route.fulfill({ response, json: feed })
    })
    await open()
    await cdp.send('Emulation.setTimezoneOverride', { timezoneId: 'Asia/Tokyo' })
    await page.getByRole('tab', { name: 'Activity', exact: true }).click()
    const time = page.locator('.activity article').filter({ hasText: 'Zone change' }).locator('time')
    assert.equal(await time.getAttribute('title'), await time.evaluate(el => new Date(el.dateTime).toLocaleString()))
    assert.match(await page.locator('.activity .day').first().innerText(), /June 16/)
    await cdp.send('Emulation.setTimezoneOverride', { timezoneId: 'America/Vancouver' })
    await page.evaluate(() => window.dispatchEvent(new Event('focus')))
    await eventually(async () => (await time.evaluate(el => el.title === new Date(el.dateTime).toLocaleString())),
      'visible rows should refresh on focus', 5000)
    assert.match(await page.locator('.activity .day').first().innerText(), /June 15/)

    // Let the first project refresh settle. Subsequent unchanged polls should
    // notice a zone change even when focus, the document and presence stay put.
    for (let poll = 0; poll < 4; poll++) {
      await page.waitForResponse(res => new URL(res.url()).pathname.endsWith('/' + project.id + '/presence'))
    }
    await cdp.send('Emulation.setTimezoneOverride', { timezoneId: 'Asia/Tokyo' })
    await eventually(() => time.evaluate(el => el.title === new Date(el.dateTime).toLocaleString()),
      'a visible idle tab should notice a zone change on its next poll', 9000)
    assert.match(await page.locator('.activity .day').first().innerText(), /June 16/)
  })
})

for (const engine of [chromium, webkit]) it(`reveals the selected card from an Activity link once in ${engine.name()}`,
  { timeout: 60000 }, async () => {
    await withClientWorkspace(engine, { contextOptions: { viewport: { width: 1100, height: 700 } } }, async ({ page, operate, open }) => {
      const { result: { taskId } } = await operate('task.create', { title: 'Top priority task', priority: 'p0' })
      for (let i = 1; i <= 18; i++) await operate('task.create', { title: 'Review task ' + i })
      await open()
      const tab = name => page.getByRole('tab', { name, exact: true }).click()
      const column = page.getByRole('region', { name: 'Open' })
      const card = column.locator(`.task-card[data-task-id="${taskId}"]`)
      const scrollDown = () => column.evaluate(el => { el.scrollTop = el.scrollHeight; return el.scrollTop })
      assert.ok(await scrollDown() > 0)
      await tab('Activity')
      await page.locator(`.activity button[data-task-id="${taskId}"]`).first().click()
      const details = page.getByRole('dialog', { name: 'Task details' })
      await details.getByRole('heading', { name: 'Top priority task' }).waitFor()
      await tab('Tasks')
      await card.waitFor()
      assert.equal(await card.getAttribute('aria-current'), 'true')
      assert.ok(await card.evaluate(el => {
        const bounds = el.getBoundingClientRect()
        const lane = el.closest('.column')
        return bounds.top >= lane.querySelector('h2').getBoundingClientRect().bottom - 1 &&
          bounds.bottom <= lane.getBoundingClientRect().bottom + 1
      }), 'the card is visible below the sticky heading')
      const offset = await column.evaluate(el => { el.scrollTop = 400; return el.scrollTop })
      assert.ok(offset > 0)
      await operate('comment.add', { taskId, text: 'Leave the column alone' })
      await details.getByText('Leave the column alone', { exact: true }).waitFor()
      assert.equal(await column.evaluate(el => el.scrollTop), offset)
      await tab('Activity')
      await tab('Tasks')
      assert.equal(await column.evaluate(el => el.scrollTop), offset, 'ordinary tab switches keep manual scrolling')
    })
  })

for (const engine of [chromium, webkit]) it(`honors a newer Goals link over an Activity task in ${engine.name()}`,
  { timeout: 60000 }, async () => {
    await withClientWorkspace(engine, { contextOptions: { viewport: { width: 1100, height: 700 } } }, async ({ page, operate, open }) => {
      const { result: { veinId } } = await operate('vein.create', { title: 'Release checklist', goal: { title: 'Ship' } })
      const add = (title, priority) => operate('task.create', { title, priority, veinIds: [veinId] })
      await add('Top priority task', 'p0')
      for (let i = 1; i <= 18; i++) await add('Review task ' + i, 'p2')
      const { result: { taskId } } = await add('Low priority task', 'p3')
      await open()
      const tab = name => page.getByRole('tab', { name, exact: true }).click()
      await tab('Activity')
      await page.locator(`.activity button[data-task-id="${taskId}"]`).first().click()
      const details = page.getByRole('dialog', { name: 'Task details' })
      await details.getByRole('heading', { name: 'Low priority task' }).waitFor()
      await tab('Goals')
      await page.getByRole('button', { name: 'Release checklist', exact: true }).click()
      const column = page.getByRole('region', { name: 'Open' })
      const first = column.locator('.task-card').first()
      await first.waitFor()
      assert.match(await first.innerText(), /Top priority task/)
      assert.equal(await column.evaluate(el => el.scrollTop), 0, 'the vein starts at its highest priority task')
      assert.ok(await first.evaluate(el => el.getBoundingClientRect().top >=
        el.closest('.column').querySelector('h2').getBoundingClientRect().bottom - 1))
      assert.ok(await details.isVisible(), 'following the vein keeps the task open')
    })
  })

for (const engine of [chromium, webkit]) it(`starts a vein board at its highest priority task when following a Goals link in ${engine.name()}`,
  { timeout: 60000 }, async () => {
    await withClientWorkspace(engine, { contextOptions: { viewport: { width: 1050, height: 690 } } }, async ({ page, operate, open }) => {
      const { result: { veinId } } = await operate('vein.create', { title: 'Release checklist', goal: { title: 'Ship' } })
      for (let i = 1; i <= 15; i++) {
        await operate('task.create', { title: 'Review task ' + i, veinIds: [veinId], priority: i === 1 ? 'p0' : 'p2' })
      }
      await operate('task.create', { title: 'Unrelated task' })
      await open()
      const column = page.getByRole('region', { name: 'Open' })
      assert.ok(await column.evaluate(el => { el.scrollTop = el.scrollHeight; return el.scrollTop }) > 0)
      await page.getByRole('tab', { name: 'Goals', exact: true }).click()
      await page.getByRole('button', { name: 'Release checklist', exact: true }).click()
      const first = column.locator('.task-card').first()
      await first.waitFor()
      assert.equal(await column.locator('.task-card').count(), 15)
      assert.match(await first.innerText(), /Review task 1\b/)
      assert.equal(await column.evaluate(el => el.scrollTop), 0)
      assert.equal(await first.evaluate(card => card.getBoundingClientRect().top >= card.closest('.column').getBoundingClientRect().top), true)
    })
  })

for (const engine of [chromium, webkit]) it(`suspends expanded to-do evidence while hidden and refreshes on return in ${engine.name()}`,
  { timeout: 60000 }, async () => {
    await withClientWorkspace(engine, {}, async ({ page, operate, open, actorId }) => {
      const { result: { taskId } } = await operate('task.create', { title: 'Watch this task' })
      for (let i = 1; i <= 3; i++) await operate('todo.add', { taskId, to: actorId, text: 'Review ' + i })
      await open()
      await page.getByRole('button', { name: 'My to-dos' }).click()
      const summaries = page.locator('.request-evidence summary')
      await summaries.nth(2).waitFor()
      for (const summary of await summaries.all()) await summary.click()
      const evidence = page.getByText('No conflicts, linked commits or GitHub issues.')
      await eventually(async () => await evidence.count() === 3)
      await page.getByRole('tab', { name: 'Activity', exact: true }).click()
      await page.locator('.activity article').first().waitFor()
      let reads = 0
      page.on('request', request => {
        if (new URL(request.url()).pathname.endsWith('/task/' + taskId + '/context')) reads++
      })
      await operate('task.create', { title: 'Unrelated task' })
      await page.locator('.activity article').filter({ hasText: 'Unrelated task' }).first().waitFor()
      await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))))
      assert.equal(reads, 0)
      await page.getByRole('tab', { name: 'Tasks', exact: true }).click()
      await eventually(async () => reads === 3 && await evidence.count() === 3, 'Each open to-do should reload its evidence')
    })
  })

for (const engine of [chromium, webkit]) it(`reveals the open column after following a vein link on a narrow board in ${engine.name()}`,
  { timeout: 60000 }, async () => {
    await withClientWorkspace(engine, { contextOptions: { viewport: { width: 390, height: 844 } } }, async ({ page, open, operate }) => {
      const { result: { veinId } } = await operate('vein.create', { title: 'Release checklist', goal: { title: 'Ship' } })
      await operate('task.create', { title: 'Important review', veinIds: [veinId], priority: 'p0' })
      await operate('task.create', { title: 'Completed task', outcome: 'completed' })
      await open()
      await page.getByRole('button', { name: 'Not now', exact: true }).click()
      const board = page.locator('.board')
      const offset = await board.evaluate(el => { el.scrollLeft = el.scrollWidth; return el.scrollLeft })
      assert.ok(offset > 0)
      const tab = name => page.getByRole('tab', { name, exact: true }).click()
      await tab('Goals')
      await tab('Tasks')
      await board.waitFor()
      assert.equal(await board.evaluate(el => el.scrollLeft), offset, 'ordinary tab switches keep the board position')
      await tab('Goals')
      await page.getByRole('button', { name: 'Release checklist', exact: true }).click()
      await board.waitFor()
      assert.equal(await board.evaluate(el => el.scrollLeft), 0)
      const card = board.getByRole('button', { name: /^Important review/ })
      assert.equal(await card.evaluate(el => {
        const { left, right } = el.getBoundingClientRect()
        return left >= 0 && right <= window.innerWidth
      }), true)
    })
  })

for (const engine of [chromium, webkit]) it(`reveals matching cards when leaving My to-dos in ${engine.name()}`,
  { timeout: 60000 }, async () => {
    await withClientWorkspace(engine, {
      contextOptions: { viewport: { width: 390, height: 844 } },
      actors: [{ id: 'builder', handle: 'builder', displayName: 'Builder' }],
    }, async ({ page, open, operate }) => {
      const { result: { taskId } } = await operate('task.create', { title: 'Sign off' })
      await operate('todo.add', { taskId, to: 'builder', text: 'Review' })
      await operate('task.create', { title: 'Shipped', outcome: 'completed' })
      await open()
      await page.getByRole('button', { name: 'Not now', exact: true }).click()
      const board = page.locator('.board')
      for (const clear of [false, true]) {
        assert.ok(await board.evaluate(el => { el.scrollLeft = el.scrollWidth; return el.scrollLeft }) > 0)
        await page.getByRole('button', { name: 'My to-dos' }).click()
        if (clear) {
          await page.getByRole('button', { name: 'Clear filters' }).click()
        } else {
          const filter = page.getByLabel('Open to-dos for', { exact: true })
          if (!await filter.isVisible()) await page.locator('.workspace-filter-toggle').click()
          await filter.selectOption('builder')
        }
        await board.waitFor()
        assert.equal(await board.evaluate(el => el.scrollLeft), 0)
        assert.equal(await board.locator('.task-card').count(), clear ? 2 : 1)
        assert.ok(await board.getByRole('button', { name: /^Sign off/ }).evaluate(el => {
          const rect = el.getBoundingClientRect()
          return rect.left >= 0 && rect.right <= window.innerWidth
        }))
      }
    })
  })

for (const engine of [chromium, webkit]) it(`loads saved Activity before mounting cards and shows live updates on return in ${engine.name()}`,
  { timeout: 60000 }, async () => {
    await withClientWorkspace(engine, {}, async ({ page, open, operate }) => {
      await operate('task.create', { title: 'First task' })
      await open()
      await page.getByRole('tab', { name: 'Activity' }).click()
      await page.locator('.activity article').first().waitFor()
      await page.addInitScript(() => {
        const fetch = window.fetch
        window.fetch = function (url, ...args) {
          if (String(url).includes('/automerge/activity?')) {
            window.initialCards ??= document.querySelectorAll('.board .task-card').length
          }
          return fetch.call(this, url, ...args)
        }
      })
      await page.reload()
      await page.locator('.activity article').first().waitFor()
      assert.equal(await page.evaluate(() => window.initialCards), 0)
      await operate('task.create', { title: 'New while away' })
      await page.locator('.activity article').filter({ hasText: 'New while away' }).first().waitFor()
      await page.getByRole('tab', { name: 'Tasks' }).click()
      await page.locator('.task-card').filter({ hasText: 'New while away' }).waitFor()
      assert.equal(await page.locator('.task-card').count(), 2)
    })
  })

for (const engine of [chromium, webkit]) it(`rolls idle Activity headings over at local midnight in ${engine.name()}`,
  { timeout: 60000 }, async () => {
    await withClientWorkspace(engine, {}, async ({ page, open, operate }) => {
      await operate('task.create', { title: 'Before midnight' })
      await page.clock.install()
      await open()
      const midnight = await page.evaluate(() => new Date().setHours(24, 0, 0, 0))
      await page.clock.setSystemTime(midnight - 3000)
      await page.getByRole('tab', { name: 'Activity', exact: true }).click()
      const heading = page.locator('.activity .day').first()
      assert.equal(await heading.innerText(), 'Today')
      // Cross midnight and check the next paint before a presence poll can refresh the view.
      const paint = () => page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))))
      await paint()
      await page.clock.fastForward(3500)
      await paint()
      assert.equal(await heading.innerText(), 'Yesterday')
    })
  })
