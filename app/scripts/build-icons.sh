#!/bin/sh
set -eu

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
ICONS_DIR="$ROOT/src-tauri/icons"
SOURCE_DIR="$ICONS_DIR/source"
WORK_DIR="$ROOT/target/icon-build"
APP_SOURCE="$SOURCE_DIR/icon-source.png"
TRAY_SVG="$SOURCE_DIR/tray.svg"

if [ ! -f "$APP_SOURCE" ] || [ ! -f "$TRAY_SVG" ]; then
  echo "missing source asset: $APP_SOURCE or $TRAY_SVG" >&2
  exit 64
fi

rm -rf "$WORK_DIR"
mkdir -p "$WORK_DIR/icon.iconset"
APP_ALPHA_SOURCE="$WORK_DIR/icon-source-alpha.png"
TRAY_RENDER="$WORK_DIR/tray.svg.png"
TRAY_ALPHA_RENDER="$WORK_DIR/tray-alpha.png"

node "$ROOT/scripts/png-alpha.mjs" edge-white-to-alpha "$APP_SOURCE" "$APP_ALPHA_SOURCE"

# App icon: 1024 source -> transparent staging source -> every target size.
sips -Z 1024 "$APP_ALPHA_SOURCE" --out "$ICONS_DIR/icon.png"           >/dev/null
sips -Z 128  "$APP_ALPHA_SOURCE" --out "$ICONS_DIR/128x128.png"        >/dev/null
sips -Z 256  "$APP_ALPHA_SOURCE" --out "$ICONS_DIR/128x128@2x.png"     >/dev/null
sips -Z 64   "$APP_ALPHA_SOURCE" --out "$ICONS_DIR/64x64.png"          >/dev/null
sips -Z 32   "$APP_ALPHA_SOURCE" --out "$ICONS_DIR/32x32.png"          >/dev/null

# .icns bundle: iconset directory then iconutil.
ICONSET="$WORK_DIR/icon.iconset"
sips -Z 16   "$APP_ALPHA_SOURCE" --out "$ICONSET/icon_16x16.png"       >/dev/null
sips -Z 32   "$APP_ALPHA_SOURCE" --out "$ICONSET/icon_16x16@2x.png"    >/dev/null
sips -Z 32   "$APP_ALPHA_SOURCE" --out "$ICONSET/icon_32x32.png"       >/dev/null
sips -Z 64   "$APP_ALPHA_SOURCE" --out "$ICONSET/icon_32x32@2x.png"    >/dev/null
sips -Z 128  "$APP_ALPHA_SOURCE" --out "$ICONSET/icon_128x128.png"     >/dev/null
sips -Z 256  "$APP_ALPHA_SOURCE" --out "$ICONSET/icon_128x128@2x.png"  >/dev/null
sips -Z 256  "$APP_ALPHA_SOURCE" --out "$ICONSET/icon_256x256.png"     >/dev/null
sips -Z 512  "$APP_ALPHA_SOURCE" --out "$ICONSET/icon_256x256@2x.png"  >/dev/null
sips -Z 512  "$APP_ALPHA_SOURCE" --out "$ICONSET/icon_512x512.png"     >/dev/null
sips -Z 1024 "$APP_ALPHA_SOURCE" --out "$ICONSET/icon_512x512@2x.png"  >/dev/null
iconutil -c icns "$ICONSET" -o "$ICONS_DIR/icon.icns"

# Tray template (monochrome + alpha). Source is SVG, rendered via qlmanage at
# a high multiple then sips-downscaled so strokes anti-alias cleanly.
# tray-template-2x.png is the include_image! target; @ in filename is escaped
# but ".." paths break the macro, so we keep a no-@ alias.
qlmanage -t -s 352 -o "$WORK_DIR" "$TRAY_SVG" >/dev/null 2>&1
node "$ROOT/scripts/png-alpha.mjs" white-to-alpha "$TRAY_RENDER" "$TRAY_ALPHA_RENDER"
sips -Z 22 "$TRAY_ALPHA_RENDER" --out "$ICONS_DIR/tray.png"              >/dev/null
sips -Z 44 "$TRAY_ALPHA_RENDER" --out "$ICONS_DIR/tray-template-2x.png"  >/dev/null
cp "$ICONS_DIR/tray-template-2x.png" "$ICONS_DIR/tray@2x.png"
node "$ROOT/scripts/png-alpha.mjs" assert-real-alpha \
  "$ICONS_DIR/icon.png" \
  "$ICONS_DIR/128x128.png" \
  "$ICONS_DIR/32x32.png" \
  "$ICONS_DIR/tray.png" \
  "$ICONS_DIR/tray-template-2x.png"

echo "icons rebuilt from $APP_SOURCE + $TRAY_SVG"
