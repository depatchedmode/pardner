import { mkdir, open, readFile, readdir, rename, rm, stat, statfs } from 'node:fs/promises'
import { join } from 'node:path'
import { free } from '@automerge/automerge'
import { atomicWrite } from './atomic-file.js'
import {
  DownloadError, FREE_SPACE_FLOOR, STAGING_MAX_BYTES, checkBoard, decodeDocument, digestOf, readManifest,
} from './first-download.js'

export const STAGING_DIRECTORY = 'first-download'
const HASH = /^[0-9a-f]{64}$/

async function exists(path) {
  try { await stat(path); return true } catch (error) { if (error.code === 'ENOENT') return false; throw error }
}

async function syncDirectory(path) {
  const handle = await open(path, 'r')
  try { await handle.sync() } finally { await handle.close() }
}

async function readJson(path) {
  try { return JSON.parse(await readFile(path, 'utf8')) } catch (error) {
    if (error.code === 'ENOENT') return null
    // A damaged staging record is never trusted; the download starts that step again.
    if (error instanceof SyntaxError) return null
    throw error
  }
}

/** Where NodeFSStorageAdapter keeps a chunk below its root (lib/nodefs-storage-adapter.js). */
const chunkPath = (root, documentId, type, name) => join(root, documentId.slice(0, 2), documentId.slice(2), type, name)

/**
 * A receiver's private staging for one project's first download (#306), beside its `repo/`, under the storage
 * lease. The signed manifest is saved before any part is kept. Parts are kept by digest, so a replacement pin reuses
 * every part whose length and digest still match. Both documents are assembled and verified as a pair, then
 * published together by one directory rename, after which the directory barrier is completed and recorded.
 *
 * `install.json` records publication: `staged` before the rename, `published` once the parent directories are synced,
 * with the reproducible receipt to deliver, and `delivered` once the hub has answered it.
 */
export class FirstDownloadStaging {
  constructor({ directory, projectId, recipient }) {
    Object.assign(this, { directory, projectId, recipient })
    this.root = join(directory, STAGING_DIRECTORY)
    this.partsRoot = join(this.root, 'parts')
    this.candidate = join(this.root, 'candidate')
    this.live = join(directory, 'repo')
    this.markerPath = join(this.root, 'install.json')
    this.manifestPath = join(this.root, 'manifest.json')
    this.verified = new Set()
  }

  async marker() { return readJson(this.markerPath) }
  async saveMarker(marker) { await atomicWrite(this.markerPath, JSON.stringify(marker)); return marker }

  /**
   * Finishes, offline, a publication a restart interrupted: once the candidate has been renamed the directory barrier
   * and the marker are completed. Returns the marker, or null when nothing was published. A live directory beside a
   * staged candidate is preserved for recovery and refused.
   */
  async recover() {
    const marker = await this.marker()
    if (!marker || marker.state !== 'staged') return marker?.state ? marker : null
    if (!marker.grant) return null
    const candidate = await exists(this.candidate), live = await exists(this.live)
    if (candidate && live) {
      throw new DownloadError('FIRST_DOWNLOAD_RECOVERY', 'A first download was interrupted beside an existing local copy. Both are preserved; '
        + 'start a fresh client directory to join again.')
    }
    if (!live) return null
    await syncDirectory(this.directory)
    await syncDirectory(this.root)
    return this.saveMarker({ ...marker, state: 'published' })
  }

  /** The saved manifest for `context`, or null; a manifest for another project, hub or board is discarded. */
  async savedManifest(context) {
    const offer = await readJson(this.manifestPath)
    if (!offer) return null
    try { return { offer, ...readManifest(offer, context) } } catch { return null }
  }

  /**
   * Checks and saves an offered manifest before any of its parts is kept, and the space it needs: its parts and the
   * assembled pair, within the staging limit and above the free-space floor.
   */
  async acceptManifest(offer, context) {
    const manifest = { offer, ...readManifest(offer, context) }
    await mkdir(this.partsRoot, { recursive: true, mode: 0o700 })
    const staged = await this.stagedBytes()
    const needed = 2 * manifest.bytes
    if (needed > STAGING_MAX_BYTES) throw new DownloadError('STAGING_LIMIT', 'This download exceeds the local staging limit')
    const { bavail, bsize } = await statfs(this.root)
    if (Number(bavail) * Number(bsize) + staged < needed + FREE_SPACE_FLOOR) {
      throw new DownloadError('STAGING_LIMIT', 'Not enough free disk space to stage this download; free some space and retry')
    }
    await atomicWrite(this.manifestPath, JSON.stringify(offer))
    await syncDirectory(this.root)
    return manifest
  }

  async stagedBytes() {
    let total = 0
    try { for (const name of await readdir(this.partsRoot)) total += (await stat(join(this.partsRoot, name))).size } catch (error) { if (error.code !== 'ENOENT') throw error }
    return total
  }

