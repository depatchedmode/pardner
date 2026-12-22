# Where Nanocode fits in Pardner

December 15, 2026 · Design research against Pardner `7ee0e32f`

**Keep Pardner independent. Give Nanocode the first trial as a second bridge
adapter alongside Codex App Server.** If we later offer an agent that ships
with Pardner, Nanocode is a promising foundation for that optional worker.
The distinction is who takes responsibility for keeping an agent running.

The [launch](https://x.com/gakonst/status/2132895414244237579) prompted this
review of the [Rust runtime](https://github.com/nanocodexyz/nanocode/blob/6fc225783d26db222ecfdc6379f0abeedb725d54/README.md), the
[TypeScript host](https://github.com/nanocodexyz/nanocode-ts/blob/7b3d58cc746ebe7c14066f828d59c42a41803a07/README.md) and Pardner's existing bridge.
These are source observations and proposed tests. I did not run Nanocode,
reproduce its benchmarks or establish that the two source revisions ship together.

## What should survive a change of harness?

Imagine three people steering an agent on a pull request, as in the
[Pyramid example](PARDNER-PYRAMID-LESSONS.md). Someone asks for another test
just as the laptop dies. There are two useful ways to recover.

- **Continue the same run.** The harness should recover the prompt, tools
  already called, outstanding approvals and results it can prove. Nanocode
  specializes in this problem.
- **Hand the work to someone else.** The next Actor needs the request, the
  revision reviewed, what changed, the test evidence, open decisions and any
  action whose outcome is unknown. That should work even if the first agent's
  session database is gone. This is Pardner's job.

The [product model](../PRODUCT.md) makes the Actor stable across devices and
sessions. Keep the shared record small enough to read and safe to share.
Publish a concise handoff with references to evidence. Keep raw tool output,
model context, credentials and private approvals in the execution environment.
A session link can help its owner investigate. It cannot be the only copy of
a decision the next Actor needs.

## Why the Board changes the evaluation

Nanocode already has a [Board](https://github.com/nanocodexyz/nanocode/blob/6fc225783d26db222ecfdc6379f0abeedb725d54/docs/board.md), including a dispatcher,
dependencies, retries, concurrency limits, worker leases and a TypeScript API.
Its ordered log gives a clean answer to two workers racing for a task. A
writer that loses the append race reads the winning events and tries its
decision again. A replacement worker can invalidate the old holder's finish.

Pardner has a different problem. Two enrolled laptops can edit the same task
while disconnected. One changes the title and the other changes the assignee.
Both edits should survive. If both change the title, people need the authored
alternatives. Ordering writes at a shared log does not by itself deliver those
[replica guarantees](PARDNER-ACCEPTANCE.md). Also, Pardner leases a **mention**.
A second reviewer can legitimately work on the same task. A worker lease with
automatic takeover would change what people are promising each other.

Avoid mirroring projects into Board. Two independent retry loops could assign
the same work twice, and two completion records could disagree. A worker could
use Board privately to divide up one run if it ever needs that complexity.
Pardner should still receive one accountable result from the authorized Actor.

### The Board feature worth borrowing first

Nanocode can refuse a finish when a worker has outstanding steering messages.
Pardner already has [revision-specific reads](../.agents/skills/pardner-harness/references/harness.md).
Use those to make a late request visible at handoff. For example, show “Review
based on revision 4. Maya added a test request after that.” Let the reviewer
address it, defer it with a reason, or request a decision. Reading a comment
doesn't settle the request.

Start with explicit requests addressed to the Actor. Avoid blocking completion
on every unread comment. If the request arrives by sync after an offline
completion, preserve both events and flag the follow-up. An offline replica
cannot certify that nobody elsewhere has more feedback.

## The recovery detail that determines the integration

The [current bridge](PARDNER-BRIDGE.md) saves a delivery locally before
acknowledging the hub. It persists the exact prompt and reconciles a lost
Codex response against thread history. Missing or ambiguous history leaves
the Actor blocked. The useful improvement is to look up a particular submission
even when two prompts are identical or the transcript has been shortened.

1. The [TypeScript runtime](https://github.com/nanocodexyz/nanocode-ts/blob/7b3d58cc746ebe7c14066f828d59c42a41803a07/src/AgentRuntime.ts#L4181-L4256) exposes
   submission with a caller-supplied request ID, lookup by scope and ID, and
   pending turns. The [CLI](https://github.com/nanocodexyz/nanocode/blob/6fc225783d26db222ecfdc6379f0abeedb725d54/bin/nanocode/src/exec.rs#L151-L180) resumes
   interrupted IDs before sending a fresh prompt. Blindly invoking it again
   could resume work and then ask for it a second time.
2. In the inspected [WASM code](https://github.com/nanocodexyz/nanocode-ts/blob/7b3d58cc746ebe7c14066f828d59c42a41803a07/src/wasm/logs.rs#L67-L78), both buffered
   and ordinary GateLog submissions reach the same method. The
   [Rust queue](https://github.com/nanocodexyz/nanocode/blob/6fc225783d26db222ecfdc6379f0abeedb725d54/crates/runtime/agent/src/gate_log.rs#L393-L430)
   can return accepted after adding a record in memory. The upstream
   [reopen test](https://github.com/nanocodexyz/nanocode/blob/6fc225783d26db222ecfdc6379f0abeedb725d54/crates/runtime/agent/tests/gatelog_parity.rs#L219-L285)
   explicitly expects a queued-only turn to disappear and a running turn
   with acknowledged input to survive. This test drops and reopens a log.
   It does not establish power-loss durability or the behavior of every host.
3. A [compacted turn](https://github.com/nanocodexyz/nanocode/blob/6fc225783d26db222ecfdc6379f0abeedb725d54/crates/runtime/agent/src/gate_log.rs#L1969-L1988)
   can have a remembered ID and completed state with no original digest or
   result. Keep authorization and outcome evidence independently. A remembered
   ID can help prevent a duplicate without proving the requested work succeeded.
4. [Tool recovery](https://github.com/nanocodexyz/nanocode/blob/6fc225783d26db222ecfdc6379f0abeedb725d54/crates/runtime/gates/src/open.rs#L432-L478) separates
   a recovered output, proof the call never went out, and an unknown outcome.
   The [default recovery hook](https://github.com/nanocodexyz/nanocode/blob/6fc225783d26db222ecfdc6379f0abeedb725d54/crates/runtime/gates/src/effects.rs#L12-L30)
   returns unknown. If a PR was created just before a crash, look it up by
   a stable reference or ask for reconciliation. A new model turn could still
   try the same action again. Enforce this in the tool adapter.

This also suggests a general rule for Pardner integrations. Record the last
fact we can prove and the next action that is safe. A durable delivery, a
recoverable input, a completed turn, and a verified task result answer four
different questions.

## A small integration that would settle the decision

Use a separate local Node worker with pinned `nanocode-ts` and SQLite.
The [host contract](https://github.com/nanocodexyz/nanocode-ts/blob/7b3d58cc746ebe7c14066f828d59c42a41803a07/README.md) leaves SQL, model transport and tools to
us. This is real product work. Start with one existing session, one project,
one worktree, one read-only review tool and a fake provider. Disable remote
Hands, child agents, unrestricted shell and automatic task completion. If the
host cannot enforce these restrictions, stop the trial. A native Rust helper
is worth considering only if a missing host capability justifies distributing
another binary.

- **Identity.** Propose a distinct `nanocode` [harness ID](../lib/client-identity.js).
  Record the backend and model on the run. Switching a Nanocode backend must
  never silently act as the person's existing Codex or Claude Actor. Require
  explicit authorization for changes to provider, tools or data destination.
- **Routing.** Extract the Codex-specific [mapping checks](../lib/agent-bridge.js)
  into adapter-specific validation. Retain one dispatcher, sender and task
  allowlists, exact comment revision checks, a pinned worktree and effective
  permission checks. Refuse dispatch when policy cannot be inspected.
- **Receipt.** Keep the [bridge inbox](../lib/bridge-inbox.js) authoritative for
  accepted deliveries. Persist a stable request ID scoped to project, Actor,
  delivery and session, plus the exact prompt digest and policy. Keep the ID
  across retries. Reject changed input under that ID. Never derive identity
  from prompt text alone.
- **Recovery.** Require evidence of persisted input before marking dispatch
  accepted. Query the same session and ID after a lost reply. Resume known
  work. Retry only when safe non-execution is established or the host proves
  durable deduplication. Keep ambiguous work blocked. Never fall back to a
  second harness automatically.
- **Service loss.** A missing worker or provider leaves the board usable.
  A hub outage stops new leases. Received work can continue locally when its
  tools and model are available. Keep provider secrets outside project data.
  Back up the inbox, session store, referenced blobs and worktree separately,
  and reauthorize credentials on restore. A project restore alone supports
  handoff, not transparent session continuation. No new peer transport or
  change to machine admission is needed.

### Promotion criteria

Run the same review through Codex and Nanocode. Kill the worker before start,
after persisted input but before the reply, and after a counted tool effect
but before recording its result. Repeat after compaction, duplicate delivery,
a changed comment, policy drift, hub disconnection and a fresh restore.

Require zero lost acknowledged deliveries, zero duplicate counted effects,
zero unauthorized starts and explicit holds for every unresolved outcome.
Measure how many interruptions require a person, time to safe resumption,
cost per accepted review and whether another Actor can continue from the
board alone. Then rehearse with a real provider and a human approval.
Promote Nanocode if it reduces manual recovery while meeting those safeguards
and producing comparable reviews. If the only win is model choice, keep it
optional and avoid owning the worker lifecycle.

## How much weight to give the launch numbers

The [published evaluation](https://github.com/nanocodexyz/nanocode-eval-results)
uses 62 CPU tasks with five attempts each. On GPT-6.2 Astra, Nanocode passed
212 of 310 attempts, Pi also passed 212 and Codex passed 194. The Codex cost
figure uses all 66 tasks while Nanocode's uses 62. The results justify a trial.
They don't establish a cost advantage on Pardner work.

The [durability benchmark](https://github.com/nanocodexyz/nanocode-durability-bench)
uses a deterministic read workload and separate fault scenarios. Its most
useful lesson is how to compare recovery under equivalent persistence and
compaction settings. Include a write with a lost response in our own trial.
That is where a fast resume can still create expensive duplicate work.
