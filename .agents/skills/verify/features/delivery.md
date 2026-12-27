# Handoffs and agent delivery

## Sub-features

Atomic assignment and message handoffs, assigned review to-dos, lease claims, durable inbox receipt
before acknowledgement, acknowledgement replay, worker restart, and idempotent
effects. Accepted work may continue locally when new hub leases are unavailable.

## How to get to it (user POV)

From a task choose a **Recipient**, enter a **Handoff message**, then **Hand off**.
The CLI offers `handoff`, `mentions pending`, `mentions claim-next --request-id`
(optional `--ttl-ms`), `mentions ack`, and `mentions release`, backed by the
`/automerge/deliveries` routes. Register the human, builder, and reviewer Actors;
supply the current assignment revision and the returned claim token.
Repeating a successful `claim-next` with the same request ID replays the same
active claim; empty polls retain no request record. Successful request IDs expire
from the ledger one hour after their lease, subject to per-Actor and global caps.
As before, repeating `ack` with the same token returns `acknowledged: true, replayed: true`;
a wrong or expired token returns `STALE_CLAIM`. A real harness must persist receipt
before acknowledging a delivery.

## Driving it with CLI and worker subprocesses

Run `node --test test/pardner-cli-workflow.test.js test/acceptance-components.test.js`
and `npm run test:runtime`. The CLI test checks review assignment, completion, mention counts and stale task edits.
It also checks that standalone registration creates distinct 0600 Actor credentials
and that each Actor's ordinary operations and delivery calls continue through its
own credential. `test/automerge-sync-server.test.js` directly asserts that an Actor
credential cannot name another Actor for operations, pending delivery reads, claims,
acknowledgements, releases, service administration, or registering Actors, while its own operation and
empty-queue claim succeed.
The component worker test kills deterministic workers before acknowledgement and
after a saved effect, then inspects their durable SQLite inbox/effect counts and
the public task context. Expected: one completed delivery/effect and no duplicate
authored comment after replay. Idempotent effects come from the worker's
deterministic `--operation-id`, not from the ledger. The full acceptance scenario
adds browser handoff, lost sync-ack responses (not lost delivery acks), and
complete context/evidence checks. `test/mention-lifecycle.test.js` (full
`node --test` only) covers release, lease expiry, simultaneous claims, restart,
and comment-delete cancellation; `test/pardner-cli-mentions.test.js` (in
`npm run test:cli`) covers replica forwarding and `HUB_UNAVAILABLE` while
accepted work still saves locally. It also checks that `mentions pending` gives a
to-do's mention `request: { id, open }` with the `todos` ID, that completing the
to-do closes the request while its mention stays pending, that a plain @mention
has no `request`, and that a mention whose comment, assignee or completion can't
be read says so instead of reporting the request open.

`test/mention-reach.test.js` (in `npm run test:cli`) covers the warnings after a
saved message: an @name that matches no one, a recipient whose machine is offline
or was removed, and a hub that is gone or never answers. Expected: the message is
saved each time, and a recipient whose machine is connected gives no warning.

`pardner wait --after VERSION` uses the local board's Automerge heads. Save
`boardVersion` from `pardner status` before inspecting the board, then wait for an
Actor's mentions or a task's new comments with `--task`. The command returns all
matches through its returned board version. `pardner-cli-wait` covers catch-up across
restart, multiple matches, filtering, and a resumable timeout with exit 2.
`lifecycle-conformance` holds a save open, checks that a wait stays open until
the save reaches disk, then exercises disconnect cleanup and service shutdown.
`pardner-cli-mentions` exercises wakes from synced and offline writes through an
agent grant, Actor binding, and client shutdown with a wait open. The wait's
output is a notification. Claiming and acknowledging still use the hub ledger.

