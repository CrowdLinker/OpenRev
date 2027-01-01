# OpenRev for Swift

[OpenRev](https://github.com/CrowdLinker/OpenRev) for iPhone, iPad and Mac apps: screens, goals and users on the same
dashboard as your website, and web-to-app funnels with the revenue they bring. No dependencies.

> **Beta.** Tested on iOS simulators and macOS against the OpenRev server, not yet in a published app.

```swift
import OpenRev

OpenRev.start(host: "https://analytics.example.com", websiteId: "your-website-id")

SettingsView().openRevScreen("Settings")
OpenRev.track("subscribed", ["plan": "pro"])
OpenRev.identify(userId: "usr_123", email: "jane@example.com")
OpenRev.version(of: "paywall-headline")  // an A/B test: "original" or "new"
OpenRev.isOn("new-search")               // a feature flag
```

Guide: [docs/tracking/ios-and-mac.md](../../docs/tracking/ios-and-mac.md).

## Working on it

The manifest is [`Package.swift`](../../Package.swift) at the root of the repository, because Swift Package Manager only
reads it there.

```bash
swift test                                   # on macOS or Linux, from the root of the repository
npm run build && node scripts/sdk-e2e.mjs    # a real OpenRev, in another terminal
OPENREV_E2E_URL=http://localhost:3999 swift test
packages/swift/sample/run-demo.sh macos /tmp/shots
```

- `Client.swift` does the work and knows nothing about the platform. The Kotlin SDK's `Client.kt` is the same, step by
  step, and both run the [shared cases](../sdk-cases): change them together.
- `Tests.swift` picks the versions of A/B tests and flags, as the server does.
- [`sample`](sample) is an app for iPhone, iPad and Mac. Open `LittleLibrary.xcodeproj` and run it.
- `OpenRev.version` is the SDK's own version, sent in the user agent. Raise it when `Sources` changes.
