# Pardner local service and CLI

The default service and executable now use the schema 8 workspace. Human and
agent Actors author through the same local HTTP operations. See the
[implementation evidence](PARDNER-EVIDENCE.md) for tested candidates and limitations.

The CLI rejects unsupported options by name with `INVALID_ARGUMENT` before
sending a change. For example, `--message` belongs to commands such as
`todo add` and `handoff`. To add a comment, use `pardner comment TASK TEXT`.
Use `--` to pass Git options through `pardner commit`.

## Open the local UI

People open Pardner with `pardner` (or `pardner up`). It uses the
[local client](PARDNER-CLIENT.md) in the per-user directory `~/.pardner/client`
(override with `--data`). With a macOS login item, `up` uses that item.
Otherwise, if no client service answers there, it starts
`pardner client serve` in the background, logging to `client.log` (mode 0600) in
that directory, waits up to 15 seconds for it, and then signs the browser in
through a one-time link. `--output-file FILE` writes the private launch URL
instead of launching a browser. Without a login item, `up` passes serve flags
such as `--http-port` and `--harness` to a service it starts. If the recorded port answers but is not
this client — it rejects the operator token, or it answers without both Pardner
version headers — `pardner up` reports `PORT_IN_USE` and stops nothing.
Without a login item, `--http-port PORT` starts this client on that port instead. If a started
service exits, it reports the service's error, such as `STORAGE_IN_USE`.

On macOS, use the same `--data DIR` throughout (omit it for the default client).

```sh
pardner client autostart on
pardner client autostart status
pardner client stop
pardner up
pardner client autostart off
```

- `on` installs a per-user login item, handing over the client if running.
  Repeat it from another checkout or Node to switch. `up` warns about a
  different checkout or Node and leaves the item pointing where it was.
  If an ordinary client already serves this directory, `up` opens its board
  and warns that the login item does not supervise it.
- `status` reports whether the item is installed on disk, loaded in this
  login session and running with a PID. It names the checkout, Node and log.
  `clientRunning` reports whether the client answers, even outside launchd.
- `stop` unloads the item until `up` or your next login. `up` uses the saved
  settings. With startup flags and the item unloaded, `up` starts once to
  save the settings, then hands over to the item. Stop before changing the
  port or public URL. Device and agent options apply at first creation.
  `up` warns about flags that differ from the running client's settings.
- `off` removes the item. A running client continues as an ordinary
  background service. A stopped client stays stopped.

Pardner waits up to 60 seconds for a login item with a stable PID to answer.
If it still reports `CLIENT_STARTING`, the process is left running. Try
`pardner up` again. If the job exits or restarts before answering, check its log.

