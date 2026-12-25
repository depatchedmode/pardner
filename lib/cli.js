import { BOOLEAN_FLAGS, OPTIONS, checkOptions } from './cli-options.js'
import { randomUUID } from 'node:crypto'
import { resolve } from 'node:path'
import { machineIdShortForm } from '../shared/identity.js'
import { blockedConnection, failureCauses, requestJson } from './sync-client.js'
import { CLIENT_API } from './client-identity.js'
import { localConnection, requireLocalConnection } from './local-connection.js'
import { bindActorCredential, resolveStoredActorId, saveActorCredential, saveActorCredentialFile } from './actor-credentials.js'
import { AUTOMERGE_PATHS } from './sync-protocol.js'
import { readBoardPart } from './board-part.js'
import { OUTCOMES, RECORDS, TASK_FIELDS, isRecordId, requireValue, resolveActor } from './workspace-schema.js'
import { WORK_STATES } from '../shared/domain-vocab.js'
import { encodeBoardVersion, validateWaitTimeout } from './board-version.js'
import { requestWorkspaceWait } from './wait-client.js'
import { WORK_PAGE_MAX, WORK_PAGE_SIZE, listFilters } from './work-read.js'
import { requestShortId } from '../shared/requests.js'
import { messageToCheck, reachWarnings } from './mention-reach.js'

/**
 * What every Activity item the CLI prints guarantees, said with each listing (`activity`, `timeline`, `diff`,
 * `trace task`): the signer line is verified; what the entry says is its author's description (README, "What a signer
 * line means").
 */
export const SIGNER_NOTE = 'Each signerLine is verified: the machine that signed the change. What an entry says the change did (shows, its changes and values) is its author’s description; Pardner compares it with what the change wrote on a best-effort basis, and flags.mismatch means the two differ.'

/** Whether an operation entry names `taskId`, read from its one reading (lib/activity.js showsOf). */
const touches = (entry, taskId) => entry.kind === 'operation' && (entry.shows?.taskId === taskId || (Array.isArray(entry.shows?.recordIds) && entry.shows.recordIds.includes(taskId)))

const REASONS = { missing: 'no signature arrived', invalid: 'its signature doesn’t check out', 'unknown-signer': 'its signer isn’t a machine of this project',
  'not-machine': 'it wasn’t made by a Pardner machine', 'ambiguous-signer': 'its actor names more than one machine' }

/** `map[key]` when it is `map`'s own property: a key named like an inherited property is only data. */
const own = (map, key) => (map && typeof map === 'object' && typeof key === 'string' && Object.hasOwn(map, key) ? map[key] : null)

/** A machine as people know it, from the signer metadata: its person and name (as they are now) and a short ID. */
function machineText(attribution, machineId) {
  if (typeof machineId !== 'string' || !machineId) return 'an unknown machine'
  const machine = own(attribution?.machines, machineId)
  const short = machineIdShortForm(machineId)
  if (!machine) return `a machine outside this project [${short}]`
  return `${machine.personName ? `${machine.personName} · ` : ''}${machine.thisMachine ? 'this computer' : machine.name ?? 'unnamed machine'} [${short}]`
}

/** The signer line of one change of an entry, in words. */
function signerText(attribution, change) {
  if (change.state === 'unchecked') return 'Not checked: this service checks no signatures'
  if (change.state === 'signed') return `Signed by ${machineText(attribution, change.machineId)}${change.actorMismatch ? ' · as an Actor this machine isn’t allowed to act as' : ''}`
  if (change.state === 'removed') return `Made by a removed machine: ${machineText(attribution, change.machineId)}`
  if (change.state === 'unattributed') return `Unattributed: ${own(REASONS, change.reason) ?? 'no valid signature'} · ${change.relayedBy ? `relayed by ${machineText(attribution, change.relayedBy)}` : 'relayer unknown'}`
  return `Signature pending${change.waitingFor ? ` · waiting for ${machineText(attribution, change.waitingFor)}` : ''}`
}

/**
 * Activity entries as the CLI prints them: an operation's one reading at the top level (lib/activity.js showsOf: its
 * fields as its change wrote them, the comment text it wrote, and its signed scalars), the signed event as written
 * under `event`, and for every entry its ID, kind, signed time, flags, whether it needs review, each change with its
 * verdict, and a signer line. Names and titles are looked up now and say so (`labels`, each `current: true`).
 */
export function activityItems(doc, keep = () => true) {
  const attribution = doc.attribution
  return (Array.isArray(doc.activity) ? doc.activity : []).filter(entry => { try { return keep(entry) } catch { return true } }).map(entry => {
    // One entry that cannot be printed is an item that says so, with its flags and review state; the rest print.
    try { return activityItem(doc, attribution, entry) } catch (error) {
      return { entry: entry?.id ?? null, kind: entry?.kind ?? null, flags: { ...(entry?.flags ?? {}), unprintable: true }, review: true, signers: [], signerLine: 'Its signer can’t be printed',
        error: String(error?.message ?? error).slice(0, 200) }
    }
  })
}

function activityItem(doc, attribution, entry) {
  // Each signer as data: the change, its verdict, its writes that differ from the entry (each in words), and its line.
  const signers = entry.changes.map(({ unusual, replaced, ...change }) => ({ ...change, line: signerText(attribution, change) }))
  const labels = {}
  const shows = entry.kind === 'operation' ? entry.shows ?? {} : null
  if (shows) {
    const actorRecord = own(doc.actors, shows.actorId)
    if (actorRecord) labels.actor = { id: shows.actorId, name: actorRecord.displayName ?? actorRecord.handle, current: true }
    const task = own(doc.tasks, shows.taskId)
    if (task) labels.task = { id: shows.taskId, title: task.title, current: true }
  }
  // A record's own signature covers the record, not its time: that is when a machine wrote it to the board.
  return { ...(shows ? { ...shows, shows, event: entry.event } : {}), entry: entry.id, kind: entry.kind, timestamp: entry.timestamp,
    ...(entry.kind === 'record' ? { record: entry.record, timestampMeans: 'when a machine wrote this record to the board; the record’s signer did not sign it' } : {}),
    ...(entry.kind === 'unrecognised' ? { wrote: entry.wrote ?? null, ...(entry.altered ? { altered: entry.altered } : {}), ...(entry.oversized ? { oversized: true, ops: entry.ops } : {}) } : {}),
    flags: entry.flags, review: entry.review, signers, signerLine: signers.map(signer => signer.line).join('; '), labels }
}

