# The signed bundle

Google Play takes a file `OpenRev.aab` that is signed with an **upload key**. You make that key once, on your own computer. GitHub then builds and signs each bundle, and you download it. Nothing is uploaded to Google by itself. What to do with the file is in [submit.md](submit.md).

The upload key only proves that a bundle comes from you. The key that signs what people install is made and kept by Google (Play App Signing). If you ever lose the upload key, or somebody else gets it, [Google can replace it](https://support.google.com/googleplay/android-developer/answer/9842756).

Never put the key or its password into the repository, an issue, a chat or an email.

## 1. Make the key, once

You need a computer with a terminal and Java. `keytool -help` tells whether it's there; if not, install [Temurin](https://adoptium.net). Work in an empty folder that isn't inside the repository.

1. In your password manager, make a long password and save it as `OpenRev upload key`.
2. In the terminal:
   ```bash
   keytool -genkeypair -keystore openrev-upload.jks -alias upload -keyalg RSA -keysize 4096 -validity 10000 -dname "CN=Crowdlinker Inc."
   ```
   It asks for a password, twice. Paste the one from step 1. Nothing shows while you paste. The name `upload` must stay as it is.
3. Turn the file into text, so that GitHub can keep it:
   ```bash
   openssl base64 -A -in openrev-upload.jks -out openrev-upload.txt
   ```
4. Put `openrev-upload.jks` into your password manager too, as an attachment. That's your copy.

## 2. Give it to GitHub, once

Do this in the repository that the app is released from.

There: **Settings**, **Environments**, **New environment**, `google-play`.

1. **Required reviewers**: tick it and add yourself, so each signing waits for your OK.
2. **Deployment branches and tags**: Selected branches and tags, add `android-app` and `main`.
3. Under **Environment secrets**, add these two:

| Secret | What to paste |
|---|---|
| `UPLOAD_KEY` | everything in `openrev-upload.txt`, opened with a text editor |
| `UPLOAD_KEY_PASSWORD` | the password |

Then delete the folder from step 1. If the environment doesn't exist yet when a run starts, GitHub makes one without any protection; the run then stops, because the secrets are missing.

## 3. Get a bundle

1. Start it in one of two ways:
   - From `main`: Actions, Google Play bundle, Run workflow. GitHub shows this button only when the workflow is in `main`.
   - From `android-app`: change the file `apps/android/PlayStore/upload` and push it. It has one line, a number and what's new, for example `1 First bundle for Google Play`. Exactly the pushed commit is built.
2. Open the run under Actions, **Review deployments**, tick `google-play`, **Approve and deploy**.
3. When it's green, download **OpenRev-for-Google-Play** at the bottom of the run's page, and unzip it. Inside is `OpenRev.aab`.

Each run has a higher version code than the one before, as Google asks. CI rehearses the signing with a made-up key at every push to `android-app`.

The APK from the workflow "Android app" isn't for Google Play: its key is thrown away after each run. A phone that has it must remove it before it can install the app from Google Play.

## Known limit: some heatmaps are silent for TalkBack

Now and then a heatmap is on the screen and works, but Android System WebView tells Android that its page is empty. Somebody who uses TalkBack then hears nothing of it. Nobody else notices. With an up-to-date web view it's about 1 heatmap in 300, with older ones more. What a person can do: go back and open the heatmap again. Measured on emulators on January 1, 2027:

| Android System WebView | Silent heatmaps | Silent recordings |
|---|---|---|
| 124 (2024) | 27 of 865 | 0 of 200 |
| 133 (2025) | 9 of 1,050 | 0 of 200 |
| 149 (the newest) | 2 of 600 | 0 of 150 |

- **Opening the heatmap again** often helps, but not always.
- **Updating Android System WebView** in Google Play probably helps more. We haven't proved that.
- We don't know the cause. Asking for the page's text later didn't help.

The test `readsEveryHeatmap` opens 200 heatmaps at every push and fails when more than 14 are silent with web views before 133, more than 5 before 149, and more than 3 from 149 on. With the numbers above, luck alone makes fewer than one run in 100 red. A rate twice as high isn't always found at once: on average it takes about four pushes with 124, eight with 133 and 22 with 149. For 149 the rate itself is uncertain, because 600 openings are few. Number 8 of the checks in [submit.md](submit.md#7-the-bundle-for-testers-first) is the same on a real phone. One silent heatmap there is this limit, and nothing new.
