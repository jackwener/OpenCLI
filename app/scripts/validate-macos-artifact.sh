#!/bin/sh
set -eu

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
MONOREPO_ROOT="$(cd "$ROOT/.." && pwd)"
PKG_ARCH="${PKG_ARCH:-${BROWSERBRIDGE_PKG_ARCH:-$(uname -m | sed 's/x86_64/x64/;s/arm64/aarch64/')}}"
case "$PKG_ARCH" in
  aarch64|arm64)
    PKG_ARCH="aarch64"
    EXPECTED_LIPO_ARCH="arm64"
    CARGO_TARGET="aarch64-apple-darwin"
    ;;
  x64|x86_64)
    PKG_ARCH="x64"
    EXPECTED_LIPO_ARCH="x86_64"
    CARGO_TARGET="x86_64-apple-darwin"
    ;;
  *)
    echo "unsupported macOS arch: $PKG_ARCH (expected aarch64 or x64)" >&2
    exit 64
    ;;
esac

HOST_ARCH="$(uname -m | sed 's/x86_64/x64/;s/arm64/aarch64/')"
if [ -n "${1:-}" ]; then
  APP_PATH="$1"
elif [ "$PKG_ARCH" != "$HOST_ARCH" ]; then
  APP_PATH="$ROOT/src-tauri/target/$CARGO_TARGET/release/bundle/macos/OpenCLIApp.app"
else
  APP_PATH="$ROOT/src-tauri/target/release/bundle/macos/OpenCLIApp.app"
fi

PKG_VERSION="${PKG_VERSION:-$(cd "$ROOT" && node -e "console.log(require('./package.json').version)")}"
PKG_PATH="${PKG_PATH:-$ROOT/src-tauri/target/release/bundle/pkg/OpenCLIApp_${PKG_VERSION}_${PKG_ARCH}.pkg}"
PKG_EXPANDED="${PKG_EXPANDED:-$ROOT/target/validate-pkg-expanded}"
REQUIRE_PKG="${REQUIRE_PKG:-0}"
SMOKE_TMP_DIR=""
PAYLOAD_LIST_FILE=""
trap 'rm -rf "$SMOKE_TMP_DIR" "$PAYLOAD_LIST_FILE"' EXIT

assert_payload_match() {
  payload_file="$1"
  pattern="$2"
  description="$3"
  if grep -q "$pattern" "$payload_file"; then
    echo "pkg payload: $description"
  else
    echo "pkg payload check failed (missing $description, pattern: $pattern)" >&2
    exit 66
  fi
}

assert_file_present() {
  target_path="$1"
  description="$2"
  if [ -f "$target_path" ]; then
    echo "pkg scripts: $description"
  else
    echo "pkg scripts check failed (missing $description at $target_path)" >&2
    exit 66
  fi
}

assert_file_grep() {
  pattern="$1"
  target_path="$2"
  description="$3"
  if grep -q "$pattern" "$target_path"; then
    echo "pkg scripts: $description"
  else
    echo "pkg scripts check failed ($description not found in $target_path)" >&2
    exit 66
  fi
}

assert_macho_arch() {
  bin_path="$1"
  label="$2"
  archs="$(lipo -archs "$bin_path" 2>/dev/null || true)"
  case " $archs " in
    *" $EXPECTED_LIPO_ARCH "*)
      echo "Mach-O arch ($label): $archs"
      ;;
    *)
      echo "Mach-O architecture mismatch for $label ($bin_path): expected $EXPECTED_LIPO_ARCH, got '${archs:-unknown}'" >&2
      exit 65
      ;;
  esac
}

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
  # __tests__ and __fixtures__ are forbidden everywhere; generic test/tests dirs are
  # forbidden outside @jackwener/opencli's clis/ and skills/ trees.
  leaked_strict="$(find "$runtime_dir" -type d \( -name __tests__ -o -name __fixtures__ \) -print -quit 2>/dev/null || true)"
  if [ -n "$leaked_strict" ]; then
    echo "bundled runtime contains unnecessary test/fixture directory: $leaked_strict" >&2
    exit 66
  fi
  leaked_dirs="$(find "$runtime_dir" \
    \( -path "$runtime_dir/@jackwener/opencli/clis" -o -path "$runtime_dir/@jackwener/opencli/skills" \) -prune -o \
    -type d \( -name test -o -name tests \) -print -quit 2>/dev/null || true)"
  if [ -n "$leaked_dirs" ]; then
    echo "bundled runtime contains unnecessary test/fixture directory: $leaked_dirs" >&2
    exit 66
  fi
  leaked_files="$(find "$runtime_dir" -type f \( -name '*.test.*' -o -name '*.spec.*' \) -print -quit 2>/dev/null || true)"
  if [ -n "$leaked_files" ]; then
    echo "bundled runtime contains unnecessary test file: $leaked_files" >&2
    exit 66
  fi
  for pkg in '@base-ui' '@heroui' '@react-aria' '@tauri-apps/api' '@tauri-apps/plugin-updater' 'framer-motion' 'lucide-react' 'react' 'react-dom'; do
    if [ -e "$runtime_dir/$pkg" ]; then
      echo "frontend package leaked into bundled runtime: $runtime_dir/$pkg" >&2
      exit 66
    fi
  done
  expected_opencli="$(cd "$MONOREPO_ROOT" && node -e "console.log(require('./package.json').version)")"
  bundled_opencli="$(node -e "console.log(require(process.argv[1]).version)" "$runtime_dir/@jackwener/opencli/package.json")"
  if [ "$expected_opencli" != "$bundled_opencli" ]; then
    echo "bundled OpenCLI version mismatch: monorepo=$expected_opencli bundled=$bundled_opencli" >&2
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
assert_macho_arch "$MACOS_BIN" "opencli-app"
assert_macho_arch "$NODE_BIN" "bundled node"
assert_app_embeds_frontend "$APP_PATH"
assert_app_icon_bundle "$APP_PATH"
assert_app_modern_webview_metadata "$APP_PATH"
assert_no_test_artifacts_in_runtime "$APP_PATH"
assert_developer_id_entitlements "$APP_PATH"

