import { it } from 'node:test'
import assert from 'node:assert/strict'
import { chromium, webkit } from 'playwright'
import { withClientReplicas, showTaskActions } from '../support/client-workspace.js'

// `person.task` asserts on every non-OK response. A replica that has not yet received a
// newly created task answers NOT_FOUND; treat only that expected miss as "not ready" so
// `eventually` can retry within its existing deadline. Any other failure stays fatal.
function isMissingTask(error) {
  return error?.code === 'ERR_ASSERTION'
    && /"code":"NOT_FOUND"/.test(error.message)
    && /Task not found:/.test(error.message)
}

async function taskIfPresent(person, taskId) {
  try {
    return await person.task(taskId)
  } catch (error) {
    if (isMissingTask(error)) return null
    throw error
  }
}

for (const engine of [chromium, webkit]) {
  it(`shows non-exclusive pickups and corrections in the discussion (${engine.name()})`, { timeout: 90000 }, async () => {
    await withClientReplicas(engine, { humans: ['Alice', 'Bob'] }, async ({ people: [alice, bob], newPage, eventually }) => {
      const { result: { taskId } } = await alice.operate('task.create', { title: 'Investigate a slow sync' })
      await alice.operate('todo.add', { taskId, to: bob.actorId, text: 'Review the timings' })
      const page = await newPage()
      await alice.open(page)
      await page.getByRole('button', { name: /Investigate a slow sync/ }).click()
      const group = page.getByRole('region', { name: 'Pickups for Bob' })
      await group.getByRole('button', { name: 'Pick up for Bob' }).click()
      await group.getByText(/Alice picked up a mention for Bob/).waitFor()
      await group.getByText(/Signed by/).waitFor()
      await group.getByText('Follow up on this pickup').click()
      const note = group.getByLabel('Public note')
      await note.fill('I’ll check startup. Bob will check reconnection.')
      await group.getByRole('button', { name: 'Add note' }).click()
      // Wait for the note's own row, not the input that still holds its text. The row pushes Step back down when
      // it appears, so an earlier click can be lost.
      await group.locator('.pickup-entry').filter({ hasText: 'Alice added a note' }).filter({ hasText: 'Bob will check reconnection' }).waitFor()
      await group.getByRole('button', { name: 'Step back' }).click()
      await group.getByText(/Alice stepped back/).waitFor()
      assert.equal(await group.getByText(/Reported session/).count(), 3)
      assert.equal(await group.getByRole('button', { name: 'Pick up for Bob' }).isEnabled(), true)
      await eventually(async () => (await taskIfPresent(bob, taskId))?.history.filter(item => item.type === 'mention.pickup').length === 3)
      assert.equal((await bob.task(taskId)).comments[0].todo.completion, null)
      if (process.env.PARDNER_TODO_SCREENSHOTS) {
        await page.setViewportSize({ width: 1440, height: 1400 })
        await note.focus()
        await group.evaluate(element => element.scrollIntoView({ block: 'center' }))
        await group.screenshot({ path: `${process.env.PARDNER_TODO_SCREENSHOTS}/pickup-${engine.name()}.png` })
      }
    })
  })
}