/**
 * Each field change of the entries naming `taskId`, oldest first, as its entry's one reading gives it (the value its
 * change wrote; the previous value only where the board then held it), with that entry's flags, review state, signers
 * and signer line.
 */
export function diffItems(doc, taskId) {
  const entries = activityItems(doc, entry => entry.kind === 'operation' && touches(entry, taskId)).reverse()
  return entries.flatMap(item => (Array.isArray(item.shows?.changes) ? item.shows.changes : []).map(change => ({ ...change, actorId: item.actorId,
    operationId: item.operationId, entry: item.entry, flags: item.flags, review: item.review, signers: item.signers, signerLine: item.signerLine })))
}

/** Keep the addressee separate from whoever marked the request done. */
function requestStatus({ id, todo: { assignee, completion, completions = [completion] } }) {
  const short = requestShortId(id)
  if (!completion) return { id, open: true, assignee, line: `Request ${short}, open for ${assignee}` }
  // Workspace writes store UTC; any other stored time is converted, and one that isn't a time is said to be unreadable.
  const by = completions.map(({ actorId, timestamp }) => {
    const at = new Date(timestamp)
    const day = Number.isNaN(at.getTime()) ? 'an unreadable date' : at.toISOString().slice(0, 10)
    return `${actorId} on ${day}`
  })
  return { id, open: false, assignee, closedAt: completion.timestamp, closedBy: completion.actorId,
    completions, line: `Request ${short}, closed by ${by.join(' and ')}` }
}

/**
 * What a task context read (`unreadable`, as `{ kind, id, field?, reason }`) couldn't read that bears on comment
 * `commentId`'s request status: whether it is a request (its comment record, any field but its text, or the maps it is
 * read from) and, for a to-do, whether it is open (its completions or their map). A context read leaves such a part out
 * or reads it as empty, which would look like a plain mention or an open request.
 */
function requestDoubts(unreadable = [], commentId) {
  const about = (kind, maps) => unreadable.filter(item => (item.kind === 'root' && maps.includes(item.id))
    || (item.kind === kind && item.id === commentId && item.field !== 'text'))
  return { request: about('comment', ['comments', 'deletedComments']), completion: about('todoCompletion', ['todoCompletions']) }
}

/**
 * Each pending mention whose comment is an assigned to-do, with the request it delivers (shared/requests.js). The
 * mention stays as the delivery ledger gives it: acknowledging it closes no request, and completing the to-do
 * acknowledges no mention. Each task is read once through `readTask`; when a mention's comment, or anything its status
 * is read from, can't be read here (or isn't on this replica yet), the mention says so rather than guessing.
 */
export async function annotateRequests(mentions, readTask) {
  const contexts = new Map()
  for (const taskId of new Set(mentions.map(mention => mention.taskId))) {
    try { contexts.set(taskId, await readTask(taskId)) } catch (error) {
      contexts.set(taskId, `Task ${taskId} can’t be read here: ${String(error?.message ?? error).slice(0, 200)}`)
    }
  }
  const unknown = (mention, unreadable) => ({ ...mention, request: { id: null, open: null, unreadable, line: `Can’t tell whether this mention is a request: ${unreadable}` } })
  return mentions.map(mention => {
    const read = contexts.get(mention.taskId)
    if (typeof read === 'string') return unknown(mention, read)
    const doubts = requestDoubts(read.unreadable, mention.commentId)
    const why = items => items.map(item => item.reason).join('; ').slice(0, 400)
    if (doubts.request.length) return unknown(mention, why(doubts.request))
    const comment = read.comments.find(item => item.id === mention.commentId)
    if (!comment) return unknown(mention, `Comment ${mention.commentId} isn’t readable on this replica’s copy of task ${mention.taskId}`)
    if (!comment.todo) return mention
    return doubts.completion.length ? unknown(mention, why(doubts.completion)) : { ...mention, request: requestStatus(comment) }
  })
}

export { localConnection }