if [ "$PKG_ARCH" = "$HOST_ARCH" ]; then
  node_version="$("$NODE_BIN" --version)" || {
    echo "bundled Node failed to run" >&2
    exit 67
  }
  opencli_version="$("$NODE_BIN" "$OPENCLI_ENTRY" --version)" || {
    echo "bundled OpenCLI failed to run" >&2
    exit 67
  }
  SMOKE_TMP_DIR="$(mktemp -d)"
  list_json="$(OPENCLI_CONFIG_DIR="$SMOKE_TMP_DIR" "$NODE_BIN" "$OPENCLI_ENTRY" list --limit 1 -f json)" || {
    echo "bundled OpenCLI failed to execute 'list --limit 1 -f json'" >&2
    exit 67
  }
  node -e '
    const parsed = JSON.parse(process.argv[1]);
    const commands = parsed?.ok === true ? parsed?.data?.commands : null;
    if (!Array.isArray(commands) || commands.length !== 1 || !commands[0]?.command) {
      console.error("unexpected opencli list --limit 1 output:", process.argv[1]);
      process.exit(67);
    }
  ' "$list_json"
  catalog_json="$(OPENCLI_CONFIG_DIR="$SMOKE_TMP_DIR" "$NODE_BIN" "$OPENCLI_ENTRY" list --catalog --site hackernews -f json)" || {
    echo "bundled OpenCLI failed to execute 'list --catalog --site hackernews -f json'" >&2
    exit 67
  }
  node -e '
    const parsed = JSON.parse(process.argv[1]);
    const rows = parsed?.ok === true ? parsed?.data : null;
    if (!Array.isArray(rows) || rows.length === 0 || rows[0]?.site !== "hackernews" || !rows[0]?.origin) {
      console.error("unexpected opencli list --catalog output:", process.argv[1]);
      process.exit(67);
    }
  ' "$catalog_json"
  echo "Bundled Node: $node_version"
  echo "Bundled OpenCLI: $opencli_version (list & catalog smoke verified)"
else
  echo "Cross-arch build ($PKG_ARCH on host $HOST_ARCH): skipped local runtime execution"
fi
echo "Frontend assets: production protocol, index, Settings, Wizard, and CSS embedded in app binary"

echo
echo "pkg:"
if [ -f "$PKG_PATH" ]; then
  echo "pkg artifact: $PKG_PATH"
  PAYLOAD_LIST_FILE="$(mktemp)"
  pkgutil --payload-files "$PKG_PATH" >"$PAYLOAD_LIST_FILE"
  assert_payload_match "$PAYLOAD_LIST_FILE" '^\./Applications/OpenCLIApp.app/' "contains app bundle"
  assert_payload_match "$PAYLOAD_LIST_FILE" '^\./Applications/OpenCLIApp.app/Contents/Resources/.*\.icns$' "contains app icon"
  assert_payload_match "$PAYLOAD_LIST_FILE" '^\./usr/local/bin/opencli$' "contains /usr/local/bin/opencli shim"
  assert_payload_match "$PAYLOAD_LIST_FILE" '^\./Library/PrivilegedHelperTools/com.opencli.browserbridge.keepawake$' "contains keep-awake privileged helper"
  assert_payload_match "$PAYLOAD_LIST_FILE" '^\./Library/LaunchDaemons/com.opencli.browserbridge.keepawake.plist$' "contains keep-awake LaunchDaemon plist"
  assert_payload_match "$PAYLOAD_LIST_FILE" '^\./Applications/OpenCLIApp.app/Contents/Resources/uninstall.sh$' "contains uninstall.sh"
  if grep -q 'BrowserBridge.app\|Browser Bridge.app\|OpenCLI App.app' "$PAYLOAD_LIST_FILE"; then
    rm -f "$PAYLOAD_LIST_FILE"
    echo "pkg payload: unexpected legacy app bundle" >&2
    exit 66
  fi
  if grep -q '/\._' "$PAYLOAD_LIST_FILE"; then
    rm -f "$PAYLOAD_LIST_FILE"
    echo "pkg payload: unexpected AppleDouble metadata files" >&2
    exit 66
  fi
  rm -f "$PAYLOAD_LIST_FILE"
  echo "pkg payload: no AppleDouble metadata files"
  rm -rf "$PKG_EXPANDED"
  pkgutil --expand-full "$PKG_PATH" "$PKG_EXPANDED"
  assert_file_present "$PKG_EXPANDED/Scripts/preinstall" "contains preinstall backup hook"
  assert_file_present "$PKG_EXPANDED/Scripts/postinstall" "contains postinstall verification hook"
  assert_file_grep 'launchctl kickstart -k.*com.opencli.browserbridge.keepawake' "$PKG_EXPANDED/Scripts/postinstall" "postinstall kickstarts keep-awake helper"
  assert_macho_arch "$PKG_EXPANDED/Payload/Library/PrivilegedHelperTools/com.opencli.browserbridge.keepawake" "keepawake-helper"
elif [ "$REQUIRE_PKG" = "1" ]; then
  echo "pkg artifact missing (REQUIRE_PKG=1): $PKG_PATH" >&2
  exit 64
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
