import { useEffect, useRef, useState } from 'react'
import { staleOutcomeNotice } from './attribution.js'

/** The `{ kind, id }` of a task, vein or goal update that sets only its Outcome, else null. */
export function outcomeOnlyUpdate({ type, payload } = {}) {
  const kind = /^(task|vein|goal)\.update$/.exec(type ?? '')?.[1]
  const fields = Object.keys(payload?.updates ?? {})
  return kind && fields.length === 1 && fields[0] === 'outcome' ? { kind, id: payload[`${kind}Id`] } : null
}

// The Activity entries of the operations a refusal reports as the outcome's current writers; null when unreadable.
async function readWriters(request, error) {
  const ids = error.details?.current
  if (!Array.isArray(ids) || !ids.length) return null
  try {
    return (await request(`/automerge/activity?${new URLSearchParams({ operations: ids.join(',') })}`)).entries ?? null
  } catch { return null }
}

/** What a refused Outcome select needs to describe the stored outcome: the record it targeted and its writers. */
export async function readRefusedOutcome(request, error, target) {
  return { error, target, entries: await readWriters(request, error) }
}

/**
 * The `{ heading, detail }` for an Outcome select refused because the outcome changed (`refusal`, from
 * readRefusedOutcome, while `error` is still shown), described from the record on the board. Until an author is
 * named, the writers' entries are read again as the board changes, since a signature or the index may arrive late.
 * Once named, the author stays named while unrelated changes are checked (see staleOutcomeNotice).
 */
export function useStaleOutcomeNotice({ request, refusal, error, doc, actorLabel, valueLabel }) {
  const active = refusal && refusal.error === error ? refusal : null
  const [reread, setReread] = useState(null)
  const [settled, setSettled] = useState(null)
  const entries = reread?.error === error ? reread.entries : active?.entries ?? null
  const record = active ? doc?.[`${active.target.kind}s`]?.[active.target.id] ?? null : null
  const notice = active ? staleOutcomeNotice({
    read: record && { record, revisions: record.revisions, activity: entries, register: `${active.target.kind}Fields` },
    current: error.details?.current,
    attribution: doc?.attribution ?? null,
    settled: settled?.error === error ? settled.by : null,
    actorLabel,
    valueLabel,
  }) : null
  const by = notice?.by ?? null
  useEffect(() => {
    if (by) setSettled(current => (current?.error === error && current.by === by ? current : { error, by }))
  }, [error, by])
  const version = `${doc?.heads?.join(',')}|${doc?.activityPage?.version}`
  const readAt = useRef(null)
  useEffect(() => {
    if (!active || by) return undefined
    // submit read the entries for this refusal against the board it refreshed; read again only once the board moves.
    if (readAt.current?.error !== error) { readAt.current = { error, version }; return undefined }
    if (readAt.current.version === version) return undefined
    readAt.current = { error, version }
    let stale = false
    readWriters(request, error).then(next => { if (!stale && next) setReread({ error, entries: next }) })
    return () => { stale = true }
  }, [request, active, error, by, version])
  return notice
}
