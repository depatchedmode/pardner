# Recover a local client

Use the recorded Pardner revision, Node 24.11.1 and matching dependency locks.
Keep prior installations intact. The [local client's](PARDNER-CLIENT.md) private
registry, machine key and project runtimes must be recovered together.

## Inspect and export retained work

```sh
node bin/pardner.js client list --data /private/path/client
node bin/pardner.js client show --data /private/path/client --project PROJECT_ID
node bin/pardner.js client export --data /private/path/client --project PROJECT_ID \
  --output-file /private/path/project-content.json
```

`show` includes public Actor/device metadata. The private
`pardner-workspace-view-v1` export contains the materialized workspace document,
including task content and authored history. It requires a confirmed local save
and performs no remote read. The **local operator** can export retained work after
revocation; browser and agent credentials cannot invoke this route. Keep the
project ID from a prior receipt when a revoked project disappears from `list`.

The export excludes service/enrollment credentials, but user-authored content
can still be sensitive. It is not an Automerge replica, excludes external files,
and cannot restore enrollment or delivery leases. Copying its content into a new
project does not reproduce operation identity or history. Use a cold backup below.

## Make a complete cold backup

1. Record the code revision, Node version, both lockfile hashes and `client list`.
   Keep the machine ID (`device.machineId`), project IDs, Actor IDs, roles and
   local save/sync status. Require
   `savedLocally: true` and no storage error; record pending sync as pending.
2. Stop the client gracefully with Ctrl-C in its owning terminal and wait for
   exit. Its supervised project children stop with it. Do not copy a live
   directory or kill unrelated services. Diagnose a failed stop before backing up.
3. Copy the **entire** directory to a new private destination outside the source:

   ```sh
   umask 077
   client_source=/private/path/stopped-client
   client_backup=/private/path/client-backup-2026-11-06
   test ! -e "$client_backup" && cp -Rp "$client_source" "$client_backup"
   ```

   Keep `client.sqlite` and its sidecars, `machine-key.pem`, all `projects/`
   directories, each `workspace.json`, Automerge `repo/` (which holds both the
   board and its signature document), each project's `records.sqlite` with its
   membership records, highest verified hub notes and local route override, the `signatures.sqlite`
   signature cache and all database sidecars, hub
   `deliveries.sqlite` and other private files. Copying only `repo/` loses
   identity, admission, retry and delivery state. Without `machine-key.pem` the
   restored directory is refused. Without a project's `records.sqlite`, records
   since deleted from that project's document are lost. Without its
   `signatures.sqlite`, signatures since deleted from the signature document are
   lost here, and so are this machine's own signatures that the signature document
   had not saved yet: those changes stay on the board but show as unattributed.
   The signature cache also holds equivocation reports with the signatures that
   prove them. A lost report comes back when a peer carrying the conflicting
   change sends it again. The disposable `activity-v4.sqlite` index can be
   omitted along with its SQLite sidecar files. The local service can derive
   Activity again from the restored replica and its trust evidence.
   **A backup is a credential.** It holds the machine key, so anyone with a copy
   can sign as this machine. Keep backups as private as the original, with the
   key at mode 0600.
4. Back up external files/attachments separately and record restore paths. Save
   browser drafts first: browser storage and unsaved drafts are separate. Preserve
   external harness inbox/effect ledgers when used; the hub delivery database does
   not replace those durable receipts and effects.

Keep an independent backup. Synchronization can propagate deletion or corruption.

## Restore into a fresh installation

1. Install the recorded revision and Node/dependencies, then build the UI. Stop
   the original client. Only one active copy of a restored device/replica identity
   may run: restoration replaces a device rather than enrolling another one.
   Running both copies duplicates the machine key. The hub reports two live sync
   sessions for one machine in its project status (`client show` on the hub, and
   its status line) but does not refuse either; the remedy is `machine.remove` and
   a fresh client directory paired as a new machine.
2. Copy the complete backup into a **new** private directory with the no-overwrite
   command above. On another machine, transfer it securely, preserve private modes
   and make files owned by the account running Pardner. Do not delete old installs.
   **If the restored client hosts projects**, read [a restored hub](#a-restored-hub)
   and isolate the host **before starting the client** in step 3: automatic
   file-identity detection does not catch every restore, an existing reverse
   proxy or tunnel forwarding to the saved loopback port can reach the hub as
   soon as it starts, and persisted [Tailcat sharing](PARDNER-CLIENT.md#sharing-a-project-with-other-computers)
   restarts automatically (`tailcat serve`) if sharing was enabled in the backup.
3. Start and open the recovered client:

   ```sh
   node bin/pardner.js client serve --data /private/path/restored-client
   # In another terminal:
   node bin/pardner.js client list --data /private/path/restored-client
   node bin/pardner.js up --data /private/path/restored-client
   ```

   The saved port is reused. A non-authority client may choose another local port
   with `--http-port`; issue a fresh `pardner up` link there. Do not initialize a
   new identity or create replacement projects in restored data. Incompatible
   formats fail instead of migrating old installations automatically. Clients
   require registry version 6 and board schema 14. Pardner
   preserves the earlier registry and project data and may create an empty
   lock file when checking a directory. Use the older release's `client export`
   to recover readable content from an older installation. Start this release
   with a fresh directory and new projects. If a current backup's key is
   missing or unusable, restore the directory's own key at mode 0600.
4. Compare identity, device and machine IDs, project IDs and content with the
   backup record. A restored client is the same machine and signs as it. Each
   time it opens a project it draws a new actor suffix, so its changes and those
   of the original, if the original also runs, never reuse an actor and sequence
   number and merge without corrupting history; running both is still a
   duplicated credential (step 1). On start it writes back into the signature
   document any signature from its cache that the document lacks.
   Enrolled replicas reopen without their authority; new local edits remain
   pending sync. Enrollment and delivery claims require the authority. Remote
   presence cannot be inferred while it is unavailable.
5. Reconnect and check convergence and explicit hub acknowledgement. Retry an
   uncertain operation with its original ID and payload. Retain the source backup
   until the restored content, external files and dependencies are confirmed. If
   the restored client hosts projects, verify each hosted project's waiting
   status and resume conditions under [a restored hub](#a-restored-hub) before
   reopening general member access.

## Replace the authority host

Restore its **complete cold backup**, including admission and delivery databases.
Route the public HTTPS origin to the replacement host's enrollment and
replica endpoints. If the origin changed, a member can follow a signed move
or [repoint locally](PARDNER-HUB-SERVICE.md#change-the-hub-address). This
requires the original machine key and project. An unreachable member with
no other contact needs the new address from the operator. Stop or isolate
the old authority before exposing its replacement.
To move a working hub to another machine, follow the
[hub service guide](PARDNER-HUB-SERVICE.md#move-the-hub-to-another-machine).

Check project identity and content locally, reconcile revocations made after the
backup, then restore the route. A stale backup can roll back credential revocations
and delivery acknowledgements. Synchronized task data cannot reconstruct those
decisions. Use a current complete backup and separately preserved security/receipt
records, or keep admission closed until those decisions are reconciled.

### A restored hub

Resume is saved before the hub serves again. Concurrent resume attempts are serialized;
a failed state-file write reports an error and leaves the hub waiting.

The hub admits a machine only while the records it holds say that machine is a
member, and a stale backup lacks removals made after it was taken. When a hosted
project detects a restore or stale state, it **waits**: it serves no other
machine, accepts no sync and enrolls nobody. The board on the hub computer itself
keeps working, and its owner can still remove machines.

How the hub knows it may be stale (wall-clock time plays no part):
- **The record store identity changed.** At startup the hub compares the inode
  of `records.sqlite` with the one saved in `hub-state.json`. A different inode
  always triggers a wait. If both identities include a creation time, a change
  in that time also triggers a wait, even if the restored file reused the inode.
  If either time is missing, only the inode matters. On the next start after an
  inode-only backup or upgrade, the hub saves `ino:birthtimeNs` only if the
  filesystem reports a nonzero `birthtimeNs`. Otherwise it saves just the inode.
- **A member saw a later state.** The hub signs a checkpoint (its start count, a
  random run ID and its record count) into every handshake, and each member keeps
  the newest one. A member presenting a checkpoint the hub never reached, such as
  one from a run the restore lost, shows that the hub is behind even when its files
  look untouched (a filesystem snapshot rolled back in place).
- **Its own state file is missing.** A hub that already holds a project but has
  no `hub-state.json` can't tell whether it was restored, so it waits too.
  Its start count is unknown: only a checkpoint with more records than the restored
  store, followed by verified records extending the store to that count, can vouch.
  Otherwise use the operator resume below; a checkpoint from an old run is not proof.

Where automatic file-identity detection has limits:
- **Missed restore detection.** File identity alone will not start a wait when
  the inode matches and the creation times either match or cannot be compared.
  Examples include the following cases.
  - A filesystem that reports no creation time (`birthtimeNs` is `0`, such as
    older Linux kernels, NFS, or some tmpfs/FUSE/overlayfs mounts), where the
    hub falls back to inode-only comparison and an in-place copy that reuses the
    freed inode is not detected at startup.
  - A cold backup captured by an older build whose `hub-state.json` contains
    only an inode, if restored in place on a filesystem that reuses the inode.
  - An in-place filesystem snapshot rollback or block-level disk restore (or a
    copy tool on a filesystem that both reuses inodes and preserves creation
    time), where inode and creation time are both unchanged.
  In these cases the hub only learns it is behind once a member with a newer
  checkpoint connects (`behind`), unless you use the safe manual procedure below.
- **Delayed normal restart (false-positive wait).** A move across filesystems
  triggers a `restored` wait if the inode changes or both creation times are
  available and differ. The hub does not compare device IDs, so crossing a
  filesystem boundary alone is no guarantee of detection. Even on the same inode,
  a truncated or unreliable creation time can trigger a wait if it differs from
  the saved time. A member can vouch or you can confirm with `pardner client resume`.

The waiting state is saved in `hub-state.json`, in the same write as the new file
identity, together with the point checkpoints are compared against (the state the
restored files represent, or where the hub was when it learned it was behind) and
the newest checkpoint a member has shown. It survives any number of restarts and
a process kill at any step: restarting does not end the wait or move the point a
member's checkpoint is compared with, so a member that saw a later state can still
vouch however often the hub restarted first.

While it waits, other machines are told `HUB_WAITING` ("This hub was restored or
fell behind, and waits to catch up with a current member machine…"), which their
clients treat as an outage: they keep saving locally and show "the hub is catching
up after a restore". The hub's own status line shows "Restored hub · waits for a
member machine, or pardner client resume, before serving others", and `client show`
reports `status.hub.waiting` with its reason.

How it resumes:
- **A member that saw a later state connects.** Every machine that proves its key
  sends the records it holds, which the hub adds to its grow-only store. This needs
  a history of at most 4,000 records; past that, the operator resumes. A member
  still listed after those records are applied can vouch if its checkpoint is
  ahead of the point saved when the wait began. For `restored` or `behind`, that
  means a higher start count, a different run ID at the same start count, or
  more records. For `state-missing`, the checkpoint must show more records and
  verified records must extend the store to at least that count. The hub then
  resumes and refuses machines whose removals it now holds.
- **The operator confirms nothing newer exists.** When no member synced after the
  backup was taken (every member's checkpoint is from before it), nobody can vouch.
  Check that no machine holds newer state, then run on the hub computer:

  ```sh
  node bin/pardner.js client resume --data /private/path/restored-client --project PROJECT_ID
  ```

Either way the hub saves that it resumed before it serves anyone, and its next
start number exceeds every one it reached or was shown before, so its new
checkpoints are ahead of the lost run's.

**Joins waiting for approval.** A backup taken after an invitation was issued
but before a machine sent its join request holds the invitation, not the
request. That machine sends its saved request again on its next poll and keeps
its request ID; until the hub resumes it is told the hub is unreachable. The
approver then sees and approves the request as before. If the invitation was
revoked, has expired or has no request slot left, the joining machine is told
which, and what to ask for.

**Removed machines may still vouch.** A machine that synced after the backup
and was later removed while offline may hold a checkpoint ahead of the backup.
Sync in the same run without record growth does not put it ahead. If the machine
connects first, the restored hub still lists it as a member, and it meets the
conditions above (including the record requirements for `state-missing`), it
can resume the hub and receive data until the hub learns of the removal.
Detecting inode reuse alone does not close this window.

**Safe manual fallback and access control.** Use this procedure whenever
automatic detection may miss a restore (snapshot rollback, a filesystem without
reliable creation times, or an older inode-only backup) or whenever a machine
may have synced after the backup and been removed offline later:
1. Isolate the restored hub from general member traffic **before starting it**.
   Loopback binding alone is not sufficient isolation if an existing reverse
   proxy, tunnel, or ingress on the host still forwards to the saved loopback
   port, or if Tailcat sharing (`pardner client share --on`) was enabled in the
   backup—Tailcat sharing persists across restarts and automatically launches
   `tailcat serve` forwarding into its loopback listener. Keep the old host
   stopped or isolated, stop or disconnect any proxy/tunnel/ingress pointing at
   the saved port, and if Tailcat sharing may be enabled in the backup, keep
   the host offline from the network (or block Tailcat/outbound network access)
   until you start the client locally and run
   `pardner client share --project PROJECT_ID --off` for each shared project.
2. If file-identity detection might not trigger, delete
   `projects/<project-key>/hub-state.json` in the restored directory before
   starting the hub so it is guaranteed to enter `state-missing` wait.
3. Start the hub locally and verify its origin, `device.machineId`,
   `machine-key.pem` mode `0600`, project ID, membership (`client people
   --json`), signing/attribution status (`client show`), acknowledged work,
   delivery receipts and separately backed-up external files.
4. Reconcile any post-backup removals locally while the hub is still isolated
   and waiting (`pardner client revoke --kind machine ...` works locally on the
   hub while waiting and does not end the wait)—or connect only a known-current
   member first to bring the hub up to date.
5. Run `pardner client resume --project PROJECT_ID` if the hub is still waiting
   after your checks, confirm `status.hub.waiting` is `false`, and only then
   reopen the public reverse proxy/tunnel or re-enable
   `pardner client share --project PROJECT_ID --on` for general member access.

Peers can supply newer document changes after reconnecting. Check every expected
acknowledged operation, not just equal heads. A replica's document alone cannot
recreate hub admission/lease state. Without a complete authority backup, preserve
and export surviving work; a new project and explicit re-enrollment are a separate
recovery decision.

## Lost or removed machine

On a surviving machine of the same person, run `client people --project
PROJECT_ID --json`. Find the person under `people.people[]`, select the lost
machine under `machines[]`, and copy that machine's full DID from its `id`
field. The board and the text roster show the last six characters of that DID.
`client show` also lists full machine DIDs under `membership.machines[].id`.

```sh
node bin/pardner.js client revoke --data /private/path/surviving-client \
  --project PROJECT_ID --kind machine --id LOST_MACHINE_ID \
  --operation-id remove-lost-machine-2026-11-06
```

This signs a `machine.remove` record, which the hub records through its gate. The
hub must be reachable. Retry uncertain requests with identical IDs and arguments.
The owner or an admin can also remove the machine. A machine cannot remove
itself. Removal also ends that machine's sync and signed sessions at the hub at
once, and the invitations it issued.

Pair the replacement as a new machine: start Pardner with a fresh client directory
on the new computer, join a **My device** invitation from a surviving machine, and
approve it there after comparing the confirmation code. A removed machine key never
returns; a restored backup of the removed directory is refused too.

**A person who lost every machine.** The owner or an admin pairs a new machine for
them: create a My device invitation for that person (`client invite --purpose
device --person PERSON_ID`), join it from a fresh client directory, and approve it
after comparing the code. The new machine joins the same person, so their past
work stays attributed to them. Remove the lost machines as well. Matching Git name
or email proves nothing; only an approval links a machine to a person.

**The owner lost every machine.** Admins keep admitting and removing members, but
nobody can remove or demote an admin any more, because only the owner can. Owners
should pair a second machine early; Pardner suggests it when a project is created.
If the owner's machines are all gone, the remedy is a new project. A cold backup
of an owner machine restores that machine (below), which avoids this.

`client revoke --kind agent` revokes one of this machine's own agents locally; a
new Agent invitation joined on this machine restores it. Downloaded data cannot be
erased remotely. A removed machine's local operator may export retained content
but cannot acquire new remote authority. Offline clients keep last-known access
until they reconnect. These steps do not claim full key rotation or recovery from
compromise of the hub or of a complete client backup.

## Evidence boundary

`test/client-recovery.test.js` exercises cold copies restored into new directories,
offline work/retries, authority replacement at the same address, project isolation,
invitation recovery, delivery acknowledgement replay, removal of a lost machine by
its owner's other machine and private local export after removal.
`test/trust-enrollment.test.js` covers pairing by an admin for a person who lost
every machine, and re-admission as a new machine key or a new person.
`test/native-replica-auth.test.js` restores a hub from a cold backup after a removal:
the removed machine connecting first is refused, a member that synced after the
backup brings the removal and the hub resumes; a hub nobody can vouch for waits for
`resume`; a hub rolled back in place learns it is behind from a member's checkpoint;
and two live copies of one machine are reported. `test/hub-restore.test.js` keeps a
restored hub waiting across restarts, a missing state file, a simulated
inode-reusing copy with a different creation time, a legacy inode-only state
upgrade, and a learned "behind" state, kills the hub process at each step of the
sequence, and checks that a member can still vouch after the hub restarted. The authority restore in
`test/client-recovery.test.js` waits for `client resume`. These process/filesystem tests do not prove
power-loss durability, live-backup safety or backup of external files/harness state.
