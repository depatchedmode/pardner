import { Menu, MenuContent, MenuItem, MenuRadioGroup, MenuRadioItem, MenuSeparator, MenuTrigger } from '@ui-sdk/react/menu'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Workspace } from './Pardner.jsx'
import { AvatarStack, ProfileDialog } from './Avatar.jsx'
import Chevron from './Chevron.jsx'
import {
  consumeCapturedGrant, createClientApi, createTurns, harnessLabel, invitationPreview, projectConfiguration, syncLabel, takeBootstrapGrant,
} from './client-api.js'
import { Failure } from './Failure.jsx'
import { createOperationId } from './operation-id.js'
import { PeoplePanel } from './PeoplePanel.jsx'
import { createPresenceReporter, focusByTask, presenceIndex, sortParticipants } from './presence.js'

const LAST_PROJECT = 'pardner:client:last-project'
const PENDING_CREATE = 'pardner:client:pending-create'
const PENDING_JOIN = 'pardner:client:pending-join'
const PRESENCE_POLL_MS = 5000
const PROJECT_POLL_MS = 15000
// How soon a page asks again when the host gave no answer. A host that just woke answers one of these.
const HOST_RETRY_MS = [1000, 1000, 2000]
const SESSION_POLL_MS = 1000
const JOIN_POLL_MS = 1500
const REQUESTS_POLL_MS = 5000
// A project that opens sooner than this doesn't show the way back first: the menu would close as the board appears.
const SLOW_OPEN_MS = 300
const PAIRING_DISMISSED = projectId => `pardner:${projectId}:pairing-suggestion-dismissed`

const readJson = (store, key) => { try { return JSON.parse(store.getItem(key)) } catch { return null } }
const writeJson = (store, key, value) => {
  try { value === null ? store.removeItem(key) : store.setItem(key, JSON.stringify(value)) } catch { /* optional convenience */ }
}

async function digest(text) {
  try {
    const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text))
    return Array.from(new Uint8Array(bytes), byte => byte.toString(16).padStart(2, '0')).join('')
  } catch { return null }
}

export default function ClientApp({ config }) {
  const api = useMemo(() => createClientApi(config), [config])
  const [phase, setPhase] = useState({ name: 'loading' })
  const [session, setSession] = useState(null)
  const [projectId, setProjectId] = useState(() => { try { return localStorage.getItem(LAST_PROJECT) } catch { return null } })
  const [choosing, setChoosing] = useState(false)
  const asked = useRef(0), shown = useRef(0), askingSince = useRef(0)
  /**
   * Reads the session and shows it, unless a later reading is already shown. The same answer again redraws nothing.
   * `again` asks for what the last reading could not say; any other reading wants nothing older than itself.
   */
  const readSession = useCallback(async ({ again = false } = {}) => {
    const turn = ++asked.current
    if (!again) askingSince.current = performance.now()
    const next = await api.session(again ? { waitedMs: performance.now() - askingSince.current } : {})
    if (turn > shown.current) {
      shown.current = turn
      setSession(current => JSON.stringify(current) === JSON.stringify(next) ? current : next)
    }
    return next
  }, [api])
  const open = useCallback(async grant => {
    let bootstrapFailure = null
    if (grant) { try { await api.bootstrap(grant) } catch (failure) { bootstrapFailure = failure } }
    try {
      await readSession()
      setPhase({ name: 'ready' })
    } catch (failure) {
      // A used link is harmless when this browser is already signed in.
      setPhase(failure.code === 'AUTH_REQUIRED' || failure.status === 401
        ? { name: 'signed-out', failure: bootstrapFailure } : { name: 'error', failure })
    }
  }, [api, readSession])
  useEffect(() => {
    void open(consumeCapturedGrant())
    const onHash = () => { const grant = takeBootstrapGrant(); if (grant) void open(grant) }
    window.addEventListener('hashchange', onHash)
    return () => window.removeEventListener('hashchange', onHash)
  }, [open])
  const refreshSession = useCallback(async options => {
    try { return await readSession(options) }
    catch (failure) { if (failure.code === 'AUTH_REQUIRED') setPhase({ name: 'signed-out' }); throw failure }
  }, [readSession])
  // The session does not wait for a project that is starting or busy, so it is read again until each one has answered.
  const unsettled = phase.name === 'ready' && Boolean(session?.projects?.some(project => project.settled === false))
  useEffect(() => {
    if (!unsettled) return
    let stopped = false, timer
    const again = async () => {
      // A hidden page's timers may run a minute apart. Asking that seldom would start a project that cannot start over and over.
      if (document.visibilityState !== 'hidden') await refreshSession({ again: true }).catch(() => {})
      if (!stopped) timer = setTimeout(again, SESSION_POLL_MS)
    }
    timer = setTimeout(again, SESSION_POLL_MS)
    return () => { stopped = true; clearTimeout(timer) }
  }, [unsettled, refreshSession])
  const selectProject = useCallback(id => {
    setProjectId(id)
    setChoosing(false)
    try { localStorage.setItem(LAST_PROJECT, id) } catch { /* optional convenience */ }
  }, [])
  const authLost = useCallback(() => setPhase({ name: 'signed-out' }), [])

  if (phase.name === 'loading') return <main className="connection"><h1>Pardner</h1><p role="status">Opening your local client…</p></main>
  if (phase.name === 'signed-out') return <SignedOut failure={phase.failure} retry={() => open(null)} />
  if (phase.name === 'error') return <main className="connection">
    <h1>Pardner</h1>
    <Failure error={phase.failure}><button onClick={() => { setPhase({ name: 'loading' }); void open(null) }}>Retry</button></Failure>
  </main>
  if (!session.identity) return <IdentityStep api={api} session={session} onDone={next => setSession(next)} />
  const projects = session.projects ?? []
  // A project this computer was removed from stays visible as removed, never as "signed out" or gone (#154).
  const removedProjects = (session.removedProjects ?? []).map(project => ({ ...project, removed: true }))
  const current = projects.find(project => project.id === projectId) ?? removedProjects.find(project => project.id === projectId)
    ?? projects[0] ?? removedProjects[0]
  if (choosing || !current) return <Welcome api={api} session={session} current={current}
    onBack={current ? () => setChoosing(false) : null}
    onReady={async project => { await refreshSession().catch(() => {}); selectProject(project.id) }} />
  const switcher = { projects: [...projects, ...removedProjects], onSelect: selectProject, onStartOrJoin: () => setChoosing(true) }
  if (current.removed) return <RemovedProject project={current} switcher={switcher} />
  return <ProjectView key={current.id} api={api} session={session} project={current} switcher={switcher}
    onAuthLost={authLost} refreshSession={refreshSession} />
}

