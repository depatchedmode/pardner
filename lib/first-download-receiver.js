import { stat } from 'node:fs/promises'
import { once } from 'node:events'
import { join } from 'node:path'
import { WebSocket } from 'ws'
import { isValidAutomergeUrl, parseAutomergeUrl } from '@automerge/automerge-repo'
import { HANDSHAKE_TIMEOUT_MS, HandshakeError, initiateHandshake, revokedError } from './machine-handshake.js'
import { isMember } from './membership.js'
import { DownloadError, receiptBody, signReceipt } from './first-download.js'

/** The signed receipt for a published install, rebuilt from its marker: the same bytes after any restart. */
const receiptFor = (runtime, marker) => signReceipt(runtime.machineKey,
  receiptBody({ projectId: runtime.manifest.workspaceId, recipient: runtime.machineKey.machineId, marker }))
import { DownloadClient } from './first-download-session.js'
import { FirstDownloadStaging } from './first-download-staging.js'
import { OperationError } from './workspace-schema.js'

/** After a failed session, report the download as pending if progress has stalled for this long. */
export const FIRST_DOWNLOAD_IDLE_MS = 20000
const RETRY_CAP_MS = 4000
const RECEIPT_RETRY_CAP_MS = 30000
/** Failures that more sessions cannot change: they end the attempt and are reported. */
const TERMINAL = new Set(['REVOKED', 'HANDSHAKE_VERSION', 'WRONG_PROJECT', 'ROUTE_REJECTED', 'WRONG_ROLE', 'RESPONDER_NOT_MEMBER',
  'WORKSPACE_MISMATCH', 'MANIFEST_INVALID', 'MANIFEST_FORMAT', 'MANIFEST_TOO_LARGE', 'STAGING_LIMIT', 'FIRST_DOWNLOAD_RECOVERY',
  'PIN_TOO_LARGE', 'PIN_UNSUPPORTED', 'PROOF_TOO_LARGE', 'DOWNLOAD_FAILED', 'LOCAL_SERVICE_UNAVAILABLE'])

async function exists(path) {
  try { await stat(path); return true } catch (error) { if (error.code === 'ENOENT') return false; throw error }
}

const sleep = (ms, signal) => new Promise(resolve => {
  const timer = setTimeout(done, ms)
  function done() { clearTimeout(timer); signal.removeEventListener('abort', done); resolve() }
  signal.addEventListener('abort', done, { once: true })
})

/**
 * Opens one admitted download session (wire revision 3): a fresh WebSocket, a fresh handshake and the hub's sealed
 * welcome. The welcome's records are bounded, saved and evaluated before anything else is accepted; both machines
 * must still be members, and on the enrollment route the hub must be the machine that signed the enrollment answer.
 * Returns the welcome and the TCP connection under the socket.
 */
async function admittedSession(runtime, signal, expectedResponder = runtime.expectedHubId) {
  signal.throwIfAborted()
  const route = runtime.nativeRoute()
  const socket = new WebSocket(route, { lookup: runtime.hubRoutes?.lookup })
  let wire
  socket.once('upgrade', response => { wire = response.socket })
  const failed = new Promise((_, reject) => socket.once('error', reject))
  failed.catch(() => {})
  try {
    await Promise.race([once(socket, 'open', { signal: AbortSignal.any([signal, AbortSignal.timeout(HANDSHAKE_TIMEOUT_MS)]) }), failed])
    const welcome = await initiateHandshake(socket, { key: runtime.machineKey, projectId: runtime.manifest.workspaceId, route,
      role: 'replica', expectRole: 'hub', expectedResponder, phase: 'download', signal,
      checkpoint: runtime.manifest.hubCheckpoint ?? null,
      knownRecords: () => runtime.records.all(), membershipWith: offered => runtime.records.membershipWith(offered),
      ownRecords: () => runtime.records.all(), onRemoval: records => runtime.learnRemoval(records) })
    if (!isValidAutomergeUrl(welcome.documentUrl ?? '') || (runtime.manifest.url && welcome.documentUrl !== runtime.manifest.url)) {
      throw new OperationError('WORKSPACE_MISMATCH', 'The hub serves another document for this project')
    }
    // The records are saved before this machine acts on them.
    runtime.admitRecords(welcome.records)
    const removal = runtime.localRemoval()
    if (removal) throw revokedError(removal)
    const membership = runtime.records.membership()
    if (!isMember(membership, welcome.responder.machineId)) throw new HandshakeError('RESPONDER_NOT_MEMBER', 'The saved records do not prove the hub is a member')
    if (!isMember(membership, runtime.machineKey.machineId)) throw new HandshakeError('NOT_MEMBER', 'The saved records do not prove this machine is a member')
    runtime.hubMachineId = welcome.responder.machineId
    // The newest checkpoint is kept as on a sync session, so a hub restored from an older backup can tell.
    await runtime.keepCheckpoint(welcome)
    runtime.hubRefusal = null
    runtime.releaseHub()
    return { welcome, wire }
  } catch (error) {
    socket.removeAllListeners()
    socket.on('error', () => {})
    socket.terminate()
    throw error
  }
}

