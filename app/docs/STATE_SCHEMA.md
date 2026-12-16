# BrowserBridge State Schema

Canonical observer surface for installer flow, wizard, and diagnostics. Two on-disk JSON files plus one Tauri command. The schema is versioned; bumps require a migration note here.

Schema version: **1**

---

## Files on disk

### `install-receipt.json` (installer/app receipt)

Paths:

- macOS: `/Library/Application Support/BrowserBridge/install-receipt.json`, root-owned, mode 0644.
- Windows: `%LOCALAPPDATA%\BrowserBridge\install-receipt.json`, user-owned.

On macOS this is written exactly once by `scripts/pkg/postinstall` when the user installs via the recommended `.pkg`. On Windows it is reserved for the installer/app-managed flow. The App reads it on every state snapshot to know how the user arrived.

```json
{
  "schemaVersion": 1,
  "installedAt": "@1733900000",
  "installedBy": "pkg",
  "pkgVersion": "0.1.1",
  "shimPath": "/usr/local/bin/opencli",
  "managedShimMarker": "OPENCLIAPP_MANAGED_SHIM"
}
```

| Field | Type | Notes |
|---|---|---|
| `schemaVersion` | integer | Bumps require migration |
| `installedAt` | string | `@<unix-seconds>` (avoids `chrono` dep) |
| `installedBy` | string | Always `pkg` for this file |
| `pkgVersion` | string \| null | App `CFBundleShortVersionString` at install time; `null` when `defaults read` could not read the bundle Info.plist (e.g. dev install) |
| `shimPath` | string | Where the pkg placed the managed shim |
| `managedShimMarker` | string | Literal marker (`OPENCLIAPP_MANAGED_SHIM`, with legacy `BROWSERBRIDGE_MANAGED_SHIM` compatibility) the App's classifier matches |

If `install-receipt.json` is missing, the App falls back to heuristic detection:
- `.app` running from `/Applications/...` → `dmg`
- elsewhere → `dev`

---

### `state.json` (user-owned, written by the App)

Paths:

- macOS: `~/Library/Application Support/BrowserBridge/state.json`
- Windows: `%LOCALAPPDATA%\BrowserBridge\state.json`

Owner: current user, mode 0644 where the platform exposes POSIX modes.

Atomic snapshot written by the `dump_state_snapshot` Tauri command (writes to a unique `.state.json.<pid>.<seq>.tmp` then atomically renames). Wizard / diagnostics / external tooling can read this file directly without invoking IPC.

