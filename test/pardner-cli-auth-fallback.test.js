import { it } from 'node:test'
import assert from 'node:assert/strict'
import { createServer, request } from 'node:http'
import { mkdtemp, realpath, writeFile, readFile, rm, mkdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { cli, startCliService, cliEnvironment, CLI_PATH } from '../support/cli-resources.js'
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
const commitArgs = ['commit', '--task', 'task-one', '--actor', 'builder', '--', '-m', 'Agent work']

it('returns structured auth failures for reads without opening a local store', async () => {
  await fixture(async (directory, server) => {
    for (const args of [['tasks'], ['show', 'task-one'], ['comments', 'task-one'], ['activity']]) {
      const output = await cli(directory, [...args, '--server', server])
      assert.equal(output.code, 1)
      assert.equal(output.result.error.code, 'AUTH_REQUIRED')
      assert.match(output.result.error.message, /rejected a request with no credential/)
      assert.match(output.result.error.message, /no connection\.json/)
    }
  })
})
it('does not fall back on authenticated mutation failures', async () => {
  await fixture(async (directory, server) => {
    const output = await cli(directory, ['comment', 'task-one', 'unsent', '--actor', 'builder', '--server', server])
    assert.equal(output.code, 1)
    assert.equal(output.result.error.code, 'AUTH_REQUIRED')
  })
})
it('reports an unavailable local service for reads and writes without opening storage', async () => {
  await fixture(async (directory, server, listener) => {
    await new Promise(resolve => listener.close(resolve))
    for (const args of [['tasks'], ['comment', 'task-one', 'unsent', '--actor', 'builder']]) {
      const output = await cli(directory, [...args, '--server', server])
      assert.equal(output.result.error.code, 'LOCAL_SERVICE_UNAVAILABLE')
      assert.equal(output.code, 1)
      assert.match(output.result.error.message, /Could not reach the Pardner service/)
      assert.ok(output.result.error.message.includes(server))
      assert.match(output.result.error.message, /no connection\.json/)
      assert.doesNotMatch(output.result.error.message, /sync server/)
    }
    const write = await cli(directory, ['comment', 'task-one', 'unsent', '--actor', 'builder', '--operation-id', 'unsent-001', '--server', server])
    assert.deepEqual(write.result.error.details, { operationId: 'unsent-001' })
  })
})
async function clientGrant(directory, url) {
  const grantFile = join(directory, 'agent-grant.json')
  const apiBase = `${url}/pardner/client/v1/projects/project-one/api`
  await writeFile(grantFile, JSON.stringify({ token: 'agent-token', actorId: 'agent-one', apiBase }))
  return { grantFile, apiBase }
}
it('tells a desktop client grant holder to open the client when it is not running', async () => {
  await fixture(async (directory, server, listener) => {
    await new Promise(resolve => listener.close(resolve))
    const { grantFile, apiBase } = await clientGrant(directory, server)
    for (const args of [['tasks'], ['comment', 'task-one', 'unsent', '--operation-id', 'unsent-001']]) {
      const output = await cli(directory, [...args, '--token-file', grantFile])
      assert.equal(output.result.error.code, 'LOCAL_SERVICE_UNAVAILABLE', JSON.stringify(output.result.error))
      const { message } = output.result.error
      assert.ok(message.includes(`The Pardner desktop client is not running at ${apiBase}`), message)
      assert.match(message, /pardner up/)
      assert.doesNotMatch(message, /pardner serve|connection\.json|--data/)
    }
  })
})
it('says a sandbox blocked the connection, not that the service stopped or that a write may have applied', { timeout: 30000 }, async () => {
  let requests = 0
  await fixture(async (directory, server) => {
    const { grantFile, apiBase } = await clientGrant(directory, server)
    for (const connectError of ['EPERM', 'EACCES']) {
      const env = blockedNetwork(connectError)
      for (const [connection, url] of [[['--server', server, '--actor', 'builder'], server], [['--token-file', grantFile, '--actor', 'builder'], apiBase]]) {
        for (const args of [['status'], ['wait', '--timeout', '1'], ['comment', 'task-one', 'unsent', '--operation-id', 'unsent-001']]) {
          const { code, result } = await cli(directory, [...args, ...connection], { env })
          const { error } = result
          assert.equal(code, 1)
          assert.equal(error.code, 'LOCAL_SERVICE_BLOCKED', JSON.stringify(error))
          assert.ok(error.message.includes(url), error.message)
          assert.match(error.message, /Nothing was sent/)
          assert.doesNotMatch(error.message, /not running|start|pardner up|pardner serve|already have been applied/i)
          assert.deepEqual(error.details, { cause: connectError, ...(args[0] === 'comment' ? { operationId: 'unsent-001' } : {}) })
        }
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
    assert.doesNotMatch(message, /pardner serve|PARDNER_DATA_DIR|--data/)
  })
})
it('returns the operation ID when a write reply is lost, and a retry with it applies the write once', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'pardner-lost-reply-'))
  const data = join(directory, '.pardner')
  const service = await startCliService(data)
  // Forwards every request to the service, but closes the connection instead of returning the first write's reply.
  let dropped = false
  const proxy = createServer((req, res) => {
    const forward = request(`${service.httpUrl}${req.url}`, { method: req.method, headers: { ...req.headers, host: new URL(service.httpUrl).host } }, reply => {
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
  const server = `http://127.0.0.1:${proxy.address().port}`
  try {
    await cli(data, ['actors', 'register', 'builder', '--handle', 'builder', '--kind', 'agent', '--actor', 'builder'])
    const create = ['task', 'create', '--title', 'Written once', '--actor', 'builder', '--server', server]
    const lost = await cli(data, create)
    assert.equal(lost.code, 1)
    assert.equal(dropped, true)
    assert.equal(lost.result.error.code, 'LOCAL_SERVICE_UNAVAILABLE')
    assert.match(lost.result.error.message, /may already have been applied/)
    const { operationId, outcome, recovery } = lost.result.error.details
    assert.ok(operationId)
    assert.equal(outcome, 'unknown')
    assert.equal(recovery, `Retry the same command with --operation-id ${operationId}`)

    const retried = await cli(data, [...create, '--operation-id', operationId])
    assert.equal(retried.code, 0, retried.stdout + retried.stderr)
    assert.equal(retried.result.replayed, true)
    const tasks = await cli(data, ['tasks'])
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
    const output = await cli(directory, ['--server', server, ...commitArgs], { cwd: directory })
    assert.equal(output.code, 1)
    assert.equal(await git('rev-parse', 'HEAD'), before)
  })
})
it('does not commit when the requested task is missing', async () => {
  await fixture(async (directory, server) => {
    const git = await repository(directory)
    const before = await git('rev-parse', 'HEAD')
    const output = await cli(directory, ['--server', server, ...commitArgs], { cwd: directory })
    assert.equal(output.result.error.code, 'NOT_FOUND')
    assert.equal(await git('rev-parse', 'HEAD'), before)
  }, (_req, res) => { res.writeHead(404, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ error: 'Task missing', code: 'NOT_FOUND' })) })
})
async function run(args, { cwd, env } = {}) {
  try {
    const output = await exec(process.execPath, [CLI_PATH, ...args], { cwd, env: cliEnvironment(env) })
    return { code: 0, result: JSON.parse(output.stdout) }
  } catch (error) {
    if (!error.stdout) throw error
    return { code: error.code ?? 1, result: JSON.parse(error.stdout) }
  }
}

it('names a missing connection.json before an unauthenticated request', async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'pardner-no-connection-')))
  const requests = []
  const server = createServer((req, res) => {
    requests.push(req.url)
    res.writeHead(401, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ error: 'Unauthorized', code: 'AUTH_REQUIRED' }))
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const port = String(server.address().port)
  const url = `http://127.0.0.1:${port}`
  try {
    const data = join(root, '.pardner')
    const output = await run(['status'], { cwd: root, env: { PARDNER_HTTP_PORT: port } })
    assert.equal(output.code, 1)
    assert.equal(output.result.error.code, 'NO_CONNECTION')
    assert.ok(output.result.error.message.includes(`No connection.json in ${data}`), output.result.error.message)
    assert.match(output.result.error.message, /--data/)
    assert.match(output.result.error.message, /PARDNER_DATA_DIR/)
    assert.match(output.result.error.message, /pardner serve/)
    assert.match(output.result.error.message, /separate workspace/)
    assert.equal(requests.length, 0)

    const missing = join(root, 'missing-dir')
    const gone = await run(['tasks'], { cwd: root, env: { PARDNER_DATA_DIR: missing, PARDNER_HTTP_PORT: port } })
    assert.equal(gone.result.error.code, 'NO_CONNECTION')
    assert.ok(gone.result.error.message.includes(`No connection.json in ${missing}`), gone.result.error.message)
    assert.equal(requests.length, 0)

    await mkdir(data, { recursive: true })
    await writeFile(join(data, 'connection.json'), JSON.stringify({ httpUrl: url, token: 'test-token' }))
    const rejected = await run(['status', '--data', data], { cwd: root })
    assert.equal(rejected.result.error.code, 'AUTH_REQUIRED')
    assert.match(rejected.result.error.message, /credential in connection\.json/)
    assert.ok(rejected.result.error.message.includes(data), rejected.result.error.message)
    assert.ok(rejected.result.error.message.includes(url))
    assert.equal(requests.length, 1)

    await new Promise(resolve => server.close(() => resolve()))
    const stopped = await run(['status', '--data', data], { cwd: root })
    assert.equal(stopped.result.error.code, 'LOCAL_SERVICE_UNAVAILABLE')
    assert.ok(stopped.result.error.message.includes(`Could not reach the Pardner service at ${url}`), stopped.result.error.message)
    assert.ok(stopped.result.error.message.includes(`connection.json in ${data}`))
    assert.ok(stopped.result.error.message.includes(`pardner serve --data ${data}`))
    assert.doesNotMatch(stopped.result.error.message, /sync server/)
  } finally {
    await new Promise(resolve => server.close(() => resolve()))
    await rm(root, { recursive: true, force: true })
  }
})