export const HELP = `Pardner — local coordination for human and agent Actors

pardner [up] [--data directory] [--output-file private-launch-file]
    Start your local client service if it is not running, then open Pardner in your browser.
    Your client data lives in ~/.pardner/client unless you pass --data.

Client
pardner client serve [--data directory] [--http-port port] [--harness ID] [--name NAME] [--model MODEL] [--managed-by APP] [--public-url HTTPS_ORIGIN]
pardner client up [--data directory] [--output-file private-launch-file]
pardner client status
pardner client stop [--data directory]
    With autostart, stop until the next login or pardner up.
pardner client autostart on|off|status [--data directory]
    On macOS, start at login and restart after exit. Use on again to change checkout or Node.
pardner client identity --name NAME --email EMAIL --operation-id ID
pardner client create --name NAME --operation-id ID
pardner client list
pardner client show --project ID
pardner client people --project ID [--json]
pardner client hubs --project ID [--json]
pardner client hub --project ID --publish [--url HTTPS_ORIGIN] [--tailnet ID] [--operation-id ID]
pardner client hub --project ID --renew|--retire [--successor MACHINE_DID] [--operation-id ID]
pardner client repoint --project ID --hub MACHINE_DID --url ORIGIN [--operation-id ID]
pardner client review --project ID [--json]
pardner client revoke --project ID --kind member|machine|agent --id ID --operation-id ID
pardner client role --project ID --person PERSON_ID --role admin|member --operation-id ID
pardner client resume --project ID
pardner client share --project ID [--on|--off]
pardner client leave --project ID --operation-id ID
pardner client profile --project ID --name NAME --email EMAIL --operation-id ID
pardner client export --project ID --output-file FILE
pardner client join --invitation-file FILE --operation-id ID [--wait SECONDS] [--harness ID --name NAME --model MODEL --managed-by APP]
pardner client invite --project ID --purpose human|agent|device --output-file FILE --operation-id ID [--role admin|member] [--person PERSON_ID]
pardner client invites --project ID [--limit N] [--offset N]
pardner client revoke-invite --project ID --invite INVITE_ID
pardner client requests --project ID
pardner client approve --project ID --request REQUEST_ID --code CODE
pardner client reject --project ID --request REQUEST_ID
pardner client agent-grant --project ID --output-file FILE [--harness ID] [--name NAME]
    Passing both --harness and --name enrolls the agent if missing on a machine with human authority, with no invitation.
pardner client operation --project ID --request JSON [--harness ID]
    --project takes a project ID or a project's name; a name several projects share is refused with each of them.

Agent and integration service (standalone)
pardner serve [--data directory] [--http-port port] [--ws-port port]
    One project on this computer for agents and scripts, with its own data. It serves no other
    machine, and its tasks do not appear in the client (pardner up), which keeps its own projects.
pardner actors list
pardner actors register <id> --handle name --kind human|agent --actor author [--output-file FILE]
pardner tasks [--assignee Actor [--limit N] [--cursor CURSOR] [--all]] [--state ${WORK_STATES.join('|')}] [--outcome ${OUTCOMES.join('|')}|none] [--vein <vein ID>] --json
    With --assignee, and for todos and open-work, the service lists ${WORK_PAGE_SIZE} matches a page (--limit up to ${WORK_PAGE_MAX}).
    Pass page.cursor to --cursor for the next page, or use --all for every match. BOARD_CHANGED
    means the board changed between pages: read again from the first page.
pardner open-work [--goal <goal ID>] [--vein <vein ID>] [--limit N] [--cursor CURSOR] [--all]
    List open, unassigned tasks in compact rows (id, title, veinIds, state), narrowed to a goal or vein.
pardner show <task> [--actor Actor] --json
pardner task create --title text [--description text] [--assignee Actor] [--vein vein[,vein]]
pardner update <task> --outcome completed|dead-end|abandoned|none [--reason text] --revisions '{"outcome":["revision"]}'
pardner todo add <task> --to Actor --message text
pardner todo complete <comment>
pardner todos [--assignee Actor] [--limit N] [--cursor CURSOR] [--all]
pardner handoff <task> --to Actor --message text --revisions JSON
pardner resolve <task> --field outcome --value completed [--reason text] --revisions '["revision",...]'
pardner comment <task> text
pardner comments <task>
pardner comment-edit <comment> text --revisions '["revision"]'
pardner comment-delete <comment> --revisions '["revision"]'
    Hides the comment, but its text stays in Activity and history on every replica.
    Deletion is not redaction: rotate any secret the comment held.
pardner read <task> --receipts '[{"commentId":"id","revisionId":"revision"}]'
pardner mentions session
    Generate a public reference for one session in one project. Never use a provider session ID.
pardner mentions pick-up <mention> --session-ref REF [--message TEXT]
pardner mentions note <mention> --pickup ID --session-ref REF --message TEXT
pardner mentions step-back <mention> --pickup ID --session-ref REF [--message TEXT]
    Record a public statement. Leaves delivery, read receipts and completion alone.
pardner mentions pickups [<mention>] [--task ID]
pardner mentions pending [--actor Actor]
pardner wait [--actor Actor] [--task ID | --goal ID | --vein ID] [--after VERSION] [--timeout SECONDS]
    An idle agent needs only one wait. Use --goal or --vein for new work there, and for mentions
    of your Actor and tasks others assign to it anywhere in the project. Without an Actor, only
    work is returned. With --task, wait only for comments on that task. With no scope, wait for
    mentions and assignments.
    Pass boardVersion from the corresponding read to --after. A timeout exits 2.
pardner mentions claim-next --request-id id [--ttl-ms 30000]
pardner mentions ack <mention> --claim-token token
pardner mentions release <mention> --claim-token token
pardner goals [--state open|ended] [--outcome completed|dead-end|abandoned|none]
pardner goal create --title text [--description text]
pardner goal show <goal>
pardner goal update <goal> [--title text] [--description text] [--outcome completed|dead-end|abandoned|none] [--reason text] --revisions JSON
pardner goal resolve <goal> --field outcome --value completed [--reason text] --revisions '["revision",...]'
pardner veins [--goal <goal ID>] [--state open|ended] [--outcome completed|dead-end|abandoned|none]
pardner vein create --title text --goal <goal ID or new goal title> [--description text]
pardner vein show <vein>
pardner vein update <vein> [--title text] [--description text] [--outcome completed|dead-end|abandoned|none] [--reason text] [--goal goal] --revisions JSON
pardner vein resolve <vein> --field outcome --value completed [--reason text] --revisions '["revision",...]'
pardner vein resolve <vein> --field goalId --value goal --revisions '["revision",...]'
    On update or resolve, --reason explains a task, vein or goal verdict. Omit it when reopening.
pardner vein add <vein> <task>
pardner vein remove <vein> <task> --revisions '["revision",...]'
pardner branch <task> name
pardner branches <task>
pardner merge <branch> --revisions JSON
pardner activity [--task id] [--actor Actor] [--limit 20]
    Activity and its timeline alias show all Actors unless --actor or --agent is supplied.
    Each entry's signer line is verified. What an entry says the change did is its author's description,
    checked against what the change wrote on a best-effort basis; a flag says the two differ. So for diff,
    timeline and trace task.
pardner diff <task>
pardner link-commit <task> --commit JSON
pardner issue link <task> owner/repo#number
pardner issue unlink <task> owner/repo#number --revisions '["revision",...]'
pardner commit --task id [--model name] [--session id] -- <git commit arguments>
pardner trace list|show|task [id]
pardner operation --request JSON
pardner status
pardner presence start [--model NAME] [--managed-by APP] --token-file FILE
pardner presence report <session> --seq N --state active|idle [--task ID,ID] [--model NAME] --token-file FILE
pardner presence end <session> --token-file FILE
    Show an agent of your client as active or idle. Report again, with a higher --seq, within the
    ttlMs that start and report return; an unrenewed session lapses and the agent shows as offline.
pardner bridge run|status|approve-cleanup|revoke-cleanup --config /absolute/path/bridge.json [--token-file FILE]
pardner bridge inspect --endpoint ws://127.0.0.1:9001 --session THREAD_ID --worktree PATH
pardner bridge reconcile --config PATH --delivery ID --decision accepted|retry --evidence TEXT [--turn-id ID] [--token-file FILE]

Standalone commands are for agents and integrations; people use pardner up. Only the client hosts a
project for other machines or joins one: machines sync with their machine keys, never a shared token.
Standalone mutations require --actor (or PARDNER_ACTOR) and use that Actor's stored credential;
the shared standalone service token cannot author work or consume deliveries. Client commands use their authenticated Actor.
An agent Actor of your client runs coordination commands with --token-file FILE, where FILE is the
credential from client agent-grant (or a file holding only the token). The token never appears in
arguments; --server defaults to the credential's apiBase and the Actor is the credential's own.
There --assignee and --to also take an Actor's name as the client shows it; a name several Actors
share is refused with each of them. --actor and --agent take only an Actor ID or handle.
Supply --operation-id for retries of writes. Options that do not apply to a command are refused by name.
All coordination results and errors are one JSON value on stdout; diagnostics use stderr.
--data (or PARDNER_DATA_DIR) selects the local connection file. --server and --token
override it. A missing connection.json fails with NO_CONNECTION and names that directory;
pass --data or PARDNER_DATA_DIR for the directory \`pardner serve\` already uses.
Expected revisions come from show; reads never mark comments seen.
`

