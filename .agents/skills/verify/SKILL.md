---
name: verify
description: Verify Pardner changes through applicable regression checks and observable CLI, browser, and service behavior. Use before reporting implementation complete or recommending a PR merge; run the qualification tier only when explicitly requested.
---

# Verify Pardner

Run from the repository root. Follow [AGENTS.md](../../../AGENTS.md), the
[acceptance contract](../../../docs/PARDNER-ACCEPTANCE.md), and the current
implementation in [README.md](../../../README.md#current-implementation).

`/verify` means routine verification. `/verify qualify` additionally requests the
deliberate qualification tier. A path trigger, a merge request, or a failed check
does **not** implicitly request that tier. The existing `test:qualification`
script is a focused regression suite and is part of routine verification; the
only deliberate gate is `npm run test:acceptance -- --repeat 20 --seed 1`.

## Select the role

When implementing a change, repair defects within the authorized scope. When
verifying someone else's PR, preserve its source: report defects and propose
separate patches instead of editing the subject unless repairs are authorized.
Run experimental mutations in disposable copies and restore them. Coverage
exercises may live outside the subject; record their source and exact commands.

## Plan and state the expected behavior

1. Read the task, diff, and affected contracts. Name each intended behavior and
   affected guarantee, its observable expected result, and the evidence that
   would establish it. Set expectations before driving the code.
2. Select the comparison base: normally `origin/main`; for a stacked PR use its
   actual base branch. Fetch when needed and record the ref and commit. List the
   changed paths, including staged, unstaged and untracked ones.
3. Create a unique report directory:

   ```sh
   mkdir -p output/verification
   run_dir=$(mktemp -d "$PWD/output/verification/run-XXXXXX")
   ```

   An empty diff proves nothing: when verification is explicitly requested on a
   clean baseline, run routine verification and the relevant feature exercise,
   recording that scope.
4. For every changed behavior, inspect relevant entries in the
   [feature map](features/README.md). Existing checks count only when their
   assertions cover the expected result. Add or adapt a focused exercise for
   uncovered behavior through its relevant public CLI, browser, or service path.
   Keep useful regression coverage; do not add tests just to mirror a trivial
   implementation detail. A UI presentation change also needs visual inspection.
5. Decide whether the change needs qualification, using the two lists below.

### Subject and tooling overlay

Sometimes the change under verification (the **subject**, such as a PR head) is
checked with tooling or guidance that is not yet merged (the **overlay**). Apply
the overlay to a clean subject checkout as a staged patch: save
`git diff --binary BASE...OVERLAY` outside the checkout, then use
`git apply --3way --index PATCH`. The subject HEAD must not change. Record both
commits, and any conflict with its resolution; never drop either side to make it
apply. All checks run against the **combined candidate**, and all evidence
describes it. Report subject results, overlay effects and combined results
separately, and attribute a failure to either side only through the diagnostics
below.

Reusing matching installs through symlinks at `node_modules` and
`ui-prototype/node_modules` is permitted. Confirm the linked install's lockfile
matches the checkout's and record that identity.

### Paths that require qualification

A change to any of these requires it, however small the diff:

- `automerge-sync-server.js`, and everything in `lib/` and `shared/` except
  `lib/cli.js`, `lib/cli-*.js`, `lib/agent-trace.js`, `lib/mention-reach.js` and
  `shared/mentions.js`.
- `support/`, `scripts/acceptance.js` and `scripts/verify.js`.
- Tests of storage, conflicts, tickets, signed changes, Activity or the
  acceptance harness.
- The Node pin; the version of an Automerge package, `ws` or Playwright; any
  dependency override.
- The commands behind `test`, `verify`, `ui:build` and the `test:` scripts in
  `package.json`, or the `build` command in `ui-prototype/package.json`. Adding a
  test file to a command does not count; removing one does.
- `docs/PARDNER-GOAL-AUDIT.md`.

Count both the old and the new path of a moved file.

### Semantic qualification questions

Record yes/no/unknown, the affected paths, and a short reason for each applicable
question. Inspect callers beyond the diff where a guarantee crosses modules.

- Does this change different-field merging, authored same-field alternatives,
  conflict resolution, or edit/delete behavior for tasks, veins, or goals?
- Does it change operation identity, duplicate retries, or replay effects?
- Does it change acknowledgement versus the persistence barrier, locally saved
  heads versus explicit hub acknowledgement, or enrolled offline reopen?
- Does it change durable receipt before delivery acknowledgement, leases,
  interrupted delivery, or the behavior of accepted work during a hub outage?
- Does it change transport, admission, enrollment, or recovery in a way that
  affects the acceptance guarantees?
- Does the task or PR claim milestone completion, update the goal audit, or close
  acceptance criteria requiring qualification? Do changed instructions, tests,
  or tooling weaken how a guarantee is measured?

Any yes adds a qualification obligation. Unknown remains incomplete until
investigated; it cannot become a no by omission. Qualification remains
deliberate even when required.

## Prepare, launch, and doctor

Check Node against `.node-version` (currently 24.11.1), both dependency installs,
and the pinned Playwright browsers. A shell's default `node` is often a different
version. Select the pinned one with your version manager (for example
`nvm use "$(cat .node-version)"`, `fnm use`, or `volta run --node "$(cat .node-version)"`),
or put its `bin` directory first on `PATH`. Agent shells often do not keep
environment changes between commands, so select it in every command that runs
Node, and record `node -v` with each log. In zsh run `hash -r` after
changing versions so cached command paths do not retain the previous Node. From an unprepared checkout:

```sh
npm ci
npm ci --prefix ui-prototype
npx playwright install chromium webkit
npm run ui:build
```

Use existing matching installs when available. A missing prerequisite is a setup
problem to resolve or report; changing pins or skipping assertions does not
resolve it. Browser launch must work, not merely an executable-path existence
check.

The reusable launch/doctor/drive/cleanup example is:

```sh
npm run verify:smoke -- --report-dir "$run_dir"
```

It starts the coordination service a client runs for a project, with a new
temporary data directory and OS-assigned HTTP/WebSocket ports, uses the public CLI
through agent credentials, and strips inherited `PARDNER_*` settings through the existing fixture. Readiness requires an owned
live child, matching workspace identity, and a successful authenticated `status`
read with locally saved state. It verifies create/replay
and restart, then writes `smoke-*/report.json` inside the run directory and
prints its path; link it from `report.md`. This is a small feature
exercise, **not a substitute** for the checks selected by the change.

For another feature, reuse [cli-resources.js](../../../support/cli-resources.js)
in an owned exercise: `startCliService(directory)` launches and waits for service
readiness; `cli(directory, ['status'])` is the read-only doctor. Compare the
returned `workspaceId` to the launch result and inspect `savedLocally` and
`storageError`. Repeat the doctor whenever a drive looks wrong. That fixture
serves no board. For a browser, start a disposable local client with `pardner client up
--data <scratch dir> --output-file <file>` (it starts the client if needed) and
open the one-time grant URL from that file within a minute, or use
`withClientWorkspace`/`withClientReplicas` from
[client-workspace.js](../../../support/client-workspace.js) in an owned exercise;
use the selectors in the feature map. The grant URL, the session cookie and the
client's `client-connection.json` operator token are credentials: read only the
disposable instance's files and keep them out of artifacts.
Searching artifacts for a word such as `token` does not show they are free of
credentials. Prefer never writing secrets: mask them in screenshots, record
receipts rather than request headers, and inspect any artifact that captured
request or connection data. Report what was checked and how.

### Artifact privacy

The acceptance runner (`npm run verify` and `test:acceptance`) starts browser
tracing before it opens each board. Its `browser-N.zip` traces therefore contain
the one-time browser grant in the `/open` URL fragment, the client session
cookie it is exchanged for, and WebSocket tickets; the seed report carries
delivery claim tokens. Agent credentials and operator tokens stay in the seed's
temporary directory, which is deleted afterwards. Treat everything under
`output/acceptance/` as private. Never copy raw traces into a shared run
directory, attach them to a PR, or describe them as safe.

To share what a trace shows, write down the observation or take a new screenshot
without credentials. Failure watchdog records can capture command lines, so keep
them private too.

## Run, repair, and collect evidence

For implementation changes, run `npm run verify` on the finished change, plus any
behavior-specific check it does not include. It builds the UI, runs all
discovered Node tests, and runs one acceptance seed.

`test:qualification`, `test:runtime`, `test:cli` and `test:ui` are all part of
`npm run verify`. Do not also run them on the same code: they hold about nine
tenths of the suite's work, so running both nearly doubles it. For earlier feedback while you work, run
the test files nearest the change. They do not replace the final check.

Run each long command under the watchdog so a hang becomes a recorded outcome
rather than a stalled session:

```sh
npm --silent run verify:watchdog -- --timeout 900 --log "$run_dir/verify.log" \
  --record "$run_dir/verify.watchdog.json" -- npm run verify
```

It writes output to the log, records exit status and duration, and exits `124`
on timeout after recording the hung process tree. That tree includes
descendants in other process groups, such as browsers. It then terminates them
(`SIGTERM`, then `SIGKILL` after `--grace` seconds). Set a timeout well above
the normal duration, never as a substitute for a test's own timeout. A timeout
is a failure to investigate, not a slow pass.

The record's `outcome` states what the watchdog itself established. Before
spawning anything it reads the process table and the scratch root; when that
preflight fails (for example a sandbox denying `ps`), it records
`preflight-failed`, starts no command, and exits `3`, because a command it
cannot enumerate cannot be reclaimed. If enumeration fails after the spawn,
it records `supervision-failed` with the raw error, signals only the child's
own process group (which cannot be reused while the child is alive), lists
observed descendants whose exit cannot be established under `unverifiedProcesses`,
including those in the same group, without
signalling them, and exits `3`. Resolve the permission and rerun; do not treat
either record as a command result. A command that never starts records
`spawn-failed` (exit `127`). The process-group reclaim is a conservative
fallback: `SIGTERM` to the group, then `SIGKILL` if the child is still alive
after `--grace` seconds.

The watchdog supports macOS/Linux. It snapshots `$TMPDIR/pardner-*` before
and after each run without deleting directories. New names are cleanup leads,
not proof of ownership when other agents are active. Retain only attributable
scratch paths, and remove only disposable data created by your run. It tracks
observed descendants, including detached ones; children that detach and exit
the parent chain between samples can escape detection. Inspect leftovers too.

For guidance-only work, check paths, links, and `git diff --check`; also inspect
new untracked text because Git's diff check does not include it. Qualification
claims in documentation still require their own evidence.

Capture the final candidate after preparation and before running checks:

```sh
node --input-type=module -e 'import { candidateFingerprint } from "./support/acceptance/candidate.js"; console.log(JSON.stringify(await candidateFingerprint(), null, 2))' > "$run_dir/candidate.before.json"
```

Repeat into `candidate.after.json` after all checks. Compare `sha256`; preserve
Node/platform metadata, Git HEAD, and the diff identity too. Capture
the complete source diff, including untracked files, without touching the real
index:

```sh
tmp_index=$(mktemp -u) && GIT_INDEX_FILE="$tmp_index" git read-tree HEAD \
  && GIT_INDEX_FILE="$tmp_index" git add -A && GIT_INDEX_FILE="$tmp_index" git diff --cached --binary HEAD > "$run_dir/candidate.diff"
rm -f "$tmp_index"
```

Node test discovery does not honor `.gitignore`: saved `*.test.js`, `*-test.js`,
and other matching files under `output/` can enter the suite. Even
`support/workspace-test.js` matches discovery. Save probes and copied tests
outside the repository or with a `.txt` suffix; use explicit paths when
executing them. Do not save runnable test copies inside evidence directories.

A plain `git diff HEAD` omits untracked files, which may include an applied
overlay or new tests. The
fingerprint includes source, tests, locks, and actual built UI, but not guidance.
For guidance-only work record HEAD and the guidance diff instead of requiring a
UI build. Never treat a matching fingerprint as evidence that a command ran.

- Preserve exact commands, exit codes, observed pass/fail/skip counts, and logs
  under the run directory. Preserve a failing attempt before a repaired rerun.
  If using a pipe to `tee`, enable `pipefail` so the log command cannot hide a
  failed check.
- Repair defects introduced by the change, including affected callers, and
  rerun the checks whose evidence the repair invalidated. The final implementation
  must pass `npm run verify`. Review qualification again if the repair changes scope.
- Where a new assertion's ability to fail is in doubt, a targeted mutation check
  is useful but not universally required. Temporarily reintroduce the specific
  defect, confirm the assertion fails for that reason, restore it, and confirm
  the restored candidate matches the fingerprint. Record it as evidence about
  the assertion, not about the product.
- Keep expected results grounded in the task and contracts. Explain any justified
  assertion correction; do not weaken an expectation to match a faulty result.
- When a check fails and its cause is not plainly the change, follow the
  [failure diagnostics](references/diagnostics.md): bounded diagnostic reruns,
  a baseline comparison under matched conditions, and controlled experiments
  before deciding whether the change caused it. An unchanged failing test file,
  or correlation with the change, establishes neither relatedness nor
  unrelatedness.
- Reproduce unrelated defects and report them separately. Stop for an unresolved
  product decision, inaccessible prerequisite, or unrelated blocker after
  independent work is done.
- Record every skip and its relevance. A skipped applicable browser check
  leaves that behavior incomplete even if the command exits zero. A successful
  rerun without an explanation does not erase an intermittent failure: report
  the failing attempt alongside it.
- If the candidate changed during checks, do not combine results into a pass for
  the final code. Establish the final candidate and rerun affected evidence. A
  qualification run must match the final candidate exactly.

For visual inspection, drive the affected UI with representative content, wait
for loading to settle, and capture and inspect screenshots at the relevant
viewport in each required engine. Check layout, readable text, focus/error
states, and nearby behavior against the stated expectation. Pair images with
DOM/network/state readback; an uninspected screenshot is not visual evidence.

Capture actions and resulting state: CLI arguments/results, browser actions and
readback, or service receipts and restart recovery. Screenshots alone cannot
establish persistence. Mock only boundaries already isolated in production and
state what the mock excludes. The automated gate uses deterministic workers;
it does not establish real-agent or arbitrary external-effect behavior.

## Cleanup

Use disposable data directories and owned subprocesses. Put `await service.stop()`
and scratch removal in `finally`; use the handles returned by the launch helper,
never a process-name kill. Attempt cleanup after failed runs too. If stopping
fails, retain scratch state and report the owned process/directory for recovery.

A node:test timeout cancels the test but does not necessarily settle its async
body. If that body is awaiting an unresolved promise, its `finally` cleanup
may never run. This timeout-with-unfinished-cleanup pattern can leak service
processes and scratch directories. Test adverse paths under the watchdog from
the first attempt, including mutation checks.

A hung test can leave descendants after its runner is gone. Before terminating
anything, confirm ownership: the process descends from a command you started,
or its working directory or listening ports belong to your scratch checkout.
Record the process tree and open sockets first (`ps`, `lsof -p PID -a -i`),
because they are diagnostic evidence. The watchdog records this for processes it observes during cleanup. Do not kill processes you cannot attribute to the run. A descendant that
was reparented after its parent died can escape the watchdog's tree, so check
for leftover processes from the scratch checkout before finishing.
Do not touch an existing `.pardner` or a previous install. Keep evidence outside
scratch directories. After cleanup, read the saved report and confirm artifacts
still exist; `verify:smoke` performs this check itself.

## Report and enforce

Write `report.md` in the run directory. If the harness cannot write files,
return the same report in the response, state that limitation, and identify
which evidence could actually be retained. Never claim inaccessible artifacts
were saved. Include:

- Scope, base/HEAD and candidate identity, subject and overlay identities when
  used, environment, and artifact locations, including linked smoke and
  exercise reports.
- Two outcomes, stated separately. The **routine outcome** covers the checks
  this skill ran on the final candidate. The **overall outcome** also counts
  required qualification and any other obligation: when qualification is
  required but was not run, the routine outcome can be `passed` while the
  overall outcome is `incomplete`. Each uses:
  - `passed`: every applicable check passed on the final candidate.
  - `failed`: a check failed and the cause is the change, or not yet known.
  - `incomplete`: required evidence is missing.
  - `blocked`: required evidence cannot be obtained until something outside the
    change is resolved, such as a reproducible defect in unchanged code exposed
    by the run, an inaccessible prerequisite, or a product decision. Name the
    blocker, its evidence, and the separate repair or decision it needs. A
    blocked run is not a pass and does not release a merge recommendation.
  When overlays were declared, say what the results establish for the
  combined candidate and that they establish nothing for the subject alone or
  for each overlay alone unless those arms were actually run.
- Each changed behavior: expected result, exercised check, observed result, and
  `passed`, `failed`, or `incomplete` status.
- Commands/counts/skips, repairs, unrelated defects, and evidence gaps. Keep
  every failing attempt, diagnostic rerun, and baseline result, with the causal
  conclusion each supports and what remains uncertain.
- Qualification: `not required` only after semantic review, `required, not run`,
  `failed/incomplete`, or `passed for <candidate hash>`, with reasons/evidence.
- Whether a merge recommendation is blocked and exactly what remains.

When qualification is required but not explicitly requested, report
**Qualification required, not run** and link the
[qualification procedure](references/qualification.md). Continue routine work.
When explicitly requested, follow that procedure after routine verification.

Maintain a `Qualification` section in the current PR description and the
`needs-qualification` label. Preserve other PR content. When a repair or
coverage overlay was declared, the section must separate what the subject PR
still owes (its own qualification on its own final candidate) from the
obligations that belong to the overlay's own PR; a combined-candidate result is
not a standalone assessment of the subject. If no PR exists yet,
include the section in the local report and carry it into the PR when created;
verification alone does not authorize publishing a PR. If GitHub is unavailable,
or the user or task instructions forbid GitHub updates (comments, descriptions,
labels, pushes), make no GitHub change. Instead write the exact proposed
description section and label change to `$run_dir/pending-github-update.md`
and report it as pending. Apply the label when required
evidence is missing, failed, or stale; remove it only after the final candidate
satisfies all applicable qualification obligations. Record the source of any
previous evidence before reusing it.

Withhold a merge recommendation while relevant checks are failed, incomplete, or
blocked, while a failure remains unexplained, or while required qualification is
pending. PR creation/review can proceed. Enforcement
is by the agent; this skill does not configure GitHub branch protection or CI.
Report real-agent rehearsal, physical devices, and power-loss limitations
separately, without treating automated results as those observations.

## Maintain the map

When a feature, entry point, or assertion changes, update its map entry alongside
the code. For a wider audit, use `maintain-verification-skill` when available;
otherwise reconcile the map directly against current commands, routes, tests,
and contracts. Keep known gaps visible until exercised.
