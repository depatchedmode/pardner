# Goals and veins

## Sub-features

Create a vein toward a goal; link a task to multiple veins; move a vein between
goals; surface concurrent moves; preserve unseen concurrent links; give a vein
a deliberate verdict and a goal a separate deliberate outcome.

## How to get to it (user POV)

Use `pardner vein create --title ... --goal ...`, `vein add`, `vein remove`,
`vein show`, `goal show`, and their `update`/`resolve` commands. `tasks --vein`,
`veins --goal`, and `goals --state` expose membership and outcomes. Read current
revisions before a mutation requiring them; register an Actor first (the first
registration bootstraps itself; later ones need an existing `--actor`). Open the
browser through `pardner client up --output-file` (the board authors as the
signed-in Actor). The **Goals** view groups veins by goal and shows **Ready for
a verdict** (with the reason, from `verdictReason` in `shared/requests.js`) and
**Conflicting edits** when applicable. Use the outcome selects to record a
verdict or outcome. A vein button filters the board and clears the state filter.
While **My to-dos** is pressed, **Shared judgments** lists every vein ready for a
verdict for every Actor (`verdictsDue`, oldest first, then by ID); each entry
opens the vein on Goals with focus on its button. A vein whose goal can't be read
has no row on Goals, so its entry says so instead of offering the button.

The desktop client list-filter test in `test/client-cli.test.js` exercises invalid
outcomes for all three lists, unknown vein and goal IDs (including titles), and
valid filters with empty or matching results through the project proxy.

## Driving it with the CLI and domain fixtures

Run `node --test test/pardner-cli-veins.test.js test/veins-goals.test.js`, and
`npm run test:ui` for the Goals view and vein filter in `test/pardner-ui.test.js`.
The same file drives Shared judgments in Chromium and WebKit for an Actor who
neither created the veins nor is assigned their tasks: the empty state, the order
and reasons, a vein with an open task left out, the keyboard path to the vein on
Goals and the reason there, and removal once the vein has an outcome.
`test/work-read.test.js` checks `verdictsDue` against a real board read and its order.
The browser test delays the live update for a raced vein outcome. The alert names
the stored Outcome, says the selection was not saved, and does not claim a draft
was preserved; once updates flow again it names who saved it. Dismissing it must
leave the select showing the stored outcome with either browser operation ID
path. `test/activity-index.test.js` checks that vein and goal contexts on the board
view carry the Activity of the operations that wrote their fields.
The CLI workflow creates two veins sharing a goal, links tasks, filters lists,
removes an observed membership, marks work dead-end, and separately achieves
the goal. Expected: the right memberships and states, a vein ready for verdict
only when appropriate, and the goal still open until explicitly changed. The same
file checks that a title already held by an open goal still creates a goal and
warns with every open goal of that title, that following the warning's
`vein update --goal` advice moves the new vein without adding another, that a
goal ID with surrounding whitespace joins that goal, and that a goal-ID-shaped
`--goal` naming no goal is refused without creating anything.

The domain fixture checks concurrent moves between goals: both destinations
retain the disputed vein until explicit resolution, including history at both
destinations. Concurrent link/removal preserves a link the remover did not
observe. These checks exercise domain commands; `vein resolve` has no CLI-level
test and `goal resolve` has no automated coverage at all. If resolution changes, drive
`vein resolve` or `goal resolve` through the real service with conflicting
fixture state and inspect the resulting CLI contexts.

## Gotchas

`npm run test:cli` currently omits `pardner-cli-veins.test.js`; run it explicitly
when relevant (the full Node suite includes it). The acceptance scenario's task
outcome conflict does not establish goal/vein conflict behavior. Run
`test/ui-record-conflicts.test.js` to exercise goal and vein resolution through
the browser.

For an authored verdict reason, use `--reason` with an outcome update or
resolution. `test/pardner-cli-workflow.test.js` checks all three record kinds,
Activity and history across reopening. `test/workspace-operations.test.js`
checks concurrent reasons, explicit resolution, retry and branch merging.
`test/operation-writes.test.js` checks a mismatch between the stated reason
and the outcome revision.

In the web board, use **Add reason** or **Edit reason** before changing the
outcome. `test/pardner-ui.test.js` checks all three kinds in Chromium and
WebKit, including removing a reason, restoring a draft and a live edit.
`test/ui-conflicts.test.js` and `test/ui-record-conflicts.test.js` check
that each reason stays with its choice on both replicas, including two reasons
for the same verdict. `test/event-copy.test.js` covers Activity wording.
`test/ui-drafts.test.js` checks copying and resubmitting a refused verdict reason.
