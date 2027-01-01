# Invitations, pairing and removal on signed records

Run `node --test test/enrollment.test.js test/trust-enrollment.test.js` (both in
`test:runtime`). `test/client-onboarding.test.js`, `test/client-recovery.test.js`,
`test/onboarding-flow.test.js` and the browser test in
`test/client-onboarding-ui.test.js` (Chromium and WebKit, approving from the
People panel) cover the same flows
through the existing public paths, and `npm run test:acceptance -- --seed 1`
enrolls the acceptance topology through approvals.

- **Library.** Offers verify only under their issuing machine's key; a version 3 join
  request verifies under the public key in its machine DID and its MAC only under the invitation
  secret, names the hash of its offer, and for a new person uses its machine DID as the person ID. Codes are eight digits
  that change with the offer, the joiner’s DID
  and the nonce. An approved request becomes a certification embedding the offer
  and the joiner's consent. Agents-only machines act only as agents they named for
  their own person and sign no other kind of record. The gate's refusal reasons,
  mayAuthor and the role chain's head.
- **Human invitation.** The joiner waits with no code and no project, sees the
  approver's code once the request is opened, and a wrong code is refused. The
  approval admits a member whose machine and agent label appear in the records.
  Approval succeeds when the project runtime cannot return a full board snapshot.
  `test/client-onboarding.test.js` checks that unsigned and non-genesis replies
  cannot save the request, an unsigned success reports a possible version
  mismatch, a different native responder cannot publish the project, and missing
  invitation proof stops the private runtime. Retrying
  the same operation preserves its credentials and lets the client open a wait.
