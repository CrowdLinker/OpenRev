# Changelog of openrev-react-native

## 0.5.0, not released yet

New, and for OpenRev 0.7.0 and later:

- **Forms in your app:** `<OpenRevForm id="FORM_ID" onDone={...} />` shows a form from your dashboard in a sheet, when your
  app asks for it. To draw it yourself, use `OpenRev.getForm` and `OpenRev.sendAnswers`. See the
  [guide](https://github.com/CrowdLinker/OpenRev/blob/main/docs/tracking/forms-in-apps.md). What people write is a new kind of
  data for the privacy details in the stores. An app that shows no form sends and stores the same as before.

When you update, no new build of the app is needed: the native part is the same.

## 0.4.0

New, and for OpenRev 0.6.0 and later:

- **A/B tests and feature flags:** `useTest("key")` gives a component the version of a test and counts who sees it, and
  `useFlag("key")` says whether a flag is on. Outside of components: `OpenRev.version`, `OpenRev.on`, `OpenRev.seen`,
  `OpenRev.testsReady` and `OpenRev.onTestsChange`. See the
  [guide](https://github.com/CrowdLinker/OpenRev/blob/main/docs/tracking/tests-in-apps.md). An app that uses none of them sends
  and stores the same as before.

When you update, no new build of the app is needed: the native part is the same.

## 0.3.2

- Google Play's install referrer, which can have a click's ids in it, is deleted from the phone once OpenRev has the
  install. Where an older version left it, it's deleted at the next start.

## 0.3.1

- A link with `oppref`, from an ad in ChatGPT, starts a new visit, as one with `gclid` does. OpenRev 0.4.0 and later
  count it as paid.

## 0.3.0

Everything since 0.1.0. Version 0.2.0 wasn't published.

**When you update:** build the app again, because the package now has a small native part. The other packages and your
code stay as they are. The parts marked with a star need an OpenRev server newer than 0.2.3.

New:

- **App installs\***: the SDK reports each install once, with the ad or link that led to it as far as Google Play or Apple
  says. People who had the app before this update aren't counted. On iPhone, `appleAds` and `applePostbacks` in
  `OpenRev.init` turn on two more sources; both are off by default. See the
  [guide](https://github.com/CrowdLinker/OpenRev/blob/main/docs/tracking/app-installs.md). In Expo Go, everything except this works.
- **Google Play's install referrer** is read by the SDK. You can remove `react-native-play-install-referrer` and your call to
  `OpenRev.setInstallReferrer`; leaving them in does no harm. A new install's first events wait for it, up to 5 seconds.
- **The ids of ads** in links that open the app are passed on: `gad_campaignid`, and `campaign_id`, `ad_group_id`, `ad_id` and `utm_id`
  beside a source or a click id. Of the `utm_` parameters, only those OpenRev reads are passed on.
- **Events survive a closed app.** Up to 50 that couldn't be sent are kept on the device and sent later. The server counts
  one once, also when it's sent twice\*.

Changed:

- A link's campaign goes with the first event after it, not only with the first screen.
- `identify` without a `user_id` or an `email` is ignored.
- Opting out also deletes what wasn't sent yet, and links are ignored while opted out.
- Events left on the device for another `websiteId` are dropped.

Fixed:

- Links with campaign parameters work with React Native before 0.80.
- One event the server refuses, or a request without an answer, no longer holds up the others.
- Several events right after a start without a network no longer postpone the next try to 40 seconds.
- A Wi-Fi sign-in page isn't taken for OpenRev's answer.
- Time in the app: a look at Control Center no longer restarts it, and a start in the background isn't counted.
- With React Navigation, a screen isn't recorded again when the app renders again.
- A screen named "What's new?" keeps its name.
- Install referrers with a `%` or an `&` in a value are read right.

## 0.1.0

The first version: screens, goals, users, payments and web-to-app links.