/** Shown on a computer removed from a project, or whose person was removed or left: what happened and how to come back. */
function RemovedProject({ project, switcher }) {
  const removal = project.removal
  const by = removal?.by?.name
  const machine = removal?.kind === 'machine'
  const title = removal?.left ? `You left “${project.name}”`
    : machine ? `This computer was removed from “${project.name}”`
      : removal?.kind === 'person' ? `You were removed from “${project.name}”` : `This computer is no longer in “${project.name}”`
  const lead = removal?.left ? 'You chose to leave this project.'
    : by ? `${by} removed ${machine ? 'this computer' : 'you'}.` : 'Its removal was recorded by the project.'
  const [copied, setCopied] = useState(null)
  const exportCommand = `pardner client export --project ${project.id} --output-file board.json`
  const copyCommand = async () => { try { await navigator.clipboard.writeText(exportCommand); setCopied('done') } catch { setCopied('failed') } }
  // The page scrolls as a document: this screen has no board to keep in view.
  return <div className="removed-app" data-client>
    <header className="client-header">
      <div className="client-identity">
        <ProjectSwitcher {...switcher} current={project} />
      </div>
    </header>
    <main className="connection client-entry removed-project" aria-labelledby="removed-title">
      <p className="tag removed-tag">{removal?.left ? 'Left' : 'Removed'}</p>
      <h1 id="removed-title">{title}</h1>
      <p className="lead">{lead} {machine ? 'You may still be a member on your other machines.' : ''}</p>
      <section aria-labelledby="removed-means">
        <h2 id="removed-means">What this means</h2>
        <ul>
          <li>This computer no longer syncs with the project, and nothing new from it reaches the others.</li>
          <li>{machine ? 'Work done from this computer stays in the project under your name.' : 'Your earlier work stays in the project under your name.'}</li>
          <li>The copy on this computer stays saved here. It isn’t updated any more.</li>
        </ul>
      </section>
      <section aria-labelledby="removed-back">
        <h2 id="removed-back">To come back</h2>
        {machine ? <p>Ask for a My device invitation from one of your other machines in the project, or from the owner or an admin.
          Then start Pardner on this computer with a fresh client directory, for example <code>pardner up --data ~/.pardner/client-2</code>, and join from there.
          This computer then joins as a new machine of yours.</p>
          : <p>Ask the owner or an admin for a new invitation. Then start Pardner with a fresh client directory, for example <code>pardner up --data ~/.pardner/client-2</code>,
          and join from there. You join as a new person; your earlier work stays under your old entry.</p>}
      </section>
      <section aria-labelledby="removed-copy">
        <h2 id="removed-copy">Keep a readable copy</h2>
        <p>Run this on this computer to save the board as a readable file:</p>
        <pre className="command"><code>{exportCommand}</code></pre>
        <p className="muted small"><button type="button" className="link-button" onClick={copyCommand}>Copy command</button>
          <span role="status">{copied === 'done' ? ' Copied.' : copied === 'failed' ? ' This browser blocked copying; select the command instead.' : ''}</span></p>
      </section>
      <div className="actions">
        <button type="button" onClick={switcher.onStartOrJoin}>Start or join a project</button>
      </div>
    </main>
  </div>
}

function SignedOut({ failure, retry }) {
  return <main className="connection client-entry">
    <h1>Pardner</h1>
    <p className="lead">This browser isn’t signed in to your local Pardner client.</p>
    {failure && <div className="notice inline-notice" role="status">
      <p>This sign-in link was already used or is more than 60 seconds old. Links work once.</p>
    </div>}
    <p>Run <code>pardner up</code> on this computer, or ask your agent to. It signs this browser in without showing you a key.</p>
    <button onClick={retry}>Check again</button>
  </main>
}

