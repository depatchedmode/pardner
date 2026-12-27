import { memo, useEffect, useState } from 'react'
import { STATE_LABELS as LABELS } from '@pardner/domain-vocab'
import ActorMarkdown from './ActorMarkdown.jsx'
import Chevron from './Chevron.jsx'
import { conflictGroups } from './record-conflicts.js'
import { requestShortId } from '../../shared/requests.js'

/**
 * The IDs of the request entry holding `element`, then every entry after it, then every entry before it, nearest first:
 * the order in which focus looks for an entry still listed once this one has gone.
 */
export function entryPlace(element) {
  const entry = element.closest('li[data-request-id]')
  if (!entry) return []
  const siblings = [...entry.parentElement.children]
  const at = siblings.indexOf(entry)
  return [...siblings.slice(at), ...siblings.slice(0, at).reverse()].map(item => item.dataset.requestId)
}

/** In My to-dos, the task button of the first of `requestIds` still listed, else the list heading. */
export function requestFocusTarget(requestIds) {
  const list = document.querySelector('.requests')
  if (!list || list.closest('[hidden]')) return null
  return requestIds.map(id => list.querySelector(`li[data-request-id="${CSS.escape(id)}"] > .request-task`)).find(Boolean)
    ?? list.querySelector('h2')
}

/**
 * One open request in My to-dos. Its evidence names what the request itself records (its text's revision) and what no
 * record holds yet, then the task's conflicts, commits and issue links, read from the task's context when opened and
 * labelled as the task's: none of them belongs to this request.
 */
const RequestEntry = memo(function RequestEntry({ entry: item, actorName, active, disabled, heads, request, actor, onOpenTask, onMarkDone }) {
  const [open, setOpen] = useState(false)
  const [context, setContext] = useState(null)
  const [failure, setFailure] = useState(null)
  const [attempt, setAttempt] = useState(0)
  const { taskId } = item
  useEffect(() => {
    if (!open) return undefined
    if (!active) {
      // Keep the disclosure expanded, but read fresh evidence when the list returns.
      setContext(null)
      setFailure(null)
      return
    }
    let stale = false
    request(`/automerge/task/${taskId}/context${actor ? `?actor=${encodeURIComponent(actor)}` : ''}`).then(value => {
      if (stale) return
      setContext(value)
      setFailure(null)
    }, error => { if (!stale) setFailure(error) })
    return () => { stale = true }
  }, [active, open, taskId, actor, heads, request, attempt])
  const short = requestShortId(item.id)
  const title = item.title ?? taskId
  const valueText = (field, value) => field === 'assignee' ? (value ? actorName(value) : 'Unassigned')
    : field === 'outcome' ? (LABELS[value] ?? 'No outcome')
      : typeof value === 'string' ? value : Array.isArray(value) ? value.join(', ') : JSON.stringify(value)
  const conflicts = context ? Object.entries(context.conflicts) : []
  const integrity = context?.integrityConflicts ?? []
  const commits = context?.evidence ?? []
  const issues = context?.issues ?? []
  return (
    <li className="request" data-request-id={item.id}>
      <p className="request-meta">
        <span className="request-id" title={item.id}>To-do {short}</span>
        <span>Asked by <bdi>{actorName(item.actorId)}</bdi></span>
        <span>For <bdi>{actorName(item.todo.assignee)}</bdi></span>
      </p>
      <button type="button" className="request-task" aria-label={`${title}${item.taskState === 'ended' ? ', Ended' : ''} · To-do ${short}`}
        onClick={event => onOpenTask(event.currentTarget, item.taskId)}>
        <strong><bdi>{title}</bdi></strong>
        {item.taskState === 'ended' && <span className="task-meta">Ended</span>}
      </button>
      <div className="markdown"><ActorMarkdown>{item.content}</ActorMarkdown></div>
      <p className="request-closes">Anyone who can edit the board can mark this done.</p>
      <details className="task-action-disclosure request-evidence" onToggle={event => {
        // Closing forgets what was read, so reopening shows the task as it is now, never an earlier reading.
        const opened = event.currentTarget.open
        setOpen(opened)
        if (!opened) { setContext(null); setFailure(null) }
      }}>
        <summary className="quiet-button" aria-label={`Evidence for to-do ${short}`}>Evidence <Chevron /></summary>
        {open && <>
        <dl className="request-facts">
          <div><dt>Request text revision</dt><dd><code>{item.revisionId}</code></dd></div>
          <div><dt>Recommendation</dt><dd>No recommendation supplied</dd></div>
          <div><dt>Revision to review</dt><dd>No revision named</dd></div>
        </dl>
        <section className="request-task-evidence" aria-labelledby={`request-task-evidence-${item.id}`}>
          <h3 id={`request-task-evidence-${item.id}`}>From the task, not this request</h3>
          {failure ? <div role="alert">
            <p>{failure.message}</p>
            <button type="button" onClick={() => setAttempt(value => value + 1)}>Retry</button>
          </div> : !context ? <p role="status">Reading the task…</p> : <>
            {conflicts.map(([field, choices]) => <div key={field}>
              <h4>Conflicting {field}</h4>
              <p>Both edits are kept until someone chooses one in the task.</p>
              <ul>
                {conflictGroups(choices).map(group => <li key={group.operationIds[0]}>
                  <bdi>{valueText(field, group.value)}</bdi>{field === 'outcome' && group.reason && <> — <bdi>{group.reason}</bdi></>}, set by <bdi>{group.actorIds.map(actorName).join(' and ')}</bdi>
                </li>)}
              </ul>
            </div>)}
            {integrity.length > 0 && <div>
              <h4>Operation ID conflicts</h4>
              <ul>
                {integrity.map(group => <li key={group.requestId}>Retry key <code>{group.requestId}</code> acknowledged {group.variants.length} different requests</li>)}
              </ul>
            </div>}
            {commits.length > 0 && <div>
              <h4>Linked commits</h4>
              <ul>
                {commits.map((commit, index) => <li key={`${commit.hash}:${index}`}><code>{commit.hash}</code> <bdi>{commit.message}</bdi></li>)}
              </ul>
            </div>}
            {issues.length > 0 && <div>
              <h4>GitHub issues</h4>
              <ul>
                {issues.map(issue => <li key={`${issue.repository}#${issue.number}`}>
                  <a href={issue.url} target="_blank" rel="noreferrer">{issue.repository}#{issue.number}</a>
                </li>)}
              </ul>
            </div>}
            {conflicts.length + integrity.length + commits.length + issues.length === 0
              && <p>No conflicts, linked commits or GitHub issues.</p>}
          </>}
        </section>
        <button type="button" className="quiet-button" onClick={event => onOpenTask(event.currentTarget, item.taskId)}>Open full task</button>
        </>}
      </details>
      <button type="button" disabled={disabled} aria-label={`Mark to-do ${short} done`} onClick={event => onMarkDone(item.id, event)}>Mark done</button>
    </li>
  )
})

export default RequestEntry
