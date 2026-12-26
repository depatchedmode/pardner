import fs from 'node:fs/promises'
import { dirname } from 'node:path'
import { randomUUID } from 'node:crypto'

/** Marker substring for crash-safer temp files; empty-dir enrollment must allow these names. */
export const PARDNER_TMP_MARKER = '.pardner-tmp-'

export async function atomicWrite(filePath, bytes, io = fs, { sync = true } = {}) {
  const temporaryPath = `${filePath}${PARDNER_TMP_MARKER}${randomUUID()}`
  let opened = false
  let renamed = false
  try {
    let handle
    try {
      handle = await io.open(temporaryPath, 'wx', 0o600)
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error
      await io.mkdir(dirname(filePath), { recursive: true })
      handle = await io.open(temporaryPath, 'wx', 0o600)
    }
    opened = true
    try {
      await handle.writeFile(bytes)
      if (sync) await handle.sync()
    } finally {
      await handle.close()
    }
    await io.rename(temporaryPath, filePath)
    renamed = true
  } finally {
    if (opened && !renamed) await io.rm(temporaryPath, { force: true })
  }
}
