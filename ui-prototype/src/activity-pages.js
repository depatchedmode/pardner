import { useCallback, useEffect, useRef, useState } from 'react'

const empty = { entries: [], total: 0, cursor: null }

export function useActivityPages(request, { query, version, active }) {
  const [page, setPage] = useState(null)
  const [failure, setFailure] = useState(null)
  const [loadingOlder, setLoadingOlder] = useState(false)
  const latest = useRef(null)
  const session = useRef(null)
  const read = useCallback(cursor => request(`/automerge/activity?${query}${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`), [request, query])

  const drain = useCallback(async scope => {
    if (scope.running) return
    scope.running = true
    try {
      // Versions can supersede queued refreshes, but never interrupt a cursor chain.
      while (session.current === scope && (scope.older || scope.refresh)) {
        const older = scope.older
        const previous = latest.current?.query === scope.query ? latest.current : empty
        scope.older = null
        if (!older) scope.refresh = false
        setFailure(null)
        try {
          const depth = previous.entries.length + (older ? 1 : 0)
          const readDepth = async cursor => {
            let next = await scope.read(cursor)
            const entries = cursor ? [...previous.entries, ...next.entries] : [...next.entries]
            while (entries.length < depth && next.cursor && session.current === scope) {
              next = await scope.read(next.cursor)
              entries.push(...next.entries)
            }
            return { ...next, entries, query: scope.query }
          }
          let next
          try { next = await readDepth(older ? previous.cursor : null) } catch (error) {
            if (error.code !== 'ACTIVITY_CURSOR_EXPIRED') throw error
            if (session.current !== scope) return
            next = await readDepth(null)
          }
          if (session.current !== scope) return
          // A cold or recovering index cannot replace a previously loaded cut with an empty result.
          const published = next.refreshing && previous !== empty ? { ...previous, refreshing: true }
            : next
          const firstOlder = published.entries[previous.entries.length]
          if (older && firstOlder) older.onLoaded?.(firstOlder.id)
          latest.current = published
          setPage(published)
        } catch (error) {
          if (session.current === scope) setFailure(error)
        } finally {
          if (older && session.current === scope) {
            scope.loadingOlder = false
            setLoadingOlder(false)
          }
        }
      }
    } finally { scope.running = false }
  }, [])

  useEffect(() => {
    setLoadingOlder(false)
    if (!active) return
    const scope = { query, read, running: false, refresh: false, older: null, loadingOlder: false }
    session.current = scope
    return () => { session.current = null }
  }, [active, query, read])

  useEffect(() => {
    const scope = session.current
    if (!scope) return
    scope.refresh = true
    void drain(scope)
  }, [active, query, read, version, drain])

  const visible = page?.query === query ? page : empty
  const older = onLoaded => {
    const scope = session.current
    if (!scope || scope.query !== query || !visible.cursor || scope.loadingOlder) return
    scope.loadingOlder = true
    scope.older = { onLoaded }
    setLoadingOlder(true)
    void drain(scope)
  }
  const retry = () => {
    const scope = session.current
    if (!scope) return
    scope.refresh = true
    void drain(scope)
  }
  return { ...visible, older, failure, retry, loading: page?.query !== query && !failure, loadingOlder }
}
