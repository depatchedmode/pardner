import { createHash } from 'node:crypto'
import { inflateRawSync } from 'node:zlib'

/**
 * What lib/durable-repo.js needs to know about a stored file's bytes without decoding them in Automerge. A file is one
 * or more frames: 4 magic bytes, the first 4 bytes of a SHA-256 digest, a type byte, a LEB128 length, and that many
 * bytes of content. The digest covers the type, the length and the content.
 */
const MAGIC = Buffer.from([0x85, 0x6f, 0x4a, 0x83])
const DOCUMENT = 0, CHANGE = 1, DEFLATED_CHANGE = 2
// Columns of operations: what each one does, its values, and in a document how many later ones replaced or deleted it.
const ACTION_COLUMN = 0x42, VALUE_COLUMN = 0x57, SUCCESSOR_COLUMN = 0x80
// The bit that marks a deflated column.
const DEFLATED_COLUMN = 0x08
// More than this in one unpacked change or column is not worth reading here.
const UNPACKED_MAX_BYTES = 64 * 1024 * 1024
const VALUES_MAX_BYTES = 512 * 1024 * 1024
const unpack = bytes => inflateRawSync(bytes, { maxOutputLength: UNPACKED_MAX_BYTES })

/** Reads `bytes` from `at`; every read throws past the end. */
function reader(bytes, at = 0) {
  const take = length => {
    if (at + length > bytes.length) throw new RangeError('The stored bytes end early')
    at += length
    return bytes.subarray(at - length, at)
  }
  const leb = signed => {
    for (let value = 0, scale = 128; ; scale *= 128) {
      if (at >= bytes.length) throw new RangeError('The stored bytes end early')
      const byte = bytes[at++]
      value += (byte & 0x7f) * (scale / 128)
      // A number may be written with needless bytes. Enough of them turn it into Infinity or NaN, which `take` cannot check.
      if (!(value <= Number.MAX_SAFE_INTEGER)) throw new RangeError('A stored number is too large')
      if (byte < 0x80) return signed && byte & 0x40 ? value - scale : value
    }
  }
  return { take, number: () => leb(false), signed: () => leb(true), done: () => at === bytes.length }
}

/** The frames of a file, as `{ type, checksum, content }`. Throws when the bytes do not divide into whole frames. */
function frames(data) {
  const read = reader(data), found = []
  while (!read.done()) {
    if (!MAGIC.equals(read.take(4))) throw new Error('Not a stored Automerge file')
    const checksum = read.take(4), [type] = read.take(1)
    found.push({ type, checksum, content: read.take(read.number()) })
  }
  return found
}

const columnList = read => Array.from({ length: read.number() }, () => ({ type: read.number(), size: read.number() }))
const withBytes = (list, read) => list.map(({ type, size }) => ({ type, bytes: read.take(size) }))

/**
 * How many operations these columns hold. A document has no operation for a deletion, only a successor of what it
 * deleted. Counting every successor counts a replacement twice, which is close enough here.
 */
function countOperations(columns) {
  let count = 0
  for (const { type, bytes } of columns) {
    const column = type & ~DEFLATED_COLUMN
    if (column !== ACTION_COLUMN && column !== SUCCESSOR_COLUMN) continue
    const weight = column === ACTION_COLUMN ? () => 1 : successors => successors
    const runs = reader(type & DEFLATED_COLUMN ? unpack(bytes) : bytes)
    while (!runs.done()) {
      // Above 0, one value that many times. Below 0, that many values. At 0, a number of nulls.
      const run = runs.signed()
      if (run > 0) count += run * weight(runs.number())
      else if (run < 0) for (let left = run; left < 0; left++) count += weight(runs.number())
      else count += runs.number() * weight(0)
    }
  }
  return count
}

/** How many changes the incremental files hold, how many operations are in them and their size unpacked; null when they cannot be read. */
export function countChanges(files) {
  try {
    const found = files.flatMap(frames)
    let operations = 0, bytes = 0
    for (const { type, content } of found) {
      if (type !== CHANGE && type !== DEFLATED_CHANGE) return null
      const change = type === DEFLATED_CHANGE ? unpack(content) : content, read = reader(change)
      bytes += change.length
      read.take(32 * read.number()) // the changes it depends on
      read.take(read.number()) // its actor
      read.number(); read.number(); read.signed() // its place among that actor's changes, its first operation, its time
      read.take(read.number()) // its message
      for (let actors = read.number(); actors > 0; actors--) read.take(read.number())
      operations += countOperations(withBytes(columnList(read), read))
    }
    return { changes: found.length, operations, bytes }
  } catch { return null }
}

/**
 * The heads a snapshot file records, how many operations it holds and how many bytes their values take, Infinity when
 * too many to unpack; null when it cannot be read.
 */
export function readSnapshot(data) {
  try {
    const [document, ...rest] = frames(data)
    if (document.type !== DOCUMENT || rest.length) return null
    const read = reader(document.content)
    for (let actors = read.number(); actors > 0; actors--) read.take(read.number())
    const heads = Array.from({ length: read.number() }, () => Buffer.from(read.take(32)).toString('hex'))
    const changes = columnList(read), list = columnList(read)
    withBytes(changes, read)
    const columns = withBytes(list, read)
    const values = columns.find(({ type }) => (type & ~DEFLATED_COLUMN) === VALUE_COLUMN)
    return { heads, operations: countOperations(columns), valueBytes: values ? unpackedSize(values) : 0 }
  } catch { return null }
}

function unpackedSize({ type, bytes }) {
  if (!(type & DEFLATED_COLUMN)) return bytes.length
  try { return inflateRawSync(bytes, { maxOutputLength: VALUES_MAX_BYTES }).length } catch (error) {
    if (error.code === 'ERR_BUFFER_TOO_LARGE') return Infinity
    throw error
  }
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
