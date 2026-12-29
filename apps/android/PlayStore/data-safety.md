# Data safety

Answers for the Play Console, under Policy and programs, App content, Data safety. They say what the code does. [Google's definitions](https://support.google.com/googleplay/android-developer/answer/10787469).

The app has no analytics, ads, crash reporting or other code that reports to anyone, and sends requests only to the OpenRev that a person connects. But Google calls it "collecting" whenever data leaves the device, also to a server of the person's own. So:

| Question | Answer |
|---|---|
| Does your app collect or share any of the required user data types? | Yes |
| Is all of the user data collected by your app encrypted in transit? | **No**, see below |
| Which ways to create an account does your app support? | My app does not allow users to create an account |
| Can people sign in with accounts made outside the app? | Yes: with a key from their OpenRev |
| Do you provide a way for users to request that their data is deleted? | Yes: removing the OpenRev in Settings deletes what's on the device. The rest is in the person's own OpenRev |

| Data type | Collected | Shared | Kept only for the moment | Required | Why |
|---|---|---|---|---|---|
| Personal info: User IDs | yes | no | no | yes | App functionality, Account management |
| App activity: In-app search history | yes | no | yes | optional | App functionality |
| App activity: Other actions | yes | no | no | yes | App functionality |

- **User IDs**: the key that signs in goes with every request. The OpenRev keeps whose it is and when it was last used.
- **In-app search history**: what someone types into "Name, email or user id" goes to their OpenRev as a question, which answers it.
- **Other actions**: the requests say which report is open, and signing in by code says "Android phone" or "Android tablet".

## Encrypted in transit

Requests to the internet always use HTTPS; the app refuses anything else. Plain http is possible for addresses on the person's own network only, for an OpenRev at home without a certificate. That's rare, but Google asks about all data, so the exact answer is "No", and the listing then says that data isn't encrypted.

If you'd rather answer "Yes", the app has to give up plain http at home: let `ServerAddress.isLocal` in the kit say no to everything, and adapt the texts that offer it. That's a decision for the owner of the product.

## What the code does, and where

| What the app does | Where |
|---|---|
| keeps the key | encrypted with a key in the Android Keystore, in the app's no-backup folder (`KeystoreSecrets`) |
| keeps the OpenRev's address, its websites' names and the last answers | the app's own storage, in no backup (`allowBackup="false"`); deleted when the OpenRev is removed |
| uses the camera | only to scan the code that signs in; nothing is recorded |
| loads icons of websites | through that OpenRev, never from the websites |
| permissions | internet, network state, camera; WorkManager adds those for running the widget's refresh (wake lock, start after a restart, foreground service) |

Check this again if the app ever gets notifications, crash reports, or any address built into it.

## The policy

https://openrev.si/privacy/app is written for the iPhone and iPad. Before the app goes to Google Play it has to say the same for Android:

- It's also the policy of the Android app.
- The key is encrypted with the Android Keystore and never in a backup; nor is anything else the app keeps.
- Signing in by code tells the OpenRev "Android phone" or "Android tablet".
- Google: if someone shares usage and diagnostics with Google, the Play Console shows us crash reports and statistics without names. Testers' feedback in Google Play reaches us too.
