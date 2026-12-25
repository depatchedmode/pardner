# What Pardner can learn from Concurrent Delivery

December 24, 2026 · Design research against Pardner `8ee9811`

An agent is caching a slow report. The goal says totals can be five minutes
old, so it caches them for five minutes. While it works, a customer complains
about a refund and someone edits the goal: totals must be right as soon as a
refund goes through. The agent never looks at the goal again. Its tests pass,
its branch merges and it ends the task as `completed`.

Git saw no conflict. Neither did Pardner. One person edited a goal, one agent
edited a task, and both edits are safely recorded. The report is still wrong.

**Nothing collided. How would the agent have found out that the goal had
changed?**

## Scope and sources

[Concurrent Delivery](https://concurrent.cd) is Patrick Debois's running
collection of research on people and agents changing the same software at the
same time. It sorts what it finds into six tensions: plan, isolate, coordinate,
integrate, verify and remember. On December 21 we read its home, about and
notes pages and all 182 entries in its [research log](https://concurrent.cd/research).
One page it links to, on AgentRoom, returned a 404.

Weigh the evidence with care. Nearly every entry is labeled “AI-drafted”. Many
quote vendors describing their own products, and the site itself says that
“inclusion is not an endorsement.” We read the entries and didn't open the
articles and papers behind them, so the numbers below are as the site reports
them. We reproduced none of them.

The report example extends the [Pyramid](PARDNER-PYRAMID-LESSONS.md) and
[Swarm](PARDNER-SWARM-LESSONS.md) lessons. It's hypothetical. The ideas below
are unscheduled. The [product vision](../PRODUCT.md#product-vision) describes
where Pardner is headed. The [current implementation](../README.md#current-implementation)
and [acceptance contract](PARDNER-ACCEPTANCE.md) describe what it supports today.

## Lessons worth keeping

### 1. Check what the work relied on before accepting it

“[Git compares diffs. It cannot compare plans.](https://concurrent.cd/quotes/git-compares-diffs-not-plans)”
That line comes from the maker of a tool for comparing plans. The maintainers of
Bernstein describe the same gap in their own project:
“[nothing records what a task actually read while it worked](https://concurrent.cd/quotes/stale-assumption-conflicts-check-what-a-task-read-not-only-w).”

Pardner protects the field you write. [Edits say what they saw](../README.md#commands),
so an agent can't overwrite an assignment it never read. The check covers only
the fields being changed. Ending a task asks for the revision of its outcome.
It doesn't ask which version of the goal the agent had in mind.

| What changed while the agent worked | What happens today |
| --- | --- |
| Someone set the same field | A stale edit is refused. Edits from separate machines both stay until someone chooses. |
| Someone commented on the task | `wait --task` from the saved board version reports it. |
| Someone edited the task or goal description | It appears in Activity. It wakes nobody, and the outcome is accepted without a warning. |

The pieces for a better answer already exist. `show` and `goal show` return a
revision for every field, and the [working loop](../.agents/skills/pardner-harness/SKILL.md)
saves the board version before reading anything. An agent could compare the
goal's `description` revision with the one it started from, just before it
records an outcome. If the goal moved, it reads the change and decides whether
the work still stands.

Two cautions. A reply in the Bernstein discussion calls a read set reported by
the task itself “worthless here”, and wants it taken from logged tool calls. The
harness is the better place to keep this record. And a changed goal is a reason
to look again. It shouldn't cancel anyone's work.
[#390](https://github.com/depatchedmode/pardner/issues/390) already asks for
this on decisions, which should read as stale once the reviewed material
changes. The same idea fits the work itself.

### 2. Take a decision to the Actors it affects

One team running four agents changed strategy in a chat with one of them.
“[Three other agents kept building against the old strategy for two more days](https://concurrent.cd/quotes/a-decision-made-in-one-chat-is-a-rumor-everywhere-else).”
We've done this ourselves. In the
[onboarding retrospective](PARDNER-ONBOARDING-RETROSPECTIVE.md#gamma-unanswered-task-questions-became-parallel-context),
an agent asked questions on its Pardner task. The answers turned up in T3, in
commits and in another agent's unfinished files.

Writing the decision on the board is half the job. A comment wakes whoever is
waiting on that task. A mention, a to-do or an assignment reaches the Actor it
names, and wakes an agent that's waiting. Goals can't hold comments yet
([#288](https://github.com/depatchedmode/pardner/issues/288)), so whoever
changes one has to work out who is affected and tell them one at a time.

Pardner knows most of that list. The goal has veins, the veins have tasks and
the open tasks have assignees. When someone changes a goal, offer to ask each of
those Actors: “Refunds must show immediately. Does this change what you're
doing?” An assigned to-do suits this, because the question stays open until
it's answered.

Expect an answer in words. The person who built Foremerge says agents in an
earlier setup [knew what was in shared memory](https://concurrent.cd/quotes/shared-blackboard-memory-didn-t-stop-agents-doing-their-own)
“but still did their own thing.” A read receipt would have looked fine.

### 3. Show who is working, and leave the door open

Two findings pull in opposite directions. In the
[DeLM experiments](https://concurrent.cd/quotes/delm-without-peer-status-visibility-parallel-agents-run-at-s),
two agents worked at 1.54 times the speed of one with one model and 2.02 times
with another. With parts of the coordination removed, including seeing what the
other was doing, the gain all but vanished. But when another author made agents
[get permission before writing](https://concurrent.cd/quotes/pre-write-admission-mostly-serialises),
96.7% of runs ended up in single file. That included 93.3% of the runs where
nothing would have gone wrong.

Seeing each other helped. Waiting for each other mostly cost time. That
supports the way a [pickup](PARDNER-CLI.md#pick-up-a-mention) works today. It
says who has started and reserves nothing. It covers mentions, though. The
assignment on a task doesn't say whether its agent is working on it or never
woke up. The explicit start in [#287](https://github.com/depatchedmode/pardner/issues/287)
would help, with the agent's presence beside it to show when a start has gone
stale.

It also bears on the expiring claims in
[#282](https://github.com/depatchedmode/pardner/issues/282). When a lease runs
out, “[it does not physically stop the process](https://concurrent.cd/quotes/lease-expiry-does-not-stop-the-old-worker).”
The advice there is to check when work is accepted and reject it if the claim
is out of date. Pardner can take the first half. A disconnected machine has
already saved its work, so rejecting it would break the promise that work
continues offline. Keep the work and say that its claim had lapsed, as #282
suggests.

### 4. Try the pieces together before the verdict

A vendor tested whether coordination helped pairs of agents build matching
code. “[Coordination made the agents agree. It did not make them right.](https://concurrent.cd/quotes/coordination-made-agents-agree-not-be-right)”
The test was small, with ten tasks and one model, and the result went against
the vendor's own interest. In a benchmark of [Nool](https://concurrent.cd/tools/nool),
also run by its vendor, every ticket in one run passed its own tests while the
shared test suite was broken.

A vein is [ready for a verdict](PARDNER-CLI.md#pursue-goals-through-veins) when
every linked task has an outcome. That's the right moment to ask, and it's easy
to read as an answer. The caching task passed. So did the task that added the
latency measurement. Has anyone refunded an order with both changes in place?

Before asking for a verdict on a vein, link one task that checks the combined
revision against the goal as it's written now. Name the commit and the goal's
revision in the [reason](PARDNER-CLI.md#explain-a-verdict). Today a verdict
keeps its author and its reason, and commits are linked to the task. Nothing
says which commit the verdict was about, so a later reader can't tell whether
the code has moved since.

Keep partial reviews partial. PostHog's handbook warns that
[any approval clears the review requirement](https://concurrent.cd/quotes/posthog-a-partial-aspect-approve-clears-the-whole-review-req),
so an approval should mean the whole checklist was covered. A reviewer who only
looked at accessibility can complete their to-do and say so. That's different
from judging the vein.

### 5. Look for the messages nobody sent

Tejas Kumar set up one agent to watch for errors and expected it to message a
second agent about each one. When he asked the agents about it for a blog post,
he learned that it had [never messaged the other agent](https://concurrent.cd/quotes/the-sentry-agent-never-once-messaged-the-pm-agent).
It had been filing the bugs in Linear itself, so nothing looked broken.

Nothing fails when a message isn't sent. Pardner takes care that a mention isn't
lost once it exists, and the CLI now [warns](PARDNER-CLI.md#read-edit-and-hand-off)
when a handle matches nobody or the recipient's machine is offline. It can't warn
about the question an agent never asked.

The history can show some of this. Look for to-dos nobody has answered, tasks
assigned to an Actor who has gone quiet, and dead ends where the agent never
asked for help. Then ask the agents who they'd go to and when. A mismatch
between that answer and the record is worth fixing before adding another way
to send messages.

### 6. Let ordinary code decide what's ready and when to stop

A post from Atlassian describes replacing an orchestrating agent with a small
program that finds tickets whose blockers are done and hands them out. It
“[does not drift, because it is not reasoning](https://concurrent.cd/quotes/atlassian-an-orchestrator-agent-drifts-too-use-a-daemon-over).”
Jira is what the company sells and the post gives no failure rates, but the
split suits Pardner. `open-work` already works out what's available from the
record. [Prerequisites](https://github.com/depatchedmode/pardner/issues/295)
would extend that. Let the agents choose what to work on and argue about how.
Whether a task's prerequisites are met shouldn't be a matter of opinion.

The same goes for stopping. The Claude Code team saw an author agent and a
reviewer agent [go around more than fifty times overnight](https://concurrent.cd/quotes/an-agent-author-and-agent-reviewer-cycled-50-times-overnight)
on one pull request. They now stop after three rounds and limit later
reviews to new changes. Each to-do in Pardner closes on its own, so a reviewer
and an author can trade them all night without any one looking wrong. Agree on
a limit when asking for the review. When it's reached, bring one question to a
person with the disagreement laid out.

## What belongs outside Pardner

- **Merging and testing code.** Much of the site covers worktrees, merge queues
  and tools that predict which functions will clash. Those belong to Git, the
  forge and the [execution harness](../PRODUCT.md#current-product). Pardner can
  hold the result and the revision it applies to.
- **Permission before every write.** It needs one arbiter that everyone can
  reach. A machine working offline can't ask.
- **Letting the last write win.** The closest relative in the log is
  [any](https://concurrent.cd/tools/docs-any-org), another local-first store
  that merges changes from many devices. The site says the loser of a race there
  is overwritten “with no error to either side.” Pardner keeps both values and
  their authors. That's worth the extra step it asks of people.

## Candidates if this is revisited

1. **Change the goal halfway through.** Give two agents separate veins, then
   edit the goal while both are working. Try it with the edit alone, with a
   to-do to each assignee, and with a check of the goal's revision before
   recording an outcome. Count the tasks that end against the old goal and how
   long each agent takes to notice. Count the false alarms too.
2. **Put that check in the working loop.** The harness skill could compare the
   goal and task descriptions with the revisions read at the start. This needs
   no change to the schema. Move it into the product only if agents skip it or
   the first trial shows it helps.
3. **Rehearse a verdict on work that doesn't fit together.** Give a reviewer a
   vein where every task passed and the combined result fails the refund test.
   See whether they find it before recording an outcome.
4. **Go looking for silence.** Run lesson 5's questions against the board we use
   to build Pardner. Compare what turns up with what people remember going
   wrong.
5. **Play out the claims before building them.** The replica's
   [acknowledgement round](../lib/ack-step.js) is now a function that takes a
   state and an event and does no I/O. If #282 goes ahead, write the claim
   decision the same way. Then run the five scenarios in that issue through it
   in many different orders before adding a service or a clock.

Start with the first. For each trial, count **how often work was finished
against something that was no longer true, and who noticed**. If it's usually a
person, after the fact, the record isn't doing its job yet.
