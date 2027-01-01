# Local client onboarding preview

The client owns your local identity and a separate persisted runtime for each
project. Its browser opens through a private one-time link, so starting a project
does not require finding or pasting an API key. This is the onboarding preview
for [issue #109](https://github.com/depatchedmode/pardner/issues/109), with the
[implementation contract](PARDNER-ONBOARDING-CONTRACT.md) and original
[plan](PARDNER-ONBOARDING-PLAN.md) tracked separately.

## Start and open

Use Node 24.11.1 and a trusted checkout containing the client commands. Prepare
the root and UI dependencies, then build the UI:

```sh
npm ci
npm ci --prefix ui-prototype
npm run ui:build
```

Open Pardner with its setup agent's actual harness and name:

```sh
node bin/pardner.js up --harness openai-codex --name Alpha --managed-by T3
```

`pardner up` (or a bare `pardner`) reuses the client service already running for
its data directory. When starting a client without a login item, it runs a
detached `client serve` with the same setup flags, waits up to 15 s, and logs to
`client.log` (mode 0600) in that directory. The default is `~/.pardner/client`.
Every client command accepts `--data DIR` to select a different directory.

Commands that need a running client check for `client-connection.json`. A missing file
returns `NO_CONNECTION` and names that directory; pass `--data` for the
directory `pardner up` already uses. Starting a client in a new directory creates
a separate workspace. A saved client that does not answer is `CLIENT_NOT_RUNNING`
and names the URL in `client-connection.json`; `pardner up --data` that same
directory reopens it. `LOCAL_SERVICE_BLOCKED` means this process may not connect,
as in a sandbox. The client may be running, so nothing is started or stopped. A port that answers
but is not this client — including one that answers without both Pardner
version headers — reports `PORT_IN_USE`; nothing is stopped. Without a login
item, `pardner up --http-port PORT` starts this client on that port instead. Stop the detached
service with `pardner client stop`, which uses the operator-only shutdown route on
the loopback surface and waits until the directory is released. An agent or
supervisor can still run the service in the foreground:

```sh
node bin/pardner.js client serve --harness openai-codex --name Alpha --managed-by T3
```

On macOS, `npm run setup` offers to start the default client at login. A fresh
install leaves the first start to `up` or the next login. You can also enable
it later with `pardner client autostart on`. Add the same `--data DIR` to manage a different
directory. Each gets its own user LaunchAgent. It keeps the saved port, public
URL, device name and setup agent. An explicit `--worktree` for Git identity
suggestions carries over when the running version records that path.

`pardner client autostart status` shows the installed checkout and Node and
the current log path. Under launchd, logs move from `client.log` to
`~/Library/Logs/`. Run `on` again from a new checkout to switch. `up` warns
if the paths differ. `client stop` unloads the item until the next login or
`up`. `client autostart off` removes it and hands a running client back to
the ordinary launcher. See [the command sequence](PARDNER-CLI.md#open-the-local-ui).

`--harness` names the product the agent runs in, such as `openai-codex`,
`anthropic-claude-code` or `cursor`. Any harness ID of lowercase letters, digits
and single hyphens works if it starts with a letter and has at most 32 characters,
for example `devin`. Other IDs are refused. The person and the harness ID make the
agent's Actor ID, so a person has one agent per harness ID. The harness ID is only
a label. It does not choose a provider, and it gives the agent no access that
another harness's agent lacks. Default agent names use Codex, Claude and Cursor for
the three harnesses above, and any other harness ID as written.
Supply `--model` when the agent knows its active model. T3 is management metadata,
not an execution harness.

`up` launches a short-lived, one-time browser link without printing its
credential. The UI clears the fragment and remembers an HttpOnly session cookie.
If a platform has no supported browser launcher, `--output-file FILE` writes the
private launch URL for the local operator. Normal command output has no grant.
The local client is the only way to open a project, for people and for agents.

Confirm the profile suggested by the local Git configuration. Git name and email
are profile defaults, not proof of identity; Pardner generates the identity and
does not edit Git settings. Your person ID is the Ed25519 `did:key` of the machine you first start or join
a project with. Start a project or join one. The setup agent becomes
an Actor with the first project. Registration alone does not show it as active.

An agent is named after its owner and harness, such as “Maya’s Codex”, “Maya’s
Claude”, “Maya’s Cursor” or “Maya’s devin”, unless `--name` gives it another name. The name is
fixed when the agent first joins a project. Identities can't be renamed, so an
agent name never has to follow its owner's; if renaming is added, agent names
will keep the name they joined with. Each person has one agent per harness in a
project. A join or `client agent-grant` that gives that agent a different name
is refused with `AGENT_NAME_CONFLICT` (409), and the invitation stays usable.
Join with the agent's name, or without one, to add another computer to it.

One client can switch between projects. Each project retains its own runtime,
storage, participant identity and save/sync status. The browser has no separate
Automerge database and needs its local client service to stay available.

## Machine key and project records

The first `client serve` creates `machine-key.pem` (mode 0600), an Ed25519 key
that makes this directory one machine. `client status` reports its machine ID as
`device.machineId` and your person DID as `identity.id`. The machine DID carries
the public key. Pardner keeps the private key in the client directory and its
local runtimes.
Later starts load the same key. A key that is missing, unreadable, linked,
readable by others, or from another directory stops the client with a clear
error. Pardner never creates a replacement key for an existing directory.

**Start a project.** The client signs a `project.genesis` record that names you
as owner and certifies this machine. The project ID is derived from that record,
so the ID alone verifies it. A retried create reuses the saved genesis and gets
the same ID. An invitation pasted into **Project name** is not used as a name;
the form says to join with it instead.

**Records in the project.** The project document holds signed membership records
in a map keyed by record ID. Each project directory also has a grow-only record
store, `records.sqlite`. On load and after every document change, the project
runtime verifies new records and saves the valid ones before using them. It then
writes back any stored record the document lacks, so a deleted record still
counts and returns to other peers. A record is stored if it is this project's
genesis, or if its signature verifies under a machine key that another stored
record certifies. The membership computed from the store then decides what each
record grants, so an unauthorized record is kept but has no effect. A record from
a machine the store already holds as removed is refused (enforced from arrival).
A record that arrives together with that removal, as a whole log does for a
newly joined replica, is still stored, so an admin's earlier admissions stay.

`client show --project ID` includes the membership computed from the store,
read-only: `people`, `machines`, `agentNames`, removals, `storedRecords`, and
`notStored`. `notStored` lists records seen in the document but refused, with
the reason; it lasts until the project runtime restarts. `rejected` lists stored
records that have no effect.

Membership records now decide who is admitted, as described below: each approved
join writes a `member.add` or `machine.add`, each machine names its agents with
`agent.name`, and removals and role changes are records. Every new record enters
through one gate in the hub's project runtime, which applies the arrival rule:
a removed machine, or a signer without the role a record needs, cannot add new
records. History that arrives by sync is harvested without that check, so a new
replica keeps a removed admin's earlier admissions.

## Signed changes

Every Automerge change carries an actor ID with the first 16 bytes of the
SHA-256 of the machine's raw public key, followed by 8 random bytes drawn each
time the project's documents are loaded. The project runtime signs each change its own write path
makes (operations, the record gate, record write-backs and the board's creation)
at once with the machine key, over the project ID and the change's hash; it never
signs a change because of the actor it carries. It saves the signature
in the project's signature cache, `signatures.sqlite`, before the change can be
saved. It then writes the signature into the project's **signature document**, a
second Automerge document beside the board. Every member derives that document's
ID from the project ID, so no member can point a project at another one; the hub
creates it with the board, and the client serves only those two documents. The
signature document is saved in the background at most once a second and synced
like the board, off the acknowledgement path: a write is acknowledged once the
board is on disk. When a project runtime starts, and whenever an entry it verified
is deleted or overwritten, it writes back every signature in its cache that the
shared document lacks, its own included. A change that carries this machine's own
actor but has no signature here is unattributed, and the board and `client review`
say so: another machine may have used this computer's actor, or this computer lost
power or stopped before saving the signature.

**Checking.** Every change that arrives is applied first, as before, then
checked: its signature must verify under the machine its actor names, and that
machine must be or have been a member. Each signature this machine verifies goes
into its cache, which only grows, so an entry deleted from the shared document
does not unattribute a change here, and is written back. A change is never
refused, dropped or hidden. Each one is in one of four states:

- **Signed** by its machine, shown as that machine's person (or the agent the
  machine names) and the machine.
- **Signature pending**, while the signature may still be on its way. The hub
  waits while the machine that sent the change is disconnected, and for a second
  on a live connection after the change arrived; a member machine asks the hub,
  and waits while the hub does or while the hub holds a signature that has not
  arrived yet. Pending lasts milliseconds normally, or the length of an outage.
  The board shows nothing for the first moment and then "Signature pending". A
  change pending for more than a minute is listed under review as pending, not
  flagged, and the review never says every change is signed while one is pending.
  A connected machine that has not caught up gets five minutes at most.
- **Unattributed: relayed by** a named machine, once that wait is over and no
  valid signature exists, for example because the change was never signed or its
  signature doesn't check out. Only the machine that delivered the change is
  named: for one found in storage after a restart it says "relayer unknown". It
  becomes signed if a valid signature arrives later.
- **Made by a removed machine**, for a signed change by a machine this computer
  holds as removed that does not come before the removal in the board's history.
  Its earlier work stays signed and attributed.

A change that claims an Actor its machine is not certified for, such as another
person's Actor, is flagged too; peers take a machine's word only for which of its
own Actors acted.

**What a signer line covers.** A signer line means that machine signed exactly
the content shown. That is the guarantee, as a signed commit is in git: who signed
each change. What an entry says the change did is its author's description, like a
commit message; Pardner checks it against what the change wrote on a best-effort
basis and flags a difference, but an unflagged entry is not proven to describe its
change ([#228](https://github.com/depatchedmode/pardner/issues/228) lists the known
gaps). Activity is a log of the board's changes: each entry is derived
from one change (the operation event it made, with the key it wrote, or the
membership records it wrote), its content is what Automerge itself reads at that
key as of that change, accepted only as plain JSON, and its signer line is the
verdict for that same change. Nothing shown under a signer is read from the board's
current state. An operation's description is also checked, on a best-effort
basis: the change's writes are compared with the exact writes its event implies,
and what it says about the board then (a field's old value, say) with the board as
of its change's dependencies; any difference is flagged ("this description does not
match what the change wrote"), listed for review and said in words, with what the
entry says and what the change wrote. README lists the few values still exempt. Every peer derives the same entry from the same change, and
keeps it in the local Activity index under the change's hash, so a restart derives only
the changes that are new. A change that wrote neither one well-formed operation
event nor a membership record is listed for review as unrecognised, under its own
signer, saying what it altered; a change that wrote another change's key, or wrote
an event naming an Actor its machine is not certified for, is its own entry,
flagged. An entry a later change altered or replaced stays shown as its own change
wrote it. Until every change has been derived, for a while after a new replica first
syncs, Activity says how many changes it is still reading. Inside an entry, Actor
names and task, goal and vein titles are as they are now, shown as links or
marked with a dotted underline; times, words, values and IDs are as signed. In
Activity, the people, agents and machines in an entry's sentence link to a profile
(a machine to its owner's); in task history they are plain text. A membership
record's signer line is the record's own signature.

**What has no signer line.** The board, a task's fields, a comment's current text
and the alternatives of a conflicted field or comment are the board as it is now.
Each names the Actor the board records, and says it was changed by someone other
than that Actor when the change that wrote it, or wrote into it (inside a list of
the value included), is not that Actor's own signed, unflagged operation. The edit
form's "saved a newer …" credits the operation the field's current value names, and
says unconfirmed unless that operation's own entry is signed and unflagged. A comment
deleted later keeps its signed words in Activity; its note names who deleted it only
when the deleting change is that Actor's own signed, unflagged `comment.delete`, and
otherwise names the change's signer and points to Activity.

**Malformed data.** What a peer reads from the signature document is checked for
shape; every concurrent shard map and value is read, so no member can hide a valid
signature behind others, and the hub makes a shard that holds more than one value
into one map holding every entry. Every value stored for a change is read, and
candidates are verified in passes of at most 32 for one change, each resumed where
the last stopped, so no number of copies hides a genuine signature or holds up the
board. Candidates for a change whose signer cannot be established yet are all kept,
up to 16 (what may be genuine first), until it can. One change's data never stops a
view: an entry, row or CLI item that cannot be read fails on its own and says so; a
board record that is not a map is left out and named ("Not shown: …"), and a field
holding a value of the wrong kind is shown empty and named ("Shown empty: …"),
without changing the board; and a change time no date can show is shown as unknown
and flagged. A shard that is not a map is made again as one
with its entries kept. A failure in a background attribution task is contained,
logged and shown in the project's status as `attribution.failures`; it never stops
the project runtime.

**Where it shows.** Every Activity entry and task history entry has a signer line,
and so do `pardner activity`, `timeline`, `trace task` and `diff`, which print the
same entries.
Membership records appear in Activity under **People and machines**: admissions,
pairings, removals, role changes, agent names and profiles, each with the machine
that signed it and the time a machine wrote it to the board (labelled so: the
record's signer did not sign that time). A record whose own signature fails is
shown as an **Unverified membership record**: it says what the record claims,
credits nobody with it, names the machine that wrote it to the board, and is
listed under **Any Actor** only. Known people and machines in it link to a
profile; a name only the record proposes is highlighted and opens nothing.
Every CLI item carries its entry's flags,
its review state and each signer as data. When changes need review, the
board shows a notice with **Review changes**, which opens Activity's **Needs
review** filter. `pardner client review --project ID` lists the same changes as
text, or as data with `--json`.

**Equivocation.** Two different changes with one actor and sequence number can't
both be in a document: Automerge refuses the second, and automerge-repo then
applies nothing from any message that carries it. The machine that refuses keeps
the report on its own board with both change hashes and the machine the actor
names; other members are not promised to see it ([#336](https://github.com/depatchedmode/pardner/issues/336)).
When both changes carry
valid signatures, that machine signed both, and the board and `client review` say
so. The report is kept in the signature cache with the signatures that prove it
(a failed save is retried until it succeeds), so it survives a restart and the entries' deletion from the signature document. Board
changes from the peer that carries the conflicting change stop applying here until
that machine is removed and its copy rebuilt; every other peer keeps syncing.

**Hub acknowledgement.** A member machine's change counts as synced only when the
hub acknowledges that it has persisted the heads of both the board and the
signature document. The member asks only once every signature it made is written
into the signature document whose heads it sends, so each of its acknowledged
changes has its signature on the hub's disk too.

Current clients use registry version 6 and board schema 14. Membership records
and join requests use version 3 and carry public keys in machine DIDs. Pardner
refuses older directories and preserves their registry, keys and project data.
It can create an empty lock file when checking an older directory. Start with a
fresh `--data` directory. The client CLI also checks a running service's registry
and board schema versions before sending client commands. Use `client stop` to
stop an older running service.

## Invite and join

The project's hub is the client that created it. It is the enrollment point: it
keeps invitations and join requests in its registry and records every admission.

Open **People** on the board, then choose **Invite**. The menu offers:

- **Human:** another person joins with their own identity, their local client and
  setup agent. Only the owner or an admin can create one. The owner chooses the
  role (member or admin); an admin offers only the member role.
- **Agent:** another execution harness works for the inviting person.
- **My device:** another of the inviting person's computers links to that
  identity. The owner or an admin can also create one for another person, for
  someone who lost every computer.

An invitation holds an offer signed by the issuing machine (project, offer ID,
purpose, role or person, the hub's enrollment route, expiry) and a one-time
secret. It expires after 24 hours. The default dialog shows purpose, project,
expiry and state. **Copy invite** copies a short setup prompt and the private
invitation. The invitation stays out of the page until deliberately revealed.
The receiving agent uses a trusted onboarding-preview checkout; this flow does
not assume a published npm release. The Join form accepts either the complete
prompt or the raw invitation. Invitations from earlier Pardner versions are
refused with a request for a new one.

Human and My device invitations are used by a client on another computer, so they
need a route other computers can reach. If the hosting computer has no route,
select **Turn on Tailcat** in the invitation dialog. Select **Create invitation**
once Sharing is on. On a joined computer, invitations use the project's hub
route. Ask the host to enable a route if needed.
The CLI reports a missing route as `PUBLIC_URL_REQUIRED` and gives commands for
the host. An explicit `--public-url` also works, including a loopback relay or
test gate (see [Connectivity and recovery boundaries](#connectivity-and-recovery-boundaries)).
Agent invitations on the same computer need no external route.

During a hub outage the dialog's invitation list says it couldn't load and offers
**Retry**; it raises no alert until the person acts. Creating an invitation then
fails under the heading "The project's hub is unreachable", which explains that a
joined project's invitations are issued by its hub, the computer of the person who
started it.

### Waiting for approval

A new machine sends a join request to the hub: its new machine key, the person it
joins as, its device name and setup agent, signed by that key and keyed with the
invitation secret. The hub stores the request before anything else happens. At
most 5 requests wait on one invitation, and 20 are kept in any state. A request
expires 30 minutes after the hub stores it, or when its invitation expires,
whichever comes first. A join that cannot succeed, from a removed machine, a
removed person or someone already in the project, is refused before it takes a
place, so the invitation stays usable.

If the hub replies without signing a successful enrollment response, the
join form or approval waiting screen asks you to check the Pardner version on
both computers. The joining client keeps polling for approval of an existing
request. It saves a request ID only after verifying the reply.

Until it is approved, the joining machine receives nothing from the project. The
browser shows **Waiting for approval**; `client join` reports `{ join: { state,
requestId, code, … } }` and is run again with the same operation ID to continue.
After approval the project downloads before it opens. The browser shows
**Downloading the project** with verified parts. Until the download finishes,
`client join` fails with retryable `FIRST_DOWNLOAD_PENDING`, giving the progress
in `details.progress`; `--wait` keeps polling and prints the progress to stderr.
The copied setup prompt asks the receiving agent to let you know as soon as
the request is pending, even before there is a code. Ask the approver to open
**People** on their project board to reveal it.

**Confirmation code.** When the approver opens the request, their client adds a
fresh random nonce. Both sides then derive the same eight-digit code from the
offer, the joining machine's public key and that nonce, and each derives it
itself. The approver compares the codes face to face or by voice, ideally not over
the channel the invitation came through, and approves only on a match. Approving
with any other code is refused. If two waiting requests on one invitation show the
same code, both are rejected. A stranger holding a leaked invitation gets one
guess per approval, with probability 10⁻⁸ of matching.

**Approval.** The approving machine signs the admission: `member.add` for a new
person or `machine.add` for a new machine, holding the offer, the request and the
nonce. The hub checks expiry and single use at that moment, records the admission
and the joining machine's own agent label through its gate, and only then issues
that machine's sync credentials. The joining client then finishes on its next
retry. The invitation is used up; other waiting requests on it are rejected. An
admin on another computer approves the same way: their own machine signs, and the
hub records it.

The **People** panel (below) shows live join requests above Members, with their codes, to everyone
who may approve one: the owner and admins for new people, and the person's own
machines, the owner or an admin for a new machine. The header's **People** button
counts the requests waiting for this machine. Each request shows the name, email
and device, or, for a new machine, whose identity it joins (#155). A new person whose name or email matches
a member is flagged, in case it is that member's second computer. Pairing never
creates a second person.

The admission or pairing record the approver's machine signs embeds the joining
machine's own signed join request, which names the project, the person it joins
and a hash of the whole offer. Every peer counts the record only with that
consent, so nobody can certify a key they don't hold, and a consent given for one
invitation can't be reused for another role or purpose.

### Joining from the CLI

```sh
node bin/pardner.js client join \
  --invitation-file /path/to/private-invitation --operation-id join-shared-board
```

Start the receiving client first. For a Human invitation, confirm its own identity
before joining. My device and Agent invitations link to an existing person, so the
client must have no identity yet or that same identity. A computer linked to
someone this way holds the person ID of that person's first machine, so it can't
start a project or join another one as a new person (`IDENTITY_MISMATCH`): do that
from the first machine and pair this one, or use a fresh client directory. A
machine joining with no agent name asks the hub first, and an agent the person
already has keeps the name it was enrolled under, so the machine's signed agent
label matches the Actor. In the browser, the
identity step offers **Link this device instead**, which accepts only a My device
invitation and says whose identity this computer will be linked as before
anything is sent; Human and Agent invitations pasted there are refused before any
request. `--wait SECONDS` keeps polling and prints the code to stderr when it
appears. If a response is uncertain, retry the same operation ID and unchanged
invitation. The request and its proof are stored privately, so a retry never uses
another place on the invitation.

If no connection can be made to an invitation's loopback address, joining fails
with `INVITATION_UNREACHABLE`. The error names the address and says it belongs to
the computer that created the invitation, which is the only place it works; ask
for a new invitation from a client started with `--public-url`. Retrying cannot
help from another computer, so the error does not suggest it. A hub that answers
as down (a gateway error page or a 5xx response), or an HTTPS address that does not
answer, is a temporary outage: joining fails with `HUB_UNAVAILABLE`, and retrying
the same operation ID later is safe.

The approver lists requests, which also adds their nonce, and approves with the
code the joining person reads out:

```sh
node bin/pardner.js client requests --project ID
node bin/pardner.js client approve --project ID --request REQUEST_ID --code "1234 5678"
node bin/pardner.js client reject --project ID --request REQUEST_ID
```

### Agents

Agents run under their machine's key. On a computer that is already a member of
the project with human authority, `client agent-grant --project ID --harness ID
--name NAME --output-file FILE` enrolls that agent if it is missing (no invitation
needed), signing an `agent.name` record and submitting it through the hub's gate,
then writes its private credential file. Re-running with the same project, harness
and name returns the same Actor; a different name for an existing harness fails
with `AGENT_NAME_CONFLICT`, and a revoked agent or machine stays refused. An
agents-only machine cannot enroll a new agent this way (`FORBIDDEN`): it still
needs an Agent invitation to add another agent, though `client agent-grant` keeps
working there for any agent already enrolled on that machine. An Agent
invitation joined on a computer already in the project also works and lets you
supply extra reporting metadata (`--model`, `--managed-by`) or restore a locally
revoked agent. It becomes a separate Actor
for the same person; the original setup agent, project and persisted runtime
remain. A later `client agent-grant` or `client operation` can select that harness
with `--harness`. Selecting an unenrolled harness without `--name` fails.
Private grants include that harness's configured model and manager when known.
These are reporting defaults, not proof of the active model: agents must report
their actual current model when opening or updating a presence session.

The CLI can also issue invitations through `client invite --project ID --purpose
human|agent|device --output-file FILE --operation-id ID`. It writes the private
artifact to the chosen file and prints only the summary and file path. The same
`PUBLIC_URL_REQUIRED` refusal applies, and no file is written.

An Agent invitation used on another computer pairs that computer as a new machine
of the person, for their agents only: it is approved like a new device, and the
hub never lets it act as the person. It holds no membership authority either: it
signs only its own agents' labels, and every peer ignores any admission, pairing,
removal, leave, role change or profile it signs. If the same machine is also
paired as a full machine, it is agents-only only while every pairing of it says
so. An agent-only client cannot issue a human
browser launch; it uses its scoped agent grant to read and edit the board.

### The People panel

The header's **People** button opens a panel built from this machine's own
membership records, so it opens offline; the hub checks every action again when
it is taken. Roles decide only who may let people in or remove them: every member
may change anything on the board. The header offers **Invite someone** when you
can invite people. Pending requests appear above the member roster.

- **Members:** names and roles. Open a person to see their email, who let them
  in, and the actions available for that person. Their machines show
  **This machine**, **Hosts the project**,
  **Agents only**, and online or last seen where the hub knows it (the hub keeps
  this in memory, so it resets when the hub restarts); and their agents with the
  machines they run on. A machine's short ID tells apart machines with the same
  name; a machine paired after its person joined says who paired it.
- **Waiting to join:** join requests with the confirmation code, **Approve** and
  **Reject**, as above.
- **Membership:** leaving the project and **Removed**, which lists
  people and machines removed from the project, with who removed
  them or that the person left, distinct from offline (#175). The board's avatar
  stack no longer lists a removed person, and their profile says they were
  removed; their earlier work keeps their name. A profile's Devices list marks
  the device of a removed machine **Removed**.
- **Invitation history:** newest first, with what each was for, who issued it and when,
  its state, and who used or revoked it. It shows ten at a time, up to the newest
  fifty, refreshes while open, and offers **Revoke** for unused ones (#183). The
  Invite dialog shows the same history.

Actions appear only to people who may take them, with a short reason where one is
not available on a particular entry:

| Action | Who sees it |
|---|---|
| Invite someone (the owner chooses member or admin) | Owner and admins |
| Pair another machine | Everyone, for themselves |
| Pair a machine for someone else | Owner; admins for people who never held admin |
| Remove a machine | The person's other machines; the owner; admins for people who never held admin |
| Remove a person, invite a removed person again | Owner; admins for people who never held admin |
| Make admin / Make member | Owner |
| Edit name and email | Each person, on their own entry |
| Stop an agent here (**Stop here**) | Each person, for their own agents running on this machine |
| Leave project | Everyone but the owner |

Nobody but the owner is offered controls on the owner's entry. The machine you are
using can't remove itself, and the machine that hosts the project can't be
removed. Removing, changing a role and leaving each ask first, and say what loses
access, that past work stays attributed, that people the person let in stay, and
how to come back: a new invitation or pairing, used from a fresh client directory
(#152).

**Profile.** **Edit name and email** writes a `profile` record for the project,
signed by this machine, and keeps the new details as this computer's identity for
projects it starts or joins later. Every member's board then shows the new name.
Agent names given at enrollment, such as "Maya's Codex", do not change.

**Owner nudge.** The owner of a project with one machine sees a suggestion to pair
a second: if the owner loses every machine, nobody can remove or demote an admin
any more. Dismissed on the board, it stays in the panel until a second machine is
paired.

### Removal, roles, leaving and re-admission

`client revoke --project ID --kind member --id PERSON_ID` signs `member.remove`
(the human Actor ID a profile shows works too; an agent's ID is refused with
advice, and a refused ID leaves the operation ID free for the corrected request);
`--kind machine --id MACHINE_ID` (or the device ID a profile lists) signs
`machine.remove`. The owner removes anyone but the owner; an admin removes members
who never held admin; a person's other machine removes one of their machines. A
machine cannot remove itself. `client role --project ID --person PERSON_ID --role
admin|member` is the owner's alone; each change names the role record it replaces.
People an admin admitted stay when that admin is removed or demoted.

**Leaving.** `client leave --project ID` (or **Leave project** under **Membership**) signs
`member.remove` for this machine's own person. All of the person's machines lose
access, as with any removal, and the people they let in stay. The owner can't
leave, and an agents-only machine can't leave on its person's behalf.

Removal ends the machine's sessions at the hub at once: its sync socket closes,
its signed HTTP sessions are dropped, its presence ends, its open invitations are
revoked, and the hub refuses its handshake, its requests and new records. A removed
computer keeps its local data and export. It learns of the removal when it
verifies and saves the records, either through a sealed notice or on a later
connection. Further local writes then fail, including after restart.

**What the removed computer shows (#154).** The replica derives who removed it
and whether its person left from the signed records. The hub can disclose the
proof once the requesting machine has proved its key. The hub answers every handshake alike until then,
so anyone presenting a key without its private key gets the same failure whether
that key belongs to a member, a removed machine or nobody. The project then stays listed in
`removedProjects` (`client list`, and the browser's project switcher), and the
browser shows **You were removed from “…”**, **This computer was removed from
“…”** or **You left “…”**, with who removed it, what that means, how to come back
and the export command. It never shows the signed-out screen for a removal, and it
offers no Retry: removal is permanent for that machine and person.

**When the hub reports a removal this computer declines (#317).** The hub can
report this machine removed with records that this computer's record store
refuses. For example, the removal may be signed by an admin this
computer already holds as removed, which the arrival rule refuses
([trust design](PARDNER-TRUST-DESIGN.md), "Stale signers"). This computer then
stays a member by its own records; the hub's word is not proof. `pardner status`
shows `removalDeclined` with when the disagreement began (`since`), how many
times the hub has offered such records (`offers`), why this computer's store
refused them (`reason`) and when it asks the hub again (`nextCheckAt`). This is
separate from a removal (`hubRefusal` with code `REVOKED` and proof
`verified`), from an unreachable hub (`syncError`) and from a local storage
failure (`storageError`).

In this state you can keep working on this computer. Operations are
acknowledged once they are saved here, the board reopens after a restart, and
export keeps this copy's work. You cannot sync: the hub serves this machine
nothing, so other members don't see your changes and `syncPending` stays true.
Nothing on this computer can make the hub serve it. Ask the project's owner or an
admin why the hub holds the removal; if it stands, join again from a fresh client
directory, as after any removal.

While the disagreement lasts, this computer asks the hub again only over its sync
socket: after one second, then two, four and so on, at most once every 64
seconds. The persistence acknowledgement and other signed requests to the hub
wait. It asks at once when its own membership records change, and resumes normal
sync as soon as the hub serves it again. If the hub later offers records this
computer accepts, it treats the machine as removed at once.

**When the hub sends more membership records than this version accepts
(#316).** Each time this computer connects, the hub sends the membership
records this computer lacks with its welcome (#421), or those that prove a
removal with a removal notice. A computer that is joining gets them all. This
computer checks at most 4,000 records and 16 MiB of them in one session. Larger
proofs are refused before any record is checked or saved.

Taking a welcome holds up this computer's local service. On the sync socket,
checking the records, saving them and checking the saved set run as one
uninterrupted step. An operation that arrives meanwhile waits until the step
ends, then is saved and acknowledged as usual, late by whatever remained of the
step. A welcome over the HTTP session that the persistence acknowledgement
uses is checked but not saved, so it holds the service for the first check
alone. While it runs, the service remembers which records it has already
checked, so the step checks the signatures of new records only, and it
evaluates the membership once. The first check after the service starts reads
every saved record again, at about what a joining computer pays.

Measured with `scripts/measure-membership-proofs.js` on one test machine, two
runs each, for a history mixing people, devices, agents and removals and for
one where each machine was paired from the one before: at 4,000 records the
socket step took 314 to 466 ms for a member lacking one record and 997 to
1,716 ms for a joining computer. In one run on the same machine without
remembering checked records and evaluating once, it took 1,694 to 2,278 ms and
2,383 to 3,649 ms. At 5,000 records a joining computer took 1,378 to 3,380 ms;
one of four runs passed the 2.5 s within which Pardner aims to acknowledge a
local operation. At 16 MiB, 278 records each as large as a record may be took
329 to 383 ms for a member lacking one record and 730 to 817 ms for a joining
computer. 16 MiB holds 9,586 pairings of 1,750 bytes, the size measured above,
so for such a history the record count is reached first.

`pardner status` shows `proofTooLarge` with when it began (`since`), which
limit was passed (`exceeds`, `records` or `bytes`), the limits (`limits`) and
when this computer asks the hub again (`nextCheckAt`). This is not a removal,
an unreachable hub or a storage failure. You can keep working on this computer:
operations are acknowledged once saved here, the board reopens after a restart,
and export keeps this copy's work. It does not sync, and `syncPending` stays
true. As for a declined removal, only the sync socket asks the hub again, after
one second, then two, four and so on, at most once every 64 seconds; the
persistence acknowledgement and other signed requests wait. A welcome within
the limits clears `proofTooLarge` and sync resumes. A computer joining such a
project stops with `PROOF_TOO_LARGE`.

A project's records only grow: every admission, pairing, profile, agent name
and removal stays. When a legitimate history passes 4,000 records, no new
computer can join that project, and nothing on any computer or the hub can
shrink the history. A computer that already belongs keeps syncing, unless the
records it must be sent pass the limit themselves, or its version or the hub's
predates #421. It names at most 8,000 records it holds and is sent the rest
again, so past 12,000 records it stops syncing too. A hub restored from a backup cannot catch up from such a
computer by itself, because it asks for the whole list; its operator resumes it
by hand. Keep each copy's work with export. A later version could raise
the limit by checking records without blocking local work.

A paired machine has its own machine DID and acts for the existing person DID.
If the first machine is lost or removed, other paired machines keep that
person's project membership and Actors. Outside Pardner, whoever has the first
machine's private key can still use its DID. A Human invitation after the loss
of the only machine gives the returning person a new DID and new Actors. If
the person still belongs to the project, an authorized Device invitation can
instead pair a replacement with their existing DID.

Removals are permanent for that machine key and person ID. A key that was ever
certified for two different people is removed too. A removed machine
returns as a new machine: start Pardner with a fresh `--data` directory on that
computer and pair it. A removed person returns through a new Human invitation from
a fresh client directory, and is admitted as a new person with a new person ID.
The board and `client show` then list the new person; the old person stays in
`removedPeople`, and their earlier work stays attributed to the old Actor. Joining
from the removed directory is refused with this advice before it takes a place on
the invitation.

`client revoke --kind agent --id ACTOR_ID` revokes one of this machine's own agents:
its grants and sessions here end. It writes no record. Joining a new Agent
invitation on this machine restores it.

The CLI issues invitations with `client invite --project ID --purpose
human|agent|device --output-file FILE --operation-id ID`, with `--role admin|member`
for a Human invitation and `--person PERSON_ID` for pairing someone else's
machine. It writes the private artifact to the chosen file and prints only the
summary and file path.

After creating a project, Pardner suggests pairing a second machine: if the owner
loses every machine, nobody can remove or demote admins any more.

`client people --project ID` prints the panel's facts as text: each person with
their role, who let them in, machines (with the final six characters of each machine DID and online or last seen),
agents and person ID, then removed entries. `--json` prints the same view as data.
`client invites --project ID [--limit N] [--offset N]` lists invitations newest
first, `client revoke-invite --project ID --invite INVITE_ID` revokes one, and
`client profile --project ID --name NAME --email EMAIL` edits this person's
profile.

## Sharing a project with other computers

This is a prototype of [#251](https://github.com/depatchedmode/pardner/issues/251):
Pardner runs a [tailcat](https://github.com/tailscale/tailcat) route itself, so
two computers on unrelated networks need no public address, tunnel account or
`--public-url`. Both computers need tailcat **v0.8.0** installed (`brew install
tailcat` on macOS); Pardner refuses any other version, because tailcat promises
no stable command line or wire format.

**The switch.** Sharing is per project and off by default. Enable it from the
invitation dialog when the project needs a route. Select **Tailcat on** in the
board header to turn off Tailcat sharing for that project. **Project status**
shows connected computers and sync status. The CLI can also manage sharing.

```sh
node bin/pardner.js client share --project ID --on    # or --off; with neither flag it reports the state
```

Only a person on the hosting computer can switch it; an agent credential and a
joined computer are refused. The setting survives a restart.

**What on does.** The hub's client opens a second loopback listener and starts
`tailcat serve` for that one port. The listener passes only `POST
/pardner/client/v1/enroll` for invitations to a shared project, and the machine
routes under `/pardner/client/v1/replica/<shared project>/`, including the sync
socket. Everything else answers 404 there: the board, the operator and browser
API, and every project that is not shared, whatever credential is presented. It
refuses a request that carries an `Origin`, an escaped or repeated path
separator, or a host other than the advertised one. Joining and syncing are
authenticated exactly as before, by the invitation and confirmation code and by
the machine handshake.

**What an invitation carries.** While a project is shared, its invitations name
`http://127.0.0.1:<port>` as the hub and carry the tailcat address beside the
signed offer. The joining client starts `tailcat forward` itself, bound to its
own loopback on that port, before it dials, and keeps it running across restarts.
Nobody runs tailcat by hand. The setup prompt tells a computer without Pardner
which commit to check out and to install tailcat. A tailcat address is a bearer
secret for reaching the shared listener: it is kept in the invitation and the two
private client registries, and is never shown in the board, a status, a log or an
error.

**What off does.** The hub removes the project from the route and closes its
machines' sync sockets; when no project is shared it stops tailcat and closes the
listener. Joined computers keep saving locally and show the hub as unreachable.
Switch it on again and they reconnect, normally within about 20 seconds: a
running `tailcat forward` does not find a restarted server by itself, so each
joined client checks its end every 8 seconds and replaces a forward nothing
answers through. During a long outage it checks less often, at worst once a
minute, so reconnecting can then take up to two minutes.

**Outage.** The route needs each computer's network and, to connect and when no
direct path exists, Tailscale's public DERP relays, which carry no uptime
commitment. Without the route a shared project behaves as in any hub outage:
enrolled computers reopen and save locally, and joining and new deliveries wait.
An existing `--public-url` route keeps working beside it. On a joined computer,
**Project status** shows the connection to the host and when the board last synced.
Pardner retries automatically. If the route stays down, ask the person hosting
the project to check the Tailcat control in their board header.

**Not in this prototype.** The route is outside the signed offer, so nothing
binds an invitation to its route beyond the port the offer names. There is no
key rotation and no tailcat allow-list by client key: an address-holder reaches
the shared listener and is stopped there by the invitation secret and the
machine handshake. The address a hub hands out stays the same until its
`tailcat/share.private.json` is deleted, which strands the computers that joined
through it. One sharing port per client is advertised to every project it shares;
a joining computer on which that port is taken cannot join. A joined computer
keeps its forward after it leaves or is removed, until its client directory is
discarded. Direct sync between
joined computers ([#200](https://github.com/depatchedmode/pardner/issues/200))
is unchanged: they still sync only through the hub. It has been exercised on one
computer with two clients over a real tailcat route, not yet between two
computers on separate networks.

## Actors and presence

The authenticated session determines the author. Assignment and board filters
do not change who is acting. An agent can obtain a project-bound API credential
through the local operator's `client agent-grant --project ID --output-file FILE`
(`--name NAME` checks that the agent has that name; passing both `--harness ID`
and `--name NAME` enrolls a missing agent on a member machine with human authority
before writing the credential — an agents-only machine needs an Agent invitation
for a new agent).
Keep that file private; it is distinct from the operator credential and native
replica admission. Coordination commands use it with `pardner --token-file FILE
task create …` (or `mentions pending`, `show`, …): the token stays out of
arguments, the file's `apiBase` says which client and project to call, and the
agent is the author. If the client is not running at that URL, the
command says so and to open it with `pardner up`; if the client refuses the
grant, it says to ask for a new one with `client agent-grant`. The [API contract](PARDNER-ONBOARDING-CONTRACT.md#browserserver-contract)
documents operation, session, report and end routes.

The same file reports the agent's presence:

```sh
pardner presence start --model claude-opus-5-5 --managed-by T3 --token-file agent.json
pardner presence report SESSION --seq 1 --state active --task TASK --token-file agent.json
pardner presence report SESSION --seq 2 --state idle --token-file agent.json
pardner presence end SESSION --token-file agent.json
```

`start` returns a `sessionId` and `ttlMs`; the agent shows as idle. Each report
needs a higher `--seq` and renews the session for another `ttlMs` (45 seconds);
`--task` takes comma-separated focus task IDs. A session that is not renewed in
time lapses, the agent shows as offline, and reporting on it fails with
`SESSION_EXPIRED` until `start` opens a new one. The session routes sit beside
the credential's `apiBase`, not under it: for `apiBase`
`…/pardner/client/v1/projects/ID/api` they are `…/pardner/client/v1/projects/ID/sessions`.
A presence session shows only what the agent reports; it grants nothing the
credential does not already allow.

Hover over a board avatar to preview its name, kind and presence. Selecting a
board avatar opens **People**, where each member’s expanded row links to their
profile and their agents’ profiles.
Active means connected and reporting activity; idle means connected without
current activity; offline means no live session observed. Focus markers come
from explicit reports. Profiles show Git details, the human relationship,
devices, harness and reported per-session models. A saved edit synchronizes;
unsaved typing stays local to its draft.

New task, task edit, comment, handoff and to-do drafts stay in this browser tab,
per project and task, until they are sent or discarded. They survive closing the
panel, opening another task, switching projects and reloading, and a form that
reopens on one says **Restored your unsaved draft**. Escape in a field that holds
text keeps the panel open and says so. If the tab's storage refuses a draft, for
example because it is full, a warning says the latest draft couldn't be kept on
this device: it stays while the page is open, but a reload or project switch
loses it.

Pardner supplies the coordination surface. Starting, choosing or waking an AI
agent remains the responsibility of its external app or harness.

## Connectivity and recovery boundaries

Local client HTTP listens on numeric loopback. Other machines need an explicitly
configured reachable HTTPS gateway, supplied with `client serve --public-url`.
Plain HTTP is accepted there only for a loopback origin (`http://127.0.0.1:<port>`
or `http://localhost:<port>`), such as a relay on the same machine or the
acceptance network gate; any other origin must be HTTPS. An invitation
containing a loopback address works only on the originating machine, which is
why Human and My device invitations need `--public-url`. The option does not provision a relay, publish the client or establish
network reachability. Keep the browser/operator surface private and route only
the intended enrollment and authenticated replica endpoints.

Phone access is not currently offered: the board is served only on this
computer's loopback. It is planned through the hub over HTTPS.

A reachable private network can provide a direct route to the project authority;
an HTTPS relay can connect unrelated networks, and so can the managed tailcat
route of a [shared project](#sharing-a-project-with-other-computers), which does
its own NAT traversal. Automatic discovery and arbitrary peer mesh are not
implemented. The protocol retains the
existing hub/WebSocket synchronization path. See the plan's
[connectivity decisions](PARDNER-ONBOARDING-PLAN.md#connectivity-outage-and-recovery).

Enrolled clients retain local work during a hub outage. New enrollment and
delivery leases need the authority. Remote presence becomes unavailable. A page
opens the board without waiting for the hub's answer, even from one that is
asleep: it shows the saved people list and records, and the client asks the hub
in the background. When the answer arrives, the page updates who is here and the
names of people and computers. If the hub refuses, the page says so instead of
showing the board. A hub that was away when the board opened, and refuses once it
is back, leaves the board open with that error above it. A page that got no
answer asks again three times in the next four seconds or so, so it soon hears
from a hub that has just woken. It takes about three seconds to find that a
hub is silent, and a page waits no longer than that for a people list that is
still arriving. Until then several open tabs can still fill the few connections a
browser allows, and hold up a reload or a save for that long. A command asks once, so it waits longer for
the hub than a page does. Local
save acknowledgement follows the existing disk barrier; synchronization requires
the hub's acknowledgement. An outage is any failure that is not an explicit hub
decision: an unreachable address, a gateway error page, a non-JSON body or a hub
5xx (including `SERVICE_STOPPING` and a restored hub's `HUB_WAITING`) all count.
Only the hub saying this machine was removed (`REVOKED`) revokes local membership;
an authentication failure, or a hub that does not know this machine, does not.

Before a local save, the client checks its own machine's membership in its record
store: the machine must be a current member, and the writing Actor one its records
let it act as (its person unless it is agents-only, or an agent it named). Nothing
is asked of the hub, so a save never waits on it and an enrolled member keeps
saving through an outage. Issuing an agent credential (`agent-grant`) uses the same
local check. A removal takes effect locally when this machine holds the proof.
The hub stops syncing with it from the moment the hub applies the removal.

The replica opens a v2 sync channel and checks the hub's membership in the
project the invitation named. The handshake binds the project, roles, both
machine IDs, fresh keys and the advertised route. Sync uses protected frames.
Short HTTP sessions sign their requests and answers. Enrollment verifies signed
HTTP answers and then the first sealed welcome before it saves the project in
the registry. The replica keeps the enrollment signer's machine ID alongside
the route. If another member answers there, sync stops and edits stay saved
locally until the original hub returns. The client gives its machine key to its
own project runtimes over their IPC channel only. The hub accepts the handshake only
on routes it advertised: its loopback address and each `--public-url` it has given
to an enrolled machine. Two live sync sessions for one machine (a copied directory
running beside its original) are reported in the hub's project status and status
line; they are not refused.

A project runtime that fails
to start is reported as `LOCAL_SERVICE_UNAVAILABLE` and is not restarted again
for 5 s, so polling cannot fork it repeatedly; a runtime that crashes after
starting is restarted on the next authenticated request. Other machines' requests
never wake a runtime (their first message, the handshake's hello, is not yet
authenticated), so the client restarts a hosted project's runtime by itself after
the same 5 s, and other machines see an outage until then. Native replicas remain
trusted full document writers, so API author binding is not a signature on
arbitrary synchronized changes.
Revocation cannot erase an offline device's already received data.

Keep the complete private client directory for recovery: registry and sidecars,
the machine key, project directories with their record stores, metadata,
credentials and delivery state. A backup holding the machine key is a credential. Stop the client
before a cold backup and keep only one restored copy active. Synchronization is
not a backup. External files referenced by tasks need their own backup. Data
written by the removed `pardner serve` is refused and left as it is; use a fresh
client directory.
Use the [client recovery procedures](PARDNER-CLIENT-RECOVERY.md) for private
content export, complete cold backup/restoration, owned-device revocation and
authority replacement at the same address. Qualification and real-agent rehearsal
remain separate evidence. Process-crash checks do not establish power-loss durability.
