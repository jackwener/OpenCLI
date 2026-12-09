#!/bin/sh
set -eu

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
APP_NAME="OpenCLIApp"
VERSION="$(cd "$ROOT" && node -e "console.log(require('./package.json').version)")"
ARCH="${BROWSERBRIDGE_PKG_ARCH:-$(uname -m | sed 's/x86_64/x64/;s/arm64/aarch64/')}"
APP_PATH="$ROOT/src-tauri/target/release/bundle/macos/${APP_NAME}.app"
PKG_PATH="$ROOT/src-tauri/target/release/bundle/pkg/${APP_NAME}_${VERSION}_${ARCH}.pkg"
ENTITLEMENTS_PATH="$ROOT/src-tauri/macos/hardened-runtime.entitlements.plist"

: "${BROWSERBRIDGE_APP_SIGNING_IDENTITY:?set BROWSERBRIDGE_APP_SIGNING_IDENTITY to a Developer ID Application identity}"
: "${BROWSERBRIDGE_PKG_SIGNING_IDENTITY:?set BROWSERBRIDGE_PKG_SIGNING_IDENTITY to a Developer ID Installer identity}"
NOTARY_PROFILE="${BROWSERBRIDGE_NOTARY_PROFILE:-opencli-notary}"

normalize_macos_app_metadata() {
  info_plist="$1/Contents/Info.plist"
  if /usr/libexec/PlistBuddy -c 'Print :LSRequiresCarbon' "$info_plist" >/dev/null 2>&1; then
    /usr/libexec/PlistBuddy -c 'Delete :LSRequiresCarbon' "$info_plist"
  fi
}

echo "Building app bundle..."
(cd "$ROOT" && npm run build)
normalize_macos_app_metadata "$APP_PATH"

echo "Signing nested Mach-O files..."
find "$APP_PATH/Contents" -type f -perm -111 -print | while IFS= read -r file_path; do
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

echo "Building signed updater artifact..."
(cd "$ROOT" && npm run build:updater)

echo "Building signed pkg..."
(cd "$ROOT" && \
  BROWSERBRIDGE_APP_SIGNING_IDENTITY="$BROWSERBRIDGE_APP_SIGNING_IDENTITY" \
  BROWSERBRIDGE_PKG_SIGNING_IDENTITY="$BROWSERBRIDGE_PKG_SIGNING_IDENTITY" \
  npm run build:pkg)
pkgutil --check-signature "$PKG_PATH"

if [ "${BROWSERBRIDGE_SKIP_NOTARIZE:-}" = "1" ]; then
  echo "Skipping notarization because BROWSERBRIDGE_SKIP_NOTARIZE=1"
  echo "Signed pkg: $PKG_PATH"
  exit 0
fi

echo "Checking notary profile: $NOTARY_PROFILE"
xcrun notarytool history --keychain-profile "$NOTARY_PROFILE" >/dev/null

echo "Submitting pkg for notarization..."
xcrun notarytool submit "$PKG_PATH" \
  --keychain-profile "$NOTARY_PROFILE" \
  --wait

echo "Stapling notarization ticket..."
xcrun stapler staple "$PKG_PATH"
xcrun stapler validate "$PKG_PATH"
spctl --assess --type install --verbose=4 "$PKG_PATH"

echo "Signed and notarized pkg: $PKG_PATH"
