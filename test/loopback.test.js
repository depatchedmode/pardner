import test from 'node:test'
import assert from 'node:assert/strict'
import { isLoopback } from '../lib/loopback.js'

test('only loopback addresses count as this computer', () => {
  for (const address of ['127.0.0.1', '127.8.9.10', '::ffff:127.0.0.1', '::1', '[::1]', 'localhost']) assert.equal(isLoopback(address), true, address)
  for (const address of ['', undefined, '192.168.1.5', '127.evil.example', '::ffff:192.168.1.5']) assert.equal(isLoopback(address), false, String(address))
})
