import { createHash } from 'node:crypto'
import { inflateRawSync } from 'node:zlib'

// What the bytes Automerge saves and sends hold, without opening them as a document. They are one or more frames: 4 magic
// bytes, the first 4 bytes of a SHA-256 digest, a type byte, the content's length in 7-bit groups, lowest first, and the
// content. The digest covers the type, the length and the content.
const MAGIC = Buffer.from([0x85, 0x6f, 0x4a, 0x83])
// A bundle holds a run of older changes. Each document, bundle or change is followed by a proof: the signatures that cover it.
export const DOCUMENT = 0, CHANGE = 1, DEFLATED_CHANGE = 2, BUNDLE = 3, PROOF = 4

/** The frames of a file or message, as `{ type, checksum, content, bytes }`. Throws when the bytes do not divide into whole frames. */
export function frames(data) {
  const found = []
  for (let at = 0; at < data.length;) {
    const start = at
    if (!MAGIC.equals(data.subarray(at, at + 4))) throw new Error('Not a stored Automerge file')
    const checksum = data.subarray(at + 4, at + 8), type = data[at + 8]
    at += 9
    let length = 0
    for (let scale = 1, byte = 128; byte >= 128; scale *= 128) {
      byte = data[at++]
      length += (byte & 127) * scale
      // Needless bytes can make a length Infinity or NaN.
      if (!(at + length <= data.length)) throw new RangeError('The stored bytes end early')
    }
    at += length
    found.push({ type, checksum, content: data.subarray(at - length, at), bytes: data.subarray(start, at) })
  }
  return found
}

/** Whether every frame of a file still matches the checksum it was written with. */
export function isIntact(data) {
  try {
    return frames(data).every(({ type, checksum, content }) => {
      // A deflated change carries the checksum of the change it unpacks to.
      const deflated = type === DEFLATED_CHANGE, bytes = deflated ? inflateRawSync(content) : content
      const header = [deflated ? CHANGE : type]
      for (let left = bytes.length; ; left = Math.floor(left / 128)) {
        if (left < 128) { header.push(left); break }
        header.push(left % 128 + 128)
      }
      return createHash('sha256').update(Buffer.from(header)).update(bytes).digest().subarray(0, 4).equals(checksum)
    })
  } catch { return false }
}
