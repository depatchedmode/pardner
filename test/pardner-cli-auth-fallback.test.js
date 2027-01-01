import { it } from 'node:test'
import assert from 'node:assert/strict'
import { createServer, request } from 'node:http'
import { mkdtemp, writeFile, readFile, rm, mkdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { cli, startCliService } from '../support/cli-resources.js'
import { agentGrant } from '../support/client-front.js'
import { blockedNetwork } from '../support/blocked-network.js'

const exec = promisify(execFile)
async function fixture(run, handler) {
  const directory = await mkdtemp(join(tmpdir(), 'pardner-cli-auth-'))
  const server = createServer(handler ?? ((_req, res) => { res.writeHead(401, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ error: 'Unauthorized', code: 'AUTH_REQUIRED' })) }))
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const url = `http://127.0.0.1:${server.address().port}`
  await mkdir(join(directory, '.mission-control'))
  const marker = join(directory, '.mission-control', 'keep')
  await writeFile(marker, 'legacy data')
  try { await run(directory, url, server); assert.equal(await readFile(marker, 'utf8'), 'legacy data') } finally {
    await new Promise(resolve => server.close(resolve))
    await rm(directory, { recursive: true, force: true })
  }
}
/** A credential for one agent at `url`, as client agent-grant writes it. */
async function clientGrant(directory, url, actorId = 'agent-one') {
  const grantFile = join(directory, 'agent-grant.json')
  const apiBase = `${url}/pardner/client/v1/projects/project-one/api`
  await writeFile(grantFile, JSON.stringify({ token: 'agent-token', actorId, apiBase }))
  return { grantFile, apiBase }
}
async function repository(directory) {
  const git = async (...args) => (await exec('git', args, { cwd: directory })).stdout.trim()
  await git('init', '-q')
  await git('config', 'user.name', 'Test Human')
  await git('config', 'user.email', 'test@example.test')
  await writeFile(join(directory, 'work.txt'), 'before\n')
  await git('add', 'work.txt')
  await git('commit', '-qm', 'initial')
  await writeFile(join(directory, 'work.txt'), 'after\n')
  await git('add', 'work.txt')
  return git
}
const commitArgs = ['commit', '--task', 'task-one', '--', '-m', 'Agent work']

