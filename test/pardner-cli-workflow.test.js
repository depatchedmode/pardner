import { it } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { cli, startCliService } from '../support/cli-resources.js'
import { taskBrief } from '../lib/cli-brief.js'
import { SCHEMA_VERSION } from '../lib/workspace-schema.js'

it('finds and completes an assigned review to-do in the same task through the public CLI', { timeout: 60000 }, async () => {
  const directory = await mkdtemp(join(tmpdir(), 'pardner-cli-workflow-'))
  const service = await startCliService(directory)
  const run = async (args, actor = 'alice') => {
    const output = await cli(directory, [...args, '--actor', actor])
    assert.equal(output.code, 0, output.stdout + output.stderr)
    assert.equal(output.result.success, true)
    return output.result
  }
  try {
    const connectionPath = join(directory, 'connection.json'), credentialKeyPath = join(directory, 'actor-credential.key')
    assert.equal((await stat(connectionPath)).mode & 0o777, 0o600)
    assert.equal((await stat(credentialKeyPath)).mode & 0o777, 0o600)
    assert.ok(!(await readFile(connectionPath, 'utf8')).includes((await readFile(credentialKeyPath, 'utf8')).trim()))
    for (const [id, kind] of [['alice', 'human'], ['bob', 'human'], ['builder', 'agent'], ['reviewer', 'agent']]) {
      await run(['actors', 'register', id, '--handle', id, '--kind', kind])
    }
    const serviceToken = JSON.parse(await readFile(connectionPath, 'utf8')).token
    const actorTokens = []
    for (const id of ['alice', 'bob', 'builder', 'reviewer']) {
      const path = join(directory, 'actor-credentials', `${id}.json`)
      assert.equal((await stat(path)).mode & 0o777, 0o600)
      const credential = JSON.parse(await readFile(path, 'utf8'))
      assert.equal(credential.actorId, id)
      assert.equal(credential.handle, id)
      assert.notEqual(credential.token, serviceToken)
      actorTokens.push(credential.token)
    }
    assert.equal(new Set(actorTokens).size, actorTokens.length)
    const description = 'Complete specification. '.repeat(100)
    const created = await run(['task', 'create', '--title', 'Ship Pardner', '--description', description, '--assignee', 'alice', '--operation-id', 'create-once'])
    const taskId = created.result.taskId
    assert.equal(created.savedLocally, true)
    const again = await run(['task', 'create', '--title', 'Ship Pardner', '--description', description, '--assignee', 'alice', '--operation-id', 'create-once'])
    assert.equal(again.replayed, true)
    for (let index = 0; index < 6; index++) await run(['comment', taskId, `Comment ${index}: ${'Long evidence '.repeat(60)}`])
    let context = await run(['show', taskId])
    assert.equal(context.task.description, description)
    assert.equal(context.comments.length, 6)
    assert.ok(context.comments.every(comment => comment.content.length > 500))
    assert.equal(context.unreadCount, 6)
    await run(['read', taskId, '--receipts', JSON.stringify(context.comments.map(comment => ({ commentId: comment.id, revisionId: comment.revisionId })))])
    assert.equal((await run(['show', taskId])).unreadCount, 0)
    assert.equal((await run(['show', taskId], 'builder')).unreadCount, 6)
    const text = 'Check the release evidence'
    const add = ['todo', 'add', taskId, '--to', 'reviewer', '--message', text, '--operation-id', 'review-once']
    const assigned = await run(add, 'builder')
    const commentId = assigned.result.commentId
    assert.equal((await run(add, 'builder')).replayed, true)
    const { todos } = await run(['todos'], 'reviewer')
    assert.equal(todos.length, 1)
    assert.deepEqual({ id: todos[0].id, taskId: todos[0].taskId, actorId: todos[0].actorId, content: todos[0].content, todo: todos[0].todo },
      { id: commentId, taskId, actorId: 'builder', content: text, todo: { assignee: 'reviewer', completion: null } })
    context = await run(['show', taskId])
    assert.equal(context.task.assignee, 'alice')
    assert.equal(context.task.state, 'open')
    assert.equal(context.mentions.filter(mention => mention.operationId === assigned.operationId && mention.toActorId === 'reviewer').length, 1)
    assert.equal(context.history.filter(event => event.operationId === assigned.operationId).length, 1)
    const review = await run(['show', taskId], 'reviewer')
    assert.equal(review.comments.find(comment => comment.id === commentId).unreadRevisionIds.length, 1)
    await run(['read', taskId, '--receipts', JSON.stringify([{ commentId, revisionId: assigned.operationId }])], 'reviewer')
    const claim = await run(['mentions', 'claim-next', '--request-id', 'claim-review'], 'reviewer')
    assert.equal(claim.mention.taskId, taskId)
    await run(['mentions', 'ack', claim.mention.id, '--claim-token', claim.claimToken], 'reviewer')
    assert.equal((await run(['todos'], 'reviewer')).todos.length, 1, 'reading and acknowledging leave the to-do open')
    assert.equal((await cli(directory, ['todo', 'complete', commentId, '--actor', 'bob'])).result.error.code, 'FORBIDDEN')
    assert.equal((await cli(directory, ['comment-edit', commentId, 'Changed request', '--actor', 'builder', '--revisions', JSON.stringify([assigned.operationId])])).result.error.code, 'FORBIDDEN')
    await run(['handoff', taskId, '--to', 'builder', '--message', 'Over to Builder',
      '--revisions', JSON.stringify({ assignee: context.revisions.assignee })])
    await run(['update', taskId, '--outcome', 'completed', '--revisions', JSON.stringify({ outcome: context.revisions.outcome })])
    assert.equal((await run(['todos'], 'reviewer')).todos.length, 1, 'ended work keeps open to-dos in the reviewer queue')
    await run(['comment', taskId, 'The release evidence is ready.'], 'reviewer')
    const complete = ['todo', 'complete', commentId, '--operation-id', 'complete-once']
    const done = await run(complete, 'reviewer')
    assert.equal((await run(complete, 'reviewer')).replayed, true)
    assert.deepEqual((await run(['todos'], 'reviewer')).todos, [])
    const completed = (await run(['show', taskId])).comments.find(comment => comment.id === commentId).todo.completion
    assert.equal(completed.actorId, 'reviewer')
    assert.equal(completed.operationId, done.operationId)
    const stale = await cli(directory, ['update', taskId, '--actor', 'alice', '--outcome', 'none', '--revisions', JSON.stringify({ outcome: context.revisions.outcome })])
    assert.equal(stale.code, 1)
    assert.equal(stale.result.error.code, 'STALE_UPDATE')
    assert.ok(stale.result.error.details.current.length)
    const final = await run(['show', taskId])
    assert.equal(final.task.assignee, 'builder')
    assert.equal(final.task.outcome, 'completed')
    assert.equal(final.task.state, 'ended')
    assert.equal((await run(['tasks', '--outcome', 'completed'])).tasks[0].id, taskId)
    assert.equal(JSON.parse(await readFile(join(directory, 'workspace.json'), 'utf8')).schemaVersion, SCHEMA_VERSION)
  } finally {
    await service.stop()
    await rm(directory, { recursive: true, force: true })
  }
})

