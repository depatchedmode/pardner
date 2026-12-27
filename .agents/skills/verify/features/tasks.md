# Tasks, comments, and safe retry

## Sub-features

Create and edit attributed tasks; read full context/comments; preserve stale
drafts; retry uncertain operations without duplicate tasks, comments, or history.
Reopen locally saved state after a service restart.

## How to get to it (user POV)

Run `pardner client up --data <scratch dir> --output-file <file>` and open the
one-time grant URL from that file (the signed-in person is the author; there is no
Actor picker), start or join a project, then use **New task** or open a task. The
CLI exposes `task create`, `show`, `update`, and `comment`; mutations need
`--actor` (or `PARDNER_ACTOR`), `update` also needs the `--revisions` read from
`show`, and retries reuse `--operation-id` and payload. The same ID with a
different payload fails with `OPERATION_ID_REUSED`; without the flag every
invocation gets a fresh ID, so an unflagged retry is not deduplicated.

Use **Pick up** beside a mention and **Follow up on this pickup** for notes
and stepping back. Run `mentions session`, `mentions pick-up`, `mentions note`,
`mentions step-back` and `mentions pickups` with the public reference and
retry the same operation. Check all independent starts, public notes, signing
machines, unchanged delivery and open to-dos. In `test/ui-conflicts.test.js`
observe one pickup online, partition two devices of one Actor, restart both
offline and compare their histories after reconnect for Scout and a human.
`test/client-cli.test.js` covers two agent sessions on one machine.
`test/workspace-operations.test.js` covers stale restore, deletion and reads.
`test/client-local-admission.test.js` covers revoked access.

Use `todo add`, `todos`, and `todo complete` to assign, find and finish a review
in the original discussion. Check one item and one mention after a retry. Have another
Actor complete it. Check the original requester and recipient, the actual
completer, the empty open list and the unchanged mention delivery state.
Activity identifies the operation and signer. `test/signed-changes.test.js`
distinguishes a valid completion from writing a different Actor than claimed.

