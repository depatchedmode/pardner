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

async function switchTo(page, name) {
  await page.getByRole('button', { name: /^Project: .+\. Switch project$/ }).click()
  await page.getByRole('menuitemradio', { name: new RegExp(`^${name}`) }).click()
  await page.getByRole('button', { name: `Project: ${name}. Switch project` }).waitFor({ timeout: 30000 })
  await page.getByRole('button', { name: /^Project status, / }).waitFor({ timeout: 30000 })
}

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
        'project switch': async () => { await switchTo(page, 'Other board'); await switchTo(page, 'Test board') },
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

// Release a real response after the browser edits the field but before React reads the input.
// With no task ID, hold the document refresh following a successful comment instead of History.
function holdUntilInput(page, taskId = null) {
  return page.evaluate(id => {
    const json = Response.prototype.json
    Response.prototype.json = async function () {
      const body = await json.call(this)
      const url = new URL(this.url)
      const match = id === null ? url.pathname.endsWith('/automerge/doc')
        : url.pathname.endsWith('/automerge/activity') && url.searchParams.get('subject') === id && url.searchParams.has('omit')
      if (match) {
        Response.prototype.json = json
        await new Promise(resolve => {
          document.addEventListener('input', () => resolve(), { capture: true, once: true })
          window.responseHeld = true
        })
      }
      return body
    }
  }, taskId)
}

