# BrowserBridge App RFC

Status: active
License: Apache-2.0
Date: 2026-12-10

## Goal

Build an open-source Tauri desktop companion (`OpenCLIApp`) inside the OpenCLI monorepo (`app/`) that makes OpenCLI installable, always-on, and diagnosable without requiring users to install Node or manually manage daemon lifecycle.

The app is not a large command UI. It is a menu-bar/tray product with a small popover for status/actions and a settings window for configuration.

## Non-Goals

- No MCP server.
- No built-in browser in the MVP; use system Chrome.
- No large graphical command catalog/editor in the MVP.
- No rewrite of OpenCLI core or adapters to Rust. The core runtime remains Node.js / JavaScript.
- No macOS Accessibility, AppleEvents Automation, or Windows UI Automation permission prompts in the MVP. Current BrowserBridge does not require them.
- No billing/license enforcement in the MVP.
- No CLI mode that works fully without the app running. The app owns the server lifecycle.

## Product Shape

### Menu-Bar Popover

Primary entry point, inspired by a Spotlight-style launcher.

Content:

- Top command/status input: quick actions such as `doctor`, `auth status`, `restart server`, `open logs`.
- Quick chips: Chrome, Extension, CLI, Server, Account.
- Main status card: `Ready`, BrowserBridge connected, CLI installed, server running, and connected Chrome profile count.
- Footer actions: Settings, Diagnostics, Help, More.

The popover answers: "Can OpenCLI work right now?"

### Settings Window

Secondary surface, opened from the popover. Uses React 19, Tailwind CSS v4, shadcn/ui (`base-nova`), and Base UI (`@base-ui/react`) in a native desktop window.

Pages:

- Overview: overall app, CLI, runtime, daemon, BrowserBridge, extension, and profile health.
- Features: auth refresh, platform keep-awake where supported, Launch at Login, and explicit OpenCLI Skills install to Claude/Agents folders.
- Appearance: language and theme.
- System: updates, diagnostics export, versions, links, wizard reset, and BrowserBridge uninstall.

### First-Run Onboarding

Steps:

1. Welcome and privacy/local-first note.
2. Detect existing npm/global `opencli`.
3. Install or take over CLI shim.
4. Start app server.
5. Install/enable OpenCLI Chrome extension.
6. Run connection diagnostics.

## Architecture

The current implementation uses a same-user local endpoint for shim-to-app command dispatch: Unix domain socket on macOS, loopback TCP on Windows. The protocol shape is documented in `docs/PROTOCOL_RFC.md`.

```text
┌──────────────────────────┐
│ Tauri App                │
│  - tray / menubar UI     │
│  - settings window       │
│  - embedded server       │
│  - updater               │
└─────────────┬────────────┘
              │ local authenticated RPC
┌─────────────▼────────────┐
│ opencli CLI shim         │
│  platform path           │
│  thin native binary      │
└─────────────┬────────────┘
              │
┌─────────────▼────────────┐
│ App Server               │
│  - command dispatch      │
│  - browser bridge API    │
│  - diagnostics           │
│  - adapter JS runtime    │
└──────┬─────────────┬─────┘
       │             │
       │ WebSocket   │ bundled Node.js runtime
       │             │
┌──────▼───────┐ ┌───▼──────────────┐
│ Chrome Ext   │ │ Existing adapters │
│ BrowserBridge│ │ clis/* JS modules │
└──────┬───────┘ └──────────────────┘
       │
┌──────▼───────┐
│ System Chrome│
└──────────────┘
```

## Repository

Monorepo directory: `app/` inside `jackwener/OpenCLI`.

Suggested layout:

```text
app/
  src-tauri/
    src/
      main.rs
      tray.rs
      server/
      cli_installer/
      diagnostics/
      updater/
    tauri.conf.json
  src/
    app/
    popover/
    settings/
    i18n/
    theme/
  crates/
    opencli-shim/
    opencli-protocol/
  vendor/
    opencli-js-runtime/
  docs/
    APP_RFC.md
```

## CLI Shim

### Install Location

macOS default:

- `/usr/local/bin/opencli` is an app-managed shell shim installed by the `.pkg` payload or repaired from the app.
- The shim connects to `~/Library/Application Support/BrowserBridge/browserbridge.sock`.
- Normal command execution is dispatched through the app-managed Node/OpenCLI runtime.

```text
/usr/local/bin/opencli
```

macOS first install needs admin elevation. The app should show an explicit prompt before invoking an elevated helper.

Windows default:

- `%LOCALAPPDATA%\Microsoft\WindowsApps\opencli.cmd` is an app-managed command shim installed or repaired by the app.
- The shim connects to `tcp://127.0.0.1:<port>` (discovered from `%LOCALAPPDATA%\BrowserBridge\server-port`) and authenticates with the per-launch 256-bit CSPRNG token in `%LOCALAPPDATA%\BrowserBridge\server-token`.
- This is a per-user install path and should not require administrator elevation.

Fallback:

```text
~/.local/bin/opencli
```

Fallback is opt-in and shown only if `/usr/local/bin` installation fails or the user rejects elevation. If the user rejects sudo, onboarding must keep CLI status as not installed and keep showing a retry action; it must not silently mark setup as complete.

### Existing npm CLI Migration

The app must handle users who already installed OpenCLI through npm.

On install/repair:

- Resolve `which opencli`.
- Detect whether it is app-managed shim, npm global binary, unknown user binary, or missing.
- If npm/global or another user binary exists at the platform expected shim path, prompt to replace it with the app-managed shim.
- Do not silently delete the npm package.
- After takeover, diagnostics should show active CLI shim path/version and previous CLI path if detected.

Diagnostics must also detect PATH conflicts:

- `CLI on PATH`: yes/no.
- `CLI PATH resolution`: `which opencli`.
- `CLI duplicates detected`: `which -a opencli`.

Rationale: without this, users can install the app but keep invoking the old npm CLI, recreating the stale-version confusion the app is meant to remove.

### Shim Semantics

`opencli ...` is a thin native binary:

- Finds the running BrowserBridge app endpoint.
- Sends argv/cwd to BrowserBridge.
- Sends empty stdin; managed shims do not read inherited stdin.
- Mirrors stdout/stderr back.
- Exits with the app-provided exit code.

If the app is not running:

- Print a clear error.
- On macOS, launch the app via LaunchServices and retry once. On Windows, launch the BrowserBridge executable and retry once.
- Do not spawn an independent daemon.

### RPC

Current implementation: same-user local endpoint with a small JSON request/response envelope. macOS uses `~/Library/Application Support/BrowserBridge/browserbridge.sock`; Windows uses `127.0.0.1:19826..19835` with `%LOCALAPPDATA%\BrowserBridge\server-port` and per-launch `%LOCALAPPDATA%\BrowserBridge\server-token` auth. See `docs/PROTOCOL_RFC.md`.

Port split:

- BrowserBridge shim IPC does not bind a TCP port on macOS. Windows binds only loopback TCP in the `19826..19835` range because Unix domain sockets are not the portable baseline there.
- Existing OpenCLI daemon keeps `19825`.
- The app must not occupy `19825` until it fully implements the daemon protocol; otherwise spawned Node/OpenCLI commands would send BrowserBridge traffic back into the app server.

MVP body format:

```json
{
  "args": ["amazon", "search", "desk organizer", "-f", "json"],
  "cwd": "/Users/alice/Downloads",
  "stdin": []
}
```

MVP response is buffered JSON:

```json
{"exitCode":0,"stdout":"...","stderr":"..."}
```

MVP constraints:

- `cwd` is preserved so downloads and relative paths resolve from the caller's shell directory.
- managed PATH shims do not read or forward inherited stdin, even when non-TTY, so `while read` loops and shell pipelines are not silently drained by ordinary `opencli` commands.
- interactive TTY stdin and live stdout/stderr streaming require a later chunked HTTP / SSE / socket protocol.
- server-side Node child processes have a default timeout and are killed on app quit.

## App Server Lifecycle

The app owns shim server lifecycle:

- Start on app launch.
- Stop on app quit.
- Restart from popover/settings.
- Crash recovery inside app process supervisor.
- Enforce single app instance.

The CLI does not own app server lifecycle. This avoids stale standalone entrypoint problems.

