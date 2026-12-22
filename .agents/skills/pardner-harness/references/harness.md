# Harness reference

For programs that run agent sessions, and for the standalone service
(`pardner serve`). An agent working from a board does not need this file; the
[working loop](../SKILL.md) is enough. The harness owns its sessions, wakeups,
inbox, retries, and external effects. Use the public CLI; do not mutate Pardner
storage or call its implementation internals.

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
active, idle or offline; renew within the returned `ttlMs`. `docs/PARDNER-CLIENT.md`
in the Pardner repository has the details.

`--server` and `--token` are explicit connection overrides. Avoid copying tokens
into instructions or shared documents. `--model` and `--session` add optional
trace context to `pardner commit`.

## Retries and revisions

Take revisions from the context you actually observed. Preserve the original
operation ID and identical payload across uncertain retries. `STALE_UPDATE`
requires rereading and reconciling; do not silently refresh revisions and overwrite
intervening work. `OPERATION_ID_REUSED` means the ID belongs to a different request.
Resolve visible alternatives explicitly with `pardner resolve`.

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