it('records a trace and links the actual Git commit through shared operations', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'pardner-commit-'))
  const data = join(directory, '.pardner')
  const service = await startCliService(data)
  try {
    const git = await repository(directory)
    await cli(data, ['actors', 'register', 'builder', '--handle', 'builder', '--kind', 'agent', '--actor', 'builder'])
    const created = await cli(data, ['task', 'create', '--title', 'Commit work', '--actor', 'builder'])
    const taskId = created.result.result.taskId
    const output = await cli(data, ['commit', '--task', taskId, '--actor', 'builder', '--model', 'deterministic-test', '--', '-m', 'Agent work'], { cwd: directory })
    assert.equal(output.code, 0, output.stdout + output.stderr)
    const hash = await git('rev-parse', 'HEAD')
    assert.equal(output.result.trace.commit.hash, hash)
    assert.equal(output.result.trace.agent.name, 'builder')
    assert.equal(output.result.trace.agent.model, 'deterministic-test')
    const context = await cli(data, ['show', taskId])
    assert.equal(context.result.evidence[0].hash, hash)
    const record = await cli(data, ['trace', 'show', hash], { cwd: directory })
    assert.equal(record.result.trace.commit.hash, hash)
  } finally { await service.stop(); await rm(directory, { recursive: true, force: true }) }
})
it('reports partial commit success with recovery details when task linking fails', async () => {
  await fixture(async (directory, server) => {
    const git = await repository(directory)
    const before = await git('rev-parse', 'HEAD')
    const output = await cli(directory, ['--server', server, ...commitArgs], { cwd: directory })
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
