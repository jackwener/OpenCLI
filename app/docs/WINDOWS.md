# BrowserBridge Windows Support

Status: MVP implementation notes

## Scope

Windows support keeps the same product model as macOS: BrowserBridge owns lifecycle, the `opencli` terminal entrypoint is a thin app-managed shim, and the bundled Node/OpenCLI runtime executes commands.

The MVP intentionally does not implement a privileged Windows helper. Keep-awake helper status is reported as unsupported/missing on Windows, and in-app privileged uninstall returns `unsupported`; uninstall should be handled by the installer/system app management flow.

## Paths

| Purpose | Windows path |
|---|---|
| Support dir | `%LOCALAPPDATA%\BrowserBridge` |
| State snapshot | `%LOCALAPPDATA%\BrowserBridge\state.json` |
| Install receipt | `%LOCALAPPDATA%\BrowserBridge\install-receipt.json` |
| Logs | `%LOCALAPPDATA%\BrowserBridge\logs` |
| CLI backups | `%LOCALAPPDATA%\BrowserBridge\cli-backups` |
| Managed CLI shim | `%LOCALAPPDATA%\Microsoft\WindowsApps\opencli.cmd` |
| Server port file | `%LOCALAPPDATA%\BrowserBridge\server-port` |
| Server auth token | `%LOCALAPPDATA%\BrowserBridge\server-token` |

`%LOCALAPPDATA%\Microsoft\WindowsApps` is normally on a user's `PATH`, so the app can install a per-user `opencli.cmd` without administrator elevation.

## IPC

Windows uses the same NDJSON request/response protocol as macOS, but over loopback TCP instead of a Unix domain socket, authenticated with a per-launch 256-bit CSPRNG token.

- Host: `127.0.0.1`
- Port range: `19826..19835`
- Port discovery file: `%LOCALAPPDATA%\BrowserBridge\server-port`
- Per-launch auth token file: `%LOCALAPPDATA%\BrowserBridge\server-token` (sent as `authToken` in every request; missing or mismatched tokens are rejected with `protocol.unauthorized`)
- Endpoint format in diagnostics/state: `tcp://127.0.0.1:<port>`

The existing OpenCLI daemon remains on port `19825`; OpenCLIApp must not claim that port.

## Startup

Launch at Login uses the current user's Run key:

```text
HKCU\Software\Microsoft\Windows\CurrentVersion\Run\OpenCLIApp
```

The value points at the current OpenCLIApp executable. The installer must not enable this by default; the user toggle owns the preference.

## Bundled Runtime

Windows resource discovery expects Tauri v2's NSIS resource layout directly beside the executable (with a `<app-dir>\resources\` fallback):

```text
<app-dir>\node_modules\node\bin\node.exe
<app-dir>\node_modules\@jackwener\opencli\dist\src\main.js
```

Local Node fallbacks also check common `Program Files\nodejs\node.exe` locations.

Runtime resources are prepared by `node scripts/prepare-runtime-resources.mjs`, not a POSIX-only shell implementation. On Windows it verifies `node_modules\node\bin\node.exe`; on macOS it verifies `node_modules/node/bin/node`.

## Packaging Notes

`src-tauri/icons/icon.ico` is included in the bundle icon list. The release machine's macOS cross-build remains:

```sh
npm ci
npm run build:windows
```

A native Windows build host uses a separate entrypoint; it does not require `cargo-xwin` or a POSIX NSIS toolchain:

```powershell
npm ci
npm run build:windows:native
```

For release validation on a Windows host, prefer the full artifact check:

```powershell
npm run validate:windows
```

That script runs `npm ci`, prepares bundled runtime resources, verifies the bundled `node.exe` and OpenCLI entry, checks that frontend packages did not leak into runtime resources, runs TypeScript and Rust tests, performs a native Tauri/NSIS build, checks the exact current-version installer instead of accepting a stale glob match, verifies the PE GUI subsystem, and reports Authenticode status for both the app executable and installer.

Once an Authenticode certificate is provisioned, make signature validity a hard gate with:

```powershell
npm run validate:windows -- -RequireAuthenticode
```

Unsigned builds remain useful for ordinary PR artifact/runtime testing, but release validation must add `-RequireAuthenticode` once the signing identity exists.

Use `npm run validate:windows -- -SkipInstallerBuild` for a faster preflight that stops before NSIS bundling.

After installing OpenCLIApp on a Windows host, run the installed-app smoke check:

```powershell
npm run smoke:windows
```

If the app executable is installed somewhere nonstandard, pass it explicitly:

```powershell
npm run smoke:windows -- -AppExe "C:\Path\To\opencli-app.exe"
```

The smoke script starts BrowserBridge if needed, waits for `%LOCALAPPDATA%\BrowserBridge\server-port`, verifies the TCP `app.status` and `state.snapshot` protocol surfaces including Windows environment/capability facts, installs or repairs `%LOCALAPPDATA%\Microsoft\WindowsApps\opencli.cmd`, verifies `opencli.cmd app-status` including the same Windows environment/capability facts, verifies `opencli.cmd --version`, enables the HKCU Run autostart value, verifies that it exactly matches the current BrowserBridge executable command, then restores it to disabled if it was originally disabled. Use `-ConfirmTakeover` only on a disposable release-validation host when the WindowsApps shim path is occupied by a non-BrowserBridge file or another OpenCLI is active on `PATH`.

CI uses the stronger installer-level gate on an ephemeral Windows host. It
invokes PowerShell directly so `npm run` cannot inject the repository's
`node_modules/.bin` into the app's `PATH`:

```powershell
.\scripts\smoke-windows-installer.ps1 -DisposableHost -ValidateCliInstallBranches
```

It silently installs the exact current-version NSIS artifact, resolves the installed executable, first asserts the directly-invoked job has no ambient OpenCLI on `PATH`, verifies unauthenticated and invalid-token TCP requests are rejected with `protocol.unauthorized`, places a temporary unmanaged CLI at the real shim target and requires the running app's `core.command.run` protocol to return `takeoverConfirmationRequired`, removes that fixture and requires a clean install to return exactly `installed`, then exercises the generated batch shim through `app-status`, `--version`, and `list --limit 1 -f json`. It continues through the full installed-app smoke suite, restores any pre-existing shim, and uninstalls cleanly in `finally`. Neither branch can pass because of accidental runner state, and the Windows job has a 30-minute hard timeout. `.github/workflows/app-validation.yml` runs this gate for relevant pull requests and pushes to `main`.

The same workflow automatically runs the unsigned macOS build, TypeScript
check, and Rust test suite for relevant pull requests and `main` pushes.
Changes to `scripts/*.sh` and `scripts/*.ps1` trigger both platform jobs. A
green macOS CI job proves the source builds and tests on macOS; it does not
replace the Developer ID signing, notarization, stapling, and signed-artifact
validation required by the release checklist.

CI validation is wired into `.github/workflows/app-validation.yml` for `jackwener/OpenCLI`. Authenticode signing remains a separate certificate-provisioning decision; the validator is ready to enforce it when release signing credentials are configured.
