// A request is an assigned to-do that its assignee has not completed (docs/PARDNER-THREAD-MODEL.md §2). Only that
// completion closes it: ending the task, reading the request or acknowledging its mention leaves it open. The to-do's
// comment ID is the request ID. My to-dos and `pardner todos` (lib/work-read.js) select and order requests with these.

/** Oldest first, then by ID. */
export const requestOrder = (a, b) => a.timestamp.localeCompare(b.timestamp) || a.id.localeCompare(b.id)

/** The request ID as people read it beside the full one: the first characters of the to-do comment ID's digest. */
export const requestShortId = id => id.replace(/^comment-/, '').slice(0, 8)

/** A to-do (a comment read with its `todo`) as a request, with its task's title and state when the task is read. */
export const requestItem = (comment, task) => ({
  ...comment, title: task?.title, taskState: task?.state, closes: { actorId: comment.todo.assignee, operation: 'todo.complete' },
})

/** The open requests assigned to Actor `actorId` on a full board read (`comments` and `tasks` by ID), in order. */
export function openRequests({ comments, tasks }, actorId) {
  return Object.values(comments).filter(comment => comment.todo?.assignee === actorId && !comment.todo.completion)
    .map(comment => requestItem(comment, Object.hasOwn(tasks, comment.taskId) ? tasks[comment.taskId] : undefined))
    .sort(requestOrder)
}

// A vein is ready for a verdict when it has no outcome, it has linked tasks, and every linked task the board can read has
// an outcome that no competing edit clears (`veinSummary` in lib/workspace-schema.js). A linked task that cannot be read
// is left out of the count, so the reason counts readable tasks. Veins have no responsible Actor, so every Actor sees
// these as shared judgments, apart from the requests assigned to them.

/** Why vein `vein` (a vein summary that is ready for a verdict) is ready, in the rule's own terms. */
export function verdictReason({ taskIds }) {
  return `${taskIds.length === 1 ? 'Its one readable linked task has an outcome, and no competing edit clears it.'
    : `All ${taskIds.length} readable linked tasks have an outcome, and no competing edit clears any of them.`} The vein has no outcome yet.`
}

/**
 * The veins ready for a verdict on a full board read (vein and goal summaries by ID), oldest first, then by ID, each with
 * its reason and whether Goals can show it: Goals lists a vein under its goals, so one whose goals cannot be read has no row.
 */
export function verdictsDue(veins, goals) {
  return Object.values(veins).filter(vein => vein.readyForVerdict)
    .sort((a, b) => a.created_at.localeCompare(b.created_at) || a.id.localeCompare(b.id))
    .map(vein => ({ ...vein, reason: verdictReason(vein), onGoals: vein.goalIds.some(goalId => Object.hasOwn(goals, goalId)) }))
}