for (const agent of [true, false]) {
  it(`keeps both offline pickups by ${agent ? 'Scout' : 'one human'} after two devices restart and reconnect`, { timeout: 90000 }, async () => {
    await withClientReplicas(chromium, { humans: ['Alice', { name: 'Alice', device: true }, { name: 'Alice', device: true }],
      setupAgent: { name: 'Scout' } }, async ({ people: [host, one, two], project, eventually, partition, restartReplicas, settled }) => {
      const devices = [one, two]
      const grant = person => person.call(`/projects/${project.id}/agent-grant`, {})
      const actorId = agent ? (await grant(one)).actorId : one.actorId
      assert.equal(agent ? (await grant(two)).actorId : two.actorId, actorId)
      if (agent) assert.equal((await one.doc()).actors[actorId].displayName, 'Scout')
      const { result: { taskId } } = await host.operate('task.create', { title: 'Review on two devices' })
      const ask = async text => (await host.operate('todo.add', { taskId, to: actorId, text })).result.mentionIds[0]
      const online = await ask('Observe the first pickup')
      const offline = await ask('Compare two approaches')
      await eventually(async () => await settled() && (await taskIfPresent(one, taskId))?.mentions.length === 2 && (await taskIfPresent(two, taskId))?.mentions.length === 2)
      const sessions = new Map(devices.map(person => [person, 'session-' + crypto.randomUUID().replaceAll('-', '')]))
      const declare = async (person, mentionId, extra = {}) => {
        const sessionRef = sessions.get(person)
        const payload = { sessionRef, mentionId, action: 'start', ...extra }
        if (!agent) return person.operate('mention.pickup', payload)
        const { token } = await grant(person)
        const request = { operationId: crypto.randomUUID(), type: 'mention.pickup', payload }
        if (mentionId === online) {
          const refused = await person.call(person.api + '/operations', { ...request, actorId: person.actorId }, { token, expected: 403 })
          assert.equal(refused.code, 'ACTOR_MISMATCH')
        }
        return person.call(person.api + '/operations', request, { token })
      }
      const rows = async (person, id) => (await person.doc()).activity.filter(entry => entry.shows?.type === 'mention.pickup' && entry.shows.payload.mentionId === id)
      await declare(one, online)
      await eventually(async () => (await rows(two, online)).length === 1 && await settled())
      let starts
      await partition(async () => {
        starts = await Promise.all(devices.map(person => declare(person, offline)))
        assert.ok(starts.every(item => item.savedLocally && item.syncPending))
        assert.notEqual(starts[0].operationId, starts[1].operationId)
        await restartReplicas()
        for (const [index, person] of devices.entries()) {
          const local = (await person.task(taskId)).history.filter(item => item.payload.mentionId === offline)
          assert.deepEqual(local.map(item => item.operationId), [starts[index].operationId])
        }
      }, async () => (await rows(one, offline)).length === 2 && (await rows(two, offline)).length === 2)
      const pickupId = starts[0].result.pickupId
      await declare(two, offline, { action: 'note', pickupId, note: 'Split the investigation' })
      await eventually(async () => (await rows(one, offline)).length === 3 && (await rows(two, offline)).length === 3 && await settled())
      for (const person of devices) {
        const entries = await rows(person, offline)
        assert.ok(entries.every(entry => entry.actorId === actorId && !entry.review && entry.changes[0].state === 'signed'))
        assert.deepEqual(new Set(entries.map(entry => entry.changes[0].machineId)), new Set(devices.map(device => device.client.registry.machineKey.machineId)))
        assert.equal(new Set(entries.map(entry => entry.shows.payload.sessionRef)).size, 2)
        assert.ok(entries.some(entry => entry.shows.payload.note === 'Split the investigation' && entry.shows.payload.pickupId === pickupId))
        assert.ok((await person.task(taskId)).comments.every(item => !item.todo.completion))
      }
      assert.deepEqual((await rows(one, offline)).map(item => item.key).sort(), (await rows(two, offline)).map(item => item.key).sort())
    })
  })
}

it('retries a replica task context that is missing until sync delivers it', { timeout: 90000 }, async () => {
  // Hold the hub down after create so the first context read on the other replica is NOT_FOUND;
  // convergence still requires the task to appear within eventually's existing deadline.
  await withClientReplicas(chromium, { humans: ['Carol', 'Alice', { name: 'Alice', device: true }] },
    async ({ people: [, alice, otherDevice], partition, settled }) => {
      let taskId
      let firstRead
      await partition(async () => {
        ;({ result: { taskId } } = await alice.operate('task.create', { title: 'Pending sync' }))
        firstRead = await taskIfPresent(otherDevice, taskId)
        assert.equal(firstRead, null, 'the other replica answers NOT_FOUND before the task syncs')
      }, async () => {
        const task = await taskIfPresent(otherDevice, taskId)
        return task?.task?.title === 'Pending sync' && await settled()
      })
      assert.equal(firstRead, null)
      assert.equal((await otherDevice.task(taskId)).task.title, 'Pending sync')
    })
})

it('resolves a real two-replica task outcome conflict through the browser', { timeout: 90000 }, async () => {
  // Carol's client hosts the project; Alice and Bob each write from their own replica client.
  await withClientReplicas(chromium, { humans: ['Carol', 'Alice', 'Bob'] }, async ({ people: [, alice, bob], newPage, partition, settled, eventually }) => {
    const { result: { taskId } } = await alice.operate('task.create', { title: 'Resolve together' })
    await eventually(async () => (await bob.doc()).tasks[taskId] && await settled())
    const base = await alice.task(taskId)
    const writes = []
    await partition(async () => {
      for (const [person, outcome] of [[alice, 'dead-end'], [bob, 'abandoned']]) {
        const receipt = await person.operate('task.update', { taskId, updates: { outcome }, reason: `Evidence for ${outcome}`, expectedRevisions: { outcome: base.revisions.outcome } })
        assert.equal(receipt.savedLocally, true)
        writes.push(receipt.operationId)
      }
    }, async () => (await alice.task(taskId)).conflicts.outcome?.length === 2 && (await bob.task(taskId)).conflicts.outcome?.length === 2)

    const conflicted = await bob.task(taskId)
    const operationIds = conflicted.conflicts.outcome.map(choice => choice.operationId)
    assert.equal(operationIds.length, 2)

    const page = await newPage()
    await alice.open(page)
    await page.getByRole('button', { name: /Resolve together/ }).click()
    const panel = page.getByRole('dialog', { name: 'Task details' })
    await panel.getByRole('heading', { name: 'Resolve outcome' }).waitFor()
    const section = panel.locator('section.conflict')
    assert.ok(await section.getByText('Alice', { exact: false }).count() >= 1, 'Alice is named')
    assert.ok(await section.getByText('Bob', { exact: false }).count() >= 1, 'Bob is named')
    assert.equal(await section.getByRole('button', { name: 'Keep this outcome' }).count(), 2)

    for (const outcome of ['dead-end', 'abandoned']) {
      assert.equal(await section.getByText(`Evidence for ${outcome}`, { exact: true }).count(), 1)
    }
    await section.locator('div', { has: page.getByText('Abandoned', { exact: true }) })
      .getByRole('button', { name: 'Keep this outcome' }).click()

    await eventually(async () => {
      for (const person of [alice, bob]) {
        const current = await person.task(taskId)
        if (current.task.outcome !== 'abandoned' || current.conflicts.outcome) return false
      }
      return settled()
    })
    await panel.getByRole('heading', { name: 'Resolve outcome' }).waitFor({ state: 'detached' })
    for (const person of [alice, bob]) {
      const current = await person.task(taskId)
      assert.equal(current.task.outcome, 'abandoned')
      assert.equal(current.task.outcomeReason, 'Evidence for abandoned')
      assert.equal(current.conflicts.outcome, undefined)
      for (const operationId of operationIds) {
        assert.equal(current.history.filter(event => event.operationId === operationId).length, 1)
      }
    }
  })
})

