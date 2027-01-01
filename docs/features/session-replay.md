# Session replay

Session replay records what a visitor sees and does on your website, so you can watch what a buyer did before they paid,
or where someone left the checkout.

Replay is off until you turn it on, for each website on its own, under **Settings → Session replay**. The tracking code
stays as it is.

## Watching

The **Recordings** tab lists the visits you can watch, with the same filters and dates as the dashboard. Show all of
them, or those that paid, left the checkout, reached a goal, or had errors or rage clicks. Where there's something to
watch, a **Watch** link takes you there: from a sale, a customer, a goal, a step of a funnel and the people it lost, and
from the dashboard when it's filtered, for example to a page.

In the player, pages, goals, sales, errors, rage clicks and dead clicks are marked on the time line. Click one to go
there. You can play up to 8 times as fast, and quiet moments are skipped unless you turn that off.

- **Owners and admins can watch.** Viewers can if you allow it in the settings. Sales are shown only to those who may see
  revenue. API keys never give access to recordings, and neither do share links (except on a [demo instance](team-and-sharing.md#demo-instances), which has made-up data only).
- **On your phone** you can watch in the OpenRev app if you tick **May watch recordings and see heatmaps** when you connect it under
  **Account → Phone app**. A recording or a heatmap's picture shows the page as it was, so a name in
  its text can be seen there too, unless you [hide it](#what-is-hidden). Email addresses in the addresses of
  your pages read `[email]`. The app keeps nothing of a recording. While one plays, the phone loads pictures, styles and fonts from your website and from others it uses, as your browser does. If you lose the phone, delete its token there.
- A recorded page is drawn in a closed frame: nothing in it runs, its links and forms do nothing, and scripts, frames
  and unknown parts are taken out before.
- **Pictures, styles and fonts come from the recorded website**, as it is now. If it changed since, the recording can look
  different. Your browser asks for them without saying which page you're on. A server with fonts does see the
  address of your OpenRev, like `https://stats.example.com`: browsers always send that for fonts.
- Those servers needn't be your website's own. Anyone can send a made-up recording for a visit that OpenRev picked, and
  it can name any server. That server then sees that somebody watched it, and from which IP address. It can't get at your
  OpenRev.

## What is hidden

Everything here happens in the visitor's browser. What's hidden never reaches your server.

| | |
|---|---|
| What people type | Always hidden. You only see that there is something, not even how long it is. |
| Passwords, cards, one-time codes | Not even that something was typed. |
| What people choose | In a list to choose from (`select`): hidden. Ticked checkboxes, radio buttons and switches: shown, unless they're under "Also hide". |
| Frames: payment forms, chats, videos | Left out, also those from your own website. |
| The same words elsewhere on the page | Hidden too: "No results for …", a preview, a copy in an attribute. Words of three letters or more, until the next page loads. In Chinese, Japanese, Korean, Thai and others written without spaces, two characters or more. Part of a longer word isn't found: after typing "jane", "janedoe" is shown. |
| Emails, digits and long keys in the page's text | Shown as `***`: "Order 4815" becomes "Order ****". That includes descriptions of pictures, error messages, goals and text in styles. |
| Attributes OpenRev doesn't know | Only their name, unless the value is one plain word: `data-user="Jane Doe"` becomes `data-user=""`. |
| Addresses of links | Left out. Pictures and styles keep theirs, without what follows the `?`. |
| Other text | Shown, unless you hide all text. |

**Names and postal addresses in the page's text are visible**, because OpenRev can't tell them from other words. If your
pages show them ("Hello Jane"), choose **Hide all text**, or hide those places. With all text hidden, error
messages and paths aren't in the recording either.

| To | In the settings | In your HTML |
|---|---|---|
| Hide more text | Also hide: `.customer-name` | `data-openrev-mask` |
| Leave something out | Leave out: `#chat` | `data-openrev-block` |
| Show text as it is, such as prices | Show: `.price` | `data-openrev-unmask` |

The closest rule counts, and hiding wins over showing on the same element. What people type stays hidden either way. If a
selector under "Also hide" or "Leave out" is wrong, nothing is recorded, and the browser's console says which one it is.

What OpenRev can't know, hide yourself with `data-openrev-block`:

- **A question whose answer is private**, about health, religion or income for example. "Also hide" hides which box is
  ticked, but clicks show where somebody clicked, and some pages mark the choice with a class name.
- **A keypad on the screen** for a PIN or code. Clicks are recorded, and where they were tells which key it was.
- **An editor that draws its own text.** Monaco, CodeMirror, Ace and xterm are known, and so is everything the browser
  sees as editable or that has the role of a text box. Others show what's in them, except for words typed in this page.
- **A field in a closed shadow root**, as some payment and chat widgets use. OpenRev can't look into it, so nothing in it is
  recorded, but it can't recognise the typed words elsewhere on the page either. So once somebody types in one, all text
  is hidden until the next page loads. Text that was in it from the start isn't noticed.
- **An email or a typed word split over several elements**, such as `<b>jane</b>@<i>example.com</i>`, or letters that
  appear one by one.
- **Typed words that the page changes** before it shows them: "Janes order", a translation, a postcode's town.
- **What was typed somewhere else**: on the page before ("No results for …" after a form was sent), in the first moments
  of a page before the recorder is there, in a frame, or in a box the browser itself opens.
- **A picture whose address has the typed text in it**, such as a preview of an engraving.

Two more things to know:

- Pictures aren't in a recording, except for small icons that are part of the page itself. The player loads them from your website again, but
  never from an address on a private network, such as `localhost`, `192.168.1.5` or `intranet.local`: a made-up recording could reach
  your own devices that way. So while you try replay on such a website, its pictures are missing. A picture that shows something private at
  a public address needs `data-openrev-block`.
- Class names and ids of elements are kept, because styles need them. Don't put personal data in them.
- The recorder remembers what's typed to hide it where the page repeats it. When that's too much to remember (a very long
  text, or thousands of different words), it hides all text on the page from then on.
- The recorder gets your rules and the paths you excluded, so visitors can read those lists in their browser.

## Consent

- With the [consent mode](../tracking/privacy-and-cookies.md) nothing is recorded before `openrev("consent", true)`, unless you
  also record visitors tracked without cookies. After
  `openrev("consent", false)` recording stops at once, and what wasn't sent yet is dropped. That goes
  for visitors tracked without cookies too. After a withdrawal it begins again with the next page once consent is given.
  The answer isn't stored: if you also record visitors tracked without cookies, call `openrev("consent", false)` on every
  page for those who refused. Most consent tools do that.
- A recording shows much more than a visit in the statistics. In many countries you need consent for it, also if you don't
  for counting. Say so in your privacy policy: that you record how pages are used, what's hidden, and for how long you
  keep it.

## What visitors notice

The recorder is a file of its own, `script.replay.js`, 34 KB compressed. It loads after the page is done, and only for visits that are
recorded. Without it, nothing changes: the tracking code stays small.

- On a page of 3,000 elements, a slow phone needs about 0.4 seconds once, to copy the page. The recorder waits for a
  moment when the browser is idle. After that it takes about 3% of the time. On a fast computer it's a sixth of that.
- It sends a part every 25 seconds. A page that changes all the time stops being recorded after 20 MB of changes
  (before compression).
- Pages under "Pages never to record" stay out. In a single-page app the old page can still be on the screen when the
  address is already the next one, so after such a page nothing more is recorded until a page loads anew. If your app
  shows such a page more than a second before the address changes, add `data-openrev-block` to it.
- If your app's addresses look like `/#/account`, use [`script.hash.js`](../tracking/spa-and-hash-routing.md) before you
  exclude one of them. With the ordinary script, the recorder can't know about such a page if the visitor left it before
  the recorder loaded, and what it showed can get into the recording.
- It works in single-page apps, and under a strict Content Security Policy that allows the tracking script. With Trusted
  Types, allow a policy named `openrev-replay` if you list the names.
- If you [proxy](../tracking/proxy.md) the script, forward `script.replay.js` and `/api/replay` too.
- It needs a browser from 2023 or later (`CompressionStream`). Visits in older ones are counted, not recorded.

## Storage

Recordings are too big for the database. They go in object storage or a folder, and the database only keeps one row per
recording (when, how long, how many pages and clicks).

| OpenRev runs on | Where recordings go |
|---|---|
| Docker or Node.js with SQLite | The `recordings` folder in `DATA_DIR`. Nothing to set up. |
| Docker Compose with PostgreSQL | `/data/recordings`, in the `openrev-data` volume. Nothing to set up. |
| Node.js with PostgreSQL | Set `REPLAY_DIR` to a folder that survives a restart, or use an S3-compatible bucket. |
| Several Node.js servers | An S3-compatible bucket. A folder on one server isn't seen by the others. |
| Cloudflare | An [R2 bucket](#cloudflare). |
| Vercel | An S3-compatible bucket. Functions have no lasting disk. |

Without storage, replay can't be turned on. Everything else works as before.

### Cloudflare

R2 has to be turned on once for your account, in the Cloudflare dashboard under **R2**. Then:

```bash
npx wrangler r2 bucket create openrev-recordings
```

and in `wrangler.jsonc`, next to `d1_databases`:

```jsonc
"r2_buckets": [{ "binding": "REPLAY", "bucket_name": "openrev-recordings" }],
```

Deploy again with `npm run deploy`. The binding must be named `REPLAY`. Leave the bucket private: OpenRev reads it
through the binding, and it needs no public address.

### S3-compatible services

This works with Amazon S3, Cloudflare R2, Backblaze B2, MinIO, Hetzner and others. Set:

```bash
REPLAY_S3_ENDPOINT=https://s3.eu-central-1.amazonaws.com
REPLAY_S3_REGION=eu-central-1
REPLAY_S3_BUCKET=example-recordings
REPLAY_S3_ACCESS_KEY_ID=…
REPLAY_S3_SECRET_ACCESS_KEY=…
```

- The bucket must be private. Browsers never talk to it: OpenRev passes recordings on, so it needs no CORS rules.
- Give the key the right to read, write and delete objects in this bucket only.
- `REPLAY_S3_REGION` can be left out for services without regions, such as R2 (`auto`).
- `REPLAY_PREFIX` puts recordings under a name of their own in a bucket that also holds other files.
- These settings are used instead of a folder when both are set. An R2 binding comes before both.
- Use `https`, unless the service runs on the same machine or a private network.

If you change where recordings are kept, move the files yourself, with the same names. OpenRev looks for them in the new
place only.

## Size and cost

A recording is a compressed copy of the page's HTML and styles, then the changes, moves and scrolls. Images aren't in it.
Measured on six public websites:

| | Compressed |
|---|---|
| One page | 12–120 KB for most, 450 KB for the heaviest |
| One minute of use | 1–4 KB |
| A visit of 3 pages and 3 minutes | about 160 KB |

So 1,000 recordings a month are about 160 MB, sent in about 8,000 parts. On R2 (prices of December 2026) that costs less
than one cent to store and four cents to write, and is inside the free allowance of 10 GB and 1 million writes. Pages
with a lot of HTML cost more.

## Limits

| Limit | Default |
|---|---|
| Share of visits recorded | 100% |
| Recordings per website and month (UTC) | 1,000 |
| Recordings of all websites together and month | none. `REPLAY_MONTHLY_MAX` sets one, for an OpenRev for several people or teams. `0` records nothing. |
| Kept for | 30 days, 365 at most. `RETENTION_DAYS` applies too when it's shorter. |
| Recordings per website and day | a tenth of the monthly limit for ordinary visits, a quarter for visits with a goal or a checkout |
| Uploads per website and day | 0.5 MB for each recording in the monthly limit, at least 50 MB |
| One recording | 60 minutes, 15 MB or 400 parts |

- **Visits that matter come first.** A visit that reaches a goal or a checkout is recorded from then on, also when it
  wasn't in the share. When the month is full, only these visits are still recorded. They take the place of the oldest
  ordinary recordings: those without a payment, a checkout, a goal, an error or repeated angry clicks. When none are
  left, nothing more is recorded that month. Deleting recordings yourself makes room again.
- **A limit for all websites** is set on the server with `REPLAY_MONTHLY_MAX` ([configuration](../self-hosting/configuration.md)).
  On Cloudflare, that's a plain variable of the Worker. It works like a website's own limit: once it's reached, a visit
  that matters takes the place of an ordinary recording of its own website. Raising a website's limit doesn't help then,
  and its settings page says that the limit of all websites is the one that was reached. Together they can upload 0.5 MB
  a day for each recording in it, at least 50 MB. Everyone who can change a website's replay settings sees how many of
  the shared recordings are used, but not by which website.
- **A limit only stops recording.** Visits are still counted.
- **With [`RAW_MAX_GB`](../self-hosting/configuration.md), old visits can be deleted before their recordings.** A recording
  older than 35 days still plays then, but it can be without its pages, goals and source, and filters don't find it by
  them. Recordings of people who paid keep everything.
- **Uploads come from browsers, so anyone can send some.** OpenRev only takes them for visits it counted and picked, and
  only up to the limits above. Those are also the most someone could use up on purpose: 500 MB a day per website with
  the default limit, kept for as long as you keep recordings. Lower the monthly limit if that's too much for your disk.
- In a folder, recordings stop when less than 1 GB is free (10% on disks under 10 GB), so the database next to them can
  go on.
- Bots, and the addresses, countries and pages you [exclude](../tracking/exclusions.md), are never recorded. Neither are
  visitors whose browser sends Do Not Track or Global Privacy Control.
- In the lists of pages, `*` stands for anything: `/account*` leaves out `/account/me` too.
- Visitors tracked without cookies aren't recorded, unless you turn that on. That includes those who haven't consented yet.

## Deleting

Recordings are deleted when they're older than the days you keep them, when you delete one or all of them, and when you
reset or delete the website. A deleted recording disappears from OpenRev at once. Its files go in the background,
usually within minutes. Thousands of recordings can take hours, and if the storage can't be reached, OpenRev tries again
until it can.

Keep the storage set up until the files are gone: without it, OpenRev can't delete them.

[Database backups](../self-hosting/upgrading.md#backups) don't contain recordings. Back up the folder or bucket
separately if you want to keep them, and remember that a backup also keeps what you deleted.
