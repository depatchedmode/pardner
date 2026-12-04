import { execFileSync } from 'node:child_process'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { it } from 'node:test'
import assert from 'node:assert/strict'
import { createTrace } from '../lib/agent-trace.js'
import { cleanupTempDir, createTempDir, withStartedServer } from '../support/resources.js'

function repository(root, name, remote) {
  const path = join(root, name)
  mkdirSync(path)
  execFileSync('git', ['init'], { cwd: path, stdio: 'pipe' })
  execFileSync('git', ['remote', 'add', 'origin', remote], { cwd: path, stdio: 'pipe' })
  return path
}

it('keeps authenticated repository metadata reads inside the server repository', async () => {
  const root = createTempDir('pardner-repository-metadata-')
  try {
    const allowed = repository(root, 'allowed', 'https://github.com/example/allowed.git')
    const foreign = repository(root, 'foreign', 'https://github.com/example/foreign.git')
    const allowedHash = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'
    const foreignHash = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb'
    createTrace({ repoPath: allowed, commitHash: allowedHash, commitMessage: 'Allowed', commitAuthor: 'Allowed Actor',
      agent: 'allowed-agent', model: 'allowed-model', sessionKey: 'allowed-session', taskId: 'allowed-task',
      diffStats: { stat: 'allowed stat', shortstat: 'allowed shortstat' } })
    createTrace({ repoPath: foreign, commitHash: foreignHash, commitMessage: 'Foreign', commitAuthor: 'Foreign Actor',
      agent: 'foreign-agent', model: 'foreign-model', sessionKey: 'foreign-session', taskId: 'foreign-task' })

    await withStartedServer({ repositoryPath: allowed }, async server => {
      const request = async path => {
        const response = await fetch(`http://127.0.0.1:${server.httpPort}${path}`, {
          headers: { Authorization: 'Bearer test-token', Connection: 'close' },
        })
        return { status: response.status, body: await response.json() }
      }
      const rejected = { status: 400, body: {
        code: 'INVALID_ARGUMENT',
        error: 'Repository selection is not supported',
      } }
      const selections = [
        `?repoPath=${encodeURIComponent(foreign)}`,
        `?repoPath%5B%5D=${encodeURIComponent(foreign)}`,
        `?repoPath=${encodeURIComponent(foreign)}&repoPath=${encodeURIComponent(allowed)}`,
      ]

      for (const selection of selections) {
        assert.deepEqual(await request(`/automerge/trace/${foreignHash}${selection}`), rejected)
        assert.deepEqual(await request(`/automerge/github-remote${selection}`), rejected)
      }
      assert.deepEqual(await request(`/automerge/trace/${foreignHash}`), {
        status: 404,
        body: { error: 'Trace not found for this commit' },
      })

      const trace = await request(`/automerge/trace/${allowedHash}`)
      assert.equal(trace.status, 200)
      assert.equal(typeof trace.body.trace.timestamp, 'string')
      assert.deepEqual(trace.body.trace, {
        version: 1,
        timestamp: trace.body.trace.timestamp,
        commit: { hash: allowedHash, message: 'Allowed', author: 'Allowed Actor' },
        agent: { name: 'allowed-agent', model: 'allowed-model' },
        task: 'allowed-task',
        diff: { stat: 'allowed stat', shortstat: 'allowed shortstat' },
      })
      assert.equal(trace.body.githubUrl, `https://github.com/example/allowed/commit/${allowedHash}`)
      assert.equal(Object.hasOwn(trace.body.trace.agent, 'sessionKey'), false)

      const remote = await request('/automerge/github-remote')
      assert.deepEqual(remote, { status: 200, body: {
        success: true,
        githubUrl: 'https://github.com/example/allowed',
        repo: 'example/allowed',
      } })
    })
  } finally {
    cleanupTempDir(root)
  }
})
