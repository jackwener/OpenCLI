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
    NODE_ARCH="arm64"
    CARGO_TARGET="aarch64-apple-darwin"
    ;;
  x64|x86_64)
    ARCH="x64"
    NODE_ARCH="x64"
    CARGO_TARGET="x86_64-apple-darwin"
    ;;
  *)
    echo "unsupported BROWSERBRIDGE_PKG_ARCH: $ARCH (expected aarch64 or x64)" >&2
    exit 64
    ;;
esac

if [ "$ARCH" != "$HOST_ARCH" ]; then
  APP_PATH="$ROOT/src-tauri/target/$CARGO_TARGET/release/bundle/macos/${APP_NAME}.app"
else
  APP_PATH="$ROOT/src-tauri/target/release/bundle/macos/${APP_NAME}.app"
fi
PKG_PATH="$ROOT/src-tauri/target/release/bundle/pkg/${APP_NAME}_${VERSION}_${ARCH}.pkg"
ENTITLEMENTS_PATH="$ROOT/src-tauri/macos/hardened-runtime.entitlements.plist"
RELEASE_CONF="$ROOT/src-tauri/tauri.release.conf.json"

: "${BROWSERBRIDGE_APP_SIGNING_IDENTITY:?set BROWSERBRIDGE_APP_SIGNING_IDENTITY to a Developer ID Application identity}"
: "${BROWSERBRIDGE_PKG_SIGNING_IDENTITY:?set BROWSERBRIDGE_PKG_SIGNING_IDENTITY to a Developer ID Installer identity}"
NOTARY_PROFILE="${BROWSERBRIDGE_NOTARY_PROFILE:-opencli-notary}"

normalize_macos_app_metadata() {
  info_plist="$1/Contents/Info.plist"
  if /usr/libexec/PlistBuddy -c 'Print :LSRequiresCarbon' "$info_plist" >/dev/null 2>&1; then
    /usr/libexec/PlistBuddy -c 'Delete :LSRequiresCarbon' "$info_plist"
  fi
}

echo "Building app bundle ($ARCH)..."
(cd "$ROOT" && npm run prepare:runtime-resources -- --target-platform darwin --target-arch "$NODE_ARCH")
if [ "$ARCH" != "$HOST_ARCH" ]; then
  (cd "$ROOT" && npx tauri build --target "$CARGO_TARGET" --features custom-protocol --config "$RELEASE_CONF")
else
  (cd "$ROOT" && npx tauri build --features custom-protocol --config "$RELEASE_CONF")
fi
normalize_macos_app_metadata "$APP_PATH"

echo "Signing nested Mach-O files..."
find "$APP_PATH/Contents" -type f \( -perm -111 -o -name '*.dylib' -o -name '*.so' -o -name '*.node' \) -print | while IFS= read -r file_path; do
  if [ "$file_path" = "$APP_PATH/Contents/MacOS/opencli-app" ]; then
    continue
  fi
  if file "$file_path" | grep -q 'Mach-O'; then
    case "$file_path" in
      "$APP_PATH/Contents/Resources/node_modules/.bin/node"|"$APP_PATH/Contents/Resources/node_modules/node/bin/node")
        codesign --force --options runtime --timestamp \
          --entitlements "$ENTITLEMENTS_PATH" \
          --sign "$BROWSERBRIDGE_APP_SIGNING_IDENTITY" \
          "$file_path"
        ;;
      *)
        codesign --force --options runtime --timestamp \
          --sign "$BROWSERBRIDGE_APP_SIGNING_IDENTITY" \
          "$file_path"
        ;;
    esac
  fi
done

echo "Signing app bundle..."
codesign --force --options runtime --timestamp \
  --entitlements "$ENTITLEMENTS_PATH" \
  --sign "$BROWSERBRIDGE_APP_SIGNING_IDENTITY" \
  "$APP_PATH"
codesign --verify --deep --strict --verbose=2 "$APP_PATH"

if [ "${BROWSERBRIDGE_SKIP_NOTARIZE:-}" != "1" ]; then
  echo "Checking notary profile: $NOTARY_PROFILE"
  xcrun notarytool history --keychain-profile "$NOTARY_PROFILE" >/dev/null

  APP_NOTARY_ZIP="$ROOT/target/${APP_NAME}_${VERSION}_${ARCH}.notary.zip"
  mkdir -p "$ROOT/target"
  rm -f "$APP_NOTARY_ZIP"
  echo "Notarizing app bundle before building updater archive and pkg..."
  ditto -c -k --keepParent "$APP_PATH" "$APP_NOTARY_ZIP"
  xcrun notarytool submit "$APP_NOTARY_ZIP" \
    --keychain-profile "$NOTARY_PROFILE" \
    --wait
  rm -f "$APP_NOTARY_ZIP"
  xcrun stapler staple "$APP_PATH"
  xcrun stapler validate "$APP_PATH"
fi

echo "Building signed updater artifact..."
(cd "$ROOT" && \
  APP_PATH="$APP_PATH" \
  BROWSERBRIDGE_PKG_ARCH="$ARCH" \
  npm run build:updater)

echo "Building signed pkg..."
(cd "$ROOT" && \
  APP_PATH="$APP_PATH" \
  BROWSERBRIDGE_PKG_ARCH="$ARCH" \
  BROWSERBRIDGE_APP_SIGNING_IDENTITY="$BROWSERBRIDGE_APP_SIGNING_IDENTITY" \
  BROWSERBRIDGE_PKG_SIGNING_IDENTITY="$BROWSERBRIDGE_PKG_SIGNING_IDENTITY" \
  npm run build:pkg)
pkgutil --check-signature "$PKG_PATH"

if [ "${BROWSERBRIDGE_SKIP_NOTARIZE:-}" = "1" ]; then
  echo "Skipping notarization because BROWSERBRIDGE_SKIP_NOTARIZE=1"
  echo "Signed pkg: $PKG_PATH"
  exit 0
fi

echo "Submitting pkg for notarization..."
xcrun notarytool submit "$PKG_PATH" \
  --keychain-profile "$NOTARY_PROFILE" \
  --wait

echo "Stapling notarization ticket..."
xcrun stapler staple "$PKG_PATH"
xcrun stapler validate "$PKG_PATH"
spctl --assess --type install --verbose=4 "$PKG_PATH"

echo "Signed and notarized pkg: $PKG_PATH"
