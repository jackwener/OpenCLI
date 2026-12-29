# BrowserBridge Distribution

This document tracks macOS distribution readiness. It is not required for local development builds.

## Current State

- The shipping distribution channel is the `.pkg` installer. `npm run build` produces the `.app` bundle, and `npm run build:pkg` packs it into the signed/installable `.pkg`. We no longer build or ship a `.dmg`; the previous `targets: "all"` configuration is reduced to `targets: ["app"]`.
- The app is self-contained for command dispatch: it bundles an official SHA-256-verified Node.js binary (`24.16.0`) and the monorepo `@jackwener/opencli` package under `Contents/Resources/node_modules`.
- The React/Tailwind/shadcn/Base UI frontend is compiled into Tauri webview assets. React, Base UI, Lucide, Tauri JS APIs, Vite, and Tailwind are build-time dependencies and must not be copied into packaged runtime `node_modules`.
- The current resource strategy generates a production runtime tree in `.runtime-resources/node_modules` with an isolated `npm ci --omit=dev`. This avoids dev-ok/bundled-missing-module drift without shipping frontend/build dev dependencies; `scripts/prepare-runtime-resources.mjs` fails if frontend packages leak into that runtime tree. The script is Node-based so the same preparation step can run on Windows build hosts.
- The resource preparation step downloads the pinned official Node.js archive directly from `nodejs.org`, verifies its SHA-256 against `SHASUMS256.txt`, extracts only the target platform/arch binary (`node` / `node.exe`), and verifies its Mach-O/PE/ELF header.
- Community/local builds use `src-tauri/tauri.conf.json` with empty updater endpoints (`endpoints: []`) so self-built binaries never auto-overwrite from upstream releases. Official signed releases merge `src-tauri/tauri.release.conf.json` (which provides the `opencli.build` updater endpoint, public key, and CSP allowlist).
- The Settings -> Features page exposes an explicit OpenCLI Skills install action. It copies bundled `skills/opencli-*` directories into `~/.claude/skills` and `~/.agents/skills`, writes `.opencli-managed.json`, and refuses to overwrite non-managed user skill directories. This is not part of `.pkg` installation because those folders belong to the signed-in user's agent runtimes, not the root installer context.
- The Settings -> Features page exposes an opt-in "Launch at Login" toggle. It writes a per-user LaunchAgent at `~/Library/LaunchAgents/com.opencli.browserbridge.login.plist`; the `.pkg` installer must never enable login startup by default because installer scripts run as root and do not represent a user's login preference.
- The Settings -> System page exposes "Uninstall BrowserBridge". The UI is only the user entry point: after confirmation it asks macOS for administrator privileges, runs the bundled `Contents/Resources/uninstall.sh`, and quits when the script succeeds. OpenCLI Skills removal is explicit opt-in via checkbox and maps to `uninstall.sh --remove-skills`; default uninstall leaves user agent skill folders alone.
- Developer ID signing, notarization, auto-update signing, Intel/universal builds, and size optimization are not complete.

## Validate A Local Artifact

```bash
npm ci
npm run build
npm run build:pkg
scripts/validate-macos-artifact.sh
```

The validator checks:

- app bundle exists
- recommended `.pkg` exists when built
- `.pkg` payload contains the app bundle
- `.pkg` payload contains the `/usr/local/bin/opencli` shim
- `.pkg` payload contains the keep-awake privileged helper and LaunchDaemon plist
- `.pkg` contains `preinstall` and `postinstall` hooks; postinstall restarts the
  menu-bar app for the logged-in user so newly installed updater/config code is
  actually running after an overwrite install.
- `Contents/MacOS/opencli-app` exists
- frontend webview JS/CSS asset references are embedded in the app binary
- bundled Node exists and runs
- bundled OpenCLI entry exists and returns its version
- `codesign --verify --deep --strict`
- `spctl --assess`
- `notarytool history` availability

