# TestFlight without a Mac

The workflow `.github/workflows/testflight.yml` builds the app on GitHub's Mac, signs it and uploads it. It starts in two ways only: by hand from `main`, or with a push to the branch `ios-app` that changes the file [`upload`](#upload) next to this guide. It works in a fork with your own Apple account.

CI rehearses signing with a made-up certificate and made-up profiles (`apps/ios/scripts/signing.sh rehearse`). Xcode takes only profiles from Apple, so its own signing and the upload run only for real.

It uses a distribution certificate and two profiles that you make once, and a key that only uploads. Apple can also sign in the cloud, but [only the Admin role can by default](https://developer.apple.com/videos/play/wwdc2021/10204/), and an Admin key can do nearly everything in the account.

**About the key.** A [team key works for all apps of the account](https://developer.apple.com/help/app-store-connect/get-started/app-store-connect-api/), whatever its role, so give it the smallest one: Developer. That role [can upload builds](https://developer.apple.com/help/app-store-connect/manage-builds/upload-builds/), but can't submit an app for review, change its price or manage people. An individual key [follows its user's apps](https://developer.apple.com/documentation/appstoreconnectapi/creating-api-keys-for-app-store-connect-api), but by Apple's [table of roles](https://developer.apple.com/help/account/access/roles/) that user needs access to Certificates, Identifiers & Profiles to upload, and [that access can't be limited to some apps](https://developer.apple.com/help/app-store-connect/manage-your-team/edit-access-to-apps/).

## Before you start

- The app's id can never change after the first upload. This guide uses `com.crowdlinker.openrev`. In a fork, use your own everywhere.
- You need the Account Holder or Admin role, and any computer with a terminal that has `openssl` (macOS and Linux do, on Windows use Git Bash).
- Work in an empty folder that isn't inside the repository.

## 1. Ids

At [Certificates, Identifiers & Profiles](https://developer.apple.com/account/resources/identifiers/list), under Identifiers:

1. **+**, App Groups, Continue. Description `OpenRev`, identifier `group.com.crowdlinker.openrev`. Continue, Register.
2. **+**, App IDs, Continue, App, Continue. Description `OpenRev`, Explicit, `com.crowdlinker.openrev`. Tick **App Groups**. Continue, Register.
3. The same again with description `OpenRev Widgets` and `com.crowdlinker.openrev.widgets`, also with **App Groups**.
4. Open each of the two app ids. Next to App Groups choose Configure, tick the group from step 1, Continue, Save.

## 2. Certificate

1. In the terminal:
   ```bash
   openssl req -new -newkey rsa:2048 -nodes -keyout distribution.key -out distribution.csr -subj "/CN=OpenRev distribution"
   ```
2. Under Certificates: **+**, **Apple Distribution**, Continue. Choose `distribution.csr`, Continue, Download. Save it as `distribution.cer` in the same folder.

The certificate is valid for a year. An account can have only a few, so don't revoke one that another app needs.

## 3. Profiles

Under Profiles: **+**, **App Store Connect** (under Distribution), Continue. Choose `com.crowdlinker.openrev`, then the certificate from step 2, name it `OpenRev App Store`, Generate, Download. Save it as `app.mobileprovision`.

The same again for `com.crowdlinker.openrev.widgets`, named `OpenRev Widgets App Store`, saved as `widgets.mobileprovision`.

## 4. The app in App Store Connect

In [Apps](https://appstoreconnect.apple.com/apps): **+**, New App. iOS, the name from [submit.md](submit.md), English (U.S.), bundle id `com.crowdlinker.openrev`, SKU `openrev-ios`. No key can do this step for you.

## 5. The key

In App Store Connect: [Users and Access, Integrations](https://appstoreconnect.apple.com/access/integrations/api), Team Keys, **+**. Name `OpenRev TestFlight`, access **Developer**, Generate. Download the file; Apple offers it only once. Note the Key ID next to it and the Issuer ID above the list.

## 6. GitHub

In the repository: Settings, Environments, New environment, `app-store`.

1. **Deployment branches and tags**: Selected branches and tags, add the branch you upload from: `ios-app` or `main`.
2. **Required reviewers**: tick it and add yourself, so every upload waits for your OK. GitHub offers this in every public repository, but in a private one only [on some plans](https://docs.github.com/en/actions/reference/workflows-and-actions/deployments-and-environments). Without it, whoever can push to that branch can upload, so check this before you move the app to a private repository.
3. Under **Environment secrets**, add these. Paste them only here, never in an issue, a chat or a commit.

| Secret | What to paste |
|---|---|
| `DISTRIBUTION_KEY` | everything in `distribution.key`, opened with a text editor |
| `DISTRIBUTION_CERTIFICATE` | what `openssl base64 -A -in distribution.cer` prints |
| `APP_PROFILE` | what `openssl base64 -A -in app.mobileprovision` prints |
| `WIDGETS_PROFILE` | what `openssl base64 -A -in widgets.mobileprovision` prints |
| `APP_STORE_CONNECT_KEY` | everything in the `.p8` file, opened with a text editor |
| `APP_STORE_CONNECT_KEY_ID` | the Key ID |
| `APP_STORE_CONNECT_ISSUER_ID` | the Issuer ID |

Set all of this up before the first upload. If the environment doesn't exist yet, GitHub makes one without any protection; the run then stops because the secrets are missing.

Then put `distribution.key` and the `.p8` file into a password manager, and delete the folder.

## Upload

1. Start it in one of two ways:
   - From `main`: Actions, TestFlight, Run workflow. Leave the commit empty for the newest one of `main`. GitHub shows this button only when the workflow is in `main`.
   - From `ios-app`: change the file `apps/ios/AppStore/upload` and push it. It has one line, a number and what's new, for example `1 First build for TestFlight`. Exactly the pushed commit is built.
2. Open the run under Actions and approve it under Review deployments.
3. The run ends when Apple has processed the build, usually after some minutes. It is then in App Store Connect under TestFlight. Add yourself under Internal Testing; that needs no review by Apple.

If the upload says that the key isn't allowed to, make a new one with **App Manager**, change the two secrets and revoke the old one. An App Manager key can also change and submit apps.

If a key may have leaked, revoke it at once: the API key in App Store Connect, the certificate under Certificates. Apps that are already in the App Store keep working.

## Try on a real iPhone

Simulators can't show these. Each takes about a minute:

1. Connect with the code under Account in your OpenRev, with the camera.
2. More, Heatmaps: zoom in and out with two fingers, and move around. The dots stay on what was clicked.
3. More, Recordings: zoom with two fingers, then play a long one to its end, also at a higher speed.
4. While a recording plays, and again while one still loads, go to the home screen and come back after a minute. It's paused where it was. In the app switcher, nothing of it can be seen.
5. Put the widget on the home screen, lock the phone, and look at it the next day.
6. Ask Siri for your visitors.
