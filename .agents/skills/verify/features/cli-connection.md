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

`node --test test/pardner-cli-auth-fallback.test.js test/client-cli.test.js`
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
- No `client-connection.json`: `NO_CONNECTION`, that filename, and the directory.
  The command does not create `client.log` or the connection file.
- `client-connection.json` whose URL does not answer: `CLIENT_NOT_RUNNING`, the
  URL, and `pardner up --data` for that directory.
- A process on that URL that rejects the client, or answers without both
  `X-Pardner-Registry-Version` and `X-Pardner-Schema-Version` headers:
  `PORT_IN_USE`, naming `client-connection.json`. `pardner up` starts nothing
  in that case. `pardner up --http-port PORT` starts this client on that port
  instead, and the launch URL is that client's.
