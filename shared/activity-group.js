const changedWork = event => (Array.isArray(event.changes) ? event.changes : []).some(change => change?.field === 'outcome' && change.unchanged !== true)

export function eventGroup(event) {
  const type = String(event?.type ?? '')
  if (['task.handoff', 'todo.add', 'todo.complete', 'mention.pickup'].includes(type)) return 'work'
  if (['task.update', 'task.resolve', 'task.merge', 'vein.update', 'vein.resolve', 'goal.update', 'goal.resolve'].includes(type) && changedWork(event)) return 'work'
  if (type.startsWith('comment.')) return 'comments'
  if (['task.link-commit', 'task.branch', 'task.merge'].includes(type)) return 'commits'
  if (type.startsWith('goal.') || type.startsWith('vein.') || type === 'task.link-vein' || type === 'task.unlink-vein') return 'plans'
  if (type === 'actor.register') return 'actors'
  if (type === 'read.mark') return 'reads'
  return 'other'
}