function IdentityStep({ api, session, onDone }) {
  const suggested = session.suggestedIdentity ?? {}
  const [name, setName] = useState(suggested.name ?? '')
  const [email, setEmail] = useState(suggested.email ?? '')
  const [busy, setBusy] = useState(false)
  const [failure, setFailure] = useState(null)
  const attempt = useRef(null)
  const gitNote = suggested.name && suggested.email ? 'Filled in from your Git configuration. '
    : suggested.name ? 'Name filled in from your Git configuration; enter your email. '
      : suggested.email ? 'Email filled in from your Git configuration; enter your name. '
        : 'Git didn’t provide a name and email here, so enter them once. '
  const submit = async event => {
    event.preventDefault()
    const input = { name: name.trim(), email: email.trim() }
    if (!attempt.current || attempt.current.name !== input.name || attempt.current.email !== input.email) {
      attempt.current = { ...input, operationId: createOperationId() }
    }
    setBusy(true); setFailure(null)
    try { onDone(await api.setIdentity(attempt.current)) }
    catch (error) { setFailure(error); if (error.code === 'OPERATION_ID_REUSED') attempt.current = null }
    finally { setBusy(false) }
  }
  const [linking, setLinking] = useState(false)
  if (linking) return <main className="connection client-entry welcome">
    <h1>Link this device</h1>
    <p className="lead">A My device invitation from your own client adds this computer under your existing identity.</p>
    <JoinForm api={api} identityId={null} label="Link this device" invitationLabel="My device invitation" action="Link device" busyLabel="Linking…"
      accept={purpose => purpose === 'device' ? null : Object.assign(new Error(purpose === 'agent' ? 'Agent invitations are for your agent, not this browser.'
        : purpose === 'human' ? 'This is a Human invitation. Confirm your identity first, then join with it.' : 'Paste one complete My device invitation.'),
      { code: 'DEVICE_INVITATION_REQUIRED' })}
      onReady={async () => onDone(await api.session())} />
    <button type="button" className="back" onClick={() => setLinking(false)}>Back to confirming my identity</button>
  </main>
  return <main className="connection client-entry">
    <h1>Welcome to Pardner</h1>
    <p className="lead">Confirm how people in your projects will see you.</p>
    <form onSubmit={submit}>
      <label>Name<input required autoComplete="name" value={name} onChange={event => setName(event.target.value)} /></label>
      <label>Email<input required type="email" autoComplete="email" value={email} onChange={event => setEmail(event.target.value)} /></label>
      <p className="muted small">
        {gitNote}
        Your profile shows these to project members. They don’t sign you in, and Pardner never changes your Git settings.
      </p>
      <Failure error={failure} />
      <button className="primary" disabled={busy}>{busy ? 'Saving…' : `Continue as ${name.trim() || 'this person'}`}</button>
    </form>
    <p className="muted small">This device: {session.device?.name || 'Not reported'}</p>
    <p className="muted small">Already use Pardner on another computer? <button type="button" className="link-button" onClick={() => setLinking(true)}>Link this device instead</button></p>
  </main>
}

/** An approved join downloads the project before it opens; the client answers each poll with the latest progress. */
const downloadingJoin = (error, join) => ({ ...(error.details?.join ?? join), progress: error.details?.progress ?? null })

/** The downloaded project cannot be opened, and trying again would not change that. While the client waits to retry, it names this as the cause. */
const CANNOT_OPEN = new Set(['DAMAGED_STORAGE', 'OUT_OF_MEMORY'])
const cannotOpen = error => CANNOT_OPEN.has(error.code) || CANNOT_OPEN.has(error.details?.cause)

/** Join with a pasted invitation. Only a digest and the attempt ID are stored, never the invitation,
 *  so a reload and re-paste resumes the same recipient-bound attempt. A new machine then waits for
 *  approval: the form polls the same attempt and shows its confirmation code once the approver opens it. */
