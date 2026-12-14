import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:net'
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { cli } from '../support/cli-resources.js'

// Raw Node and SQLite errors put their own code first: "ENOTDIR: …", "listen EADDRINUSE: …", "file is not a database".
const RAW = /^(E[A-Z]+|ERR_[A-Z_]+|listen E[A-Z]+)\b|file is not a database/

async function scratch(run) {
  const directory = await mkdtemp(join(tmpdir(), 'pardner-cli-errors-'))
  try { await run(directory) } finally { await rm(directory, { recursive: true, force: true }) }
}

test('a damaged client database names the directory and a fresh start, and is left unchanged', async () => {
  await scratch(async directory => {
    const damaged = 'this is not sqlite'.repeat(40)
    await writeFile(join(directory, 'client.sqlite'), damaged)
    await writeFile(join(directory, 'machine-key.pem'), 'key')
    for (const args of [['up', '--output-file', join(directory, 'launch.txt')], ['client', 'serve', '--http-port', '0']]) {
      const { result } = await cli(directory, args)
      assert.equal(result.error.code, 'STORAGE_DAMAGED', `${args[0]}: ${JSON.stringify(result.error)}`)
      assert.doesNotMatch(result.error.message, RAW)
      assert.ok(result.error.message.includes(directory), result.error.message)
      assert.ok(result.error.message.includes(`pardner up --data`), result.error.message)
      assert.equal(result.error.details.cause, 'file is not a database')
    }
    assert.equal(await readFile(join(directory, 'client.sqlite'), 'utf8'), damaged)
  })
})

test('--data naming a regular file says so for client and standalone commands', async () => {
  await scratch(async directory => {
    const file = join(directory, 'plain.txt')
    await writeFile(file, 'x')
    for (const args of [['up', '--output-file', join(directory, 'launch.txt')], ['client', 'status'], ['status'], ['serve', '--http-port', '0', '--ws-port', '0']]) {
      const { result } = await cli(file, args)
      assert.equal(result.error.code, 'NOT_A_DIRECTORY', `${args[0]}: ${JSON.stringify(result.error)}`)
      assert.doesNotMatch(result.error.message, RAW)
      assert.ok(result.error.message.includes(`The data directory ${file} is not a directory`), result.error.message)
      assert.match(result.error.message, /--data/)
      assert.match(result.error.details.cause, /^ENOTDIR/)
    }
    assert.deepEqual(await readdir(directory), ['plain.txt'])
  })
})

test('pardner up and client serve refuse a directory with other files and add nothing to it', async () => {
  await scratch(async directory => {
    await writeFile(join(directory, 'notes.md'), 'mine')
    for (const args of [['up', '--output-file', join(directory, 'launch.txt')], ['client', 'serve', '--http-port', '0']]) {
      const { result } = await cli(directory, args)
      assert.equal(result.error.code, 'INCOMPATIBLE_SCHEMA')
      assert.equal(result.error.message, 'Choose a fresh client directory; existing data is preserved')
      assert.deepEqual(await readdir(directory), ['notes.md'])
    }
  })
})

test('pardner serve on a port another process holds reports PORT_IN_USE with the port', async () => {
  const held = createServer()
  await new Promise(resolve => held.listen(0, '127.0.0.1', resolve))
  const { port } = held.address()
  try {
    for (const ports of [['--http-port', String(port), '--ws-port', '0'], ['--http-port', '0', '--ws-port', String(port)]]) {
      await scratch(async directory => {
        const { result } = await cli(directory, ['serve', ...ports])
        assert.equal(result.error.code, 'PORT_IN_USE', JSON.stringify(result.error))
        assert.doesNotMatch(result.error.message, RAW)
        assert.ok(result.error.message.includes(`Port ${port}`), result.error.message)
        assert.match(result.error.message, /--http-port/)
        assert.match(result.error.message, /--ws-port/)
        assert.match(result.error.details.cause, /EADDRINUSE/)
      })
    }
  } finally { held.close() }
})

test('a failure the CLI does not recognise keeps its own code and text', async () => {
  await scratch(async directory => {
    await mkdir(join(directory, 'connection.json'))
    const { result } = await cli(directory, ['status'])
    assert.equal(result.error.code, 'EISDIR')
    assert.match(result.error.message, /^EISDIR: illegal operation on a directory/)
  })
})
