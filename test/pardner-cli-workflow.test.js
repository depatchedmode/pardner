import { it } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, readFile, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { cli, startCliService } from '../support/cli-resources.js'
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
      { id: commentId, taskId, actorId: 'builder', content: text, todo: { assignee: 'reviewer', completion: null, completions: [] } })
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
    assert.equal((await cli(directory, ['comment-edit', commentId, 'Changed request', '--actor', 'builder', '--revisions', JSON.stringify([assigned.operationId])])).result.error.code, 'FORBIDDEN')
    await run(['handoff', taskId, '--to', 'builder', '--message', 'Over to Builder',
      '--revisions', JSON.stringify({ assignee: context.revisions.assignee })])
    await run(['update', taskId, '--outcome', 'completed', '--revisions', JSON.stringify({ outcome: context.revisions.outcome })])
    assert.equal((await run(['todos'], 'reviewer')).todos.length, 1, 'ended work keeps open to-dos in the reviewer queue')
    await run(['comment', taskId, 'The release evidence is ready.'], 'reviewer')
    const complete = ['todo', 'complete', commentId, '--operation-id', 'complete-once']
    const done = await run(complete, 'bob')
    assert.equal((await run(complete, 'bob')).replayed, true)
    assert.equal((await cli(directory, ['todo', 'complete', commentId, '--actor', 'reviewer'])).result.error.code, 'ALREADY_COMPLETED')
    assert.deepEqual((await run(['todos'], 'reviewer')).todos, [])
    const completed = (await run(['show', taskId])).comments.find(comment => comment.id === commentId).todo.completion
    assert.equal(completed.actorId, 'bob')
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

it('shows the --actor that registers the first Actor and keeps unknown authors unknown afterwards', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'pardner-cli-first-actor-'))
  const service = await startCliService(directory)
  const register = (id, actor) => cli(directory, ['actors', 'register', id, '--handle', id, '--kind', 'human', '--actor', actor])
  try {
    const mismatched = await register('priya', 'pkumar')
    assert.notEqual(mismatched.code, 0)
    assert.equal(mismatched.result.error.code, 'UNKNOWN_ACTOR')
    assert.match(mismatched.result.error.message, /first Actor must author its own registration/)
    assert.match(mismatched.result.error.message, /--actor priya\b/)
    await assert.rejects(stat(join(directory, 'actor-credentials', 'priya.json')), { code: 'ENOENT' })

    const corrected = await register('priya', 'priya')
    assert.equal(corrected.code, 0, corrected.stdout + corrected.stderr)
    assert.equal(corrected.result.result.actorId, 'priya')
    const listed = await cli(directory, ['actors', 'list', '--actor', 'priya'])
    assert.deepEqual(listed.result.actors.map(actor => actor.id), ['priya'])

    const unknown = await register('omar', 'pkumar')
    assert.equal(unknown.result.error.code, 'UNKNOWN_ACTOR')
    assert.match(unknown.result.error.message, /^Unknown Actor: pkumar\b/)
    assert.doesNotMatch(unknown.result.error.message, /first Actor/)
    assert.equal((await register('omar', 'priya')).code, 0)
  } finally {
    await service.stop()
    await rm(directory, { recursive: true, force: true })
  }
})

