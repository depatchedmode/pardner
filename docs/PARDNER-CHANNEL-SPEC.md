# Hub channel v2

[#215](https://github.com/depatchedmode/pardner/issues/215) extends the native
WebSocket on the existing client gateway. The owner chose the signed X25519
exchange after comparing an inner TLS 1.3 connection and a Noise dependency.
The Node runtime provides all cryptographic primitives. The November 18 proxy
probe established message boundaries, keepalive and close behavior independently
of this implementation. [Owner decision and proxy probe](https://github.com/depatchedmode/pardner/issues/215)

The hub is a member machine that stores and forwards. That role confers no
membership authority. This release speaks v2 for native sync and HTTP between
machines, and revision 3 only for a joining machine's first download. Enrolled
storage and identity follow [the existing identity profile](PARDNER-IDENTITY-SPEC.md).
On a version refusal the board and CLI advise updating both ends. The browser
continues to read and write through its local service.

## Encoding and exchange

Strings are UTF-8. Canonical JSON sorts object keys by UTF-16 code units and
uses JSON string and number encodings without whitespace. Array order is
preserved. Binary values embedded in JSON use unpadded base64url. A named
signature domain is its literal UTF-8 string followed immediately by the
canonical encoded value. The signature is Ed25519.

The only clear WebSocket messages are the opening JSON text hello and reply,
and a possible early refusal. The hello has `type: "hello"`, `v: 2`,
`transport: "ws"`, `projectId`, `route`, `initiator` and an optional
`checkpoint`. The route is the URL dialled, including pathname and any query;
the hub checks it against its advertised routes. Each party has `machineId`
(a canonical Ed25519 DID), `publicKey` (the raw 32 bytes encoded in that DID),
`role`, `nonce` (32 fresh random bytes) and `ephemeral` (32 raw X25519 public
key bytes). The allowed role pairs are replica → hub and peer → peer. The
second pair describes the wire shape; this build serves the replica → hub route.

The transcript object has exactly `checkpoint` (null when absent),
`initiator`, `projectId`, `responder`, `route`, `transport` and `v`. The
responder sends `{type:"hello-reply",responder,signature}` under
`pardner/hello/v2/responder`. The initiator verifies it against its own hello
and sends sealed `{type:"hello-confirm",signature}` under
`pardner/hello/v2/initiator`, with `encodings: ["zstd"]` when it can read
compressed sync messages (see [Compression](#compression)). The responder verifies the confirmation before
applying the checkpoint or replying with records. The checkpoint's own
signature is separately checked. Including its full value in both signatures
prevents stripping or substituting it en route.

On every connection to the saved hub route, the replica checks the signed
reply against the machine ID it saved at enrollment before sending its
confirmation. It refuses another member at that address and a hub that its
own records show was removed.

A hub catching up after restore may send a sealed `membership-request`
with no project records. Before sharing its records, the replica checks
that the pinned responder is still a member. A joiner without records
can recognize the enrollment signer and return an empty list. The hub evaluates
membership and its restore checkpoint again before serving.
A sealed `welcome` carries records, checkpoint and the board document URL,
and `encoding: "zstd"` when the responder accepts an offer to compress.
The initiator computes membership from the invitation's project root using
the union of its own and offered records. Both machines must still be members
after the initiator saves the records it can admit.
It checks the URL against an existing board if it has one. No native sync
message reaches or leaves Repo before a protected join and peer announcement.

An early refusal carries `{type:"refused",code}` and supplies a local
diagnostic for version, project, route or role. Only an authenticated refusal
can establish that the hub is waiting after a restore. A sealed refusal can
also carry `records`. For removal, both WebSocket and HTTP send only the
certifications and authority needed to establish the relevant removal.
The replica acts on removal after its own record store admits the proof and
computes the removal. It then blocks future local writes and stops native
reconnects and HTTP acknowledgement polling. An opaque close code, including
4403, carries no authority. The hub omits a close reason and keeps internal
failure details in local diagnostics. The hub stops serving as soon as it learns the
removal. Work already on disk remains there.

**Records the initiator holds (#421).** The initiator's confirmation, sealed
over WebSocket and bound to the signed answer over HTTP, carries `holds`: the
records it has saved, so the `welcome` need not repeat them. Each is named by the
first eight bytes of the SHA-256 of `pardner/records-held/v1`, the session ID
and its `recordId`, concatenated as UTF-8 text. The session ID is the one an
HTTP session of the same transcript would have. `holds` is the base64url of up
to 8,000 names one after another. It is left out when nothing is saved, and when
the responder is neither the one the initiator expects nor a member machine in
its saved records.

The hub names its own records the same way and leaves out of `records` each one
that `holds` names. The initiator judges both machines from everything it has
saved and the records it is sent: `holds` changes what is sent, never what is
checked. Both machines' fresh nonces are in the session ID, so a record cannot
be crafted to share another's name. Two records share one by chance about once
in 2^64 sessions; the next session names them differently. A `holds` that cannot
be read gets every record, unless it makes an HTTP confirmation pass the 100 kB
request limit, which is refused. An older hub ignores it and an older initiator never
sends it. A hub waiting after a restore still asks for, and receives, a member's
whole list.

**Proof limits (#316).** Before evaluating any of them, the initiator bounds
the records of a `welcome` and of a refusal to 4,000 records and 16 MiB of
canonical JSON, in both phases and over HTTP (`welcome` in the session
confirmation, `details.records` in a `REVOKED` answer). A handshake control
message, or an HTTP session or confirmation answer, longer than 16 MiB plus
64 KiB is refused before it is parsed. Either refusal is the initiator's
`PROOF_TOO_LARGE`, never a removal: nothing in the proof is checked or saved.
A hub bounds a member's `membership` reply to the same limits and refuses one
past them with `PROOF_TOO_LARGE`, naming the limit; a reply without a record
list is `HANDSHAKE_INVALID`.

## Protected messages

Compute X25519 with one fresh key per endpoint per connection. Reject failure
or an all-zero shared result. Derive two 32-byte secrets using HKDF-SHA-256.
Use SHA-256 of the canonical transcript as salt, the shared result as input
key material, and UTF-8 `pardner/channel/v2/initiator` or
`pardner/channel/v2/responder` as info for the sender of that direction.

Each WebSocket message is one binary ChaCha20-Poly1305 record. The plaintext
is one frame type byte followed by the payload. The wire bytes are ciphertext
followed by the 16-byte tag. There is no additional authenticated data. The
nonce is four zero bytes followed by the unsigned big-endian 64-bit counter
for that direction. Start both at zero. No counter is sent. Counters never
wrap. A text frame after the key transition, wrong tag, reorder, duplicate,
unknown type, phase error or malformed native payload cuts the socket. The
receiver never dispatches the failed or any subsequent frame. A reconnect
performs the entire exchange with fresh keys and nonces. The replica has a
ten-second budget from dial to the peer announcement. Local readiness is
released independently after one second if the hub has yet to respond.
Production retries start at one second and reach a four-second cap.

| Byte | Payload |
| --- | --- |
| 1 | UTF-8 JSON control message |
| 2 | Native Automerge Repo CBOR message |
| 3, 4 | Reserved for sealed ping and pong in #258. Empty payload. |
| 6 | Zstd-compressed native Automerge Repo CBOR message. See [Compression](#compression). |

The WebSocket limit is 100 MiB including the type and tag. WebSocket control
ping/pong every five seconds keeps the route open until #258. A replica drops
the socket and dials again when nothing has arrived for 15 s, three pings, since
a hub that sleeps or loses its network closes nothing. Any bytes count, so a long
message is not cut. After 10 s of silence the replica sends a WebSocket ping of
its own, so a route that keeps the hub's pings to itself is not cut for being idle.
While cut off, a replica dials after 1 s, 2 s and then every 4 s. An
authenticated answer to one of its HTTP requests shows the hub is back, so it
then dials at once, at most once between two of those dials. The adapter
accepts one Repo join with supported protocol list containing `"1"`. Its
sender ID has the format `<authenticated machine DID>/<Repo peer ID>`.
The suffix is 1–128 ASCII alphanumeric, underscore or hyphen characters.
The protected peer announcement binds the other endpoint's ID the same way.
Every later native message must use exactly those sender and target IDs.
Both sides validate message shape and storage IDs before dispatch. The hub cuts
a member that sends a Repo `ephemeral` message: Pardner sends none, and Repo
would copy it to every other member.

## HTTP answers and enrollment

HTTP sessions use the same transcript and signing domains with
`transport: "http"`, `checkpoint: null`, and no ephemeral fields. The session
name is base64url SHA-256 of `pardner/session/v2` followed by the transcript.
Requests use `pardner/request/v2` and the existing session, sequence, method,
dialled URL, body digest and project fields. Sequence freshness is scoped
to the session.

Both session handshake responses require HTTP 200 to advance. Both the
client and its project runtime require the saved hub signer from the first
reply through every subsequent response, including when reopening a session.
A refusal still needs a verified response and, for removal, a locally accepted proof.

Hub replies use the `x-pardner-responder` DID and
`x-pardner-response-signature`. The signed canonical object has
`{projectId,request,status,body}`. Here `request` is the base64url SHA-256
digest of canonical `{method,suffix,body,session,seq,signature}` from the
request. The suffix includes path and query below the session route. For
enrollment it is the full enrollment path. A read's body and absent headers
are null; present headers are their string values. Response `body` is the
base64url SHA-256 digest of the canonical JSON response. The domain is
`pardner/response/v2`. A persistence acknowledgement is considered only
after verification under the session responder and the existing head and
local persistence checks. A session-unknown response triggers a fresh
session only when that response verifies for that exact request.

A member waits for a hub reply for as long as it keeps arriving. It abandons
a request with `HUB_UNAVAILABLE` only when nothing arrives for 10 s: neither
the response headers nor any body bytes. Enrollment answers and the client's
record, agent and approval writes allow 15 s. The people list, the machines
list and the presence snapshot allow 3 s: each is read-only, and a silent hub
leaves it showing the saved member list, the hub as unreachable or presence as
unavailable. There is no limit on the total
time, so a large welcome over a slow link completes. Stopping the local service
abandons a request at once.

An enrollment answer includes the hub's genesis proof and binds a fresh
32-byte request challenge. The joiner verifies the signature and project
before using a request ID, nonce, status or approval. The request binding uses
the JSON body as transmitted. The joiner takes the hub origin
from the signed invitation route. A private runtime checks the first sealed
welcome against the authenticated enrollment signer. The welcome is that of a
first download (revision 3); the registry publishes the replica only after the
downloaded pair is installed and verification that the membership records
certify the invitation and this machine's consent. A failed join stops its private runtime and keeps its saved data and
credentials for retry. The retry verifies a fresh welcome before publication
even if the installed files survived. Publication saves the authenticated
signer's machine ID with the project and its routes. Earlier entries can
use the signer in their matching local approval. A replica checks the ID
against its first download and never takes a replacement from the network.
A published replica can reopen and save locally while disconnected.
Identity, authority and the local Actor IDs come from those records.
The hub signs supplemental display metadata including the project title and
device labels.

### Enrollment replies by stage

`POST /pardner/client/v1/enroll` is the only enrollment route. It has no
WebSocket: an upgrade on it gets a bare 401, or a closed socket on the shared
listener. The native route (`/replica/:id/session` and `/replica/:id/native`)
admits only member machines through the handshake above. Its replies before
admission are the hello reply and the early refusals described there.

The joiner authenticates an enrollment reply in two steps. First it verifies
the `pardner/response/v2` signature under the `x-pardner-responder` DID. The
signature covers the invitation's project ID, the request binding (including
the fresh challenge), the status and the body digest. Then it requires the
body's `genesis` to hash to that project ID and to certify the responder. The
invitation names the project and the machine that issued the offer, not the
hub's key. The genesis is the only proof that the responder belongs to the
project, so every reply the joiner acts on carries it. The project ID is the
hash of the whole genesis, including the owner's display name, so the genesis
cannot be shortened. Instead the hub sends it, and signs, only for a caller
that has proved it holds the invitation or a join request.

| Stage | What the caller has proved | Reply body | Signed, with `genesis` | How the joiner treats it |
| --- | --- | --- | --- | --- |
| Refused before the route: wrong host or origin, service stopping, or a path or method the shared listener does not carry | Nothing | `{code, error}` | No | Unauthenticated: `HUB_UNAVAILABLE`, retryable |
| No invitation, an offer this hub never issued, or a real offer ID without its proof: a join request or agent-name query whose MAC fails, a status poll whose recipient proof matches no stored request, any other action | Nothing. An offer ID is not secret, because members see it in invitation history and admission records | `{code, error}`, the same on either listener whether the offer is shared, not shared or was never issued | No | Unauthenticated: `HUB_UNAVAILABLE`, retryable |
| Join request or agent-name query with a MAC keyed by the invitation secret | The invitation | A refusal: `{code, error, details?}`, such as a missing recipient proof, invalid metadata, `INVITE_USED`, `INVITE_EXPIRED`, `REVOKED`, `AGENT_NAME_CONFLICT`, `TOO_MANY_REQUESTS` or `HUB_WAITING`. A stored request: `{requestId, offerId, state, expiresAt, nonce, reason?}`. An agent-name query: `{name}` | Yes | Authenticated. A 4xx refusal reaches the person as sent; a 5xx is retried as `HUB_UNAVAILABLE` |
| Status poll whose recipient proof matches its stored request | The join request | `{requestId, offerId, state, expiresAt, nonce, reason?}`, plus `receipt` once approved. A revoked admission: `{code, error}` | Yes | Authenticated |

On the shared listener, a proved call for a project that is not shared gets
an unsigned `{code: "AUTH_REQUIRED", error: "Invalid invitation"}`.

A caller that has proved the invitation learns the owner's display name and
machine ID from the genesis, even when its request is refused. A caller that
has proved nothing learns neither, nor whether the offer it named exists. The
hub cannot check the recipient proof of a request it no longer holds, for
example after a restore from a copy older than the request, so it refuses that
joiner's status poll unsigned with a 401. On that reply the joiner sends its
saved join request again, once per poll. Its MAC proves the invitation, so the
hub stores it again under the same request ID, where it takes a slot under the
invitation's limits like any new request, or refuses it signed, for example
`INVITE_EXPIRED`, `REVOKED` or `TOO_MANY_REQUESTS`. A request the hub still
holds is answered with its status and takes no slot. A hub that no longer holds
the invitation either refuses the resent request unsigned too, so the joiner
reports `HUB_UNAVAILABLE`: the browser keeps waiting and says the hub is
unreachable, and `client join` fails with that code on every retry.

## Signed hub notes

A `hub.note` v1 record carries the project ID, the offering machine's DID
(`signer`), a positive sequence number, an HTTPS origin or `null` for a private
contact, and start and expiry times in Unix milliseconds. A retirement has
no expiry and can suggest another machine as successor. That suggestion
confers no rights and never replaces a pinned key.

An offer starts at the signed time (inclusive) and expires at most 14 days
later (exclusive). The serving client renews seven days after the latest
start. A clock behind the start shows `scheduled`. At or past expiry the
offer is `expired`. Neither counts as active. The saved machine may still
be contacted for updates using its pinned key. Sequence numbers decide
which note wins even when the clocks disagree.

The machine signs the UTF-8 domain `pardner/hub-note/v1` followed by the
canonical JSON of every field except `signature`. The signature is unpadded
base64url. [The v1 schema](../lib/hub-note.js) fixes the service flags,
promise, protocol versions and limits. Each offer commits to reachability,
storage of the full accepted board, signatures and project records, and
forwarding them unchanged to every current member. The machine can read
all that data. Enrollment and delivery leases are separate services.
No note grants membership, a role or permission to act as another Actor.

The first download and authenticated native sync carry these records in
the signature document. Each root key `hub.note:<signer>` holds a binary
canonical JSON array of one or two notes of at most 4,096 bytes each.
Renewals never enter the membership proof. Verify the project, signer and
current membership independently of the peer that delivered the document.
Reconsider an uncertified signer when membership changes. Only membership
records identify the person behind a machine.

Read all concurrent values. Keep the highest number for each signer in
`records.sqlite`, including after expiry or retirement. Ignore older notes
and identical retries. At an equal number, retain the first two distinct
envelopes in canonical lexical order as evidence of conflict. Only a higher
verified number clears a conflict. Restore missing or superseded slots from
the saved records. A different enrolled machine cannot replace an offer.

The replica checks for a conflict, retirement, removal or incompatible
protocol versions before opening a connection. A signed address alone
does not update the saved route. Reachability still has to be observed,
and a member with only one contact cannot detect everything it withholds.

### Following a signed address

Only the enrollment signer can move its route. A higher active, compatible
offer can supply a canonical HTTPS origin. The optional signed `tailnetId`
scopes a device's full MagicDNS name to that tailnet. Without a scope, each
new socket requires a public IP literal or an entirely public set of DNS
answers. Dial those exact answers, keeping the hostname for TLS. For a scoped
name, require a running local tunnel, the matching stable ID and suffix,
and use only the named peer's device addresses from the current network map.
See [Tailscale status](https://github.com/tailscale/tailscale/blob/main/ipn/ipnstate/ipnstate.go)
and [reserved addresses](https://tailscale.com/docs/reference/reserved-ip-addresses).
A missing scope check fails closed. A manual local selection can use a
private HTTPS origin or HTTP loopback. All probes reject redirects.

Keep the existing contact while opening independent signed HTTP and native
sessions. Require the project, pinned responder, current membership of both
machines and the installed board URL on the native welcome. Before committing,
recheck membership, the saved route revision and latest note. Persist one
origin for both transports, the scope and the observed number in the local
`records.sqlite` transaction. Discard the previous sessions and reject late
replies. An interrupted probe leaves the old contact intact. After commit a
restart uses the new one. A manual selection suppresses automatic moves
through its observed number. No override can clear retirement or change keys.

## Contract for first download

[#306](https://github.com/depatchedmode/pardner/issues/306) can build its
transfer at the admitted channel boundary. The transcript digest binds both
DIDs, their roles, the project, the advertised route and this particular
connection. A pin or a persisted chunk never grants admission. A reconnect,
even to resume the same pin, needs fresh keys and current membership. The
serving runtime must check the recipient and its own serving eligibility at
admission, before queued work starts, and in the same turn that sends each
protected response. Local membership changes, restored-hub waiting and
shutdown cancel queued work and end affected channels. Bytes already handed
to the transport and previously saved data cannot be recalled. The receiver
also checks its own record store before publishing. A removal assertion
without valid records cannot authorize or invalidate a publish.

Bootstrap needs a phase before the Repo join. Version 2 reserves no bootstrap
message numbers and closes on unknown types, so first download uses revision 3,
below. Manifest and ordinal verification, pin budgets and expiry, install
authorization, and receipt retry after restart are #306 decisions; the
implementation's provisional choices are listed in
[implementation detail](PARDNER-IMPLEMENTATION.md#first-download).

## Revision 3: first download

Revision 3 is a separate session phase on the same native WebSocket route. Its
hello has `v: 3` and `phase: "download"`, and only over `ws`. The transcript is
the v2 transcript plus `phase`; the hello signatures use the domains
`pardner/hello/v3/responder` and `pardner/hello/v3/initiator`. Key derivation
and the record layer are those of v2, with the transcript's own digest as salt,
so no key, signature or frame of one phase is valid in the other. A responder
that does not serve downloads refuses a revision-3 hello as a version mismatch,
and the joining machine keeps its enrollment pending. Native sync never runs on
a download session: it starts afterwards on a fresh, freshly admitted v2
connection.

Admission is that of v2: the responder checks the initiator's membership and
its own serving eligibility, including restored-hub waiting and shutdown,
before its sealed `welcome`, which carries records, checkpoint and the board
URL. The initiator bounds the welcome's records, and any refusal's removal
records, as in v2 (proof limits above) before evaluating them,
then saves the records it admits before acting on them. Both machines must
remain members, and on the enrollment route the responder must be the machine
that signed the enrollment answer. The receiver derives the signature document
ID from the project ID.

| Byte | Payload in the download phase |
| --- | --- |
| 1 | UTF-8 JSON download control message |
| 3, 4 | Reserved for sealed ping and pong. Empty payload. |
| 5 | A part: 4-byte big-endian header length, the JSON header `{id,manifestId,ordinal}`, then the part's bytes |

Byte 2, a native Repo message, cuts a download session; byte 5 cuts a sync
session. The receiver sends `offer` (optionally `replace` naming a manifest
whose pin is gone or failed verification), `part` with a request `id`,
`manifestId` and `ordinal`, `install` with `manifestId`, and `receipt`. The hub
answers with `manifest` (the signed manifest), part frames, `install-grant`,
`receipt-result` or `download-error` with a `code`, the request's `id` for a
part and an optional `retryMs`. Each reply names its request's manifest, and a
part also its ordinal and request ID. A reply that answers no outstanding
request, or any other message, cuts the socket. The receiver keeps at most four
parts outstanding and cuts the session when a part makes no progress for 30
seconds; it resumes on a new, freshly admitted session.

The manifest is canonical JSON signed under `pardner/first-download/manifest/v1`
by the hub. It binds the project, both machine IDs and roles, pin and attempt
IDs, the format `automerge-repo-chunks/v1`, creation and expiry times, both
document IDs with their exact heads, membership evidence (record count and the
SHA-256 of the sorted record IDs), and every chunk file's type, name, length,
SHA-256 and the SHA-256 of each 1 MiB part, with snapshot and incremental byte
totals. Its ID is the SHA-256 of its canonical body. Files are listed by
document ID, snapshots before incrementals, then by name; part ordinals follow
that order, which is also the order in which `DurableRepo` decodes a document
on every reopen.

The hub checks the recipient's membership and its own serving eligibility when
it takes up each request and again in the same turn as each protected send.
When either fails, it cuts the socket and sends nothing more on it, not even a
refusal: the machine learns of a removal from verified records at its next
admission. Bytes already handed to the transport can still arrive.

`install-grant` authorizes one publication on its live session. The receiver
uses it within 30 seconds, while the session is open, and checks its own
record store in the same turn as the rename. The receipt is canonical JSON
signed by the receiver under `pardner/first-download/receipt/v1`. It binds the
project, both machines, the manifest, attempt and pin IDs, the grant and the
exact installed heads, with no timestamp or nonce, so a retry is the same
receipt. The receipt releases its matching pin. The hub checks the grant's
manifest binding when it still holds the grant. Grant records are in memory,
so a hub restart can leave the pin available without its grant record.
The hub answers `completed` (saved before the reply and before the pin
is released, and returned again on replay), `conflict` (nothing changes) or
`unknown-manifest` (no pin or saved completion; the receiver stops retrying).

Direct peer transport remains [#200](https://github.com/depatchedmode/pardner/issues/200).
Desktop peers on a LAN or tailnet can dial an explicit route; across unrelated
NATs they need discovery and reachability support, and both local services
must run concurrently. The hub still provides store-and-forward, enrollment
and leases. [Direct lane decision](PARDNER-TRUST-DESIGN.md#direct-peer-lane)

## Vector

With the two test keys from RFC 7748 §6.1, use its shared value
`4a5d9d5ba4ce2de1728e3bf480350f25e07e21c947d19e3376f09b3c1e161742` and
synthetic canonical transcript `{"transcript":"Pardner wire vector","v":2}`.
For frame type 1, payload `{"type":"fixture"}`, counter zero and empty AAD:

| Sender | Secret (hex) | Sealed record (hex) |
| --- | --- | --- |
| Initiator | `ae4d3828994f82a42356f2412144e4a894a12d06cdd6275a64e1bad0aaedc33c` | `3e1857298991d9fc74d37b71297f34f1c2b51cd77ae3b2708c585a6453b1059913d959` |
| Responder | `fe96b7e47a81e56f3455d004f0a4d443199a26ed95ceac695bcd397f58ea51ca` | `f3fbeba92eabcaf0b1dd1ed4bcbae51a7af87bc17bf2a10b04abed9f6ef3b06bb72f83` |

The fixture keys are public examples. The expected HKDF output was generated
using Python HMAC and the frame output with libsodium independently of the
Node implementation. [X25519](https://www.rfc-editor.org/rfc/rfc7748#section-6.1) ·
[HKDF](https://www.rfc-editor.org/rfc/rfc5869) ·
[ChaCha20-Poly1305](https://www.rfc-editor.org/rfc/rfc8439#section-2.8)

## Compression

Only the sync phase compresses. The initiator offers `encodings: ["zstd"]` in
its sealed `hello-confirm`, and the responder answers `encoding: "zstd"` in its
sealed `welcome`. Any other value, or none, leaves both sides on frame 2, and so
does an answer nobody asked for. Frame 6 before that `welcome`, without that
agreement or in a first download cuts the socket. A responder sends no frame 6
until the initiator's join arrives: one that lands together with `welcome` is
read before the initiator has switched compression on, and cuts the socket.

Either side may send any message as frame 2. A frame 6 payload is exactly one
[zstd frame](https://www.rfc-editor.org/rfc/rfc8878) with a window of at most
2^27 bytes, and no skippable frame, second frame or trailing bytes. The receiver
verifies the record first. It then unpacks to at most 64 times the compressed
size, and never more than the 100 MiB WebSocket limit less the 17 bytes for type
and tag. An empty payload, an empty or larger result, or a malformed frame cuts
the socket. A sender therefore uses frame 2 for a message that compresses more
than 64 times. This build also uses it for messages of 1,024 bytes or less.

## Limits

A TLS terminator can read HTTP, opening frames, timing and sizes, deny
service and cut a stream. Compression makes a record's size depend on how much
its text repeats, as well as on its length. Someone who watches sizes and can also
get chosen text onto the board might learn whether it matches other text sent in
the same message. An authenticated hub can lie about persistence or
withhold data. Its signed answer identifies the signer and request; a replica
needs independent evidence to detect a lie. A stale replica may still accept
an authorized removal from an admin it has yet to learn was removed
([#255](https://github.com/depatchedmode/pardner/issues/255)). The shipped hub's
WebSocket ping proves reachability only to the relay path: something on that
path that keeps sending pings can make a silent hub look connected. A hub,
or anything on the path, that sends a byte at least every 10 s can hold a request open.
A replica's persistence acknowledgement and its attribution lookups each keep
one request in flight, so such a hub delays their next attempt. Local work
continues to save. A review of the
implementation and separate human cryptographic review remain gates.
