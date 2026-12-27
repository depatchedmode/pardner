import { it } from 'node:test'
import assert from 'node:assert/strict'
import { chromium, webkit } from 'playwright'
import { eventually, showTaskActions, withClientWorkspace } from '../support/client-workspace.js'

// Each draft kind is typed, then put through each way a person can leave it. Coming back to the same form must show
// the typed text, marked as a restored unsaved draft (#121).
const EVENTS = ['escape in text', 'escape elsewhere', 'close', 'another card', 'task from Activity', 'project switch', 'reload']
const RESTORED = 'Restored your unsaved draft. It isn’t on the board yet.'
const ESCAPE_NOTE = 'Escape doesn’t close the panel while this field has text.'
const LAST_PROJECT = 'pardner:client:last-project'

/**
 * Runs `kind(board)` through each event and checks that every draft came back, marked as restored. A diagnostic line
 * records the cells in EVENTS order: K kept, L lost, E the step failed; Y or N whether the restored draft was marked.
 */
async function walkDrafts(t, engine, kind) {
  await withClientWorkspace(engine, { actors: [{ id: 'builder', handle: 'builder', kind: 'agent', displayName: 'Builder' }] },
    async ({ page, operate, call, project, open }) => {
      await operate('task.create', { title: 'Draft home' })
      const { result: { taskId: other } } = await operate('task.create', { title: 'Another card' })
      await call('/projects', { name: 'Other board', operationId: 'other-board' })
      // The board under test is the one this browser opens first, whatever order the client lists projects in.
      await page.addInitScript(([key, id]) => { if (!localStorage.getItem(key)) localStorage.setItem(key, id) }, [LAST_PROJECT, project.id])
      await open()
      const details = page.getByRole('dialog', { name: 'Task details' })
      const board = {
        page, details,
        newTask: page.getByRole('dialog', { name: 'New task' }),
        home: page.locator('.task-card', { hasText: 'Draft home' }),
        tab: name => page.getByRole('navigation', { name: 'Workspace views' }).getByRole('tab', { name, exact: true }),
      }
      const { start, typed, field, elsewhere, reopen, read, discard } = kind(board)
      const switchTo = async name => {
        await page.getByRole('button', { name: /^Project: .+\. Switch project$/ }).click()
        await page.getByRole('menuitemradio', { name: new RegExp(`^${name}`) }).click()
        await page.getByRole('button', { name: `Project: ${name}. Switch project` }).waitFor({ timeout: 30000 })
        await page.getByRole('button', { name: /^Project status, / }).waitFor({ timeout: 30000 })
      }
      const leave = {
        'escape in text': () => field().press('Escape'),
        'escape elsewhere': async () => { await elsewhere().focus(); await page.keyboard.press('Escape') },
        close: () => page.getByRole('dialog').getByRole('button', { name: 'Close', exact: true }).click(),
        'another card': () => page.locator('.task-card', { hasText: 'Another card' }).click(),
        'task from Activity': async () => {
          await board.tab('Activity').click()
          await page.locator(`.activity article button[data-task-id="${other}"]`).first().click({ force: true })
          await details.getByRole('heading', { name: 'Another card', exact: true }).waitFor()
          await board.tab('Tasks').click()
        },
        'project switch': async () => { await switchTo('Other board'); await switchTo('Test board') },
        reload: async () => {
          await page.reload()
          await page.getByRole('button', { name: /^Project status, / }).waitFor({ timeout: 30000 })
        },
      }
      const outcome = {}, restored = {}
      let announced = false
      try {
        for (const event of EVENTS) {
          try {
            await start()
            await leave[event]()
            if (event === 'escape in text') {
              announced = await page.getByRole('status').filter({ hasText: ESCAPE_NOTE }).waitFor({ timeout: 2000 }).then(() => true, () => false)
            }
            await reopen()
            outcome[event] = JSON.stringify(await read()) === JSON.stringify(typed) ? 'kept' : 'lost'
            restored[event] = await page.getByText(RESTORED, { exact: true }).isVisible()
            await discard()
          } catch (failure) {
            outcome[event] = `failed: ${failure.message.split('\n')[0]}`
            await page.reload()
            await page.getByRole('button', { name: /^Project status, / }).waitFor({ timeout: 30000 })
          }
        }
      } finally {
        const cells = EVENTS.map(event => outcome[event] === 'kept' ? 'K' : outcome[event] === 'lost' ? 'L' : 'E').join('')
        t.diagnostic(`drafts ${engine.name()} ${kind.name}: ${cells} restored=${EVENTS.map(event => restored[event] ? 'Y' : 'N').join('')} escape-note=${announced ? 'Y' : 'N'}`)
      }
      assert.deepEqual(outcome, Object.fromEntries(EVENTS.map(event => [event, 'kept'])))
      // Text typed in this opening of the form is not a restored draft; every other route back restores it.
      assert.deepEqual(restored, Object.fromEntries(EVENTS.map(event => [event, event !== 'escape in text'])))
      assert.ok(announced, 'Escape in a field with text says why the panel stayed open')
    })
}

