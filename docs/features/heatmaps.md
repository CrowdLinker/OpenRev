# Heatmaps

A heatmap shows where people click on a page and how far down they get. In OpenRev you can compare the visitors who
bought with those who didn't.

Heatmaps are off until you turn them on, for each website on its own, under **Settings → Session replay**. They work
with or without [session replay](session-replay.md), and the tracking code stays as it is. They need the same
[storage](session-replay.md#storage), because the picture of a page is kept there.

## Reading one

Open the **Heatmaps** tab, or filter the dashboard to a page and choose **Heatmap of this page**. Pick the page, the
time, and desktop, phone or tablet.

| | |
|---|---|
| Clicks | Every click and tap. |
| Scrolling | The share of page views that saw each tenth of the page. |
| Rage clicks | Three or more quick clicks in one place: something didn't work as people thought. |
| Dead clicks | Clicks on a button or link after which nothing happened. |

- The list beside the picture has the same numbers. Choose a row to see where it is.
- **Visitors who bought** are those with a payment up to 7 days after the page view, or before it. A refund alone isn't
  a purchase. With `RETENTION_DAYS` below 7, it's a payment within that many days. You need the right to see revenue for
  this.
- The page is shown as it was when the picture was made. A new picture is made after two weeks. Clicks on something that
  isn't on the picture, such as a closed menu, count as "elsewhere". An owner or admin can delete a picture; the next
  visitor who opens the page makes a new one.
- In a single-page app, a page is copied for its picture a second after it was opened. One that takes longer to
  load can be missing parts, or still show the page before it: delete the picture to get another.
- Pictures and styles come from your website, as in [recordings](session-replay.md#watching).

Owners and admins can see heatmaps. Viewers can if you allow it in the settings. Share links can't, except on a [demo instance](team-and-sharing.md#demo-instances), which has made-up data only.

## In the API and for assistants

The numbers behind a heatmap are also in the [API](../api/README.md#heatmaps), and [assistants](../guides/assistants.md)
such as ChatGPT and Claude can read them. You can ask "How far do people scroll on my pricing page?" or "Which
button do people click in vain?"

They get which pages are measured, and for a page and device the page views, how far people scrolled, and up to 20
places with the most clicks, rage clicks and dead clicks. A page with fewer than 50 page views is marked as `few`: don't
conclude much from it.

- The same people as above can read them: the key of a viewer only works if you let viewers see heatmaps. Numbers of
  visitors who bought need the right to see revenue.
- They never get a picture of a page, a recording or a single page view. Only [a phone that may](../api/README.md#recordings-and-pictures-on-a-phone) gets pictures and recordings.
- A place is named by where it is in the page, such as `#plans>div:nth-of-type(2)>a:nth-of-type(1)@1.0/4.2`: the first link in the
  second `div` in the element with the id `plans`. The part after `@` says where on it: column 1, row 0 of 4 columns and
  2 rows, counted from 0.

## What's measured

- **Up to 1,000 page views per website and day.** With more visitors, OpenRev measures a share of the visits, spread
  over the day. It finds the share from the day before, so the first busy day can be full early, and few are measured on
  the day after it. The numbers in a heatmap are therefore not all clicks. Compare places with each other.
- A place is an element of the page and which part of it was clicked. That's why heatmaps still fit when the
  window has another size.
- The first 5,000 different places per website and day are kept apart, later ones are added up as "elsewhere". A heatmap
  shows the 500 places with the most clicks of each kind.
- Measuring starts when the page is done loading. A click before that is missing.
- In a single-page app, each page counts on its own. Pages you exclude, and those under "Pages never to record", are
  left out.
- If your app's addresses look like `/#/account`, use [`script.hash.js`](../tracking/spa-and-hash-routing.md) before you
  exclude one of them. With the ordinary script, OpenRev can't know about such a page if the visitor left it before the
  recorder loaded, and what it showed can get into a picture.
- Visits are counted as always, also when nothing is measured.
- **On Cloudflare with 50 queries per run** (the Free plan), OpenRev adds up about 3,000 page views a day, for all your
  websites together. With three or more busy ones it falls behind, and page views that wait for 14 days are deleted
  without being added. On Workers Paid, set
  [`D1_QUERIES_PER_RUN`](../self-hosting/cloudflare.md#background-jobs) to `1000`: then each run
  goes on for up to 5 seconds.

## Privacy

- **No text and nothing typed is sent**, only places such as "the second button in `#plans`" and how often. An id with
  three or more digits in a row is left out, because it can belong to a customer.
- **Parts you hide or leave out** in recordings, in the settings or with `data-openrev-mask` and `data-openrev-block`,
  count as one place. Only that they were clicked is sent, not where. Mark keypads for PINs and codes that way: which
  keys were clicked would tell the digits.
- A web component with a shadow root, or with a name of its own (`<pin-pad>`), counts as one place too, because what's
  hidden inside it can't be seen from outside. The one case nobody can tell is a closed shadow root on an ordinary
  element such as a `<div>`: mark that element.
- Who gets measured follows the same rules as recordings: nobody with Do Not Track or Global Privacy Control, nobody
  after `openrev("consent", false)`, and nobody tracked without cookies unless you turn that on. If you do, call
  it on every page for visitors who refused: the answer isn't stored.
- What a page view did is kept with its visitor for 7 days, to see who buys. Then it's added to the page's totals for
  the day, which hold no visitor, and deleted. If the server can't keep up, it's deleted after 14 days without being
  added. A shorter `RETENTION_DAYS` applies to both. Totals can't be taken apart, so they stay when you [erase a
  visitor](../tracking/privacy-and-cookies.md#gdpr-notes) or delete recordings.
- **The picture of a page is made in the browser of one visitor**, with [the same things
  hidden](session-replay.md#what-is-hidden) as in a recording. Names in the page's text are visible unless you hide
  them. If your pages show them, hide all text or those places first. All pictures are deleted when you change what's
  hidden or excluded, turn heatmaps off, or delete all recordings, and new ones are made under the new rules.
- Totals are deleted after a year, or after `RETENTION_DAYS` if that's shorter. Pictures are deleted when a newer one is
  there, after 90 days, or with the website.

## Speed and size

`script.heatmap.js` is 3 KB compressed. It loads after the page is done and sends one small message at the start and one
when the page is left. On a slow phone that takes about 0.1 s of work once per page. The visit that makes the picture
also loads the recorder: [what that costs](session-replay.md#what-visitors-notice).

A picture is 12–120 KB for most pages. The database keeps at most 1,000 rows a day for a week, then the totals.

If you [proxy](../tracking/proxy.md) the script, forward `script.heatmap.js`, `script.replay.js`, `/api/heat` and
`/api/replay` too, the last two with everything below them.
