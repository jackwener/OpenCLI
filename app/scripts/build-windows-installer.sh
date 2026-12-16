#!/bin/sh
set -eu

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
WIN_ARCH="${WINDOWS_ARCH:-x64}"
case "$WIN_ARCH" in
  x64) TARGET="x86_64-pc-windows-msvc" ;;
  arm64) TARGET="aarch64-pc-windows-msvc" ;;
  *)
    echo "unsupported WINDOWS_ARCH: $WIN_ARCH (expected x64 or arm64)" >&2
    exit 64
    ;;
esac
APP_EXE="$ROOT/src-tauri/target/$TARGET/release/opencli-app.exe"
VERSION="$(cd "$ROOT" && node -e "console.log(require('./package.json').version)")"
INSTALLER="$ROOT/src-tauri/target/$TARGET/release/bundle/nsis/OpenCLIApp_${VERSION}_${WIN_ARCH}-setup.exe"
BUNDLE_LOG="$ROOT/target/windows-bundle.log"
mkdir -p "$(dirname "$BUNDLE_LOG")"

require_command() {
  if ! command -v "$1" >/dev/null 2>&1; then
    echo "missing required command: $1" >&2
    exit 69
  fi
}

require_command cargo
require_command cargo-xwin
require_command npx
require_command makensis

if [ -z "${TAURI_SIGNING_PRIVATE_KEY_PATH:-}" ] && [ -z "${TAURI_SIGNING_PRIVATE_KEY:-}" ]; then
  echo "set TAURI_SIGNING_PRIVATE_KEY_PATH or TAURI_SIGNING_PRIVATE_KEY to build Windows updater artifacts" >&2
  exit 69
fi
if [ -z "${TAURI_SIGNING_PRIVATE_KEY:-}" ] && [ -n "${TAURI_SIGNING_PRIVATE_KEY_PATH:-}" ]; then
  TAURI_SIGNING_PRIVATE_KEY="$(cat "$TAURI_SIGNING_PRIVATE_KEY_PATH")"
  export TAURI_SIGNING_PRIVATE_KEY
fi

(cd "$ROOT" && npm run prepare:runtime-resources -- --target-platform win32 --target-arch "$WIN_ARCH")
(cd "$ROOT" && npm run build:web)

# Tauri production mode is gated by the `custom-protocol` feature. `tauri build`
# passes it automatically, but our macOS-hosted Windows cross-build must do it
# explicitly or the WebView opens the dev server URL (127.0.0.1:1420).
# Also pass TAURI_ENV_TARGET_TRIPLE so tauri-codegen reads the Windows target
# config (skipping tauri.macos.conf.json), and merge tauri.release.conf.json so
# official signed release builds embed the updater endpoint & pubkey.
RELEASE_CONF="$ROOT/src-tauri/tauri.release.conf.json"
USE_OFFICIAL_UPDATER="${ENABLE_OFFICIAL_UPDATER:-1}"
rm -f "$INSTALLER" "$INSTALLER.sig"

if [ "$USE_OFFICIAL_UPDATER" = "1" ]; then
  TAURI_CONFIG="$(cat "$RELEASE_CONF")"
  export TAURI_CONFIG
else
  unset TAURI_CONFIG || true
fi
export TAURI_ENV_TARGET_TRIPLE="$TARGET"

(cd "$ROOT/src-tauri" && cargo xwin build \
  --target "$TARGET" \
  --release \
  --features custom-protocol \
  --bin opencli-app)

# Avoid leaking TAURI_CONFIG into `tauri bundle`, which receives explicit `--config` overlays.
unset TAURI_CONFIG || true

set -- npx tauri bundle \
  --target "$TARGET" \
  --bundles nsis \
  --ci
if [ "$USE_OFFICIAL_UPDATER" = "1" ]; then
  set -- "$@" --config "$RELEASE_CONF"
fi
set -- "$@" --config '{"bundle":{"createUpdaterArtifacts":true}}'

set +e
(cd "$ROOT" && "$@") >"$BUNDLE_LOG" 2>&1
bundle_rc=$?
set -e
cat "$BUNDLE_LOG"
if [ "$bundle_rc" -ne 0 ]; then
  echo "npx tauri bundle failed with exit code $bundle_rc" >&2
  exit "$bundle_rc"
fi
if grep -q 'Failed to add bundler type to the binary' "$BUNDLE_LOG"; then
  echo "Tauri could not patch bundle metadata into the Windows executable" >&2
  exit 65
fi

if ! test -s "$APP_EXE"; then
  echo "missing Windows app executable: $APP_EXE" >&2
  exit 66
fi
if ! test -s "$INSTALLER"; then
  echo "missing Windows installer: $INSTALLER" >&2
  exit 66
fi
if ! test -s "$INSTALLER.sig"; then
  echo "missing Windows updater signature: $INSTALLER.sig" >&2
  exit 66
fi

if command -v objdump >/dev/null 2>&1; then
  if ! objdump -x "$APP_EXE" | grep -q 'Subsystem.*Windows GUI'; then
    echo "Windows app executable is not a GUI subsystem binary" >&2
    exit 65
  fi
fi

# Treat the cross-build validator as a build postcondition so a release cannot
# produce an installer without checking exact-version identity, embedded UI,
# bundled runtime integrity, and the pinned OpenCLI version.
WINDOWS_ARCH="$WIN_ARCH" PKG_VERSION="$VERSION" "$ROOT/scripts/validate-windows-artifact.sh"

echo "Built Windows installer: $INSTALLER"
echo "Built Windows updater signature: $INSTALLER.sig"
