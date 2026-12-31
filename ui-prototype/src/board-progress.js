/** How long a confirmed write waits for the open socket to show it before the page reads the whole board instead. */
const OWN_UPDATE_MS = 2000

/**
 * Which versions of the board (its heads) the open socket has shown this page, so the page knows when its board holds a
 * write without reading the whole board again. The service reports each version in order on one socket, so a board that
 * arrives after version H was reported holds H, also when later changes are already in it.
 */
export function createBoardProgress({ remember = 200, setTimer = setTimeout, clearTimer = clearTimeout } = {}) {
  let live = false, late = false, reported = [], shown = [], waiting = []
  // The service repeats a version in many messages; a repeat must not push another version out.
  const keep = versions => [...new Set(versions)].slice(-remember)
  const shows = heads => Array.isArray(heads) && shown.includes(heads.join())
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
      live = late = false
      reported = []
      for (const waiter of waiting) settle(waiter, false)
    },
    /** Whether the page's board holds version `heads`, waiting up to `waitMs` for it. False means: read the board. */
    holds(heads, waitMs = OWN_UPDATE_MS) {
      late = false
      if (!live || !Array.isArray(heads)) return Promise.resolve(false)
      if (shows(heads)) return Promise.resolve(true)
      return new Promise(resolve => {
        const waiter = { version: heads.join(), resolve }
        waiter.timer = setTimer(() => { late = true; settle(waiter, false) }, waitMs)
        waiting = [...waiting, waiter]
      })
    },
    /** Whether the page was shown version `heads`. */
    shows,
    /**
     * Whether the open socket stopped working: a write waited for it in vain, and it still has shown neither that
     * write's version nor `read`, the version the page read instead. A socket opened after the write can start later.
     */
    behind: (heads, read) => late && !shows(heads) && !shows(read),
  }
}
