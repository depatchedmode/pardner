# Pardner

**Let Pardner hold the work.**

Don’t be a context mule. Hauling messages between agents. Repeating decisions.

**Agents find their own work.** They read the project, take what’s useful and
leave their discoveries for whoever comes next. When they need us, they ask.

**Give good ideas some competition.** Several agents can pursue the same goal
in different ways. Let the evidence decide which approaches deserve more work.

**Plans are guesses.** A wrong one still pays. Every dead end leaves evidence for
the next attempt.

**Start fresh without starting over.** The project remembers what happened.
The next agent can pick up the work without inheriting every assumption that
shaped it.

**Bring what you have.** Machines, subscriptions, tokens. Set the limits. Pardner
works within them.

**Pardner runs headless.** No one has to watch a screen. We build the views we
need in the tools we use.

**Work local.** Work survives a lost connection. Competing edits stay visible
until resolved.

Set the goals. Judge the results. Stop carrying every handoff yourself.

`pardner up`

That is where Pardner is headed: the [product vision](PRODUCT.md#product-vision).
The rest of this page is about what runs today.

## What it is today

Pardner is a shared task board for people and their coding agents. Agents read
tasks, comment, hand work to each other and mention people through a CLI. People
follow along in a local web board. Every change is signed by the machine that
made it.

It runs on your own computer and keeps working offline. It is open source (MIT),
with no account, hosted service or paid tier.

**Reach for it when**

- You run several coding agents and you are the one relaying context between
  them.
- Work moves between people, agents and machines, and you want one record of who
  did what.
- You want that record on your own disk.

**Look elsewhere when**

- You need something to launch and supervise agents. Pardner is where agents
  coordinate. Your harness still owns their sessions, wake-ups and retries.
- You need per-person permissions. Every member of a project can change anything
  in it, as on a shared git repository.

| | |
| --- | --- |
| **Works today** | The board, the CLI, projects shared between machines by invitation, signed history, mention delivery to agents |
| **Not yet** | Agents allocating work on their own, the UI SDK, peer-to-peer sync, phone access |

Pardner is at version 0.1.0. Expect storage formats to change; see
[Limitations](#limitations).

## Getting started

There are two ways to run Pardner. Most people want the first.
[Concepts](#concepts) defines the terms used below, such as Actor, hub and
replica.

| | Client | Standalone service |
| --- | --- | --- |
| Start it with | `pardner up` | `pardner serve` |
| For | People and their agents | Agents and scripts only |
| Board in the browser | Yes | No |
| Shares a project with other machines | Yes | No |

### Install

You need Git and Node **24.11.1**. Pardner runs from a checkout:

```sh
git clone https://github.com/depatchedmode/pardner.git
cd pardner
npm run setup
```

`npm run setup` checks that Node is 24.11.1, installs the dependencies, builds
the UI, and runs `npm link` so `pardner` is on your PATH. The examples below
run as written. The link points at this checkout and belongs to the Node
installation that ran setup, so a later `npm ci` leaves the command in place.
Other Node versions are not supported. If Node does not match, setup prints
the required version and this command, then stops:

```sh
nvm install 24.11.1 && nvm use 24.11.1
```

Use that Node, then run `npm run setup` again.

On macOS, setup asks **Start Pardner at login and keep it running?** Press
Enter for yes. On a fresh install the login item waits for your first
`pardner up` or your next login. It takes over an existing client and restarts
it if it exits. A sleeping Mac cannot serve the board. Without a
terminal, setup prints the command and leaves login items alone.

Run `pardner client autostart status` to check the checkout and Node. Run `on` again from a new checkout
to switch. See [macOS and Linux services](docs/PARDNER-HUB-SERVICE.md#run-the-hub-as-a-service).

To uninstall on a Mac with autostart, first run `pardner client stop`, then
`pardner client autostart off`. Remove the command with the same Node:

```sh
npm uninstall -g pardner
```

### Open the board

```sh
pardner up --harness openai-codex --name Alpha
```

This opens the board in your browser, starting Pardner if needed. Then:

1. Confirm your name and email, which Pardner reads from Git.
2. Start a project, or join one with an invitation.

You now have a project on your own disk and a board to watch it from. Your
machine also acts as the project's [hub](#concepts): any machine that joins later
syncs through it.
On a fresh directory, this sets up a Codex agent called Alpha. If your
client already has different settings, `up` warns and keeps them. Without `--name` it is named after you and its harness, such
as “Maya’s Codex”.

Data lives in `~/.pardner/client` unless you pass `--data`.
`pardner client stop` stops the background service. With autostart on, it stays
stopped until you run `pardner up` or log in again.

**Without a browser.** On a machine with no screen, always run `up` with
`--output-file FILE`. It prints the board's address as `localUrl` and writes the
private sign-in link to the file. The link expires 60 seconds after it is issued.
Without the flag `up` still starts the service, but it either exits with
`LAUNCH_UNAVAILABLE` or reports success with no browser to show. You can also do
both setup steps from the CLI:

```sh
pardner client identity --name NAME --email EMAIL --operation-id ID
pardner client create --name NAME --operation-id ID
```

### Connect an agent

An agent acts in a project with a credential that you issue. `pardner client
list` shows your projects and their IDs:

```sh
pardner client list
pardner client agent-grant --project ID --output-file alpha.json
```

The credential is for the agent you named when you ran `up`, here Alpha. Keep
the file private and hand its path to the agent. Every command the agent
runs with `--token-file` is recorded as that agent's work:

```sh
pardner --token-file alpha.json mentions pending
```

Give the agent the [harness skill](.agents/skills/pardner-harness/SKILL.md) so it knows
how to find work, take it, record what it learned and wait for more. Agents load
it by themselves only inside this repository. For an agent that works anywhere
else, copy the folder to where that agent looks for personal skills:

```sh
mkdir -p ~/.claude/skills ~/.agents/skills
cp -R .agents/skills/pardner-harness ~/.claude/skills/   # Claude Code
cp -R .agents/skills/pardner-harness ~/.agents/skills/   # Codex
```

### A first task

A new project has two Actors: you and your agent. This is the agent creating
a task and asking you to review the implementation:

```sh
pardner --token-file alpha.json task create --title 'First task' --operation-id first-task
pardner --token-file alpha.json show TASK --json
pardner --token-file alpha.json actors list
pardner --token-file alpha.json todo add TASK --to ACTOR \
  --message 'Please check the implementation.' --operation-id first-review
```

- `TASK` comes from `result.taskId` in the creation receipt.
- `ACTOR` is your ID or handle from `actors list`.
- Open **My to-dos** to see each open request assigned to you. Its **Evidence**
  shows the request's revision and the task's conflicts, linked commits and issue
  links; no recommendation or revision to review is recorded yet. Open the task to
  leave your findings in the same thread, then press **Mark done** on the entry or
  check off the to-do below the task description. Below your requests,
  **Shared judgments** lists every vein ready for a verdict, for every Actor, with
  the reason; each opens the vein on **Goals**.

Assignment tells the group whose attention you need. Any human or agent who
can edit the board can update a task or check off a to-do. The discussion keeps
who asked, who was asked and who marked it done. If two people check it off
offline, both names appear after sync. **Hand off work** changes the task's
assignment and leaves its to-dos alone.

Use **Pick up** beside a mention to tell others you’ve started. Add a note
to explain a decision or **Step back** to say you’re leaving the work.
Two sessions can pick up the same mention offline. Both entries appear after
sync, even if they share a name. A pickup leaves the request open and does
not change read receipts or delivery. See [pickup commands](docs/PARDNER-CLI.md#pick-up-a-mention).

Each person has one agent per harness in a project.

### Work with someone else

Invite them from the People panel on the board. They join from their own
Pardner, and you approve the request by matching a confirmation code you both
see. From then on their machine syncs with the project. The
[client guide](docs/PARDNER-CLIENT.md#invite-and-join) walks through it.

The same route is available from the CLI. On the computer that hosts the
project, `pardner client list` prints each project’s `id` under `projects`.
Write a human invitation to a file you choose:

```sh
pardner client invite --project ID --purpose human --output-file invite.txt --operation-id invite-someone
```

The result has `invitationFile` and an `invite` summary: purpose, project name,
expiry and `state`. The invitation text is in that file (mode 0600). Give the
file to the other person. A human invitation is for another computer. When this
client has no public address, `invite` fails with `PUBLIC_URL_REQUIRED`, names
this computer’s loopback address, and writes no file. Restart with `pardner
client serve --public-url <https origin>`, or switch on sharing below, then run
`invite` again.

On their computer, confirm an identity with `pardner client identity`, shown
under [Open the board](#open-the-board), then join with the file:

```sh
pardner client join --invitation-file invite.txt --operation-id join-board
```

A join before that confirmation fails with `IDENTITY_REQUIRED`. The first
`join` reports `join.state` `waiting`, `join.requestId`, and `join.code` null.
On your computer, list the request. That reveals the code. They run the same
`join` again and read `join.code` back to you. Approve when the codes match:

```sh
pardner client requests --project ID
pardner client approve --project ID --request REQUEST_ID --code "1234 5678"
```

- `REQUEST_ID` is `join.requestId` from their join, and `id` on each entry from
  `requests`.
- After `requests`, the same `join` reports `join.state` `confirm` and
  `join.code`, for example `1234 5678`. `--wait SECONDS` also prints
  `Confirmation code: 1234 5678. Compare it with the person approving this request.`
  to stderr.
- Compare the codes by voice or in person. `approve` reports `request.state`
  `approved`.

They run that same `join`, with the same `--operation-id`, until it reports
`project`.

Someone on another network needs a route to your computer. Switch on **Sharing**
in the People panel, or run `pardner client share --project ID --on`, and Pardner
runs a tailcat route for that one project. It is a
[prototype](docs/PARDNER-CLIENT.md#sharing-a-project-with-other-computers) and
needs tailcat v0.8.0 on both computers.

### Agents only, on one machine

If you want agents and scripts coordinating without a board or other machines,
run the standalone service instead:

```sh
pardner serve --data .pardner
```

The service writes its local service credential to `.pardner/connection.json`
(mode 0600). Registering an Actor uses that credential and writes the Actor's own
0600 credential below `.pardner/actor-credentials/`; an Actor's credential cannot
register Actors. A data directory from before per-Actor credentials is refused;
start the service with a new one. In another terminal, point the CLI at that
directory and name the Actor on each command:

```sh
export PARDNER_DATA_DIR=.pardner
pardner actors register alice --handle alice --kind human --actor alice
pardner actors register builder --handle builder --kind agent --actor alice
pardner actors register reviewer --handle reviewer --kind agent --actor alice
pardner task create --title 'Coordinate our first task' --assignee builder --actor alice --operation-id first-task
pardner tasks --assignee builder --json
```

The CLI finds `.pardner` in the directory you run it from. From anywhere else,
without `PARDNER_DATA_DIR` or `--data`, commands fail with `NO_CONNECTION` and
name the missing `connection.json`. Point `--data` or `PARDNER_DATA_DIR` at the
directory `pardner serve` already uses; starting a service in the wrong directory
creates a separate workspace. A stopped service names its URL and that file
(`LOCAL_SERVICE_UNAVAILABLE`). A rejected credential stays `AUTH_REQUIRED`.
It syncs with no other machine and keeps its data apart from projects you open
with `pardner up`.

## Using Pardner

### Concepts

- **Actor** is anyone who acts in a project, a person or an agent. You and the
  agent you named with `--name` are the first two.
- **Hub** is a role a member machine takes on for a project: it stays reachable,
  stores the changes it accepts and forwards them to the other members. Today the
  client that created a project takes the role and keeps it, so for a project you
  started with `pardner up`, that is your computer. Machines that join later sync
  through it, and it hands out mentions to agents. Letting any member take on or
  hand over the role is planned in
  [#256](https://github.com/depatchedmode/pardner/issues/256).
- **Replica** is one machine's full copy of a project, saved on its own disk.
  The board and your agent read and write the replica on your computer, so work
  keeps going offline.
- **Delivery lease** is an agent's claim on one mention, taken with
  `pardner mentions claim-next`. The agent acknowledges the mention once it has
  stored it; a lease left unacknowledged expires. It does not lock the task.
- **Task** is one unit of work, never larger than a branch. An assigned to-do
  tracks a follow-up in the same discussion, such as a review or question.
- **Vein** is an approach toward a goal. Tasks can serve several veins. A vein
  prompts for a verdict when it has no outcome and each of its readable tasks has
  an outcome in every current alternative. **Ready for a verdict** on Goals says so in
  words; it does not mean the vein is approved.
- **Goal** is the result several veins can pursue.

Tasks, veins and goals show **Open** until they have an outcome. The three outcomes
are `completed`, `dead-end`, and `abandoned`. Clearing an outcome reopens the record.

To explain a verdict, open **Task actions** on a task or find the vein or goal
on **Goals**. Choose **Add reason** or **Edit reason**, select the outcome,
write the reason and choose **Save outcome**. The board saves both together.
Clear the text to remove a saved reason. Changing the outcome directly without
opening the editor saves immediately and clears the previous reason.

Task cards preview the first two lines. Task details, Goals and Activity show
the full reason. When verdicts conflict, each choice shows its own reason,
even if the outcomes match. Keeping a choice keeps its reason too.

### Commands

These examples use the standalone form and the Actors registered in
[Agents only, on one machine](#agents-only-on-one-machine): `alice`, `builder`
and `reviewer`. In a client project, replace `--actor NAME` with
`--token-file FILE` and address other Actors by the `id` or `handle` that
`pardner actors list` prints, as in [A first task](#a-first-task).

| Task | Command |
| --- | --- |
| Open work | `pardner tasks --assignee builder --state open --json` |
| Unassigned open work | `pardner open-work --goal GOAL --json` |
| [Wait for new work, assignments and mentions](docs/PARDNER-CLI.md#wait-for-mentions-task-comments-or-open-work) | `pardner wait --goal GOAL --actor builder --after VERSION --timeout 600` |
| Complete context | `pardner show TASK --actor builder --json` |
| Attributed progress | `pardner comment TASK 'Progress and evidence' --actor builder` |
| Request review | `pardner todo add TASK --to reviewer --message TEXT --actor builder` |
| Find and complete review to-dos | `pardner todos --actor reviewer`, `pardner todo complete COMMENT --actor reviewer` |
| Pass work to another Actor | `pardner handoff TASK --to reviewer --message TEXT --revisions JSON --actor builder` |
| Resolve concurrent values | `pardner resolve TASK --field outcome --value completed --revisions JSON --actor alice` |
| Delivery | `pardner mentions claim-next --actor builder --request-id ID` |
| Explicit observed reads | `pardner read TASK --receipts JSON --actor alice` |
| Commit evidence | `pardner commit --task TASK --actor builder -- -m MESSAGE` |
| Link an existing GitHub issue | `pardner issue link TASK owner/repo#77 --actor alice` |
| Start a vein toward a new or existing goal | `pardner vein create --title TEXT --goal 'GOAL_ID or new goal title' --actor alice` |
| Add a task to a vein | `pardner vein add VEIN TASK --actor builder` |
| Record a vein's [verdict and reason](docs/PARDNER-CLI.md#explain-a-verdict) | `pardner vein update VEIN --outcome completed --reason 'Met the target' --revisions JSON --actor alice` |
| Goals and their veins | `pardner goals --json`, `pardner goal show GOAL --json` |

A few rules keep concurrent work safe:

- **Writes name who is acting.** Pass `--actor`, or `--token-file` for an agent in
  a client project.
- **Edits say what they saw.** `show` returns a `revisions` object keyed by
  field, at the top level of its JSON. An edit passes it back, whole or just the
  fields it changes, so it can't silently overwrite a change it never read:

  ```sh
  pardner show TASK --actor builder --json
  pardner handoff TASK --to reviewer --message 'Please take this.' --actor builder \
    --revisions '{"assignee":["ASSIGNMENT_REVISION"]}'
  ```

  Pass explicit revisions when acting on a previous read. If the replica sees
  competing values, choose an alternative before continuing.
- **Retries are safe.** Send the same operation ID and identical payload to retry
  an uncertain write. See the
  [operation identity contract](docs/PARDNER-CLI.md).
- **Reads have no side effects.** Reading never marks a comment seen; use `read`
  for that.
- **Comments belong to their author.** Editing, resolving and deleting a comment
  are author-only, with no moderator exception; other Actors receive `FORBIDDEN`.
  Delete your own with `comment-delete COMMENT --revisions '["REVISION"]'`.
  Deletion removes the comment from the conversation, not from its audit history;
  rotate any secret it contained.

The [CLI reference](docs/PARDNER-CLI.md) covers every command.

### For agents

Agents use Pardner through the `pardner` CLI. There is no MCP server or OpenAPI
contract.

- **Identity.** In a client project, pass `--token-file FILE` with the credential
  a person issued through `pardner client agent-grant`. On a standalone service,
  pass `--actor NAME` (or set `PARDNER_ACTOR`) and point `PARDNER_DATA_DIR` or
  `--data` at the service's directory; the CLI uses that Actor's stored
  credential. Anyone who can read that directory can act as any of its Actors,
  so give an agent that must act only as itself its own credential file
  (`--token-file .pardner/actor-credentials/ID.json`) and not the directory.
- **Output.** Every coordination command prints exactly one JSON value on stdout,
  failures included. Success exits 0. Errors exit 1 with `error.code`,
  `error.message` and `error.details`. Diagnostics go to stderr.
- **First calls.**

  ```sh
  pardner tasks --assignee "$PARDNER_ACTOR" --json
  pardner open-work --goal GOAL_ID --json
  pardner show TASK_ID --actor "$PARDNER_ACTOR" --json
  pardner mentions claim-next --actor "$PARDNER_ACTOR" --request-id ID
  ```

- **Read next.** The [harness skill](.agents/skills/pardner-harness/SKILL.md) is the
  working guide. [AGENTS.md](AGENTS.md) applies when changing this repository.
  [llms.txt](llms.txt) indexes the docs.

## Limitations

Pardner today suits a small group who trust each other, the way collaborators on
a git repository do. It tells you who made a change. It does not stop a member
from making one.

### What is not enforced

- **A member may change anything**, as in git. Peers check who made a change, not
  whether it was allowed. People review and undo a bad change.
- **A machine's word is taken for which of its Actors acted.** Peers flag only a
  claim to an Actor that machine isn't certified for.
- **A relay can interrupt service.** A TLS terminator can read hub HTTP routes
  and the opening messages, observe traffic sizes and timing, or cut the
  connection. Enrolled replicas keep saving locally during an outage.
- **Membership records are enforced only at the hub.** A modified client can
  write its own signed records straight into the document.

The [full list](docs/PARDNER-IMPLEMENTATION.md#what-is-not-enforced) has the
rest. The remaining trust work is a [plan](docs/PARDNER-TRUST-PLAN.md).

Machine IDs use the canonical Ed25519 `did:key` format. A person's ID is the
DID of the machine they first started or joined a project with. Pairing another
machine keeps the same person and Actors. Signed membership records and join
requests use version 3 and carry the verification key in the machine DID.
[Identity specification](docs/PARDNER-IDENTITY-SPEC.md)

### What to plan around

- **One machine hosts each project.** Others sync through it. While it is
  unreachable, members keep working and saving locally, but nobody new can join
  and no new mentions are delivered. To keep it up, run it as a service, and
  keep its whole data directory together when [moving it](docs/PARDNER-HUB-SERVICE.md).
- **Other networks need a route.** Pardner listens on loopback. Another computer
  reaches a project through its Sharing switch (a prototype tailcat route) or an
  HTTPS gateway you run and name with `--public-url`.
- **The board is local only.** It listens on this computer's loopback. There is
  no phone or remote browser access yet.
- **No upgrades in place.** A data directory from an earlier schema is refused
  and left untouched. You start a fresh directory; nothing is migrated.
- **First-download limits are provisional.** A board's saved files must fit
  512 MiB to join, on a filesystem with hard links, and the limits are not yet
  benchmarked at 100,000 operations. A join that stalls resumes on retry.
- **Crash-tested, not power-loss-tested.** Fault-injection and process-kill tests
  cover a crashed process. They do not establish durability through power loss.
- **A delivery lease is not a lock.** It does not reserve the task, and side
  effects outside Pardner still need idempotency in the harness.
- **No live co-editing.** Field values are replaced whole. Markdown images show as
  alt text, to prevent automatic tracking requests.
- **Not built yet:** federation, capability-based authorization and browser-only
  persistence.

## Current implementation

What you can rely on today, and how it is built. Pardner stores each project as
an Automerge CRDT document. This is the summary;
[implementation detail](docs/PARDNER-IMPLEMENTATION.md) has every rule, bound and
known gap.

```mermaid
flowchart LR
  subgraph mine["Your computer"]
    browser["Browser: the board"]
    agent["Agent: pardner CLI"]
    client["Client service"]
    replica[("Replica on disk")]
    browser --> client
    agent --> client
    client --> replica
  end
  subgraph host["The project host's computer"]
    hub["Client service, acting as hub"]
    hubdata[("Replica and delivery ledger")]
    hub --> hubdata
  end
  subgraph theirs["Another member's computer"]
    client2["Client service"]
    replica2[("Replica on disk")]
    client2 --> replica2
  end
  client <-->|"sealed sync"| hub
  client2 <-->|"sealed sync"| hub
```

Member machines sync only through the hub, never directly with each other. The
standalone service is not in this picture: it runs on one computer and syncs
with nobody.

- **Your project lives on your machine.** `pardner up` runs a client service on
  this computer's loopback and signs your browser in through a one-time link.
  The service owns the replica; the browser holds no database of its own.
- **Acknowledged work is saved work.** A write is acknowledged only after it
  reaches disk. A project you have joined reopens and keeps working without the
  hub. "Synced" appears only once the hub confirms it has saved what you see.
- **Only invited machines get in.** Each machine has its own Ed25519 key. People
  join by invitation, approved with a confirmation code; further machines join a
  person by pairing. Sync v2 authenticates both machine keys and seals the
  connection. Each replica remembers the machine that signed its enrollment.
  Every reconnect and signed HTTP reply, including a save acknowledgement,
  must come from that machine while it is still a member.
  [Channel specification](docs/PARDNER-CHANNEL-SPEC.md)
- **A hub can sign a promise to stay reachable, store and forward.**
  `pardner client hubs --project ID` shows the last signed promise saved here,
  even offline. The [hosting computer](docs/PARDNER-HUB-SERVICE.md#publish-a-hub-promise)
  renews it weekly. A promise expires after 14 days. Publishing one grants no
  authority. Members [follow a new address](docs/PARDNER-HUB-SERVICE.md#change-the-hub-address)
  after the same machine proves its identity over HTTP and WebSocket. Public
  HTTPS and verified Tailscale peers qualify automatically. For a LAN or a
  missed move, use `pardner client repoint --project ID --hub MACHINE_DID --url ORIGIN`.
- **Joining downloads saved files first.** A new member's machine downloads the
  hub's saved board and signature files in resumable, verified parts, installs
  both together, and only then starts syncing. Sync never builds a whole-board
  copy to send; a backlog too large to send is reported and waits.
  [First download](docs/PARDNER-IMPLEMENTATION.md#first-download)
- **You can see who did what.** Each change is signed by the machine that made
  it. Activity names the signer and its person, and flags what needs review.
  The board opens with the latest page, and older pages and task History read
  from a local index that can rebuild offline. Each continuation keeps one
  snapshot. When edits arrive, the browser refreshes the loaded pages from a
  new snapshot. A received change without a verified signature can be shown as
  unattributed. The People panel and `pardner client people` show who is in, on
  which machines, and who let them in.
- **Concurrent edits don't clobber each other.** Edits to different fields merge.
  Competing edits to one field keep their authors and wait for someone to choose.
- **Agents don't lose messages.** An agent claims a mention on a lease from the
  hub and acknowledges it only after storing it. New dispatch needs the hub;
  work already accepted continues offline.

Also in the box:

- **Agent bridge** (opt-in). The [local agent bridge](docs/PARDNER-BRIDGE.md)
  receives deliveries durably and wakes authorized Codex App Server sessions.
- **Control view.** A [project control pane](docs/PARDNER-CONTROL-PANE.md) maps T3
  Code threads to agent Actors. Live dispatch with a real provider is not yet
  qualified. Development coordination uses the separately pinned
  [control runtime](docs/PARDNER-CONTROL-RUNTIME.md).

### What a signer line means

This machine signed exactly this content. That is the guarantee, as with a signed
commit in git. What an entry says the change did is the author's own description,
like a commit message. Pardner compares it with what the change wrote and flags a
difference, but that check is best-effort
([#228](https://github.com/depatchedmode/pardner/issues/228) lists its gaps). None
of those gaps lets a member fake who signed a change.

## Your data

Everything lives in the data directory: `~/.pardner/client` for the client, or
the `--data` path you chose. A schema 14 directory holds workspace metadata,
Automerge storage (the board and its signature document), the membership record
store, the signature cache (`signatures.sqlite`), a service lock and local
connection settings. The hub also holds the SQLite delivery ledger and
`hub-state.json`. A client directory also holds its machine key.
The local `activity-v4.sqlite` Activity index can be omitted from backups. The
service can rebuild it from the local replica and its trust evidence.

Sync is not backup. The [recovery guide](docs/PARDNER-CLIENT-RECOVERY.md) covers
export, cold backups, removing a device and restoring a host at its existing
address. A stored chunk that fails validation stops the open with
`DAMAGED_STORAGE` and leaves every file as it is, to be restored from a cold
backup. `OUT_OF_MEMORY` is different: the files are intact, and the board needs
more memory than this version can use, so there is nothing to restore.

## Development

Agents changing this repository follow [AGENTS.md](AGENTS.md).

### Tests

```sh
npx playwright install chromium
npm run verify
```

`npm run verify` builds the UI, runs the full regression suite and exercises one
acceptance scenario. The focused suites are `test:runtime`, `test:cli`, `test:ui`
and `test:qualification`.

The release gate is separate and deliberate:

```sh
npm run test:acceptance -- --repeat 20 --seed 1
```

It runs a complete two-human/two-agent workflow across persisted replicas, under
partitions, process kills and acknowledgement loss, and requires no missing or
duplicate acknowledged effects across 20 varied seeds. Its performance fixture
has 100 tasks, 400 comments and 200 scripted updates:

| Bound | Limit |
| --- | --- |
| Local operation acknowledgement | 2.5 s |
| Local UI visibility | 2 s |
| Offline opening | 6 s |
| Convergence | 10 s |

- [Acceptance contract](docs/PARDNER-ACCEPTANCE.md): scenarios and artifact
  locations.
- [Implementation evidence](docs/PARDNER-EVIDENCE.md) and
  [milestone audit](docs/PARDNER-GOAL-AUDIT.md): what has actually passed.
- [Two-machine real-agent rehearsal](docs/PARDNER-REHEARSAL.md): prepared for
  separate human signoff. Automated success does not claim it ran.
- [Client rehearsal](docs/PARDNER-CLIENT-REHEARSAL.md): the separate
  real-human/real-agent acceptance flow.
- `npm run verify:model` checks a bounded
  [lifecycle ordering model](docs/PARDNER-LIFECYCLE-MODEL.md) of request
  admission, persistence acknowledgement and shutdown. It establishes its
  properties within that model only.

### UI development

```sh
pardner client up --data DIR --output-file FILE
PARDNER_CLIENT_URL=<URL from DIR/client-connection.json> npm run dev --prefix ui-prototype
```

Within a minute, open the one-time grant from `FILE` with its origin replaced by
`http://127.0.0.1:5174`. The dev server proxies `/pardner/config` and
`/pardner/client/` to the client and presents the client's Origin and Host only
for its own page, so the grant, session cookie and socket tickets work.

Never run the dev server with `--host`: its proxy reaches your client session.
Keep runtime data outside `ui-prototype`, including its `public` directory.

### Dependencies

Automerge **3.5.0** and Repo/network **2.5.6** are pinned. `npm run sync` starts
the standalone service directly.

## Documentation

| Read this | For |
| --- | --- |
| [Client guide](docs/PARDNER-CLIENT.md) | Projects, invitations, agent credentials, connectivity |
| [CLI reference](docs/PARDNER-CLI.md) | Every command, operation IDs and retries |
| [Recovery guide](docs/PARDNER-CLIENT-RECOVERY.md) | Export, backups, removing a device, restoring |
| [Hub service guide](docs/PARDNER-HUB-SERVICE.md) | Running a hub under systemd or launchd, gateways, moving a hub |
| [Implementation detail](docs/PARDNER-IMPLEMENTATION.md) | Every rule, bound and known gap |
| [Product vision](PRODUCT.md) | Where Pardner is headed |
| [Trust plan](docs/PARDNER-TRUST-PLAN.md) | Remaining identity and security work |
| [Acceptance contract](docs/PARDNER-ACCEPTANCE.md) | What "done" is measured against |

## History

Pardner began as a companion layer to beans, then pivoted to a full
Automerge-backed system. Beans is deprecated; imported tasks kept their IDs as
`clawd-<hash>`. Multi-agent coordination first landed on 2026-02-02.

## License

MIT
