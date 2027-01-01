import { isMachineId } from '../shared/identity.js'
import { PART_BYTES, PIN_MAX_BYTES, PIN_MAX_FILES } from './first-download.js'
import { automaticHost } from './hub-address.js'
import { isLoopback } from './loopback.js'
import { PHASE_VERSIONS, PROOF_MAX_BYTES, PROOF_MAX_RECORDS } from './machine-handshake.js'
import { publicKeyFromMachineId, verify } from './machine-key.js'
import { RECORD_LIMITS, RECORD_VERSION, recordLimits } from './membership.js'
import { canonical, requireValue } from './workspace-schema.js'

export const HUB_NOTE_DOMAIN = 'pardner/hub-note/v1'
export const HUB_NOTE_MAX_BYTES = 4096
/** Hub notes are stored at the top of the board, in one slot of bytes for each machine: under this prefix and its ID. */
export const HUB_NOTE_KEY = 'hub.note:'
const MAX_SLOT_BYTES = 2 * HUB_NOTE_MAX_BYTES + 3
export const HUB_NOTE_RENEWAL_MS = 7 * 24 * 60 * 60 * 1000
export const HUB_NOTE_LIFETIME_MS = 2 * HUB_NOTE_RENEWAL_MS
const versions = { ...PHASE_VERSIONS, records: RECORD_VERSION }
const limits = {
  recordBytes: RECORD_LIMITS.bytes, proofRecords: PROOF_MAX_RECORDS, proofBytes: PROOF_MAX_BYTES,
  downloadFiles: PIN_MAX_FILES, downloadBytes: PIN_MAX_BYTES, partBytes: PART_BYTES, hubNoteBytes: HUB_NOTE_MAX_BYTES,
}
const promise = {
  reachable: true, audience: 'current-members', board: 'full-accepted-history',
  projectRecords: 'all-accepted', forward: 'unchanged', acknowledge: 'after-disk-barrier',
  reportRefusals: true, reads: 'everything', authority: 'none',
}
const bytes = body => Buffer.from(canonical(body), 'utf8')
const positive = n => Number.isSafeInteger(n) && n > 0
const timestamp = n => Number.isSafeInteger(n) && n >= 0 && Number.isFinite(new Date(n).getTime())
const fields = (value, names) => value && typeof value === 'object' && !Array.isArray(value)
  && Object.keys(value).length === names.length && names.every(name => Object.hasOwn(value, name))

/** A private route stays on the enrolled machine. No invitation, tunnel address or local port goes into a note. */
export function hubNoteAddress(origin) {
  if (typeof origin !== 'string' || origin.length > 300) return null
  let url
  try { url = new URL(origin) } catch { return null }
  const host = url.hostname.replace(/\.$/, '')
  if (url.protocol !== 'https:' || url.origin !== origin || isLoopback(host) || host.endsWith('.localhost')
    || host === '0.0.0.0' || host === '[::]' || host.startsWith('[::ffff:')) return null
  return origin
}

function bounded(note) {
  requireValue(note && typeof note === 'object' && !Array.isArray(note), 'Invalid hub note')
  const result = recordLimits(note)
  requireValue(result.valid, result.reason)
  requireValue(Buffer.byteLength(JSON.stringify(note)) <= HUB_NOTE_MAX_BYTES, 'Hub note exceeds its size limit')
}

