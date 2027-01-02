# Client onboarding and presence

The [implementation contract](../../../../docs/PARDNER-ONBOARDING-CONTRACT.md)
records the intended client experience. Read implementation and tests before
claiming an entry point is available; the contract alone is not evidence.

## Ephemeral presence

Run `node --test test/client-presence.test.js` with pinned Node 24.11.1.
The focused suite uses an injected monotonic clock to exercise session
registration as idle, explicit active reports, expiry without resurrection,
bounded activity leases, and identity checks on report/end. Duplicate reports
do not extend a lease. Changed or older replays fail without renewing activity.

Two sessions for one Actor on different devices aggregate into one participant,
with separate reported models and a union of focused task IDs. Snapshots are
project-scoped and omit private principal IDs. An Actor absent from a live
snapshot is offline; the persistent Actor record remains independent.

A report looks up only the tasks it names. The suite compares those answers
with the whole board view over generated concurrent, damaged and reopened
histories, and drives accepted and refused focus lists through one real client,
including a project runtime that died or cannot start.

These assertions establish the module's behavior. They do not establish HTTP
authentication, cross-replica presence, real agent activity, browser focus,
transport reachability, or rendering. Those paths require real client API and
browser exercises. Registration is not evidence that an agent is doing work.

`test/client-cli.test.js` drives agent presence through the real client API with
`pardner presence start|report|end --token-file` on an `agent-grant` file,
swapping in a `ClientPresence` with an injected clock: start shows idle, an active report shows focus, an idle report
stays visible while renewed, and an unrenewed session lapses to offline and
refuses renewal with `SESSION_EXPIRED`.

## Sharing over a managed route

Run `node --test test/client-share.test.js`. It drives two real clients with a
stand-in tunnel (`support/fake-tunnel.js`, a TCP relay between loopback ports),
and establishes the switch, what the shared listener refuses (the operator and
browser API, the board, projects that are not shared, escaped paths, a wrong
host), joining and syncing through the route, sharing off and on, restart on
both sides, and replacement of a forward nothing answers through.
`test/people-panel-ui.test.js` covers the switch in the People panel.

None of this starts tailcat. A change to `lib/tailcat.js` or to how its
processes are started, stopped or replaced needs a real exercise: two client
directories on one computer, `client share --on`, an invitation joined and
approved, a task and a comment crossing in each direction, `--off` and `--on`
again, and `pgrep tailcat` empty after both clients stop. That exercise still
shares one network; two computers on separate networks are a separate rehearsal.

## Integrated flow evidence

The [recovery guide](../../../../docs/PARDNER-CLIENT-RECOVERY.md) is exercised by
`test/client-recovery.test.js`: fresh-directory cold restores preserve identity,
project isolation, retry history, invitations and delivery acknowledgements;
an owned device can revoke another, with retained content export restricted to
the local operator. A readable export is not a replica/credential backup. Keep
the [real-agent rehearsal](../../../../docs/PARDNER-CLIENT-REHEARSAL.md) separate
from these automated fixtures and preserve human signoff as a distinct outcome.

