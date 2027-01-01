# OpenRev for iPhone and iPad

A native app for your OpenRev. It answers "how is today going, and where did that sale come from" in a few seconds, and has the dashboard's reports a tap further: revenue and profit, whether customers stay, recordings and heatmaps, A/B tests, forms, speed and the health of your website.

It changes two things of OpenRev's, each after a question: it stops a test, and turns a feature flag on or off. That takes an owner or admin of the website, who ticked "May stop tests and turn flags on or off" when pairing the device. Recordings and heatmaps need the box "May watch recordings and see heatmaps". Everything else is set up in the dashboard.

A server can bring sections along (`GET /api/v1/sections`). The app lists them at the top of "More" and shows what the server sends: text, numbers, pictures and buttons, never code. Most servers have none.

It needs iOS 17 or later and an OpenRev 0.2.0 or later. Scanning a code to sign in needs a server with `POST /api/v1/pair`; older ones work with an address and a token. A screen that your server is too old for isn't listed. Without a server, choose the demo.

## Run it

Open `OpenRev.xcodeproj` in Xcode 26, choose a simulator and press Run. There is nothing to install.

**On your own iPhone or iPad:**

1. Create `Config/Local.xcconfig` (git ignores it):
   ```
   DEVELOPMENT_TEAM = your team's id
   APP_ID = com.example.openrev
   APP_GROUP = group.com.example.openrev
   ```
   The team's id is in Xcode under Settings, Accounts, or at developer.apple.com. The other two must be yours, because Apple gives each to one developer only.
2. Connect the device, choose it in Xcode and press Run. The first time, the device asks you to turn on Developer Mode, and to trust you under Settings, General, VPN & Device Management.

With a free Apple account the app works for 7 days, then Xcode has to install it again.

To reach an OpenRev on your computer from a phone on the same network, enter `http://your-computer.local:3000`. Plain http works for local addresses only.

## How it's made

| | |
|---|---|
| `OpenRevKit/` | everything that isn't a screen: API client, models, formats, saved answers, accounts, the demo. A Swift package without dependencies that also builds on Linux |
| `OpenRev/` | the app, in SwiftUI and Swift Charts |
| `Widgets/` | the home and lock screen widgets |
| `Shared/` | what the app and its widgets both use |
| `Tests/` | tests that run inside the app: the actions for Shortcuts, what widgets hide on a locked phone, what the app forgets |
| `UITests/` | goes through the app against a real OpenRev, and takes pictures |
| `Config/` | build settings, Info.plist, entitlements |
| `AppStore/` | texts, pictures and steps for the App Store. Start with [submit.md](AppStore/submit.md) |
| `scripts/test-server.mjs` | a local OpenRev with a year of made-up visits |

Files added to a folder are part of the project; there's no list to update.

- **Keys** are in the Keychain, on this device only. The app follows no redirects, so a key never reaches another server.
- **Saved answers** let every screen show something at once and offline. They are deleted with their account.
- **Recordings, heatmaps and a server's sections** are never saved on the device, lists included (`Endpoint.isKept`). The player is the web page that the Android app has too ([docs/api/player.md](../../docs/api/player.md)). It runs without the key and can't go anywhere. `scripts/update-player.sh` builds a new one, with the demo's recordings.
- **Reports take turns** (`Turns.swift`): two at a time for each server, with rests when a busy website's OpenRev says that its database had a lot of work (`Server-Timing`, see [the API docs](../../docs/api/README.md)).
- **The demo** computes its reports on the device from made-up visits. `ServerTests` load the same visits into a real OpenRev and check that both say the same.
- Money that a server leaves out (for people without "Can see revenue") is left out here too, never shown as zero.

## Test it

The package, on a Mac or on Linux with [Swift](https://www.swift.org/install/):

```bash
swift test --package-path apps/ios/OpenRevKit
```

With a real OpenRev, from the repository's root:

```bash
npm ci && npm run build
node apps/ios/scripts/test-server.mjs --run "swift test --package-path apps/ios/OpenRevKit"
```

The app, on a Mac. Leave the server running in another terminal; its keys are in `apps/ios/.test-server/server.json`:

```bash
node apps/ios/scripts/test-server.mjs

export TEST_RUNNER_OWNER_TOKEN=…   # ownerToken
export TEST_RUNNER_VIEWER_TOKEN=…  # viewerToken
export TEST_RUNNER_FORMER_TOKEN=…  # formerToken
xcodebuild test -project apps/ios/OpenRev.xcodeproj -scheme OpenRev -destination "platform=iOS Simulator,name=iPhone 17"
```

GitHub Actions does all this on a small iPhone, a large iPhone and an iPad when something in `apps/ios` changes. The pictures are in each run's artifacts.
