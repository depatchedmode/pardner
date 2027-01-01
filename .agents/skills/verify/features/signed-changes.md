# Signed changes and attribution

Run `node --test test/activity-index.test.js test/activity-members.test.js test/board-reuse.test.js test/signed-board.test.js test/signed-sync.test.js test/signed-changes.test.js test/attribution-rules.test.js
test/change-log.test.js test/activity-property.test.js test/signed-entries.test.js test/automerge-history-reads.test.js
test/change-content.test.js test/entry-failures.test.js test/operation-writes.test.js` (all in `test:runtime`),
`node --test test/event-copy.test.js`, `node --test test/signed-changes-ui.test.js` (in `test:ui`,
Chromium and WebKit) and the `client review` test in `test/client-cli.test.js`
(in `test:cli`).

- **Unverified membership records.** Review shows the claimed person, role or
  machine as a claim without crediting a performer. Matching proposed names
  retain their subjects. Duplicate labels and shared ID endings get distinct
  IDs in the loaded list. Missing and malformed subjects are distinguished
  from known members. Invalid IDs cannot lengthen other labels. Claims and
  signer warnings distinguish machines with identical names, and proposed
  names are compared with directory names after whitespace normalization.
  Only displayed fields affect short IDs, and long shared endings use compact
  list-local numbers (`entry-failures`).
  Known people and machines are links with a hover card that open a profile;
  a name only the record proposes is italic and highlighted, is announced as
  proposed and opens nothing (Chromium and WebKit). The
  signer line still identifies the board writer (`signed-changes-ui`).
- **Names as links.** In Activity, people, agents and machines in an entry's
  sentence and detail link to a profile, by keyboard as well, with a hover card
  that tells people from agents. Linked names are as they are now. An
  ordinary signer line and task history stay plain text (`event-copy`, `entry-failures`, `signed-changes-ui` in Chromium and WebKit).
- **Signing** (`signed-board`). A signature covers Automerge's label and the
  change's hash, under the key of the machine that made it. An unsigned change is
  never saved or sent. A change made in another machine's name is refused, loose or
  in a bundle.
- **Authors and actors** (`signed-changes`). Every change names its machine, the
  board's creation included, and each load draws a new actor. A backup run beside
  its original in one process never reuses an actor and sequence number.
- **Relay.** A change made on one member and relayed by the hub shows its writer,
  not the hub, on another member. A change claiming another person's Actor is
  flagged and listed for review; one claiming the machine's own person's Actor
  is not.
- **Unknown signer.** A change signed by a machine of no member is applied
  everywhere, shown as unattributed with the machine that relayed it, and listed
  for review. After a restart it names no relayer (`attribution-rules`).
- **Another project's changes.** A member carries changes over from another
  project: they are applied, and unattributed there, though a member signed them.
- **Refused changes.** An unsigned change, one signed by another key and one that
  continues another machine's actor are each refused, and the hub works on.
- **Sync** (`signed-sync`). A machine with nothing receives the whole board; two that
  wrote while apart send only what the other lacks. A large history goes in batches
  of about 1 MB, a lost message is asked for again, and two level machines go quiet.
- **Hub unreachable.** A write is saved and signed locally, and every peer shows it
  signed, never unattributed, once the link returns.
- **Removed machine.** A removed machine's change, carried to the hub by another
  member, is applied everywhere, flagged as made by a removed
  machine and listed; the machine's earlier work stays signed; heads converge.
- **Same field offline.** Two machines cut off from the hub edit one title; both
  alternatives are kept for explicit resolution, and both changes are signed by
  their machines.
- **Kill after a write.** A child hub killed with SIGKILL right after acknowledging a
  write loses neither the change nor its signature. Process-crash evidence, not
  power-loss.
- **Equivocation.** Two different changes one machine signed with one actor and
  sequence number: the hub reports it once, names the machine, and keeps syncing with
  others, also when the second arrives in a bundle. The report survives a restart,
  and is made again when it could not be saved (`attribution-rules`).
- **Board.** In the browser, Activity shows "Signed by Bob · Bob’s laptop",
  People and machines lists "Alice let Bob in as a member" signed by this
  computer, and a change by a machine of no member brings up the review
  notice, whose button opens Needs review with "Unattributed: its signer isn’t a
  machine of this project · relayed by Bob · Bob’s laptop". The task stays on the board. Then Bob's
  modified client rewrites Alice's comment inside her signed entry and signs its
  edit: Activity shows Alice's words, "Signed by Alice · this computer" and
  "altered after signing by Bob · Bob’s laptop", never Bob's words; Needs review
  lists Bob's change under his own signer. When Bob renames the task and his
  modified client rewrites one of Alice's comments and marks another deleted, the
  deleted comment's entry keeps Alice's words and signed time, says "A change that
  needs review, signed by Bob · Bob’s laptop, later marked this comment deleted",
  never that Alice deleted it, and shows the task's current
  title with a dotted underline; the task panel says the rewritten comment was
  "Changed by someone other than its author".
