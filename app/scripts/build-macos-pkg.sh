#!/bin/sh
set -eu

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
APP_NAME="OpenCLIApp"
VERSION="$(cd "$ROOT" && node -e "console.log(require('./package.json').version)")"
IDENTIFIER="com.opencli.browserbridge"
PKG_ROOT="$ROOT/target/pkg-root"
PKG_EXPANDED="$ROOT/target/pkg-expanded"
PKG_SCRIPTS="$ROOT/target/pkg-scripts"
PKG_COMPONENTS="$ROOT/target/pkg-components.plist"
OUT_DIR="$ROOT/src-tauri/target/release/bundle/pkg"
HOST_ARCH="$(uname -m | sed 's/x86_64/x64/;s/arm64/aarch64/')"
ARCH="${BROWSERBRIDGE_PKG_ARCH:-$HOST_ARCH}"
case "$ARCH" in
  aarch64|arm64)
    ARCH="aarch64"
    EXPECTED_LIPO_ARCH="arm64"
    CARGO_TARGET="aarch64-apple-darwin"
    ;;
  x64|x86_64)
    ARCH="x64"
    EXPECTED_LIPO_ARCH="x86_64"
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
  # Cross-arch builds must NEVER silently fall back to a native host-arch bundle.
  APP_PATH="$ROOT/src-tauri/target/$CARGO_TARGET/release/bundle/macos/${APP_NAME}.app"
else
  APP_PATH="$ROOT/src-tauri/target/release/bundle/macos/${APP_NAME}.app"
fi

PKG_PATH="$OUT_DIR/${APP_NAME}_${VERSION}_${ARCH}.pkg"
RAW_PKG="$OUT_DIR/${APP_NAME}_${VERSION}_${ARCH}.raw.pkg"
CLEAN_PKG="$OUT_DIR/${APP_NAME}_${VERSION}_${ARCH}.clean.pkg"
if [ "$ARCH" != "$HOST_ARCH" ]; then
  HELPER_BIN="$ROOT/src-tauri/target/$CARGO_TARGET/release/examples/keepawake-helper"
else
  HELPER_BIN="$ROOT/src-tauri/target/release/examples/keepawake-helper"
fi
HELPER_PLIST="$ROOT/src-tauri/resources/keepawake/com.opencli.browserbridge.keepawake.plist"
WEB_DIST="$ROOT/dist"

clean_pkg_payload() {
  input_pkg="$1"
  output_pkg="$2"
  expanded="$ROOT/target/pkg-clean-expanded"

  rm -rf "$expanded"
  mkdir -p "$expanded"
  (
    cd "$expanded"
    xar -xf "$input_pkg"
  )

  # pkgbuild on recent macOS serializes com.apple.provenance xattrs as
  # AppleDouble `._*` payload entries. Rebuild the cpio payload from the
  # already-sanitized staging root and filter AppleDouble entries out of the
  # existing pkgbuild BOM so `--ownership recommended` uid/gid metadata
  # (0/0 root:wheel) is preserved rather than overwritten with build-user UID.
  (
    cd "$PKG_ROOT"
    find . -print | LC_ALL=C sort | cpio -o --format odc --owner 0:0 --quiet >"$expanded/Payload.cpio"
  )
  gzip -c "$expanded/Payload.cpio" >"$expanded/Payload"
  rm -f "$expanded/Payload.cpio"
  if lsbom "$expanded/Bom" | grep -q '/\._'; then
    lsbom "$expanded/Bom" | grep -v '/\._' >"$expanded/Bom.list"
    mkbom -i "$expanded/Bom.list" "$expanded/Bom.clean"
    mv "$expanded/Bom.clean" "$expanded/Bom"
    rm -f "$expanded/Bom.list"
  fi
  (
    cd "$PKG_SCRIPTS"
    find . -print | LC_ALL=C sort | cpio -o --format odc --owner 0:0 --quiet >"$expanded/Scripts.cpio"
  )
  gzip -c "$expanded/Scripts.cpio" >"$expanded/Scripts"
  rm -f "$expanded/Scripts.cpio"

  rm -f "$output_pkg"
  (
    cd "$expanded"
    xar --compression none -cf "$output_pkg" Bom Payload Scripts PackageInfo
  )
}