```jsonc
{
  "schemaVersion": 1,
  "writtenAt": "@1733900050",
  "appVersion": "0.1.1",
  "environment": {
    "platform": "macos",
    "capabilities": {
      "keepAwake": true,
      "privilegedUninstall": true
    },
    "skillTargets": {
      "claude": "/Users/alice/.claude/skills",
      "agents": "/Users/alice/.agents/skills"
    }
  },
  "install": {
    "method": "pkg",       // pkg | dmg | dev
    "receipt": {           // null when install-receipt.json is missing
      "schemaVersion": 1,
      "installedAt": "@1733900000",
      "installedBy": "pkg",
      "pkgVersion": "0.1.1",
      "shimPath": "/usr/local/bin/opencli",
      "managedShimMarker": "OPENCLIAPP_MANAGED_SHIM"
    }
  },
  "cli": {
    "expectedPath": "/usr/local/bin/opencli",
    "activePath": "/usr/local/bin/opencli",
    "duplicatePaths": [],
    "expectedKind": "app-managed",
    "activeKind": "app-managed",
    "backupDir": "/Library/Application Support/BrowserBridge/cli-backups",
    "installed": true,
    "managed": true,
    "takeoverRequired": false
  },
  "server": {
    "status": "running",
    "endpoint": "unix:///Users/alice/Library/Application Support/BrowserBridge/browserbridge.sock",
    "pid": 12345
  },
  "runtime": {
    "available": true,
    "runtimeKind": "bundled-node-module",
    "nodePath": ".../Resources/node_modules/node/bin/node",
    "opencliEntry": ".../Resources/node_modules/@jackwener/opencli/dist/src/main.js",
    "lastError": null
  },
  "browserBridge": {
    "chromeDetected": true,
    "chromePath": "/Applications/Google Chrome.app",
    "chromeVersion": "149.0.7827.102",
    "detectedBrowsers": [],
    "selectedBrowserId": null,
    "customBrowserPath": null,
    "activeBrowserId": "chrome",
    "activeBrowserName": "Google Chrome",
    "activeExtensionsUrl": "chrome://extensions",
    "daemonRunning": true,
    "daemonVersion": "2.1.0",
    "daemonPort": 19825,
    "daemonStartError": null,
    "extensionConnected": true,
    "extensionVersion": "1.0.28",
    "profilesConnected": 1,
    "lastError": null
  },
  "authRefresh": {
    "schemaVersion": 1,
    "config": {
      "enabled": false,
      "scheduleTime": "12:00",
      "perSiteEnabled": {
        "amazon": true,
        "twitter": false
      }
    },
    "runState": {
      "lastFullRun": "@1733900000",
      "lastFullRunSummary": "12 touched, 3 unsupported, 1 error",
      "perSite": {
        "amazon": {
          "lastAttempt": "@1733900150",
          "lastTouched": "@1733900150",
          "status": "touched",
          "message": null,
          "consecutiveFailures": 0
        }
      }
    }
  },
  "keepAwake": {
    "schemaVersion": 1,
    "config": { "enabled": false },
    "state": {
      "schemaVersion": 1,
      "enabled": false,
      "since": null,
      "activeUsers": [],
      "lastError": null,
      "lastHelperWrite": "@1733900050"
    },
    "helperInstalled": true
  },
  "settings": {
    "cliBackupDir": "/Library/Application Support/BrowserBridge/cli-backups",
    "runtimeResourcesDir": ".../Resources/node_modules",
    "serverEndpoint": "unix:///Users/alice/Library/Application Support/BrowserBridge/browserbridge.sock",
    "serverSocketPath": "~/Library/Application Support/BrowserBridge/browserbridge.sock",
    "statePath": "~/Library/Application Support/BrowserBridge/state.json",
    "installReceiptPath": "/Library/Application Support/BrowserBridge/install-receipt.json"
  }
}
```

### `authRefresh` block

Two files back this block, both under `~/Library/Application Support/BrowserBridge/`:

- `auth-refresh-config.json` — written by the App (user toggles, fixed schedule marker, per-site enabled).
- `auth-refresh-state.json` — written by the App's keepalive runner whenever it runs.

Status vocabulary for `perSite[<site>].status`:

| Status | Meaning |
|---|---|
| `pending` | Scheduled but not yet attempted |
| `touched` | Lightweight site-touch succeeded, session presumed alive |
| `refreshed` | Adapter ran an explicit refresh hook successfully |
| `not_logged_in` | Touch / verify returned no-session; user action required |
| `error` | Network or HTTP error; `message` carries the short reason |
| `unsupported` | Adapter has no refresh capability; scheduler skips it |

`consecutiveFailures` increments on `error` and resets on `touched` / `refreshed`. The runner is expected to stop trying a site after a fixed threshold and surface the stale state to the UI.

`lastFullRun` is the start timestamp (`@<unix-seconds>`) of the most recent batch invocation. `lastFullRunSummary` is a single user-readable line that the Settings UI can show without parsing the per-site map.

### Tauri commands for `authRefresh`

- `authRefreshStatus() -> AuthRefreshSnapshot` — pure read.
- `authRefreshSetEnabled(enabled: bool) -> AuthRefreshConfig` — toggles the global switch.
- `authRefreshSetScheduleTime(time: "HH:MM") -> AuthRefreshConfig` — legacy compatibility command; current UI uses the fixed 12:00 daily schedule.
- `authRefreshSetSiteEnabled(site, enabled: bool) -> AuthRefreshConfig` — per-site override.

Settings UI rendering should treat any missing `perSite` entry as `pending`.

### `environment` block

Backend-resolved platform, product capabilities, and user path facts. This block mirrors the `app_environment()` Tauri command and is also included in live `app_status` / protocol `app.status`, so WebView UI, diagnostics, `state.snapshot`, `state.json`, and external smoke tooling observe the same capability model.

