/** Hub ↔ replica HTTP/WS contract shared by the sync server, runtime, and peers. */

export const DEFAULT_HTTP_PORT = 8004
export const DEFAULT_WS_PORT = 8005

/** WebSocket path for Automerge Repo native (CBOR) sync — distinct from JSON UI subscriptions. */
export const NATIVE_AUTOMERGE_WS_PATH = '/automerge'

export const TICKET_PURPOSE = Object.freeze({ ui: 'ui', replica: 'replica' })

export const AUTOMERGE_PATHS = Object.freeze({
  url: '/automerge/url',
  wsTicket: '/automerge/ws-ticket',
  syncAck: '/automerge/sync-ack',
  doc: '/automerge/doc',
  activity: '/automerge/activity',
  work: '/automerge/work',
  status: '/automerge/status',
  wait: '/automerge/wait',
  operations: '/automerge/operations',
  deliveries: '/automerge/deliveries',
  deliveriesClaim: '/automerge/deliveries/claim',
  deliveriesAck: '/automerge/deliveries/ack',
  deliveriesRelease: '/automerge/deliveries/release',
})

/** What GET /automerge/doc takes to send only matching Activity entries: `activity=entries`, and its filters. */
export const ACTIVITY_PARAMS = Object.freeze(['activity', 'task', 'performer', 'type', 'mention', 'limit'])

/** Whether an operation entry names `taskId`, read from its one reading (lib/activity.js showsOf). */
const touches = (entry, taskId) => entry.kind === 'operation' && (entry.shows?.taskId === taskId || (Array.isArray(entry.shows?.recordIds) && entry.shows.recordIds.includes(taskId)))

/**
 * Whether an Activity entry passes every filter named: the task it names, the Actor its event names, its operation type
 * and the mention it picks up. The service applies it before it sends entries, and the CLI again to what arrives, since
 * an older service sends every entry. One that cannot be checked passes, and is printed as an entry that says so.
 */
export function activityFilter({ task, performer, type, mention }) {
  return entry => {
    try {
      return (!type || entry.shows?.type === type) && (!mention || entry.shows.payload.mentionId === mention)
        && (!task || touches(entry, task)) && (!performer || entry.actorId === performer)
    } catch { return true }
  }
}

export function defaultHttpUrl(env = process.env) {
  return `http://127.0.0.1:${env.PARDNER_HTTP_PORT ?? DEFAULT_HTTP_PORT}`
}
