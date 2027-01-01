#!/bin/sh
# Builds OpenRev's player for recordings and heatmaps, and puts it and its made-up recordings into the app.
# Takes the folder of an OpenRev checkout after `npm ci`, or this one (docs/api/player.md).
set -e
app="$(cd "$(dirname "$0")/.." && pwd)"
cd "${1:-$app/../..}"
node scripts/build-player.mjs
mkdir -p "$app/OpenRev/Player" "$app/OpenRevKit/Sources/OpenRevKit/Demo/Watch"
cp dist/player/openrev-player.html "$app/OpenRev/Player/"
rm -rf "$app/OpenRevKit/Sources/OpenRevKit/Demo/Watch"/*
cp -R dist/player/demo/* "$app/OpenRevKit/Sources/OpenRevKit/Demo/Watch/"
