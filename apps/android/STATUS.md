# Status of the Android app

A temporary note while the app is being built. It goes away when it's done.

## Works

- The kit with its demo, tested against a real OpenRev, and every screen, sheet, the widget and the shortcuts, tested on the JVM.

## Left

- Looking at the emulator's pictures (`.github/workflows/android.yml`), README, store texts.

## Assumed

- The application ID is `com.crowdlinker.openrev`. It can never change once the app is in Google Play.
- Android 8 (API 26) and newer. Target API 36: from 37 on, Android asks for a permission to reach servers on the local network.
- Inter is bundled to look like the iPhone's San Francisco, which may not be used on Android.
- Texts are English only, as in the iPhone app. Numbers, dates and currencies follow the phone's language.
