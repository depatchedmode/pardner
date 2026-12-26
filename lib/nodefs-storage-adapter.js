/**
 * Local filesystem storage adapter for Automerge Repo.
 *
 * This mirrors the behavior of the upstream nodefs adapter but uses
 * native fs APIs for range deletion to avoid bringing in rimraf/glob.
 */

import fs from 'fs'
import path from 'path'
import { atomicWrite } from './atomic-file.js'
import { isValidStorageKey, validateStorageKey } from './storage-key.js'

const MAX_CACHE_ENTRY_BYTES = 64 * 1024
const MAX_CACHE_BYTES = 4 * 1024 * 1024

export class NodeFSStorageAdapter {
  constructor(baseDirectory = 'automerge-repo-data', { io = fs.promises } = {}) {
    this.baseDirectory = path.resolve(baseDirectory)
    this.io = io
    this.cache = {}
    this.cacheBytes = 0
    this.pending = Promise.resolve()
    this.syncStatePending = Promise.resolve()
    this.pendingRemovals = new Set()
  }

  enqueue(operation) {
    const priorRemovals = this.pendingRemovals.size ? [...this.pendingRemovals] : null
    const result = this.pending.then(async () => {
      if (priorRemovals) await Promise.allSettled(priorRemovals)
      return operation()
    })
    // A failed operation is reported to its caller; later writes can retry.
    this.pending = result.catch(() => {})
    return result
  }

  enqueueSyncState(operation) {
    const result = this.syncStatePending.then(operation)
    this.syncStatePending = result.catch(() => {})
    return result
  }

  cacheSet(key, keyArray, bytes) {
    this.cacheDelete(key)
    if (keyArray[1] === 'snapshot' || bytes.byteLength > MAX_CACHE_ENTRY_BYTES) return
    while (this.cacheBytes + bytes.byteLength > MAX_CACHE_BYTES) {
      const oldest = Object.keys(this.cache)[0]
      if (oldest === undefined) break
      this.cacheDelete(oldest)
    }
    this.cache[key] = bytes
    this.cacheBytes += bytes.byteLength
  }

  cacheDelete(key) {
    const existing = this.cache[key]
    if (!existing) return
    this.cacheBytes -= existing.byteLength
    delete this.cache[key]
  }

  async load(keyArray) {
    const filePath = this.getFilePath(keyArray)
    const key = getKey(keyArray)
    if (this.cache[key]) return this.cache[key].slice()

    try {
      const fileContent = await this.io.readFile(filePath)
      return new Uint8Array(fileContent)
    } catch (error) {
      if (error.code === 'ENOENT') return undefined
      throw error
    }
  }

  async save(keyArray, binary, { durable } = {}) {
    const filePath = this.getFilePath(keyArray)
    const key = getKey(keyArray)
    const bytes = new Uint8Array(binary)
    const isDurable = durable ?? keyArray[1] !== 'sync-state'
    if (!isDurable) {
      return this.enqueueSyncState(async () => {
        await atomicWrite(filePath, bytes, this.io, { sync: false })
        this.cacheSet(key, keyArray, bytes)
      })
    }
    return this.enqueue(async () => {
      await atomicWrite(filePath, bytes, this.io, { sync: true })
      this.cacheSet(key, keyArray, bytes)
    })
  }

  async remove(keyArray) {
    const filePath = this.getFilePath(keyArray)
    const key = getKey(keyArray)
    const barrier = this.pending
    const syncBarrier = keyArray[1] === 'sync-state' ? this.syncStatePending : null
    const operation = (async () => {
      await barrier
      if (syncBarrier) await syncBarrier
      await this.io.rm(filePath, { force: true })
      this.cacheDelete(key)
    })()
    const tracked = operation.catch(() => {})
    this.pendingRemovals.add(tracked)
    tracked.finally(() => this.pendingRemovals.delete(tracked))
    return operation
  }

  async loadRange(keyPrefix) {
    const dirPath = this.getFilePath(keyPrefix)
    const cachedKeys = this.cachedKeys(keyPrefix)
    const diskFiles = await walkdir(dirPath, this.io)

    // Foreign files such as .DS_Store or Thumbs.db are not chunks; skip them rather than fail the range.
    const diskKeys = diskFiles.map((fileName) => {
      const k = path.relative(this.baseDirectory, fileName)
      return k.slice(0, 2) + k.slice(3)
    }).filter((keyString) => isStoredKey(keyString.split(path.sep)))

    const allKeys = [...new Set([...cachedKeys, ...diskKeys])]

    const chunks = await Promise.all(
      allKeys.map(async (keyString) => {
        const key = keyString.split(path.sep)
        const data = await this.load(key)
        return { data, key }
      })
    )

    return chunks
  }

  async removeRange(keyPrefix) {
    const dirPath = this.getFilePath(keyPrefix)
    const prefix = [...keyPrefix]
    const affectsSyncState = prefix.length === 1 || prefix[1] === 'sync-state'
    return this.enqueue(async () => {
      if (affectsSyncState) await this.syncStatePending
      await this.io.rm(dirPath, { recursive: true, force: true })
      this.cachedKeys(prefix).forEach((key) => this.cacheDelete(key))
    })
  }

  cachedKeys(keyPrefix) {
    const cacheKeyPrefixString = getKey(keyPrefix)
    return Object.keys(this.cache).filter((key) =>
      key === cacheKeyPrefixString || key.startsWith(`${cacheKeyPrefixString}${path.sep}`)
    )
  }

  getFilePath(keyArray) {
    validateStorageKey(keyArray)
    const [firstKey, ...remainingKeys] = keyArray
    const filePath = path.resolve(
      this.baseDirectory,
      firstKey.slice(0, 2),
      firstKey.slice(2),
      ...remainingKeys
    )
    const relative = path.relative(this.baseDirectory, filePath)
    if (!relative || relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
      throw Object.assign(new Error('Storage path escapes its root'), { code: 'INVALID_STORAGE_KEY' })
    }
    return filePath
  }
}

// Automerge Repo 2.5.1 names snapshot and incremental chunks by a SHA-256 hex hash.
const HASHED_CHUNK_KINDS = new Set(['snapshot', 'incremental'])
const isStoredKey = (key) => isValidStorageKey(key) &&
  (!HASHED_CHUNK_KINDS.has(key[1]) || (key.length === 3 && /^[0-9a-f]{64}$/.test(key[2])))

const getKey = (key) => {
  validateStorageKey(key)
  return key.join(path.sep)
}

async function walkdir(dirPath, io) {
  try {
    const entries = await io.readdir(dirPath, { withFileTypes: true })
    const files = await Promise.all(entries.filter(entry => !entry.name.includes('.pardner-tmp-')).map((entry) => {
      const subpath = path.resolve(dirPath, entry.name)
      return entry.isDirectory() ? walkdir(subpath, io) : subpath
    }))
    return files.flat()
  } catch (error) {
    if (error.code === 'ENOENT') return []
    throw error
  }
}