export function parseArguments(args) {
  const positional = [], flags = {}, passthrough = []
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]
    if (arg === '--') { passthrough.push(...args.slice(i + 1)); break }
    if (!arg.startsWith('--')) { positional.push(arg); continue }
    const key = arg.slice(2)
    requireValue(BOOLEAN_FLAGS.has(key) || OPTIONS.has(key), `Unknown option: ${arg}`)
    requireValue(!Object.hasOwn(flags, key), `Repeated option: ${arg}`)
    if (BOOLEAN_FLAGS.has(key)) flags[key] = true
    else {
      requireValue(i + 1 < args.length && !args[i + 1].startsWith('--'), `Supply a value for ${arg}`)
      flags[key] = args[++i]
    }
  }
  checkOptions(positional, flags, passthrough)
  return { positional, flags, passthrough }
}

function validateListReference(doc, kind, id) {
  const collection = `${kind}s`
  requireValue(id === undefined || Object.hasOwn(doc[collection], id),
    `Unknown ${kind} ID "${id}". Run pardner ${collection} to find a ${kind} ID for --${kind}.`, 'NOT_FOUND')
}

function json(value, label) {
  requireValue(value !== undefined, `Supply ${label}`)
  try { return JSON.parse(value) } catch { throw Object.assign(new Error(`${label} must be valid JSON`), { code: 'INVALID_ARGUMENT' }) }
}

function withBoardVersion(result, board = result) {
  return { ...result, boardVersion: encodeBoardVersion(board) }
}

function requireCredentialDestination(connection, f) {
  requireLocalConnection(connection)
  requireValue(connection.useStoredActorCredentials || f['output-file'], 'Write the new Actor credential with --output-file FILE', 'INVALID_ARGUMENT')
}

/** Saves a credential a standalone registration returns, beside the service data or in --output-file, never on stdout. */
async function keepActorCredential(connection, f, registered, handle) {
  if (!registered?.actorCredential) return registered
  const credential = { ...registered.actorCredential, ...(typeof handle === 'string' ? { handle: handle.toLowerCase() } : {}) }
  const credentialFile = f['output-file']
    ? await saveActorCredentialFile(resolve(f['output-file']), credential)
    : await saveActorCredential(connection.directory, credential)
  const { actorCredential: _secret, ...result } = registered
  return { ...result, credentialFile }
}

/** Contacts the service named by connection.json, or fails locally when that file was never chosen. */
async function serviceRequest(connection, run, operationId) {
  requireLocalConnection(connection)
  try { return await run() } catch (error) { throw explainServiceError(error, connection, operationId) }
}

