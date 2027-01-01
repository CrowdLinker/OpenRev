# OpenRev API

Query analytics and revenue, and send payments, goals and identities from your backend. The API is part of every OpenRev instance at `https://YOUR-OPENREV/api/v1`. A machine-readable OpenAPI 3.1 spec is served at `/api/v1/openapi.json`.

- [Authentication](#authentication)
- [Keys without revenue](#keys-without-revenue)
- [Conventions](#conventions) — date ranges, filters, money
- [Busy websites](#busy-websites) — how many reports at once, and when to slow down
- [Analytics](#analytics) — overview, timeseries, breakdowns, realtime
- [Visitors](#visitors)
- [Payments](#payments) — list, create, delete
- [Goals](#goals) · [Identify](#identify) · [Funnels](#funnels) · [A/B tests](#can-this-website-test) · [LTV](#lifetime-value) · [Websites](#websites)
- [Instance usage](#instance-usage) — pageviews per month on the whole instance, for admins
- [MCP server for AI agents](#mcp-server)

## Authentication

Create a key in the dashboard and send it as a bearer token:

```bash
curl https://analytics.example.com/api/v1/analytics/overview \
  -H "Authorization: Bearer or_xxxxxxxxxxxxxxxxxxxxxxxx"
```

| Key | Prefix | Created in | Scope |
|---|---|---|---|
| Website key | `or_` | Website → Settings → API & MCP | One website (inferred). |
| Account token | `ort_` | Account → Account tokens | Every website you can access — add `websiteId=<id>` to each request. |

Keys act with the current role of the user who created them on each website. Viewers can only read: sending payments, goals, identities and crawler requests (`POST /payments`, `/goals`, `/identify`, `/crawls`, `/tests/{key}/seen`), deleting payments and answers to forms, erasing a person (`POST /erase`), changing costs and the MCP tools `add_note`, `add_costs` and `delete_costs` require the **admin** role (the REST API answers `403` otherwise). Keep keys server-side.

A key reads all that its user may read: also names and emails, and what visitors wrote in [forms](#forms). That includes keys you made before forms existed. Assistants connected by signing in have [permissions for these](../guides/assistants.md#what-an-assistant-can-read) instead.

Responses use an envelope:

```json
{ "status": "success", "data": { ... } }
{ "status": "error", "error": { "code": 401, "message": "Missing or invalid API key" } }
```

An address that doesn't exist under `/api/v1` answers `404` with `{ "error": "Not found" }`, without the envelope.

JSON request bodies are limited to 1,000,000 characters (about 1 MB); larger ones get `413`.

### Signing an app in with a code

An app can sign in without anyone typing an address or a token. **Account → Phone app** in the dashboard (open
`/account#phone-app`) shows a QR code and a link:

```
openrev://connect?url=https%3A%2F%2Fanalytics.example.com&code=…
```

`url` is this instance's address, with its path if it has one, and `code` is a one-time code. It works once, for 10
minutes, and a new one replaces it. Any app or script can use it:

- `POST /pair` with `{ "code": "…", "device": "Jane's iPhone" }` needs no key. It returns a new account token in
  `data.token`, listed under **Account tokens** with the device's name, or `400` when the code can't be used.
  `data.rights` lists what the person who showed the code allowed beyond reading reports: `tests` for
  [stopping tests and turning flags on or off](#tests-and-flags).
- `DELETE /pair` deletes the account token that makes the call, to sign the app out.

### Whose token it is

`GET /account` says whose account token makes the call. It has no name and no email. Website keys get `403`.

```json
{ "status": "success", "data": { "id": "5f0c…", "external_id": null, "rights": [] } }
```

- `id`: the person's id in this OpenRev. It stays the same for all their tokens.
- `external_id`: the id your [sign-in proxy](../self-hosting/proxy-sign-in.md) gave for them (`sub`), or `null` if they never
  came through one.
- `rights`: what the token may do beyond what every account token of this person may. `tests` is for
  [stopping tests and turning flags on or off](#tests-and-flags). Only phones have any, if someone allowed it when they
  connected the phone. New ones can come, so ignore those you don't know.

For their role on each website, use [`GET /websites`](#websites).

## Keys without revenue

Keys also follow their user's **Can see revenue** on each website
([who sees revenue](../features/team-and-sharing.md#who-sees-revenue)). Owners always have it. A key whose user doesn't
gets the same answers as everyone else, without the revenue data:

- These fields are left out wherever they appear: `revenue`, `refunds`, `new_revenue`, `renewal_revenue`,
  `revenue_per_visitor`, `payments` (a count or a list), `new_payments`, `recent_payments`, `customers`, `credited_revenue`,
  `organic_revenue`, `ai_revenue`, `cost`, `costs`, `profit`, `roas` and `cost_per_customer`. So is `conversion_rate` in the overview and in breakdowns other than goals,
  where it's the share of visitors who paid. Goal, KPI and funnel conversion rates stay.
- `GET /payments`, `/costs`, `GET /ltv`, `GET /analytics/mrr`, `GET /analytics/mrr/breakdown`, `GET /analytics/retention`, `GET /analytics/profit`, `GET /analytics/failed-payments`, `GET /analytics/traced` and
  `GET /visitors?customers=1` answer `403`.
- Nothing is sorted by revenue: `sort=revenue` sorts by visitors (by clicks for keywords), and breakdowns have no rows
  that only payments brought in, such as `__unattributed__`. With `period=all`, payments don't move the start.
- Funnels stop before their first payment step: that step and the ones after it count customers.
- `GET /analytics/test-size` answers `403` without a `goal`: it would say how many visitors buy. So does the MCP tool `get_test_size`.
- Visitor profiles have no `payments` or `revenue`.
- `POST /payments` still records the payment, but returns only its `id` and `transaction_id`.
- `GET /forms` and `/forms/{formId}/results` have no customers and no `bought_after`. A form that only buyers see is `hidden`:
  its results are only shares, and its single answers answer `403`.
- `GET /heatmaps` has no `buyers`, `few_buyers` and `share_of_buyers`.
- Over MCP, `list_payments`, `list_costs`, `add_costs`, `delete_costs`, `get_ltv`, `get_mrr`, `get_mrr_breakdown`, `get_retention`, `get_profit`, `get_failed_payments`, `get_revenue_traced` and `list_visitors` with
  `customers_only` return an error, and the other tools leave out the same fields.

Public share links that hide revenue get the same answers from `/api/share/<token>/stats/…`.

## Conventions

**Date range** (all analytics endpoints):

| Param | Example | Notes |
|---|---|---|
| `period` | `today`, `yesterday`, `24h`, `7d` (default), `30d`, `90d`, `wtd`, `mtd`, `ytd`, `12m`, `all` | Relative to the website timezone |
| `from` & `to` | `2026-01-01` & `2026-01-31` | Custom range, inclusive. Years 1970–2100; other dates are ignored |
| `timezone` | `Europe/Paris` | Override the website timezone |
| `interval` | `hour`, `day`, `week`, `month` | Timeseries bucket (auto by default) |
| `imported` | `false` | Leave out history [imported from Plausible or Google Analytics](../guides/import-history.md). It's included by default, except when filters are set |

A range covers at most 10 years (3,660 days): longer ranges, including `all`, keep the most recent 10 years.

**Filters**: either a JSON array in `filters`

```
filters=[{"dim":"country","op":"is","values":["US","CA"]},{"dim":"page","op":"contains","values":["/blog"]}]
```

or shorthand params `filter_<dimension>=<value>` (`filter_source=Google`, `filter_page=contains:/blog`, `filter_country=US|CA`). Operators: `is`, `is_not`, `contains`, `not_contains`. Up to 10 filters per request (more is a `400`), 20 values per filter and 300 characters per value (the rest is dropped).

**Dimensions**: `channel`, `source` (referrer name), `referrer` (domain), `utm_source`, `utm_medium`, `utm_campaign`, `utm_term`, `utm_content`, `ref`, `page`, `entry_page`, `exit_page`, `hostname`, `outbound`, `country`, `region`, `city`, `device`, `browser`, `os`, `goal`.

**Money**: amounts are integers in **minor units** (cents) of the website currency, which is returned as `currency`. Ratios such as `revenue_per_visitor` are in minor units too but can have decimals (`269.1` = $2.69 per visitor). Payment inputs use major units (`29.99`).

## Busy websites

Any request can get a `503` with a `Retry-After` header while the database is too busy. Wait that many seconds, then send
it again.

On Cloudflare D1, a database can only work about half of the time, and refuses everything after that. So on a website with
[a lot of visits](../self-hosting/cloudflare.md#busy-database), the reports of this API and of the [MCP
server](#mcp-server) take turns. A long range can take up to a minute. A request whose reports can't begin within 20 seconds
is refused: this API answers with the `503`, and the MCP server with a `200` whose result has `isError: true` and says in
its text how many seconds to wait. The reports of one JSON-RPC batch count as one request. Sending payments, goals and
other data doesn't wait for reports.

These reports have a header like `Server-Timing: db;dur=1840`: the milliseconds that the database worked for this answer.
If you ask for several reports, this gets you all of them soonest:

- Send at most two at a time.
- Add up the milliseconds. Once they're more than 2,000 together, rest twice as long as the database worked before you
  send the next one.
- Give each request 60 seconds.

Without that header there's no need to rest.

## Analytics

### `GET /analytics/overview`

```json
{
  "status": "success",
  "data": {
    "visitors": 1532, "new_visitors": 1290, "returning_visitors": 242,
    "sessions": 1904, "pageviews": 4711, "bounce_rate": 0.41, "avg_session_duration": 73.2,
    "revenue": 412300, "refunds": 4900, "new_revenue": 298000, "renewal_revenue": 119200,
    "payments": 38, "new_payments": 24, "customers": 35, "conversion_rate": 0.021, "revenue_per_visitor": 269.1,
    "kpi": { "goal": "signup", "conversions": 96, "visitors": 91, "conversion_rate": 0.059 },
    "currency": "USD"
  },
  "previous": { "...": "same metrics for the previous period" },
  "range": { "period": "30d", "from": 1790395200000, "to": 1792987200000, "fromDate": "2026-09-26", "toDate": "2026-10-25", "interval": "day", "timezone": "America/New_York" }
}
```

`conversion_rate` = visitors who made a first purchase ÷ visitors (renewals are excluded). `revenue_per_visitor` = revenue ÷ visitors. `payments` and `revenue` include renewals. `new_payments` and `new_revenue` are new sales only, before refunds. `customers` here is everyone who paid in the range, for a renewal too, and also without a known visitor. `kpi` is `null` unless the website has a [#1 KPI](../tracking/goals.md#1-kpi) goal; then `kpi.conversions` = completions of that goal in the range, `kpi.visitors` = distinct visitors who completed it, and `kpi.conversion_rate` = `kpi.visitors` ÷ `visitors`. In `range`, `from` and `to` are epoch milliseconds and `to` is exclusive. Add `compare=0` to skip the previous period.

By default a period that isn't over, like today, is compared with the whole previous one. With `compare=elapsed` it's compared with the same part of it: at 10:00, `period=today` compares with yesterday until 10:00. `previous_range` then has the `from` and `to` (exclusive) that `previous` covers.

With [`RAW_MAX_GB`](../self-hosting/configuration.md) set, `range` can say two more things. `"estimated": true`: visitors are an estimate, counted from daily totals (other numbers are exact). `"limitedFrom": "2026-08-01"`: the report only covers visits from that date on, because of the days before only daily totals are kept. That goes for filters, funnels, visitors and social posts. In `/analytics/profit` by `ad_group` or `ad` it's only about `visitors`: costs and revenue cover the whole range. `previous` is then `null` when it would start before that date.

### `GET /analytics/timeseries`

Returns `data: [{ date, start, visitors, sessions, pageviews, bounce_rate, avg_session_duration, revenue, new_revenue, payments, new_payments, customers, conversions? }]` — one point per bucket, including empty ones. `payments` and `revenue` include renewals, `new_payments` and `new_revenue` don't. `customers` here is the visitors who made a first purchase, so it can be lower than in the overview, which counts everyone who paid.

### `GET /analytics/breakdowns/{dimension}`

```bash
curl "$OPENREV/api/v1/analytics/breakdowns/source?period=30d&sort=revenue&limit=20" -H "Authorization: Bearer $KEY"
```

Each row: `value`, `meta` (favicon domain for sources, country code for regions/cities), `visitors`, `revenue`, `new_revenue`, `payments`, `new_payments`, `customers`, `conversion_rate`, `revenue_per_visitor`, and when relevant `sessions`, `pageviews`, `bounce_rate`, `avg_session_duration`, `completions` (goals). `customers`, `new_payments` and `new_revenue` count as in the [timeseries](#get-analyticstimeseries). `sort` = `visitors` (default), `revenue`, `conversion_rate`, `completions`. Revenue that couldn't be linked to a visitor appears as `__unattributed__`.

**Pages before a goal:** `page` with one goal as a filter (`filter_goal=signup`) also has `goal_visitors` in each row: how many of the people who reached that goal in the range had seen the page in the 30 days before, in the same visit or an earlier one. `visitors` only counts the visits in which the goal was reached.

- Each person counts once, with their first time reaching the goal in the range. Pages they only saw afterwards don't count.
- A page that was only seen in an earlier visit has a row with 0 `visitors`. Such rows come last, so raise `limit` if you need them all.
- Other filters, such as `source`, are about the visit in which the goal was reached. A `page` filter only picks the rows.
- `goal_visitors` is left out when the goal filter isn't `is` with one goal, with a second goal filter, with a `page` filter that leaves pages out, and with an `outbound` filter. Nobody could say what the number means then.
- Next to `data`, `"cookieless": true` says that the website is in cookieless mode. Someone who comes back on another day is a new person then, so `goal_visitors` is too low.
- With [`RAW_MAX_GB`](../self-hosting/busy-websites.md) or `RETENTION_DAYS`, pages seen on days whose visits are deleted are missing.

DataFast-style aliases also work: `/analytics/pages`, `/analytics/referrers`, `/analytics/countries`, `/analytics/regions`, `/analytics/cities`, `/analytics/devices`, `/analytics/browsers`, `/analytics/operating-systems`, `/analytics/campaigns`, `/analytics/hostnames`, `/analytics/exit-clicks`, `/analytics/channels`, `/analytics/goals`.

### `GET /analytics/timing`

[Who comes back, and when people come and buy](../features/dashboard.md#who-comes-back-and-when-people-buy).

```json
{
  "status": "success",
  "data": {
    "new": { "visitors": 1290, "revenue": 214000, "payments": 21, "customers": 21, "conversion_rate": 0.016, "revenue_per_visitor": 165.9 },
    "returning": { "visitors": 242, "revenue": 84000, "payments": 9, "customers": 8, "conversion_rate": 0.033, "revenue_per_visitor": 347.1 },
    "unknown": { "revenue": 0, "payments": 0, "customers": 0 },
    "renewal_revenue": 119200, "refunds": 4900,
    "hours": {
      "visitors": {
        "from": 1790395200000, "from_date": "2026-09-26", "enough": true, "missing": null, "total": 1904,
        "times": { "monday": [4, 4, "..."], "...": "..." },
        "visitors": { "monday": [11, 5, "..."], "...": "..." }
      },
      "payments": {
        "from": 1790395200000, "from_date": "2026-09-26", "enough": false, "missing": "amount", "total": 30,
        "times": { "...": "..." }, "payments": { "...": "..." }, "revenue": { "...": "..." }
      }
    }
  },
  "currency": "USD",
  "range": { "...": "as in /analytics/overview" }
}
```

- `new` and `returning`: a visitor is new when their first visit was in the range. With a filter that's still their first visit to the website, not the first one that matches, so `new.visitors` can differ a little from `new_visitors` in the overview. Both are `null` in [cookieless mode](../tracking/privacy-and-cookies.md#cookieless-mode).
- Their `revenue` is purchases only. `new` + `returning` + `unknown` (sales without a known visitor) + `renewal_revenue` − `refunds` is the revenue of the overview. In cookieless mode all purchases are in `unknown`.
- Each grid has 24 numbers per weekday, from midnight to 11 pm on the clock of the website's timezone.
- `times` says how often that hour was in the range. Divide by it before you compare hours. A day when the clocks change has one hour more or one less.
- `total` is the sum of the grid. Someone who comes at two different hours counts in both, so it's more than the visitors. `hours.visitors.people` counts each visitor once, and is an estimate when old days are read from their totals.
- `enough` is `false` while it's too early to read a pattern, and `missing` says why: `amount` (fewer than 500 visitors, each counted once, or 100 purchases) or `days` (less than 2 weeks).
- `from` and `from_date` say where the counting starts: at the start of the range, or at the first visit or purchase that OpenRev has. They're `null` when there's none.
- Imported history isn't included: it has no hours. If you changed the website's timezone to one that differs by half an hour, older days with only hourly totals can be off by that half hour.
- Keys that can't see revenue get the visitors only.

### `GET /analytics/mrr`

Monthly recurring revenue for the range, from subscription payments ([how it's computed](../features/mrr.md)). `data.summary` has:
- `mrr`, `arr`, `subscribers` and `arpu` at the end of the range.
- `mrr_start` and `subscribers_start`, at its start.
- `net_change`.
- The movements: `new`, `expansion`, `reactivation`, `contraction` and `churn`, where losses are negative.
- `new_subscribers` and `churned_subscribers`.
- `churn_rate`, `revenue_churn_rate` and `net_revenue_retention`: ratios, or `null` when no subscriber was active at the start.
- `assumed_interval`: subscriptions assumed to bill monthly.

`data.timeseries` has one point per `interval`, with `mrr`, `subscribers` and that point's movements. Amounts are in minor units.

### `GET /analytics/mrr/breakdown`

Current MRR, `subscribers`, `new_mrr`, `new_subscribers` and `churned_mrr` in the range, grouped by what brought each subscription in. `group` is `channel` (the default), `source`, `utm_campaign` or `country`.

### `GET /analytics/retention`

How many customers still pay 1, 2, 3, 6 and 12 months after their first subscription payment, by what brought them ([how it's decided](../features/mrr.md#do-customers-stay)). `group` is `channel` (the default), `source` or `utm_campaign`. The period, `all` by default, says when the customers first paid. They are followed up to today.

Each row in `data` has:
- `value`, and with `group=source` its `channel`: null when some of the source's costs name no channel, so that all of its channels are one row.
- `customers`, one-time buyers included, and `subscribers`, who the months are about.
- `months`: for each `month`, how many were `asked` and are `still_paying`, and their `share` (0 to 1, null with fewer than `min_asked` people). `not_asked_yet` are people whose first payment still covers that month, such as a yearly plan in month 3, and `too_early` those for whom it isn't over. Neither is in the share. `canceled` says how many of `not_asked_yet` have canceled already.
- `cost`, `cost_per_customer`, `paid_back` (a share of the costs) and `payback_days`: null without costs.

`total` has the same for everyone, and `count` the number of rows before `limit` (default 50, at most 1,000). With a filter that costs can't follow, `unmatched_filters` names it and the costs are left out. `first_answer_at` is when the first subscriber with a known source is asked, or was. Amounts are in minor units.

### `GET /analytics/profit`

[Costs next to the revenue they brought in](../revenue/costs.md#profit-and-return). Params: date range, filters, `attribution`, `group` (`channel`, `source`, `utm_campaign`, or for connected ad accounts `ad_group` (at Meta: ad set) or `ad`; default `channel`), `limit` (1–1000, default 50).

Each row has a `value` (with `group=source` also its `channel`) and these numbers, amounts in minor units. `totals` has the same for everything together.

| Field | |
|---|---|
| `cost`, `revenue`, `profit` | In the range. `revenue` is net: `new_revenue` + `renewal_revenue` − `refunds`, where new is every sale that isn't a renewal. |
| `roas`, `new_roas` | `revenue` ÷ `cost`, and `new_revenue` ÷ `cost`. `null` without costs. |
| `new_customers`, `cost_per_customer` | People whose first payment is a new sale in the range, and `cost` divided by them. |
| `new_customers_revenue`, `paid_back` | What those customers have paid up to today, and its share of `cost` (1 = all of it). |
| `payback_days` | Days after their first payment by which they had paid the costs back; `null` if they haven't. |
| `visitors` | With `group=source`: of the source in all its channels. |
| `ad_platform`, `campaign_id`, `ad_group_id`, `ad_id`, `clicks`, `impressions` | With `group=utm_campaign`, `ad_group` or `ad`, for campaigns of a connected ad account: its own ids and counts. A row that adds up several campaigns of the same name has only the counts. |
| `app_installs` | With `group=utm_campaign`, `ad_group` or `ad`, for campaigns of a connected ad account, once its ads led to [app installs](../tracking/app-installs.md): `installs` in the range, `cost_per_install`, and the `revenue` from those people since the install, up to today, with how many paid (`customers`). That revenue isn't a part of the row's `revenue`: don't add the two. When `complete` is `false`, some installs don't say which one it was, so there may be more and each may have cost less. `installs` is `null` then instead of 0. |
| `note` | `costs_without_visits`, `ad_groups_not_tagged` (the ads' links don't say which one it was: tag them for [Google](../revenue/ad-accounts.md#tag-your-links) or [Meta](../revenue/meta-ads.md#tag-your-ads)), `costs_without_revenue`, `revenue_without_costs`, `not_comparable` (costs and revenue that both name no campaign or source, so no return is worked out) or `null`. |

`attribution` is the model in use. `ad_platforms` lists the connected ad accounts. By ad group or ad, only their rows are listed (Google's costs come by ad group, so `ad` has one row for each of those), and `totals` still has everything. With filters other than `channel`, `source` and `utm_campaign`, costs are left out: `costs_included` is `false` and `unmatched_filters` names them. `costs_left_out` is the amount of all costs a filter leaves out because they don't name what it's about. `deleted_visits_revenue` is revenue whose visit was deleted since (`RETENTION_DAYS`): it's in `totals` and in the `__unattributed__` row.

`unmatched_installs` lists the app installs a connected ad platform led to that are in no row, by `ad_platform` and `reason`: `meta_sealed` (Meta encrypts the name, and [no key](../tracking/app-installs.md#meta-ads-on-android) opened it), `no_campaign` (the platform doesn't say, as with Google's app campaigns), `unknown_campaign` (OpenRev has no costs for that campaign) or `iphone` (Apple [reported installs](../tracking/app-installs.md#totals-from-apple) from these ads, which never say the campaign; `installs` is `null`, as some may be counted elsewhere). It's `null` where installs aren't in the report: by channel or source, without a connected ad account, and with filters costs can't follow.

### `GET /analytics/failed-payments`

[Failed payments and refunds](../revenue/README.md#failed-payments-and-refunds). Params: date range, filters, `attribution`, `group` (`channel`, `source` or `utm_campaign`; default `channel`), `limit` (1–1000, default 50).

Each row has a `value` and these numbers, amounts in minor units. `total` has the same for everyone.

| Field | |
|---|---|
| `bill_people`, `bill_paid_later` | People with a subscription bill that failed and wasn't paid within an hour, and how many of them have paid since. |
| `bill_people_14d`, `bill_paid_14d` | People whose bill failed at least 14 days ago, and how many of them paid within 14 days of that. `bill_paid_later` is up to now, so it grows with time. To compare periods, use these two. |
| `open_people`, `open_amount` | People with a bill that's still open, and how much that is. |
| `first_people`, `first_paid_later` | People whose first purchase failed, and how many of them bought after all. They owe nothing, so don't add them to the bills. |
| `sales`, `refunds`, `refunded_share` | Of the range, and `refunds` ÷ `sales`: above 1 when older sales were refunded, `null` without sales. |
| `refund_count` | How many refunds that were. |
| `bill_reason`, `first_reason` | The most common reason, such as `insufficient_funds`. In plain words in `bill_reason_text` and `first_reason_text`. |

`reasons` lists the reasons of everyone with how many people have each (`bill_people`, `first_people`), `null` when the provider didn't say. `above_limit` counts failed first purchases above 200 a day, which are in no other number. It ignores filters, as nobody knows where those came from. None of this is part of `revenue`.

### `GET /analytics/traced`

[Revenue traced](../revenue/README.md#revenue-traced): how much of the range's revenue is credited to a visit. `data` has:

- `rate`: from 0 to 1, or `null` without revenue. It's `traced_revenue` divided by `revenue`. `payments` is how many sales that covers.
- `first_payments` and `renewals`: the same four fields for each.
- `reasons`: what isn't traced, per `reason` ([the values](../revenue/README.md#why-a-payment-has-no-source)) and `provider`, with `revenue` and `payments`. Each also has the dashboard's words: `label` (short), `why` (what happened) and `fix` (what to do about the next sales). `guide` is the full address of the page that says more, or `null` when there's none. Show these in your app, so that it has words for new reasons too.
- `left_out`: the sales the rate leaves out, each with `revenue` and `payments`: `before_openrev`, `outside_website`, `set_by_hand` and `not_checked`.

Refunds don't count, and filters don't apply. Public share links don't have this report.

### `GET /analytics/installs`

[App installs](../tracking/app-installs.md) of the range by where they came from. `group` is `campaign` (the default), `ad_group` or `ad`. `data` has:

- `installs`, `reinstalls` (not in the installs) and `unknown` (the installs nobody said anything about).
- `rows`: per `source` and `basis`, with `ad_platform` (`google_ads`, `meta_ads`, `apple_ads` or `tiktok_ads`), `campaign_id` and `campaign` (and the same for `ad_group` and `ad`), `installs`, of which `clicks` and `views` of an ad, `reinstalls`, and `revenue` and `customers`: what these people have paid since, to date.
- `apple_totals`: [Apple's own totals](../tracking/app-installs.md#totals-from-apple) per `network` and `source_identifier`. Some are the same installs as in `rows`, so don't add them up.

`basis` is what the source rests on: `play` (Google Play), `meta` and `meta_sealed` (Meta's part of it, read or not), `apple_ads`, `website` or `none`. Filters don't apply. Public share links don't have this report.

### `GET /analytics/search-keywords`

Google search keywords in the range, when [Search Console is connected](../features/search-console.md). Each row has `query`, `clicks`, `impressions`, `ctr`, `position` (average), `page` (the landing page with the most clicks) and `revenue`: an estimate, from the revenue of Google organic visits to each landing page shared between its keywords by clicks. `sort` is `clicks` (default), `revenue` or `impressions`; `limit` defaults to 50. `totals`, next to `data`, has `clicks`, `impressions`, `revenue` (shared out) and `organic_revenue` (Google organic revenue on all landing pages), and the `ctr` and `position` of all keywords together. Filters don't apply.

`page` narrows all of this to one landing page: a path such as `/pricing`, or a whole address. Three fields more are then next to `data`:

- `page`: the path that was used.
- `previous`: `clicks`, `impressions`, `ctr` and `position` of the same page in the period before. `null` when those days aren't all synced, or Google didn't show the page then. The latest two days are usually missing in `totals`, so compare `ctr` and not `clicks`.
- `position_changed`: `true` when the page moved so much that its click rate changes by that alone, `null` without `previous`.

Google leaves out rare search terms, so the totals of a page can be lower than in Search Console ([why](../features/search-console.md#one-landing-page)).

### `GET /analytics/crawlers`

Crawler requests in the range, as [reported by the website's server](../features/ai-crawlers.md). `data.summary` has `hits`, the hits per category (`ai_training`, `ai_search`, `ai_user`, `search`), `verified` (of these hits, those from an address the operator publishes), `fake` (requests that only claimed to be a crawler, in no other number), `crawlers`, `pages`, and `ai_visitors`, `ai_sessions` and `ai_revenue`: visits and revenue from the AI channel, without clicks on [ChatGPT ads](../tracking/channels.md#chatgpt-ads). `data.timeseries` has the hits per category for each day (or week, or month), `data.crawlers` has `name`, `operator`, `category`, `hits`, `verified`, `checkable` (whether the operator publishes its addresses), `pages` and `last_seen` per crawler, `data.fake` has `name`, `operator`, `category`, `hits` and `last_seen` for the fake ones, and `data.pages` the 50 most requested pages with their `crawlers`. `category` narrows `crawlers`, `fake` and `pages` to one category. Hits are counted per day in the website's timezone, so they cover every day the range overlaps (`period=24h` reads yesterday and today), while the AI visits and revenue use the exact range. `data.ai_pages` has [one row per page](../features/ai-crawlers.md#what-ai-reads-and-what-it-brings-you): `path`, `reads` (without search engines, files such as `robots.txt`, and requests that aren't real), of these `ai_training`, `ai_search` and `ai_user`, and the visits from AI that started on the page: `visitors`, `sessions`, `customers` (first purchases) and `revenue`. `page_sort` is what it's sorted by, most first: any of these but `path` and `sessions` (default `reads`). `unvisited=1` keeps only pages with reads and without visitors, and `limit` is the number of rows (default 50, up to 500) out of `data.ai_pages.total`. `data.ai_pages.from` is the date it starts on when that's later than the range, else `null`. `data.pattern` is a regular expression (source, case-insensitive) that matches every crawler OpenRev knows, for your server code. Filters don't apply.

### `GET /analytics/health`

What's wrong with the website now and what to do about it ([Site Health](../features/site-health.md)). `data.problems` has the open ones, worst first: `kind` (`script_quiet`, `page_error`, `not_found`, `payments_untraced`, `page_quiet`, `slow_page`, `script_error`, and from the [daily look](../features/site-health.md#a-daily-look-at-your-website) `site_down`, `certificate`, `no_https`, `robots_blocked`, `broken_page`, `tags_lost`, `noindex`, `no_script`, `mixed_content`, `canonical_away`, `missing_tags`, `no_sitemap`), `target` (the page's path, with its host when that isn't the website's domain, a reason, an error's id, or empty), `level` (`high`, `medium` or `low`), `visits`, `revenue`, `title`, `text`, `fix`, `started_at` and `detail`. `data.ignored` has those an admin ignored, `data.ended` the last 50 that ended in the last 30 days, with `ended_at`. Outages (`offline`) that ended aren't in it but in `data.uptime.outages`. `data.pageviews` counts the last 7 days, `data.enough` is false when that's too few to tell what's normal, `data.last_pageview` is when the last one came in, and `data.status_share` is the share whose page's status is known. `data.checked_at` is null until the first check. `data.site_check` is about the daily look at the website: whether it's `on`, `checked_at`, `outcome` (`ok`, `refused`, `not_allowed` by robots.txt, `no_answer`, or `no_visits` in the last 30 days, so it wasn't opened) and how many `pages` it opened. `data.uptime` is about the [look every few minutes](../features/site-health.md#is-the-website-up): whether it's `on`, the `path` it asks for, `state` (`up`, `down`, `unknown`, or `waiting` for the first look), `why` it can't tell (`refused`, `visitors` load pages though it gets no answer, `not_allowed` by robots.txt, `no_visits`, `never` reached, `server` for OpenRev's own network, or `late` jobs), `checked_at`, `every_minutes`, `jobs_wait` (`true` when the jobs of this server start only with visits or once a day), `periods` (for the last 7, 30 and 90 `days`: the share it was `up` of the time that was measured, or `null`, and the share of the days that was `measured`) and the last 20 `outages` (`started_at`, `ended_at` or `null`, `reason`: `unreachable`, `certificate`, `circles` or the HTTP status; `sure` is `false` when nobody saw it end). While it's down, `data.problems` has `offline`. `data.page_errors` says whether [errors on pages](../features/site-health.md#errors-on-your-pages) are collected (`on`), whether any was `collected` in the last 7 days, and `left_out`: the days on which a limit left some out (`day`, `errors`). The `detail` of a `script_error` has `type` (`error`, `script` or `style`), `visitors`, `pages` and `browsers`; `message`, `file` and `line` only for keys of owners and admins; and `sales` only for keys that see revenue: a `verdict` (`costs`, `unclear`, `too_early`, or `too_many`: not among the 10 that are compared), and the `visitors` and how many `bought`, `with` the error and `without` it on `page`, compared `at`. No date range or filters.

### `GET /analytics/speed`

[Page speed](../tracking/page-speed.md) from real visitors. `data.summary` has `lcp`, `inp`, `cls`, `fcp` and `ttfb`, each with `p75` (ms; a plain number for CLS), `rating` (`good`, `needs_work`, `poor`), `samples`, `few` (fewer than 50 samples) and the shares `good`, `needs_work` and `poor`, or `null` when nothing was measured. `data.timeseries` has the same per day, week or month (`data.interval`), and `data.pages`, `data.devices`, `data.countries` and `data.browsers` per value. Pages also have `visitors`, `revenue` and `visits`: the `fast` and `slow` visits with their `conversions`, `conversion_rate` and `revenue` (new purchases, before refunds), and a `verdict` (`fast` or `slow` converts more often, `none`: no clear difference, `too_little` data). `data.visits` is that for whole visits, `data.visits_from` the date from which those comparisons count when only daily totals are left of the days before (else `null`), `data.converted_by` says what a conversion is (`purchase`, `goal` or `null`), and `data.fix_first` lists up to five pages to fix first. `data.enabled` and `data.sample_rate` say whether visits are measured now, and which share. `device` (`desktop`, `mobile`, `tablet`) narrows everything but `data.devices`; `limit` (default 100, up to 500) the lists. Metrics cover every website day the range overlaps, visits and revenue the exact range. Filters don't apply.

### `GET /analytics/social`

Posts on 𝕏 and Hacker News that mention or link to the website ([how it works](../features/social.md)). `data.posts` has, for each post: `platform` (`x` or `hn`), `id`, `url`, `author`, `author_name`, `author_image`, `text`, `created_at`, `likes` (points on Hacker News), `reposts`, `replies`, `views`, `links` (the website's pages it links to) and the visits credited to it in the range: `sessions`, `visitors`, `revenue` and `customers`. It holds the posts published in the range, and older ones that got visits in it, by revenue then visitors. `data.profiles` has the 𝕏 profiles whose bio links to the website, with the same fields. `data.summary` has `mentions` and, per platform, `mentions`, `visits`, `credited_visits`, `revenue` and `credited_revenue`. `platform` narrows it to one platform; `limit` defaults to 100. Filters don't apply.

### `GET /analytics/realtime`

Visitors active in the last 5 minutes, live sessions (current page, source, location, buyer-intent score), recent events and payments. All three have the `source` and `channel` of their visit: the channel tells an ad (`Paid Search`, `Paid Social`, `Paid Other` or `Display`) from a free visit of the same source.

## Visitors

### `GET /visitors`

Visitors seen in the range, with identity, first-touch source and lifetime revenue. Params: date range, filters, `search` (name, email, user id or visitor id), `customers=1` (paying only), `goal=<name>` (completed a goal), `limit` (1–200, default 50), `offset`.

### `GET /visitors/{visitorId}`

Full profile: `visitor` (identity and custom properties), `sessions`, `events` (pageviews, goals, outbound clicks), `payments`, `revenue`. Visitors identified with the same `user_id` are merged (cross-device).

## Erase

### `POST /erase`

Erases a person: visitors, visits, events, goals, app installs, identity, recordings and answers to forms. Their payments stay as amounts without a name. It can't be undone. [What it covers](../features/dashboard.md#erasing-a-person).

```json
{ "email": "jane@example.com", "preview": true }
```

Send one of `visitor_id`, `email` or `user_id`. Other visitors with the same email or user id are erased too; `"related": false` with a `visitor_id` erases only that one. With `"preview": true` nothing is deleted.

The answer has `erased` (`false` for a preview) and what was found: `visitors`, `visits`, `events`, `recordings`, `flags` (feature flags with the person on their list), and `answers`, `mentions`, `payments`, `emails` and `user_ids` if the key can see revenue. `mentions` are written answers of other people that have one of the emails in them: their text is deleted too. `404` means there's nothing about this person. Without access to revenue it's zeros instead, because a `404` would tell who paid.

`others` lists what was found with the person but names someone else: `visitors`, `emails` and `user_ids`. It isn't erased, because people share browsers and anyone can call `identify`. **Check it in the preview.** What's the same person goes into `also`, with up to 10 of each: `"also": { "visitor_ids": [], "emails": ["jane@work.example"], "user_ids": [] }`.

`many: true` means that more than 20 visitors or customers, or more than 3 names, share the email or user id, so it may be a placeholder. Erasing answers `409` then, unless you send `"confirm_many": true`. Without access to revenue it's always `true`, because the difference would tell who paid. `more: true` means that one call wasn't enough: send it again until it's `false` or the answer is `404`.

## Payments

### `POST /payments`

Record a payment from any payment system — call it from your backend after a successful charge. Idempotent on `transaction_id`.

```bash
curl -X POST "$OPENREV/api/v1/payments" \
  -H "Authorization: Bearer $KEY" -H "Content-Type: application/json" \
  -d '{
    "amount": 29.99,
    "currency": "USD",
    "transaction_id": "txn_98hj",
    "openrev_visitor_id": "3cff4252-…",
    "email": "jane@example.com",
    "name": "Jane",
    "customer_id": "cus_123",
    "renewal": false,
    "refunded": false,
    "timestamp": "2026-10-25T10:00:00Z",
    "description": "Pro plan"
  }'
```

| Field | Required | Notes |
|---|---|---|
| `amount` | ✓ | Major units (`29.99`), as a number or a number in text, from 0 (a free order) up to 1,000,000,000. |
| `currency` | | ISO 4217, default the website's currency. Converted to the website currency. |
| `transaction_id` | ✓ | Unique per payment; re-sending is a no-op (`200` instead of `201`). |
| `openrev_visitor_id` | | Value of the `openrev_visitor_id` cookie. `visitor_id` and `datafast_visitor_id` are accepted. Without it, OpenRev tries the customer id and email. |
| `openrev_session_id` | | Optional, the `openrev_session_id` cookie. `datafast_session_id` is accepted. |
| `email`, `name`, `customer_id` | | Used to link renewals and identify customers. |
| `renewal` | | `true` for recurring charges. |
| `subscription_id` | | Groups a subscription's payments, for [MRR](../features/mrr.md). |
| `interval`, `interval_count` | | How often the subscription bills: `day`, `week`, `month` or `year` (`monthly`, `annually`, `quarterly`… work too), and how many of them per payment (default 1), up to 3 years in all. Without it, MRR infers the interval from the gaps between payments. |
| `refunded` | | `true` for refunds (`amount` = refunded amount). Use `related_transaction_id` to inherit the original attribution. |
| `timestamp` | | ISO 8601 or unix seconds/ms. Defaults to now. |
| `provider` | | Label shown in the dashboard (default `api`). |

### `GET /payments`

Payments in the range with the attributed session (`source`, `channel`, `country`, `utm_campaign`…). Params: date range, filters, `limit` (1–200, default 50), `offset`.

Payments here and in the reply to `POST /payments` have a `received_via` field that says how OpenRev got them, from the strongest evidence to the weakest: `import` (read from the provider's API), `webhook` (a signed webhook), `webhook_token` (a webhook with only a secret address, such as Gumroad's) or `api` (sent with this endpoint, or a [test payment](../revenue/README.md#test-payments) that you count as revenue). It is `null` for payments from before OpenRev kept this. When the same payment comes in again, by webhook, import or API, stronger evidence replaces weaker if its type, amount, currency, date and subscription agree. If you add a subscription to a payment with this endpoint, the payment counts as `api`. Share links leave the field empty.

Each payment also says how it was traced (`match_method`) and, when it has no source, why (`match_reason`). The values are listed under [Why a payment has no source](../revenue/README.md#why-a-payment-has-no-source). `origin` is where the provider says it was sold, when it tells: `checkout`, `no_checkout`, `invoice`, `pos` or `admin`. `counted_share` is the part of the price that `amount` holds, if you chose to leave out an app store's share ([RevenueCat](../revenue/revenuecat.md#what-counts-as-revenue)). It's empty when `amount` is the whole price.

### `DELETE /payments/{id}`

Delete by OpenRev id or `transaction_id` (admin keys).

## Costs

[Marketing costs](../revenue/costs.md). Like payments, they need a key that can see revenue, and changing them needs the admin role.

### `POST /costs`

One cost, or up to 500 as `costs`.

```bash
curl -X POST "$OPENREV/api/v1/costs" \
  -H "Authorization: Bearer $KEY" -H "Content-Type: application/json" \
  -d '{ "costs": [
    { "id": "google-ads:123:456:2026-06-01", "amount": 41.20, "currency": "EUR", "date": "2026-06-01", "source": "Google", "campaign": "brand", "clicks": 87, "impressions": 2210 },
    { "amount": 300, "from": "2026-06-01", "repeat": "monthly", "source": "Newsletter", "name": "Sponsorship" }
  ] }'
```

| Field | Required | Notes |
|---|---|---|
| `amount` | ✓ | Major units (`29.99`), from 0 up to 1,000,000,000. |
| `date`, or `from` and `to` | ✓ | Days as `YYYY-MM-DD`, in the website's timezone. The amount of a period is spread evenly over its days. |
| `repeat` | | `monthly`: the amount comes back every month from `from`, until `to` if there is one. |
| `source`, `campaign`, `channel` | one of them | `campaign` is the `utm_campaign` of the links. A missing channel is filled in from your visits. |
| `currency` | | ISO 4217, default the website's currency. |
| `name` | | What it was. Costs with different names are never taken for the same one. |
| `id` | | Your own id. Sending it again replaces the cost, also when its days changed. |
| `clicks`, `impressions` | | |

Next to `costs` or in the single cost, `on_conflict` says what happens when there's already a cost for the same thing on those days: `skip` (default) doesn't save the new one, `replace` deletes all of them, whole, and saves the new one, `keep` keeps everything. A cost for exactly the same thing and days is a correction in each case: give a second charge its own `id` or `name`. `"dry_run": true` saves nothing and answers what would happen.

Each cost in `costs` gets a result with its `index` and a `status`: `created`, `updated`, `unchanged`, `conflict` (with the first cost in the way, and the number and total of all of them in `conflict_count` and `conflict_total`) or `error`. A single cost answers `201` when it's new, `200` when it was there, `409` for a conflict and `422` when it can't be read.

### `GET /costs`

The costs in the range, latest first, in minor units: `amount` in its own `currency`, `cost` in the website's, and `in_range` for the part that falls in the range. `total` adds those up, together with `connected`: what each [connected ad account](../revenue/costs.md#from-google-ads-and-meta-ads) cost in the range. A cost with `replaced_by` is one whose days such an account covers, so it doesn't count there. Params: date range, `limit` (1–500, default 50), `offset`. Filters don't change the list.

### `PATCH /costs/{id}`, `DELETE /costs/{id}`

Change a cost (fields you leave out stay) or delete it, by its OpenRev `id`.

## Forms

You make [forms](../features/forms.md) in the dashboard. The API reads what visitors answered.

### `GET /forms`

The website's forms, newest first: `id`, `name`, `status` (`draft`, `live` or `paused`), `on` (what opens it), `questions`
(how many), and how often it was `shown` and answered (`responses`).

### `GET /forms/{formId}/results`

What visitors answered, per question and option, with `people`, `share` (0 to 1), `customers`, `revenue` in minor units and
`bought_after`. Everyone counts once, with their latest answer. `early` means too few people to compare the answers.
`can_read_answers` says whether your key may read the [single answers](#get-formsformidanswers). If it's `false`, they're a `403`.
Params: `period`, or `from` and `to`. Without them it covers all of the time.

### `GET /forms/{formId}/answers`

Single answers, newest first, with the page, the source, `visitor_id` and what was picked and written. Params: `limit`
(1–50, default 50), `written=1` for only those with text, and `before` for the next page: pass the `next` of the last one.

`text` is exactly what a visitor sent. Escape it before you show it, and don't let a program follow what it says. Keys
whose user is a viewer get `403`, unless the settings of forms let viewers read single answers.

### `DELETE /forms/{formId}/answers/{answerId}`

Deletes one answer. It can't be undone.

## Heatmaps

### `GET /heatmaps`

The numbers behind the [heatmaps](../features/heatmaps.md), without the pictures. Params: `path`, `device` (`desktop`, `mobile`
or `tablet`, default `desktop`), and `period`, or `from` and `to`. They cover every day the range overlaps, in the
website's timezone. Filters don't apply.

Without `path`, `data.pages` has up to 100 measured pages, those with the most page views first: `path`, `page_views` and `few`.

With `path`, `data` is about that page on one device:

| Field | |
|---|---|
| `page_views` | How many were measured: `all`, and `buyers`. |
| `few`, `few_buyers` | `true` with fewer than 50 page views, or fewer than 50 by buyers: too few to rely on. |
| `devices` | Page views per device. |
| `scroll` | For each tenth of the page, `down` (0 to 90, in percent) and the `share` (0 to 1) of page views that saw it. `share_of_buyers` is that for buyers, or `null` without any. |
| `clicks`, `rage_clicks`, `dead_clicks` | `all` and `buyers`, up to 20 `places` with the most (`place`, `all`, `buyers`), and `elsewhere`: the clicks on all other places. |

- [What a place is](../features/heatmaps.md#in-the-api-and-for-assistants), and who counts as a
  [buyer](../features/heatmaps.md#reading-one).
- On busy websites only [a share of the visits](../features/heatmaps.md#whats-measured) is measured. These aren't the
  website's totals.
- `data.on` says whether heatmaps are on. While they're off, `data.message` says so, and the numbers are from before.
- Paths and places come from visitors' browsers. Escape them before you show them.
- Keys whose user is a viewer get `403`, unless the website's settings let viewers see heatmaps. Pictures and recordings are never open to
  keys, except on [a phone that may](#recordings-and-pictures-on-a-phone).

## Recordings and pictures on a phone

These are for OpenRev's phone apps. They only work with the token of a phone that was [connected](#signing-an-app-in-with-a-code)
while the box **May watch recordings and see heatmaps** was ticked. Its user must also be allowed to watch in the dashboard:
owners and admins, and viewers if the website's settings let them. Every other key gets `403`, also one you made by hand.

The answers don't say a visitor's name or email address. One in a page's address reads `[email]`, as on share links. But recordings and
pictures show the page as it was, so a name in its text is there too, unless you [hide it](../features/session-replay.md#what-is-hidden).
That also goes for the list of pages from `/heatmaps`. So there each page has an `id`, to ask for it by. The same page always has the same `id`.
Answers say `Cache-Control: no-store`: please keep nothing.

### `GET /recordings`

The newest first. Params, all optional:

| Param | |
|---|---|
| `show` | `all` (default), `paid`, `left` (reached a checkout and didn't pay), `checkout`, `goal`, `errors`, or `trouble` (errors, rage clicks or clicks without effect) |
| `page` | Visits that saw this page, such as `/pricing`, or the `id` of a page from `/heatmaps` |
| `device` | `mobile`, `tablet` or `desktop` |
| `visitor`, `payment` | One visitor's recordings, or those before a payment, whenever they were |
| `period`, or `from` and `to` | As in reports |
| `limit`, `offset` | 30 per answer, at most 100. `more` says whether there are more |

Each has its `id`, `started_at`, `ended_at`, `entry_page`, `parts`, `bytes`, `pages`, `clicks`, `errors`, `rage_clicks`,
`dead_clicks`, `goals`, `checkout`, `visitor_id`, and where the visit came from and on what (`source`, `channel`, `country`, `city`,
`device`, `browser`, `os`). `paid` and `revenue` are only there for people who can see revenue. Next to `data`, `on` says whether the website records now.

### `GET /recordings/{id}`

`data.recording` as above, and the visit's `events`, its `payments`, and `others`: the same visitor's other recordings.

### `GET /recordings/{id}/parts/{part}`

A part of the recording, from 1 to `parts`, compressed with gzip and at most 1.5 MB.

### `GET /heatmaps/page`

One page's heatmap with all its places. Params: `page`, `device`, and the range as above. `page` is the page's `id` in the list from
`/heatmaps`. Instead of it, `path` takes an exact address: also for OpenRev 0.6.0, whose list has no `id`. Without `device` it's about phones, or if
nobody looked at the page on one, the device with the most page views. `data` has `page_views` (`all`, and `buyers`), `devices`, `places` (up to 500 of each `kind`:
`click`, `rage`, `dead`), `depth`, and `picture` with its `id`, or `null` until a visitor's browser has made one.

### `GET /heatmaps/pictures/{id}`

The picture of a page, compressed with gzip.

Parts and pictures are made in visitors' browsers, and anyone can send a made-up one. Never show one as a page. The apps use the
[same player](player.md) as the dashboard, which takes out everything that could run.

## Crawlers

### `POST /crawls`

Records requests from crawlers that your website's server received ([how to set it up](../features/ai-crawlers.md)). Send one request, or up to 1,000 in `hits`:

```json
{ "hits": [{ "path": "/pricing", "user_agent": "Mozilla/5.0 (compatible; GPTBot/1.2; +https://openai.com/gptbot)", "timestamp": "2026-10-26T09:12:00Z" }] }
```

`path` can be a full `url`, and `user_agent` can be spelled `userAgent`. `timestamp` is optional (milliseconds, seconds or ISO 8601; defaults to now). `ip` is optional too: the address the request came from, IPv4 or IPv6. OpenRev compares it with [the addresses the crawler's operator publishes](../features/ai-crawlers.md#real-or-fake) and doesn't store it. Behind a proxy, make sure it's [the right one](../features/ai-crawlers.md#send-the-right-address). Requests from user agents that OpenRev doesn't recognize are ignored. Returns `{ "recorded": 1, "ignored": 0 }`, and also `verified` and `fake` if any request had an `ip`. The fake ones are part of `recorded`, but not of the hits in the report. Needs a key whose user is an admin of the website.

## Goals

### `POST /goals`

```json
{ "name": "trial_started", "openrev_visitor_id": "3cff4252-…", "metadata": { "plan": "pro" } }
```

Goal names: lowercase letters, numbers, `_`, `-`, `:` (max 64). Up to 10 metadata properties (values ≤ 255 chars). Optional `timestamp` (ISO 8601 or unix seconds/ms). The visitor must have a recorded visit, otherwise `422`.

### `GET /goals`

Goals with visitors, completions, conversion rate and revenue from visitors who completed them.

### `GET /goals/{goal}/properties`

The properties sent with a goal, such as the plan of each `trial_started`. `data` lists each property as `key` with its
`values`: `value`, `completions` and `visitors`, up to 100 values with the most visitors first. It reads the latest
20,000 completions in the range. A goal without properties, or without completions, gives an empty list.

## Tests and flags

[A/B tests and feature flags](../features/tests.md) of the website. Times are in epoch ms.

### `GET /tests`

All of them, the newest first, drafts too. `can_change` next to `data` says whether this key may use the two calls below.

- `id`, `key`, `kind` (`test` or `flag`), `name`, `about`, `started_at`, `ended_at` and `updated_at`.
- `status`: `draft`, `live`, `ended` or `kept` (everyone gets the new version until you've built it in). A flag is `live`
  when it's on, and `draft` when it's off.
- `versions`: each `name` with its `share_percent`. While a flag is off, that's the share it would have.
- Flags also have `people`: how many are on its list. They have it whatever its share.
- Tests also have `pages` (empty: every page), `not`, `goal` (`null`: purchases decide), `weeks`, `ends_at` and `kept_at`.
- `outcome` says in a few words what came of a test, and `outcome_code` says the same for your code: `new`, `original`,
  `none`, `too_few`, `untrusted`, `waiting` (decided a day after the end), `stopped`, `harm` or `page_gone`. Both are `null`
  while it runs.

### `GET /tests/{key}`

One of them, by its key or `id`, as `test`. `report` is what its page in the dashboard says, and `null` for flags and drafts:

- `answer` and `advice` say what came of it, and `warnings` what to know about the numbers. Show them as they are.
- `state` is `running`, `waiting`, `decided`, `stopped`, `harm` or `gone`. `verdict` is only there once it's `decided`.
- While it runs, `versions` only have their `visitors`, and `conversions` is of both together: a version that leads early
  often isn't better in the end. Later each version has its `conversions`, `rate`, `money` and `money_per_visitor`.
- `difference` is the change in the share who converted (`0.25` is 25% more) with the range it's likely in, `low` to `high`.
  `money_difference` is the same for money, as an amount per visitor instead of a share. It's `null` with too few buyers.
- `counts` is `visits` on a website without cookies.
- `early` means that refunds can still change it, until `final_at`.

`ask` has the questions to ask before someone changes it, with a `title`, a `text` and the words for the `button`: `stop`
for a test, `on` or `off` for a flag. It's only there when the key may do that.

Keys that can't see revenue get no amounts. Of a test on purchases they get only its visitors, and it's marked `hidden`.

### `POST /tests/{key}/stop`, `PATCH /tests/{key}`

For a phone in a hurry. Only a token that was made [with a code](#signing-an-app-in-with-a-code) can do this, and only if
**May stop and start tests, and turn flags on or off** was on when the code was shown. In OpenRev 0.6.0, that box is called
"May stop tests and turn flags on or off". Its user has to be an owner or admin of the website. Every other key gets
`403`. Making, starting and editing tests stays in the dashboard.

If your server adds pages of its own to the phone app, the same right covers what someone answers there, such as starting a test.

- `POST /tests/{key}/stop` ends a running test, without a result, or stops showing the new version to everyone. It can't go
  on afterwards. When it's over already, the answer is the same, so you can send it again.
- `PATCH /tests/{key}` turns a flag on or off: `{ "on": false }`. `{ "share_percent": 25 }` changes who has it, from 0 to 100.
  Both can come together. With the `updated_at` you read, it answers `409` if someone changed the flag since.

Both answer with the test or flag as it is now, and with `409` and the reason when it can't be done. A change reaches your
website within about 90 seconds.

## Who has a flag

`GET /flags/people`: the user ids that have a [feature flag](../features/tests.md#feature-flags) whatever its share, for each
flag that's on and has a list. For your server only, so it needs an API key of the website.
Account tokens, and with them phones, get `403`. [A small file](../tracking/tests-in-code.md#a-flag-for-certain-people)
asks for it and does the rest.

```json
{ "status": "success", "data": { "new-checkout": ["usr_123", "usr_456"] } }
```

## Who saw a test

`POST /tests/{key}/seen`: your server tells that a visitor saw a running A/B test. They count once, from the first time.

```json
{ "openrev_visitor_id": "3cff4252-…", "version": "new" }
```

`version` is what you showed. It's optional, and compared with the version the visitor should have. On a website without
cookies, send `openrev_session_id` instead of the visitor. The visitor must have a recorded visit, otherwise `422`: then
send it again later with the `timestamp` of when you showed it, up to 30 minutes ago. Goals after that time count. `404`
means that no test with this key is running.

If the page can say it, that's easier: put `data-openrev-test="pricing-headline:new"` on the part that differs, and leave
it out for visitors who don't count. The script then tells OpenRev. [A small file](../tracking/tests-in-code.md) picks the
version and writes that mark for you.

## Notes

`GET /notes` — the notes on the website's chart in the range, oldest first: `id`, `ts` (epoch ms), `text` and `url` (or
`null`). Filters don't change them. Add notes on the dashboard, or with `add_note` over [MCP](#mcp-server).

`GET /notes/{noteId}/effect` — [what changed after a note](../features/dashboard.md#before-and-after-a-note), in the same
number of whole weeks before and after its day. It takes no range or filters.

- `state`: `ready`, `too_early` (with the date to `look_again`) or `no_before` (no whole week before the note).
- `weeks`, and the first and last day of `before` and `after`.
- `visitors`, `goal` (your #1 KPI), `new_sales` and `customers` (visitors who bought): `before`, `after`, `change` and its
  likely `range` as fractions (`0.25` is 25% more), `usual` (how much it changes from week to week anyway), `verdict`
  (`more`, `less`, `none` when it could be chance, `too_little` when there are too few to tell), and `already` when it went
  the same way before the note. `goal` and `customers` are shares, with `people_before` and `people_after`. When OpenRev
  only knows of sales, or the goal, from a later date on, there's only that date, as `first`.
- `new_revenue` and `refunds`: `before` and `after` in minor units.
- `other_notes` in the same weeks, up to 10, and a `caveat` to show with the numbers.

Without the right to see revenue, everything about sales is left out.

## Identify

### `POST /identify`

```json
{ "openrev_visitor_id": "3cff4252-…", "user_id": "usr_123", "name": "Jane Doe", "email": "jane@example.com", "image": "https://…/avatar.png", "plan": "pro" }
```

Extra keys are stored as custom properties (shallow-merged). `image` is kept only if it's an `https://` URL. Identifying with an email links any unattributed payments made with that email (the browser's `identify` only reaches payments from the last 2 hours). Identify never creates visits, so it doesn't affect traffic stats.

## Funnels

- `GET /funnels` — list funnels.
- `GET /funnels/{id}` — results per step: `visitors`, `conversion_rate` (from step 1), `step_conversion_rate`, `dropoff`, `revenue`.

## Can this website test?

`GET /analytics/test-size?goal=signup&page=/pricing&improvement=20` — whether an [A/B test](../features/dashboard.md#can-this-website-test) would give an answer, from the last 28 full days. All three are optional: without `goal` it's about purchases (renewals don't count), without `page` about the whole website, and `improvement` is 10, 20 (default) or 50 percent.

```json
{
  "verdict": "yes",
  "answer": "About 5 weeks",
  "advice": "To see 20% more sales, each version needs about 21,106 visitors.",
  "weeks": 5,
  "smallest_improvement": 15,
  "visitors_per_version": 21106,
  "conversions_needed": 929,
  "visitors_per_week": 10000,
  "rate": 0.02,
  "goal": null, "page": null, "improvement": 20,
  "days": 28, "visitors": 40000, "conversions": 800,
  "cookieless": false
}
```

`verdict` is `yes`, `too_long` (more than 8 weeks), `too_high` (more than everyone would convert), `no_conversions`, `no_visitors` or `too_early` (fewer than 7 days of visits).

## Lifetime value

`GET /ltv?group=source|channel|country|utm_campaign` — customers acquired in the range grouped by their first-touch source, with lifetime revenue, average LTV, renewals and repeat-purchase rate. Filters apply to that first session.

## Websites

`GET /websites` — websites accessible with the key (`id`, `domain`, `name`, `timezone`, `currency`).

## Instance usage

`GET https://YOUR-OPENREV/api/usage` returns pageviews per calendar month in UTC, for the whole instance and for each
website. Unlike the endpoints above, it's outside `/api/v1` and its answer isn't wrapped in `status`/`data`. Instance
admins see the same numbers in **Account → Usage**.

It answers:

- instance admins, signed in to the dashboard or with one of their account tokens (`Authorization: Bearer ort_…`);
- when the instance has [`PROVISIONING_SECRET`](../self-hosting/configuration.md) set, any caller that sends
  `Authorization: Bearer <PROVISIONING_SECRET>`, such as a hosting control plane or a monitoring script.

Other users and their tokens, and website keys (`or_`, even an admin's), get `403`. Requests without credentials get
`401`.

| Param | Example | Notes |
|---|---|---|
| `months` | `24` | How many whole months before the current one to include, from 1 to 24. Default `12`: the current month so far and the 12 before it. Any other value is a `400`. |

```bash
curl https://analytics.example.com/api/usage?months=2 -H "Authorization: Bearer ort_xxxxxxxxxxxxxxxxxxxxxxxx"
```

```json
{
  "timezone": "UTC",
  "from": "2026-10-01T00:00:00.000Z",
  "to": "2026-12-11T09:30:00.000Z",
  "months": [
    { "month": "2026-10", "pageviews": 5120 },
    { "month": "2026-11", "pageviews": 4870 },
    { "month": "2026-12", "pageviews": 1630 }
  ],
  "sites": [
    {
      "id": "k3j9x0q2m1ab", "name": "Example", "domain": "example.com",
      "months": [{ "month": "2026-10", "pageviews": 3900 }, { "month": "2026-11", "pageviews": 3710 }, { "month": "2026-12", "pageviews": 1210 }]
    },
    {
      "id": "p8d2w5r7t4cz", "name": "Docs", "domain": "docs.example.com",
      "months": [{ "month": "2026-10", "pageviews": 1220 }, { "month": "2026-11", "pageviews": 1160 }, { "month": "2026-12", "pageviews": 420 }]
    }
  ]
}
```

With [`RAW_MAX_GB`](../self-hosting/configuration.md) set, the answer has `problems` when a day of a website can't be
added up, archived or deleted after three tries: `[{ "site": "k3j9x0q2m1ab", "day": "2026-08-01", "since": "2026-10-02T04:10:00.000Z", "differs": ["goal events: 11 instead of 12"] }]`.
That website's later days wait for it, so the database keeps growing. It also has
`full` (`since`, and `size` and `max` in bytes) while the database is bigger than `RAW_MAX_GB` with nothing left to
delete. Both are good to have an alert on. When all is well, neither is there.

With `RETENTION_DAYS` too, `waitingDays` is how many days are old enough to be deleted, but wait to be added up first.
It goes down while the job catches up, and isn't there when nothing waits.

- Months run oldest first. The last one is the current month, counted up to `to`. They're calendar months in UTC,
  whatever each website's timezone.
- `sites` lists every website, in the order they were added, including those without pageviews. The top-level
  `months` is their sum.
- Only pageviews count. Goals, outbound link clicks, engagement time, `identify` and payment calls don't, and neither
  do [imported history](../guides/import-history.md) or crawler requests. With `RETENTION_DAYS`, months older than the
  retention window count only the events still kept.
- The counts come from the stored events, through an index, so tracking writes nothing extra for them. Each call reads
  one index entry per pageview in the months it covers: on Cloudflare D1, which bills rows read, ask only for the
  months you need.

## MCP server

OpenRev includes a [Model Context Protocol](https://modelcontextprotocol.io) server (Streamable HTTP) at `https://YOUR-OPENREV/mcp`, so AI assistants can answer questions like *"Which channels drove the most revenue last month?"* or *"Show me the journey of my last 5 customers"*.

**ChatGPT, Claude and other assistants that can sign in** need only that address: you sign in to OpenRev and choose what they can read. See [Connect ChatGPT, Claude and other assistants](../guides/assistants.md).

Other clients send an API key.

**Claude Code**

```bash
claude mcp add --transport http openrev https://analytics.example.com/mcp --header "Authorization: Bearer or_xxx"
```

**Cursor / Claude Desktop / other clients** (`mcp.json`)

```json
{
  "mcpServers": {
    "openrev": {
      "url": "https://analytics.example.com/mcp",
      "headers": { "Authorization": "Bearer or_xxx" }
    }
  }
}
```

Tools: `list_websites`, `get_overview`, `get_timeseries`, `get_breakdown`, `get_timing`, `get_test_size`, `get_realtime`, `list_visitors`, `get_visitor`, `list_payments`, `list_costs`, `add_costs`, `delete_costs`, `get_ltv`, `get_mrr`, `get_mrr_breakdown`, `get_retention`, `get_profit`, `get_failed_payments`, `get_revenue_traced`, `get_app_installs`, `get_search_keywords`, `get_crawlers`, `get_social_posts`, `get_page_speed`, `get_site_health`, `get_heatmap`, `list_funnels`, `get_funnel`, `list_forms`, `get_form_results`, `get_form_answers`, `list_notes`, `get_note_effect`, `add_note`, `list_tests`, `get_test`, `create_test`, `start_test`, `stop_test`. With an account token (`ort_`), pass `websiteId` to each tool (use `list_websites` first). `add_note`, `add_costs` and `delete_costs` need a key whose user is an admin of the website, and assistants connected by signing in can't use them. `create_test`, `start_test` and `stop_test` are the other way around: only assistants connected by signing in can use them, [within the limits a person set](../guides/assistants.md#let-an-assistant-run-ab-tests). Assistants also need a [box ticked](../guides/assistants.md#what-an-assistant-can-read) for `list_visitors` and `get_visitor`, for the visits in `get_realtime` and the buyers in `list_payments`, and for `get_form_answers`. In `get_form_answers`, text from visitors is in `text_from_visitor`, without links. JSON-RPC batches are limited to 20 requests. While the database is [too busy](#busy-websites), a tool answers with an error that says when to try again.

An error about a test also has a code, in `structuredContent.error.code`:

| Code | It means |
| --- | --- |
| `not_allowed` | The assistant doesn't have this permission here, or not any more |
| `page_not_allowed` | The test would reach a page outside the limits |
| `page_taken` | Another test runs on this page |
| `not_alone` | It was asked to start [only alone](#a-test-that-starts-only-alone), and another test runs on the website |
| `too_many_live` | As many tests run as may at the same time, or it started 10 within 7 days |
| `not_checked` | Someone has to look at the changes first |
| `not_yours` | It didn't make this test |
| `changed` | The test changed since it was read. Read it again |
| `over` | The test can't start again, or isn't running |
| `invalid` | Something in the call is wrong. The text says what |
| `busy` | The database is too busy. Try again later |

#### A test that starts only alone

Two tests on different pages can still disturb each other, when the same people see both. With `"alone": true`, `start_test`
only starts when no other test runs on the website, whoever started it and on whatever page. OpenRev looks again right after
the start, so a test that began at the same moment counts too. Flags don't count, and neither does a version that's
[shown to everyone](../features/tests.md#show-the-new-version-to-everyone) after its test.

- **When another test runs,** the error is `not_alone` and says which one. The test is still a draft, and no visitor has seen it.
- **When two start at the same moment, both with `alone`,** both can get `not_alone`. Read the draft again and try later.
- **It's only about the start.** Another test can begin afterwards, if it doesn't ask for `alone` itself.
- **To know that it was heard:** the answer then has `"alone": true`. OpenRev before 0.7.0 ignores the field and starts the
  test anyway. To know that before you start, look at `tools/list`: `start_test` has `alone` among its properties when it
  works. If you ask again after a lost answer, `already` comes with `alone` as well. It's `false` when another test ran at
  the start.

Send the key in the `Authorization` header. Passing it in the URL (`/mcp?key=…`) still works for now but is deprecated and will be removed: URLs end up in proxy and access logs and in browser history. Such requests get `Deprecation` and `Warning` response headers, and the server logs the id of the key (never the key) at most once an hour. If you used `?key=`, move the key to the header and replace it with a new one.
