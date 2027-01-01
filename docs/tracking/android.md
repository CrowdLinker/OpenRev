# Android apps (Kotlin)

Track a native Android app on the same dashboard as your website, with the OpenRev Android library. Screens count as
pageviews, goals and `identify` work as on the website, and a visitor who goes from the website to the app stays the
same visitor, also through an install from Google Play, with the revenue they bring.

It works with Compose, activities and fragments, from Kotlin or Java, on Android 5.0 (API 21) and later. Its only
dependencies are Kotlin's standard library and Google's Play Install Referrer library. React Native and Expo apps have
[their own SDK](mobile-apps.md).

> **Beta.** Tested on Android emulators against the OpenRev server, but not yet in a published app. If it behaves
> differently in yours, please [open an issue](https://github.com/CrowdLinker/OpenRev/issues).

## Install

1. In OpenRev, open **Settings → Tracking code → Mobile apps** and add your app's package name (its `applicationId`),
   like `com.example.app`. OpenRev ignores events from other apps. Debug builds with an id of their own, like
   `com.example.app.debug`, need a line too.
2. The library is in OpenRev's own Maven repository, not on Maven Central. Add that repository in `settings.gradle.kts`,
   and the library in your app's `build.gradle.kts`:

   ```kotlin
   // settings.gradle.kts
   dependencyResolutionManagement {
       repositories {
           google()
           mavenCentral()
           maven {
               url = uri("https://openrev.si/maven")
               content { includeGroup("io.github.crowdlinker") }  // only OpenRev comes from here
           }
       }
   }

   // app/build.gradle.kts
   dependencies {
       implementation("io.github.crowdlinker:openrev-android:0.1.1")
   }
   ```

The library asks for the `INTERNET` permission and brings its own R8 rules: there is nothing else to set up. Update your
server first: the SDK works with OpenRev 0.2.0, but only versions after 0.2.3 count an event once when it's sent again
after a lost answer.

## Start

Start it once, in your `Application`:

```kotlin
import android.app.Application
import io.github.crowdlinker.openrev.OpenRev

class ExampleApp : Application() {
    override fun onCreate() {
        super.onCreate()
        OpenRev.start(this, "https://analytics.example.com", "your-website-id")  // Settings → General
    }
}
```

If the app had no `Application` class yet, name it in `AndroidManifest.xml`: `<application android:name=".ExampleApp" …>`.

The app id and the app version come from your app; pass `appId` or `appVersion` to change them. `debug = true` logs what
the SDK does, with the tag `OpenRev`.

Every function can be called on any thread, returns at once and never throws.

## Screens

With Jetpack Navigation, one line records them all:

```kotlin
import io.github.crowdlinker.openrev.trackScreens

// Compose
val navController = rememberNavController()
LaunchedEffect(navController) { navController.trackScreens() }

// Fragments, in the activity's onCreate
navController.trackScreens()
```

A screen gets the name of its route without arguments, so `book/{id}` is recorded as `/book`, or its label with
fragments. Name them yourself, or return null to skip one:

```kotlin
navController.trackScreens { destination ->
    when (destination.route) {
        "book/{id}" -> "Library/Book"
        "splash" -> null
        else -> destination.route
    }
}
```

Without it, call `screen` where a screen opens:

```kotlin
// Compose
LaunchedEffect(Unit) { OpenRev.screen("Settings") }

// An activity or a fragment
override fun onResume() {
    super.onResume()
    OpenRev.screen("Settings")
}
```

A screen is a pageview of `/Settings`. Name the kind of screen, not what's on it: put the book's title in a goal. Turning
the phone doesn't record the screen again.

## Goals

```kotlin
OpenRev.track("subscribed", mapOf("plan" to "pro", "seats" to 3))
```

Up to 10 properties, as on the website: see [goals](goals.md).

## A/B tests and feature flags

`OpenRev.version("paywall-headline")` and `OpenRev.isOn("new-search")` say what to show: see
[A/B tests and feature flags in your app](tests-in-apps.md). They need version 0.2.0 of the library and OpenRev 0.6.0.

## Forms

`OpenRev.showForm(activity, "FORM_ID")` asks people a question in a sheet, such as how they heard about you: see
[Forms in your app](forms-in-apps.md). It needs version 0.3.0 of the library and OpenRev 0.6.0.

## Users

```kotlin
OpenRev.identify(userId = "usr_123", email = "jane@example.com", properties = mapOf("plan" to "free"))
```

Use the same `userId` as on your website: see [identify](identify.md). Leave out what you don't want to store.

## What to know

- Screens are recorded under the package name as the hostname, so the **Hostname** report and filter separate the app
  from the website. **OS** shows Android, **Device** a phone or a tablet, and **Browser** "App" with your app versions.
- A session ends after 30 minutes without events. Time in front of the user counts toward visit duration.
- Events are written to disk before they're sent, one at a time and in order. Offline, the first 50 are kept, also when
  Android stops the app, and sent when it's used again. They're recorded with the time they arrive.
- Locations come from the IP address. With **cookieless mode** on, app visitors are counted with the daily hash too.
- An app with several processes is tracked in its main one.
- Android only allows `https://` addresses unless your app says otherwise. For an OpenRev on your computer, set
  `android:usesCleartextTraffic="true"` in your debug build's manifest, as the
  [sample app](../../packages/android/sample) does; the emulator reaches your computer at `10.0.2.2`. Use the final
  address, without redirects.

## From the website to the app

Links from your website into the app can carry the visitor, as [cross-domain links](cross-domain.md) do between
websites. The [web-to-app part of the React Native guide](mobile-apps.md#from-the-website-to-the-app) has the snippet
for your website.

- **The app is installed:** the SDK reads the link an activity is opened with (app links and your own scheme). An
  activity that is open already gets a link in `onNewIntent`; hand it over there:

  ```kotlin
  override fun onNewIntent(intent: Intent) {
      super.onNewIntent(intent)
      OpenRev.handleIntent(intent)
  }
  ```

  For a link that arrives another way, for example in a push message, there is `OpenRev.handleUrl(uri)`.
- **Not installed yet:** Google Play passes the `referrer` of the link to the app after the install, and the SDK reads
  it. The first events of a new install wait up to five seconds for it, so they belong to the right visitor. Other
  stores pass nothing: the visitor is linked if they open the app from a link within a day, or use `identify` with the
  same `userId` on both.
- A link only sets the visitor in the first 24 hours after the SDK first ran in the app, so a shared link can't move someone to another
  person's visitor.
- Campaign parameters (`utm_source`, `ref`, `gclid`…), on a link or in the referrer, start a new visit with that source,
  which then gets the credit for payments. Leave them out of links on your own website, so the credit stays with what
  brought the visitor there.

Once a visitor is linked, one [funnel](mobile-apps.md#web-to-app-funnels) can start on a web page and end on an app
screen.

## Installs

The SDK reports each install once, with what Google Play says about it, and OpenRev shows
[which ad or link led to it](app-installs.md). There's nothing to turn on. For the names of Meta's ads, OpenRev needs
[a key from Meta](app-installs.md#meta-ads-on-android).

- It counts when the app is first opened, once Google Play has answered. When you add the SDK to an app people already
  have, their update isn't an install.
- Android can't tell a reinstall for certain. A reinstall, or clearing the app's data, can count as an install.

## Revenue

The SDK doesn't record payments: they come from your payment provider or your backend, and are credited to the source
that brought the visitor.

**With RevenueCat**, connect its webhook and add one line to your app: see [RevenueCat](../revenue/revenuecat.md) (beta).

**In-app purchases without it.** After a purchase, send the visitor id to your backend with the purchase token:

```kotlin
override fun onPurchasesUpdated(result: BillingResult, purchases: List<Purchase>?) {
    purchases?.filter { it.purchaseState == Purchase.PurchaseState.PURCHASED }?.forEach { purchase ->
        scope.launch { backend.recordPurchase(purchase.purchaseToken, openRevVisitor = OpenRev.visitorId()) }
    }
}
```

From Java, `OpenRev.visitorId(id -> …)` passes the id to a callback on the main thread.

Your backend verifies the token with the Google Play Developer API, then calls the
[Payments API](../api/README.md#post-payments). Keep the API key there, never in the app:

```bash
curl -X POST "https://analytics.example.com/api/v1/payments" \
  -H "Authorization: Bearer $OPENREV_API_KEY" -H "Content-Type: application/json" \
  -d '{"amount": 29.99, "currency": "USD", "transaction_id": "GPA.1234-5678-9012-34567",
       "visitor_id": "<OpenRev.visitorId()>", "customer_id": "usr_123"}'
```

`transaction_id` is Google's order id, so sending a purchase twice records it once. For a subscription, store the
visitor id with the purchase token, and send each renewal from Real-time developer notifications with its own order id,
`"renewal": true`, `subscription_id` and the same `customer_id`. Refunds are `"refunded": true`. `amount` is what the
customer paid; send your proceeds instead if you want revenue without Google's fee.

**Checkout on the web** (Stripe Checkout, Paddle…): add `OpenRev.visitorId()` to the checkout, as described for
[your provider](../revenue/README.md). If you can't, `OpenRev.payment(email = …)` helps match the payment by email.

## Privacy

The SDK makes a random visitor id and keeps it, the session and unsent events in the app's private storage. They're left
out of backups and deleted with the app. It sends the screen, the app version, the Android version, the kind of device
with its maker and model, and the language. After an install, it also sends when the app was installed and Google Play's
install referrer: which link or ad led to it. When someone sees an
[A/B test](tests-in-apps.md), it sends the test's key and their version, which are App interactions in the table below. If the app shows
[forms](forms-in-apps.md), it sends what people answer, and keeps which ones were answered. It doesn't read the advertising id, the Android id, contacts or location.

```kotlin
OpenRev.optOut()  // stops tracking on this device, and drops unsent events; optOut(false) resumes it
```

Where you need consent first, call `OpenRev.start` after the person agrees: before it, nothing is stored or sent. It can
be called from an activity too.

### Google Play data safety answers

In the Play Console, under **App content → Data safety**, this is what an app with OpenRev collects, besides your app's
own answers. The purpose of each is **Analytics**:

| Data type | When | Required or optional |
| --- | --- | --- |
| App activity → App interactions | always | required, or optional if people can opt out in your app |
| App activity → Other user-generated content | if you show forms | optional |
| Location → Approximate location | always: the city OpenRev looks up from the IP address | the same |
| Device or other IDs | always: the random visitor id | the same |
| Personal info → User IDs | if you pass `userId` | the same |
| Personal info → Email address, Name | if you pass them | the same |
| Financial info → Purchase history | if you record purchases | the same |

All of it is **collected**, and not **shared**, as it goes to your own OpenRev. It's encrypted in transit if your
OpenRev has an `https://` address. You're responsible for the answers: check them against what your app does.
