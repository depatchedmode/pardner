/**
 * A harness ID names the product an agent runs in. It is a label: it is hashed into the agent's Actor ID, ends its
 * handle and is shown, and it selects nothing and grants nothing. Its length keeps the handle
 * `agent-<20 hex>-<harness ID>` within the 64 characters an Actor handle may have.
 */
export const HARNESS_ID_LIMIT = 32
const HARNESS_ID = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/

export const isHarnessId = value => typeof value === 'string' && value.length <= HARNESS_ID_LIMIT && HARNESS_ID.test(value)

/** The harnesses Pardner has a name for. "Maya’s Claude" is an agent's default name, so these names stay fixed. */
export const KNOWN_HARNESSES = new Map([['openai-codex', 'Codex'], ['anthropic-claude-code', 'Claude'], ['cursor', 'Cursor']])

/** A known harness's name, otherwise the ID itself. */
export const harnessName = harnessId => KNOWN_HARNESSES.get(harnessId) ?? harnessId
