import { DatabaseSync } from 'node:sqlite'
import { join } from 'node:path'
import { ensurePrivateDirectory, preparePrivateDatabase } from './private-state.js'
import { OperationError } from './schema-primitives.js'

/** Lock filename prefix; empty-dir enrollment must allow these names. */
export const STORAGE_LOCK_PREFIX = 'runtime-lock.sqlite'

/** The operating system releases this SQLite lock even after an abrupt exit. */
export async function acquireStorageLease(directory) {
  ensurePrivateDirectory(directory)
  const path = join(directory, STORAGE_LOCK_PREFIX)
  preparePrivateDatabase(path)
  const database = new DatabaseSync(path)
  try {
    database.exec('PRAGMA busy_timeout = 0; BEGIN EXCLUSIVE')
  } catch (error) {
    database.close()
    if (error.errcode === 5) {
      throw new OperationError('STORAGE_IN_USE', 'Another Pardner service is using this storage directory')
    }
    throw error
  }
  return database
}
