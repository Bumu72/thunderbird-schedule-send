#!/bin/bash
# Builds dist/schedule-send-<version>.xpi (a plain zip with manifest.json at the root).
set -e
cd "$(dirname "$0")"
VERSION=$(python3 -c "import json;print(json.load(open('manifest.json'))['version'])")
mkdir -p dist
OUT="dist/schedule-send-$VERSION.xpi"
rm -f "$OUT"
# icons/addon.svg is only the source of the PNG icons, so it isn't packaged.
zip -qr -X "$OUT" manifest.json background.js shared popup options icons -x icons/addon.svg -x '*.DS_Store'
echo "Built $OUT"
