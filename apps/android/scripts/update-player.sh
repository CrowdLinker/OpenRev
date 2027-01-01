#!/usr/bin/env bash
# Copies the player for recordings and heatmaps, and its demo files, to where the app has them (docs/api/player.md):
#
#   npm ci && node scripts/build-player.mjs && apps/android/scripts/update-player.sh [dist/player]
#
# With --check it only says whether they're up to date.
set -euo pipefail
here="$(cd "$(dirname "$0")/.." && pwd)"
check=false
if [ "${1:-}" = --check ]; then check=true; shift; fi
from="${1:-$here/../../dist/player}"
page="$here/app/src/main/assets/openrev-player.html"
demo="$here/kit/src/main/resources/openrev-player-demo"
if $check; then
  diff "$from/openrev-player.html" "$page" > /dev/null && diff -r "$from/demo" "$demo" > /dev/null || { echo "The app has an older player. Run apps/android/scripts/update-player.sh"; exit 1; }
  exit 0
fi
mkdir -p "$(dirname "$page")" "$(dirname "$demo")"
cp "$from/openrev-player.html" "$page"
rm -rf "$demo"
cp -R "$from/demo" "$demo"
