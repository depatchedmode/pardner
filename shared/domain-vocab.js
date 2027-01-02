/** Domain vocab shared by Node services and the browser UI (no Node APIs). */

// Schema 12: machine and person identities use did:key.
// Schema 13: tasks, veins and goals share outcomes, and task threads carry assigned to-dos.
// Schema 14: tasks, veins and goals are threads in one collection, each of a kind its ID prefix fixes.
// Schema 15: the board is an attested Automerge document, which holds the signature of every change.
export const SCHEMA_VERSION = 16
export const TASK_FIELDS = ['title', 'description', 'outcome', 'priority', 'assignee', 'tags', 'order', 'type']
export const GOAL_FIELDS = ['title', 'description', 'outcome']
export const VEIN_FIELDS = ['title', 'description', 'outcome', 'goalId']
export const OUTCOMES = ['completed', 'dead-end', 'abandoned']
export const WORK_STATES = ['open', 'ended']
export const STATE_LABELS = {
  open: 'Open',
  ended: 'Ended',
  completed: 'Completed',
  'dead-end': 'Dead end',
  abandoned: 'Abandoned',
}
