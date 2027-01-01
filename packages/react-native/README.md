# openrev-react-native

[OpenRev](https://github.com/CrowdLinker/OpenRev) for React Native and Expo: screens, goals and users on the same
dashboard as your website, and web-to-app funnels where a visitor who goes from the website to the app stays the same
visitor, with the revenue they bring.

> **Beta.** Tested in release builds on an iOS simulator and an Android emulator, not yet in a published app. Needs
> OpenRev 0.2.0 or later. Please [open an issue](https://github.com/CrowdLinker/OpenRev/issues) if it behaves
> differently in yours.

```bash
npx expo install openrev-react-native @react-native-async-storage/async-storage react-native-get-random-values
```

Without Expo, use `npm install` and then `npx pod-install`. React Native before 0.81 needs older versions of the other
two: `@react-native-async-storage/async-storage@2 react-native-get-random-values@1`.

```tsx
import { createNavigationContainerRef, NavigationContainer } from "@react-navigation/native";
import OpenRev from "openrev-react-native";

OpenRev.init({ host: "https://analytics.example.com", websiteId: "your-website-id", appId: "com.example.app" });

// React Navigation
const navigationRef = createNavigationContainerRef();
<NavigationContainer ref={navigationRef} {...OpenRev.navigation(navigationRef)}>

OpenRev.track("subscribed", { plan: "pro" });
OpenRev.identify({ user_id: "usr_123", email: "jane@example.com" });
```

Add the app id in OpenRev first: **Settings → Tracking code → Mobile apps**.

[A/B tests and feature flags](https://github.com/CrowdLinker/OpenRev/blob/main/docs/tracking/tests-in-apps.md) from OpenRev
work in the app too, with `useTest("paywall-headline")` and `useFlag("new-search")`. They need OpenRev 0.6.0.

[Forms](https://github.com/CrowdLinker/OpenRev/blob/main/docs/tracking/forms-in-apps.md) from your dashboard open in a sheet with
`<OpenRevForm id="FORM_ID" onDone={...} />`. They need OpenRev 0.6.0 too.

Links from your website into the app can carry the visitor (`_or_vid`), and the SDK reads them from the link that
opens the app, or from the Google Play install referrer.

It also reports each install once, with
[which ad or link led to it](https://github.com/CrowdLinker/OpenRev/blob/main/docs/tracking/app-installs.md) as far as
Google Play or Apple says. That needs its native part, so build the app again after an update from an earlier version, and an OpenRev
newer than 0.2.3. In Expo Go, everything else works.

Guide:
[docs/tracking/mobile-apps.md](https://github.com/CrowdLinker/OpenRev/blob/main/docs/tracking/mobile-apps.md).

What changed in each version: [CHANGELOG.md](https://github.com/CrowdLinker/OpenRev/blob/main/packages/react-native/CHANGELOG.md).

MIT license.