// Failures to open a connection: the request was never sent. Any other transport failure (a timeout, or a connection
// closed before the reply) may follow a request the service received and applied.
const NOT_CONNECTED = new Set(['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'EHOSTUNREACH', 'ENETUNREACH', 'EADDRNOTAVAIL', 'UND_ERR_CONNECT_TIMEOUT'])
const neverConnected = error => [...failureCauses(error)].some(cause => NOT_CONNECTED.has(cause?.code))

const REPLY_MS = 10000
// The client gives up on a hub that sends nothing for 10 seconds, but a slow one may take several requests to answer.
// Outlast both, so the client's own answer about the hub arrives.
const HUB_REPLY_MS = 30000
// Who a saved message reaches is only advice: the client stops asking the hub after 3 seconds, and a busy one is not waited for.
const REACH_MS = 5000

const CLIENT_PROJECT_API = new RegExp(`^(.*${CLIENT_API})/projects/([^/]+)/api/?$`)

/** The client and project a client project API base (…/pardner/client/v1/projects/ID/api) names, or null. */
function clientProject(url) {
  const match = CLIENT_PROJECT_API.exec(url)
  return match && { clientUrl: match[1], projectId: decodeURIComponent(match[2]) }
}

/**
 * A stopped service and a rejected credential name the directory they used, or for a desktop client grant, the client.
 * A missing file never reaches this. A write names its operation ID; when the request may have been applied, its
 * outcome is unknown until it is retried.
 */
function explainServiceError(error, connection, operationId) {
  const client = clientProject(connection.url)
  const grant = connection.tokenFile ? `the grant in ${connection.tokenFile}` : 'this credential'
  if (error?.isTransport) {
    const blocked = blockedConnection(error, connection.url, operationId === undefined ? null : { operationId })
    if (blocked) throw blocked
    const located = connection.connectionFile ? `connection.json in ${connection.directory}` : `no connection.json in ${connection.directory}`
    if (operationId !== undefined && !neverConnected(error)) {
      const recovery = `Retry the same command with --operation-id ${operationId}`
      const target = client ? `the Pardner desktop client at ${connection.url}` : `the Pardner service at ${connection.url} (${located})`
      requireValue(false, `Sent the change to ${target}, but no reply arrived. It may already have been applied. ${recovery}; the service applies it at most once.`,
        'LOCAL_SERVICE_UNAVAILABLE', { operationId, outcome: 'unknown', recovery })
    }
    const details = operationId === undefined ? null : { operationId }
    if (error.cause?.name === 'TimeoutError') {
      requireValue(false, `${client ? 'The Pardner desktop client' : 'The Pardner service'} at ${connection.url} did not answer in time. It may be busy; retry shortly.`,
        'LOCAL_SERVICE_UNAVAILABLE', details)
    }
    if (client) {
      requireValue(false, `The Pardner desktop client is not running at ${connection.url}. Open it with \`pardner up\` on the computer that issued ${grant}, then retry.`,
        'LOCAL_SERVICE_UNAVAILABLE', details)
    }
    const recovery = connection.connectionFile
      ? `Start it with \`pardner serve --data ${connection.directory}\`; that reopens this workspace.`
      : `Run \`pardner serve\` in the directory that already contains connection.json. Starting a service in ${connection.directory} would create a separate workspace.`
    requireValue(false, `Could not reach the Pardner service at ${connection.url} (${located}). ${recovery}`, 'LOCAL_SERVICE_UNAVAILABLE', details)
  }
  // `cause` means no answer arrived, for whatever reason at either end. A hub that answered badly keeps its own message.
  if (client && error?.code === 'HUB_UNAVAILABLE' && error.details?.cause) {
    requireValue(false, 'This computer cannot reach the one that hosts this project. Work saved here is safe and syncs once it can. Retry then.',
      'HUB_UNAVAILABLE', error.details)
  }
  if (error?.code === 'AUTH_REQUIRED') {
    if (client) {
      requireValue(false, `${error.message} The Pardner desktop client at ${connection.url} refused ${grant}. Ask the person who runs that client for a new grant: \`pardner client agent-grant --project ${client.projectId} --output-file ${connection.tokenFile ?? 'FILE'}\`.`,
        'AUTH_REQUIRED', error.details ?? null)
    }
    const source = connection.explicitToken ? 'the supplied token'
      : connection.connectionFile ? `the credential in connection.json in ${connection.directory}`
        : `a request with no credential (no connection.json in ${connection.directory})`
    requireValue(false, `${error.message} The service at ${connection.url} rejected ${source}. Pass --data <dir> or set PARDNER_DATA_DIR to the directory used by the running \`pardner serve\`; do not start a new service.`,
      'AUTH_REQUIRED', error.details ?? null)
  }
  throw error
}

/** A client project API base names its Actor through the client session. */
async function sessionActor(connection) {
  const client = clientProject(connection.url)
  if (!client) return undefined
  const { projects } = await serviceRequest(connection, () => requestJson(client.clientUrl, '/session', { token: connection.token, closeConnection: true, signal: AbortSignal.timeout(10000) }))
  return projects.find(project => project.id === client.projectId)?.actorId
}

/** Presence routes sit beside a client project's API base, not under it; the client binds the session to the credential's Actor. */
async function presenceCommand(connection, action, sessionId, f) {
  const match = CLIENT_PROJECT_API.exec(connection.url)
  requireValue(match, 'Presence needs a client agent credential: pass --token-file FILE from pardner client agent-grant')
  const post = (path, body) => serviceRequest(connection, () => requestJson(`${match[1]}/projects/${match[2]}/sessions`, path, { token: connection.token,
    closeConnection: true, signal: AbortSignal.timeout(HUB_REPLY_MS), method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }))
  if (action === 'start') return post('', { ...(f.model ? { model: f.model } : {}), ...(f['managed-by'] ? { managedBy: f['managed-by'] } : {}) })
  requireValue(['report', 'end'].includes(action) && sessionId, 'Use presence start, presence report SESSION or presence end SESSION')
  const session = `/${encodeURIComponent(sessionId)}`
  if (action === 'end') return post(`${session}/end`, {})
  requireValue(['active', 'idle'].includes(f.state), 'Supply --state active or --state idle')
  return post(`${session}/report`, { seq: Number(f.seq), active: f.state === 'active',
    focusTaskIds: f.task ? f.task.split(',').map(id => id.trim()).filter(Boolean) : [], ...(f.model ? { model: f.model } : {}) })
}

export async function runCommand(args, env = process.env, clientSystem) {
  const { positional: p, flags: f, passthrough } = parseArguments(args)
  const [command, target, detail, extra] = p
  if (command === 'help' || f.help) return { help: HELP }
  if (command === 'mentions' && target === 'session') return { sessionRef: 'session-' + randomUUID().replaceAll('-', '') }
  if (command === 'client' && target === 'autostart') {
    requireValue(p.length === 3 && ['on', 'off', 'status'].includes(detail), 'Use client autostart on, off or status')
  } else if (command === 'client' && target === 'hub') {
    requireValue(p.length === 2 && !passthrough.length, 'Use client hub with --publish, --renew or --retire')
  } else if (command === 'client' && target === 'repoint') {
    requireValue(p.length === 2 && !passthrough.length && f.project && f.hub && f.url, 'Supply --project, --hub and --url')
  }
  if (!command || command === 'up' || command === 'client') {
    const { runClientCommand } = await import('./client-cli.js')
    return runClientCommand(command === 'client' ? target : 'up', f, detail, clientSystem)
  }
  if (command === 'bridge') {
    const { runBridgeCommand } = await import('./agent-bridge.js')
    return runBridgeCommand(target, f)
  }
  let connection = await localConnection(f, env)
  if (command === 'serve') {
    const { startLocalService } = await import('./local-service.js')
    return startLocalService({ directory: connection.directory, flags: f, env })
  }
  if (command === 'presence') return presenceCommand(connection, target, detail, f)
  const operationRequest = command === 'operation' ? json(f.request, '--request') : null
  if (command === 'operation' && f['output-file'] !== undefined) {
    requireValue(operationRequest?.type === 'actor.register', '--output-file is only for actor.register')
  }
  const explicitActor = f.actor ?? f.agent
  let selected = explicitActor ?? env.PARDNER_ACTOR ?? connection.actorId ?? operationRequest?.actorId
    ?? (f['token-file'] ? await sessionActor(connection) : undefined)
  if (connection.useStoredActorCredentials) selected = await resolveStoredActorId(connection.directory, selected)
  // Registration issues a credential, so it goes through the local service credential rather than the author's own.
  const registering = (command === 'actors' && target === 'register') || operationRequest?.type === 'actor.register'
  if (!registering) connection = await bindActorCredential(connection, selected)
  if (command === 'wait') {
    requireValue(!target && !passthrough.length, 'Use wait [--actor Actor] [--task ID | --goal ID | --vein ID] [--after VERSION] [--timeout SECONDS]')
    const timeoutMs = f.timeout === undefined ? undefined : validateWaitTimeout(Math.ceil(Number(f.timeout) * 1000))
    const input = { actorId: selected, taskId: f.task, goalId: f.goal, veinId: f.vein, after: f.after, timeoutMs }
    return serviceRequest(connection, () => requestWorkspaceWait(connection.url, input, { token: connection.token }))
  }
  const api = (path, body) => serviceRequest(connection, () => requestJson(connection.url, path, { token: connection.token, closeConnection: true,
    signal: AbortSignal.timeout(path.startsWith(AUTOMERGE_PATHS.deliveries) ? HUB_REPLY_MS : REPLY_MS), ...(body === undefined ? {} : {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    }) }), body?.operationId)
  const context = taskId => {
    requireValue(taskId, 'Supply a task ID')
    return api(`/automerge/task/${encodeURIComponent(taskId)}/context${selected ? `?actor=${encodeURIComponent(selected)}` : ''}`)
  }
  // The part of the board one command prints, not the whole board with its history (lib/board-part.js).
  const boardPart = (part, filters) => readBoardPart(api, part, filters)
  // An Actor's tasks or open to-dos a page at a time, read by the service without the full board (lib/work-read.js).
  const work = (kind, filters) => {
    requireValue(!f.all || (f.limit === undefined && f.cursor === undefined), 'Use --all on its own, or --limit and --cursor for one page')
    const query = Object.entries({ kind, ...filters, limit: f.all ? 'all' : f.limit, cursor: f.cursor }).filter(([, value]) => value !== undefined)
    return api(`${AUTOMERGE_PATHS.work}?${new URLSearchParams(query)}`)
  }
  const author = () => { requireValue(selected, 'Supply --actor or PARDNER_ACTOR', 'ACTOR_REQUIRED'); return selected }
  const operationId = f['operation-id'] ?? randomUUID()
  /** `receipt`, with a warning when the message it saved names nobody or may not arrive soon. Checked after the save, so a failed check never fails it. */
  const withReach = async (type, payload, receipt) => {
    const text = messageToCheck(type, payload, receipt.result)
    if (text === null) return receipt
    let warnings
    try {
      const client = clientProject(connection.url)
      const read = (url, path) => requestJson(url, path, { token: connection.token, closeConnection: true, signal: AbortSignal.timeout(REACH_MS) })
      const { actors, observedAt } = client
        ? await read(client.clientUrl, `/projects/${encodeURIComponent(client.projectId)}/reach${receipt.result.mentionIds?.length === 0 ? '?names=only' : ''}`)
        : { actors: Object.values((await readBoardPart(path => read(connection.url, path), 'actors')).actors) }
      warnings = reachWarnings(text, receipt.result, actors, observedAt)
    } catch (error) {
      warnings = [{ code: 'MENTIONS_UNCHECKED', details: { cause: error.message },
        // A client started from an older version has no such route.
        message: `Saved, but Pardner could not check who this reaches.${error.code === 'NOT_FOUND' ? ' Restart Pardner on this computer to finish updating it.' : ''}` }]
    }
    return warnings.length ? { ...receipt, warnings } : receipt
  }
  const execute = async (type, payload) => withReach(type, payload, await api(AUTOMERGE_PATHS.operations, { type, actorId: author(), operationId, payload }))
  const fields = (names = TASK_FIELDS) => Object.fromEntries(names.filter(field => f[field] !== undefined).map(field => {
    let value = f[field]
    if (field === 'tags') value = json(value, '--tags')
    if (field === 'order') value = Number(value)
    if (['assignee', 'outcome'].includes(field) && value === 'none') value = null
    return [field, value]
  }))
  const reason = f.reason === undefined ? {} : { reason: f.reason }
  const revisions = () => json(f.revisions, '--revisions')

  if (command === 'status') return withBoardVersion(await api(AUTOMERGE_PATHS.status))
  if (command === 'operation') {
    if (registering) requireCredentialDestination(connection, f)
    const receipt = await withReach(operationRequest.type, operationRequest.payload, await api(AUTOMERGE_PATHS.operations, operationRequest))
    return keepActorCredential(connection, f, receipt, operationRequest.payload?.handle)
  }
  if (command === 'show') return withBoardVersion(await context(target))
  if (command === 'comments') {
    const task = await context(target)
    return withBoardVersion({ taskId: target, comments: task.comments }, task)
  }
  if (command === 'tasks') {
    const matches = listFilters('task', f)
    if (f.assignee !== undefined) {
      const tasks = await work('tasks', { assignee: f.assignee, state: f.state, outcome: f.outcome, vein: f.vein })
      return { ...tasks, status: await api(AUTOMERGE_PATHS.status) }
    }
    requireValue(!f.all && f.limit === undefined && f.cursor === undefined, 'Supply --assignee to read tasks a page at a time')
    const doc = await boardPart('tasks')
    validateListReference(doc, 'vein', f.vein)
    return withBoardVersion({ tasks: Object.values(doc.tasks).filter(task => matches(task) && (!f.vein || task.veinIds.includes(f.vein))),
      status: await api(AUTOMERGE_PATHS.status) }, doc)
  }
  if (command === 'open-work') {
    requireValue(!target && !passthrough.length, 'Use open-work [--goal <goal ID>] [--vein <vein ID>] [--limit N] [--cursor CURSOR] [--all]')
    return work('open', { goal: f.goal, vein: f.vein })
  }
  if (command === 'todos') return work('todos', { assignee: f.assignee ?? selected })
  if (command === 'todo') {
    requireValue(detail && ['add', 'complete'].includes(target), 'Use todo add TASK or todo complete COMMENT')
    if (target === 'add') return execute('todo.add', { taskId: detail, to: f.to, text: f.message })
    return execute('todo.complete', { commentId: detail })
  }
  if (command === 'goals') {
    const matches = listFilters('goal', f)
    const doc = await boardPart('goals')
    return withBoardVersion({ goals: Object.values(doc.goals).filter(matches) }, doc)
  }
  if (command === 'veins') {
    const matches = listFilters('vein', f)
    const doc = await boardPart('veins')
    validateListReference(doc, 'goal', f.goal)
    return withBoardVersion({ veins: Object.values(doc.veins).filter(vein => (!f.goal || vein.goalIds.includes(f.goal)) && matches(vein)) }, doc)
  }
  if (command === 'goal' || command === 'vein') {
    const key = `${command}Id`
    const flags = RECORDS[command].fields.filter(field => field !== 'goalId')
    if (target === 'show') {
      requireValue(detail, `Supply a ${command} ID`)
      return withBoardVersion(await api(`/automerge/${command}/${encodeURIComponent(detail)}/context`))
    }
    if (target === 'create' && command === 'goal') return execute('goal.create', fields(flags))
    if (target === 'create') {
      requireValue(f.goal, 'Every vein pursues a goal: supply --goal with a goal ID or a new goal title', 'GOAL_REQUIRED')
      // Generated goal IDs are `goal-` and 24 hex digits, so `goal-` and any hex digits is a goal ID, possibly mistyped,
      // never a title. The server refuses a well-formed ID that names no goal. A copied ID may carry surrounding spaces.
      const goalId = f.goal.trim()
      if (/^goal-[0-9a-f]+$/i.test(goalId)) {
        requireValue(isRecordId('goal', goalId), `No goal has ID "${goalId}". Run pardner goals to find a goal ID for --goal, `
          + 'or pardner goal create --title to create a goal with this title.', 'NOT_FOUND')
        return execute('vein.create', { ...fields(flags), goalId })
      }
      // A title always creates a goal. A goal is joined only by its ID, so an open goal of the same title is only named.
      // The goals are read after the write, so a slow or failed read costs the warning and never the vein.
      const created = await execute('vein.create', { ...fields(flags), goal: { title: f.goal } })
      const warn = (code, message, details) => ({ ...created, warnings: [{ code, message, details }] })
      let goals
      try {
        goals = Object.values((await boardPart('goals')).goals)
      } catch (error) {
        return warn('GOAL_TITLE_UNCHECKED', `Created goal ${created.result.goalId}, but could not check for an open goal with the same title: ${error.message}`, {})
      }
      const title = f.goal.trim().toLowerCase()
      const goalIds = goals.filter(goal => goal.state === 'open' && goal.id !== created.result.goalId
        && goal.title.trim().toLowerCase() === title).map(goal => goal.id)
      if (!goalIds.length) return created
      // The vein is already saved, so running vein create again with an ID would add a second vein; the vein is moved instead.
      const { veinId } = created.result
      return warn('GOAL_TITLE_EXISTS', `Created goal ${created.result.goalId}, but an open goal with the same title already exists: ${goalIds.join(', ')}. `
        + `To move vein ${veinId} onto an existing goal, run pardner vein show ${veinId}, then pardner vein update ${veinId} --goal GOAL_ID `
        + `--revisions '{"goalId":REVISIONS}' with REVISIONS from its revisions.goalId.`, { goalIds })
    }
    if (target === 'update') {
      const updates = { ...fields(flags), ...(command === 'vein' && f.goal !== undefined ? { goalId: f.goal } : {}) }
      return execute(`${command}.update`, { [key]: detail, updates, ...reason, expectedRevisions: revisions() })
    }
    if (target === 'resolve') return execute(`${command}.resolve`, { [key]: detail, field: f.field, ...reason, value: f.field === 'outcome' && f.value === 'none' ? null : f.value, expectedRevisions: revisions() })
    if (command === 'vein' && target === 'add') return execute('task.link-vein', { veinId: detail, taskId: extra })
    if (command === 'vein' && target === 'remove') return execute('task.unlink-vein', { veinId: detail, taskId: extra, expectedRevisions: revisions() })
    requireValue(false, command === 'goal' ? 'Use goal create, show, update, or resolve' : 'Use vein create, show, update, resolve, add, or remove')
  }
  if (command === 'actors' || command === 'agents') {
    if (!target || target === 'list') {
      const doc = await boardPart('actors')
      return withBoardVersion({ actors: Object.values(doc.actors) }, doc)
    }
    requireValue(target === 'register', 'Use actors list or actors register')
    requireCredentialDestination(connection, f)
    const registered = await execute('actor.register', { id: detail, handle: f.handle, kind: f.kind, ...(f['display-name'] ? { displayName: f['display-name'] } : {}) })
    return keepActorCredential(connection, f, registered, f.handle)
  }
  if (command === 'task' && target === 'create') {
    return execute('task.create', { ...fields(), ...(f.vein ? { veinIds: f.vein.split(',').map(value => value.trim()).filter(Boolean) } : {}) })
  }
  if (command === 'update') return execute('task.update', { taskId: target, updates: fields(), ...reason, expectedRevisions: revisions() })
  if (command === 'handoff') return execute('task.handoff', { taskId: target, to: f.to, message: f.message, expectedRevisions: revisions() })
  if (command === 'resolve') {
    let value = f.value
    if (['tags', 'order'].includes(f.field)) value = json(value, '--value')
    else if (value === 'null' || (['outcome', 'assignee'].includes(f.field) && value === 'none')) value = null
    return execute('task.resolve', { taskId: target, field: f.field, ...reason, value, expectedRevisions: revisions() })
  }
  if (command === 'comment') return execute('comment.add', { taskId: target, text: detail })
  if (['comment-edit', 'comment-resolve', 'comment-delete'].includes(command)) {
    return execute(command.replace('-', '.'), { commentId: target, ...(command === 'comment-delete' ? {} : { text: detail }), expectedRevisions: revisions() })
  }
  if (command === 'read') return execute('read.mark', { taskId: target, comments: json(f.receipts, '--receipts') })
  if (command === 'branch') return execute('task.branch', { taskId: target, name: detail })
  if (command === 'merge') return execute('task.merge', { branchId: target, expectedRevisions: revisions() })
  if (command === 'branches') {
    const doc = await boardPart('tasks')
    return withBoardVersion({ branches: Object.values(doc.tasks).filter(task => task.branch_of === target) }, doc)
  }
  if (command === 'issue') {
    requireValue(['link', 'unlink'].includes(target), 'Use issue link or issue unlink')
    const match = /^([^#\s]+)#(\d+)$/.exec(extra ?? '')
    requireValue(match, 'Name the issue as owner/repo#number')
    const issue = { taskId: detail, repository: match[1], number: Number(match[2]) }
    return execute(`task.${target}-issue`, target === 'link' ? issue : { ...issue, expectedRevisions: revisions() })
  }
  if (command === 'link-commit') return execute('task.link-commit', { taskId: target, commit: json(f.commit, '--commit') })
  if (command === 'diff') {
    requireValue(target, 'Supply a task ID')
    const doc = await boardPart('activity', { subject: target })
    const task = await context(target)
    return withBoardVersion({ taskId: target, changes: diffItems(doc, target), conflicts: task.conflicts, note: SIGNER_NOTE }, doc)
  }
  if (command === 'activity' || command === 'timeline') {
    const limit = f.limit === undefined ? 20 : Number(f.limit)
    const limited = Number.isInteger(limit) && limit > 0
    // The service filters by Actor ID, so --actor is looked up first, among the Actors as this board shows them.
    const named = explicitActor || !limited ? await boardPart('actors') : null
    const performer = explicitActor ? resolveActor(named, explicitActor).id : undefined
    requireValue(limited, 'Supply a positive --limit')
    // A service from an older version answered with the whole board, Activity included.
    let doc = named && !named.part ? named : await boardPart('activity', { subject: f.task, performer, limit })
    let actorId = explicitActor ? resolveActor(doc, explicitActor).id : null
    // --actor came to name another Actor between the two reads, so these entries are the wrong Actor's: read them all.
    if (explicitActor && actorId !== performer) {
      doc = await boardPart('activity', { subject: f.task })
      actorId = resolveActor(doc, explicitActor).id
    }
    // Every entry derived from the change that wrote it (lib/activity.js), newest first by its signed time, filtered
    // by its signed task and Actor, each with its signer line.
    return withBoardVersion({ activity: activityItems(doc, entry => (!f.task || touches(entry, f.task)) && (!actorId || entry.actorId === actorId)).slice(0, limit), note: SIGNER_NOTE }, doc)
  }
  if (command === 'mentions') {
    if (['pick-up', 'note', 'step-back'].includes(target)) {
      return execute('mention.pickup', { action: target === 'pick-up' ? 'start' : target, mentionId: detail, sessionRef: f['session-ref'],
        ...(f.pickup !== undefined ? { pickupId: f.pickup } : {}), ...(f.message !== undefined ? { note: f.message } : {}) })
    }
    if (target === 'pickups') {
      const doc = await boardPart('activity', { subject: f.task, type: 'mention.pickup' })
      const pickups = activityItems(doc, entry => entry.shows?.type === 'mention.pickup' &&
        (!detail || entry.shows.payload.mentionId === detail) && (!f.task || touches(entry, f.task)))
      return withBoardVersion({ pickups, note: SIGNER_NOTE }, doc)
    }
    if (target === 'pending' || !target) {
      // Pending delivery may be read from the hub. Read the local version first, so it cannot skip a notification.
      const status = await api(AUTOMERGE_PATHS.status)
      const pending = await api(`${AUTOMERGE_PATHS.deliveries}${selected ? `?actor=${encodeURIComponent(selected)}` : ''}`)
      return withBoardVersion({ ...pending, mentions: await annotateRequests(pending.mentions, context) }, status)
    }
    if (target === 'claim-next') return api(AUTOMERGE_PATHS.deliveriesClaim, { actorId: author(), requestId: f['request-id'] ?? operationId,
      ...(f['ttl-ms'] ? { ttlMs: Number(f['ttl-ms']) } : {}) })
    if (target === 'ack' || target === 'deliver') return api(AUTOMERGE_PATHS.deliveriesAck, { actorId: author(), mentionId: detail, claimToken: f['claim-token'] })
    if (target === 'release') return api(AUTOMERGE_PATHS.deliveriesRelease, { actorId: author(), mentionId: detail, claimToken: f['claim-token'] })
    requireValue(false, 'Use mentions session, pick-up, note, step-back, pickups, pending, claim-next, ack, or release')
  }
  if (command === 'trace' || command === 'commit') {
    const { runTraceCommand } = await import('./cli-trace.js')
    const evidence = async taskId => {
      const doc = await boardPart('activity', { subject: taskId, type: 'task.link-commit' })
      return withBoardVersion({ items: activityItems(doc, entry => entry.kind === 'operation' && entry.shows?.type === 'task.link-commit' && touches(entry, taskId)) }, doc)
    }
    return runTraceCommand({ command, target, detail, flags: f, passthrough, actor: selected, context, execute, evidence, note: SIGNER_NOTE })
  }
  requireValue(false, `Unknown command: ${command}`)
}