it('names unsupported options before a connection or write, including flags valid on other commands', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'pardner-options-'))
  try {
    for (const [command, option] of [
      ['task create --title Work', '--reason'], ['task create --title Work', '--evidence'], ['task create --title Work', '--message'],
      ['update TASK --title Work', '--message'], ['vein update VEIN --outcome dead-end', '--message'],
      ['goal show GOAL', '--outcome'], ['todo complete COMMENT', '--to'], ['client status', '--project'],
      ['mentions pending', '--operation-id'], ['trace show HASH', '--limit'], ['tasks', '--on'],
    ]) {
      const { code, result } = await cli(directory, [...command.split(' '), option, 'value'])
      assert.equal(code, 1)
      assert.equal(result.error.code, 'INVALID_ARGUMENT')
      assert.ok(result.error.message.includes(option), result.error.message)
    }
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

it('accepts the options advertised by help, aliases, wrapper flags and Git passthrough', async () => {
  const { HELP, parseArguments } = await import('../lib/cli.js')
  const { checkOptions } = await import('../lib/cli-options.js')
  for (const line of HELP.split('\n').filter(line => line.startsWith('pardner '))) {
    const [, command, action] = line.split(' ')
    const actions = action && /^[a-z]/.test(action) ? action.split('|') : [null]
    for (const name of actions) {
      const words = [command === '[up]' ? 'up' : command]
      if (name) words.push(name)
      // Bypass the global parser. An absent command table would silently accept this probe.
      assert.throws(() => checkOptions(words, { 'unsupported-probe': true }, []), /Unsupported option .*--unsupported-probe/,
        `Missing option list for ${words.join(' ')}`)
      for (const [, key] of line.matchAll(/--([a-z-]+)/g)) {
        const verdict = key !== 'reason' ? [] : words.includes('resolve') ? ['--field', 'outcome', '--value', 'completed'] : ['--outcome', 'completed']
        assert.doesNotThrow(() => parseArguments([...words, ...verdict, '--' + key, 'example']), line)
      }
    }
  }
  for (const example of ['up --harness codex --name Alpha', 'trace list --limit 50', 'agents register A --display-name Alpha',
    '--token-file grant mentions session', 'timeline --agent Alice', 'commit --actor Alice -- -m message --amend']) {
    assert.doesNotThrow(() => parseArguments(example.split(' ')), example)
  }
})

it('shows task, vein and goal reasons with each verdict and retains their history after reopening', { timeout: 60000 }, async () => {
  const directory = await mkdtemp(join(tmpdir(), 'pardner-verdict-'))
  const service = await startCliService(directory)
  const run = async (...args) => {
    const output = await cli(directory, [...args, '--actor', 'alice'])
    assert.equal(output.code, 0, output.stdout + output.stderr)
    return output.result
  }
  try {
    await run('actors', 'register', 'alice', '--handle', 'alice', '--kind', 'human')
    const { veinId, goalId } = (await run('vein', 'create', '--title', 'Cache', '--goal', 'Reduce latency')).result
    const { taskId } = (await run('task', 'create', '--title', 'Measure', '--vein', veinId)).result
    for (const [kind, id] of [['task', taskId], ['vein', veinId], ['goal', goalId]]) {
      const prefix = kind === 'task' ? [] : [kind]
      const show = () => run(...prefix, 'show', id)
      const initial = await show()
      const reason = `No improvement for ${kind}.\nP95 was unchanged.`
      const update = [...prefix, 'update', id, '--outcome', 'dead-end', '--reason', reason, '--revisions', JSON.stringify(initial.revisions)]
      const receipt = await run(...update)
      const ended = await show()
      assert.equal(ended[kind].outcomeReason, reason)
      const entry = ended.history.find(event => event.operationId === receipt.operationId)
      assert.equal(entry.payload.reason, reason)
      assert.equal(entry.changes.find(change => change.field === 'outcome').reason, reason)
      const activity = (await run('activity')).activity.find(item => item.operationId === receipt.operationId)
      assert.ok(!activity.flags.mismatch)
      assert.equal(activity.changes[0].reason, reason)
      await run(...prefix, 'resolve', id, '--field', 'outcome', '--value', 'completed', '--reason', 'Verified',
        '--revisions', JSON.stringify(ended.revisions.outcome))
      const resolved = await show()
      assert.equal(resolved[kind].outcomeReason, 'Verified')
      await run(...prefix, 'update', id, '--outcome', 'none', '--revisions', JSON.stringify(resolved.revisions))
      const reopened = await show()
      assert.equal(reopened[kind].outcomeReason, undefined)
      assert.equal(reopened.history.find(event => event.operationId === receipt.operationId).payload.reason, reason)
    }
    for (const args of [['update', taskId, '--title', 'New'], ['vein', 'update', veinId, '--outcome', 'none'],
      ['goal', 'resolve', goalId, '--field', 'title', '--value', 'New']]) {
      const { result } = await cli(directory, [...args, '--reason', 'Unused'])
      assert.match(result.error.message, /--reason/)
    }
  } finally {
    await service.stop()
    await rm(directory, { recursive: true, force: true })
  }
})

it('loads into each process only the packages it uses', () => {
  // Every command and every project is its own process, so each one pays again for whatever it loads.
  const loaded = entry => execFileSync(process.execPath, ['--input-type=module', '--eval', `
    import { registerHooks } from 'node:module'
    registerHooks({ resolve(name, context, next) { const module = next(name, context); console.log(module.url); return module } })
    await import('./lib/${entry}')
    process.exit()`], { cwd: fileURLToPath(new URL('..', import.meta.url)), encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })
  for (const entry of ['cli.js', 'client-cli.js']) {
    const modules = loaded(entry)
    assert.match(modules, /lib\/workspace-schema\.js/)
    assert.doesNotMatch(modules, /automerge_wasm\.cjs|node_modules\/(express|undici|ws)\//, entry)
  }
  const runtime = loaded('client-runtime-child.js')
  assert.match(runtime, /automerge_wasm\.cjs/)
  assert.doesNotMatch(runtime, /node_modules\/undici\//)
})
