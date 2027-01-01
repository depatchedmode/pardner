# Offline replicas and conflicts

## Sub-features

Save locally during hub outages, reopen an enrolled replica offline, merge
different fields, expose authored same-field alternatives, resolve them, and
distinguish locally saved heads from explicit hub persistence acknowledgement.

## How to get to it (user POV)

Join a project from a second client with an invitation (`pardner client join`,
approved on the hub after comparing the confirmation code); its project runtime
syncs with the hub over the machine handshake, with no shared secret
([CLI guide](../../../../docs/PARDNER-CLI.md#another-machine)). Later restarts reuse
the saved routes. Keep that client reachable while disconnecting its hub path.
Library-level fixtures (`support/machines.js`) build a hub and member replicas
with test-only machine keys. For the browser, each person's local
client joins the project (`withClientReplicas` in `support/client-workspace.js`
does this with a hub client and a human invite) and opens through `pardner client
open`, authoring as its signed-in Actor. After reconnect, inspect alternatives and
use **Resolve status** and **Keep this status** for a task status conflict.

## Driving it with service fixtures and public clients

Run `npm run test:qualification` and `npm run test:runtime`. In
`test/workspace-runtime.test.js`, the public-operation scenario joins a replica,
stops the replica and then the hub, reopens the replica offline, saves an
offline task, then restores the hub.
Expected: unchanged workspace identity, startup under six seconds, locally
saved offline work with sync pending, and convergence after reconnect. Other
cases inspect stale acknowledgements, authored conflicts, and SIGKILL recovery.
`test/hub-requests.test.js` puts the hub to sleep with `NetworkGate.silence()`:
connections stay open and carry nothing, unlike `partition()`, which closes them.
Expected: the replica reports the hub gone within about 15 seconds, keeps saving,
and syncs after it wakes. `test/ticket-reconnect.test.js` covers what must not be
cut: a route without pings, a long message and a stalled process.
It also opens a member's board beside a sleeping hub with no session open:
expected, the saved board at once, presence reported unavailable within seconds,
one question at a time to the hub, and a removal still recorded. The same case in
`test/client-onboarding-ui.test.js` drives the page.
An awake hub that answers late or refuses is covered in both files too: expected,
the late names on the open board, and the refusal shown as an error, never as an
outage and never again once it is over. A board that was open before the hub came
back and refused stays open, with its unsaved text.

A replica with unconfirmed work dials the sync socket as soon as the hub answers
a save check, instead of waiting out the backoff of up to four seconds.
`test/hub-requests.test.js` heals the gate just after a failed dial;
`test/ticket-reconnect.test.js` checks that answers never dial more than once
between two dials of the backoff. A replica with nothing to confirm asks nothing,
so it still waits for its next dial.

Sync messages over 1 KiB are compressed once both ends offer it. `test/sync-zstd.test.js`
checks the negotiation in every combination with an older peer, catch-up over a
slow link, and hostile frames: expected, a corrupt frame, one with anything added
after it, or one that would unpack to more than 64 times its size closes only that
member's socket, and data that compresses further than that is sent plain.
`test/native-message-security.test.js` checks that the hub cuts a member that asks
it to relay an ephemeral message, and that nobody receives it.

`npm run verify` also runs one complete acceptance scenario on client mode: a hub
client, Alice's laptop (device invitation) and Bob's laptop (human invitation)
behind per-laptop network gates, with every mutation through a client project
API proxy (operator, agent `--token-file` CLI, or browser session). Inspect `output/acceptance/<run>/seed-1/report.json`, the intent
manifest, per-replica readback, and browser traces. Those traces and the seed
report contain disposable credentials; retain them only through
`verify:sanitize` (SKILL.md, Artifact privacy). Required qualification adds
the deliberate 20-seed gate only when requested. The current acceptance contract
sets local operation acknowledgement to 2,500 ms and local UI visibility to
2,000 ms; the November 5, 2026 owner policy sets offline startup/restart to
6,000 ms. Inspect enforcement and report metadata when these policies change;
prior 5,000 ms failures stay historical failures. The helper startup timeout
remains 15,000 ms, and independent benchmark targets are separate. A new conflict/recovery behavior
needs direct coverage even if the existing gate passes. The browser's
**Resolve status** / **Keep this status** controls are exercised only by
`scripts/acceptance.js`, not by `test/pardner-ui.test.js`.

## Lifecycle ordering model

`npm run verify:model` checks a bounded, code-mapped model of request admission,
persistence acknowledgement and shutdown ordering, with implementation checks in
`test/lifecycle-conformance.test.js`. Use the
[verify-lifecycle-model skill](../../verify-lifecycle-model/SKILL.md) when the
mapped runtime files change or the check reports drift; see
[PARDNER-LIFECYCLE-MODEL.md](../../../../docs/PARDNER-LIFECYCLE-MODEL.md).

## Gotchas

Browsers own no offline Automerge replica. Cutting the hub path must
leave the local service available; the acceptance network gate cuts both HTTP
and native WebSocket paths. Equal snapshots alone cannot detect shared data
loss—check expected operation intents and receipts. Process kills do not prove
power-loss durability. Acknowledged heads live in memory only, so a reopened
replica reports `syncPending: true` until the hub acknowledges again. Follow the
local-first design skill for transport changes.

`test/native-replica-auth.test.js` checks that ordinary API tokens and UI tickets
cannot open the raw native writer, and that enrolled
tickets are scoped, single-use and expiring. Enrolled replicas remain trusted full
writers. `test/private-state.test.js` checks private workspace/database/trace modes,
existing sidecar repair and unsafe final-link rejection under permissive umasks.

## Plain string storage

`test/workspace-operations.test.js` exercises every registered operation and
checks all decoded changes for `makeText`, including losing alternatives and
retries, then reopens the document. It asserts ordinary JavaScript output and
retains explicit resolution and duplicate retry behavior. Schema 6 documents
are refused without changing their bytes.

## Large-board reopen

`test/storage-persistence.test.js` covers the loader: reopening through kills,
overlapping snapshots, a read-only reopen, an open that does not announce every
patch, the first-edit barrier, a failed unlink after a published replacement,
the refusal of an oversized first save, damaged chunks, and the deadline the
board and its signature document share.
It also covers the sync state saved for each peer: only the latest is written, an
edit waits for at most one, a failed write is not a storage error, and one that
names a change the document lacks is ignored. `test/native-peer-storage-security.test.js`
shows a member with such a sync state catching up with a real hub.
`test/storage-compaction.test.js` covers what a reopened document saves, idle
and backstop compaction, and interrupted packing with a pinned checkpoint.
`test/storage-open-compaction.test.js` covers compaction of a store opened
soft-due.
`test/storage-open-memory.test.js` opens a board with 200 loose changes under
random operation IDs in its own process and limits its memory. It also compares
the loader's two orders over generated histories and damaged files.

`test/split-values.test.js` covers a large batch of received changes: the memory
it takes, and on generated histories the same saved bytes, patches, sync state,
reply and refusals as Automerge gives without the split.
`SPLIT_VALUES_ROUNDS=150` runs a longer search, and `SPLIT_VALUES_FIRST=151` one
from a later seed.
The reopened board has the upstream loader's heads and view, through kills
during and just after open, with Activity equal once it is derived again;
overlapping snapshots with concurrent incremental tails load whole. An intact
read-only reopen writes neither document. A published replacement can finish
cleanup when it reopens, and a persistent unlink failure allows later saves.
The first edit adds a small chunk. Small documents compact to a full snapshot. Large
documents pack incremental chunks in bounded batches and keep the existing
snapshot. Both use Repo's chunk naming and can be read by the upstream loader.
Tests exercise failures before publication and during cleanup, reopening exact
heads, and a checkpoint pinned before compaction. A failed save does not
advance the heads reported as persisted. The operation-count regression
checks packing on a reopened document and refusal before the first write
on an oversized new document. A damaged
stored chunk refuses to open at the repo and at the runtime with
`DAMAGED_STORAGE`, every stored file keeps its bytes, and the restored chunk
opens the whole board. Intact files that need more memory than Automerge has are
refused with `OUT_OF_MEMORY` instead, also in a first download, and the message
asks for no restore. A document unlike a board, such as text kept letter by letter,
is checked to keep the usual loading order, which needs less memory for it. `test/client-onboarding.test.js` checks that the client says
so and opens the board once there is memory, and that a join ends the same way.
`test/client-onboarding-ui.test.js` checks that the join page then stops waiting
and shows the reason. The signed case holds the board
read open while signature validation fails. The open is checked not to announce
every patch of the stored document, which pins the private Automerge field the
loader relies on.
Not covered: which chunks a damaged store could still yield, and any repair
tool. `scripts/bench-open.js` times the open by phase on a signed
10,000-operation fixture; no timing assertion is added to shared-machine
regression tests.
