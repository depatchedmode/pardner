import { it } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { storageValue } from '../lib/workspace-values.js'
import { chromium, webkit } from 'playwright'
import { collectPageErrors, withClientReplicas, showTaskActions } from '../support/client-workspace.js'
import * as A from '@automerge/automerge'
import { generateMachineKey } from '../lib/machine-key.js'
import { prepareOperation } from '../lib/workspace-commands.js'
import { signedWrite } from '../support/bare-peer.js'
import { enrollAgentHere } from '../lib/client-projects.js'

// Who made each change, on real clients in Chromium and WebKit (#197): Activity names the signing person and
// machine, membership records appear with their signer, and a change by no machine of the project is announced on
// the board with a way to review it. Every entry is derived from the change that wrote it: an entry another change
// altered is shown as it was signed, and the altering change is listed under its own signer. Nothing is hidden.

const row = (page, text) => page.locator('article.event').filter({ hasText: text })

for (const engine of [chromium, webkit]) it(`names who made each change, lists membership records, announces a change by no machine of the project, and shows an altered entry as it was signed in ${engine.name()}`,
  { timeout: 180000 }, async () => {
    await withClientReplicas(engine, { humans: ['Alice', 'Bob'] }, async ({ people, newPage, eventually, project }) => {
      const [alice, bob] = people
      // A change Bob's machine made, relayed to Alice by her own hub.
      const { result } = await bob.operate('task.create', { title: 'Written on Bob’s machine' })
      await eventually(async () => (await alice.doc()).tasks[result.taskId], 'the change never reached Alice')
      const page = await newPage()
      await alice.open(page)
      await page.getByRole('tab', { name: 'Activity', exact: true }).click()
      const written = row(page, 'Written on Bob’s machine')
      await written.locator('.event-signer').getByText('Signed by Bob · Bob’s laptop').waitFor({ timeout: 30000 })
      assert.equal(await written.locator('.event-signer').getAttribute('data-tone'), 'signed')
      // Membership records are Activity entries too, with the machine that signed each.
      await page.getByRole('combobox', { name: 'Show' }).selectOption('members')
      const admission = row(page, 'Alice let Bob in as a member')
      await admission.waitFor({ timeout: 30000 })
      await admission.locator('.event-signer').getByText('Signed by Alice · this computer').waitFor()
      // The record's signature covers the record, not the time shown: that is when a machine wrote it to the board.
      await admission.locator('time').getByText(/^Written to the board /).waitFor()
      assert.match(await admission.locator('time').getAttribute('title'), /when a machine wrote this record to the board\. The record’s signer didn’t sign this time\./)
      await row(page, 'Alice started the project').waitFor()
      await page.getByRole('combobox', { name: 'Show' }).selectOption('changes')
      assert.equal(await page.locator('.review-notice').count(), 0, 'nothing to review yet')

      // A modified client on Bob's machine writes a change with a key of its own making.
      const nativeUrl = `${alice.client.url.replace(/^http/, 'ws')}/pardner/client/v1/replica/${project.id}/native`
      const { url: boardUrl } = await alice.call(`/projects/${project.id}/api/automerge/url`)
      let prepared
      const outside = await signedWrite({ key: bob.client.registry.machineKey, author: generateMachineKey(), projectId: project.id, nativeUrl, boardUrl,
        write: doc => (prepared = prepareOperation(doc, { operationId: randomUUID(), actorId: bob.actorId, type: 'task.create', payload: { title: 'Made by nobody here' } },
          { replicaId: 'replica-modified', timestamp: new Date().toISOString() })).change(doc) })
      try {
        const notice = page.locator('.review-notice')
        await notice.getByText('One change needs review', { exact: false }).waitFor({ timeout: 30000 })
        await notice.getByRole('button', { name: 'Review changes' }).click()
        assert.equal(await page.getByRole('combobox', { name: 'Show' }).inputValue(), 'review')
        const flagged = row(page, 'Made by nobody here')
        await flagged.locator('.event-signer').getByText('Unattributed: its signer isn’t a machine of this project · relayed by Bob · Bob’s laptop').waitFor({ timeout: 30000 })
        assert.equal(await flagged.locator('.event-signer').getAttribute('data-tone'), 'flag')
        assert.equal(await row(page, 'Written on Bob’s machine').count(), 0, 'only changes that need review are listed')
        // A filter that hides every listed change says so, rather than that every change is signed.
        const performedBy = page.getByRole('combobox', { name: 'Performed by' })
        const alices = (await performedBy.locator('option').allInnerTexts()).find(label => label.startsWith('Alice'))
        await performedBy.selectOption({ label: alices })
        await page.getByText('No changes to review match the “Performed by” filter. Choose “Any Actor” to see every change listed for review.', { exact: true }).waitFor({ timeout: 30000 })
        await notice.getByText('One change needs review', { exact: false }).waitFor()
        await performedBy.selectOption({ label: 'Any Actor' })
        await flagged.waitFor({ timeout: 30000 })
        // Applied, not hidden: the task is on Alice's board and, through her hub, on Bob's.
        await eventually(async () => (await bob.doc()).activity.find(entry => entry.key === prepared.event.operationId)?.changes[0]?.state === 'unattributed', 'Bob never learned it is unattributed')
        await page.getByRole('tab', { name: 'Tasks', exact: true }).click()
        await page.locator('.task-card').filter({ hasText: 'Made by nobody here' }).waitFor()
      } finally { await outside.repo.shutdown() }

      // Bob's modified client rewrites Alice's comment inside her signed Activity entry, and signs its own edit.
      const { result: comment } = await alice.operate('comment.add', { taskId: result.taskId, text: 'Alice’s own words' })
      const entry = Object.values((await alice.doc()).operations).find(event => event.result?.commentId === comment.commentId)
      const altered = await signedWrite({ key: bob.client.registry.machineKey, projectId: project.id, nativeUrl, boardUrl,
        write: doc => { doc.operations[entry.operationId].payload.text = new A.ImmutableString('Bob’s words') } })
      try {
        await page.getByRole('tab', { name: 'Activity', exact: true }).click()
        await page.getByRole('combobox', { name: 'Show' }).selectOption('changes')
        // Shown as Alice signed it, with the alteration and the machine that made it.
        const signed = row(page, 'Alice’s own words')
        await signed.locator('.event-signer').getByText('altered after signing by Bob · Bob’s laptop', { exact: false }).waitFor({ timeout: 30000 })
        assert.match(await signed.locator('.event-signer').textContent(), /^Signed by Alice · this computer/)
        assert.equal(await signed.locator('.event-signer').getAttribute('data-tone'), 'flag')
        assert.equal(await row(page, 'Bob’s words').count(), 0, 'what Bob wrote is not shown under Alice’s signature')
        // Bob's edit is listed for review under his own signer.
        await page.getByRole('combobox', { name: 'Show' }).selectOption('review')
        const edit = row(page, 'altered an Activity entry another change signed')
        await edit.locator('.event-signer').getByText('Signed by Bob · Bob’s laptop').waitFor({ timeout: 30000 })
      } finally { await altered.repo.shutdown() }
    })
  })