assert_frontend_dist() {
  if [ ! -s "$WEB_DIST/index.html" ]; then
    echo "missing frontend dist index: $WEB_DIST/index.html" >&2
    echo "run npm run build:web before npm run build:pkg" >&2
    exit 65
  fi
  js_asset="$(find "$WEB_DIST/assets" -maxdepth 1 -type f -name '*.js' -size +0c -print -quit 2>/dev/null || true)"
  css_asset="$(find "$WEB_DIST/assets" -maxdepth 1 -type f -name '*.css' -size +0c -print -quit 2>/dev/null || true)"
  if [ -z "$js_asset" ] || [ -z "$css_asset" ]; then
    echo "frontend dist is missing non-empty JS/CSS assets under $WEB_DIST/assets" >&2
    exit 65
  fi
}

assert_app_embeds_frontend() {
  app_binary="$1/Contents/MacOS/opencli-app"
  if [ ! -x "$app_binary" ]; then
    echo "missing app executable: $app_binary" >&2
    exit 65
  fi
  if ! strings "$app_binary" | grep -q 'tauri://localhost'; then
    echo "app binary does not appear to use Tauri's production app protocol" >&2
    echo "missing tauri://localhost usually means the release executable can fall back to the devUrl and open a blank window on user machines" >&2
    exit 65
  fi
  if ! strings "$app_binary" | grep -q '/index.html'; then
    echo "app binary does not appear to embed the frontend index.html" >&2
    exit 65
  fi
  if ! strings "$app_binary" | grep -q '/assets/[A-Za-z0-9._-]*\.js'; then
    echo "app binary does not appear to embed frontend JS assets" >&2
    exit 65
  fi
  if ! strings "$app_binary" | grep -q '/assets/SettingsApp-[A-Za-z0-9._-]*\.js'; then
    echo "app binary does not appear to embed Settings frontend assets" >&2
    exit 65
  fi
  if ! strings "$app_binary" | grep -q '/assets/WizardApp-[A-Za-z0-9._-]*\.js'; then
    echo "app binary does not appear to embed Wizard frontend assets" >&2
    exit 65
  fi
  if ! strings "$app_binary" | grep -q '/assets/[A-Za-z0-9._-]*\.css'; then
    echo "app binary does not appear to embed frontend CSS assets" >&2
    exit 65
  fi
}

assert_macho_arch() {
  bin_path="$1"
  label="$2"
  archs="$(lipo -archs "$bin_path" 2>/dev/null || true)"
  case " $archs " in
    *" $EXPECTED_LIPO_ARCH "*) ;;
    *)
      echo "Mach-O architecture mismatch for $label ($bin_path): expected $EXPECTED_LIPO_ARCH, got '${archs:-unknown}'" >&2
      exit 65
      ;;
  esac
}

assert_app_icon_bundle() {
  app_path="$1"
  info_plist="$app_path/Contents/Info.plist"
  icon_name="$(/usr/libexec/PlistBuddy -c 'Print :CFBundleIconFile' "$info_plist" 2>/dev/null || true)"
  if [ -z "$icon_name" ]; then
    echo "app bundle Info.plist is missing CFBundleIconFile" >&2
    exit 65
  fi
  case "$icon_name" in
    *.icns) icon_file="$icon_name" ;;
    *) icon_file="$icon_name.icns" ;;
  esac
  if [ ! -s "$app_path/Contents/Resources/$icon_file" ]; then
    echo "app bundle is missing icon resource: Contents/Resources/$icon_file" >&2
    exit 65
  fi
}

assert_app_modern_webview_metadata() {
  app_path="$1"
  info_plist="$app_path/Contents/Info.plist"
  requires_carbon="$(/usr/libexec/PlistBuddy -c 'Print :LSRequiresCarbon' "$info_plist" 2>/dev/null || true)"
  if [ "$requires_carbon" = "true" ]; then
    echo "app bundle Info.plist has LSRequiresCarbon=true" >&2
    echo "run scripts/sign-and-notarize.sh so release metadata is normalized before packaging" >&2
    exit 65
  fi
  if [ -n "$requires_carbon" ]; then
    echo "app bundle Info.plist has unexpected LSRequiresCarbon value: $requires_carbon" >&2
    exit 65
  fi
}

assert_developer_id_entitlements() {
  app_path="$1"
  signing_details="$(codesign -dv --verbose=4 "$app_path" 2>&1 || true)"
  if ! printf '%s\n' "$signing_details" | grep -q 'Authority=Developer ID Application'; then
    echo "app entitlements: skipped (not Developer ID signed)"
    return
  fi

  entitlements="$(codesign -d --entitlements :- "$app_path" 2>/dev/null || true)"
  if ! printf '%s\n' "$entitlements" | grep -q '<key>com.apple.security.cs.allow-jit</key>'; then
    echo "Developer ID app signature is missing com.apple.security.cs.allow-jit" >&2
    exit 65
  fi
  if ! printf '%s\n' "$entitlements" | grep -q '<key>com.apple.security.cs.allow-unsigned-executable-memory</key>'; then
    echo "Developer ID app signature is missing com.apple.security.cs.allow-unsigned-executable-memory" >&2
    exit 65
  fi
  echo "app entitlements: allow-jit and allow-unsigned-executable-memory present"
}