/** Opens Task details on Draft home, unless it is already open there. */
async function openHome({ details, home }) {
  if (!await details.getByRole('heading', { name: 'Draft home', exact: true }).isVisible()) await home.click()
  await details.locator('.task-overview').waitFor()
}

function newTask({ page, details, newTask: panel }) {
  const title = panel.getByLabel('Title', { exact: true })
  const reopen = async () => {
    if (await panel.isVisible()) return
    if (await details.isVisible()) await details.getByRole('button', { name: 'Close', exact: true }).click()
    await page.getByRole('button', { name: 'New task', exact: true }).click()
    await title.waitFor()
  }
  return {
    typed: 'Audit empty states on Goals',
    start: async () => { await reopen(); await title.fill('Audit empty states on Goals') },
    field: () => title,
    elsewhere: () => panel.getByLabel('Priority', { exact: true }),
    reopen,
    read: () => title.inputValue(),
    discard: async () => {
      const discard = panel.getByRole('button', { name: 'Discard draft', exact: true })
      if (await discard.isVisible()) await discard.click()
    },
  }
}

function taskEdit(board) {
  const { details } = board
  const editor = details.locator('.editor')
  const description = editor.locator('textarea')
  const reopen = async () => {
    await openHome(board)
    await details.locator('.editor, .task-action-disclosure').first().waitFor()
  }
  return {
    typed: 'Two paragraphs of rewritten description.',
    start: async () => {
      await reopen()
      if (!await editor.isVisible()) {
        await showTaskActions(details)
        await details.getByRole('button', { name: 'Edit task', exact: true }).click()
      }
      await description.fill('Two paragraphs of rewritten description.')
    },
    field: () => description,
    elsewhere: () => editor.getByLabel('Priority', { exact: true }),
    reopen,
    read: async () => await editor.isVisible() ? description.inputValue() : '',
    discard: async () => {
      const cancel = details.getByRole('button', { name: 'Cancel edit', exact: true })
      if (await cancel.isVisible()) await cancel.click()
    },
  }
}

function comment(board) {
  const field = board.details.getByLabel('Comment', { exact: true })
  const reopen = async () => { await openHome(board); await field.waitFor() }
  return {
    typed: 'Half-typed review note',
    start: async () => { await reopen(); await field.fill('Half-typed review note') },
    field: () => field,
    elsewhere: () => board.details.getByLabel('Link GitHub issue'),
    reopen,
    read: () => field.inputValue(),
    discard: () => field.fill(''),
  }
}

