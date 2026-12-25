import { GOAL_FIELDS, TASK_FIELDS } from '../shared/domain-vocab.js'
import { requireValue } from './workspace-rules.js'

export const BOOLEAN_FLAGS = new Set(['json', 'help', 'on', 'off', 'all', 'publish', 'renew', 'retire'])
const connection = ['data', 'server', 'token', 'token-file']
const read = [...connection, 'actor', 'agent']
const write = [...read, 'operation-id']
const edit = [...write, 'revisions']
const verdict = [...edit, 'reason']
const resolve = [...verdict, 'field', 'value']
const page = [...read, 'assignee', 'limit', 'cursor', 'all']
const activity = [...read, 'task', 'limit']
const pickup = [...write, 'session-ref', 'message']
const agent = ['harness', 'name', 'model', 'managed-by']
export const CLIENT_SERVE_FLAGS = ['http-port', 'public-url', 'worktree', 'device-name', ...agent]
const client = ['data']
const project = [...client, 'project']
const change = [...project, 'operation-id']
const bridge = ['config', 'token-file']

// The first word selects a command or a group. A group's second word selects the action.
// Only commit passes options after -- through to another program.
const commands = {
  up: [...client, ...CLIENT_SERVE_FLAGS, 'output-file'],
  client: {
    serve: [...client, ...CLIENT_SERVE_FLAGS], up: [...client, ...CLIENT_SERVE_FLAGS, 'output-file'],
    status: client, autostart: client, stop: client, list: client, identity: [...client, 'name', 'email', 'operation-id'],
    create: [...client, 'name', 'operation-id'], join: [...client, 'invitation-file', 'operation-id', 'wait', ...agent],
    show: project, people: project, hubs: project, review: project, resume: project, requests: project,
    hub: [...change, 'publish', 'renew', 'retire', 'successor', 'url', 'tailnet'], repoint: [...change, 'hub', 'url'],
    revoke: [...change, 'kind', 'id'], role: [...change, 'person', 'role'], leave: change,
    share: [...project, 'on', 'off'], profile: [...change, 'name', 'email'], export: [...project, 'output-file'],
    invite: [...change, 'purpose', 'output-file', 'role', 'person'], invites: [...project, 'limit', 'offset'],
    'revoke-invite': [...project, 'invite'], approve: [...project, 'request', 'code'], reject: [...project, 'request'],
    'agent-grant': [...project, 'output-file', 'harness', 'name'], operation: [...project, 'request', 'harness'],
  },
  serve: ['data', 'http-port', 'ws-port', 'token', 'role'], // --role gives the retired service diagnostic.
  status: read, operation: [...read, 'request', 'output-file'],
  actors: { list: read, register: [...write, 'handle', 'kind', 'display-name', 'output-file'] },
  tasks: [...page, 'state', 'outcome', 'vein'], 'open-work': [...read, 'goal', 'vein', 'limit', 'cursor', 'all'], show: read,
  task: { create: [...write, ...TASK_FIELDS, 'vein'] }, update: [...verdict, ...TASK_FIELDS], resolve,
  todo: { add: [...write, 'to', 'message'], complete: write }, todos: page, handoff: [...edit, 'to', 'message'],
  comment: write, comments: read, 'comment-edit': edit, 'comment-resolve': edit, 'comment-delete': edit,
  read: [...write, 'receipts'], wait: [...read, 'task', 'goal', 'vein', 'after', 'timeout'],
  mentions: {
    session: connection, pending: read, 'pick-up': pickup, note: [...pickup, 'pickup'], 'step-back': [...pickup, 'pickup'],
    pickups: [...read, 'task'], 'claim-next': [...write, 'request-id', 'ttl-ms'],
    ack: [...read, 'claim-token'], deliver: [...read, 'claim-token'], release: [...read, 'claim-token'],
  },
  goals: [...read, 'state', 'outcome'], veins: [...read, 'state', 'outcome', 'goal'],
  goal: { show: read, create: [...write, ...GOAL_FIELDS], update: [...verdict, ...GOAL_FIELDS], resolve },
  vein: { show: read, create: [...write, ...GOAL_FIELDS, 'goal'], update: [...verdict, ...GOAL_FIELDS, 'goal'], resolve, add: write, remove: edit },
  branch: write, branches: read, merge: edit, activity, timeline: activity, diff: read,
  'link-commit': [...write, 'commit'], issue: { link: write, unlink: edit },
  commit: [...write, 'task', 'model', 'session'], trace: { list: [...read, 'limit'], show: read, task: read },
  presence: { start: [...connection, 'model', 'managed-by'], report: [...connection, 'seq', 'state', 'task', 'model'], end: connection },
  bridge: {
    run: bridge, status: bridge, 'approve-cleanup': bridge, 'revoke-cleanup': bridge,
    inspect: ['endpoint', 'session', 'worktree'], reconcile: [...bridge, 'delivery', 'decision', 'evidence', 'turn-id'],
  },
}

export const OPTIONS = new Set(Object.values(commands).flatMap(group => Array.isArray(group) ? group : Object.values(group).flat()))

export function checkOptions([command = 'up', action], flags, passthrough) {
  if (command === 'help' || flags.help) return
  if (command === 'agents') command = 'actors'
  if (command === 'actors') action ??= 'list'
  if (command === 'mentions') action ??= 'pending'
  const group = Object.hasOwn(commands, command) && commands[command]
  const simple = Array.isArray(group)
  const allowed = simple ? group : group && Object.hasOwn(group, action) && group[action]
  if (!allowed) return // Dispatch reports an unknown command or action.
  const name = simple ? command : `${command} ${action}`
  for (const key of Object.keys(flags)) {
    requireValue(key === 'json' || allowed.includes(key), `Unsupported option for ${name}: --${key}`)
  }
  requireValue(command === 'commit' || !passthrough.length, `Unexpected argument for ${name} after --: ${passthrough[0]}`)
  requireValue(flags.actor === undefined || flags.agent === undefined, 'Choose --actor or --agent')
  requireValue(flags['request-id'] === undefined || flags['operation-id'] === undefined, 'Choose --request-id or --operation-id')
  if (flags.reason !== undefined) {
    const outcome = flags.field === 'outcome' ? flags.value : flags.outcome
    requireValue(flags.reason.trim() && outcome && outcome !== 'none' && outcome !== 'null',
      'Supply nonempty --reason only with --outcome or --field outcome --value when giving a verdict')
  }
  if (command === 'commit') requireValue(!flags['operation-id'] || flags.task, '--operation-id requires --task')
}
