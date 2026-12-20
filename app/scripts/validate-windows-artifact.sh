#!/bin/sh
set -eu

# Validates Windows artifacts built by scripts/build-windows-installer.sh
# (supports both x64 and arm64 targets, verifying PE COFF Machine header,
# embedded production frontend assets, monorepo OpenCLI version parity, and
# zero leaked test/frontend files).

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
MONOREPO_ROOT="$(cd "$ROOT/.." && pwd)"
WIN_ARCH="${WINDOWS_ARCH:-x64}"
case "$WIN_ARCH" in
  x64)
    TARGET="${WINDOWS_TARGET:-x86_64-pc-windows-msvc}"
    EXPECTED_PE_MACHINE="0x8664"
    ;;
  arm64)
    TARGET="${WINDOWS_TARGET:-aarch64-pc-windows-msvc}"
    EXPECTED_PE_MACHINE="0xaa64"
    ;;
  *)
    echo "unsupported WINDOWS_ARCH: $WIN_ARCH (expected x64 or arm64)" >&2
    exit 64
    ;;
esac

PKG_VERSION="${PKG_VERSION:-$(cd "$ROOT" && node -e "console.log(require('./package.json').version)")}"
APP_EXE="${WINDOWS_APP_EXE:-$ROOT/src-tauri/target/$TARGET/release/opencli-app.exe}"
INSTALLER="${WINDOWS_INSTALLER:-$ROOT/src-tauri/target/$TARGET/release/bundle/nsis/OpenCLIApp_${PKG_VERSION}_${WIN_ARCH}-setup.exe}"
NSIS_MANIFEST="${WINDOWS_NSIS_MANIFEST:-$ROOT/src-tauri/target/$TARGET/release/nsis/${WIN_ARCH}/installer.nsi}"
RUNTIME_ROOT="${WINDOWS_RUNTIME_ROOT:-$ROOT/.runtime-resources/node_modules}"
MIN_INSTALLER_BYTES="${MIN_INSTALLER_BYTES:-10485760}"

