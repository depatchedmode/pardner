# Run a hub that stays up, and move it

The computer that created a project is its [hub](../README.md#concepts). Other
members sync only through it. If the hub sleeps, loses its network or stops,
members keep working locally, but their changes reach no one else. This guide
covers three things:

- running the hub as a service that restarts and starts at login or boot;
- reaching it from other networks through an HTTPS gateway;
- moving it to another machine without asking members to join again.

The Linux service, the nginx gateway and both moves were rehearsed with the
build at `ebbd7731` on 2026-12-18. That rehearsal checked only the syntax of
the original macOS system daemon. [#441](https://github.com/depatchedmode/pardner/issues/441) has the
results.

## What a member needs from the hub

A member keeps two things about its hub.

- **Its address.** When a member joins, it saves the origin of its invitation,
  such as `https://hub.example.com`. A verified move can replace that route.
- **Its machine key.** Members check every connection against the key that
  signed their enrollment. The hub must also remain a project member. Only the
  client that created the project serves it today. Keep its `machine-key.pem`
  with the rest of its data directory when you move it.

So use an address you control and can point at another machine later, such as
a DNS name or a named tunnel. Do not use a bare IP address or a Cloudflare quick
tunnel, whose hostname changes every time it restarts. Keep the whole data
directory together. A new address can reach the same machine identity. A
different key still requires a separate enrollment.

## Publish a hub promise

Hosting alone does not publish a promise. A human on the hosting computer
can opt in for a project. Use the same data directory as the running client.

```sh
pardner client hub --project ID --publish
pardner client hubs --project ID
```

The machine signs a promise to stay reachable, store the full accepted
board, signatures and project records, and forward them unchanged to current
members. It can read all of this data. The note lists limits and whether the
machine also handles enrollment and delivery leases. It grants no rights.
Members can run the second command offline. Add `--json` to inspect the
signed records. An active promise does not prove the machine is online.

The note shares the configured `--public-url` with all project members
when it looks like a public HTTPS origin. Loopback, private IP literals and
local names such as `.local` stay private. Check any DNS name before publishing
it, since the same name can resolve differently on different networks. The client never copies an invitation or a temporary
sharing route into the note. Published addresses can remain in document
history.

Each promise lasts **14 days**. While serving, the client renews it after
**7 days**. After downtime it catches up once. A restored hub waits for
reconciliation first. Use `client hub --project ID --renew` to renew early.
If the address or protocol changes, publish explicitly again. An expired
promise keeps its number, and members can still reach the pinned machine
for updates. Check `client hubs` on the host for renewal errors.

**Retirement stops members from dialing this hub once they learn of it.**
Use `client hub --project ID --retire` only when you intend to end service.
It stops renewal and leaves the local data and process intact. You can add
`--successor MACHINE_DID` to suggest another current member. It does not
transfer hosting or change a pin. A conflicting pair at the same number
also suspends dialing. Only a higher signed number resolves the conflict.
With only one route today, a disconnected member may have no way to learn
of a later offer. Local edits remain available.

## Run the hub as a service

Install Pardner as in the [README](../README.md#install), with Node 24.11.1. The
examples below use these paths. Change them to suit your machine.

| What | Linux | macOS |
| --- | --- | --- |
| Node 24.11.1 | `/opt/node/bin/node` | `/usr/local/pardner/node/bin/node` |
| Pardner checkout | `/opt/pardner` | `/usr/local/pardner/pardner` |
| Account the hub runs as | `pardner` | `pardner` |
| Data directory | `/var/lib/pardner/client` | `/Users/pardner/pardner-hub` |
| Loopback port | `47100` | `47100` |
| Public address | `https://hub.example.com` | `https://hub.example.com` |

Give the hub its own account and fix the port with `--http-port`, so the gateway
always knows where to forward. Pardner saves the port and `--public-url` in the
data directory. The examples for system services also include them in the service
definition. The macOS login item reuses the saved settings.

Run CLI commands as the hub's account, against the same data directory. They
talk to the running service; they do not start a second one. On Linux:

```sh
pardner_hub() { sudo -u pardner -H /opt/node/bin/node /opt/pardner/bin/pardner.js "$@"; }
pardner_hub client list --data /var/lib/pardner/client
```

A new hub needs an identity and a project before anyone can join. Start the
service first, then:

```sh
pardner_hub client identity --data /var/lib/pardner/client --name "Ada" --email ada@example.com --operation-id identity-1
pardner_hub client create --data /var/lib/pardner/client --name "Our project" --operation-id create-1
```

The board of the hub computer stays available on that computer only:
`pardner_hub up --data /var/lib/pardner/client --output-file FILE` writes a
one-time sign-in link to `FILE`.

To turn an existing hub into a service, for example one started with
`pardner up` on a laptop, stop it with `pardner client stop` and follow
[Move the hub](#move-the-hub-to-another-machine). The new location can be a
different account on the same computer.

### Linux: systemd

Save this unit as `/etc/systemd/system/pardner-hub.service`:

```ini
[Unit]
Description=Pardner hub (pardner client serve)
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=pardner
Group=pardner
Environment=HOME=/var/lib/pardner
ExecStart=/opt/node/bin/node /opt/pardner/bin/pardner.js client serve --data /var/lib/pardner/client --public-url https://hub.example.com --http-port 47100
Restart=on-failure
RestartSec=5
KillMode=mixed
TimeoutStopSec=30
UMask=0077

[Install]
WantedBy=multi-user.target
```

```sh
sudo useradd --system --home-dir /var/lib/pardner --create-home --shell /usr/sbin/nologin pardner
sudo chmod 0700 /var/lib/pardner
sudo systemctl daemon-reload
sudo systemctl enable --now pardner-hub
systemctl status pardner-hub
```

- **After a crash** systemd starts it again 5 s later. In the rehearsal a
  `kill -9` was followed by a restart 5.2 s later. A member's write saved during
  the outage reached the hub after the restart.
- **After a reboot** it starts with the machine. In the rehearsal it was running
  6 s after boot, and the member synced both ways.
- **A deliberate stop stays stopped.** `systemctl stop pardner-hub` and
  `pardner client stop` both end with exit status 0, so systemd does not
  restart the hub.
- **`KillMode=mixed` matters.** The hub runs one child process per project.
  With systemd's default kill mode, `systemctl stop` sends SIGTERM to the
  children too, and the rehearsal saw a project's child killed by that signal
  before the hub could stop it. With `mixed`, only the main process gets
  SIGTERM, and it stops each child itself; the child exited with status 0. A
  stop takes well under a second.
- **Logs** go to the journal: `journalctl -u pardner-hub`. The hub logs one
  JSON line when it starts, and little else. Check its state with
  `pardner_hub client show --project ID --data /var/lib/pardner/client`:
  `project.status.hub` says whether it waits after a restore, and
  `project.status.syncPeers` lists the connected members.

### macOS: launchd

A laptop that sleeps stops serving, whatever runs it. On a Mac that should
stay up, turn off sleep while it is on power (System Settings → Energy, or
`sudo pmset -c sleep 0`). A closed laptop lid still sleeps.

**Start at login.** In a Mac terminal, `npm run setup` asks whether to start
the default client at login and keep it running. Enter means yes. A fresh install leaves the first start to `up` or the next login.
For a separate hub directory, decline the default item and enable one for
that directory. For example, as the hub user:

```sh
pardner up --data /Users/pardner/pardner-hub --http-port 47100 --public-url https://hub.example.com
pardner client autostart on --data /Users/pardner/pardner-hub
pardner client autostart status --data /Users/pardner/pardner-hub
```

This installs a LaunchAgent in `~/Library/LaunchAgents`. It needs no sudo.
The default label is `app.pardner.client`. Other data directories have a
suffix. Check `status` for the exact log in `~/Library/Logs` (mode 0600).
The old `client.log` in the data directory stops growing during supervision.
Run `on` again after changing the checkout or Node. `up` warns if they differ.

The item uses `KeepAlive` set to true. Pardner handles SIGTERM and can exit
successfully. Limiting restarts to `SuccessfulExit` false would leave it down
after that signal. `pardner client stop` unloads the item until `pardner up`
or the next login. `pardner client autostart off` removes it, keeping a
running service up. Use the same `--data` for every command.

A login item runs only during that user's session. After reboot the hub stays
down until that user logs in. It cannot serve while the Mac sleeps.

**Start at boot.** If you need service before login, use a system daemon
instead. Never run both for one data directory. Stop and disable the login
item first. Save this as `/Library/LaunchDaemons/app.pardner.hub.plist`. The
daemon starts at boot and runs as `UserName`.

```xml
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>app.pardner.hub</string>
  <key>UserName</key>
  <string>pardner</string>
  <key>ProgramArguments</key>
  <array>
    <string>/usr/local/pardner/node/bin/node</string>
    <string>/usr/local/pardner/pardner/bin/pardner.js</string>
    <string>client</string>
    <string>serve</string>
    <string>--data</string>
    <string>/Users/pardner/pardner-hub</string>
    <string>--public-url</string>
    <string>https://hub.example.com</string>
    <string>--http-port</string>
    <string>47100</string>
  </array>
  <key>EnvironmentVariables</key>
  <dict>
    <key>HOME</key>
    <string>/Users/pardner</string>
  </dict>
  <key>Umask</key>
  <integer>63</integer>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>ThrottleInterval</key>
  <integer>10</integer>
  <key>ExitTimeOut</key>
  <integer>30</integer>
  <key>StandardOutPath</key>
  <string>/Users/pardner/Library/Logs/pardner-hub.log</string>
  <key>StandardErrorPath</key>
  <string>/Users/pardner/Library/Logs/pardner-hub.log</string>
</dict>
</plist>
```

```sh
sudo -u pardner mkdir -p /Users/pardner/Library/Logs
sudo -u pardner touch /Users/pardner/Library/Logs/pardner-hub.log
sudo -u pardner chmod 600 /Users/pardner/Library/Logs/pardner-hub.log
sudo plutil -lint /Library/LaunchDaemons/app.pardner.hub.plist
sudo launchctl bootstrap system /Library/LaunchDaemons/app.pardner.hub.plist
sudo launchctl print system/app.pardner.hub
```

`Umask` 63 is octal 077. The daemon restarts the client even after a clean
exit, including `pardner client stop`. To keep this system daemon stopped, run
`sudo launchctl bootout system/app.pardner.hub`. Check restart, boot, shutdown
and log permissions on your own Mac before relying on this recipe.

## Reach it from other networks

Pardner listens on loopback only. Another network reaches the hub through an
HTTPS gateway that you run and name with `--public-url`. The gateway must:

- forward only `/pardner/client/v1/enroll` and `/pardner/client/v1/replica/` to
  the loopback port. The rest of the client, including the board, stays private;
- pass the `Host` header unchanged. The hub refuses a request whose host is not
  the public address's;
- pass WebSocket upgrades on the replica route.

This nginx site was used in the rehearsal (nginx 1.24.0, Ubuntu 24.04):

```nginx
map $http_upgrade $pardner_connection {
  default upgrade;
  ''      close;
}
server {
  listen 443 ssl;
  listen [::]:443 ssl;
  server_name hub.example.com;
  ssl_certificate     /etc/nginx/pardner/hub.crt;
  ssl_certificate_key /etc/nginx/pardner/hub.key;
  location = /pardner/client/v1/enroll {
    proxy_pass http://127.0.0.1:47100;
    proxy_set_header Host $http_host;
  }
  location /pardner/client/v1/replica/ {
    proxy_pass http://127.0.0.1:47100;
    proxy_http_version 1.1;
    proxy_set_header Host $http_host;
    proxy_set_header Upgrade $http_upgrade;
    proxy_set_header Connection $pardner_connection;
  }
  location / { return 404; }
}
```

Caddy passes the host and upgrades by default. This site was not run in this
form; the [#215 rehearsal](https://github.com/depatchedmode/pardner/issues/215#issuecomment-7831415332)
used `reverse_proxy` with Caddy 2.10.2:

```caddyfile
hub.example.com {
  @pardner path /pardner/client/v1/enroll /pardner/client/v1/replica/*
  handle @pardner {
    reverse_proxy 127.0.0.1:47100
  }
  respond 404
}
```

**Idle connections.** nginx closes a quiet connection after 60 s by default, and
`cloudflared` after 125 s. The hub pings each member every 5 s, so neither
default ends a session. In the #215 rehearsal one session stayed open for 140 s
with nothing written, through Caddy, nginx and a Cloudflare quick tunnel. This
rehearsal saw the same through nginx. A named Cloudflare tunnel was not
measured.

## While the hub is down

Members keep working, and so do their agents on accepted work:

- **Writes save locally.** A member's status shows `savedLocally: true` and
  `syncPending: true`. `syncError` gives the cause, for example
  `Unexpected server response: 502` from a gateway with no hub behind it, and
  `acknowledgementError` reads `Project authority unavailable; retry this attempt`.
- **A slow link is not an outage.** Once the hub has admitted a member, neither end
  drops a connection on which bytes still arrive, so a long catch-up finishes, as
  does a first download at 100 kbps or more. A member
  that sleeps or leaves the network shows as offline after 15 to 20 seconds.
- **A sleeping hub is noticed within about 15 seconds.** It closes no
  connections, so a member counts it gone, with `hubConnected: false`, once
  nothing has arrived for 15 s. Behind a gateway that answers WebSocket pings
  itself, the gateway's answers count, so a sleeping hub can go unnoticed there.
- **New joins wait.** Joining and approving need the hub.
- **New delivery leases wait.** The delivery ledger is on the hub, so an
  agent's `mentions claim-next` and `mentions pending` fail with
  `HUB_UNAVAILABLE`, and acknowledging a mention waits too. Work the agent
  already accepted carries on: its comments and task changes save locally.
- **Members reconnect by themselves.** They retry every 1 to 4 s. In the
  rehearsal a member's pending write reached the hub within seconds of its
  restart, with nothing to do on the member.

## Back it up

Sync is not backup ([#165](https://github.com/depatchedmode/pardner/issues/165)):
members hold the board, but not the hub's records of admissions, invitations
and deliveries. Take a cold backup of the **whole** data directory as the
[recovery guide](PARDNER-CLIENT-RECOVERY.md#make-a-complete-cold-backup)
describes: stop the service, copy the directory, start it again.

```sh
sudo systemctl stop pardner-hub
sudo sh -c 'umask 077; test ! -e /backup/pardner-hub-2026-12-18 && cp -Rp /var/lib/pardner/client /backup/pardner-hub-2026-12-18'
sudo systemctl start pardner-hub
```

The directory holds the hub's identity and every project it has joined or
hosts:

- at the top: `machine-key.pem` (the hub's identity), `client.sqlite` (the
  registry: projects, saved port and public address, browser and agent
  credentials) and `client-connection.json`;
- for each project, under `projects/`: `workspace.json`, the board in `repo/`,
  membership records and saved hub notes in `records.sqlite`, `signatures.sqlite`, the delivery
  ledger and its leases in `deliveries.sqlite`, the restore state in
  `hub-state.json`, first-download `pins/`, `control.sqlite`,
  `cursor-cloud.sqlite` and the rebuildable `activity-v4.sqlite`.

A backup holds the machine key, so it is a credential: keep it as private as the
hub. Pardner stores no attachments. Files that tasks refer to need their own
backup.

A hub started from a backup copy waits before it serves anyone. Follow
[a restored hub](PARDNER-CLIENT-RECOVERY.md#a-restored-hub). A backup older than
the hub's last state brings back removals, invitations and delivery decisions as
they were when it was taken.

## Change the hub address

While the old gateway still works, announce the next origin on the host.
Run the first command for each project and check the number on an online
member with the second command.

```sh
pardner client hub --project ID --publish --url https://next.example.com
pardner client hubs --project ID
```

Configure the new gateway for the same enrollment and replica endpoints,
then restart the **same** hub with `--public-url https://next.example.com`.
The announcement alone does not change what the hub serves. Weekly renewal
resumes when its configured URL matches the offer. Keep the old gateway
available as long as practical. A member can keep working there while the
new gateway comes up. A failed probe retries after ten seconds. Check the
pinned machine, current origin and any pending move with `client hubs`.

For a private Tailscale gateway, publish its full device name and stable
tailnet ID together. This shares both with the project. Find the ID in
`CurrentTailnet.StableID` from `tailscale status --json`. Keep the rest of
that output private.

```sh
pardner client hub --project ID --publish --url https://studio.example.ts.net --tailnet TAILNET_ID
```

The member service needs a running Tailscale client with a tunnel interface
and the `tailscale` CLI on its PATH. Pardner checks the active ID, DNS suffix
and exact peer in the local network map on each new connection. If those
checks are unavailable or disagree, the previous route stays saved. Public
HTTPS moves require public addresses throughout DNS resolution. Neither
path follows redirects. Both require a trusted TLS certificate.

**If a member missed the announcement or uses a private LAN**, run these
commands on that member. Copy its existing pinned machine ID from the
first command. Confirm the address independently before contacting it.

```sh
pardner client hubs --project ID
pardner client repoint --project ID --hub MACHINE_DID --url https://hub.office.example
```

A Wi-Fi name or subnet can appear on unrelated networks. Only an explicit
local choice permits a LAN destination. Use HTTPS, or HTTP on loopback for
a local forwarder. Supply just the origin. Never paste an invitation or a
tunnel secret. The local override lasts until a higher active offer passes
the checks. A wrong endpoint can see a connection attempt. It cannot replace
the saved route without proving the pinned identity for this project over
both HTTP and WebSocket. A retired or removed hub stays blocked.

## Move the hub to another machine

Move the **whole** data directory with its machine key. Keep the same public
address or [announce the replacement](#change-the-hub-address) before stopping
the old hub. For a changed address, update the service's `--public-url` too.

A data directory is one machine identity. It moves as a whole, with every
project it hosts or has joined and the person it belongs to. If you move a hub
off the laptop you also work on, that laptop afterwards needs a fresh data
directory, joined as a new machine of the same person with a My device
invitation from the hub. Never start the old directory again.

**What moves with the directory:** the hub's identity, the projects, membership
records, invitations and join requests waiting for approval, the delivery ledger
with outstanding leases, signatures, agent and browser credentials, and the
hub's saved port and public address. In the rehearsal an agent claimed a
mention on a 5-minute lease from the old machine and acknowledged it on the new
one. Leases expire by each machine's clock, so keep both clocks synchronised.

**What does not move:** anything outside the directory. That means the service
definition, the gateway, its TLS certificate, the DNS name or tunnel, files
tasks refer to, and agents or harness inboxes running on the old machine. Browser
sign-ins on the old machine do not carry over: open the board on the new machine
with `pardner up --data DIR --output-file FILE`. People still see the old
machine's name for the hub, because the device name is saved in the directory.

**Not rehearsed:** members who joined through
[Tailcat sharing](PARDNER-CLIENT.md#sharing-a-project-with-other-computers)
dial the Tailcat route instead of a `--public-url` address. Sharing is saved in
the directory and starts again on the new machine. Whether their route reaches
it was not tested.

### Steps

1. **Prepare the new machine.** Install the same Pardner revision and Node, the
   service definition (not started) and the gateway with the same hostname and
   certificate. If you move by DNS, lower the name's TTL a day ahead.
2. **Record the old hub's state.** Run `client list` and keep
   `device.machineId` and the project IDs. For each project, `client show`
   should report `savedLocally: true`, with nothing pending.
3. **Stop and disable the old hub.**

   ```sh
   sudo systemctl disable --now pardner-hub
   ```

   For a Mac login item, run `pardner client stop` and then `pardner client
   autostart off`, both with the hub's `--data` directory. For a Mac system
   daemon, use `sudo launchctl bootout system/app.pardner.hub` and move the
   plist out of `/Library/LaunchDaemons`. The gateway can stay up. Current
   members drop the session's HTTP connections when they cannot verify a
   save reply, including a gateway's 502 page or an unsigned JSON error.
   A service error signed by the pinned hub keeps the session open.
   The edit stays saved locally and pending. The next attempt can reach
   the new gateway as soon as the member's resolver returns
   the new address. Older clients may keep trying the old connection. For those
   clients, close the old gateway's connections when switching addresses.
4. **Copy the whole directory.** Copy it to an empty path, keep its file modes
   and give it to the hub's account:

   ```sh
   sudo tar -C /var/lib/pardner -cpf - client \
     | ssh new-host 'sudo test ! -e /var/lib/pardner/client && sudo tar -C /var/lib/pardner -xpf - && sudo chown -R pardner:pardner /var/lib/pardner/client'
   ```

   `machine-key.pem` must stay mode 0600.
5. **Start the hub on the new machine and check it.**

   ```sh
   sudo systemctl enable --now pardner-hub
   pardner_hub client list --data /var/lib/pardner/client
   pardner_hub client show --project PROJECT_ID --data /var/lib/pardner/client
   ```

   The machine ID and projects must match step 2. Each project reports
   `status.hub.waiting: true` with reason `restored`. That is expected: a copy
   is a new file, and the hub cannot tell a move from a restore. No member can
   end this wait, because none has seen anything newer than the copy.
6. **Resume each project** once you have checked it:

   ```sh
   pardner_hub client resume --project PROJECT_ID --data /var/lib/pardner/client
   ```

   It reports `waiting: false`.
7. **Point the address at the new machine**: the DNS record, the proxy's
   upstream or the tunnel's connector. Members reconnect by themselves. On the
   hub, `client show` lists them under `status.syncPeers`. On a member,
   `client show --project PROJECT_ID` reports `syncPending: false` once its
   writes have reached the new hub.
8. **Retire the old directory.** Keep it stopped until the new hub has worked
   for a while, then delete it. It holds the machine key.

In the rehearsal, a hub with one member moved between two Ubuntu VMs, behind
nginx, by changing the name the member resolved. A member pointed at the new
machine before step 6 was told `HUB_WAITING` ("The hub is catching up after a
restore.") and kept saving locally. After `resume` its pending write arrived,
and writes synced both ways. Following the steps in order, a second move took
about 30 s from stopping the old hub to the member syncing with the new one.

### If the old copy keeps running

Two copies of one hub must never run. Nothing in Pardner detects it, because
the two copies never talk to each other: each serves whoever reaches it. The
rehearsal restarted the old copy after a move and saw this:

- Edits made on the old machine's own board reached no one.
- When the member was pointed back at the old copy, that copy learned from the
  member that it was behind. The member's newer state let it vouch for the old
  copy, which resumed by itself within seconds. The two copies' changes then
  merged through the member, and no task was lost. Pointing the member at the
  new copy again did the same there. The hub logged nothing either time.
- Each copy keeps its own delivery ledger. Both can grant a lease on the same
  mention, so an agent can receive it twice. Invitations and join requests
  issued by one copy are unknown to the other.
- Not observed: a member that has not yet reached the new copy holds nothing
  newer than the old one. The old copy would serve it without waiting, and
  members would be split between two hubs until one of them reached the other
  copy.

Disable the old service before the copy. Once the move is confirmed, retire
the old gateway route if it is no longer needed and delete the old directory.
