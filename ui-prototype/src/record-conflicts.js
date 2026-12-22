// Pure helpers for goal and vein conflicts. A conflict is a list of alternatives
// ({ operationId, actorId, value }) that were written from the same base.
export const FIELD_LABELS = { title: 'title', description: 'description', outcome: 'outcome', goalId: 'goal' }

// Alternatives with the same value and reason become one group naming each author once,
// ordered by the group's first operationId so every replica lists them alike.
export function conflictGroups(choices) {
  const groups = new Map()
  for (const choice of [...choices].sort((a, b) => String(a.operationId).localeCompare(String(b.operationId)))) {
    const reason = typeof choice.reason === 'string' && choice.reason ? choice.reason : null
    const key = JSON.stringify([choice.value, reason])
    const group = groups.get(key) ?? { value: choice.value, ...(reason ? { reason } : {}), actorIds: [], operationIds: [] }
    if (!group.actorIds.includes(choice.actorId)) group.actorIds.push(choice.actorId)
    group.operationIds.push(choice.operationId)
    groups.set(key, group)
  }
  return [...groups.values()]
}

// "A or B", or "A, B or C": what a disputed outcome pill reads instead of the merge's pick.
export function disputedOutcomeText(choices, labels) {
  const names = [...new Set(conflictGroups(choices).map(group => labels[group.value] ?? 'No outcome'))]
  return names.length < 2 ? (names[0] ?? '') : `${names.slice(0, -1).join(', ')} or ${names.at(-1)}`
}
