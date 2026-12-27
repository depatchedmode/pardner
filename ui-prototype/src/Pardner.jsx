import { startTransition, Fragment, cloneElement, memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { OUTCOMES, STATE_LABELS as LABELS, WORK_STATES } from '@pardner/domain-vocab'
import { Tabs, TabsList, TabsPanel, TabsTab } from '@ui-sdk/react/tabs'
import { Dialog, DialogContent } from '@ui-sdk/react/dialog'
import ActorMarkdown from './ActorMarkdown.jsx'
import Chevron from './Chevron.jsx'
import './pardner.css'
import { boardIds, createOperationId } from './operation-id.js'
import { createConnection, loadConfiguration, websocketUrl } from './connection.js'
import { AgentSetupDialog, TaskAgentRuns } from './ControlPane.jsx'
import ClientApp from './ClientApp.jsx'
import { AvatarStack } from './Avatar.jsx'
import RecordConflicts from './RecordConflicts.jsx'
import { disputedOutcomeText } from './record-conflicts.js'
import { BoardStatus, PendingReplication } from './BoardStatus.jsx'
import { isNewComment, newReceipts } from './comments.js'
import { mentionHint, unmatchedHandles } from './mentions.js'
import { describeEvent, sortEvents, table } from './events.js'
import { boardData, dictionary } from './board-data.js'
import { openRequests, verdictReason, verdictsDue } from '../../shared/requests.js'
import RequestEntry, { entryPlace, requestFocusTarget } from './RequestEntry.jsx'
import { emptyFields, unreadableLines } from './unreadable.js'
import { useActivityPages } from './activity-pages.js'
import { activityRows, alternativeChangedBySomeoneElse, authorshipNote, changedBySomeoneElse, describeChange, describeRecord, emptyReview, newerAuthors, reviewNotice, rootAuthorshipNote, signerLine, staleOutcomeNotice } from './attribution.js'

const OutcomeOptions = () => <><option value="">No outcome</option>{OUTCOMES.map(value =>
  <option key={value} value={value}>{LABELS[value]}</option>)}</>
const openTodoLabel = count => `${count} open ${count === 1 ? 'to-do' : 'to-dos'}`
const actorName = (actors, id) => actors[id]?.displayName || actors[id]?.handle || id
const ACTIVITY_SHOWS = [
  ['changes', 'All changes'], ['review', 'Needs review'], ['work', 'Assignments, to-dos and outcomes'], ['comments', 'Comments'],
  ['commits', 'Commits and branches'], ['plans', 'Goals and veins'], ['members', 'People and machines'], ['actors', 'Actors registered'], ['reads', 'Read receipts'],
]
const ACTIVITY_PAGE = 100
const DRAFT_DEBOUNCE_MS = 150
const PRIORITY_RANK = Object.assign(Object.create(null), { p0: 0, p1: 1, p2: 2, p3: 3 })
const priorityRank = priority => PRIORITY_RANK[priority] ?? 99
// Share the browser's local formatters across rows until the day or time zone changes.
function dateFormats() {
  const format = options => new Intl.DateTimeFormat(undefined, options).format
  const day = { weekday: 'long', month: 'long', day: 'numeric' }
  const medium = format({ dateStyle: 'medium', timeStyle: 'short' })
  return {
    day: format(day),
    dayWithYear: format({ ...day, year: 'numeric' }),
    short: format({ hour: 'numeric', minute: '2-digit' }),
    medium: date => Number.isFinite(date.getTime()) ? medium(date) : 'Time unknown',
    // Match Date.toLocaleString(), including seconds.
    full: format({ year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', second: 'numeric' }),
  }
}
const dayStart = date => new Date(date.getFullYear(), date.getMonth(), date.getDate())
const dayKey = date => Number.isFinite(date.getTime()) ? date.getFullYear() * 10000 + date.getMonth() * 100 + date.getDate() : 'unknown'
const localCalendar = () => `${dayKey(new Date())} ${Intl.DateTimeFormat().resolvedOptions().timeZone}`
function dayHeading(date, now, dates) {
  const days = Math.round((dayStart(now) - dayStart(date)) / 86400000)
  if (days === 0) return 'Today'
  if (days === 1) return 'Yesterday'
  return (date.getFullYear() === now.getFullYear() ? dates.day : dates.dayWithYear)(date)
}
function hasTypedText(target) {
  const typed = target?.tagName === 'TEXTAREA' ||
    (target?.tagName === 'INPUT' && ['', 'text', 'search', 'url', 'email'].includes(target.getAttribute('type') ?? ''))
  return Boolean(typed && target.value.trim() !== '')
}
// Names of the drafts Workspace keeps besides task edits, which are named by their task ID.
const NEW_TASK_DRAFT = 'new-task'
const COMMENT_DRAFTS = 'comments'
const VERDICT_DRAFTS = 'verdicts'
const handoffDraftName = taskId => `handoff:${taskId}`
function RestoredDraft({ children }) {
  return <div className="draft-restored"><p className="muted">Restored your unsaved draft. It isn’t on the board yet.</p>{children}</div>
}

// Match the breakpoint where .side-panel fills the viewport.
const fullWidthPanel = '(width < 840px), (height < 600px)'
function useFullWidthPanel() {
  const [modal, setModal] = useState(() => matchMedia(fullWidthPanel).matches)
  useEffect(() => {
    const query = matchMedia(fullWidthPanel)
    const update = () => setModal(query.matches)
    query.addEventListener('change', update)
    update()
    return () => query.removeEventListener('change', update)
  }, [])
  return modal
}
function TaskPanel({ label, modal, layout, onClose, notice = null, children }) {
  const panel = useRef(null)
  const revealFocus = event => {
    const pane = event.currentTarget
    const target = event.target
    if (!modal || target === pane || !pane.contains(target)) return
    const viewport = target.closest('.task-panel-body') ?? pane
    const bounds = viewport.getBoundingClientRect()
    const item = target.getBoundingClientRect()
    if (item.top < bounds.top || item.bottom > bounds.bottom) {
      target.scrollIntoView({ block: 'nearest', inline: 'nearest' })
    }
  }
  useLayoutEffect(() => {
    if (modal && !panel.current.contains(document.activeElement) && !document.activeElement?.closest('[aria-modal="true"]')) {
      panel.current.focus({ preventScroll: true })
    }
  }, [modal])
  useEffect(() => {
    if (modal) return
    // Escape still closes a desktop panel if a disappearing form briefly leaves focus on the page.
    const escapeFromPage = event => {
      if (event.key !== 'Escape' || event.defaultPrevented || event.isComposing || event.target !== document.body) return
      if (document.querySelector('[aria-modal="true"]:not([hidden])')) return
      event.preventDefault()
      onClose()
    }
    document.addEventListener('keydown', escapeFromPage, true)
    return () => document.removeEventListener('keydown', escapeFromPage, true)
  }, [modal, onClose])
  // Escape in a field holding text keeps the panel open, and says so until focus or typing moves on.
  const [escapeKept, setEscapeKept] = useState(false)
  return <Dialog defaultOpen modal={modal} closeOnOutsidePress={false} onOpenChange={(open, details) => {
    if (open) return
    if (details.reason === 'escape-key' && hasTypedText(details.event?.target)) {
      details.cancel()
      setEscapeKept(true)
    } else onClose()
  }}>
    <DialogContent ref={panel} className="side-panel" data-layout={layout} inline aria-label={label} initialFocus="none" finalFocus="none"
      onFocusCapture={event => { setEscapeKept(false); revealFocus(event) }}
      onKeyDown={event => { if (event.key !== 'Escape') setEscapeKept(false) }}>
      {children}
      {notice}
      <p className="muted escape-note" role="status">{escapeKept && 'Escape doesn’t close the panel while this field has text.'}</p>
    </DialogContent>
  </Dialog>
}
function TaskPanelClose({ onClose, autoFocus }) {
  return <button type="button" className="task-panel-close" aria-label="Close" title="Close" autoFocus={autoFocus} onClick={onClose}>
    <svg viewBox="0 0 16 16" aria-hidden="true" focusable="false">
      <path d="m4 4 8 8M12 4l-8 8" />
    </svg>
  </button>
}
// Task details operations whose errors render above that form's submit button.
const FORM_SLOTS = ['task.update', 'task.handoff', 'todo.add', 'comment.add', 'task.link-issue', 'task.unlink-issue']
const labelActor = (actor) =>
  actor ? `${actor.displayName || actor.handle} · ${actor.kind}` : 'Unassigned'

const REJECTED_WITHOUT_WRITE = [
  'STALE_UPDATE', 'CONFLICT_REQUIRES_RESOLUTION', 'INVALID_ARGUMENT', 'AMBIGUOUS_ACTOR',
  'NOT_FOUND', 'FORBIDDEN', 'ALREADY_COMPLETED', 'REVISION_REQUIRED', 'OPERATION_ID_REUSED',
]
// Refusals the service gives every retry of the same request. The saved request is kept, with the refusal, until the
// person discards it: an integrity conflict means its retry key already names more than one acknowledged request.
const REFUSED_FOR_GOOD = ['OPERATION_INTEGRITY_CONFLICT', 'REVOKED']
const SAVED_REQUEST_ACTIONS = table({
  'task.create': 'Create task', 'task.update': 'Edit', 'task.resolve': 'Resolve a conflict on', 'task.handoff': 'Hand off',
  'task.link-issue': 'Link an issue to', 'task.unlink-issue': 'Unlink an issue from', 'todo.add': 'Assign a to-do on',
  'todo.complete': 'Complete a to-do on', 'comment.add': 'Comment on', 'comment.resolve': 'Keep one version of a comment on',
  'read.mark': 'Mark comments read on', 'goal.update': 'Edit goal', 'goal.resolve': 'Resolve a conflict on goal',
  'vein.update': 'Edit vein', 'vein.resolve': 'Resolve a conflict on vein',
})
/** A saved request in words: what it asks for, on which record as the board names it now, and for whom. */
function savedRequestText({ type, payload }, doc, actors) {
  if (type === 'mention.pickup') {
    const action = payload.action === 'start' ? 'Pick up' : payload.action === 'note' ? 'Add a note to' : 'Step back from'
    return `${action} mention ${payload.mentionId.slice(-10)} · Reported session ${payload.sessionRef.slice(-10)}`
  }
  const record = type === 'task.create' ? payload
    : payload.goalId ? doc.goals[payload.goalId] : payload.veinId ? doc.veins[payload.veinId]
      : doc.tasks[payload.taskId ?? doc.comments[payload.commentId]?.taskId]
  const to = payload.to ? ` to ${actors[payload.to] ? labelActor(actors[payload.to]) : payload.to}` : ''
  return `${SAVED_REQUEST_ACTIONS[type] ?? type} ${record ? `“${record.title}”` : 'a record that isn’t on this board'}${to}`
}
/** The words a person typed into a saved request, labelled as the form that took them labels them. */
function savedRequestWords({ type, payload }) {
  if (outcomeSelectTarget({ type, payload }) && payload.reason) {
    return [{ label: 'Verdict reason you sent', text: payload.reason }]
  }
  const typed = type === 'task.update' ? payload.updates
    : ['task.create', 'comment.add', 'todo.add', 'task.handoff', 'mention.pickup'].includes(type) ? payload : {}
  return [['title', 'Title'], ['description', 'Description'], ['text', type === 'todo.add' ? 'To-do' : 'Comment'], ['message', 'Handoff message'], ['note', 'Pickup note']]
    .filter(([key]) => typeof typed?.[key] === 'string' && typed[key].trim())
    .map(([key, label]) => ({ label: `${label} you sent`, text: typed[key] }))
}
// Shown wherever a refused request can be discarded, so its text can be copied first.
function SavedRequestWords({ request }) {
  const words = request ? savedRequestWords(request) : []
  return words.length > 0 && <div className="saved-request-words">
    {words.map(({ label, text }) => <label key={label}>
      {label}
      <textarea aria-label={label} readOnly value={text} />
    </label>)}
  </div>
}

// Read outcome-only updates from the request so retries after reloading are recognised too.
function outcomeSelectTarget({ type, payload } = {}) {
  const kind = /^(task|vein|goal)\.update$/.exec(type ?? '')?.[1]
  const fields = Object.keys(payload?.updates ?? {})
  return kind && fields.length === 1 && fields[0] === 'outcome' ? { kind, id: payload[`${kind}Id`] } : null
}

// Whether the board holds what a saved create or task edit wrote: the task its stored operation created, or a task
// field that operation still writes. Other requests are confirmed only by their reply.
function landedOnBoard({ type, payload }, stored, tasks) {
  if (type === 'task.create') return Boolean(tasks[stored.taskId])
  const revisions = type === 'task.update' ? tasks[payload.taskId]?.revisions : null
  return Object.keys(payload.updates ?? {}).some(field => revisions?.[field]?.includes(stored.operationId))
}

// The record an Outcome select was refused on, reread whenever the board moves, with the Activity entries of the
// operations that wrote it. `settled` is the Actor its notice has named for this refusal (see staleOutcomeNotice).
function useRefusedOutcome(request, error, target, actor, version) {
  const [read, setRead] = useState(null)
  useEffect(() => {
    if (!target) return undefined
    let stale = false
    const { kind, id } = target
    request(`/automerge/${kind}/${id}/context${kind === 'task' && actor ? `?actor=${encodeURIComponent(actor)}` : ''}`)
      .then(context => {
        if (stale) return
        setRead(current => ({
          error, record: context[kind], revisions: context.revisions, activity: context.revisionActivity ?? null,
          register: 'threadFields', settled: current?.error === error ? current.settled : null,
        }))
      })
      .catch(() => { /* Keep the last reading; without one the notice says only that the outcome changed. */ })
    return () => { stale = true }
  }, [request, error, target, actor, version])
  const current = target && read?.error === error ? read : null
  return { read: current, settle: by => setRead(value => (value?.error === error ? { ...value, settled: by } : value)) }
}

function BoardSelect(props) {
  return <span className="board-select">
    <select {...props} />
    <Chevron />
  </span>
}

function SelectActor({
  actors,
  value,
  onChange,
  label = 'Actor',
  optional = false,
  emptyLabel,
  disabled = false,
}) {
  return (
    <label>
      {label}
      <BoardSelect
        aria-label={label}
        value={value || ''}
        disabled={disabled || undefined}
        onChange={(event) => onChange(event.target.value)}
      >
        <option value="">{emptyLabel || (optional ? 'Unassigned' : 'Choose an Actor')}</option>
        {Object.values(actors).map((actor) => (
          <option key={actor.id} value={actor.id}>
            {labelActor(actor)}
          </option>
        ))}
      </BoardSelect>
    </label>
  )
}
const MarkdownBody = memo(function MarkdownBody({ children, extraPlugins, deliveredMentions, labelFor, assigneeHandle }) {
  return (
    <div className="markdown">
      <ActorMarkdown extraPlugins={extraPlugins} deliveredMentions={deliveredMentions} labelFor={labelFor} assigneeHandle={assigneeHandle}>{children}</ActorMarkdown>
    </div>
  )
})
// Buttons are type="button": the notice can sit inside the form that failed.
// `notice` replaces the server text when an outcome-only update was refused.
function ErrorNotice({ error, retry, discard, refused = null, busy, onDismiss, notice = null }) {
  if (!error) return null
  const follow = notice?.detail ?? (error.code === 'STALE_UPDATE'
    ? 'Your draft is preserved. Review the latest context before making a new edit.'
    : 'Your last confirmed data remains available.')
  return (
    <div className="error" role="alert">
      <strong>{notice?.heading ?? error.message}</strong>
      {(notice || error.code === 'STALE_UPDATE' || !error.preflight) && <p>{follow}</p>}
      <SavedRequestWords request={refused} />
      {(retry || discard || onDismiss) && <div className="actions">
        {retry && <button type="button" aria-disabled={busy} onClick={retry}>Retry saved request</button>}
        {discard && <button type="button" onClick={discard}>Discard saved request</button>}
        {onDismiss && <button type="button" onClick={onDismiss}>Dismiss</button>}
      </div>}
    </div>
  )
}
// Focuses the returned ref's control once it is connected and enabled again,
// after `request()` is called. Used to keep focus off <body> when a control
// unmounts or disables itself while a request runs.
function useRefocus() {
  const ref = useRef(null)
  const wanted = useRef(false)
  useEffect(() => {
    if (!wanted.current) return
    const frame = requestAnimationFrame(() => {
      const active = document.activeElement
      // Only recover lost focus: never take it back from a control the user
      // has moved to while the request was running.
      if (active && active !== document.body && !active.matches('.side-panel')) {
        wanted.current = false
        return
      }
      const element = ref.current
      if (!element?.isConnected || element.disabled) return
      wanted.current = false
      element.focus()
    })
    return () => cancelAnimationFrame(frame)
  })
  return [ref, useCallback(() => { wanted.current = true }, [])]
}
const CURRENT_TITLE = 'As named now: not part of what was signed'

/** A name or title looked up now, marked as current. */
const Current = ({ children }) => <span className="current-label" title={CURRENT_TITLE}>{children}</span>

/** Text parts of a sentence or detail: plain strings, statuses, and names or titles marked as current. */
function renderParts(parts, handlers = {}) {
  return parts.map((part, index) => {
    if (typeof part === 'string') return part
    if (part.status) return <span key={index} className="record-status" data-status={part.status}>{part.label}</span>
    const open = part.subject && handlers[part.subject]
    if (open && !part.missing) {
      return <button key={index} type="button" className={part.current ? 'subject current-label' : 'subject'} title={part.current ? CURRENT_TITLE : undefined}
        {...(part.subject === 'task' ? { 'data-task-id': part.id } : {})} onClick={click => open(click.currentTarget, part.id)}>{part.label}</button>
    }
    return part.current ? <Current key={index}>{part.label}</Current> : part.label
  })
}

function AuthorshipNote({ attribution, changed, author, link }) {
  const note = authorshipNote(attribution, changed, author, link)
  return note && <p className={changed ? 'comment-changed' : 'muted small'} role="note">{note}</p>
}

// One Activity entry as a plain sentence, derived from the change that wrote it (lib/activity.js on the service):
// what it shows is what that change wrote, and its signer line is that change's own verdict. Names and titles are
// looked up now and marked so. Activity passes handlers so subjects become buttons; History passes none and stays
// plain text.
const EventRow = memo(function EventRow({ event: row, lookups, within, onTask, onVein, onGoal, formatTime, ...articleProps }) {
  const { attribution } = lookups
  const { entry } = row
  const description = entry.kind === 'record' ? describeRecord(row, attribution) : entry.kind === 'unrecognised' ? describeChange(row, attribution)
    : describeEvent(entry.shows ?? {}, lookups, { within })
  const signer = signerLine(attribution, entry)
  const when = new Date(row.timestamp || 0)
  // A time a date cannot show is unknown, never a failure of the row.
  const timed = Boolean(row.timestamp) && Number.isFinite(when.getTime())
  const handlers = { task: onTask, vein: onVein, goal: onGoal }
  return (
    <article className="event" {...articleProps}>
      <p className="event-line">
        <strong>{description.actorCurrent ? <Current>{description.actor}</Current> : description.actor}</strong>
        {renderParts(description.parts, handlers)}
      </p>
      {description.detail && <p className="event-detail">{renderParts(description.detailParts ?? [description.detail])}</p>}
      {description.excerpt && <p className="event-detail">{description.excerpt}</p>}
      {signer && <p className="event-signer" data-tone={signer.tone}>{signer.text}</p>}
      {/* A record's own signature covers the record, not this time: it is when a machine wrote it to the board. */}
      {timed ? <time dateTime={when.toISOString()} title={entry.kind === 'record' ? `${lookups.dates.full(when)}: when a machine wrote this record to the board. The record’s signer didn’t sign this time.` : lookups.dates.full(when)}>
        {entry.kind === 'record' ? `Written to the board ${formatTime(when)}` : formatTime(when)}</time> : <time className="muted">Time unknown</time>}
    </article>
  )
})

/** The note Activity and History carry: what is verified, what is the author's description, and what is looked up now. */
const CurrentLegend = () => <p className="muted current-legend">Only the signer line is verified. What an entry says is its author’s description, checked against what the change wrote where Pardner can. Names and titles marked <Current>like this</Current> are as they are now.</p>

export default function Pardner() {
  const [config, setConfig] = useState(null)
  const [failure, setFailure] = useState(null)
  const reload = useCallback(async () => {
    const next = await loadConfiguration()
    setConfig(current => JSON.stringify(current) === JSON.stringify(next) ? current : next)
    setFailure(null)
    return next
  }, [])
  useEffect(() => { reload().catch(setFailure) }, [reload])
  if (!config) return <main className="connection">
    <h1>Pardner</h1>
    <p role="status">{failure ? failure.message : 'Opening your workspace…'}</p>
    {failure && <><p>Check that Pardner is running on your computer. Start it with <code>pardner up</code>, then retry.</p>
      <button onClick={() => reload().catch(setFailure)}>Retry connection</button></>}
  </main>
  if (config.mode === 'client') return <ClientApp config={config} />
  // A standalone service has no human board: people use the local client, which keeps its own projects.
  return <main className="connection">
    <h1>Pardner</h1>
    <p>This is the standalone agent and integration service, for agents and scripts on this computer. It serves no other machine.</p>
    <p>People use the Pardner client: run <code>pardner up</code>. The client keeps its own projects, so this service’s tasks do not appear there.</p>
  </main>
}

/**
 * The board inside the local client. The session cookie authenticates and the
 * author is the signed-in Actor; `session` carries the client's header, presence
 * and callbacks.
 */
export const Workspace = memo(function Workspace({ config, reloadConfiguration, session }) {
  const client = useMemo(() => createConnection(config), [config])
  // The session prop may update with presence or header changes; callbacks read it through this ref.
  const sessionRef = useRef(session)
  const [pickupSession] = useState(() => 'session-' + createOperationId().replaceAll('-', ''))
  // The project grants control to people on this computer.
  const canControl = Boolean(session.canControl)
  sessionRef.current = session
  // Desktop task panels open below the client header so project controls stay reachable.
  const headerRef = useRef(null)
  const mainRef = useRef(null)
  const boardViewport = useRef(null)
  const [headerHeight, setHeaderHeight] = useState(0)
  const [connectionError, setConnectionError] = useState(null)
  const connectionAlert = useRef(null)
  const [doc, setDoc] = useState(null)
  const hasDoc = Boolean(doc)
  useEffect(() => {
    const element = headerRef.current
    if (!element || typeof ResizeObserver !== 'function') return
    const observer = new ResizeObserver(() => setHeaderHeight(Math.ceil(element.getBoundingClientRect().height)))
    observer.observe(element)
    return () => observer.disconnect()
  }, [hasDoc])
  const [status, setStatus] = useState(null)
  const [connected, setConnected] = useState(false)
  const actor = config.actorId
  const [selected, setSelected] = useState(() => client.preferences().selected || null)
  const [creating, setCreating] = useState(false)
  // Every draft (New task, task edits, comments, handoffs, verdicts) is kept in memory and persisted to this tab's
  // sessionStorage under the project and signed-in Actor. Typing writes are debounced and flushed on unmount,
  // pagehide/beforeunload, submit, or clear so keystrokes never trigger full-board re-renders or sync serialization.
  const drafts = useRef(new Map())
  const pendingDraftWrites = useRef(new Map())
  const lastDraftWriteAt = useRef(new Map())
  const readDraft = useCallback(name => drafts.current.has(name)
    ? drafts.current.get(name)
    : client.draft(name), [client])
  // Names of drafts whose latest text is only in memory because this tab's storage refused it.
  const [unkeptDrafts, setUnkeptDrafts] = useState(() => new Set())
  const writeDraftNow = useCallback(name => {
    const timer = pendingDraftWrites.current.get(name)
    if (timer !== undefined) {
      clearTimeout(timer)
      pendingDraftWrites.current.delete(name)
    }
    lastDraftWriteAt.current.set(name, performance.now())
    const draft = drafts.current.get(name)
    let kept = true
    try { client.saveDraft(name, draft) } catch { kept = false }
    setUnkeptDrafts(current => {
      if (current.has(name) !== kept) return current
      const next = new Set(current)
      if (kept) next.delete(name)
      else next.add(name)
      return next
    })
  }, [client])
  const flushDraft = useCallback(name => {
    if (pendingDraftWrites.current.has(name)) writeDraftNow(name)
  }, [writeDraftNow])
  const flushAllDrafts = useCallback(() => {
    for (const name of [...pendingDraftWrites.current.keys()]) writeDraftNow(name)
  }, [writeDraftNow])
  const saveDraft = useCallback((name, draft, { debounceMs = 0 } = {}) => {
    drafts.current.set(name, draft)
    const existing = pendingDraftWrites.current.get(name)
    if (existing !== undefined) {
      clearTimeout(existing)
      pendingDraftWrites.current.delete(name)
    }
    const last = lastDraftWriteAt.current.get(name) ?? -Infinity
    if (debounceMs > 0 && draft !== null && performance.now() - last < debounceMs) {
      pendingDraftWrites.current.set(name, setTimeout(() => writeDraftNow(name), debounceMs))
    } else {
      writeDraftNow(name)
    }
  }, [writeDraftNow])
  useEffect(() => {
    const flush = () => flushAllDrafts()
    const onVisibility = () => { if (document.visibilityState === 'hidden') flushAllDrafts() }
    window.addEventListener('pagehide', flush)
    window.addEventListener('beforeunload', flush)
    document.addEventListener('visibilitychange', onVisibility)
    return () => {
      window.removeEventListener('pagehide', flush)
      window.removeEventListener('beforeunload', flush)
      document.removeEventListener('visibilitychange', onVisibility)
      flushAllDrafts()
    }
  }, [flushAllDrafts])
  const unkeptNotice = unkeptDrafts.size > 0 && <div className="notice warning draft-storage-notice" role="status">
    <p>Your latest draft couldn’t be kept on this device. It stays while this page is open, but reloading or switching
      projects loses it.</p>
  </div>
  const verdictDraftsRef = useRef(null)
  const verdictListenersRef = useRef(new Map())
  const getVerdictMap = useCallback(() => {
    if (!verdictDraftsRef.current) verdictDraftsRef.current = new Map(Object.entries(readDraft(VERDICT_DRAFTS) ?? {}))
    return verdictDraftsRef.current
  }, [readDraft])
  const verdicts = useMemo(() => ({
    get: id => getVerdictMap().get(id) ?? null,
    set: (id, draft, { debounceMs = 0 } = {}) => {
      const map = getVerdictMap()
      if (draft) map.set(id, draft)
      else map.delete(id)
      saveDraft(VERDICT_DRAFTS, map.size ? Object.fromEntries(map) : null, { debounceMs })
      for (const notify of verdictListenersRef.current.get(id) ?? []) notify()
    },
    flush: () => flushDraft(VERDICT_DRAFTS),
    subscribe: (id, listener) => {
      let set = verdictListenersRef.current.get(id)
      if (!set) { set = new Set(); verdictListenersRef.current.set(id, set) }
      set.add(listener)
      return () => {
        set.delete(listener)
        if (set.size === 0) verdictListenersRef.current.delete(id)
      }
    },
  }), [getVerdictMap, saveDraft, flushDraft])
  const [pending, setPending] = useState(() => client.pending())
  const [initialConfirmation] = useState(pending?.confirmed)
  // A request can settle between a native edit and React's input handler. Keep the
  // store stable and consult the last committed request only when writing a draft.
  const pendingCommentRef = useRef(null)
  useLayoutEffect(() => {
    pendingCommentRef.current = pending?.type === 'comment.add' ? pending : null
  }, [pending])
  const commentDraftsRef = useRef(null)
  const getCommentMap = useCallback(() => {
    if (!commentDraftsRef.current) commentDraftsRef.current = new Map(Object.entries(readDraft(COMMENT_DRAFTS) ?? {}))
    return commentDraftsRef.current
  }, [readDraft])
  const commentDraftStore = useMemo(() => ({
    read(taskId) {
      const draft = getCommentMap().get(taskId)
      return draft?.text ?? draft ?? ''
    },
    write: (taskId, text, { debounceMs = DRAFT_DEBOUNCE_MS } = {}) => {
      const map = getCommentMap()
      const pendingComment = pendingCommentRef.current
      // Edits after submission belong to a new draft even if the author retypes
      // the same words. Keep that boundary across project switches and reloads.
      if (!text) map.delete(taskId)
      else if (pendingComment?.payload.taskId === taskId) {
        map.set(taskId, { text, editedAfter: pendingComment.operationId })
      } else map.set(taskId, text)
      saveDraft(COMMENT_DRAFTS, map.size ? Object.fromEntries(map) : null, { debounceMs: text ? debounceMs : 0 })
    },
    flush: () => flushDraft(COMMENT_DRAFTS),
  }), [getCommentMap, saveDraft, flushDraft])
  const newTaskDraftStore = useMemo(() => ({
    read: () => readDraft(NEW_TASK_DRAFT),
    write: (draft, { debounceMs = DRAFT_DEBOUNCE_MS } = {}) => saveDraft(NEW_TASK_DRAFT, draft, { debounceMs }),
    clear: () => saveDraft(NEW_TASK_DRAFT, null),
    flush: () => flushDraft(NEW_TASK_DRAFT),
  }), [readDraft, saveDraft, flushDraft])
  const fullWidth = useFullWidthPanel()
  const panelOpen = Boolean(selected || creating)
  const modalPanel = fullWidth && panelOpen
  const [view, setView] = useState(() => {
    const saved = client.preferences().view
    return saved === 'goals' || saved === 'activity' ? saved : 'board'
  })
  const [todoFilter, setTodoFilter] = useState('')
  const showRequests = Boolean(actor) && todoFilter === actor
  const resetColumns = useRef(false)
  useLayoutEffect(() => {
    if (mainRef.current) mainRef.current.scrollTop = 0
  }, [view])
  useLayoutEffect(() => {
    // Returning from My to-dos and following a vein link both open a new result set.
    if (showRequests) {
      resetColumns.current = true
      return
    }
    if (view === 'board' && resetColumns.current) {
      resetColumns.current = false
      const board = boardViewport.current
      if (!board) return
      board.scrollLeft = 0
      for (const column of board.querySelectorAll('.column')) column.scrollTop = 0
    }
  }, [view, showRequests])
  const [filter, setFilter] = useState(() => client.preferences().filter || '')
  const [stateFilter, setStateFilter] = useState(() => WORK_STATES.includes(client.preferences().stateFilter) ? client.preferences().stateFilter : '')
  const [veinFilter, setVeinFilter] = useState(() => client.preferences().veinFilter || '')
  const [filtersExpanded, setFiltersExpanded] = useState(false)
  const [activityActor, setActivityActor] = useState('')
  const [activityShow, setActivityShow] = useState('changes')
  const [error, setError] = useState(null)
  // { type, taskId, outcomeSelect } of the operation that failed, so its message renders beside that form.
  // outcomeSelect is the { kind, id } an outcome-only update changed.
  const [errorOrigin, setErrorOrigin] = useState(null)
  const [busy, setBusy] = useState(false)
  const [confirmedOperation, setConfirmedOperation] = useState(null)
  const failedCleanup = useRef(null)
  const retryFocus = useRef(null)
  // Where the last Mark done in My to-dos was pressed, so a Retry from the page notice lands back in the list.
  const markedRequest = useRef(null)
  // An old workspace can receive a reply after the user has reopened the project.
  // Store the reply for the current owner, never mutate drafts through a stale workspace.
  const mounted = useRef(false)
  useLayoutEffect(() => {
    mounted.current = true
    return () => { mounted.current = false }
  }, [])
  useLayoutEffect(() => client.onOutcome(outcome => {
    setPending(current => {
      if (!current || current.refusal || current.confirmed) return current
      return !outcome || outcome.operationId === current.operationId ? outcome : current
    })
  }), [client])
  const inflight = useRef(false)
  const docUpdates = useRef(0)
  const statusUpdates = useRef(0)
  const refreshGeneration = useRef(0)
  const [retryGeneration, setRetryGeneration] = useState(0)
  // Focus: the control that opened the current panel ({ taskId } for a card, else
  // the element), and which open has already moved focus to its heading.
  const opener = useRef(null)
  const openCount = useRef(0)
  const headingFocusedFor = useRef(0)
  const newTaskButton = useRef(null)
  const viewNav = useRef(null)
  const panelWasOpen = useRef(false)
  const openPanel = (from, open) => {
    opener.current = from
    openCount.current++
    open()
  }
  const claimHeadingFocus = useCallback(() => {
    if (headingFocusedFor.current === openCount.current) return false
    headingFocusedFor.current = openCount.current
    return true
  }, [])
  useEffect(() => {
    try {
      client.savePreferences({ filter, stateFilter, veinFilter, view, selected })
    } catch (failure) { setError(failure) }
  }, [client, filter, stateFilter, veinFilter, view, selected])
  const onFocusChange = session.onFocusChange
  useEffect(() => { onFocusChange?.(selected ? [selected] : []) }, [onFocusChange, selected])
  const requestedTask = session.requestedTask
  // A task opened from a profile is a new open: focus its heading; closing falls back to New task.
  useEffect(() => {
    if (!requestedTask) return
    opener.current = null
    openCount.current++
    setSelected(requestedTask.taskId)
    setCreating(false)
  }, [requestedTask])
  const onTasks = session.onTasks
  useEffect(() => { if (doc) onTasks?.(doc.tasks) }, [onTasks, doc])
  const request = useCallback(async (path, body) => {
    try { return await client.request(path, body) } catch (failure) {
      if (failure.code === 'AUTH_REQUIRED') sessionRef.current.onAuthLost()
      if (failure.code === 'REVOKED') sessionRef.current.onRemoved?.()
      if (failure.code === 'WORKSPACE_MISMATCH') await reloadConfiguration()
      throw failure
    }
  }, [client, reloadConfiguration])
  const refresh = useCallback(async () => {
    const generation = ++refreshGeneration.current
    const observedDoc = docUpdates.current
    const observedStatus = statusUpdates.current
    const [{ doc: next }, state] = await Promise.all([
      request('/automerge/doc'),
      request('/automerge/status'),
    ])
    if (next.workspaceId !== config.workspaceId) {
      await reloadConfiguration()
      throw Object.assign(new Error('The service workspace changed. Reopening the current workspace.'), { code: 'WORKSPACE_MISMATCH' })
    }
    if (generation !== refreshGeneration.current) return
    if (observedDoc === docUpdates.current) setDoc(boardData(next))
    if (observedStatus === statusUpdates.current) setStatus(state)
  }, [request, config.workspaceId, reloadConfiguration])
  useEffect(() => {
    let stopped = false, socket, timer, openingTimer, attempt = 0, connecting = false
    const schedule = () => {
      clearTimeout(timer)
      timer = setTimeout(connect, Math.min(1000 * 2 ** attempt++, 15000))
    }
    const connect = async () => {
      if (stopped || connecting || socket?.readyState === WebSocket.OPEN) return
      connecting = true
      try {
        const currentConfig = await reloadConfiguration()
        if (stopped || currentConfig.workspaceId !== config.workspaceId) return
        await refresh()
        if (stopped) return
        const { ticket } = await request('/automerge/ws-ticket', {})
        if (stopped) return
        socket = new WebSocket(websocketUrl(currentConfig, location.href, ticket))
        openingTimer = setTimeout(() => socket?.close(), 10000)
        socket.onopen = () => {
          clearTimeout(openingTimer)
          connecting = false
          attempt = 0
          setConnected(true)
          setConnectionError(null)
        }
        socket.onmessage = (event) => {
          if (stopped) return
          try {
            const message = JSON.parse(event.data)
            if (message.doc && message.doc.workspaceId !== config.workspaceId) {
              socket.close()
              void reloadConfiguration().catch(failure => { if (!stopped) setConnectionError(failure) })
              return
            }
            if (message.doc) { docUpdates.current++; setDoc(boardData(message.doc)) }
            if (message.status) { statusUpdates.current++; setStatus(message.status) }
          } catch {
            setConnectionError(new Error('The service sent an unreadable update. Reconnecting…'))
            socket.close()
          }
        }
        socket.onclose = () => {
          clearTimeout(openingTimer)
          connecting = false
          if (stopped) return
          setConnected(false)
          setConnectionError(new Error('Live updates disconnected. Reconnecting automatically.'))
          schedule()
        }
        socket.onerror = () => socket.close()
      } catch (failure) {
        connecting = false
        if (stopped) return
        setConnected(false)
        setConnectionError(failure)
        if (failure.code !== 'AUTH_REQUIRED') schedule()
      }
    }
    const resume = () => {
      if (document.visibilityState === 'hidden') return
      setRetryGeneration(value => value + 1)
    }
    window.addEventListener('online', resume)
    window.addEventListener('focus', resume)
    document.addEventListener('visibilitychange', resume)
    void connect()
    return () => {
      stopped = true
      refreshGeneration.current++
      clearTimeout(timer)
      clearTimeout(openingTimer)
      socket?.close()
      window.removeEventListener('online', resume)
      window.removeEventListener('focus', resume)
      document.removeEventListener('visibilitychange', resume)
    }
  }, [config, refresh, request, reloadConfiguration, retryGeneration])
  useEffect(() => {
    connectionAlert.current?.scrollIntoView({ block: 'nearest' })
  }, [connectionError])
  // Once a panel unmounts, return focus to its opener, else New task, else the current view's button. A request
  // entry's control ({ element, requestIds }) that has gone gives way to the next entry, the previous one or the list.
  useEffect(() => {
    if (panelWasOpen.current && !panelOpen) {
      const from = opener.current
      const card = from?.taskId && document.querySelector(`.task-card[data-task-id="${CSS.escape(from.taskId)}"]`)
      const usable = element => element?.isConnected && !element.disabled && !element.closest('[hidden]')
      const entry = from?.requestIds && (usable(from.element) ? from.element : requestFocusTarget(from.requestIds))
      ;[entry || card || from, newTaskButton.current, viewNav.current?.querySelector('[aria-selected="true"]')].find(usable)?.focus()
    }
    panelWasOpen.current = panelOpen
  }, [panelOpen])
  const activityCardToReveal = useRef(null)
  const selectedLane = selected && doc?.tasks[selected]?.state
  useLayoutEffect(() => {
    const board = boardViewport.current
    if (view !== 'board') return
    const fromActivity = activityCardToReveal.current === selected
    activityCardToReveal.current = null
    if (!board || fullWidth || !selectedLane) return
    const revealSelection = (revealColumn = false) => {
      const card = board.querySelector(`.task-card[data-task-id="${CSS.escape(selected)}"]`)
      if (!card || !board.offsetWidth) return
      // Only a new Activity link should move the column past its sticky heading.
      if (revealColumn) card.scrollIntoView({ block: 'nearest', inline: 'nearest' })
      const viewport = board.getBoundingClientRect()
      const bounds = card.getBoundingClientRect()
      const scale = viewport.width / board.offsetWidth
      const inset = (parseFloat(getComputedStyle(board).scrollPaddingInlineStart) || 0) * scale
      const start = bounds.left - (viewport.left + inset)
      const end = bounds.right - (viewport.right - inset)
      if (start < 0) board.scrollBy({ left: start / scale })
      else if (end > 0) board.scrollBy({ left: end / scale })
    }
    revealSelection(fromActivity)
    // Resizing the split can hide the selection again. Leave manual scrolling
    // alone while the available width and selected lane stay the same.
    if (typeof ResizeObserver !== 'function') return
    let width = board.clientWidth
    const resize = new ResizeObserver(() => {
      if (width === board.clientWidth) return
      width = board.clientWidth
      revealSelection()
    })
    resize.observe(board)
    return () => resize.disconnect()
  }, [fullWidth, selected, selectedLane, view])
  useEffect(() => {
    if (busy || !retryFocus.current) return
    const { button, panel, record, todo, request } = retryFocus.current
    const frame = requestAnimationFrame(() => {
      retryFocus.current = null
      const lost = document.activeElement?.matches('body, .side-panel')
      // A request entry's Mark done that failed stays listed: its notice's Retry takes focus, else the button itself.
      // WebKit may keep focus on the button through a short disable, so focus still there counts as unmoved.
      if (button.isConnected && !button.closest('[hidden]')) {
        if (request && (lost || document.activeElement === button)) (document.querySelector('.error[role="alert"] .actions button') ?? button).focus()
        return
      }
      if (!lost) return
      const heading = panel?.isConnected && panel.querySelector('h2')
      const status = record?.isConnected && record.querySelector(':scope > .goal-heading select, :scope > .vein-meta select')
      const recordControl = status && !status.disabled ? status
        : record?.isConnected && (record.querySelector(':scope > .vein-title') || record)
      const tab = viewNav.current?.querySelector('[aria-selected="true"]')
      ;(todo?.isConnected ? todo : (request && requestFocusTarget(request)) || heading || recordControl || tab)?.focus()
    })
    return () => cancelAnimationFrame(frame)
  })
  const activityFocus = useRef(null)
  const filteredActivityActor = doc?.actors?.[activityActor] ? activityActor : ''
  const activityQuery = new URLSearchParams({ limit: ACTIVITY_PAGE, order: 'chronological', show: activityShow,
    ...(filteredActivityActor ? { performer: filteredActivityActor } : {}) }).toString()
  const feed = useActivityPages(request, { query: activityQuery, version: doc?.activityPage?.version, active: Boolean(doc && view === 'activity') })
  useEffect(() => {
    const id = activityFocus.current
    if (!id) return
    activityFocus.current = null
    document.querySelector(`.event[data-operation-id="${CSS.escape(id)}"]`)?.focus()
  }, [feed.entries, feed.loadingOlder])
  // A subject that switches views asks for focus once the new view has rendered.
  const focusAfterView = useRef(null)
  useEffect(() => {
    const focus = focusAfterView.current
    focusAfterView.current = null
    focus?.()
  }, [view])
  const submit = async (type, payload, { replay, fromEditor } = {}) => {
    if (inflight.current) return null
    const requestOrigin = replay ?? (pending?.type === 'todo.complete' ? pending : { type, payload })
    const origin = requestOrigin.payload
    const todoId = requestOrigin.type === 'todo.complete' ? origin.commentId : null
    setErrorOrigin({ type: requestOrigin.type, taskId: todoId ? doc.comments[todoId]?.taskId : origin?.taskId,
      recordId: origin?.veinId ?? origin?.goalId, todoId, outcomeSelect: outcomeSelectTarget(requestOrigin) })
    if (pending && !replay) {
      setError({
        message: 'Resolve the saved request before starting another change.',
        preflight: true,
      })
      return null
    }
    let operation
    try {
      operation = replay || { operationId: createOperationId(), actorId: actor, type, payload }
      if (fromEditor) {
        saveDraft(payload.taskId, { ...readDraft(payload.taskId), pendingEdit: operation.operationId })
      }
      // An earlier reply can settle this request just as Retry is pressed.
      if (replay) {
        if (!client.unresolved(operation)) return null
      } else client.savePending(operation)
    } catch (failure) { setError(failure); return null }
    setPending(operation)
    inflight.current = true
    setBusy(true)
    if (!replay) setError(null)
    try {
      const receipt = await request('/automerge/operations', operation)
      const stored = { operationId: receipt.operationId, taskId: receipt.result?.taskId }
      if (!mounted.current) {
        client.recordOutcome(operation, { confirmed: stored })
        return null
      }
      if (replay && !client.unresolved(operation)) return null
      applyConfirmed(operation, stored, Boolean(replay))
      // Keep the retry disabled until the view can reflect the confirmed write.
      try { await refresh() } finally { setPending(null) }
      setError(null)
      return receipt
    } catch (failure) {
      // The owner may change before the rejection or during the stale-view refresh.
      if (mounted.current && (failure.code === 'STALE_UPDATE' || failure.code === 'CONFLICT_REQUIRES_RESOLUTION')) {
        try { await refresh() } catch { /* Keep the original rejection if the board cannot be read. */ }
      }
      if (mounted.current) setError(failure)
      try {
        if (REJECTED_WITHOUT_WRITE.includes(failure.code)) {
          client.recordOutcome(operation, null)
        } else if (REFUSED_FOR_GOOD.includes(failure.code)) {
          client.recordOutcome(operation, { refusal: { code: failure.code, message: failure.message } })
        }
        // No definite answer leaves the original request available for Retry.
      } catch (storageFailure) {
        if (mounted.current) setError(storageFailure)
      }
      return null
    } finally {
      inflight.current = false
      setBusy(false)
    }
  }
  // What a confirmed request does to the view. `stored` holds the IDs the board gives it: the stored operation ID and
  // a created task's ID. `restored` also recognises an edit draft saved before drafts named their pending request.
  function applyConfirmed(operation, stored, restored) {
    // Consume the receipt before changing any draft. If removal fails, persist
    // that only cleanup remains so a later Retry or reload cannot clear new text.
    let cleanupFailure
    try { client.savePending(null) } catch (failure) {
      const cleanup = { ...operation, confirmed: stored, cleanupOnly: true }
      failedCleanup.current = operation.operationId
      client.savePending(cleanup)
      setPending(cleanup)
      cleanupFailure = failure
    }
    // A confirmed retry may arrive after the editor closed. Clear only the submitted draft.
    const target = outcomeSelectTarget(operation)
    if (target) {
      const draft = verdicts.get(target.id)
      const { updates, reason, expectedRevisions } = operation.payload
      if (draft && draft.outcome === updates.outcome && draft.reason === (reason ?? '') &&
        JSON.stringify(draft.base) === JSON.stringify(expectedRevisions.outcome)) {
        verdicts.set(target.id, null)
      }
    }
    let editDraft
    if (operation.type === 'task.update') {
      const { taskId } = operation.payload
      const current = readDraft(taskId)
      if (current && (current.pendingEdit === operation.operationId || (restored && matchesLegacyEdit(current, operation.payload)))) {
        editDraft = rebaseConfirmedEdit(current, operation.payload, stored.operationId)
        saveDraft(taskId, editDraft)
        // When this edit closes its form, TaskDetail restores focus to Task actions.
        // The generic Retry fallback could otherwise focus the heading one frame earlier.
        if (editDraft === null && taskId === selected && retryFocus.current?.panel?.isConnected) retryFocus.current = null
      }
    }
    setConfirmedOperation({ ...operation, editDraft })
    if (operation.type === 'comment.add') {
      const { taskId, text } = operation.payload
      if (getCommentMap().get(taskId)?.editedAfter !== operation.operationId && commentDraftStore.read(taskId) === text) {
        commentDraftStore.write(taskId, '', { debounceMs: 0 })
      }
    }
    // A handoff or to-do confirmed while its panel is closed (Retry from the page) must not come back as a draft.
    if (operation.type === 'task.handoff' || operation.type === 'todo.add') {
      const { taskId, to, message = operation.payload.text } = operation.payload
      const current = readDraft(handoffDraftName(taskId))
      if (current?.mode === (operation.type === 'todo.add' ? 'todo' : 'transfer') && current.to === to && current.message === message) {
        saveDraft(handoffDraftName(taskId), null)
      }
    }
    if (operation.type === 'task.create') openPanel({ taskId: stored.taskId }, () => {
      newTaskDraftStore.clear()
      setCreating(false)
      setSelected(stored.taskId)
    })
    if (cleanupFailure) throw cleanupFailure
  }
  // A late receipt can predate this mount or arrive after switching back. If browser
  // storage fails during cleanup, Retry repeats only cleanup, never the confirmed POST.
  async function finishConfirmation({ confirmed, cleanupOnly, ...operation }) {
    try {
      if (cleanupOnly) client.savePending(null)
      else applyConfirmed(operation, confirmed, true)
    } catch (failure) { setError(failure); return }
    setError(null)
    // The initial document already covers a receipt saved before this mount.
    // A live receipt may race Retry while socket updates are delayed. The
    // workspace that consumes it owns the read, even if Retry also succeeded.
    if (confirmed !== initialConfirmation) {
      inflight.current = true
      setBusy(true)
      try { await refresh() } catch (failure) { setError(failure) }
      finally {
        inflight.current = false
        setBusy(false)
      }
    }
    setPending(null)
  }
  useLayoutEffect(() => {
    // A failed removal must wait for explicit Retry or a fresh mount.
    if (!hasDoc || !pending?.confirmed || busy || inflight.current || failedCleanup.current === pending.operationId) return
    finishConfirmation(pending)
  }, [hasDoc, pending, busy])
  // A create or task edit whose reply was lost can already show on the live board. Its own stored operation ID there
  // confirms it as the reply would have; that ID covers the payload, so a matching value from anyone else does not.
  useEffect(() => {
    if (!doc || !pending || pending.confirmed || pending.refusal || busy) return undefined
    let stale = false
    // Without a hash in this browser the saved request keeps Retry, as without the evidence.
    boardIds(pending).then(stored => {
      if (!mounted.current || stale || inflight.current || !stored || !landedOnBoard(pending, stored, doc.tasks)) return
      try { applyConfirmed(pending, stored, true) } catch (failure) { setError(failure); return }
      setPending(null)
      setError(null)
    }, () => {})
    return () => { stale = true }
  }, [doc, pending, busy])
  // Each board preset sets every filter, so a stale one never hides its tasks.
  const showBoard = useCallback(({ assignee = '', state = '', vein = '', todoFor = '' }) => {
    // An explicit board preset supersedes an earlier task link from Activity.
    activityCardToReveal.current = null
    setFilter(assignee); setStateFilter(state); setVeinFilter(vein); setTodoFilter(todoFor); setView('board')
  }, [])
  const retryConnection = useCallback(() => setRetryGeneration(value => value + 1), [])
  const refusedOutcome = useRefusedOutcome(request, error,
    error?.code === 'STALE_UPDATE' ? errorOrigin?.outcomeSelect ?? null : null, actor,
    `${doc?.heads?.join(',')}|${doc?.activityPage?.version}`)
  // The client's Actors carry each person's current profile name (and removal); the document keeps enrollment names.
  // Each is held without a prototype (boardData), so a lookup by an ID from the board finds only what the board holds.
  const actors = useMemo(() => (doc
    ? (session.actorsById ? dictionary(doc.actors, session.actorsById) : doc.actors)
    : null), [doc, session.actorsById])
  const activeVeinFilter = doc && doc.veins[veinFilter] ? veinFilter : ''
  const openTodos = useMemo(() => {
    const map = new Map()
    if (!doc) return map
    for (const comment of Object.values(doc.comments)) {
      if (!comment.todo || comment.todo.completion) continue
      const list = map.get(comment.taskId)
      if (list) list.push(comment.todo.assignee)
      else map.set(comment.taskId, [comment.todo.assignee])
    }
    return map
  }, [doc])
  const boardTodoFilter = showRequests ? '' : todoFilter
  const sortedVeins = useMemo(() => (doc
    ? Object.values(doc.veins).sort((a, b) => a.title.localeCompare(b.title))
    : []), [doc])
  const visibleEvents = useMemo(() => (doc
    ? sortEvents(activityRows({ activity: feed.entries, attribution: doc.attribution }))
    : []), [doc, feed.entries])
  // A wall-clock correction can cross a date boundary without firing the midnight timer.
  const calendar = useSyncExternalStore(session.subscribeClock, localCalendar)
  const dates = useMemo(dateFormats, [calendar])
  // Unchanged polls leave Activity idle. Recompute relative headings at the next
  // local midnight (including short and long days) and reschedule on resume.
  const [dayGeneration, setDayGeneration] = useState(0)
  useEffect(() => {
    if (view !== 'activity') return
    const now = new Date()
    const midnight = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1)
    const timer = setTimeout(() => setDayGeneration(value => value + 1), midnight - now)
    return () => clearTimeout(timer)
  }, [view, calendar, retryGeneration, dayGeneration])
  const lookups = useMemo(() => (doc ? {
    dates,
    actors, tasks: doc.tasks, veins: doc.veins, goals: doc.goals, comments: doc.comments,
    attribution: doc.attribution ?? null, deletions: doc.attribution?.deletions ?? null,
    activityVersion: doc.activityPage?.version,
    activityRefreshing: doc.activityPage?.refreshing || doc.attribution?.summary?.activityRefreshing,
  } : null), [actors, doc, dates])
  const showVein = useCallback(veinId => {
    resetColumns.current = true
    showBoard({ vein: veinId })
  }, [showBoard])
  const openActivityTask = useCallback((element, id) => openPanel(element, () => {
    activityCardToReveal.current = id
    setCreating(false)
    setSelected(id)
  }), [])
  const openTaskCard = useCallback(taskId => openPanel({ taskId }, () => { setSelected(taskId); setCreating(false) }), [])
  const openRequestTask = useCallback((element, taskId) => openPanel({ element, requestIds: entryPlace(element) }, () => {
    setSelected(taskId)
    setCreating(false)
  }), [])
  const openVein = useCallback((_element, veinId) => {
    focusAfterView.current = () => viewNav.current?.querySelector('[aria-selected="true"]')?.focus()
    showVein(veinId)
  }, [showVein])
  const openGoal = useCallback((_element, goalId) => {
    focusAfterView.current = () => {
      const goal = document.querySelector(`.goal[data-goal-id="${CSS.escape(goalId)}"]`)
      goal?.scrollIntoView({ block: 'start' })
      goal?.focus({ preventScroll: true })
    }
    setView('goals')
  }, [])
  const closeCreate = useCallback(() => { setCreating(false); setError(null) }, [])
  const closeDetails = useCallback(() => { setSelected(null); setError(null) }, [])
  const clearError = useCallback(() => setError(null), [])
  const actorNameFor = useCallback(id => (actors ? actorName(actors, id) : id), [actors])
  const submitRef = useRef(null)
  submitRef.current = submit
  const markRequestDone = useCallback((commentId, event) => {
    const button = event.currentTarget
    const place = entryPlace(button)
    markedRequest.current = place
    if (document.activeElement === button) retryFocus.current = {
      button,
      panel: button.closest('.side-panel'),
      record: button.closest('[data-goal-id], [data-vein-id]'),
      todo: button.closest('.task-todo-row'),
      request: place,
    }
    void submitRef.current('todo.complete', { commentId })
  }, [])
  // A board that can't open names its project and keeps the switcher, so other projects stay one step away (#167).
  // Agent setup needs the board, so the switcher here offers only projects.
  if (!doc) return <>
    <header className="client-header">
      <div className="client-identity">{cloneElement(session.projectSwitcher, { onAgentSetup: undefined })}</div>
    </header>
    <main className="connection">
      <h1><bdi>{session.project.name}</bdi>{connectionError && ' didn’t open.'}</h1>
      <p role="status">{connectionError ? 'The project board isn’t reachable yet.' : 'Opening the project board…'}</p>
      {connectionError && <div role="alert" className="error" ref={connectionAlert}><p>{connectionError.message}</p>
        <button type="button" onClick={retryConnection}>Retry connection</button>
      </div>}
    </main>
  </>
  const veins = doc.veins
  const goals = doc.goals
  const activeFilterCount = [filter, stateFilter, activeVeinFilter, todoFilter].filter(Boolean).length
  const taskMatches = task => (!filter || task.assignee === filter) && (!stateFilter || task.state === stateFilter)
    && (!activeVeinFilter || task.veinIds?.includes(activeVeinFilter))
  // My to-dos lists one entry per open request instead of the board; the other filters narrow it by task.
  const requests = showRequests ? openRequests(doc, actor).filter(request => activeFilterCount === 1
    || (Object.hasOwn(doc.tasks, request.taskId) && taskMatches(doc.tasks[request.taskId]))) : []
  // Beside them, every vein ready for a verdict: veins have no responsible Actor, so these are shared with everyone.
  const judgments = showRequests ? verdictsDue(veins, goals) : []
  const shownActivityActor = actors[activityActor] ? activityActor : ''
  const visibleCount = visibleEvents.length
  const showOlder = () => feed.older(id => { activityFocus.current = id })
  // Changes whose signer couldn't be confirmed, or that came from a removed machine, are announced on every view.
  const review = reviewNotice(doc.attribution)
  // Records the board could not read: each is listed instead of stopping the whole board (lib/workspace.js snapshot).
  const unreadableItems = Array.isArray(doc.unreadable) ? doc.unreadable : []
  // A top-level part of the board a change rewrote (its tasks, say) is named, and so is each other record and field.
  const rootParts = new Map()
  for (const item of unreadableItems) {
    if (item?.kind === 'root' && typeof item.id === 'string' && (!rootParts.has(item.id) || !item.concurrent)) rootParts.set(item.id, item)
  }
  const unreadableRecords = unreadableLines(unreadableItems, { tasks: doc.tasks, goals, veins })
  const openVeinOnGoals = veinId => {
    focusAfterView.current = () => {
      const title = document.querySelector(`.goal li[data-vein-id="${CSS.escape(veinId)}"] > .vein-title`)
      if (!title) return viewNav.current?.querySelector('[aria-selected="true"]')?.focus()
      title.scrollIntoView({ block: 'center' })
      title.focus({ preventScroll: true })
    }
    setView('goals')
  }
  // One routed message: inside the open panel (beside the form that failed), else under the header.
  // A pending request keeps Retry, or Discard once refused for good, and cannot be dismissed, wherever the message sits.
  const errorSlot = !error ? null : /^(goal|vein)\./.test(errorOrigin?.type ?? '') ? (view === 'goals' ? 'record' : 'page')
    : creating ? 'create' : selected
    ? (errorOrigin?.taskId === selected ? errorOrigin.type : 'panel') : 'page'
  const { read: outcomeRead } = refusedOutcome
  const outcomeNotice = error?.code === 'STALE_UPDATE' && errorOrigin?.outcomeSelect ? staleOutcomeNotice({
    // The standalone service sends the whole Activity with the board instead of indexed revision entries.
    read: outcomeRead && { ...outcomeRead, activity: outcomeRead.activity ?? doc.activity },
    current: error.details?.current,
    attribution: doc.attribution,
    settled: outcomeRead?.settled,
    actorLabel: id => (actors[id] ? labelActor(actors[id]) : null),
    valueLabel: value => (value ? LABELS[value] ?? String(value) : 'No outcome'),
  }) : null
  // Remember a named author so a later check of unrelated changes does not unname it (adjusting state in render).
  if (outcomeNotice?.by && outcomeRead && outcomeRead.settled !== outcomeNotice.by) refusedOutcome.settle(outcomeNotice.by)
  const errorNotice = <ErrorNotice
    error={error}
    retry={pending && !pending.refusal ? retrySavedRequest : null}
    discard={pending?.refusal ? discardSavedRequest : null}
    refused={pending?.refusal ? pending : null}
    busy={busy}
    onDismiss={pending ? null : () => setError(null)}
    notice={outcomeNotice}
  />
  const pendingTodoId = pending?.type === 'todo.complete' && doc.comments[pending.payload.commentId]?.taskId === selected
    ? pending.payload.commentId : null
  const pendingNotice = pending && !error && (pending.refusal ? <div className="notice warning">
    <p><strong>A saved request was refused:</strong> {savedRequestText(pending, doc, actors)}.</p>
    <p>{pending.refusal.message}</p>
    <p>Retrying won’t change this. Discard it to make other changes; your drafts are kept. Retry key {pending.operationId}.</p>
    <SavedRequestWords request={pending} />
    <button type="button" onClick={discardSavedRequest}>Discard saved request</button>
  </div> : <div className="notice">
    A request is awaiting confirmation.{' '}
    <button type="button" aria-disabled={busy} onClick={retrySavedRequest}>Retry saved request</button>
  </div>)
  const todoNotice = errorSlot === 'todo.complete' ? { id: errorOrigin.todoId, content: errorNotice }
    : pendingTodoId && !error && !busy ? { id: pendingTodoId, content: pendingNotice } : null
  // When the pressed button goes away, focus moves to what replaces it rather than to <body>.
  function refocusAfter(button, request = button.closest('li[data-request-id]') && entryPlace(button)) {
    if (document.activeElement === button) retryFocus.current = {
      button,
      panel: button.closest('.side-panel'),
      record: button.closest('[data-goal-id], [data-vein-id]'),
      todo: button.closest('.task-todo-row'),
      request,
    }
  }
  function retrySavedRequest(event) {
    if (inflight.current) return
    const marked = markedRequest.current
    refocusAfter(event.currentTarget, pending?.type === 'todo.complete' && marked?.[0] === pending.payload.commentId ? marked : null)
    if (pending.confirmed) return finishConfirmation(pending)
    void submit(null, null, { replay: pending })
  }
  // Only the person discards a refused request; nothing is sent, and every draft stays as typed.
  function discardSavedRequest(event) {
    if (inflight.current) return
    refocusAfter(event.currentTarget)
    try { client.savePending(null) } catch (failure) { setError(failure); return }
    setPending(null)
    setError(null)
  }
  // Closing a panel clears its message but never the pending request; the page notice then offers Retry.
  const emptyBoard = <div className="board-empty actions">
    <p role="status">{todoFilter ? 'No open to-dos match these filters.' : activeFilterCount ? 'No tasks match these filters.' : 'No tasks yet. Use New task to add the first one.'}</p>
    {activeFilterCount > 0 && <button type="button" onClick={() => {
      showBoard({})
      setFiltersExpanded(false)
      viewNav.current?.querySelector('[aria-selected="true"]')?.focus()
    }}>Clear filters</button>}
  </div>
  const boardContent = (
    <div className="board-content" inert={modalPanel}>
      <header ref={headerRef} className="client-header">
        <div className="client-identity">
          {session.projectSwitcher}
          <BoardStatus api={session.api} project={session.project} status={status} connected={connected} heads={doc.heads.join(',')} />
        </div>
        {session.people}
      </header>
      <button
        type="button"
        ref={newTaskButton}
        className="primary new-task-fab"
        inert={panelOpen}
        disabled={busy || Boolean(pending)}
        onClick={event => openPanel(event.currentTarget, () => {
          setCreating(true)
          setSelected(null)
        })}
      >
        <svg viewBox="0 0 16 16" aria-hidden="true" focusable="false">
          <path d="M8 3v10M3 8h10" vectorEffect="non-scaling-stroke" />
        </svg>
        New task
      </button>
      {session.notice}
      {errorSlot === 'page' && errorNotice}
      {!pendingTodoId && pendingNotice}
      {!panelOpen && unkeptNotice}
      {connectionError && <div className="notice" role="status"><p>{connectionError.message}</p>
        <button onClick={retryConnection}>Retry connection</button>
      </div>}
      {(unreadableRecords.length > 0 || rootParts.size > 0) && <div className="notice warning unreadable-notice" role="status">
        {[...rootParts.values()].map(item => <p key={item.id}>{item.concurrent
          ? 'Part of this board was written twice at once, and only one version of it is shown'
          : 'Part of this board can’t be read, so what it holds isn’t shown'}: {item.id}. {rootAuthorshipNote(doc.attribution, item)}</p>)}
        {unreadableRecords.length > 0 && <p>Some records on this board can’t be read. {unreadableRecords.join(' ')} Activity lists every change and who signed it.</p>}
      </div>}
      {review && <div className="notice warning review-notice" role="status">
        {review.map(line => <p key={line}>{line}</p>)}
        {!(view === 'activity' && activityShow === 'review') && <button onClick={() => { setView('activity'); setActivityShow('review') }}>
          Review changes
        </button>}
      </div>}
      {(doc.attribution?.summary?.activityRefreshing || doc.attribution?.summary?.review === null) && <p className="muted" role="status">Checking changes for review…</p>}
      <nav aria-label="Workspace views" data-view={view} ref={viewNav}>
        <TabsList className="workspace-tabs" aria-label="Workspace views">
          <TabsTab value="board">Tasks</TabsTab>
          <TabsTab value="goals">Goals</TabsTab>
          <TabsTab value="activity">Activity</TabsTab>
        </TabsList>
        {view === 'board' && <>
          {actor && <button type="button" className="quiet-button my-todos" aria-pressed={todoFilter === actor}
            onClick={() => showBoard({ todoFor: todoFilter === actor ? '' : actor })}>My to-dos</button>}
          <button type="button" className="workspace-filter-toggle"
            aria-label={activeFilterCount ? `Filters, ${activeFilterCount} active` : undefined}
            aria-expanded={filtersExpanded} aria-controls="task-board-filters"
            onClick={() => setFiltersExpanded(open => !open)}>
            <span>Filters</span>
            {activeFilterCount > 0 && <span className="count" aria-hidden="true">{activeFilterCount}</span>}
            <Chevron />
          </button>
          <div className="workspace-filters" id="task-board-filters" data-expanded={filtersExpanded || undefined}
            onFocusCapture={() => setFiltersExpanded(true)}>
            <SelectActor
              label="Assigned to"
              emptyLabel="All Actors"
              actors={actors}
              value={filter}
              onChange={setFilter}
              optional
            />
            <label>State<BoardSelect aria-label="State filter" value={stateFilter} onChange={event => setStateFilter(event.target.value)}>
              <option value="">Any state</option>
              {WORK_STATES.map(state => <option key={state} value={state}>{LABELS[state]}</option>)}
            </BoardSelect></label>
            <SelectActor label="Open to-dos for" emptyLabel="All tasks" actors={actors}
              value={todoFilter} onChange={setTodoFilter} optional />
            <label className="vein-filter">Vein<BoardSelect aria-label="Vein" title={veins[activeVeinFilter]?.title ?? 'All veins'} value={activeVeinFilter} onChange={event => setVeinFilter(event.target.value)}>
              <option value="">All veins</option>
              {sortedVeins.map(vein =>
                <option key={vein.id} value={vein.id}>{vein.title}</option>)}
            </BoardSelect></label>
          </div>
        </>}
        {view === 'activity' && <>
        <SelectActor
          label="Performed by"
          emptyLabel="Any Actor"
          actors={actors}
          value={shownActivityActor}
          onChange={value => { setActivityActor(value) }}
          optional
        />
        <label>Show<BoardSelect aria-label="Show" value={activityShow} onChange={event => { setActivityShow(event.target.value) }}>
          {ACTIVITY_SHOWS.map(([value, text]) => <option key={value} value={value}>{text}</option>)}
        </BoardSelect></label>
        </>}
      </nav>
      <main ref={mainRef}>
        <TabsPanel value="board" className="board-panel" keepMounted>
          {/* The heading stays when the last request closes, so focus has somewhere to land. */}
          {showRequests && <div className="inbox">
          <section className="requests" aria-label="My to-dos">
            <h2 tabIndex={-1}>My to-dos <span className="count">{requests.length}</span></h2>
            {requests.length === 0 ? emptyBoard : <ol>
              {requests.map(item => <RequestEntry key={item.id} entry={item} actorName={actorNameFor}
                active={view === 'board'} disabled={!actor || busy} heads={doc.heads.join(',')} request={request} actor={actor}
                onOpenTask={openRequestTask}
                onMarkDone={markRequestDone} />)}
            </ol>}
          </section>
          <section className="judgments" aria-label="Shared judgments">
            <h2>Shared judgments <span className="count">{judgments.length}</span></h2>
            {judgments.length === 0 ? <p className="judgments-empty">No vein is waiting for a verdict.</p> : <ol>
              {judgments.map(vein => <li key={vein.id} className="request" data-judgment-vein-id={vein.id}>
                {vein.onGoals ? <button type="button" className="request-task" aria-label={`${vein.title} · Open in Goals`} onClick={() => openVeinOnGoals(vein.id)}>
                  <strong><bdi>{vein.title}</bdi></strong>
                  <span className="task-meta">Open in Goals</span>
                </button> : <p className="request-task"><strong><bdi>{vein.title}</bdi></strong></p>}
                <p className="judgment-reason">{vein.reason}</p>
                {!vein.onGoals && <p className="muted">Goals can’t show this vein: its goal can’t be read.</p>}
              </li>)}
            </ol>}
          </section>
          </div>}
          <BoardColumns visible={view === 'board'} ready={view === 'goals' || !feed.loading}
            showRequests={showRequests} boardViewport={boardViewport}
            doc={doc} actors={actors} filter={filter} stateFilter={stateFilter} activeVeinFilter={activeVeinFilter}
            boardTodoFilter={boardTodoFilter} openTodos={openTodos} selected={selected} session={session}
            openTaskCard={openTaskCard} emptyBoard={emptyBoard} />
        </TabsPanel>
        <TabsPanel value="goals" keepMounted>
          {view === 'goals' && (
          <Goals
            verdicts={verdicts}
            goals={goals}
            veins={veins}
            openTodos={openTodos}
            showVein={showVein}
            actor={actor}
            actors={actors}
            attribution={doc.attribution ?? null}
            submit={submit}
            busy={busy}
            pending={pending}
            errorNotice={errorSlot === 'record' && errorNotice}
            errorOrigin={errorOrigin}
          />
          )}
        </TabsPanel>
        <TabsPanel value="activity" keepMounted>
          {view === 'activity' && (
          <section className="activity">
            <div className="activity-heading">
              <h2>Activity</h2>
              <span className="muted">Showing {visibleCount.toLocaleString()} of {feed.total.toLocaleString()}</span>
            </div>
            {visibleCount > 0 && <CurrentLegend />}
            {(feed.loading || feed.refreshing || doc.activityPage?.refreshing) && <p role="status">Reading Activity…</p>}
            {feed.failure && <div role="alert"><p>{feed.failure.message}</p><button type="button" onClick={feed.retry}>Reload Activity</button></div>}
            {doc.attribution?.summary?.notDerived > 0 && <p className="muted" role="status">Reading {doc.attribution.summary.notDerived.toLocaleString()} more changes…</p>}
            {!visibleCount && !feed.loading && !feed.refreshing && !doc.activityPage?.refreshing && !feed.failure && <p className="empty">
              {activityShow === 'review' ? emptyReview(doc.attribution)
                : (doc.activity ?? []).length ? 'No activity matches these filters.' : 'No activity yet.'}
            </p>}
            {(() => {
              const now = new Date()
              let prevDay = null
              return visibleEvents.map(event => {
                const when = new Date(event.timestamp)
                const currentDay = dayKey(when)
                const newDay = currentDay !== prevDay
                prevDay = currentDay
                return (
                  <Fragment key={event.operationId}>
                    {newDay && <h3 className="day">{currentDay === 'unknown' ? 'Date unknown' : dayHeading(when, now, dates)}</h3>}
                    <EventRow
                      event={event}
                      lookups={lookups}
                      data-operation-id={event.operationId}
                      tabIndex={-1}
                      formatTime={dates.short}
                      onTask={openActivityTask}
                      onVein={openVein}
                      onGoal={openGoal}
                    />
                  </Fragment>
                )
              })
            })()}
            {visibleCount > 0 && (feed.cursor
              ? <button type="button" onClick={showOlder} disabled={feed.loadingOlder}>Show older activity</button>
              : <p className="muted">Start of activity</p>)}
          </section>
          )}
        </TabsPanel>
      </main>
    </div>
  )
  return (
    <Tabs className="app" data-client data-panel-open={panelOpen ? '' : undefined} value={view} onValueChange={setView} style={{ '--client-header-height': `${headerHeight}px` }}>
      {boardContent}
      {creating && (
        <TaskPanel label="New task" modal={fullWidth} onClose={closeCreate} notice={unkeptNotice}>
          <TaskForm
            actors={actors}
            actor={actor}
            busy={busy}
            pending={Boolean(pending)}
            draftStore={newTaskDraftStore}
            notice={errorSlot === 'create' && errorNotice}
            onClose={closeCreate}
            onSubmit={async (fields) => {
              newTaskDraftStore.flush()
              return submit('task.create', fields)
            }}
          />
        </TaskPanel>
      )}
      {canControl && session.agentSetupOrigin && <AgentSetupDialog request={request} actors={actors} tasks={doc.tasks} actor={actor}
        returnFocus={session.agentSetupOrigin} onClose={session.closeAgentSetup} />}
      {selected && (
        <TaskPanel key={`${selected}:${actor}`} label="Task details" layout="body" modal={fullWidth} onClose={closeDetails} notice={unkeptNotice}>
          <TaskDetail
            verdicts={verdicts}
            pickupSession={pickupSession}
            taskId={selected}
            commentDraftStore={commentDraftStore}
            actors={actors}
            lookups={lookups}
            actor={actor}
            heads={doc.heads.join(',')}
            request={request}
            confirmedOperation={confirmedOperation}
            submit={submit}
            busy={busy}
            status={status}
            connected={connected}
            session={session}
            readDraft={readDraft}
            saveDraft={saveDraft}
            flushDraft={flushDraft}
            errorSlot={errorSlot}
            errorNotice={errorNotice}
            todoNotice={todoNotice}
            pendingTodoId={pendingTodoId}
            clearError={clearError}
            claimHeadingFocus={claimHeadingFocus}
            onClose={closeDetails}
          />
        </TaskPanel>
      )}
    </Tabs>
  )
})

// Give the saved view the first frame. Prepare the board at low priority once it is ready.
// A direct visit always renders immediately. Existing cards survive subsequent tab switches.
const BoardColumns = memo(function BoardColumns({ visible, ready, ...props }) {
  const [prepared, setPrepared] = useState(visible)
  useEffect(() => {
    if (prepared || visible || !ready) return
    const frame = requestAnimationFrame(() => startTransition(() => setPrepared(true)))
    return () => cancelAnimationFrame(frame)
  }, [prepared, visible, ready])
  return visible || prepared ? <TaskGrid {...props} /> : null
}, (prev, next) => !next.visible && (prev.visible || prev.ready === next.ready))

function TaskGrid({ showRequests, boardViewport, doc, actors, filter, stateFilter, activeVeinFilter,
  boardTodoFilter, openTodos, selected, session, openTaskCard, emptyBoard }) {
  const veins = doc.veins
  const { count, tasksByColumn } = useMemo(() => {
    const byColumn = Object.fromEntries(WORK_STATES.map(state => [state, []]))
    let count = 0
    for (const task of Object.values(doc.tasks)) {
      if (filter && task.assignee !== filter) continue
      if (stateFilter && task.state !== stateFilter) continue
      if (activeVeinFilter && !task.veinIds?.includes(activeVeinFilter)) continue
      if (boardTodoFilter && !openTodos.get(task.id)?.includes(boardTodoFilter)) continue
      count++
      byColumn[task.state]?.push(task)
    }
    for (const column of WORK_STATES) {
      byColumn[column].sort((a, b) => {
        const ra = priorityRank(a.priority)
        const rb = priorityRank(b.priority)
        return (ra - rb) || (ra === 99 ? String(a.priority).localeCompare(String(b.priority)) : 0) || (a.order - b.order)
      })
    }
    return { count, tasksByColumn: byColumn }
  }, [doc, filter, stateFilter, activeVeinFilter, boardTodoFilter, openTodos])
  return <>
    {!showRequests && count === 0 && emptyBoard}
    <div className="board" ref={boardViewport} hidden={showRequests} data-filtered={Boolean(stateFilter)} style={{ '--columns': WORK_STATES.length }}
      onFocusCapture={event => {
        if (event.target.matches('.task-card:focus-visible')) event.target.scrollIntoView({ block: 'nearest', inline: 'nearest' })
      }}>
      {WORK_STATES.filter(column => !stateFilter || column === stateFilter).map((column) => {
        const columnTasks = tasksByColumn[column]
        return (
          <section
            className="column"
            key={column}
            aria-label={LABELS[column]}
          >
            <h2>
              {LABELS[column]}{' '}
              <span className="count">
                {columnTasks.length}
              </span>
            </h2>
            {columnTasks.map((task) => (
              <TaskCard
                key={task.id}
                task={task}
                isSelected={selected === task.id}
                assigneeLabel={task.assignee ? labelActor(actors[task.assignee]) : null}
                openTodoCount={openTodos.get(task.id)?.length ?? 0}
                veins={veins}
                focusActorIds={session.focus[task.id]}
                sessionActorsById={session.actorsById}
                sessionIndex={session.index}
                onSelect={openTaskCard}
              />
            ))}
          </section>
        )
      })}
    </div>
  </>
}

const TaskCard = memo(function TaskCard({
  task, isSelected, assigneeLabel, openTodoCount, veins, focusActorIds, sessionActorsById, sessionIndex, onSelect,
}) {
  return (
    <button
      className="task-card"
      data-task-id={task.id}
      aria-current={isSelected ? 'true' : undefined}
      onClick={() => onSelect(task.id)}
    >
      <strong><bdi>{task.title}</bdi></strong>
      {(assigneeLabel || task.priority !== 'p2') && <span className="task-meta">
        {assigneeLabel && <bdi>{assigneeLabel}</bdi>}
        {task.priority !== 'p2' && <span className="priority">{task.priority}</span>}
      </span>}
      {task.state === 'ended' && <span className="task-meta">{task.conflicts.outcome
        ? 'Outcome disputed' : LABELS[task.outcome]}</span>}
      {!task.conflicts.outcome && task.outcomeReason && <span className="task-reason" dir="auto">{task.outcomeReason}</span>}
      {openTodoCount > 0 && <span className="task-meta">
        {openTodoLabel(openTodoCount)}
      </span>}
      {task.veinIds?.filter(veinId => veins[veinId]).map(veinId => (
        <span className="vein-label" key={veinId}>{veins[veinId].title}</span>
      ))}
      {Object.keys(task.conflicts).length > 0 && (
        <span className="conflict-label">
          Conflicting edits
        </span>
      )}
      {focusActorIds?.length > 0 && <FocusMarkers actorsById={sessionActorsById} index={sessionIndex} actorIds={focusActorIds} />}
    </button>
  )
})

function focusedActors(actorsById, actorIds) {
  return actorIds.map(id => actorsById[id]).filter(Boolean)
}
/** Non-interactive markers inside a card button; profiles open from the task panel or header. */
function FocusMarkers({ actorsById, index, actorIds }) {
  const list = focusedActors(actorsById, actorIds)
  if (!list.length) return null
  return <span className="focus-markers">
    <AvatarStack actors={list} index={index} max={3} size="sm" labelSuffix=", on this task" label="Here now" />
  </span>
}

function OutcomeReason({ reason }) {
  return reason ? <p className="outcome-reason"><span className="muted">Reason</span> <bdi>{reason}</bdi></p> : null
}

// The quick selector still saves immediately. Opening the reason editor stages both
// fields against the same observed revision, even across a reload or a live edit.
function OutcomeControl({ kind, record, revisions, submit, disabled, verdicts }) {
  const [choice, setChoice] = useState(null)
  const [select, refocus] = useRefocus()
  // A vein with conflicting goal assignments has an editor under each goal.
  const subscribe = useCallback(notify => verdicts.subscribe(record.id, notify), [verdicts, record.id])
  const draft = useSyncExternalStore(subscribe, () => verdicts.get(record.id))
  const restored = useRef(draft)
  const reasonInput = useRef(null)
  const entering = useRef(false)
  useEffect(() => () => verdicts.flush(), [verdicts])
  useLayoutEffect(() => {
    if (entering.current) reasonInput.current?.focus()
    entering.current = false
  }, [draft])
  const setDraft = (next, debounceMs = 0) => verdicts.set(record.id, next, { debounceMs })
  const stale = draft && JSON.stringify(draft.base) !== JSON.stringify(revisions.outcome)
  const task = kind === 'task'
  const Select = task ? BoardSelect : 'select'
  const save = async (outcome, reason) => {
    verdicts.flush()
    setChoice(outcome)
    await submit(`${kind}.update`, {
      [`${kind}Id`]: record.id, updates: { outcome: outcome || null },
      ...(reason ? { reason } : {}), expectedRevisions: { outcome: draft?.base ?? revisions.outcome },
    })
    setChoice(null)
    refocus()
  }
  const control = <Select ref={select} aria-label={task ? 'Outcome' : `Outcome of ${kind} ${record.title}`}
    value={draft?.outcome ?? choice ?? record.outcome ?? ''} disabled={disabled}
    onChange={event => {
      const next = event.target.value
      if (draft) setDraft({ ...draft, outcome: next })
      else if ((next || null) !== record.outcome) save(next)
    }}>
    <OutcomeOptions />
  </Select>
  const action = record.outcomeReason ? 'Edit reason' : 'Add reason'
  return <>
    {task ? <label className="status-field">Set outcome{control}</label> : control}
    {!draft ? <button type="button" className="quiet-button reason-action" disabled={disabled}
      aria-label={task ? action : `${action} for ${kind} ${record.title}`}
      onClick={() => {
        setDraft({ outcome: record.outcome ?? '', reason: record.outcomeReason ?? '', base: revisions.outcome })
        entering.current = true
      }}>
      {action}
    </button> : <div className="reason-editor">
      {restored.current === draft && <RestoredDraft />}
      <label>Verdict reason
        <textarea ref={reasonInput} rows={2} disabled={disabled} value={draft.reason}
          onChange={event => setDraft({ ...draft, reason: event.target.value }, DRAFT_DEBOUNCE_MS)}
          onBlur={() => verdicts.flush()} />
      </label>
      {stale && <p role="status">The outcome changed to {LABELS[record.outcome] ?? 'No outcome'}. Review it before replacing it.</p>}
      {!draft.outcome && <p className="muted">Choose an outcome to save a reason.</p>}
      {record.outcomeReason && !draft.reason && <p className="muted">Saving will remove the reason.</p>}
      <div className="actions">
        {stale ? <button type="button" disabled={disabled} onClick={() => { setDraft({ ...draft, base: revisions.outcome }); entering.current = true }}>
          Base on latest outcome
        </button> : <button type="button" className="primary"
          disabled={disabled || !draft.outcome || (!draft.reason.trim() && (draft.reason !== '' || !record.outcomeReason))}
          onClick={() => save(draft.outcome, draft.reason)}>Save outcome</button>}
        <button type="button" className="quiet-button" disabled={disabled} onClick={() => { setDraft(null); refocus() }}>Cancel</button>
      </div>
    </div>}
  </>
}

function Goals({ verdicts, goals, veins, openTodos, showVein, actor, actors, attribution = null, submit, busy, pending, errorNotice, errorOrigin }) {
  const list = Object.values(goals).sort((a, b) =>
    Number(a.state === 'ended') - Number(b.state === 'ended') || a.created_at.localeCompare(b.created_at))
  // Keyed by board data: a Map, so a goal ID such as __proto__ is only a key.
  const veinsByGoal = new Map()
  for (const vein of Object.values(veins).sort((a, b) => a.created_at.localeCompare(b.created_at))) {
    for (const goalId of vein.goalIds) veinsByGoal.set(goalId, [...(veinsByGoal.get(goalId) ?? []), vein])
  }
  const disabled = busy || Boolean(pending)
  const outcomeControl = (kind, record) =>
    record.conflicts.outcome
      ? <span className="record-status" data-status="disputed">{disputedOutcomeText(record.conflicts.outcome, LABELS)}</span>
      : <div className="record-outcome">
          <span className="record-status" data-status={record.state}>{LABELS[record.state]}</span>
          {actor ? <OutcomeControl kind={kind} record={record} revisions={record.revisions} submit={submit} disabled={disabled} verdicts={verdicts} />
            : record.outcome && <span>{LABELS[record.outcome]}</span>}
        </div>
  const focusAfter = useRef(null)
  const [focusTick, setFocusTick] = useState(0)
  const keptRecord = target => { focusAfter.current = target; setFocusTick(tick => tick + 1) }
  useEffect(() => {
    const target = focusAfter.current
    if (!target) return
    let element = target.element
    if (!element) {
      const root = target.kind === 'goal'
        ? document.querySelector(`.goal[data-goal-id="${CSS.escape(target.record.id)}"]`)
        : target.field === 'goalId'
          ? document.querySelector(`.goal[data-goal-id="${CSS.escape(target.value)}"] li[data-vein-id="${CSS.escape(target.record.id)}"]`)
          : document.querySelector(`li[data-vein-id="${CSS.escape(target.record.id)}"]`)
      element = target.kind === 'goal' ? root?.querySelector('.goal-heading select') ?? root
        : root?.querySelector('select') ?? root?.querySelector('.vein-title')
    }
    if (!element?.isConnected) return
    if (element.disabled) return
    focusAfter.current = null
    element.focus()
  }, [goals, veins, disabled, focusTick])
  const conflicts = (kind, record) => Object.keys(record.conflicts).length > 0 && (
    <RecordConflicts
      kind={kind} record={record} actors={actors} goals={goals} labels={LABELS} labelActor={labelActor}
      submit={submit} disabled={!actor || disabled} onDone={keptRecord}
      authorship={(field, operationIds, authors) => authorshipNote(attribution,
        operationIds.some(id => alternativeChangedBySomeoneElse(attribution, 'threadFields', `${record.id}:${field}`, id)), authors)}
    />
  )
  // The notice sits by its record: under a goal's heading, or in the first row that lists a vein.
  const recordId = errorNotice ? errorOrigin?.recordId : null
  const noticeGoal = goals[recordId]
    ? recordId
    : list.find(goal => (veinsByGoal.get(goal.id) ?? []).some(vein => vein.id === recordId))?.id
  const noticeFallback = errorNotice && !noticeGoal
  return (
    <section className="goals" aria-label="Goals">
      <h2>Goals</h2>
      {noticeFallback && errorNotice}
      {!list.length && <p className="empty">
        No goals yet. Start a vein with <code>pardner vein create --title … --goal …</code>.
      </p>}
      {list.map(goal => {
        const goalVeins = veinsByGoal.get(goal.id) ?? []
        return (
          <article className="goal" key={goal.id} aria-label={goal.title} data-goal-id={goal.id} tabIndex={-1}>
            <div className="goal-heading">
              <h3><bdi>{goal.title}</bdi></h3>
              {outcomeControl('goal', goal)}
            </div>
            {!goal.conflicts.outcome && <OutcomeReason reason={goal.outcomeReason} />}
            {recordId === goal.id && errorNotice}
            {goal.description && <p className="muted goal-description" dir="auto">{goal.description}</p>}
            {conflicts('goal', goal)}
            {!goalVeins.length && <p className="muted">No veins pursue this goal yet.</p>}
            <ul>
              {goalVeins.map(vein => {
                const openCount = vein.taskIds.reduce((total, taskId) => total + (openTodos.get(taskId)?.length ?? 0), 0)
                return (
                <li key={vein.id} data-vein-id={vein.id}>
                  <button className="vein-title" onClick={() => showVein(vein.id)}>{vein.title}</button>
                  <div className="vein-meta">
                    {outcomeControl('vein', vein)}
                    <span className="muted">{vein.taskIds.length} {vein.taskIds.length === 1 ? 'task' : 'tasks'}</span>
                    {vein.readyForVerdict && <span className="verdict-label">Ready for a verdict</span>}
                    {vein.readyForVerdict && openCount > 0 && <span className="muted">{openTodoLabel(openCount)}</span>}
                  </div>
                  {!vein.conflicts.outcome && <OutcomeReason reason={vein.outcomeReason} />}
                  {vein.readyForVerdict && <p className="muted verdict-reason">{verdictReason(vein)}</p>}
                  {conflicts('vein', vein)}
                  {recordId === vein.id && noticeGoal === goal.id && errorNotice}
                </li>
                )
              })}
            </ul>
          </article>
        )
      })}
    </section>
  )
}

const EMPTY_TASK_DRAFT = {
  fields: { title: '', description: '', priority: 'p2', outcome: null, assignee: null, tags: [] },
  tags: '',
}
const draftIsDirty = ({ fields, tags }) =>
  Boolean(fields.title.trim() || fields.description.trim() || tags.trim()) ||
  fields.outcome !== null || fields.priority !== 'p2' || fields.assignee !== null
const parseTags = text => text.split(',').map(tag => tag.trim()).filter(Boolean)

function matchesLegacyEdit(draft, { updates, expectedRevisions }) {
  // Drafts from before pendingEdit was recorded can be identified by their
  // submitted values and base revisions. Keep ambiguous drafts intact.
  if (draft.pendingEdit || !draft.edited) return false
  const edited = { ...draft.edited, tags: parseTags(draft.tagsText ?? draft.edited.tags.join(', ')) }
  return Object.entries(updates).every(([field, value]) =>
    JSON.stringify(edited[field]) === JSON.stringify(value) &&
    JSON.stringify(draft.revisions[field]) === JSON.stringify(expectedRevisions[field]))
}

function rebaseConfirmedEdit(draft, { updates, expectedRevisions }, operationId) {
  // Use the receipt's revision, not the latest context. Another Actor may have
  // changed a field since this operation, including while its reply was lost.
  const fields = { ...draft.fields }
  const revisions = { ...draft.revisions }
  for (const [field, value] of Object.entries(updates)) {
    // An explicit rebase while pending may already have a newer base.
    if (JSON.stringify(revisions[field]) !== JSON.stringify(expectedRevisions[field])) continue
    fields[field] = field === 'tags' ? [...new Set(value)] : value
    revisions[field] = [operationId]
  }
  const edited = draft.edited ?? draft.fields
  const tags = [...new Set(parseTags(draft.tagsText ?? edited.tags.join(', ')))]
  const dirty = Object.keys(fields).some(field =>
    JSON.stringify(field === 'tags' ? tags : edited[field]) !== JSON.stringify(fields[field]))
  if (!dirty) return null
  const { pendingEdit, ...rest } = draft
  return { ...rest, fields, revisions }
}

function TaskForm({
  actors,
  actor,
  busy,
  pending = false,
  onClose,
  onSubmit,
  initial,
  initialTags,
  saved,
  onChange,
  editing = false,
  notice,
  draftStore,
}) {
  // Both create and edit keep local typing state so keystrokes never re-render the board;
  // create persists through draftStore with debounced writes and flush on unmount/submit/clear.
  const creatingMode = Boolean(draftStore)
  const [local, setLocal] = useState(() => {
    if (creatingMode) return draftStore.read() ?? EMPTY_TASK_DRAFT
    return {
      fields: initial || EMPTY_TASK_DRAFT.fields,
      tags: initialTags ?? (initial || EMPTY_TASK_DRAFT.fields).tags.join(', '),
    }
  })
  useEffect(() => (creatingMode ? () => draftStore.flush() : undefined), [creatingMode, draftStore])
  const { fields, tags } = local
  const update = (patch) => {
    const next = { fields, tags, ...patch }
    setLocal(next)
    if (creatingMode) draftStore.write(next)
    else onChange?.(next.fields, next.tags)
  }
  const set = (field, value) => update({ fields: { ...fields, [field]: value } })
  const setTags = (value) => update({ tags: value })
  // A form that opens on changes kept from before says so until they are discarded or undone.
  const unsaved = creatingMode ? draftIsDirty({ fields, tags })
    : Boolean(saved) && (Object.keys(saved).some(field => field !== 'tags' && JSON.stringify(fields[field]) !== JSON.stringify(saved[field]))
      || JSON.stringify(parseTags(tags)) !== JSON.stringify(saved.tags))
  const [restored, setRestored] = useState(unsaved)
  if (restored && !unsaved) setRestored(false)
  // Per control, not <fieldset disabled>: Retry inside the form must stay enabled.
  // Create locks while busy or a request is pending; edit stays editable so
  // keystrokes typed after submit are kept while its receipt is delayed.
  const locked = creatingMode && (busy || pending)
  const [titleBlank, setTitleBlank] = useState(false)
  const noActor = !editing && !actors[actor]
  // A failed submit returns focus to its button once it re-enables; the error is announced, not focused.
  const [submitButton, refocusSubmit] = useRefocus()
  const Container = editing ? 'section' : Fragment
  const containerProps = editing ? { className: 'editor', 'aria-label': 'Edit task' } : {}
  return (
    <Container {...containerProps}>
      {!editing && (
        <div className="panel-heading">
          <h2>New task</h2>
          <TaskPanelClose onClose={onClose} />
        </div>
      )}
      {!editing && (
        <p className="muted" id="new-task-actor">
          {noActor
            ? 'Your Actor isn’t on this board yet. Wait for the project to sync; your draft is kept.'
            : `Creating as ${labelActor(actors[actor])}`}
        </p>
      )}
      {restored && <RestoredDraft />}
      <form
        aria-busy={(creatingMode && busy) || undefined}
        onBlur={() => { if (creatingMode) draftStore.flush() }}
        onSubmit={(event) => {
          event.preventDefault()
          if (!fields.title.trim()) {
            setTitleBlank(true)
            event.currentTarget.elements.namedItem('title')?.focus()
            return
          }
          void Promise.resolve(onSubmit({ ...fields, tags: parseTags(tags) }))
            .then(receipt => { if (!receipt) refocusSubmit() })
        }}
      >
        <label>
          Title
          <input
            name="title"
            required
            autoFocus
            readOnly={locked}
            aria-invalid={titleBlank || undefined}
            aria-describedby={titleBlank ? `task-title-error-${editing ? 'edit' : 'new'}` : undefined}
            value={fields.title}
            onChange={(event) => {
              set('title', event.target.value)
              setTitleBlank(false)
            }}
          />
        </label>
        {titleBlank && <p className="field-error" role="alert" id={`task-title-error-${editing ? 'edit' : 'new'}`}>Enter a title that is not only spaces.</p>}
        <label>
          Description
          <textarea
            rows={5}
            readOnly={locked}
            value={fields.description}
            onChange={(event) => set('description', event.target.value)}
          />
        </label>
        <div className="form-row">
          <label>
            Outcome
            <BoardSelect
              aria-label="Outcome"
              disabled={locked}
              value={fields.outcome ?? ''}
              onChange={(event) => set('outcome', event.target.value || null)}
            >
              <OutcomeOptions />
            </BoardSelect>
          </label>
          <label>
            Priority
            <BoardSelect
              aria-label="Priority"
              disabled={locked}
              value={fields.priority}
              onChange={(event) => set('priority', event.target.value)}
            >
              {['p0', 'p1', 'p2', 'p3'].map((value) => (
                <option key={value} value={value}>{value.toUpperCase()}</option>
              ))}
            </BoardSelect>
          </label>
        </div>
        <SelectActor
          label="Assignee"
          actors={actors}
          value={fields.assignee}
          onChange={(value) => set('assignee', value || null)}
          optional
          disabled={locked}
        />
        <label>
          Tags, separated by commas
          <input
            readOnly={locked}
            value={tags}
            onChange={(event) => setTags(event.target.value)}
          />
        </label>
        {notice}
        <div className="actions">
          <button className="primary" ref={submitButton} disabled={busy || noActor} aria-describedby={noActor ? 'new-task-actor' : undefined}>
            {editing ? 'Save changes' : busy ? 'Creating…' : 'Create task'}
          </button>
          {creatingMode && draftIsDirty({ fields, tags }) && (
            <button
              type="button"
              disabled={busy || pending}
              onClick={(event) => {
                const form = event.currentTarget.form
                setLocal(EMPTY_TASK_DRAFT)
                draftStore.clear()
                setTitleBlank(false)
                form?.elements.namedItem('title')?.focus()
              }}
            >
              Discard draft
            </button>
          )}
          {editing && (
            <button type="button" onClick={onClose}>
              Cancel edit
            </button>
          )}
        </div>
      </form>
    </Container>
  )
}
/** Links to existing GitHub issues. Pardner stores the reference only; GitHub status never moves the task. */
function IssueLinks({ taskId, issues, canWrite, submit, notice }) {
  const [reference, setReference] = useState('')
  const [invalid, setInvalid] = useState(false)
  return (
    <section aria-label="GitHub issues">
      <h3>GitHub issues</h3>
      {issues.length > 0 && (
        <ul className="issue-links" role="list">
          {issues.map(issue => (
            <li key={`${issue.repository}#${issue.number}`}>
              <a href={issue.url} target="_blank" rel="noreferrer">{issue.repository}#{issue.number}</a>
              <button className="quiet-button" disabled={!canWrite} aria-label={`Unlink ${issue.repository}#${issue.number}`} onClick={() => submit('task.unlink-issue', {
                taskId, repository: issue.repository, number: issue.number, expectedRevisions: issue.revisions,
              })}>Unlink</button>
            </li>
          ))}
        </ul>
      )}
      <form className="issue-link-form" onSubmit={async event => {
        event.preventDefault()
        const match = /^\s*([^#\s]+\/[^#\s]+)#(\d+)\s*$/.exec(reference)
        setInvalid(!match)
        if (!match) return
        const receipt = await submit('task.link-issue', { taskId, repository: match[1], number: Number(match[2]) })
        if (receipt) setReference(current => current === reference ? '' : current)
      }}>
        <label>Link GitHub issue<input placeholder="owner/repo#123" value={reference} onChange={event => setReference(event.target.value)} /></label>
        <button disabled={!canWrite || !reference.trim()}>Link issue</button>
        {invalid && <p className="error" role="alert">Name the issue as owner/repo#number.</p>}
        {notice}
      </form>
    </section>
  )
}

function PickupEntry({ row, lookups, taskId, canWrite, submit, sessionRef }) {
  const [note, setNote] = useState('')
  const { payload, operationId } = row.entry.shows
  const follow = async action => {
    const receipt = await submit('mention.pickup', { action, mentionId: payload.mentionId, sessionRef, pickupId: operationId,
      ...(note.trim() ? { note } : {}) })
    if (receipt) setNote('')
  }
  return <div className="pickup-entry">
    <EventRow event={row} lookups={lookups} within={taskId} formatTime={lookups.dates.full} />
    {payload.action === 'start' && <details>
      <summary>Follow up on this pickup</summary>
      <label>Public note
        <textarea maxLength={2000} disabled={!canWrite} value={note} onChange={event => setNote(event.target.value)} />
      </label>
      <div className="pickup-actions">
        <button disabled={!canWrite || !note.trim()} onClick={() => follow('note')}>Add note</button>
        <button disabled={!canWrite} onClick={() => follow('step-back')}>Step back</button>
      </div>
    </details>}
  </div>
}

// History can arrive between a native edit and React reading it. Reuse the field on
// unrelated renders so React doesn't write the previous message over that edit.
const CommentInput = memo(function CommentInput({ fieldRef, message, onMessageChange, setFocused, hasHint, flush }) {
  return (
    <textarea
      ref={fieldRef}
      aria-label="Comment"
      rows={2}
      required
      value={message}
      onChange={(event) => onMessageChange(event.target.value)}
      onFocus={() => setFocused(true)}
      onBlur={() => { setFocused(false); flush() }}
      aria-describedby={hasHint ? 'comment-mention-hint' : undefined}
      placeholder="Share progress or mention an Actor with @handle"
    />
  )
})

function CommentComposer({ taskId, actors, canWrite, secondary, commentDraftStore, confirmedOperation, submit, notice }) {
  const [message, setMessage] = useState(() => commentDraftStore.read(taskId))
  const [commentFocused, setCommentFocused] = useState(false)
  // A restored form says so until its text is gone; text typed after the panel opened is not marked.
  const [commentRestored, setCommentRestored] = useState(() => message.trim() !== '')
  if (commentRestored && !message.trim()) setCommentRestored(false)
  const commentField = useRef(null)
  const [commentButton, refocusComment] = useRefocus()
  const appliedConfirmation = useRef(confirmedOperation)
  useEffect(() => () => commentDraftStore.flush(), [commentDraftStore])
  useLayoutEffect(() => {
    if (confirmedOperation === appliedConfirmation.current) return
    appliedConfirmation.current = confirmedOperation
    if (confirmedOperation?.type === 'comment.add' && confirmedOperation.payload.taskId === taskId) {
      // The store has already distinguished the submitted draft from later edits.
      setMessage(commentDraftStore.read(taskId))
    }
  }, [confirmedOperation, taskId, commentDraftStore])
  const updateMessage = useCallback((text, opts) => {
    setMessage(text)
    commentDraftStore.write(taskId, text, opts)
  }, [taskId, commentDraftStore])
  const hint = mentionHint(unmatchedHandles(message, actors, { focused: commentFocused }))
  return (
    <form className="comment-composer"
      onSubmit={async (event) => {
        event.preventDefault()
        commentDraftStore.flush()
        const receipt = await submit('comment.add', { taskId, text: message })
        if (!receipt) refocusComment()
      }}
    >
      {commentRestored && <RestoredDraft>
        <button type="button" className="quiet-button" onClick={() => { updateMessage('', { debounceMs: 0 }); commentField.current?.focus() }}>
          Discard draft
        </button>
      </RestoredDraft>}
      <label>
        Comment
        <CommentInput fieldRef={commentField} message={message} onMessageChange={updateMessage}
          setFocused={setCommentFocused} hasHint={Boolean(hint)} flush={commentDraftStore.flush} />
      </label>
      {hint && <p id="comment-mention-hint" className="muted mention-hint">{hint}</p>}
      {notice}
      <button className={secondary ? undefined : 'primary'} ref={commentButton} disabled={!canWrite || !message.trim()}>
        Add comment
      </button>
    </form>
  )
}

function TaskDetail({
  verdicts,
  pickupSession,
  taskId,
  commentDraftStore,
  actors,
  lookups,
  actor,
  heads,
  request,
  confirmedOperation,
  submit,
  busy,
  status,
  connected,
  session,
  readDraft,
  saveDraft,
  flushDraft,
  errorSlot,
  errorNotice,
  todoNotice,
  pendingTodoId,
  clearError,
  claimHeadingFocus,
  onClose,
}) {
  const [context, setContext] = useState(null)
  const [contextAttempt, setContextAttempt] = useState(0)
  const heading = useRef(null)
  const [actionSummary, refocusActions] = useRefocus()
  const [handoffButton, refocusHandoff] = useRefocus()
  const commentsHeading = useRef(null)
  const [todoOpener, refocusTodoOpener] = useRefocus()
  const failedTodoId = errorSlot === 'todo.complete' ? todoNotice?.id : null
  useLayoutEffect(() => {
    if (!failedTodoId) return
    const row = document.getElementById(`todo-check-${failedTodoId}`)?.closest('.task-todo-row')
    if (row === document.activeElement) row.querySelector(':scope > [role="alert"]')?.scrollIntoView({ block: 'nearest' })
  }, [failedTodoId])
  // Focus before the new controls can receive input, once per open.
  useLayoutEffect(() => {
    if (context && heading.current && claimHeadingFocus()) heading.current.focus()
  }, [context, claimHeadingFocus])
  // An edit draft survives closing the panel, reloading the tab and switching
  // projects. It is stored per project, Actor and task, never sent until saved.
  const [draft, setDraftState] = useState(() => readDraft(taskId))
  const setDraft = useCallback(value => {
    setDraftState(value)
    saveDraft(taskId, value)
  }, [saveDraft, taskId])
  const persistDraftEdits = useCallback((edited, tagsText) => {
    const current = readDraft(taskId)
    if (current) saveDraft(taskId, { ...current, edited, tagsText }, { debounceMs: DRAFT_DEBOUNCE_MS })
  }, [readDraft, saveDraft, taskId])
  useEffect(() => () => {
    flushDraft(taskId)
    flushDraft(handoffDraftName(taskId))
  }, [flushDraft, taskId])
  // A handoff or to-do draft is kept like an edit draft, with the assignment revision it was written against.
  const [storedHandoff] = useState(() => readDraft(handoffDraftName(taskId)))
  const [to, setTo] = useState(storedHandoff?.to ?? '')
  const [handoffMessage, setHandoffMessage] = useState(storedHandoff?.message ?? '')
  const [failure, setFailure] = useState(null)
  const [handoffBase, setHandoffBase] = useState(storedHandoff?.base ?? null)
  const [handoffMode, setHandoffMode] = useState(storedHandoff?.mode ?? null)
  useEffect(() => {
    const next = handoffMode && (to || handoffMessage.trim())
      ? { mode: handoffMode, to, message: handoffMessage, base: handoffBase } : null
    saveDraft(handoffDraftName(taskId), next, { debounceMs: next ? DRAFT_DEBOUNCE_MS : 0 })
  }, [saveDraft, taskId, handoffMode, to, handoffMessage, handoffBase])
  const [handoffRestored, setHandoffRestored] = useState(Boolean(storedHandoff))
  const handoffOpen = handoffMode !== null
  if (handoffRestored && !handoffOpen) setHandoffRestored(false)
  const assigningTodo = handoffMode === 'todo'
  const [handoffDone, setHandoffDone] = useState(null)
  const handoffForm = useRef(null)
  const focusRecipient = useRef(false)
  // Latest values for async completions, which must not act on a stale closure.
  const handoffLive = useRef({})
  handoffLive.current = { mode: handoffMode, message: handoffMessage, to }
  useEffect(() => {
    if (!handoffOpen || !focusRecipient.current) return
    focusRecipient.current = false
    handoffForm.current?.querySelector('select')?.focus()
  }, [handoffOpen])
  const finishHandoff = useCallback((mode, sentTo) => {
    setHandoffMode(null)
    setTo('')
    setHandoffMessage('')
    setHandoffBase(null)
    setHandoffDone({ to: sentTo, mode })
    if (mode === 'todo') heading.current?.focus({ preventScroll: true })
    else refocusActions()
  }, [refocusActions])
  // A confirmation acts once, on the forms open when it arrives. One that came before this panel opened has already
  // settled the stored drafts (applyConfirmed), so a draft restored now is newer and must not be closed by it.
  const appliedConfirmation = useRef(confirmedOperation)
  // The latest confirmation that arrived while this panel was open; only it may say a to-do was marked done.
  const [arrivedConfirmation, setArrivedConfirmation] = useState(null)
  useEffect(() => {
    if (confirmedOperation === appliedConfirmation.current) return
    appliedConfirmation.current = confirmedOperation
    setArrivedConfirmation(confirmedOperation)
    if (confirmedOperation?.payload.taskId !== taskId) return
    if (confirmedOperation.editDraft !== undefined && readDraft(taskId) === confirmedOperation.editDraft) {
      setDraftState(confirmedOperation.editDraft)
      if (!confirmedOperation.editDraft) refocusActions()
    }
    const { mode, message: current } = handoffLive.current
    const { type, payload } = confirmedOperation
    if (mode === 'transfer' && type === 'task.handoff' && current === payload.message && handoffLive.current.to === payload.to) finishHandoff(mode, payload.to)
    if (mode === 'todo' && type === 'todo.add' && current === payload.text && handoffLive.current.to === payload.to) finishHandoff(mode, payload.to)
  }, [confirmedOperation, taskId, finishHandoff, readDraft, refocusActions])
  useEffect(() => {
    let stale = false
    request(
      `/automerge/task/${taskId}/context${actor ? `?actor=${encodeURIComponent(actor)}` : ''}`,
    )
      .then((value) => {
        if (!stale) {
          setContext(value)
          setFailure(null)
        }
      })
      .catch((error) => {
        if (!stale) setFailure(error)
      })
    return () => {
      stale = true
    }
  }, [taskId, actor, heads, lookups.activityVersion, request, contextAttempt])
  const taskActivity = useActivityPages(request, { query: new URLSearchParams({ subject: taskId, omit: 'comment.add', limit: ACTIVITY_PAGE, order: 'chronological' }).toString(),
    version: lookups.activityVersion, active: Boolean(context) })
  const pickups = useActivityPages(request, { query: new URLSearchParams({ subject: taskId, type: 'mention.pickup', limit: ACTIVITY_PAGE, order: 'chronological' }).toString(),
    version: lookups.activityVersion, active: Boolean(context) })
  // Pre-index delivered mentions by comment ID so Markdown blocks receive stable Map references.
  const deliveredByCommentId = useMemo(() => {
    const map = new Map()
    if (!context?.mentions?.length) return map
    for (const mention of context.mentions) {
      const target = actors[mention.toActorId]
      if (!target) continue
      let delivered = map.get(mention.commentId)
      if (!delivered) { delivered = new Map(); map.set(mention.commentId, delivered) }
      delivered.set(String(target.handle).toLowerCase(), labelActor(target))
    }
    return map
  }, [context?.mentions, actors])
  const historyRows = useMemo(
    () => sortEvents(activityRows({ activity: taskActivity.entries, attribution: lookups.attribution })),
    [taskActivity.entries, lookups.attribution],
  )
  const pickupRows = useMemo(
    () => activityRows({ activity: pickups.entries, attribution: lookups.attribution }).filter(row => row.type === 'mention.pickup'),
    [pickups.entries, lookups.attribution],
  )
  const panelHeading = (
    <div className="panel-heading task-panel-heading">
      <h2 className={context ? 'task-title' : undefined} tabIndex={0} ref={heading} onKeyDown={event => {
        const title = event.currentTarget
        if (title.scrollHeight <= title.clientHeight || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return
        if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return
        event.preventDefault()
        title.scrollBy({ top: title.clientHeight / 2 * (event.key === 'ArrowDown' ? 1 : -1) })
      }}>
        {context ? <bdi>{context.task.title}</bdi> : 'Task details'}
      </h2>
      <TaskPanelClose autoFocus={!context} onClose={onClose} />
    </div>
  )
  const readError = failure && (
    <div className="error" role="alert">
      <strong>{context ? 'Couldn’t refresh task' : 'Couldn’t open task'}</strong>
      <p>{failure.message}</p>
      <button type="button" onClick={() => {
        heading.current.focus({ preventScroll: true })
        setFailure(null)
        setContextAttempt(attempt => attempt + 1)
      }}>Retry</button>
    </div>
  )
  if (!context)
    return (
      <>
        {panelHeading}
        <div className="task-panel-body">
          {readError || <p role="status">Opening task…</p>}
          {todoNotice?.content ?? errorNotice}
        </div>
      </>
    )
  const { task, comments, conflicts, revisions } = context
  const todos = comments.filter(comment => comment.todo)
  const inlineTodoNotice = !draft && todos.some(comment => comment.id === todoNotice?.id)
  const confirmedTodo = confirmedOperation === arrivedConfirmation && confirmedOperation?.type === 'todo.complete' && todos.some(comment =>
    comment.id === confirmedOperation.payload.commentId && comment.todo.completion)
  // History is the task's Activity entries, each derived from the change that wrote it, newest first.
  const canWrite = Boolean(actor) && !busy
  const pickupEntry = row => <PickupEntry key={row.operationId} row={row} lookups={lookups} taskId={taskId}
    canWrite={canWrite} submit={submit} sessionRef={pickupSession} />
  const inactivePickups = pickupRows.filter(row => !context.mentions.some(mention => mention.id === row.entry.shows.payload.mentionId))
  const newCount = actor ? comments.filter(comment => isNewComment(comment, actor)).length : 0
  const handoffRevisions = { assignee: revisions.assignee }
  const openHandoff = mode => {
    actionSummary.current?.parentElement.removeAttribute('open')
    focusRecipient.current = true
    setHandoffDone(null)
    setHandoffBase(mode === 'transfer' ? handoffRevisions : null)
    setHandoffMode(mode)
  }
  const showTodos = !draft && (todos.length > 0 || assigningTodo)
  const assignTodo = !handoffOpen && <button type="button" className="quiet-button" ref={todos.length > 0 ? todoOpener : undefined}
    disabled={!canWrite} onClick={() => openHandoff('todo')}>Assign to-do</button>
  const statusLabel = conflicts.outcome ? 'Outcome disputed' : LABELS[task.outcome ?? task.state]
  const handoffStale = handoffBase && JSON.stringify(handoffBase.assignee) !== JSON.stringify(revisions.assignee)
  // A receipt can arrive before the context refresh. Its previous revision
  // is older than the rebased draft, so wait for context to catch up.
  const previousRevisions = draft && confirmedOperation?.editDraft === draft
    ? confirmedOperation.payload.expectedRevisions
    : {}
  const newerFields = draft
    ? Object.keys(draft.fields).filter(field => {
      const observed = JSON.stringify(revisions[field])
      return observed !== JSON.stringify(draft.revisions[field]) &&
        (!Object.hasOwn(previousRevisions, field) || observed !== JSON.stringify(previousRevisions[field]))
    })
    : []
  const newerGroups = newerAuthors({ fields: newerFields, id: taskId, revisions, attribution: lookups.attribution, activity: context.revisionActivity ?? taskActivity.entries })
  const listFields = fields => fields.length < 2 ? fields.join('') : `${fields.slice(0, -1).join(', ')} and ${fields.at(-1)}`
  const newerNotice = newerGroups.map(({ by, unconfirmed, fields }) =>
    `${by ? `${labelActor(actors[by])}${unconfirmed ? ' (unconfirmed, see Activity)' : ''}` : 'Someone'} saved ${fields.length === 1 && fields[0] === 'tags' ? '' : 'a '}newer ${listFields(fields)}`).join('; ')
  const here = session.focus[taskId] ? focusedActors(session.actorsById, session.focus[taskId]) : []
  // An edit error falls back to the panel top once its form has closed.
  // A handoff error does too while its form is closed, so Retry stays visible.
  const formSlot = (errorSlot === 'task.update' && !draft) || (['task.handoff', 'todo.add'].includes(errorSlot) && !handoffOpen)
    ? 'panel'
    : errorSlot
  const noticeFor = slot => formSlot === slot && errorNotice
  const handoffEditor = handoffOpen && (
    <form
      ref={handoffForm}
      onFocusCapture={() => {
        if (!assigningTodo) setHandoffBase(current => current ?? handoffRevisions)
      }}
      onSubmit={async (event) => {
        event.preventDefault()
        flushDraft(handoffDraftName(taskId))
        const sent = assigningTodo
          ? { taskId, to, text: handoffMessage }
          : { taskId, to, message: handoffMessage, expectedRevisions: handoffBase }
        const receipt = await submit(assigningTodo ? 'todo.add' : 'task.handoff', sent)
        const { mode, message: current, to: recipient } = handoffLive.current
        if (!receipt) refocusHandoff()
        else if (mode === handoffMode && current === handoffMessage && recipient === to) finishHandoff(mode, to)
      }}
    >
      {handoffRestored && <RestoredDraft />}
      {handoffStale && (
        <div className="notice" role="status">
          <p>This task changed while you were writing: now {labelActor(actors[task.assignee])} · {LABELS[task.state]}. Your draft is preserved.</p>
          <button
            type="button"
            disabled={!canWrite}
            onClick={() => {
              setHandoffBase(handoffRevisions)
            }}
          >
            Use latest task details
          </button>
        </div>
      )}
      <SelectActor
        label="Recipient"
        actors={actors}
        value={to}
        onChange={setTo}
      />
      <label>
        {assigningTodo ? 'To-do' : 'Handoff message'}
        <textarea
          aria-label={assigningTodo ? 'To-do' : 'Handoff message'}
          required
          value={handoffMessage}
          onChange={(event) => setHandoffMessage(event.target.value)}
          onBlur={() => flushDraft(handoffDraftName(taskId))}
        />
      </label>
      {noticeFor(assigningTodo ? 'todo.add' : 'task.handoff')}
      <div className="actions">
        <button className="primary" ref={handoffButton} disabled={!canWrite || !to || handoffStale || !handoffMessage.trim()}>{assigningTodo ? 'Assign to-do' : 'Hand off'}</button>
        <button
          type="button"
          onClick={() => {
            setHandoffMode(null)
            setTo('')
            setHandoffMessage('')
            setHandoffBase(null)
            clearError()
            if (assigningTodo && todos.length > 0) refocusTodoOpener()
            else refocusActions()
          }}
        >
          Cancel
        </button>
      </div>
    </form>
  )
  const details = (
    <div className="task-panel-body">
      <div className="task-overview">
        <div className="task-context">
          <div className="task-meta">
            <p className="task-identifiers">
              <strong>{statusLabel}</strong>
              <span><bdi>{labelActor(actors[task.assignee])}</bdi>{' · '}<span className="priority">{task.priority}</span></span>
            </p>
            {here.length > 0 && <div className="here-now">
              <span className="muted">Here now</span>
              <AvatarStack actors={here} index={session.index} max={6} size="sm" label="Here now" labelSuffix=", on this task"
                onOpen={session.onOpenProfile} />
            </div>}
          </div>
          {!conflicts.outcome && <OutcomeReason reason={task.outcomeReason} />}
          {context.veins?.length > 0 && <p className="muted">Veins: {context.veins.map(vein => vein.title).join(', ')}</p>}
        </div>
        {!draft && actor && (
          <details className="task-action-disclosure">
            <summary className="quiet-button" ref={actionSummary}>Task actions <Chevron /></summary>
            <div className="task-secondary-actions">
              {!handoffOpen && !conflicts.outcome && (
                <OutcomeControl kind="task" record={task} revisions={revisions} submit={submit} disabled={!canWrite} verdicts={verdicts} />
              )}
              <div className="actions">
                <button type="button" className="quiet-button" disabled={!canWrite} onClick={() => setDraft({
                  fields: Object.fromEntries(
                    ['title', 'description', 'outcome', 'priority', 'assignee', 'tags'].map(field => [field, task[field]]),
                  ),
                  revisions,
                })}>Edit task</button>
                {!handoffOpen && <button type="button" className="quiet-button" disabled={!canWrite || Boolean(conflicts.assignee)}
                  onClick={() => openHandoff('transfer')}>Hand off work</button>}
                {todos.length === 0 && assignTodo}
              </div>
            </div>
          </details>
        )}
      </div>
      {handoffDone && (
        <p role="status" className="muted">
          {handoffDone.mode === 'todo' ? 'To-do assigned to' : 'Handed off to'} {actorName(actors, handoffDone.to)}.
        </p>
      )}
      {emptyFields(context.unreadable, 'task', taskId).length > 0 && <p className="notice warning" role="status">
        Shown empty, because what this task holds there can’t be read: {emptyFields(context.unreadable, 'task', taskId).join(', ')}.</p>}
      {readError}
      {lookups.attribution?.summary?.activityRefreshing && <p className="muted" role="status">Checking authorship…</p>}
      {!inlineTodoNotice && !FORM_SLOTS.includes(formSlot) && (todoNotice?.content ?? errorNotice)}
      {(context.integrityConflicts ?? []).map(group => (
        <section className="conflict integrity-conflict" key={group.requestId} aria-label="Operation integrity conflict">
          <h3>Unresolved operation ID conflict</h3>
          <p>Retry key {group.requestId} acknowledged different requests. Both are preserved. Inspection does not replay or repair them.</p>
          {group.variants.map(variant => (
            <details key={variant.fingerprint}>
              <summary>{variant.type} by {variant.actorId} — {variant.fingerprint}</summary>
              <pre>{JSON.stringify(variant, null, 2)}</pre>
            </details>
          ))}
        </section>
      ))}
      {Object.entries(conflicts).map(([field, choices]) => (
        <section className="conflict" key={field}>
          <h3>Resolve {field}</h3>
          <p>Both edits are preserved. Choose the value to keep.</p>
          {choices.map((choice) => (
            <div key={choice.operationId}>
              <strong>{labelActor(actors[choice.actorId])}</strong>
              <AuthorshipNote attribution={lookups.attribution} author={labelActor(actors[choice.actorId])}
                changed={alternativeChangedBySomeoneElse(lookups.attribution, 'threadFields', `${taskId}:${field}`, choice.operationId)} />
              <p>
                {field === 'outcome' ? LABELS[choice.value] ?? 'No outcome'
                  : typeof choice.value === 'string' ? choice.value : JSON.stringify(choice.value)}
              </p>
              {field === 'outcome' && <OutcomeReason reason={choice.reason} />}
              <button
                aria-description={field === 'outcome' ? choice.reason : undefined}
                disabled={!canWrite}
                onClick={() =>
                  submit('task.resolve', {
                    taskId,
                    field,
                    value: choice.value,
                    ...(field === 'outcome' && choice.reason ? { reason: choice.reason } : {}),
                    expectedRevisions: revisions[field],
                  })
                }
              >
                Keep this {field}
              </button>
            </div>
          ))}
        </section>
      ))}
      {draft && newerFields.length > 0 && (
        <div className="notice warning draft-notice" role="status">
          <p>
            {newerNotice} since
            you started editing. Your draft is unchanged.
          </p>
          <p className="muted small">If you also changed {newerFields.length === 1 ? 'that field' : 'those fields'}, saving is
            refused until you choose. Basing your draft on the latest version makes your save an explicit replacement.</p>
          <button type="button" onClick={() => {
            // Fields this user never touched follow the latest version; fields they changed stay as an explicit replacement.
            const current = readDraft(taskId)
            const edited = current.edited ?? current.fields
            const untouched = field => JSON.stringify(edited[field]) === JSON.stringify(current.fields[field])
            const latest = Object.fromEntries(newerFields.map(field => [field, task[field]]))
            const tagsUntouched = (current.tagsText ?? current.fields.tags.join(', ')) === current.fields.tags.join(', ')
            setDraft({
              ...current,
              fields: { ...current.fields, ...latest },
              revisions: { ...current.revisions, ...Object.fromEntries(newerFields.map(field => [field, revisions[field]])) },
              edited: { ...edited, ...Object.fromEntries(newerFields.filter(untouched).map(field => [field, task[field]])) },
              tagsText: newerFields.includes('tags') && tagsUntouched ? task.tags.join(', ') : current.tagsText,
              // The form seeds its state once, so a rebase remounts it on the new base.
              generation: (current.generation ?? 0) + 1,
            })
          }}>Base my draft on the latest version</button>
        </div>
      )}
      {draft ? (
        <TaskForm
          key={draft.generation ?? 0}
          editing
          actors={actors}
          busy={busy}
          initial={draft.edited ?? draft.fields}
          initialTags={draft.tagsText}
          saved={draft.fields}
          onChange={persistDraftEdits}
          notice={noticeFor('task.update')}
          onClose={() => { setDraft(null); clearError(); refocusActions() }}
          onSubmit={async (fields) => {
            flushDraft(taskId)
            const updates = Object.fromEntries(
              Object.entries(fields).filter(
                ([key, value]) =>
                  JSON.stringify(value) !== JSON.stringify(draft.fields[key]),
              ),
            )
            if (!Object.keys(updates).length) {
              setDraft(null)
              refocusActions()
              return true
            }
            return submit('task.update', {
              taskId,
              updates,
              expectedRevisions: Object.fromEntries(
                Object.keys(updates).map(key => [key, draft.revisions[key]]),
              ),
            }, { fromEditor: true })
          }}
        />
      ) : <MarkdownBody>{task.description || 'No description yet.'}</MarkdownBody>}
      {showTodos && (
        <section className="task-todos" aria-labelledby="task-todos-heading">
          <div className="section-heading">
            <h3 id="task-todos-heading">To-dos</h3>
            {assignTodo}
          </div>
          <div className="task-todo-status muted small" role="status">
            {confirmedTodo && <span key={confirmedOperation.operationId}>To-do marked done.</span>}
          </div>
          {todos.length > 0 && <ul role="list">
            {todos.map(({ id, content, todo }) => (
              <li key={id} id={`todo-item-${id}`} className="task-todo-row" tabIndex={-1}>
                <label className="task-todo-control">
                  <input
                    id={`todo-check-${id}`}
                    type="checkbox"
                    aria-labelledby={`todo-text-${id}`}
                    checked={Boolean(todo.completion)}
                    disabled={!canWrite || pendingTodoId === id || Boolean(todo.completion)}
                    onChange={event => {
                      event.currentTarget.closest('li').focus({ preventScroll: true })
                      void submit('todo.complete', { commentId: id })
                    }}
                  />
                </label>
                <div>
                  <div id={`todo-text-${id}`}>
                    <MarkdownBody labelFor={`todo-check-${id}`} assigneeHandle={actors[todo.assignee]?.handle || todo.assignee}
                      deliveredMentions={deliveredByCommentId.get(id) ?? null}>{content}</MarkdownBody>
                  </div>
                  {todo.completions.map(done => <p className="task-todo-done muted" key={done.operationId}>
                    <strong>Done</strong> by <bdi>{actorName(actors, done.actorId)}</bdi>
                  </p>)}
                </div>
                {id === todoNotice?.id && todoNotice.content}
              </li>
            ))}
          </ul>}
          {assigningTodo && handoffEditor}
        </section>
      )}
      {!draft && handoffMode === 'transfer' && (
        <section className="task-handoff">
          <h3>Hand off work</h3>
          {handoffEditor}
        </section>
      )}
      <section className="task-discussion">
        <div className="section-heading">
          <div className="discussion-title">
            <h3 ref={commentsHeading} tabIndex={-1}>
              Comments{comments.length > 0 && <span className="count"> {comments.length}</span>}
              {actor && newCount > 0 && <span className="comment-new-count"> · {newCount} new</span>}
            </h3>
            <PendingReplication status={status} connected={connected} heads={heads} />
          </div>
          {newCount > 0 && (
            <button
              className="quiet-button"
              disabled={!canWrite}
              onClick={event => {
                if (document.activeElement === event.currentTarget) commentsHeading.current.focus({ preventScroll: true })
                void submit('read.mark', { taskId, comments: newReceipts(comments, actor) })
              }}
            >
              Mark all read
            </button>
          )}
        </div>
        {comments.map((comment) => {
          const isNew = isNewComment(comment, actor)
          const todo = comment.todo
          const hasConflict = comment.conflicts.length > 0
          const distinctAuthors = comment.conflicts.some(choice => choice.actorId !== comment.actorId)
          return (
            <article className={`comment${todo ? ' todo-activity' : ''}${isNew ? ' is-new' : ''}`} key={comment.id}>
              <div className="comment-head">
                <div className="comment-byline">
                  <strong><bdi>{labelActor(actors[comment.actorId])}</bdi></strong>
                  {isNew && <span className="comment-tag">New</span>}
                </div>
                <time dateTime={comment.timestamp} dir="auto">{lookups.dates.medium(new Date(comment.timestamp))}</time>
              </div>
              {/* The comment as it is now names its recorded author, with no signer line; a change by anyone else to it says so. */}
              <AuthorshipNote attribution={lookups.attribution} author="its author" link="See Activity for who made each change."
                changed={changedBySomeoneElse(lookups.attribution, comment.id)} />
              {!todo && !hasConflict && (
                <MarkdownBody deliveredMentions={deliveredByCommentId.get(comment.id) ?? null}>{comment.content}</MarkdownBody>
              )}
              {todo && <div className="comment-todo">
                {showTodos ? (
                  <button type="button" className="quiet-button todo-activity-link" aria-describedby={`todo-text-${comment.id}`} onClick={() => {
                    const item = document.getElementById(`todo-item-${comment.id}`)
                    item.scrollIntoView({ block: 'center' })
                    item.focus({ preventScroll: true })
                  }}>To-do for <bdi>{actorName(actors, todo.assignee)}</bdi></button>
                ) : <span>To-do for <bdi>{actorName(actors, todo.assignee)}</bdi></span>}
                {todo.completions.map(completion => <div key={completion.operationId}><span>Done by <bdi>{actorName(actors, completion.actorId)}</bdi></span> · <time dateTime={completion.timestamp} dir="auto">
                  {lookups.dates.medium(new Date(completion.timestamp))}
                </time></div>)}
              </div>}
              {hasConflict && comment.actorId !== actor && (
                <p className="muted small">Only the comment author can resolve these edits.</p>
              )}
              {hasConflict && (
                <div className="conflict comment-conflict" role="group" aria-label="Competing comment edits">
                  {comment.conflicts.map(choice => (
                    <div key={choice.operationId}>
                      {distinctAuthors && <strong><bdi>{labelActor(actors[choice.actorId])}</bdi></strong>}
                      <AuthorshipNote attribution={lookups.attribution} author={labelActor(actors[choice.actorId])}
                        changed={alternativeChangedBySomeoneElse(lookups.attribution, 'commentBodies', comment.id, choice.operationId)} />
                      <MarkdownBody>{choice.value}</MarkdownBody>
                      <button
                        disabled={!canWrite || comment.actorId !== actor}
                        onClick={() =>
                          submit('comment.resolve', {
                            commentId: comment.id,
                            text: choice.value,
                            expectedRevisions: comment.revisionIds,
                          })
                        }
                      >
                        Keep this comment
                      </button>
                    </div>
                  ))}
                </div>
              )}
              {context.mentions.filter(mention => mention.commentId === comment.id).map(mention => (
                <section key={mention.id} className="mention-pickups" aria-label={`Pickups for ${actorName(actors, mention.toActorId)}`}>
                  <button className="quiet-button" disabled={!canWrite} onClick={() => submit('mention.pickup', {
                    action: 'start', sessionRef: pickupSession, mentionId: mention.id,
                  })}>Pick up for <bdi>{actorName(actors, mention.toActorId)}</bdi></button>
                  <p className="muted small">Others can still pick this up. Only the machine signature is verified.</p>
                  {pickupRows.filter(row => row.entry.shows.payload.mentionId === mention.id).map(pickupEntry)}
                </section>
              ))}
            </article>
          )
        })}
        {inactivePickups.length > 0 && <section><h4>Pickups on earlier mentions</h4>{inactivePickups.map(pickupEntry)}</section>}
        {pickups.failure && <div role="alert">{pickups.failure.message} <button onClick={pickups.retry}>Reload pickups</button></div>}
        {(pickups.loading || pickups.refreshing) && <p role="status">Reading pickups…</p>}
        {pickups.cursor && <button disabled={pickups.loadingOlder} onClick={() => pickups.older()}>Show older pickups</button>}
      </section>
      <div className="task-supporting">
        {session.canControl && <TaskAgentRuns request={request} actors={actors} taskId={taskId} actor={actor} />}
        <IssueLinks taskId={taskId} issues={context.issues ?? []} canWrite={canWrite} submit={submit}
          notice={noticeFor('task.link-issue') || noticeFor('task.unlink-issue')} />
        {context.evidence.length > 0 && <section>
          <h3>Evidence</h3>
          {context.evidence.map((commit, index) => (
              <article key={`${commit.hash}:${index}`}>
                <code>{commit.hash}</code>
                <p>{commit.message}</p>
              </article>
            ))}
        </section>}
        <section>
          <h3>History</h3>
          {(taskActivity.loading || taskActivity.refreshing || lookups.activityRefreshing) && <p role="status">Reading history…</p>}
          {taskActivity.failure && <div role="alert"><p>{taskActivity.failure.message}</p><button onClick={taskActivity.retry}>Reload History</button></div>}
          {historyRows.length > 0 && <CurrentLegend />}
          {historyRows.map(event => (
            <EventRow
              key={event.operationId}
              event={event}
              lookups={lookups}
              within={taskId}
              formatTime={lookups.dates.medium}
            />
          ))}
          {taskActivity.cursor && <button type="button" disabled={taskActivity.loadingOlder} onClick={() => taskActivity.older()}>Show older history</button>}
        </section>
      </div>
    </div>
  )
  return (
    <>
      {panelHeading}
      {details}
      <CommentComposer
        taskId={taskId}
        actors={actors}
        canWrite={canWrite}
        secondary={Boolean(draft || handoffOpen)}
        commentDraftStore={commentDraftStore}
        confirmedOperation={confirmedOperation}
        submit={submit}
        notice={noticeFor('comment.add')}
      />
    </>
  )
}
