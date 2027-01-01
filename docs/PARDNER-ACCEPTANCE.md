# Pardner automated goal state

Two human Actors and two agent Actors coordinate through their local services,
with a hub relaying persisted Automerge changes and issuing delivery leases. A
human can assign work to an agent, receive agent-to-agent progress and evidence,
and complete the task after the second agent returns it. The same workflow must
preserve acknowledged operations through network partitions and process kills.

## Hub address recovery

For changes to hub addressing, separately rehearse a signed move between
HTTPS origins. Keep one member offline through the announcement. Verify that
another member can still sync before the new origin works and automatically
reconnects when it does. Refuse redirects and wrong responders on either
transport, then recover the stranded member with `client repoint`. Check
pending edits, signed persistence acknowledgements and restart with the same
replica. Exercise matching and mismatched tailnet scopes and identify any
simulated network dependencies. The repeated scenario below does not cover
all of these steps.

## Repeatable commands

From a fresh checkout using Node 24.11.1:

```sh
npm ci
npm ci --prefix ui-prototype
npx playwright install chromium webkit
npm run verify
npm run test:acceptance -- --repeat 20 --seed 1
```

`verify` builds the UI, runs the regression suite without forced exit, then runs
one full acceptance scenario. `test:acceptance` assumes dependencies, Chromium,
and the UI build are present. The 20-run gate must finish in one successful run;
there are no automatic test retries or skipped seeds. A failed assertion exits
nonzero and writes failure evidence rather than silently proceeding to the next
seed. The real-agent rehearsal in [PARDNER-REHEARSAL.md](PARDNER-REHEARSAL.md) is a
separate human signoff exercise.

The coordinator starts a fresh Node process for each seed and waits for it to
exit before starting the next. Use a new output directory for each run. Each
worker checks the candidate fingerprint before setup. The coordinator checks
it again before writing the final summary. A failed worker, an observed orphan
process or a failure to supervise the worker stops the run.

Each seed's `resources.json` records the worker PID, duration, exit status and
observed leftover PIDs. Before and after the worker, the coordinator samples
its own resident memory, free and total system memory, CPU count, load averages
and the time to sync a small file in the temporary directory. These samples
describe conditions between seeds and can miss brief stalls during an update.
The worker's peak resident memory in `result.json` excludes its subprocesses.
The sync probe runs outside the scenario and measures neither the application
write path nor power-loss durability.

## Scenario and bounds

Every seed runs three `pardner client serve` subprocesses, two independent
Chromium contexts, and two separate deterministic agent worker subprocesses:

- **Hub:** Alice's desktop client creates the project and is its authority. It has
  no browser.
- **Alice's laptop** joins with a `device` invitation, so it is the same Alice Actor
  on a second persisted replica. **Bob's laptop** joins with a `human` invitation.
  The hub approves each laptop's join request after the confirmation code on both
  sides matches, which signs that laptop's admission record. Each laptop has its own Chromium context, opened with `client/v1/open` (a
  one-time grant in the URL fragment exchanged for a session cookie).
- **Agents:** Builder is Alice's agent, joined on her laptop with an `agent`
  invitation; Reviewer is Bob's, joined on his. Each laptop names its agent with
  an `agent.name` record and needs no approval. Each worker holds that client's
  `agent-grant` credential and runs `pardner --token-file`, whose Actor is the
  one the credential is bound to.
- **Network:** each laptop reaches the hub only through its own network gate. The
  hub advertises a gate as its loopback public URL (`--public-url
  http://127.0.0.1:<port>`) while that laptop enrolls, so the enrolled hub HTTP
  and native WebSocket URLs both cross that gate. The hub restarts once during
  setup to advertise the second gate, and keeps accepting the handshake on the
  first, since it advertised that route to Alice's laptop.
- **Credentials between machines:** none but the machine keys. Each laptop's sync
  socket opens with the machine handshake bound to the route through its
  gate, then carries sealed frames. Other member requests (deliveries, presence,
  people, records, invitations, join requests, acknowledgements) and their
  answers are signed. Enrollment answers bind the joiner's fresh request
  challenge. A TLS terminator can see machine HTTP bodies and socket metadata. The local operator token, browser sessions and
  agent credentials authenticate to a laptop's own client only.
- **Changes:** every Automerge change a client makes is signed by its machine key,
  and every client checks the changes it receives. The hub's persistence acknowledgement a laptop waits for covers the
  board's heads and verifies against the exact signed request.

All task mutations go through a client's project API proxy
(`…/projects/:id/api/automerge/operations`), using the local operator bearer for
the person, an agent credential for an agent, or the browser session; each write
checks the writing machine's own membership records and never waits on the hub. Workers
read their assignee lists and complete task context through the CLI. No live LLM
is used in the automated gate.