async function withDownloadSession(runtime, signal, run, expectedResponder) {
  const { welcome, wire } = await admittedSession(runtime, signal, expectedResponder)
  const client = new DownloadClient(welcome, wire)
  const stop = () => client.socket.terminate()
  signal.addEventListener('abort', stop, { once: true })
  try {
    signal.throwIfAborted()
    return await run(client, welcome)
  } finally {
    signal.removeEventListener('abort', stop)
    client.close()
  }
}

/** Fetches the missing parts on an admitted session, then closes it before local decoding starts. */
async function downloadParts(runtime, staging, signal, progress, replace) {
  return withDownloadSession(runtime, signal, async (client, welcome) => {
    const self = runtime.machineKey.machineId, hub = welcome.responder.machineId
    const context = { projectId: runtime.manifest.workspaceId, hub, recipient: self, board: parseAutomergeUrl(welcome.documentUrl).documentId }
    const saved = await staging.savedManifest(context)
    const accept = async offer => {
      const manifest = saved?.id && offer && saved.offer.signature === offer.signature ? saved : await staging.acceptManifest(offer, context)
      progress({ state: 'downloading', manifestId: manifest.id, totalParts: manifest.parts.length, totalBytes: manifest.bytes })
      return manifest
    }
    let manifest = await accept(await client.offer(replace))
    for (;;) {
      const missing = await staging.missing(manifest)
      progress({ verifiedParts: manifest.parts.length - missing.length })
      try {
        await client.fetch(manifest.id, missing, async (part, bytes) => {
          await staging.savePart(part, bytes)
          progress({ verifiedParts: 1, increment: true })
        })
      } catch (error) {
        if (error.code !== 'PIN_GONE') throw error
        manifest = await accept(await client.offer(manifest.id))
        continue
      }
      return manifest
    }
  })
}

async function verifyPair(runtime, staging, signal, progress) {
  let replace
  for (;;) {
    const manifest = await downloadParts(runtime, staging, signal, progress, replace)
    signal.throwIfAborted()
    progress({ state: 'verifying' })
    try {
      await staging.assemble(manifest)
      return manifest
    } catch (error) {
      if (error.code !== 'DOWNLOAD_DAMAGED') throw error
      if (replace) {
        throw new DownloadError('DOWNLOAD_FAILED', `${error.message}. Download verification failed twice.`)
      }
      replace = manifest.id
    }
  }
}

/** Obtain the publication grant from the pin's hub on a freshly admitted session, after verification. */
async function publishPair(runtime, staging, manifest, signal) {
  const { hub, board } = manifest.body
  return withDownloadSession(runtime, signal, async (client, welcome) => {
    if (parseAutomergeUrl(welcome.documentUrl).documentId !== board) {
      throw new OperationError('WORKSPACE_MISMATCH', 'The hub serves another document for this project')
    }
    const self = runtime.machineKey.machineId
    let grant
    const published = await staging.publish(manifest, { documentUrl: welcome.documentUrl,
      authorize: async () => (grant = await client.grant(manifest.id)).grant,
      // The grant, this machine's own records and the session are all checked in the turn the rename starts.
      stillAllowed: () => !signal.aborted && grant.fresh() && !runtime.localRemoval() && isMember(runtime.records.membership(), self)
        && isMember(runtime.records.membership(), hub),
    })
    await staging.discardParts()
    try {
      const result = await client.receipt(receiptFor(runtime, published))
      return await staging.saveMarker({ ...published, state: 'delivered', result })
    } catch {
      // The installed marker enables native sync on its own; the receipt is delivered later.
      return published
    }
  }, hub)
}

/**
 * Installs a joining replica's board and signature document from its hub before any Repo opens (#306), resuming
 * any staging a previous attempt left. Returns `{ documentUrl, marker }`. A terminal refusal ends the attempt.
 * A failed session after the idle interval returns `FIRST_DOWNLOAD_PENDING` and keeps staging for retry.
 */
