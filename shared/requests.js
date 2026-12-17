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