function handoff(board) {
  const { details } = board
  const recipient = details.getByLabel('Recipient', { exact: true })
  const message = details.getByLabel('Handoff message', { exact: true })
  const reopen = () => openHome(board)
  return {
    typed: { to: 'builder', message: 'Taking over the runbook' },
    start: async () => {
      await reopen()
      if (!await message.isVisible()) {
        await showTaskActions(details)
        await details.getByRole('button', { name: 'Hand off work', exact: true }).click()
      }
      await recipient.selectOption('builder')
      await message.fill('Taking over the runbook')
    },
    field: () => message,
    elsewhere: () => recipient,
    reopen,
    read: async () => await message.isVisible() ? { to: await recipient.inputValue(), message: await message.inputValue() } : null,
    discard: async () => {
      const cancel = details.locator('.task-handoff').getByRole('button', { name: 'Cancel', exact: true })
      if (await cancel.isVisible()) await cancel.click()
    },
  }
}

for (const engine of [chromium, webkit]) {
  it(`keeps a New task draft wherever the person goes in ${engine.name()}`, { timeout: 300000 }, t => walkDrafts(t, engine, newTask))
  it(`keeps a task edit draft wherever the person goes in ${engine.name()}`, { timeout: 300000 }, t => walkDrafts(t, engine, taskEdit))
  it(`keeps a comment draft wherever the person goes in ${engine.name()}`, { timeout: 300000 }, t => walkDrafts(t, engine, comment))
  it(`keeps a handoff draft wherever the person goes in ${engine.name()}`, { timeout: 300000 }, t => walkDrafts(t, engine, handoff))
}

for (const engine of [chromium, webkit]) for (const input of ['typing', 'fill']) {
  it(`keeps the full comment from ${input} as task history arrives in ${engine.name()}`, { timeout: 120000 }, async () => {
    await withClientWorkspace(engine, {}, async ({ page, operate, task, open }) => {
      const { result: { taskId } } = await operate('task.create', { title: 'Draft home' })
      await open()
      // Hold the real history result until the browser has edited the field but before React reads the input.
      await page.evaluate(id => {
        const json = Response.prototype.json
        Response.prototype.json = async function () {
          const body = await json.call(this)
          const url = new URL(this.url)
          if (url.pathname.endsWith('/automerge/activity') && url.searchParams.get('subject') === id && url.searchParams.has('omit')) {
            Response.prototype.json = json
            await new Promise(resolve => {
              document.addEventListener('input', () => resolve(), { capture: true, once: true })
              window.historyReady = true
            })
          }
          return body
        }
      }, taskId)
      await page.locator('.task-card').click()
      const details = page.getByRole('dialog', { name: 'Task details' })
      const field = details.getByLabel('Comment', { exact: true })
      await page.waitForFunction(() => window.historyReady)
      const text = 'Keep this draft'
      if (input === 'typing') await field.pressSequentially(text)
      else await field.fill(text)
      await details.locator('article.event').first().waitFor()
      assert.equal(await field.inputValue(), text)
      const send = details.getByRole('button', { name: 'Add comment' })
      assert.ok(await send.isEnabled())
      await send.click()
      await eventually(async () => (await task(taskId)).comments.length > 0, 'the comment was never sent')
      assert.deepEqual((await task(taskId)).comments.map(comment => comment.content), [text])
    })
  })
}

for (const engine of [chromium, webkit]) it(`discards a restored comment draft in one action in ${engine.name()}`, { timeout: 120000 }, async () => {
  await withClientWorkspace(engine, {}, async ({ page, operate, task, open }) => {
    const { result: { taskId } } = await operate('task.create', { title: 'Draft home' })
    await open()
    const details = page.getByRole('dialog', { name: 'Task details' })
    const comment = details.getByLabel('Comment', { exact: true })
    const discard = details.getByRole('button', { name: 'Discard draft', exact: true })
    await page.locator('.task-card', { hasText: 'Draft home' }).click()
    await comment.fill('Never meant to send this')
    assert.equal(await discard.count(), 0, 'text typed in this opening is not a restored draft')
    await page.reload()
    await comment.waitFor()
    assert.equal(await comment.inputValue(), 'Never meant to send this')
    await details.getByText(RESTORED, { exact: true }).waitFor()
    await discard.click()
    assert.equal(await comment.inputValue(), '')
    await page.waitForFunction(() => document.activeElement?.getAttribute('aria-label') === 'Comment')
    assert.equal(await details.getByText(RESTORED, { exact: true }).count(), 0)
    assert.equal(await discard.count(), 0)
    await comment.fill('A new thought')
    assert.equal(await details.getByText(RESTORED, { exact: true }).count(), 0, 'new typing is not marked as restored')
    assert.deepEqual((await task(taskId)).comments, [], 'nothing was sent')
  })
})