The BrowserBridge daemon is still the existing Node.js daemon on port `19825` in the current MVP path. App-level unification of that daemon is a later compatibility milestone and must not block the first working desktop app.

### Multi-Instance Prevention

Use Tauri single-instance support.

Behavior:

- First app instance owns server port/socket.
- Second launch focuses/opens the existing app popover or settings window.
- Second launch must not start a second server or overwrite server token/config.

This is MVP scope because two app instances would collide on the local server endpoint and reintroduce lifecycle ambiguity.

## Adapter Runtime

MVP should not require users to install Node.

OpenCLI core remains Node.js / JavaScript:

- Existing `clis/*` adapter modules stay as the source of truth.
- The app bundles the current OpenCLI JS package and a Node.js runtime internally.
- The app server invokes that runtime as an internal process or embedded worker.
- Users do not install Node, but the product architecture still treats Node.js as the core runtime.

Current implementation split:

- Packages the local monorepo `@jackwener/opencli` runtime directly via `npm pack` and stages a SHA-256-verified official Node.js binary (`darwin-arm64`, `darwin-x64`, `win32-x64`, `win32-arm64`).
- Phase 4A runtime discovery prefers the bundled/resource or app-local npm package entry before managed runtime directories or dev-only sibling checkouts.
- Phase 4B packages a pinned Node binary from `node@24.16.0` into app resources and prefers it over system Node.
- The packaged app dispatches through `Contents/Resources/node_modules/node/bin/node` plus `Contents/Resources/node_modules/@jackwener/opencli/dist/src/main.js`.
- The build generates `.runtime-resources/node_modules` with an isolated `npm ci --omit=dev`, then bundles that production dependency tree to avoid dev-ok / bundled-missing-module drift without shipping Vite, TypeScript, or Tauri CLI dev dependencies.
- `BROWSERBRIDGE_OPENCLI_ENTRY` and `BROWSERBRIDGE_OPENCLI_DIR` remain explicit development/debug overrides.
- `BROWSERBRIDGE_NODE` remains an explicit development/debug override when testing alternate Node builds.

Tauri/Rust responsibilities:

- app shell
- tray/menu/window lifecycle
- CLI shim installer
- server supervision
- local OS packaging/updater integration

Rust is not a migration target for adapters or OpenCLI command logic.

## Chrome Extension Onboarding

MVP uses system Chrome and the existing BrowserBridge extension.

Settings should show:

- Chrome installed: yes/no/version.
- Extension installed: yes/no/version.
- Extension connected: yes/no.
- Connected profiles.
- Last heartbeat.
- Protocol version.

Install path:

- Open Chrome Web Store or GitHub release extension install page.
- Show guided checklist.
- Poll for extension connection.

Do not side-load silently in MVP.

## OS Permissions

MVP does not request macOS Accessibility, AppleEvents Automation, or Windows UI Automation.

Current control path is:

- CLI shim -> app server
- app server -> BrowserBridge extension
- extension -> Chrome debugger / tab APIs

This does not require OS-level Accessibility or AppleEvents permission prompts.

Only request permissions later if a concrete feature requires them.

## License

OpenCLIApp is open-source under the **Apache-2.0** license, matching the parent OpenCLI repository. Local command execution is completely unrestricted.

## Diagnostics

One-click Copy Diagnostics is mandatory.

Fields:

```text
BrowserBridge app version:
OpenCLI CLI shim path:
OpenCLI CLI shim version:
CLI on PATH:
CLI PATH resolution:
CLI duplicates detected:
App server status:
App server pid:
App server endpoint:
App server version:
Node runtime available:
Node path:
OpenCLI runtime kind:
OpenCLI runtime entry:
OpenCLI daemon port:
Bridge protocol version:
Chrome detected:
Chrome version:
Chrome profiles connected:
Extension connected:
Extension version:
Extension last heartbeat:
Theme:
Language:
OS:
Architecture:
Last command:
Last error code:
Last error message:
Log directory:
```

Redaction:

- no cookies
- no auth tokens
- no email unless user explicitly chooses verbose diagnostics

Log paths:

