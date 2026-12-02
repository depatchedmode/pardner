import { createReadStream } from 'node:fs'
import { link, mkdir, open, readdir, readFile, rename, rm, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { createHash, randomBytes } from 'node:crypto'
import { getHeads } from '@automerge/automerge'
import { atomicWrite } from './atomic-file.js'
import { sameHeads } from './heads.js'
import { canonical } from './workspace-schema.js'
import {
  ACTIVE_PINS, DownloadError, FORMAT, PART_BYTES, PIN_MAX_BYTES, PIN_MAX_FILES, PIN_TTL_MS, PINS_MAX_BYTES, RECEIPT_RECORDS,
  digestOf, manifestId, manifestParts, readRange, readReceipt, signManifest,
} from './first-download.js'

export const PINS_DIRECTORY = 'pins'
const BUILD_PREFIX = '.build-'
const RECEIPTS_FILE = 'receipts.json'
/** How long one offer may wait for the signature document's ordinary save before it answers `PIN_PENDING`. */
export const PIN_CAPTURE_MS = 5000
const UNSUPPORTED_LINK = new Set(['EXDEV', 'EPERM', 'ENOTSUP', 'EOPNOTSUPP', 'EMLINK'])
const newId = () => randomBytes(16).toString('base64url')

async function syncDirectory(path) {
  const handle = await open(path, 'r')
  try { await handle.sync() } finally { await handle.close() }
}

async function fileDigests(path) {
  const whole = createHash('sha256')
  const parts = []
  let part = null, filled = 0
  for await (const chunk of createReadStream(path, { highWaterMark: PART_BYTES })) {
    whole.update(chunk)
    let offset = 0
    while (offset < chunk.length) {
      part ??= createHash('sha256')
      const take = Math.min(PART_BYTES - filled, chunk.length - offset)
      part.update(chunk.subarray(offset, offset + take))
      filled += take
      offset += take
      if (filled === PART_BYTES) { parts.push(part.digest('hex')); part = null; filled = 0 }
    }
  }
  if (part) parts.push(part.digest('hex'))
  return { digest: whole.digest('hex'), parts }
}

/**
 * A serving hub's pinned first downloads (#306). Each pin is a directory of hard links to the immutable chunk files
 * of one saved cut of the board and its signature document, with the signed manifest and the issued record. A pin
 * holds its files however DurableRepo saves, compacts or cleans up afterwards. Pins are offered only to a current
 * member, one per recipient; a receipt for the exact installed heads, an expiry, the recipient's removal or a hub
 * restore retires a pin. A pin never admits anyone: every session is admitted and checked by its caller.
 */
export class PinStore {
  constructor({ directory, projectId, key, repo, boardId, signaturesId, membership, recordEvidence, now = () => Date.now(), ttlMs = PIN_TTL_MS }) {
    Object.assign(this, { root: join(directory, PINS_DIRECTORY), projectId, key, repo, boardId, signaturesId, membership, recordEvidence, now, ttlMs })
    this.pins = new Map()
    this.building = new Map()
    this.grants = new Map()
    this.work = Promise.resolve()
  }

  /** Serializes pin changes: offers, receipts and sweeps never interleave their file operations. */
  serial(operation) {
    const result = this.work.then(operation)
    this.work = result.catch(() => {})
    return result
  }

  async open() {
    await mkdir(this.root, { recursive: true, mode: 0o700 })
    for (const name of await readdir(this.root)) {
      const path = join(this.root, name)
      // An interrupted build never reached its rename; nothing was offered from it.
      if (name.startsWith(BUILD_PREFIX) || name.includes('.pardner-tmp-')) { await rm(path, { recursive: true, force: true }); continue }
      if (name === RECEIPTS_FILE) continue
      try {
        const pin = JSON.parse(await readFile(join(path, 'pin.json'), 'utf8'))
        if (pin.manifestId === manifestId(pin.offer.manifest) && pin.offer.manifest.pinId === name) this.pins.set(name, { ...pin, path })
        else await rm(path, { recursive: true, force: true })
      } catch { await rm(path, { recursive: true, force: true }) }
    }
    try { this.receipts = JSON.parse(await readFile(join(this.root, RECEIPTS_FILE), 'utf8')) } catch { this.receipts = [] }
    // A damaged completion record is dropped: a late receipt for a retired pin is then a no-op (#306 Q4).
    if (!Array.isArray(this.receipts)) this.receipts = []
    await this.sweep()
    return this
  }

  /** Retires expired pins and those of machines that are no longer members. */
  sweep() {
    return this.serial(async () => {
      const members = new Set(this.membership().machines.map(machine => machine.id))
      for (const pin of [...this.pins.values()]) {
        if (pin.expiresAt <= this.now() || !members.has(pin.recipient)) await this.retire(pin)
      }
    })
  }

  /** Retires every pin: the hub found it was restored, so nothing it pinned before may be offered. */
  retireAll() {
    return this.serial(async () => { for (const pin of [...this.pins.values()]) await this.retire(pin) })
  }

  async retire(pin) {
    this.pins.delete(pin.offer.manifest.pinId)
    for (const [grant, entry] of this.grants) if (entry.manifestId === pin.manifestId) this.grants.delete(grant)
    await rm(pin.path, { recursive: true, force: true })
  }

  byManifest(id, recipient) {
    for (const pin of this.pins.values()) if (pin.manifestId === id && pin.recipient === recipient && pin.expiresAt > this.now()) return pin
    return null
  }

  pinnedBytes() { return [...this.pins.values()].reduce((sum, pin) => sum + pin.offer.manifest.totals.bytes, 0) }

  /**
   * The manifest offered to `recipient`: its current pin when one is valid and `replace` does not name it, else a
   * new pin. Throws `PIN_PENDING` (retry), `PIN_LIMIT`, `PIN_TOO_LARGE` or `PIN_UNSUPPORTED`.
   */
  offer(recipient, { replace = null, signal } = {}) {
    return this.serial(async () => {
      for (const pin of [...this.pins.values()]) if (pin.expiresAt <= this.now()) await this.retire(pin)
      const current = [...this.pins.values()].find(pin => pin.recipient === recipient)
      if (current && current.manifestId !== replace) return { ...current.offer, id: current.manifestId }
      if (current) await this.retire(current)
      if (this.pins.size >= ACTIVE_PINS) throw new DownloadError('PIN_LIMIT', 'The hub is serving its limit of first downloads; retry later')
      return this.build(recipient, signal)
    })
  }

  async build(recipient, signal) {
    const pinId = newId()
    const path = join(this.root, `${BUILD_PREFIX}${pinId}`)
    await mkdir(path, { recursive: true, mode: 0o700 })
    try {
      const deadline = performance.now() + PIN_CAPTURE_MS
      let cut = null
      while (!cut) {
        signal?.throwIfAborted()
        cut = await this.capture(path)
        if (cut) break
        if (performance.now() >= deadline) throw new DownloadError('PIN_PENDING', 'The hub is still saving recent signatures; retry shortly', { retryMs: 1000 })
        // Ordinary persistence saves the signature document within about a second; nothing here asks it to.
        await new Promise(resolve => setTimeout(resolve, 100))
      }
      const documents = []
      let index = 0, bytes = 0, snapshotBytes = 0, incrementalBytes = 0, parts = 0
      for (const [id, inventory] of [[this.boardId, cut.board], [this.signaturesId, cut.signatures]].sort(([a], [b]) => a < b ? -1 : 1)) {
        const files = []
        for (const chunk of inventory.chunks) {
          const file = join(path, `f${index++}`)
          const { size } = await stat(file)
          if (size !== chunk.size) throw new DownloadError('PIN_DAMAGED', 'A saved chunk changed size while it was pinned')
          const { digest, parts: digests } = await fileDigests(file)
          if (chunk.type === 'incremental' && digest !== chunk.key[2]) throw new DownloadError('PIN_DAMAGED', 'A saved chunk does not match its name')
          files.push({ type: chunk.type, name: chunk.key[2], size, digest, parts: digests })
          bytes += size
          parts += digests.length
          if (chunk.type === 'snapshot') snapshotBytes += size
          else incrementalBytes += size
        }
        documents.push({ id, heads: [...inventory.heads].sort(), files })
      }
      if (bytes > PIN_MAX_BYTES) throw new DownloadError('PIN_TOO_LARGE', 'The saved board exceeds the first-download size limit')
      if (this.pinnedBytes() + bytes > PINS_MAX_BYTES) throw new DownloadError('PIN_LIMIT', 'The hub has pinned its limit of first-download bytes; retry later')
      const created = this.now()
      const body = { v: 1, kind: 'pardner.first-download.manifest', format: FORMAT, projectId: this.projectId, hub: this.key.machineId, recipient,
        roles: { hub: 'hub', recipient: 'replica' }, pinId, attemptId: newId(), createdAt: new Date(created).toISOString(),
        expiresAt: new Date(created + this.ttlMs).toISOString(), board: this.boardId, signatures: this.signaturesId, documents,
        totals: { bytes, files: index, parts, snapshotBytes, incrementalBytes }, membership: this.recordEvidence() }
      const offer = signManifest(this.key, body)
      const id = manifestId(body)
      // The issued record is durable before the manifest is offered: a receipt can always be matched to it.
      const pin = { offer, manifestId: id, recipient, expiresAt: created + this.ttlMs }
      await atomicWrite(join(path, 'pin.json'), JSON.stringify(pin))
      await syncDirectory(path)
      const final = join(this.root, pinId)
      await rename(path, final)
      await syncDirectory(this.root)
      this.pins.set(pinId, { ...pin, path: final })
      return { ...offer, id }
    } catch (error) {
      await rm(path, { recursive: true, force: true })
      throw error
    }
  }

  /**
   * Inside the persistence queue, so no save, compaction or cleanup runs meanwhile: fixes the saved cut of both
   * documents and links its files into the build. Returns null while the signature document holds signatures not
   * yet saved, since they may sign changes in the board's cut; the caller waits for ordinary persistence. Pinning
   * saves nothing and leaves the idle compaction timer alone.
   */
  capture(path) {
    return this.repo.enqueue(async () => {
      // A capture queued before shutdown began links nothing once the store is closing.
      if (this.repo.closing) throw new DownloadError('PIN_PENDING', 'The hub is stopping; retry later', { retryMs: 1000 })
      const board = this.repo.savedInventory(this.boardId)
      const signatures = this.repo.savedInventory(this.signaturesId)
      if (!board?.heads.length || !signatures?.heads.length) return null
      const held = this.repo.handles[this.signaturesId]
      if (held?.isReady() && !sameHeads(getHeads(held.doc()), signatures.heads)) return null
      const chunks = [...board.chunks, ...signatures.chunks]
      if (chunks.length > PIN_MAX_FILES) throw new DownloadError('PIN_TOO_LARGE', 'The saved board has too many chunk files to pin; retry after compaction')
      const ordered = [[this.boardId, board], [this.signaturesId, signatures]].sort(([a], [b]) => a < b ? -1 : 1)
      let index = 0
      for (const [, inventory] of ordered) {
        for (const chunk of inventory.chunks) {
          try { await link(this.repo.storageAdapter.getFilePath(chunk.key), join(path, `f${index++}`)) } catch (error) {
            if (UNSUPPORTED_LINK.has(error.code)) throw new DownloadError('PIN_UNSUPPORTED', 'This filesystem cannot pin saved files for a first download')
            throw error
          }
        }
      }
      return { board, signatures }
    })
  }

  /** The bytes of one part, read from the pin's own links. Throws `PIN_GONE` when the pin is retired or expired. */
  async part(id, recipient, ordinal) {
    const pin = this.byManifest(id, recipient)
    if (!pin) throw new DownloadError('PIN_GONE', 'This download’s pin is gone; request a new one')
    const parts = pin.parts ??= manifestParts(pin.offer.manifest)
    const part = parts[ordinal]
    if (!Number.isSafeInteger(ordinal) || !part) throw new DownloadError('DOWNLOAD_INVALID', 'No such part')
    const file = this.fileIndex(pin, part)
    const bytes = await readRange(join(pin.path, `f${file}`), part.offset, part.length)
    if (digestOf(bytes) !== part.digest) throw new DownloadError('PIN_DAMAGED', 'A pinned part no longer matches its manifest')
    return bytes
  }

  fileIndex(pin, part) {
    pin.files ??= pin.offer.manifest.documents.flatMap(document => document.files)
    return pin.files.indexOf(part.file)
  }

  /** A grant to publish (#306 Q2), for a live session: valid only while the pin is. */
  grant(id, recipient) {
    if (!this.byManifest(id, recipient)) throw new DownloadError('PIN_GONE', 'This download’s pin is gone; request a new one')
    const grant = newId()
    this.grants.set(grant, { manifestId: id, recipient })
    return grant
  }

  /**
   * Accepts a signed receipt and returns `completed`, `conflict` or `unknown-manifest`. Completion is saved before the
   * pin is released and before the caller replies, and a replay returns the saved result. A receipt releases only the
   * pin of its own attempt; a late receipt for a retired pin is a no-op (#306 Q4).
   */
  receipt(signed, recipient) {
    return this.serial(async () => {
      const body = readReceipt(signed, { projectId: this.projectId, hub: this.key.machineId, recipient })
      if (!body) throw new DownloadError('RECEIPT_INVALID', 'The receipt signature or fields are invalid')
      const saved = this.receipts.find(entry => entry.manifestId === body.manifestId && entry.recipient === recipient)
      if (saved) return canonical(saved.heads) === canonical(body.heads) ? 'completed' : 'conflict'
      const pin = [...this.pins.values()].find(entry => entry.manifestId === body.manifestId && entry.recipient === recipient)
      if (!pin) return 'unknown-manifest'
      const manifest = pin.offer.manifest
      const heads = Object.fromEntries(manifest.documents.map(document => [document.id, document.heads]))
      const grant = this.grants.get(body.grant)
      if (body.attemptId !== manifest.attemptId || body.pinId !== manifest.pinId || canonical(body.heads) !== canonical(heads)
        || (grant && grant.manifestId !== body.manifestId)) return 'conflict'
      this.receipts = [...this.receipts, { manifestId: body.manifestId, recipient, attemptId: body.attemptId, heads: body.heads, completedAt: this.now() }]
        .slice(-RECEIPT_RECORDS)
      await atomicWrite(join(this.root, RECEIPTS_FILE), JSON.stringify(this.receipts))
      await this.retire(pin)
      return 'completed'
    })
  }
}