for (const engine of [chromium, webkit]) it(`does not bring back a handoff sent by Retry after its panel closed in ${engine.name()}`, { timeout: 120000 }, async () => {
  await withClientWorkspace(engine, { actors: [{ id: 'builder', handle: 'builder', kind: 'agent', displayName: 'Builder' }] }, async ({ page, operate, task, open }) => {
    const { result: { taskId } } = await operate('task.create', { title: 'Draft home' })
    await open()
    const details = page.getByRole('dialog', { name: 'Task details' })
    const home = page.locator('.task-card', { hasText: 'Draft home' })
    await home.click()
    await showTaskActions(details)
    await details.getByRole('button', { name: 'Hand off work', exact: true }).click()
    await details.getByLabel('Recipient', { exact: true }).selectOption('builder')
    await details.getByLabel('Handoff message', { exact: true }).fill('Sent once, by Retry')
    await page.route('**/automerge/operations', route => route.abort('failed'))
    await details.getByRole('button', { name: 'Hand off', exact: true }).click()
    await details.getByRole('button', { name: 'Retry saved request', exact: true }).waitFor()
    await details.getByRole('button', { name: 'Close', exact: true }).click()
    await details.waitFor({ state: 'detached' })
    await page.unroute('**/automerge/operations')
    const retry = page.getByRole('button', { name: 'Retry saved request', exact: true })
    await retry.click()
    await retry.waitFor({ state: 'hidden' })
    await home.click()
    await details.getByText('Task actions', { exact: true }).waitFor()
    assert.equal(await details.getByLabel('Handoff message', { exact: true }).count(), 0, 'the sent handoff is not a draft')
    assert.equal((await task(taskId)).task.assignee, 'builder')
  })
})

const BUILDER = { id: 'builder', handle: 'builder', kind: 'agent', displayName: 'Builder' }

for (const engine of [chromium, webkit]) it(`keeps a to-do draft that repeats one already sent when its panel reopens in ${engine.name()}`, { timeout: 120000 }, async () => {
  await withClientWorkspace(engine, { actors: [BUILDER] }, async ({ page, operate, task, open }) => {
    const { result: { taskId } } = await operate('task.create', { title: 'Draft home' })
    await open()
    const details = page.getByRole('dialog', { name: 'Task details' })
    const home = page.locator('.task-card', { hasText: 'Draft home' })
    const todos = details.getByRole('region', { name: 'To-dos' })
    const text = 'Check the runbook'
    await home.click()
    await showTaskActions(details)
    await details.getByRole('button', { name: 'Assign to-do', exact: true }).click()
    await todos.getByLabel('Recipient', { exact: true }).selectOption('builder')
    await todos.getByLabel('To-do', { exact: true }).fill(text)
    await todos.getByRole('button', { name: 'Assign to-do', exact: true }).click()
    await todos.getByRole('checkbox', { name: text }).waitFor()
    await todos.getByLabel('To-do', { exact: true }).waitFor({ state: 'detached' })

    // The same words to the same Actor again, left unsent: the earlier confirmation is not this draft's.
    await todos.getByRole('button', { name: 'Assign to-do', exact: true }).click()
    await todos.getByLabel('Recipient', { exact: true }).selectOption('builder')
    await todos.getByLabel('To-do', { exact: true }).fill(text)
    await details.getByRole('button', { name: 'Close', exact: true }).click()
    await details.waitFor({ state: 'detached' })
    await home.click()
    await details.getByText('Task actions', { exact: true }).waitFor()
    await details.getByText(RESTORED, { exact: true }).waitFor({ timeout: 5000 })
    assert.equal(await todos.getByLabel('To-do', { exact: true }).inputValue(), text, 'the unsent to-do comes back as a draft')
    assert.equal(await todos.getByLabel('Recipient', { exact: true }).inputValue(), 'builder')
    assert.equal((await task(taskId)).comments.filter(comment => comment.content.includes(text)).length, 1, 'only the first to-do was sent')
  })
})

