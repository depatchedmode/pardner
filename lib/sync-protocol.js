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

/** The desktop client's local API, and the headers by which the CLI knows a running client and its versions. */
export const CLIENT_API = '/pardner/client/v1'
export const CLIENT_REGISTRY_HEADER = 'X-Pardner-Registry-Version'
export const CLIENT_SCHEMA_HEADER = 'X-Pardner-Schema-Version'

export function defaultHttpUrl(env = process.env) {
  return `http://127.0.0.1:${env.PARDNER_HTTP_PORT ?? DEFAULT_HTTP_PORT}`
}
