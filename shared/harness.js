/**
 * A harness ID names the product an agent runs in. It is a label: it is hashed into the agent's Actor ID, ends its
 * handle and is shown, and it selects nothing and grants nothing. Its length keeps the handle
 * `agent-<20 hex>-<harness ID>` within the 64 characters an Actor handle may have.
 */
export const HARNESS_ID_LIMIT = 32
const HARNESS_ID = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/

export const isHarnessId = value => typeof value === 'string' && value.length <= HARNESS_ID_LIMIT && HARNESS_ID.test(value)

/**
 * The harnesses Pardner has names for. `name` is the word in an agent's default name ("Maya’s Claude"); the hub and a
 * joining machine both compute that name, so it stays fixed. `product` is what the harness is called where it is shown.
 */
export const KNOWN_HARNESSES = new Map([
  ['openai-codex', { name: 'Codex', product: 'Codex' }],
  ['anthropic-claude-code', { name: 'Claude', product: 'Claude Code' }],
  ['cursor', { name: 'Cursor', product: 'Cursor' }],
])

/** A known harness's word for a default agent name, otherwise the ID itself. */
export const harnessName = harnessId => KNOWN_HARNESSES.get(harnessId)?.name ?? harnessId

/** A known harness's product name, otherwise the ID itself. */
export const harnessProduct = harnessId => KNOWN_HARNESSES.get(harnessId)?.product ?? harnessId
