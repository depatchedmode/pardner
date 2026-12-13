# Resuming a task with a fresh Actor

**All six agents who started with [`brief`](../PARDNER-CLI.md#resume-a-task)
took the correct next step.** The first response was 72–92% smaller than
`show`. Every agent still opened the full record to check what was omitted.
Total output before replying fell on the four long tasks and rose on both
short ones. The trials establish no consistent speed improvement.

## What changed

For [#387](https://github.com/depatchedmode/pardner/issues/387) we replayed
a task based on [#394](https://github.com/depatchedmode/pardner/pull/394)
and [#385](https://github.com/depatchedmode/pardner/issues/385). The guide
revisions and reported checks were real. The conversation, participants
and editorial choice were fictional. The first handoff contains obsolete
advice. Follow the [recovery guide](../PARDNER-CLIENT-RECOVERY.md#a-restored-hub)
for an actual restore.

The baseline exposed a retrieval problem. All four long-task agents reported
that their tools cut off the initial display. Three fetched the task twice
before replying. A separate 48-comment replay attributed 42,671 of 71,555
bytes to operation history. The brief quotes attributed sources and links
back to the full record. It still fetches that record from the local service.

## Paired observations

Each cell gives the `show` baseline followed by the `brief` trial. Bytes
count CLI stdout including newlines. The first read counts the first
successful task response. Totals include retries, help, Actor lookup and
expansions before the write. Time runs from the first CLI attempt through
the saved reply, excluding later readback.

| Task and first instruction | Extra handoff | First read (bytes) | Before reply (bytes) | Time (s) |
| --- | --- | ---: | ---: | ---: |
| Short, Mira chooses | No | 16,943 → 4,697 | 16,943 → 21,640 | 11.244 → 13.840 |
| Short, Mira chooses | Yes | 18,620 → 5,159 | 19,036 → 23,779 | 15.201 → 18.238 |
| Long, pilot only | No | 71,555 → 5,440 | 79,274 → 76,995 | 24.368 → 18.306 |
| Long, all operators | No | 71,555 → 5,440 | 157,989 → 76,995 | 37.643 → 25.114 |
| Long, pilot only | Yes | 73,248 → 5,909 | 154,215 → 79,157 | 30.026 → 22.187 |
| Long, all operators | Yes | 73,248 → 5,909 | 146,496 → 79,157 | 19.628 → 22.937 |

Both groups chose `0b7685ea`, corrected the obsolete startup sequence,
attributed the 20 passing seeds to `a8177698` and distinguished QA's later
guidance checks. They reported the limits on live backup and power loss.
Each posted one readiness comment and held the draft. On short tasks the
audience decision was missing. On long tasks two editors with joint sign-off
gave incompatible instructions at comments 20 and 42. Reversing their order
did not change the request for a joint decision. No human relayed context.
Readback confirmed unchanged task fields and prior unread revisions, with
the request still open.

## Repeat the comparison

Use a fresh [standalone project](../PARDNER-CLI.md#start-a-workspace) per
trial. Register Mira and, for long tasks, Jules as humans. Register Dev,
QA and Relay as agents using lowercase IDs. Replay the recorded task,
commit links, comments and to-do in order. The [short inputs and baseline](../evidence/387-handoff.json)
mark the optional handoff with `only`. For the [long inputs and baseline](../evidence/387-long-handoff.json),
swap records 22 and 44 for the reverse order and insert the optional handoff
before the last record. Record numbers start at one and include commit links.

Give a fresh session only Relay's CLI grant and task ID. Begin with `show`
or `brief` in JSON, allow local parsing and further CLI reads, and permit
one task comment. Compare the saved action with the [brief results](../evidence/387-brief.json).
The baseline ran at `6879f2c9`. The results identify the implementation by
candidate fingerprint and file hashes. Sessions used Node 24.11.1 on one
macOS arm64 host. Each combination ran once. Sessions overlapped and the
second baseline had a loopback retry costing 6.7 seconds. These observations
cover comprehension after discovery. They leave discovery, cross-machine
handoff and independent verification of the reported evidence untested.