`spctl` is expected to reject unsigned or ad-hoc signed local builds before Developer ID signing and notarization.

## CLI Shim Installation

The `.pkg` installer is the primary path for end users. Its payload includes a root-owned, executable shim at `/usr/local/bin/opencli`:

```sh
exec '/Applications/OpenCLIApp.app/Contents/MacOS/opencli-app' __opencli_shim "$@"
```

This keeps the terminal entry point in the standard developer-tool location and avoids modifying user shell dotfiles or relying on a per-user `$HOME` from installer scripts. macOS package scripts run as root, so `$HOME` is not a reliable target user directory.

If `/usr/local/bin/opencli` already exists and is not a BrowserBridge-managed shim, the `preinstall` hook backs it up under `/Library/Application Support/BrowserBridge/cli-backups/` before the payload replaces it. The in-app "Install / Repair CLI" action remains as a fallback for development builds and manual repair.

## Keep Mac Awake Helper

Clamshell sleep prevention is a system-level feature. The app cannot implement "lid closed but Mac stays awake" with a normal in-process idle-sleep assertion. The `.pkg` installer therefore installs a narrow root helper:

- Binary: `/Library/PrivilegedHelperTools/com.opencli.browserbridge.keepawake`
- LaunchDaemon: `/Library/LaunchDaemons/com.opencli.browserbridge.keepawake.plist`
- State file: `/Library/Application Support/BrowserBridge/keep-awake-state.json`
- Log: `/Library/Logs/BrowserBridgeKeepAwake.log`

The helper has no privileged socket or command API. It scans per-user config files at `~/Library/Application Support/BrowserBridge/keep-awake-config.json`; if any user has `enabled: true`, it applies `pmset -a disablesleep 1`. When all configs are disabled, it applies `pmset -a disablesleep 0` only if OpenCLI previously enabled it, avoiding accidental reset of another tool's system sleep policy.

This is a system-sleep feature, not a display-awake feature. While keep-awake is enabled, the helper watches the clamshell state and runs `pmset displaysleepnow` when the lid transitions closed, so a MacBook can keep running with the lid closed without leaving the internal display lit.

The current `.pkg` postinstall bootstraps the LaunchDaemon and restarts the
menu-bar app. Development builds may show the UI but cannot provide clamshell
sleep prevention until the helper is installed through the `.pkg` path.

## Required Secrets For Release Signing

macOS distribution needs **two distinct Developer ID certificates** — `Developer ID Application` is used by Tauri/codesign to sign the `.app` bundle; `Developer ID Installer` is used by `productsign` to sign the `.pkg`. Generating only one of them produces a half-signed artifact that Gatekeeper still rejects.

GitHub Actions or a local release machine needs:

- `APPLE_TEAM_ID` — 10-character team identifier from developer.apple.com → Membership
- `APPLE_ID` — Apple ID email used for the developer account
- `APPLE_APP_SPECIFIC_PASSWORD` — generated at appleid.apple.com → Sign-In and Security → App-Specific Passwords; used by `notarytool`
- `APPLE_DEVELOPER_ID_APPLICATION_CERTIFICATE_BASE64` — base64 of the `Developer ID Application` `.p12` export
- `APPLE_DEVELOPER_ID_APPLICATION_CERTIFICATE_PASSWORD` — password for the Application `.p12`
- `APPLE_DEVELOPER_ID_INSTALLER_CERTIFICATE_BASE64` — base64 of the `Developer ID Installer` `.p12` export
- `APPLE_DEVELOPER_ID_INSTALLER_CERTIFICATE_PASSWORD` — password for the Installer `.p12`

