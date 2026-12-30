# Team, access & sharing

## Roles

| Role | Can |
|---|---|
| **Owner** | Everything, including deleting the website, resetting stats, granting the owner role and changing or removing other owners |
| **Admin** | Settings, revenue providers, API keys, alerts, funnels, notes, invite members |
| **Viewer** | View dashboards, realtime and visitors |

Owners always see revenue. Admins and viewers see it when they have **Can see revenue** (below).

When a proxy signs people in ([Sign in through a proxy](../self-hosting/proxy-sign-in.md)), people join and leave in
the proxy, and there are no invitations. Members of the proxy see every website as viewers by default. A role or
**Can see revenue** set for them on one website in **Settings → Team** overrides that default there. Owners and admins
of the proxy are instance admins: they own every website.

Invite people by email from **Settings → Team**. You get an invitation link (valid 14 days, single-use), also emailed
when the instance has [email](../self-hosting/configuration.md#email) set up. You can always copy the link and send it
yourself, for example when a strict mail policy blocks the email; when the email fails, the reason shows next to the
link. The link only works for the address you invited: its page shows that address and signs up with it, and someone
signed in with another account is told the invitation isn't for them, with a button to sign out. Someone who already
has an account with that address signs in, then accepts. OpenRev doesn't verify email addresses, so keep links private:
whoever has one can sign up with the invited address. You get a link even when the person already has an account:
account emails aren't verified, so only whoever opens the link joins. Each member can create 20 invitations an hour. A link stops working when the person who created it is removed from the website, loses the admin role or has their account deleted. Accepting an invitation doesn't change the role of someone who is already a member: change roles in the members list. Only owners can change an owner's role or remove an owner, and the last owner can't be demoted, removed or leave. Instance admins (the first account, and anyone they promote in **Account → Instance administration**) can see every website, toggle public sign-ups and see the instance's pageviews per month in **Account → Usage**.

## Passwords

**Forgot password?** on the sign-in page emails a link to choose a new password. It's there when the instance can send
[email](../self-hosting/configuration.md#email) (on Node and Docker, `PUBLIC_URL` must be set too:
[why](../self-hosting/configuration.md#password-reset)). The link works once, for 1 hour, and asking again replaces it.
The page gives the same answer whether or not an account uses the address, so it doesn't tell anyone who has an
account. Requests are limited per email address and per network.

On instances without email, or when the email doesn't arrive, an instance admin can click **Password link** next to a
user in **Account → Instance administration**, and send them the link. It works once, for 24 hours, and replaces any
earlier link. Anyone with the link can set the password, so send it privately.

Setting a password with a link signs the account out everywhere, then signs it in in the browser that used the link.
Changing your password or your email makes unused links stop working.

A new password also disconnects your [assistants](../guides/assistants.md). API keys and account tokens keep working:
revoke the ones that someone may have seen.

## Who sees revenue

Each member has a **Can see revenue** toggle in **Settings → Team**. It's always on for owners, and it applies at once.
Only members who can see revenue themselves can change it for others: owners, and admins who have it. An admin without
it can't turn it on for anyone, themselves included, until someone who has it gives it to them. When you invite
someone, tick **Can see revenue** if they should see it: it's off by default, and only shown to members who have it.

A member without it gets no revenue anywhere: the dashboard, their account tokens (so the [CLI](../guides/cli.md)
and MCP), website keys they created, CSV exports (there's no payments export for them), visitor profiles and
[emailed alerts](alerts.md#email-and-can-see-revenue). The server leaves it out of every response, the same way as on
a share link that hides revenue (below), and the dashboard drops the Revenue and MRR tabs and the revenue cards and
columns. Revenue here means amounts, payments, customer counts, MRR, lifetime value, and the revenue estimated for
keywords, social posts and AI visits.

## Public dashboards

**Settings → General → Public dashboard** creates a read-only link (`/share/<token>`) showing the dashboard, realtime, revenue and funnels — handy for "open startup" pages or investors. Unless the instance runs with `DEMO_MODE` (below), names, emails and individual visitor journeys are never exposed, and realtime and payment data leave out visitor, session, transaction, subscription and checkout ids. Disable the link at any time. On Cloudflare Workers, the numbers on a share link can be up to a minute old (realtime up to 10 seconds), because they are cached ([`SHARE_CACHE_SECONDS`](../self-hosting/cloudflare.md#busy-database)).

### What the link shows

Under **What the link shows**, pick the tabs the link has: Dashboard, Realtime, Revenue, MRR, Funnels, Social and
Crawlers (and on a [demo instance](#demo-instances) also Visitors, Recordings, Heatmaps, Speed and Health). All of them are on until you change it. For example, share your traffic
but not your MRR by leaving MRR out.

A tab you leave out disappears from the link, and the server refuses its data, so it isn't one request away either.
A few reports appear on more than one tab, and stay available while any of those tabs is shared:

| Data | Shared with |
|---|---|
| Totals and breakdowns by source, page, location, device and so on | Dashboard or Revenue (the Revenue tab shows revenue per source) |
| Chart, goals, search keywords, notes, the visitors-online counter, new and returning visitors, and when people come and buy | Dashboard |
| Funnel results | Funnels or Dashboard (the dashboard shows a funnel) |
| Realtime feed | Realtime |
| Payments and lifetime value | Revenue |
| MRR | MRR, and whether customers stay (with what they cost only if costs are shared too) |
| Social posts, crawlers | Social, Crawlers |

Funnel definitions and goal names (the #1 KPI included) are only sent to links that show a tab using them. Revenue and MRR stay off while
**Hide revenue on share links** (below) is on, whatever you pick. Only members who can see revenue can add the Revenue
or MRR tab; anyone who manages the website can remove a tab. The [live badge](live-badge.md) shows its numbers only
while the link shows Dashboard or Realtime.

Turn on **Hide revenue on share links** (**Settings → General**) to share traffic without revenue. The link then
leaves out every revenue figure: revenue and refunds, revenue per visitor and customer counts in every report, MRR,
lifetime value, payments (in realtime too), funnel steps from the first payment on, and keyword, social and AI
revenue. It's removed on the server, and the page has no revenue cards, tabs or columns. The setting only applies to
share links: team members follow their own **Can see revenue**. The [live badge](live-badge.md) only shows visitor
counts, so it's the same either way.

[Costs and profit](../revenue/costs.md) aren't on share links unless you turn on **Show costs and profit** under **What the link
shows**. That needs **Can see revenue**, and works only while the link shows revenue.

A link that shows revenue publishes it, so only members who can see revenue can create one or turn **Hide revenue on
share links** off. Admins without **Can see revenue** can turn it on and then create a link without revenue. Members
without it don't get the address of a link that shows revenue: Settings says one exists.

To show your numbers to one person instead, such as someone who may buy your business, make a
[seller's report](seller-report.md): a private link that stays as it was on the day you made it.

With the link on, you can also embed a [live badge](live-badge.md) ("3 online · 1,297 visitors today · stats →") that links to it.

### Demo instances

[`DEMO_MODE`](../self-hosting/configuration.md) is for an instance with made-up data only, like the live demo. Never turn it
on where real people are tracked: its share links have five more tabs.

| Tab | What anyone with the link sees |
|---|---|
| Visitors | Each visitor's name, email and journey |
| Recordings | The list of [recorded visits](session-replay.md), and each one played |
| Heatmaps | Clicks and scrolling, on a picture of each page ([heatmaps](heatmaps.md)) |
| Speed | How fast each page loads |
| Health | What's wrong with the website now and in the last 30 days, also [errors on your pages](site-health.md#errors-on-your-pages) ([Site Health](site-health.md)) |

- **Without `DEMO_MODE` these tabs don't exist on a share link.** The server decides: no setting of a website, saved choice of
  tabs or address opens them.
- Leave tabs out under **What the link shows**, like the others. Recordings, Heatmaps and Speed appear once the website uses
  them (**Settings**). Without the Visitors tab, recordings have no names or emails.
- The link only reads. It can't delete, export, change a setting or start a check, and one address can fetch 1,200 files of
  recordings and pictures in 10 minutes.
- Browsers can't send in recordings, page pictures or errors on pages while `DEMO_MODE` is on. Otherwise anyone could put a page of their
  own on your demo. So record your made-up visits with `DEMO_MODE` off, on an address only you know, then turn it on.
- Recorded pages are drawn without styles and fonts from other servers, because a share page may be shown in a frame on any
  website. Pages with their own styles look right: a recording includes the ones your site serves itself.
- Recordings and pictures age like on any instance (**Keep recordings for**, and two weeks for a picture before a newer one
  takes its place), so a demo that should stay full needs new ones now and then.

## API keys

Website keys (`or_…`) live in **Settings → API & MCP**; account tokens (`ort_…`) in **Account**. Keys act with their creator's role on each website: a viewer's account token can read data but can't send payments, goals or identities, or add notes over MCP. See the [API docs](../api/README.md).

Keys also follow their creator's **Can see revenue**: without it, the API and MCP leave revenue out, and turning it on
takes effect for the keys at once. Admins and owners can create website keys.

## The bar on a demo instance

A demo has a slim bar at the top of every page: "This is a demo with made-up data." Set `DEMO_LINK` and `DEMO_LINK_2` to put
up to two links in it, for example back to your own website. `DEMO_TITLE`, `DEMO_DESCRIPTION` and `DEMO_IMAGE` are what people
see when someone shares a link to it.
