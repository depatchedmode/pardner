import { AUTOMERGE_PATHS } from './sync-protocol.js'

export class SyncRequestError extends Error {
  constructor(message, options = {}) {
    super(message)
    this.name = 'SyncRequestError'
    this.status = options.status ?? null
    this.statusText = options.statusText ?? null
    this.isTransport = Boolean(options.isTransport)
    this.cause = options.cause
    this.code = options.code ?? (this.isTransport ? 'LOCAL_SERVICE_UNAVAILABLE' : 'HTTP_ERROR')
    this.details = options.details ?? null
  }
}

/** Every failure behind `error`: its causes, and each address a connection tried. */
export function* failureCauses(error) {
  for (let cause = error?.cause; cause; cause = cause.cause) { yield cause; yield* cause.errors ?? [] }
}

/**
 * The error to report when this process may not connect to `url`, as in an agent's sandbox, or null for any other
 * failure. connect() itself was refused, so nothing was sent and the service's own state is unknown.
 */
export function blockedConnection(error, url, details = null) {
  const blocked = [...failureCauses(error)].find(cause => ['EPERM', 'EACCES'].includes(cause?.code) && cause.syscall === 'connect')
  return blocked ? Object.assign(new Error(`This process is not allowed to connect to ${url} (${blocked.code}): a sandbox or firewall blocked it. Nothing was sent, and Pardner may be running normally. Allow connections to that address, then run the command again.`),
    { code: 'LOCAL_SERVICE_BLOCKED', details: { ...details, cause: blocked.code } }) : null
}

export function withBearerAuthHeaders(token, headers = {}) {
  if (!token) return { ...headers }
  return {
    ...headers,
    Authorization: `Bearer ${token}`
  }
}

export async function readSyncError(res) {
  const fallback = `API error: HTTP ${res.status}${res.statusText ? ` ${res.statusText}` : ''}`
  const contentType = res.headers.get('content-type') || ''

  if (contentType.includes('application/json')) {
    const payload = await res.json().catch(() => null)
    if (payload?.error) return payload.error
  }

  const text = await res.text().catch(() => '')
  return text.trim() || fallback
}

export async function requestJson(baseUrl, path, options = {}) {
  const {
    method = 'GET',
    headers = {},
    body,
    parseJson = true,
    token = null,
    fetchImpl = fetch,
    closeConnection = false,
    signal = undefined,
  } = options

  const requestHeaders = withBearerAuthHeaders(token, headers)
  if (closeConnection) {
    requestHeaders.Connection = 'close'
  }

  let res
  try {
    res = await fetchImpl(`${baseUrl}${path}`, {
      method,
      headers: requestHeaders,
      body,
      signal,
    })
  } catch (error) {
    if (error?.name === 'AbortError') throw error
    throw new SyncRequestError(`Could not reach sync server: ${error.message}`, {
      isTransport: true,
      cause: error
    })
  }

  if (!res.ok) {
    const payload = res.headers.get('content-type')?.includes('application/json') ? await res.clone().json().catch(() => null) : null
    throw new SyncRequestError(await readSyncError(res), {
      status: res.status,
      statusText: res.statusText,
      code: payload?.code,
      details: payload?.details,
    })
  }

  if (!parseJson) return res
  return res.json()
}

/**
 * The named collections of the board (GET /automerge/doc?collections=) through `api(path)`, without its history, which
 * is most of a full read. A client started from an older version refuses the parameter; it still gives the whole board.
 */
export const readCollections = (api, ...names) => readBoardPart(api, `collections=${names.join(',')}`)

/**
 * The Activity entries that pass `filters` (lib/sync-protocol.js activityFilter), newest first and at most `limit`,
 * with what they are printed with: the signing machines, the Actors, and the titles of the tasks they name. A service
 * from an older version sends the whole board, so the caller filters and cuts what arrives.
 */
export const readActivity = (api, filters) => readBoardPart(api, new URLSearchParams([['activity', 'entries'], ...Object.entries(filters).filter(([, value]) => value)]))

async function readBoardPart(api, query) {
  try { return (await api(`${AUTOMERGE_PATHS.doc}?${query}`)).doc } catch (error) {
    if (error.code !== 'FORBIDDEN') throw error
    return (await api(AUTOMERGE_PATHS.doc)).doc
  }
}
