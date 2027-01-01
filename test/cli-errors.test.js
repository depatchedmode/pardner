import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:net'
import { mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises'
import { createServer as createHttpServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { ImmutableString } from '@automerge/automerge'
import { CLIENT_API } from '../lib/sync-protocol.js'
import { canonical } from '../lib/workspace-rules.js'
import { cli } from '../support/cli-resources.js'
import { agentGrant } from '../support/client-front.js'

// Raw Node and SQLite errors put their own code first: "ENOTDIR: …", "listen EADDRINUSE: …", "file is not a database".
const RAW = /^(E[A-Z]+|ERR_[A-Z_]+|listen E[A-Z]+)\b|file is not a database/

async function scratch(run) {
  const directory = await realpath(await mkdtemp(join(tmpdir(), 'pardner-cli-errors-')))
  try { await run(directory) } finally { await rm(directory, { recursive: true, force: true }) }
}

test('a damaged client database names the directory and a fresh start, and is left unchanged', async () => {
  await scratch(async directory => {
    const damaged = 'this is not sqlite'.repeat(40)
    await writeFile(join(directory, 'client.sqlite'), damaged)
    await writeFile(join(directory, 'machine-key.pem'), 'key')
    for (const args of [['up', '--output-file', join(directory, 'launch.txt')], ['client', 'serve', '--http-port', '0']]) {
      const { result } = await cli(directory, args, { env: { HOME: directory } })
      assert.equal(result.error.code, 'STORAGE_DAMAGED', `${args[0]}: ${JSON.stringify(result.error)}`)
      assert.doesNotMatch(result.error.message, RAW)
      assert.ok(result.error.message.includes(directory), result.error.message)
      assert.ok(result.error.message.includes(`pardner up --data`), result.error.message)
      assert.equal(result.error.details.cause, 'file is not a database')
    }
    assert.equal(await readFile(join(directory, 'client.sqlite'), 'utf8'), damaged)
  })
})

test('--data naming a regular file says so for client commands', async () => {
  await scratch(async directory => {
    const file = join(directory, 'plain.txt')
    await writeFile(file, 'x')
    for (const args of [['up', '--output-file', join(directory, 'launch.txt')], ['client', 'status'], ['client', 'serve', '--http-port', '0']]) {
      const { result } = await cli(file, args, { env: { HOME: directory } })
      assert.equal(result.error.code, 'NOT_A_DIRECTORY', `${args[0]}: ${JSON.stringify(result.error)}`)
      assert.doesNotMatch(result.error.message, RAW)
      assert.ok(result.error.message.includes(`The data directory ${file} is not a directory`), result.error.message)
      assert.match(result.error.message, /--data/)
      assert.match(result.error.details.cause, /^ENOTDIR/)
    }
    assert.deepEqual(await readdir(directory), ['plain.txt'])
  })
})

test('a path below a valid data directory that runs through a file is named, without --data advice', async () => {
  await scratch(async directory => {
    await writeFile(join(directory, 'subdir'), 'a file, not a folder')
    const { result } = await cli(directory, ['tasks', '--token-file', 'subdir/token'], { cwd: directory })
    assert.equal(result.error.code, 'NOT_A_DIRECTORY', JSON.stringify(result.error))
    assert.doesNotMatch(result.error.message, RAW)
    assert.ok(result.error.message.includes(join(directory, 'subdir', 'token')), result.error.message)
    assert.doesNotMatch(result.error.message, /data directory|--data/)
    assert.match(result.error.details.cause, /^ENOTDIR/)
  })
})

test('pardner up and client serve refuse a directory with other files and add nothing to it', async () => {
  await scratch(async directory => {
    await writeFile(join(directory, 'notes.md'), 'mine')
    for (const args of [['up', '--output-file', join(directory, 'launch.txt')], ['client', 'serve', '--http-port', '0']]) {
      const { result } = await cli(directory, args, { env: { HOME: directory } })
      assert.equal(result.error.code, 'INCOMPATIBLE_SCHEMA')
      assert.equal(result.error.message, 'Choose a fresh client directory; existing data is preserved')
      assert.deepEqual(await readdir(directory), ['notes.md'])
    }
  })
})

test('a port another process holds is reported with the port, and nothing is left running', async () => {
  const held = createServer()
  await new Promise(resolve => held.listen(0, '127.0.0.1', resolve))
  const { port } = held.address()
  try {
    for (const args of [['up', '--output-file', 'launch.txt'], ['client', 'serve']]) {
      await scratch(async directory => {
        const { result } = await cli(directory, [...args, '--http-port', String(port)], { env: { HOME: directory }, cwd: directory })
        assert.equal(result.error.code, 'PORT_IN_USE', JSON.stringify(result.error))
        assert.equal(result.error.message, `Port ${port} is in use by another process; choose another --http-port`)
        assert.ok(!(await readdir(directory)).includes('client-connection.json'))
      })
    }
  } finally { held.close() }
})

test('an empty command is unknown, and does not open Pardner', async () => {
  await scratch(async directory => {
    const { result } = await cli(directory, ['', '--output-file', 'launch.txt', '--http-port', '0'], { env: { HOME: directory }, cwd: directory })
    assert.match(result.error.message, /^Unknown command/)
    assert.deepEqual(await readdir(directory), [])
  })
})

test('a failure the CLI does not recognise keeps its own code and text', async () => {
  await scratch(async directory => {
    const { result } = await cli(directory, ['status', '--token-file', directory])
    assert.equal(result.error.code, 'EISDIR')
    assert.match(result.error.message, /^EISDIR: illegal operation on a directory/)
  })
})

// Agents run the CLI constantly, and loading Automerge or the client service takes longer than most commands do.
const REFUSE_HEAVY = `import { registerHooks } from 'node:module'
registerHooks({ resolve(specifier, context, next) {
  if (/^@automerge|^(express|ws|undici)$|client-service\\.js$/.test(specifier)) throw new Error('The CLI loaded ' + specifier)
  return next(specifier, context)
} })`

test('a command that calls a running service, and an explained error, load neither Automerge nor the client service', async () => {
  const reach = { actors: [{ id: 'bob', handle: 'bob', displayName: 'Bob' }], observedAt: Date.now() }
  const server = createHttpServer((request, response) => {
    response.setHeader('Content-Type', 'application/json')
    response.end(JSON.stringify(request.method === 'POST' ? { result: { commentId: 'comment-1', mentionIds: [] } } : reach))
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  try {
    await scratch(async directory => {
      const preload = join(directory, 'refuse-heavy.mjs')
      await writeFile(preload, REFUSE_HEAVY)
      const run = async (data, args) => (await cli(data, args, { env: { HOME: directory, NODE_OPTIONS: `--import=${pathToFileURL(preload)}` } })).result
      const grant = await agentGrant(directory, 'bob', { apiBase: `http://127.0.0.1:${server.address().port}${CLIENT_API}/projects/project-1/api` })
      const saved = await run(directory, ['comment', 'task-1', 'For @nobody', ...grant])
      assert.equal(saved.success, true, JSON.stringify(saved.error))
      assert.equal(saved.warnings?.[0].code, 'MENTION_UNMATCHED')
      const { error } = await run(preload, ['client', 'status'])
      assert.equal(error?.code, 'NOT_A_DIRECTORY', JSON.stringify(error))
      // Starting the service does load it, so the preload would have caught either.
      assert.match((await run(directory, ['client', 'serve'])).error.message, /^The CLI loaded .*client-service\.js$/)
    })
  } finally { server.close() }
})

test('canonical JSON reads Automerge’s text objects as text, though it does not load Automerge', () => {
  assert.equal(canonical({ b: new ImmutableString('text'), a: ['text', 1] }), '{"a":["text",1],"b":"text"}')
})