it('reports an author-only comment deletion refusal and supports author retries through the CLI', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'pardner-cli-comment-author-'))
  const service = await startCliService(directory)
  const run = async (args, actor = 'alice') => {
    const output = await cli(directory, [...args, '--actor', actor])
    assert.equal(output.code, 0, output.stdout + output.stderr)
    return output.result
  }
  try {
    for (const id of ['alice', 'bob']) await run(['actors', 'register', id, '--handle', id, '--kind', 'human'])
    const { result: { taskId } } = await run(['task', 'create', '--title', 'Author permissions'])
    const { result: added } = await cli(directory, ['comment', taskId, 'Only I may delete this'], { env: { PARDNER_ACTOR: 'alice' } })
    assert.equal(added.actorId, 'alice')
    const args = ['comment-delete', added.result.commentId, '--revisions', JSON.stringify([added.operationId]), '--operation-id', 'delete-once']
    const refused = await cli(directory, [...args, '--actor', 'bob'])
    assert.equal(refused.code, 1)
    assert.equal(refused.result.error.code, 'FORBIDDEN')
    assert.equal(refused.result.error.message, 'Only the comment author may delete it')
    assert.equal((await run(['show', taskId])).comments.length, 1)
    assert.equal((await run(args)).savedLocally, true)
    assert.equal((await run(args)).replayed, true)
    assert.equal((await run(['show', taskId])).comments.length, 0)
  } finally {
    await service.stop()
    await rm(directory, { recursive: true, force: true })
  }
})