for (const engine of [chromium, webkit]) {
  it(`limits comment conflict controls to the author in ${engine.name()}`, { timeout: 90000 }, async () => {
    await withClientReplicas(engine, { humans: ['Alice', { name: 'Alice', device: true }, { name: 'Alice', device: true }, 'Carol'] },
      async ({ people: [, alice, otherDevice, carol], newPage, partition, settled, eventually }) => {
        const { result: { taskId } } = await alice.operate('task.create', { title: 'Comment permissions' })
        const added = await alice.operate('comment.add', { taskId, text: 'Original' })
        const commentId = added.result.commentId
        await eventually(async () => {
          const task = await taskIfPresent(otherDevice, taskId)
          return task?.comments.length === 1 && await settled()
        })
        await partition(async () => {
          for (const [person, text] of [[alice, 'First alternative'], [otherDevice, 'Second alternative']]) {
            await person.operate('comment.edit', { commentId, text, expectedRevisions: [added.operationId] })
          }
        }, async () => (await alice.task(taskId)).comments[0].conflicts.length === 2)
        const viewer = await newPage()
        await carol.open(viewer)
        await viewer.getByRole('button', { name: /Comment permissions/ }).click()
        const comment = viewer.locator('article.comment')
        const group = comment.getByRole('group', { name: 'Competing comment edits' })
        const keep = group.getByRole('button', { name: 'Keep this comment', exact: true })
        await keep.first().waitFor()
        assert.equal(await group.count(), 1)
        assert.equal(await comment.getByText('First alternative', { exact: true }).count(), 1)
        assert.equal(await comment.getByText('Second alternative', { exact: true }).count(), 1)
        assert.equal(await keep.count(), 2)
        const reason = 'Only the comment author can resolve these edits.'
        await comment.getByText(reason, { exact: true }).waitFor()
        for (const button of await keep.all()) {
          assert.equal(await button.isDisabled(), true)
        }
        assert.equal(await comment.getByRole('button', { name: /delete|edit/i }).count(), 0)
        if (process.env.PARDNER_COMMENT_SCREENSHOTS) {
          await comment.screenshot({ path: `output/verification/issue-160/non-author-${engine.name()}.png` })
        }
        const author = await newPage()
        await alice.open(author)
        await author.getByRole('button', { name: /Comment permissions/ }).click()
        const authorGroup = author.getByRole('group', { name: 'Competing comment edits' })
        const authorKeep = authorGroup.getByRole('button', { name: 'Keep this comment', exact: true })
        await authorKeep.first().waitFor()
        assert.equal(await author.getByText(reason, { exact: true }).count(), 0)
        assert.equal(await authorKeep.first().isEnabled(), true)
        await authorKeep.first().click()
        await eventually(async () => (await carol.task(taskId)).comments[0].conflicts.length === 0)
        await group.waitFor({ state: 'detached' })
      })
  })
}

it('marks both competing edits of a comment read and counts the comment once', { timeout: 90000 }, async () => {
  await withClientReplicas(chromium, { humans: ['Alice', { name: 'Alice', device: true }, { name: 'Alice', device: true }, 'Carol'] },
    async ({ people: [, alice, otherDevice, carol], newPage, partition, settled, eventually }) => {
      const { result: { taskId } } = await alice.operate('task.create', { title: 'Weigh both edits' })
      const added = await alice.operate('comment.add', { taskId, text: 'Original' })
      const commentId = added.result.commentId
      await eventually(async () => {
        for (const person of [otherDevice, carol]) if ((await taskIfPresent(person, taskId))?.comments.length !== 1) return false
        return settled()
      })
      await partition(async () => {
        for (const [person, text] of [[alice, 'First alternative'], [otherDevice, 'Second alternative']]) {
          await person.operate('comment.edit', { commentId, text, expectedRevisions: [added.operationId] })
        }
      }, async () => (await carol.task(taskId)).comments[0].conflicts.length === 2)
      await carol.operate('comment.add', { taskId, text: 'Carol was here' })
      const { revisionIds } = (await carol.task(taskId)).comments.find(comment => comment.id === commentId)
      const page = await newPage()
      const sent = []
      await page.route('**/automerge/operations', async route => {
        const operation = route.request().postDataJSON()
        if (operation.type === 'read.mark') sent.push(operation)
        await route.continue()
      })
      await carol.open(page)
      await page.getByRole('button', { name: /Weigh both edits/ }).click()
      const panel = page.getByRole('dialog', { name: 'Task details' })
      await panel.getByText('Comments 2 · 1 new', { exact: true }).waitFor()
      await panel.getByRole('button', { name: 'Mark all read', exact: true }).click()
      await panel.getByText('Comments 2', { exact: true }).waitFor()
      assert.equal(sent.length, 1)
      assert.deepEqual(sent[0].payload.comments.map(receipt => receipt.revisionId).sort(), [...revisionIds].sort(),
        'both competing revisions get receipts; Carol’s own comment gets none')
      assert.ok(sent[0].payload.comments.every(receipt => receipt.commentId === commentId))

      await page.getByRole('tab', { name: 'Activity', exact: true }).click()
      await page.getByLabel('Show', { exact: true }).selectOption({ label: 'Read receipts' })
      const activity = page.locator('.activity')
      await activity.getByText(/read \d+ comments? on/).first().waitFor()
      const reads = (await activity.locator('article').allInnerTexts()).map(text => /read \d+ comments?|marked .* as read/.exec(text)?.[0]).filter(Boolean)
      assert.deepEqual(reads, ['read 1 comment'], 'two receipts on one comment read as one comment')
    })
})

