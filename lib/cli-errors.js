import { resolve, sep } from 'node:path'
import { parseArguments } from './cli.js'
import { defaultClientDirectory } from './client-cli.js'
import { standaloneDirectory } from './local-connection.js'

const CLIENT_COMMANDS = new Set([undefined, 'up', 'client'])

/** The data directory a command uses: the client's for up and client commands, the standalone service's otherwise. */
function dataDirectory(args, env) {
  const { positional: [command], flags } = parseArguments(args)
  if (CLIENT_COMMANDS.has(command)) return { directory: resolve(flags.data ?? defaultClientDirectory()), start: 'pardner up' }
  if (command === 'bridge') return null
  return { directory: standaloneDirectory(flags, env), start: 'pardner serve' }
}

/**
 * Node and SQLite failures the CLI explains: each low-level code gives the code callers match on and a message with
 * the next step, given the command's data directory (null for bridge commands). The original text stays in
 * details.cause. A failure not listed here is reported with its own code and text.
 */
const EXPLAINED = [
  { matches: error => error.code === 'ENOTDIR' && typeof error.path === 'string', code: 'NOT_A_DIRECTORY',
    message: (error, data) => data && (error.path === data.directory || error.path.startsWith(data.directory + sep))
      ? `The data directory ${data.directory} is not a directory (it, or a folder above it, is a file). Pass --data with a directory: the one \`${data.start}\` already uses, or a new one for a separate workspace.`
      : `Pardner can't open ${error.path}: part of that path is a file, not a directory.` },
  // SQLITE_CORRUPT (11) and SQLITE_NOTADB (26), in the primary result code.
  { matches: error => error.code === 'ERR_SQLITE_ERROR' && [11, 26].includes(error.errcode & 255), code: 'STORAGE_DAMAGED',
    message: (_error, data) => data
      ? `A database file in ${data.directory} is damaged or is not a Pardner database, so Pardner stopped; it does not repair or replace the file. Restore that directory from a backup, or start with a fresh one: \`${data.start} --data NEW_DIRECTORY\`.`
      : 'A Pardner database file is damaged or is not a Pardner database, so Pardner stopped; it does not repair or replace the file. Restore it from a backup.' },
  { matches: error => error.code === 'EADDRINUSE' && error.port !== undefined, code: 'PORT_IN_USE',
    message: error => `Port ${error.port} on ${error.address} is in use by another process. Stop that process, or choose other ports with --http-port and --ws-port (0 picks a free port).` },
]

/** The error the CLI reports for `error`, thrown by the command `args`. */
export function explainFailure(error, args, env = process.env) {
  const entry = EXPLAINED.find(candidate => candidate.matches(error))
  if (!entry) return error
  let data = null
  try { data = dataDirectory(args, env) } catch { /* arguments the command itself rejected name no directory */ }
  return Object.assign(new Error(entry.message(error, data)), { code: entry.code, details: { cause: error.message } })
}