write_component_plist() {
  pkgbuild --analyze --root "$PKG_ROOT" "$PKG_COMPONENTS" >/dev/null
  /usr/libexec/PlistBuddy -c 'Set :0:BundleIsRelocatable false' "$PKG_COMPONENTS" 2>/dev/null || \
    /usr/libexec/PlistBuddy -c 'Add :0:BundleIsRelocatable bool false' "$PKG_COMPONENTS"
  if [ "$(/usr/libexec/PlistBuddy -c 'Print :0:RootRelativeBundlePath' "$PKG_COMPONENTS")" != "Applications/OpenCLIApp.app" ]; then
    echo "unexpected pkg component bundle path" >&2
    plutil -p "$PKG_COMPONENTS" >&2
    exit 65
  fi
}

normalize_unsigned_macos_app_metadata() {
  app_path="$1"
  info_plist="$app_path/Contents/Info.plist"
  signing_details="$(codesign -dv --verbose=4 "$app_path" 2>&1 || true)"
  if printf '%s\n' "$signing_details" | grep -q 'Authority=Developer ID Application'; then
    # Never mutate a Developer ID signed bundle; sign-and-notarize.sh must normalize before signing.
    return
  fi
  if /usr/libexec/PlistBuddy -c 'Print :LSRequiresCarbon' "$info_plist" >/dev/null 2>&1; then
    /usr/libexec/PlistBuddy -c 'Delete :LSRequiresCarbon' "$info_plist"
    if ! codesign --force --sign - "$app_path" >/dev/null 2>&1; then
      echo "failed to ad-hoc re-sign $app_path after removing LSRequiresCarbon" >&2
      exit 65
    fi
  fi
}

if [ ! -d "$APP_PATH" ]; then
  echo "missing app bundle: $APP_PATH" >&2
  echo "run npm run build before npm run build:pkg" >&2
  exit 64
fi
assert_frontend_dist
assert_macho_arch "$APP_PATH/Contents/MacOS/opencli-app" "opencli-app"
assert_macho_arch "$APP_PATH/Contents/Resources/node_modules/node/bin/node" "bundled node"
assert_app_embeds_frontend "$APP_PATH"
assert_app_icon_bundle "$APP_PATH"
normalize_unsigned_macos_app_metadata "$APP_PATH"
assert_app_modern_webview_metadata "$APP_PATH"
assert_developer_id_entitlements "$APP_PATH"

(
  cd "$ROOT/src-tauri"
  if [ "$ARCH" != "$HOST_ARCH" ]; then
    cargo build --release --features custom-protocol --target "$CARGO_TARGET" --example keepawake-helper
  else
    cargo build --release --features custom-protocol --example keepawake-helper
  fi
)

rm -rf "$PKG_ROOT" "$PKG_SCRIPTS" "$PKG_COMPONENTS"
mkdir -p \
  "$PKG_ROOT/Applications" \
  "$PKG_ROOT/usr/local/bin" \
  "$PKG_ROOT/Library/PrivilegedHelperTools" \
  "$PKG_ROOT/Library/LaunchDaemons" \
  "$OUT_DIR"
COPYFILE_DISABLE=1 ditto --noextattr --noqtn "$APP_PATH" "$PKG_ROOT/Applications/${APP_NAME}.app"
COPYFILE_DISABLE=1 ditto --noextattr --noqtn "$ROOT/scripts/pkg" "$PKG_SCRIPTS"
COPYFILE_DISABLE=1 ditto --noextattr --noqtn "$HELPER_BIN" "$PKG_ROOT/Library/PrivilegedHelperTools/com.opencli.browserbridge.keepawake"
COPYFILE_DISABLE=1 ditto --noextattr --noqtn "$HELPER_PLIST" "$PKG_ROOT/Library/LaunchDaemons/com.opencli.browserbridge.keepawake.plist"
chmod 0755 "$PKG_ROOT/Library/PrivilegedHelperTools/com.opencli.browserbridge.keepawake"
chmod 0644 "$PKG_ROOT/Library/LaunchDaemons/com.opencli.browserbridge.keepawake.plist"
if [ -n "${BROWSERBRIDGE_APP_SIGNING_IDENTITY:-}" ]; then
  codesign --force --options runtime --timestamp \
    --sign "$BROWSERBRIDGE_APP_SIGNING_IDENTITY" \
    "$PKG_ROOT/Library/PrivilegedHelperTools/com.opencli.browserbridge.keepawake"