For local builds, the alternative to env vars / GitHub secrets is to keep the Developer ID certificates in Keychain and pass identity strings directly to `scripts/sign-and-notarize.sh`: `BROWSERBRIDGE_APP_SIGNING_IDENTITY="Developer ID Application: <Name> (<TeamID>)"` signs the `.app` and nested Mach-O binaries via `codesign`, while `BROWSERBRIDGE_PKG_SIGNING_IDENTITY="Developer ID Installer: <Name> (<TeamID>)"` signs the `.pkg` via `productsign`. The notarization password should live in Keychain via `xcrun notarytool store-credentials <profile>` so subsequent `notarytool submit --keychain-profile <profile>` calls do not expose it.

Updater release secrets:

- `TAURI_SIGNING_PRIVATE_KEY` or `TAURI_SIGNING_PRIVATE_KEY_PATH` — Tauri updater private key used only on the release machine / CI
- `TAURI_SIGNING_PRIVATE_KEY_PASSWORD` — password if the private key was generated with one
- updater artifact hosting credentials for publishing the updater archive, signature, and `latest.json`

## Auto-Update Status

The app includes `tauri-plugin-updater` and exposes a "Check Updates" action in the settings window.

Current behavior:

- The updater plugin is registered at startup so integration regressions are caught at compile time.
- Released builds from 0.1.5 onward embed the BrowserBridge updater endpoint and public key.
- "Check Updates" checks the signed endpoint. If a newer version exists, the UI asks for confirmation, then downloads, verifies, installs, and requests an app restart.
- If endpoint configuration is ever missing, the UI still opens the BrowserBridge download page so users have a manual update path.

Auto-update key setup:

1. Generate and store the Tauri updater signing key pair:

   ```bash
   npx tauri signer generate --ci -w ~/.tauri/browserbridge-updater.key
   ```

   Keep the private key file off-repo. Store it as a local release-machine secret or CI secret. Put only the generated public key in `src-tauri/tauri.release.conf.json` (default `tauri.conf.json` ships with empty updater endpoints so community self-builds do not auto-overwrite).

2. The official release config overlay (`src-tauri/tauri.release.conf.json`) contains the public endpoint and public key:

   ```json
   {
     "plugins": {
       "updater": {
         "endpoints": ["https://opencli.build/download/latest.json", "https://opencli.info/download/latest.json"],
         "pubkey": "<Tauri updater public key>"
       }
     }
   }
   ```

3. Build, sign, and notarize the app through `scripts/sign-and-notarize.sh`. The script signs, notarizes, and staples the `.app` bundle first (using `src-tauri/tauri.release.conf.json`), then builds the updater archive (`.app.tar.gz` + `.sig`) from that notarized bundle, then builds, signs, and notarizes the manual `.pkg`.

   For macOS, the in-app updater consumes the signed Tauri updater archive (`.app.tar.gz` + `.sig`), not the manual `.pkg` installer. The `.pkg` remains the normal manual install/repair path.

4. Publish the updater archive and signature through GitHub Releases or another public immutable URL.

5. Generate and publish the static endpoint manifest:

   ```bash
   npm run updater:manifest -- \
     --platform darwin-aarch64 \
     --url "https://github.com/jackwener/OpenCLI/releases/download/app-v0.1.38/OpenCLIApp_0.1.38_aarch64.app.tar.gz" \
     --signature-file "src-tauri/target/release/bundle/macos/OpenCLIApp_0.1.38_aarch64.app.tar.gz.sig" \
     --output latest.json
   ```

   Upload `latest.json` to the configured endpoint (`https://opencli.build/download/latest.json`). The version in this manifest must be higher than the installed app version.

6. Keep the existing `.pkg` release asset for users who install manually. Installing a newer `.pkg` over an older one replaces `/Applications/OpenCLIApp.app` (and removes any legacy `/Applications/BrowserBridge.app`) because the bundle identifier stays `com.opencli.browserbridge`; the package hooks also update the managed `/usr/local/bin/opencli` shim and privileged helper payload.

7. Builds that already shipped without an updater endpoint/public key, such as 0.1.3 and 0.1.4, cannot be made self-updating retroactively. They must be updated manually to 0.1.5+ once; after that, future releases can use in-app update.

## Target Release Flow

