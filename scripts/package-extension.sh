#!/bin/bash
# Build the Chrome Web Store upload: dist/crumbs-<version>.zip (manifest at the zip root).
set -euo pipefail
cd "$(dirname "$0")/.."
grep -q "_HERE'" extension/config.js && { echo "extension/config.js still has a placeholder anon key"; exit 1; }
V=$(python3 -c "import json;print(json.load(open('extension/manifest.json'))['version'])")
mkdir -p dist && rm -f "dist/crumbs-$V.zip"
(cd extension && zip -qr "../dist/crumbs-$V.zip" . -x '.*' -x 'icons/icon.svg')
echo "dist/crumbs-$V.zip"; unzip -l "dist/crumbs-$V.zip" | sed -n "4,$ p"
