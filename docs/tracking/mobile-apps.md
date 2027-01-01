# Mobile apps and web-to-app funnels

> This guide is for React Native and Expo. For native apps, see
> [iPhone, iPad and Mac apps (Swift)](ios-and-mac.md) and [Android apps (Kotlin)](android.md). The website's side of
> [web-to-app links](#from-the-website-to-the-app) and [funnels](#web-to-app-funnels) below is the same for every app.

Track a React Native or Expo app on the same dashboard as your website, with the
[`openrev-react-native`](../../packages/react-native) SDK. Screens count as pageviews, goals and `identify` work as
on the website, and a visitor who goes from the website to the app stays the same visitor: funnels can start on a web
page and end on an app screen, and revenue made in the app keeps the source that brought the visitor to the website.

> **Beta.** Tested in release builds on an iOS simulator and an Android emulator (React Native 0.76 and 0.89, and
> Expo), but not yet in a published app. If it behaves differently in yours, please
> [open an issue](https://github.com/CrowdLinker/OpenRev/issues). Needs OpenRev 0.2.0 or later; only versions after
> 0.2.3 count an event once when it's sent again after a lost answer.

## Set up

1. In OpenRev, open **Settings → Tracking code → Mobile apps** and add your app ids: the iOS bundle id and the Android
   package name, like `com.example.app`. OpenRev ignores events from other apps.
2. Install the SDK, AsyncStorage, where it keeps the visitor and session ids, and react-native-get-random-values,
   which gives React Native the secure random numbers those ids are made from:

   ```bash
   npx expo install openrev-react-native @react-native-async-storage/async-storage react-native-get-random-values
   # or, without Expo
   npm install openrev-react-native @react-native-async-storage/async-storage react-native-get-random-values
   npx pod-install
   # or, without Expo and with React Native before 0.81: the newest versions of the other two don't support it
   npm install openrev-react-native @react-native-async-storage/async-storage@2 react-native-get-random-values@1
   npx pod-install
   ```

   They have native code, so build the app again. In Expo Go, and in an app that wasn't built again after an update
   from version 0.1, everything works except [installs](#installs).

3. Start it once, when the app starts:

   ```tsx
   import OpenRev from "openrev-react-native";

   OpenRev.init({
     host: "https://analytics.example.com", // your OpenRev
     websiteId: "your-website-id", // Settings → General
     appId: "com.example.app",
     appVersion: "1.4.0", // optional: shown in the Browsers report
   });
   ```

4. Record screens. With React Navigation:

   ```tsx
   import { createNavigationContainerRef, NavigationContainer } from "@react-navigation/native";

   const navigationRef = createNavigationContainerRef();

   <NavigationContainer ref={navigationRef} {...OpenRev.navigation(navigationRef)}>
   ```

   With Expo Router, in `app/_layout.tsx`:

   ```tsx
   import { usePathname } from "expo-router";

   const pathname = usePathname();
   useEffect(() => {
     OpenRev.screen(pathname);
   }, [pathname]);
   ```

   Or call `OpenRev.screen("Checkout")` yourself.

## What the SDK sends

| Call | Records |
| --- | --- |
| `OpenRev.screen(name)` | A pageview of `/name` (or the path you pass) |
| `OpenRev.track(name, props)` | A goal, with up to 10 properties, as `openrev(name, props)` on the website |
| `OpenRev.identify({ user_id, email, name, image, ...props })` | The user behind the visitor |
| `OpenRev.payment({ email })` | A hint to match a payment the provider reports, as on the website |
| `OpenRev.optOut(true)` | Stops tracking on this device (and `false` resumes it) |
| `await OpenRev.visitorId()` | The visitor id, to pass to your backend or checkout (see Revenue below) |

- Screens are recorded under the app id as the hostname, so the **Hostname** report and filter separate the app from
  the website. **Operating systems** shows iOS, iPadOS and Android, **Devices** phones and tablets, and **Browsers**
  "App" with your app versions.
- A session ends after 30 minutes without events, as on the website. Time in the app counts toward visit duration.
- Locations come from the IP address. With **cookieless mode** on, app visitors are counted with the daily hash too.
- Events that can't be sent (offline) are kept on the device, up to 50, also when the app is closed. The SDK keeps
  trying while the app is open.
- A campaign on the link that opens the app goes on the first event of the visit, whether that's a screen, a goal or
  `identify`.

## A/B tests and feature flags

Your app can show the versions of a test, or what a flag turns on, with `useTest("key")` and `useFlag("key")`:
[A/B tests and feature flags in your app](tests-in-apps.md).

## Forms

Your app can ask people a question in a sheet, such as how they heard about you, with `<OpenRevForm id="FORM_ID" />`:
[Forms in your app](forms-in-apps.md).

## From the website to the app

Links from your website into the app can carry the visitor and session ids, the way
[cross-domain tracking](cross-domain.md) does between websites (`_or_vid` and `_or_sid`). The SDK reads them from the
link that opens the app (universal links, app links and custom schemes), so the app continues the visitor's journey.

```html
<a id="open-app" href="https://example.com/app/open">Open the app</a>
<a id="get-android" href="https://play.google.com/store/apps/details?id=com.example.app">Get it on Google Play</a>
<script>
  const ids = () => ({ _or_vid: openrev.visitorId(), _or_sid: openrev.sessionId() });
  document.getElementById("open-app").addEventListener("click", (e) => {
    const url = new URL(e.currentTarget.href);
    for (const [k, v] of Object.entries(ids())) url.searchParams.set(k, v);
    e.currentTarget.href = url;
  });
  // Google Play hands the referrer to the app after the install.
  document.getElementById("get-android").addEventListener("click", (e) => {
    const url = new URL(e.currentTarget.href);
    url.searchParams.set("referrer", new URLSearchParams(ids()).toString());
    e.currentTarget.href = url;
  });
</script>
```

- **The app is installed:** the link opens it, and the SDK takes the visitor id from the URL. The app must be set up to
  open links, as for React Native's own [`Linking`](https://reactnative.dev/docs/linking) or
  [Expo's](https://docs.expo.dev/linking/overview/): the SDK reads them through it.
- **Android, not installed yet:** Google Play passes the `referrer` to the app after the install, and the SDK reads it.
  On a new install, the first events wait for it, up to 5 seconds. Before version 0.3 the app had to read it with
  another library and call `OpenRev.setInstallReferrer`. That still works, and the first of the two counts.

- **iOS, not installed yet:** the App Store doesn't pass anything to the app. The visitor is linked if they open the
  app from a link within 24 hours, or you can rely on `identify` with the same `user_id` on both.

A link only sets the visitor in the first 24 hours after the SDK first ran in the app, like cross-domain links only set it for a new
browser, so a shared link can't move an established install to someone else's visitor. Campaign parameters on a link
(`utm_source`, `ref`, `gclid`…) start a new visit with that source, as landing on a website does, and that source then
gets the credit for payments. Leave them out of links on your own website, so the credit stays with what brought the
visitor there.

## Installs

From version 0.3, the SDK reports each install once, when the app is first opened. OpenRev shows them with
[which ad or link led to them](app-installs.md), as far as Google Play or Apple says. OpenRev has to be newer than
0.2.3. When you add the SDK to an app people already have, their update isn't an install. Neither are people who had
version 0.1 of the SDK in the app.

On Android there's nothing to turn on. For the names of Meta's ads, OpenRev needs
[a key from Meta](app-installs.md#meta-ads-on-android). On iPhone and iPad, two things are off until you turn them on:

```tsx
OpenRev.init({
  host: "https://analytics.example.com",
  websiteId: "your-website-id",
  appId: "com.example.app",
  appleAds: true, // which of Apple's own ads led to the install
  applePostbacks: true, // Apple's totals for ads in other apps
});
```

- `appleAds` asks Apple for a code that OpenRev exchanges for the campaign: see [Apple Ads](app-installs.md#apple-ads).
  It needs no tracking prompt.
- `applePostbacks` sets the lowest conversion value after the install. Without a value, the iPhone reports nothing about
  the ad. Leave it out if your app or an ad network's SDK sets conversion values, so the two don't get in each other's
  way. The rest of the set-up is in [Totals from Apple](app-installs.md#totals-from-apple).

What it can't tell:

- **Reinstalls on Android.** One can count as an install. If your app allows Android's backup, a reinstall or a new
  phone can bring back what the SDK stored, and then it isn't reported at all.
- **Some reinstalls on iPhone.** Apple tells them apart on iOS 16 and later. On older versions, for apps from TestFlight
  or Xcode, and when Apple doesn't answer within ten seconds, a reinstall counts as an install.

## Web-to-app funnels

Funnel steps match pages and goals by visitor, so once a visitor is linked, one funnel can mix both: for example the
website's `/download` page, then the app's `/Onboarding` screen, then the `subscribed` goal sent from the app.
Create it in **Funnels** like any other. A step matches web pages and app screens with that path, so use paths that
don't collide, or filter by hostname.

## Revenue

Payments are recorded by your payment provider, as for the website, and attributed through the visitor id:

- **Checkout in a web view or browser** (Stripe Checkout, Lemon Squeezy…): add the visitor id from
  `OpenRev.visitorId()` to the checkout, as described for [your provider](../revenue/README.md).
- **[RevenueCat](../revenue/revenuecat.md)** (beta): connect its webhook, and add one line to your app.
- **Your backend** records the purchase (in-app purchases without RevenueCat): send it with the
  [Payments API](../api/README.md#post-payments) and `visitor_id` set to the app's `OpenRev.visitorId()`, which your
  app passes to your backend.

## Privacy

The SDK stores a random visitor id, the current session and unsent events in AsyncStorage, and sends the screen, the app version, the
OS, the device type, the screen width and the language. Once per install it also sends what Google Play or Apple says about
where the install came from, and on Android when the app was installed. It doesn't read the advertising id, contacts or location.
`OpenRev.optOut(true)` stops it on the device and drops the events that weren't sent yet.

If the app uses [A/B tests or flags](tests-in-apps.md), the SDK also asks OpenRev which ones are running, and keeps the list in
AsyncStorage. That request names nobody, and goes on after opting out, so that a flag can still be turned off. When
someone sees a test, the SDK sends its key and version, unless they opted out.

If the app shows [forms](forms-in-apps.md), the SDK gets them from OpenRev, sends what people answer, and keeps in AsyncStorage
which ones were answered. What people write is a data type of its own in the [stores' privacy details](forms-in-apps.md#privacy).
