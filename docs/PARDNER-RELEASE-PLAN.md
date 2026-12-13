# Release plan for work that survives a handoff

**12 December 2026** · [Backlog and PR decisions](PARDNER-BACKLOG-TRIAGE.md) · [Product direction](../PRODUCT.md) · [Current implementation](../README.md#current-implementation)

**Qualify the restore fix first. In parallel, test whether a fresh Actor can resume work without a briefing.** The fix is on [main at 318729f0](https://github.com/depatchedmode/pardner/tree/318729f0c2c602344166b1063d8aac27a6a8e6ed). The remaining R0 work is [#385](https://github.com/depatchedmode/pardner/issues/385).

## Why this sequence

Keep the local service, signed Automerge replicas and explicit resolution of competing edits. Refactor in small steps. A replacement Actor needs to find the right work, establish which version was reviewed and see what is still disputed. The existing history lets us test those needs before changing how projects are stored.

The [Vercel Board comparison](PARDNER-VERCEL-BOARD-LESSONS.md) shows how agents using different tools can coordinate through one shared record. The [Pyramid example](PARDNER-PYRAMID-LESSONS.md) shows several people steering one agent. Pardner can test both ideas together. When the session ends or the connection drops, can a new Actor continue from the shared record without a person repeating earlier decisions?

R0 and R1 are active alongside [Pair](https://github.com/depatchedmode/pardner/milestone/2). R2 through R4 follow in order. These are planned outcomes with no calendar or version commitments. The acceptance scenarios below define what each release must demonstrate. The backlog groups supporting work separately.

| Release | What can someone do after this release? | Open release issues | What can wait? |
| --- | --- | --- | --- |
| [R0 · Restore safely](https://github.com/depatchedmode/pardner/milestone/5) | Restore a hub and reconcile membership before resuming service | [#385](https://github.com/depatchedmode/pardner/issues/385) | Thread schema changes |
| [R1 · Resume work](https://github.com/depatchedmode/pardner/milestone/6) | Find assigned work and resume the right task from a short brief | [#386](https://github.com/depatchedmode/pardner/issues/386) and [#387](https://github.com/depatchedmode/pardner/issues/387) | Full-text search, new storage |
| [R2 · Decide from the inbox](https://github.com/depatchedmode/pardner/milestone/7) | See outstanding requests and answer the right one | [#389](https://github.com/depatchedmode/pardner/issues/389) and [#390](https://github.com/depatchedmode/pardner/issues/390) | Holds, general notifications, job scheduling |
| [R3 · Steer together](https://github.com/depatchedmode/pardner/milestone/8) | Give independent feedback and resume on another harness without a human recap | [#391](https://github.com/depatchedmode/pardner/issues/391) | New provider adapters |
| [R4 · Reuse a finding](https://github.com/depatchedmode/pardner/milestone/9) | Find what failed, what worked and what later evidence changed | [#392](https://github.com/depatchedmode/pardner/issues/392) | Automated summaries, semantic search, archival |

## Where to start

1. **R0.** Have a release owner pin the candidate, rehearse recovery and record the evidence in [#385](https://github.com/depatchedmode/pardner/issues/385). Keep the field refactor separate so its verification can proceed independently.
2. **R1.** Recruit an Actor unfamiliar with the task. Measure the first handoff before building the brief in [#387](https://github.com/depatchedmode/pardner/issues/387). The bounded query in [#386](https://github.com/depatchedmode/pardner/issues/386) can proceed in parallel.
3. **Pair.** Arrange two desktop operators on separate networks. R1 and R2 can ship while the trials are underway. Limit R3 claims to one host until both Pair rehearsals pass and the shared task succeeds across two desktops.

## R0 · Restore safely

**Merged.** [#380](https://github.com/depatchedmode/pardner/pull/380) closed [#379](https://github.com/depatchedmode/pardner/issues/379). The hub now compares the record store’s creation time as well as its inode when both identities include that time. Older inode-only state and filesystems with unreliable creation times still need explicit recovery guidance.

**Evidence so far.** Main also includes the [coordinator](https://github.com/depatchedmode/pardner/pull/372), [keyboard navigation](https://github.com/depatchedmode/pardner/pull/373) and [attribution](https://github.com/depatchedmode/pardner/pull/381) test fixes. [#388](https://github.com/depatchedmode/pardner/pull/388) improved diagnostics while keeping the 2,500 ms acknowledgement limit. Its author reports all 20 seeds passed on `72d647d6`. That candidate lacked the restore fix. [The candidate fingerprint](../support/acceptance/candidate.js) includes the runtime, tests, harness and built UI, so the combined release candidate needs its own run.

**Release when** an unchanged hub restarts normally, a supported in-place restore with a reused inode waits before serving, and a removed machine arriving first with no checkpoint newer than the backup cannot regain access. Exercise older identity files and filesystems where creation time is missing or unreliable. Document when automatic detection cannot distinguish a copy and give an explicit safe restore procedure.

**Recovery limit.** A machine that synced after the backup and was subsequently removed while offline may still have a newer checkpoint that causes the hub to resume. Rehearse the [cold-backup procedure](PARDNER-CLIENT-RECOVERY.md#a-restored-hub) with the old host isolated, the same origin, keys, membership, signing evidence, receipts and separately preserved artifacts. Restrict access until the operator reconciles newer revocations.

**Qualification remains open.** Restore detection affects when the hub admits other machines, so the [recovery criterion](../.agents/skills/verify/SKILL.md#semantic-qualification-questions) applies. The author of [#380](https://github.com/depatchedmode/pardner/pull/380) reports routine verification and model checks passed at `127e34cb`. On the exact release candidate, record the fingerprint, affected tests, `npm run verify:model`, `npm run verify` and one uninterrupted [20-seed acceptance run](PARDNER-ACCEPTANCE.md#repeatable-commands) under Node 24.11.1. Record the cold restore rehearsal, limitations and operator fallback separately in [#385](https://github.com/depatchedmode/pardner/issues/385).

## R1 · Resume work

**First experiment, before building the brief.** Give a fresh Actor only a project grant and the task. Run once with today's records, then on equivalent work using a short handoff convention. Record the deliverable, exact version, evidence and limits, correction, unresolved decision and next responsible Actor. Record missing information separately from information that was present but hard to find. This follows the [onboarding retrospective](PARDNER-ONBOARDING-RETROSPECTIVE.md#follow-up-work).

**[#386 · Find an Actor’s work](https://github.com/depatchedmode/pardner/issues/386).** Query assigned tasks and open to-dos through the local service before constructing a full snapshot. Preserve ordering, conflicts and board version. Offer bounded pages and a way to read all matches. An invalid or rebuilding index must fall back safely or disclose an incomplete read. Cover retries, ended tasks and concurrent edits. Keep the CLI result compatible. [#335](https://github.com/depatchedmode/pardner/pull/335) shipped browser paging. [#307](https://github.com/depatchedmode/pardner/issues/307) still needs its measurement reconciliation.

**[#387 · Brief a replacement Actor](https://github.com/depatchedmode/pardner/issues/387).** Show the handoff, related work, evidence, open requests and corrections with source links. Start with existing comments and revisions. Offer the full history on demand. Keep missing information and disagreements visible. Related work includes [#118](https://github.com/depatchedmode/pardner/issues/118) for history, [#134](https://github.com/depatchedmode/pardner/issues/134) and [#173](https://github.com/depatchedmode/pardner/issues/173) for Actor identification, and [#338](https://github.com/depatchedmode/pardner/issues/338) for harness names.

**Release when** a fresh session finds its work, names all six handoff facts and takes the correct next authorized step without a human relaying context. Compare the new read against full results and exercise 100 and 10,000 operations with the same matching records. Unrelated history must not inflate the response beyond version and paging metadata. Record latency, peak memory, bytes returned and time to first correct action. Cap default output and page all additional results. The query can land first. Both deliverables are required to close R1.

## R2 · Decide from the inbox

**[#389 · Decision inbox](https://github.com/depatchedmode/pardner/issues/389).** Extend My to-dos with one entry per request. Show who asked, what is needed, the recommendation if supplied, supporting evidence and the relevant revision. Give each item an explicit closing condition. Keep [shared verdicts](https://github.com/depatchedmode/pardner/issues/131) separate from personal requests, surface [relevant conflicts](https://github.com/depatchedmode/pardner/issues/169) and preserve [keyboard navigation](https://github.com/depatchedmode/pardner/issues/178) back to the list. Keep the board reachable.

**[#390 · Wait for and answer one request](https://github.com/depatchedmode/pardner/issues/390).** Use the request ID and saved board version to catch a response that arrives before the wait starts. Preserve existing comment and mention waits. A simple follow-up can use completion. A judgment needs a linked conclusion with the reviewed revision or artifact digest. Demonstrate the convention first, then add the smallest durable operation needed for an unambiguous answer. An ordinary reply, read receipt, task outcome or unrelated edit cannot satisfy a decision request.

**Release when** the reviewer can identify the evidence, answer one of two requests on the same task, and leave the other discoverable after the task ends. The original requester resumes on the correct result after restart. A changed brief marks the old judgment stale. An unrelated comment leaves it valid. Reading, deciding and granting permission to run remain separate actions.

## R3 · Steer together

**[Account for every request on a shared task · #391](https://github.com/depatchedmode/pardner/issues/391).** Two people give one agent partly conflicting feedback. End the first session mid-task. Keep the assignee stable until an explicit handoff. A fresh agent on another harness checks the cited revision without a human recap. It distinguishes verified work, open actions, superseded or withdrawn requests and the one choice still needing a person. Preserve concurrent answers until resolved. Tie any authorized reaction to the exact request ([#50](https://github.com/depatchedmode/pardner/issues/50)).

**Release when** this succeeds without an intermediary relaying messages. Disconnect during edits and withdrawals, then reconnect and retry. Keep both sides of edit versus delete visible ([#59](https://github.com/depatchedmode/pardner/issues/59)). Prove that only an eligible route can consume the required delivery ([#58](https://github.com/depatchedmode/pardner/issues/58)), re-adding a withdrawn mention creates fresh intent ([#60](https://github.com/depatchedmode/pardner/issues/60)), and receipt before acknowledgement survives a crash. Show when the execution result is unknown ([#174](https://github.com/depatchedmode/pardner/issues/174)). Do not repeat an ambiguous external effect. Link the human decision to the exact version reviewed. Browser comment editing ([#128](https://github.com/depatchedmode/pardner/issues/128)) can follow the conflict rules separately.

Use the [Pyramid rehearsal proposal](PARDNER-PYRAMID-LESSONS.md#candidates-if-this-is-revisited) to measure how often the team reaches a verified outcome without a person repeating context. Record missed requests and repeated decisions. Use [the collaboration modes](PARDNER-COLLABORATION-MODES.md) to distinguish working on one host from working on separate machines. [Pair](https://github.com/depatchedmode/pardner/milestone/2) remains required for remote claims. The three-Codex proof in [#66](https://github.com/depatchedmode/pardner/issues/66) and the paid two-route trial in [#79](https://github.com/depatchedmode/pardner/issues/79) remain separate.

## R4 · Reuse a finding

**[Find earlier experiments, evidence and corrections · #392](https://github.com/depatchedmode/pardner/issues/392).** Start from the same task serving two veins. Carry a finding, cited artifact and later correction to each relevant discussion through explicit links. Let a person create the goal and select an existing one by ID. A matching title alone creates a new goal under the [recorded decision](https://github.com/depatchedmode/pardner/issues/130#issuecomment-7609970246). Preserve who judged the result separately from who performed the experiment.

**Release when** a new Actor finds a completed experiment, explains why one vein reached a dead end, sees that the goal remains open and selects a useful next step on the other vein. Change the evidence and confirm the Actor discovers the correction and the original result. A conflicting judgment made offline remains visible after reconnect.

Use the [Pyramid retrieval exercise](PARDNER-PYRAMID-LESSONS.md#4-make-past-decisions-easy-to-find) on a real dead end. Compare the existing history with explicit links and filters. Record the sources followed, missed corrections, human hints and time to a correct next step. Use observed failures to decide whether automated summaries or semantic search would help. Plain conversations ([#290](https://github.com/depatchedmode/pardner/issues/290)) and proactive suggestions need their own usage evidence.

## Pair · Prove the route in parallel

Keep [milestone 2](https://github.com/depatchedmode/pardner/milestone/2). Close [#215](https://github.com/depatchedmode/pardner/issues/215) only with the real-build proxy or tunnel trial. For [#299](https://github.com/depatchedmode/pardner/issues/299), show two desktops on separate networks taking both direct and relay-only managed routes to the hub. Compare admission codes privately and record only whether they matched. Record the actual route, interrupted transfer, restart, offline save, revocation and signed acknowledgement of both documents. Include [#146](https://github.com/depatchedmode/pardner/issues/146) and [#162](https://github.com/depatchedmode/pardner/issues/162) in that walk. Capture [#306](https://github.com/depatchedmode/pardner/issues/306)'s missing compaction evidence separately. A Tailcat route to a hub does not demonstrate hub-independent peer sync ([#200](https://github.com/depatchedmode/pardner/issues/200)).

Publish a tested always-on host recipe and a version mismatch remedy ([#256](https://github.com/depatchedmode/pardner/issues/256) and [#339](https://github.com/depatchedmode/pardner/issues/339)). The enrolled service owns the local replica. Browsers still depend on it. New enrollment and delivery leases require the hub. Accepted work may continue locally during an outage. A future direct peer trial needs authenticated members, reachable awake machines and explicit addresses before adding discovery. It cannot replace authority recovery or backups.

## Bridge foundation

Prioritize bringing [#71](https://github.com/depatchedmode/pardner/pull/71) onto current main independently of the standalone R0 release. Start with the existing Codex bridge. Bring over the provider registry, configuration, connection inspection and asynchronous cleanup.

**Ready when** existing Codex mappings still work, Actor credentials and signing remain scoped correctly, and the [bridge](PARDNER-BRIDGE.md) preserves durable receipts across restart. Check that inspection, failed startup and shutdown finish cleanup before another process can take over the inbox. Verify the updated candidate against current main.

**Provider decisions.** Keep [Cursor ACP](https://github.com/depatchedmode/pardner/pull/72) and the [Claude Code channel](https://github.com/depatchedmode/pardner/pull/73) open as parked drafts. Once the foundation is ready, choose a second provider based on a concrete use case. Verify the selected adapter with a live session, including recovery after an uncertain delivery. A delivery receipt alone cannot prove that an agent ran or completed the work.

## Decisions on the four original milestones

| GitHub milestone | Recorded decision |
| --- | --- |
| [1 · Deferred · Pardner controls Pardner](https://github.com/depatchedmode/pardner/milestone/1) | **Deferred.** Both [#78](https://github.com/depatchedmode/pardner/issues/78) and [#79](https://github.com/depatchedmode/pardner/issues/79) remain open. Resume live T3 and Cursor Cloud trials when the owner prioritizes the pilot and approves access and spending. The bridge foundation in [#71](https://github.com/depatchedmode/pardner/pull/71) proceeds independently. |
| [2 · Pair two desktops](https://github.com/depatchedmode/pardner/milestone/2) | **Active alongside R1 and R2.** Complete [#215](https://github.com/depatchedmode/pardner/issues/215) and [#299](https://github.com/depatchedmode/pardner/issues/299) before claiming remote collaboration in R3. |
| [3 · Adopt did:key identity](https://github.com/depatchedmode/pardner/milestone/3) | **Achieved.** Closed on GitHub with the [#254 completion record](https://github.com/depatchedmode/pardner/issues/254) and [#311 review and qualification evidence](https://github.com/depatchedmode/pardner/pull/311). The [merged commit](https://github.com/depatchedmode/pardner/commit/5c8c03bc41eae5bfde4a7875bbb413304f6ecef8) has the same Git tree as the documented 20-seed pass. Independent control of person identity stays in [#309](https://github.com/depatchedmode/pardner/issues/309). |
| [4 · Derive task state](https://github.com/depatchedmode/pardner/milestone/4) | **Superseded.** Closed on GitHub. [#297](https://github.com/depatchedmode/pardner/issues/297) records the Open and Ended model shipped in [#313](https://github.com/depatchedmode/pardner/pull/313), replacing the five-state proposal in [#289](https://github.com/depatchedmode/pardner/issues/289). Removed [#286](https://github.com/depatchedmode/pardner/issues/286) and [#287](https://github.com/depatchedmode/pardner/issues/287) from the milestone. Both remain open for separate decisions. |

## Thread model and storage

The [thread decision](PARDNER-THREAD-MODEL.md) supersedes the old tracker where they differ.

**Keep the current format.** [#382](https://github.com/depatchedmode/pardner/pull/382) shares field writes and validation across tasks, veins and goals. Its only file overlap with the changes on main is the [lifecycle mapping](../formal/lifecycle/mapping.json). Main changed the runtime for restore detection. The branch changed workspace reads. Review both changes together and [refresh the mapping](../.agents/skills/verify-lifecycle-model/SKILL.md#when-the-check-reports-drift) against the combined code. Require routine verification, lifecycle checks and [all 20 acceptance seeds](PARDNER-ACCEPTANCE.md#repeatable-commands) on the updated candidate because signed write validation changes.

**Defer schema 14.** Keep [#383](https://github.com/depatchedmode/pardner/pull/383) open until a specific milestone benefits from unified thread storage. At that point, retest the attribution failure with the merged [#381](https://github.com/depatchedmode/pardner/pull/381) correction and qualify the updated candidate. Schema 14 refuses schema 13 projects. Inventory active installations, document the fresh-project requirement, preserve incompatible directories and give users a tested backup and fallback path.

## Release discipline

- **Protect existing work.** Check [#229](https://github.com/depatchedmode/pardner/issues/229) and [#230](https://github.com/depatchedmode/pardner/issues/230) on the pinned stack and resolve [#151](https://github.com/depatchedmode/pardner/issues/151) before relying on a decision write. Prioritize a reproduced loss of acknowledged work, access regression or blocked convergence over new features. Require [#158](https://github.com/depatchedmode/pardner/issues/158) before trusting Control verdicts and [#186](https://github.com/depatchedmode/pardner/issues/186) before unattended wake-ups.
- **Keep maintenance bounded.** Reproduce the 18 issues marked Check against current behavior. Close only with evidence. Prioritize other maintenance when it blocks a release scenario. Keep runtime upgrades ([#369](https://github.com/depatchedmode/pardner/issues/369)), memory work ([#327](https://github.com/depatchedmode/pardner/issues/327)) and archival design ([#320](https://github.com/depatchedmode/pardner/issues/320)) separate from the new read contract.
- **Evidence for each release.** Record the candidate, supported topology, observable journey, negative cases, known gaps, compatibility and rollback. Apply the [verification rules](../.agents/skills/verify/SKILL.md) and [acceptance contract](PARDNER-ACCEPTANCE.md). Use the pinned Node and browser versions. Recheck the lifecycle mapping when required. For qualifying changes, require a deliberate uninterrupted 20-seed pass on the release candidate. Keep real-agent and real-network rehearsals separate. No new qualification has run for this plan.
- **Measure the outcome.** Track correct continuations without human relays divided by attempts. Record human interventions, missed requests, stale decisions acted upon, duplicate effects and elapsed time. Save the failure cases. Stop the affected automation if it takes an unsafe action. After R4, use actual handoff failures to decide whether [#282](https://github.com/depatchedmode/pardner/issues/282), [#295](https://github.com/depatchedmode/pardner/issues/295) or a worker command deserves a release.
