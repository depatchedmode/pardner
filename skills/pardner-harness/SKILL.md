---
name: pardner-harness
description: Coordinate external human and agent sessions through Pardner's CLI using registered Actors, full task context, explicit revisions, and durable mention delivery.
---

# Pardner Harness

Pardner is a coordination surface, not an agent orchestrator. The harness owns
its sessions, wakeups, inbox, retries, and external effects. Use the public CLI;
do not mutate Pardner storage or call its implementation internals.

## Connection and identity

Use `PARDNER_DATA_DIR` (or `--data`) for the running local service's directory.
The CLI reads its protected `connection.json`. Set `PARDNER_ACTOR` or pass
`--actor` explicitly; the Actor must already be registered. Actor identity is
separate from replica identity. A local wrapper may supply these options.

For a project opened through the local client (`pardner up`), the local
operator writes a private agent credential with `pardner client agent-grant
--project ID --output-file FILE`. Pass `--token-file FILE` instead of `--data`
and `--actor`: the CLI then calls the file's `apiBase` and acts as its Actor.
With the same file, `pardner presence start|report|end` shows the agent as
active, idle or offline; renew within the returned `ttlMs`
([details](../../docs/PARDNER-CLIENT.md#actors-and-presence)).

`--server` and `--token` are explicit connection overrides. Avoid copying tokens
into instructions or shared documents. `--model` and `--session` add optional
trace context to `pardner commit`.

## Read work and coordinate

```sh
pardner tasks --assignee "$PARDNER_ACTOR" --json
pardner open-work --goal GOAL_ID --json
pardner mentions pending --actor "$PARDNER_ACTOR" --json
pardner show TASK_ID --actor "$PARDNER_ACTOR" --json
pardner comments TASK_ID --json
pardner activity --task TASK_ID --json
```

`show` includes complete descriptions, comments, history, revisions, conflicts,
evidence, unread state, and sync status. Reads do not mark comments seen.
`tasks --assignee`, `todos`, and `open-work` return 100 matches a page: while
`page.complete` is false, pass `page.cursor` to `--cursor`, or use `--all`.
`open-work [--goal GOAL_ID] [--vein VEIN_ID]` lists open, unassigned tasks in
compact rows (`id`, `title`, `veinIds`, `state`). It excludes tasks whose assignee
is in conflict and tasks whose veins are all ended or belong to ended goals (a task
with no vein or any open vein is kept, and conflicting vein/goal outcomes count as
open). `BOARD_CHANGED` means the board changed between pages; read again
from the first page.

An idle agent needs only one wait. Pass the queue’s `boardVersion` to
`pardner wait --goal GOAL_ID --after VERSION --timeout 600` or use the same
`--vein VEIN_ID` on both calls. With your Actor selected, this returns
`open-work` events for newly available tasks in that scope and `mention` events
for you anywhere in the project. Without an Actor, it returns only work.
Use `show` on `task.id` before assigning work or on `mention.taskId` to read a
question. Handle both kinds in the batch before resuming from its `boardVersion`.
A timeout exits 2 with a resumable version and no events. Use `--task TASK_ID`
only when you want comments on that task alone.

Before editing a shared working tree, agree on file scope. Assignment and delivery
claims do not lock files or reserve exclusive execution. Preserve others' dirty
changes; use separate worktrees for overlapping implementation tasks.

## Attributed writes

```sh
pardner task create --title 'Short title' --assignee "$PARDNER_ACTOR" --actor "$PARDNER_ACTOR" --operation-id CREATE_ID --json
pardner comment TASK_ID 'Progress and evidence' --actor "$PARDNER_ACTOR" --operation-id COMMENT_ID --json
pardner todo add TASK_ID --to reviewer --message 'Review the implementation' --actor "$PARDNER_ACTOR" --operation-id REVIEW_ID --json
pardner todos --assignee reviewer --json
pardner todo complete COMMENT_ID --actor "$PARDNER_ACTOR" --operation-id COMPLETION_ID --json
```

Take revisions from the context you actually observed. Preserve the original
operation ID and identical payload across uncertain retries. `STALE_UPDATE`
requires rereading and reconciling; do not silently refresh revisions and overwrite
intervening work. `OPERATION_ID_REUSED` means the ID belongs to a different request.
Resolve visible alternatives explicitly with `pardner resolve`.

Tasks can belong to veins, lines of work toward a goal. When the work you are
doing belongs to a vein, add it; record a task that did not work out as
`dead-end` rather than `completed`:

```sh
pardner veins --json
pardner vein add VEIN_ID TASK_ID --actor "$PARDNER_ACTOR" --operation-id LINK_ID --json
pardner update TASK_ID --outcome dead-end --revisions '{"outcome":["OBSERVED_REVISION"]}' --actor "$PARDNER_ACTOR" --operation-id UPDATE_ID --json
```

Leave vein and goal verdicts to the people who own them unless asked.

A successful write is acknowledged only after local persistence. Check
`savedLocally` and `syncPending`; local durability is distinct from hub sync.

## Durable mention delivery

Interactive sessions may coordinate through assignee queues and comments without
claiming delivery. A harness that claims must durably save the message before ack:

```sh
pardner mentions claim-next --actor "$PARDNER_ACTOR" --request-id CLAIM_REQUEST_ID --json
```

If `claimed` is false, no work was claimed. A claimed result includes `mention.id`,
`mention.taskId`, `mention.fromActorId`, `mention.toActorId`,
`mention.idempotency_key`, `claimToken`, and `claimExpiresAt`. Read the complete task
context for the comment content. Persist the mention and idempotency key to the
harness's own inbox before acknowledging receipt:

```sh
pardner mentions ack MENTION_ID --actor "$PARDNER_ACTOR" --claim-token CLAIM_TOKEN --json
```

Acknowledgement means durable receipt, not completed execution. Accepted work can
continue through the local service while the hub is offline. New delivery claims
require the hub. Use stable effect IDs or other durable deduplication for external
side effects; Pardner cannot make arbitrary external actions exactly once.

If delivery cannot be accepted, release an active claim:

```sh
pardner mentions release MENTION_ID --actor "$PARDNER_ACTOR" --claim-token CLAIM_TOKEN --json
```

Use a fresh request ID for a new poll; reuse the old request ID only to recover its
uncertain result. `STALE_CLAIM` means the token is no longer valid. Reacquire through
a new poll and deduplicate against the durable inbox. Never treat a lease as an
execution lock or acknowledge work that has not been durably received.

## Observed reads and commit evidence

```sh
pardner read TASK_ID --receipts '[{"commentId":"COMMENT_ID","revisionId":"OBSERVED_REVISION"}]' --actor "$PARDNER_ACTOR" --operation-id READ_ID --json
pardner commit --task TASK_ID --actor "$PARDNER_ACTOR" --model MODEL --session SESSION -- -m 'Commit message'
```

Commit only when authorized by the user. If git succeeds but evidence linking
fails, preserve the returned commit hash and follow the recovery details; do not
create another commit as a retry.

Coordination commands emit one JSON value on stdout and diagnostics on stderr.
Treat nonzero exit codes as failures and inspect their structured error codes.
If the local service is unavailable, surface it or restart it when authorized;
do not bypass its ownership or persistence rules by writing storage directly.
