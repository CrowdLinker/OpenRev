# Privacy

## Answers in App Store Connect

**Do you or your third-party partners collect data from this app?** "Yes".

The app has no analytics, ads, crash reporting or other third-party code, and sends requests only to the OpenRev that a person connects. But by [Apple's definition](https://developer.apple.com/app-store/app-privacy-details/), "collect" is about what a server keeps of a request. An OpenRev keeps whose key it is and when it was last used. So declare:

| Data type | Used for | Linked to the person | Tracking |
|---|---|---|---|
| Identifiers: User ID | App Functionality | yes | no |
| Usage Data: Other Usage Data | App Functionality | yes | no |

`PrivacyInfo.xcprivacy` says the same.

Check this again if the app ever gets push notifications, crash reports, or any address built into it.

| What the app does | Where |
|---|---|
| keeps the key | the device's Keychain, not in backups or iCloud |
| keeps the OpenRev's address and its websites' names | a folder the app shares with its widgets, which can be in backups; deleted when the OpenRev is removed |
| keeps the last answers, for offline use | the app's caches, not in backups; deleted when the OpenRev is removed |
| uses the camera | only to scan the code that signs in; nothing is recorded |
| uses the local network | only when the OpenRev's address is on it |
| loads icons of websites | through that OpenRev, never from the websites |
| plays recordings, shows heatmaps | from that OpenRev, and kept in memory only, lists included. A recorded page's pictures, styles and fonts load from that website and the services it uses, so those see the device's internet address. The web view has no cookies or storage, and never gets the key |
| shows sections that a server brings along | from that OpenRev, and kept in memory only |

`PrivacyInfo.xcprivacy` also declares the two system interfaces the app uses that need a reason: its own settings (CA92.1) and the dates of its own files (C617.1).

## The policy

https://openrev.si/privacy/app. Change it before the app does anything it doesn't say. The app links to it in its settings.
