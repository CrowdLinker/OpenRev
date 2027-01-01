# Data safety

Answers for the Play Console: Monitor and improve, Policy and programs, App content, Data safety. In [Google's words](https://support.google.com/googleplay/android-developer/answer/10787469), data is "collected" when the app sends it off the device, also to a server of the person's own. So the app collects, although Crowdlinker never sees any of it. Where Google leaves room, the answer is the one that says more.

## Data collection and security

| Question | Answer | Why |
|---|---|---|
| Does your app collect or share any of the required user data types? | **Yes** | it sends the kinds below to the person's own OpenRev |
| Is all of the user data collected by your app encrypted in transit? | **Yes** | the app sends requests with HTTPS only (`NetworkTransport`), and takes files of recorded pages with HTTPS only (`PageFiles`) |
| Which methods of account creation does your app support? | **My app does not allow users to create an account** | people connect an OpenRev they already have |
| Can users log in with accounts that were created outside of the app? | **Yes**, other | with a code or a token from their OpenRev |
| Do you provide a way for users to request that their data is deleted? | **Yes** | disconnecting in Settings deletes everything on the device, and the key on the server if it came from a code. The rest is in the person's own OpenRev, where they delete it. If Google asks for a link: https://openrev.si/privacy/app#delete |

Leave independent security review and UPI unticked.

## Data types

Tick these five, nothing else. For each: **Collected**, not Shared.

| Data type | Processed ephemerally | Required or optional | Purposes | Why |
|---|---|---|---|---|
| Personal info: **User IDs** | No | Required | App functionality, Account management | every request has the key that signs in, and the OpenRev keeps whose it is and when it was last used |
| App activity: **App interactions** | No | Required | App functionality | a request says which report somebody opens, and the server may log it |
| App activity: **In-app search history** | No | Optional | App functionality | what's typed into "Name, email or user id" goes to the OpenRev as a question |
| App activity: **Other user-generated content** | No | Optional | App functionality | sections that a server brings along can have a form, and its answers go to that server |
| App activity: **Other actions** | No | Optional | App functionality | stopping a test or changing a flag is sent, and the OpenRev keeps who did it |

## What to leave out, and why

- **Shared:** nothing. The app gives no data to another company. To show a recorded page, it asks that website and the services it uses for pictures, styles and fonts. These see the device's internet address and the kind of browser, as when somebody opens the website, and nothing about the person, the app or their OpenRev.
- **Location:** the app doesn't ask for it, and nobody works it out from the internet address.
- **Name, email, purchase history and other details of visitors:** the app receives and shows them, and doesn't send them. They're about the website's visitors, not about the person who uses the app.
- **Photos and videos:** the camera only reads the code that connects. No picture is kept or sent.
- **Crash logs, diagnostics, device IDs, advertising ID:** the app has no code that reads or sends them. When connecting with a code, it says "Android phone" or "Android tablet", so that the person knows the key in their list again. That's no ID.

## What the code does, and where

| What the app does | Where |
|---|---|
| keeps the key | encrypted with a key in the Android Keystore, in the app's no-backup folder (`KeystoreSecrets`) |
| keeps the OpenRev's address, its websites' names and the last answers for offline reading | the app's own storage, in no backup (`allowBackup="false"`); deleted when the OpenRev is disconnected |
| keeps which decided A/B tests somebody has opened | the same |
| plays recordings, shows heatmaps | kept in memory only, lists included. The web view has no cookies or storage, never gets the key, and its temporary files are deleted |
| loads files of recorded pages | itself (`PageFiles`), with HTTPS, without cookies, a referrer or the app's name, never from the OpenRev or the person's own network, and keeps none |
| shows sections that a server brings along | drawn by the app from text, numbers, pictures and buttons; kept in memory only |
| hides recordings, heatmaps and those sections in the list of recent apps | `HiddenInRecents`. Before Android 13 this also blocks screenshots there |
| loads icons of websites | through that OpenRev, never from the websites |
| permissions | internet, network state, camera; WorkManager adds those for the widget's refresh (wake lock, start after a restart, foreground service) |

Check this again if the app ever gets notifications, crash reports, or any address built into it.

## The policy

https://openrev.si/privacy/app. Change it before the app does anything it doesn't say. The app links to it in its settings.