- **CLI.** `client review` says no change needs review, then lists the unattributed
  change in words, with the change hash only as a detail; `--json` gives the data.
  It reads one part of the board (`GET /automerge/doc?part=review`).
  `test/review-part.test.js` (in `test:runtime`) compares what it prints with the
  full board over generated histories, after a reopen, and while the Activity index is rebuilt, behind or damaged.
  `pardner activity`, `timeline`, `trace task` and `diff` print each entry with its
  change's signer line, and every item carries its flags, review state and signers
  as data; a forged copy appears under its own signer with its warnings, also in
  `diff` (`cli-activity`). A record's time says it is when a machine wrote it to the
  board. `--actor` selects one Actor's entries (`client-cli`).
- **Write-backs** (`attribution-rules`). A membership write-back is signed by the
  machine that writes it back.
- **Entries derived from their own change** (`change-log`, `activity-property`,
  `signed-entries`, `attribution-rules`). Each Activity entry is what its change
  wrote, under that change's signer. A copy of another person's event under an
  earlier key with other text, many concurrent values at one key, and an edit inside
  another person's entry each appear only under their own signer, on two running
  peers and a replica that joins later; the original stays as signed. A
  replacement, a deletion and a change that leaves no Activity entry are each their
  own entry listed with their signers; every ordinary operation type and record
  flow is never listed. A property test over random unusual changes by a second
  member, made through Automerge's API and by encoding operations directly (list and
  map rewrites inside a change, deletions naming only some predecessors, nested and
  concurrent values, `__proto__` keys), checks every ordinary entry against what the
  generator meant and against a document rebuilt from the change's ancestors, and
  that every entry reads the same after storage.
- **Activity index after a large batch** (`activity-index`). Forked, retried and
  unattributed changes that arrive together are published in one step, and match a
  rebuild from nothing. Readers keep the
  previous cut meanwhile. New membership records add only their own rows. A deletion,
  a write into another change's event or a replaced record rebuilds the index, with
  nothing rendered twice and every edit that arrived meanwhile in it. So does a batch
  that would replace too many shown entries at once. An interrupted update leaves no
  rows behind.
- **Activity after a membership record** (`activity-members`). Three computers go
  through new agents, agents and guests that write before their record, changed names
  and roles, concurrent records, removals, a removed person admitted again and records
  that cannot be read. After each step every row, filter, count, warning, task History
  and authorship matches a render from nothing on every computer, and only a step that
  can alter any row rebuilds the index. A record that arrives during an update rebuilds
  it, and so does one that can alter more rows than an update may replace. Records
  that stay invalid are not verified again. After a crash between
  a record and its rows, the next start rebuilds; a normal restart keeps the index.
- **Board view built from the one before it** (`board-reuse`, `activity-members`). After every
  kind of edit, concurrent edits, a change outside any operation and unreadable data, the board
  a page gets equals one read whole, and an unchanged record is the same object. A comment is
  listed again when only the verdict on its change is different.
  A stored entry that cannot be read, or that does not say what it wrote, has the board read
  whole. What is remembered of past changes has a fixed size. An edit elsewhere does not look
  up the writers of a comment already known to be its author's own.
- **Content read through Automerge** (`automerge-history-reads`, `change-content`,
  `entry-failures`). getAll, keys and length with heads are faithful at a past head;
  getConflicts on a view reports that view's conflicts; materialize applies a
  `__proto__` key as a prototype; Automerge refuses an operation on an object no
  change made. An element inserted, replaced and deleted naming only its insertion is
  shown as Automerge reads it. Identifying fields under a `__proto__` map, Infinity,
  bytes, a date, a counter or a large integer make a change unrecognised. A change
  Automerge cannot decode, a change time no date can show, an entry the browser
  cannot describe and an unreadable board record each fail on their own.
- **Writes match the entry** (`operation-writes`, `signed-entries`). Every operation
  type written as the real path writes it matches; each of its writes altered, left
  out, or joined by an extra write is reported with both sides in words. A comment
  entry saying "Ready for review" whose change wrote "Approved for deployment" is
  listed under Bob's signer as not matching what it did, on two peers.
- **Current-state authorship** (`signed-entries`, `event-copy`). An edit inside a
  list of Alice's field value counts against that value, also when it lost to a
  concurrent value; a value with no alternatives is listed too. A deletion claiming
  Alice's name carries its own review state and signer. The edit form credits the
  change that wrote the current value, unconfirmed while that change is unread or flagged.
- **Acceptance gate.** `test/acceptance-components.test.js`: the gate's stable
  attribution comparison ignores replica-specific labels, fails replicas that
  disagree on a signer, fails a signer other than the machine that performed the
  operation, checks baseline operations' payloads against what enrollment intends
  and records, compares flag values, later alterations, unusual writes,
  replacements and write differences, refuses an entry whose writes differ even when
  every replica agrees, and refuses a missing machine ID, an altered entry or
  anything listed for review.

When the outcome matches but the verdict reason differs, the Activity warning
names the claimed and written reasons. The verdict test in
`test/operation-writes.test.js` also checks missing and unexpected reasons.
