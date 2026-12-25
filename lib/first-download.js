import { createHash } from 'node:crypto'
import { open } from 'node:fs/promises'
import { free, getHeads } from '@automerge/automerge'
import { publicKeyFromMachineId, verify } from './machine-key.js'
import { verifyRecord } from './membership.js'
import { CHUNK_TYPES, chunkOrder, decodeSavedChunks } from './durable-repo.js'
import { signaturesDocumentId } from './change-signatures.js'
import { canonical, plain } from './workspace-schema.js'
import { createdValue } from './workspace.js'

/**
 * Resumable first download (#306): shared format. A hub pins the saved chunk files of the board and its signature
 * document, offers a signed manifest naming every file and part, and serves parts on a download session (wire
 * revision 3, lib/machine-handshake.js). The receiver verifies each part, installs both documents together and
 * returns a signed receipt. docs/PARDNER-FIRST-DOWNLOAD.md is the design; docs/PARDNER-CHANNEL-SPEC.md the wire.
 *
 * The limits below are the design's provisional starting values (#306 Q6), pending the benchmark.
 */
export const PART_BYTES = 1024 * 1024
export const OUTSTANDING_PARTS = 4
export const PIN_MAX_BYTES = 512 * 1024 * 1024
export const PIN_TTL_MS = 24 * 60 * 60 * 1000
export const PIN_MAX_FILES = 4096
export const ACTIVE_PINS = 16
export const PINS_MAX_BYTES = 4 * 1024 * 1024 * 1024
export const STAGING_MAX_BYTES = 4 * 1024 * 1024 * 1024
export const FREE_SPACE_FLOOR = 256 * 1024 * 1024
export const RECEIPT_RECORDS = 256
/** A part that makes no progress for this long ends the session; the receiver resumes on a fresh one. */
export const PART_DEADLINE_MS = 30000
/** An install grant (#306 Q2) is good for this long on its session, by the receiver's monotonic clock. */
export const GRANT_MS = 30000

export const MANIFEST_DOMAIN = 'pardner/first-download/manifest/v1'
export const RECEIPT_DOMAIN = 'pardner/first-download/receipt/v1'
export const FORMAT = 'automerge-repo-chunks/v1'
const HASH = /^[0-9a-f]{64}$/
const ID = /^[A-Za-z0-9_-]{22,64}$/
const SIGNATURE = /^[A-Za-z0-9_-]{86}$/
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value)
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex')
export const digestOf = sha256

export class DownloadError extends Error {
  constructor(code, message, details) { super(message); this.code = code; if (details) this.details = details }
}
const check = (condition, message, code = 'MANIFEST_INVALID') => { if (!condition) throw new DownloadError(code, message) }

/** The ordered parts of a file of `size` bytes, as `[offset, length]`; an empty file has none. */
export function partRanges(size) {
  const ranges = []
  for (let offset = 0; offset < size; offset += PART_BYTES) ranges.push([offset, Math.min(PART_BYTES, size - offset)])
  return ranges
}

/** Every part of a manifest in ordinal order: documents by ID, chunks snapshots first then by name, then offset. */
export function manifestParts(body) {
  const parts = []
  for (const document of body.documents) {
    for (const file of document.files) {
      partRanges(file.size).forEach(([offset, length], index) => parts.push({ ordinal: parts.length, document: document.id,
        file, offset, length, digest: file.parts[index] }))
    }
  }
  return parts
}

export const manifestId = body => sha256(Buffer.from(canonical(body)))

export function signManifest(key, body) {
  return { manifest: body, signature: key.sign(MANIFEST_DOMAIN, Buffer.from(canonical(body))).toString('base64url') }
}

/**
 * Checks a signed manifest for this receiver: the signer is the expected hub, the project, recipient, document IDs
 * and format match, and every file and part is well formed and within the limits. Returns the body, its ID and parts.
 */
