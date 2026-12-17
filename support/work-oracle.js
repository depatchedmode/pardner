import { OUTCOMES, resolveActor } from '../lib/workspace-schema.js'
import { WORK_STATES } from '../shared/domain-vocab.js'
import { openRequests } from '../shared/requests.js'

// Test-only: the CLI's reads of an Actor's work before #386, which fetched the full board (`/automerge/doc`) and
// filtered it in the CLI process. Kept as the reference the scoped read (lib/work-read.js) must match. To-dos are
// read as My to-dos reads them from the full board, so the scoped read must list the browser's requests.

function listFilters(kind, { state, outcome }) {
  if (state !== undefined && !WORK_STATES.includes(state)) throw new Error(`Invalid --state "${state}"`)
  if (outcome !== undefined && outcome !== 'none' && !OUTCOMES.includes(outcome)) throw new Error(`Invalid --outcome "${outcome}"`)
  return record => {
    const outcomes = record.conflicts.outcome?.map(choice => choice.value) ?? [record.outcome]
    return (!state || record.state === state) && (!outcome || outcomes.includes(outcome === 'none' ? null : outcome))
  }
}

/** `pardner tasks --assignee`: tasks of `doc` (a full board read) assigned to `assignee`, passing the filters. */
export function boardTasks(doc, { assignee, state, outcome, vein } = {}) {
  const matches = listFilters('task', { state, outcome })
  const id = resolveActor(doc, assignee).id
  return Object.values(doc.tasks).filter(task => task.assignee === id && matches(task) && (!vein || task.veinIds.includes(vein)))
}

/** `pardner todos`: the open requests of `doc` assigned to `assignee`, as My to-dos lists them. */
export function boardTodos(doc, assignee) {
  return openRequests(doc, resolveActor(doc, assignee).id)
}