function JoinForm({ api, identityId, label, invitationLabel = 'Invitation', action = 'Join project', busyLabel = 'Joining…', hint, accept, onReady }) {
  const [invitation, setInvitation] = useState('')
  const [busy, setBusy] = useState(false)
  const [failure, setFailure] = useState(null)
  const [waiting, setWaiting] = useState(null)
  const joinAttempt = useRef(null)
  const preview = useMemo(() => invitationPreview(invitation), [invitation])
  // The page redraws whenever a project's state changes, with a new `onReady`. That must not start the wait for the next poll again.
  const ready = useRef(onReady)
  useEffect(() => { ready.current = onReady }, [onReady])
  const finish = useCallback(async project => {
    writeJson(sessionStorage, PENDING_JOIN, null)
    joinAttempt.current = null
    setInvitation(''); setWaiting(null)
    await ready.current(project)
  }, [])
  const failed = useCallback(error => {
    setFailure(error); setWaiting(null)
    const retryable = !error.status || error.status >= 500 || error.code === 'AUTH_REQUIRED'
    if (!retryable) { writeJson(sessionStorage, PENDING_JOIN, null); joinAttempt.current = null }
  }, [])
  // Each answer schedules the next poll; an outage keeps waiting on the same attempt.
  useEffect(() => {
    if (!waiting) return
    let stopped = false
    const timer = setTimeout(async () => {
      try {
        const result = await api.join({ invitation: waiting.text, operationId: waiting.operationId })
        if (stopped) return
        if (result.project) await finish(result.project)
        else setWaiting(current => current && { ...current, join: result.join, outage: null })
      } catch (error) {
        if (stopped) return
        if (error.code === 'FIRST_DOWNLOAD_PENDING') setWaiting(current => current && { ...current, join: downloadingJoin(error, current.join), outage: null })
        else if (!cannotOpen(error) && (!error.status || error.status >= 500)) setWaiting(current => current && { ...current, outage: error })
        else failed(error)
      }
    }, JOIN_POLL_MS)
    return () => { stopped = true; clearTimeout(timer) }
  }, [api, waiting, finish, failed])
  const join = async event => {
    event.preventDefault()
    const text = invitation.trim()
    setFailure(null)
    // A refused purpose never reaches the server, so the invitation stays usable by its intended recipient.
    const refused = accept?.(preview?.purpose ?? null)
    if (refused) { setFailure(refused); return }
    setBusy(true)
    const invitationHash = await digest(text)
    const stored = readJson(sessionStorage, PENDING_JOIN)
    const attempt = invitationHash && stored?.invitationHash === invitationHash && stored.identityId === identityId
      ? stored : invitationHash ? { invitationHash, identityId, operationId: createOperationId() }
        : joinAttempt.current?.text === text ? joinAttempt.current : { text, operationId: createOperationId() }
    if (invitationHash) writeJson(sessionStorage, PENDING_JOIN, attempt)
    else joinAttempt.current = attempt
    try {
      const result = await api.join({ invitation: text, operationId: attempt.operationId })
      if (result.project) await finish(result.project)
      else setWaiting({ join: result.join, text, operationId: attempt.operationId })
    } catch (error) {
      if (error.code === 'FIRST_DOWNLOAD_PENDING' && error.details?.join) setWaiting({ join: downloadingJoin(error), text, operationId: attempt.operationId })
      else failed(error)
    } finally { setBusy(false) }
  }
  if (waiting) return <JoinWaiting join={waiting.join} outage={waiting.outage} onStop={() => setWaiting(null)} />
  return <form onSubmit={join} aria-label={label}>
    <label>{invitationLabel}<textarea required rows={4} spellCheck={false} autoComplete="off" value={invitation}
      onChange={event => setInvitation(event.target.value)} placeholder="Paste the invitation or setup prompt you were sent" /></label>
    {preview?.person && preview.purpose !== 'human' && <p className="small" role="status">
      This computer will be linked as <strong>{preview.person.name}</strong>{preview.person.email ? ` <${preview.person.email}>` : ''}
      {preview.purpose === 'agent' ? ', for their agents only' : ''}{preview.projectName ? ` in “${preview.projectName}”` : ''}.
    </p>}
    {hint && <p className="muted small">{hint}</p>}
    <Failure error={failure} />
    <button className="primary" disabled={busy}>{busy ? busyLabel : action}</button>
  </form>
}

/** The joiner's side of the confirmation: nothing from the project arrives until the request is approved. */
function JoinWaiting({ join, outage, onStop }) {
  const linking = join.linkingAs ? `${join.linkingAs.name}${join.linkingAs.email ? ` <${join.linkingAs.email}>` : ''}` : null
  const what = join.purpose === 'human' ? `to join “${join.projectName}”`
    : `to link this computer${linking ? ` as ${linking}` : ''}${join.purpose === 'agent' ? ' for agents only' : ''} in “${join.projectName}”`
  if (join.state === 'downloading') return <JoinDownloading join={join} what={what} outage={outage} onStop={onStop} />
  return <section className="join-waiting" aria-label="Waiting for approval">
    <h2>Waiting for approval</h2>
    <p className="muted small">Request {what}</p>
    {join.code ? <>
      <p className="muted small">Your confirmation code</p>
      <p className="confirmation-code" data-testid="join-code">{join.code}</p>
      <p className="muted small">Read this code to the approver in person or by voice, outside the invite channel.</p>
    </> : <p className="muted small" role="status">{join.purpose === 'human'
      ? 'Ask your inviter or an admin to open People to reveal your code.'
      : join.purpose === 'device'
        ? 'Open People on a computer already in this project, or ask an admin.'
        : 'Open People on one of your computers already in this project.'}</p>}
    {outage && (outage.code === 'UNSIGNED_ENROLLMENT_REPLY'
      ? <Failure error={outage} />
      : <p className="warning-text" role="status">The project’s hub is unreachable right now. Still waiting; nothing was lost.</p>)}
    <button type="button" onClick={onStop}>Stop waiting</button>
  </section>
}