export function readManifest(offer, { projectId, hub, recipient, board }) {
  check(object(offer) && object(offer.manifest) && typeof offer.signature === 'string' && SIGNATURE.test(offer.signature), 'Malformed manifest offer')
  const body = offer.manifest
  check(body.v === 1 && body.kind === 'pardner.first-download.manifest' && body.format === FORMAT, 'Unknown manifest format', 'MANIFEST_FORMAT')
  check(body.projectId === projectId && body.hub === hub && body.recipient === recipient, 'The manifest names another project or machine')
  check(object(body.roles) && body.roles.hub === 'hub' && body.roles.recipient === 'replica', 'The manifest names other roles')
  check(verify(publicKeyFromMachineId(hub), MANIFEST_DOMAIN, Buffer.from(canonical(body)), Buffer.from(offer.signature, 'base64url')),
    'The manifest signature is invalid')
  check(ID.test(body.pinId ?? '') && ID.test(body.attemptId ?? ''), 'The manifest has no pin or attempt ID')
  check(typeof body.createdAt === 'string' && typeof body.expiresAt === 'string' && Date.parse(body.expiresAt) > Date.parse(body.createdAt), 'The manifest has no lifetime')
  check(body.board === board && body.signatures === signaturesDocumentId(projectId), 'The manifest names other documents')
  check(Array.isArray(body.documents) && body.documents.length === 2, 'The manifest must carry the board and its signature document')
  check(body.documents.map(document => document.id).join() === [board, body.signatures].sort().join(), 'The manifest documents are out of order')
  check(object(body.membership) && Number.isSafeInteger(body.membership.records) && HASH.test(body.membership.digest ?? ''), 'The manifest has no membership evidence')
  let bytes = 0, files = 0, snapshotBytes = 0, incrementalBytes = 0
  for (const document of body.documents) {
    check(Array.isArray(document.heads) && document.heads.length > 0 && document.heads.every(head => HASH.test(head))
      && document.heads.join() === [...new Set(document.heads)].sort().join(), 'The manifest heads are malformed')
    check(Array.isArray(document.files) && document.files.length > 0, 'A document has no files')
    const names = new Set()
    let previous = null
    for (const file of document.files) {
      check(object(file) && CHUNK_TYPES.includes(file.type) && HASH.test(file.name ?? '') && Number.isSafeInteger(file.size) && file.size > 0
        && HASH.test(file.digest ?? '') && Array.isArray(file.parts), 'A manifest file is malformed')
      check(!names.has(`${file.type}/${file.name}`), 'A manifest file is listed twice')
      names.add(`${file.type}/${file.name}`)
      const entry = { type: file.type, key: [document.id, file.type, file.name] }
      check(!previous || chunkOrder(previous, entry) < 0, 'The manifest files are out of order')
      previous = entry
      // An incremental chunk is named by the digest of its bytes (lib/durable-repo.js).
      check(file.type !== 'incremental' || file.name === file.digest, 'An incremental chunk is not named by its digest')
      const ranges = partRanges(file.size)
      check(file.parts.length === ranges.length && file.parts.every(part => HASH.test(part)), 'A manifest file has the wrong parts')
      bytes += file.size
      files++
      if (file.type === 'snapshot') snapshotBytes += file.size
      else incrementalBytes += file.size
    }
  }
  check(files <= PIN_MAX_FILES && bytes <= PIN_MAX_BYTES, 'The download exceeds this machine’s limits', 'MANIFEST_TOO_LARGE')
  check(object(body.totals) && body.totals.bytes === bytes && body.totals.files === files && body.totals.snapshotBytes === snapshotBytes
    && body.totals.incrementalBytes === incrementalBytes, 'The manifest totals are wrong')
  const parts = manifestParts(body)
  check(body.totals.parts === parts.length, 'The manifest part count is wrong')
  return { body, id: manifestId(body), parts, bytes }
}

/**
 * The receipt a receiver signs after it has published both documents: reproducible from its install marker, with no
 * timestamp or nonce, so a retry after a lost reply or a restart is the same receipt. It binds the grant that
 * authorized publication (#306 Q2).
 */
export function receiptBody({ projectId, recipient, marker }) {
  return { v: 1, kind: 'pardner.first-download.receipt', projectId, hub: marker.hub, recipient, manifestId: marker.manifestId,
    attemptId: marker.attemptId, pinId: marker.pinId, grant: marker.grant, heads: marker.heads }
}

export function signReceipt(key, body) {
  return { receipt: body, signature: key.sign(RECEIPT_DOMAIN, Buffer.from(canonical(body))).toString('base64url') }
}

export function readReceipt(signed, { projectId, hub, recipient }) {
  const body = signed?.receipt
  if (!object(body) || body.v !== 1 || body.kind !== 'pardner.first-download.receipt' || body.projectId !== projectId || body.hub !== hub
    || body.recipient !== recipient || !HASH.test(body.manifestId ?? '') || typeof signed.signature !== 'string' || !SIGNATURE.test(signed.signature)) return null
  return verify(publicKeyFromMachineId(recipient), RECEIPT_DOMAIN, Buffer.from(canonical(body)), Buffer.from(signed.signature, 'base64url')) ? body : null
}

/** Reads `length` bytes at `offset` of a file. */
export async function readRange(path, offset, length) {
  const handle = await open(path, 'r')
  try {
    const buffer = Buffer.alloc(length)
    const { bytesRead } = await handle.read(buffer, 0, length, offset)
    check(bytesRead === length, 'A pinned file is shorter than its manifest', 'PIN_DAMAGED')
    return buffer
  } finally { await handle.close() }
}

/**
 * Decodes a document from its chunk files in the order DurableRepo reopens them and requires exactly `heads`.
 * `files` are `{ type, name, bytes }`. Returns the document.
 */
export function decodeDocument(files, heads, { staged = false } = {}) {
  const ordered = files.map(file => ({ type: file.type, data: file.bytes, key: [null, file.type, file.name] })).sort(chunkOrder)
  let doc
  try { doc = decodeSavedChunks(ordered, { staged }) } catch (error) {
    // The files arrived whole, so fetching them again would not help.
    if (error.code === 'OUT_OF_MEMORY') {
      throw new DownloadError(error.code, 'Pardner could not open the downloaded project: it needs more memory than this version can use. '
        + 'The downloaded files are intact.')
    }
    throw new DownloadError('DOWNLOAD_DAMAGED', `A downloaded document failed to decode: ${error.message}`)
  }
  if (getHeads(doc).sort().join() !== [...heads].sort().join()) {
    free(doc)
    throw new DownloadError('DOWNLOAD_DAMAGED', 'A downloaded document does not reach the manifest’s heads')
  }
  return doc
}

/**
 * The board must belong to this project: its creation names the project ID, as on every reopen
 * (lib/workspace-runtime.js), and it holds the project's genesis, whose digest is the project ID.
 */
export function checkBoard(doc, projectId) {
  check(plain(doc.workspaceId) === projectId || createdValue(doc, 'workspaceId') === projectId, 'The downloaded board belongs to another project', 'WORKSPACE_MISMATCH')
  const records = object(doc.membership) ? Object.values(plain(doc.membership)) : []
  check(records.some(record => record?.kind === 'project.genesis' && verifyRecord(record, projectId).valid),
    'The downloaded board has no valid genesis for this project', 'WORKSPACE_MISMATCH')
}