for (const engine of [chromium, webkit]) {
  it(`keeps both offline completions and the history of a corrected outcome in ${engine.name()}`, { timeout: 90000 }, async () => {
    await withClientReplicas(engine, { humans: ['Carol', 'Alice', 'Bob'] },
      async ({ people, newPage, partition, restartReplicas, settled, eventually }) => {
        const [carol, alice, bob] = people
        const requester = carol.actorId
        const { result: { taskId } } = await carol.operate('task.create', { title: 'Review together', assignee: bob.actorId })
        const { result: { commentId } } = await carol.operate('todo.add', { taskId, to: bob.actorId, text: 'Check the notes' })
        await eventually(async () => (await alice.doc()).comments[commentId] && (await bob.doc()).comments[commentId] && await settled())

        const page = await newPage()
        await alice.open(page)
        await page.getByRole('button', { name: /Review together/ }).click()
        const panel = page.getByRole('dialog', { name: 'Task details' })
        const list = panel.getByRole('region', { name: 'To-dos' })
        const item = list.getByRole('checkbox', { name: 'Check the notes' })
        await item.waitFor()
        const { revisions } = await alice.task(taskId)
        const writes = new Map()
        await partition(async () => {
          await item.click()
          await list.getByText('Done by Alice').waitFor()
          writes.set((await alice.doc()).comments[commentId].todo.completion.operationId, alice.actorId)
          assert.equal((await bob.doc()).comments[commentId].todo.completion, null)
          writes.set((await bob.operate('todo.complete', { commentId })).operationId, bob.actorId)
          for (const [person, outcome] of [[alice, 'completed'], [bob, 'abandoned']]) {
            const receipt = await person.operate('task.update', { taskId, updates: { outcome }, expectedRevisions: { outcome: revisions.outcome } })
            writes.set(receipt.operationId, person.actorId)
          }
        }, async () => (await alice.task(taskId)).conflicts.outcome?.length === 2)
        await list.getByText('Done by Bob').waitFor()
        await list.getByText('Done by Alice').waitFor()
        assert.equal(await item.isDisabled(), true)
        const expectedRevisions = (await alice.task(taskId)).revisions.outcome
        const resolution = await alice.operate('task.resolve', { taskId, field: 'outcome', value: 'abandoned', expectedRevisions })
        writes.set(resolution.operationId, alice.actorId)
        await eventually(async () => (await carol.task(taskId)).revisions.outcome.includes(resolution.operationId))
        const correction = await carol.operate('task.update', { taskId, updates: { outcome: 'completed' },
          expectedRevisions: { outcome: (await carol.task(taskId)).revisions.outcome } })
        writes.set(correction.operationId, carol.actorId)
        await eventually(async () => (await bob.task(taskId)).revisions.outcome.includes(correction.operationId)
          && (await alice.task(taskId)).revisions.outcome.includes(correction.operationId) && await settled())
        const discussion = panel.locator('article.comment').filter({ hasText: 'To-do for Bob' })
        await discussion.getByText('Done by Alice').waitFor()
        await discussion.getByText('Done by Bob').waitFor()
        if (process.env.PARDNER_TODO_SCREENSHOTS) await panel.screenshot({ path: `${process.env.PARDNER_TODO_SCREENSHOTS}/shared-${engine.name()}.png` })
        await page.keyboard.press('Escape')
        await page.getByRole('tab', { name: 'Activity', exact: true }).click()
        const requests = page.locator('.activity article').filter({ hasText: `to-do ${commentId.slice(8, 16)}` })
        await requests.filter({ hasText: 'Carol assigned' }).waitFor()
        const entries = requests.filter({ hasText: 'completed to-do' }).filter({ hasText: 'for Bob' })
        await entries.nth(1).waitFor()
        assert.ok((await entries.allTextContents()).some(text => text.includes('Alice')))
        await page.close()
        await eventually(async () => {
          for (const person of [alice, bob]) {
            const { activity } = await person.doc()
            if (![...writes.keys()].every(id => activity.some(entry => entry.key === id && entry.changes[0].state === 'signed'))) return false
          }
          return true
        })

        // Reopen both replicas while the host is down, so a sync cannot repair missing local history.
        await partition(async () => {
          await restartReplicas()
          for (const person of [alice, bob]) {
            const task = await person.task(taskId)
            assert.equal(task.task.outcome, 'completed')
            assert.equal(task.task.assignee, bob.actorId)
            assert.deepEqual(task.conflicts, {})
            const comment = task.comments.find(item => item.id === commentId)
            assert.equal(comment.actorId, requester)
            assert.equal(comment.todo.assignee, bob.actorId)
            assert.deepEqual(comment.todo.completions.map(done => done.actorId).sort(), [alice.actorId, bob.actorId].sort())
            const { activity } = await person.doc()
            for (const [id, actor] of writes) {
              const entry = activity.find(entry => entry.key === id)
              assert.equal(entry.actorId, actor)
              assert.equal(entry.review, false)
              assert.equal(entry.changes[0].state, 'signed')
              if (entry.shows.type === 'todo.complete') assert.equal(entry.shows.payload.assignee, bob.actorId)
            }
          }
          assert.deepEqual((await bob.call(`${bob.api}/work?kind=todos&assignee=${encodeURIComponent(bob.actorId)}&limit=all`)).todos, [])
        })
      })
  })

  it(`finds and completes a review to-do on an ended task in ${engine.name()}`, { timeout: 90000 }, async () => {
    // Carol hosts the project, so Alice and Bob can both write while the hub is down.
    await withClientReplicas(engine, { humans: ['Carol', 'Alice', 'Bob'], contextOptions: { viewport: { width: 1280, height: 900 } } },
      async ({ people: [, alice, bob], newPage, partition, settled, eventually }) => {
        const description = 'The release evidence is ready for review.'
        const details = Array(8).fill('Review the deployment notes and the latest records for the release.').join('\n\n')
        const { result: { taskId } } = await alice.operate('task.create', {
          title: 'Verify the release evidence', description: `${description}\n\n${details}`, assignee: alice.actorId,
        })
        await alice.operate('task.create', { title: 'Unrelated work' })
        const builder = await newPage()
        await alice.open(builder)
        await builder.getByRole('button', { name: /Verify the release evidence/ }).click()
        const taskPanel = builder.getByRole('dialog', { name: 'Task details' })
        await showTaskActions(taskPanel)
        await taskPanel.getByRole('button', { name: 'Assign to-do', exact: true }).click()
        const assignment = taskPanel.getByRole('region', { name: 'To-dos' })
        await assignment.getByLabel('Recipient', { exact: true }).selectOption(bob.actorId)
        const text = 'Check the recorded evidence before shipping.'
        await taskPanel.getByLabel('To-do', { exact: true }).fill(text)
        const requests = []
        await builder.route('**/automerge/operations', async route => {
          const request = route.request().postDataJSON()
          if (request.type !== 'todo.add') return route.continue()
          requests.push(request)
          if (requests.length !== 1) return route.continue()
          assert.equal((await route.fetch()).status(), 200)
          await route.abort('failed')
        })
        await taskPanel.getByRole('button', { name: 'Assign to-do', exact: true }).last().click()
        const retry = taskPanel.getByRole('button', { name: 'Retry saved request' })
        await retry.click()
        await retry.waitFor({ state: 'hidden' })
        await builder.unroute('**/automerge/operations')
        const builderCheck = taskPanel.getByRole('region', { name: 'To-dos' }).getByRole('checkbox', { name: text })
        await builderCheck.waitFor()
        assert.equal(await builderCheck.isEnabled(), true)
        assert.equal(requests.length, 2)
        assert.deepEqual(requests[0], requests[1])
        // A second request on the same task, replayed: one more entry, not two.
        const second = 'Compare the deployment log with the notes.'
        const secondId = (await alice.operate('todo.add', { taskId, to: bob.actorId, text: second }, undefined, 'second-request')).result.commentId
        assert.equal((await alice.operate('todo.add', { taskId, to: bob.actorId, text: second }, undefined, 'second-request')).replayed, true)
        const { revisions } = await alice.task(taskId)
        await alice.operate('task.update', { taskId, updates: { outcome: 'completed' }, expectedRevisions: { outcome: revisions.outcome } })
        await eventually(async () => (await bob.task(taskId)).task.state === 'ended' && await settled())
        const received = await bob.task(taskId)
        assert.equal(received.comments.filter(comment => comment.content === text).length, 1)
        assert.equal(received.mentions.filter(mention => mention.toActorId === bob.actorId).length, 2)
        assert.equal(received.task.assignee, alice.actorId)

        // My to-dos lists one entry per open request, by the to-do ID that `pardner todos` gives (GET /automerge/work).
        const listedIds = async () => (await bob.call(`${bob.api}/work?kind=todos&assignee=${encodeURIComponent(bob.actorId)}&limit=all`)).todos.map(todo => todo.id)
        const reviewer = await newPage()
        await bob.open(reviewer)
        await reviewer.getByRole('button', { name: 'My to-dos' }).click()
        const inbox = reviewer.getByRole('region', { name: 'My to-dos' })
        // An entry's own Markdown can hold list items, so entries are found by their request ID.
        const entries = inbox.locator('li[data-request-id]')
        await entries.nth(1).waitFor()
        const firstId = received.comments.find(comment => comment.content === text).id
        assert.deepEqual(await entries.evaluateAll(items => items.map(item => item.dataset.requestId)), [firstId, secondId])
        assert.deepEqual(await listedIds(), [firstId, secondId])
        const entry = entries.filter({ hasText: text })
        const entryText = (await entry.innerText()).replace(/\s+/g, ' ')
        for (const part of [`To-do ${firstId.replace(/^comment-/, '').slice(0, 8)}`, 'Verify the release evidence', 'Ended', 'Asked by Alice', 'For Bob', text, 'Anyone who can edit the board can mark this done.']) {
          assert.ok(entryText.includes(part), `${part} in: ${entryText}`)
        }
        assert.equal(await reviewer.getByRole('button', { name: 'Unrelated work', exact: true }).count(), 0)
        if (process.env.PARDNER_TODO_SCREENSHOTS) await reviewer.screenshot({ path: `${process.env.PARDNER_TODO_SCREENSHOTS}/requests-${engine.name()}.png` })
        await entry.getByRole('button', { name: /Verify the release evidence/ }).click()
        const panel = reviewer.getByRole('dialog', { name: 'Task details' })
        // The first to-do's entry in Comments; the second's follows it.
        const item = panel.locator('article.comment').filter({ has: reviewer.getByRole('button', { name: 'To-do for Bob', exact: true }) }).first()
        const checklist = panel.getByRole('region', { name: 'To-dos' })
        const checkbox = checklist.getByRole('checkbox', { name: text })
        const handle = `@${(await bob.doc()).actors[bob.actorId].handle}`
        const assignee = checkbox.locator('xpath=ancestor::li').locator('bdi.task-todo-assignee')
        assert.deepEqual(await assignee.evaluate(node => [
          node.parentElement.textContent, getComputedStyle(node).textDecorationLine,
        ]), [`${text} ${handle}`, 'underline'])
        const doneLabel = checklist.getByText('Done', { exact: true })
        const jump = item.getByRole('button', { name: 'To-do for Bob', exact: true })
        await jump.click()
        assert.equal(await checkbox.evaluate(element => document.activeElement === element.closest('li')), true)
        assert.equal(await item.getByText(text, { exact: true }).count(), 0)
        assert.equal(await checkbox.isChecked(), false)
        assert.equal(await checkbox.isEnabled(), true)
        assert.equal(await doneLabel.count(), 0)
        const prose = await panel.getByText(description, { exact: true }).boundingBox()
        const list = await checklist.boundingBox()
        const discussion = await panel.getByRole('heading', { name: /^Comments/ }).boundingBox()
        assert.ok(prose.y + prose.height <= list.y && list.y + list.height <= discussion.y)
        assert.equal(await item.getByRole('checkbox').count(), 0)
        assert.equal(await item.getByRole('button', { name: 'Mark to-do done' }).count(), 0)
        if (process.env.PARDNER_TODO_SCREENSHOTS) await reviewer.screenshot({ path: `${process.env.PARDNER_TODO_SCREENSHOTS}/todo-${engine.name()}.png` })
        await reviewer.setViewportSize({ width: 320, height: 720 })
        await checkbox.evaluate(input => {
          const pane = input.closest('.side-panel')
          pane.scrollTop += input.getBoundingClientRect().top - 640
        })
        const completionRequests = []
        await reviewer.route('**/automerge/operations', async route => {
          const request = route.request().postDataJSON()
          if (request.type !== 'todo.complete') return route.continue()
          completionRequests.push(request)
          if (completionRequests.length === 1) return route.abort('failed')
          await route.continue()
        })
        if (engine === chromium) await checklist.getByText(text, { exact: true }).click()
        else await checkbox.press('Space')
        const completionRetry = checklist.getByRole('alert').getByRole('button', { name: 'Retry saved request' })
        await completionRetry.waitFor()
        const retryBounds = await completionRetry.boundingBox()
        assert.ok(retryBounds.y >= 0 && retryBounds.y + retryBounds.height <= 720, 'completion retry is in the viewport')
        assert.equal(await checkbox.isChecked(), false)
        assert.equal(await doneLabel.count(), 0)
        await completionRetry.press('Enter')
        await item.getByText('Done by Bob', { exact: true }).waitFor()
        await checklist.getByRole('status').getByText('To-do marked done.', { exact: true }).waitFor()
        await item.getByText('To-do for Bob', { exact: true }).waitFor()
        const { completion } = (await bob.task(taskId)).comments.find(comment => comment.content === text).todo
        assert.equal(await item.locator('time[datetime]').last().getAttribute('datetime'), completion.timestamp)
        assert.equal(completionRequests.length, 2)
        assert.deepEqual(completionRequests[0], completionRequests[1])
        assert.equal(await checkbox.isChecked(), true)
        assert.equal(await checkbox.isDisabled(), true)
        await doneLabel.waitFor({ state: 'visible' })
        await eventually(async () => (await alice.task(taskId)).comments[0].todo.completion?.actorId === bob.actorId && await settled())
        await eventually(() => builderCheck.isChecked())
        await taskPanel.getByRole('region', { name: 'To-dos' }).getByText('Done', { exact: true }).waitFor({ state: 'visible' })
        assert.equal((await bob.task(taskId)).task.state, 'ended')
        await eventually(async () => {
          const entry = (await bob.doc()).activity.find(entry => entry.shows?.type === 'todo.complete' && entry.shows.taskId === taskId)
          return entry?.actorId === bob.actorId && !entry.review && entry.changes.every(change => change.state === 'signed')
        })
        await alice.operate('todo.add', { taskId, to: bob.actorId, text: '- Compare the **release notes**' })
        const formatted = checklist.getByRole('checkbox', { name: /Compare the release notes/ }).locator('xpath=ancestor::li')
        await formatted.getByText(handle, { exact: true }).waitFor()
        assert.deepEqual(await formatted.locator('.markdown').evaluate(block =>
          [...block.children].map(element => [element.tagName, element.textContent.trim()])), [
          ['UL', 'Compare the release notes'], ['P', handle],
        ])

        // Completing one request leaves the others open, in the list and in `pardner todos`.
        await panel.getByRole('button', { name: 'Close', exact: true }).click()
        await eventually(async () => (await entries.evaluateAll(items => items.map(item => item.dataset.requestId))).join() === (await listedIds()).join())
        const open = await listedIds()
        assert.equal(open.length, 2)
        assert.equal(open[0], secondId)
        assert.ok(!open.includes(firstId))

        // Two entries on one task are told apart by name, and on a desktop viewport the list scrolls on its own (the
        // board it replaces scrolls in its columns), so the last request stays reachable.
        const taskButtons = await inbox.getByRole('button', { name: /^Verify the release evidence, Ended · To-do / }).evaluateAll(buttons => buttons.map(button => button.getAttribute('aria-label')))
        assert.equal(new Set(taskButtons).size, taskButtons.length)
        for (let index = 0; index < 8; index++) await alice.operate('todo.add', { taskId, to: bob.actorId, text: `Follow-up ${index}` })
        await reviewer.setViewportSize({ width: 1280, height: 720 })
        await eventually(async () => await entries.count() === open.length + 8)
        const bottom = async () => { const box = await entries.last().boundingBox(); return box.y + box.height }
        assert.ok(await bottom() > 720, 'the last request starts below the viewport')
        const area = await inbox.boundingBox()
        await reviewer.mouse.move(area.x + area.width / 2, area.y + 40)
        await eventually(async () => {
          await reviewer.mouse.wheel(0, 600)
          return await bottom() <= 720
        })

        // The task gets competing titles, a linked commit and an issue link: each entry's evidence shows them as the
        // task's, beside the request's own revision and what no record holds.
        const competing = ['Verify the release evidence and notes', 'Verify the release evidence and log']
        await partition(async () => {
          const { revisions: before } = await alice.task(taskId)
          for (const [person, title] of [[alice, competing[0]], [bob, competing[1]]]) {
            await person.operate('task.update', { taskId, updates: { title }, expectedRevisions: { title: before.title } })
          }
        }, async () => (await alice.task(taskId)).conflicts.title?.length === 2 && (await bob.task(taskId)).conflicts.title?.length === 2)
        const commit = { hash: 'a1b2c3d4e5f6', message: 'Record the release checks' }
        await alice.operate('task.link-commit', { taskId, commit })
        await alice.operate('task.link-issue', { taskId, repository: 'example/release', number: 42 })
        await eventually(async () => {
          const seen = await bob.task(taskId)
          return seen.evidence.length === 1 && seen.issues.length === 1 && await settled()
        })
        const requestIds = () => entries.evaluateAll(items => items.map(item => item.dataset.requestId))
        const remaining = await requestIds()
        assert.equal(remaining[0], secondId)

        // Keyboard only: from the My to-dos toggle, Tab to the first entry, open its evidence, and mark it done.
        const tab = () => reviewer.keyboard.press(engine === webkit ? 'Alt+Tab' : 'Tab')
        const focused = locator => locator.evaluate(element => element === document.activeElement)
        const tabTo = async (locator, what) => {
          for (let step = 0; step < 60 && !await focused(locator); step++) await tab()
          assert.ok(await focused(locator), `${what} takes focus by keyboard`)
        }
        const heading = inbox.getByRole('heading', { name: /^My to-dos/ })
        const entryFor = id => inbox.locator(`li[data-request-id="${id}"]`)
        const taskButtonOf = id => entryFor(id).locator('button.request-task')
        await reviewer.getByRole('button', { name: 'My to-dos' }).focus()
        await tabTo(taskButtonOf(secondId), 'The first entry')
        const first = entryFor(secondId)
        const summary = first.locator('summary')
        await tabTo(summary, 'The first entry’s evidence')
        await reviewer.keyboard.press('Enter')
        const evidence = first.locator('details')
        await eventually(() => evidence.evaluate(details => details.open))
        const taskLevel = evidence.getByRole('region', { name: 'From the task, not this request' })
        await taskLevel.getByText(commit.hash).waitFor()
        const { revisionId } = (await bob.task(taskId)).comments.find(comment => comment.id === secondId)
        const evidenceText = (await evidence.innerText()).replace(/\s+/g, ' ')
        for (const part of [`Request text revision ${revisionId}`, 'Recommendation No recommendation supplied', 'Revision to review No revision named',
          'From the task, not this request', ...competing, commit.message, 'example/release#42']) {
          assert.ok(evidenceText.includes(part), `${part} in: ${evidenceText}`)
        }
        assert.equal(await taskLevel.getByRole('link', { name: 'example/release#42' }).getAttribute('href'), 'https://github.com/example/release/issues/42')
        assert.equal(await evidence.getByRole('button', { name: 'Open full task', exact: true }).count(), 1)
        if (process.env.PARDNER_TODO_SCREENSHOTS) await reviewer.screenshot({ path: `${process.env.PARDNER_TODO_SCREENSHOTS}/evidence-${engine.name()}.png` })

        // Closed and reopened while the task is read again, the evidence shows no earlier reading of it.
        assert.ok(await focused(summary))
        await reviewer.keyboard.press('Enter')
        await eventually(async () => !await evidence.evaluate(details => details.open))
        await alice.operate('task.link-issue', { taskId, repository: 'example/release', number: 43 })
        await eventually(async () => (await bob.task(taskId)).issues.length === 2 && await settled())
        let release
        const held = new Promise(resolve => { release = resolve })
        const contextRead = url => url.pathname.endsWith('/context')
        await reviewer.route(contextRead, async route => { await held; await route.continue() })
        await reviewer.keyboard.press('Enter')
        await taskLevel.getByRole('status').getByText('Reading the task…').waitFor()
        assert.equal(await taskLevel.getByText(commit.hash).count(), 0)
        release()
        await taskLevel.getByRole('link', { name: 'example/release#43' }).waitFor()
        await reviewer.unroute(contextRead)

        // A Mark done that fails keeps the entry and puts focus on the notice's Retry; the retry lands on the next entry.
        await reviewer.unroute('**/automerge/operations')
        let refused = 0
        await reviewer.route('**/automerge/operations', async route => {
          if (route.request().postDataJSON().type === 'todo.complete' && refused++ === 0) return route.abort('failed')
          await route.continue()
        })
        await tabTo(first.getByRole('button', { name: /^Mark to-do .* done$/ }), 'Mark done')
        await reviewer.keyboard.press('Enter')
        const markDoneRetry = reviewer.getByRole('alert').getByRole('button', { name: 'Retry saved request' })
        await markDoneRetry.waitFor()
        await eventually(() => focused(markDoneRetry))
        assert.equal(await first.count(), 1)
        await reviewer.keyboard.press('Enter')
        await first.waitFor({ state: 'detached' })
        await eventually(() => focused(taskButtonOf(remaining[1])))
        assert.equal(refused, 2)

        // Open full task by keyboard. While the panel is open that entry and the one after it close, so closing the panel
        // lands on the next entry still listed.
        const [opened, following, ...others] = remaining.slice(1)
        const openedEvidence = entryFor(opened).locator('details')
        await tabTo(entryFor(opened).locator('summary'), 'The next entry’s evidence')
        await reviewer.keyboard.press('Enter')
        await eventually(() => openedEvidence.evaluate(details => details.open))
        await tabTo(openedEvidence.getByRole('button', { name: 'Open full task', exact: true }), 'Open full task')
        await reviewer.keyboard.press('Enter')
        await panel.waitFor()
        for (const id of [opened, following]) await bob.operate('todo.complete', { commentId: id })
        await eventually(async () => (await requestIds()).join() === others.join())
        await reviewer.keyboard.press('Escape')
        await panel.waitFor({ state: 'hidden' })
        await eventually(() => focused(taskButtonOf(others[0])))

        // The last entry gives way to the one before it, and the only one left to the list heading.
        const last = others.at(-1)
        await tabTo(entryFor(last).getByRole('button', { name: /^Mark to-do .* done$/ }), 'The last entry’s Mark done')
        await reviewer.keyboard.press('Enter')
        await entryFor(last).waitFor({ state: 'detached' })
        await eventually(() => focused(taskButtonOf(others.at(-2))))
        for (const id of others.slice(0, -2)) await bob.operate('todo.complete', { commentId: id })
        await eventually(async () => (await requestIds()).join() === others.at(-2))
        await tabTo(entryFor(others.at(-2)).getByRole('button', { name: /^Mark to-do .* done$/ }), 'The only entry’s Mark done')
        await reviewer.keyboard.press('Enter')
        await inbox.getByRole('status').getByText('No open to-dos match these filters.').waitFor()
        await eventually(() => focused(heading))
        assert.deepEqual(await listedIds(), [])
      })
  })
}
