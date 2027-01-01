# The player for phone apps

OpenRev's phone apps play [recordings](../features/session-replay.md) and show [heatmaps](../features/heatmaps.md) with one HTML
file that each app brings along. It's the same player as the dashboard's, with big buttons and zoom with two fingers.

```
npm ci
node scripts/build-player.mjs   # writes dist/player/openrev-player.html
```

No server gives this file out. A new version of it comes with a new version of the app.

## Why it's safe

A recording is made in a visitor's browser, and anyone can send a made-up one. So:

- **The page never gets the app's key**, and it asks no server for anything. The app fetches the data
  ([recordings and pictures on a phone](README.md#recordings-and-pictures-on-a-phone)) and hands it over.
- **Nothing in a recording runs.** Only known elements and attributes are drawn, in a frame without scripts. The file's own
  policy allows one script, its own, and no connections.
- **One thing does leave the phone:** recorded pages take pictures, styles and fonts from your website and from others that it
  uses, such as a font service. Those servers see the phone's IP address and what kind of device it is, as when somebody opens the
  website. The page sends them no referrer and no cookies. Only `https` addresses are loaded, and none of your own OpenRev or of a private network. Say this
  in the app's privacy policy.

## What the app's web view has to do

- Load the file without a base address, so that the page has nothing in common with any website.
- Take messages only from the main frame.
- Refuse every navigation and every new window after the first load.
- Give the web view a height of its own. On Android, one that wraps its content is 0 high, and everything stays white.
- On Android, the web view can tell every server the app's name, in the `X-Requested-With` header, and no setting turns that off. So load
  the pictures, styles and fonts in the app (`WebViewClient.shouldInterceptRequest`): only `https` and `GET`, without that header,
  cookies or a referrer, and without storing them. There you can also refuse a public name that leads to a private network, which the
  page can't tell.
- Allow no cookies, no storage and no access to files, and store nothing of a recording on the phone.

It needs Chrome 90 (Android System WebView) or Safari 16.4 (iOS 16.4). An older one never gets to `ready`: when that doesn't come
within a few seconds, say that the phone needs an update.

## What they say to each other

The page sends JSON as text, to `webkit.messageHandlers.openrev.postMessage(text)` on iOS and `openrevApp.postMessage(text)` on
Android. Have that there before the page loads. The app calls functions of `openrevPlayer`.

1. The page says `{"type":"ready","version":1}`.
2. The app calls `openrevPlayer.open({ kind, data, currency, theme, address })`, once. To show something else, load the page again.

   | | |
   |---|---|
   | `kind` | `"recording"` or `"heatmap"` |
   | `data` | `data` from `GET /recordings/{id}` or `GET /heatmaps/page`, as it is |
   | `currency` | `currency` from the same answer, such as `"USD"` |
   | `theme` | `"light"` or `"dark"` |
   | `address` | The address of the person's OpenRev. Nothing in a recording may ask it |

3. The page says `{"type":"file","name":"1"}` for each part of a recording, up to four at a time, or `{"type":"file","name":"picture"}`
   for a heatmap.
4. The app calls `openrevPlayer.file("1", base64)` with the bytes as they came, or with `null` when they couldn't be loaded.

`openrevPlayer.pause()` stops a recording, for when the app goes into the background. `openrevPlayer.theme("dark")` changes the look.

## The apps' demo

`dist/player/demo/` has made-up recordings and heatmaps, for a demo that works without a connection. Everything they show is in the
files. For each website there:

| File | Stands for |
|---|---|
| `recordings.json` | `GET /recordings` |
| `recordings/<id>.json`, `recordings/<id>-<part>.gz` | `GET /recordings/{id}` and its parts |
| `heatmaps.json` | `GET /heatmaps`, without an `id` for the pages |
| `heatmaps/<page>-<device>.json`, `pictures/<id>.gz` | `GET /heatmaps/page` and its picture. `/` is called `home` |

`started_at`, `ended_at`, `ts` and `taken_at` are milliseconds from now, such as `-7200000` for two hours ago: add the current time to
them. The parts keep the times they were made at, which the player copes with. `range` isn't in them.

## Later versions

New messages and fields can come later. Ignore those you don't know.