export async function installFirstDownload(runtime) {
  const staging = runtime.firstDownloadStaging = new FirstDownloadStaging({ directory: runtime.directory,
    projectId: runtime.manifest.workspaceId, recipient: runtime.machineKey.machineId })
  let marker = await staging.recover()
  if (!marker) {
    if (await exists(join(runtime.directory, 'repo'))) {
      throw new OperationError('FIRST_DOWNLOAD_RECOVERY', 'This joining copy has local documents but no completed first download. '
        + 'They are preserved; start a fresh client directory to join again.')
    }
    runtime.manifest.firstDownload = { state: 'downloading', hub: runtime.expectedHubId ?? null }
    await runtime.saveManifest()
    const signal = runtime.stopController.signal
    let lastProgress = performance.now(), failures = 0
    let verified
    // `fetchedParts` counts the parts this start fetched; the rest of `verifiedParts` were kept from earlier attempts.
    const status = runtime.firstDownloadStatus = { state: 'connecting', verifiedParts: 0, fetchedParts: 0, totalParts: null, totalBytes: null, attempts: 0, error: null }
    const reachedStates = new Set([status.state])
    const report = () => {
      runtime.emit('first-download', { ...status })
      runtime.emitStatus()
    }
    const progress = update => {
      if (update.increment) { status.verifiedParts += update.verifiedParts; status.fetchedParts += update.verifiedParts }
      else Object.assign(status, update)
      // Reentering the same stage on retry must leave the idle clock and backoff running.
      if (update.increment || !reachedStates.has(status.state)) {
        reachedStates.add(status.state)
        status.error = null
        lastProgress = performance.now()
        failures = 0
      }
      report()
    }
    // The first report tells the client service that this start is a download, bounded by its own deadlines.
    report()
    while (!marker) {
      if (signal.aborted) throw new OperationError('LOCAL_SERVICE_UNAVAILABLE', 'The local service is stopping')
      status.attempts++
      try {
        // A publication an earlier attempt renamed but did not record is finished here, as after a restart.
        marker = await staging.recover()
        if (!marker) {
          verified ??= await verifyPair(runtime, staging, signal, progress)
          progress({ state: 'installing' })
          marker = await publishPair(runtime, staging, verified, signal)
        }
      } catch (error) {
        if (error.code === 'PIN_GONE') verified = undefined
        runtime.recordHubRefusal(error)
        status.error = { code: error.code ?? 'DOWNLOAD_FAILED', message: error.message }
        report()
        if (TERMINAL.has(error.code) || signal.aborted) throw error
        if (['NOT_MEMBER', 'HUB_WAITING'].includes(error.code) && error.details?.authenticated) throw error
        if (performance.now() - lastProgress > FIRST_DOWNLOAD_IDLE_MS) {
          throw new OperationError('FIRST_DOWNLOAD_PENDING', `The first download is waiting for the hub (${error.message}). `
            + 'Verified parts are kept; retry the join to resume.', { progress: { ...status } })
        }
        await sleep(Math.min(RETRY_CAP_MS, 1000 * 2 ** Math.min(failures++, 4)), signal)
      }
    }
  }
  // A download this start transferred keeps its counts, so a caller can tell kept parts from fetched ones.
  const { verifiedParts, fetchedParts, totalParts, totalBytes } = runtime.firstDownloadStatus ?? {}
  runtime.firstDownloadStatus = { state: marker.state === 'delivered' ? 'complete' : 'installed', manifestId: marker.manifestId,
    ...(totalParts ? { verifiedParts, fetchedParts, totalParts, totalBytes } : {}) }
  runtime.emit('first-download', { ...runtime.firstDownloadStatus })
  return { documentUrl: marker.documentUrl, marker }
}

/**
 * Delivers a published install's pending receipt on fresh download sessions until the hub answers or the manifest
 * expires, then removes the staging directory. Native sync never waits on it.
 */
export async function deliverReceipt(runtime) {
  const staging = runtime.firstDownloadStaging
  const signal = runtime.stopController.signal
  let failures = 0
  for (;;) {
    if (signal.aborted) return
    const marker = await staging.marker()
    if (!marker || marker.state !== 'published' || Date.parse(marker.expiresAt) <= Date.now()) {
      await staging.remove()
      if (runtime.firstDownloadStatus) runtime.firstDownloadStatus = { ...runtime.firstDownloadStatus, state: 'complete' }
      return
    }
    try {
      const { welcome, wire } = await admittedSession(runtime, signal)
      const client = new DownloadClient(welcome, wire)
      try {
        const result = await client.receipt(receiptFor(runtime, marker))
        await staging.saveMarker({ ...marker, state: 'delivered', result })
        continue
      } finally { client.close() }
    } catch (error) {
      // A verified removal or another terminal refusal stops retries; the installed copy stays.
      if (error.code === 'REVOKED' || error.code === 'RESPONDER_NOT_MEMBER') return
      await sleep(Math.min(RECEIPT_RETRY_CAP_MS, 1000 * 2 ** Math.min(failures++, 5)), signal)
    }
  }
}