it('refuses standalone data from before Actor credentials and data whose credential key is lost', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'pardner-credential-key-'))
  try {
    await (await startCliService(directory)).stop()
    const workspace = await readFile(join(directory, 'workspace.json'), 'utf8')
    await rm(join(directory, 'actor-credential.key'))
    // As an earlier version left it: workspace data and no key.
    await assert.rejects(startCliService(directory), /INCOMPATIBLE_SCHEMA/)
    await mkdir(join(directory, 'actor-credentials'))
    await assert.rejects(startCliService(directory), /MISSING_CREDENTIAL_KEY/)
    assert.equal(await readFile(join(directory, 'workspace.json'), 'utf8'), workspace)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

it('pages a read-only brief at a single version, keeping an ended task’s requests and source links', { timeout: 60000 }, async () => {
  const directory = await mkdtemp(join(tmpdir(), 'pardner-brief-'))
  const service = await startCliService(directory)
  const run = async (...args) => {
    const out = await cli(directory, [...args, '--actor', 'editor'])
    assert.equal(out.code, 0, out.stdout + out.stderr)
    return out.result
  }
  try {
    await run('actors', 'register', 'editor', '--handle', 'editor', '--kind', 'human')
    await run('actors', 'register', 'writer', '--handle', 'writer', '--kind', 'agent')
    const { taskId } = (await run('task', 'create', '--title', 'Operator note', '--description', '📦'.repeat(2000))).result
    const initial = await run('brief', taskId)
    assert.equal(initial.fields.description.truncated, true)
    assert.ok(initial.fields.description.value.length <= 361)
    assert.ok(initial.warnings.some(w => w.includes('No task assignee')))
    const handoff = await run('handoff', taskId, '--to', 'writer', '--message', 'Start at the old draft.',
      '--revisions', JSON.stringify({ assignee: [initial.fields.assignee.revision] }))
    const todo = await run('todo', 'add', taskId, '--to', 'writer', '--message', 'Ask before sending')
    await run('issue', 'link', taskId, 'depatchedmode/pardner#387')
    const linked = await run('link-commit', taskId, '--commit', JSON.stringify({ hash: 'abcdef123', message: 'Change the draft' }))
    await run('comment', taskId, 'Correction to the draft. Use abcdef123.')
    for (let i = 0; i < 14; i++) await run('comment', taskId, 'Other discussion ' + i)
    await run('update', taskId, '--outcome', 'completed', '--revisions', JSON.stringify({ outcome: [initial.fields.outcome.revision] }))
    const before = await run('show', taskId)
    const brief = await run('brief', taskId)
    assert.equal(brief.state, 'ended')
    assert.equal(brief.openRequests, 1)
    assert.equal(brief.boardVersion, before.boardVersion)
    assert.equal(brief.fields.assignee.value, 'writer')
    assert.equal(brief.fields.assignee.actorId, 'editor')
    assert.equal(brief.sources[0].commentId, todo.result.commentId)
    assert.equal(brief.sources[0].assignee, 'writer')
    assert.ok(brief.sources.some(s => s.kind === 'handoff' && s.revision === handoff.operationId))
    assert.ok(brief.sources.some(s => s.kind === 'possible correction' && s.text.includes('abcdef123')))
    assert.ok(brief.sources.some(s => s.hash === 'abcdef123' && s.revision === linked.operationId))
    assert.ok(brief.sources.some(s => s.text === 'https://github.com/depatchedmode/pardner/issues/387'))
    assert.ok(!JSON.stringify(brief).includes('Other discussion'))
    assert.ok(!Object.hasOwn(brief, 'history'))
    const all = [...brief.sources]
    for (let offset = brief.nextOffset; offset !== null;) {
      const page = await run('brief', taskId, '--offset', String(offset), '--after', brief.boardVersion)
      assert.ok(page.sources.length > 0 && page.sources.length <= 12)
      all.push(...page.sources)
      offset = page.nextOffset
    }
    assert.deepEqual(all.filter(s => s.commentId).map(s => s.commentId).sort(), before.comments.map(c => c.id).sort())
    assert.deepEqual((await run('show', taskId, '--after', brief.boardVersion)).comments, before.comments)
    const invalid = async (...args) => (await cli(directory, [...args, '--actor', 'editor'])).result.error.code
    assert.equal(await invalid('brief', taskId, '--offset', '1'), 'INVALID_ARGUMENT')
    assert.equal(await invalid('brief', taskId, '--offset', '-1', '--after', brief.boardVersion), 'INVALID_ARGUMENT')
    await run('comment', taskId, 'New direction')
    for (const command of ['show', 'brief']) assert.equal(await invalid(command, taskId, '--after', brief.boardVersion), 'STALE_BOARD_VERSION')
  } finally {
    await service.stop()
    await rm(directory, { recursive: true, force: true })
  }
})

it('keeps the correction, reported limits and both editors’ directions in the first brief in either order', async () => {
  const fixture = JSON.parse(await readFile(new URL('../docs/evidence/387-long-handoff.json', import.meta.url), 'utf8'))
  for (const reversed of [false, true]) {
    const records = fixture.recordsPilotFirst.slice()
    const [a, b] = fixture.reverseOrderBySwappingRecordNumbers.map(n => n - 1)
    if (reversed) [records[a], records[b]] = [records[b], records[a]]
    const history = records.map((r, i) => ({ type: r.type === 'link-commit' ? 'task.link-commit' : 'comment.add',
      actorId: r.actor, operationId: 'revision-' + i, timestamp: new Date(i * 1000).toISOString(), payload: { commit: r } }))
    const comments = records.flatMap((r, i) => r.type === 'link-commit' ? [] : [{
      id: 'comment-' + i, revisionId: history[i].operationId, actorId: r.actor, content: r.content, conflicts: [],
      ...(r.to ? { todo: { assignee: r.to, completion: null } } : {}),
    }])
    const context = { task: fixture.task, history, comments, boardVersion: 'version',
      revisions: { title: [], description: [], assignee: [], outcome: [] },
      evidence: records.filter(r => r.hash), conflicts: {}, integrityConflicts: [], issues: [], mentions: [] }
    const brief = taskBrief(context, {})
    assert.ok(brief.warnings.some(w => w.includes('Multiple Actors')))
    assert.equal(brief.sources[0].kind, 'open request')
    for (const [actor, phrase] of [['mira', 'pilot operators only'], ['jules', 'all operators'], ['mira', 'sign-off'],
      ['dev', 'Use 0b7685ea instead'], ['qa', 'No live backup'], ['qa', 'unchanged']]) {
      assert.ok(brief.sources.some(s => s.actorId === actor && s.text.includes(phrase)), phrase)
    }
    assert.equal(brief.sources.filter(s => s.hash).length, 2)
    assert.ok(!brief.listing.includes('housekeeping'))
    assert.ok(brief.next.includes('--after version'))
    assert.equal(brief.total, records.length)
  }
})

it('shows all competing authors without presenting a selected field or comment as settled', () => {
  const alternatives = ['alice', 'bob'].map(actorId => ({ actorId, operationId: 'edit-' + actorId, value: 'Choice by ' + actorId }))
  const context = {
    task: { id: 'task-1', title: 'Choice by alice', description: 'Draft', state: 'open' }, boardVersion: 'version',
    revisions: { title: ['edit-alice', 'edit-bob'], description: [], assignee: [], outcome: [] },
    conflicts: { title: alternatives }, comments: [{ id: 'comment-1', conflicts: alternatives }],
    integrityConflicts: [{ requestId: 'retry', variants: alternatives.map(a => ({ ...a, type: 'task.update' })) }],
    history: [], evidence: [], issues: [], mentions: [],
  }
  const brief = taskBrief(context, {})
  assert.deepEqual(brief.fields.title, { alternatives: 2 })
  for (const kind of ['field conflict', 'comment conflict', 'operation conflict']) {
    assert.deepEqual(brief.sources.filter(s => s.kind === kind).map(s => s.actorId), ['alice', 'bob'])
  }
  assert.match(brief.listing, /Unresolved record conflicts/)
})