fi

cat >"$PKG_ROOT/usr/local/bin/opencli" <<'SHIM'
#!/bin/sh
# OPENCLIAPP_MANAGED_SHIM
exec '/Applications/OpenCLIApp.app/Contents/MacOS/opencli-app' __opencli_shim "$@"
SHIM
chmod 0755 "$PKG_ROOT/usr/local/bin/opencli"
# Verify the payload shim carries the marker the App's classifier looks for.
grep -q 'OPENCLIAPP_MANAGED_SHIM' "$PKG_ROOT/usr/local/bin/opencli" || {
  echo "pkg payload shim is missing OPENCLIAPP_MANAGED_SHIM marker" >&2
  exit 65
}
# Make sure the bundled uninstall.sh ended up in Resources with exec bit.
# Tauri resource copying preserves the mode of the source on macOS, but a
# missing file or a non-executable result would silently break the
# documented `sudo /Applications/OpenCLIApp.app/Contents/Resources/uninstall.sh`
# command, so assert it here as part of the build.
BUNDLED_UNINSTALL="$PKG_ROOT/Applications/${APP_NAME}.app/Contents/Resources/uninstall.sh"
if [ ! -f "$BUNDLED_UNINSTALL" ]; then
  echo "pkg payload is missing the bundled uninstall.sh (expected at $BUNDLED_UNINSTALL)" >&2
  exit 67
fi
chmod 0755 "$BUNDLED_UNINSTALL"
chmod 0755 "$PKG_SCRIPTS/preinstall" "$PKG_SCRIPTS/postinstall"
xattr -cr "$PKG_ROOT" "$PKG_SCRIPTS" 2>/dev/null || true
find "$PKG_ROOT" "$PKG_SCRIPTS" \( -name '.DS_Store' -o -name '._*' \) -delete
write_component_plist

set -- \
  --root "$PKG_ROOT" \
  --scripts "$PKG_SCRIPTS" \
  --component-plist "$PKG_COMPONENTS" \
  --identifier "$IDENTIFIER" \
  --version "$VERSION" \
  --install-location / \
  --ownership recommended \
  --filter '/\._[^/]*$' \
  --filter '/\.DS_Store$'

COPYFILE_DISABLE=1 pkgbuild "$@" "$RAW_PKG"
clean_pkg_payload "$RAW_PKG" "$CLEAN_PKG"

if [ -n "${BROWSERBRIDGE_PKG_SIGNING_IDENTITY:-}" ]; then
  productsign --sign "$BROWSERBRIDGE_PKG_SIGNING_IDENTITY" "$CLEAN_PKG" "$PKG_PATH"
else
  mv "$CLEAN_PKG" "$PKG_PATH"
fi
rm -f "$RAW_PKG" "$CLEAN_PKG"

payload_files="$(pkgutil --payload-files "$PKG_PATH")"
printf '%s\n' "$payload_files" | grep -q '^\./Applications/OpenCLIApp.app/'
printf '%s\n' "$payload_files" | grep -q '^\./Applications/OpenCLIApp.app/Contents/Resources/.*\.icns$'
printf '%s\n' "$payload_files" | grep -q '^\./usr/local/bin/opencli$'
printf '%s\n' "$payload_files" | grep -q '^\./Library/PrivilegedHelperTools/com.opencli.browserbridge.keepawake$'
printf '%s\n' "$payload_files" | grep -q '^\./Library/LaunchDaemons/com.opencli.browserbridge.keepawake.plist$'
if printf '%s\n' "$payload_files" | grep -q '/\._'; then
  echo "pkg payload unexpectedly contains AppleDouble files" >&2
  exit 66
fi
rm -rf "$PKG_EXPANDED"
pkgutil --expand "$PKG_PATH" "$PKG_EXPANDED"
test -f "$PKG_EXPANDED/Scripts/preinstall"
test -f "$PKG_EXPANDED/Scripts/postinstall"
grep -q 'relocatable="false"' "$PKG_EXPANDED/PackageInfo"
grep -q 'launchctl kickstart -k.*com.opencli.browserbridge.keepawake' "$PKG_EXPANDED/Scripts/postinstall"

echo "Built pkg: $PKG_PATH"
