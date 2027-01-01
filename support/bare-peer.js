import { clone, getHeads, loadIncremental, merge } from '@automerge/automerge'
import { parseAutomergeUrl } from '@automerge/automerge-repo'
import { initiateHandshake } from '../lib/machine-handshake.js'
import { changeSigned } from '../lib/signed-board.js'
import { SignedRepo } from '../lib/signed-sync.js'
import { TicketNetworkAdapter } from '../lib/ticket-network-adapter.js'

/**
 * Test-only: a bare peer that proves `key` at a hub's native route and holds its board, as a modified client could:
 * `change(fn)` writes anything, signed by `author` (by default `key`), and returns the change's hash. `fork(fn)` does so
 * on a copy of the board as it is now, and `merge(fork)` brings that copy in, for changes made at the same time.
 * `take(bytes)` adds whole signed changes, such as a ChangeEncoder's.
 */
export async function bareBoard({ key, author = key, projectId, adapter, boardUrl }) {
  const repo = new SignedRepo({ key: author, project: projectId, network: [adapter] })
  const board = repo.adopt(repo.empty(), parseAutomergeUrl(boardUrl).documentId)
  try {
    const deadline = Date.now() + 15000
    while (!getHeads(board.doc()).length) {
      if (Date.now() > deadline) throw new Error('The board never arrived')
      await new Promise(resolve => setTimeout(resolve, 10))
    }
  } catch (error) { await repo.shutdown(); throw error }
  return {
    repo, adapter, board, key,
    change(fn) { board.change(fn); return getHeads(board.doc())[0] },
    fork: fn => changeSigned(clone(board.doc()), author, fn, projectId),
    merge: fork => board.update(doc => merge(doc, fork)),
    take: bytes => board.update(doc => loadIncremental(doc, bytes)),
  }
}

/** Test-only: makes one change (`write(doc)`) to a hub's board through a bare peer. Returns its repo, to shut down, and the change's hash. */
export async function signedWrite({ key, author, projectId, nativeUrl, boardUrl, write }) {
  const adapter = new TicketNetworkAdapter({ retryMs: 60000, getUrl: async () => nativeUrl,
    handshake: (socket, signal) => initiateHandshake(socket, { key, projectId, route: nativeUrl, role: 'replica', expectRole: 'hub', knownRecords: () => [], signal }) })
  const member = await bareBoard({ key, author, projectId, adapter, boardUrl })
  try { return { repo: member.repo, hash: member.change(write) } } catch (error) { await member.repo.shutdown(); throw error }
}