Run `node --test test/client-registry.test.js test/client-onboarding.test.js
test/client-cli.test.js test/client-recovery.test.js test/client-shutdown.test.js
test/onboarding-flow.test.js` for the service/CLI paths.
The real two-client fixtures cover enrollment, private bootstrap, actor binding,
recipient proof, member invitations, device identity, remote presence, revocation
and replay. `onboarding-flow` uses browser cookies across project switching,
authority outage, offline client restart and reconnection; it also redeems the
short setup prompt. `client-onboarding` additionally covers admission ordering
(a rejected attempt leaves the invitation unbound; revocation during enrollment
wins; an unauthenticated upgrade cannot wake a runtime; an enrollment call that
proves neither the invitation nor a recipient proof gets an unsigned `{code,
error}` with no genesis, per the stage table in
[the channel spec](../../../../docs/PARDNER-CHANNEL-SPEC.md#enrollment-replies-by-stage)), outage classification
(an HTML 502 gateway page and a hub `SERVICE_STOPPING` 503 keep local saves
working while an explicit `AUTH_REQUIRED` revokes), boundary normalisation of
agent/device metadata, an aborted WebSocket handshake leaking no upstream
socket, and the start-failure backoff. It also covers invitation routes: a
client without `--public-url` refuses Human and My device invitations with
`PUBLIC_URL_REQUIRED` (locally and when a member asks such a hub) while Agent
invitations still work, and joining a loopback invitation that cannot be
connected to reports `INVITATION_UNREACHABLE` naming the address, whereas a
gateway or hub answering 502/503 stays a retryable `HUB_UNAVAILABLE`.
Multi-client fixtures give issuing clients an explicit loopback route through
`sameComputerRoute()` in `support/client-workspace.js`; `client-cli` checks the
same refusal through `pardner client invite`. These suites run in `npm run test:runtime`
and `npm run test:cli`, not only through full discovery. The public-gateway assertion checks configuration and Host
rejection, not an actual Internet route. These fixtures do not involve live LLMs.
The shutdown regressions leave a browser connection open without sending a request,
pause a WebSocket upgrade at its upstream ticket, send
a late upgrade on an accepted TCP connection, retain a rejected upgrade, and
finish an admitted HTTP request after shutdown starts. Shutdown must close the
connections, deliver the admitted response and stop the persisted runtime.
The client CLI checks an authenticated `HEAD /session` for both registry and
board schema versions before sending a client command. A saved port that answers
without those Pardner headers is `PORT_IN_USE`. `pardner up --http-port` then
starts this client on that port. Mismatched registry or board versions still
receive only that probe and `INCOMPATIBLE_SCHEMA` when asked to issue a browser
grant, confirm identity or create a project. Compatible services still launch
and accept commands. An operator can stop an older service that identifies
itself with those headers from the newer CLI.
Agent-grant checks preserve separate harness reporting
defaults, and agent-only clients reject human browser launch before issuing a link.
An agent enrolled under a harness ID outside the three Pardner names (`devin`) is
attributed on the hub and refused exactly where a known harness's agent is;
malformed harness IDs are refused at join and agent grant.

The page, and commands that only look a project up by name, read `GET /session?wait=no`, which no project may hold
up. `client-onboarding` pauses, kills and breaks one project's process: the other project's entry stays complete, the
silent one keeps its last known state or says that it is starting, also after a request to it has timed out, plain
`GET /session` still waits for settled answers, and a remembered role lets neither a removed machine nor a revoked
agent through. An answer that comes just too late settles the next list of a reader who was already asking and nobody
else's, and one cut short by the end of the process settles nothing. `client-onboarding-ui` checks in both engines that the switcher shows the silent project as ready by
itself, that a person can leave a stuck project while it opens and return to a board that opens at once, that a tab
left on a stuck project, also with its People panel open, repeats no request before it is answered, that an open board stops reading the list, and that a join still shows its code while other projects change.
It also checks that a project that stays stuck is given up after ten seconds with a Retry, whose click counts as
activity, that a slow host delays no report of what a person has open, and that the page looks again within seconds
when a host that just woke answers before sync is back.

`npm run test:ui` includes `test/client-onboarding-ui.test.js`. Its Chromium and
WebKit journeys use two real local client services for private opening, identity,
start/join, hidden invitations, remote saved edits, draft isolation, rebasing a
draft onto a collaborator's newer save without reverting their field, focus,
reported agent models and project switching. A second journey links a device
from the identity step with a My device invitation and shows that Human
invitations pasted there are refused before reaching the hub. A third journey
shows the loopback-only refusal and an unreachable-invitation join under human
headings, then stops a real hub: the joined computer's Invite dialog shows no alert
before any action, a failed list with **Retry** instead of endless "Loading…", and
recovers once the hub restarts. A fourth journey restores the hub's invitation
from before a waiting join: the browser keeps waiting with no outage warning,
then names the refusal once the invitation is revoked. A fifth measures a 120-character project
name, spaced and unbroken, at 1440 and 1024 px wherever the client draws it
(header, switcher, Start or join, Join preview, People profile editor, Invite
dialog): it stays inside its boxes, covers no control, and leaves control widths
as they are with a short name. Chromium additionally checks that an invitation
pasted into Project name is refused with advice to join, and checks the
clipboard; WebKit exercises explicit reveal and hide without unsupported clipboard
permissions. Both engines must run; a missing backend or browser is a failure.

Use separate disposable client directories for Alice and Bob, plus explicit
Greek-named fixture agents. Preserve existing user installations. The intended
exercise checks that a reused sign-in link gets a refusal, the existing session
still works and the address bar is clear after replay. It covers private local
bootstrap, project creation, human invitation,
recipient identity, local replica setup, save propagation, offline reopen,
project switching and Actor profiles. Record fixture reports separately from
actual worker contributions. Inspect screenshots and state readback together;
screenshots alone establish neither persistence nor remote presence.

Invitations, browser grants, cookies, enrollment credentials and raw browser
traces are private. Capture the default hidden invitation state. Do not copy
private request headers or bootstrap fragments into evidence or screenshots.
The client listens on loopback only and offers no phone or companion browser.
Security coverage elsewhere: `test/markdown-privacy.test.js` (persisted images,
CSP, referrer-free links, `test:ui`), `test/framing.test.js` (headers and iframe
rejection) and `test/vite-security.test.js` (development listener) run through
full test discovery.

The pre-DID registry refusal exercise checks both stopped-client `pardner up`
and service startup. The fixtures include a version 4 registry with a lock and
a version 4 registry with a WAL and no lock. All original bytes survive refusal.