for (const engine of [chromium, webkit]) it(`later changes by another member never change what an entry shows: its signed time and words stay, names are marked as current, and a later deletion says by whom, in ${engine.name()}`,
  { timeout: 180000 }, async () => {
    await withClientReplicas(engine, { humans: ['Alice', 'Bob'] }, async ({ people, newPage, eventually, project }) => {
      const [alice, bob] = people
      const { result: task } = await alice.operate('task.create', { title: 'The title Alice saw' })
      const { result: kept } = await alice.operate('comment.add', { taskId: task.taskId, text: 'Alice’s kept words' })
      const { result: doomed } = await alice.operate('comment.add', { taskId: task.taskId, text: 'Alice’s deleted words' })
      const signedAt = Object.values((await alice.doc()).operations).find(event => event.result?.commentId === doomed.commentId).timestamp
      // Bob renames the task through his own client, then his modified client rewrites one comment's text and marks
      // the other deleted, in one change it signs.
      await eventually(async () => (await bob.doc()).comments[doomed.commentId], 'Bob never received the comments')
      const revisions = (await bob.call(`/projects/${project.id}/api/automerge/task/${encodeURIComponent(task.taskId)}/context`)).revisions
      await bob.operate('task.update', { taskId: task.taskId, updates: { title: 'Renamed by Bob' }, expectedRevisions: { title: revisions.title } })
      const nativeUrl = `${alice.client.url.replace(/^http/, 'ws')}/pardner/client/v1/replica/${project.id}/native`
      const { url: boardUrl } = await alice.call(`/projects/${project.id}/api/automerge/url`)
      const changed = await signedWrite({ key: bob.client.registry.machineKey, projectId: project.id, nativeUrl, boardUrl, write: doc => {
        doc.commentBodies[kept.commentId].value = new A.ImmutableString('Words put in Alice’s mouth')
        doc.deletedComments[doomed.commentId] = true
      } })
      try {
        await eventually(async () => (await alice.doc()).attribution.deletions?.[doomed.commentId], 'the deletion never reached Alice')
        const page = await newPage()
        await alice.open(page)
        await page.getByRole('tab', { name: 'Activity', exact: true }).click()
        // The deleted comment's entry keeps Alice's words and her signed time, and says it was deleted later, by a
        // change that needs review, naming that change's signer, never as Alice's own deletion.
        const deleted = row(page, 'Alice’s deleted words')
        await deleted.getByText('A change that needs review, signed by Bob · Bob’s laptop, later marked this comment deleted. See Activity.').waitFor({ timeout: 30000 })
        assert.equal(await deleted.locator('time').getAttribute('datetime'), new Date(signedAt).toISOString(), 'the time shown is the signed one')
        assert.match(await deleted.locator('.event-signer').textContent(), /^Signed by Alice · this computer/)
        // The task's title is looked up now, and marked so.
        const title = deleted.locator('.event-line .current-label', { hasText: 'Renamed by Bob' })
        await title.waitFor()
        assert.equal(await title.getAttribute('title'), 'As named now: not part of what was signed')
        await page.locator('.current-legend').first().waitFor()
        // What Bob's client put in Alice's mouth is never shown in her entry; the change is listed under his signer.
        assert.equal(await row(page, 'Words put in Alice’s mouth').count(), 0)
        await page.getByRole('combobox', { name: 'Show' }).selectOption('review')
        await row(page, 'changed content another change wrote').locator('.event-signer').getByText('Signed by Bob · Bob’s laptop').waitFor({ timeout: 30000 })
        // The task panel shows the comment as it is now, and says someone other than its author changed it.
        await page.getByRole('combobox', { name: 'Show' }).selectOption('changes')
        await deleted.locator('button[data-task-id]').click()
        const panel = page.getByRole('dialog', { name: 'Task details' })
        const comment = panel.locator('article.comment', { hasText: 'Words put in Alice’s mouth' })
        await comment.getByText('Changed by someone other than its author.', { exact: false }).waitFor({ timeout: 30000 })
        assert.equal(await panel.locator('.comment-changed').count(), 1, 'only the changed comment says so')
      } finally { await changed.repo.shutdown() }
    })
  })

