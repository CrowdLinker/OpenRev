# OpenRev for Android

A native app for your OpenRev. It answers "how is today going, and where did that sale come from" in a few seconds, and has the dashboard's reports a tap further. It has the same screens as the app for iPhone and iPad.

It needs Android 8 or later and an OpenRev 0.2.0 or later. Scanning a code to sign in needs a server with `POST /api/v1/pair`; older ones work with an address and a token. Without a server, choose the demo.

`packages/android` is something else: the SDK with which other apps report their visits to OpenRev.

## Try it on your phone

Every change to this folder builds an APK on GitHub.

1. Sign in to GitHub on the phone and open Actions, Android app, the newest run that's green. Under Artifacts, download `OpenRev-apk`.
2. Open the downloaded zip file, and in it `OpenRev.apk`. Android asks once to allow your browser or file manager to install apps. Play Protect may ask too, because it doesn't know the app: choose "More details", "Install anyway".
3. Open OpenRev, tap "Connect your OpenRev" and "Scan a code". The code is in your OpenRev on a computer, under Account, Phone app. Or look around in the demo.

If a newer APK doesn't install, remove the older one first: each is signed with a key that was made up for that run. From a computer, `adb install OpenRev.apk` does the same.

## Build it

With JDK 17 or later and the Android SDK (platform 37.1):

```bash
cd apps/android
./gradlew :app:installDebug      # on a connected phone or emulator
./gradlew :app:assemblePreview   # the release, signed with this computer's debug key
```

To reach an OpenRev on your computer, run `adb reverse tcp:3000 tcp:3000` and enter `localhost:3000`. The app needs https for every other address.

## How it's made

| | |
|---|---|
| `kit/` | everything that isn't a screen: API client, models, formats, saved answers, accounts, the demo. Plain Kotlin that knows nothing about Android |
| `app/` | the app, in Jetpack Compose, and its widget, in Glance |
| `device/` | tests that use the installed app on a phone or an emulator |
| `PlayStore/` | for Google Play: [every click](PlayStore/submit.md), texts, pictures, [data safety](PlayStore/data-safety.md) and [signing](PlayStore/release.md). `scripts/store-texts.mjs` and `scripts/store-pictures.mjs` make and check them |
| `scripts/test-server.mjs` | a local OpenRev with a year of made-up visits |

- **The application ID** is in `app/build.gradle.kts` and can never change once the app is in Google Play.
- **Keys** are encrypted with a key in the Android Keystore, in a folder that no backup includes. The app follows no redirects, so a key never reaches another server.
- **Saved answers** let every screen show something at once and offline. They are deleted with their account, and no backup includes them either.
- **Reports take turns** (`Turns.kt`): two at a time for each server, with rests when a busy website's OpenRev says that its database had a lot of work (`Server-Timing`).
- **Recordings and heatmaps** are played by a page that comes with the app ([player.md](../../docs/api/player.md)), in a web view without cookies, storage or the key. Nothing of them is kept on the device. The app loads the pictures, styles and fonts of recorded pages itself (`PageFiles`), with https and without its name. `scripts/update-player.sh` brings a newer player.
- **Changes** are only these: stopping a test, turning a flag on or off, and the buttons of sections that a server brings along. Each needs a key with that right, and the app asks first.
- **The demo** computes its reports on the device from made-up visits. Tests load the same visits into a real OpenRev and check that both say the same.
- **Money** that a server leaves out (for people without "Can see revenue") is left out here too, never shown as zero.
- **Libraries** are Google's (Compose, Glance, WorkManager, CameraX, WebKit), Kotlin's (coroutines, serialization) and ZXing, which reads the code. The player has rrweb in it. No analytics, no ads, no crash reports. Their versions are in `gradle/libs.versions.toml`.

## The same as on the iPhone, and different

The screens, their order, texts, numbers, colors and charts, light and dark, the layout for tablets, the demo and the errors are the same. These differ:

| | iPhone | Android | Why |
|---|---|---|---|
| Going back | swipe, or the button | also Android's back gesture: up through the screens, then to Today, then out of the app | what Android does everywhere |
| Sheets and menus | iOS sheets, blurred bars | Material sheets and menus, bars without blur | Android's own parts; blur needs Android 12 and costs speed |
| Font and symbols | San Francisco, SF Symbols | Inter, Material Symbols | Apple's may only be used on its devices |
| Siri and Shortcuts | ask for visitors or revenue | hold the app's icon: your websites, and "Find a visitor" | Android has no counterpart that reads out figures |
| Widget | home and lock screen | home screen, from 2×2 to any size; choose the website and the figure when you hold it | few Android phones have widgets on the lock screen |
| Widget on a locked phone | hides amounts | nothing to hide | it isn't on the lock screen |
| Widget's refresh | when iOS allows | about every 20 minutes, when Android allows; and with the app | |
| Several windows | iPad | one window, next to other apps | Android's split screen works; two OpenRev windows don't |
| Dates | "Dec 29, 2026 at 5:11 PM" | "Dec 29, 2026, 5:11 PM" | written by Android, in the phone's language |
| Certificates of your own | if installed and trusted | the same | for an OpenRev at home |
| Local network | iOS asks for permission | not asked, up to target API 36 | see "Later" below |
| Recordings in the list of recent apps | covered | not in it. Before Android 13 that also blocks screenshots of those screens | only that keeps them out there |
| Keyboard | ⌘ | Ctrl: 1 to 4, R, K, F and comma | |

Notifications: neither app has any, so this one doesn't ask for the permission.

**Later:** from target API 37 on, Android asks people before an app may reach servers on their own network. Google Play will want that level within a year or so; the app then has to ask when someone enters such an address.

## Test it

```bash
cd apps/android
./gradlew :kit:test                    # the kit
./gradlew :app:recordRoborazziDebug    # the app, without a phone; draws every screen into screenshots/jvm
./gradlew :app:lintDebug
```

With a real OpenRev, from the repository's root:

```bash
npm ci && npm run build
node apps/android/scripts/test-server.mjs --run "apps/android/gradlew -p apps/android :kit:test"
```

On a phone or an emulator, `device/` uses the app like a person does. It starts from nothing each time: **it deletes what the OpenRev app on that device has saved.** Leave the server running in another terminal (`node apps/android/scripts/test-server.mjs`); its keys are in `.test-server/server.json`:

```bash
./gradlew :app:installPreview :device:installPreview
adb reverse tcp:4100 tcp:4100
adb shell am instrument -w -e server 127.0.0.1:4100 -e ownerToken … -e viewerToken … -e formerToken … -e ownerCookie … \
  com.crowdlinker.openrev.device/androidx.test.runner.AndroidJUnitRunner
```

GitHub Actions does all this on Android 8, Android 16 and a tablet when something in `apps/android` changes. The pictures are in each run's artifacts.
