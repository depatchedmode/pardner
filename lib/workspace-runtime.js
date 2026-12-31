import { EventEmitter } from 'node:events'
import { readFile, readdir, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { clone, from, getBackend, getChangesMetaSince, getConflicts, getHeads, getObjectId, hasHeads, isImmutableString, save } from '@automerge/automerge'
import { generateAutomergeUrl, isValidAutomergeUrl, parseAutomergeUrl } from '@automerge/automerge-repo'
import { isMachineId } from '../shared/identity.js'
import { atomicWrite, PARDNER_TMP_MARKER } from './atomic-file.js'
import { ChangeAttribution } from './attribution.js'
import { activityView } from './activity.js'
import { ACTIVITY_INDEX_FILE, ActivityIndex, openActivityIndex } from './activity-index.js'
import { ChangeLog, WrittenRecords, isPlainOperation } from './change-log.js'
import { createSignaturesData, machineActor, signChange, signaturesDocumentId } from './change-signatures.js'
import { DeliveryLedger } from './delivery-ledger.js'
import { DurableRepo } from './durable-repo.js'
import { deliverReceipt, installFirstDownload } from './first-download-receiver.js'
import { PinStore } from './first-download-pins.js'
import { FirstDownloadStaging } from './first-download-staging.js'
import { HubRoutes } from './hub-route.js'
import { HubNoteReplica } from './hub-note-replica.js'
import { HubNotePublisher } from './hub-note-publisher.js'
import { aheadOf, checkpointValid, HANDSHAKE_TIMEOUT_MS, initiateHandshake, newRun, newerCheckpoint, PROOF_MAX_BYTES, PROOF_MAX_RECORDS, revokedError,
  signCheckpoint } from './machine-handshake.js'
import { generateMachineKey } from './machine-key.js'
import { SessionClient } from './machine-session.js'
import { fetchMachineResponse } from './machine-response.js'
import { buildRecord, computeMembership, isMember, maySign, recordLimits, removalFor, verifyRecord } from './membership.js'
import { NodeFSStorageAdapter } from './nodefs-storage-adapter.js'
import { RECORD_STORE_FILE, RecordStore } from './record-store.js'
import { SIGNATURE_CACHE_FILE, SignatureCache } from './signature-cache.js'
import { acquireStorageLease, STORAGE_LOCK_PREFIX } from './storage-lease.js'
import { ACTOR_CREDENTIAL_KEY_FILE } from './actor-token.js'
import { TicketNetworkAdapter } from './ticket-network-adapter.js'
import { actorId as humanActor } from './client-identity.js'
import { Workspace, createWorkspaceData, createdValue } from './workspace.js'
import { readWork } from './work-read.js'
import { BOARD_PARTS } from './board-part.js'
import { OperationError, SCHEMA_VERSION, activeMentions, canonical, dictionary, issueLinkIndex, ownValue, plain, requireValue, resolveActor, storedRecords } from './workspace-schema.js'
import { storageValue } from './workspace-values.js'
import { sameHeads } from './heads.js'
import { ACK_IDLE, ackRetryDelay, ackStep } from './ack-step.js'
import { AUTOMERGE_PATHS, NATIVE_AUTOMERGE_WS_PATH } from './sync-protocol.js'

const PROJECT_ID = /^[a-f0-9]{64}$/
const HUB_REFUSAL_CODES = new Set(['HANDSHAKE_VERSION', 'WRONG_PROJECT', 'ROUTE_REJECTED', 'WRONG_ROLE',
  'HANDSHAKE_REFUSED', 'HANDSHAKE_INVALID', 'CHANNEL_INVALID', 'RESPONDER_NOT_MEMBER', 'WORKSPACE_MISMATCH',
  'HUB_WAITING', 'HUB_NOTE_CONFLICT', 'HUB_INCOMPATIBLE', 'HUB_RETIRED', 'NOT_MEMBER', 'REVOKED'])
const NOT_STORED_LIMIT = 100
// A held hub (a declined removal, an oversized proof) is asked again after 1, 2, 4 … and at most 2^6 = 64 retry intervals.
const HUB_HOLD_DOUBLINGS = 6
const HUB_STATE_FILE = 'hub-state.json'
const SIGNATURE_SAVE_MS = 1000
// How long one read of Activity waits for the index to take in the changes just saved before it reads every entry itself.
const ACTIVITY_WAIT_MS = 500
const ACTIVITY_POLL_MS = 5
/** A board read after more changes than this reads every record again: naming what each wrote would cost as much. */
const MAX_REUSE_CHANGES = 256
const EMPTY_ACTIVITY = { entries: [], total: 0, cursor: null, refreshing: true }
const memoMap = value => value !== null && typeof value === 'object' && !Array.isArray(value)
const memoCount = value => Number.isSafeInteger(value) && value >= 0
const memoWriterList = value => Array.isArray(value) && value.every(writer =>
  memoMap(writer) && typeof writer.change === 'string' && typeof writer.state === 'string' &&
  (writer.review === null || typeof writer.review === 'boolean'))
const memoEntries = (map, check) => memoMap(map) && Object.values(map).every(check)
const memoWarning = warning => memoMap(warning) && memoWriterList(warning.changedBy)

function validAuthorshipMemo(memo) {
  return memoMap(memo?.counts) && memoCount(memo.counts.review) && memoCount(memo.counts.waiting) &&
    memoMap(memo.writers) && memoEntries(memo.writers.deletions, memoWriterList) &&
    memoEntries(memo.writers.comments, memoWarning) &&
    memoEntries(memo.writers.registers, revisions => memoEntries(revisions, memoWarning)) &&
    memoEntries(memo.roots, memoWriterList)
}
/** Whether `value`, read from the board, is an Automerge map: text, a list or a scalar written where a map belongs is not. */
const isMap = value => value !== null && typeof value === 'object' && !Array.isArray(value) && typeof getObjectId(value) === 'string'

/**
 * The record store file's identity: its inode and, where the filesystem
 * records one, its creation time. ext4 often gives a copy the inode its
 * deleted original had, but never its creation time. The inode keeps the
 * number form older hub-state files saved.
 */
const fileIdentity = ({ ino, birthtimeNs }) => birthtimeNs ? `${Number(ino)}:${birthtimeNs}` : String(Number(ino))
/** Whether a saved identity names the current file. One saved without a creation time is compared by inode alone. */
function sameFile(saved, current) {
  const [savedInode, savedBirth] = String(saved).split(':'), [inode, birth] = current.split(':')
  return savedInode === inode && (!savedBirth || !birth || savedBirth === birth)
}

/**
 * The standalone agent and integration service (`pardner serve`) has no
 * client directory and serves no other machine. Its genesis is signed by a
 * one-time key that is not kept, so it never signs another record.
 */
function standaloneGenesis() {
  const key = generateMachineKey()
  return buildRecord(key, { kind: 'project.genesis', subject: key.machineId, displayName: 'Hub operator',
    nonce: randomBytes(32).toString('base64url') })
}

/**
 * One project's replica: the hub's copy, or a member machine's. Machines
 * reach each other only with their machine keys (lib/machine-handshake.js):
 * a replica opens its sync socket with the handshake and signs its
 * acknowledgement requests; a hub with a machine key answers both. A hub
 * without a machine key serves no other machine.
 */
/** The board's maps whose values are registers naming the operation and Actor that wrote them. */
const REGISTER_MAPS = new Set(['threadFields', 'commentBodies'])

export class WorkspaceRuntime extends EventEmitter {
  constructor({ directory, role = 'hub', hubUrl, hubWsUrl, hubOrigin, machineKey = null, projectId = null, expectedHubId = null, joining = false,
    actors = [], genesis, retryMs = 1000, attribution = {}, compactionIdleMs }) {
    super()
    requireValue(directory, 'Specify a Pardner storage directory')
    requireValue(['hub', 'replica'].includes(role), 'Runtime role must be hub or replica')
    requireValue(role === 'hub' || machineKey, 'A replica connects to its hub with its machine key', 'MACHINE_KEY_UNAVAILABLE')
    this.directory = directory
    this.role = role
    this.hubUrl = hubUrl?.replace(/\/$/, '')
    this.hubWsUrl = hubWsUrl
    this.expectedHubId = expectedHubId
    this.joining = joining
    this.machineKey = machineKey
    if (role === 'hub' && machineKey) this.hubPublisher = new HubNotePublisher(this, hubOrigin)
    this.projectId = projectId
    this.actors = actors
    this.genesis = genesis
    this.retryMs = Math.min(retryMs, 2000)
    this.compactionIdleMs = compactionIdleMs
    this.stopController = new AbortController()
    this.manifestPath = join(directory, 'workspace.json')
    this.initialized = false
    this.closed = false
    // The sync socket and the acknowledgement loop each own their diagnostic (#319).
    this.lastSyncError = null
    this.acknowledgementError = null
    this.acknowledgedHeads = []
    this.acknowledgedSignatureHeads = []
    this.attributionOptions = attribution
    this.harvests = Promise.resolve()
    this.notStored = new Map()
    this.recordStoreError = null
    this.hubRefusal = null
    this.removalDeclined = null
    this.proofTooLarge = null
    this.hubHold = null
    this.duplicateMachines = []
    this.syncPeers = {}
  }

  async init() {
    requireValue(!this.closed, 'Create a new runtime to reopen this workspace', 'LOCAL_SERVICE_UNAVAILABLE')
    if (this.initialized) return this
    this.lease = await acquireStorageLease(this.directory)
    try {
      try { this.manifest = JSON.parse(await readFile(this.manifestPath, 'utf8')) } catch (error) {
        if (error.code !== 'ENOENT') throw error
      }
      if (this.manifest) {
        requireValue(this.manifest.schemaVersion === SCHEMA_VERSION && (isValidAutomergeUrl(this.manifest.url) || (this.role === 'replica' && this.manifest.state === 'enrolling'))
          && PROJECT_ID.test(this.manifest.workspaceId),
          'This storage directory was made by an earlier Pardner version and is left unchanged; start Pardner with a fresh data directory', 'INCOMPATIBLE_SCHEMA')
        requireValue(this.manifest.role === this.role, 'Use the role recorded for this storage directory', 'ROLE_MISMATCH')
        requireValue(!this.projectId || this.projectId === this.manifest.workspaceId, 'This storage directory belongs to another project', 'WORKSPACE_MISMATCH')
        this.hubUrl ??= this.manifest.hubUrl
        this.hubWsUrl ??= this.manifest.hubWsUrl
      } else {
        const entries = await readdir(this.directory)
        // A record store without metadata is a creation interrupted after saving its genesis. The standalone service
        // writes its Actor credential key before it opens a new workspace.
        requireValue(entries.every(name => name.startsWith(STORAGE_LOCK_PREFIX) || name.startsWith(RECORD_STORE_FILE) || name.startsWith(SIGNATURE_CACHE_FILE)
          || name.includes(PARDNER_TMP_MARKER) || name === ACTOR_CREDENTIAL_KEY_FILE),
          'This directory contains data without compatible workspace metadata; choose a new directory', 'INCOMPATIBLE_SCHEMA')
        if (this.role === 'hub') {
          this.genesis ??= standaloneGenesis()
          requireValue(this.genesis?.kind === 'project.genesis' && verifyRecord(this.genesis, this.genesis.projectId).valid,
            'A new project needs a valid signed genesis record', 'INVALID_GENESIS')
        } else {
          // A joining machine knows its project only from its invitation; the hub must prove it belongs to that project.
          requireValue(PROJECT_ID.test(this.projectId ?? ''), 'Supply the project ID this replica joins', 'WORKSPACE_MISMATCH')
        }
        this.manifest = {
          schemaVersion: SCHEMA_VERSION, role: this.role, replicaId: `replica-${randomUUID()}`,
          workspaceId: this.role === 'hub' ? this.genesis.projectId : this.projectId, state: 'enrolling',
        }
      }
      this.records = new RecordStore(join(this.directory, RECORD_STORE_FILE), this.manifest.workspaceId)
      if (this.machineKey) this.hubNotes = new HubNoteReplica(this.records)
      // Change signatures need the machine key: the standalone service, which serves no other machine, signs nothing.
      if (this.machineKey) this.signatureCache = new SignatureCache(join(this.directory, SIGNATURE_CACHE_FILE), this.manifest.workspaceId)
      this.signaturesId = this.machineKey ? signaturesDocumentId(this.manifest.workspaceId) : null
      // The creator saves its genesis before any document holds it.
      if (!this.manifest.url && this.role === 'hub') this.records.admit([this.genesis])
      if (this.role === 'hub') await this.startHubState()
      // A joining replica installs its board and signature document from the hub's saved files before any Repo opens
      // (#306); native sync then starts on a fresh connection, from the installed heads. It never falls back to a
      // native first sync from empty documents.
      if (this.role === 'replica' && this.manifest.state !== 'ready') {
        requireValue(this.hubUrl && this.hubWsUrl, 'Configure the hub HTTP URL and native WebSocket URL')
        this.manifest.hubUrl = this.hubUrl
        this.manifest.hubWsUrl = this.hubWsUrl
        const installed = await installFirstDownload(this)
        this.manifest.url = installed.documentUrl
        this.manifest.firstDownload = { state: 'installed', manifestId: installed.marker.manifestId, heads: installed.marker.heads, hub: installed.marker.hub }
        await this.saveManifest()
        // A start cancelled during the download opens no Repo; the installed copy opens on the next start.
        requireValue(!this.stopController.signal.aborted, 'The local service is stopping', 'LOCAL_SERVICE_UNAVAILABLE')
      }
      this.allowedDocumentId = this.manifest.url ? parseAutomergeUrl(this.manifest.url).documentId : null
      this.repo = new DurableRepo({
        storage: new NodeFSStorageAdapter(join(this.directory, 'repo')),
        actorForLoad: this.machineKey ? () => machineActor(this.machineKey) : undefined,
        stagedLoadDocumentId: this.signaturesId,
        // The board and its signature document, whose ID every member derives from the project ID.
        shareConfig: {
          announce: async (_peer, id) => id === this.allowedDocumentId || (id === this.signaturesId && this.allowedDocumentId !== null),
          access: async (_peer, id) => id === this.allowedDocumentId || (id === this.signaturesId && this.allowedDocumentId !== null),
        },
        ...(this.compactionIdleMs !== undefined ? { compactionIdleMs: this.compactionIdleMs } : {}),
      })
      await this.repo.ready
      if (this.signaturesId) this.paceSignatureSaves()
      let handle, signatures
      if (!this.manifest.url && this.role === 'hub') {
        handle = this.createDocument(createWorkspaceData({ actors: this.actors, genesis: this.records.genesis() }), undefined, { sign: true })
        this.manifest.url = handle.url
        this.allowedDocumentId = handle.documentId
        if (this.machineKey) signatures = this.createDocument(createSignaturesData(), this.signaturesId)
      }
      if (this.role === 'replica') {
        requireValue(this.hubUrl && this.hubWsUrl, 'Configure the hub HTTP URL and native WebSocket URL')
        this.manifest.hubUrl = this.hubUrl
        this.manifest.hubWsUrl = this.hubWsUrl
        const installedHub = this.manifest.firstDownload?.hub
        requireValue(isMachineId(installedHub) && (this.expectedHubId === null || installedHub === this.expectedHubId),
          'The installed project and its enrollment name different hubs. Restore this client directory from a complete backup.', 'WORKSPACE_MISMATCH')
        this.expectedHubId ??= installedHub
        this.hubRoutes = new HubRoutes(this)
        this.replaceHubSession()
        // An interrupted join can recover the installed files without this start receiving a welcome.
        // Recheck before publishing that join. A published replica always opens from disk, even offline.
        if (this.joining && !this.hubMachineId) this.manifest.url = await this.discoverDocument()
      }
      await this.saveManifest()
      // Open the board and its signature document together: their disk reads and Automerge loads do not depend on
      // each other, and a signed reopen otherwise waits for the board's decode before it even starts the second.
      // Each load decodes synchronously, so either one's wait includes the other's decode. The signed pair gets
      // its own budget for a large local board. The parent runtime start deadline leaves time for the rest of init.
      if (!handle && this.machineKey) {
        const signal = AbortSignal.any([this.stopController.signal, AbortSignal.timeout(90000)])
        const opening = [
          this.repo.find(this.manifest.url, { signal }),
          this.repo.find(`automerge:${this.signaturesId}`, { signal }),
        ]
        const [boardHandle, signatureHandle] = await Promise.all(opening).catch(async error => {
          // Repo still has a sibling's local read in flight. Drain it before close aborts the shared signal.
          await Promise.allSettled(opening)
          throw error
        })
        handle = this.adoptActor(boardHandle)
        signatures = this.adoptActor(signatureHandle)
      }
      // The standalone service has no signature document.
      handle ??= this.adoptActor(await this.repo.find(this.manifest.url, { signal: AbortSignal.timeout(8000) }))
      // The project is the one the board's creation names: a later change rewriting that key is listed, never a reason
      // to stop opening the board (lib/workspace.js readable).
      requireValue(plain(handle.doc().workspaceId) === this.manifest.workspaceId || createdValue(handle.doc(), 'workspaceId') === this.manifest.workspaceId,
        'Workspace identity does not match its metadata', 'WORKSPACE_MISMATCH')
      this.workspace = new Workspace({ repo: this.repo, handle, signatures, replicaId: this.manifest.replicaId, workspaceId: this.manifest.workspaceId, change: fn => this.boardChange(fn),
        confirm: () => this.attribution?.confirmOwn() })
      // Started before any local change of this load, so every one is signed as it is made.
      if (signatures) this.startAttribution(handle, signatures)
      else this.startChangeLog(handle)
      this.harvestRecords()
      requireValue(this.records.genesis(), 'The document has no valid genesis for this project ID; preserve this directory', 'WORKSPACE_MISMATCH')
      if (signatures) {
        this.hubNotes.attach(signatures)
        this.on('membership', () => this.scheduleHarvest({ hubNotes: true }))
      }
      // An installed copy keeps the heads it installed in its history, whatever it has saved since.
      const installedHeads = this.manifest.firstDownload?.heads
      if (installedHeads) {
        for (const document of [handle, signatures].filter(Boolean)) {
          requireValue(hasHeads(document.doc(), installedHeads[document.documentId] ?? []), 'The installed documents lost the heads they were installed at; '
            + 'this directory is preserved for recovery', 'FIRST_DOWNLOAD_RECOVERY')
        }
      }
      if (this.role === 'hub' && this.machineKey) {
        this.pins = await new PinStore({ directory: this.directory, projectId: this.manifest.workspaceId, key: this.machineKey, repo: this.repo,
          boardId: handle.documentId, signaturesId: this.signaturesId, membership: () => this.records.membership(),
          recordEvidence: () => ({ records: this.records.size,
            digest: createHash('sha256').update(canonical(this.records.all().map(record => record.recordId))).digest('hex') }) }).open()
        // A restored hub offers nothing it pinned before; its waiting gate then governs new pins.
        if (this.hubState.waiting) await this.pins.retireAll()
        this.on('membership', () => { void this.pins.sweep().catch(() => {}) })
      }
      this.repo.on('catch-up-blocked', () => this.emitStatus())
      this.repo.on('catch-up-cleared', () => this.emitStatus())
      this.repo.on('storage-error', () => this.emitStatus())
      this.repo.on('document-persisted', ({ documentId }) => {
        if (![handle.documentId, signatures?.documentId].includes(documentId) || !this.initialized) return
        this.emitStatus()
        this.scheduleSync()
      })
      signatures?.on('change', ({ patches }) => {
        if (!this.initialized) return
        if (this.hubNotes.touched(patches)) this.scheduleHarvest({ hubNotes: true })
        this.emitStatus()
        this.scheduleSync()
      })
      // A replica asks again for the hub's acknowledgement as soon as the hub reports heads it may now cover:
      // a signature reaches the hub in its own sync message, often just after the change it signs.
      if (this.role === 'replica') this.repo.synchronizer.on('sync-state', ({ documentId }) => {
        if (!this.initialized || ![handle.documentId, signatures?.documentId].includes(documentId)) return
        const unacknowledged = !sameHeads(getHeads(handle.doc()), this.acknowledgedHeads)
          || (signatures && !sameHeads(getHeads(signatures.doc()), this.acknowledgedSignatureHeads))
        if (!unacknowledged) return
        if (this.syncing) this.syncAgain = true
        else this.scheduleSync()
      })
      handle.on('change', () => {
        if (!this.initialized) return
        this.scheduleHarvest()
        this.emit('change')
        this.emitStatus()
        this.scheduleSync()
      })
      await this.repo.flush(this.workspace.documents())
      this.manifest.state = 'ready'
      await this.saveManifest()
      if (this.role === 'hub') this.deliveryLedger = new DeliveryLedger(join(this.directory, 'deliveries.sqlite'))
      this.initialized = true
      this.hubPublisher?.schedule()
      // Checking received changes, and writing back missing signatures, run in the background from here on.
      this.attribution?.begin()
      // A store that opened with enough loose chunks is compacted once idle (DurableRepo.compactWhenIdle), and only
      // after the first background pass: the snapshot is saved synchronously, so it waits until the board is open
      // and its first check and Activity are done rather than lengthen them.
      void (this.attribution?.firstPass ?? this.changeLogPass).then(() => this.compactOpenedDocuments())
        .catch(error => this.repo.emit('storage-compaction-error', { documentId: null, error }))
      if (this.role === 'replica' && !this.adapter) this.startNetwork()
      this.hubRoutes?.schedule()
      // A published first download's receipt is delivered in the background, also after a restart; then its staging goes.
      if (this.role === 'replica') {
        this.firstDownloadStaging ??= new FirstDownloadStaging({ directory: this.directory, projectId: this.manifest.workspaceId, recipient: this.machineKey.machineId })
        this.receiptDelivery = deliverReceipt(this).catch(() => {})
      }
      this.scheduleSync()
      return this
    } catch (error) {
      try { await this.close() } catch { /* Preserve the initialization failure. */ }
      throw error
    }
  }

  saveManifest() {
    return atomicWrite(this.manifestPath, `${JSON.stringify(this.manifest, null, 2)}\n`)
  }

  /**
   * Background saves of the signature document run at most once a second. They share one persistence queue with
   * the board, so saving after every signature would put an extra disk write ahead of the next operation's save.
   * Nothing waits on them: this machine's own signatures are in the signature cache before the board is saved,
   * other machines' are synced again, and a hub acknowledgement flushes both documents itself.
   */
  paceSignatureSaves() {
    const storage = this.repo.storageSubsystem
    const save = storage.saveDoc
    storage.saveDoc = documentId => {
      if (documentId !== this.signaturesId) return save(documentId)
      this.signatureSave ??= new Promise(resolve => {
        this.signatureSaveTimer = setTimeout(() => { this.signatureSave = null; resolve(save(documentId)) }, SIGNATURE_SAVE_MS)
      })
      return this.signatureSave
    }
  }

  /**
   * A new document whose creation change carries this machine's actor; Repo.create would use a random one.
   * `documentId` is the signature document's derived ID, or a fresh random one for the board.
   */
  createDocument(data, documentId = parseAutomergeUrl(generateAutomergeUrl()).documentId, { sign = false } = {}) {
    const doc = from(data, this.machineKey ? { actor: machineActor(this.machineKey) } : undefined)
    // The board's creation change is this machine's own write: signed and cached here, before anything can save it.
    if (sign && this.machineKey) {
      const [hash] = getHeads(doc)
      this.signatureCache.add([{ hash, machineId: this.machineKey.machineId, signature: signChange(this.machineKey, this.manifest.workspaceId, hash) }])
    }
    const handle = this.repo.import(save(doc), { docId: documentId })
    handle.update(() => doc)
    handle.doneLoading()
    return handle
  }

  /**
   * On-disk documents are decoded with their writer already set. A document
   * first received over the network gets its writer here. This machine's changes
   * carry its machine ID's digest and 8 random bytes drawn for this load, so two
   * loads of one document, such as a restored backup beside its original, never reuse an actor and sequence number.
   */
  adoptActor(handle) {
    if (this.machineKey && !this.repo.hasLoadActor(handle)) handle.update(doc => clone(doc, { actor: machineActor(this.machineKey) }))
    return handle
  }

  /**
   * Every local change to the board goes through here: operations, the record gate and record write-backs. With
   * a machine key it is the attribution's signing write path, which signs exactly this change and nothing else.
   */
  boardChange(fn) {
    if (this.attribution) this.attribution.change(fn)
    else this.workspace.handle.change(fn)
  }

  startAttribution(board, signatures) {
    const projectId = this.manifest.workspaceId
    try {
      this.activityIndex = openActivityIndex(join(this.directory, ACTIVITY_INDEX_FILE))
    } catch (error) {
      console.error(`Pardner could not open the local Activity index: ${error.message}`)
      this.activityIndex = new ActivityIndex(':memory:')
    }
    this.attribution = new ChangeAttribution({ projectId, key: this.machineKey, role: this.role, repo: this.repo, board, signatures,
      cache: this.signatureCache, activityIndex: this.activityIndex, membership: () => this.records.membership(), records: () => this.records.all(),
      peerMachine: peerId => peerId ? (this.role === 'replica' ? this.hubMachine() : this.peerMachine?.(peerId) ?? null) : null,
      hubMachine: () => this.hubMachine(),
      askHub: this.role === 'replica' ? hashes => this.stopController.signal.aborted ? null
        : this.requestHub('/automerge/attribution', { method: 'POST', body: { workspaceId: projectId, hashes } }) : null,
      ...this.attributionOptions }).start()
    this.attribution.on('update', () => {
      if (!this.initialized) return
      this.emit('attribution')
      this.emitStatus()
    })
    this.attribution.on('activity', () => {
      if (this.initialized) this.emit('attribution')
    })
    this.on('membership', () => this.attribution?.onMembership())
  }

  /**
   * The standalone service signs and checks nothing, but its Activity is still derived from each change
   * (lib/change-log.js), in memory, in background slices, so every surface reads one derivation.
   */
  startChangeLog(handle) {
    const index = this.activityIndex = new ActivityIndex(':memory:')
    const log = this.changeLog = new ChangeLog({ board: handle, store: index, onEntry: hash => index.changed(hash) })
    let indexed = [], passDone
    // Settles once every change found at open is derived, as ChangeAttribution.firstPass does for a signed board.
    this.changeLogPass = new Promise(resolve => { passDone = resolve })
    const run = () => {
      this.changeLogTimer = null
      if (this.closed || log.complete) return
      try { log.slice() } catch (error) { this.changeLogError = error.message }
      if (!log.complete) this.changeLogTimer = setImmediate(run)
      else passDone()
      this.scheduleStandaloneActivity()
      if (this.initialized) this.emit('attribution')
    }
    this.indexChanges = () => {
      const metas = getChangesMetaSince(handle.doc(), indexed)
      if (!metas.length) return
      indexed = getHeads(handle.doc())
      log.note(metas)
      if (log.pendingOps <= log.opsPerSlice) { try { log.slice({ ms: Infinity }) } catch (error) { this.changeLogError = error.message } }
      // A change derived here can complete the log while a background slice is still pending, which then finds
      // nothing to do: settle the first pass wherever the log completes.
      if (log.complete) passDone()
      else if (!this.changeLogTimer) this.changeLogTimer = setImmediate(run)
      this.scheduleStandaloneActivity()
    }
    handle.on('heads-changed', this.indexChanges)
    this.indexChanges()
    // An open that finds no change to derive.
    if (log.complete) passDone()
  }

  /** Arms the idle compaction of each opened document worth compacting; see init(). */
  compactOpenedDocuments() {
    if (this.closed || this.stopController.signal.aborted) return
    for (const documentId of this.workspace.documents()) this.repo.compactWhenIdle(documentId)
  }

  /** The machine that hosts the project: the one that answered the handshake, or the genesis machine, which starts every client hub. */
  hubMachine() {
    return this.role === 'hub' ? this.machineKey?.machineId ?? null : this.hubMachineId ?? this.records?.genesis()?.machineId ?? null
  }

  replaceHubSession() {
    this.hubSession?.reset()
    this.hubSession = new SessionClient({ key: this.machineKey, projectId: this.manifest.workspaceId, route: this.hubUrl, lookup: this.hubRoutes.lookup, role: 'replica', expectRole: 'hub',
      expectedResponder: this.expectedHubId,
      knownRecords: async () => this.records.all(),
      membershipWith: offered => this.records.membershipWith(offered),
      onRemoval: records => this.learnRemoval(records),
      send: (url, request) => {
        this.checkHubRoute()
        const removal = this.localRemoval()
        if (removal) throw revokedError(removal)
        // The sync socket alone asks again while the hub is held off (holdHub).
        if (this.hubHold) throw Object.assign(new OperationError(this.hubHold.code, this.hubHold.message), { held: true })
        return fetchMachineResponse(url, { ...request, signal: this.stopController.signal })
      } })
    this.emit('hub-route')
  }

  /** A signed request to the hub over this machine's session (lib/machine-session.js). An answer also ends the sync socket's wait to redial. */
  requestHub(path, { method = 'GET', body } = {}) {
    requireValue(this.hubSession, 'This runtime has no hub', 'HUB_REQUIRED')
    return this.hubSession.request(path, { method, body }).then(answer => {
      this.adapter?.hubAnswered()
      return answer
    }, error => {
      this.noteProofTooLarge(error)
      throw error
    })
  }

  /** The native sync route as dialled; the handshake binds it. */
  nativeRoute() {
    this.checkHubRoute()
    const url = new URL(this.hubWsUrl)
    if (url.pathname === '/') url.pathname = NATIVE_AUTOMERGE_WS_PATH
    url.search = ''
    return url.toString()
  }

  /**
   * Opens the sync socket with the machine handshake. Nothing from the hub is
   * accepted until it has proved that it is a member machine of this project;
   * its records then join this replica's grow-only store, and its signed
   * checkpoint is kept so a hub restored from an older backup can tell.
   */
  async hubHandshake(socket, signal) {
    try {
      const welcome = await initiateHandshake(socket, { key: this.machineKey, projectId: this.manifest.workspaceId, route: this.nativeRoute(),
        role: 'replica', expectRole: 'hub', expectedResponder: this.expectedHubId, checkpoint: this.manifest.hubCheckpoint ?? null, signal,
        timeoutMs: null, knownRecords: () => this.records.all(), membershipWith: offered => this.records.membershipWith(offered),
        ownRecords: () => this.records.all(), onRemoval: records => this.learnRemoval(records) })
      signal?.throwIfAborted()
      requireValue(isValidAutomergeUrl(welcome.documentUrl ?? '') && (!this.manifest.url || welcome.documentUrl === this.manifest.url),
        'The hub serves another document for this project', 'WORKSPACE_MISMATCH')
      this.admitRecords(welcome.records)
      const removal = this.localRemoval()
      if (removal) throw revokedError(removal)
      const membership = this.records.membership()
      requireValue(isMember(membership, welcome.responder.machineId), 'The saved records do not prove the hub is a member', 'RESPONDER_NOT_MEMBER')
      requireValue(isMember(membership, this.machineKey.machineId), 'The saved records do not prove this machine is a member', 'NOT_MEMBER')
      this.hubMachineId = welcome.responder.machineId
      await this.keepCheckpoint(welcome)
      signal?.throwIfAborted()
      if (!this.manifest.url) this.allowedDocumentId = parseAutomergeUrl(welcome.documentUrl).documentId
      this.discovered?.(welcome.documentUrl)
      this.hubRefusal = null
      if (this.releaseHub() && this.status().syncPending) this.scheduleSync()
      return welcome
    } catch (error) {
      if (signal?.aborted) throw error
      this.recordHubRefusal(error)
      // A refusal from the hub (removed, not a member, waiting after a restore) is kept for the client to report.
      if (typeof error.code === 'string' && !['HANDSHAKE_CLOSED', 'HANDSHAKE_TIMEOUT'].includes(error.code)) {
        this.discoveryFailed?.(error)
      }
      throw error
    }
  }

  /** Keeps the newest valid checkpoint the hub signed in `welcome`, saved with this machine's metadata. */
  async keepCheckpoint(welcome) {
    const checkpoint = welcome.checkpoint && checkpointValid(welcome.checkpoint,
      { projectId: this.manifest.workspaceId, hub: welcome.responder.machineId }) ? welcome.checkpoint : null
    if (checkpoint && newerCheckpoint(this.manifest.hubCheckpoint, checkpoint) === checkpoint && checkpoint !== this.manifest.hubCheckpoint) {
      this.manifest.hubCheckpoint = checkpoint
      if (this.manifest.url) await this.saveManifest()
    }
  }

  recordHubRefusal(error) {
    if (!HUB_REFUSAL_CODES.has(error?.code)) return
    const { authenticated = false, verified, removal } = error.details ?? {}
    this.hubRefusal = { code: error.code, error: error.message,
      authenticated, proof: verified ? 'verified' : 'unverified', ...(verified ? { details: { removal } } : {}) }
  }

  /**
   * The hub offered more membership records than this machine evaluates in one session (#316). None were checked or
   * saved: this is neither a removal nor an unreachable hub. Local work keeps saving, the hub is held off as for a
   * declined removal, and the next welcome within the limits clears it. Each refusal is noted once: from the sync
   * socket's transport state, or from a signed request the hold did not itself refuse.
   */
  noteProofTooLarge(error) {
    if (error?.code !== 'PROOF_TOO_LARGE' || error.held) return
    this.proofTooLarge = { since: this.proofTooLarge?.since ?? new Date().toISOString(), exceeds: error.details?.exceeds ?? null,
      limits: { records: PROOF_MAX_RECORDS, bytes: PROOF_MAX_BYTES } }
    this.holdHub({ code: error.code, message: error.message })
  }

  /**
   * The hub answered in a way this machine will not act on and that asking again at once will not change: a removal
   * proof its records decline (#317) or a proof past the limits (#316). The machine keeps saving local work, but until
   * the hub welcomes it again or its records change, only the sync socket asks the hub again, after 1, 2, 4 … and at
   * most 64 retry intervals; the acknowledgement loop and other signed requests wait, refused with `refusal`.
   */
  holdHub(refusal) {
    if (this.role !== 'replica' || this.stopController.signal.aborted) return
    const streak = Math.min((this.hubHold?.streak ?? 0) + 1, HUB_HOLD_DOUBLINGS + 1)
    this.hubHold = { ...refusal, streak, nextCheckAt: Date.now() + this.retryMs * 2 ** (streak - 1) }
    clearTimeout(this.syncTimer)
    this.emitStatus()
  }

  /** New membership evidence: the hub is asked again now, and a further hold starts the interval over. */
  recheckHub() {
    Object.assign(this.hubHold, { streak: 0, nextCheckAt: Date.now() })
    this.adapter?.redial()
  }

  /** Ends any hold and the states behind it; true when the hub was held off. */
  releaseHub() {
    const held = this.hubHold !== null
    this.hubHold = this.removalDeclined = this.proofTooLarge = null
    return held
  }

  localRemoval() {
    const membership = this.records.membership()
    return membership.removedMachines.includes(this.machineKey.machineId) ? { removal: removalFor(membership, this.machineKey.machineId) } : null
  }

  /** Records the hub offered as proof that this machine was removed; null when this machine's store declines them. */
  learnRemoval(records) {
    const { refused } = this.admitRecords(records)
    const removal = this.localRemoval()
    if (!removal) this.declineRemoval(refused.find(({ record }) => ['machine.remove', 'member.remove'].includes(record?.kind))?.reason ?? null)
    return removal
  }

  /**
   * The hub reports this machine removed, with records this machine's store declines (#317). The machine stays a
   * member here and keeps saving local work, but the hub serves it nothing, so the hub is held off (holdHub). Never a
   * removal: only records this store accepts are.
   */
  declineRemoval(reason) {
    if (this.role !== 'replica' || this.stopController.signal.aborted) return
    const previous = this.removalDeclined
    this.removalDeclined = { since: previous?.since ?? Date.now(), offers: (previous?.offers ?? 0) + 1, reason }
    this.holdHub({ code: 'REMOVAL_DECLINED', message: 'The hub reports this machine removed, and this machine’s records decline its proof' })
  }

  /**
   * Waits for the first welcome to name the document: a joining machine has
   * nothing to open before the hub proves its membership. A refusal from the
   * hub ends the wait at once.
   */
  discoverDocument() {
    return new Promise((resolve, reject) => {
      const settle = (fn, value) => {
        clearTimeout(timer)
        this.stopController.signal.removeEventListener('abort', stopped)
        this.discovered = this.discoveryFailed = null
        fn(value)
      }
      const unavailable = () => settle(reject, Object.assign(new Error('The hub did not complete the machine handshake; retry when it is reachable'), { code: 'HUB_UNAVAILABLE' }))
      const stopped = () => settle(reject, Object.assign(new Error('The local service is stopping'), { code: 'LOCAL_SERVICE_UNAVAILABLE' }))
      const timer = setTimeout(unavailable, HANDSHAKE_TIMEOUT_MS)
      this.stopController.signal.addEventListener('abort', stopped, { once: true })
      this.discovered = url => settle(resolve, url)
      this.discoveryFailed = error => settle(reject, error)
      this.startNetwork()
    })
  }

  startNetwork() {
    const removal = this.localRemoval()
    if (removal) {
      const error = revokedError(removal)
      this.recordHubRefusal(error)
      this.discoveryFailed?.(error)
      return
    }
    this.adapter = new TicketNetworkAdapter({ retryMs: this.retryMs, getUrl: async () => this.nativeRoute(),
      socketOptions: () => ({ lookup: this.hubRoutes?.lookup }),
      handshake: (socket, signal) => this.hubHandshake(socket, signal),
      holdMs: () => this.hubHold ? this.hubHold.nextCheckAt - Date.now() : 0 })
    this.adapter.on('transport-state', ({ state, error, code, details }) => {
      if (code) {
        this.recordHubRefusal({ code, message: error, details })
        this.noteProofTooLarge({ code, message: error, details })
      }
      // A new dial keeps the last dial's diagnostic until it connects or fails.
      if (error || state === 'connected') this.lastSyncError = error
      this.emitStatus()
      if (state === 'connected') this.scheduleSync()
    })
    this.on('membership', () => {
      const removal = this.localRemoval()
      if (removal) {
        clearTimeout(this.syncTimer)
        this.releaseHub()
        this.hubSession.reset()
        const error = revokedError(removal)
        this.discoveryFailed?.(error)
        if (!this.adapter.stopped) this.adapter.disconnect(error)
      } else if (this.hubMachineId && !isMember(this.records.membership(), this.hubMachineId)) {
        this.hubSession.reset()
        if (this.adapter.child) this.adapter.retry(this.adapter.generation)
      } else if (this.hubHold) this.recheckHub()
    })
    this.repo.networkSubsystem.addNetworkAdapter(this.adapter)
  }

  // ---- The hub's own state, for a restore ----

  /**
   * Counts this hub's starts and notes the identity of its record store file.
   * A cold backup copied back gets a new file, so a different identity means
   * this directory was restored or copied: the hub then waits before serving
   * another machine. A member that shows a checkpoint this hub never reached
   * proves the same, whatever the files say. Wall-clock time plays no part.
   *
   * The waiting state is saved with the position checkpoints are compared
   * against (`since`), fixed when the waiting began, so restarts never move
   * it; with the new file identity in one atomic write, so a kill before the
   * write detects the restore again; and it stays until a catch-up or the
   * operator clears it (resumeHub). A hub that already holds a document but
   * has no state file cannot tell whether it was restored, so it waits too.
   */
  async startHubState() {
    const path = join(this.directory, HUB_STATE_FILE)
    let previous = null
    try { previous = JSON.parse(await readFile(path, 'utf8')) } catch (error) { if (error.code !== 'ENOENT') throw error }
    const file = fileIdentity(await stat(join(this.directory, RECORD_STORE_FILE), { bigint: true }))
    let waiting = previous?.waiting ?? null
    if (!waiting && !previous && this.manifest.url) {
      waiting = { reason: 'state-missing', detail: 'This hub’s own state file is missing, so it can’t tell whether its files were restored.',
        since: { starts: null, run: null, records: this.records.size } }
    } else if (!waiting && previous && !sameFile(previous.file, file)) {
      waiting = { reason: 'restored', detail: 'This hub’s files were restored or copied from a backup.',
        since: { starts: previous.starts, run: previous.run, records: this.records.size } }
    }
    this.hubState = { starts: (previous?.starts ?? 0) + 1, run: newRun(), file, waiting, seen: previous?.seen ?? null,
      ...(previous?.resumedBy ? { resumedBy: previous.resumedBy } : {}) }
    await this.saveHubState()
  }

  /** Saves the hub's current state; writes are serialized, so the file always ends at the latest state. */
  saveHubState(update = state => state) {
    this.hubStateWrites = (this.hubStateWrites ?? Promise.resolve()).catch(() => {}).then(async () => {
      const next = update(this.hubState)
      const { starts, run, file, waiting, seen, resumedBy } = next
      await atomicWrite(join(this.directory, HUB_STATE_FILE), `${JSON.stringify({ starts, run, file, waiting, seen, ...(resumedBy ? { resumedBy } : {}) }, null, 2)}\n`)
      this.hubState = next
    })
    return this.hubStateWrites
  }

  hubPosition() { return { starts: this.hubState.starts, run: this.hubState.run, records: this.records.size } }

  /** This hub's signed statement of its state, for members to keep; null without a machine key. */
  checkpoint() {
    return this.machineKey ? signCheckpoint(this.machineKey, { projectId: this.manifest.workspaceId, ...this.hubPosition() }) : null
  }

  /**
   * A member's checkpoint, presented when it connects. One this hub signed but
   * never reached shows that the hub is behind; it then waits, and saves that
   * before answering. While waiting, checkpoints are compared with the point
   * fixed when the waiting began, not with this run. Returns whether the
   * checkpoint is ahead, so its member may vouch for catching up.
   */
  async noteCheckpoint(checkpoint) {
    if (this.stopController.signal.aborted || !this.machineKey || !checkpointValid(checkpoint, { projectId: this.manifest.workspaceId, hub: this.machineKey.machineId })) return false
    let ahead = false
    await this.saveHubState(state => {
      const { waiting, seen } = state
      ahead = aheadOf(checkpoint, waiting?.since ?? this.hubPosition())
      if (!ahead) return state
      const position = { starts: checkpoint.starts, run: checkpoint.run, records: checkpoint.records }
      const newer = !seen || position.starts > seen.starts || (position.starts === seen.starts && position.records > seen.records)
      // Learning that we are behind fails closed even if saving fails. Serialize this decision with resume.
      this.hubState = { ...state, seen: newer ? position : seen,
        waiting: waiting ?? { reason: 'behind', detail: 'A member machine saw a later state of this hub than it holds.', since: this.hubPosition() } }
      if (!waiting) {
        this.emitStatus()
        void this.pins?.retireAll().catch(() => {})
      }
      return this.hubState
    })
    return ahead
  }

  /**
   * Leaves the waiting state: a member that saw a later state has synced its
   * membership here, or the operator confirmed nothing newer exists. The new
   * start number exceeds any this hub reached or was shown before, so its new
   * checkpoints are ahead of every older one. Returns once that is saved.
   */
  async resumeHub(by) {
    requireValue(this.role === 'hub', 'Only a hub waits after a restore', 'HUB_REQUIRED')
    requireValue(this.initialized && !this.stopController.signal.aborted, 'The local service is not ready', 'LOCAL_SERVICE_UNAVAILABLE')
    await this.saveHubState(state => {
      requireValue(!this.stopController.signal.aborted, 'The local service is not ready', 'LOCAL_SERVICE_UNAVAILABLE')
      if (!state.waiting) return state
      return { ...state, starts: Math.max(state.starts, state.seen?.starts ?? 0) + 1, run: newRun(), waiting: null, resumedBy: by }
    })
    this.hubPublisher?.schedule()
    this.emitStatus()
    return this.hubStatus()
  }

  hubStatus() {
    if (this.role !== 'hub' || !this.hubState) return null
    return { waiting: Boolean(this.hubState.waiting), ...(this.hubState.waiting ? { reason: this.hubState.waiting.reason, detail: this.hubState.waiting.detail } : {}),
      starts: this.hubState.starts, ...(this.hubState.resumedBy ? { resumedBy: this.hubState.resumedBy } : {}) }
  }

  /** Records offered by another machine: valid ones join the store; the document gets them at the next harvest. */
  admitRecords(records) {
    if (!Array.isArray(records) || !records.length || this.stopController.signal.aborted) return { accepted: [], refused: [] }
    const result = this.records.admit(records)
    if (result.accepted.length) {
      this.emit('membership')
      if (this.initialized) this.scheduleHarvest()
    }
    return result
  }

  status() {
    const heads = this.workspace ? getHeads(this.workspace.handle.doc()) : []
    const persisted = this.repo?.persistedHeads.get(this.workspace?.handle.documentId) ?? []
    const savedLocally = this.initialized && sameHeads(heads, persisted)
    // The signature document is saved in the background; the hub's acknowledgement covers it with the board.
    const signatureHeads = this.workspace?.signatures ? getHeads(this.workspace.signatures.doc()) : null
    const signaturesUnacknowledged = Boolean(signatureHeads) && !sameHeads(signatureHeads, this.acknowledgedSignatureHeads)
    return {
      role: this.role, workspaceId: this.manifest?.workspaceId ?? null,
      heads,
      replicaId: this.manifest?.replicaId ?? null, savedLocally,
      hubConnected: this.role === 'hub' || this.adapter?.state === 'connected',
      syncPending: !savedLocally || (this.role === 'replica' && (!sameHeads(heads, this.acknowledgedHeads) || signaturesUnacknowledged)),
      ...(signatureHeads ? { signatures: { heads: signatureHeads,
        savedLocally: this.initialized && sameHeads(signatureHeads, this.repo.persistedHeads.get(this.workspace.signatures.documentId) ?? []),
        ...(this.role === 'replica' ? { acknowledgedHeads: this.acknowledgedSignatureHeads } : {}) } } : {}),
      ...(this.attribution ? { attribution: this.attributionSummary() } : {}),
      lastSyncedAt: this.lastSyncedAt ?? null,
      storageError: this.repo?.storageError?.message ?? null, syncError: this.lastSyncError,
      acknowledgementError: this.acknowledgementError, recordStoreError: this.recordStoreError,
      // Native sync the guard refused to serialize: local edits stay saved, and automatic catch-up waits (#306).
      catchUp: { blocked: this.repo?.syncGuard.blocked() ?? [] },
      ...(this.role === 'replica' ? { hubRefusal: this.hubRefusal, removalDeclined: this.removalDeclinedStatus(), proofTooLarge: this.proofTooLargeStatus(),
        ...(this.firstDownloadStatus ? { firstDownload: this.firstDownloadStatus } : {}) }
        : { hub: this.hubStatus(), duplicateMachines: this.duplicateMachines, syncPeers: this.syncPeers }),
    }
  }

  removalDeclinedStatus() {
    if (!this.removalDeclined) return null
    const { since, offers, reason } = this.removalDeclined
    return { since: new Date(since).toISOString(), offers, reason, nextCheckAt: this.nextHubCheck() }
  }

  proofTooLargeStatus() {
    return this.proofTooLarge && { ...this.proofTooLarge, nextCheckAt: this.nextHubCheck() }
  }

  /** When the sync socket next asks a held hub. */
  nextHubCheck() {
    return this.hubHold ? new Date(this.hubHold.nextCheckAt).toISOString() : null
  }

  /**
   * Stores the document's new valid membership records, then writes every
   * stored record the document lacks back into it, so a record removed from
   * the document still counts and reaches other peers again. Refused records
   * are not stored; they are reported until this runtime stops.
   */
  harvestRecords() {
    const doc = this.workspace.handle.doc()
    const map = isMap(doc.membership) ? plain(doc.membership) : {}
    // Admission depends only on the records offered and the store, which only grows: unchanged inputs change nothing.
    const bounded = Object.fromEntries(Object.entries(map).filter(([, record]) => recordLimits(record).valid))
    const seen = `${this.records.size}:${canonical(bounded)}`
    if (seen === this.harvested && Object.keys(bounded).length === Object.keys(map).length) return
    const { accepted, refused } = this.records.admit(Object.values(map))
    if (accepted.length) this.emit('membership')
    for (const record of accepted) this.notStored.delete(canonical(record))
    for (const { record, reason } of refused) {
      const key = recordLimits(record).valid ? canonical(record) : JSON.stringify([record?.recordId, reason])
      this.notStored.delete(key)
      this.notStored.set(key, { recordId: typeof record?.recordId === 'string' ? record.recordId : null, reason })
      if (this.notStored.size > NOT_STORED_LIMIT) this.notStored.delete(this.notStored.keys().next().value)
    }
    const missing = this.records.all().filter(record => canonical(bounded[record.recordId] ?? null) !== canonical(record))
    if (missing.length) this.boardChange(doc => {
      if (!isMap(doc.membership)) doc.membership = {}
      for (const record of missing) doc.membership[record.recordId] = storageValue(record)
    })
    else this.harvested = seen
  }

  /** Retain the enrollment pin even when a signed note suspends the route. */
  checkHubRoute() {
    if (this.expectedHubId) this.hubNotes?.checkRoute(this.expectedHubId)
  }

  /** Harvests after document changes, whether local or received by sync; a burst of changes needs one pass. */
  scheduleHarvest({ hubNotes = false } = {}) {
    if (hubNotes) this.notesDirty = true
    if (this.harvestQueued || this.stopController.signal.aborted) return
    this.harvestQueued = true
    this.harvests = this.harvests.then(() => {
      this.harvestQueued = false
      if (this.stopController.signal.aborted) return
      const previous = this.recordStoreError
      try {
        this.harvestRecords()
        if (this.notesDirty) {
          this.hubNotes.reconcile()
          this.notesDirty = false
          this.hubRoutes?.schedule()
          this.hubPublisher?.schedule()
          try { this.checkHubRoute() } catch (error) {
            this.hubSession.reset()
            if (this.adapter?.child) this.adapter.retry(this.adapter.generation, error)
          }
        }
        this.recordStoreError = null
      } catch (error) {
        this.recordStoreError = error.message
      }
      if (this.recordStoreError !== previous) this.emitStatus()
    })
  }

  membership() {
    requireValue(this.initialized && !this.stopController.signal.aborted, 'The local service is not ready', 'LOCAL_SERVICE_UNAVAILABLE')
    return { ...this.records.membership(), storedRecords: this.records.size, notStored: [...this.notStored.values()],
      ...(this.role === 'replica' ? { hubRefusal: this.hubRefusal } : {}) }
  }

  /** Admit the local machine's signed offer on the same queue as other record changes. A retry
   * after a failed document save reuses the saved number and flushes the repaired slot again. */
  publishHubNote(note) {
    requireValue(this.initialized && !this.stopController.signal.aborted, 'The local service is not ready', 'LOCAL_SERVICE_UNAVAILABLE')
    requireValue(this.role === 'hub' && this.hubNotes && note?.signer === this.machineKey.machineId,
      'Only the hosting machine can publish its own hub note', 'HUB_REQUIRED')
    const result = this.workspace.queue.then(async () => {
      requireValue(!this.stopController.signal.aborted, 'The local service is stopping', 'LOCAL_SERVICE_UNAVAILABLE')
      requireValue(!this.hubState.waiting, 'Reconcile this restored hub before publishing a note', 'HUB_WAITING')
      this.hubNotes.reconcile()
      const current = this.records.hubNotes.get(note.signer)
      requireValue(!current.length || note.number > current[0].number || current.some(saved => canonical(saved) === canonical(note)),
        'A different hub note already has this number or a higher one', 'HUB_NOTE_SUPERSEDED')
      const { reason } = this.records.hubNotes.admit(note)
      requireValue(!reason, reason, 'RECORD_REFUSED')
      this.hubNotes.reconcile()
      await this.repo.flush(this.workspace.documents())
      this.hubPublisher.published()
      return note
    })
    this.workspace.queue = result.catch(() => {})
    return result
  }

  /**
   * The hub's gate: the one path by which a new membership record enters.
   * Each record must pass maySign against the current membership plus the
   * records before it in the batch, so an approval can admit a machine and
   * carry that machine's own agent label. A removed machine, or a signer who
   * no longer holds the role a record needs, is refused (enforced from
   * arrival). History received by sync is harvested without this check. The
   * batch is checked as a whole before any record is saved; its records are
   * then saved in the grow-only store, written into the document, and the
   * call returns only after the
   * document is flushed to disk. A record already stored is accepted again,
   * so a retried request is idempotent. It joins the operation queue, which
   * shutdown drains before closing the repository.
   */
  addRecords(records) {
    requireValue(this.initialized && !this.stopController.signal.aborted, 'The local service is not ready', 'LOCAL_SERVICE_UNAVAILABLE')
    requireValue(this.role === 'hub', 'New membership records enter through the hub', 'HUB_REQUIRED')
    requireValue(Array.isArray(records) && records.length > 0 && records.length <= 16, 'Supply one to sixteen membership records')
    const result = this.workspace.queue.then(() => this.gateRecords(records))
    this.workspace.queue = result.catch(() => {})
    return result
  }

  async gateRecords(records) {
    requireValue(!this.stopController.signal.aborted, 'The local service is not ready', 'LOCAL_SERVICE_UNAVAILABLE')
    const fresh = []
    for (const record of records) {
      const limits = recordLimits(record)
      requireValue(limits.valid, limits.reason, 'RECORD_REFUSED')
      if (canonical(this.records.get(record?.recordId) ?? null) === canonical(record)) continue
      const membership = fresh.length ? computeMembership([...this.records.all(), ...fresh], { projectId: this.manifest.workspaceId }) : this.records.membership()
      requireValue(maySign(membership, record), isMember(membership, record?.signer)
        ? 'The signing machine’s current role does not allow this record'
        : 'The signing machine is not a current member of this project; removed machines cannot add records', 'RECORD_REFUSED')
      fresh.push(record)
    }
    if (fresh.length) {
      const { refused } = this.records.admit(fresh)
      requireValue(!refused.length, refused[0]?.reason, 'RECORD_REFUSED')
      this.emit('membership')
    }
    const map = isMap(this.workspace.handle.doc().membership) ? plain(this.workspace.handle.doc().membership) : {}
    const missing = records.filter(record => canonical(ownValue(map, record.recordId) ?? null) !== canonical(record))
    if (missing.length) this.boardChange(doc => {
      if (!isMap(doc.membership)) doc.membership = {}
      for (const entry of missing) doc.membership[entry.recordId] = storageValue(entry)
    })
    try {
      await this.repo.flush([this.workspace.handle.documentId])
      this.attribution?.confirmOwn()
    } catch (error) {
      throw new OperationError('STORAGE_FAILED', 'Local persistence of the membership records was not confirmed. Retry the same request.', { cause: error.message })
    }
    return { recordIds: records.map(record => record.recordId), membership: this.membership() }
  }

  emitStatus() {
    if (this.initialized) this.emit('status', this.status())
  }

  scheduleSync(delay = 30) {
    if (!this.initialized || this.role !== 'replica' || this.stopController.signal.aborted || this.localRemoval() || this.hubHold) return
    clearTimeout(this.syncTimer)
    this.syncTimer = setTimeout(() => { void this.synchronizeAcknowledgement() }, delay)
  }

  async synchronizeAcknowledgement() {
    if (this.syncing || this.stopController.signal.aborted || this.localRemoval() || this.hubHold) return
    this.syncing = true
    try {
      const { signatures } = this.workspace
      // Every signature this machine made is written into the signature document first, so the signature heads it
      // asks the hub to hold contain each one: an acknowledgement then covers a signature for every change this
      // machine made in the acknowledged board heads. Until then nothing is requested and the sync stays pending.
      if (this.attribution) this.attribution.guard('outbox', () => this.attribution.flushOutbox())
      // The pair this request is about, captured in the same step that found the outbox empty: every change this
      // machine made in these board heads has its signature in these signature heads. A change made during the save
      // below is in neither, and is asked about next time.
      const requestedHeads = getHeads(this.workspace.handle.doc())
      const requestedSignatureHeads = signatures ? getHeads(signatures.doc()) : null
      const local = this.status()
      // The decisions are in ackStep (lib/ack-step.js): this loop performs each action it returns and feeds back what
      // it observed. Only the two saves and the request wait; everything from a reply to the next save, and from that
      // save to the record, runs in one synchronous step, as before the split. The hub session and route are checked
      // after the reply, and again after the save that follows one.
      let session
      const observe = () => {
        const current = session === this.hubSession
        if (current) this.checkHubRoute()
        return { current, removed: current && this.localRemoval() }
      }
      let step = ackStep(ACK_IDLE, { type: 'begin', heads: requestedHeads, signatureHeads: requestedSignatureHeads,
        savedLocally: local.savedLocally && !(signatures && !local.signatures.savedLocally), signaturesUnwritten: Boolean(this.attribution?.unwritten) })
      for (;;) {
        let event = null
        for (const action of step.actions) {
          if (action.type === 'done') {
            if (action.clearError) this.acknowledgementError = null
            return
          } else if (action.type === 'save') {
            await this.repo.flush(this.workspace.documents())
            event = { type: 'saved' }
          } else if (action.type === 'request') {
            session = this.hubSession
            const receipt = await this.requestHub(AUTOMERGE_PATHS.syncAck, {
              method: 'POST', body: { workspaceId: this.manifest.workspaceId, heads: action.heads, ...(signatures ? { signatureHeads: action.signatureHeads } : {}) },
            })
            event = { type: 'receipt', receipt, ...observe() }
          } else if (action.type === 'check') {
            // hasHeads throws on a malformed head, so the board is checked only while its heads have not moved, as before.
            const doc = this.workspace.handle.doc()
            const signaturesHeld = !signatures || hasHeads(signatures.doc(), action.hubSignatureHeads)
            const heads = getHeads(doc)
            event = { type: 'held', heads, board: sameHeads(heads, requestedHeads) && hasHeads(doc, action.hubHeads), signatures: signaturesHeld }
          } else if (action.type === 'persist') {
            await this.repo.flush(this.workspace.documents())
            event = { type: 'persisted', ...observe(), heads: getHeads(this.workspace.handle.doc()), signatureHeads: signatures ? getHeads(signatures.doc()) : null }
          } else if (action.type === 'record') {
            this.acknowledgedHeads = action.heads
            if (signatures) this.acknowledgedSignatureHeads = action.signatureHeads
            this.lastSyncedAt = new Date().toISOString()
          } else throw new TypeError(`Unknown acknowledgement action ${action.type}`)
        }
        step = ackStep(step.state, event)
      }
    } catch (error) {
      if (!this.stopController.signal.aborted) this.acknowledgementError = error.message
    } finally {
      this.syncing = false
      this.emitStatus()
      const delay = ackRetryDelay({ pending: this.status().syncPending, again: this.syncAgain, error: this.acknowledgementError, retryMs: this.retryMs })
      this.syncAgain = false
      if (delay !== null) this.scheduleSync(delay)
    }
  }

  async execute(request) {
    requireValue(this.initialized && !this.stopController.signal.aborted, 'The local service is not ready', 'LOCAL_SERVICE_UNAVAILABLE')
    requireValue(this.role === 'hub' || request.type !== 'actor.register', 'Register new Actors on the hub', 'HUB_REQUIRED')
    const receipt = await this.workspace.execute(request)
    const status = this.status()
    return { ...receipt, syncPending: status.syncPending, status }
  }

  async acknowledge(workspaceId, heads, signatureHeads = null) {
    requireValue(this.role === 'hub', 'Only the hub can acknowledge synchronization', 'HUB_REQUIRED')
    requireValue(workspaceId === this.manifest.workspaceId, 'Workspace identity does not match this hub', 'WORKSPACE_MISMATCH')
    const valid = value => Array.isArray(value) && value.every(head => typeof head === 'string' && /^[a-f0-9]{64}$/.test(head))
    requireValue(valid(heads) && (signatureHeads === null || valid(signatureHeads)), 'Supply Automerge heads')
    return this.workspace.acknowledge(heads, signatureHeads)
  }

  /** The hub's verdict on changes a member machine holds no valid signature for (ChangeAttribution.answer). */
  attributionStates(workspaceId, hashes) {
    requireValue(this.initialized && !this.stopController.signal.aborted, 'The local service is not ready', 'LOCAL_SERVICE_UNAVAILABLE')
    requireValue(this.role === 'hub' && this.attribution, 'Only a hub with a machine key answers for signatures', 'HUB_REQUIRED')
    requireValue(workspaceId === this.manifest.workspaceId, 'Workspace identity does not match this hub', 'WORKSPACE_MISMATCH')
    requireValue(Array.isArray(hashes) && hashes.length <= 500, 'Supply at most 500 change hashes')
    return this.attribution.answer(hashes)
  }

  attributionSummary() {
    const { equivocations, ...counts } = this.attribution.summary()
    return { ...counts, equivocations: equivocations.length }
  }

  async prepareDelivery(actor) {
    requireValue(this.initialized && !this.stopController.signal.aborted, 'The local service is not ready', 'LOCAL_SERVICE_UNAVAILABLE')
    requireValue(this.role === 'hub', 'New deliveries require the hub', 'HUB_REQUIRED')
    // Read from the readable board, so a top-level map holding a value of the wrong kind reads as empty.
    const { view: doc } = this.workspace.readable()
    const actorId = actor ? resolveActor(doc, actor).id : null
    await this.repo.flush([this.workspace.handle.documentId])
    this.deliveryLedger.reconcile(storedRecords(doc, 'mention', 'mentions').map(([, mention]) => mention), activeMentions(doc).map(mention => mention.id))
    return actorId
  }

  // A replica's delivery leases come from the hub through its client (lib/client-proxy.js), which signs the request.
  async claimDelivery({ actorId, requestId, ttlMs }) {
    requireValue(actorId, 'Supply a delivery Actor', 'ACTOR_REQUIRED')
    const recipient = await this.prepareDelivery(actorId)
    return this.deliveryLedger.claim(recipient, requestId, ttlMs)
  }

  async acknowledgeDelivery({ actorId, mentionId, claimToken }) {
    requireValue(actorId, 'Supply a delivery Actor', 'ACTOR_REQUIRED')
    const recipient = await this.prepareDelivery(actorId)
    return this.deliveryLedger.acknowledge(recipient, mentionId, claimToken)
  }

  async releaseDelivery({ actorId, mentionId, claimToken }) {
    requireValue(actorId, 'Supply a delivery Actor', 'ACTOR_REQUIRED')
    const recipient = await this.prepareDelivery(actorId)
    return this.deliveryLedger.release(recipient, mentionId, claimToken)
  }

  async pendingDeliveries(actorId) {
    return { mentions: this.deliveryLedger.pending(await this.prepareDelivery(actorId)) }
  }

  get docHandle() { return this.workspace?.handle }

  /** The current board, with either the full history or the bounded browser view. */
  getDoc({ paged = false } = {}) {
    const index = paged ? this.activityProjection() : null
    const snapshot = paged ? this.pagedSnapshot() : this.workspace.snapshot()
    const page = index ? this.readActivity(() => index.page({ continuation: false }), EMPTY_ACTIVITY) : null
    const doc = { ...snapshot, activity: page?.entries ?? this.activity() }
    if (this.attribution) {
      const roots = doc.unreadable.filter(item => item.kind === 'root')
      const authorship = index ? this.indexedAuthorship(roots) : null
      doc.attribution = this.attributionView(index, authorship)
      if (roots.length) {
        const byChange = index ? null : this.entriesByChange()
        doc.unreadable = doc.unreadable.map(item => {
          if (item.kind !== 'root') return item
          if (!index) return { ...item, writers: this.rootWriters(item.id, byChange) }
          const writers = ownValue(authorship?.roots, item.id) ?? null
          const status = writers === null ? 'unknown' : doc.attribution.authorshipStatus
          return { ...item, writers, ...(status ? { authorshipStatus: status } : {}) }
        })
      }
    }
    if (page) {
      // Reading authorship can discover damage and invalidate the cut read above.
      if (!index.published) doc.activity = EMPTY_ACTIVITY.entries
      doc.activityPage = { total: index.published ? page.total : 0, version: index.version,
        refreshing: Boolean(this.attribution?.activityStale || !index.published || index.updating || index.dirty.size) }
    }
    return doc
  }

  pagedSnapshot() {
    const heads = getHeads(this.workspace.handle.doc())
    const saved = sameHeads(heads, this.repo.persistedHeads.get(this.workspace.handle.documentId))
    const published = this.activityIndex.published
    if (!this.boardMemo || !sameHeads(heads, this.boardMemo.heads) || saved !== this.boardMemo.saved || published !== this.boardMemo.published) {
      let indexFault = false
      const records = this.boardMemo && this.recordsWrittenSince(this.boardMemo.heads)
      const snapshot = this.workspace.snapshot({ paged: true, since: records && { snapshot: this.boardMemo.snapshot, records }, issues: doc => {
        const keys = this.readOperationIndex(doc, saved, () => this.activityIndex.issueKeys(doc))
        indexFault = keys === undefined
        return issueLinkIndex(doc, keys ?? undefined)
      } })
      if (!indexFault) {
        // Damage found by this read may have unpublished the index.
        this.boardMemo = { heads, saved, published: this.activityIndex.published, snapshot }
      }
      return snapshot
    }
    return this.boardMemo.snapshot
  }

  /**
   * The records written by the changes the board gained since `heads`, or null when their entries do not name them
   * all: a change of any other kind than one plain operation, one not derived yet or that cannot be read, or more
   * than a few. The caller then reads the whole board, which needs no entry.
   */
  recordsWrittenSince(heads) {
    const doc = this.workspace.handle.doc()
    if (!hasHeads(doc, heads)) return null
    const changes = getChangesMetaSince(doc, heads)
    if (changes.length > MAX_REUSE_CHANGES) return null
    const log = this.attribution?.log ?? this.changeLog, records = new WrittenRecords()
    try {
      for (const { hash } of changes) {
        const entry = log.entries.get(hash)
        if (!isPlainOperation(entry) || !records.addEntry(entry)) return null
      }
    } catch (error) {
      this.attribution?.fail('board-reuse', error)
      return null
    }
    return records
  }

  /**
   * One page of an Actor's assigned tasks or open to-dos (lib/work-read.js), without building the board snapshot.
   * Issue links come from the operation index when it covers the saved board, and from every operation otherwise.
   */
  readWork(query) {
    const handle = this.workspace.handle
    return readWork(this.workspace, query, { issues: doc => {
      const saved = sameHeads(getHeads(handle.doc()), this.repo.persistedHeads.get(handle.documentId))
      const keys = this.readOperationIndex(doc, saved, () => this.activityIndex.issueKeys(doc))
      return { byTask: issueLinkIndex(doc, keys ?? undefined), indexed: Boolean(keys) }
    } })
  }

  /**
   * The part of the board one list prints (lib/board-part.js), as getDoc() shows it at the same heads, without
   * building the rest. `activity` holds the entries `subject` (a record ID), `performer` (an Actor ID) and `type`
   * name, at most `limit`, newest first.
   */
  async partOfDoc({ part, subject, performer, type, limit }) {
    requireValue(typeof part === 'string' && Object.hasOwn(BOARD_PARTS, part), `Choose part=${Object.keys(BOARD_PARTS).join(', ')}`)
    requireValue(limit === undefined || (Number.isInteger(Number(limit)) && Number(limit) > 0), 'Supply a positive limit')
    if (part === 'review') return { part, ...await this.reviewPart() }
    if (part !== 'activity') return { part, ...this.listPart(part) }
    const index = await this.currentActivityIndex()
    // From here to the end nothing else runs, so the entries, the names and the heads are of one board.
    let activity = null
    if (index) {
      const query = { subject, actor: performer, type, ...(performer ? { kind: 'operation' } : {}), limit: Number.isSafeInteger(Number(limit)) ? Number(limit) : -1, continuation: false }
      try { activity = this.readActivity(() => index.page(query).entries, null) } catch { /* Every entry is read below instead. */ }
    }
    if (!activity) {
      const names = ({ kind, shows }) => kind === 'operation' && (shows?.taskId === subject || (Array.isArray(shows?.recordIds) && shows.recordIds.includes(subject)))
      activity = this.everyEntry().filter(entry => (!subject || names(entry)) && (!performer || entry.actorId === performer) && (!type || entry.shows?.type === type))
        .slice(0, limit === undefined ? undefined : Number(limit))
    }
    const titles = new Set(activity.map(entry => entry.shows?.taskId))
    return { part, ...this.workspace.snapshot({ maps: BOARD_PARTS.activity, titles }), activity,
      ...(this.attribution ? { attribution: { machines: this.signingMachines() } } : {}) }
  }

  /**
   * Every Activity entry, for a read the index cannot answer. Reading a damaged stored entry leaves it out and queues
   * its change to be derived again (ChangeAttribution.activityFailure()), so a few such changes are derived here and the
   * entries read again. A start without a usable index can leave thousands: those are derived in the background, and
   * until then this holds what is derived so far, as the whole board does.
   */
  everyEntry() {
    const entries = this.activity(), log = this.attribution?.log
    if (!log || log.complete || log.pendingOps > log.opsPerSlice) return entries
    this.attribution.guard('derive', () => log.slice({ ms: Infinity }))
    return this.activity()
  }

  /**
   * What `pardner client review` prints from (lib/client-review.js), as getDoc() has it at the same heads: the changes
   * that need review or have waited long for a signature, the entries they name, and what those entries show.
   */
  async reviewPart() {
    const { attribution } = this, maps = BOARD_PARTS.review
    // The standalone service checks no signatures, so it has nothing to review.
    if (!attribution) return { ...this.workspace.snapshot({ maps }), activity: [] }
    const index = await this.currentActivityIndex()
    // From here to the end nothing else runs, so the entries, the names, the counts and the heads are of one board.
    const entries = (index && this.indexedReview(index)) ?? this.everyEntry()
    const review = attribution.review(entries), waiting = attribution.waiting(entries)
    const named = new Set([...review, ...waiting].map(item => item.entry))
    const activity = entries.filter(entry => named.has(entry.id))
    return { ...this.workspace.snapshot({ maps, titles: new Set(activity.map(entry => entry.shows?.taskId)) }), activity,
      attribution: { machines: this.signingMachines(), review, waiting,
        summary: { ...attribution.summary(), review: review.length, waiting: waiting.length, notDerived: attribution.log.remaining } } }
  }

  /**
   * The entries to review as the Activity index holds them, or null when it cannot be read or may lack one: an entry
   * left out would hide a change nobody vouches for. So the index must agree with what is known without it: how many
   * entries it published, and how many changes are unattributed, by a removed machine or long waiting. A signed change
   * listed only for a flag is in none of these, so each entry must also say itself what its row is marked for.
   */
  indexedReview(index) {
    return this.readActivity(() => {
      const { entries, total } = index.page({ show: 'review', limit: -1, continuation: false })
      const { unattributed, removed, overdue } = this.attribution.summary()
      const unconfirmed = new Set(entries.flatMap(entry => entry.changes)
        .filter(change => ['unattributed', 'removed'].includes(change.state) || change.overdue).map(change => change.hash))
      const whole = total === entries.length && index.countRows.get(...index.cut()).total === index.total
        && unconfirmed.size === unattributed + removed + overdue && index.reviewMarksHold()
      return whole ? entries : null
    }, null)
  }

  /** Kept until the board changes, so many agents that ask for one list at once have it read once. */
  listPart(part) {
    const handle = this.workspace.handle, heads = getHeads(handle.doc())
    if (!this.partMemo || !sameHeads(heads, this.partMemo.heads)) this.partMemo = { heads, parts: {} }
    return this.partMemo.parts[part] ??= this.workspace.snapshot({ maps: BOARD_PARTS[part], issues: doc => {
      const saved = sameHeads(heads, this.repo.persistedHeads.get(handle.documentId))
      return issueLinkIndex(doc, this.readOperationIndex(doc, saved, () => this.activityIndex.issueKeys(doc)) ?? undefined)
    } })
  }

  /**
   * The Activity index once it holds every change on the board, or null when the caller must read every entry
   * (activity()). An edit is indexed just after it is saved, so that is waited for, briefly; a rebuild is not.
   */
  async currentActivityIndex() {
    const index = this.activityProjection(), log = this.attribution?.log ?? this.changeLog
    const usable = () => index.published && index.valid
    const behind = () => index.updating || index.dirty.size > 0 || !log.complete
    const until = performance.now() + ACTIVITY_WAIT_MS
    while (usable() && behind() && performance.now() < until && !this.stopController.signal.aborted) await delay(ACTIVITY_POLL_MS)
    return usable() && !behind() ? index : null
  }

  activityProjection() {
    if (!this.attribution) {
      this.standaloneActivityRequested = true
      this.scheduleStandaloneActivity()
    }
    return this.activityIndex
  }

  scheduleStandaloneActivity(delay = 0) {
    const index = this.activityIndex
    if (!this.standaloneActivityRequested || this.standaloneActivityTimer || this.stopController.signal.aborted ||
        index.updating || !this.changeLog.complete || (index.valid && !index.dirty.size)) return
    this.standaloneActivityTimer = setTimeout(async () => {
      this.standaloneActivityTimer = null
      if (this.stopController.signal.aborted || !this.changeLog.complete) return
      try {
        const published = await index.update(this.changeLog, { stateOf: () => ({ state: 'unchecked' }) }, () => null)
        this.standaloneActivityRetryDelay = 0
        if (published && this.initialized) this.emit('attribution')
        this.scheduleStandaloneActivity()
      } catch (error) {
        this.changeLogError = error.message
        this.standaloneActivityRetryDelay = Math.min(30_000, (this.standaloneActivityRetryDelay || 500) * 2)
        this.scheduleStandaloneActivity(this.standaloneActivityRetryDelay)
      }
    }, delay)
    this.standaloneActivityTimer.unref()
  }

  activityPage(query = {}) {
    const index = query.cursor && this.activityIndex ? this.activityIndex : this.activityProjection()
    const page = this.readActivity(() => index.page(query), EMPTY_ACTIVITY)
    if (query.cursor && page.refreshing) throw new OperationError('ACTIVITY_CURSOR_EXPIRED', 'Activity is being rebuilt. Reload Activity to continue.')
    return page
  }

  readActivity(read, fallback) {
    try { return read() } catch (error) {
      if (!this.attribution || error.code === 'ACTIVITY_CURSOR_EXPIRED') throw error
      this.attribution.activityFailure(error)
      this.boardMemo = null
      return fallback
    }
  }

  indexOperationKeys(doc) {
    const raw = this.workspace.handle.doc()
    const heads = getHeads(raw).sort()
    const log = this.attribution?.log ?? this.changeLog
    return this.activityIndex.updateOperationKeys(doc, heads, before => {
      if (!hasHeads(raw, before)) return null
      const keys = new Set()
      for (const { hash } of getChangesMetaSince(raw, before)) {
        const entry = log.entries.get(hash)
        // A non-standard write can alter an existing operation's contents or
        // the operations map itself. Rebuild the keys from the current board.
        if (entry?.kind !== 'operation' || entry.unusual) return null
        keys.add(entry.key)
      }
      return keys
    })
  }

  readOperationIndex(doc, saved, read) {
    // The current board can contain acknowledged operations ahead of the last indexed heads.
    // On a pending save, use the replica reader without doing index maintenance on the read path.
    return saved ? this.readCurrentOperationIndex(doc, read) : null
  }

  /**
   * `read()` with the operation index brought up to `doc`, saved or not: null when the index can't stand in for the
   * board, undefined when it failed. An agent often reads its task while another's save is still going to disk, so a
   * read of one record does not wait for that. The index names the heads it was read at: if a crash loses a save it
   * already covers, the board does not hold those heads and the next read builds it again.
   */
  readCurrentOperationIndex(doc, read) {
    try {
      return this.indexOperationKeys(doc) ? read() : null
    } catch (error) {
      this.attribution?.fail('operation-index', error)
      // The fallback is usable now, and a later read at the same heads should retry the index.
      return undefined
    }
  }

  taskContext(taskId, actorId, paged) {
    // Only the browser reads Activity here: asking for it starts background work on a standalone service.
    const index = paged ? this.activityProjection() : this.activityIndex
    const context = this.workspace.taskContext(taskId, actorId, doc => this.readCurrentOperationIndex(doc, () => {
      const { evidenceKeys, integrityKeys } = index.taskKeys(doc, taskId)
      return { historyKeys: paged ? evidenceKeys : index.recordKeys(doc, taskId), integrityKeys, issues: issueLinkIndex(doc, index.issueKeys(doc)) }
    }), !paged)
    return paged ? { ...context, revisionActivity: this.revisionActivity(context.revisions, index) } : context
  }

  /** A vein or goal with, on the bounded browser view, the Activity entries of the operations that wrote its fields. */
  recordContext(kind, id, paged) {
    const context = this.workspace[`${kind}Context`](id, doc => this.readCurrentOperationIndex(doc, () => this.activityIndex.recordKeys(doc, id)))
    return paged ? { ...context, revisionActivity: this.revisionActivity(context.revisions) } : context
  }

  /** The indexed entries for each operation named in `revisions`, or null while the index is not published. */
  revisionActivity(revisions, index = this.activityProjection()) {
    const revisionIds = [...new Set(Object.values(revisions).flat())]
    return index.published ? this.readActivity(() => index.operationEntries(revisionIds), null) : null
  }

  /**
   * The changes that wrote what top-level key `key` holds now (each concurrent value), each described with its own
   * verdict and entry; for a key that holds nothing, every change that wrote or deleted it outside the board's creation.
   */
  rootWriters(key, entries = this.entriesByChange(), index = null) {
    const doc = this.workspace.handle.doc()
    const hashes = new Set()
    for (const full of getBackend(doc).getAll('_root', key)) {
      const made = this.attribution.changeOfOp(full.length === 2 ? full[1] : full[2])
      if (made) hashes.add(made)
    }
    if (!hashes.size) {
      if (index) for (const hash of index.rootWriterHashes(key)) hashes.add(hash)
      else for (const [hash, entry] of this.attribution.log.entries) if ((entry.unusual?.root ?? []).some(write => write.key === key)) hashes.add(hash)
    }
    return [...hashes].sort().map(hash => this.describeWriter({ hash, entry: index ? index.writerEntry(hash) : entries.get(hash) ?? null }))
  }

  /** The Activity entry each change is shown in, by change hash. */
  entriesByChange() {
    const entries = new Map()
    for (const entry of this.attribution.activity()) for (const change of entry.changes) entries.set(change.hash, entry)
    return entries
  }

  /**
   * A change that wrote something on the board now, with its own verdict, and whether its entry is confirmed: a note
   * built on it says only what that change's review state and signer support (review is null while the change's entry
   * is not derived yet).
   */
  describeWriter({ hash, entry }) {
    const verdict = entry?.changes.find(change => change.hash === hash)
    return { change: hash, entry: entry?.id ?? null, kind: entry?.kind ?? null,
      actorId: entry?.kind === 'operation' ? entry.event.actorId : null, type: entry?.kind === 'operation' ? entry.event.type : null,
      ...this.attribution.stateOf(hash), review: entry ? entry.review : null, flags: Object.keys(entry?.flags ?? {}).sort(),
      ...(verdict?.actorMismatch ? { actorMismatch: true } : {}) }
  }

  /** Activity entries, newest first; the standalone service checks no signatures, so its changes are `unchecked`. */
  activity() {
    if (this.attribution) return this.attribution.activity()
    const log = this.changeLog
    if (this.standaloneActivity?.version !== log.version) {
      this.standaloneActivity = { version: log.version, value: activityView({ entries: log.entries.values(), stateOf: () => ({ state: 'unchecked' }) }) }
    }
    return this.standaloneActivity.value
  }

  /** Every machine that is or was a member, by ID, with its person: what a signer line names. */
  signingMachines(membership = this.records.membership()) {
    const removed = new Set(membership.removedMachines)
    const people = new Map([...membership.people, ...(membership.formerPeople ?? [])].map(person => [person.id, person.displayName]))
    const machines = dictionary()
    for (const machine of [...membership.machines, ...(membership.formerMachines ?? [])]) {
      if (!Object.hasOwn(machines, machine.id)) machines[machine.id] = { personId: machine.personId, personName: people.get(machine.personId) ?? null, removed: removed.has(machine.id),
        ...(machine.agentsOnly ? { agentsOnly: true } : {}), ...(machine.id === this.machineKey.machineId ? { thisMachine: true } : {}) }
    }
    return machines
  }

  /**
   * Who signed what, from this replica's own checks: the signing machines and their persons, the changes that need
   * a person's review, and two views of the board's current state that name who wrote it without a signer line: for
   * each comment marked deleted, the changes that marked it; and each comment whose record or current text was
   * written by a change other than its recorded author's own signed operation on it.
   */
  attributionView(index, authorship) {
    const membership = this.records.membership()
    const people = new Map([...membership.people, ...(membership.formerPeople ?? [])].map(person => [person.id, person.displayName]))
    const machines = this.signingMachines(membership)
    const review = index ? null : this.attribution.review()
    // Changes that have waited long for a signature, listed beside the review as pending, never flagged.
    const waiting = index ? null : this.attribution.waiting()
    // The memo can lag if Activity published a new cut while nobody was reading the board.
    const publishedCounts = index?.published ? this.readActivity(() => index.counts(), null) : null
    const counts = publishedCounts ?? authorship?.counts
    const writers = index ? authorship?.writers : this.currentWriters()
    const refreshing = index && this.attribution.activityStale
    const earlierAuthorship = index && authorship && authorship.generation < index.generation
    let authorshipStatus
    if (index && !authorship) authorshipStatus = 'unknown'
    else if (earlierAuthorship) authorshipStatus = 'earlier'
    else if (refreshing) authorshipStatus = 'stale'
    const summary = this.attribution.summary()
    return {
      machineId: this.machineKey.machineId, hubMachineId: this.hubMachine(), machines, people: Object.fromEntries(people),
      // Each person's human Actor, so a membership record can be filed under the person whose machine signed it.
      personActors: Object.fromEntries([...people.keys()].map(personId => [personId, humanActor(personId)])),
      ...writers, ...(index ? {} : { review, waiting }),
      ...(authorshipStatus ? { authorshipStatus } : {}),
      summary: { ...summary, review: counts?.review ?? review?.length ?? null, waiting: counts?.waiting ?? waiting?.length ?? null, notDerived: this.attribution.log.remaining,
        ...(!publishedCounts && earlierAuthorship ? { reviewFromEarlierCheck: true } : {}),
        ...(refreshing ? { activityRefreshing: true } : {}) },
    }
  }

  /**
   * The changes that wrote the current value at `doc[map][key]`, each with the Activity entry it is shown in: the
   * change that made each current value (concurrent ones included), and every change that wrote into one of those
   * values afterwards (from its derived entry).
   */
  writersOf(doc, map, key, entryFor, intoObject) {
    const container = doc[map]
    if (!isMap(container) || !Object.hasOwn(container, key)) return []
    const hashes = new Set()
    for (const value of getBackend(doc).getAll(getObjectId(container), key)) {
      const opId = value.length === 2 ? value[1] : value[2]
      const made = this.attribution.changeOfOp(opId)
      if (made) hashes.add(made)
      if (value.length === 2) for (const hash of intoObject.get(opId) ?? []) hashes.add(hash)
    }
    return [...hashes].map(hash => ({ hash, entry: entryFor(hash) ?? null }))
  }

  /**
   * The value of a top-level map key that holds object `foreign.obj`, which some change wrote into: `{ map, key, objId }`.
   * Found from the derived entry of the change that made the object (its `nested` objects), or else from where
   * Automerge placed it as of the writing change (lib/change-log.js placeOf), which a value that lost to a concurrent
   * one does not have.
   */
  holderOf({ obj, path, container }) {
    const at = typeof obj === 'string' ? obj.indexOf('@') : -1
    const made = at > 0 ? this.attribution.log.entries.get(this.attribution.changeOfOp(obj)) : null
    const counter = Number(obj?.slice(0, at))
    for (const [map, key, holder, inside] of made?.nested ?? []) if (holder === counter || inside.includes(counter)) return { map, key, objId: `${holder}${obj.slice(at)}` }
    return container && Array.isArray(path) && path.length >= 2 ? { map: path[0], key: path[1], objId: container } : null
  }

  /**
   * Current-state authorship (README, "What a signer line means"): a comment shown in a task names its recorded
   * author and no signer. Where the change that wrote the comment or its current text is not that Actor's own,
   * unflagged, signed operation on that comment, it is listed here, so the comment can say it was changed by someone
   * else; and each deleted comment lists the changes that marked it deleted, so its historical entry can say so.
   */
  indexedAuthorship(roots) {
    const index = this.activityIndex
    const memoKey = `authorship:${this.manifest.workspaceId}:${this.machineKey.machineId}`
    const readMemo = evidence => this.attribution.guard('activity-memo', () => {
      const memo = index.memo(memoKey, evidence)
      return validAuthorshipMemo(memo?.value) ? memo : null
    })
    const previous = () => {
      if (this.indexedAuthorshipMemo) return this.indexedAuthorshipMemo.value
      const saved = readMemo()
      if (!saved) return null
      const value = { ...saved.value, generation: saved.generation }
      this.indexedAuthorshipMemo = { key: null, value }
      return value
    }
    if (!index.published || this.attribution.activityStale) return previous()
    const current = canonical([index.generation, getHeads(this.workspace.handle.doc()).sort()])
    if (this.indexedAuthorshipMemo?.key === current) return this.indexedAuthorshipMemo.value
    const evidence = this.attribution.guard('activity-memo', () => this.attribution.activityEvidence())
    const saved = evidence && readMemo(evidence)
    const value = saved?.value ?? this.readActivity(() => ({
      counts: index.counts(),
      writers: this.currentWriters(index),
      roots: Object.fromEntries(roots.map(({ id }) => [id, this.rootWriters(id, null, index)])),
    }), null)
    // A derivation lookup can invalidate the projection without interrupting this read.
    if (value === null || this.attribution.activityStale) return previous()
    const snapshot = { ...value, generation: index.generation }
    this.indexedAuthorshipMemo = { key: current, value: snapshot }
    if (!saved && evidence) this.attribution.guard('activity-memo', () => index.rememberMemo(memoKey, evidence, value))
    return snapshot
  }

  currentWriters(indexed = null) {
    const doc = this.workspace.handle.doc()
    const memo = canonical(getHeads(doc)) + `:${this.attribution.version}:${this.attribution.log.version}`
    if (!indexed && this.currentWriterMemo?.key === memo) return this.currentWriterMemo.value
    // A write into an object counts against that object and against the value of a top-level map holding it (the
    // register or record it is part of), so an edit inside a register's list is an edit of that register.
    const entries = new Map(), intoObject = new Map()
    const into = (obj, hash) => { if (!obj) return; if (!intoObject.has(obj)) intoObject.set(obj, []); if (!intoObject.get(obj).includes(hash)) intoObject.get(obj).push(hash) }
    // Comments found to be their authors' own at an earlier cut and still so: neither they nor the entries of the
    // changes that wrote them were written since. A rebuilt projection, or a change that is no plain operation, clears them.
    const own = indexed && this.ownComments
    const rewritten = own && indexed.recordsSince(own.generation), written = rewritten && this.recordsWrittenSince(own.heads)
    const ownIds = new Set(written ? [...own.ids].filter(id => !written.has(id) && !rewritten.has(id)) : [])
    const rows = indexed ? indexed.flaggedWriterRows() : this.attribution.activity().flatMap(entry => entry.changes.map(change => [change.hash, entry]))
    for (const [hash, entry] of rows) {
      entries.set(hash, entry)
      const change = entry.changes.find(change => change.hash === hash)
      for (const foreign of change?.unusual?.foreign ?? []) {
        into(foreign.obj, hash)
        into(this.holderOf(foreign)?.objId, hash)
      }
    }
    const directEntries = new Map()
    const entryFor = indexed ? hash => {
      if (!directEntries.has(hash)) directEntries.set(hash, indexed.writerEntry(hash))
      return directEntries.get(hash)
    } : hash => entries.get(hash)
    // Each writer with its own verdict, and whether its entry is confirmed (describeWriter).
    const describe = writer => this.describeWriter(writer)
    // Keyed by board data: dictionaries without a prototype, so an ID such as __proto__ is only a key.
    const deletions = dictionary()
    for (const commentId of isMap(doc.deletedComments) ? Object.keys(doc.deletedComments) : []) {
      const writers = this.writersOf(doc, 'deletedComments', commentId, entryFor, intoObject)
      if (writers.length) deletions[commentId] = writers.map(describe)
    }
    const comments = dictionary()
    const isOwn = (writer, author, commentId) => writer.entry?.kind === 'operation' && !writer.entry.review && writer.entry.event.actorId === author
      && writer.entry.event.result?.commentId === commentId && ['comment.add', 'comment.edit', 'comment.resolve', 'task.handoff', 'todo.add'].includes(writer.entry.event.type)
      && writer.entry.changes.every(change => change.state === 'signed')
    for (const commentId of isMap(doc.comments) ? Object.keys(doc.comments) : []) {
      if (ownIds.has(commentId)) continue
      const recorded = ownValue(ownValue(doc.comments, commentId), 'actorId')
      // Text only, as the board stores it (an immutable string, lib/workspace-values.js): any other value a member
      // stored there names no author (and its toString may not be callable).
      const author = typeof recorded === 'string' ? recorded : isImmutableString(recorded) ? recorded.toString() : null
      const writers = [...this.writersOf(doc, 'comments', commentId, entryFor, intoObject), ...this.writersOf(doc, 'commentBodies', commentId, entryFor, intoObject)]
      const others = writers.filter(writer => !isOwn(writer, author, commentId))
      if (others.length) comments[commentId] = { changedBy: others.map(describe) }
      else if (writers.length) ownIds.add(commentId)
    }
    // Each current value of a field or comment (every alternative of one with concurrent values) names its recorded
    // Actor and operation. One that a change other than that operation's own signed, unflagged change wrote, or wrote
    // into, is listed by the operation ID it records. A signed, unflagged operation writes exactly the values its event
    // names (lib/operation-writes.js), so only the changes in review or not yet signed are looked at.
    const registers = dictionary(), backend = getBackend(doc)
    const slotOf = (dict, key, make) => (Object.hasOwn(dict, key) ? dict[key] : (dict[key] = make()))
    const list = (map, key, objId, hash) => {
      const container = doc[map]
      const held = ownValue(container, key)
      const value = ownValue(getConflicts(container, key), objId) ?? (held && typeof held === 'object' && getObjectId(held) === objId ? held : undefined)
      const register = value && typeof value === 'object' ? plain(value) : null
      if (typeof ownValue(register, 'operationId') !== 'string') return
      const slot = slotOf(slotOf(registers, `${map}:${key}`, dictionary), register.operationId, () => ({ changedBy: [] }))
      if (!slot.changedBy.some(writer => writer.change === hash)) slot.changedBy.push(describe({ hash, entry: entries.get(hash) ?? null }))
    }
    // Every current value at the key, read through Automerge, so a key named like an inherited property is found as data.
    const current = (map, key) => (isMap(doc[map]) ? backend.getAll(getObjectId(doc[map]), key).filter(full => full.length === 2).map(full => full[1]) : [])
    for (const [hash, entry] of entries) {
      if (!entry.review && entry.changes.find(change => change.hash === hash)?.state === 'signed') continue
      for (const [map, key] of (indexed ? entry.effects : this.attribution.log.entries.get(hash)?.effects) ?? []) {
        if (!REGISTER_MAPS.has(map)) continue
        for (const objId of current(map, key)) if (this.attribution.changeOfOp(objId) === hash) list(map, key, objId, hash)
      }
      for (const foreign of entry.changes.find(change => change.hash === hash)?.unusual?.foreign ?? []) {
        const holder = this.holderOf(foreign)
        if (holder && REGISTER_MAPS.has(holder.map) && current(holder.map, holder.key).includes(holder.objId)) list(holder.map, holder.key, holder.objId, hash)
      }
    }
    const value = { deletions, comments, registers }
    if (indexed) this.ownComments = { generation: indexed.generation, heads: getHeads(doc), ids: ownIds }
    else this.currentWriterMemo = { key: memo, value }
    return value
  }

  /** The board's Actors that can be read (Workspace.actors). */
  async getAgents() { return this.workspace.actors() }

  close() {
    this.closePromise ??= this.closeResources()
    return this.closePromise
  }

  async closeResources() {
    if (this.closed) return
    this.attribution?.pause()
    this.stopController.abort()
    this.hubPublisher?.close()
    this.hubRoutes?.close()
    this.hubSession?.reset()
    clearTimeout(this.syncTimer)
    clearTimeout(this.signatureSaveTimer)
    clearImmediate(this.changeLogTimer)
    clearTimeout(this.standaloneActivityTimer)
    if (this.indexChanges) this.workspace?.handle.off('heads-changed', this.indexChanges)
    this.adapter?.disconnect()
    try {
      await this.workspace?.queue
      await this.harvests
      // Pending signatures go into the signature document; each is already in the signature cache.
      this.attribution?.close()
      // The hub's own state is written before the directory's lease is released.
      await this.hubStateWrites?.catch(() => {})
      await this.receiptDelivery
      await this.pins?.work
      await this.repo?.shutdown()
    } finally {
      this.initialized = false
      this.closed = true
      this.deliveryLedger?.close()
      this.records?.close()
      this.activityIndex?.close()
      this.signatureCache?.close()
      this.lease?.close()
      this.lease = null
    }
  }
}