Open work waits start from the `boardVersion` of `open-work` with the same
`--goal` or `--vein`. Check the read gap, replay, restart, claim and timeout
in `test/pardner-cli-wait.test.js`, and the agent proxy in `test/client-cli.test.js`.
`test/work-read.test.js` covers reopening a task, vein or goal, linking, moving,
offline merges and resolving concurrent assignments. Its idle agent check merges
new work and an unrelated mention in one save. Both must appear before the
cursor advances. Check that a mention alone wakes either scope for the selected
Actor, and that an unscoped Actor wait, a scope without an Actor and a task
comment wait each retain their own filters. The same file covers assignments made
by someone else: new, changed, returned and reopened tasks wake the assignee, while
its own claims, ended tasks and disputed assignments do not. `pardner-cli-mentions`
assigns on the hub's machine and wakes an agent on another.
`test/lifecycle-conformance.test.js` checks the local save barrier, an in-memory version and cancellation.
When changing the scan, measure a 500-task goal after a comment, a task edit
and a parent change. Check catch-up from an older version separately.
Waits read the saved board without copying it and share one reading of each save
(`lib/saved-board.js`). `test/workspace-wait-parity.test.js` checks that agents are
told the same as by the earlier waits that each copied the board
(`support/copying-waits.js`), over generated overlapping writes from three machines
with memory ahead of the disk. `PARDNER_WAIT_SEEDS`, `PARDNER_WAIT_FIRST_SEED` and
`PARDNER_WAIT_STEPS` widen it. Measure a save with writes overlapping it and 0, 1, 4
and 32 agents waiting, and a comment edit and a vein rename with agents waiting on veins
and goals: the cost must not grow with the number waiting. Writes overlap a save when
they arrive from a linked machine or at a standalone `pardner serve`. A local client
sends its own one at a time. Any member can also send thousands of changes made side by
side: measure a save of 1,000 and 5,000 of them, which must not take longer than on `main`.

For provider-bridge changes, inspect the relevant `test/bridge-*.test.js` and
`test/codex-bridge-adapter.test.js` assertions; use synthetic fixtures first.
Queued agent mentions are bound to the authorizing comment's content digest,
revision, and editor; a changed or deleted originating comment keeps the delivery
blocked with a reason (`test/bridge-review-regressions.test.js`,
`test/agent-bridge.test.js`, [bridge guide](../../../../docs/PARDNER-BRIDGE.md)).
`bridge-process` kills a CLI bridge mid-dispatch with SIGKILL, checks that
`bridge status` reports it stale rather than running or connected while the
in-flight dispatch stays unaccepted, reports it uncertain while
`bridge approve-cleanup` holds the inbox and stale again once that command is
killed, then restarts it and reconciles that dispatch from harness history
without a second turn.
Do not invoke real provider/remote rehearsal scripts merely because their paths
appear in a diff plan. A real-agent rehearsal is a separate requested exercise.

## Gotchas

Delivery leases are not execution locks. The CLI workflow's direct acknowledgements
exercise the protocol, not a durable production inbox. Use the worker/inbox checks
for receipt guarantees. Exactly-once fake effects do not establish arbitrary
external-side-effect idempotency. Preserve the boundary between automated worker
evidence and the two-machine real-agent rehearsal.

## Bounded three-agent review

[Three-agent runbook](../../../../docs/PARDNER-THREE-AGENT.md) and
[current readiness](../../../../docs/PARDNER-66-READINESS.md) distinguish the
PR70 historical native run from current-candidate evidence. Run
`node --test test/agent-bridge.test.js test/bridge-rehearsal-support.test.js test/three-agent-review.test.js test/three-agent-coordinator.test.js`
for durable context timing, retry after SQLite capacity failures, separate
worktrees, exact submission correlation, two-review same-SHA barriers, rejected
stale/edited/conflicted artifacts, and cancellation/drain containment. These
fixtures make no model requests. The rehearsal script's `--check` creates and
archives a disposable native session; do not run it under a no-archival boundary.
Native `--run` and the separate approval probe require explicit authorization.

Completion cleanup additionally requires local `bridge approve-cleanup` approval
with the bridge stopped. Shared task closure supplies eligibility, not authority.
`bridge-retirement`, `bridge-config-retirement`, and `bridge-review-regressions`
check scope/revision invalidation, revocation between effects, CLI approval and
interrupted retirement. These use disposable worktrees and fake archival adapters;
they do not authorize or establish real-thread cleanup.

Schema5 integration coverage checks `receipt.requestId` versus the stored
`operationId`/comment revision, combined cleanup-approval and context-timing
status, and preserved native replica credentials (`bridge-integration`). The same
file runs the bridge against a client project with an agent-grant credential:
`--token-file` configuration checks, the ticketed client project socket and a
mention dispatched to the granted Actor.
`agent-bridge`, `bridge-retirement`, `three-agent-review` and
`three-agent-coordinator` also reject unresolved operation-integrity contexts
before dispatch, cleanup effects or accepting review evidence, while retaining
conflict details/provenance. `operation-integrity` separately exercises real
HTTP 409 groups, replica convergence/restart and both browser engines.
