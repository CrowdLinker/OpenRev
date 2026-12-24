# From this folder to the App Store

Everything here is prepared, except what only the owner of the Apple account can do.

## Once

1. **Join the [Apple Developer Program](https://developer.apple.com/programs/enroll/)** if you haven't (99 USD a year). As a company you need a D-U-N-S number, and Apple can take some days to confirm it. The company's name then shows as the seller.
2. **Check the app's id.** It's `com.crowdlinker.openrev` in `Config/App.xcconfig`, and can never change after the first upload. In a fork, use your own.
3. **On a Mac with Xcode 26**, sign in under Settings, Accounts. Create `Config/Local.xcconfig` with your team's id (git ignores the file):
   ```
   DEVELOPMENT_TEAM = your team's id
   ```
4. Open `OpenRev.xcodeproj` and choose "Any iOS Device". Under Signing & Capabilities, check that both targets, OpenRev and OpenRevWidgets, show no error. Xcode registers the two ids and the App Group by itself.
5. **In [App Store Connect](https://appstoreconnect.apple.com)**: Apps, +, New App. Platform iOS, the name from [listing.md](listing.md), language English (U.S.), the bundle id from step 2, SKU `openrev-ios`.

## TestFlight

Without a Mac, GitHub can build and upload it: see [testflight.md](testflight.md). It also replaces steps 3 and 4 above. With a Mac:

1. In Xcode: Product, Archive. In the window that opens: Distribute App, App Store Connect, Upload.
2. After some minutes the build shows up in App Store Connect under TestFlight.
3. Add yourself under Internal Testing. That needs no review. Install TestFlight on your iPhone and iPad and open the invitation.
4. For people outside your team: add a group under External Testing and paste [review-notes.md](review-notes.md). Apple reviews the first build, usually within a day or two.

Try on real devices what a simulator can't show: scanning the code with the camera, an OpenRev on your own network, widgets over a whole day, and asking Siri.

## App Store

1. Check that the policy at https://openrev.si/privacy/app is online, and enter its address under App Privacy. [privacy.md](privacy.md) has the answers to the questions there.
2. Fill in the version page from [listing.md](listing.md), and upload the pictures in `screenshots/` (made by `UITests/StoreUITests.swift`): the iPhone ones under 6.9", the iPad ones under 13". Apple scales them for smaller devices. Take them from a run on a weekday: on a Saturday the demo has fewer visitors than the day before, as most websites do.
3. Paste [review-notes.md](review-notes.md), and enter a name, phone number and email for the reviewer.
4. Age rating, price (free) and countries.
5. Choose the build, then Add for Review, Submit. Choose "Manually release this version" to pick the moment yourself.
6. When it's out, put its address into `APP_STORE_URL` in `src/dashboard/pages/Account.tsx`. The dashboard then shows people the app and the code to sign in with.

## Later versions

Raise `MARKETING_VERSION` in `Config/App.xcconfig` for a new version, and `CURRENT_PROJECT_VERSION` for every upload.