// The same rule as the drafts above: a confirmation speaks once, in the panel open when it arrives (#423).
for (const engine of [chromium, webkit]) it(`says a to-do was marked done only in the panel open when it was confirmed in ${engine.name()}`, { timeout: 120000 }, async () => {
  await withClientWorkspace(engine, {}, async ({ page, operate, open, actorId }) => {
    const { result: { taskId } } = await operate('task.create', { title: 'Draft home' })
    await operate('task.create', { title: 'Another card' })
    const text = 'Check the runbook'
    await operate('todo.add', { taskId, to: actorId, text })
    await open()
    const details = page.getByRole('dialog', { name: 'Task details' })
    const home = page.locator('.task-card', { hasText: 'Draft home' })
    const todos = details.getByRole('region', { name: 'To-dos' })
    const checkbox = todos.getByRole('checkbox', { name: text })
    const status = todos.locator('.task-todo-status')
    const reopenHome = async () => {
      await home.click()
      await checkbox.waitFor()
      assert.equal(await checkbox.isChecked(), true)
    }
    await home.click()
    await checkbox.click()
    await status.getByText('To-do marked done.', { exact: true }).waitFor()
    assert.equal(await status.getAttribute('role'), 'status')

    await details.getByRole('button', { name: 'Close', exact: true }).click()
    await details.waitFor({ state: 'detached' })
    await reopenHome()
    assert.equal(await status.textContent(), '', 'reopening the panel does not repeat the confirmation')

    await page.locator('.task-card', { hasText: 'Another card' }).click()
    await details.getByRole('heading', { name: 'Another card', exact: true }).waitFor()
    await reopenHome()
    assert.equal(await status.textContent(), '', 'coming back from another task does not repeat the confirmation')
  })
})

const UNKEPT = 'Your latest draft couldn’t be kept on this device'

for (const engine of [chromium, webkit]) it(`says when a draft can’t be kept on this device in ${engine.name()}`, { timeout: 120000 }, async () => {
  await withClientWorkspace(engine, {}, async ({ page, operate, open }) => {
    await operate('task.create', { title: 'Draft home' })
    await open()
    const details = page.getByRole('dialog', { name: 'Task details' })
    const comment = details.getByLabel('Comment', { exact: true })
    const warning = page.getByRole('status').filter({ hasText: UNKEPT })
    await page.locator('.task-card', { hasText: 'Draft home' }).click()
    await comment.fill('Kept on this device')
    assert.equal(await warning.count(), 0)

    // A full quota refuses every draft write; the text typed stays in the field and the person is told.
    await page.evaluate(() => {
      const setItem = Storage.prototype.setItem
      window.restoreDraftStorage = () => { Storage.prototype.setItem = setItem }
      Storage.prototype.setItem = function (key, value) {
        if (this === sessionStorage && key.includes(':draft:')) throw new DOMException('The quota has been exceeded.', 'QuotaExceededError')
        return setItem.call(this, key, value)
      }
    })
    await comment.fill('Typed while storage is full')
    await details.getByRole('status').filter({ hasText: UNKEPT }).waitFor({ timeout: 5000 })
    assert.equal(await comment.inputValue(), 'Typed while storage is full')

    // Once a later write succeeds, the draft on this device is the latest again and the warning goes.
    await page.evaluate(() => window.restoreDraftStorage())
    await comment.fill('Typed after storage freed up')
    await warning.waitFor({ state: 'detached', timeout: 5000 })
    await page.reload()
    await comment.waitFor()
    assert.equal(await comment.inputValue(), 'Typed after storage freed up')
  })
})