- **Saved hub identity (#256).** `test/client-onboarding.test.js` reopens offline,
  saves a pending edit and routes sync and both HTTP clients to a different
  member. Only the original hub can confirm the edit. Earlier entries use the
  matching saved approval without rewriting the registry. `test/first-download.test.js`
  checks that a recovered install still needs a welcome for an unpublished
  join and rejects a conflicting signer. `test/machine-handshake.test.js`
  covers refused restore requests, session retries and early signed refusals.
- **First download through the join flow.** `test/first-download-client.test.js`
  (in `test:runtime`) runs two real clients through the real `/join`. The hub
  is reached through a byte-rate-limited route. Polls return
  `FIRST_DOWNLOAD_PENDING` within the shortened wait and show advancing
  progress from one start and one runtime process, including past a shortened
  start deadline. Duplicate requests follow the same start, and another
  operation starts no second download. Stopping the client exits the runtime
  and frees the client and project leases. A restart through
  `pardner client join --wait` with the same operation resumes the same pin and
  fetches only missing parts. It publishes the hub's exact heads with one hub
  receipt. `test/trust-enrollment.test.js` checks that a pending start keeps
  its progress in the 503 answer.
  `test/first-download.test.js` cuts the transfer connection during verification
  and the first grant connection before publication. The same verified pair
  publishes with a fresh grant and one receipt. A retired pin is replaced.
- **Leaked invitation.** A stranger's request shows a different code, is
  rejected, receives no credential or record, and the intended recipient still
  joins. Two requests forced onto one code are both rejected.
- **Bounds.** Expiry at request and at approval (an injected hub clock), single
  use, and five pending requests per offer.
- **Lost request.** A hub restored from a backup taken after the invitation but
  before the request: the joiner sends its saved request again on the unsigned
  poll refusal and keeps its request ID, and the owner approves it. The resent
  request takes a slot under both limits (5 pending, 20 kept) only when the hub
  lost it, and a revoked or expired invitation refuses it by name.
  `test/client-onboarding-ui.test.js` shows the same in the browser.
- **Pairing.** By the person's own machine, by the owner for someone who lost
  every machine, and refusals for a member pairing into another person's
  identity, through the hub's routes and at its gate. A paired computer can't
  start a project or join another as a new person. A machine paired with no agent
  name labels its agent with the name it was enrolled under
  (`test/client-onboarding.test.js`).
- **DID continuity.** Pairing and first-machine removal preserve the person and
  Actor IDs. Returning on a fresh Human invitation after key loss or person
  removal uses a new DID and Actor IDs. Offline reopen keeps both DIDs, and the
  replica persists the signed hub checkpoint under the hub machine's DID.
- **Roles.** A member cannot invite people, an admin cannot offer the admin role,
  only the owner changes roles, and a demoted admin cannot admit anyone.
- **Removal.** The hub refuses the removed machine's signed requests and handshake,
  closes its sync session, and its own client then refuses its writes; its records
  are refused; people a removed admin admitted stay.
  `test/native-replica-auth.test.js` checks that both refusals disclose only the
  proof, that a locally refused record cannot confirm removal, and that durable
  removal stops native reconnects and HTTP acknowledgement polling.
- **Transport admission.** `test/native-replica-auth.test.js` and
  `test/machine-handshake.test.js`: a non-member is refused and served nothing; a
  recorded handshake fails on a new connection, another hub and another project; a
  captured signed request fails when replayed; a bearer token is refused; the
  joiner refuses a hub machine that is not a member; removal closes live sync and
  signed sessions; a removed replica derives the verdict from saved proof;
  peer IDs are owned by authenticated machines; two copies are reported; a restored hub waits
  and resumes; an unproven party gets the same answer for an unknown, a removed and
  a member's key. `test/client-local-admission.test.js`: writes check local records
  with no hub request. The channel tests verify the independent wire vector,
  reject reordered and replayed records and test response binding before
  acknowledgement or HTTP retry. They also check exact successful session
  statuses, refusal metadata, and dispatch exceptions for live and queued
  frames. Failed dials and early closes preserve the authenticated restore
  notice. The handshake tests check that a restore prompt can obtain records
  only from a replica that already recognizes the responder.
  `test/ticket-reconnect.test.js` checks a slow sealed welcome alongside early
  local readiness. The TLS relay rehearsal is tracked in #215.
- **Gateway replacement (#443).** `test/hub-requests.test.js` leaves old
  sockets serving HTML 502 or unsigned JSON 404 and switches only new
  connections to the working hub.
  The replica keeps a local edit pending until a signed save check succeeds.
  `test/machine-handshake.test.js` holds a valid signed receipt across a
  gateway failure and rejects it after the HTTP session is replaced. It also
  checks fresh authentication after tampering, session reuse after signed
  service errors, and resets during membership and removal checks.
- **Only the records a machine lacks (#421).** `test/machine-handshake.test.js`: on
  a socket and over HTTP a member is sent exactly the records it does not hold; a
  claim that cannot be read gets every record, and a false one does not admit
  anyone; a responder the machine does not know is not told what it holds; a
  removal saved while the hub answers still stops the session.
  `test/membership-proof-limits.test.js` reopens a real replica that was away
  while another machine joined, and connects a member of a project whose history
  has passed the limit.
- **Proof limits (#316).** `test/membership-proof-limits.test.js`: a hub
  answering on the native socket (sync and download phases) and over HTTP with
  one record past the count limit, or past the byte budget, in its welcome,
  after a restore's membership request, or in a removal refusal, is refused
  with `PROOF_TOO_LARGE` before the replica's evaluator sees any record. A
  proof at the count limit is evaluated and accepted. The replica runtime
  reports `proofTooLarge`, never a removal, acknowledges local operations
  meanwhile and reopens offline afterwards. Over a fixed window it then makes
  no signed request and dials only on the declined-removal interval, a stop
  leaves nothing asking, and a welcome within the limits clears it. A
  restoring hub refuses an oversized membership reply as `PROOF_TOO_LARGE`
  naming the limit, and a malformed one as `HANDSHAKE_INVALID`.
- **Re-admission.** A removed machine key and a removed person's directory are
  refused with advice before taking a place; a fresh directory pairs as a new
  machine, or joins as a new person with a new person ID.
- **Lifecycle.** `test/lifecycle-conformance.test.js` observes that the record
  gate answers only after the storage barrier.

Not covered: separate physical machines, and power-loss durability. A hostile
modified client writing records straight into the document is covered for
consent, person IDs and agents-only authority (`test/membership-harvest.test.js`);
such records are still harvested without the current-role check.
