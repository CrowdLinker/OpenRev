#!/usr/bin/env bash
# Runs the sample app on a connected device or emulator against a real OpenRev (scripts/sdk-e2e.mjs, already running on
# this computer), cuts its network, kills it, opens it again, and checks what the reports show.
#
#   (cd packages/android && ./gradlew :sample:assembleRelease)
#   packages/android/sample/run-demo.sh <folder for screenshots>
set -euo pipefail

shots=$1
base=${OPENREV_E2E_URL:-http://localhost:3999}
from_device=${OPENREV_E2E_DEVICE_URL:-http://10.0.2.2:3999}
here=$(cd "$(dirname "$0")" && pwd)
app=com.example.openrev.sample
user=usr-android-$RANDOM
link="example-library://welcome?_or_vid=web-$user"
mkdir -p "$shots"

e2e() { curl -sSf "$base/e2e/$1"; }
shot() { adb exec-out screencap -p >"$shots/$1.png"; }
goal_seen() { for _ in $(seq 120); do e2e "visitor?user=$user" | grep -q "\"$1\"" && return; sleep 0.5; done; echo "No goal $1" >&2; adb logcat -d -s OpenRev AndroidRuntime | tail -40 >&2; return 1; }
done_offline() { for _ in $(seq 120); do e2e demo | grep -q "\"$user\"" && return; sleep 0.5; done; return 1; }

adb uninstall "$app" >/dev/null 2>&1 || true
adb install "$here/build/outputs/apk/release/sample-release.apk"
adb logcat -c || true

e2e "network?mode=ok" >/dev/null
e2e "web-visit?visitor=web-$user" >/dev/null
site=$(e2e site | python3 -c 'import json,sys; print(json.load(sys.stdin)["websiteId"])')
# adb hands the command to the device's shell, which needs its own quotes.
adb shell "am start -W -a android.intent.action.VIEW -d '$link' -n $app/.MainActivity --es host $from_device --es websiteId $site --es demoUser $user"
shot 1-welcome
goal_seen subscribed
shot 2-paywall
e2e "network?mode=down" >/dev/null
# The app waits for the cut before it tracks "read_offline", and says when it has.
done_offline || { echo "The app didn't say that it tracked read_offline" >&2; exit 1; }
sleep 2 # for its disk
# The network was down before the app tracked it, or this proves nothing about being offline.
if e2e "visitor?user=$user" | grep -q '"read_offline"'; then echo "read_offline arrived although the network was cut" >&2; exit 1; fi
adb shell am force-stop "$app"
e2e "network?mode=ok" >/dev/null
adb shell am start -W -n "$app/.MainActivity"
goal_seen read_offline
e2e "pay?user=$user" >/dev/null
sleep 3
shot 3-library
adb logcat -d -s OpenRev AndroidRuntime >"$shots/logcat.txt"

result=$(e2e "check-sample?user=$user&os=Android&device=mobile")
echo "$result" | tee "$shots/report.json"
echo "$result" | grep -q '"ok": true'