  /**
   * Rehashes the kept parts once per process (after a restart a file may be damaged or truncated) and removes any
   * that no longer match their name. Returns the parts of `manifest` still to fetch.
   */
  async missing(manifest) {
    if (!this.rehashed) {
      this.rehashed = true
      let names = []
      try { names = await readdir(this.partsRoot) } catch (error) { if (error.code !== 'ENOENT') throw error }
      for (const name of names) {
        const path = join(this.partsRoot, name)
        let valid = false
        if (HASH.test(name)) { try { valid = digestOf(await readFile(path)) === name } catch { valid = false } }
        if (valid) this.verified.add(name)
        else await rm(path, { force: true })
      }
    }
    return manifest.parts.filter(part => !this.verified.has(part.digest))
  }

  /** Keeps a part once its length and digest match the manifest; flushed before it counts as verified. */
  async savePart(part, bytes) {
    if (bytes.length !== part.length || digestOf(bytes) !== part.digest) {
      throw new DownloadError('PART_INVALID', 'A downloaded part does not match its manifest')
    }
    if (this.verified.has(part.digest)) return
    await atomicWrite(join(this.partsRoot, part.digest), bytes)
    this.verified.add(part.digest)
  }

  /**
   * Assembles both documents' chunk files from verified parts into the candidate, flushes them, and verifies the pair:
   * every file's digest, a complete decode of each document in reopen order reaching exactly its heads, and the board's
   * project and genesis. Returns `{ heads }`. Change signatures are checked by ordinary attribution after install.
   */
  async assemble(manifest) {
    await rm(this.candidate, { recursive: true, force: true })
    const heads = {}
    for (const document of manifest.body.documents) {
      const files = []
      for (const file of document.files) {
        const parts = manifest.parts.filter(part => part.file === file)
        const bytes = Buffer.concat(await Promise.all(parts.map(part => readFile(join(this.partsRoot, part.digest)))))
        if (bytes.length !== file.size || digestOf(bytes) !== file.digest) throw new DownloadError('DOWNLOAD_DAMAGED', 'An assembled file does not match its manifest')
        files.push({ type: file.type, name: file.name, bytes })
      }
      const isBoard = document.id === manifest.body.board
      const doc = decodeDocument(files, document.heads, { staged: !isBoard })
      try {
        if (isBoard) checkBoard(doc, this.projectId)
      } finally {
        free(doc)
      }
      for (const file of files) await atomicWrite(chunkPath(this.candidate, document.id, file.type, file.name), file.bytes)
      heads[document.id] = document.heads
    }
    for (const document of manifest.body.documents) {
      const base = join(this.candidate, document.id.slice(0, 2), document.id.slice(2))
      for (const type of new Set(document.files.map(file => file.type))) await syncDirectory(join(base, type))
      await syncDirectory(base)
      await syncDirectory(join(this.candidate, document.id.slice(0, 2)))
    }
    await syncDirectory(this.candidate)
    return { heads }
  }

  /**
   * Publishes the verified pair. The marker records what a receipt needs before anything moves; `authorize()` then
   * returns the grant for this publication (#306 Q2), which is saved, and `stillAllowed()` is checked in the same turn
   * as the rename starts. With the lease held and no live directory, the candidate becomes `repo/` and both parents
   * are synced before anything reports local persistence.
   */
  async publish(manifest, { authorize, stillAllowed, documentUrl }) {
    if (await exists(this.live)) throw new DownloadError('FIRST_DOWNLOAD_RECOVERY', 'A local copy already exists; it is preserved')
    const { body } = manifest
    let marker = { state: 'staged', manifestId: manifest.id, attemptId: body.attemptId, pinId: body.pinId, hub: body.hub, documentUrl,
      expiresAt: body.expiresAt, heads: Object.fromEntries(body.documents.map(document => [document.id, document.heads])) }
    await this.saveMarker(marker)
    marker = await this.saveMarker({ ...marker, grant: await authorize() })
    if (!stillAllowed()) throw new DownloadError('INSTALL_REFUSED', 'Publication is no longer authorized; the verified download stays staged')
    await rename(this.candidate, this.live)
    await syncDirectory(this.directory)
    await syncDirectory(this.root)
    return this.saveMarker({ ...marker, state: 'published' })
  }

  /** Drops the parts and manifest once both documents are published; the marker stays until the receipt is answered. */
  async discardParts() {
    await rm(this.partsRoot, { recursive: true, force: true })
    await rm(this.manifestPath, { force: true })
    await rm(this.candidate, { recursive: true, force: true })
    this.verified.clear()
  }

  /** Removes the staging directory: the receipt was answered or is no longer deliverable. */
  async remove() { await rm(this.root, { recursive: true, force: true }) }
}