`tasks --assignee` and `todos` read one Actor's work through `GET
/automerge/work` (`lib/work-read.js`) without building the board snapshot, 100
matches a page, with `--limit`, `--cursor` and `--all`. A cursor from an earlier
board version fails with `BOARD_CHANGED`. `test/work-read.test.js` (in
`test:runtime`) compares every page size with filtering the full board at the same
version, over conflicts, retries, ended tasks, deleted comments and concurrent
completions. `test/pardner-cli-work.test.js` (in `test:cli`) does the same through
the CLI and a real service, and covers a change between pages, an unusable
operation index (`page.index: "fallback"`), no snapshot built and no side effects.
`test/client-cli.test.js` and `test/client-local-admission.test.js` cover the
client proxy, local admission and an enrolled replica reopened with its hub down.
Through the client proxy, `--assignee`, `--to` and `handoff --to` also take an
Actor's name as the client shows it (`lib/client-proxy.js actorReference`); an
exact ID or handle wins, a shared name fails with `AMBIGUOUS_ACTOR` and its
candidates, and the author stays the credential's Actor. `test/client-cli.test.js`
covers each, with `--project` names and `AMBIGUOUS_PROJECT`.
`node scripts/bench-work.js` compares bytes, latency, peak memory and snapshot
builds with the full board read on boards of 100 and 10,000 operations.

## Driving it with CLI and Playwright

`npm run verify:smoke` launches a disposable real service, checks readiness with
`status`, registers Alice, creates a task, repeats its operation, reads the task
list, restarts the same data directory, and checks the recovered task and history.
Expected: `savedLocally: true`, `replayed: true` for the retry, one task, one
creation history event attributed to Alice, and unchanged workspace identity.
The printed `output/verification/smoke-*/report.json` records commands, receipts,
candidate, and cleanup results and remains after scratch deletion.

Run `node --test test/pardner-cli-workflow.test.js` for the fuller CLI workflow.
`test/workspace-operations.test.js` (in `npm run test:runtime`) holds the
in-process replay, stale-revision, and storage-failure cases.
`test/ui-conflicts.test.js` exercises **My to-dos** and completion in Chromium
and WebKit. My to-dos lists one entry per open request, by the to-do IDs that
`pardner todos` gives, including on an ended task; a replayed request is one
entry, and completing one leaves the other. By keyboard only, it opens an entry's
Evidence (the request text's revision, "No recommendation supplied", "No revision
named", and the task's competing titles, linked commit and issue link, labelled as
the task's) and presses Mark done: focus lands on the next entry, else the previous
one, else the My to-dos heading. Shared judgments, after the requests, is covered
in [Goals and veins](goals-veins.md). Open an ended task with a review assigned to you, check it off
below the description. Confirm the activity entry in Comments jumps to the
checklist item and shows who finished it and when. The checklist appends the
underlined Actor handle to the instruction, including after a Markdown list.
The browser exercise fails the completion request on a
narrow viewport, checks that Retry is visible in the checklist, and verifies that
retry sends the same saved request. The checklist announces the confirmed
completion only in the panel open when it arrived; `test/ui-drafts.test.js`
checks that reopening the panel does not repeat it. The assigner sees the same checked item after sync. The runtime
partition case checks independent to-do creation and completion alongside a task
outcome. In both browser engines, two disconnected writers complete the same
request and disagree on the outcome. Check both names in the discussion and
Activity, resolve the conflict and correct the outcome. Reopen both replicas
offline and verify the contributions, resolution and correction survive.

Run `node --test test/pardner-ui.test.js` after building UI for browser operations.
The browser opens through `withClientWorkspace` (`support/client-workspace.js`) and
uses **New task**, **Title**, **Create task**, **Comment**, **Add comment**, and **Retry saved request**. Its
lost-response case checks identical operation attempts and exactly one comment
through CLI readback. The edit retry exercise holds the saved request,
checks that keyboard focus moves from Retry to Task actions without visiting the
heading, and verifies the same operation is replayed. It also retries from the board after reloading, then saves text typed
after the original request from the rebased draft. When a create or task edit
lands and only its reply is lost, the live board names the request's stored
operation ID (or the task that ID created), and the saved request clears without
Retry. The lost-reply cases check that for the Outcome select, the edit form and
**Create task**. With live updates held, Retry replays the same request once. A second
**Create task** is refused while the request is saved. The same outcome or title from
another Actor keeps the saved request and its Retry. The refused-request cases
check that FORBIDDEN clears the saved request, and that OPERATION_INTEGRITY_CONFLICT
or REVOKED keeps it with **Discard saved request** instead of Retry, names the
change and the reason after a reload, sends nothing on discard, and keeps the
comment draft. A refused comment or handoff shows the text it carried, read-only,
in the alert and in the notice after a reload. Its stale-write case checks a preserved draft and an
unchanged newer task value. The focus case checks that the Task details heading
has focus as soon as the panel opens, before a user enters a comment or issue
reference. The full-width panel case holds the task read open, checks that the
covered board is inert, walks both Tab directions, and resizes without losing a
comment draft. It opens the **Task actions** disclosure to edit and
checks that Cancel returns focus to it. It also checks that wrapping reveals
the focused control and that Close or Escape keeps the comment for the same
task while the board is open.
Both panel types cover New task without moving it or letting it take focus.
Close restores the task card or New task button. At 320px People and New task
stay reachable, New task floats at the bottom and a long assignee fits within
the edit panel. The frame check scrolls the last card clear of the floating
button on desktop and phone. A short landscape
viewport switches to a full-width panel without losing the draft. The desktop focus case opens
a task, then uses reverse Tab to reach and activate a card beside the panel.
At 1024px it checks the 512px board, keeps the selected card visible on resize
and after a lane change, and confirms that a reply does not undo manual scrolling.
The task read recovery case drops the initial GET and its first retry, then
checks that Retry shows loading and eventually opens the same task in place.
The visual control case measures field border contrast, checks persistent
selection cues in forced colors, and checks the comment field on a touch tablet.
The Outcome case checks the current result in the header, then opens **Task
actions** and checks the select under **Set outcome** on desktop and at 375px.
A stale Outcome select names who saved the stored outcome, here another Actor,
once that write is confirmed, says the selection was not saved, and does not
claim a draft was preserved. Dismiss leaves the select on the stored outcome. A
saved Outcome request replayed after a reload and refused the same way gets the
same copy.
The long-discussion case checks that the title and Close stay above the content
and the comment field and submit button stay below it as users scroll on
desktop, at 320px, and in short landscape. At 320px the title and Close share
a row, and Tab reaches the composer before wrapping. The case posts once,
checks that the unread stripe
mirrors in RTL, and confirms that marking read preserves the comment text edge
and width.
**Mark all read** sends receipts only for revisions that are new to the reader:
unread and written by another Actor. The Mark-all-read case checks the
operation payload after mixed authors, earlier reads, a lost response retried
and a revision that arrives while the receipts save, which stays new. Activity
says how many comments each read covered, once per comment, and a retry adds no
entry. `ui-conflicts.test.js` marks both competing edits of one comment and
expects Activity to count that comment once.
Typing while a comment is saving keeps the newer draft when the receipt arrives.
`test/ui-drafts.test.js` types a New task, task edit, comment and handoff draft in
Chromium and WebKit, then leaves each by Escape in the text field, Escape on a select
or empty field, Close, another card, a task opened from Activity, a project switch and
back, and a reload. Each draft must be there on return, marked **Restored your unsaved
draft**, and Escape in a field with text must say why the panel stayed open. A restored
comment has **Discard draft**; a handoff sent by Retry after its panel closed does not
come back as a draft, and an unsent to-do that repeats one already sent comes back
after its panel reopens. With draft writes to sessionStorage refused, typing shows
the warning that the draft couldn't be kept on this device, and it goes once a write
succeeds. A comment or handoff refused for good shows its text beside **Discard saved
request** after a reload; after discarding and another reload the draft, as typed or
edited, is still editable and sends exactly one write.
The comment input tests release the task’s History response during the first input
event in both browsers. Typing one character at a time and filling the field at once
must leave the full text visible, enable **Add comment** and save exactly that text once.
When the previous comment’s document refresh finishes during that same input event,
the next draft must also survive reload and only the first comment should be on the board.
New task keeps whitespace-only text through close and reload without showing a
restored-draft notice for a form that is blank after trimming.
Inspect the resulting UI for presentation changes.
The draft tests also check that typing and unchanged polls leave the board
and discussion intact and that switching to Activity and back preserves cards.
A delayed comment receipt from a previous project visit must leave a newer
draft intact in the composer and after reload, including identical text typed
after **Discard draft**. With socket updates held, a comment and its Retry must
send the same request and show one saved comment when New task becomes enabled,
regardless of which response arrives first. In both browsers, a successful comment or Mark done
reply received while another project is open should free New task without
requiring Retry. A definite rejection should free New task even if the user
switches during the stale edit refresh. Permanent refusals must offer Discard
and keep the draft, whether they arrive while away or after returning.
If removing a confirmed request fails, both Retry and reload should finish
cleanup without posting again or clearing an independently retyped identical
comment. `test/browser-connection.test.js` checks project, Actor and operation
matching, removal notifications, final replies and failed storage writes.
Confirming a comment should write the remaining
drafts to session storage once and preserve the other task's draft on reload.
In the Goals conflict tests, both copies of a vein
share one verdict reason across edits, navigation and cancellation.
After a failed **Mark done**, retrying by keyboard from Activity should
return focus to the Activity tab when the request list is hidden.
In both browsers, expanded to-do evidence should make no context requests
during an unrelated change on Activity and refresh each open disclosure on
return to Tasks. After scrolling down a long column, following a vein link
from Goals should show the highest-priority task at the top, even when a lower-priority
task opened from Activity is still selected in the details panel. At 390 px wide,
the same link should reveal the Open column even after scrolling to Ended.
Leaving My to-dos by selecting another Actor or clearing filters should also
reveal the matching Open card. Switching tabs without following a link should
preserve horizontal scroll. Following a task link from Activity should reveal its
card below the sticky column heading once. Subsequent updates and ordinary tab
switches should preserve manual vertical scrolling. Reopening directly into Activity should request
its first page before mounting hidden cards. Tasks must show changes received
while the board was hidden.
In `test/pardner-ui.test.js`, an Activity response containing a change with
no timestamp must still show **Time unknown** alongside dated entries.
Hover text on a dated operation must include its full local date and time.
On an idle Activity page, **Today** should become **Yesterday** when the
browser clock crosses local midnight, without a board edit or tab change.
In both browsers, moving the clock forward or backward a day in the same time zone
should update the heading on the next presence poll without switching tabs.
Chromium also changes time zones with the page open and checks day headings
and hover text when opening Activity, when the window regains focus and
while the visible tab stays idle through unchanged presence polls.
The board view test in Chromium and WebKit uses Arrow Right, End and Home to
move between Tasks, Goals and Activity. It verifies selection, focus and which
content and filters are available.
It also checks the single empty-board message, the filtered empty state and
keyboard recovery through Clear filters, and compact defaults on task cards.
At 320px the keyboard path opens Filters from the Tasks toolbar, reaches the
criteria, hides the controls while keeping an active count, then clears the
filter and returns focus to Tasks. A long linked issue stays within the
full-width detail panel.
The comment conflict exercise checks that the author can resolve the conflict
and other Actors see a visible reason for the disabled controls.
The Markdown fixture checks a 1.25rem task title and 1rem throughout the rest
of the sheet, with muted counts and timestamps, authored heading weights and nested list spacing,
checklist alignment and reading order. Task instructions precede issue
management in the Task details panel. Wide tables and code blocks are Tab stops
and scroll with the arrow keys. A short code block adds no Tab stop.
The read-receipt case checks that Mark all read disappears when there are no
unread comments and returns keyboard focus to the Comments heading.

## Gotchas

Fixtures must explicitly register Actors. `test:cli` does not include the separate
vein workflow. A locally saved result does not establish remote hub persistence.
The smoke covers graceful restart of one local hub; use the offline/conflict map
for partition and process-kill guarantees. It does not prove power-loss durability.

## Operation integrity

Schema 5 distinguishes caller retry keys (`requestId` in receipts) from stored
`operationId`/revision identities. `test/operation-integrity.test.js` drives
public operations on disconnected persisted services, both reconnect orders,
restart, canonical equivalence, full provenance, explicit integrity responses,
and Chromium/WebKit inspection. Run it explicitly under the shared heavy-test
lock as well as the full discovered suite. Task context `integrityConflicts`
contains every unresolved request variant; browser details expose those records.
A field resolution does not repair a reused retry key. No automatic repair runs.

Comment deletion is author-only (no moderator exception). The runtime API case
in `workspace-runtime.test.js` and CLI case in `pardner-cli-workflow.test.js`
assert non-author `FORBIDDEN`, preserved content, successful author deletion,
and replay of the same delete operation. `ui-conflicts.test.js` exercises real
concurrent comment edits in Chromium and WebKit: a non-author sees
disabled **Keep this comment** controls with an author-only reason, while the
author can resolve. Browser Edit/Delete controls are absent.

In `test/pardner-cli-workflow.test.js`, check that an unsupported option is
named before connecting, and that help examples, aliases, wrapper credentials
and Git passthrough still parse. `test/client-cli.test.js` checks that an
unsupported port flag fails before the client connection check.

The help test calls the per-command validator directly with an unsupported
option for every command and action in HELP, including entries without flags
and every alternative listed with a vertical bar. A missing option list must
fail this test.
