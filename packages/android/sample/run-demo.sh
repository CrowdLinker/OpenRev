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

# Opened with a form to show. Turning the phone keeps it, and doesn't count it again.
shown() { e2e form | python3 -c 'import json,sys; print(json.load(sys.stdin)["shown"])'; }
before=$(shown)
adb shell settings put system accelerometer_rotation 0
adb shell settings put system user_rotation 0
adb shell am force-stop "$app"
adb shell am start -W -n "$app/.MainActivity" --es form "$(e2e form | python3 -c 'import json,sys; print(json.load(sys.stdin)["id"])')"
for _ in $(seq 120); do [ "$(shown)" = $((before + 1)) ] && break; sleep 0.5; done
sleep 3
shot 4-form
# What they picked stays too.
screen() { adb shell uiautomator dump /sdcard/screen.xml >/dev/null && adb shell cat /sdcard/screen.xml; }
node() { screen | python3 -c 'import re,sys; print(next(n for n in re.findall("<node[^>]*>", sys.stdin.read()) if f"=\"{sys.argv[1]}\"" in n))' "$1"; }
tap() { adb shell input tap $(node "$1" | python3 -c 'import re,sys; a,b,c,d=map(int, re.search(r"bounds=.\[(\d+),(\d+)\]\[(\d+),(\d+)\]", sys.stdin.read()).groups()); print((a+c)//2, (b+d)//2)'); }
tap Podcast
adb shell settings put system user_rotation 1
sleep 4
shot 5-form-turned
node Podcast | grep -q 'checked="true"' || { echo "Turning the phone lost what was picked" >&2; exit 1; }
# Both questions, answered with a finger, arrive as they were given.
adb shell settings put system user_rotation 0
sleep 4
tap Next
sleep 1
tap "4 / 5"
shot 6-form-stars
tap Send
given() { e2e form | python3 -c 'import json,sys; print(*[a["score"] or ", ".join(a["picked"]) for a in json.load(sys.stdin)["latest"]], sep=", ")'; }
for _ in $(seq 60); do [ "$(given)" = "Podcast, 4" ] && break; sleep 0.5; done
adb logcat -d -s OpenRev AndroidRuntime | tail -40 >"$shots/form-logcat.txt"
[ "$(given)" = "Podcast, 4" ] || { echo "The answers that arrived: $(given)" >&2; cat "$shots/form-logcat.txt" >&2; exit 1; }
[ "$(shown)" = $((before + 1)) ] || { echo "The form was shown $(($(shown) - before)) times" >&2; cat "$shots/form-logcat.txt" >&2; exit 1; }
if grep -q "FATAL EXCEPTION" "$shots/form-logcat.txt"; then cat "$shots/form-logcat.txt" >&2; exit 1; fi
