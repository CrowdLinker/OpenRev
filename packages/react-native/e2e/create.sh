#!/usr/bin/env bash
# Makes a new app with the SDK of this folder, the way docs/tracking/mobile-apps.md says, and App.tsx from here.
#
#   create.sh <expo or a React Native version, like 0.76.9> <ios|android> <new folder>
#
# OPENREV_E2E_URL is the address of scripts/sdk-e2e.mjs, already running.
set -euo pipefail

version=$1 platform=$2 app=$3
here=$(cd "$(dirname "$0")" && pwd)
base=${OPENREV_E2E_URL:-http://localhost:3999}
id=com.example.openrev.sample
scheme=example-library
mkdir -p "$app"
sdk=$app/$(cd "$here/.." && npm pack --silent --pack-destination "$app")
cd "$app"

if [ "$version" = expo ]; then
  npx --yes create-expo-app@latest Probe --template blank-typescript
  cd Probe
  npx expo install @react-native-async-storage/async-storage react-native-get-random-values @react-navigation/native
  npm install "$sdk"
  node -e '
    const fs = require("fs"), app = JSON.parse(fs.readFileSync("app.json"));
    Object.assign(app.expo, { name: "Probe", slug: "probe", scheme: process.argv[2] });
    app.expo.ios.bundleIdentifier = app.expo.android.package = process.argv[1];
    fs.writeFileSync("app.json", JSON.stringify(app, null, 2));' $id $scheme
  npx expo prebuild --platform "$platform" --no-install
else
  npx --yes @react-native-community/cli@latest init Probe --version "$version" --package-name $id --skip-git-init --pm npm --install-pods false
  cd Probe
  # As the guide says for React Native before 0.81.
  if [ "$(printf '%s\n' 0.81 "$version" | sort -V | head -1)" = 0.81 ]; then storage= random=; else storage=@2 random=@1; fi
  npm install "$sdk" "@react-native-async-storage/async-storage$storage" "react-native-get-random-values$random" @react-navigation/native
fi

cp "$here/App.tsx" App.tsx
# The emulator's address for this computer.
if [ "$platform" = android ]; then host=10.0.2.2; else host=localhost; fi
site=$(curl -sSf "$base/e2e/site" | node -p 'JSON.parse(require("fs").readFileSync(0)).websiteId')
echo "{ \"host\": \"http://$host:3999\", \"control\": \"http://$host:3998\", \"websiteId\": \"$site\" }" > openrev.json

# Links that open the app, and plain HTTP to this computer in a release build. Expo adds the links itself.
python3 - "$platform" "$version" $scheme <<'PY'
import glob, plistlib, re, sys
platform, version, scheme = sys.argv[1:]
if platform == "android":
    path = "android/app/src/main/AndroidManifest.xml"
    text = open(path).read()
    text = re.sub(r'\s+android:usesCleartextTraffic="[^"]*"', "", text)
    text = text.replace("<application", '<application android:usesCleartextTraffic="true"', 1)
    if version != "expo":
        text = text.replace("</activity>", f'''  <intent-filter>
          <action android:name="android.intent.action.VIEW" />
          <category android:name="android.intent.category.DEFAULT" />
          <category android:name="android.intent.category.BROWSABLE" />
          <data android:scheme="{scheme}" />
        </intent-filter>
      </activity>''', 1)
    open(path, "w").write(text)
elif version != "expo":
    path = "ios/Probe/Info.plist"
    info = plistlib.load(open(path, "rb"))
    info["CFBundleURLTypes"] = [{"CFBundleURLName": scheme, "CFBundleURLSchemes": [scheme]}]
    plistlib.dump(info, open(path, "wb"))
    # https://reactnative.dev/docs/linking: older templates leave this to the app.
    for path in glob.glob("ios/Probe/AppDelegate.mm"):
        text = open(path).read()
        text = text.replace('#import "AppDelegate.h"', '#import "AppDelegate.h"\n#import <React/RCTLinkingManager.h>', 1)
        end = text.rindex("@end")
        text = text[:end] + '''- (BOOL)application:(UIApplication *)application openURL:(NSURL *)url options:(NSDictionary<UIApplicationOpenURLOptionsKey, id> *)options
{
  return [RCTLinkingManager application:application openURL:url options:options];
}

''' + text[end:]
        open(path, "w").write(text)
PY
npx tsc --noEmit
