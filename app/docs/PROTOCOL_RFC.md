# BrowserBridge Local Protocol

Status: shipped (single request/response). The streaming job model below is **Future Work**, not the current contract.
License: Apache-2.0
Date: 2026-06-12 (revised 2026-12-10 to match implementation)

## Goal

Same-machine, same-user IPC between:

- platform managed `opencli` shim
- BrowserBridge (this app)
- bundled OpenCLI core runtime

It is **not** a remote API and must not become one.

## Non-Goals

- No remotely reachable network listener. Windows uses loopback TCP for app/shim IPC because Unix sockets are not the portable baseline there.
- No browser-extension daemon protocol change.
- No remote execution.
- No per-frame bearer token on macOS/Linux (Unix socket permissions are the trust boundary); Windows loopback TCP requires a per-launch CSPRNG `authToken` read from `%LOCALAPPDATA%\BrowserBridge\server-token`.
- No replacement of OpenCLI core / adapters with Rust.

---

# Part 1 — Current Contract

This is what `src-tauri/src/lib.rs` actually implements today. The shim, the App, and tests rely on this shape.

## Transport

macOS Unix domain socket:

```text
~/Library/Application Support/BrowserBridge/browserbridge.sock
```

Windows loopback TCP:

```text
tcp://127.0.0.1:19826..19835
%LOCALAPPDATA%\BrowserBridge\server-port
%LOCALAPPDATA%\BrowserBridge\server-token
```

macOS directory requirements:

- parent directory mode: `0700`
- socket owned by the logged-in user
- stale socket removed only after connect probe fails
- no world-writable parent directory

macOS trust comes from same-user file permissions. Windows binds only to loopback (`127.0.0.1`), writes the bound port to `%LOCALAPPDATA%\BrowserBridge\server-port`, generates a per-launch 256-bit CSPRNG token (`BCryptGenRandom`) persisted to `%LOCALAPPDATA%\BrowserBridge\server-token` before binding, and rejects any request lacking a matching `authToken` with `protocol.unauthorized`.

## Framing

Newline-delimited JSON (NDJSON), one UTF-8 JSON object per line.

- one frame per line ending in `\n`
- maximum frame size: **16 MiB** (`MAX_FRAME_BYTES` in `lib.rs`)
- one request per connection, one response, then close (no multiplexing yet)
- malformed JSON, oversize frames, or unsupported version → `protocol.invalid_frame` / `protocol.unsupported_version`
- writers must flush after each frame

## Envelope

Request:

```json
{
  "v": 1,
  "id": "req_1",
  "kind": "request",
  "target": "app",
  "method": "app.status",
  "params": {}
}
```

Response:

```json
{
  "v": 1,
  "id": "req_1",
  "kind": "response",
  "ok": true,
  "result": { ... }
}
```

Fields:

- `v`: protocol version, currently `1`
- `id`: request/response correlation id
- `kind`: `request` or `response`
- `target`: `app` or `core`
- `method`: method name for `request` frames
- `params`: method payload for `request` frames
- `authToken`: required on Windows loopback TCP requests (64-char hex 256-bit CSPRNG token from `%LOCALAPPDATA%\BrowserBridge\server-token`); omitted on Unix domain sockets
- `ok`: boolean for `response` frames
- `result`: success payload
- `error`: typed error payload for failed responses

`kind: "event"` and `kind: "cancel"` are reserved for Future Work; the current server only handles `kind: "request"`.

## Methods

### `app.status`

```json
{"v":1,"id":"req_1","kind":"request","target":"app","method":"app.status","params":{}}
```

Returns App-local status (`appVersion`, backend-resolved `environment`, legacy `socketPath`, `controlEndpoint`, install method, etc.). Used by tests and the shim to verify reachability. `controlEndpoint` is the transport-neutral field new clients should read.

### `state.snapshot`

```json
{"v":1,"id":"req_2","kind":"request","target":"app","method":"state.snapshot","params":{}}
```

Returns the canonical `StateSnapshot` documented in `docs/STATE_SCHEMA.md`, including backend-resolved environment, capability, and skill-target path facts. This is the stable read for wizard / diagnostics / external tooling.

### `core.command.run`

Blocking command dispatch. There is **no streaming today** — the App waits for the child to exit, then returns one response.

Request `params`:

```json
{
  "args": ["github", "whoami", "-f", "json"],
  "cwd": "/Users/alice/project",
  "stdin": [],
  "timeoutMs": null
}
```

- `args`: argv passed to the bundled core runtime
- `cwd`: working directory
- `stdin`: byte array (camelCase JSON; `stdin: Vec<u8>` in Rust). Managed shims send this empty; they do not read inherited stdin.
- `timeoutMs`: optional command timeout override, capped by the App's `MAX_COMMAND_TIMEOUT`; missing or zero uses the built-in `COMMAND_TIMEOUT`.

Response `result`:

```json
{
  "exitCode": 0,
  "stdout": "…",
  "stderr": "…"
}
```