- macOS: `~/Library/Logs/BrowserBridge/`
- Windows: `%LOCALAPPDATA%\BrowserBridge\logs\`

## Version Consistency

The app must detect mismatched components:

- App version
- CLI shim version
- server protocol version
- extension version
- bundled OpenCLI JS runtime version

If mismatched:

- popover shows warning
- Settings Overview page shows exact component
- "Repair" button updates CLI shim or prompts extension update

This directly prevents prior stale daemon / stale extension confusion.

## Theme And I18n

Language:

- `zh-CN`
- `en`

Theme:

- `system`
- `light`
- `dark`

Persist in app config:

```json
{
  "appearance": {
    "language": "system",
    "theme": "system"
  }
}
```

If `language=system`, map OS language to supported locale, fallback to English.

## Security

Shim IPC must not be a remotely reachable unauthenticated port.

Minimum:

- Use a same-user Unix socket with filesystem permissions for macOS app/shim IPC.
- On Windows, bind only `127.0.0.1` in the reserved port range (`19826..19835`), discover the port via `%LOCALAPPDATA%\BrowserBridge\server-port`, and require a per-launch 256-bit CSPRNG auth token (`%LOCALAPPDATA%\BrowserBridge\server-token`) on every protocol request.
- Keep the existing OpenCLI daemon on its existing local port until app-level daemon unification is designed.
- Extension connection uses a separate pairing token/protocol.
- Diagnostics redact secrets.

Future:

- Explicit profile-scoped permissions.

## Packaging

macOS:

- Apple Developer ID required.
- Hardened runtime.
- Notarization.
- Auto-update signing.

Windows:

- Code-signing certificate required.
- Installer signing.
- Auto-update signing.

Signing/notarization is a standard OS distribution requirement for smooth installation on macOS and Windows.

## MVP PR Split

### Phase 1: Scaffold

- Tauri desktop shell inside `app/`.
- Tray/menubar app.
- Popover shell.
- Settings window shell.
- i18n/theme store.
- Single-instance guard.

### Phase 2: Server And CLI Shim

- App-owned local shim server: Unix socket on macOS, loopback TCP on Windows.
- Platform CLI shim: `/usr/local/bin/opencli` on macOS, `%LOCALAPPDATA%\Microsoft\WindowsApps\opencli.cmd` on Windows.
- `/usr/local/bin/opencli` installer on macOS; per-user WindowsApps shim installer on Windows.
- Existing npm/global CLI detection and takeover flow.
- App status through the shim protocol.
- Normal OpenCLI commands, including `opencli doctor`, dispatched through the managed Node/OpenCLI runtime.
- Preserve stdout/stderr/exit codes.
- Version consistency checks.

### Phase 3: BrowserBridge Onboarding

- Chrome detection.
- Extension installation guide.
- Extension heartbeat/status.
- Diagnostics copy.

### Phase 4: Command Compatibility

- Phase 4A: pack the monorepo `@jackwener/opencli` package with its isolated production dependency tree as Tauri resources, and prefer that app-owned JS entry over global npm or sibling repos.
- Phase 4B: pin `opencliRuntime.nodeVersion` (`24.16.0`) in `app/package.json`, download & SHA-256 verify the official Node binary from `nodejs.org` into `.runtime-resources/node_modules/node/bin/`, and make it the default executor.
- Replace dev/runtime lookup with packaged bundled runtime; keep env overrides only for debugging.
- Add regression suite comparing app shim output vs current CLI for representative commands.

### Phase 5: Polish And Distribution

- Signed macOS packaging.
- Signed Windows packaging if Windows enters MVP.
- Auto-update via `tauri-plugin-updater`; 0.1.5+ embeds the update endpoint/public key and uses a signed `check -> confirm -> download_and_install -> restart` flow.
- Diagnostics hardening and cross-platform packaging (macOS arm64/x64, Windows x64/arm64).

## Open Questions

- Product/app name is `OpenCLIApp` while legacy support directory/bundle ID remain `BrowserBridge` / `com.opencli.browserbridge` for seamless upgrade continuity.
- Chrome extension distribution: Web Store only or also direct enterprise package?
- Do we support multiple Chrome profiles in MVP UI or just show all connected profiles read-only?
- Windows support is scaffolded in the app/runtime layer; installer signing and final Windows packaging validation remain distribution work.