The login item logs to `~/Library/Logs/app.pardner.client.log` for the default
directory. Other directories get their own log. See [the hub guide](PARDNER-HUB-SERVICE.md#macos-launchd)
for limitations and Linux service instructions.

`pardner client status` reports the running client. Without a login item,
`pardner client stop` asks it to shut down with the local operator token (browser sessions cannot) and waits
until it releases its data directory. Each project runs in a separate local
runtime. The standalone `pardner serve` instructions below are for agents and
integrations.

`pardner client invite --project ID --purpose human|agent|device --output-file FILE
--operation-id ID` writes a private invitation to `FILE`. Human and My device
invitations are joined from another computer, so they need a route to this one:
the client started with `--public-url <https origin>`, or the project shared with
`pardner client share --project ID --on` (a Pardner-managed tailcat route, a
[prototype](PARDNER-CLIENT.md#sharing-a-project-with-other-computers); `--off`
stops it; with neither flag it reports the state). Without a route they fail with
`PUBLIC_URL_REQUIRED`, naming the loopback address and both fixes, and nothing is
written. A route that cannot start reports `TUNNEL_UNAVAILABLE` with the reason. Agent invitations
work without it for an agent on the same computer. `pardner client join
--invitation-file FILE --operation-id ID` fails with `INVITATION_UNREACHABLE`, naming
the address, when an invitation points to another computer's loopback address; a
temporary hub outage reports `HUB_UNAVAILABLE` and can be retried with the same
operation ID. `UNSIGNED_ENROLLMENT_REPLY` means the hub returned an unsigned
reply and may be running an older version of Pardner. Check the version on both
computers before retrying. See [Invite and join](PARDNER-CLIENT.md#invite-and-join).

The client also supports `show --project ID` and `export --project ID
--output-file FILE`.

`--project` takes a project ID or a project's name, ignoring case; `pardner client
list` shows both. A name several projects share fails with `AMBIGUOUS_PROJECT`, whose
`details.candidates` lists each project's `id`, `name` and `role`; a name no project has
fails with `NOT_FOUND`. In `client list`, `client show` and `client join`, each
project's `actorId` is the person's own Actor and `agents` lists the agent Actors that
person has enrolled on this computer (`id`, `handle`, `displayName`, `harnessId`). Use the [recovery guide](PARDNER-CLIENT-RECOVERY.md) for full
cold backups, fresh-install restoration and authority replacement. A content
export does not replace the private registry and replica backup.

Joining and membership use signed records ([client guide](PARDNER-CLIENT.md#invite-and-join)):

| Command | What it does |
| --- | --- |
| `client invite --project ID --purpose human\|agent\|device --output-file FILE --operation-id ID [--role admin\|member] [--person PERSON_ID]` | Signs an offer with this machine's key and writes the private invitation to FILE. Human invitations are for the owner and admins; `--role admin` is the owner's alone. `--person` pairs a machine for someone else (owner or admin) |
| `client join --invitation-file FILE --operation-id ID [--wait SECONDS]` | Sends a join request and reports `{ join: { state, requestId, code } }` until it is approved, then `{ project }`. While the approved project downloads it fails with retryable `FIRST_DOWNLOAD_PENDING` and its progress. Run it again with the same operation ID to continue; `--wait` polls through both and prints the code and progress to stderr |
| `client requests --project ID` | Lists the join requests this machine may approve, adding this approver's nonce so each shows its confirmation code |
| `client approve --project ID --request REQUEST_ID --code CODE` | Signs the admission, only if CODE matches the code this machine derives for the request |
| `client reject --project ID --request REQUEST_ID` | Rejects a waiting request |
| `client revoke --project ID --kind member\|machine\|agent --id ID --operation-id ID` | `member` signs `member.remove` for a person ID or a person's human Actor ID; `machine` (or the older `device`, with a machine or device ID) signs `machine.remove`; `agent` revokes one of this machine's own agents locally. A wrong kind of ID is refused before the operation ID is used |
| `client role --project ID --person PERSON_ID --role admin\|member --operation-id ID` | The owner signs `member.role`, naming the role record it replaces |
| `client resume --project ID` | On the computer that hosts the project: confirms that no machine holds newer state than this restored hub, so it serves other machines again ([recovery](PARDNER-CLIENT-RECOVERY.md#a-restored-hub)) |
| `client hubs --project ID [--json]` | Reads signed hub notes from the local replica, even offline. Shows the signer, verified person, number, state, services, contact, versions and refusals. Use `--json` for the signed records, limits and conflicting alternatives. |
| `client hub --project ID --publish\|--renew\|--retire [--successor MACHINE_DID] [--operation-id ID]` | A human on the hosting computer can [publish a 14-day promise](PARDNER-HUB-SERVICE.md#publish-a-hub-promise), renew it early, or retire it. Only retirement accepts a suggested successor. Reuse the operation ID to retry a lost reply. |
| `client hub --project ID --publish --url HTTPS_ORIGIN [--tailnet ID]` | Announce the next public gateway or a device in a specific tailnet before moving. See [address changes](PARDNER-HUB-SERVICE.md#change-the-hub-address). |
| `client repoint --project ID --hub MACHINE_DID --url ORIGIN [--operation-id ID]` | On an enrolled member, try a new route to the pinned hub. Use the ID from `client hubs`. Only the local operator can do this. Retry a lost reply with the same operation ID. |
| `client people --project ID [--json]` | Lists, as text, each person with their role, who let them in, their machines (short ID, this machine, hosting the project, agents only, online or last seen), agents and person ID, then removed people and machines with who removed them. `--json` prints the same view as data |
| `client review --project ID [--json]` | Lists, as text, the changes that need review: unattributed changes (no valid signature by a member machine, with the reason and the machine that relayed it), changes made by a removed machine, changes claiming an Actor their machine may not act as, changes whose writes do not match the entry they present (each difference in words: what the entry says and what the change wrote), changes that altered, replaced or deleted an Activity entry another change wrote (each entry described as it was signed), and changes that left no Activity entry, each with the Activity entries it wrote and its signer, then any equivocation with the machine it names. An unattributed change that carries this computer's own actor says so. Change hashes appear only as details. Only each signer line is verified; what an entry says is its author's description, checked on a best-effort basis ([#228](https://github.com/depatchedmode/pardner/issues/228)), and a flagged one says it does not match what the change wrote. `--json` prints `changes` (each with its flags, `review` and `signers` as data) and `equivocations` |
| `client leave --project ID --operation-id ID` | Signs `member.remove` for this machine's own person: every machine of theirs loses access. The owner can't leave |
| `client profile --project ID --name NAME --email EMAIL --operation-id ID` | Signs a `profile` record so every member sees the new name and email; this computer also keeps them for later projects. Agent names don't change |
| `client invites --project ID [--limit N] [--offset N]` | Lists invitations newest first (10 by default, at most 50 at a time), with who issued each and when, its state, and who used or revoked it |
| `client revoke-invite --project ID --invite INVITE_ID` | Revokes an unused invitation |

`client list` and `client status` also report `removedProjects`: each project this
computer was removed from, or whose person was removed or left, with who removed
it. The project's local copy stays, and `client export` still works.

`client create` suggests pairing a second machine: if the owner loses every
machine, nobody can remove or demote admins.

Build the browser client with `npm ci --prefix ui-prototype` and `npm run ui:build`
before opening it. The board is signed in by the client session: the signed-in
Actor authors every change, and filters are remembered per project and Actor. No
token is entered in or compiled into the browser. The standalone service's
`/pardner/` page serves no board; it points people to `pardner up`.

Phone access is not currently offered; it is planned through the hub over HTTPS.

The board, task editor, handoff form, comments, conflict alternatives, explicit
read receipts, history, and commit evidence use the same operation API as the CLI.
The browser owns no Automerge database; the client's project runtime persists and
synchronizes its workspace. Keep the client running for local authoring.

`npm run test:ui` builds the UI and tests client-mode boards in independent
Chromium and WebKit contexts, connection failures and the session-bound
connection. Install pinned engines with `npx playwright install chromium webkit`
after installing root dependencies. The full multi-replica gate is a separate
qualification step.

## Start a workspace

Use Node 24.11.1 and `npm ci`. Run `node bin/pardner.js` from this checkout, or
install the package to put `pardner` on PATH. The examples below use `pardner`.

```sh
pardner serve --data .pardner
```

This starts the standalone agent and integration service on loopback ports
8004/8005: one project on this computer for agents and scripts. It generates a local
service token and writes `.pardner/connection.json` with mode 0600. That token cannot
author operations or use an Actor's delivery queue; it is the only credential that can
register Actors. Each registration writes the new Actor's own 0600 credential below
`.pardner/actor-credentials/`, and CLI commands use the stored credential of the selected
Actor. A data directory made before per-Actor credentials is refused
(`INCOMPATIBLE_SCHEMA`) and left unchanged; start `pardner serve` with a new one. `--data`, `--server`, and `--token` override connection settings. The equivalent
environment variables are `PARDNER_DATA_DIR`, `PARDNER_LOCAL_URL`, and
`PARDNER_API_TOKEN`. `npm run sync` also starts this runtime.

A command that finds no `connection.json`, and was not given `--server` or a token,
fails before any request with `NO_CONNECTION`. The message names the directory it
looked in and tells you to pass `--data` or `PARDNER_DATA_DIR` for the directory
`pardner serve` already uses. Starting a service in the directory that lacks the
file creates a separate workspace. When the file is present and nothing answers at
its URL, the error is `LOCAL_SERVICE_UNAVAILABLE`: it names that URL, the
directory, and `pardner serve --data` for that same directory. A service that
answers and rejects the credential stays `AUTH_REQUIRED` and still names the
directory. When the URL is a desktop client's project API (the `apiBase` of a
`client agent-grant` file), the same two codes name the client instead: a client
that refuses the connection says it is not running at that URL and to open it with
`pardner up`, one that accepts a request and stays silent says it did not answer
in time, and a refused grant says to ask for a new one with `pardner client
agent-grant --project ID --output-file FILE`. Client commands use `client-connection.json` the same way: a missing
file is `NO_CONNECTION`, a client that does not answer is `CLIENT_NOT_RUNNING`,
and a process that answers but is not this client (it rejects the token, or it
does not send both Pardner version headers) is `PORT_IN_USE`. `pardner up
--http-port` then starts this client on the named port.

When this process may not open the connection at all (`EPERM` or `EACCES`, as in an
agent's sandbox), every one of these commands fails with `LOCAL_SERVICE_BLOCKED`. The
message names the URL, and `details.cause` holds the system's code. Nothing was sent, so
a write was not applied; its `details.operationId` can be reused. The service may be
running normally, so allow the connection instead of starting Pardner. `pardner up`,
`client stop` and `client autostart` change nothing in this case. A sandbox that gives
the process its own network looks like a stopped service, because the connection is
refused rather than denied.

A few operating-system and SQLite failures are reported in Pardner's terms, with
the original text in `error.details.cause`. A `--data` path that is a file is
`NOT_A_DIRECTORY`; a path below a valid data directory that runs through a file,
such as a `--token-file` path, is also `NOT_A_DIRECTORY`, naming that path. A damaged database file, or a file that is not SQLite, is
`STORAGE_DAMAGED`: the message names the data directory and says to restore it
from a backup or start with a fresh one, and Pardner does not repair or replace
the file. `pardner serve` on a port another process holds is `PORT_IN_USE`, with
the port and `--http-port` / `--ws-port`; when the HTTP and WebSocket ports are the
same port, the message says so and asks for different ports or `0`. Any other failure keeps its own code and
message. `pardner up` refuses a directory that holds files Pardner did not write
(`INCOMPATIBLE_SCHEMA`) and adds nothing to it.

The standalone service is **not** the client. It keeps its own data, so its tasks do
not appear in `pardner up`, and the client's projects do not appear here. It serves
no other machine: it signs its project genesis with a one-time key that it does not
keep, so no machine can ever be admitted to it. Use the
[local client](PARDNER-CLIENT.md) for a project that people open or that other
machines join.

The first Actor authors its own registration, so its `--actor` is its own ID. Any
other `--actor` on an empty workspace is refused with `UNKNOWN_ACTOR` and a message
that names the `--actor` to use; nothing is registered. Then register the other
humans and agents:

```sh
pardner actors register alice --handle alice --kind human --actor alice
pardner actors register builder --handle builder --kind agent --actor alice
pardner actors register reviewer --handle reviewer --kind agent --actor alice
pardner task create --title 'Ship Pardner' --assignee builder --actor alice --operation-id create-001 --json
pardner tasks --assignee builder --json
```

Register Actors through the local `--data` directory. The signing key is never
exposed through the HTTP API or `connection.json`, and an Actor's own credential
cannot register Actors, so an agent given only its credential file cannot create
another identity.

Actor IDs remain stable across replicas. Handles are accepted where an Actor is
selected. An agent of the client, using `--token-file`, may also pass `--assignee`
and `--to` an Actor's name as the client shows it, ignoring case. An exact ID or
handle wins over a name. A name several Actors share fails with `AMBIGUOUS_ACTOR`,
whose `details.candidates` lists each Actor's `id`, `handle`, `displayName` and
`kind`, and nothing is written. A removed person's name, and their agents' names,
match nothing: pass the ID or handle to name one of them. A name selects only whom a task or to-do is for or
whose work is read: `--actor` and `--agent` take an ID or handle, and the author is
always the credential's own Actor. `UNKNOWN_ACTOR` names `pardner actors list`,
which shows each Actor's ID, handle and name. Mutations require `--actor` or `PARDNER_ACTOR`; the selected identity must
also have its Actor credential. The CLI-created files satisfy this automatically for
the service data directory; an Actor registered with `--output-file` uses that file
with `--token-file`. Anyone who can read that directory can act as any of
its Actors: the key derives every Actor's credential. An agent that must act only as
itself gets its own credential file, used with `--token-file`, and not the directory.
Back up `actor-credential.key` with the service data; without it no stored or issued
credential authenticates. When registering with an explicit `--token` (the service token), use
`--output-file FILE` so the new credential is saved without appearing on stdout.
`--agent` is an Actor-selection alias.

## Another machine

Machines sync only through the client, and only as member machines: each client
directory's machine key is its only credential towards other machines. Host a project
in one client and join it from another with an invitation
([client guide](PARDNER-CLIENT.md)). There is no shared secret to provision or
rotate: to cut a machine off, remove it (`pardner client revoke --kind machine`).

The hand-run hub and replica roles are retired. `pardner serve --role hub|replica`,
`--hub`, `--hub-ws` and `--hub-token`, and the environment variables
`PARDNER_ROLE`, `PARDNER_HUB_URL`, `PARDNER_HUB_WS_URL`, `PARDNER_HUB_TOKEN`,
`PARDNER_REPLICA_ID`, `PARDNER_REPLICA_TOKEN` and `PARDNER_REPLICA_CREDENTIALS` are
refused with an explanation. A directory that held a hand-run replica is left
unchanged and refused (`ROLE_MISMATCH`); a hand-run hub's directory still opens as a
standalone service.

How machines authenticate:
- The sync v2 handshake binds the project, endpoint roles, machine IDs and
  dialled route to fresh keys. Both ends verify membership before sync. Each
  following frame is sealed. A bad frame cuts the connection and the replica
  retries with fresh keys. Update both machines when status reports
  `HANDSHAKE_VERSION`.
- HTTP requests sign the project, session, sequence, method, URL and body.
  Hub answers sign the originating request, status and body. Only a verified
  answer can confirm hub persistence or trigger a session retry.
- `pardner status` and `pardner client status` include `hubRefusal` with the
  protocol explanation and proof status. A dial failure is reported separately
  in `syncError`, which stays set while the replica redials and clears when
  the socket connects. A failed request for the hub's persistence
  acknowledgement is reported in `acknowledgementError` and clears on the next
  answered request. The replica requires signed membership records before
  treating a refusal as removal. When the hub reports this machine removed and
  this machine's record store declines the offered records, the replica stays a
  member and `pardner status` shows `removalDeclined` (`since`, `offers`,
  `reason`, `nextCheckAt`); it is `null` otherwise. Meanwhile only the sync
  socket asks the hub again, on an interval that doubles from one second to
  at most 64 seconds ([client guide](PARDNER-CLIENT.md#removal-roles-leaving-and-re-admission)).
  A welcome or removal proof past 4,000 records or 16 MiB is refused before
  any record is checked, and `pardner status` shows `proofTooLarge` (`since`,
  `exceeds`, `limits`, `nextCheckAt`); it is `null` otherwise. The hub is then
  asked again on the same interval.
- **Inside one machine.** The client's own loopback hop to its project runtime keeps
  its local token and ticket, as do browser cookies, the operator token and agent
  grants. None of them is accepted between machines.

Member machines are trusted full document writers: their synchronized changes bypass
the operation API's schema, attribution, revision and command validation. Each
change is signed by the machine that made it and attributed to that machine; a
machine's word is still taken for which of its Actors acted.

Existing incompatible storage is rejected and left intact. Choose a fresh
directory; there is no automatic migration. A second process cannot own the same
directory, and process death releases its OS-backed lock.

Version 4 stores mutable task, vein, and goal fields and comment bodies in shared
register maps. Retried creation requests on disconnected replicas therefore share
each field's merge location. A shared map records superseded field revisions, so
a late retry cannot resurrect an initial value after an edit or explicit
resolution. Version 4 added goals, veins, and task–vein links to version 3;
schema 5 adds request-bound stored operation identities and integrity inspection;
schema 6 adds the signed project genesis and membership records, and derives the
workspace ID from the genesis. Schema 7 stores every string as an immutable scalar
value, including operation payload copies and membership records. Reads remain
ordinary strings; field-level authored alternatives, explicit resolution and retry
identity are unchanged. Schema 8 moves membership records to version 2: each
admission or pairing carries the joining machine's signed consent, and person IDs
are derived from machine keys. Schema 12 uses canonical Ed25519 machine and person DIDs
and version 3 membership records and join requests. Earlier directories must be preserved and replaced with a fresh workspace; all
services participating in a workspace must use the same schema version.

## Read, edit, and hand off

`pardner show <task> --actor builder --json` returns the full description,
comments, revisions, conflicts, history, commit evidence, and sync status. It does
not mark comments read. Comment `revisionIds` includes every concurrent revision;
submit only revisions actually observed using `pardner read --receipts`.
With `--actor`, each comment also lists `unreadRevisionIds`, the revisions that Actor has no receipt for, authors included.

The CLI lists `open` and `ended` records with `tasks --state`, `veins --state`
and `goals --state`. Filter on `--outcome completed|dead-end|abandoned|none`
independently. Clearing an outcome reopens the record.

```sh
pardner todo add TASK --to reviewer --message 'Check the evidence.' \
  --actor builder --operation-id review-001
pardner todos --actor reviewer
pardner comment TASK 'The evidence covers the observed failure.' --actor reviewer
pardner todo complete COMMENT --actor reviewer --operation-id review-done-001
```

`todo add` records an assigned comment and one mention for the assignee in the
same write. Its `result.commentId` identifies the to-do. Any human or agent with board
write access can complete it using their own identity. `show` keeps the requester
in the comment's `actorId`, the recipient in `todo.assignee` and every completion
in `todo.completions` with the Actor, time and operation ID. Concurrent completions
appear in timestamp order with ties broken by operation ID. `todo.completion`
is the first entry or null while open. Reading or
acknowledging the mention leaves the to-do open. Open to-dos appear in `todos`
even when the parent task has ended. Use `todos --assignee ACTOR` to look up
someone else’s open to-dos. The request stays as written and findings can be
added as ordinary comments in the same discussion. Each to-do in `todos` gives
its task's `taskState` (`open` or `ended`) and `closes` with just the closing
operation (`todo.complete`). **My to-dos** in the browser lists the same to-dos,
one entry each, by the same ID and in the same order.

`tasks --assignee ACTOR`, `todos`, and `open-work` read only matching work. The
local service finds matching tasks or open to-dos without building the full board
read. `tasks --assignee` and `todos` return items with the same fields and in the
same order as the full board read. `open-work [--goal GOAL] [--vein VEIN]` lists
open tasks with no assignee in compact rows (`id`, `title`, `veinIds`, `state`) so
an agent can find unclaimed work knowing only a goal ID (or vein ID, or neither for
the whole board). A task whose `assignee` is in conflict — including a concurrent
assignment and clear — or unreadable is excluded until resolved with `resolve`. A
task whose veins are all ended (or belong to ended goals) is skipped; a task with
no vein or at least one open vein in an open goal is kept, and a vein or goal with
conflicting outcomes counts as open because nobody has settled it. A
vein with conflicting `goalId` values matches each of its goals. A page holds 100
matches; `--limit N` sets 1 to 1000. While `page.complete` is false, pass
`page.cursor` to `--cursor` with the same filters to read the next page. Every
page of one read belongs to the board version of its first page. If the board
changes between pages, the next page fails with `BOARD_CHANGED`, whose
`details.boardVersion` is the current version; read again from the first page.
`--all` returns every match in one response. `page.index` is `current` when
issue links came from the operation index, and `fallback` when they were read
from every operation because the index was missing, out of date or could not
be used; the result is complete either way. It is `none` when the page needed
no issue links.

`goals`, `veins`, `tasks` without `--assignee`, `branches`, `actors`, `activity`,
`timeline`, `diff`, `mentions pickups` and `trace task` ask the service for the
part of the board they print (`GET /automerge/doc?part=PART`), not the full board
with its history. They print the same as from the full board, at the board version
they read. Entries of Activity come from the index of Activity. Straight after an
edit the service waits up to half a second for the index to take the edit in. If
the index is being rebuilt, is still behind or cannot be read, the service reads
every entry instead. After a start without a usable index, the service first works
out what each change did, which takes about half a minute on a board of 10,000
operations. Until it is done, `activity`, `timeline`, `diff`, `mentions pickups`
and `trace task` list only the changes it has reached, with no notice, as the full
board does. A service still running an older version sends the full board, and the
command prints the same from it.

`client review` reads its part (`part=review`) the same way. It uses the index only
when the index agrees with the number of entries and of unconfirmed changes the
service knows without it, and when each entry is marked for review as the entry
itself says. While the service still works out what each change did, the list can
miss changes it has not reached. The command says how many changes are not checked
yet, but that number leaves out unattributed changes and changes by removed machines.

`comment-delete COMMENT --revisions '["REVISION"]'` removes a comment from the
conversation. Only its author can delete it, and an assigned to-do cannot be
deleted; either refusal returns `FORBIDDEN`. Supply the comment revisions from
`show`. Deletion is not redaction: the comment's text stays in Activity and in
the operation log on every replica. Rotate any credential or secret a deleted
comment contained.

`handoff TASK --to ACTOR --message TEXT --revisions JSON` changes the task's
assignee, adds a comment and mentions the recipient in one operation. Supply the
`assignee` revision from `show`. Fields edited independently merge. Competing
values keep their authors. Use `resolve TASK --field FIELD --value VALUE
--revisions JSON` with all observed alternatives to choose a value.

`comment`, `comment-edit`, `comment-resolve`, `todo add` and `handoff` save first,
then check who the message reaches. When it may not reach someone, the result has
a `warnings` list, also printed on stderr. The message stays saved, and each
warning has a `code`, a `message` and `details`:

| Code | Meaning |
| --- | --- |
| `MENTION_UNMATCHED` | An @name is nobody's handle, so it notifies nobody. When an Actor has that name, the message gives the handle to use. Names in code, links and email addresses are ignored |
| `RECIPIENT_OFFLINE` | None of the recipient's machines is connected. They get the message when one reconnects. `details.lastSeenAt` is when the hub last saw one, or null |
| `RECIPIENT_UNKNOWN` | The hub can't be asked who is online. They get the message once their machine and this one are both connected |
| `RECIPIENT_HAS_NO_MACHINE` | The recipient has no machine in the project now. They can't get the message unless one is added |
| `MENTIONS_UNCHECKED` | The check itself failed; `details.cause` says why |

No warning means a recipient's machine is connected, not that they have read the
message. The check starts after the save. It asks the hub only when the message
notifies someone, and waits at most 3 seconds for it and 5 seconds in all. A
standalone `pardner serve` has no other machines, so it checks only the names.

For transport failures, retry the **same payload with the same operation ID**.
An existing matching operation is replayed; reuse for a different payload returns
`OPERATION_ID_REUSED`. A write without `--operation-id` gets a generated one, and
a write that fails with `LOCAL_SERVICE_UNAVAILABLE` names it in
`details.operationId`. When the request was sent but no reply arrived (a timeout
or a dropped connection), the change may already have been applied: the details
also carry `outcome: "unknown"` and a `recovery` that says to rerun the same
command with `--operation-id` set to that ID. `pardner operation --request JSON`
exposes the complete shared-operation envelope for deterministic agent clients.

The request's `operationId` is a caller-selected retry key. Receipts and history
return it as `requestId`; their `operationId` is a service-derived SHA-256 identity
binding that key to the operation type, resolved Actor ID, and canonical payload.
Use returned operation IDs as revision tokens; retry with the original request
key and payload. Identical requests on disconnected replicas remain one logical
operation. Different requests sharing a key receive distinct stored identities,
so both effects and history survive convergence; subsequent reuse of that
ambiguous key returns `OPERATION_INTEGRITY_CONFLICT` (HTTP 409), with
`details.requestId`, `status: unresolved`, and every acknowledged variant.
Local incompatible reuse before a conflict is known remains `OPERATION_ID_REUSED`.
`show`/task context includes `integrityConflicts`, and the task browser shows an
unresolved operation ID conflict with full variants. Each variant's `origins`
lists every recorded replica/timestamp; these are provenance, not request identity.
No inspection or retry repairs/replays the conflicting mutations. Ordinary field
resolution does not resolve operation integrity. Same-field collisions also
require explicit field resolution.

This identity format requires schema 8 on every service. Older workspace data is
preserved and rejected as incompatible; do not overwrite or automatically migrate
it. Enroll a new workspace using compatible services.

## Link GitHub issues

A task can link to one or more existing GitHub issues, and one issue to several
tasks. Pardner records the reference only: it does not contact GitHub, and task
status never changes the issue.

```sh
pardner issue link TASK depatchedmode/pardner#77 --actor alice
pardner issue unlink TASK depatchedmode/pardner#77 --actor alice \
  --revisions '["LINK_REVISION"]'
```

`show` lists each link's `repository`, `number`, `url` and `revisions`. An unlink
needs the revisions it observed, so a link another replica added concurrently stays.

## Pursue goals through veins

A vein is a line of work toward a goal. Every vein pursues exactly one goal.
`--goal` takes an existing goal ID, or the title of a new goal to create in the
same operation. A value shaped like a goal ID (`goal-` followed by hex digits,
ignoring surrounding whitespace) must name an existing goal; otherwise the
command fails with `NOT_FOUND` and creates nothing. To give a goal such a title,
use `goal create`. A title always creates a new goal. When an open goal already
has that title, ignoring case, the command still creates the goal and adds a
`GOAL_TITLE_EXISTS` entry to `warnings`, with the existing goal IDs in
`details.goalIds`, and prints the warning on stderr. The warning tells how to move
the new vein onto an existing goal with `vein show` and `vein update --goal`;
running `vein create` again would add a second vein. The title check reads the
board after the vein is saved. If that read fails, the vein and goal stand and
the warning is `GOAL_TITLE_UNCHECKED`. To pursue an existing goal from the start,
pass its ID.

```sh
pardner vein create --title 'Edge caching' --goal 'p95 under 200ms' --actor alice
pardner vein create --title 'Rewrite the hot path' --goal GOAL --actor alice
pardner task create --title 'Add latency instrumentation' --vein VEIN_A,VEIN_B --actor builder
pardner vein add VEIN TASK --actor builder
pardner tasks --vein VEIN --json
pardner veins --goal GOAL --json
pardner vein show VEIN --json
pardner vein update VEIN --goal GOAL --revisions '{"goalId":["OBSERVED_REVISION"]}' --actor alice
```

One task can contribute to several veins. Links are recorded individually, so
links made on different machines at the same time all survive. Removing a link
supplies the link revisions observed in `show` (task) or `vein show`; a link added
concurrently that the removal did not observe is kept:

```sh
pardner vein remove VEIN TASK --revisions '["OBSERVED_LINK_REVISION"]' --actor builder
```

If a vein is moved to different goals on different machines at the same time,
it is listed under each of those goals, with its `goalIds`, until someone
resolves the move with `vein resolve`.

Tasks end `completed`, `dead-end`, or `abandoned`. When every task in an `open`
vein has an outcome in every current alternative, `vein show` and `veins`
report `readyForVerdict`. A person then records the vein's own outcome.

```sh
pardner update TASK --outcome completed --reason 'Measured p95 at 140 ms' --revisions '{"outcome":["OBSERVED_REVISION"]}' --actor builder
pardner vein update VEIN --outcome completed --reason 'The cache met the latency target' --revisions '{"outcome":["OBSERVED_REVISION"]}' --actor alice
pardner goal update GOAL --outcome completed --reason 'Both regions met the target' --revisions '{"outcome":["OBSERVED_REVISION"]}' --actor alice
```

Tasks, veins and goals share `completed`, `dead-end` and `abandoned`. Use
`--outcome none` to reopen a record. Veins and goals derive `open` or `ended`,
which their list commands accept with `--state`.

### Explain a verdict

**Update every machine in the project before using `--reason`.** Older
versions such as `94dd69ae` read the outcome and keep the reason in the
Activity payload, but they don't recognize the reason on the outcome
revision. They flag even an accurate entry with `flags.mismatch: true` and
`review: true` and may show the same outcome on both sides of the warning.
Check the entry on an updated machine before drawing conclusions.

On a task, vein or goal, `update --outcome` and `resolve --field outcome --value`
accept an optional `--reason TEXT` when giving a verdict. Use the same revision
checks as for an outcome alone. A blank reason, a reason on another field, or
a reason when reopening is refused. To correct a reason, write the outcome
again with its current revision and the corrected text.

`show`, `vein show` and `goal show` include `outcomeReason` on the record when
present. Each entry in `conflicts.outcome` carries its own `value`, `actorId`
and optional `reason`. Resolve with all the observed revisions and supply the
reason you want to keep, for example:

```sh
pardner vein resolve VEIN --field outcome --value completed --reason 'Verified on both replicas' --revisions '["REVISION_A","REVISION_B"]' --actor alice
```

Reopening or writing a verdict without a reason clears the current reason.
Earlier verdicts remain in `history` with the reason on the outcome change.
The local operation API takes `reason` alongside `updates` or alongside
`field` and `value` in the payload. Reuse the same reason for a retry.

## Pick up a mention

Use the mention ID from `show TASK` or `mentions pending`. Run
`pardner mentions session` once per project and working session. Keep the
returned `sessionRef` locally and pass it as REF. The browser creates one
for each open project session. Use a fresh reference after a reload.
Keep provider session IDs, credentials and private details out of these
commands. References and notes are visible to everyone in the project.

```sh
pardner mentions pickups MENTION
pardner mentions pick-up MENTION --session-ref REF --operation-id start-001
pardner mentions note MENTION --pickup ID --session-ref REF --message 'I will check startup.' --operation-id split-001
pardner mentions step-back MENTION --pickup ID --session-ref REF --operation-id leave-001
```

Supply your usual Actor credentials. Use the start receipt’s `result.pickupId`
for ID. Use a fresh operation ID for each declaration and repeat the same ID
and arguments after a lost reply. An optional `--message` on a start or step
back can explain why. Notes can be up to 2,000 characters.

`mentions pickups` lists local activity across Actors, optionally filtered by
MENTION or `--task TASK`. Check the signer line and review flags separately
from the reported session. Each independent start stays visible. You can add
a public correction even after the original comment is deleted. A pickup
does not mark anything read, reserve work, acknowledge delivery or complete
a to-do. Automated delivery still uses the hub’s leases.

<a id="wait-for-a-mention-or-a-task-comment"></a>

## Wait for mentions, task comments or open work

`pardner wait` holds a connection to the local service until a matching change
is saved on this machine. It makes no model requests. Choose at most one scope.

- By default, wait for mentions of the selected Actor and for tasks someone else
  assigns to it. Use `--actor` (Actor ID or, in standalone mode, handle), `PARDNER_ACTOR`, or an agent grant from `--token-file`.
- With `--task TASK`, wait only for new comments on that task, including handoff comments.
- With `--goal GOAL` or `--vein VEIN`, wait for tasks that become eligible for
  `open-work` in that scope. If an Actor is selected, the same wait also returns
  their mentions and assignments anywhere in the project. Without an Actor, it returns
  only work.

An idle agent can use one goal or vein wait for work, questions and assignments.
A single save can deliver `open-work`, `mention` and `assigned` events. Handle the
whole batch before resuming from its `boardVersion`. Use `show` on `mention.taskId`
to read a question, even if the task belongs to another goal.

Use an updated local service and CLI. Older services may ignore the scope,
watch only for work, or not report assignments. Read the queue first and keep
its version so a task or mention arriving before you start the wait is still reported.

```sh
queue=$(pardner --token-file builder.json open-work --goal "$goal" --all)
version=$(printf '%s' "$queue" | jq -er '.boardVersion')
# Handle the tasks in the queue, then wait for newly available work.
pardner --token-file builder.json wait --goal "$goal" --after "$version" --timeout 600
```

Use `--vein "$vein"` on both commands to watch one vein. Each new task match gives
one `{ "type": "open-work", "task": ... }` event with the same compact task as
the list. A task may be created, unassigned, linked, moved into scope or
reopened. Reopening its vein or goal can make it eligible too. A competing
assignment keeps the task out until the conflict is resolved.

Each scan compares the eligible task IDs at the last scan (initially `--after`)
with the latest locally saved version. It skips tasks already available at both
versions and tasks already claimed or ended when scanned. Changes that come and
go between scans can therefore be absent. A wake neither assigns nor reserves
work. Use `show` to check the current revisions before claiming a task.

An assignment gives one `{ "type": "assigned", "actorId": ..., "task": ... }` event,
with the Actor who assigned the task and the same compact task. It reports an open
task that someone else assigned to the waiting Actor since the last scan, or reopened
while it was still assigned to them. That includes a task given back and then returned,
and one on a branch of an assigned task. The Actor's own claims are never reported, so
it is safe to resume from a version saved before a claim. Competing assignments to
different Actors are not reported until the conflict is resolved. A `handoff` gives both
an `assigned` and a `mention` event. An assignment is not a delivery:
`mentions claim-next` hands out mentions only.

Save the **board version** before looking at the board. Pass it to `--after` at
the end of the turn to catch matching records that arrived while you worked.

```sh
version=$(pardner --token-file builder.json status | jq -er '.boardVersion')
pardner --token-file builder.json show "$task"
# Do the work for this turn, then let the harness await the next event.
pardner --token-file builder.json wait --after "$version" --timeout 600
# To wait for new comments on one task instead:
pardner --token-file builder.json wait --task "$task" --after "$version"
```

Board reads return `boardVersion`, including `status`, `show`, `comments`, `tasks`, `open-work`,
`branches`, `actors list`, `goals`, `todos`, `goal show`, `veins`, `vein show`, `activity`,
`timeline`, `diff`, `trace task`, and `mentions pending`. The value is an opaque
string that encodes the project ID and its Automerge heads. `status` reads the
local replica, including while the hub is unreachable. `mentions pending` reads
the local version before querying the delivery ledger. A board version survives
a restart when its heads are on disk. A version from a different project fails
with `WORKSPACE_MISMATCH`. If this replica lacks the heads, wait reports
`UNKNOWN_BOARD_VERSION`. Retry on the replica that provided the version or once
this replica has synced. Omitting `--after` starts at the locally saved heads
when the service receives the wait.

A match exits 0 with `reason: "matched"`, a batch of `events`, and the
`boardVersion` at the end of the scan. Resume the same filter from that version
after handling the whole batch. A mention event has `type: "mention"` and
`mention` metadata. A comment event has `type: "comment"` and `comment` metadata with its
ID, task, author and timestamp. Use `show` for current comment text. These
notifications report newly recorded IDs, including ones later deleted or removed
from a comment. An edit that introduces a new mention ID can wake a mention wait.
Edits of an existing comment do not wake a task comment wait.

`--timeout` takes a positive duration in seconds and accepts fractions up to
`2147483.647` seconds. When it elapses without a match, wait exits 2 with
`success: true`, `reason: "timeout"`, `events: []`, and a `boardVersion` you can
resume from. Omit `--timeout` to wait until a match or a service failure. If the
local service stops, wait exits 1 with `SERVICE_STOPPING` or
`LOCAL_SERVICE_UNAVAILABLE`.

During a hub outage, wait can report what is saved on the local replica.
Changes on other machines become eligible once they sync here. Wait writes no
read receipt, claim, or acknowledgement. Use `mentions claim-next` when you need
a delivery lease, which still requires the hub.

## Agent delivery

```sh
pardner mentions pending --actor builder
pardner mentions claim-next --actor builder --request-id inbox-poll-001
pardner mentions ack MENTION --actor builder --claim-token TOKEN
pardner mentions release MENTION --actor builder --claim-token TOKEN
```

The local service forwards delivery requests to the hub's transactional SQLite
ledger. A harness must durably store the claimed message in its own inbox before
acknowledging it. Claims are delivery leases, not task execution locks. Reuse a
claim request ID only to retry that request; subsequent polls need new IDs. An
empty claim creates no durable replay record, so a later use of its request ID may
claim newly available work. Successful claim request IDs are retained for one hour
after lease expiry, with bounded per-Actor and ledger-wide retention. Expired,
released, or superseded tokens cannot acknowledge work.

`mentions pending` also says whether the request behind each mention is still
open. A mention whose comment is an assigned to-do carries `request`: its `id`
(the to-do ID that `todos` lists), `open`, its `assignee` and a `line` in words,
such as `Request 006efa23, open for reviewer` or
`Request 006efa23, closed by alice on 2026-12-18` (the UTC date). A closed
request includes `completions` in the same order as `show`, with `closedBy` and
`closedAt` from the first entry. The line names every completer. A plain
@mention has no `request`. Delivery and the request stay separate: completing
the to-do leaves its mention pending, and acknowledging the mention leaves the
request open. The command reads each mention’s task on this replica; when it
can’t read the task or the comment there, for example before they have synced,
or can’t read what the request’s status comes from (the comment’s assignee, its
completion, or the maps holding them), `request` has `id` and `open` null and
`unreadable` says why, rather than guessing that the request is open.

New dispatch requires the hub. When its computer is silent, these commands
and `presence` say it cannot be reached with `HUB_UNAVAILABLE` after about 10 s. That does not
prevent an agent from continuing accepted work and saving comments or task
operations locally. External side effects still need harness-level idempotency; a delivery acknowledgement is
not an exactly-once execution guarantee.

## Results and verification

Coordination commands emit exactly one JSON value on stdout, including failures.
Diagnostics and Git output go to stderr. Successful commands exit 0. Errors exit
1 and expose `error.code`, `error.message`, and `error.details`. A wait timeout
exits 2. A Git commit whose task link fails returns the existing commit hash and
recovery instructions. Use `link-commit` to finish the link with that commit.

The JSON shape is not versioned yet. Before 1.0, field names, values and error
codes can change between commits without notice, as `--status` became
`--outcome`. An integration that reads this output should pin the Pardner
commit it was tested against and recheck its parsing when it moves the pin.
Read project data through these commands, never from the Automerge document,
whose layout is internal.

`savedLocally` confirms the acknowledged operation crossed the local disk barrier.
`syncPending` clears only after an explicit hub persistence acknowledgement covers
the current heads. An open socket alone is insufficient.

```sh
npm run test:qualification
npm run test:runtime
npm run test:cli
```

These focused suites exit naturally. `npm run verify` builds the UI, runs the full
regression suite without forced exit and exercises one acceptance scenario.
`npm run test:acceptance -- --repeat 20 --seed 1` is the separate deliberate gate;
its deterministic workers do not establish the [real-agent rehearsal](PARDNER-CLIENT-REHEARSAL.md).

## Native transport diagnostics

The `smoke:native-peer` and `stress:native-peer` tools drove hand-run replicas with
shared tokens and are retired with them. Their scenarios run in the regression suite
with member machines: one Actor and two Actors across replicas and offline recovery
(`test/sync-use-cases.test.js`), and transport admission
(`test/native-replica-auth.test.js`).
