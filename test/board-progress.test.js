import assert from 'node:assert/strict'
import { it } from 'node:test'
import { createBoardProgress } from '../ui-prototype/src/board-progress.js'

const status = (...heads) => ({ type: 'sync-status', status: { heads } })
const board = (...heads) => ({ type: 'document-update', doc: { heads }, status: { heads } })
const pending = Symbol('pending')
const now = promise => Promise.race([promise, new Promise(resolve => setImmediate(resolve, pending))])

it('knows a write is on the board once a board at or after its version arrived', async () => {
  const progress = createBoardProgress()
  progress.received(board('a'))
  assert.equal(await now(progress.holds(['a'], 1000)), true, 'a replayed write the board already shows')

  const exact = progress.holds(['b'], 1000)
  progress.received(status('b'))
  assert.equal(await now(exact), pending, 'a status alone shows nothing')
  progress.received(board('b'))
  assert.equal(await now(exact), true)

  const passed = progress.holds(['c'], 1000)
  for (const message of [status('c'), status('d'), board('d')]) progress.received(message)
  assert.equal(await now(passed), true, 'one board can bring several versions')
  progress.received(board('e'))
  assert.equal(await now(progress.holds(['c'], 1000)), true, 'the answer can come after a later board')
})

it('does not take an older board for the write, and gives up when none comes', async () => {
  let expire
  const progress = createBoardProgress({ setTimer: run => { expire = run }, clearTimer() {} })
  progress.received(board('a'))
  const write = progress.holds(['c'], 1000)
  progress.received(status('b'))
  progress.received(board('b'))
  assert.equal(await now(write), pending)
  expire()
  assert.equal(await write, false)
  assert.equal(progress.behind(['c']), true, 'the open socket has stopped working')
  progress.received(board('c'))
  assert.equal(progress.behind(['c']), false, 'it was only slow')
  progress.lost()
  assert.equal(progress.behind(['d']), false, 'a closed one is already being replaced')
})

it('does not blame a new socket that starts from a later version', async () => {
  let expire
  const progress = createBoardProgress({ setTimer: run => { expire = run }, clearTimer() {} })
  progress.received(board('a'))
  const closed = progress.holds(['b'], 1000)
  progress.lost()
  assert.equal(await closed, false)
  progress.received(board('c'))
  assert.equal(progress.behind(['b']), false, 'the write never waited for this socket')

  const late = progress.holds(['b'], 1000)
  expire()
  assert.equal(await late, false)
  assert.equal(progress.behind(['b'], ['c']), false, 'the page read the version this socket already shows')
  assert.equal(progress.behind(['b'], ['d']), true)
})

it('asks for a whole board when the socket is not open, closes, or the answer names no version', async () => {
  const progress = createBoardProgress()
  assert.equal(await now(progress.holds(['a'], 1000)), false, 'nothing received yet')
  progress.received(board('a'))
  assert.equal(await now(progress.holds(undefined, 1000)), false)
  const write = progress.holds(['b'], 1000)
  progress.received(status('b'))
  progress.lost()
  assert.equal(await write, false)
  assert.equal(await now(progress.holds(['a'], 1000)), false)
  // Only versions reported on the same socket are known to come before its next board.
  progress.received(board('x'))
  const later = progress.holds(['b'], 5)
  assert.equal(await later, false)
})

it('remembers a bounded number of versions', async () => {
  const progress = createBoardProgress({ remember: 3 })
  for (const head of 'abcdef') progress.received(board(head))
  assert.equal(await now(progress.holds(['d'], 1000)), true)
  assert.equal(await now(progress.holds(['f'], 1000)), true)
  assert.equal(await progress.holds(['a'], 1), false)

  progress.received(status('mine'))
  for (let i = 0; i < 5; i++) progress.received(status('later'))
  progress.received(board('later'))
  assert.equal(await now(progress.holds(['mine'], 1000)), true, 'repeats of one version do not push out another')
})
