import { AUTOMERGE_PATHS } from './sync-protocol.js'

/**
 * The parts of the board one command can read alone (`GET /automerge/doc?part=`), and the maps of the full read each
 * holds (lib/workspace.js snapshot()). A part has the shape of the full read, so one caller reads either, and a map
 * it does not hold is absent, never empty. `activity` also holds the Activity entries its filters name, and the
 * titles of the tasks those entries name.
 */
export const BOARD_PARTS = Object.freeze({
  goals: ['goals'], veins: ['goals', 'veins'], tasks: ['tasks', 'veins'], actors: ['actors'], activity: ['actors'],
})
/** The query parameters of a part read. All but `part` narrow `activity`, as those of GET /automerge/activity do. */
export const PART_PARAMS = Object.freeze(['part', 'subject', 'performer', 'type', 'limit'])

/** Whether `path` asks for the part of the board that can wait for its index. */
export const readsActivityPart = path => path.startsWith(`${AUTOMERGE_PATHS.doc}?`) &&
  new URLSearchParams(path.slice(AUTOMERGE_PATHS.doc.length)).get('part') === 'activity'

/**
 * Part `part` of the board, or the whole board from a service started from an older version: the standalone service
 * then ignores `part`, and the client refuses it (FORBIDDEN), so the whole board is asked for as before. The caller
 * filters what it gets either way. `request(path)` sends one authenticated read.
 */
export async function readBoardPart(request, part, filters = {}) {
  let query = String(new URLSearchParams(Object.entries({ part, ...filters }).filter(([, value]) => value !== undefined && value !== '')))
  // Filters too long to send are left to the caller, and with them the limit, which would count entries they drop.
  if (query.length > 4096) query = String(new URLSearchParams({ part }))
  try { return (await request(`${AUTOMERGE_PATHS.doc}?${query}`)).doc } catch (error) {
    if (error.code !== 'FORBIDDEN') throw error
    return (await request(AUTOMERGE_PATHS.doc)).doc
  }
}