// A refused request and the draft it came from: the person can read what was sent, discard the request, and still send
// the draft, as typed or as edited after the refusal, exactly once.
for (const engine of [chromium, webkit]) for (const kind of ['comment', 'handoff']) for (const edited of [false, true]) it(`keeps a ${kind} draft through a refused request${edited ? ' edited before discarding' : ''} in ${engine.name()}`, { timeout: 120000 }, async () => {
  await withClientWorkspace(engine, { actors: [BUILDER] }, async ({ page, operate, task, open }) => {
    const { result: { taskId } } = await operate('task.create', { title: 'Draft home' })
    await open()
    const details = page.getByRole('dialog', { name: 'Task details' })
    const sent = `The ${kind} the service refused`
    const expected = edited ? `${sent}, reworded` : sent
    const field = details.getByLabel(kind === 'comment' ? 'Comment' : 'Handoff message', { exact: true })
    const send = details.getByRole('button', { name: kind === 'comment' ? 'Add comment' : 'Hand off', exact: true })
    const operation = kind === 'comment' ? 'comment.add' : 'task.handoff'
    const reload = async () => {
      await page.reload()
      await page.getByRole('button', { name: /^Project status, / }).waitFor({ timeout: 30000 })
    }
    await page.locator('.task-card', { hasText: 'Draft home' }).click()
    await page.route('**/automerge/operations', route => route.fulfill({ status: 409, contentType: 'application/json',
      body: JSON.stringify({ code: 'OPERATION_INTEGRITY_CONFLICT', error: 'This retry key has multiple acknowledged requests' }) }))
    if (kind === 'handoff') {
      await showTaskActions(details)
      await details.getByRole('button', { name: 'Hand off work', exact: true }).click()
      await details.getByLabel('Recipient', { exact: true }).selectOption('builder')
    }
    await field.fill(sent)
    await send.click()
    await details.getByRole('alert').getByRole('button', { name: 'Discard saved request', exact: true }).waitFor()

    await reload()
    const notice = page.locator('.notice').filter({ hasText: 'A saved request was refused:' })
    const discard = notice.getByRole('button', { name: 'Discard saved request', exact: true })
    await discard.waitFor()
    assert.equal(await notice.getByLabel(kind === 'comment' ? 'Comment you sent' : 'Handoff message you sent', { exact: true }).inputValue(), sent)
    assert.equal(await field.inputValue(), sent, 'the draft is kept beside the refused request')
    if (edited) await field.fill(expected)

    await page.unroute('**/automerge/operations')
    const writes = []
    await page.route('**/automerge/operations', route => {
      const { type } = route.request().postDataJSON()
      if (['comment.add', 'task.handoff', 'todo.add'].includes(type)) writes.push(type)
      return route.continue()
    })
    await discard.click()
    await notice.waitFor({ state: 'detached' })
    await reload()
    await field.waitFor()
    assert.equal(await field.inputValue(), expected, 'the draft survives discarding the request and another reload')
    assert.equal(await field.isEditable(), true)
    if (kind === 'handoff') assert.equal(await details.getByLabel('Recipient', { exact: true }).inputValue(), 'builder')
    await send.click()
    await eventually(async () => (await task(taskId)).comments.some(comment => comment.content.includes(expected)), 'the draft was never sent')
    assert.deepEqual(writes, [operation], 'discarding sent nothing and the draft was sent once')
    const stored = (await task(taskId)).comments.map(comment => comment.content)
    assert.equal(stored.filter(content => content.includes(expected)).length, 1)
    if (edited) assert.equal(stored.some(content => content.includes(sent) && !content.includes(expected)), false, 'the refused wording was never stored')
  })
})

