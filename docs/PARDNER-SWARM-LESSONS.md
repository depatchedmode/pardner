# What Pardner can learn from Paradigm's agent swarms

December 19, 2026 · Design research against Pardner `a38031ec`

Suppose we want a report to open in under two seconds. An agent spends the
afternoon tuning a cache. The report opens in a second, but after a refund
it sometimes shows the old total. The agent leaves a failing test and six
ideas for fixing cache invalidation.

What should the next agent see first? If we ask it to fix the cache, all six
ideas might help. If we ask it to speed up the report, we've already steered
it toward caching.

**Keep the refund test. Give the next Actor room to question the cache.**

## Scope and sources

[Dan Robinson's thread](https://x.com/danrobinson/status/2134060291562561814)
introduces [Swarm Scaling Laws](https://www.paradigm.xyz/writing/swarm-scaling-laws),
his study with Josu San Martin. They report spending over $75,000 on experiments
with up to 128 agents, mostly optimizing a program for the Anthropic Take-Home
Challenge. They published [NanoClimb](https://github.com/paradigmxyz/nanoclimb)
and [experimental runs](https://github.com/paradigmxyz/nanoclimb/releases/tag/experimental-runs-v1).
We haven't reproduced their results or run the trial below.

The report example extends the [Pyramid lessons](PARDNER-PYRAMID-LESSONS.md).
It's hypothetical. The [product vision](../PRODUCT.md#product-vision) describes
our direction. The [README](../README.md#using-pardner) describes what
people and agents can do today.

## Lessons worth keeping

### 1. Decide what to pass on by asking what comes next

Paradigm found no major architectural breakthrough after the first $20 of spending
in any of the 1,027 continuous sessions it examined. Agents kept finding small
improvements. They also built tools that made it easy to spend the next hour
looking for more improvements of the same kind. Even a fresh agent given
those tools tended to keep tuning.

In a *relay*, a fresh agent starts with the best verified solution in a clean
workspace. The researchers found that a single relay could recover much of
the advantage they'd attributed to running agents in parallel. An earlier
study, [Scaling Discovery Requires Forgetting](https://arxiv.org/abs/2610.20563),
also found gains from restarting with the strongest candidate across several
optimization tasks.

For Pardner, try giving the same project record different starting points.

- **Continue the implementation.** Give the next Actor the cache patch, the
  failing test, the measurements and the ideas already tried.
- **Try another approach.** Start from the original revision with the latency
  target, the refund test and the data needed to run both checks. Leave the
  cache discussion available to consult.
- **Review the result.** Give the reviewer the proposed revision and acceptance
  criteria. Ask for an independent measurement before showing the author's
  explanation of the speedup.

In every case, carry forward binding decisions, unresolved requests, conflicts
and any action whose outcome is uncertain. If someone may already have sent
the report to a customer, the next Actor needs to know before sending it again.
Keep private session material in the harness, as the
[Nanocode lessons](PARDNER-NANOCODE-LESSONS.md) suggest.

### 2. Give a promising alternative time to work

Paradigm saw a swarm abandon a design with more room to improve because a
polished alternative scored better early on. Passing the current winner to
every new agent can make an entire group inherit the same blind spot.

Pardner already lets [several veins pursue one goal](PARDNER-CLI.md#pursue-goals-through-veins).
Give caching and rewriting the query separate veins. Link the task that
measures latency and checks refunds to both. Now a second Actor can improve
the query without replacing the cache patch or copying the test plan.

Imagine the query takes 2.3 seconds and always shows the refund. Neither
approach meets the goal yet. The fastest result alone would send everyone
back to the cache. A more useful question for the person setting the budget
is whether to spend another hour on the query. Even if we stop work on the
cache, its regression test still earns its keep.

### 3. Say when a second attempt is deliberate

Two sessions can already [pick up the same mention](PARDNER-CLI.md#pick-up-a-mention).
One can leave a note saying “I'll try the query on the large fixture.” The
other can check refunds, repeat the measurement independently or step back.
The pickup records intent. It leaves the assignment and the request alone.

Paradigm's best relay swarms shared verified solutions without direct chat.
The experiment was too small to establish that restricting conversation
helped. In our example, both Actors need to hear immediately if the fixture
omits partial refunds. They can still form their own opinions about the query.

## A handoff worth trying first

Use the same stalled task, starting revision, fixtures, model and budget for
each trial. Keep the goal, constraints and outstanding requests identical.
Save the files at the point where work stalled. Run each trial in its own
disposable checkout and simulate any external actions.

1. Let the original session continue with its working files.
2. Start a fresh session with the saved files and the shared discussion.
3. Start a fresh session with the same candidate patch and tests in a clean
   checkout. Leave the scratch tools and discussion out of the initial brief.

Repeat on several tasks. Record when an Actor consults the history and why.
Have a reviewer run the same checks on each submission without knowing which
handoff produced it. Compare time and cost to a passing result, regressions,
repeated dead ends and how often a person had to restate a decision. Count
attempts that exhausted the budget, too.

If the third handoff helps, vary the discussion and the scratch tools
separately to learn which mattered. If it hides an obligation or leads to a
repeated external action, fix the handoff before expanding the trial.

Only then compare the strongest single-worker approach with parallel attempts
at the same total budget. [Paradigm 3](https://www.paradigm3.org/research/swarms/)
found that allowing a single agent to restart could reverse a team advantage.
In Paradigm's own comparison, four parallel relays edged ahead of a serial
relay at higher spend, but the difference was statistically inconclusive.

Pardner can help an Actor choose what to read first and leave evidence for
the next decision. The [execution harness](../PRODUCT.md#current-product)
still owns sessions, workspaces and retries. We can test the value of a
better handoff before asking anyone to run more agents.
