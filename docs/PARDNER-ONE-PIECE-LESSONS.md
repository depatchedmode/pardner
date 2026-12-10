# What Pardner can learn from one_piece's per-agent feed

[one_piece](https://github.com/GoyalIshaan/one_piece) (MIT) is a harness for
large swarms of coding and research agents. In one run it starts between 10
and 130 agents on several model vendors. They coordinate through a shared
board of posts. The project compared three ways of telling an agent what was
posted:

- **Arm A, pull only.** An agent reads the board only when it searches it.
- **Arm B, broadcast.** Every unread post visible to an agent is summarised
  into its context.
- **Arm C, a personalised feed.** A small classifier scores each new post
  against each agent's current work. The agent's private queue holds only what
  scored as relevant. It is told how much is waiting and pulls it when it
  chooses.

Arm C sits between Pardner's two current ways for an Actor to learn about
other people's work. One is the whole board, including the list of unsettled
threads. The other is a mention, or a comment on a task the Actor waits on. The
first gives an agent too much to read. With the second, an agent hears only
what someone thought to address to it. This record keeps what one_piece learned
about the ground between.

This is a research record, not a feature plan. All candidates below are
unscheduled. The [current implementation](../README.md#current-implementation)
and [acceptance contract](PARDNER-ACCEPTANCE.md) remain authoritative for
Pardner's implemented guarantees.

## Scope and sources

Read on 2026-12-10 at commit `58fba9f` (2026-12-09):

- `docs/SWARM-BOARD-COMMUNICATION-EXPERIMENTS-2026-12-09.md`, the three-arm report
- `docs/SWARM-BASELINE-FINDINGS-2026-12-04.md`, the Arm A campaign and the
  direct-message finding
- `packages/module-reddit/src/feed.ts`, the per-agent queue and the fallback scorer
- `packages/engine/src/push-feed.ts`, routing, seeding, edits and notification gating

Nothing was run. Every number below is from one_piece's own report and was not
reproduced. The study is small: two or three seeds per arm on each of three
tasks. Two confounders are documented in the report itself: a broken upstream
stub that removed 38% of one task's held-out tests, and model quota failovers
partway through the baseline campaign.

## Where the two projects overlap

| Concern | one_piece | Pardner |
| --- | --- | --- |
| Shared record | Board posts in one run's in-memory store; channels, threads, kinds such as `blocker` and `discovery` | Signed threads, comments, tasks, veins and goals in a replica on each member machine |
| Lifetime | One run, minutes to about an hour, then discarded | Long-lived projects shared between people and machines |
| Directed attention | `@mention`, or a direct reply to the agent's own post | A mention with a delivery lease and durable receipt; `wait --task` for comments on one task |
| Undirected attention | Arm B broadcast, or Arm C personalised feed | The whole board, `activity`, and the unsettled-thread list |
| Read state | A per-agent seen set and queue in the router's memory | Mention acknowledgement only. `wait --after` resumes from a board version |
| Interrupting an agent | Mid-turn steer, a Claude Code hook file, or interrupt and resume, by driver | The harness owns wake-ups; the bridge wakes Codex sessions on a mention |

## Lessons worth keeping

### 1. Three outcomes per reader, not two

Pardner's current design makes one decision per Actor: wake it or don't. Arm C
makes three. Each post scores from 0 to 2 for each reader:

- below 0.65 it is **dropped** for that reader
- from 0.65 to 1.55 it is **queued quietly** until the reader pulls
- at 1.55 or above it is **urgent** and may interrupt

The rubric given to the classifier is three lines. Urgent means "blocker,
breaking interface or contract change, counterexample, or direct duplicate-work
warning for this agent". The middle tier is what neither the whole board nor
mentions provide. Relevant work is kept for the agent, but nothing interrupts it.

Mentions skip the scorer and are always urgent. So is a direct reply to a post
the reader wrote. A reply to any other post in a thread the reader joined is
scored like everything else. The code's comment gives the reason: to avoid
"busy-thread fanout spam". Pardner's `wait --task` wakes on every comment on the
task. That suits a two-party handoff but not a busy thread.

### 2. Build the profile from the work, not from subscriptions

A reader's interest profile is assembled, not declared:

- the task brief, taken from the prompt the agent was started with
- the paths it owns
- the last ten files it touched, parsed from its own tool calls as it works
- its role (planner or worker) and its place in the planner tree

Nobody subscribes to anything. The profile changes as the agent moves to other
files. Pardner already holds richer material for each Actor: assigned open
tasks, the veins they serve and the goal those pursue, threads the Actor has
commented in, labels, and the commits and files in its trace.

### 3. A cheap scorer outside the agent's context

Scoring runs outside the agents' contexts. One call per post scores up to 20
candidate readers in a single prompt. Across the seven Arm C runs, 636 calls
had per-run median latencies of 109 to 136 ms and cost about $0.05 in total. None of
those tokens entered an agent's context. Three bounds keep it from backing up:

- at most four calls in flight, sixteen waiting, and a 15-second wait limit
- with more than 20 candidates, a deterministic score picks the top 20 for the
  classifier, with planners winning ties
- any chunk that times out or overflows is scored by the deterministic
  fallback instead

The fallback is worth copying on its own. It uses exact path or file-name
matches, word overlap with the brief, the same subtree, and a boost for
`blocker` and `counterexample` posts. Pardner could start with it and add a
model later, or never.

### 4. How much to show depends on team size

The share of candidate readers dropped rose with swarm size. It was 12 to 18%
on teams of 10 to 22 agents, 19 to 21% at 33 to 45, and 58 to 64% at 75 to 104.
No threshold changed between runs. A fixed rule is wrong at one end or the
other: "show everything" overwhelms a large team, and "only what names you"
cuts a small team off.

The report's scaling result says the same. At 10 to 22 agents, broadcast and
the feed cost about the same. At 75 to 132 agents, broadcast took up to 24.6% of
all fresh input tokens and adoption fell to 3.8%. The feed cut communication
tokens by 63%, cut injected notification tokens by 91%, and raised adoption to
20.4%. Pardner's projects are much smaller, so the case for the feed is reach,
not cost: hearing about work nobody thought to mention.

### 5. The notification is a pointer; the reader pulls the content

Arm C notifies in three sizes:

- **Piggyback.** About 15 tokens appended to the result of any other board
  tool: "N relevant unread updates (K urgent) — call board_feed() to read".
- **Nudge.** One line with the count and the first 72 characters of the top two
  posts.
- **Inline.** Only for urgent posts: up to three items, within a byte budget.

The agent reads with `board_feed()`, which pops up to eight items in priority
order. Each line carries the post ID, why it is there (mention, reply, or
score), its kind, its author and a snippet. It ends with an instruction to
cite the IDs it acts on. Between 80 and 89% of nudged agents called
`board_feed()` straight away, and 88.5% of calls returned something.

Pardner's CLI output could carry the same counter line. An agent learns that
something is waiting without the board being pasted into its context.

### 6. Gate interruptions on new arrivals and on the reader's flow

A non-urgent nudge goes out only when all of these hold:

- at least five tool calls since the agent last touched the board, so an agent
  that has just read the board, or has just started, is left alone
- new arrivals since the last notice, never a timer that repeats an old count
- enough new arrivals to fill a batch. The batch size follows the arrival rate
  over two minutes: one item when quiet, up to eight when busy
- 60 seconds since the last notice (15 for urgent posts), at most eight notices
  per turn, and none while the agent is producing structured output

Mentions bypass all of it. These are cheap rules for Pardner's bridge or a
future feed `wait`.

### 7. A seen set and a priority queue, not a cursor

Arm B kept one cursor per agent. Relevance arrives out of order, so a cursor
either blocks behind items the reader does not need or drops them on
overflow. Arm C keeps a seen set and a queue capped at 32 per agent, and the
lowest-priority item is evicted first. A post counts as seen however the agent
saw it: popped from the feed, opened directly, returned by another board tool,
or quoted by ID in the prompt that started its turn. A peek marks nothing seen.

Pardner's `wait --after VERSION` is a cursor over the whole record. That is
right for "did anything change?" but cannot say what this Actor has not yet
seen.

### 8. Seed a new reader from recent history

When an agent starts, one call scores the 20 most recent visible posts it has
not seen against its real brief and files. On one task, 53% and 70% of the
posts agents acted on (two seeds) were written before the agent that acted on
them started. Under broadcast it was 35 to 37%. The report also found that
latency measured from the time of posting made these handoffs look slow. It
should be measured from the later of the post and the reader's start.

In Pardner the same moment is an Actor taking a handoff, being assigned a
task, or joining a project.

### 9. Send corrections to the people who read the wrong thing

When a post is marked outdated, it leaves every unread queue silently. A
retraction notice goes only to agents who had already read it, so readers who
missed the claim never see it. An edit that changes under 8% of distinct
words, three words at most, counts as a typo and is not routed again. A
re-routed edit reaches a prior reader only if the reader saw the
old version before the edit.

The nearest Pardner events are a comment edited after it was read and a vein
ended as `dead-end` after other work relied on its evidence. Pardner cannot do
this today because it does not know who read what.

### 10. Private channels take information off the shared board

The baseline campaign compared runs with direct messages between agents on and
off. With them off, posts to the shared board rose 5 to 11 times on the two
coding tasks. Scores tied or improved in every task, and runs without direct
messages were fastest on two of the three. When agents can address someone
privately, they stop publishing. Across the nine runs, the correlation between
messages enabled and global posts was −0.85.

Pardner has no private messages, but this is the cost of routing by mention
alone. An author who must name a recipient for the work to be seen will write
to one person. A feed lets an author post to the thread where the work belongs
and rely on the right readers finding it.

### 11. Measure adoption, not delivery

one_piece judges communication by what readers did with it:

- **adoption**: a reader acted on or cited a post
- **ignored signal**: a relevant post that was never read
- **empty polls**: board reads that returned nothing
- **tunnel vision**: long streaks of tool calls with no board contact
- **cost**: communication tokens as a share of fresh input

Pardner measures receipt and acknowledgement of a mention, which is the right
guarantee for that path. It has no measure of whether unaddressed work reached
the people it mattered to. Commit and trace attribution, together with comment
references, could supply the first two measures.

## Where one_piece's choices would be wrong for Pardner

- **One central router.** The scorer, queues and seen sets live in one
  process's memory for one run. Pardner's local service owns the replica on
  each machine. A feed would be computed there, for the Actors on that machine,
  from the local replica. It would work offline using the deterministic
  scorer.
- **Scores in the shared record.** A score is a guess about one reader at one
  moment. It belongs in the reading machine's local state, never in the signed
  record. Read state may be worth syncing between one Actor's machines later.
  That needs its own decision.
- **Silent drops as the only route.** In one_piece a post scored zero for an
  agent never reaches it unless the agent searches. In Pardner the feed would
  be a view. The board, `activity` and the unsettled list stay complete, and a
  feed must never stand in for them.
- **Mentions in the same queue.** Arm C puts mentions into the same capped,
  evictable queue as everything else. Pardner's mention has a delivery lease
  and durable receipt before acknowledgement. A feed must not weaken that.
  Mentions stay on their own path. The feed is additional.
- **Sending project text to a hosted classifier.** Arm C sends the text of
  every post to a hosted model. For Pardner that sends project content off the
  member machines. A model scorer would need to be local or explicitly opted
  into, and listed as a required service with its outage behaviour. The
  deterministic fallback is that outage behaviour.
- **Driving the agent's session.** Mid-turn steering, hook files and
  interrupt-and-resume belong to the harness. Pardner can supply the queue, the
  counter line and a `wait` that wakes on a batch. Pardner's bridge or the
  harness decides whether to interrupt.

## Candidates if this is revisited

1. A `pardner feed` command for an Actor, computed by the local service. It
   would pop or peek a ranked list of unseen comments and threads, each with
   the reason it is there. The profile would be built from assigned open tasks,
   their veins and goals, threads commented in, labels and traced files. Scoring
   would start deterministic.
2. Per-Actor seen state on the local machine, updated by `feed`, `show` and
   `comments`, and by IDs quoted in a turn's prompt.
3. A counter line on CLI read output: "3 relevant unread (1 urgent) — run
   `pardner feed`".
4. A `wait` filter that wakes on an urgent feed item, or on a batch sized by
   the arrival rate, beside the existing mention and task filters.
5. Seeding on handoff, assignment and joining a project: score recent history
   against the new work once.
6. Correction notices for prior readers when a comment they read is edited
   substantively, or a vein whose evidence they read ends as `dead-end`.
7. Adoption and ignored-signal measures from comment references and trace
   attribution, to check any of the above against mention-only use.

## Questions if this is revisited

- Should the feed cover people as well as agents? The unsettled list already
  serves people. A ranked "for you" view may serve them better.
- Is a model scorer acceptable at all, and if so is a local one required?
- Should an Actor's seen state follow it between machines, or stay local?
- Which events count as urgent in Pardner: a handoff, a new prerequisite, a
  `dead-end` on a vein the Actor works in, a competing outcome?