The baseline is 100 tasks and 400 substantial comments, followed by 200 scripted
updates. Additional operations exercise human offline authoring, concurrent
same-field conflicts and browser resolution, the assigned review to-do, completion and handoff chain, delivery
acknowledgement loss, worker crashes, browser response loss, and completion.

Required bounds are asserted, not merely printed:

| Observation | Bound |
| --- | --- |
| Each measured local operation acknowledgement (through the client proxy) | 2.5 seconds |
| Human offline comment visible in the local UI | 2 seconds |
| Cold restart of an enrolled replica with the hub inaccessible | 6 seconds |
| All replicas converge after communication is restored | 10 seconds |

On November 5, 2026, the owner explicitly changed only the local operation
acknowledgement bound from 2,000 to 2,500 ms. This is an acceptance-policy
decision, not a diagnosed performance repair. The original 2,384.036 ms failure
and all earlier diagnostics remain historical evidence under their original
2,000 ms contract; they are not retroactive passes. Deeper timing/root-cause
work is deferred separately by the owner to [#107](https://github.com/depatchedmode/pardner/issues/107),
which is not an additional merge gate. Fresh complete qualification under
this revised contract is required before the scoped implementation can be
accepted. That decision left UI visibility, offline restart, convergence, HTTP
timeouts, retries and watchdog limits unchanged. See its [readiness record](https://github.com/depatchedmode/pardner/blob/f3e30cbdffd7259be8bd3cba4a3a0b455effe84b/docs/PARDNER-66-READINESS.md).

Later on November 5, 2026, after reviewing an offline restart of 5,380.913 ms,
the owner explicitly changed the offline startup/restart acceptance bound from
5,000 to 6,000 ms. This is a second acceptance-policy decision, not a performance
repair. The [original failed gate and two diagnostic arms](https://github.com/depatchedmode/pardner/blob/f3e30cbdffd7259be8bd3cba4a3a0b455effe84b/docs/PARDNER-CURSOR-CLOUD-VERIFICATION.md)
remain historical evidence under their original 5,000 ms contract; they are not
retroactive passes. The unexplained startup cause is deferred until profiling
infrastructure in [#107](https://github.com/depatchedmode/pardner/issues/107) is available.
Fresh complete qualification under the six-second policy is required. Local
acknowledgement stays 2,500 ms, UI visibility 2,000 ms and convergence 10,000 ms.
The helper startup timeout stays 15,000 ms; HTTP, retry, watchdog, dispatch and
independent benchmark limits are unchanged.

Each operation acknowledgement is measured from the caller through the client
proxy hop (admission check, runtime IPC and the disk barrier). Harness operations
record `timings.kind = 'client-proxy-ack'`, browser operations `browser-ack`
(from request to parsed response, independently of serialized validation), and
agent effects `agent-effect-ack`; all three are checked against the unchanged
2.5 second bound, with each attempt recorded before asserting so a breach keeps
its operation ID, type, caller kind, side and phase in `failure.json` and the
printed error. A replica's admission check reads its own local membership record
store and never waits on the hub (see
[connectivity boundaries](PARDNER-CLIENT.md#connectivity-and-recovery-boundaries)).
The cold-restart observation (`offline-start`) runs from the SIGKILLed client's
exit until the restarted client answers with saved local project state, so it
includes the project runtime acquiring its storage lease; `orphan-runtime-exit`
records that the killed client's runtime child exited first. Each report also
lists per-kind maxima and summary percentiles (`timingStats`), and a failed seed
prints its phase and `failure.json` path.

Seeds vary operation ordering/replica use, the killed replica and point in the
schedule, reconnect ordering and delay, the number of lost hub acknowledgements,
and worker crash points. The final scenario also checks complete commit evidence
and the union of one Actor’s offline read receipts across both of Alice’s
replicas (her laptop and the hub desktop, partitioned from each other), while
another Actor’s unread state remains independent. Network gates cut both HTTP and native WebSocket paths
(the WebSocket upgrade to the hub crosses the same gate) and destroy existing
connections; the local HTTP/UI service stays reachable. A lost delivery
acknowledgement is the hub's `/delivery` response to an `ack` action, which the
replica client proxies for its agents.

## Evidence, not equality alone

The runner records expected operation intents before sending them, and associates
acknowledgements with the known originating replica. Operations already in the
document after enrollment (the hub's Actor registrations) are recorded as the
baseline and excluded from the acknowledged-operation count. At the end, each replica is
checked independently for operation ID, Actor, type, full payload, originating
replica, created task count, final task fields, comment contents/cardinality, and
handoff and to-do comment, mention and completion effects.

As it enrolls, pairs and names agents, the runner also records the membership
records each action must produce. The signer and person in attributed changes
must be canonical Ed25519 DIDs. Creating or admitting a person uses their
first machine's DID, and pairing Alice's other machine keeps her person DID.
The expected records are: creating the project, the genesis and the
creator's setup-agent label, by Alice's desktop; pairing Alice's laptop, its
certification by the desktop and the laptop's own setup-agent label; admitting Bob,
his certification by the desktop and his laptop's setup-agent label; and Builder's
and Reviewer's labels, each by the laptop it runs on.

The focused identity tests cover version 3 membership and join requests,
reopening an enrolled replica offline, refusing and preserving pre-DID data,
and the identities used after loss or removal. The CLI and browser suites
check the labels and machine DID suffixes people see.

Within ten seconds of convergence (`attribution` in the timings), every replica
must have derived and checked every board change, show every one in an Activity
entry, and show every entry signed by a named machine with a person, with no flag,
no unusual write, no write that differs from its entry, a time a date can show,
and nothing listed for review; and all three replicas must report the same stable
attribution, keyed by board change hash. For each change it holds:
- the Activity entry it is shown in: its kind, its key, the group of changes the
  entry lists, its flags with their values (for example which other changes wrote
  the same key), and the changes that later altered its stored copy;
- the content that change wrote: its operation event with that change's own
  replica and time, or the membership record, or what an unrecognised change wrote;
- what else that change wrote: its unusual writes in detail, the entries it
  replaced, each difference between its writes and the writes its event implies
  (`lib/operation-writes.js`), and the Actors a board's creation registered;
- that change's verdict: its state, the signing machine, that machine's person,
  whether the event names an Actor that machine may not act as, and whether its time
  can be shown.
It also holds the changes listed for review.

Left out of that comparison, because they name a replica or what it happened to
observe: which machine is this computer, machine names, who relayed a verdict to
it, and the reason a change is unattributed.
The runner then checks the shared view against what it knows performed each act:
- each acknowledged operation is exactly one entry of exactly one change, which
  wrote the intended operation ID, request ID, type, Actor and payload, on the
  replica that acknowledged it, and was signed by that replica's machine, whose
  person is the Actor's person;
- each baseline operation likewise, by Alice's desktop as Alice (the hub registers
  every Actor it enrolls), and with the payload enrollment intends for the Actor it
  registers: `actor.register` with request ID `enroll-<Actor>`, and the Actor's ID,
  handle, kind, owning Actor for agents and display name as `lib/client-service.js` builds them from the
  person and, for an agent, its harness; no Actor is registered twice;
- on every replica, every operation entry matches its change's writes exactly,
  and its change wrote nothing unusual;
- no other operation entry exists;
- the membership records shown are exactly the ones recorded above, each written by
  a signed change, valid, and signed by the expected machine.

Only then are snapshot hashes compared; they leave out each replica's own Activity
and attribution views, so the board convergence check is exactly what it was. The
report records the comparison's counts (changes, operations, records) and the hash
of the shared attribution. What this does not establish: that the replicas' current
board state is the one each signer intended beyond the effects the manifest checks
and the writes each operation's entry implies (with the exemptions
`lib/operation-writes.js` lists), or anything about a member's client that writes
unusual data, which the runtime and property tests cover instead.

The task board derives **Open** or **Ended** from the task outcome. The builder
adds a review to-do on the task and the reviewer finds it through the CLI.
All replicas retain the builder's assignment until handoff. After the reviewer
leaves findings in the discussion, the reviewer marks the to-do done on odd
seeds and Alice marks it done on even seeds. Each replica must still show
the builder as requester, the reviewer as recipient and the actual completer.
Alice receives the handoff and records `completed`. A task, vein or goal can
also end `dead-end` or `abandoned`. Clearing an outcome reopens it. Competing
outcomes require an explicit choice. A vein prompts for a verdict when every
current outcome alternative on each linked task is set.

Each agent has a durable SQLite inbox and effect ledger outside the workspace.
The runner kills workers before acknowledgement and after effects have been saved,
then requires exactly one completed inbox entry and one effect entry per delivered
handoff. Workspace operation IDs prevent replay from creating a second comment.
This tests idempotent fake effects; it does not claim arbitrary external side
effects are exactly once.

Reports are written below `output/acceptance/` (gitignored). Each seed contains its
intent/receipt manifest, timing observations, gate schedule, worker evidence,
final heads, snapshot/hash, service logs, and browser traces. A failed seed writes
`failure.json`. `candidate.json` binds the run to source, harness/test code, both
dependency lockfiles, and the actual UI build; the runner checks it again before
writing the final summary. Successful scenario reports do not alone establish the entire
project goal: final review must also cover regression applicability, legacy-path
retirement, documentation, fresh-checkout execution, and the completed 20-seed run.

## Verified milestone

The 20-seed run and clean-checkout verification passed for the standalone-service
candidate recorded in [PARDNER-GOAL-AUDIT.md](PARDNER-GOAL-AUDIT.md), before the
scenario moved to client mode; a 20-seed run of the client topology is still
required to requalify. That audit lists final artifacts,
measured maxima, and the separate manual rehearsal boundary.
