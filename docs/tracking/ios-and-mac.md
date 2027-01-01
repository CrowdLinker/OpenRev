# iPhone, iPad and Mac apps (Swift)

Track a native Apple app on the same dashboard as your website, with the OpenRev Swift package. Screens count as
pageviews, goals and `identify` work as on the website, and a visitor who goes from the website to the app stays the
same visitor, with the revenue they bring.

It has no dependencies, works with SwiftUI, UIKit and AppKit, and needs iOS 15 or macOS 12, and Xcode 16 to build.
React Native and Expo apps have [their own SDK](mobile-apps.md).

> **Beta.** Tested on iOS simulators and macOS against the OpenRev server, but not yet in a published app. If it
> behaves differently in yours, please [open an issue](https://github.com/CrowdLinker/OpenRev/issues).

## Install

1. In OpenRev, open **Settings → Tracking code → Mobile apps** and add your app's bundle id, like `com.example.app`.
   OpenRev ignores events from other apps. Debug or beta builds with an id of their own need a line too.
2. In Xcode, choose **File → Add Package Dependencies**, paste the address below, set **Dependency Rule** to **Up to
   Next Major Version** with `0.3.0`, and add the **OpenRev** library to your app:

   ```text
   https://github.com/CrowdLinker/OpenRev
   ```

   Or in a `Package.swift`:

   ```swift
   dependencies: [.package(url: "https://github.com/CrowdLinker/OpenRev", from: "0.3.0")],
   // and in your target
   dependencies: [.product(name: "OpenRev", package: "OpenRev")]
   ```

   The package is part of the OpenRev repository, so its version numbers are OpenRev's. Update your server first: the
   SDK works with OpenRev 0.2.0, but only versions after 0.2.3 count an event once when it's sent again after a lost
   answer, and show Mac apps as macOS.

A sandboxed Mac app also needs **Signing & Capabilities → App Sandbox → Outgoing Connections (Client)**.

## Start

Start it once, when the app starts:

```swift
import OpenRev
import SwiftUI

@main
struct ExampleApp: App {
    init() {
        OpenRev.start(host: "https://analytics.example.com", websiteId: "your-website-id")  // Settings → General
    }

    var body: some Scene {
        WindowGroup {
            ContentView()
                .onOpenURL { OpenRev.handleURL($0) }
        }
    }
}
```

With an app delegate, call it in `application(_:didFinishLaunchingWithOptions:)` or `applicationDidFinishLaunching(_:)`.
The app id and the app version come from your app; pass `appId:` or `appVersion:` to change them. `debug: true` prints
what the SDK does to the console.

Every function can be called on any thread, returns at once and never throws.

## Screens

```swift
// SwiftUI
SettingsView()
    .openRevScreen("Settings")

// UIKit (viewDidAppear) and AppKit (viewDidAppear)
override func viewDidAppear(_ animated: Bool) {
    super.viewDidAppear(animated)
    OpenRev.screen("Settings")
}
```

A screen is a pageview of `/Settings`. Name the kind of screen (`Library/Book`), not what's on it: put the book's title
in a goal.

## Goals

```swift
OpenRev.track("subscribed", ["plan": "pro", "seats": 3])
```

Up to 10 properties, as on the website: see [goals](goals.md).

## A/B tests and feature flags

`OpenRev.version(of: "paywall-headline")` and `OpenRev.isOn("new-search")` say what to show: see
[A/B tests and feature flags in your app](tests-in-apps.md). They need version 0.6.0 of the package and of OpenRev.

## Forms

`.openRevForm("FORM_ID", isPresented: $asking)` asks people a question in a sheet, such as how they heard about you: see
[Forms in your app](forms-in-apps.md). It needs version 0.6.0 of the package and of OpenRev.

## Users

```swift
OpenRev.identify(userId: "usr_123", email: "jane@example.com", properties: ["plan": "free"])
```

Use the same `userId` as on your website: see [identify](identify.md). Leave out what you don't want to store.

## What to know

- Screens are recorded under the bundle id as the hostname, so the **Hostname** report and filter separate the app from
  the website. **OS** shows iOS, iPadOS or macOS, **Device** a phone, a tablet or a desktop, and **Browser** "App" with
  your app versions. An iPhone or iPad app running on a Mac counts as macOS.
- A session ends after 30 minutes without events. Time in front of the user counts toward visit duration.
- Events are written to disk before they're sent, one at a time and in order. Offline, the first 50 are kept, also when
  the app is killed, and sent when it's used again. They're recorded with the time they arrive.
- Locations come from the IP address. With **cookieless mode** on, app visitors are counted with the daily hash too.
- Start it in the app itself, not in widgets or other extensions: each would count as a visitor of its own.
- iOS only allows `https://` addresses unless your app says otherwise (App Transport Security). For an OpenRev on your
  computer, set `NSAllowsLocalNetworking`, as the [sample app](../../packages/swift/sample) does. Use the final
  address, without redirects.

## From the website to the app

Links from your website into the app can carry the visitor, as [cross-domain links](cross-domain.md) do between
websites. The [web-to-app part of the React Native guide](mobile-apps.md#from-the-website-to-the-app) has the snippet
for your website. In the app, hand the link over:

```swift
// SwiftUI: universal links and your own scheme
.onOpenURL { OpenRev.handleURL($0) }

// UIKit scene delegate: the app launches from a link, or is open already
func scene(_ scene: UIScene, willConnectTo session: UISceneSession, options: UIScene.ConnectionOptions) {
    let urls = options.urlContexts.map(\.url) + options.userActivities.compactMap(\.webpageURL)
    urls.forEach { OpenRev.handleURL($0) }
}
func scene(_ scene: UIScene, openURLContexts contexts: Set<UIOpenURLContext>) {
    contexts.forEach { OpenRev.handleURL($0.url) }
}
func scene(_ scene: UIScene, continue activity: NSUserActivity) {
    activity.webpageURL.map { OpenRev.handleURL($0) }
}

// AppKit app delegate
func application(_ application: NSApplication, open urls: [URL]) {
    urls.forEach { OpenRev.handleURL($0) }
}
func application(_ application: NSApplication, continue activity: NSUserActivity,
                 restorationHandler: @escaping ([any NSUserActivityRestoring]) -> Void) -> Bool {
    guard let url = activity.webpageURL else { return false }
    OpenRev.handleURL(url)
    return true
}
```

- A link only sets the visitor in the first 24 hours after the SDK first ran in the app, so a shared link can't move someone to another
  person's visitor. The SDK holds events until two seconds after the first screen, so the screen that opens before the link
  arrives belongs to the right visitor too.
- Campaign parameters (`utm_source`, `ref`, `gclid`…) start a new visit with that source, which then gets the credit for
  payments. Leave them out of links on your own website, so the credit stays with what brought the visitor there.
- **Not installed yet:** the App Store passes nothing to the app. The visitor is linked if they open the app from
  a link within those 24 hours. After that, use `identify` with the same `userId` on both.

Once a visitor is linked, one [funnel](mobile-apps.md#web-to-app-funnels) can start on a web page and end on an app
screen.

## Installs

On an iPhone or iPad, the SDK reports each install once, when the app is first opened. OpenRev shows them with
[which ad or link led to them](app-installs.md), as far as Apple says. When you add the SDK to an app people already
have, their update isn't an install. Macs don't report installs, also not for iPhone and iPad apps running on them.

Two things are off until you turn them on:

```swift
OpenRev.start(host: "https://analytics.example.com", websiteId: "your-website-id",
              appleAds: true,        // which of Apple's own ads led to the install
              applePostbacks: true)  // Apple's totals for ads in other apps
```

- `appleAds` asks Apple for a code that OpenRev exchanges for the campaign: see [Apple Ads](app-installs.md#apple-ads).
  It needs no tracking prompt.
- `applePostbacks` sets the lowest conversion value on the first launch. Without a value, the iPhone reports nothing about the ad.
  Leave it out if your app or an ad network's SDK sets conversion values, so the two don't get in each other's way. The
  rest of the set-up is in [Totals from Apple](app-installs.md#totals-from-apple).

On iOS 16 and later, Apple also says when the person first got the app, which tells a reinstall from an install. On iOS
15, for apps from TestFlight or Xcode, and when Apple doesn't answer within ten seconds, a reinstall counts as an install.

## Revenue

The SDK doesn't record payments: they come from your payment provider or your backend, and are credited to the source
that brought the visitor.

**With RevenueCat**, connect its webhook and add one line to your app: see [RevenueCat](../revenue/revenuecat.md) (beta).

**In-app purchases without it.** After a purchase, send the visitor id to your backend with the transaction:

```swift
let result = try await product.purchase()
if case .success(.verified(let transaction)) = result {
    await backend.recordPurchase(transaction: transaction.jsonRepresentation, openRevVisitor: OpenRev.visitorId())
    await transaction.finish()
}
```

Your backend verifies the transaction with Apple, then calls the [Payments API](../api/README.md#post-payments). Keep
the API key there, never in the app:

```bash
curl -X POST "https://analytics.example.com/api/v1/payments" \
  -H "Authorization: Bearer $OPENREV_API_KEY" -H "Content-Type: application/json" \
  -d '{"amount": 29.99, "currency": "USD", "transaction_id": "2000000123456789",
       "visitor_id": "<OpenRev.visitorId()>", "customer_id": "usr_123"}'
```

`transaction_id` is Apple's, so sending a purchase twice records it once. For a subscription, store the visitor id with
the `originalTransactionId`, and send each renewal from App Store Server Notifications with `"renewal": true`,
`subscription_id` and the same `customer_id`. Refunds are `"refunded": true`. `amount` is what the customer paid; send
your proceeds instead if you want revenue without Apple's commission.

**Checkout on the web** (Stripe Checkout, Paddle…): add `OpenRev.visitorId()` to the checkout, as described for
[your provider](../revenue/README.md). If you can't, `OpenRev.payment(email:)` helps match the payment by email.

## Privacy

The SDK makes a random visitor id and keeps it, the session and unsent events in the app's Application Support folder.
They're left out of backups. iOS deletes them with the app; macOS leaves them. It sends the screen, the app version, the system and its version,
the kind of device with its model, and the language. After an install, it also sends that the app
was installed, whether the person had it before, and with `appleAds` Apple's code. The dates it works this out from stay on the phone. When someone sees an [A/B test](tests-in-apps.md), it sends the test's
key and their version, which is Product Interaction in the table below. If the app shows [forms](forms-in-apps.md), it sends what people answer, and keeps which ones were answered. It doesn't read the advertising id, contacts or location, and
doesn't track people across other companies' apps, so it needs no App Tracking Transparency prompt.

```swift
OpenRev.optOut(true)  // stops tracking on this device, and drops unsent events; false resumes it
```

Where you need consent first, call `OpenRev.start` after the person agrees: before it, nothing is stored or sent.

### App Store privacy answers

The package has a privacy manifest (`PrivacyInfo.xcprivacy`), which Xcode adds to your app's privacy report. In App
Store Connect, under **App Privacy**, this is what an app with OpenRev collects, besides your app's own answers:

| Data type | When | Purpose | Linked to the user | Used for tracking |
| --- | --- | --- | --- | --- |
| Usage Data → Product Interaction | always | Analytics | yes, if you use `identify` | no |
| Location → Coarse Location | always: the city OpenRev looks up from the IP address | Analytics | yes, if you use `identify` | no |
| Identifiers → Device ID | always: the random visitor id of the install | Analytics | yes, if you use `identify` | no |
| Identifiers → User ID | if you pass `userId` | Analytics | yes | no |
| Contact Info → Email Address, Name | if you pass them | Analytics | yes | no |
| Usage Data → Advertising Data | if you turn on `appleAds` | Analytics | yes, if you use `identify` | no |
| Purchases → Purchase History | if you record purchases | Analytics | yes | no |
| User Content → Other User Content | if you show forms | Analytics | yes, if you use `identify` | no |

The manifest declares the first three as linked, the stricter answer. If you pass user data to `identify`, show forms or turn on
`appleAds`, add those types to your app's own manifest. You're responsible for the answers: check them against what your app does.