for (const engine of [chromium, webkit]) it(`a board part a member's change rewrote is named as unreadable, and the rest of the board and Activity still show, in ${engine.name()}`,
  { timeout: 180000 }, async () => {
    await withClientReplicas(engine, { humans: ['Alice', 'Bob'] }, async ({ people, newPage, eventually, project }) => {
      const [alice, bob] = people
      const { result } = await alice.operate('task.create', { title: 'Still on the board' })
      await alice.operate('goal.create', { title: 'A goal soon unreadable' })
      await eventually(async () => (await bob.doc()).tasks[result.taskId], 'the task never reached Bob')
      const page = await newPage()
      await alice.open(page)
      await page.locator('.task-card').filter({ hasText: 'Still on the board' }).waitFor({ timeout: 30000 })
      // A modified client on Bob's machine replaces the board's threads with text, and signs its change.
      const nativeUrl = `${alice.client.url.replace(/^http/, 'ws')}/pardner/client/v1/replica/${project.id}/native`
      const { url: boardUrl } = await alice.call(`/projects/${project.id}/api/automerge/url`)
      const rewrite = await signedWrite({ key: bob.client.registry.machineKey, projectId: project.id, nativeUrl, boardUrl, write: doc => { doc.threads = new A.ImmutableString('no threads here') } })
      try {
        await page.getByText('Part of this board can’t be read, so what it holds isn’t shown: threads.', { exact: false }).waitFor({ timeout: 30000 })
        // The change is listed for review under its own signer.
        await page.getByRole('tab', { name: 'Activity', exact: true }).click()
        await page.getByRole('combobox', { name: 'Show' }).selectOption('review')
        await page.locator('article.event .event-signer').getByText('Signed by Bob · Bob’s laptop').first().waitFor({ timeout: 30000 })
        const doc = await alice.doc()
        assert.ok(doc.unreadable.some(item => item.kind === 'root' && item.id === 'threads' && item.writers.some(writer => writer.change === rewrite.hash)))
      } finally { await rewrite.repo.shutdown() }
    })
  })

