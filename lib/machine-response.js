import { createHash } from 'node:crypto'
import { HANDSHAKE_TIMEOUT_MS, HandshakeError, SEQUENCE_HEADER, SESSION_HEADER, SIGNATURE_HEADER, proofTooLarge } from './machine-handshake.js'
import { publicKeyFromMachineId, verify } from './machine-key.js'
import { canonical } from './workspace-schema.js'

const DOMAIN = 'pardner/response/v2'
const SIGNER = 'x-pardner-responder'
const SIGNATURE = 'x-pardner-response-signature'
const digest = value => createHash('sha256').update(canonical(value)).digest('base64url')

/** Normalize a request before it is signed, sent, and used to verify the response. */
export function jsonRequestBody(body) { return JSON.parse(JSON.stringify(body)) }

function responseBytes(request, status, body) {
  const { projectId, method, suffix, body: input, headers = {} } = request
  const binding = digest({ method, suffix, body: input ?? null, session: headers[SESSION_HEADER] ?? null,
    seq: headers[SEQUENCE_HEADER] ?? null, signature: headers[SIGNATURE_HEADER] ?? null })
  return Buffer.from(canonical({ projectId, request: binding, status, body: digest(body) }))
}

export function machineAnswer(key, request, status, body) {
  const value = JSON.parse(JSON.stringify(body))
  return { status, body: value, signer: key.machineId, signature: key.sign(DOMAIN, responseBytes(request, status, value)).toString('base64url') }
}

export function signJsonResponse(req, res, key, projectId, suffix, fields = {}) {
  const json = res.json.bind(res)
  res.set('Cache-Control', 'no-store')
  res.json = body => {
    const request = { projectId, method: req.method, suffix, headers: req.headers,
      body: ['GET', 'HEAD'].includes(req.method) ? null : req.body ?? {} }
    const answer = machineAnswer(key, request, res.statusCode, { ...body, ...fields })
    res.set({ [SIGNER]: answer.signer, [SIGNATURE]: answer.signature })
    return json(answer.body)
  }
}

function unavailable(details) {
  return new HandshakeError('HUB_UNAVAILABLE', 'Project authority unavailable; retry this attempt', details)
}

/**
 * The response's JSON body; each chunk counts as progress, and a body longer than `maxBytes` is refused as an
 * oversized proof before it is parsed. `signal` cancels the reader itself: on Node 24.11.1 an abort of the fetch alone
 * did not always end a body read already waiting for bytes.
 */
async function readJson(response, signal, progress, maxBytes) {
  const reader = response.body.getReader()
  const cancel = () => { reader.cancel(signal.reason).catch(() => {}) }
  signal.addEventListener('abort', cancel, { once: true })
  try {
    const chunks = []
    let size = 0
    for (let next = await reader.read(); !next.done; next = await reader.read()) {
      progress()
      size += next.value.byteLength
      if (size > maxBytes) {
        reader.cancel().catch(() => {})
        throw proofTooLarge('bytes')
      }
      chunks.push(next.value)
    }
    if (signal.aborted) throw signal.reason
    return JSON.parse(Buffer.concat(chunks).toString('utf8'))
  } finally {
    signal.removeEventListener('abort', cancel)
  }
}

/**
 * A request to another machine, abandoned only when nothing arrives for `stallMs`: neither the response headers nor
 * any body bytes. A slow answer that keeps moving is never cut off, however long it takes in all; `signal` aborts at once.
 * `onArrival` is called each time something arrives.
 */
export async function fetchMachineResponse(url, { method, headers, body, stallMs = HANDSHAKE_TIMEOUT_MS, signal, maxBytes, dispatcher, onArrival = () => {} }) {
  const stall = new AbortController()
  let timer
  const progress = () => {
    clearTimeout(timer)
    timer = setTimeout(() => stall.abort(new Error(`Nothing arrived for ${stallMs} ms`)), stallMs)
  }
  const arrived = () => { progress(); onArrival() }
  progress()
  // `signal` may live as long as the service, so each request takes its listener away again; AbortSignal.any keeps memory there.
  const abandoned = stall.signal, end = () => stall.abort(signal.reason)
  signal?.addEventListener('abort', end)
  if (signal?.aborted) end()
  let response
  try {
    response = await fetch(url, { method, headers: { 'Content-Type': 'application/json', ...headers }, redirect: 'error', dispatcher,
      signal: abandoned, ...(body === undefined ? {} : { body: JSON.stringify(body) }) })
    arrived()
    return { status: response.status, body: await readJson(response, abandoned, arrived, maxBytes), signer: response.headers.get(SIGNER), signature: response.headers.get(SIGNATURE) }
  } catch (error) {
    if (error.code === 'PROOF_TOO_LARGE') throw error
    throw unavailable(response ? { status: response.status } : { cause: error.message })
  } finally {
    clearTimeout(timer)
    signal?.removeEventListener('abort', end)
  }
}

export function verifyMachineAnswer(answer, request, expectedSigner) {
  const { status, body, signer, signature } = answer
  if (signer !== expectedSigner || typeof signature !== 'string' || !/^[A-Za-z0-9_-]{86}$/.test(signature)
    || !body || typeof body !== 'object' || Array.isArray(body)) throw unavailable({ status })
  let valid = false
  try { valid = verify(publicKeyFromMachineId(signer), DOMAIN, responseBytes(request, status, body), Buffer.from(signature, 'base64url')) } catch {}
  if (!valid) throw unavailable({ status })
  return body
}

export function answerValue(status, body) {
  if (status >= 200 && status < 300) return body
  if (status >= 500 || typeof body.code !== 'string') throw unavailable({ status,
    ...(typeof body.code === 'string' ? { code: body.code } : {}) })
  throw new HandshakeError(body.code, body.error ?? 'Project request failed', body.details)
}
