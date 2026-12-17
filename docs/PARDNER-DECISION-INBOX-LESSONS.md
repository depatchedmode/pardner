# What Pardner can learn from Dream's decision inbox

An agent has made old share links follow files when they move. It tried 1,200
links and every one opened the right file. Should we turn this on for everyone?

That's one of the questions in [Savannah Feder's demo of Dream](https://x.com/SavannahFeder/status/2132331189365268659).
The test tells us where the links go. A reviewer might still want to know
whether someone who lost access after a move can open the file. Giving that
reviewer the entire conversation won't help if nobody tried it.

**What would an Actor need to see, try or ask before answering?** That question
should shape how Pardner presents a request for judgment.

## Scope and sources

On 2026-12-14, Feder showed how Dream ranks requests from agents and teammates.
On 2026-12-15, [Maggie Appleton responded](https://x.com/Mappletons/status/2132886158128333147)
with lessons from prototyping decision inboxes at GitHub Next. This note draws
on public copies of her five posts, two follow-up replies, the quoted thread,
its video and the replies we could read. We didn't try Dream or the GitHub
Next prototypes. We have no independent measure of decision quality or fatigue.

The ideas below are unscheduled. The [product vision](../PRODUCT.md#product-vision)
describes where Pardner is headed. The [current implementation](../README.md#current-implementation)
and [acceptance contract](PARDNER-ACCEPTANCE.md) describe what it supports today.

## Lessons worth keeping

### 1. Put the question in the list

Appleton would [leave routine agent threads with a project lead](https://x.com/Mappletons/status/2132886952374395076)
and involve a person when their judgment matters. In Pardner, the Actor
coordinating the work could gather the evidence and bring back one question.
The harness still runs the agents.

Today [My to-dos](../ui-prototype/src/RequestEntry.jsx) replaces the board with
one entry per open to-do assigned to the current Actor: who asked, the task, the
question and its closing condition. Each entry's evidence shows the request
text's revision, says that no recommendation or revision to review was supplied,
and lists the task's own conflicts, commits and issue links as the task's. The
person can mark it done from the list.

Try **For you** alongside Tasks, Goals and Activity. Derive it from existing
work. Give each assigned request a row with the question, who asked, the
related work and what depends on the answer. Keep shared questions, such as a
vein ready for a verdict, distinct from requests addressed to you. Leave
routine progress in Activity.

A mention can draw attention without creating an obligation. An assigned
to-do can stay open after its task ends. [Handing off the task](PARDNER-CLI.md#read-edit-and-hand-off)
changes who owns the work. An inbox should preserve those distinctions.

### 2. Give the reviewer a way to check the recommendation

Feder [showed a test history and expandable conversation](https://x.com/SavannahFeder/status/2132945415381373256).
Appleton's [critique of generated explanations](https://x.com/Mappletons/status/2132887503086469340)
goes further. Someone has to decide which evidence matters and how to present
it. Her team has built [small apps, design tools and visual reports](https://x.com/Mappletons/status/2132898267188830496)
for particular decisions. In her experience [agents still struggle](https://x.com/Mappletons/status/2132898641073631513)
to write clearly and show the reader where to look.

The [Vespin lessons](PARDNER-VESPIN-LESSONS.md#4-put-the-evidence-beside-the-decision)
suggest putting evidence beside a decision. Give agents a few reusable ways
to present it. Lead with why the decision matters now, the recommendation,
the alternatives and what each choice would change. Let the reviewer inspect
the source, ask for a missing test or propose another option.

| Question | What the reviewer could inspect |
| --- | --- |
| Does the layout work on a narrow screen? | Resize the old and new versions together and see the annotated differences. |
| Did the implementation address the review? | Follow each concern to the relevant change and test at the reviewed revision. |
| Which approach meets the goal? | Compare two veins against the same benchmark and reproduce the case where one fails. |
| Which competing edit should stand? | Read the authored alternatives side by side with the discussion that explains them. |

### 3. Let people stay with one goal

Feder says [predicting the next action](https://x.com/SavannahFeder/status/2132349114239328662)
makes many requests quick to answer. She also [acknowledges the risk of an
overfull inbox](https://x.com/SavannahFeder/status/2132580691594690764). Appleton suggests
[grouping and pacing related decisions](https://x.com/Mappletons/status/2132888947118538779).
In [one reader's experience](https://x.com/siddharthkp/status/2132900416576708895),
interactive reports helped with batching but getting back up to speed between
problems still took a long time.

Use the goal and its veins to bring related requests together across agents.
In the [refund example from the Pyramid lessons](PARDNER-PYRAMID-LESSONS.md#3-put-the-question-where-the-person-will-see-it),
caching saves 40 ms but leaves stale totals after a refund. A query rewrite
meets the latency target. Let the reviewer try the refund against both, then
decide whether to end the caching vein or ask for another trial. A question
about how the receipt should explain that same refund can follow while the
example is still in mind.

Feder says [people can set rules for what deserves their attention](https://x.com/SavannahFeder/status/2132337271932371354).
In Pardner, show why a question came first, such as two teammates waiting on
the same answer. Let the reviewer defer it or stay with the evidence. If a
task serves two veins, answering the same request once should suffice.

### 4. Give disagreement a place in the review

In Dream's demo three teammates annotate a dashboard. The agent gathers their
comments, offers to apply all three and returns with a revised prototype.
That works because the requests fit together. What if one reviewer wants the
finish date and another wants the number of days left in the same space?

This is where Appleton sees the [multiplayer opportunity](https://x.com/Mappletons/status/2132891520751575438).
An agent could show both variants, explain who benefits from each and invite
the reviewers to try them. Keep each suggestion attributed. Show what the
team agreed on, what remains disputed and who owes the next answer. The
Actor responsible for the task can keep it throughout the review.

### 5. Leave the answer where the next Actor will look

In the [onboarding retrospective](PARDNER-ONBOARDING-RETROSPECTIVE.md#gamma-unanswered-task-questions-became-parallel-context),
an agent posted API questions on its task and found the answers in T3, commits
and another worker's files. That experience gives us a test for a decision
inbox. Can a replacement Actor pick up the work from Pardner alone?

Today the assignee can [complete a to-do and comment separately](PARDNER-CLI.md#read-edit-and-hand-off).
Keep the question, answer, author, reasoning and reviewed revision together
when the request leaves the list. A later revision should make it apparent
what changed since review. Completing a to-do leaves the task's outcome alone.
Recording a preference to ship grants no permission to execute a release.

## Candidates if this is revisited

1. Compare **For you** with My to-dos on a task with several reviewers and an
   ended task with an outstanding question. Count missed requests and how often
   someone has to open a discussion just to find out what was asked.
2. Try a design review with two incompatible suggestions. Ask the agent to
   prepare both variants. Check whether each reviewer can tell what happened
   to their suggestion and why.
3. Rehearse a [vein verdict](PARDNER-CLI.md#pursue-goals-through-veins) with
   a fresh agent taking over afterward. Can it explain the rejected approach,
   find the failing case and carry the test forward without a human briefing?

Track how often people have to reconstruct context, relay an answer or repeat
a decision. Clearing the inbox quickly tells us little about any of those costs.