/** After approval: the project downloads to this computer before it opens. Verified parts are kept if it stops. */
function JoinDownloading({ join, what, outage, onStop }) {
  const { verifiedParts, totalParts, error } = join.progress ?? {}
  return <section className="join-waiting" aria-label="Downloading the project">
    <h2>Downloading the project</h2>
    <p className="muted small">Approved {what}</p>
    {totalParts
      ? <><progress value={verifiedParts} max={totalParts} aria-label="Download progress" />
        <p className="muted small" role="status">{verifiedParts} of {totalParts} parts verified</p></>
      : <p className="muted small" role="status">Connecting to the project’s hub…</p>}
    {(error || outage) && <p className="warning-text" role="status">The download is retrying. Verified parts are kept.</p>}
    <button type="button" onClick={onStop}>Stop waiting</button>
  </section>
}

function Welcome({ api, session, current, onBack, onReady }) {
  const pendingCreate = readJson(sessionStorage, PENDING_CREATE)
  const [mode, setMode] = useState('start')
  const [name, setName] = useState(pendingCreate?.name ?? '')
  const [busy, setBusy] = useState(false)
  const [failure, setFailure] = useState(null)
  const [pastedInvitation, setPastedInvitation] = useState(null)
  const agent = session.setupAgent
  const start = async event => {
    event.preventDefault()
    const trimmed = name.trim()
    let attempt = readJson(sessionStorage, PENDING_CREATE)
    if (!attempt || attempt.name !== trimmed) attempt = { name: trimmed, operationId: createOperationId() }
    // Persist before sending so a lost response retries the same creation.
    writeJson(sessionStorage, PENDING_CREATE, attempt)
    setBusy(true); setFailure(null)
    try {
      const { project } = await api.createProject(attempt)
      writeJson(sessionStorage, PENDING_CREATE, null)
      await onReady(project)
    } catch (error) {
      setFailure(error)
      if (error.status >= 400 && error.status < 500 && error.code !== 'AUTH_REQUIRED') writeJson(sessionStorage, PENDING_CREATE, null)
    } finally { setBusy(false) }
  }
  return <main className="connection client-entry welcome">
    <h1>{current ? 'Start or join a project' : `Welcome, ${session.identity.name}`}</h1>
    <p className="lead">A project is a shared board for you, the people you invite and your agents.</p>
    <div className="choice" role="group" aria-label="Choose how to begin">
      <button type="button" aria-pressed={mode === 'start'} onClick={() => { setMode('start'); setFailure(null) }}>Start a project</button>
      <button type="button" aria-pressed={mode === 'join'} onClick={() => { setMode('join'); setFailure(null) }}>Join a project</button>
    </div>
    {mode === 'start' ? <form onSubmit={start} aria-label="Start a project">
      <label>Project name<input required autoFocus maxLength={120} value={name}
        onChange={event => { setName(event.target.value); setPastedInvitation(null) }}
        onPaste={event => {
          // A pasted invitation would otherwise become the project's name, cut to its first 120 characters.
          const invitation = invitationPreview(event.clipboardData.getData('text'))
          if (invitation) { event.preventDefault(); setPastedInvitation(invitation) }
        }} /></label>
      {pastedInvitation && <p className="small" role="status">
        That’s an invitation{pastedInvitation.projectName ? ` to “${pastedInvitation.projectName}”` : ''}. To use it, choose Join a project.</p>}
      {/* One text node, so WebKit can break an unbroken name inside its quotes. */}
      {pendingCreate && <p className="muted small">{`An earlier attempt to start “${pendingCreate.name}” didn’t confirm. Starting it again resumes that attempt.`}</p>}
      <p className="muted small">
        You join as {session.identity.name}.{agent?.name ? ` Your ${harnessLabel(agent.harnessId) ? `${harnessLabel(agent.harnessId)} ` : ''}agent is registered as ${agent.name}. It shows as offline until it connects, and as active only while it reports work.` : ''}
      </p>
      <Failure error={failure} />
      <button className="primary" disabled={busy}>{busy ? 'Starting…' : 'Start project'}</button>
    </form> : <JoinForm api={api} identityId={session.identity.id} label="Join a project" onReady={onReady}
      hint="Invitations work once and expire. You keep your own identity; nobody else can create it for you." />}
    {onBack && <button type="button" className="back" onClick={onBack}>Back to {current.name}</button>}
  </main>
}

function hasPendingRequest(project) {
  try { return sessionStorage.getItem(`pardner:${project.id}:${project.actorId}:pending`) !== null } catch { return false }
}

function ProjectSwitcher({ projects, current, onSelect, onStartOrJoin }) {
  const trigger = useRef(null)
  const afterClose = useRef(null)
  const ordered = [projects.find(project => project.id === current.id) ?? current,
    ...projects.filter(project => project.id !== current.id)]
  return <Menu modal={false} onOpenChangeComplete={open => {
    if (open) return
    const action = afterClose.current
    afterClose.current = null
    action?.()
  }}>
    <h1 className="project-title">
      <MenuTrigger ref={trigger} className="switcher" aria-label={`Project: ${current.name}. Switch project`}>
        <span dir="auto">{current.name}</span><Chevron />
      </MenuTrigger>
    </h1>
    <MenuContent className="project-menu board-menu" aria-label="Projects" align="start" sideOffset={6} collisionPadding={12}>
      <MenuRadioGroup value={current.id} onValueChange={id => { afterClose.current = () => onSelect(id) }}>
        {ordered.map(project => {
          const detail = project.removed
            ? (project.removal?.left ? 'You left · no longer syncs' : 'Removed · no longer syncs')
            : [syncLabel(project.status), hasPendingRequest(project) && 'Unconfirmed change'].filter(Boolean).join(' · ')
          return <MenuRadioItem key={project.id} value={project.id} label={project.name} closeOnSelect>
            <span className="menu-label"><bdi>{project.name}</bdi></span>
            {detail && <span className="menu-detail">{detail}</span>}
          </MenuRadioItem>
        })}
      </MenuRadioGroup>
      <MenuSeparator className="menu-separator" />
      <MenuItem value="start-or-join" onSelect={() => { afterClose.current = onStartOrJoin }}>
        <span className="menu-label">Start or join a project…</span>
      </MenuItem>
    </MenuContent>
  </Menu>
}

