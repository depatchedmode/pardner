/**
 * Calls `ask` every `ms`, and with `now` at once too, but never again before its last promise has settled: a browser
 * allows few connections, and a project that is stuck would soon hold them all. A turn that came while it waited is taken
 * as soon as it is answered, so a slow project is asked about as often as it can answer. After a failure, which goes to
 * `failed`, the next turn is soon enough: a silent project then leaves its connection free for a while. Returns what
 * stops it.
 */
export function startPoll(ms, ask, failed, { now = false } = {}) {
  let asking = false, due = false, stopped = false
  const look = () => {
    due = asking
    if (asking) return
    asking = true
    void ask().catch(error => { due = false; failed(error) }).finally(() => {
      asking = false
      if (due && !stopped) look()
    })
  }
  if (now) look()
  const timer = setInterval(look, ms)
  return () => { stopped = true; clearInterval(timer) }
}