for (const engine of [chromium, webkit]) for (const input of ['typing', 'fill']) {
  it(`keeps a replacement comment from ${input} as the submission receipt arrives in ${engine.name()}`,
    { timeout: 60000 }, async () => {
      await withClientWorkspace(engine, {}, async ({ page, operate, task, open }) => {
        const { result: { taskId } } = await operate('task.create', { title: 'Draft home' })
        await open()
        await page.locator('.task-card').click()
        const details = page.getByRole('dialog', { name: 'Task details' })
        const field = details.getByLabel('Comment', { exact: true })
        const send = details.getByRole('button', { name: 'Add comment', exact: true })
        await details.locator('article.event').first().waitFor()
        await field.fill('First comment')
        // Release the real POST receipt after the browser edits the field but before React sees the input.
        await page.evaluate(() => {
          const json = Response.prototype.json
          Response.prototype.json = async function () {
            const body = await json.call(this)
            if (new URL(this.url).pathname.endsWith('/automerge/operations')) {
              Response.prototype.json = json
              await new Promise(resolve => {
                document.addEventListener('input', resolve, { capture: true, once: true })
                window.receiptHeld = true
              })
            }
            return body
          }
        })
        await send.click()
        await page.waitForFunction(() => window.receiptHeld)
        await field.selectText()
        const draft = 'Keep this draft'
        if (input === 'typing') await field.pressSequentially(draft)
        else await field.fill(draft)
        await page.waitForFunction(() => !document.querySelector('.new-task-fab').disabled)
        assert.equal(await field.inputValue(), draft)
        assert.ok(await send.isEnabled())
        await field.blur()
        await page.reload()
        assert.equal(await field.inputValue(), draft, 'the replacement survives reload')
        const posted = async () => (await task(taskId)).comments.map(comment => comment.content)
        assert.deepEqual(await posted(), ['First comment'], 'the replacement is still private')
        await send.click()
        await eventually(async () => await field.inputValue() === '', 'an unchanged submitted draft must clear')
        assert.deepEqual(await posted(), ['First comment', draft])
      })
    })
}

for (const engine of [chromium, webkit]) it(`keeps a refused verdict reason available to copy and resubmit in ${engine.name()}`,
  { timeout: 90000 }, async () => {
    await withClientWorkspace(engine, {}, async ({ page, operate, open, task }) => {
      const { result: { taskId } } = await operate('task.create', { title: 'Draft verdict' })
      await open()
      await page.locator('.task-card', { hasText: 'Draft verdict' }).click()
      const panel = page.getByRole('dialog', { name: 'Task details' })
      await showTaskActions(panel)
      await panel.getByRole('button', { name: 'Add reason' }).click()
      const reason = panel.getByRole('textbox', { name: 'Verdict reason', exact: true })
      assert.ok(await reason.evaluate(field => field === document.activeElement))
      await reason.fill('Tested on both machines.')
      await panel.getByLabel('Outcome', { exact: true }).selectOption('completed')
      await page.route('**/automerge/operations', route => route.fulfill({ status: 409, contentType: 'application/json',
        body: JSON.stringify({ code: 'OPERATION_INTEGRITY_CONFLICT', error: 'This retry key has multiple acknowledged requests' }) }))
      const save = panel.getByRole('button', { name: 'Save outcome' })
      await save.click()
      const alert = panel.getByRole('alert')
      assert.equal(await alert.getByLabel('Verdict reason you sent').inputValue(), 'Tested on both machines.')
      await page.unroute('**/automerge/operations')
      await alert.getByRole('button', { name: 'Discard saved request' }).click()
      assert.equal(await reason.inputValue(), 'Tested on both machines.')
      await save.click()
      await panel.getByRole('button', { name: 'Edit reason' }).waitFor()
      assert.equal((await task(taskId)).task.outcomeReason, 'Tested on both machines.')
    })
  })
