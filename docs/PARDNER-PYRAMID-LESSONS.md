# What Pardner can learn from Tempo's Pyramid

Three people steer one agent through the last changes to a pull request. One
checks the design on staging. Another finds a rounding bug and asks for a
regression test. A third spots a typography mismatch. The agent reports both
fixes, links the pull request, gives the test results and asks whether to merge
or hold. The agent has done the work of bringing the feedback together.

That [shared thread](https://pbs.twimg.com/media/HZI99HTXkAA2kOB.jpg) is the
most useful example in Tempo's account of Pyramid, its internal agent platform.
The three people can all steer the same agent in one thread. **Could Pardner
keep that collaboration intact even if the session ended and another agent
picked up the work?**

## Scope and sources

On 2026-12-10, [@zhygis described how Tempo built Pyramid](https://x.com/zhygis/status/2131096826501812730).
This note draws on that article and its figures. Tempo reported the usage
numbers. We did not run Pyramid or independently measure its results.

The ideas below are unscheduled. The [product vision](../PRODUCT.md#product-vision)
describes where Pardner is headed. The [current implementation](../README.md#current-implementation)
and [acceptance contract](PARDNER-ACCEPTANCE.md) describe what it supports today.

## Lessons worth keeping

### 1. Ask who still has to move the work along

In Tempo's [six stages of agent work](https://pbs.twimg.com/media/HZI-GhLWQAA0V_n.jpg),
the first three stages take an individual from a chat window to a local agent
connected to company tools. At stage 4, people share a harness and still drive
work to completion. At stage 5, agents bring people decisions to make. At
stage 6, agents handle most of those decisions too.

Tempo placed itself at stage 4 even as the
[share of weekly turns started automatically](https://pbs.twimg.com/media/HZMfE-lWIAAn-qG.jpg)
rose from 7% to 63% over seven reported weeks. A trigger tells us how work
started. It tells us little about who noticed a missing review, chased an
answer or explained the result to the next person.

The same caution applies to approvals. Tempo reported over 470,000 turns and
15 million tool calls in 60 days, with fewer than 8,500 approval prompts.
One person could spend an afternoon steering a single task without ever
seeing a tool approval prompt.

Take Tempo's example of an automation that prepares follow-ups after a sales
call. The useful part for the deal owner is opening a thread with the drafts
already there, ready to judge. The equivalent for Pardner is finding the
specific decision that needs you, with the evidence already gathered.

### 2. Let several Actors steer a task while one stays responsible

Pardner already [distinguishes three ways to involve another Actor](PARDNER-CLI.md#read-edit-and-hand-off).
A mention asks for attention. An assigned to-do tracks a follow-up such as a
review. A handoff transfers responsibility for the task itself.

The Pyramid example suggests a useful convention for the Actor doing the work.
Before asking for a verdict, account for each request in the thread. Point to
the change or test that addresses it, explain why it was declined, or say
what remains open. If two people disagree about rounding, quote both requests
and ask which rule applies. The most recent comment alone cannot settle that.

This is also a test of the record. A replacement agent should be able to tell
which requests still matter without access to the first agent's private session.

### 3. Put the question where the person will see it

Today [My to-dos](../ui-prototype/src/RequestEntry.jsx) lists each open to-do
assigned to the current Actor as its own entry, with the request, its task's
evidence and conflicts, and Mark done. A person can mark a to-do done there or in
the task and leave their findings in a separate comment.

The [Vespin lessons](PARDNER-VESPIN-LESSONS.md#4-put-the-evidence-beside-the-decision)
argued for putting evidence beside a decision. Pyramid shows how several
contributions can lead to one such decision. Here is a hypothetical Pardner
example using a [vein ready for a verdict](PARDNER-CLI.md#pursue-goals-through-veins).

> **Should we stop trying to cache this report?**
>
> The cache saved 40 ms. Both attempts to invalidate it left stale totals
> after a refund. The query rewrite met the latency target on the same data.
>
> I recommend marking the caching approach as a dead end and keeping the
> refund test. Would you like another trial with a shorter expiry?

The reader should be able to open the benchmark, failing test and exact
revision from the question. A reply should stay with that evidence when the
request leaves the inbox. Checking a box alone leaves a future reader guessing
which option the reviewer chose.

### 4. Make past decisions easy to find

Tempo says its attempt to maintain a custom memory system with wikis and
background synthesis failed. It switched to letting agents query an event log
scoped to what each employee can read. The article gives no comparison of
retrieval quality, but it suggests a concrete test for Pardner.

Give a fresh agent the same latency goal a month later. Can it find the
discarded caching approach, name the refund case that ruled it out and link
to the test? Can it tell whether a subsequent change fixed the underlying
problem? Pardner already records outcomes, discussion and commit evidence.
Try those questions against that history before adding another store of
summaries.

### 5. Let a useful approach travel between teams

Tempo employees can inspect shared work and opt into a colleague's skills
and automations. That gives a good workflow a way to spread beyond its
author.

For Pardner, start with the vein that met the latency target. An agent
tackling a similar goal could link back to the query rewrite, reuse its
benchmark and bring along the refund test from the discarded caching approach.
Ask the agent to explain which assumptions still hold. The new work gets its
own verdict.

## What belongs outside Pardner

- **Running agents.** Tempo hosts the agent loop and can send commands to
  [different compute environments](https://pbs.twimg.com/media/HZMfH0gXoAAhceK.jpg).
  Pardner can keep the work legible across harnesses. Each harness still owns
  its sessions, credentials and execution approvals. A recorded preference
  to merge does not authorize a merge.
- **Collecting company history.** Tempo can restrict queries by employee.
  Every member machine in a Pardner project holds a replica. Keep private
  transcripts and restricted material at their source. Share only evidence
  appropriate for the whole project.

## Candidates if this is revisited

1. Try a view of outstanding questions, reviews, competing edits and veins
   ready for a verdict. Show who is asking, the recommendation, the evidence
   and what answering will change.
2. Rehearse the shared thread with two humans and two agents on different
   harnesses. Have both people steer the first agent, then end its session.
   Ask the second agent to identify an unresolved disagreement, verify the
   fixes and return one question without a human briefing it.
3. Try the retrieval exercise above on a real dead end. Record which links
   the agent followed and where it needed help.
4. Explore how an external worker could notice a vein becoming ready for a
   verdict and prepare the question. Today [`pardner wait`](PARDNER-CLI.md#wait-for-a-mention-or-a-task-comment)
   watches for mentions, new task comments or available work on a goal or vein.
   It has no verdict filter.

For the rehearsal, count **how many tasks reach a verified outcome without a
person relaying context between participants**. Record the total attempted,
any requests the agents missed and every time someone had to repeat a decision.
A person exercising judgment is the point. A person having to tell the next
agent what the last one learned is the cost we want to remove.
