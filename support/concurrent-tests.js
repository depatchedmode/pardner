import { describe, it } from 'node:test'

/**
 * A stand-in for `it` whose tests run up to `concurrency` at a time, in one suite called `name`, after the file's own
 * `it` tests have finished. For tests that mostly wait. Leave a test on `it` when it changes something the others
 * share (a prototype, a timer, `process`, `console`) or needs a fixed port.
 */
export function concurrentTests(name, concurrency) {
  const tests = []
  // Registered once the test file's module body has run, so the suite has every test before it starts.
  queueMicrotask(() => describe(name, { concurrency }, () => { for (const test of tests) it(...test) }))
  return (...test) => { tests.push(test) }
}
