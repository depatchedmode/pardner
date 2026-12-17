import { OUTCOMES, resolveActor } from '../lib/workspace-schema.js'
import { WORK_STATES } from '../shared/domain-vocab.js'

// Test-only: the CLI's reads of an Actor's work before #386, which fetched the full board (`/automerge/doc`) and
// filtered it in the CLI process. Kept as an independent reference the scoped read (lib/work-read.js) must match;
// it deliberately does not share shared/requests.js, which both the scoped read and My to-dos use.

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

/** `pardner todos`: the open to-dos of `doc` assigned to `assignee`, oldest first then by ID, each as a request. */
export function boardTodos(doc, assignee) {
  const id = resolveActor(doc, assignee).id
  return Object.values(doc.comments).filter(comment => comment.todo?.assignee === id && !comment.todo.completion)
    .map(comment => ({ ...comment, title: doc.tasks[comment.taskId]?.title, taskState: doc.tasks[comment.taskId]?.state,
      closes: { actorId: id, operation: 'todo.complete' } }))
    .sort((a, b) => a.timestamp.localeCompare(b.timestamp) || a.id.localeCompare(b.id))
}