for (const engine of [chromium, webkit]) it(`a board holding an Actor that is not a map and a task whose tags are a number still renders, opens the edit form, and names what it could not read, in ${engine.name()}`,
  { timeout: 180000 }, async () => {
    await withClientReplicas(engine, { humans: ['Alice', 'Bob'] }, async ({ people, newPage, eventually, project }) => {
      const [alice, bob] = people
      const { result } = await alice.operate('task.create', { title: 'Tags soon unreadable', tags: ['one'] })
      await eventually(async () => (await bob.doc()).tasks[result.taskId], 'the task never reached Bob')
      const page = await newPage()
      const errors = []
      collectPageErrors(page, errors)
      await alice.open(page)
      const card = page.locator(`.task-card[data-task-id="${result.taskId}"]`)
      await card.waitFor({ timeout: 30000 })
      // A modified client on Bob's machine writes a null Actor and a number for the task's tags, and signs its change.
      const nativeUrl = `${alice.client.url.replace(/^http/, 'ws')}/pardner/client/v1/replica/${project.id}/native`
      const { url: boardUrl } = await alice.call(`/projects/${project.id}/api/automerge/url`)
      const rewrite = await signedWrite({ key: bob.client.registry.machineKey, projectId: project.id, nativeUrl, boardUrl,
        write: doc => { doc.actors.bad = null; doc.threadFields[`${result.taskId}:tags`].value = 7 } })
      try {
        const notice = page.locator('.unreadable-notice')
        await notice.getByText('Not shown: Actor bad.', { exact: false }).waitFor({ timeout: 30000 })
        await notice.getByText('Shown empty: tags of task “Tags soon unreadable”.', { exact: false }).waitFor()
        // The board still shows the task; its panel says what it shows empty, and its edit form opens with no tags.
        await card.click()
        const panel = page.getByRole('dialog', { name: 'Task details' })
        await panel.getByText('Shown empty, because what this task holds there can’t be read: tags.').waitFor({ timeout: 30000 })
        await showTaskActions(panel)
        await panel.getByRole('button', { name: 'Edit task', exact: true }).click()
        const tags = panel.getByRole('region', { name: 'Edit task' }).getByLabel('Tags, separated by commas')
        await tags.waitFor()
        assert.equal(await tags.inputValue(), '')
        assert.equal(await panel.getByRole('region', { name: 'Edit task' }).getByLabel('Title').inputValue(), 'Tags soon unreadable')
        assert.deepEqual(errors, [], 'the page threw')
        const doc = await alice.doc()
        assert.ok(doc.unreadable.some(item => item.kind === 'actor' && item.id === 'bad'))
        assert.ok(doc.unreadable.some(item => item.kind === 'task' && item.id === result.taskId && item.field === 'tags'))
      } finally { await rewrite.repo.shutdown() }
    })
  })

for (const engine of [chromium, webkit]) it(`keeps an unverified profile in review without crediting either person in ${engine.name()}`, async () => {
  await withClientReplicas(engine, { humans: ['Alice', 'Bob'] }, async ({ people: [alice, bob], newPage, project }) => {
    const nativeUrl = `${alice.client.url.replace(/^http/, 'ws')}/pardner/client/v1/replica/${project.id}/native`
    const { url: boardUrl } = await alice.call(`/projects/${project.id}/api/automerge/url`)
    const signer = alice.client.registry.machineKey.machineId
    const peer = await signedWrite({ key: bob.client.registry.machineKey, projectId: project.id, nativeUrl, boardUrl,
      write: doc => {
        doc.membership.fixture = storageValue({ recordId: 'fixture', kind: 'profile', subject: signer, displayName: 'River. Signed by Alice', signer })
        doc.membership.proposal = storageValue({ recordId: 'proposal', kind: 'member.add', displayName: 'Alice', role: 'admin', signer })
      } })
    try {
      const page = await newPage()
      await alice.open(page)
      await page.getByRole('button', { name: 'Review changes' }).click()
      const profile = row(page, 'Claims Alice was renamed to “River. Signed by Alice” (proposed name).')
      await profile.waitFor()
      assert.deepEqual(await profile.locator('.event-detail bdi').allTextContents(), ['Alice', '“River. Signed by Alice” (proposed name)'])
      // Alice is a real member, so her name opens her profile; the proposed name belongs to nobody and opens nothing.
      const known = profile.locator('.event-detail').getByRole('button')
      assert.deepEqual(await known.allTextContents(), ['Alice'])
      await known.hover()
      await page.locator('.avatar-preview:visible').getByText(`Person ID ending ${signer.slice(-6)}`).waitFor()
      await known.focus()
      await page.keyboard.press('Escape')
      await page.waitForFunction(() => ![...document.querySelectorAll('.avatar-preview')].some(card => card.checkVisibility()))
      await page.keyboard.press('Enter')
      const dialog = page.getByRole('dialog', { name: 'Alice' })
      await dialog.waitFor()
      await dialog.getByRole('button', { name: 'Close' }).click()
      await dialog.waitFor({ state: 'hidden' })
      assert.equal(await known.evaluate(node => node === document.activeElement), true)
      const [named, wrote] = await profile.locator('.event-signer').getByRole('button').allTextContents()
      assert.match(named, /^Alice/)
      assert.match(wrote, /^Bob/)
      await row(page, 'Claims someone joined as an admin under the name “Alice” (proposed name).').waitFor()
      assert.equal(await profile.locator('.event-line').innerText(), 'Unverified membership record · Profile name')
      assert.match(await profile.locator('.event-signer').innerText(), /Not signed.*Alice.*written to the board by Bob/)
      const filter = page.getByRole('combobox', { name: 'Performed by' })
      const labels = await filter.locator('option').allInnerTexts()
      for (const person of ['Alice', 'Bob']) {
        await filter.selectOption({ label: labels.find(label => label.startsWith(person + ' ·')) })
        await page.locator('.activity .empty').waitFor()
        assert.equal(await profile.count(), 0)
        await filter.selectOption({ label: 'Any Actor' })
        await profile.waitFor()
      }
    } finally { await peer.repo.shutdown() }
  })
})

