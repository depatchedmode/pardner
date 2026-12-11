import { constants, openSync, closeSync, fstatSync, fchmodSync, mkdirSync, writeFileSync, ftruncateSync } from 'node:fs'

/** Brief reopen budget when a path is caught mid-unlink (nlink 0). */
const UNLINK_RETRIES = 5

/** Test-only hook invoked after open and before fstat; production leaves this null. */
export const _privateStateTest = { afterOpen: null }

function unsafePrivateState(path, code) {
  return Object.assign(new Error(`Unsafe private state path: ${path}`), code ? { code } : null)
}

function withPrivateHandle(path, flags, mode, directory, operation) {
  const fd = openSync(path, flags | constants.O_NOFOLLOW | constants.O_NONBLOCK, mode)
  try {
    _privateStateTest.afterOpen?.(path, fd)
    const stat = fstatSync(fd)
    if (directory) {
      if (!stat.isDirectory() || (process.getuid && stat.uid !== process.getuid())) {
        throw unsafePrivateState(path)
      }
    } else {
      if (!stat.isFile() || (process.getuid && stat.uid !== process.getuid())) {
        throw unsafePrivateState(path)
      }
      // An unlink that lands between open and fstat leaves nlink 0; that is not a hard link.
      if (stat.nlink === 0) throw unsafePrivateState(path, 'PRIVATE_STATE_UNLINKED')
      if (stat.nlink !== 1) throw unsafePrivateState(path)
    }
    fchmodSync(fd, mode)
    return operation?.(fd)
  } finally {
    closeSync(fd)
  }
}

export function ensurePrivateDirectory(path) {
  mkdirSync(path, { recursive: true, mode: 0o700 })
  withPrivateHandle(path, constants.O_RDONLY | constants.O_DIRECTORY, 0o700, true)
}

export function ensurePrivateFile(path, { create = true } = {}) {
  const flags = constants.O_RDWR | (create ? constants.O_CREAT : 0)
  for (let attempt = 0; ; attempt++) {
    try {
      withPrivateHandle(path, flags, 0o600, false)
      return
    } catch (error) {
      if (!create && error.code === 'ENOENT') return
      // SQLite may remove a sidecar while client stop polls the lease; retry, then treat gone as absent.
      if (error.code === 'PRIVATE_STATE_UNLINKED') {
        if (attempt < UNLINK_RETRIES) continue
        if (!create) return
      }
      throw error
    }
  }
}

export function preparePrivateDatabase(path) {
  if (path === ':memory:') return
  ensurePrivateFile(path)
  // SQLite derives new sidecar modes from the database; repair existing ones before opening it.
  for (const suffix of ['-wal', '-shm', '-journal']) {
    ensurePrivateFile(`${path}${suffix}`, { create: false })
  }
}

export function writePrivateFile(path, contents) {
  withPrivateHandle(path, constants.O_RDWR | constants.O_CREAT, 0o600, false, fd => {
    ftruncateSync(fd, 0)
    writeFileSync(fd, contents)
  })
}
