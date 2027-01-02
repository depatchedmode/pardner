# Lifecycle ordering model

A bounded, code-mapped model of how the Pardner hub admits requests, returns
local-save receipts and hub persistence acknowledgements, and shuts down, with
one enrolled replica. It covers the properties listed in issue #97 for the
runtime repairs in #89 and #90. It is a follow-up to that qualified stack, not
an additional merge gate.

| Command | Purpose | Cost |
| --- | --- | --- |
| `npm run verify:model` | Drift check of the mapped sources, then the bounded model check with coverage witnesses | about 10 s, under 1 GB |
| `npm run verify:model -- --mutate NAME` | Mirror one source mutation in the model and print its counterexample | under 5 s |
| `npm run verify:model:mutations` | Mutate disposable copies of the real sources and show that the implementation checks, the drift check and the model each catch them | about 30 s |
| `npm run test:runtime` | Includes the implementation checks and the checker self-test | about 10 s |

Agents use the [verify-lifecycle-model skill](../.agents/skills/verify-lifecycle-model/SKILL.md).
The recorded outcomes are in [evidence/lifecycle-model.json](evidence/lifecycle-model.json).

## Tooling choice

The issue names TLA+ with TLC as the expected starting point. This repository
instead uses a small explicit-state checker written in Node
(`formal/lifecycle/checker.js`, about 170 lines) with the model written as
guarded actions in `formal/lifecycle/model.js`. Reasons:

- The project pins exactly one runtime, Node 24.11.1, and its verification
  policy requires every check to be repeatable from that toolchain. No Java
  runtime is installed on the development host, and TLC would add a JVM plus a
  pinned `tla2tools.jar` to provision for every contributor and agent shell.
- The model is tiny. Its default bound explores 344,898 states in about ten
  seconds; breadth-first enumeration with weak-fairness analysis over strongly
  connected components is sufficient and needs no symmetry or symbolic machinery.
- Keeping the model in the same language and directory as the code lets each
  action carry its source anchors, lets one command run the drift check and the
  model check together, and lets `node --test` exercise the checker itself.
- The cost is the absence of an independent, widely reviewed tool. The checker
  is therefore itself tested: every mirrored mutation must produce a
  counterexample on the expected property, every coverage witness must be
  reachable, and the state limit must stop exploration (`test/lifecycle-model.test.js`).

The actions are written as guards and effects on a plain state record, so a
port to TLA+ is mechanical if an independent checker is wanted later: each
action becomes a TLA+ action, `within` becomes a conjunction of `<=`, the
invariants become `INVARIANT`s and the progress property becomes
`stopping ~> done` under `WF_vars` of the fair actions.

## Mapping to the implementation

