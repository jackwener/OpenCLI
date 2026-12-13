#!/bin/sh
set -eu

APP_PATH="${1:-src-tauri/target/release/bundle/macos/OpenCLIApp.app}"
PKG_ARCH="${PKG_ARCH:-$(uname -m | sed 's/x86_64/x64/;s/arm64/aarch64/')}"
PKG_VERSION="${PKG_VERSION:-$(node -e "console.log(require('./package.json').version)")}"
PKG_PATH="${PKG_PATH:-src-tauri/target/release/bundle/pkg/OpenCLIApp_${PKG_VERSION}_${PKG_ARCH}.pkg}"
PKG_EXPANDED="${PKG_EXPANDED:-target/validate-pkg-expanded}"

assert_app_embeds_frontend() {
  app_binary="$1/Contents/MacOS/opencli-app"
  if ! strings "$app_binary" | grep -q 'tauri://localhost'; then
    echo "app binary does not appear to use Tauri's production app protocol" >&2
    echo "missing tauri://localhost usually means the release executable can fall back to the devUrl and open a blank window on user machines" >&2
    exit 65
  fi
  if ! strings "$app_binary" | grep -q '/index.html'; then
    echo "app binary does not appear to embed the frontend index.html" >&2
    exit 65
  fi
  if ! strings "$app_binary" | grep -q '/assets/.*\.js'; then
    echo "app binary does not appear to embed frontend JS assets" >&2
    exit 65
  fi
  if ! strings "$app_binary" | grep -q '/assets/SettingsApp-.*\.js'; then
    echo "app binary does not appear to embed Settings frontend assets" >&2
    exit 65
  fi
  if ! strings "$app_binary" | grep -q '/assets/WizardApp-.*\.js'; then
    echo "app binary does not appear to embed Wizard frontend assets" >&2
    exit 65
  fi
  if ! strings "$app_binary" | grep -q '/assets/.*\.css'; then
    echo "app binary does not appear to embed frontend CSS assets" >&2
    exit 65
  fi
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
  echo "App icon: $icon_file"
}

assert_app_modern_webview_metadata() {
  app_path="$1"
  info_plist="$app_path/Contents/Info.plist"
  requires_carbon="$(/usr/libexec/PlistBuddy -c 'Print :LSRequiresCarbon' "$info_plist" 2>/dev/null || true)"
  if [ "$requires_carbon" = "true" ]; then
    echo "app bundle Info.plist has LSRequiresCarbon=true" >&2
    echo "Carbon mode can force legacy process behavior and is unsafe for modern WebKit rendering" >&2
    exit 65
  fi
  if [ -n "$requires_carbon" ]; then
    echo "app bundle Info.plist has unexpected LSRequiresCarbon value: $requires_carbon" >&2
    exit 65
  fi
}

