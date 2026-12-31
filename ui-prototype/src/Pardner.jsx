import { Fragment, cloneElement, memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { OUTCOMES, STATE_LABELS as LABELS, WORK_STATES } from '@pardner/domain-vocab'
import { Tabs, TabsList, TabsPanel, TabsTab } from '@ui-sdk/react/tabs'
import { Dialog, DialogContent } from '@ui-sdk/react/dialog'
import ActorMarkdown from './ActorMarkdown.jsx'
import Chevron from './Chevron.jsx'
import './pardner.css'
import { boardIds, createOperationId } from './operation-id.js'
import { createConnection, loadConfiguration, websocketUrl } from './connection.js'
import { createBoardProgress } from './board-progress.js'
import { AgentSetupDialog, TaskAgentRuns } from './ControlPane.jsx'
import ClientApp from './ClientApp.jsx'
import { Failure } from './Failure.jsx'
import { Tooltip, TooltipContent, TooltipTrigger } from '@ui-sdk/react/tooltip'
import { AvatarStack } from './Avatar.jsx'
import { PRESENCE_LABELS, presenceOf } from './presence.js'
import RecordConflicts from './RecordConflicts.jsx'
import { disputedOutcomeText } from './record-conflicts.js'
import { BoardStatus, PendingReplication } from './BoardStatus.jsx'
import { isNewComment, newReceipts } from './comments.js'
import { mentionHint, remarkMentionChips, unmatchedHandles } from './mentions.js'
import { describeEvent, sortEvents, table } from './events.js'
import { boardData, dictionary } from './board-data.js'
import { BY_ID, WithDraft, createDraftStore, putDraft, useKeptDraft, useStored } from './draft-store.js'
import { withBoardChanges } from '../../shared/board-changes.js'
import { openRequests, verdictReason, verdictsDue } from '../../shared/requests.js'
import RequestEntry, { entryPlace, requestFocusTarget } from './RequestEntry.jsx'
import { emptyFields, unreadableLines } from './unreadable.js'
import { useActivityPages } from './activity-pages.js'
import { activityRows, alternativeChangedBySomeoneElse, authorshipNote, changedBySomeoneElse, describeChange, describeRecord, emptyReview, newerAuthors, reviewNotice, rootAuthorshipNote, signerLine, staleOutcomeNotice } from './attribution.js'

const OutcomeOptions = () => <><option value="">No outcome</option>{OUTCOMES.map(value =>
  <option key={value} value={value}>{LABELS[value]}</option>)}</>
const openTodoLabel = count => `${count} open ${count === 1 ? 'to-do' : 'to-dos'}`
// How long the open connection may take to answer once the service has answered a request sent at the same moment. Both
// wait for the same busy service, so this is time for the connection alone: a board being sent, or drawn by this page.
const ANSWER_LIMIT_MS = 2000
// How long a change the service already holds may take to reach this page, before the page asks for it again.
const BOARD_LIMIT_MS = 10000
// The browser reports one return as several events. Those that arrive this soon after the first, without the page being
// hidden in between, are one return.
const ONE_RETURN_MS = 500
// How long to wait before asking again for a project that did not come in time.
const PROJECT_RETRY_MS = 5000
const actorName = (actors, id) => actors[id]?.displayName || actors[id]?.handle || id
const ACTIVITY_SHOWS = [
  ['changes', 'All changes'], ['review', 'Needs review'], ['work', 'Assignments, to-dos and outcomes'], ['comments', 'Comments'],
  ['commits', 'Commits and branches'], ['plans', 'Goals and veins'], ['members', 'People and machines'], ['actors', 'Actors registered'], ['reads', 'Read receipts'],
]
const ACTIVITY_PAGE = 100
const dayStart = date => new Date(date.getFullYear(), date.getMonth(), date.getDate())
function dayHeading(date, now = new Date()) {
  const days = Math.round((dayStart(now) - dayStart(date)) / 86400000)
  if (days === 0) return 'Today'
  if (days === 1) return 'Yesterday'
  return date.toLocaleDateString(undefined, {
    weekday: 'long', month: 'long', day: 'numeric', ...(date.getFullYear() === now.getFullYear() ? {} : { year: 'numeric' }),
  })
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
function TaskPanel({ label, modal, onClose, notice = null, children }) {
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
    <DialogContent ref={panel} className="side-panel" inline aria-label={label} initialFocus="none" finalFocus="none"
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
function MarkdownBody({ children, extraPlugins = [], labelFor, assigneeHandle }) {
  return (
    <div className="markdown">
      <ActorMarkdown extraPlugins={extraPlugins} labelFor={labelFor} assigneeHandle={assigneeHandle}>{children}</ActorMarkdown>
    </div>
  )
}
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
    // The marks a screen reader hears, and a copy keeps, where the eye has the highlight.
    if (part.proposed) return <bdi key={index} className="proposed-name"><span className="visually-hidden">“</span>{part.label}<span className="visually-hidden">” (proposed name)</span></bdi>
    if (part.subject === 'person' || part.subject === 'machine') return <NameLink key={index} part={part} session={handlers.session} />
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

// A person, agent or machine in an entry: hover or focus says who it is, a press opens the profile. The name is
// styled rather than quoted, and only a real one is a control, so a name can't pass for Pardner's own words. Without a
// session (History) or an Actor it opens nothing. An agent's name read from its record is not marked as looked up now.
function NameLink({ part, session }) {
  const actor = session?.actorsById?.[part.actorId]
  const written = part.current === false
  if (!actor) return written ? <bdi>{part.label}</bdi> : <span className="current-label" title={CURRENT_TITLE}><bdi>{part.label}</bdi></span>
  const machine = part.subject === 'machine'
  const state = presenceOf(session.index, actor.id)
  return <Tooltip delay={300}>
    <TooltipTrigger type="button" className={written ? 'subject name-link' : 'subject name-link current-label'} onClick={event => session.onOpenProfile(actor, event.currentTarget)}><bdi>{part.label}</bdi></TooltipTrigger>
    <TooltipContent className="avatar-preview" container={document.body} side="bottom" sideOffset={6} collisionPadding={12}>
      <strong><bdi>{written ? actor.displayName || actor.handle || part.label : part.label}</bdi></strong>
      {machine ? part.removed && <div className="muted small">Removed from the project</div>
        : <div className="muted small">{actor.kind === 'agent' ? 'Agent' : 'Human'} · {actor.removed ? 'Removed from the project' : <span className="presence-text" data-presence={state}>{PRESENCE_LABELS[state]}</span>}</div>}
      {part.shortId && <div className="muted small">{machine ? 'Machine' : 'Person'} ID ending {part.shortId}</div>}
      {machine && <div className="muted small">Opens {part.owner ? <><bdi>{part.owner}</bdi>’s</> : 'its owner’s'} profile</div>}
    </TooltipContent>
  </Tooltip>
}

// One Activity entry as a plain sentence, derived from the change that wrote it (lib/activity.js on the service):
// what it shows is what that change wrote, and its signer line is that change's own verdict. Names and titles are
// looked up now and marked so. Activity passes handlers so subjects become buttons; History passes none and stays
// plain text.
function EventRow({ event: row, lookups, within, onTask, onVein, onGoal, session, formatTime, ...articleProps }) {
  const { attribution } = lookups
  const { entry } = row
  const description = entry.kind === 'record' ? describeRecord(row, attribution) : entry.kind === 'unrecognised' ? describeChange(row, attribution)
    : describeEvent(entry.shows ?? {}, lookups, { within })
  const signer = signerLine(attribution, entry, row.claimLabels)
  const when = new Date(row.timestamp || 0)
  // A time a date cannot show is unknown, never a failure of the row.
  const timed = Boolean(row.timestamp) && Number.isFinite(when.getTime())
  const handlers = { task: onTask, vein: onVein, goal: onGoal, session }
  return (
    <article className="event" {...articleProps}>
      <p className="event-line">
        <strong>{description.actorLink ? renderParts([description.actorLink], handlers) : description.actor}</strong>
        {renderParts(description.parts, handlers)}
      </p>
      {description.detail && <p className="event-detail">{renderParts(description.detailParts ?? [description.detail], handlers)}</p>}
      {description.excerpt && <p className="event-detail">{description.excerpt}</p>}
      {signer && <p className="event-signer" data-tone={signer.tone}>{renderParts(signer.parts, handlers)}</p>}
      {/* A record's own signature covers the record, not this time: it is when a machine wrote it to the board. */}
      {timed ? <time dateTime={when.toISOString()} title={entry.kind === 'record' ? `${when.toLocaleString()}: when a machine wrote this record to the board. The record’s signer didn’t sign this time.` : when.toLocaleString()}>
        {entry.kind === 'record' ? `Written to the board ${formatTime(when)}` : formatTime(when)}</time> : <time className="muted">Time unknown</time>}
    </article>
  )
}

/** The note Activity and History carry: what is verified, what is the author's description, and what is looked up now. */
const CurrentLegend = ({ linked = false }) => <p className="muted current-legend">Only the signer line is verified. What an entry says is its author’s description, checked against what the change wrote where Pardner can. Names and titles {linked ? 'that are links, or marked' : 'marked'} <Current>like this</Current>{linked ? ',' : ''} are as they are now.</p>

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
export function Workspace({ config, reloadConfiguration, session }) {
  const client = useMemo(() => createConnection(config), [config])
  // The session prop changes every render (presence, header); callbacks read it through this ref.
  const sessionRef = useRef(session)
  const [pickupSession] = useState(() => 'session-' + createOperationId().replaceAll('-', ''))
  // The project grants control to people on this computer.
  const canControl = Boolean(session.canControl)
  sessionRef.current = session
  // Desktop task panels open below the client header so project controls stay reachable.
  const headerRef = useRef(null)
  const [headerHeight, setHeaderHeight] = useState(0)
  useEffect(() => {
    const element = headerRef.current
    if (!element || typeof ResizeObserver !== 'function') return
    const observer = new ResizeObserver(() => setHeaderHeight(Math.ceil(element.getBoundingClientRect().height)))
    observer.observe(element)
    return () => observer.disconnect()
  })
  const [connectionError, setConnectionError] = useState(null)
  const connectionAlert = useRef(null)
  const [doc, setDoc] = useState(null)
  const [status, setStatus] = useState(null)
  const [connected, setConnected] = useState(false)
  const actor = config.actorId
  const [selected, setSelected] = useState(() => client.preferences().selected || null)
  const [creating, setCreating] = useState(false)
  // Every draft (New task, task edits, comments, handoffs) is kept in this tab's sessionStorage under the project and
  // signed-in Actor, so it survives closing its panel, reloading and switching projects. Nothing is sent until submitted.
  const drafts = useRef(new Map())
  const readDraft = useCallback(name => drafts.current.has(name)
    ? drafts.current.get(name)
    : client.draft(name), [client])
  // Names of drafts whose latest text is only in memory because this tab's storage refused it.
  const [unkeptDrafts, setUnkeptDrafts] = useState(() => new Set())
  const saveDraft = useCallback((name, draft) => {
    drafts.current.set(name, draft)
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
  const unkeptNotice = unkeptDrafts.size > 0 && <div className="notice warning draft-storage-notice" role="status">
    <p>Your latest draft couldn’t be kept on this device. It stays while this page is open, but reloading or switching
      projects loses it.</p>
  </div>
  // These drafts live in stores that Workspace only holds, so a key renders the form that reads one and not the board.
  const verdictDrafts = useKeptDraft(VERDICT_DRAFTS, readDraft, saveDraft, BY_ID)
  const commentDrafts = useKeptDraft(COMMENT_DRAFTS, readDraft, saveDraft, BY_ID)
  const fullWidth = useFullWidthPanel()
  const panelOpen = Boolean(selected || creating)
  const modalPanel = fullWidth && panelOpen
  // The New task draft ({ fields, tags }); null means the defaults.
  const newTaskDraft = useKeptDraft(NEW_TASK_DRAFT, readDraft, saveDraft)
  const [view, setView] = useState(() => {
    const saved = client.preferences().view
    return saved === 'goals' || saved === 'activity' ? saved : 'board'
  })
  const [filter, setFilter] = useState(() => client.preferences().filter || '')
  const [stateFilter, setStateFilter] = useState(() => WORK_STATES.includes(client.preferences().stateFilter) ? client.preferences().stateFilter : '')
  const [todoFilter, setTodoFilter] = useState('')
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
  const [pending, setPending] = useState(() => client.pending())
  const retryFocus = useRef(null)
  // Where the last Mark done in My to-dos was pressed, so a Retry from the page notice lands back in the list.
  const markedRequest = useRef(null)
  const inflight = useRef(false)
  const docUpdates = useRef(0)
  const shownHeads = useRef()
  shownHeads.current = doc?.heads?.join(',')
  // Requests for the status, numbered as they start, and the number of the one that is shown.
  const statusAsked = useRef(0)
  const statusShown = useRef(0)
  const [progress] = useState(createBoardProgress)
  // Whether to ask for only what changes. After an update that did not follow, every later connection sends whole boards.
  const changes = useRef(true)
  // Whole boards read, numbered as they start, and the number of the last one shown.
  const readsAsked = useRef(0)
  const readShown = useRef(0)
  const [retryGeneration, setRetryGeneration] = useState(0)
  // Focus: the control that opened the current panel ({ taskId } for a card, else
  // the element), and which open has already moved focus to its heading.
  const opener = useRef(null)
  const openCount = useRef(0)
  const headingFocusedFor = useRef(0)
  const newTaskButton = useRef(null)
  const viewNav = useRef(null)
  const boardViewport = useRef(null)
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
  // `show()` leaves the status alone when a request that started later, or the live connection, has already set it.
  const readStatus = useCallback(async () => {
    const number = ++statusAsked.current
    const state = await request('/automerge/status')
    return { state, show() {
      if (number <= statusShown.current) return
      statusShown.current = number
      setStatus(state)
    } }
  }, [request])
  // Resolves to the version read, and whether the page shows it or a later read. A board that came over the live
  // connection meanwhile stays, though it may be older.
  const refresh = useCallback(async () => {
    const number = ++readsAsked.current
    const observedDoc = docUpdates.current
    const [{ doc: next }, status] = await Promise.all([
      request('/automerge/doc'),
      readStatus(),
    ])
    if (next.workspaceId !== config.workspaceId) {
      await reloadConfiguration()
      throw Object.assign(new Error('The service workspace changed. Reopening the current workspace.'), { code: 'WORKSPACE_MISMATCH' })
    }
    const passed = number < readShown.current, current = observedDoc === docUpdates.current
    if (!passed && current) {
      readShown.current = number
      setDoc(boardData(next))
    }
    status.show()
    return { heads: next.heads, shown: passed || current }
  }, [request, readStatus, config.workspaceId, reloadConfiguration])
  const namesChanged = useRef(() => {})
  useEffect(() => {
    let stopped = false, socket, timer, openingTimer, attempt = 0, connecting = false
    let returnedAt = -Infinity, returnTimer, projectTimer, newest, namedWith
    // What the page asked over the open connection and has no answer to yet, oldest first. Answers come in the same order.
    const questions = []
    // Boards the service said it holds that have not reached this page. Each has its own time limit.
    const awaited = new Set()
    const forgetReturns = () => {
      clearTimeout(returnTimer)
      returnTimer = undefined
      clearTimeout(projectTimer)
      for (const waiting of [...questions.splice(0), ...awaited]) clearTimeout(waiting.timer)
      awaited.clear()
    }
    let restarting = false
    const restart = () => {
      if (restarting) return
      restarting = true
      setRetryGeneration(value => value + 1)
    }
    // The service names machines on the board from the project's people. Boards with the old names may still be on their
    // way here, so a change there needs a new connection. One that arrives while connecting is looked at once that is done.
    const renamed = actors => JSON.stringify(actors) !== namedWith
    namesChanged.current = actors => { if (!connecting && socket?.readyState === WebSocket.OPEN && renamed(actors)) restart() }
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
        namedWith = JSON.stringify(currentConfig.actors)
        await refresh()
        if (stopped) return
        const { ticket } = await request('/automerge/ws-ticket', {})
        if (stopped) return
        socket = new WebSocket(websocketUrl(currentConfig, location.href, ticket, { changes: changes.current }))
        // The last board this socket sent: a later update can name only what differs from it.
        let sent = null
        openingTimer = setTimeout(() => socket?.close(), 10000)
        socket.onopen = () => {
          clearTimeout(openingTimer)
          connecting = false
          attempt = 0
          setConnected(true)
          setConnectionError(null)
          namesChanged.current(sessionRef.current.actors)
        }
        socket.onmessage = (event) => {
          if (stopped) return
          try {
            const message = JSON.parse(event.data)
            if (message.type === 'pong') {
              const question = questions.shift()
              clearTimeout(question?.timer)
              question?.onAnswer?.()
            }
            if (message.doc && message.doc.workspaceId !== config.workspaceId) {
              socket.close()
              void reloadConfiguration().catch(failure => { if (!stopped) setConnectionError(failure) })
              return
            }
            if (message.doc) {
              const next = withBoardChanges(sent, message)
              if (!next) {
                changes.current = false
                return socket.close()
              }
              sent = boardData(next)
              docUpdates.current++
              setDoc(sent)
              for (const board of awaited) if (board.nextIsNewer || message.doc.heads?.join(',') === board.heads) {
                clearTimeout(board.timer)
                awaited.delete(board)
              }
            }
            if (message.status) {
              // Sent before the oldest open question was answered, so older than any status asked for since that question.
              const question = questions.find(question => question.status)
              const number = (question?.status ?? statusAsked.current + 1) - 1
              if (number >= statusShown.current) { statusShown.current = number; setStatus(message.status) }
              else question.skippedStatus = true
            }
            progress.received(message)
          } catch {
            setConnectionError(new Error('The service sent an unreadable update. Reconnecting…'))
            socket.close()
          }
        }
        socket.onclose = () => {
          clearTimeout(openingTimer)
          forgetReturns()
          connecting = false
          if (stopped) return
          progress.lost()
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
    const ask = question => {
      questions.push(question)
      socket.send(JSON.stringify({ type: 'ping' }))
    }
    // The service holds a board this page does not show, normally on its way here. A board that arrives meanwhile may be an
    // older one. Messages arrive in order, so any board after the answer to a question asked now is at least as new.
    const awaitBoard = heads => {
      const board = { heads, nextIsNewer: false }
      awaited.add(board)
      ask({ onAnswer() { board.nextIsNewer = true } })
      board.timer = setTimeout(async () => {
        // The page may have caught up without a sign of it, when a newer board arrived just before that answer.
        const current = await request('/automerge/status').then(state => state.heads?.join(','), () => null)
        if (!awaited.has(board)) return
        if (current === shownHeads.current) awaited.delete(board)
        // An edit saved just now differs too. Its board comes within moments and ends this wait.
        else board.timer = setTimeout(restart, ANSWER_LIMIT_MS)
      }, BOARD_LIMIT_MS)
    }
    // Back on the page with the connection open: ask over it whether it still works, instead of replacing it and reading
    // the whole board twice. Messages arrive in order, so its answer proves every board sent before is already here.
    // The small requests notice what the connection cannot tell: a lost session, a removal, a changed project or status.
    // Every return asks for itself, also while an earlier one still waits: the connection may have died in between.
    // Whatever leaves the page unsure that it shows the present ends in a new connection.
    const check = () => {
      const asked = socket, question = newest = { status: statusAsked.current + 1 }
      const replaced = () => stopped || asked.readyState !== WebSocket.OPEN
      const answered = () => !questions.includes(question)
      const failed = failure => {
        // A failure of an earlier return is left to the later one, which asks for the same.
        if (replaced() || (answered() && question !== newest)) return
        setConnected(false)
        setConnectionError(failure)
        restart()
      }
      // A status that came with a message was passed over for the one this return asked for. Which of them is newer is not
      // certain, so ask once more now that every such message is here.
      question.onAnswer = () => {
        if (question.skippedStatus) readStatus().then(({ show }) => { if (!replaced()) show() }).catch(failed)
      }
      ask(question)
      readStatus().then(({ state, show }) => {
        if (replaced()) return
        if (!answered()) question.timer = setTimeout(restart, ANSWER_LIMIT_MS)
        show()
        const heads = state.heads?.join(',')
        if (heads !== shownHeads.current) awaitBoard(heads)
      }).catch(failed)
      const readProject = () => reloadConfiguration().then(({ actors }) => {
        if (!replaced() && renamed(actors)) restart()
      }).catch(failure => {
        // This request can wait for the hub. Running out of time beside a connection that answers is not a lost connection.
        if (!answered() || failure.code !== 'CLIENT_UNREACHABLE') failed(failure)
        else if (!replaced() && question === newest) projectTimer = setTimeout(readProject, PROJECT_RETRY_MS)
      })
      readProject()
    }
    const resume = () => {
      if (document.visibilityState === 'hidden') {
        returnedAt = -Infinity
        clearTimeout(returnTimer)
        returnTimer = undefined
        return
      }
      if (socket?.readyState !== WebSocket.OPEN) { restart(); return }
      const since = performance.now() - returnedAt
      if (since >= ONE_RETURN_MS) {
        returnedAt = performance.now()
        check()
      } else {
        // The connection may have sent its answer before this event and died since: ask once more when this return is over.
        returnTimer ??= setTimeout(() => { returnTimer = undefined; resume() }, ONE_RETURN_MS - since)
      }
    }
    window.addEventListener('online', resume)
    window.addEventListener('focus', resume)
    document.addEventListener('visibilitychange', resume)
    void connect()
    return () => {
      stopped = true
      clearTimeout(timer)
      clearTimeout(openingTimer)
      forgetReturns()
      progress.lost()
      socket?.close()
      window.removeEventListener('online', resume)
      window.removeEventListener('focus', resume)
      document.removeEventListener('visibilitychange', resume)
    }
  }, [config, refresh, readStatus, request, reloadConfiguration, retryGeneration, progress])
  // The people can also change without a return: the host's list can come after the board opened.
  const sessionActors = session.actors
  useEffect(() => { namesChanged.current(sessionActors) }, [sessionActors])
  useEffect(() => {
    connectionAlert.current?.scrollIntoView({ block: 'nearest' })
  }, [connectionError])
  // Once a panel unmounts, return focus to its opener, else New task, else the current view's button. A request
  // entry's control ({ element, requestIds }) that has gone gives way to the next entry, the previous one or the list.
  useEffect(() => {
    if (panelWasOpen.current && !panelOpen) {
      const from = opener.current
      const card = from?.taskId && document.querySelector(`.task-card[data-task-id="${CSS.escape(from.taskId)}"]`)
      const usable = element => element?.isConnected && !element.disabled
      const entry = from?.requestIds && (usable(from.element) ? from.element : requestFocusTarget(from.requestIds))
      ;[entry || card || from, newTaskButton.current, viewNav.current?.querySelector('[aria-selected="true"]')].find(usable)?.focus()
    }
    panelWasOpen.current = panelOpen
  }, [panelOpen])
  const selectedLane = selected && doc?.tasks[selected]?.state
  useLayoutEffect(() => {
    const board = boardViewport.current
    if (!board || fullWidth || view !== 'board' || !selectedLane) return
    const revealSelection = () => {
      const card = board.querySelector(`.task-card[data-task-id="${CSS.escape(selected)}"]`)
      if (!card || !board.offsetWidth) return
      const viewport = board.getBoundingClientRect()
      const bounds = card.getBoundingClientRect()
      const scale = viewport.width / board.offsetWidth
      const inset = (parseFloat(getComputedStyle(board).scrollPaddingInlineStart) || 0) * scale
      const start = bounds.left - (viewport.left + inset)
      const end = bounds.right - (viewport.right - inset)
      if (start < 0) board.scrollBy({ left: start / scale })
      else if (end > 0) board.scrollBy({ left: end / scale })
    }
    revealSelection()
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
      if (button.isConnected) {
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
      client.savePending(operation)
    } catch (failure) { setError(failure); return null }
    setPending(operation)
    inflight.current = true
    setBusy(true)
    if (!replay) setError(null)
    try {
      const receipt = await request('/automerge/operations', operation)
      applyConfirmed(operation, { operationId: receipt.operationId, taskId: receipt.result?.taskId }, Boolean(replay))
      // Keep the retry disabled until the view can reflect the confirmed write. The open socket brings it.
      try {
        const heads = receipt.status?.heads
        if (!await progress.holds(heads)) {
          let read
          try {
            read = await refresh()
            if (!read.shown && !progress.shows(heads)) read = await refresh()
          } finally {
            // An open socket that never brought it has stopped working.
            if (progress.behind(heads, read?.heads)) setRetryGeneration(value => value + 1)
          }
        }
      } finally { setPending(null) }
      setError(null)
      return receipt
    } catch (failure) {
      // A write rejection can arrive before the live update that made it stale.
      if (failure.code === 'STALE_UPDATE' || failure.code === 'CONFLICT_REQUIRES_RESOLUTION') {
        try { await refresh() } catch { /* Keep the original rejection if the board cannot be read. */ }
      }
      setError(failure)
      // Definitive validation errors did not mutate; a new decision may follow.
      if (
        [
          'STALE_UPDATE',
          'CONFLICT_REQUIRES_RESOLUTION',
          'INVALID_ARGUMENT',
          'AMBIGUOUS_ACTOR',
          'NOT_FOUND',
          'FORBIDDEN',
          'ALREADY_COMPLETED',
          'REVISION_REQUIRED',
          'OPERATION_ID_REUSED',
        ].includes(failure.code)
      ) {
        try { client.savePending(null); setPending(null) } catch (storageFailure) { setError(storageFailure) }
      } else if (REFUSED_FOR_GOOD.includes(failure.code)) {
        const refused = { ...operation, refusal: { code: failure.code, message: failure.message } }
        try { client.savePending(refused); setPending(refused) } catch (storageFailure) { setError(storageFailure) }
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
    // A confirmed retry may arrive after the editor closed. Clear only the submitted draft.
    const target = outcomeSelectTarget(operation)
    if (target) {
      const draft = verdictDrafts.get().get(target.id)
      const { updates, reason, expectedRevisions } = operation.payload
      if (draft && draft.outcome === updates.outcome && draft.reason === (reason ?? '') &&
        JSON.stringify(draft.base) === JSON.stringify(expectedRevisions.outcome)) verdictDrafts.set(current => putDraft(current, target.id, null))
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
      commentDrafts.set(current => current.get(taskId) === text ? putDraft(current, taskId, null) : current)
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
      setCreating(false)
      newTaskDraft.set(null)
      setSelected(stored.taskId)
    })
    client.savePending(null)
  }
  // A create or task edit whose reply was lost can already show on the live board. Its own stored operation ID there
  // confirms it as the reply would have; that ID covers the payload, so a matching value from anyone else does not.
  useEffect(() => {
    if (!doc || !pending || pending.refusal || busy) return undefined
    let stale = false
    // Without a hash in this browser the saved request keeps Retry, as without the evidence.
    boardIds(pending).then(stored => {
      if (stale || inflight.current || !stored || !landedOnBoard(pending, stored, doc.tasks)) return
      try { applyConfirmed(pending, stored, true) } catch (failure) { setError(failure); return }
      setPending(null)
      setError(null)
    }, () => {})
    return () => { stale = true }
  }, [doc, pending, busy])
  // Each board preset sets every filter, so a stale one never hides its tasks.
  const showBoard = ({ assignee = '', state = '', vein = '', todoFor = '' }) => {
    setFilter(assignee); setStateFilter(state); setVeinFilter(vein); setTodoFilter(todoFor); setView('board')
  }
  const retryConnection = () => setRetryGeneration(value => value + 1)
  // The host's refusal reaches the project and the board's own connection. It is said once.
  const sameFailure = Boolean(session.failure && connectionError) && session.failure.code === connectionError.code
    && session.failure.message === connectionError.message
  const refusedOutcome = useRefusedOutcome(request, error,
    error?.code === 'STALE_UPDATE' ? errorOrigin?.outcomeSelect ?? null : null, actor,
    `${doc?.heads?.join(',')}|${doc?.activityPage?.version}`)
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
  // The client's Actors carry each person's current profile name (and removal); the document keeps enrollment names.
  // Each is held without a prototype (boardData), so a lookup by an ID from the board finds only what the board holds.
  const actors = session.actorsById ? dictionary(doc.actors, session.actorsById) : doc.actors
  const veins = doc.veins
  const goals = doc.goals
  const activeVeinFilter = veins[veinFilter] ? veinFilter : ''
  const openTodos = new Map()
  for (const comment of Object.values(doc.comments)) {
    if (!comment.todo || comment.todo.completion) continue
    const list = openTodos.get(comment.taskId) ?? []
    list.push(comment.todo.assignee)
    openTodos.set(comment.taskId, list)
  }
  const activeFilterCount = [filter, stateFilter, activeVeinFilter, todoFilter].filter(Boolean).length
  const taskMatches = task => (!filter || task.assignee === filter) && (!stateFilter || task.state === stateFilter)
    && (!activeVeinFilter || task.veinIds?.includes(activeVeinFilter))
  const tasks = Object.values(doc.tasks).filter(task => taskMatches(task) && (!todoFilter || openTodos.get(task.id)?.includes(todoFilter)))
  // My to-dos lists one entry per open request instead of the board; the other filters narrow it by task.
  const showRequests = Boolean(actor) && todoFilter === actor
  const requests = showRequests ? openRequests(doc, actor).filter(request => activeFilterCount === 1
    || (Object.hasOwn(doc.tasks, request.taskId) && taskMatches(doc.tasks[request.taskId]))) : []
  // Beside them, every vein ready for a verdict: veins have no responsible Actor, so these are shared with everyone.
  const judgments = showRequests ? verdictsDue(veins, goals) : []
  const showVein = (veinId) => showBoard({ vein: veinId })
  const shownActivityActor = actors[activityActor] ? activityActor : ''
  const visibleEvents = sortEvents(activityRows({ activity: feed.entries, attribution: doc.attribution }))
  const visibleCount = visibleEvents.length
  const showOlder = () => feed.older(id => { activityFocus.current = id })
  const lookups = { actors, tasks: doc.tasks, veins, goals, comments: doc.comments, attribution: doc.attribution ?? null, deletions: doc.attribution?.deletions ?? null,
    activityVersion: doc.activityPage?.version, activityRefreshing: doc.activityPage?.refreshing || doc.attribution?.summary?.activityRefreshing }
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
  const openVein = (_element, veinId) => {
    focusAfterView.current = () => viewNav.current?.querySelector('[aria-selected="true"]')?.focus()
    showVein(veinId)
  }
  const openGoal = (_element, goalId) => {
    focusAfterView.current = () => {
      const goal = document.querySelector(`.goal[data-goal-id="${CSS.escape(goalId)}"]`)
      goal?.scrollIntoView({ block: 'start' })
      goal?.focus({ preventScroll: true })
    }
    setView('goals')
  }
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
  const closeCreate = () => { setCreating(false); setError(null) }
  const closeDetails = () => { setSelected(null); setError(null) }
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
      <Failure error={session.failure}>
        {sameFailure && <div className="actions"><button onClick={retryConnection}>Retry connection</button></div>}
      </Failure>
      {session.notice}
      {errorSlot === 'page' && errorNotice}
      {!pendingTodoId && pendingNotice}
      {!panelOpen && unkeptNotice}
      {connectionError && !sameFailure && <div className="notice" role="status"><p>{connectionError.message}</p>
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
          {[['board', 'Tasks'], ['goals', 'Goals'], ['activity', 'Activity']].map(([value, label]) =>
            // Opens on press: a notice arriving above the tabs before release moves them, and the browser then sends no click.
            <TabsTab key={value} value={value} onMouseDown={event => { if (event.button === 0 && !event.ctrlKey) setView(value) }}>{label}</TabsTab>)}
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
              {Object.values(veins).sort((a, b) => a.title.localeCompare(b.title)).map(vein =>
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
      {/* Keyed by view so a view switch never inherits a stale scroll position. */}
      <main key={view}>
        <TabsPanel value="board" className="board-panel" keepMounted>
          {view === 'board' && !showRequests && tasks.length === 0 && emptyBoard}
          {/* The heading stays when the last request closes, so focus has somewhere to land. */}
          {view === 'board' && showRequests && <div className="inbox">
          <section className="requests" aria-label="My to-dos">
            <h2 tabIndex={-1}>My to-dos <span className="count">{requests.length}</span></h2>
            {requests.length === 0 ? emptyBoard : <ol>
              {requests.map(item => <RequestEntry key={item.id} entry={item} actorName={id => actorName(actors, id)}
                disabled={!actor || busy} heads={doc.heads.join(',')} request={request} actor={actor}
                onOpenTask={element => openPanel({ element, requestIds: entryPlace(element) }, () => {
                  setSelected(item.taskId)
                  setCreating(false)
                })}
                onMarkDone={event => {
                  markedRequest.current = entryPlace(event.currentTarget)
                  refocusAfter(event.currentTarget)
                  void submit('todo.complete', { commentId: item.id })
                }} />)}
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
          {view === 'board' && !showRequests && (
          <div className="board" ref={boardViewport} data-filtered={Boolean(stateFilter)} style={{ '--columns': WORK_STATES.length }}
            onFocusCapture={event => {
              if (event.target.matches('.task-card:focus-visible')) event.target.scrollIntoView({ block: 'nearest', inline: 'nearest' })
            }}>
            {WORK_STATES.filter(column => !stateFilter || column === stateFilter).map((column) => (
              <section
                className="column"
                key={column}
                aria-label={LABELS[column]}
              >
                <h2>
                  {LABELS[column]}{' '}
                  <span className="count">
                    {tasks.filter((task) => task.state === column).length}
                  </span>
                </h2>
                {tasks
                  .filter((task) => task.state === column)
                  .sort(
                    (a, b) =>
                      a.priority.localeCompare(b.priority) || a.order - b.order,
                  )
                  .map((task) => (
                    <button
                      className="task-card"
                      key={task.id}
                      data-task-id={task.id}
                      aria-current={selected === task.id ? 'true' : undefined}
                      onClick={() => openPanel({ taskId: task.id }, () => {
                        setSelected(task.id)
                        setCreating(false)
                      })}
                    >
                      <strong><bdi>{task.title}</bdi></strong>
                      {(task.assignee || task.priority !== 'p2') && <span className="task-meta">
                        {task.assignee && <bdi>{labelActor(actors[task.assignee])}</bdi>}
                        {task.priority !== 'p2' && <span className="priority">{task.priority}</span>}
                      </span>}
                      {task.state === 'ended' && <span className="task-meta">{task.conflicts.outcome
                        ? 'Outcome disputed' : LABELS[task.outcome]}</span>}
                      {!task.conflicts.outcome && task.outcomeReason && <span className="task-reason" dir="auto">{task.outcomeReason}</span>}
                      {openTodos.has(task.id) && <span className="task-meta">
                        {openTodoLabel(openTodos.get(task.id).length)}
                      </span>}
                      {task.veinIds?.filter(veinId => veins[veinId]).map(veinId => (
                        <span className="vein-label" key={veinId}>{veins[veinId].title}</span>
                      ))}
                      {Object.keys(task.conflicts).length > 0 && (
                        <span className="conflict-label">
                          Conflicting edits
                        </span>
                      )}
                      {session.focus[task.id]?.length > 0 && <FocusMarkers session={session} actorIds={session.focus[task.id]} />}
                    </button>
                  ))}
              </section>
            ))}
          </div>
          )}
        </TabsPanel>
        <TabsPanel value="goals" keepMounted>
          {view === 'goals' && (
          <Goals
            verdictDrafts={verdictDrafts}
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
            {visibleCount > 0 && <CurrentLegend linked />}
            {(feed.loading || feed.refreshing || doc.activityPage?.refreshing) && <p role="status">Reading Activity…</p>}
            {feed.failure && <div role="alert"><p>{feed.failure.message}</p><button type="button" onClick={feed.retry}>Reload Activity</button></div>}
            {doc.attribution?.summary?.notDerived > 0 && <p className="muted" role="status">Reading {doc.attribution.summary.notDerived.toLocaleString()} more changes…</p>}
            {!visibleCount && !feed.loading && !feed.refreshing && !doc.activityPage?.refreshing && !feed.failure && <p className="empty">
              {activityShow === 'review' ? emptyReview(doc.attribution, { filtered: Boolean(filteredActivityActor) })
                : (doc.activity ?? []).length ? 'No activity matches these filters.' : 'No activity yet.'}
            </p>}
            {visibleEvents.map((event, index) => {
              const when = new Date(event.timestamp)
              const heading = dayHeading(when)
              const newDay = index === 0 || heading !== dayHeading(new Date(visibleEvents[index - 1].timestamp))
              return (
                <Fragment key={event.operationId}>
                  {newDay && <h3 className="day">{heading}</h3>}
                  <EventRow
                    event={event}
                    lookups={lookups}
                    data-operation-id={event.operationId}
                    tabIndex={-1}
                    formatTime={time => time.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' })}
                    onTask={(element, id) => openPanel(element, () => { setCreating(false); setSelected(id) })}
                    onVein={openVein}
                    onGoal={openGoal}
                    session={session}
                  />
                </Fragment>
              )
            })}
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
    <Tabs className="app" data-client data-panel-open={panelOpen || undefined} value={view} onValueChange={setView} style={{ '--client-header-height': `${headerHeight}px` }}>
      {boardContent}
      {creating && (
        <TaskPanel label="New task" modal={fullWidth} onClose={closeCreate} notice={unkeptNotice}>
          <WithDraft store={newTaskDraft}>{draft => <TaskForm
            actors={actors}
            actor={actor}
            busy={busy}
            pending={Boolean(pending)}
            draft={draft}
            onDraftChange={newTaskDraft.set}
            notice={errorSlot === 'create' && errorNotice}
            onClose={closeCreate}
            onSubmit={async (fields) => {
              return submit('task.create', fields)
            }}
          />}</WithDraft>
        </TaskPanel>
      )}
      {canControl && session.agentSetupOrigin && <AgentSetupDialog request={request} actors={actors} tasks={doc.tasks} actor={actor}
        returnFocus={session.agentSetupOrigin} onClose={session.closeAgentSetup} />}
      {selected && (
        <TaskPanel key={`${selected}:${actor}`} label="Task details" modal={fullWidth} onClose={closeDetails} notice={unkeptNotice}>
          <TaskDetail
            verdictDrafts={verdictDrafts}
            pickupSession={pickupSession}
            taskId={selected}
            commentDrafts={commentDrafts}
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
            errorSlot={errorSlot}
            errorNotice={errorNotice}
            todoNotice={todoNotice}
            pendingTodoId={pendingTodoId}
            clearError={() => setError(null)}
            claimHeadingFocus={claimHeadingFocus}
            onClose={closeDetails}
          />
        </TaskPanel>
      )}
    </Tabs>
  )
}

function focusedActors(session, actorIds) {
  return actorIds.map(id => session.actorsById[id]).filter(Boolean)
}
/** Non-interactive markers inside a card button; profiles open from the task panel or header. */
function FocusMarkers({ session, actorIds }) {
  const list = focusedActors(session, actorIds)
  if (!list.length) return null
  return <span className="focus-markers">
    <AvatarStack actors={list} index={session.index} max={3} size="sm" labelSuffix=", on this task" label="Here now" />
  </span>
}

function OutcomeReason({ reason }) {
  return reason ? <p className="outcome-reason"><span className="muted">Reason</span> <bdi>{reason}</bdi></p> : null
}

// The quick selector still saves immediately. Opening the reason editor stages both
// fields against the same observed revision, even across a reload or a live edit.
function OutcomeControl({ kind, record, revisions, submit, disabled, verdictDrafts }) {
  const [choice, setChoice] = useState(null)
  const [select, refocus] = useRefocus()
  const draft = useStored(verdictDrafts, drafts => drafts.get(record.id))
  const restored = useRef(draft)
  const reasonInput = useRef(null)
  const entering = useRef(false)
  useLayoutEffect(() => {
    if (entering.current) reasonInput.current?.focus()
    entering.current = false
  }, [draft])
  const setDraft = next => verdictDrafts.set(current => putDraft(current, record.id, next))
  const stale = draft && JSON.stringify(draft.base) !== JSON.stringify(revisions.outcome)
  const task = kind === 'task'
  const Select = task ? BoardSelect : 'select'
  const save = async (outcome, reason) => {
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
          onChange={event => setDraft({ ...draft, reason: event.target.value })} />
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

function Goals({ verdictDrafts, goals, veins, openTodos, showVein, actor, actors, attribution = null, submit, busy, pending, errorNotice, errorOrigin }) {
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
          {actor ? <OutcomeControl kind={kind} record={record} revisions={record.revisions} submit={submit} disabled={disabled} verdictDrafts={verdictDrafts} />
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
  draft,
  onDraftChange,
}) {
  // The create form is controlled by Workspace so its draft survives closing; edit keeps local state.
  const controlled = Boolean(onDraftChange)
  const [local, setLocal] = useState(() => ({
    fields: initial || EMPTY_TASK_DRAFT.fields,
    tags: initialTags ?? (initial || EMPTY_TASK_DRAFT.fields).tags.join(', '),
  }))
  const { fields, tags } = controlled ? draft ?? EMPTY_TASK_DRAFT : local
  const update = (patch) => {
    const next = { fields, tags, ...patch }
    if (controlled) onDraftChange(next)
    else {
      setLocal(next)
      onChange?.(next.fields, next.tags)
    }
  }
  const set = (field, value) => update({ fields: { ...fields, [field]: value } })
  const setTags = (value) => update({ tags: value })
  // A form that opens on changes kept from before says so until they are discarded or undone.
  const unsaved = controlled ? draftIsDirty({ fields, tags })
    : Boolean(saved) && (Object.keys(saved).some(field => field !== 'tags' && JSON.stringify(fields[field]) !== JSON.stringify(saved[field]))
      || JSON.stringify(parseTags(tags)) !== JSON.stringify(saved.tags))
  const [restored, setRestored] = useState(unsaved)
  if (restored && !unsaved) setRestored(false)
  // Per control, not <fieldset disabled>: Retry inside the form must stay enabled.
  // Create (controlled) locks while busy or a request is pending; edit stays editable so
  // keystrokes typed after submit are kept while its receipt is delayed.
  const locked = controlled && (busy || pending)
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
        aria-busy={(controlled && busy) || undefined}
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
          {controlled && draftIsDirty({ fields, tags }) && (
            <button
              type="button"
              disabled={busy || pending}
              onClick={(event) => {
                const form = event.currentTarget.form
                onDraftChange(null)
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
    <EventRow event={row} lookups={lookups} within={taskId} formatTime={when => when.toLocaleString()} />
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
const CommentInput = memo(function CommentInput({ fieldRef, message, onMessageChange, setFocused, hasHint }) {
  return (
    <textarea
      ref={fieldRef}
      aria-label="Comment"
      rows={2}
      required
      value={message}
      onChange={(event) => onMessageChange(event.target.value)}
      onFocus={() => setFocused(true)}
      onBlur={() => setFocused(false)}
      aria-describedby={hasHint ? 'comment-mention-hint' : undefined}
      placeholder="Share progress or mention an Actor with @handle"
    />
  )
})

function TaskDetail({
  verdictDrafts,
  pickupSession,
  taskId,
  commentDrafts,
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
  const [commentButton, refocusComment] = useRefocus()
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
    if (current) saveDraft(taskId, { ...current, edited, tagsText })
  }, [readDraft, saveDraft, taskId])
  // A handoff or to-do draft is kept like an edit draft, with the assignment revision it was written against.
  const [storedHandoff] = useState(() => readDraft(handoffDraftName(taskId)))
  const [to, setTo] = useState(storedHandoff?.to ?? '')
  const [handoffMessage] = useState(() => createDraftStore(storedHandoff?.message ?? ''))
  const [failure, setFailure] = useState(null)
  const [handoffBase, setHandoffBase] = useState(storedHandoff?.base ?? null)
  const [handoffMode, setHandoffMode] = useState(storedHandoff?.mode ?? null)
  const keepHandoff = useCallback(() => {
    const message = handoffMessage.get()
    saveDraft(handoffDraftName(taskId), handoffMode && (to || message.trim())
      ? { mode: handoffMode, to, message, base: handoffBase } : null)
  }, [saveDraft, taskId, handoffMode, to, handoffMessage, handoffBase])
  useEffect(keepHandoff, [keepHandoff])
  const [handoffRestored, setHandoffRestored] = useState(Boolean(storedHandoff))
  const handoffOpen = handoffMode !== null
  if (handoffRestored && !handoffOpen) setHandoffRestored(false)
  const assigningTodo = handoffMode === 'todo'
  const [handoffDone, setHandoffDone] = useState(null)
  const handoffForm = useRef(null)
  const focusRecipient = useRef(false)
  // Latest values for async completions, which must not act on a stale closure.
  const handoffLive = useRef({})
  handoffLive.current = { mode: handoffMode, to }
  useEffect(() => {
    if (!handoffOpen || !focusRecipient.current) return
    focusRecipient.current = false
    handoffForm.current?.querySelector('select')?.focus()
  }, [handoffOpen])
  const finishHandoff = useCallback((mode, sentTo) => {
    setHandoffMode(null)
    setTo('')
    handoffMessage.set('')
    setHandoffBase(null)
    setHandoffDone({ to: sentTo, mode })
    if (mode === 'todo') heading.current?.focus({ preventScroll: true })
    else refocusActions()
  }, [handoffMessage, refocusActions])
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
    const { mode } = handoffLive.current
    const current = handoffMessage.get()
    const { type, payload } = confirmedOperation
    if (mode === 'transfer' && type === 'task.handoff' && current === payload.message && handoffLive.current.to === payload.to) finishHandoff(mode, payload.to)
    if (mode === 'todo' && type === 'todo.add' && current === payload.text && handoffLive.current.to === payload.to) finishHandoff(mode, payload.to)
  }, [confirmedOperation, taskId, finishHandoff, handoffMessage, readDraft, refocusActions])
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
  const historyRows = sortEvents(activityRows({ activity: taskActivity.entries, attribution: lookups.attribution }))
  const canWrite = Boolean(actor) && !busy
  const pickupRows = activityRows({ activity: pickups.entries, attribution: lookups.attribution }).filter(row => row.type === 'mention.pickup')
  const pickupEntry = row => <PickupEntry key={row.operationId} row={row} lookups={lookups} taskId={taskId}
    canWrite={canWrite} submit={submit} sessionRef={pickupSession} />
  const inactivePickups = pickupRows.filter(row => !context.mentions.some(mention => mention.id === row.entry.shows.payload.mentionId))
  const newCount = actor ? comments.filter(comment => isNewComment(comment, actor)).length : 0
  // Lowercase handle -> "Name · kind" for Actors a comment actually notified.
  const deliveredFor = (commentId) => new Map(context.mentions
    .filter(mention => mention.commentId === commentId && actors[mention.toActorId])
    .map(mention => [String(actors[mention.toActorId].handle).toLowerCase(), labelActor(actors[mention.toActorId])]))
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
  const here = session.focus[taskId] ? focusedActors(session, session.focus[taskId]) : []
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
        const message = handoffMessage.get()
        const sent = assigningTodo
          ? { taskId, to, text: message }
          : { taskId, to, message, expectedRevisions: handoffBase }
        const receipt = await submit(assigningTodo ? 'todo.add' : 'task.handoff', sent)
        const { mode, to: recipient } = handoffLive.current
        if (!receipt) refocusHandoff()
        else if (mode === handoffMode && handoffMessage.get() === message && recipient === to) finishHandoff(mode, to)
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
      <WithDraft store={handoffMessage}>{message => <><label>
        {assigningTodo ? 'To-do' : 'Handoff message'}
        <textarea
          aria-label={assigningTodo ? 'To-do' : 'Handoff message'}
          required
          value={message}
          onChange={(event) => { handoffMessage.set(event.target.value); keepHandoff() }}
        />
      </label>
      {noticeFor(assigningTodo ? 'todo.add' : 'task.handoff')}
      <div className="actions">
        <button className="primary" ref={handoffButton} disabled={!canWrite || !to || handoffStale || !message.trim()}>{assigningTodo ? 'Assign to-do' : 'Hand off'}</button>
        <button
          type="button"
          onClick={() => {
            setHandoffMode(null)
            setTo('')
            handoffMessage.set('')
            setHandoffBase(null)
            clearError()
            if (assigningTodo && todos.length > 0) refocusTodoOpener()
            else refocusActions()
          }}
        >
          Cancel
        </button>
      </div></>}</WithDraft>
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
                <OutcomeControl kind="task" record={task} revisions={revisions} submit={submit} disabled={!canWrite} verdictDrafts={verdictDrafts} />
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
                      extraPlugins={[remarkMentionChips(deliveredFor(id))]}>{content}</MarkdownBody>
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
                <time dateTime={comment.timestamp} dir="auto">{new Date(comment.timestamp).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })}</time>
              </div>
              {/* The comment as it is now names its recorded author, with no signer line; a change by anyone else to it says so. */}
              <AuthorshipNote attribution={lookups.attribution} author="its author" link="See Activity for who made each change."
                changed={changedBySomeoneElse(lookups.attribution, comment.id)} />
              {!todo && !hasConflict && (
                <MarkdownBody extraPlugins={[remarkMentionChips(deliveredFor(comment.id))]}>{comment.content}</MarkdownBody>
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
                  {new Date(completion.timestamp).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })}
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
              formatTime={when => when.toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })}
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
      <CommentComposer drafts={commentDrafts} taskId={taskId} actors={actors} submit={submit} canWrite={canWrite}
        primary={!draft && !handoffOpen} notice={noticeFor('comment.add')} button={commentButton} refocus={refocusComment} />
    </>
  )
}

function CommentComposer({ drafts, taskId, actors, submit, canWrite, primary, notice, button, refocus }) {
  const message = useStored(drafts, current => current.get(taskId) ?? '')
  const setMessage = useCallback(text => drafts.set(current => putDraft(current, taskId, text)), [drafts, taskId])
  const [focused, setFocused] = useState(false)
  // A restored form says so until its text is gone; text typed after the panel opened is not marked.
  const [restored, setRestored] = useState(() => message.trim() !== '')
  if (restored && !message.trim()) setRestored(false)
  const field = useRef(null)
  const hint = mentionHint(unmatchedHandles(message, actors, { focused }))
  return (
    <form className="comment-composer"
      onSubmit={async (event) => {
        event.preventDefault()
        const receipt = await submit('comment.add', { taskId, text: message })
        if (!receipt) refocus()
      }}
    >
      {restored && <RestoredDraft>
        <button type="button" className="quiet-button" onClick={() => { setMessage(''); field.current?.focus() }}>
          Discard draft
        </button>
      </RestoredDraft>}
      <label>
        Comment
        <CommentInput fieldRef={field} message={message} onMessageChange={setMessage}
          setFocused={setFocused} hasHint={Boolean(hint)} />
      </label>
      {hint && <p id="comment-mention-hint" className="muted mention-hint">{hint}</p>}
      {notice}
      <button className={primary ? 'primary' : undefined} ref={button} disabled={!canWrite || !message.trim()}>
        Add comment
      </button>
    </form>
  )
}
