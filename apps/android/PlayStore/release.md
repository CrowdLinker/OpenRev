# From this folder to Google Play

Everything here is prepared, except what only the owner of the Google account can do. Nothing has been created or paid for.

## Decide first

1. **The application ID**, `com.crowdlinker.openrev`. It can never change after the first upload, and no other app can ever use it. It's in `app/build.gradle.kts`, once.
2. **Who the developer is.** Take an account for an **organization** (Crowdlinker Inc.), not a personal one. It needs a D-U-N-S number, the same as Apple's. New personal accounts must first run a closed test with at least 12 people for 14 days before an app may be published.
3. **Plain http at home**, because of one answer in [data-safety.md](data-safety.md).

## Once

1. **Open a [Google Play developer account](https://play.google.com/console/signup)** (25 USD, once). Google checks the organization, its website, and a person's identity, which can take some days.
2. **Create the upload key**, on your own computer, and keep the file and its password where you keep other secrets, with a copy. Never in this repository:
   ```bash
   keytool -genkeypair -v -keystore ~/openrev-upload.jks -alias upload -keyalg RSA -keysize 4096 -validity 10000
   ```
   It only proves that uploads come from you. The key that signs what people install is made and kept by Google (**Play App Signing**, which new apps have to use). If the upload key is lost, Google can replace it.
3. **Create the app** in the Play Console: Home, Create app. Name from [listing.md](listing.md), English (United States), App, Free. Accept Play App Signing with a key that Google makes.
4. **Update the privacy policy** as [data-safety.md](data-safety.md) says.
5. **App content**: work through the list, with the answers from [data-safety.md](data-safety.md) and [listing.md](listing.md). Under App access choose that parts of the app are restricted, and paste [review-notes.md](review-notes.md).

## Each upload

1. Raise `versionCode` in `app/build.gradle.kts` by one, every time. `versionName` is what people see.
2. Build and sign the bundle:
   ```bash
   cd apps/android
   ./gradlew :app:bundleRelease
   jarsigner -keystore ~/openrev-upload.jks -signedjar OpenRev.aab app/build/outputs/bundle/release/app-release.aab upload
   ```
3. Upload `OpenRev.aab` to a track, see below.

The APK from GitHub Actions is not for Google Play: its key is thrown away after each run. A phone that has it must remove it before it can install the one from Google Play.

## Internal testing

1. In the Play Console: Test and release, Testing, Internal testing. Create a list with your testers' Google addresses, up to 100.
2. Create a release, upload the bundle, and start the rollout. There's usually no review, and it's there within minutes.
3. Open the link under "How testers join" on each phone, accept, and install from Google Play.

Try on real phones what an emulator can't show: scanning the code with the camera, an OpenRev on your own network, the widget over a whole day on your launcher, and a tablet if you have one. Turn on TalkBack there too, and check that it reads what is on the screen after scrolling.

## Google Play

1. Main store listing: the texts from [listing.md](listing.md), the pictures from [screenshots](screenshots).
2. Production: choose the countries, create a release from the tested bundle, send it for review. The first one can take a week or more. With Managed publishing on, you pick the moment yourself.
3. When it's out, the dashboard's account page can link to it, next to the App Store's. That's a change in `src/dashboard/pages/Account.tsx`, which this app didn't touch.

## Later versions

Google Play raises the target API level it asks for every August. 36 is what it asks for since August 2026. For 37, read "Later" in the [README](../README.md) first.