1. Import both Developer ID certificates into the signing keychain:
   - `Developer ID Application: ...` for the `.app` and privileged helper.
   - `Developer ID Installer: ...` for the `.pkg`.
2. Store notarization credentials in Keychain, for example:
   `xcrun notarytool store-credentials opencli-notary --apple-id <email> --team-id <team-id> --password <app-specific-password>`.
3. Build, sign, submit, staple, and assess the recommended installer:

```bash
BROWSERBRIDGE_APP_SIGNING_IDENTITY="Developer ID Application: ..." \
BROWSERBRIDGE_PKG_SIGNING_IDENTITY="Developer ID Installer: ..." \
BROWSERBRIDGE_NOTARY_PROFILE="opencli-notary" \
TAURI_SIGNING_PRIVATE_KEY_PATH="$HOME/.tauri/browserbridge-updater.key" \
scripts/sign-and-notarize.sh
```

For a signing-only smoke without notarization, set `BROWSERBRIDGE_SKIP_NOTARIZE=1`.

4. Cross-build the Windows installer with the Tauri updater signing key. The
   build script now runs `scripts/validate-windows-artifact.sh` as a mandatory
   postcondition, so it rejects stale-version installers, truncated PE files,
   missing embedded frontend assets, stale bundled OpenCLI, and frontend
   dependency leakage before returning success:

```bash
TAURI_SIGNING_PRIVATE_KEY_PATH="$HOME/.tauri/browserbridge-updater.key" \
npm run build:windows
```

For an already-built artifact, the equivalent explicit release check is:

```bash
PKG_VERSION="$(node -p "require('./package.json').version")" \
scripts/validate-windows-artifact.sh
```

Authenticode verification and silent NSIS install/runtime smoke remain native
Windows gates. After a certificate is provisioned, run:

```powershell
npm run validate:windows -- -RequireAuthenticode
.\scripts\smoke-windows-installer.ps1 -DisposableHost -ValidateCliInstallBranches
```

The installer smoke mutates installed-app state and therefore belongs only on
a disposable Windows validation host. It first requires a clean ambient
`PATH`, constructs an unmanaged CLI at the real shim target to require
`takeoverConfirmationRequired`, removes that fixture, and requires the clean
branch to return exactly `installed`. This validates both outcomes without
granting a blanket takeover or depending on `npm run`'s temporary
`node_modules/.bin` injection.

For relevant pull requests and `main` pushes, `.github/workflows/app-validation.yml` runs
the unsigned macOS build/pkg/test/validation job and the native Windows artifact/install
smoke. Both `scripts/*.sh` and `scripts/*.ps1` are workflow path triggers. The
macOS CI job is a build and test gate only; release signing, notarization,
stapling, and signed-artifact validation remain separate mandatory steps.

## Known Distribution Risks

- The build downloads `node-v24.16.0-<target>.{tar.gz,zip}` directly from `nodejs.org` and verifies its SHA-256 against official `SHASUMS256.txt` before staging.
- Runtime resources are generated from the monorepo root's production dependency tree (`npm ci --omit=dev --ignore-scripts`). Release QA should still verify the packaged app on a clean machine because dependency graph changes can affect what gets copied.
- The monorepo `@jackwener/opencli` package ships bundled `skills/opencli-*`, so OpenCLIApp's Skills install action can install those packaged skills into the supported agent skill folders after explicit user confirmation.
- `npm audit --audit-level=high` runs in CI for `app/` (and frontend packages stay strictly isolated from `.runtime-resources/node_modules`).
- Cross-arch builds (`BROWSERBRIDGE_PKG_ARCH=x64` / `aarch64`, `WINDOWS_ARCH=x64` / `arm64`) stage matching Node binaries and verify Mach-O / PE machine headers.
- The app uses `ActivationPolicy::Accessory` and a tray popover. Release QA must verify Dock/Cmd-Tab behavior on a clean macOS user account.
