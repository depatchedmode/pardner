# CLI connection errors

## Sub-features

A command aimed at the wrong data directory says which connection file is missing
and which directory was used. A stopped service names its URL and how to reopen
that same directory. A rejected credential stays an authorization failure.

## How to get to it (user POV)

Standalone commands (`pardner status`, `pardner tasks`, and the rest of the agent
CLI) read `<dir>/connection.json`. The directory is `--data`, otherwise
`PARDNER_DATA_DIR`, otherwise `./.pardner`. Client commands (`pardner client status`
and the other commands except `up`, `serve`, and `stop`) read
`<dir>/client-connection.json`. That directory is `--data`, otherwise
`~/.pardner/client`.

## Driving it with CLI

`node --test test/pardner-cli-auth-fallback.test.js test/client-cli.test.js test/cli-errors.test.js`
(also `npm run test:cli`).

Expected:

- No `connection.json`, and no `--server` or token: `NO_CONNECTION`, the resolved
  directory, and `--data` / `PARDNER_DATA_DIR` pointing at the directory `pardner
  serve` already uses. No HTTP request is made, including when `PARDNER_HTTP_PORT`
  is set. The same code for a `PARDNER_DATA_DIR` that does not exist.
- `connection.json` present, nothing answering: `LOCAL_SERVICE_UNAVAILABLE`, the
  URL, `connection.json`, and `pardner serve --data` for that directory. The
  message does not say "sync server".
- The service rejects the credential: `AUTH_REQUIRED`, naming the URL and whether
  the credential came from `connection.json`, a supplied token, or neither.
  `--server` without a connection file still reaches the service and stays
  `AUTH_REQUIRED`.
- A `--token-file` grant whose `apiBase` is a client project API: with nothing
  answering, `LOCAL_SERVICE_UNAVAILABLE` saying the desktop client is not running
  at that URL and to open it with `pardner up`; when the request is accepted but
  never answered, that it did not answer in time; when the hub is silent,
  `HUB_UNAVAILABLE` saying the hosting computer cannot be reached; when refused, `AUTH_REQUIRED`
  naming the grant file and `pardner client agent-grant --project ID`. Neither
  mentions `pardner serve`, `connection.json` or `--data`.
- No `client-connection.json`: `NO_CONNECTION`, that filename, and the directory.
  The command does not create `client.log` or the connection file.
- `client-connection.json` whose URL does not answer: `CLIENT_NOT_RUNNING`, the
  URL, and `pardner up --data` for that directory.
- A connection the system denies (`EPERM` or `EACCES`, simulated by
  `support/blocked-network.js`), for reads, writes, `wait`, `up`, `client status` and
  `client stop`: `LOCAL_SERVICE_BLOCKED`, the URL and the system code in
  `details.cause`. It says nothing was sent, never that a write may have applied, and
  does not suggest starting Pardner. `up` starts nothing. On macOS check a real denial
  with `sandbox-exec -p '(version 1)(allow default)(deny network-outbound)'`.
- A process on that URL that rejects the client, or answers without both
  `X-Pardner-Registry-Version` and `X-Pardner-Schema-Version` headers:
  `PORT_IN_USE`, naming `client-connection.json`. `pardner up` starts nothing
  in that case. `pardner up --http-port PORT` starts this client on that port
  instead, and the launch URL is that client's.
- `--data` naming a regular file, for `pardner up`, `client status`, `status` and
  `serve`: `NOT_A_DIRECTORY`, naming that path and `--data`, with the Node text in
  `details.cause`. A path below a valid data directory that runs through a file
  (`--token-file subdir/token` with `subdir` a file): `NOT_A_DIRECTORY` naming that
  path, without `--data` advice.
- A `client.sqlite` that is not a database: `STORAGE_DAMAGED`, naming the
  directory and `pardner up --data`; the file is unchanged.
- `pardner serve` on a held HTTP or WebSocket port: `PORT_IN_USE` with the port,
  `--http-port` and `--ws-port`. The same port for both: `PORT_IN_USE` saying both
  are that port and asking for different ports or `0`, not blaming another process.
- `pardner up` or `client serve` on a directory with other files:
  `INCOMPATIBLE_SCHEMA`, and no file is added to it.
- A failure not in that table (for example `connection.json` that is a
  directory) keeps its own code and text.

## macOS login item

Run `node --test test/client-autostart.test.js` (also in `test:cli`) and
`node --test test/setup.test.js`. Use only temporary homes and a fake
launchctl. The tests start real scratch clients from the generated arguments,
check that a running client keeps its settings across both handoffs, and
check that stop unloads until up, a changed checkout is visible, and a failed
bootstrap restores ordinary service. After turning off the login item,
the connection file must identify the replacement process. The restart test
also returns the previous connection file for one probe of the reused port.
The CLI must read the new settings before comparing startup flags.
Setup needs a terminal and an answer before it can enable the item. An empty
line accepts, while EOF declines.

These tests cannot establish login, signal restart or logout behavior under
real launchd. Check those separately on a Mac with a disposable data directory.