The earlier mapping was recorded against source revision `d849d26a51d27b2788092bdbae0c08a280ab1616`. That review, for
[#77](https://github.com/depatchedmode/pardner/issues/77), confirmed that the control pane's routes sit behind the same
admission middleware and that it closes after `listenersClosed` and before `store.close()`; no action changed.
`formal/lifecycle/mapping.json` holds that revision and the SHA-256 of each
mapped file; `npm run verify:model` fails with exit code 2 when any of those
files changes or when an anchor string no longer occurs exactly once.

The #254 mapping review covered the standalone genesis identity and the key
used to verify a hub checkpoint. The changes leave the modeled request,
persistence and shutdown order intact. The check reached all ten witnesses
across 174,614 states. Checkpoint signature verification has its own runtime
tests.

State abstraction. Document heads are a pair `{r, h}`: the number of
replica-authored edits and hub-authored operations the document contains. Each
side authors edits sequentially, so Automerge `hasHeads(doc, heads)` is the
componentwise comparison `within(heads, doc)`. `hub` is the hub's in-memory
document, `disk` the heads the hub has persisted (`DurableRepo.persistedHeads`),
`replica` the replica's document and `acked` the replica's `acknowledgedHeads`.
Requests are a fixed pool: `hubOps` operations, `ackAttempts` sync-ack requests,
and one WebSocket upgrade. Each request records its connection (`none`, `active`,
`idle`, `ws`, `closed`) and whether it is keep-alive.

| Action | Fair | Code it abstracts | Atomicity assumption |
| --- | --- | --- | --- |
| `Arrive(op)`, `Arrive(ack)` | no | `setupHTTPAPI` first middleware (`automerge-sync-server.js`): 503 with `Connection: close` when `stopping`; else the route is reached | `stopping` is read synchronously in the first middleware, so admission is decided atomically on arrival. A request arrives on a new connection only while the listener is open, or reuses another request's idle keep-alive connection (pipelining) |
| `UpgradeArrive` | no | `wsUpgradeHandler`: 503 reject when `stopping`, else `handleUpgrade` | same as above; an accepted upgrade is a `ws` connection |
| `ReplicaEdit` | no | `Workspace.execute` on the replica | the replica's own local-save barrier is the same `apply()` path as `Handle(op)`; it is folded into one step on the replica side |
| `SyncUp` | no | native sync delivers a replica edit; `DurableRepo` patches `storage.saveDoc` into a throttled `background()` save; `background()` drops the save once `closing` | the hub document gains one edit atomically; consecutive pending background saves coalesce because `persistDocument` reads the current document when it runs. Allowed while the store is open, which over-approximates the real cut at `client.terminate()` |
| `SyncDown` | no | native sync delivers a hub operation to the replica | atomic |
| `ReplicaSendAck` | no | `synchronizeAcknowledgement`: `requestedHeads = getHeads(doc)`, then `ackStep`'s `begin` (`lib/ack-step.js`) asks for the local save and the request, then `POST /automerge/sync-ack` | the requested heads are snapshotted before the request; the request then arrives through `Arrive(ack)` |
| `StopBegin` | no | `stop()`: `this.stopping = true`, `server.close()` on every listener, `client.terminate()` on WebSocket clients | all synchronous before the first `await`; `server.close()` closes connections that are idle at that moment |
| `IdleConnectionEnds` | no | client closes a keep-alive socket, or Node's `keepAliveTimeout` fires | neither is assumed to happen (unfair), so the model cannot rely on the 5 s timeout |
| `Handle(op)` | yes | `WorkspaceRuntime.execute` (refuses after `stopController.abort()`), `Workspace.apply`: `handle.change`, then `repo.flush` enqueued. The hub's membership record gate (`WorkspaceRuntime.addRecords`, `POST /automerge/membership/records`) is the same kind of request: it joins the operation queue, saves the records to the record store, makes one `handle.change` and answers after `repo.flush` | the change and the flush enqueue are one step; `STORAGE_FAILED` is the failure outcome of the flush |
| `Handle(ack)` | yes | `WorkspaceRuntime.acknowledge` (no readiness guard), `Workspace.acknowledge`: `hasHeads` check, then `repo.flush` | same |
| `PersistRun` | yes | `DurableRepo.enqueue` runs one job at a time. `persistDocument` updates `persistedHeads` after publication. A publication failure is returned to the caller. A soft-due save arms the idle-compaction timer after its publication | The model advances acknowledged storage heads in one step on success. Cleanup is best effort after publication and does not change the model's heads. `storageFailures` bounds publication failures. Arming a timer changes no modeled state; the job it queues later is `BackgroundEnqueue` |
| `BackgroundEnqueue` | no | A background job that brings no new change: the idle compaction, queued by its timer (`this.enqueue(() => this.compactDocument(...))`) 2 s after a soft-due save or the open-time arming (`compactWhenIdle`, once the first background pass settles). The timer and `compactWhenIdle` queue nothing once `closing` is set | Appends a `bg` job, or coalesces with one already last in the queue. Optional (storage layout decides whether a timer is armed and when it fires), allowed while the store is open and not closing. `compactDocument` snapshots only heads a save already wrote and returns otherwise, so the job never advances disk past saved heads; running it as a `bg` job, which persists the hub's heads, over-approximates that. The `background-after-close` mutation lets the job arrive after closing began, including after the lease was released |
| `Respond` | yes | `res.json(...)` of the receipt or acknowledgement; `res.once('finish')` | writing the response and the socket becoming idle (keep-alive) or closed are one step |
| `ReclaimIdle` | yes | `listen()` finish hook: `if (this.stopping) setImmediate(() => server.closeIdleConnections())` | the `setImmediate` callback eventually runs (fair); modeled for any idle connection while stopping, which also covers the idle connections `server.close()` closed itself |
| `ListenerClosed` | yes | `server.close` callbacks settle (`listenersClosed`) | fires once no connection is active, idle or upgraded; one listener stands for the HTTP and WebSocket listeners, which `stop()` closes together with `Promise.allSettled` |
| `StoreCloseBegin` | yes | `await this.store.close()` after `listenersClosed`; `closeResources`: `abort()`, `await workspace.queue`, a pending hub-state write settles, `repo.shutdown()` drops every pending idle-compaction timer and then sets `closing` | `workspace.queue` is already drained because every operation arrives through a drained listener. The upstream `Repo.shutdown()` flush is a no-op once `closing` is set, so the model does not persist anything here. No timer remains to queue a job afterwards |
| `StoreCloseComplete` | yes | `await this.persistenceQueue`, then `lease.close()` and `closed = true` in `finally` | the queue drains before ownership is released; an idle compaction still queued drains as a no-op, since `compactDocument` returns once `closing` is set |
| `ReplicaReceive` | yes | `ackStep`'s `held` case: first guard `getHeads(doc) == requestedHeads && hasHeads(doc, hubHeads)`, with the facts read by `synchronizeAcknowledgement`; errors only set `acknowledgementError`, which the socket never writes | the response is consumed atomically up to the guard: the runtime has no `await` between the reply and its call to the second `repo.flush`; `DurableRepo.flush` enqueues the save only after awaiting the repo's readiness, so the local flush that follows is a separate step |
| `ReplicaAckCommit` | yes | `ackStep`'s `persisted` case: second guard after the local flush, then a `record` action with the requested snapshot that the runtime assigns to `acknowledgedHeads` | the guard and the assignment are synchronous; the recorded value is the requested snapshot, never the current heads |

What the model does not contain: Automerge merge semantics (heads are counters),
the replica's own storage, the delivery ledger, ticket minting,
origin and token checks, the machine handshake and signed-request checks, express
body parsing, and the JSON UI subscription socket. Each of those is either orthogonal to the five properties or handled by
other regression suites.

## Bounds, initial state, failures and assumptions

Default bounds: 2 replica edits, 1 hub operation, 1 acknowledgement attempt,
1 WebSocket upgrade, at most 1 persistence failure. Background jobs are not
bounded separately: consecutive ones coalesce, so the queue stays finite. Every
request may use a new connection with or without keep-alive, or reuse an idle connection. `stop()` may begin at any point, or
never. The initial state has empty documents, an open listener and an open
store. Failure cases: a persistence job fails (`STORAGE_FAILED` receipt or
failed acknowledgement), an acknowledgement is rejected with 503 or ignored
because the replica moved on, a request is pipelined after `stop()` began, a
keep-alive socket goes idle after the listener started closing, a synced change
is still unpersisted when the store closes.

Why these bounds cover the properties: two replica edits allow a newer edit to
exist both before the acknowledgement is answered and between the replica's two
guards; one hub operation exercises the receipt barrier and the replica's
`hasHeads(doc, hubHeads)` guard; one acknowledgement attempt already reaches
every outcome (acknowledged, not acknowledged, failed, rejected, ignored);
one failure distinguishes a failed from a successful barrier. The checker counts
the states reaching each coverage witness and exits with code 4 if any witness
becomes unreachable, so the bounds cannot silently stop covering a scenario.

Wider bounds were also run once (see the evidence record): two acknowledgement
attempts add retry after rejection or failure and pass with 218,314 states
(1 replica edit) and 1,006,412 states (2 replica edits, about two minutes and
4 GB). They are not part of the routine command.

Environment assumptions: request arrival, replica edits, sync delivery, the
start of shutdown, and the end of an idle connection are environment actions
with no fairness. Fairness assumptions for the conditional progress property:
weak fairness of every system action listed as fair above. This is the issue's
"admitted work settles and relevant events run": handlers run, queued
persistence jobs complete (successfully or not), responses are written,
`setImmediate` callbacks run, `server.close` callbacks fire, and the store
close steps execute. Nothing is assumed about `keepAliveTimeout` or about
clients closing their sockets.

## Properties

| Issue property | Model property | Implementation check (real Node) |
| --- | --- | --- |
| A local-save receipt or hub acknowledgement is returned only after the persistence barrier succeeds | invariant `ReceiptAfterBarrier`: an operation with an `ok` receipt has its edit within `disk`; an acknowledged sync-ack has its requested heads and reported `hubHeads` within `disk` | `lifecycle-conformance`: receipt stays pending behind a held storage write, no receipt on a failed write; acknowledgement stays pending behind a held write; unknown heads are not acknowledged |
| Shutdown keeps storage available until admitted requests finish using it | invariant `StorageAvailableWhileAdmitted`: while the store is closed no request is admitted, flushing or responding and the persistence queue is empty | `lifecycle-conformance`: storage ownership observed at entry and exit of every write during an acknowledgement admitted before `stop()`; `close()` waits for a queued background save before releasing the lease, and the save is on disk after reopening |
| Once stopping begins, new HTTP requests and WebSocket upgrades are rejected | invariant `NoAdmissionWhileStopping` | `workspace-runtime`: pipelined request after `stop()` receives 503 with `Connection: close`. Upgrades after `stop()` are refused by the closed listener; see limits |
| An acknowledgement for older heads cannot mark newer local edits as synchronized | invariant `AckedHeadsPersisted`: `acknowledgedHeads` is always within `disk`, so `syncPending == false` implies every local edit is hub-persisted | `workspace-runtime`: a delayed acknowledgement does not clear newer local work |
| Under the fairness assumptions shutdown completes, including when an accepted keep-alive response becomes idle after listener closure begins | progress `ShutdownCompletes`: `stopping` leads to `done`; a fair stutter or fair cycle without `done` is a counterexample | `workspace-runtime`: a keep-alive socket that goes idle after `stop()` does not hold shutdown (3 s bound); an accepted acknowledgement completes after `stop()` began |

## Results

Recorded on 2026-11-28 with Node 24.11.1 against mapping revision
`bb00389c071fe84174ff86f654d2ef24a25f2984` (file hashes in `mapping.json`), after
the idle-compaction restructure below; the first results, of 2026-11-03, are in
the evidence record. No external tools.

Model check with the default bounds: 344,898 states, 1,578,491 transitions, about
10 s and 0.7 GB peak RSS. All four invariants hold and `ShutdownCompletes`
holds under weak fairness of the nine fair action families. Coverage witnesses
(states reaching each):

| Witness | States |
| --- | --- |
| acknowledgement admitted before stop() is still in flight while the listener drains | 79,672 |
| operation admitted before stop() is still in flight while the listener drains | 116,952 |
| keep-alive connection becomes idle after stop() began | 40,898 |
| request rejected with 503 after stop() began | 2,820 |
| persistence failure reported to a request | 65,374 |
| acknowledgement for older heads pending while the replica has newer edits | 47,260 |
| replica edits acknowledged | 1,844 |
| hub operation acknowledged by the replica | 4,190 |
| synced change still unpersisted when shutdown completes (never acknowledged) | 3,248 |
| shutdown completed with every persisted head acknowledged | 168 |
| idle compaction queued before any change reached the hub | 2,776 |
| idle compaction still queued when the store begins closing | 228 |

Mutation demonstration (`npm run verify:model:mutations`). Each row mutates a
disposable copy of the real source file, runs the named implementation check in
the copy, runs the drift check against the copy, and runs the mirrored model
mutation. All nine controls passed unmutated; the working tree's mapped-file
hashes were identical before and after; every copy was restored and removed.

| Mutation of real source | File | Implementation check | Drift check | Mirrored model mutation |
| --- | --- | --- | --- | --- |
| `apply()` returns `savedLocally` without awaiting the flush | `lib/workspace.js` | caught: receipt test failed | reported | counterexample on `ReceiptAfterBarrier` |
| `acknowledge()` responds without awaiting the flush | `lib/workspace.js` | caught: acknowledgement test failed | reported | counterexample on `ReceiptAfterBarrier` |
| `acknowledge()` skips the `hasHeads` check | `lib/workspace.js` | caught: unknown-heads test failed | reported | counterexample on `ReceiptAfterBarrier` |
| `synchronizeAcknowledgement` records current heads without the guards (since the pure acknowledgement step, `ackStep` in `lib/ack-step.js`) | `lib/workspace-runtime.js`, now `lib/ack-step.js` | caught: delayed-acknowledgement test failed | reported | counterexample on `AckedHeadsPersisted` |
| stopping middleware removed | `automerge-sync-server.js` | caught: pipelined 503 test failed | reported | counterexample on `NoAdmissionWhileStopping` |
| `stop()` closes the store before the listeners drain | `automerge-sync-server.js` | caught: a write ran with the store closed | reported | counterexample on `StorageAvailableWhileAdmitted` |
| `closeResources` releases the lease before draining | `lib/workspace-runtime.js` | caught: a queued save finished without the lease | reported | counterexample on `StorageAvailableWhileAdmitted` |
| idle-reclaim finish hook removed | `automerge-sync-server.js` | caught: shutdown exceeded the 3 s bound | reported | counterexample on `ShutdownCompletes` (fair stutter) |
| `background()` no longer drops work once `closing` | `lib/durable-repo.js` | caught: a background save ran after the store closed | reported | counterexample on `StorageAvailableWhileAdmitted` (a job queued after the lease was released) |

The remaining model mutation, `upgrade-while-stopping`, has a counterexample in the
model but no implementation mutation: see limits.

Observation, not a defect: the model reaches shutdown with a synced replica
change in memory but not on the hub's disk (3,248 states). This matches the
code: `DurableRepo.shutdown()` sets `closing` before the upstream flush, so a
change that only had a pending throttled background save is not written. Such a
change was never acknowledged, the replica keeps it with `syncPending`, and the
acknowledgement protocol re-persists it after restart. No listed property is
violated; the behavior is now explicit.

## Operation-integrity mapping review (2026-11-04)

The #61 integration refreshes hashes for `lib/workspace.js` (request identity in
receipts and conflict-aware snapshot projection) and `automerge-sync-server.js`
(the integrity error's HTTP 409 mapping). Admission, persistence barriers and
shutdown ordering are unchanged; model actions and mutation anchors remain
applicable. The default check passed again: 174,614 states, 679,456 transitions,
all invariants, progress and coverage witnesses. See `operationIntegrityMappingReview`
in the evidence JSON for exact hashes. The wider-bound and mutation runs above
remain historical evidence, not fresh runs for this candidate.

## What the model assumes about Node boundaries

The model keeps these facts as assumptions and relies on the real Node tests
for them:

- `http.Server.close()` refuses new connections and closes idle connections at
  the moment it is called, and its callback fires only after every connection
  has ended. Covered by the pipelined-request and in-flight acknowledgement
  tests in `test/workspace-runtime.test.js`.
- A keep-alive socket whose response finishes after `close()` was called is not
  reclaimed by Node until `keepAliveTimeout` (5 s by default) unless
  `closeIdleConnections()` is called again. The finish hook does that on the
  next `setImmediate`. The model treats the hook as a fair action and the
  timeout as unfair; the 3 s bound in "does not let a keep-alive socket that
  goes idle after stop() begins hold shutdown" establishes the real timing.
- `stopping` is set before any `await` in `stop()`, and the first middleware
  reads it synchronously. There is no window in which a request parsed after
  `stop()` began is admitted.
- `res.once('finish')` fires after the response body has been handed to the
  socket; the socket's keep-alive state is then idle. Node, not Pardner, decides
  the keep-alive status from the request headers.
- The persistence queue is a promise chain; a job enqueued before `closing`
  completes before `shutdown()` resolves. The conformance test "drains queued
  persistence before releasing the storage lease" observes this with a held
  write.

## Limits

- A passing check establishes the properties within the declared model, bounds
  and assumptions only. It does not prove the JavaScript, Node internals,
  Automerge, filesystem durability, power-loss recovery, real-agent behavior or
  physical-device behavior. The conformance tests observe process-level
  boundaries only.
- Heads are counters. Concurrent edits that merge, conflict or are received out
  of order are outside this model; the conflict and acceptance suites cover them.
- The replica's own persistence barrier is folded into `ReplicaEdit`; its
  `savedLocally` receipt is the same `apply()` code the hub-side `Handle(op)`
  maps to, and the same conformance test exercises it.
- The upgrade guard in `wsUpgradeHandler` is defense in depth: an upgrade
  arriving after `stop()` is refused by the closed listener before the handler
  runs, so no real Node test distinguishes the guard's presence. The model keeps
  it because the guard is the only protection for an upgrade parsed on an
  already-accepted keep-alive connection, and the mirrored model mutation shows
  the invariant would detect its removal.
- One listener stands for the HTTP and WebSocket listeners. They
  share `listen()`, the middleware and `stop()`; the model does not explore
  listener-specific interleavings.
- The drift check compares whole files. Any edit to a mapped file, including a
  comment, requires a mapping review and `--accept-drift`. This is deliberate:
  the mapping is the claim that the model still describes the code.
- The mutation runner demonstrates nine mutations. It does not measure mutation
  coverage of the mapped files in general.

## Maintenance

- Run `npm run verify:model` whenever a mapped file changes. On drift, follow
  the [skill](../.agents/skills/verify-lifecycle-model/SKILL.md): re-review the
  listed actions, update anchors, mutations, witnesses or properties, then record
  the mapping with `--accept-drift` and rerun. Describe the model change in the PR.
- Add a witness for every new scenario an action is meant to cover; the check
  exits with code 4 if a witness becomes unreachable.
- When adding an implementation mutation, use an existing or new real Node test
  that fails for that defect, and give the model a mirrored mutation so both
  arms stay distinct and both are exercised by the runner.
- Update the results in this document and in `docs/evidence/lifecycle-model.json`
  when the mapping revision, bounds or outcomes change. Those files are guidance;
  the routine command is the live result.

## Security integration mapping review (2026-11-04)

The current mapping records source revision `509a8357a4ef0197825eacf70a5d7a5504fb1795`.
The security integration narrows native admission to enrolled credentials, validates
loopback-only insecure listeners, partitions pairing budgets and installs framing
headers synchronously before the stopping guard. Query credential parsing now uses
a fixed URL base so IPv6 binds work. Persistence/acknowledgement barriers, head
guards, idle reclamation and listener-before-store shutdown order are unchanged.
No model action, invariant, witness or mutation anchor needed modification.

Fresh default check: 174614 states, 679456 transitions, all four invariants and
`ShutdownCompletes` hold; all ten witnesses remain reachable. The model assumes
an enrolled replica and excludes credential/ticket internals. Prior wider-bound
and mutation evidence above is historical, not freshly rerun for this candidate.
The security review record in `docs/evidence/lifecycle-model.json` retains the new
mapping and observed duration; implementation checks are reported separately in
`SECURITY-INTEGRATION.md`.

## Oversize request message mapping review (2026-11-08)

The current mapping records source revision `124a69e9b7599c315aaddec8a9633887dfa91b80`.
Only `automerge-sync-server.js` changed: the JSON body limit is named (`100kb`, the
body-parser default, so admission is unchanged) and an `entity.too.large` parse
error now answers 413 with a size message instead of the generic 400. The error
is raised before any route handler, so no operation is admitted, persisted or
acknowledged, and body parsing stays outside the model. No model action,
invariant, witness or mutation anchor needed modification.

Fresh default check: 174614 states, 679456 transitions, all four invariants and
`ShutdownCompletes` hold; all ten witnesses remain reachable. Prior wider-bound
and mutation evidence above is historical, not freshly rerun for this candidate.
See `oversizeRequestMessageReview` in `docs/evidence/lifecycle-model.json`.

## Standalone LAN removal mapping review (2026-11-09)

The current mapping records source revision `182a8fb2706e91459a4ee9c15ad64d5d6048b41e`.
Only `automerge-sync-server.js` changed: the standalone service no longer opens
LAN listeners or serves `/pardner/pair` and `/pardner/access`, and the loopback
check for control routes moved unchanged to `lib/loopback.js`. The listener set
that `stop()` closes together shrinks to the HTTP and WebSocket listeners. Both
still pass through `listen()`, the stopping 503 middleware stays first, and
`stop()` still closes the listeners, terminates WebSocket clients and awaits
`listenersClosed` before it closes the store. No model action, invariant or
witness changed; the `close-store-before-drain` mutation text dropped its
`lanServers` line.

Fresh default check: 174614 states, 679456 transitions, all four invariants and
`ShutdownCompletes` hold; all ten witnesses remain reachable. The mutation
demonstration was rerun: all eight mutations were caught by their implementation
check, reported as drift and reproduced as a model counterexample, with the
working tree unchanged. Prior wider-bound evidence above is historical. See
`standaloneLanRemovalReview` in `docs/evidence/lifecycle-model.json`.

## Machine handshake mapping review (2026-11-11)

The current mapping records source revision `ff19342b18c8847b6981a31e0bdeb71fa9b5d63d`.
`automerge-sync-server.js` and `lib/workspace-runtime.js` changed (#199). The
acknowledgement route is still reached only after the stopping middleware and
admission; admission now accepts the local API token or a request signed by a
member machine's key within a session, and a refused signature is a failed
acknowledgement (`ReplicaReceive`). The new `/session` routes and
`/automerge/hub/resume` sit behind the same middleware and listener drain and never
touch the persistence queue. A native upgrade still becomes a WebSocket client at
`handleUpgrade`, which `stop()` terminates; it reaches Automerge only after the
machine handshake. On the replica, the socket opens with the handshake and the
acknowledgement request is signed; `synchronizeAcknowledgement`'s guards and
`closeResources` are unchanged. Records offered in a welcome or a membership
exchange join the grow-only store and are written back by the existing harvest.
No action guard, effect, atomicity, invariant, witness or mutation text changed;
the notes on `Arrive(ack)` and `UpgradeArrive` describe the new admission.

Fresh default check: 174614 states, 679456 transitions, all four invariants and
`ShutdownCompletes` hold; all ten witnesses remain reachable. The mutation
demonstration was rerun: all eight mutations were caught by their implementation
check, reported as drift and reproduced as a model counterexample, with the
working tree unchanged. Prior wider-bound evidence above is historical. See
`machineHandshakeReview` in `docs/evidence/lifecycle-model.json`.

## Plain string storage mapping review (2026-11-11)

For #208, workspace reads unwrap immutable strings and membership write-back
encodes string values. Re-reviewed `ReplicaEdit`, `SyncDown`, `ReplicaSendAck`,
`Handle`, `Respond`, `StoreCloseBegin`, `StoreCloseComplete`, `ReplicaReceive`
and `ReplicaAckCommit`: guards, effects, persistence barriers and atomicity are
unchanged. Only the membership write-back source anchor changed; no model
transition, invariant, witness or mutation needed changing.

Fresh default check: 174,614 states, 679,456 transitions, all invariants,
progress and witnesses pass. All eight mutation demonstrations were caught by
implementation checks, reported as drift and reproduced by model counterexamples.
See `plainStringStorageReview` in the evidence JSON. The model still excludes
field merge semantics; those are covered by the operation and conflict tests.

## Trust stage 1 integration mapping review (2026-11-11)

The current mapping records source revision `925898299a680da92a8e49106388696455b90676`,
the integration of #210, #211, #213 and #214. All three mapped runtime files had
changed since the handshake review. In `lib/workspace.js` and
`lib/workspace-runtime.js`, #211's reads unwrap immutable strings, and both
membership writes (the harvest write-back and the hub's record gate) now encode
records with `storageValue`. Each is still one `handle.change`. The write-back is
a local edit without a request (`ReplicaEdit`); the gate joins the operation
queue and answers after `repo.flush` (`Arrive(op)`, `Handle(op)`, `Respond(op)`).
A hub's status also reports its live sync sessions (`syncPeers`), and a
replica's `hubRefusal` keeps the refusal's details. Both are in-memory reporting
that touch neither persistence nor acknowledgement. In `automerge-sync-server.js`,
a removed machine that presents the key it held completes the handshake
signatures. It is then refused in `admit`, before any welcome, so it never
reaches `registerSyncSession` or the Automerge adapter. A native upgrade is still
a WebSocket client at `handleUpgrade`, which `stop()` terminates (`UpgradeArrive`).
The signed-session routes still never touch the persistence queue. No action
guard, effect, atomicity note, invariant, witness or mutation text changed; only
the gate anchor followed its line.

Fresh default check: 174614 states, 679456 transitions, all four invariants and
`ShutdownCompletes` hold; all ten witnesses remain reachable. The mutation
demonstration was rerun: all eight mutations were caught by their implementation
check, reported as drift and reproduced as a model counterexample, with the
working tree unchanged. See `trustStageOneIntegrationReview` in
`docs/evidence/lifecycle-model.json`.

## Membership consent mapping review (2026-11-11)

The mapping records source revision `0ee274a88ebedb53adef35879122593b6dcc9fd2`.
Membership now counts a certification only with its machine's consent, and a
person's ID is derived from the key they were admitted with. The only mapped
change is in `lib/workspace-runtime.js`: the standalone service's throwaway
genesis names the person ID derived from its one-time key. `standaloneGenesis`
is a pure record builder called in `init` before the record store, the
repository or any listener exists, so it touches no request, persistence
barrier, acknowledgement or shutdown step. No action guard, effect, atomicity
note, invariant, witness or mutation text changed, and no anchor moved.

Fresh default check: 174614 states, 679456 transitions, all four invariants and
`ShutdownCompletes` hold; all ten witnesses remain reachable. The mutation
demonstration was rerun: all eight mutations were caught, reported as drift and
reproduced as a model counterexample, with the working tree unchanged. See
`membershipConsentReview` in `docs/evidence/lifecycle-model.json`.

## Durable restored-hub state mapping review (2026-11-11)

The mapping records source revision `d20c2a9086d821064481be320afde3a8fa395cb4`.
A hub that waits after a restore now saves that state durably. In
`lib/workspace-runtime.js`, `startHubState` writes the waiting state, its fixed
comparison point and the newest checkpoint seen together with the new file
identity, in one atomic write before the repository opens; `noteCheckpoint`
saves a newly learned waiting state or a newer checkpoint before it answers,
and does nothing once the runtime is stopping; `resumeHub` saves before it
returns. These writes go through one serialized chain, and `closeResources`
lets a pending write settle before `repo.shutdown()` and the lease release.
That is a new anchor in `StoreCloseBegin`; it admits no request and touches no
document persistence, so its guard and effect are unchanged. In
`automerge-sync-server.js`, the handshake's screen awaits `noteCheckpoint`; it
still runs before any welcome and never reaches the Automerge adapter
(`UpgradeArrive`). The `lease-before-drain` mutation's text follows the new
`closeResources` body; what it mutates is unchanged. No other action guard,
effect, atomicity note, invariant or witness changed. The hub's own waiting
state is outside the model's state; its kill and restart behaviour is checked
by `test/hub-restore.test.js`.

Fresh default check: 174614 states, 679456 transitions, all four invariants and
`ShutdownCompletes` hold; all ten witnesses remain reachable. The mutation
demonstration was rerun: all eight mutations were caught, reported as drift and
reproduced as a model counterexample, with the working tree unchanged. See
`durableHubStateReview` in `docs/evidence/lifecycle-model.json`.

## Uniform handshake mapping review (2026-11-11)

The mapping records source revision `3549af6a26652e22aac18a027b5e1849ce4cf307`.
In `automerge-sync-server.js`, `acceptMachine` no longer judges a machine
before it proves its key: every well-formed hello gets the same reply, and
membership, the checkpoint comparison, a waiting hub's record exchange and the
refusal all run in `admit`, after both signatures verify and before any
welcome. A native upgrade therefore still reaches `registerSyncSession` and the
Automerge adapter only as a current member (`UpgradeArrive`), and `stop()`
still terminates it. No action guard, effect, atomicity note, invariant,
witness or mutation text changed.

Fresh default check: 174614 states, 679456 transitions, all four invariants and
`ShutdownCompletes` hold; all ten witnesses remain reachable. The mutation
demonstration was rerun: all eight mutations were caught, reported as drift and
reproduced as a model counterexample, with the working tree unchanged. See
`uniformHandshakeReview` in `docs/evidence/lifecycle-model.json`.

## Signed changes mapping review (2026-11-11)

The mapping was first recorded at source revision `f514d0b902d3bce17017d599b0511df5005ed045`
and finally at `63cb8fc74c7939c1ad3407db1db92d0e47291ebe`.
Every change is now signed by the machine that makes it (`lib/attribution.js`,
not mapped), and the hub's persistence acknowledgement covers the board and its
signature document (#197).

- `lib/workspace.js`: `acknowledge(heads, signatureHeads)` refuses unless both
  are held, then one flush job persists both documents before it answers
  (`Handle(ack)`, `Respond`).
- `lib/workspace-runtime.js`: the replica requests both heads. Its first guard
  also requires the hub's reported signature heads to be held, and its second
  guard records both requested snapshots, never the current heads
  (`ReplicaReceive`, `ReplicaAckCommit`). `syncPending` stays true until both
  are acknowledged, so the model's heads now stand for the pair of documents
  (`ReplicaEdit`). Writing a signature into the signature document is a
  deferred local change off the acknowledgement path, like a membership
  write-back. `closeResources` stops asking the hub for signatures before
  `abort()`, writes pending signatures into the signature document after the
  operation queue drains and before `repo.shutdown()`, and closes the
  signature cache in `finally`, before the lease (`StoreCloseBegin`).
- `automerge-sync-server.js`: `sync-ack` passes the signature heads; a new
  signed route answers a member's question about a change's signature.
  `stop()` destroys connections that never carried a request: an aborted
  `fetch` can leave one open for three seconds, and it holds no modeled request
  (`StopBegin`).

No action guard, effect, invariant or witness changed. The `ack-before-persist`,
`stale-ack-accepted` and `lease-before-drain` mutation texts follow the new
code; what each mutates is unchanged. A later commit in the same change adds
people's names and each record signer's Actor to `attributionView`, which only
reads the record store when the board is read; the mapping was re-reviewed and
accepted again. A third commit paces the signature document's background saves
to at most one a second, by wrapping `storage.saveDoc` for that document only:
explicit flushes (`Workspace.apply` for the board, `acknowledge` and the
replica's acknowledgement for both documents, and `DurableRepo.shutdown`, whose
flush persists every document directly) never pass through it, and
`closeResources` clears its timer before `abort()` returns, so a pending one is
dropped like any background save once closing. It also starts background
checking only after `initialized` is set. Neither touches the board's
persistence, an acknowledgement guard or shutdown ordering; the mapping was
re-reviewed and accepted again. A later commit passes each record's position to
`recordEntry`, again only when the board is read, and the mapping was accepted
once more. The last one changes `lib/durable-repo.js`: Repo 2.5.1 throttles
sync-state saves per peer, not per document, so with a board and a signature
document per peer only one document's state in each window was saved. DurableRepo
now also saves each document's latest sync state, at most once a second per
document and peer, through the same `background()` path, which drops it once closing. These
are background jobs of a kind the model already has (`SyncUp`, `PersistRun`); no
request waits on them, and no guard or effect changed. The mapping was accepted
again.

Fresh default check: 174614 states, 679456 transitions, all four invariants and
`ShutdownCompletes` hold; all ten witnesses remain reachable. The mutation
demonstration was rerun: all eight mutations were caught by their implementation
check, reported as drift and reproduced as a model counterexample, with the
working tree unchanged. See `signedChangesReview` in
`docs/evidence/lifecycle-model.json`.

## Trust review follow-up mapping (2026-11-11)

The mapping records source revision `b6523dd53c4146037f6e70b914c47e30aa05bb37`.
Re-reviewed every action named by drift for `automerge-sync-server.js` and
`lib/workspace-runtime.js`. The missing-state growth check precedes welcome and
Automerge admission (`UpgradeArrive`). Resume publishes state only after its
serialized write; `StoreCloseBegin` still drains that queue before repository
shutdown and lease release. Record limits run before canonicalization in the
record gate and harvest; accepted writes retain their operation queue and disk
barrier (`Handle`, `Respond`, `ReplicaEdit`). No guard, effect, atomicity assumption,
anchor, invariant, witness or mutation changed. Restored-hub waiting and membership
remain outside the model and are exercised by the focused regression tests.

Fresh default check: 174614 states, 679456 transitions, all four invariants and
`ShutdownCompletes` hold; all ten witnesses are reachable. All eight mutations
were caught, reported as drift and reproduced by the model; the working tree was
unchanged. See `trustReviewThree` in the evidence JSON. Full verification and
qualification were deliberately deferred to keep the shared machine quiet.

## Signed changes and trust review follow-up, integrated (2026-11-11)

The two reviews above were made on sibling branches. Their integration
(`integration/trust-stage1`) records the mapping at source revision
`0254a245f23b572d83e68923e3cf19a1efdd236e`. Drift against the signed-changes
mapping was exactly the follow-up's change to `automerge-sync-server.js` and
`lib/workspace-runtime.js`, now beside the signed-changes code. Every action
named by drift was re-reviewed. The missing-state growth check still runs after
both signatures verify and before any welcome (`UpgradeArrive`). Hub-state
writes still drain in `closeResources` after pending signatures are written and
before `repo.shutdown()` and the lease (`StoreCloseBegin`). Record limits
precede the gate's single document change, and the two-document acknowledgement
is untouched (`Handle`, `Respond`, `ReplicaEdit`, `ReplicaReceive`,
`ReplicaAckCommit`). No action guard, effect, atomicity assumption, anchor,
invariant, witness or mutation text changed.

Fresh default check: 174614 states, 679456 transitions, all four invariants and
`ShutdownCompletes` hold; all ten witnesses are reachable. All eight mutations
were caught, reported as drift and reproduced by the model; the working tree was
unchanged. See `trustStageOneSignedIntegrationReview` in the evidence JSON.

## Attribution review mapping review (2026-11-11)

The attribution fixes (sign only what this machine's own write path made, bind
each signer line to its content, harden the signature document) changed
`lib/workspace.js` and `lib/workspace-runtime.js`. Drift named `ReplicaEdit`,
`SyncDown`, `ReplicaSendAck`, `Handle`, `Respond`, `StoreCloseBegin`,
`StoreCloseComplete`, `ReplicaReceive` and `ReplicaAckCommit`; each was
re-reviewed against the diff:
- `Handle`, `ReplicaEdit`: `Workspace.apply` makes its change through an
  injected write path (`WorkspaceRuntime.boardChange`, which signs exactly that
  change through `ChangeAttribution.change`), still synchronously before the
  flush. The record gate and record write-back use the same path, each one
  document change before its flush. The board's creation change is signed and
  cached in `createDocument` before the board is imported; nothing waits on it.
- `ReplicaSendAck`: `synchronizeAcknowledgement` first writes pending signatures
  into the signature document (a local change that only advances its heads) and
  sends no request while one is unwritten. That only withholds a request the
  unfair action already need not send. The requested-snapshot reads are
  unchanged.
- `ReplicaReceive`, `ReplicaAckCommit`, `Respond`: the guards and the
  two-document flush are unchanged. `attributionView` only adds read-only content.
- `SyncDown`, `StoreCloseBegin`, `StoreCloseComplete`: the mapped code is
  unchanged.

Changed: the `Handle` anchor (now `this.change(prepared.change)`), a new
`ReplicaSendAck` anchor for the unwritten-signature guard, and two mapping
notes. No guard, effect, atomicity assumption, invariant, witness or mutation
text changed.

Fresh default check: 174614 states, 679456 transitions, all four invariants and
`ShutdownCompletes` hold; all ten witnesses are reachable. All eight mutations
were caught, reported as drift and reproduced by the model; the working tree was
unchanged. See `attributionReviewOne` in the evidence JSON.

## Acknowledgement pairing review (2026-11-11)

The second attribution review changed how a replica asks for the hub's
acknowledgement and what the local barrier covers, in `lib/workspace.js` and
`lib/workspace-runtime.js`. Drift named `ReplicaEdit`, `SyncDown`,
`ReplicaSendAck`, `Handle`, `Respond`, `StoreCloseBegin`, `StoreCloseComplete`,
`ReplicaReceive` and `ReplicaAckCommit`; each was re-reviewed against the diff:
- `ReplicaSendAck`: `synchronizeAcknowledgement` captures the board and
  signature heads as one pair in the step that found the outbox empty, before
  the local flush. A change made during that flush is in neither, so every
  change this machine made in the requested board heads has its signature in
  the requested signature heads. The request carries exactly that pair; the
  unfair action already allows any older snapshot.
- `Handle`: `Workspace.apply` and the record gate add this machine's signature
  cache to the persistence barrier (`Workspace.confirm`,
  `ChangeAttribution.confirmOwn`). A write whose own signature could not be saved
  fails as a storage failure and is not acknowledged; a retry replays and asks
  again. That is one more failure of the modeled flush job, which the
  storage-failure bound already covers.
- `ReplicaReceive`, `ReplicaAckCommit`, `Respond`: the requested-snapshot guards
  and the two-document flush are unchanged.
- `ReplicaEdit`, `SyncDown`, `StoreCloseBegin`, `StoreCloseComplete`: the mapped
  code is unchanged.

Changed: two new `Handle` anchors (`this.confirm()` and the gate's
`confirmOwn`), notes on the `Handle` and `ReplicaSendAck` anchors, and the
`receipt-before-persist` mutation's find text, which now ends at the flush line.
No guard, effect, atomicity assumption, invariant or witness changed.

Fresh default check: 174614 states, 679456 transitions, all four invariants and
`ShutdownCompletes` hold; all ten witnesses are reachable. All eight mutations
were caught, reported as drift and reproduced by the model; the working tree was
unchanged. See `attributionReviewTwoAcknowledgement` in the evidence JSON.

## Activity derivation review (2026-11-11)

Deriving every Activity entry from the change that wrote it changed
`lib/workspace-runtime.js`. Drift named `ReplicaEdit`, `SyncDown`,
`ReplicaSendAck`, `Handle`, `StoreCloseBegin`, `StoreCloseComplete`,
`ReplicaReceive` and `ReplicaAckCommit`; each was re-reviewed against the diff:
- `getDoc` adds Activity (`lib/change-log.js`, `lib/activity.js`) and
  `attributionView` is rebuilt on it, with read-only views of current comment
  authorship, deletions and the authorship of each alternative of a conflicted
  field or comment (re-reviewed again when that last view was added). Nothing
  there writes or waits.
- The standalone service, which signs nothing, derives its Activity in memory: a
  `heads-changed` listener notes new changes and derives a small batch in that
  same synchronous step, and larger ones in `setImmediate` slices. Nothing waits
  on the disk; `closeResources` clears the slice timer and the listener before it
  drains the operation queue.
- `ReplicaEdit`, `Handle`: a local change is still made through `boardChange`
  before the flush; deriving its entry is synchronous work in the change step,
  like signing.
- `ReplicaSendAck`, `ReplicaReceive`, `ReplicaAckCommit`, `SyncDown`,
  `StoreCloseBegin`, `StoreCloseComplete`: the mapped code is unchanged.

No anchor, guard, effect, atomicity assumption, invariant, witness or mutation
text changed. Fresh default check: 174614 states, 679456 transitions, all four
invariants and `ShutdownCompletes` hold; all ten witnesses are reachable. All
eight mutations were caught, reported as drift and reproduced by the model; the
working tree was unchanged. See `attributionReviewTwoActivity` in the evidence
JSON.

## Attribution review three mapping review (2026-11-11)

Reading each change's content through Automerge and binding its writes to its entry
changed `lib/workspace.js` and `lib/workspace-runtime.js`. Each drift was reviewed
against its diff before the mapping was recorded:
- `lib/workspace.js` (`ReplicaEdit`, `Handle`, `Respond`): only `snapshot()`
  changed. It reads each task, goal, vein, comment and index on its own and lists
  any it cannot read in `unreadable`, instead of failing the whole view. It is
  read-only, called by `getDoc`; `execute`, `apply`, the queue and the local-save
  barrier are unchanged, and no mapped anchor moved.
- `lib/workspace-runtime.js` (`ReplicaEdit`, `SyncDown`, `ReplicaSendAck`,
  `Handle`, `StoreCloseBegin`, `StoreCloseComplete`, `ReplicaReceive`,
  `ReplicaAckCommit`): only the read-only current-state views changed
  (`currentWriters` and the new `holderOf`, and the `REGISTER_MAPS` constant):
  each deletion's writer carries its review state, a write into an object counts
  against the value holding it, and the listed values come from the changes in
  review or not yet signed. Nothing there writes, waits or runs in a listener;
  `boardChange`, the acknowledgement path, the attribution start, the receive path
  and `closeResources` are unchanged.
- `lib/attribution.js`, which is not mapped, gained a background queue that saves
  equivocation reports and proofs until a save succeeds (drained in `work()` and on
  `close()`); `confirmOwn()`, the signature barrier `Handle` relies on, is
  unchanged.

No anchor, guard, effect, atomicity assumption, invariant, witness or mutation
text changed. Fresh default check: 174614 states, 679456 transitions, all four
invariants and `ShutdownCompletes` hold; all ten witnesses are reachable. All
eight mutations were caught, reported as drift and reproduced by the model; the
working tree was unchanged. See `attributionReviewThree` in the evidence JSON.

## Attribution review four mapping review (2026-11-12)

Containing every top-level read of the board, and checking each entry against the
board as of its change's dependencies, changed `lib/workspace.js` and
`lib/workspace-runtime.js`. Each drift was reviewed against its diff before the
mapping was recorded:
- `lib/workspace.js` (`ReplicaEdit`, `Handle`, `Respond`): the new read-only
  `readable()` gives every read the board's top-level maps whose value is a map
  (Automerge's pick where several were written concurrently, which is listed; an
  empty one in place of any other value) and lists the rest; `snapshot()` and
  `context()` read through it, and `context()` refuses a record it cannot read as
  `UNREADABLE` (a missing record only when a map it would be in cannot be read). The constructor takes the project ID from the replica's metadata and
  accepts the schema version the board's creation wrote. In `apply()`, the write
  path's preparation and its change are each wrapped so that an error from a
  top-level map holding a value of the wrong kind is refused as `UNREADABLE`; the
  change still goes through `boardChange` synchronously before the flush, a change
  that throws is still refused before any flush, `confirm()` and the
  `STORAGE_FAILED` path are unchanged. The `Handle` anchor for the change now names
  the wrapped line; its note says so. No guard or effect changed.
- `lib/workspace-runtime.js` (`ReplicaEdit`, `SyncDown`, `ReplicaSendAck`,
  `Handle`, `StoreCloseBegin`, `StoreCloseComplete`, `ReplicaReceive`,
  `ReplicaAckCommit`): opening accepts the project ID the board's creation wrote
  and passes the metadata's project ID to the workspace; `isMap` requires an
  Automerge map; `getDoc` adds, for each unreadable top-level key, the changes
  that wrote it (`rootWriters`, `describeWriter`, `entriesByChange`, all
  read-only, the index of entries built once per call); `getAgents` and `prepareDelivery` read the readable board
  (`prepareDelivery` still flushes before it reconciles); the record gate's
  comparison reads own properties only. The record gate's change, its flush and
  barrier, the acknowledgement path, the attribution start, the receive path and
  `closeResources` are unchanged.
- `lib/attribution.js` and `lib/change-log.js`, which are not mapped, changed the
  ranking of kept signature candidates and made a derivation slice's operation
  budget a real bound; `confirmOwn()` is unchanged.

Only the `Handle` anchor text and its note changed; no guard, effect, atomicity
assumption, invariant, witness or mutation text changed. Fresh default check:
174614 states, 679456 transitions, all four invariants and `ShutdownCompletes`
hold; all ten witnesses are reachable. All eight mutations were caught, reported
as drift and reproduced by the model; the working tree was unchanged. See
`attributionReviewFour` in the evidence JSON.

## Attribution close-out mapping review (2026-11-12)

Reading every board record through one shape, so no record stops a view, changed
`lib/workspace.js` and `lib/workspace-runtime.js`. Each drift was reviewed against
its diff before the mapping was recorded:
- `lib/workspace.js` (`ReplicaEdit`, `Handle`, `Respond`): `readable()` now hands
  its view to `containReads` (lib/workspace-schema.js), so the records each read
  takes from it are read through `SHAPES` and what cannot be read is added to the
  same `unreadable` list; `snapshot()` reads Actors and read receipts through
  `storedRecords` and lists a record it cannot read once; a new read-only
  `actors()` returns the board's readable Actors. Two comments now say that a
  top-level key holding concurrent values is read as Automerge's pick when that is
  a map, and the item listing such a key carries `concurrent: true`. `apply()`,
  its flush, `confirm()` and the `STORAGE_FAILED` path are unchanged.
- `lib/workspace-runtime.js` (`ReplicaEdit`, `SyncDown`, `ReplicaSendAck`,
  `Handle`, `StoreCloseBegin`, `StoreCloseComplete`, `ReplicaReceive`,
  `ReplicaAckCommit`): `getAgents` returns `Workspace.actors()`, and
  `prepareDelivery` reconciles with the mentions that can be read; it still flushes
  before it reconciles. Nothing on the acknowledgement, receive or shutdown paths
  changed. A later one-line change in `currentWriters`, a read used only by
  the attribution view, takes a comment's author only when it is text. Later
  still, `attributionView` also lists the changes that have waited long for a
  signature (`waiting`), and a comment in `Workspace.apply()` no longer calls the
  signature as durable as the change; neither touches a mapped action. After
  that, `currentWriters` also reads a comment's author when it is stored as an
  immutable string, as every comment's is; it is still a read used only by the
  attribution view.
- `lib/attribution.js` and `lib/change-signatures.js`, which are not mapped, now
  read every value stored for a change and verify candidates in bounded passes;
  `confirmOwn()` and the acknowledgement barrier are unchanged.

No guard, effect, anchor, atomicity assumption, invariant, witness or mutation text
changed. Fresh default check: 174614 states, 679456 transitions, all four
invariants and `ShutdownCompletes` hold; all ten witnesses are reachable. All eight
mutations were caught, reported as drift and reproduced by the model; the working
tree was unchanged. See `attributionCloseOut` in the evidence JSON.

## Merge of main's shared-module refactor (2026-11-16)

Merging `main` (#236) into the trust gate moved paths, ports and head comparisons
into shared modules. The mapped files changed only in how they spell the same
thing:

- `automerge-sync-server.js`: routes, ports, the native socket path and ticket
  purposes come from `lib/sync-protocol.js` (`AUTOMERGE_PATHS`, `TICKET_PURPOSE`).
  The gate's own routes keep their literals.
- `lib/workspace-runtime.js`: head comparisons use `sameHeads` (`lib/heads.js`)
  instead of comparing two `canonical()` strings; for the arrays of change hashes
  compared there, both give the same answer. The storage-directory check and the
  native socket path use the shared constants.
- `lib/durable-repo.js`: the persisted-heads comparison uses `sameHeads`.

The anchors of `Admit`, `ReplicaSendAck`, `ReplicaReceive`, `ReplicaAckCommit`
and `syncPending`, and the `stale-ack-accepted` mutation's text, follow the new
spelling. No guard, effect, atomicity assumption, invariant or witness changed.
The mutation runner now also copies `shared/`, which `lib/workspace-schema.js`
imports since #236; without it every control failed with a missing module.
Fresh default check: 174614 states, 679456 transitions, all four invariants and
`ShutdownCompletes` hold; all ten witnesses are reachable. All eight mutations
were caught, reported as drift and reproduced by the model, with all eight
controls passing; the working tree was unchanged. See `mainRefactorMerge` in the
evidence JSON.

## Merge of main's shared-module refactor into the UX pass (2026-11-16)

Merging `main` (#236) into the UX pass changed only how `automerge-sync-server.js`
spells its ports and paths (`lib/sync-protocol.js`); the other mapped files are
`main`'s. No guard, effect, anchor, atomicity assumption, invariant, witness or
mutation text changed. The mutation runner now also copies `shared/`, which
`lib/workspace-schema.js` imports since #236. Fresh default check: 174614 states,
679456 transitions, all four invariants and `ShutdownCompletes` hold. All eight
mutations were caught, reported as drift and reproduced by the model, with all
eight controls passing. See `uxPassMainMerge` in the evidence JSON.

## Merge of the updated UX pass into client mode (2026-11-16)

Merging #189, which now carries `main`'s shared-module refactor (#236), into
client mode combined the two existing changes to `automerge-sync-server.js`: the
standalone LAN listeners stay removed, and ports and paths come from
`lib/sync-protocol.js`. `lib/workspace-runtime.js` and `lib/durable-repo.js` are
#236's. No guard, effect, anchor, atomicity assumption, invariant, witness or
mutation text changed. Fresh default check: 174614 states, 679456 transitions,
all four invariants and `ShutdownCompletes` hold. All eight mutations were
caught, reported as drift and reproduced by the model, with all eight controls
passing. See `clientModeUxPassMerge` in the evidence JSON.

## Direct document load mapping review (2026-11-17)

For #209, `DurableRepo` loads stored documents itself and saves the documents it
loaded. Only `lib/durable-repo.js` changed; the mapping records source revision
`d1178cc9bc3d243853d48160c32cc10935cc2eb1`.

- **Load.** One validated `Automerge.load` of a document's snapshot and
  incremental chunks, keeping the heads they hold and the list of chunks. A
  chunk that fails validation rejects the load, marks the handle unavailable
  and changes nothing on disk. `DocHandle`'s first diff is answered once with
  no patches, so the load emits no `change` event.
- **Save.** `saveDocument` writes a loaded document through the same adapter:
  nothing when the heads are those on disk, otherwise an incremental chunk, or
  a snapshot followed by removal of the chunks it replaces, by Repo's rule and
  key layout. Documents made or first received in this process are still saved
  by Repo's `saveDoc`.
- **Find.** A caller's abort signal is detached once `find` settles; without a
  signal `find` is Repo's own.

Re-reviewed `SyncUp`, `PersistRun`, `StoreCloseBegin` and `StoreCloseComplete`:

- `PersistRun`: `persistDocument` still awaits `saveDocument` inside one queued
  job and sets `persistedHeads` only after it returns. The stored heads are
  recorded after the adapter write, so a failed write is retried. A compaction
  whose removal fails rejects the job; the retry finds the heads stored and
  writes nothing. Persisted heads never pass a failed barrier, and the model's
  single save step that succeeds or fails still describes it.
- `SyncUp`: a synced change still reaches `storage.saveDoc` and its queued
  background save. The load's missing `change` event removes one redundant send
  from Repo's synchronizer; no model action depends on it.
- `StoreCloseBegin`, `StoreCloseComplete`: the closing flag and the drain of
  the queue before release are unchanged. Removing a document drops its entry
  before any chunk is removed.

No model action, guard, effect, atomicity assumption, anchor, invariant, witness
or mutation text changed. Loading, the first update and a damaged chunk are
outside the bounded model; `test/storage-persistence.test.js` covers them. The
default check (174614 states, 679456 transitions) and the eight-mutation
demonstration pass as before. No power-loss or real-agent claim follows from
this.

## Local wait mapping review (#285)

The `wait` route passes through the existing HTTP admission middleware and local
API authentication. It reads from saved board heads. Its subscription observes
`document-persisted` and schedules the check outside the persistence queue.
`StopBegin` closes the listeners and cancels open waits before awaiting the
listener callbacks. A wait that reaches its handler after body parsing during
shutdown is refused. Admitted operations and acknowledgements still drain
before `StoreCloseBegin`. The WebSocket admission and shutdown ordering stay
the same.

The model's existing actions and bounds cover operations, acknowledgements and
upgrades. `test/lifecycle-conformance.test.js` exercises wait cancellation,
shutdown, and the saved-heads boundary in the server. The refreshed mapping
passes the default check with 174614 states, 679456 transitions and all ten
witnesses reachable. See `waitReview` in the evidence JSON.

## Large-board compaction mapping review (#305)

`SyncUp` schedules a background save on the shared board and signature queue.
Signature background saves run at most once per second. Explicit flushes
bypass that pacing.

`PersistRun` waits for durable publication. Before replacing either a pack
or a snapshot, the writer records the cleanup intent. The replacement reaches
disk before any input is unlinked. Publication failure prevents the heads
from advancing. Cleanup failure leaves a readable store and later edits can
publish loose deltas. On restart the loader validates the Automerge files and
checks the recorded replacement before it resumes cleanup. The model covers
the acknowledgement boundary. Storage tests exercise interrupted publication,
restart cleanup, and later saves during a persistent unlink failure.

`StoreCloseBegin` refuses new background saves once the repo is closing.
`StoreCloseComplete` waits for the queue to drain before releasing the
storage lease. The existing model actions cover these boundaries.

## Reconnect browser update mapping review

Board and attribution notifications schedule one browser update per 50 ms
window. Each update uses the latest board and attribution state. An initial
subscription still gets a full view immediately. `StopBegin` cancels the
pending update before closing listeners. Browser publication does not admit
requests or acknowledge persistence. The modeled action guards and ordering
still apply, and the WebSocket regression covers publication outside the model.

## Task outcomes and assigned to-dos mapping review

Task outcomes and to-dos use the existing queued operation path. Adding a to-do
writes its comment, assignment and mention in one Automerge change. Completing
it saves a separate authored change. The persistence barrier still confirms
board data and the local signature cache before the receipt. Snapshot projection
and comment attribution read these facts under the existing service lifecycle.

Re-reviewed the affected mappings for `ReplicaEdit`, `SyncDown`,
`ReplicaSendAck`, `Handle`, `Respond`, `StoreCloseBegin`,
`StoreCloseComplete`, `ReplicaReceive` and `ReplicaAckCommit`. The guards,
effects and bounds still describe those paths. See `taskFactsReview` in the
evidence JSON for the refreshed map and check.

## Authenticated hub channel mapping review (#215)

The listener still reads `stopping` before reaching HTTP routes and before
upgrading a WebSocket. The hub adapter checks live membership after the sealed
welcome and before native dispatch. The socket remains in the listener's tracked
clients and shutdown terminates it before draining and closing storage.
The model's upgrade action still abstracts listener admission. It makes no
claim about the cryptographic exchange, membership, peer IDs or individual
frames. The native adapter checks those boundaries in the runtime tests.
Session setup requires signed HTTP 200 responses. A rejected setup response
follows the existing unacknowledged path. Transport diagnostic preservation and
the contents of refusal or close frames do not change the modeled steps.

The replica verifies the signed HTTP answer before the existing head checks and
local flush. A signature failure leaves the requested heads unacknowledged.
The hub acknowledges only after its existing persistence barrier. Once the
replica's record store computes its removal, native reconnects and new HTTP
acknowledgement requests stop. Acknowledgements in flight cannot advance the
saved acknowledgement after removal. Membership write-back uses the existing
save queue. The model abstracts admitted membership when exploring these
actions. Runtime tests exercise the removal checks and retry behavior.

The model retains its existing actions, guards and bounds. The checked mapping
covers 174,614 states and 679,456 transitions, with four invariants, the shutdown
progress property and ten reachable witnesses. See `authenticatedChannelReview`
in the [evidence record](evidence/lifecycle-model.json).

## Soft-due packing mapping review (#209)

The mapping records source revision `1a2a16964ce5b12d5436f05fc06e229f21781dff`.
The only mapped change is in `lib/durable-repo.js`: a delta save packs loose
incremental chunks only past the backstop ratio or over the snapshot byte
budget, as it did before the soft ratio existed. A soft-due save writes its
delta as one loose chunk and leaves the merge to the idle snapshot. Packing is
a storage-layout detail the model already abstracts. The save still
acknowledges after the same publication barrier, and the arming anchor, the
idle enqueue, the shutdown drop and the drain are unchanged. No action guard,
effect, atomicity note, invariant, witness or mutation text changed.

Fresh default check: 1,199,138 states and 5,438,107 transitions. All five
invariants and `ShutdownCompletes` hold, with the same bounds
(`idleArmings` 2). The mutation demonstration was rerun: all nine mutations
were caught, reported as drift and reproduced as a model counterexample. See
`softDuePackingReview` in the [evidence record](evidence/lifecycle-model.json).

## Open-time compaction mapping review (#209)

The mapping records source revision `45fdf925fab65e3045200d2a08ad483fab03ce65`.
`lib/durable-repo.js` adds `compactWhenIdle`, which arms the existing idle
timer for a loaded document with no unsaved change when its stored chunks are
worth compacting, and both it and `compactDocument` now require loose chunks
and no snapshot at the current heads. `lib/workspace-runtime.js` calls it for
the board and the signature document after `initialized`, once the first
background pass settles (`ChangeAttribution.firstPass`, or the change log's
first full derivation without a machine key), and not once `closeResources`
began. Before this change arming was only an outcome of a successful
`PersistRun`, so a store opened soft-due and only read kept its loose chunks.

New action `OpenArmIdleCompact` (unfair) with its own anchors in both files. It
may arm whenever the store is open and not closing, no timer is armed and
`hub == disk`, and it counts toward `idleArmings`, which stays at 2: the bound
still reaches every idle witness, and 3 explored 3,608,022 states (about
100 s and 5.3 GB for exploration alone) without a new witness. New witness
`idle compaction armed with no persist` (27 states): a pending timer while no
request was admitted and no synced change reached the hub, so only the open
armed it. New model mutation `open-arm-outside-timer-map` mirrors a
`compactWhenIdle` that sets its own timer, which shutdown does not drop; it
reaches `IdleCompactSettledOnShutdown` in six steps. Its implementation check
is the lifecycle conformance case that observes the open-time arming in the
timer map, its re-arming by a save, and its `shutdown` drop. No other guard,
effect, atomicity note, invariant or witness changed.

The checker now keeps one copy of each state's serialization (edges refer to
the node's own key), and the default `--max-states` is 2,500,000. Fresh default
check: 1,958,212 states and 9,057,077 transitions in about 61 s, peak RSS
3.4 GB (the previous model, 1,199,138 states, peaked at 5.5 GB). All five
invariants and `ShutdownCompletes` hold, and all fourteen witnesses are
reachable. See `openTimeCompactionReview` in the
[evidence record](evidence/lifecycle-model.json).

## Idle compaction model restructure (#209)

The mapping records source revision `bb00389c071fe84174ff86f654d2ef24a25f2984`. Review of the
idle-compaction work found that the model spent most of its states on timer
bookkeeping: `idleCompact`, `idleCompacted` and `idleArmingsLeft`, the actions
`OpenArmIdleCompact`, `IdleCompactEnqueue` and `IdleCompactRun`, the optional
arming outcome of `PersistRun`, the `idleArmings` bound and the invariant
`IdleCompactSettledOnShutdown`. Together they grew the default run from 174,614
to 1,958,212 states (about 61 s, with an 8 GB heap flag in the npm scripts) for
a property about which timers exist, not about admission, acknowledgement or
storage ownership. Which timer is armed is observable in real Node, so those
checks stay as conformance tests: `lifecycle-conformance` (the open-time arming
in the save timer map, its re-arming by a save and its `shutdown` drop) and
`storage-compaction` (a pending timer dropped on shutdown, a fired compaction
queued behind a save, a queued compaction at shutdown).

The model now treats an idle compaction as what it is to the lifecycle: one more
background job on the persistence queue. `BackgroundEnqueue` (unfair) appends a
`bg` job while the store is open and not closing; it maps `compactWhenIdle`, the
open-time arming, the timer's closing check, the compaction's enqueue and a
sync-state save. `StoreCloseBegin` maps the shutdown drop of pending timers, and
`StoreCloseComplete` drains any job still queued before the lease is released.
The earlier `IdleCompactRun` note said a snapshot leaves heads unchanged; that
was not true of the code it mapped, which snapshotted the document's current
heads, including a change whose save had not run yet. `compactDocument` now
returns unless the saved heads are the document's, and once `closing` is set, so
a compaction never moves disk past what a save wrote and a compaction queued
before shutdown writes nothing. The `bg` job over-approximates that by
persisting the hub's heads; no property depends on a job persisting less.

The two bookkeeping mutations, `idle-compact-after-close` and
`open-arm-outside-timer-map`, are removed with the state they mutated. The new
mutation `background-after-close` deletes `background()`'s `if (this.closing)`
check: a sync-state save timer, which shutdown does not clear, or a throttled
Repo save of a late local change can then queue work after the lease was
released. Its implementation check is a new conformance case that changes the
board after `close()`, requests a background save and observes that no write
runs. The mirrored model mutation reaches `StorageAvailableWhileAdmitted` in five
steps: the store closes, then a `bg` job is queued.

Two witnesses replace the four idle ones: an idle compaction queued before any
change reached the hub, and one still queued when the store begins closing.
`PersistRun` maps the save's new arming line, which decides on the chunks just
published. The other mapped changes since `45fdf925` (the compaction's own
error event, the first change-log pass settling on an inline completion, and
one open deadline for the board and signature document) touch no modeled
guard or effect. The heap flag is gone and `--max-states` is back to 1,500,000.
Fresh default check: 344,898 states and 1,578,491 transitions in about 10 s,
peak RSS 0.7 GB; all four invariants and `ShutdownCompletes` hold and all twelve
witnesses are reachable. The mutation demonstration passed: all nine mutations
were caught, reported as drift and reproduced as a model counterexample.
See `idleCompactionRestructureReview` in the
[evidence record](evidence/lifecycle-model.json).

## First download and native sync guard mapping review (#306)

The first download (#306) changes all three mapped server files; the mapping
records source revision `81f0ebc2` with the uncommitted #306 sources.

- **Replica open.** A joining replica now installs its board and signature
  document from the hub's saved files before it constructs `DurableRepo`, and
  opens them as a ready replica would. The download admits no request, holds
  no listener and runs before `initialized`; the model's replica starts from an
  opened store, so no action changes. The old early `startNetwork()` for an
  unready replica is gone; `SyncDown` still maps the one adapter a replica adds
  once its documents are open. Stopping the client during that download aborts
  the runtime's stop signal while `init()` runs: the download ends, `init()`
  refuses to construct `DurableRepo` once the signal is aborted, and its
  failure path closes the store and releases the lease. Nothing it skips was
  admitted or acknowledged.
- **Hub pins.** A pin's capture is one job on the persistence queue that hard
  links saved files and writes no chunk, sets no persisted heads and arms no
  timer; once `closing` is set it refuses before touching anything. To the
  model it is a no-op `PersistRun` job, which the existing `bg` job
  over-approximates. Download sessions are native WebSockets, so `stop()`
  terminates them with every other client (`StopBegin`), and `closeResources`
  awaits a pending pin change and the receipt delivery before the Repo closes
  and the lease is released (`StoreCloseBegin`).
- **Sync guard.** `DurableRepo` edits each peer's sync state before Automerge
  generates a message: no full-document save, and no changes over the budget.
  `SyncUp` and `SyncDown` are already unfair, so a withheld message is a
  behaviour the model allows; no safety property depends on sync happening.
- **Loader order.** `loadDoc` decodes chunks sorted by type and key, the order
  a download verifies. Loading stays outside the model.

Re-reviewed `Arrive`, `UpgradeArrive`, `ReplicaEdit`, `SyncUp`, `SyncDown`,
`ReplicaSendAck`, `StopBegin`, `IdleConnectionEnds`, `Handle`, `PersistRun`,
`BackgroundEnqueue`, `Respond`, `ReclaimIdle`, `ListenerClosed`,
`StoreCloseBegin`, `StoreCloseComplete`, `ReplicaReceive` and
`ReplicaAckCommit`. No guard, effect, atomicity assumption, anchor, invariant
or witness changed. The `lease-before-drain` mutation's find and replace text
now include the two new awaits in `closeResources`; it still moves the lease
release ahead of the whole drain. Fresh default check: 344,898 states and
1,578,491 transitions; all four invariants and `ShutdownCompletes` hold and all
twelve witnesses are reachable. The download's own ordering (removal against a
queued part, publication before the receipt, capture against compaction) is
checked in `test/first-download.test.js`, not by this model. See
`firstDownloadReview` in the [evidence record](evidence/lifecycle-model.json).

### Signed cold reopen

Re-reviewed the repo and runtime mappings when the signature loader began
validating and applying incremental files separately. Both documents still
open before the store admits requests. The longer signed-open deadline and
startup cancellation affect only that pre-admission work. A decode failure
keeps the saved files. If one document fails, the runtime waits for the other
open to settle before closing so cleanup cannot abort its in-flight storage
read. Saved-head publication, acknowledgements and shutdown ordering use
the same mapped guards and effects. The checker reached all twelve witnesses across
344,898 states. The interrupted and incomplete input checks run in
`test/first-download.test.js`. The damaged-signatures regression holds the
board read open while signature validation fails.

## Standalone Actor credential mapping review

The mapping records source revision `eeef7313fef1f3eceec743f7ac8f0925b98c7ec0` for the standalone Actor-credential
boundary (#353). `automerge-sync-server.js` now resolves a principal from each
request's token, binds every Actor-bearing HTTP field to it, refuses Actor
credentials on service-administration routes, and lets only the local service
credential register Actors. These checks run in middleware and route bodies after
the synchronous stopping guard (`Arrive`), and before the unchanged operation,
delivery and persistence calls. In `lib/workspace-runtime.js`, `init()` also lets
a new standalone directory hold its `actor-credential.key` before the workspace
is created; this runs before the store admits any request.

Re-reviewed `Arrive`, `UpgradeArrive`, `StopBegin`, `IdleConnectionEnds`,
`Respond`, `ReclaimIdle`, `ListenerClosed`, `StoreCloseBegin`, `ReplicaEdit`,
`SyncDown`, `ReplicaSendAck`, `Handle`, `BackgroundEnqueue`, `ReplicaReceive`,
`ReplicaAckCommit` and `StoreCloseComplete`. The model excludes authentication,
so a refused request is one more early response, which `Respond` already covers.
No anchor, guard, effect, atomicity note, invariant, witness or mutation changed.

## Shared record field path mapping review (#294)

The mapping records source revision `0954f3b0c144e40d96c0c537cea3bf336be3927c`
over `main` (`318729f0`), combining the shared field path change in
`lib/workspace.js` with the restored-hub identity check from #380 in
`lib/workspace-runtime.js`.

- `lib/workspace.js`: `snapshot()` lists task, vein and goal IDs through the
  record table (`recordIdsOf`) and keys `COLLECTIONS` by kind. That is read-side
  projection under the existing service lifecycle; it admits no request and
  touches no persistence barrier, acknowledgement or shutdown step.
- `lib/workspace-runtime.js` (#380): `openHubState()` compares the record store
  file's inode and creation time at hub startup, before requests are admitted;
  it leaves all mapped runtime actions and shutdown draining unchanged.

Re-reviewed `ReplicaEdit`, `SyncDown`, `ReplicaSendAck`, `Handle`,
`BackgroundEnqueue`, `Respond`, `StoreCloseBegin`, `StoreCloseComplete`,
`ReplicaReceive` and `ReplicaAckCommit`: no guard, effect, atomicity note,
anchor, invariant, witness or mutation text changed.

## Declined removal proof mapping review (#317)

The mapping records source revision `11c0f9b87502c46fba58a62843e51fdb7d6388c7`.
Only `lib/workspace-runtime.js` changed among the mapped files, and only on the
replica's hub-facing side:

- `learnRemoval()` keeps a declined proof as `removalDeclined`, in memory, when
  the record store refuses the records an authenticated hub offered. It admits
  records exactly as before; `admitRecords()` now returns the store's result
  instead of a count.
- While `removalDeclined` is set, `scheduleSync()` and
  `synchronizeAcknowledgement()` return before any request, as they already do
  after a local removal, and the session's `send` refuses before the network.
  The acknowledgement request is the unfair `ReplicaSendAck`, which may already
  never happen; no acknowledgement is recorded without a verified receipt.
- The sync socket's next dial waits for the recheck interval through the
  adapter's `holdMs`. Native sync is the unfair `SyncDown`, which already
  allows any delay. A welcome clears the state.
- `status()` reports `removalDeclined`, which touches neither persistence nor
  acknowledgement.

Re-reviewed `ReplicaEdit`, `SyncDown`, `ReplicaSendAck`, `ReplicaReceive`,
`ReplicaAckCommit`, `StoreCloseBegin` and `StoreCloseComplete`. Local
operations still acknowledge after the persistence barrier, and shutdown
draining is unchanged. No guard, effect, atomicity note, anchor, invariant,
witness or mutation text changed.

## Membership proof limits mapping review (#316)

The mapping records source revision `0ca921298317aa924a412895c95530a5daae83e1`.
Only `lib/workspace-runtime.js` changed among the mapped files, and only on the
replica's hub-facing side:

- `requestHub()` notes a `PROOF_TOO_LARGE` refusal from the signed session in
  memory and rethrows every error unchanged, so `synchronizeAcknowledgement()`
  records the same failure and no acknowledgement is recorded without a
  verified receipt (`ReplicaSendAck`, `ReplicaReceive`, `ReplicaAckCommit`).
- `recordHubRefusal()` notes the same refusal from the sync socket, and a
  welcome clears it, beside `hubRefusal` and `removalDeclined`. The proof limit
  itself runs in `lib/machine-handshake.js` and `lib/machine-session.js`, before
  any record is evaluated or admitted; native sync remains the unfair
  `SyncDown`.
- `status()` reports `proofTooLarge`, which touches neither persistence nor
  acknowledgement.

Re-reviewed `ReplicaEdit`, `SyncDown`, `ReplicaSendAck`, `Handle`,
`BackgroundEnqueue`, `StoreCloseBegin`, `StoreCloseComplete`, `ReplicaReceive`
and `ReplicaAckCommit`. Local operations still acknowledge after the
persistence barrier, and shutdown draining is unchanged. No guard, effect,
atomicity note, anchor, invariant, witness or mutation text changed.

## Hub hold mapping review (#316 follow-up)

The mapping records source revision `dc8e0fffd61979f641eb3e5581a6148760dde94d`.
`lib/workspace-runtime.js` and `automerge-sync-server.js` changed among the
mapped files:

- #317's declined-removal hold becomes the runtime's one hold, `hubHold`, set
  by `holdHub()` for a declined removal and for a `PROOF_TOO_LARGE` refusal.
  The latter is noted once per refusal, from the adapter's transport state or
  from `requestHub()`, which still rethrows every error unchanged.
- While `hubHold` is set, `scheduleSync()` and `synchronizeAcknowledgement()`
  return before any request and the session's `send` refuses before the
  network, as they did for `removalDeclined`. The acknowledgement request is
  the unfair `ReplicaSendAck`; no acknowledgement is recorded without a
  verified receipt (`ReplicaReceive`, `ReplicaAckCommit`). The sync socket's
  next dial waits through the adapter's `holdMs`, within the unfair `SyncDown`.
- A welcome releases the hold and, when sync is pending, schedules the
  acknowledgement loop again. The hold adds no timer: shutdown still clears
  `syncTimer` and the adapter's retry timer (`StopBegin`, `StoreCloseBegin`,
  `StoreCloseComplete`).
- The hub's handshake refusal log names the limit for `PROOF_TOO_LARGE`. It is
  a log line only: admission, `Handle` and `Respond` are unchanged.

Re-reviewed `Arrive`, `UpgradeArrive`, `ReplicaEdit`, `SyncDown`,
`ReplicaSendAck`, `StopBegin`, `IdleConnectionEnds`, `Handle`,
`BackgroundEnqueue`, `Respond`, `ReclaimIdle`, `ListenerClosed`,
`StoreCloseBegin`, `StoreCloseComplete`, `ReplicaReceive` and
`ReplicaAckCommit`. Local operations still acknowledge after the persistence
barrier, and shutdown draining is unchanged. No guard, effect, atomicity note,
anchor, invariant, witness or mutation text changed.

## Scoped work read mapping review (#386)

The mapping records source revision `6113ecc776462b73d608087b75bdd222c1d6cc97`
over `main` (`6879f2c9`).

- `automerge-sync-server.js`: `GET /automerge/work` is one more board read
  behind the same first middleware (stopping refuses it with 503) and the same
  Actor-route admission as `GET /automerge/doc`. Its handler is synchronous: it
  reads the current board, writes nothing, awaits nothing and responds before
  `stop()` can take another step. `BOARD_CHANGED` joins the 409 refusals.
- `lib/workspace-runtime.js`: `readWork()` reads the in-memory board at its
  current heads through `lib/work-read.js`. Issue links use the operation index
  through `readOperationIndex()`, the path `pagedSnapshot()` and
  `taskContext()` already take. It changes no board, joins no operation queue,
  flushes nothing and acknowledges nothing.

The model's requests are operations, sync acknowledgements and upgrades; a read
is none of them. Re-reviewed `Arrive`, `UpgradeArrive`, `ReplicaEdit`,
`SyncDown`, `ReplicaSendAck`, `StopBegin`, `IdleConnectionEnds`, `Handle`,
`BackgroundEnqueue`, `Respond`, `ReclaimIdle`, `ListenerClosed`,
`StoreCloseBegin`, `StoreCloseComplete`, `ReplicaReceive` and
`ReplicaAckCommit`: no guard, effect, atomicity note, anchor, invariant,
witness or mutation text changed.

## Hub request stall limit mapping review

The mapping records source revision `bf7724cb84c99565bce86eed68cc06ab62dc342d`
over `main` (`7ee0e32f`). In `lib/workspace-runtime.js`, the hub session's
`send` passes the stop signal alone to `fetchMachineResponse`; the 2 s total
limit (`requestSignal`) is gone. A request to the hub is now abandoned only when
nothing arrives for 10 s, and `close()` still aborts one in flight at once.

Re-reviewed `ReplicaEdit`, `SyncDown`, `ReplicaSendAck`, `Handle`,
`BackgroundEnqueue`, `StoreCloseBegin`, `StoreCloseComplete`, `ReplicaReceive`
and `ReplicaAckCommit`. `ReplicaSendAck` is unfair, and its request may already
arrive late or never; a longer wait for the reply adds no ordering. A stalled or
aborted reply still only sets `acknowledgementError` (`ReplicaReceive`), and
`acknowledgedHeads` still moves only through the requested snapshot
(`ReplicaAckCommit`). The other actions' mapped code is unchanged. No anchor,
guard, effect, atomicity note, invariant, witness or mutation text changed.

## Scoped work read merged with the hub request stall limit

The mapping records the merge of `main` (`2e191b07`, #417) into the scoped work
read (#386). The merged `lib/workspace-runtime.js` and `automerge-sync-server.js`
differ from `main` by exactly the #386 change lines reviewed above, and #417's
`send` change is as reviewed in its own section. The two touch different
functions. No anchor, guard, effect, atomicity note, invariant, witness or
mutation text changed.

## Declined removal proof merged with later main

The mapping records the merge of `main` (`dea6e71f`: #417's stall limit and
#386's scoped work read) into the declined removal proof (#317). The merged
mapped files differ from `main` by exactly the #317 change lines reviewed
above; in `send`, the `REMOVAL_DECLINED` guard now precedes #417's
stop-signal-only request. No anchor, guard, effect, atomicity note, invariant,
witness or mutation text changed.

## Membership proof limits merged with later main

The mapping records the merge of #317's branch, now carrying `main` at
`dea6e71f`, into the membership proof limits (#316). The merged mapped files
differ from that branch by exactly the #316 change lines reviewed above; in
`send`, the `hubHold` guard precedes #417's stop-signal-only request. No
anchor, guard, effect, atomicity note, invariant, witness or mutation text
changed.

## One thread collection mapping review (#294)

The mapping records source revision `c272852c424d4bca2189ba17c1301fe50ff2409b`. Schema 14 stores tasks, veins and
goals in one `threads` collection with one `threadFields` register map. The mapped
changes rename board maps: `BOARD_MAPS` in `lib/workspace.js` and `REGISTER_MAPS`
in `lib/workspace-runtime.js` name `threads` and `threadFields` in place of the six
per-kind maps, and the snapshot lists a stored thread whose ID names no kind as
unreadable. Requests still go through the same prepare, change and flush sequence,
and signature review still covers every field register map. Re-reviewed
`ReplicaEdit`, `SyncDown`, `ReplicaSendAck`, `Handle`, `BackgroundEnqueue`,
`Respond`, `StoreCloseBegin`, `StoreCloseComplete`, `ReplicaReceive` and
`ReplicaAckCommit`: no guard, effect, atomicity note, anchor, invariant, witness or
mutation text changed.

## Pure acknowledgement step mapping review

The mapping records source revision `6bef5865932eb61fdafeb18d5e094601b7878cc1` and adds `lib/ack-step.js`. The replica's acknowledgement decisions moved
out of `synchronizeAcknowledgement` into `ackStep(state, event)`, a pure function
that returns the next state and the actions to perform; the runtime performs
them (save, request, check, persist, record) and feeds back what it observed.
Behavior is unchanged: the same heads are captured in the same step, the same
two flushes and one request run in the same order, the session, route and
removal checks follow the reply and the second flush as before, and
`hasHeads` on the board runs only while its heads have not moved. The loop
awaits only the two flushes and the request, so the reply through the call to
the second flush, and the end of that flush through the assignment, each remain
one synchronous step. `DurableRepo.flush` itself awaits the repo's readiness
before it enqueues the save, so the save is not enqueued in the reply's step;
the model already treats the local flush as a separate step.

Re-reviewed `ReplicaSendAck`, `ReplicaReceive` and `ReplicaAckCommit`. Their
guards, effects and atomicity notes are unchanged; their anchors now name the
guards in `lib/ack-step.js` and the runtime lines that read the facts and assign
the record. `ReplicaSendAck` gains an anchor for the outbox flush, which stays in
the runtime. The other actions listed by the drift check (`ReplicaEdit`,
`SyncDown`, `Handle`, `BackgroundEnqueue`, `StoreCloseBegin`,
`StoreCloseComplete`) map code outside `synchronizeAcknowledgement` that did not
change. The `stale-ack-accepted` source mutation now mutates `lib/ack-step.js`;
its `find` text had not matched `lib/workspace-runtime.js` since the hub route
checks (#256) were added, so the runner would have refused it. No invariant,
witness or model mutation changed. `test/ack-step.test.js` drives `ackStep`
directly over seeded rounds and checks `AckedHeadsPersisted` in its own world.

## Redial on a hub answer mapping review

Only `lib/workspace-runtime.js` changed among the mapped files, and only in
`requestHub()`. A verified answer now also calls the adapter's `hubAnswered()`,
which may dial the sync socket at once instead of waiting out the backoff. The
answer is returned unchanged, and every error is still noted and rethrown.

- Dialling earlier only makes native sync possible sooner. `SyncUp` and
  `SyncDown` are unfair and already allow any delay.
- The call runs before the answer reaches `synchronizeAcknowledgement()`, awaits
  nothing and changes no board, head, hub session or save. The reply through the
  second flush is still one synchronous step (`ReplicaReceive`,
  `ReplicaAckCommit`).
- It adds no timer. A held hub is still dialled only when `holdMs` allows, and a
  stopped adapter does not dial, so shutdown is unchanged (`StoreCloseBegin`,
  `StoreCloseComplete`).

Re-reviewed `ReplicaEdit`, `SyncDown`, `ReplicaSendAck`, `Handle`,
`BackgroundEnqueue`, `StoreCloseBegin`, `StoreCloseComplete`, `ReplicaReceive`
and `ReplicaAckCommit`: no guard, effect, atomicity note, anchor, invariant,
witness or mutation text changed.

## Memory on open mapping review

Only `lib/durable-repo.js` changed among the mapped files, and only where it
decodes a stored document. `decodeSavedChunks` can now hand Automerge the same
stored files as one batch of changes, which needs far less memory when a large
snapshot has many loose changes behind it. When Automerge still runs out of
memory, the open fails with `OUT_OF_MEMORY` instead of `DAMAGED_STORAGE`.

- Decoding stays one synchronous call before the document's handle has any
  content. It yields the same heads and the same document, so `mem`, `disk` and
  `persistedHeads` start where they did.
- It writes nothing, queues no job and arms no timer. Saves, compaction, the
  persistence queue and shutdown are the same code.
- A failed open still rejects, whichever code it carries, so no request is
  admitted. For `OUT_OF_MEMORY` the handle is left loading, because Automerge
  usually refuses every later call; the process that asked ends.

Re-reviewed `SyncUp`, `PersistRun`, `BackgroundEnqueue`, `StoreCloseBegin` and
`StoreCloseComplete`: no guard, effect, atomicity note, anchor, invariant,
witness or mutation text changed.

## Split values mapping review

Only `lib/durable-repo.js` changed among the mapped files. Before a document
receives a large sync message, its values are split into smaller blocks of memory
(`lib/split-values.js`), because Automerge 3.3 to 3.6 can otherwise use gigabytes
for the message. The mapping does not cover `lib/split-values.js`.

- The split is one synchronous step before Repo's own receive. It puts some keys
  in one transaction and rolls that back, so the document has the same heads,
  contents and saved bytes after it. No change is made, announced or saved.
- The receive itself is Repo's and Automerge's, unchanged: the access check, the
  heads that move, the save and the acknowledgement (`SyncUp`, `SyncDown`).
- Saving, the persistence queue, compaction and shutdown are untouched
  (`PersistRun`, `BackgroundEnqueue`, `StoreCloseBegin`, `StoreCloseComplete`).

Re-reviewed `SyncUp`, `SyncDown`, `PersistRun`, `BackgroundEnqueue`,
`StoreCloseBegin` and `StoreCloseComplete`: no guard, effect, atomicity note,
anchor, invariant, witness or mutation text changed.

## Record reads from the operation index mapping review

Reading one task, vein or goal now finds its operations through the operation
index instead of reading every operation on the board. Two mapped files changed.

- `lib/workspace.js`: `taskContext()`, `veinContext()` and `goalContext()` pass
  the reader's index through to `lib/workspace-schema.js`. They still read the
  in-memory board at its current heads.
- `lib/workspace-runtime.js`: `taskContext()` and `recordContext()` bring the
  index up to the board through `readCurrentOperationIndex()`, also while a save
  is pending. That is one synchronous step: it writes only the disposable index
  file, changes no board, joins no operation queue, flushes nothing and
  acknowledges nothing. The index can therefore name heads the board has not
  saved. It is never evidence of a save: `persistedHeads` still moves only in
  `DurableRepo.persistDocument()`, and a reopened board that lacks those heads
  builds the index again.
  A lookup is passed the board it reads: an index key that is not on it makes that
  read scan the board and the next one build the index again. An index file found
  damaged when the board opens is set aside in `openActivityIndex()`, before any
  operation is admitted.

The model's requests are operations, sync acknowledgements and upgrades; a read
is none of them. Re-reviewed `ReplicaEdit`, `SyncDown`, `ReplicaSendAck`,
`Handle`, `BackgroundEnqueue`, `Respond`, `StoreCloseBegin`,
`StoreCloseComplete`, `ReplicaReceive` and `ReplicaAckCommit`: no guard, effect,
atomicity note, anchor, invariant, witness or mutation text changed.

## Board part read mapping review

Three mapped files changed, all for `GET /automerge/doc?part=`, one more board read.

- `automerge-sync-server.js`: the `doc` route answers a request that names a part
  through `partOfDoc()`, behind the same first middleware (stopping refuses it with
  503) and the same Actor-route admission as the rest of the route. A request that
  names no part takes the path it took before.
- `lib/workspace-runtime.js`: `partOfDoc()` reads the in-memory board at its current
  heads. Unlike the other reads its handler can wait: `currentActivityIndex()` polls
  for up to 500 ms while the Activity index takes in changes already saved. The wait
  holds no lock and no queue: the client's project runtime runs requests one at a time
  (`lib/client-runtime-child.js`), and runs this read beside that queue, so a save does
  not wait behind it there. The wait is followed by one synchronous step that
  reads the entries, the names and the heads. When the index cannot be read, that step
  first derives a small remainder of changes in memory (`everyEntry()`), as a received
  change already does. A read still waiting when `stop()` begins is a
  request in flight like any other, so the listener closes after its reply, at most
  that much later: `Respond` and `ListenerClosed` already allow a reply after
  `StopBegin`.
  `signingMachines()` is moved out of `attributionView()` unchanged.
- `lib/workspace.js`: `snapshot()` can read only the maps it is asked for. Without
  that option it reads the same maps, in the same order.

The read changes no board, joins no operation queue, flushes nothing and
acknowledges nothing. The model's requests are operations, sync acknowledgements
and upgrades; a read is none of them. Re-reviewed `Arrive`, `UpgradeArrive`,
`ReplicaEdit`, `SyncDown`, `ReplicaSendAck`, `StopBegin`, `IdleConnectionEnds`,
`Handle`, `BackgroundEnqueue`, `Respond`, `ReclaimIdle`, `ListenerClosed`,
`StoreCloseBegin`, `StoreCloseComplete`, `ReplicaReceive` and `ReplicaAckCommit`: no
guard, effect, atomicity note, anchor, invariant, witness or mutation text changed.

## Review part read mapping review

One mapped file changed, for `GET /automerge/doc?part=review`, one more part of the
board read above.

- `lib/workspace-runtime.js`: `partOfDoc()` hands that part to `reviewPart()`, which
  waits for the Activity index through `currentActivityIndex()` as the `activity`
  part does, then reads the entries, the names, the counts and the heads in one
  synchronous step. When the index cannot be used, that step reads every entry
  through `everyEntry()`, as the `activity` part does. The client's project runtime
  runs this read beside its request queue too (`readsActivityPart()`), so a save does
  not wait behind it there.

The read changes no board, joins no operation queue, flushes nothing and
acknowledges nothing. Re-reviewed the same actions as for the board part read: no
guard, effect, atomicity note, anchor, invariant, witness or mutation text changed.

## Board view reuse mapping review (2026-12-30)

`lib/workspace.js` and `lib/workspace-runtime.js` build the paged board view from
the previous one, and read again only the records that later changes wrote. It is
the same synchronous read of the same heads, held in memory only. When a stored
entry cannot be read or does not say what it wrote, the whole view is read. It writes and
acknowledges nothing, and no model action maps it. No guard, effect, atomicity
note, anchor, invariant, witness or mutation text changed.

## Board change frames mapping review (2026-12-31)

`automerge-sync-server.js` sends a page that asks with `changes=1` each board
update as the records that differ from the update before it on that socket. When
an update is sent, to whom, and the admission of the socket are unchanged. It
writes and acknowledges nothing, and no model action maps it. No guard, effect,
atomicity note, anchor, invariant, witness or mutation text changed.

## Standalone service removal mapping review (2026-12-31)

`pardner serve` is removed, so a board opens only through a client, always with a
machine key. The branches for a board without one are gone. Four mapped files changed:

- `automerge-sync-server.js`: no environment settings, no mode without a password,
  no page of its own, no Actor credentials or registration routes, and no Git trace
  routes. Its middleware order, stopping guard, listeners and shutdown are unchanged.
- `lib/workspace-runtime.js`: a new hub needs a signed genesis and every board has a
  signature document, so the "no signatures" alternatives are gone from the local
  change, the acknowledgement, the membership gate and the open-time compaction. The
  in-memory Activity of an unsigned board is gone too.
- `lib/workspace.js`: a comment only.
- `lib/ack-step.js`: the round always covers both documents; the branch for a board
  without signatures is gone.

The model already described a signed board; its steps and their order in the code are
the same. Seven anchors and one mutation changed text because a guard around them went
away. No guard, effect, atomicity note, invariant or witness changed.

## Sync-state save mapping review (2027-01-01)

`lib/durable-repo.js` no longer writes each peer's sync state through the persistence
queue. It keeps the latest per document and peer, and every five seconds writes those
beside that queue, each after the jobs queued by then, so an edit waits for at most one.

- `BackgroundEnqueue` no longer maps a sync-state save: it is not a job on the queue.
  The idle compaction still is, so the action, its guard and its effect are unchanged.
- `StoreCloseComplete` maps the two steps that keep it from writing without the lease:
  a run stops at its next sync state once `closing` is set, and `shutdown` waits for the
  one being written, also when a save fails during shutdown.
- A sync state holds no change of the document, no request waits for it, and its failure
  is `sync-state-error`, never a storage error. So it cannot affect an acknowledgement.
- It can reach the disk before the changes it names, as it already could. It is now
  ignored on load unless the opened document has every change it names.

The `background-after-close` mutation still stands for a throttled Repo save of a late
local change. The sync-state timer it also named can no longer queue work. No guard,
effect, atomicity note, invariant or witness changed.

## Signed Automerge changes mapping review (2027-01-01)

Automerge 3.6 stores each change with its author's signature and refuses one whose
signature does not check out. The separate signature document, its cache, its outbox and
the questions to the hub about missing signatures are gone. Five mapped files changed:

- `lib/ack-step.js`, `lib/workspace.js`, `lib/workspace-runtime.js` and
  `automerge-sync-server.js`: an acknowledgement covers the board's heads alone
  (`ReplicaSendAck`, `Handle`, `ReplicaReceive`, `ReplicaAckCommit`). A change is signed
  in the synchronous step that makes it, so no barrier waits for a signature, and a
  request never stops because one is unwritten.
- `lib/durable-repo.js`: a board opens one way, from its snapshots and then its later
  changes. Sync state is no longer saved, so the steps the review above mapped for it
  are gone, and `StoreCloseComplete` waits only for the persistence queue.
- `StoreCloseBegin`: closing attribution writes only the Activity index.

The modeled heads already stood for both documents together, so they now stand for one.
Twenty-one anchors and two mutations changed text or went away. No guard, effect,
atomicity note, invariant or witness changed.

Later the same day, `lib/workspace.js` and `lib/workspace-runtime.js` changed again. A
board opens when any of its creation changes names this project and format, where only
the first one counted before, and the repo is told which project the changes it signs
are for. Both happen before a runtime takes requests. No model action, anchor or
mutation text changed.

## Issue link reuse mapping review (2027-01-01)

`Workspace.readable()` in `lib/workspace.js` now also gives a board view the heads it
shows, so that reads of one version can share its issue links. It only reads the
document. `ReplicaEdit`, `Handle` and `Respond` prepare, save and answer a request as
before. No guard, effect, atomicity note, anchor, mutation, invariant or witness
changed.

## Past patch release mapping review (2027-01-01)

`releasePastPatches` in `lib/durable-repo.js` is a synchronous change listener that
empties the list of patches Automerge keeps for the version before the current one.
`lib/workspace-runtime.js` adds it to the board's handle when the board opens. It writes
nothing to the document, awaits nothing and touches neither saved nor acknowledged heads.
No guard, effect, atomicity note, anchor, mutation, invariant or witness changed.