fail() {
  echo "$1" >&2
  [ $# -gt 1 ] && echo "$2" >&2
  exit 65
}

file_size() {
  stat -f %z "$1" 2>/dev/null || stat -c %s "$1"
}

assert_pe_binary() {
  bin_path="$1"
  expected_machine="${2:-}"
  require_gui="${3:-0}"
  node -e '
    const fs = require("node:fs");
    const [filePath, expected, requireGui] = process.argv.slice(1);
    const fd = fs.openSync(filePath, "r");
    const buf = Buffer.alloc(1024);
    const n = fs.readSync(fd, buf, 0, buf.length, 0);
    fs.closeSync(fd);
    if (n < 64 || buf[0] !== 0x4d || buf[1] !== 0x5a) {
      console.error(`not a Windows PE binary (missing MZ header): ${filePath}`);
      process.exit(65);
    }
    const peOff = buf.readUInt32LE(0x3c);
    if (peOff + 6 > n || buf.subarray(peOff, peOff + 4).toString("ascii") !== "PE\0\0") {
      console.error(`invalid PE signature in: ${filePath}`);
      process.exit(65);
    }
    if (expected) {
      const machine = "0x" + buf.readUInt16LE(peOff + 4).toString(16);
      if (machine !== expected.toLowerCase()) {
        console.error(`PE architecture mismatch for ${filePath}: expected ${expected}, got ${machine}`);
        process.exit(65);
      }
    }
    if (requireGui === "1") {
      const optOff = peOff + 24;
      if (optOff + 70 > n) {
        console.error(`truncated PE optional header in: ${filePath}`);
        process.exit(65);
      }
      const magic = buf.readUInt16LE(optOff);
      if (magic !== 0x010b && magic !== 0x020b) {
        console.error(`unsupported PE optional header magic 0x${magic.toString(16)} in: ${filePath}`);
        process.exit(65);
      }
      const subsystem = buf.readUInt16LE(optOff + 68);
      if (subsystem !== 2) {
        console.error(`Windows app executable is not a GUI-subsystem binary (subsystem=${subsystem}): ${filePath}`);
        process.exit(65);
      }
    }
  ' "$bin_path" "$expected_machine" "$require_gui"
}

# --- app executable -------------------------------------------------------

[ -f "$APP_EXE" ] || fail "missing Windows app executable: $APP_EXE" \
  "run npm run build:windows before validating"
assert_pe_binary "$APP_EXE" "$EXPECTED_PE_MACHINE" 1

assert_embeds() {
  if ! strings "$APP_EXE" | grep -q "$1"; then
    fail "Windows app binary does not appear to embed $2" \
      "missing '$1' — this usually means the release executable can open a blank window on user machines"
  fi
}

assert_embeds 'tauri://localhost'                        "Tauri's production app protocol"
assert_embeds '/index\.html'                             'the frontend index.html'
assert_embeds '/assets/[A-Za-z0-9._-]+\.js'              'frontend JS assets'
assert_embeds '/assets/SettingsApp-[A-Za-z0-9._-]+\.js'  'Settings frontend assets'
assert_embeds '/assets/WizardApp-[A-Za-z0-9._-]+\.js'    'Wizard frontend assets'
assert_embeds '/assets/[A-Za-z0-9._-]+\.css'             'frontend CSS assets'

# --- bundled runtime ------------------------------------------------------

NODE_EXE="$RUNTIME_ROOT/node/bin/node.exe"
OPENCLI_ENTRY="$RUNTIME_ROOT/@jackwener/opencli/dist/src/main.js"

[ -f "$NODE_EXE" ] || fail "missing bundled Windows node.exe: $NODE_EXE" \
  "run npm run prepare:runtime-resources -- --target-platform win32 --target-arch $WIN_ARCH"
assert_pe_binary "$NODE_EXE" "$EXPECTED_PE_MACHINE"
[ -f "$OPENCLI_ENTRY" ] || fail "missing bundled OpenCLI entry: $OPENCLI_ENTRY"

EXPECTED_OPENCLI="$(cd "$MONOREPO_ROOT" && node -e "console.log(require('./package.json').version)")"
BUNDLED_OPENCLI="$(node -e "console.log(require(process.argv[1]).version)" "$RUNTIME_ROOT/@jackwener/opencli/package.json")"
if [ "$EXPECTED_OPENCLI" != "$BUNDLED_OPENCLI" ]; then
  fail "bundled OpenCLI version does not match monorepo package.json" \
    "monorepo root is $EXPECTED_OPENCLI but .runtime-resources contains $BUNDLED_OPENCLI — re-run prepare:runtime-resources"
fi

for pkg in '@base-ui' '@heroui' '@react-aria' '@tauri-apps/api' '@tauri-apps/plugin-updater' 'framer-motion' 'lucide-react' 'react' 'react-dom'; do
  if [ -e "$RUNTIME_ROOT/$pkg" ]; then
    fail "frontend package leaked into runtime resources: $RUNTIME_ROOT/$pkg"
  fi
done

leaked_strict_dir="$(find "$RUNTIME_ROOT" -type d \( -name __tests__ -o -name __fixtures__ \) -print -quit 2>/dev/null || true)"
if [ -n "$leaked_strict_dir" ]; then
  fail "test/fixture directory leaked into runtime resources: $leaked_strict_dir"
fi
leaked_test_dir="$(find "$RUNTIME_ROOT" \
  \( -path "$RUNTIME_ROOT/@jackwener/opencli/clis" -o -path "$RUNTIME_ROOT/@jackwener/opencli/skills" \) -prune -o \
  -type d \( -name test -o -name tests \) -print -quit 2>/dev/null || true)"
if [ -n "$leaked_test_dir" ]; then
  fail "test/fixture directory leaked into runtime resources: $leaked_test_dir"
fi
leaked_test_file="$(find "$RUNTIME_ROOT" -type f \( -name '*.test.*' -o -name '*.spec.*' \) -print -quit 2>/dev/null || true)"
if [ -n "$leaked_test_file" ]; then
  fail "test file leaked into runtime resources: $leaked_test_file"
fi

# --- NSIS installer -------------------------------------------------------

[ -f "$INSTALLER" ] || fail "missing NSIS installer for $PKG_VERSION ($WIN_ARCH): $INSTALLER" \
  "a differently-named installer in that directory means the build produced a version or arch other than ${PKG_VERSION}_${WIN_ARCH}"
assert_pe_binary "$INSTALLER"

[ -f "$NSIS_MANIFEST" ] || fail "missing generated NSIS manifest: $NSIS_MANIFEST" \
  "the installer cannot be tied back to the runtime files Tauri bundled"
if ! grep -Fq 'File /a "/oname=node_modules\node\bin\node.exe"' "$NSIS_MANIFEST"; then
  fail "NSIS manifest does not package the bundled Windows node.exe" \
    "the cross-build likely prepared host-platform Node instead of win32-$WIN_ARCH runtime resources"
fi
if grep -Fq 'File /a "/oname=node_modules\node\bin\node"' "$NSIS_MANIFEST"; then
  fail "NSIS manifest packages an extensionless node binary" \
    "Windows needs node.exe; an extensionless entry is a host-platform runtime leak"
fi
if [ "$NSIS_MANIFEST" -nt "$INSTALLER" ]; then
  fail "NSIS installer is older than its generated manifest" \
    "the manifest changed after the installer was built, so this installer has not passed the current runtime inputs"
fi

INSTALLER_BYTES="$(file_size "$INSTALLER")"
if [ "$INSTALLER_BYTES" -lt "$MIN_INSTALLER_BYTES" ]; then
  fail "NSIS installer is unexpectedly small: $INSTALLER ($INSTALLER_BYTES bytes)" \
    "expected at least $MIN_INSTALLER_BYTES bytes — a bundle this small is missing the embedded runtime"
fi

echo "Validated Windows ($WIN_ARCH / $EXPECTED_PE_MACHINE) app executable: $APP_EXE"
echo "Validated bundled OpenCLI: $BUNDLED_OPENCLI (matches monorepo root)"
echo "Validated NSIS installer: $INSTALLER ($INSTALLER_BYTES bytes)"
echo "Windows artifact validation passed."
