#!/usr/bin/env bash
# Render src/assets/icon.png (1024), src/assets/icon.icns and src/assets/icon.ico from
# src/assets/icon.svg. Needs rsvg-convert (brew install librsvg), iconutil (macOS) and Node.
# Commit the outputs; packaging reads them and doesn't run this.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
SRC="$ROOT/src/assets/icon.svg"
WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT

ICONSET="$WORK/icon.iconset"
mkdir "$ICONSET"
for size in 16 32 128 256 512; do
  rsvg-convert -w "$size" -h "$size" "$SRC" -o "$ICONSET/icon_${size}x${size}.png"
  rsvg-convert -w $((size * 2)) -h $((size * 2)) "$SRC" -o "$ICONSET/icon_${size}x${size}@2x.png"
done
iconutil -c icns "$ICONSET" -o "$ROOT/src/assets/icon.icns"
cp "$ICONSET/icon_512x512@2x.png" "$ROOT/src/assets/icon.png"

ICO_PNGS=()
for size in 16 24 32 48 64 128 256; do
  rsvg-convert -w "$size" -h "$size" "$SRC" -o "$WORK/ico_${size}.png"
  ICO_PNGS+=("$WORK/ico_${size}.png")
done
node "$ROOT/scripts/pack-ico.mjs" "$ROOT/src/assets/icon.ico" "${ICO_PNGS[@]}"
echo "Wrote src/assets/icon.icns, src/assets/icon.png and src/assets/icon.ico"
