import { statSync } from 'node:fs'
import { resolve, sep } from 'node:path'
import { parseArguments } from './cli.js'
import { defaultClientDirectory } from './client-identity.js'

const CLIENT_COMMANDS = new Set([undefined, 'up', 'client'])

/** The client's data directory, for the commands that open it, or null for one that only asks the running client. */
function dataDirectory(args) {
  const { positional: [command], flags } = parseArguments(args)
  return CLIENT_COMMANDS.has(command) ? resolve(flags.data ?? defaultClientDirectory()) : null
}

const isDirectory = path => { try { return statSync(path).isDirectory() } catch { return false } }

/** Whether an ENOTDIR at `path` comes from the data directory itself being a file, or lying below one. */
const dataDirectoryIsFile = (path, data) => data !== null
  && (path === data || path.startsWith(data + sep)) && !isDirectory(data)

/**
 * Node and SQLite failures the CLI explains: each low-level code gives the code callers match on and a message with
 * the next step, given the command's data directory (null when it opens none). The original text stays in
 * details.cause. A failure not listed here is reported with its own code and text.
 */
const EXPLAINED = [
  { matches: error => error.code === 'ENOTDIR' && typeof error.path === 'string', code: 'NOT_A_DIRECTORY',
    message: (error, data) => dataDirectoryIsFile(error.path, data)
      ? `The data directory ${data} is not a directory (it, or a folder above it, is a file). Pass --data with a directory: the one \`pardner up\` already uses, or a new one for a separate workspace.`
      : `Pardner can't open ${error.path}: part of that path is a file, not a directory.` },
  // SQLITE_CORRUPT (11) and SQLITE_NOTADB (26), in the primary result code.
  { matches: error => error.code === 'ERR_SQLITE_ERROR' && [11, 26].includes(error.errcode & 255), code: 'STORAGE_DAMAGED',
    message: (_error, data) => data
      ? `A database file in ${data} is damaged or is not a Pardner database, so Pardner stopped; it does not repair or replace the file. Restore that directory from a backup, or start with a fresh one: \`pardner up --data NEW_DIRECTORY\`.`
      : 'A Pardner database file is damaged or is not a Pardner database, so Pardner stopped; it does not repair or replace the file. Restore it from a backup.' },
]

/** The error the CLI reports for `error`, thrown by the command `args`. */
export function explainFailure(error, args) {
  const entry = EXPLAINED.find(candidate => candidate.matches(error))
  if (!entry) return error
  let data = null
  try { data = dataDirectory(args) } catch { /* arguments the command itself rejected name no directory */ }
  return Object.assign(new Error(entry.message(error, data)), { code: entry.code, details: { cause: error.message } })
}
