#!/bin/sh
set -eu

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
APP_NAME="OpenCLIApp"
VERSION="$(cd "$ROOT" && node -e "console.log(require('./package.json').version)")"
HOST_ARCH="$(uname -m | sed 's/x86_64/x64/;s/arm64/aarch64/')"
ARCH="${BROWSERBRIDGE_PKG_ARCH:-$HOST_ARCH}"
case "$ARCH" in
  aarch64|arm64)
    ARCH="aarch64"
    CARGO_TARGET="aarch64-apple-darwin"
    ;;
  x64|x86_64)
    ARCH="x64"
    CARGO_TARGET="x86_64-apple-darwin"
    ;;
  *)
    echo "unsupported BROWSERBRIDGE_PKG_ARCH: $ARCH (expected aarch64 or x64)" >&2
    exit 64
    ;;
esac

if [ -n "${APP_PATH:-}" ]; then
  : # explicit override
elif [ "$ARCH" != "$HOST_ARCH" ]; then
  APP_PATH="$ROOT/src-tauri/target/$CARGO_TARGET/release/bundle/macos/${APP_NAME}.app"
else
  APP_PATH="$ROOT/src-tauri/target/release/bundle/macos/${APP_NAME}.app"
fi
OUT_DIR="$ROOT/src-tauri/target/release/bundle/macos"
ARCHIVE="$OUT_DIR/${APP_NAME}_${VERSION}_${ARCH}.app.tar.gz"
TMP_DIR="$ROOT/target/updater-artifact"

if [ ! -d "$APP_PATH" ]; then
  echo "missing app bundle: $APP_PATH" >&2
  echo "run npm run build and sign the app before building the updater artifact" >&2
  exit 64
fi

requires_carbon="$(/usr/libexec/PlistBuddy -c 'Print :LSRequiresCarbon' "$APP_PATH/Contents/Info.plist" 2>/dev/null || true)"
if [ "$requires_carbon" = "true" ]; then
  echo "app bundle Info.plist has LSRequiresCarbon=true" >&2
  echo "run scripts/sign-and-notarize.sh so release metadata is normalized before packaging" >&2
  exit 65
fi
if [ -n "$requires_carbon" ]; then
  echo "app bundle Info.plist has unexpected LSRequiresCarbon value: $requires_carbon" >&2
  exit 65
fi

signing_details="$(codesign -dv --verbose=4 "$APP_PATH" 2>&1 || true)"
if printf '%s\n' "$signing_details" | grep -q 'Authority=Developer ID Application'; then
  entitlements="$(codesign -d --entitlements :- "$APP_PATH" 2>/dev/null || true)"
  if ! printf '%s\n' "$entitlements" | grep -q '<key>com.apple.security.cs.allow-jit</key>'; then
    echo "Developer ID app signature is missing com.apple.security.cs.allow-jit" >&2
    exit 65
  fi
  if ! printf '%s\n' "$entitlements" | grep -q '<key>com.apple.security.cs.allow-unsigned-executable-memory</key>'; then
    echo "Developer ID app signature is missing com.apple.security.cs.allow-unsigned-executable-memory" >&2
    exit 65
  fi
fi

if [ -z "${TAURI_SIGNING_PRIVATE_KEY_PATH:-}" ] && [ -z "${TAURI_SIGNING_PRIVATE_KEY:-}" ]; then
  echo "set TAURI_SIGNING_PRIVATE_KEY_PATH or TAURI_SIGNING_PRIVATE_KEY to sign updater artifacts" >&2
  exit 64
fi

rm -rf "$TMP_DIR"
mkdir -p "$TMP_DIR" "$OUT_DIR"
COPYFILE_DISABLE=1 ditto --noextattr --noqtn "$APP_PATH" "$TMP_DIR/${APP_NAME}.app"
rm -f "$ARCHIVE" "$ARCHIVE.sig"
(
  cd "$TMP_DIR"
  COPYFILE_DISABLE=1 tar -czf "$ARCHIVE" "${APP_NAME}.app"
)

# An empty password is intentional for unencrypted release-machine keys; it
# prevents the signer from trying to prompt in non-interactive CI shells.
if [ -n "${TAURI_SIGNING_PRIVATE_KEY_PATH:-}" ]; then
  (cd "$ROOT" && npx tauri signer sign --private-key-path "$TAURI_SIGNING_PRIVATE_KEY_PATH" --password "${TAURI_SIGNING_PRIVATE_KEY_PASSWORD:-}" "$ARCHIVE" >/dev/null)
else
  (cd "$ROOT" && npx tauri signer sign --password "${TAURI_SIGNING_PRIVATE_KEY_PASSWORD:-}" "$ARCHIVE" >/dev/null)
fi

test -s "$ARCHIVE.sig"
echo "Built updater archive: $ARCHIVE"
echo "Built updater signature: $ARCHIVE.sig"
