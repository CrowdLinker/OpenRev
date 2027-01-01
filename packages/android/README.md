# OpenRev for Android

[OpenRev](https://github.com/CrowdLinker/OpenRev) for Android apps: screens, goals and users on the same dashboard as
your website, and web-to-app funnels with the revenue they bring, also through an install from Google Play. Kotlin or
Java, Android 5.0 (API 21) and later.

> **Beta.** Tested on Android emulators against the OpenRev server, not yet in a published app.

```kotlin
import io.github.crowdlinker.openrev.OpenRev
import io.github.crowdlinker.openrev.trackScreens

OpenRev.start(this, "https://analytics.example.com", "your-website-id")  // in Application.onCreate

navController.trackScreens()  // or OpenRev.screen("Settings")
OpenRev.track("subscribed", mapOf("plan" to "pro"))
OpenRev.identify(userId = "usr_123", email = "jane@example.com")
OpenRev.version("paywall-headline")  // an A/B test: "original" or "new"
OpenRev.isOn("new-search")           // a feature flag
```

Guide: [docs/tracking/android.md](../../docs/tracking/android.md).

## Working on it

With a JDK 17 or later and the Android SDK:

```bash
cd packages/android
./gradlew :openrev:testReleaseUnitTest :openrev:lintRelease    # no device needed

# On a device or emulator, against a real OpenRev
(cd ../.. && npm run build && node scripts/sdk-e2e.mjs)        # in another terminal
./gradlew :openrev:connectedDebugAndroidTest -Pandroid.testInstrumentationRunnerArguments.openrevUrl=http://10.0.2.2:3999
./gradlew :sample:assembleRelease && sample/run-demo.sh /tmp/shots
```

- `Client.kt` does the work and knows nothing about Android. The Swift SDK's `Client.swift` is the same, step by step,
  and both run the [shared cases](../sdk-cases): change them together.
- `Tests.kt` picks the versions of A/B tests and flags, as the server does.
- [`sample`](sample) is a Compose app with Jetpack Navigation. Its release build is shrunk by R8, like a published app.
- To try a change in an app of yours, run `./gradlew :openrev:publishToMavenLocal`. In the app's `settings.gradle.kts`,
  put `mavenLocal { content { includeGroup("io.github.crowdlinker") } }` before the other repositories.

## Releasing

The library is `io.github.crowdlinker:openrev-android` in our own Maven repository, `https://openrev.si/maven`. Its
versions don't follow OpenRev's. Releasing needs no signing key, and no account with a package registry.

**A published version never changes.** Apps and caches keep its files. To fix something, release the next version.

1. Raise `version` in [`openrev/build.gradle.kts`](openrev/build.gradle.kts) and `VERSION` in `OpenRev.kt` (the build
   compares them), and write what changed in [`CHANGELOG.md`](CHANGELOG.md). Merge it.
2. The workflow [Android SDK](../../.github/workflows/android-sdk.yml) tests and builds the library on `main`. When it's
   green, its artifact `android-library` has the files to publish. Never publish a build from your own computer.
3. A maintainer adds those files to `https://openrev.si/maven`, with their checksums.
4. When the new version can be downloaded, raise it in the [guide](../../docs/tracking/android.md), the dashboard
   (`src/dashboard/components/MobileApps.tsx`) and the comment in
   [`sample/build.gradle.kts`](sample/build.gradle.kts).