On Windows the MVP reports `capabilities.keepAwake = false` and `capabilities.privilegedUninstall = false`; callers should gate UI/actions on these capability booleans instead of hard-coding platform branches. `skillTargets` are absolute paths resolved from the current user's home directory (`USERPROFILE` on Windows, `HOME` elsewhere).

### `keepAwake` block (clamshell sleep prevention)

Standalone capability on macOS. The App writes the user-level config; a system-level helper, installed by the `.pkg`, polls all users' configs and toggles `pmset -a disablesleep` accordingly. The helper only keeps the system awake. On MacBooks it also watches the clamshell state and runs `pmset displaysleepnow` on the lid-closed edge so the display still sleeps normally.

On Windows the MVP has no keep-awake helper. The App may still persist the user config under `%LOCALAPPDATA%\BrowserBridge\keep-awake-config.json`, but `helperInstalled` is `false` and no system power policy is changed.

Two backing files plus the helper binary path:

| Path | Owner | Purpose |
|---|---|---|
| `~/Library/Application Support/BrowserBridge/keep-awake-config.json` | user | This user's request. `{"enabled": bool}` |
| `/Library/Application Support/BrowserBridge/keep-awake-state.json` | root, 0644 | Helper rollup. App is read-only on this file. |
| `/Library/PrivilegedHelperTools/com.opencli.browserbridge.keepawake` | root, 0755 | The helper binary; presence is what `helperInstalled` reports |

State file contents:

```json
{
  "schemaVersion": 1,
  "enabled": true,
  "since": "@1733900000",
  "activeUsers": [501],
  "lastError": null,
  "lastHelperWrite": "@1733900050"
}
```

The helper aggregates across all `/Users/*/Library/Application Support/BrowserBridge/keep-awake-config.json` — `enabled: true` for **any** user keeps the Mac awake; `lastError` carries the last `pmset` failure (or null). `lastHelperWrite` is the heartbeat the UI uses to differentiate "helper alive" from "helper hung" without a real ping channel.

The Tauri snapshot returns:

```jsonc
"keepAwake": {
  "schemaVersion": 1,
  "config": { "enabled": false },     // this user's config
  "state": { ... }                    // null if helper not installed
  "helperInstalled": true
}
```

### Tauri commands for `keepAwake`

- `keepAwakeStatus() -> KeepAwakeSnapshot` — pure read; combines user config + system state + helper presence.
- `keepAwakeSetEnabled(enabled: bool) -> KeepAwakeConfig` — writes user config; the helper picks the change up on its next poll.

The App never invokes `pmset` itself and never writes the system-level state file. That separation is what keeps the privileged surface area minimal — the App can only express intent through its own user-writable file.


`cli` / `server` / `runtime` / `browserBridge` reuse the same shapes the existing `app_status` Tauri command returns — wizard / diagnostics see one schema, no per-section drift.

---

## Tauri command

`dump_state_snapshot()` → `StateSnapshot`

- Always returns the live snapshot to the caller.
- Includes the same `environment` block returned by `app_environment()`.
- Side-effect: atomically writes the same snapshot to `state.json` (tmp + rename).
- Suitable for the wizard to call on each step transition, and for diagnostics "Copy State" actions.

`app_status()` (existing) still returns the same browser/cli/runtime/server fragments, but does **not** touch `state.json`. Anything that wants the cross-process snapshot calls `dump_state_snapshot`.

---

## Wizard contract

The first-run wizard reads `state.json` (or calls `dump_state_snapshot` to force a fresh one) and answers four questions per launch:

1. Is the CLI shim installed and `app-managed`? (`cli.managed` + `cli.installed`)
2. Is the BrowserBridge healthy? (`browserBridge.chromeDetected` + `daemonRunning` + `extensionConnected`)
3. Did the user arrive via the recommended path? (`install.method == "pkg"`)
4. If not green, which manual recovery action should we surface? (rooted in the fields above)

Future wizard steps (auth-status, etc.) get new top-level keys, never overload existing ones.

---

## Versioning

- Adding a new additive field: bump nothing.
- Renaming a field, dropping a field, narrowing a type: bump `schemaVersion`, document migration here, add a Rust test asserting back-compat.
- The pkg postinstall writes its own `schemaVersion` independently from the App's `state.json` schema; the App migrates on read.
