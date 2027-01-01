#!/usr/bin/env bash
# Runs the sample app against a real OpenRev (scripts/sdk-e2e.mjs, already running), cuts its network, kills it, opens
# it again, and checks what the reports show. Needs a Mac with Xcode.
#
#   packages/swift/sample/run-demo.sh ios|macos <folder for screenshots> [simulator id]
set -euo pipefail

platform=$1
shots=$2
device=${3:-booted}
base=${OPENREV_E2E_URL:-http://localhost:3999}
here=$(cd "$(dirname "$0")" && pwd)
app=com.example.openrev.sample
user=usr-$platform-$RANDOM
link="example-library://welcome?_or_vid=web-$user"
mkdir -p "$shots"

e2e() { curl -sSf "$base/e2e/$1"; }
site=$(e2e site | python3 -c 'import json,sys; print(json.load(sys.stdin)["websiteId"])')

if [ "$platform" = ios ] && [ "$device" = booted ]; then
  device=$(xcrun simctl list devices booted -j | python3 -c 'import json,sys; print(next(d["udid"] for r in json.load(sys.stdin)["devices"].values() for d in r))')
fi
if [ "$platform" = ios ]; then destination="platform=iOS Simulator,id=$device"; products=Debug-iphonesimulator; else destination="platform=macOS"; products=Debug; fi
xcodebuild build -project "$here/LittleLibrary.xcodeproj" -scheme LittleLibrary -destination "$destination" \
  -derivedDataPath "$here/build" -quiet
bundle="$here/build/Build/Products/$products/LittleLibrary.app"

export OPENREV_HOST=$base OPENREV_WEBSITE_ID=$site OPENREV_DEMO_USER=$user
pid=
launch() {
  if [ "$platform" = ios ]; then
    SIMCTL_CHILD_OPENREV_HOST=$OPENREV_HOST SIMCTL_CHILD_OPENREV_WEBSITE_ID=$OPENREV_WEBSITE_ID \
      SIMCTL_CHILD_OPENREV_DEMO_USER=$OPENREV_DEMO_USER SIMCTL_CHILD_OPENREV_DEMO_LINK=${1:-} SIMCTL_CHILD_OPENREV_DEMO_FORM=${2:-} xcrun simctl launch "$device" "$app"
  else
    NSUnbufferedIO=YES OPENREV_DEMO_LINK=${1:-} OPENREV_DEMO_FORM=${2:-} "$bundle/Contents/MacOS/LittleLibrary" >>"$shots/macos.log" 2>&1 &
    pid=$!
  fi
}
kill_app() { if [ "$platform" = ios ]; then xcrun simctl terminate "$device" "$app"; else kill -9 "$pid"; wait "$pid" 2>/dev/null || true; fi; }
shot() { if [ "$platform" = ios ]; then xcrun simctl io "$device" screenshot "$shots/ios-$1.png"; else screencapture -x "$shots/macos-$1.png" || true; fi; }
goal_seen() { for _ in $(seq 120); do e2e "visitor?user=$user" | grep -q "\"$1\"" && return; sleep 0.5; done; echo "No goal $1" >&2; return 1; }
done_offline() { for _ in $(seq 120); do e2e demo | grep -q "\"$user\"" && return; sleep 0.5; done; return 1; }

if [ "$platform" = ios ]; then
  xcrun simctl uninstall "$device" "$app" || true
  xcrun simctl install "$device" "$bundle"
else
  defaults delete "$app" 2>/dev/null || true
  rm -rf "$HOME/Library/Application Support/$app"
fi

e2e "network?mode=ok" >/dev/null
e2e "web-visit?visitor=web-$user" >/dev/null
launch "$link"
sleep 2 && shot 1-welcome
goal_seen subscribed
shot 2-paywall
e2e "network?mode=down" >/dev/null
# The app waits for the cut before it tracks "read_offline", and says when it has.
done_offline || { echo "The app didn't say that it tracked read_offline" >&2; exit 1; }
sleep 2 # for its disk
# The network was down before the app tracked it, or this proves nothing about being offline.
if e2e "visitor?user=$user" | grep -q '"read_offline"'; then echo "read_offline arrived although the network was cut" >&2; exit 1; fi
kill_app
e2e "network?mode=ok" >/dev/null
launch
goal_seen read_offline
e2e "pay?user=$user" >/dev/null
sleep 3
shot 3-library

if [ "$platform" = ios ]; then
  os=iOS kind=mobile
  if xcrun simctl list devices | grep "$device" | grep -q iPad; then os=iPadOS kind=tablet; fi
else os=macOS kind=desktop; fi
kill_app
result=$(e2e "check-sample?user=$user&os=$os&device=$kind")
echo "$result" | tee "$shots/$platform-report.json"
echo "$result" | grep -q '"ok": true'

# Opened with a form to show.
shown() { e2e form | python3 -c 'import json,sys; print(json.load(sys.stdin)["shown"])'; }
before=$(shown)
launch "" "$(e2e form | python3 -c 'import json,sys; print(json.load(sys.stdin)["id"])')"
for _ in $(seq 120); do [ "$(shown)" = $((before + 1)) ] && break; sleep 0.5; done
[ "$(shown)" = $((before + 1)) ] || { shot 4-form; echo "The form was counted $(($(shown) - before)) times instead of once" >&2; exit 1; }
sleep 3
shot 4-form
kill_app