assert_no_test_artifacts_in_runtime() {
  runtime_dir="$1/Contents/Resources/node_modules"
  leaked_dirs="$(find "$runtime_dir" -type d \( -name test -o -name tests -o -name __tests__ -o -name __fixtures__ \) -print -quit 2>/dev/null || true)"
  if [ -n "$leaked_dirs" ]; then
    echo "bundled runtime contains unnecessary test/fixture directory: $leaked_dirs" >&2
    exit 66
  fi
  leaked_files="$(find "$runtime_dir" -type f \( -name '*.test.*' -o -name '*.spec.*' \) -print -quit 2>/dev/null || true)"
  if [ -n "$leaked_files" ]; then
    echo "bundled runtime contains unnecessary test file: $leaked_files" >&2
    exit 66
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

if [ ! -d "$APP_PATH" ]; then
  echo "missing app bundle: $APP_PATH" >&2
  exit 64
fi

MACOS_BIN="$APP_PATH/Contents/MacOS/opencli-app"
NODE_BIN="$APP_PATH/Contents/Resources/node_modules/node/bin/node"
OPENCLI_ENTRY="$APP_PATH/Contents/Resources/node_modules/@jackwener/opencli/dist/src/main.js"

echo "App: $APP_PATH"
echo "Bundle size: $(du -sh "$APP_PATH" | awk '{print $1}')"

test -x "$MACOS_BIN" || {
  echo "missing executable: $MACOS_BIN" >&2
  exit 65
}
test -x "$NODE_BIN" || {
  echo "missing bundled Node: $NODE_BIN" >&2
  exit 65
}
test -f "$OPENCLI_ENTRY" || {
  echo "missing OpenCLI entry: $OPENCLI_ENTRY" >&2
  exit 65
}
assert_app_embeds_frontend "$APP_PATH"
assert_app_icon_bundle "$APP_PATH"
assert_app_modern_webview_metadata "$APP_PATH"
assert_no_test_artifacts_in_runtime "$APP_PATH"
assert_developer_id_entitlements "$APP_PATH"

node_version="$("$NODE_BIN" --version)" || {
  echo "bundled Node failed to run" >&2
  exit 67
}
opencli_version="$("$NODE_BIN" "$OPENCLI_ENTRY" --version)" || {
  echo "bundled OpenCLI failed to run" >&2
  exit 67
}
echo "Bundled Node: $node_version"
echo "Bundled OpenCLI: $opencli_version"
echo "Frontend assets: production protocol, index, Settings, Wizard, and CSS embedded in app binary"

echo
echo "pkg:"
if [ -f "$PKG_PATH" ]; then
  echo "pkg artifact: $PKG_PATH"
  payload_files="$(pkgutil --payload-files "$PKG_PATH")"
  printf '%s\n' "$payload_files" | grep -q '^\./Applications/OpenCLIApp.app/' && \
    echo "pkg payload: contains app bundle"
  printf '%s\n' "$payload_files" | grep -q '^\./Applications/OpenCLIApp.app/Contents/Resources/.*\.icns$' && \
    echo "pkg payload: contains app icon"
  printf '%s\n' "$payload_files" | grep -q '^\./usr/local/bin/opencli$' && \
    echo "pkg payload: contains /usr/local/bin/opencli shim"
  printf '%s\n' "$payload_files" | grep -q '^\./Library/PrivilegedHelperTools/com.opencli.browserbridge.keepawake$' && \
    echo "pkg payload: contains keep-awake privileged helper"
  printf '%s\n' "$payload_files" | grep -q '^\./Library/LaunchDaemons/com.opencli.browserbridge.keepawake.plist$' && \
    echo "pkg payload: contains keep-awake LaunchDaemon plist"
  printf '%s\n' "$payload_files" | grep -q '^\./Applications/OpenCLIApp.app/Contents/Resources/uninstall.sh$' && \
    echo "pkg payload: contains uninstall.sh"
  if printf '%s\n' "$payload_files" | grep -q 'BrowserBridge.app\|Browser Bridge.app\|OpenCLI App.app'; then
    echo "pkg payload: unexpected legacy app bundle" >&2
    exit 66
  fi
  if printf '%s\n' "$payload_files" | grep -q '/\._'; then
    echo "pkg payload: unexpected AppleDouble metadata files" >&2
    exit 66
  fi
  echo "pkg payload: no AppleDouble metadata files"
  rm -rf "$PKG_EXPANDED"
  pkgutil --expand "$PKG_PATH" "$PKG_EXPANDED"
  test -f "$PKG_EXPANDED/Scripts/preinstall" && \
    echo "pkg scripts: contains preinstall backup hook"
  test -f "$PKG_EXPANDED/Scripts/postinstall" && \
    echo "pkg scripts: contains postinstall verification hook"
  grep -q 'launchctl kickstart -k.*com.opencli.browserbridge.keepawake' "$PKG_EXPANDED/Scripts/postinstall" && \
    echo "pkg scripts: postinstall kickstarts keep-awake helper"
else
  echo "pkg artifact: not found (run npm run build:pkg to build the recommended installer)"
fi

echo
echo "codesign:"
if codesign --verify --deep --strict --verbose=2 "$APP_PATH"; then
  echo "codesign verify: passed"
else
  echo "codesign verify: failed (expected before Developer ID signing in local unsigned builds)"
fi
codesign -dv --verbose=4 "$APP_PATH" 2>&1 | sed -n '1,16p'

echo
echo "spctl:"
if spctl --assess --type execute --verbose=4 "$APP_PATH"; then
  echo "Gatekeeper assessment: accepted"
else
  echo "Gatekeeper assessment: not accepted (expected before Developer ID signing/notarization)"
fi

echo
echo "notary history:"
if command -v xcrun >/dev/null 2>&1; then
  xcrun notarytool history 2>/dev/null | sed -n '1,12p' || \
    echo "notarytool history unavailable (expected without configured Apple credentials)"
else
  echo "xcrun not found"
fi