function ProjectView({ api, session, project, switcher, onAuthLost, refreshSession }) {
  const [details, setDetails] = useState(null)
  const [presence, setPresence] = useState(null)
  const [failure, setFailure] = useState(null)
  const [peopleOrigin, setPeopleOrigin] = useState(null)
  const [profile, setProfile] = useState(null)
  const [requestedTask, setRequestedTask] = useState(null)
  const [tasks, setTasks] = useState({})
  const [waitingRequests, setWaitingRequests] = useState(0)
  const [pairingDismissed, setPairingDismissed] = useState(() => { try { return localStorage.getItem(PAIRING_DISMISSED(project.id)) === 'true' } catch { return false } })
  const reporter = useRef(null)
  // The tasks the board has open. The board says so before the reporter exists.
  const focus = useRef([])
  const interactedAt = useRef(-Infinity)
  // A browser keeps only a few connections to this client for all its tabs, and a project whose process on this computer is
  // silent holds each request for seconds. So while nothing answers, what this page asks again and again takes turns, and
  // what still waits is given up when the person leaves. A slow host or a busy process does answer, and holds up nothing.
  const inTurn = useMemo(() => createTurns(), [api, project.id]) // eslint-disable-line react-hooks/exhaustive-deps
  const leaving = useRef(null)
  // Losing this project's membership is a project fact, shown as removed; only a lost browser session signs out (#154).
  const removed = useCallback(() => { void refreshSession().catch(() => {}) }, [refreshSession])
  const handle = useCallback(error => {
    if (error.code === 'AUTH_REQUIRED') onAuthLost(); else if (error.code === 'REVOKED') removed(); else setFailure(error)
  }, [onAuthLost, removed])
  // Whether the host has answered this page since the project was opened.
  const hostAnswered = useRef(false)
  // How often a refusal closed the board. An answer asked for before that must not open it again.
  const refusals = useRef(0)
  const load = useCallback(async options => {
    const before = refusals.current
    const next = await api.project(project.id, { ...options, signal: leaving.current?.signal })
    if (before !== refusals.current) return next
    if (next.hubAnswered) hostAnswered.current = true
    setDetails(next)
    if (next.presence) setPresence(next.presence)
    if (next.hubAnswered || options?.waitForHost) setFailure(null)
    return next
  }, [api, project.id])
  // The board opens without waiting for the host. When the answer came before all of the host's, ask once more and wait
  // for it: it brings who is here, the names of people and computers this computer has not saved yet, or a refusal.
  const lateLoad = useRef(null)
  const loadLate = useCallback(() => {
    lateLoad.current ??= load({ waitForHost: true }).finally(() => { lateLoad.current = null })
    return lateLoad.current
  }, [load])
  const mounted = useRef(false)
  /** Asks every `ms`, in turn, unless the last time has not ended yet. Returns what stops it. */
  const poll = useCallback((ms, kind, ask, failed) => {
    let asking = false
    const timer = setInterval(() => {
      if (asking) return
      asking = true
      void inTurn(kind, ask).catch(failed).finally(() => { asking = false })
    }, ms)
    return () => clearInterval(timer)
  }, [inTurn])
  // A revoked or expired session ends here too, without waiting for the board's socket; so does a removal.
  const lost = useCallback(error => {
    if (!mounted.current) return
    if (error.code === 'AUTH_REQUIRED') onAuthLost(); else if (error.code === 'REVOKED') removed()
    // A host that was away when the board opened can still refuse once it is back. The board may hold unsaved text by
    // then, so it stays open and says so.
    else if (!hostAnswered.current && !['CLIENT_UNREACHABLE', 'HUB_UNAVAILABLE'].includes(error.code)) setFailure(error)
  }, [onAuthLost, removed])
  // Nobody waits long for a host that was silent moments ago, so ask again soon: it may have woken since.
  // It can also answer moments before sync is connected again, and the page would go on saying that it is not.
  const retryTimer = useRef(null)
  const askAgain = useCallback((next, tried = 0) => {
    clearTimeout(retryTimer.current)
    if (!mounted.current || (next.hubAnswered && next.project.status?.hubConnected !== false) || tried === HOST_RETRY_MS.length) return
    retryTimer.current = setTimeout(() => {
      const answeredBefore = hostAnswered.current
      inTurn('project', loadLate).then(later => askAgain(later, later.hubAnswered && !answeredBefore ? 0 : tried + 1)).catch(lost)
    }, HOST_RETRY_MS[tried])
  }, [inTurn, loadLate, lost])
  const open = useCallback(async (stopped = () => false) => {
    const failed = error => { if (!stopped()) handle(error) }
    hostAnswered.current = false
    clearTimeout(retryTimer.current)
    let next
    try { next = await load() } catch (error) { failed(error); return }
    if (stopped()) return
    setFailure(null)
    if (next.hubAnswered) { askAgain(next); return }
    inTurn('project', loadLate).then(late => { if (!stopped()) askAgain(late) }, error => {
      if (error.code === 'CLIENT_UNREACHABLE' || stopped()) return
      // The host refused. That says the same as when it answers at once.
      if (!['AUTH_REQUIRED', 'REVOKED'].includes(error.code)) { refusals.current++; setDetails(null) }
      failed(error)
    })
  }, [load, loadLate, handle, askAgain, inTurn])
  useEffect(() => {
    let stopped = false
    mounted.current = true
    const left = leaving.current = new AbortController()
    void open(() => stopped)
    const stopPolling = poll(PROJECT_POLL_MS, 'project', () => hostAnswered.current ? load()
      : loadLate().then(next => askAgain(next)), lost)
    return () => { stopped = true; mounted.current = false; left.abort(); clearTimeout(retryTimer.current); stopPolling() }
  }, [load, loadLate, open, askAgain, lost, poll])
  // The rest is asked only once the project has opened: until then its first request already waits for the same answer.
  const opened = Boolean(details)
  useEffect(() => {
    if (!opened) return
    let stopped = false
    const { signal } = leaving.current, refused = refusals.current
    const closed = () => stopped || refused !== refusals.current
    const stopPresence = poll(PRESENCE_POLL_MS, 'presence', () => !closed() && api.presence(project.id, { signal }).then(next => { if (!stopped) setPresence(next) }), lost)
    // Requests this machine may approve; an outage or an agent-only client simply shows none.
    const requests = () => !closed() && api.joinRequests(project.id, { signal }).then(result => { if (!stopped) setWaitingRequests(result.requests.length) }), none = () => {}
    inTurn('requests', requests).catch(none)
    const stopRequests = poll(REQUESTS_POLL_MS, 'requests', requests, none)
    return () => { stopped = true; stopPresence(); stopRequests() }
  }, [api, project.id, opened, lost, poll, inTurn])
  useEffect(() => {
    if (!opened) return
    let stopped = false
    const refused = refusals.current
    const report = send => (...input) => inTurn('report', () => {
      if (stopped || refused !== refusals.current) throw new Error('The board closed before this report’s turn')
      return send(...input)
    })
    const reports = { ...api, startSession: report(api.startSession), report: report(api.report) }
    const instance = createPresenceReporter({ api: reports, projectId: project.id, onError: () => {}, interactedAt: interactedAt.current })
    reporter.current = instance
    instance.setFocus(focus.current)
    instance.start()
    const visibility = () => instance.visibilityChanged()
    const leave = () => { void instance.stop() }
    document.addEventListener('visibilitychange', visibility)
    window.addEventListener('pagehide', leave)
    return () => {
      document.removeEventListener('visibilitychange', visibility)
      window.removeEventListener('pagehide', leave)
      stopped = true
      reporter.current = null
      void instance.stop()
    }
  }, [api, project.id, opened, inTurn])
  // What the person does while the project opens counts too, so it is noted before there is a reporter.
  useEffect(() => {
    const interaction = () => { interactedAt.current = performance.now(); reporter.current?.interaction() }
    for (const type of ['pointerdown', 'keydown', 'input']) window.addEventListener(type, interaction, true)
    return () => { for (const type of ['pointerdown', 'keydown', 'input']) window.removeEventListener(type, interaction, true) }
  }, [])
  const current = details?.project ?? project
  const config = useMemo(() => projectConfiguration(current),
    // The board remounts only when its identity or routes change.
    [current.id, current.apiBase, current.wsPath, current.actorId]) // eslint-disable-line react-hooks/exhaustive-deps
  const reloadConfiguration = useCallback(async () => {
    try {
      const { project, actors, hubAnswered } = await load()
      if (!hubAnswered) loadLate().catch(() => {})
      return { ...projectConfiguration(project), actors }
    }
    catch (error) { if (error.code === 'AUTH_REQUIRED') onAuthLost(); else if (error.code === 'REVOKED') removed(); throw error }
  }, [load, loadLate, onAuthLost, removed])
  const index = useMemo(() => presenceIndex(presence), [presence])
  const actors = useMemo(() => details?.actors ?? [], [details])
  const actorsById = useMemo(() => Object.fromEntries(actors.map(actor => [actor.id, actor])), [actors])
  // Removed people stay in the board's history but not among the people here now (#175); the People panel lists them.
  const participants = useMemo(() => {
    const others = sortParticipants(actors.filter(actor => !actor.removed && actor.id !== current.actorId), index)
    const you = actorsById[current.actorId]
    return you ? [you, ...others] : others
  }, [actors, actorsById, current.actorId, index])
  const openProfile = useCallback((actor, element) => setProfile({ actorId: actor.id, returnFocus: element }), [])
  const openPeople = element => setPeopleOrigin(element)
  const closePeople = () => setPeopleOrigin(null)
  const remotePresenceUnavailable = presence?.available === false || current.status?.hubConnected === false
  const presenceAvailable = Boolean(presence && !remotePresenceUnavailable)
  const projectSwitcher = <ProjectSwitcher {...switcher} current={current} />
  const people = (
    <div className="client-people">
      <div className="people-entry">
        {participants.length > 0 && <AvatarStack actors={participants} index={index} max={5} label="People in this project"
          currentActorId={current.actorId} openLabel="Open People" preview
          onOpen={(_actor, element) => openPeople(element)} onMore={openPeople} />}
        <button type="button" className="people-button" aria-label={`People${waitingRequests ? `, ${waitingRequests} waiting to join` : ''}`}
          onClick={event => openPeople(event.currentTarget)}>
          <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"
            strokeLinecap="round" aria-hidden="true" focusable="false">
            <circle cx="9" cy="7.5" r="2.75" vectorEffect="non-scaling-stroke" />
            <path d="M3 19v-1a4 4 0 0 1 4-4h4a4 4 0 0 1 4 4v1M17 5a3 3 0 0 1 0 5M18 14a4 4 0 0 1 3 4v1" vectorEffect="non-scaling-stroke" />
          </svg>
          {waitingRequests > 0 && <span className="badge" aria-hidden="true">{waitingRequests} waiting</span>}
        </button>
      </div>
      {remotePresenceUnavailable ? <span className="muted small">Remote presence unavailable</span>
        : !presence && <span className="muted small">Checking who is here…</span>}
    </div>
  )
  const refreshRequests = () => api.joinRequests(project.id).then(result => setWaitingRequests(result.requests.length), () => {})
  // If the owner loses every machine, nobody can remove or demote admins: suggest pairing a second one early.
  const ownMachines = details?.membership?.machines?.filter(machine => machine.personId === session.identity.id).length
  const suggestPairing = current.memberRole === 'owner' && ownMachines === 1 && !pairingDismissed
  const dismissPairing = () => { setPairingDismissed(true); try { localStorage.setItem(PAIRING_DISMISSED(project.id), 'true') } catch { /* optional convenience */ } }
  // Dismissing the board notice keeps the suggestion in the People panel until a second machine is paired.
  const notice = suggestPairing && !failure ? <div className="notice" role="status" aria-label="Pair a second machine">
    <p><strong>Pair a second machine with this project.</strong> If you lose every machine you own, nobody can remove or demote an admin any more, because only the owner can.</p>
    <div className="actions">
      <button onClick={event => openPeople(event.currentTarget)}>Open People</button>
      <button onClick={dismissPairing}>Not now</button>
    </div>
  </div> : null
  const sessionProps = useMemo(() => ({
    actors, actorsById, index, presenceAvailable, focus: focusByTask(index), onOpenProfile: openProfile, requestedTask,
    onFocusChange: taskIds => { focus.current = taskIds; reporter.current?.setFocus(taskIds) },
    onTasks: setTasks, onAuthLost, onRemoved: removed,
  }), [actors, actorsById, index, presenceAvailable, openProfile, requestedTask, onAuthLost, removed])
  // A project that is slow to open, or does not, must not keep the person from their other projects.
  const [slow, setSlow] = useState(false)
  useEffect(() => {
    if (opened) return
    const timer = setTimeout(() => setSlow(true), SLOW_OPEN_MS)
    return () => { clearTimeout(timer); setSlow(false) }
  }, [opened])
  const canLeave = switcher.projects.length > 1 && (failure || slow)
  if (!details) return <main className="connection">
    {canLeave ? <ProjectSwitcher {...switcher} current={project} /> : <h1>{project.name}</h1>}
    <p role="status">{failure ? 'This project didn’t open.' : 'Opening project…'}</p>
    <Failure error={failure}>
      <div className="actions">
        <button onClick={() => open()}>Retry</button>
        <button onClick={switcher.onStartOrJoin}>Open another project</button>
      </div>
    </Failure>
  </main>
  return <>
    <Workspace key={JSON.stringify([config.workspaceId, config.actorId])} config={config} reloadConfiguration={reloadConfiguration}
      session={{ ...sessionProps, api, project: current, projectSwitcher, people, notice, failure }} />
    {peopleOrigin && <PeoplePanel api={api} project={current} index={index} actorsById={actorsById} returnFocus={peopleOrigin}
      onOpenProfile={(actorId, element) => openProfile(actorsById[actorId], element)}
      onClose={closePeople} onRemoved={removed} onChanged={() => { void load().catch(() => {}); void refreshRequests() }} />}
    {profile && actorsById[profile.actorId] && <ProfileDialog actor={actorsById[profile.actorId]}
      actors={actors} entry={index.get(profile.actorId)} tasks={tasks} currentActorId={current.actorId}
      returnFocus={profile.returnFocus} onClose={() => setProfile(null)}
      onOpenTask={taskId => { setProfile(null); closePeople(); setRequestedTask({ taskId, at: Date.now() }) }} />}
  </>
}
