import { fork } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { once } from 'node:events'

/** How long a request to the project runtime may go unanswered; retrying it keeps its operation identity. */
export const CALL_TIMEOUT_MS = 30000
const START_TIMEOUT_MS = 120000

export class ClientRuntime {
  /**
   * `runtimeOptions` is plain data for the project runtime (tests pass `{ control }` to configure its control pane).
   * `machine` is `{ key, routes }`: the client's machine key as PEM, which goes only over this IPC channel, and the
   * routes other machines dial to reach a hosted project.
   *
   * A start has its own deadline, `startTimeoutMs`, until the runtime reports a first download (#306).
   * The download then has its own progress deadlines, and the start ends when it installs, fails or is stopped.
   * `onStarting(runtime)` receives the runtime before its start finishes, so its owner can stop it;
   * `onFirstDownload(status)` receives each of the download's progress reports.
   */
  static async start(directory, project, runtimeOptions = {}, machine = {}, { startTimeoutMs = START_TIMEOUT_MS, onStarting, onFirstDownload } = {}) {
    const runtime = new ClientRuntime()
    runtime.onFirstDownload = onFirstDownload
    onStarting?.(runtime)
    try {
      runtime.connection = await runtime.call('start', { directory: join(directory, 'projects', project.key), project, runtimeOptions, machine },
        { timeoutMs: startTimeoutMs, start: true })
      return runtime
    } catch (error) { await runtime.stop(); throw error }
  }
  constructor() {
    this.pending = new Map()
    // The control pane's node:sqlite warning would otherwise print on the client's terminal once per project.
    this.child = fork(new URL('./client-runtime-child.js', import.meta.url), [], { execPath: process.execPath, execArgv: ['--disable-warning=ExperimentalWarning'],
      env: Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('PARDNER_'))),
      stdio: ['ignore', 'ignore', 'inherit', 'ipc'] })
    this.child.on('message', ({ id, result, error, event, status }) => {
      if (event === 'hub-route') { this.onHubRoute?.(); return }
      if (event === 'first-download') {
        // A start that is downloading is bounded by the download's own deadlines, and by stop().
        clearTimeout(this.pending.get(this.startId)?.timer)
        this.onFirstDownload?.(status)
        return
      }
      const request = this.pending.get(id)
      if (!request) return
      this.pending.delete(id); clearTimeout(request.timer)
      if (error) request.reject(Object.assign(new Error(error.message), error)); else request.resolve(result)
    })
    const failed = () => {
      this.dead = true
      for (const request of this.pending.values()) { clearTimeout(request.timer); request.reject(Object.assign(new Error('Project runtime unavailable'), { code: 'LOCAL_SERVICE_UNAVAILABLE' })) }
      this.pending.clear()
    }
    this.child.on('error', failed); this.child.on('exit', failed)
  }
  call(method, value, { timeoutMs = CALL_TIMEOUT_MS, start = false } = {}) {
    if (this.dead) return Promise.reject(Object.assign(new Error('Project runtime unavailable'), { code: 'LOCAL_SERVICE_UNAVAILABLE' }))
    const id = randomUUID()
    if (start) this.startId = id
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.pending.delete(id); reject(Object.assign(new Error('Runtime response unknown; retry the same request'), { code: 'RUNTIME_TIMEOUT' })) }, timeoutMs)
      this.pending.set(id, { resolve, reject, timer })
      this.child.send({ id, method, value }, error => { if (error) { clearTimeout(timer); this.pending.delete(id); reject(error) } })
    })
  }
  request(path, body, headers) {
    // Stop waiting for a Control reply without cancelling the child's loopback fetch.
    // Its handler may still be completing an accepted operation and must keep its slot.
    const timeoutMs = path.startsWith('/pardner/control') ? 25000 : CALL_TIMEOUT_MS
    return this.call('request', { path, body, headers }, { timeoutMs })
  }
  /** Ends Control requests that still wait for T3, each with its own answer; a stop always follows. */
  endControl() { if (!this.dead) this.child.send({ method: 'end-control' }, () => {}) }
  stop() {
    this.stopPromise ??= this.shutdown()
    return this.stopPromise
  }
  async shutdown() {
    if (this.dead) return
    const exited = once(this.child, 'exit')
    try { await this.call('stop') } catch { this.child.kill('SIGTERM') }
    const timer = setTimeout(() => this.child.kill('SIGKILL'), 3000)
    try { await exited } finally { clearTimeout(timer) }
  }
}
