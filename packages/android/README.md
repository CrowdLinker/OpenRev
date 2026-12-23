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
- [`sample`](sample) is a Compose app with Jetpack Navigation. Its release build is shrunk by R8, like a published app.

## Releasing

The library is `io.github.crowdlinker:openrev-android` on Maven Central. Its versions don't follow OpenRev's.

**Once:**

1. Sign in to [central.sonatype.com](https://central.sonatype.com) and register the namespace `io.github.crowdlinker`
   under **Namespaces**. To verify it, Central asks for a public repository with a name it gives you, in the CrowdLinker
   organization on GitHub. Delete it afterwards.
2. Make a user token under **View Account → Generate User Token**.
3. Make a signing key, and send its public half to a key server:

   ```bash
   gpg --full-generate-key                                      # RSA, 4096 bits, with a passphrase
   gpg --list-secret-keys --keyid-format long                   # the key id comes after "rsa4096/"
   gpg --keyserver keyserver.ubuntu.com --send-keys <key id>
   ```

**For each release:**

1. Raise `version` in [`openrev/build.gradle.kts`](openrev/build.gradle.kts) and `VERSION` in `OpenRev.kt` (the build
   compares them), and the version in the [guide](../../docs/tracking/android.md) and the dashboard
   (`src/dashboard/components/MobileApps.tsx`). Merge it.
2. On `main`, with the token and the key in the environment, never in a file of the repository:

   ```bash
   export ORG_GRADLE_PROJECT_mavenCentralUsername=…  ORG_GRADLE_PROJECT_mavenCentralPassword=…
   export ORG_GRADLE_PROJECT_signingInMemoryKey="$(gpg --armor --export-secret-keys <key id>)"
   export ORG_GRADLE_PROJECT_signingInMemoryKeyPassword=…
   ./gradlew :openrev:publishToMavenCentral
   ```

3. Under **Deployments** on central.sonatype.com, check the files and press **Publish**. A published version can't be
   changed or deleted.

After the first release, replace the "isn't on Maven Central yet" steps in the guide with the dependency alone.