function validate(body, projectId) {
  requireValue(fields(body, ['v', 'kind', 'projectId', 'signer', 'number', 'address', 'startsAt', 'expiresAt', 'retired',
    'successor', 'services', 'versions', 'promise', 'limits', ...(Object.hasOwn(body, 'tailnetId') ? ['tailnetId'] : [])]) && body.v === 1 && body.kind === 'hub.note', 'Invalid hub note')
  requireValue(typeof projectId === 'string' && /^[a-f0-9]{64}$/.test(projectId) && body.projectId === projectId, 'Wrong project')
  requireValue(isMachineId(body.signer) && positive(body.number), 'Invalid hub signer or number')
  requireValue(body.address === null || hubNoteAddress(body.address) === body.address, 'Expected a canonical HTTPS origin or a private contact')
  if (Object.hasOwn(body, 'tailnetId')) {
    requireValue(body.address && typeof body.tailnetId === 'string', 'Missing scoped address')
    automaticHost(body.address, body.tailnetId)
  }
  const { retired, startsAt, expiresAt, successor, services } = body
  requireValue(typeof retired === 'boolean' && timestamp(startsAt)
    && (retired ? expiresAt === null : timestamp(expiresAt) && expiresAt > startsAt
      && expiresAt - startsAt <= HUB_NOTE_LIFETIME_MS), 'Invalid hub note lifetime')
  requireValue(successor === null || (retired && isMachineId(successor) && successor !== body.signer), 'Invalid hub successor')
  requireValue(fields(services, ['store', 'forward', 'enrollment', 'leases']) && services.store === !retired && services.forward === !retired
    && typeof services.enrollment === 'boolean' && typeof services.leases === 'boolean'
    && !(retired && (services.enrollment || services.leases)), 'Invalid hub services')
  requireValue(canonical(body.promise) === canonical(retired ? null : promise), 'Invalid hub promise')
  requireValue(fields(body.versions, Object.keys(versions)) && Object.values(body.versions).every(positive), 'Invalid hub protocol versions')
  requireValue(fields(body.limits, Object.keys(limits)) && Object.values(body.limits).every(positive), 'Invalid hub limits')
}

/** The signer is the machine making the promise. Its person and membership come from the verified project records. */
export function signHubNote(key, { projectId, number, address, startsAt, expiresAt, retired = false, successor = null,
  enrollment = false, leases = false, tailnetId, ...extra }) {
  requireValue(!Object.keys(extra).length, 'Unexpected hub note fields')
  const body = { kind: 'hub.note', v: 1, projectId, signer: key.machineId, number, address, startsAt, expiresAt, retired, successor,
    ...(tailnetId === undefined ? {} : { tailnetId }),
    services: { store: !retired, forward: !retired, enrollment: !retired && enrollment, leases: !retired && leases },
    versions: { ...versions }, limits: { ...limits }, promise: retired ? null : { ...promise } }
  bounded(body)
  validate(body, projectId)
  return { ...body, signature: key.sign(HUB_NOTE_DOMAIN, bytes(body)).toString('base64url') }
}

/** Authenticity is independent of membership, time, and whether this client can speak the advertised protocols. */
export function verifyHubNote(note, projectId) {
  try {
    bounded(note)
    const { signature, ...body } = note
    validate(body, projectId)
    requireValue(typeof signature === 'string' && signature.length === 86, 'Invalid hub signature')
    const raw = Buffer.from(signature, 'base64url')
    requireValue(raw.toString('base64url') === signature && verify(publicKeyFromMachineId(body.signer), HUB_NOTE_DOMAIN, bytes(body), raw),
      'Invalid hub signature')
    return { valid: true }
  } catch (error) { return { valid: false, reason: error.message } }
}

/** What a slot's `bytes` hold: one note, or both sides of an equivocation. Null when they are no such list. */
export function readSlot(bytes) {
  if (bytes.length > MAX_SLOT_BYTES) return null
  try {
    const notes = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes))
    return Array.isArray(notes) && (notes.length === 1 || notes.length === 2) ? notes : null
  } catch { return null }
}

/** Whether `bytes` at top-level key `key` are only authentic hub notes for `projectId`, by the machine the slot is for, and nothing beside them. */
export function isHubNoteSlot(key, bytes, projectId) {
  const signer = key.slice(HUB_NOTE_KEY.length)
  if (!key.startsWith(HUB_NOTE_KEY) || !isMachineId(signer)) return false
  const notes = readSlot(bytes)
  return notes !== null && notes.every(note => note?.signer === signer && verifyHubNote(note, projectId).valid) && Buffer.from(canonical(notes)).equals(bytes)
}

/** Check a verified note before dialing. An incompatible update still supersedes an older one. */
export function compatibleHubNote(note) {
  return Object.entries(versions).every(([name, version]) => note?.versions?.[name] === version)
}
