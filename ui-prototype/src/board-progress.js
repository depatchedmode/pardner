/** How long a confirmed write waits for the open socket to show it before the page reads the whole board instead. */
const OWN_UPDATE_MS = 2000

/**
 * Which versions of the board (its heads) the open socket has shown this page, so the page knows when its board holds a
 * write without reading the whole board again. The service reports each version in order on one socket, so a board that
 * arrives after version H was reported holds H, also when later changes are already in it.
 */
export function createBoardProgress({ remember = 200, setTimer = setTimeout, clearTimer = clearTimeout } = {}) {
  let live = false, reported = [], shown = [], waiting = []
  // The service repeats a version in many messages; a repeat must not push another version out.
  const keep = versions => [...new Set(versions)].slice(-remember)
  const settle = (waiter, value) => {
    clearTimer(waiter.timer)
    waiting = waiting.filter(other => other !== waiter)
    waiter.resolve(value)
  }
  return {
    /** One message from the socket, after its board (if it holds one) went to the page. */
    received({ doc, status }) {
      live = true
      if (Array.isArray(status?.heads)) reported = keep([...reported, status.heads.join()])
      if (!doc) return
      shown = keep([...shown, ...reported, doc.heads.join()])
      reported = []
      for (const waiter of waiting) if (shown.includes(waiter.version)) settle(waiter, true)
    },
    /** The socket closed: nothing more arrives on it. */
    lost() {
      live = false
      reported = []
      for (const waiter of waiting) settle(waiter, false)
    },
    /** Whether the page's board holds version `heads`, waiting up to `waitMs` for it. False means: read the board. */
    holds(heads, waitMs = OWN_UPDATE_MS) {
      if (!live || !Array.isArray(heads)) return Promise.resolve(false)
      const version = heads.join()
      if (shown.includes(version)) return Promise.resolve(true)
      return new Promise(resolve => {
        const waiter = { version, resolve }
        waiter.timer = setTimer(() => settle(waiter, false), waitMs)
        waiting = [...waiting, waiter]
      })
    },
    /** Whether the socket is open and still hasn't shown version `heads`. */
    behind: heads => live && Array.isArray(heads) && !shown.includes(heads.join()),
  }
}