it('asks a board command with no credential for one, and refuses a file that is not one', async () => {
  let requests = 0
  await fixture(async (directory, url) => {
    for (const args of [['status'], ['status', '--token-file', ''], ['comment', 'task-one', 'unsent'], ['wait', '--timeout', '1'], ['presence', 'start']]) {
      const { code, result } = await cli(directory, args)
      assert.equal(code, 1)
      assert.equal(result.error.code, 'NO_CONNECTION', JSON.stringify(result.error))
      assert.match(result.error.message, /--token-file FILE.*pardner client agent-grant --project ID --output-file FILE/)
    }
    const file = join(directory, 'not-a-grant')
    for (const contents of ['agent-token\n', JSON.stringify({ token: 'agent-token', actorId: 'agent-one', apiBase: url }),
      JSON.stringify({ token: 'agent-token', apiBase: `${url}/pardner/client/v1/projects/project-one/api` }),
      JSON.stringify({ token: 'agent-token\r\nX-Other: 1', actorId: 'agent-one', apiBase: `${url}/pardner/client/v1/projects/project-one/api` }),
      ...['agent-token', 'file:///agent-token', url.replace('//', '//user:agent-token@')].map(start =>
        JSON.stringify({ token: 'agent-token', actorId: 'agent-one', apiBase: `${start}/pardner/client/v1/projects/project-one/api` })),
      JSON.stringify({ token: 'agent-token', actorId: 'agent-one', apiBase: `${url}/pardner/client/v1/projects/%zz/api` })]) {
      await writeFile(file, contents)
      const { result } = await cli(directory, ['status', '--token-file', file])
      assert.equal(result.error.code, 'INVALID_ARGUMENT', JSON.stringify(result.error))
      assert.ok(result.error.message.includes(`${file} is not an agent credential`), result.error.message)
      assert.doesNotMatch(JSON.stringify(result), /agent-token/)
    }
  }, (_req, res) => { requests++; res.writeHead(500); res.end() })
  assert.equal(requests, 0)
})
it('tells a desktop client grant holder to open the client when it is not running', async () => {
  await fixture(async (directory, server, listener) => {
    await new Promise(resolve => listener.close(resolve))
    const { grantFile, apiBase } = await clientGrant(directory, server)
    for (const args of [['tasks'], ['comment', 'task-one', 'unsent', '--operation-id', 'unsent-001']]) {
      const output = await cli(directory, [...args, '--token-file', grantFile])
      assert.equal(output.code, 1)
      assert.equal(output.result.error.code, 'LOCAL_SERVICE_UNAVAILABLE', JSON.stringify(output.result.error))
      assert.deepEqual(output.result.error.details, args[0] === 'comment' ? { operationId: 'unsent-001' } : null)
      const { message } = output.result.error
      assert.ok(message.includes(`The Pardner desktop client is not running at ${apiBase}`), message)
      assert.match(message, /pardner up/)
      assert.doesNotMatch(message, /--data/)
    }
  })
})
it('says a sandbox blocked the connection, not that the service stopped or that a write may have applied', { timeout: 30000 }, async () => {
  let requests = 0
  await fixture(async (directory, server) => {
    const { grantFile, apiBase } = await clientGrant(directory, server)
    for (const connectError of ['EPERM', 'EACCES']) {
      const env = blockedNetwork(connectError)
      for (const args of [['status'], ['wait', '--timeout', '1'], ['comment', 'task-one', 'unsent', '--operation-id', 'unsent-001']]) {
        const { code, result } = await cli(directory, [...args, '--token-file', grantFile], { env })
        const { error } = result
        assert.equal(code, 1)
        assert.equal(error.code, 'LOCAL_SERVICE_BLOCKED', JSON.stringify(error))
        assert.ok(error.message.includes(apiBase), error.message)
        assert.match(error.message, /Nothing was sent/)
        assert.doesNotMatch(error.message, /not running|start|pardner up|already have been applied/i)
        assert.deepEqual(error.details, { cause: connectError, ...(args[0] === 'comment' ? { operationId: 'unsent-001' } : {}) })
      }
    }
  }, (_req, res) => { requests++; res.writeHead(500); res.end() })
  assert.equal(requests, 0)
})
it('blames the hub, not the client, when the client says the hub did not answer', async () => {
  let details = { cause: 'Nothing arrived for 10000 ms' }
  await fixture(async (directory, server) => {
    const { grantFile } = await clientGrant(directory, server)
    for (const args of [['mentions', 'pending'], ['mentions', 'claim-next', '--request-id', 'silent-hub-001']]) {
      const { code, result } = await cli(directory, [...args, '--token-file', grantFile])
      assert.equal(code, 1)
      assert.equal(result.error.code, 'HUB_UNAVAILABLE', JSON.stringify(result.error))
      assert.match(result.error.message, /cannot reach the one that hosts this project/)
      assert.doesNotMatch(result.error.message, /pardner up|not running|authority/)
    }
    details = { status: 502 }
    const refused = await cli(directory, ['mentions', 'pending', '--token-file', grantFile])
    assert.equal(refused.result.error.message, 'Project authority unavailable; retry this attempt', 'a hub that answered is not called silent')
  }, (req, res) => {
    const board = req.url.endsWith('/automerge/status')
    res.writeHead(board ? 200 : 503, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify(board ? { workspaceId: 'project-one', heads: [] }
      : { code: 'HUB_UNAVAILABLE', error: 'Project authority unavailable; retry this attempt', details }))
  })
})
it('says a client that accepts a request and never answers is slow, not stopped', { timeout: 30000 }, async () => {
  await fixture(async (directory, server, listener) => {
    const { grantFile } = await clientGrant(directory, server)
    const { result } = await cli(directory, ['tasks', '--token-file', grantFile], { timeout: 20000 })
    assert.equal(result.error.code, 'LOCAL_SERVICE_UNAVAILABLE', JSON.stringify(result.error))
    assert.match(result.error.message, /did not answer in time/)
    assert.doesNotMatch(result.error.message, /not running/)
    listener.closeAllConnections()
  }, () => {})
})
it('tells a desktop client grant holder to ask for a new grant when the client refuses it', async () => {
  await fixture(async (directory, server) => {
    const { grantFile, apiBase } = await clientGrant(directory, server)
    const output = await cli(directory, ['tasks', '--token-file', grantFile])
    assert.equal(output.result.error.code, 'AUTH_REQUIRED', JSON.stringify(output.result.error))
    const { message } = output.result.error
    assert.ok(message.includes(`The Pardner desktop client at ${apiBase} refused the grant in ${grantFile}`), message)
    assert.ok(message.includes(`pardner client agent-grant --project project-one --output-file ${grantFile}`), message)
    assert.doesNotMatch(message, /--data/)
  })
})
it('returns the operation ID when a write reply is lost, and a retry with it applies the write once', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'pardner-lost-reply-'))
  const service = await startCliService(directory, { actors: [['builder', 'agent']] })
  // Forwards every request to the service, but closes the connection instead of returning the first write's reply.
  let dropped = false
  const proxy = createServer((req, res) => {
    const forward = request(`${service.url}${req.url}`, { method: req.method, headers: { ...req.headers, host: new URL(service.url).host } }, reply => {
      if (req.method === 'POST' && !dropped) {
        dropped = true
        reply.resume()
        reply.once('end', () => req.socket.destroy())
        return
      }
      res.writeHead(reply.statusCode, reply.headers)
      reply.pipe(res)
    })
    req.pipe(forward)
  })
  await new Promise(resolve => proxy.listen(0, '127.0.0.1', resolve))
  const apiBase = service.apiBase.replace(service.url, `http://127.0.0.1:${proxy.address().port}`)
  try {
    const create = ['task', 'create', '--title', 'Written once', ...await agentGrant(directory, 'builder', { apiBase })]
    const lost = await cli(directory, create)
    assert.equal(lost.code, 1)
    assert.equal(dropped, true)
    assert.equal(lost.result.error.code, 'LOCAL_SERVICE_UNAVAILABLE')
    assert.match(lost.result.error.message, /may already have been applied/)
    const { operationId, outcome, recovery } = lost.result.error.details
    assert.ok(operationId)
    assert.equal(outcome, 'unknown')
    assert.equal(recovery, `Retry the same command with --operation-id ${operationId}`)

    const retried = await cli(directory, [...create, '--operation-id', operationId])
    assert.equal(retried.code, 0, retried.stdout + retried.stderr)
    assert.equal(retried.result.replayed, true)
    const tasks = await cli(directory, ['tasks'], { actor: 'builder' })
    assert.deepEqual(tasks.result.tasks.map(task => task.title), ['Written once'])
    assert.equal(tasks.result.tasks[0].id, retried.result.result.taskId)
  } finally {
    await new Promise(resolve => proxy.close(resolve))
    await service.stop()
    await rm(directory, { recursive: true, force: true })
  }
})
it('does not commit when the service is unreachable', async () => {
  await fixture(async (directory, server, listener) => {
    const git = await repository(directory)
    const before = await git('rev-parse', 'HEAD')
    await new Promise(resolve => listener.close(resolve))
    const { grantFile } = await clientGrant(directory, server)
    const output = await cli(directory, ['--token-file', grantFile, ...commitArgs], { cwd: directory })
    assert.equal(output.code, 1)
    assert.equal(await git('rev-parse', 'HEAD'), before)
  })
})
it('does not commit when the requested task is missing', async () => {
  await fixture(async (directory, server) => {
    const git = await repository(directory)
    const before = await git('rev-parse', 'HEAD')
    const { grantFile } = await clientGrant(directory, server)
    const output = await cli(directory, ['--token-file', grantFile, ...commitArgs], { cwd: directory })
    assert.equal(output.result.error.code, 'NOT_FOUND')
    assert.equal(await git('rev-parse', 'HEAD'), before)
  }, (_req, res) => { res.writeHead(404, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ error: 'Task missing', code: 'NOT_FOUND' })) })
})
it('records a trace and links the actual Git commit through shared operations', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'pardner-commit-'))
  const service = await startCliService(directory, { actors: [['builder', 'agent']] })
  const builder = { actor: 'builder', cwd: directory }
  try {
    const git = await repository(directory)
    const created = await cli(directory, ['task', 'create', '--title', 'Commit work'], builder)
    const taskId = created.result.result.taskId
    const output = await cli(directory, ['commit', '--task', taskId, '--model', 'deterministic-test', '--', '-m', 'Agent work'], builder)
    assert.equal(output.code, 0, output.stdout + output.stderr)
    const hash = await git('rev-parse', 'HEAD')
    assert.equal(output.result.trace.commit.hash, hash)
    assert.equal(output.result.trace.agent.name, 'builder')
    assert.equal(output.result.trace.agent.model, 'deterministic-test')
    const context = await cli(directory, ['show', taskId], builder)
    assert.equal(context.result.evidence[0].hash, hash)
    const record = await cli(directory, ['trace', 'show', hash], builder)
    assert.equal(record.result.trace.commit.hash, hash)
  } finally { await service.stop(); await rm(directory, { recursive: true, force: true }) }
})
it('records what the commit changed when Git stages it during the commit', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'pardner-commit-'))
  const service = await startCliService(directory, { actors: [['builder', 'agent']] })
  const builder = { actor: 'builder', cwd: directory }
  try {
    const git = await repository(directory)
    await git('commit', '-qm', 'Start')
    const created = await cli(directory, ['task', 'create', '--title', 'Commit work'], builder)
    const taskId = created.result.result.taskId
    const commit = async (...args) => {
      const output = await cli(directory, ['commit', '--task', taskId, '--', ...args], builder)
      assert.equal(output.code, 0, output.stdout + output.stderr)
      return output.result.trace.commit.hash
    }
    await writeFile(join(directory, 'work.txt'), 'after\nlater\n')
    const all = await commit('-am', 'Stage tracked changes and commit')
    const amended = await commit('--amend', '-m', 'Reword it')
    const { evidence } = (await cli(directory, ['show', taskId], builder)).result
    for (const hash of [all, amended]) {
      const { trace } = (await cli(directory, ['trace', 'show', hash], builder)).result
      const linked = evidence.find(item => item.hash === hash)
      for (const diff of [trace.diff, linked.diff]) {
        assert.match(diff.stat, /work\.txt/)
        assert.match(diff.shortstat, /1 file changed, 1 insertion/)
      }
    }
  } finally { await service.stop(); await rm(directory, { recursive: true, force: true }) }
})
it('reports partial commit success with recovery details when task linking fails', async () => {
  await fixture(async (directory, server) => {
    const git = await repository(directory)
    const before = await git('rev-parse', 'HEAD')
    const { grantFile } = await clientGrant(directory, server)
    const output = await cli(directory, ['--token-file', grantFile, ...commitArgs], { cwd: directory })
    assert.equal(output.code, 1)
    assert.notEqual(await git('rev-parse', 'HEAD'), before)
    assert.equal(output.result.error.code, 'STORAGE_FAILED')
    assert.equal(output.result.error.details.commitHash, await git('rev-parse', 'HEAD'))
    assert.equal(output.result.error.details.traceRecorded, true)
  }, (req, res) => {
    res.writeHead(req.method === 'GET' ? 200 : 507, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify(req.method === 'GET' ? { task: { id: 'task-one' } } : { code: 'STORAGE_FAILED', error: 'Local save failed' }))
  })
})