for (const engine of [chromium, webkit]) for (const input of ['typing', 'fill']) {
  it(`keeps the full comment from ${input} as task history arrives in ${engine.name()}`, { timeout: 120000 }, async () => {
    await withClientWorkspace(engine, {}, async ({ page, operate, task, open }) => {
      const { result: { taskId } } = await operate('task.create', { title: 'Draft home' })
      await open()
      await holdUntilInput(page, taskId)
      await page.locator('.task-card').click()
      const details = page.getByRole('dialog', { name: 'Task details' })
      const field = details.getByLabel('Comment', { exact: true })
      await page.waitForFunction(() => window.responseHeld)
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
  it(`keeps the next draft from ${input} as the previous comment refreshes in ${engine.name()}`, { timeout: 120000 }, async () => {
    await withClientWorkspace(engine, {}, async ({ page, operate, task, open }) => {
      const { result: { taskId } } = await operate('task.create', { title: 'Draft home' })
      await open()
      await page.locator('.task-card').click()
      const details = page.getByRole('dialog', { name: 'Task details' })
      const field = details.getByLabel('Comment', { exact: true })
      const send = details.getByRole('button', { name: 'Add comment', exact: true })
      await details.locator('article.event').first().waitFor()
      await field.fill('First comment')
      await holdUntilInput(page)
      await send.click()
      await page.waitForFunction(() => window.responseHeld && document.querySelector('.comment-composer textarea').value === '')
      const text = 'Keep this draft'
      if (input === 'typing') await field.pressSequentially(text)
      else await field.fill(text)
      await page.waitForFunction(() => !document.querySelector('.new-task-fab').disabled)
      assert.equal(await field.inputValue(), text)
      assert.ok(await send.isEnabled())
      await field.blur()
      await page.reload()
      await field.waitFor()
      assert.equal(await field.inputValue(), text, 'the next comment was also kept as a draft')
      assert.deepEqual((await task(taskId)).comments.map(comment => comment.content), ['First comment'])
    })
  })
}

for (const engine of [chromium, webkit]) it(`keeps whitespace-only New task fields in ${engine.name()}`, { timeout: 60000 }, async () => {
  await withClientWorkspace(engine, {}, async ({ page, open }) => {
    await open()
    const create = page.getByRole('button', { name: 'New task', exact: true })
    const panel = page.getByRole('dialog', { name: 'New task' })
    const description = panel.getByLabel('Description', { exact: true })
    const text = '  \n   '
    await create.click()
    await description.fill(text)
    await panel.getByRole('button', { name: 'Close', exact: true }).click()
    await create.click()
    assert.equal(await description.inputValue(), text)
    assert.equal(await panel.getByText(RESTORED, { exact: true }).count(), 0)
    await panel.getByRole('button', { name: 'Close', exact: true }).click()
    await page.reload()
    await create.click()
    assert.equal(await description.inputValue(), text)
  })
})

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

for (const engine of [chromium, webkit]) it(`isolates typing drafts from board and markdown re-renders while flushing on unmount and reload in ${engine.name()}`,
  { timeout: 120000 }, async () => {
    await withClientWorkspace(engine, { actors: [BUILDER] }, async ({ page, operate, open }) => {
      const { result: { taskId } } = await operate('task.create', {
        title: 'Rich markdown task',
        description: 'Overview with code:\n\n```js\nconsole.log("hello")\n```\n',
      })
      await operate('comment.add', {
        taskId,
        text: 'Check table for @builder:\n\n| Col A | Col B |\n| --- | --- |\n| 1 | 2 |\n',
      })
      await page.addInitScript(() => {
        window.__roConstructs = 0
        const OrigRO = window.ResizeObserver
        window.ResizeObserver = class extends OrigRO {
          constructor(cb) {
            window.__roConstructs++
            super(cb)
          }
        }
      })
      await open()
      const card = page.locator(`.task-card[data-task-id="${taskId}"]`)
      await card.click()
      const panel = page.getByRole('dialog', { name: 'Task details' })
      await panel.locator('article.comment table').waitFor()
      await panel.getByText('Reading pickups…').waitFor({ state: 'detached' })
      await panel.getByText('Reading history…').waitFor({ state: 'detached' })
      // Wait for initial presence report/focus state to settle before observing mutations.
      await page.waitForTimeout(1200)

      // Typing in Comment must not reconstruct ResizeObservers or mutate rendered comments/board.
      await page.evaluate(() => {
        window.__roConstructs = 0
        window.__mutations = 0
        window.__observer = new MutationObserver(records => { window.__mutations += records.length })
        window.__observer.observe(document.querySelector('.board'), { childList: true, subtree: true, attributes: true, characterData: true })
        window.__observer.observe(document.querySelector('.task-discussion'), { childList: true, subtree: true, attributes: true, characterData: true })
        window.__commentPre = document.querySelector('.task-panel-body pre')
      })
      const commentField = panel.getByLabel('Comment', { exact: true })
      await commentField.click()
      await page.keyboard.type('Fast isolated comment draft')
      const commentStats = await page.evaluate(() => ({
        ro: window.__roConstructs,
        mutations: window.__mutations,
        samePre: document.querySelector('.task-panel-body pre') === window.__commentPre,
      }))
      assert.equal(commentStats.ro, 0, 'typing a comment constructs no ResizeObservers')
      assert.equal(commentStats.mutations, 0, 'typing a comment does not mutate the board or rendered discussion')
      assert.equal(commentStats.samePre, true, 'rendered markdown code block stays mounted across keystrokes')

      // Typing in Verdict reason must also stay isolated from board/discussion.
      await showTaskActions(panel)
      await panel.getByRole('button', { name: 'Add reason' }).click()
      const reason = panel.getByRole('textbox', { name: 'Verdict reason', exact: true })
      await page.evaluate(() => { window.__roConstructs = 0; window.__mutations = 0 })
      await page.keyboard.type('Isolated verdict reason')
      const verdictStats = await page.evaluate(() => ({ ro: window.__roConstructs, mutations: window.__mutations }))
      assert.equal(verdictStats.ro, 0, 'typing a verdict reason constructs no ResizeObservers')
      assert.equal(verdictStats.mutations, 0, 'typing a verdict reason does not mutate the board or discussion')

      // Immediate reload (within debounce window) must flush both comment and verdict drafts via pagehide/beforeunload.
      await page.reload()
      await page.getByRole('button', { name: /^Project status, / }).waitFor({ timeout: 30000 })
      await panel.getByLabel('Comment', { exact: true }).waitFor()
      assert.equal(await panel.getByLabel('Comment', { exact: true }).inputValue(), 'Fast isolated comment draft')
      await showTaskActions(panel)
      assert.equal(await panel.getByRole('textbox', { name: 'Verdict reason', exact: true }).inputValue(), 'Isolated verdict reason')

      // New task typing isolates from board and flushes immediately on panel unmount.
      await panel.getByRole('button', { name: 'Close', exact: true }).click()
      await page.getByRole('button', { name: 'New task', exact: true }).click()
      const newTask = page.getByRole('dialog', { name: 'New task' })
      const title = newTask.getByLabel('Title', { exact: true })
      await title.waitFor()
      await page.evaluate(() => {
        window.__roConstructs = 0
        window.__mutations = 0
        window.__observer = new MutationObserver(records => { window.__mutations += records.length })
        window.__observer.observe(document.querySelector('.board'), { childList: true, subtree: true, attributes: true, characterData: true })
      })
      await title.click()
      await page.keyboard.type('Isolated new task')
      const newTaskStats = await page.evaluate(() => ({ ro: window.__roConstructs, mutations: window.__mutations }))
      assert.equal(newTaskStats.ro, 0, 'typing in New task constructs no ResizeObservers')
      assert.equal(newTaskStats.mutations, 0, 'typing in New task does not mutate the board')
      await newTask.getByRole('button', { name: 'Close', exact: true }).click()
      await page.getByRole('button', { name: 'New task', exact: true }).click()
      await title.waitFor()
      assert.equal(await title.inputValue(), 'Isolated new task', 'closing New task immediately flushes its draft')
    })
  })

for (const engine of [chromium, webkit]) it(`bails out of identical idle polls and keeps board cards mounted across view switches in ${engine.name()}`,
  { timeout: 120000 }, async () => {
    await withClientWorkspace(engine, {}, async ({ page, operate, open }) => {
      const { result: { taskId } } = await operate('task.create', {
        title: 'Idle bailout task',
        description: '```js\nconst stable = true\n```',
      })
      await page.addInitScript(() => {
        window.__roConstructs = 0
        const OrigRO = window.ResizeObserver
        window.ResizeObserver = class extends OrigRO {
          constructor(cb) {
            window.__roConstructs++
            super(cb)
          }
        }
      })
      let presencePolls = 0
      let sharePolls = 0
      page.on('response', response => {
        const url = response.url()
        if (url.endsWith('/presence')) presencePolls++
        else if (url.endsWith('/share')) sharePolls++
      })
      await open()
      const card = page.locator(`.task-card[data-task-id="${taskId}"]`)
      await card.click()
      const panel = page.getByRole('dialog', { name: 'Task details' })
      await panel.locator('pre').waitFor()
      await panel.getByText('Reading pickups…').waitFor({ state: 'detached' })
      await panel.getByText('Reading history…').waitFor({ state: 'detached' })
      // Wait for initial presence focus report and first poll cycle to settle.
      await eventually(() => presencePolls >= 1 && sharePolls >= 1, 'initial polls did not settle', 12000)
      await page.waitForTimeout(1200)
      const presenceBefore = presencePolls
      const shareBefore = sharePolls
      await page.evaluate(id => {
        window.__roConstructs = 0
        window.__idleMutations = 0
        window.__cardEl = document.querySelector(`.task-card[data-task-id="${id}"]`)
        window.__preEl = document.querySelector('.task-panel-body pre')
        window.__idleObserver = new MutationObserver(records => { window.__idleMutations += records.length })
        window.__idleObserver.observe(document.querySelector('.board'), { childList: true, subtree: true, attributes: true, characterData: true })
        window.__idleObserver.observe(document.querySelector('.task-panel-body'), { childList: true, subtree: true, attributes: true, characterData: true })
      }, taskId)

      // Wait for at least one full 5s poll cycle of /presence and /share.
      await eventually(() => presencePolls > presenceBefore && sharePolls > shareBefore, 'idle polls did not fire', 12000)
      await page.waitForTimeout(300)
      const idleStats = await page.evaluate(id => ({
        ro: window.__roConstructs,
        mutations: window.__idleMutations,
        sameCard: document.querySelector(`.task-card[data-task-id="${id}"]`) === window.__cardEl,
        samePre: document.querySelector('.task-panel-body pre') === window.__preEl,
      }), taskId)
      assert.equal(idleStats.ro, 0, 'identical idle polls construct no ResizeObservers')
      assert.equal(idleStats.mutations, 0, 'identical idle polls cause zero DOM mutations in board or task panel')
      assert.equal(idleStats.sameCard, true)
      assert.equal(idleStats.samePre, true)

      // Switching Tasks -> Activity -> Tasks preserves the mounted board card DOM node and resets main scrollTop.
      await panel.getByRole('button', { name: 'Close', exact: true }).click()
      await page.getByRole('tab', { name: 'Activity', exact: true }).click()
      await page.getByRole('tabpanel', { name: 'Activity' }).getByRole('heading', { name: 'Activity' }).waitFor()
      assert.equal(await page.locator('main').evaluate(main => main.scrollTop), 0)
      await page.getByRole('tab', { name: 'Tasks', exact: true }).click()
      await card.waitFor()
      assert.equal(await page.evaluate(id => document.querySelector(`.task-card[data-task-id="${id}"]`) === window.__cardEl, taskId), true,
        'switching Activity -> Tasks keeps the existing board card mounted')
    })
  })

for (const engine of [chromium, webkit]) for (const retype of [false, true]) it(`keeps a ${retype ? 'retyped' : 'newer'} comment across a late receipt from a previous project visit in ${engine.name()}`,
  { timeout: 60000 }, async () => {
    await withClientWorkspace(engine, {}, async ({ page, open, operate, call, project }) => {
      await operate('task.create', { title: 'Draft home' })
      await call('/projects', { name: 'Other board', operationId: 'other-board' })
      await page.addInitScript(([key, id]) => localStorage.setItem(key, id), [LAST_PROJECT, project.id])
      await open()
      const draft = retype ? 'Submitted' : 'New unsent draft'
      let held = false
      const release = Promise.withResolvers()
      await page.route('**/automerge/operations', async route => {
        const response = await route.fetch()
        held = true
        await release.promise
        await route.fulfill({ response })
      }, { times: 1 })
      const field = page.getByLabel('Comment', { exact: true })
      await page.locator('.task-card').click()
      await field.fill('Submitted')
      let reply
      try {
        await page.getByRole('button', { name: 'Add comment' }).click()
        await eventually(() => held, 'comment did not reach the service')
        await switchTo(page, 'Other board')
        await switchTo(page, 'Test board')
        if (retype) {
          await page.getByRole('button', { name: 'Discard draft', exact: true }).click()
          assert.equal(await field.inputValue(), '')
        }
        await field.fill(draft)
        await field.blur()
        reply = page.waitForResponse('**/automerge/operations')
      } finally { release.resolve() }
      await (await reply).finished()
      await eventually(() => page.getByRole('button', { name: 'New task', exact: true }).isEnabled())
      assert.equal(await field.inputValue(), draft)
      assert.equal(await page.getByRole('button', { name: 'Retry saved request' }).count(), 0)
      await page.reload()
      assert.equal(await field.inputValue(), draft)
    })
  })

for (const engine of [chromium, webkit]) for (const first of ['original', 'retry']) {
  it(`refreshes a retried comment when the ${first} reply arrives first in ${engine.name()}`, { timeout: 60000 }, async () => {
    await withClientWorkspace(engine, {}, async ({ page, open, operate, call, project, task }) => {
      const { result: { taskId } } = await operate('task.create', { title: 'Delayed live updates' })
      await call('/projects', { name: 'Other board', operationId: 'other-board' })
      await page.addInitScript(([key, id]) => localStorage.setItem(key, id), [LAST_PROJECT, project.id])
      // Keep the socket connected but withhold updates. Only a document read can reveal the comment.
      await page.routeWebSocket(/\/projects\/[^/]+\/ws\?/, socket => {
        socket.connectToServer().onMessage(() => {})
      })
      await open()
      const button = name => page.getByRole('button', { name, exact: true })
      await button('Not now').click()
      await page.locator('.task-card').click()
      const field = page.getByLabel('Comment', { exact: true })
      await field.fill('Confirmed once')
      const send = Promise.withResolvers()
      const replies = { original: Promise.withResolvers(), retry: Promise.withResolvers() }
      const attempts = []
      const ready = []
      await page.route('**/automerge/operations', async route => {
        const name = attempts.length ? 'retry' : 'original'
        attempts.push(route.request().postDataJSON())
        await send.promise
        const response = await route.fetch()
        ready.push(response.status())
        await replies[name].promise
        await route.fulfill({ response })
      })
      try {
        await button('Add comment').click()
        await eventually(() => attempts.length === 1, 'original request missing')
        await switchTo(page, 'Other board')
        await switchTo(page, 'Test board')
        const retry = button('Retry saved request')
        await retry.waitFor()
        send.resolve()
        await eventually(() => ready.length === 1, 'original did not reach the service')
        await retry.click()
        await eventually(() => ready.length === 2, 'retry did not reach the service')
        assert.deepEqual(ready, [200, 200])
        assert.deepEqual(attempts[0], attempts[1])
        const comments = page.locator('article.comment').filter({ hasText: 'Confirmed once' })
        assert.equal(await comments.count(), 0)
        for (const name of [first, first === 'retry' ? 'original' : 'retry']) {
          const response = page.waitForResponse('**/automerge/operations')
          replies[name].resolve()
          await (await response).finished()
          if (name === first && name === 'retry') await retry.waitFor({ state: 'detached' })
          if (name === first && name === 'original') {
            await eventually(() => page.evaluate(() => Object.keys(sessionStorage)
              .some(key => key.endsWith(':pending') && JSON.parse(sessionStorage[key]).confirmed)), 'missing original receipt')
          }
        }
        await eventually(() => button('New task').isEnabled(), 'saved request still blocking new work')
        assert.equal(await comments.count(), 1, 'the saved comment must be visible when writes resume')
        assert.equal(await field.inputValue(), '')
        assert.equal(await retry.count(), 0)
        assert.equal((await task(taskId)).comments.length, 1)
      } finally {
        send.resolve()
        for (const reply of Object.values(replies)) reply.resolve()
      }
    })
  })
}

for (const engine of [chromium, webkit]) for (const reopened of [false, true]) {
  it(`handles late rejections ${reopened ? 'after returning' : 'while away'} in ${engine.name()}`, { timeout: 60000 }, async () => {
    await withClientWorkspace(engine, {}, async ({ page, open, operate, call, project, actorId }) => {
      const { result: { taskId } } = await operate('task.create', { title: 'Review' })
      const { result: { commentId } } = await operate('todo.add', { taskId, to: actorId, text: 'Check schedule' })
      await call('/projects', { name: 'Other board', operationId: 'other-board' })
      await page.addInitScript(([key, id]) => localStorage.setItem(key, id), [LAST_PROJECT, project.id])
      await open()
      const button = name => page.getByRole('button', { name, exact: true })
      await button('Not now').click()
      const reject = async (control, permanent) => {
        let held
        const release = Promise.withResolvers()
        await page.route('**/automerge/operations', async route => {
          held = true
          await release.promise
          if (permanent) return route.fulfill({ status: 409, json: {
            code: 'OPERATION_INTEGRITY_CONFLICT', error: 'This retry key has multiple acknowledged requests.',
          } })
          await route.continue()
        }, { times: 1 })
        let response
        try {
          // Playwright press can send Enter to the textarea if the button is still disabled.
          await eventually(() => control.isEnabled(), 'request button did not become enabled')
          await control.press('Enter')
          await eventually(() => held, 'the request was never sent')
          await switchTo(page, 'Other board')
          if (!permanent) await operate('todo.complete', { commentId })
          if (reopened) await switchTo(page, 'Test board')
          response = page.waitForResponse('**/automerge/operations')
        } finally { release.resolve() }
        assert.equal((await (await response).json()).code, permanent ? 'OPERATION_INTEGRITY_CONFLICT' : 'ALREADY_COMPLETED')
        if (!reopened) await switchTo(page, 'Test board')
        await eventually(async () => await button('Retry saved request').count() === 0,
          'a definitive reply must not offer Retry', 3000)
      }
      await button('My to-dos').click()
      await reject(page.getByRole('button', { name: /^Mark to-do/ }), false)
      assert.ok(await button('New task').isEnabled())
      await page.reload()
      await page.locator('.task-card').click()
      const field = page.getByLabel('Comment', { exact: true })
      await field.fill('Keep this draft')
      await reject(button('Add comment'), true)
      await button('Discard saved request').waitFor()
      await page.reload()
      await button('Discard saved request').click()
      assert.equal(await field.inputValue(), 'Keep this draft')
      assert.ok(await button('New task').isEnabled())
    })
  })
}

for (const engine of [chromium, webkit]) it(`settles a stale edit when switching during refresh in ${engine.name()}`,
  { timeout: 60000 }, async () => {
    await withClientWorkspace(engine, {}, async ({ page, open, operate, call, project, task }) => {
      const { result: { taskId } } = await operate('task.create', { title: 'Original' })
      await call('/projects', { name: 'Other board', operationId: 'other-board' })
      await page.addInitScript(([key, id]) => localStorage.setItem(key, id), [LAST_PROJECT, project.id])
      await open()
      const button = name => page.getByRole('button', { name, exact: true })
      await button('Not now').click()
      await page.locator('.task-card').click()
      await showTaskActions(page.getByRole('dialog', { name: 'Task details' }))
      await button('Edit task').click()
      const title = page.locator('.editor').getByLabel('Title', { exact: true })
      await title.fill('My proposal')
      const release = Promise.withResolvers()
      await page.route('**/automerge/operations', async route => {
        await operate('task.update', { taskId, updates: { title: 'Concurrent edit' },
          expectedRevisions: { title: (await task(taskId)).revisions.title } })
        await route.continue()
      }, { times: 1 })
      await page.route('**/automerge/doc', async route => {
        await release.promise
        await route.continue()
      }, { times: 1 })
      const reply = page.waitForResponse('**/automerge/operations')
      const refresh = page.waitForRequest('**/automerge/doc')
      try {
        await button('Save changes').press('Enter')
        assert.equal((await (await reply).json()).code, 'STALE_UPDATE')
        await refresh
        await switchTo(page, 'Other board')
      } finally { release.resolve() }
      await eventually(() => page.evaluate(() => !Object.keys(sessionStorage).some(key => key.endsWith(':pending'))),
        'the rejected edit must stop blocking the original project', 4000)
      await switchTo(page, 'Test board')
      assert.equal(await title.inputValue(), 'My proposal')
      assert.ok(await button('New task').isEnabled())
      assert.equal((await task(taskId)).task.title, 'Concurrent edit')
    })
  })

for (const engine of [chromium, webkit]) it(`resolves saved comments and completed to-dos confirmed in another project in ${engine.name()}`,
  { timeout: 60000 }, async () => {
    await withClientWorkspace(engine, {}, async ({ page, open, operate, call, project, actorId, task }) => {
      const { result: { taskId } } = await operate('task.create', { title: 'Draft home' })
      await operate('todo.add', { taskId, to: actorId, text: 'Check schedule' })
      await call('/projects', { name: 'Other board', operationId: 'other-board' })
      await page.addInitScript(([key, id]) => localStorage.setItem(key, id), [LAST_PROJECT, project.id])
      await open()
      const button = name => page.getByRole('button', { name, exact: true })
      await button('Not now').click()
      let posts = 0
      page.on('request', request => { if (request.url().endsWith('/automerge/operations')) posts++ })
      const confirmAway = async (control, cleanup) => {
        let held
        const release = Promise.withResolvers()
        await page.route('**/automerge/operations', async route => {
          const response = await route.fetch()
          held = response.status()
          await release.promise
          await route.fulfill({ response })
        }, { times: 1 })
        let reply
        try {
          await eventually(() => control.isEnabled(), 'request button did not become enabled')
          await control.press('Enter')
          assert.equal(await eventually(() => held, 'the request never reached the service'), 200)
          await switchTo(page, 'Other board')
          reply = page.waitForResponse('**/automerge/operations')
        } finally { release.resolve() }
        await (await reply).finished()
        if (cleanup) await page.evaluate(() => {
          const remove = Storage.prototype.removeItem
          Storage.prototype.removeItem = function (key) {
            if (this === sessionStorage && key.endsWith(':pending')) {
              Storage.prototype.removeItem = remove
              throw new Error('storage blocked')
            }
            return remove.call(this, key)
          }
        })
        await switchTo(page, 'Test board')
        if (cleanup) {
          await page.getByText(/Browser storage is unavailable/).first().waitFor()
          await eventually(async () => await field.inputValue() === '')
          // Identical text, independently typed after the confirmed draft was cleared.
          await field.fill('Cleanup only')
          await field.blur()
          if (cleanup === 'retry') await button('Retry saved request').click()
          else await page.reload()
          await field.waitFor()
          await button('Retry saved request').waitFor({ state: 'detached' })
          assert.equal(await field.inputValue(), 'Cleanup only')
        }
        assert.equal(await button('Retry saved request').count(), 0)
        assert.ok(await button('New task').isEnabled())
      }
      await button('My to-dos').click()
      await confirmAway(page.getByRole('button', { name: /^Mark to-do/ }))
      assert.ok((await task(taskId)).comments[0].todo.completion)
      await page.locator('.task-card').click()
      const field = page.getByLabel('Comment', { exact: true })
      await field.fill('Submitted')
      await confirmAway(button('Add comment'))
      assert.equal(await field.inputValue(), '')
      assert.equal((await task(taskId)).comments.filter(c => c.content === 'Submitted').length, 1)
      assert.equal(posts, 2)
      await field.fill('Cleanup only')
      for (const cleanup of ['reload', 'retry']) {
        const before = posts
        await confirmAway(button('Add comment'), cleanup)
        assert.equal(posts, before + 1, 'retrying local cleanup must not resend a confirmed operation')
        assert.equal((await task(taskId)).comments.filter(c => c.content === 'Cleanup only').length, posts - 2)
      }
    })
  })

for (const engine of [chromium, webkit]) it(`writes remaining comment drafts once when confirming a comment in ${engine.name()}`,
  { timeout: 60000 }, async () => {
    await withClientWorkspace(engine, {}, async ({ page, open, operate }) => {
      for (const title of ['First', 'Second']) await operate('task.create', { title })
      await open()
      const field = page.getByLabel('Comment', { exact: true })
      const click = name => page.getByRole('button', { name, exact: true }).click()
      const draft = 'draft'.repeat(2000)
      await click('First')
      await field.fill(draft)
      await click('Close')
      await click('Second')
      await field.fill('Test comment')
      await field.blur()
      await page.evaluate(() => {
        window.commentWrites = 0
        const setItem = Storage.prototype.setItem
        Storage.prototype.setItem = function (key, value) {
          if (this === sessionStorage && key.endsWith(':draft:comments')) window.commentWrites++
          return setItem.call(this, key, value)
        }
      })
      await click('Add comment')
      await eventually(async () => await field.inputValue() === '')
      await page.locator('article.comment').filter({ hasText: 'Test comment' }).waitFor()
      assert.equal(await page.evaluate(() => window.commentWrites), 1)
      await page.reload()
      await click('Close')
      await click('First')
      assert.equal(await field.inputValue(), draft)
    })
  })
