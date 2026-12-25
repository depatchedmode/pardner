## Learned User Preferences

- When clarifying product requirements or scenarios, ask one question at a time rather than batching many questions together.
- When implementing work from an attached plan, do not edit the plan file; use the existing todo list, mark items in progress, and avoid recreating todos.
- Prefer small commits that are atomic, logically scoped, and semantically grouped when the user asks for a commit pass.
- Breaking migrations and intentional backwards-incompatible changes are acceptable when nothing external depends on the repo and prior installs are considered stale.

## Learned Workspace Facts

- Hook runtime state under `.cursor/hooks/state/` is gitignored so Cursor metadata stays out of git while hook scripts under `.cursor/hooks/` can still be shared if desired.
- Continual-learning incremental transcript indexing for this repo uses `.cursor/hooks/state/continual-learning-index.json`.
- Multi-replica Automerge/sync planning and validation should be reconciled against branch `cursor/native-automerge-ws-sync-cda6`, not only `main`, to avoid plan drift.
- Product vocabulary uses "Actor" as the umbrella term for human users and agents in the UI and related APIs.

<!-- Adapted from depatchedmode/oughta at 4701bcffc43b779a41b239c61353191f96157c20. -->

## Local-first

Use the [project verification skill](.agents/skills/verify/SKILL.md) before reporting implementation complete or recommending a merge. Routine verification owns behavior coverage and repairs for the current change; required qualification is invoked deliberately, tracked on the PR, and blocks a merge recommendation until satisfied.

Use the [local-first design skill](.agents/skills/local-first-design/SKILL.md) and [references](.agents/references/local-first.md) for storage, sync, recovery and service-dependency work. [README.md](README.md#current-implementation) describes current behavior; preserve the [acceptance contract](docs/PARDNER-ACCEPTANCE.md) and distinguish product direction from implemented guarantees. Pardner currently uses Node/Automerge; Rust conventions do not apply unless Rust implementation is separately introduced.

- The local service owns the persisted replica; the browser owns no separate Automerge database. Browsers depend on the host's client service and are not offline replicas; no phone or companion browser is currently offered. Acknowledge local operations only after the disk persistence barrier. Preserve offline reopen of enrolled replicas and distinguish locally saved heads from explicit hub persistence acknowledgement. Do not claim power-loss durability from process-crash tests.
- Preserve different-field merges and explicit resolution of authored same-field alternatives for tasks, veins and goals. Define edit/delete conflicts, interrupted sync and duplicate-operation retries before changing semantics; never silently discard competing edits.
- The hub is required for enrollment and new delivery leases; accepted work may continue and save locally during outages. Document outage and replacement behavior for each required service. Preserve durable receipt before delivery acknowledgement, and distinguish delivery leases from execution locks and external-side-effect idempotency.
- When changing transport, assess direct peer operation on the supported devices/networks alongside the current hub/WebSocket path, and offer it where feasible and practical. Record concrete discovery, reachability, platform and operational constraints if excluded. This does not authorize replacing the hub. Do not weaken admission: every sync connection must authenticate as a member machine.
- Make export, backup and fresh-install recovery usable, including metadata, credentials and attachment requirements. Keep synchronization distinct from backup. Preserve incompatible prior installs; do not migrate or delete user data as part of guidance adoption.
- When changing `automerge-sync-server.js`, `lib/workspace.js`, `lib/workspace-runtime.js` or `lib/durable-repo.js`, use the [lifecycle model skill](.agents/skills/verify-lifecycle-model/SKILL.md): run `npm run verify:model`, re-review the mapping on drift, and keep the implementation checks passing. The model establishes its properties within its declared bounds only.
- For implementation changes run the test files nearest the change while you work, then `npm run verify` once on the finished change. It runs every test in `test:runtime`, `test:qualification`, `test:cli` and `test:ui`, so do not also run those scripts on the same code. Storage/sync/delivery milestone qualification also requires `npm run test:acceptance -- --repeat 20 --seed 1` under Node 24.11.1 with dependencies, Chromium and the UI build prepared as in the acceptance contract. UI checks also require pinned Chromium and WebKit as documented in the verification skill. Report actual results and gaps; do not claim the separate real-agent rehearsal ran from automated evidence. Guidance-only edits require path/link and diff checks.
