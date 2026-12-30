# Control pane and GitHub issue links

## Sub-features

Pair one T3 credential; register projects and map T3 threads to agent Actors with
explicit task and sender authorization; queue follow-ups as durable intent; show
fresh versus stale reads, approval blocks, held work and cancellation; capture
output; record artifacts and separate checker and human verdicts. Link tasks to
existing GitHub issues without contacting GitHub. See
[the control pane contract](../../../../docs/PARDNER-CONTROL-PANE.md).

## How to get to it (user POV)

Run `pardner up` (or `control open` for the pinned control runtime) on the
client's computer, then choose **Control**. Settings live under **Control settings**. Task issue
links are in a task's **GitHub issues** section, or `pardner issue link TASK
owner/repo#N` and `pardner issue unlink TASK owner/repo#N --revisions JSON`.

## Driving it with the service, CLI and Playwright

`node --test test/control-pane.test.js` runs the real service, `control.sqlite`
and MCP client over HTTP against `support/fake-t3-server.js`, polling manually
through `POST /pardner/control/poll`. It restarts the same data directory and
patches the ledger to simulate crashes. Expected: zero T3 sends for wrong or
revoked routes, one send per intent across lost replies and restarts, exact-run
interrupts without `stop`, nothing applied to or asked about a run on a newly paired T3
until that T3 shows the run's request,
a run's end and final output read kept from the T3 that ran it when another is paired
meanwhile, and unchanged identity, output and verdicts after restart.

`node --test test/client-control.test.js` runs the same routes through a client. With
`t3.hold()` T3 takes requests and answers none until `t3.answer()`: saves and reads
must still be answered in order, a stop must not wait for T3, and the ninth waiting
request must wait for a place without reaching T3.

`node --test test/pardner-control-ui.test.js` (after `npm run ui:build`) drives the
same flow in Chromium and WebKit. Selectors: **Control**, **T3 address**, **T3
pairing code**, **Pair T3**, **Project ID**, **Map thread**, the thread region
`T3 thread <title>`, **Follow-up for <agent>**, **Queue follow-up**, **Cancel this
run**, **Withdraw follow-up**, **Verdict evidence**, the **Verdict history** list,
**Release held work**, **Abandon this run** and **Link GitHub issue**. A follow-up withdrawn before
submission must show no verdict or artifact form.
The same suite submits rejected and unreachable T3 pairing requests, an invalid
repository, and a thread mapping below the initial viewport. It checks inline
errors across successful background reads, dismissal and corrected submissions.

`node --test test/issue-links.test.js test/pardner-cli-issues.test.js` covers issue
links through the API, two merged replicas and the CLI.

## Gotchas

The fake T3 models the qualified behavior; it does not establish live T3 or
provider behavior. Live qualification is `npm run test:t3-qualification`, and live
human approval belongs to #79. Settings and owner decisions need a loopback page,
so a non-loopback browser sees the pane but not its settings. Control records are
host-local and never synchronize; issue links do.

## Cursor Cloud

[Cloud contract](../../../../docs/PARDNER-CURSOR-CLOUD.md).
`node --test test/cursor-cloud.test.js` checks the separate SQLite adapter and
official HTTP/SSE boundary with deterministic fixtures: route rejection, same-ID
retry, controller fencing, restart, acceptance-write failure, lost replies,
queueing, exact cancellation races, SSE replay/stale state and immutable artifact
gates. These tests do not qualify account permissions or a live paid run.
`test/control-pane.test.js` also checks the Cloud HTTP routes, disabled dispatch
and restart. `test/pardner-control-ui.test.js` registers a Cloud context, saves
intent and withdraws it, and drives simulated active cancellation/freeze/verdict/queue release in both Chromium and WebKit; screenshots are saved to
`output/verification/cloud-ui/` for inspection. Live dispatch must remain disabled
until separately authorized.