stdout / stderr are returned as JSON strings (UTF-8 lossy on the App side).

## Error Codes

Codes the server actually emits today:

| Code | Meaning |
|---|---|
| `protocol.unsupported_version` | `v` is not `1` |
| `protocol.invalid_frame` | malformed JSON, frame > 16 MiB, or unknown envelope shape |
| `protocol.unauthorized` | missing or invalid `authToken` on Windows loopback TCP |
| `protocol.unknown_method` | `(target, method)` not handled |
| `core.command_failed` | `serde_json::to_value` of the command response failed (rare) |

Error frames carry only `code`, `message`. `retryable`, `recovery`, `details` are **Future Work** — the current writer does not populate them.

## Security Model

Same-user local IPC.

- socket parent directory is `0700`
- reject socket paths whose parent is not owned by current user
- do not follow symlinks for socket parent validation
- do not expose socket outside user session
- do not accept remote TCP bridges; Windows TCP transport is loopback-only
- do not log full frame payloads by default
- redact environment variables that look like credentials

On macOS/Linux, socket path and `0700`/`0600` permissions are the trust boundary. On Windows, loopback binding is reinforced by a per-launch 256-bit CSPRNG auth token (`%LOCALAPPDATA%\BrowserBridge\server-token`) verified in constant time (fail-closed) before dispatching any command.

## Managed Shim Behavior

The managed `opencli` shim is installed at the platform expected path:

- macOS: `/usr/local/bin/opencli`, root-owned and installed by `.pkg` or in-app repair.
- Windows: `%LOCALAPPDATA%\Microsoft\WindowsApps\opencli.cmd`, user-owned and installed by in-app repair / installer flow.

Today:

1. Resolve the app endpoint: Unix socket on macOS; loopback TCP port from `%LOCALAPPDATA%\BrowserBridge\server-port` and per-launch token from `%LOCALAPPDATA%\BrowserBridge\server-token` on Windows.
2. Open the endpoint; if absent, launch OpenCLIApp and retry briefly (retrying once on `protocol.unauthorized` if the newly launched app rotated the token).
3. Send one `core.command.run` request with argv / cwd / no timeout override. `stdin` is always empty so ordinary shim commands do not drain shell pipelines.
4. Print stdout / stderr, exit with `exitCode`.

If launch fails the shim prints a recovery message and exits with a stable nonzero code. The shim does not contain takeover / migration logic; those belong to `.pkg` and App repair flows.

---

# Part 2 — Future Work

The streaming model below was the original Phase 6+ design. Nothing in this section is implemented. It is preserved here so the next iteration doesn't have to re-derive it from scratch — but readers should not assume any of these frames will be accepted by the current server.

## Streaming jobs (`job.*`)

Replaces `core.command.run` with a multi-frame lifecycle so long commands can stream stdout, accept stdin chunks, and be cancelled.

- `job.start` — open a job, return `job_id`
- `job.stdin` — stream stdin chunks (base64 + `eof` flag)
- `job.output` — stream stdout / stderr / diagnostic events
- `job.progress` — optional structured progress for UI (phase, message, percent)
- `job.exit` — final event with `exit_code`, `signal`, `duration_ms`
- `job.cancel` — `kind: "cancel"`; reasons: `client_closed`, `timeout`, `app_quit`, `user_cancelled`. If a browser-side action's result becomes unknowable, return `command_result_unknown`.

Adopting this requires:

- per-connection multiplexing on the socket (currently one-shot)
- a job table on the App side
- shim that demuxes `job.output` to stdout/stderr
- new error codes: `job.not_found`, `job.cancelled`, `job.timeout`, `job.spawn_failed`, `command_result_unknown`

## Computer Use helper (`cu.*`)

Reuses the same envelope and framing. The helper is a separate process; the App relays.

- `cu.observe`, etc.
- screenshots returned as file references (`state://screenshots/...`), not inline JSON
- typed permission error: `cu.permission_denied`

Likely socket: `~/Library/Application Support/BrowserBridge/helpers/cu-helper.sock`.

## Richer error envelope

When jobs land, the error frame grows to:

```json
{
  "code": "job.timeout",
  "message": "…",
  "retryable": true,
  "recovery": "Re-run with a higher --timeout",
  "details": { "elapsedMs": 30000 }
}
```

Today's server omits the last three fields.

## Versioning rules (applies once the surface grows)

- App accepts only supported major versions.
- Minor additive changes happen inside `params` / `result`.
- Removing or renaming a method requires a version bump.
- Unknown fields must be ignored.
- Unknown methods must return `protocol.unknown_method` (already true).

---

## Open Questions (still open)

- Should `state.json` be authoritative for the socket path, or should the shim derive it from Application Support every time?
- Does `job.start` need PTY support in v1, or is non-interactive command streaming enough?
- Should stdout / stderr frames be base64 only, or allow a UTF-8 fast path for common text output?
- How long should the App wait for graceful cancellation before killing child processes?