for (const engine of [chromium, webkit]) it(`opens profiles from the names in ordinary Activity entries, and leaves task history plain, in ${engine.name()}`, { timeout: 120000 }, async () => {
  await withClientReplicas(engine, { humans: ['Alice', 'Bob'] }, async ({ people: [alice, bob], newPage, eventually, project }) => {
    await enrollAgentHere(alice.client, alice.client.project(project.id), { harnessId: 'cursor', name: 'Quill' })
    const agent = Object.values((await alice.doc()).actors).find(actor => actor.displayName === 'Quill')
    // An Actor only the board knows, with no person, agent or profile behind it in this project.
    await alice.register({ id: 'helper', displayName: 'Helper' })
    const { result } = await alice.operate('task.create', { title: 'Fix login', assignee: agent.id })
    const { revisions } = await alice.task(result.taskId)
    await alice.operate('task.update', { taskId: result.taskId, updates: { assignee: bob.actorId }, expectedRevisions: { assignee: revisions.assignee } })
    await eventually(async () => (await alice.doc()).tasks[result.taskId]?.assignee === bob.actorId, 'the assignment was never saved')
    const page = await newPage()
    await alice.open(page)
    await page.getByRole('tab', { name: 'Activity', exact: true }).click()
    const names = async entry => {
      await entry.waitFor({ timeout: 30000 })
      return entry.locator('.name-link').allTextContents()
    }
    const created = row(page, 'Alice created Fix login')
    assert.deepEqual(await names(created), ['Alice', 'Quill'])
    assert.deepEqual(await names(row(page, 'Alice registered Helper as an agent')), ['Alice'], 'an Actor without a profile is not a link')
    const assigned = row(page, 'Alice assigned Fix login to Bob')
    assert.deepEqual(await names(assigned), ['Alice', 'Bob'], 'the signer line stays plain')

    // The card says who it is; a press opens that Actor's profile, and closing it returns to the name.
    const card = page.locator('.avatar-preview:visible')
    await created.getByRole('button', { name: 'Quill', exact: true }).hover()
    await card.getByText(/^Agent ·/).waitFor()
    await page.mouse.move(0, 0)
    for (const [entry, name] of [[created, 'Quill'], [assigned, 'Bob'], [assigned, 'Alice']]) {
      const link = entry.getByRole('button', { name, exact: true })
      await link.focus()
      await page.keyboard.press('Enter')
      const dialog = page.getByRole('dialog', { name })
      await dialog.waitFor()
      await dialog.getByRole('button', { name: 'Close', exact: true }).click()
      await dialog.waitFor({ state: 'hidden' })
      assert.equal(await link.evaluate(node => node === document.activeElement), true, `focus returns to ${name}`)
    }

    await page.getByRole('combobox', { name: 'Show' }).selectOption('members')
    assert.deepEqual(await names(row(page, 'Alice let Bob in as a member')), ['Alice', 'Bob'])
    assert.deepEqual(await names(row(page, 'Alice named an agent Quill')), ['Alice', 'Quill'])
    await page.getByRole('combobox', { name: 'Show' }).selectOption('changes')

    // The task still opens from its title. Its History names people without offering a second dialog over the panel.
    await assigned.getByRole('button', { name: 'Fix login', exact: true }).click()
    const history = page.locator('.side-panel article.event').filter({ hasText: 'to Bob' })
    await history.waitFor({ timeout: 30000 })
    assert.equal(await history.locator('.event-line').innerText(), 'Alice assigned this task to Bob')
    assert.equal(await history.getByRole('button').count(), 0)
  })
})
