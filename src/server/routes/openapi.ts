import { VERSION } from "../context";
import { AI_PAGE_SORTS } from "../services/ai-pages";
import { MATCH_METHODS, MATCH_REASONS } from "../services/match";
import { costPaths } from "./costs";

/** Every route of a website takes this: an account token isn't tied to one. */
const websiteId = { name: "websiteId", in: "query", schema: { type: "string" }, description: "Required when using an account token (ort_...)." };

const rangeParams = [
  { name: "period", in: "query", schema: { type: "string", enum: ["today", "yesterday", "24h", "7d", "30d", "90d", "wtd", "mtd", "ytd", "12m", "all"] }, description: "Preset date range (default 7d)." },
  { name: "from", in: "query", schema: { type: "string", format: "date" }, description: "Custom range start (YYYY-MM-DD), use with `to`." },
  { name: "to", in: "query", schema: { type: "string", format: "date" }, description: "Custom range end (inclusive)." },
  { name: "timezone", in: "query", schema: { type: "string" }, description: "IANA timezone, defaults to the website timezone." },
  { name: "filters", in: "query", schema: { type: "string" }, description: 'JSON array, e.g. [{"dim":"country","op":"is","values":["US"]}]. Ops: is, is_not, contains, not_contains.' },
  {
    name: "attribution",
    in: "query",
    schema: { type: "string", enum: ["last_non_direct", "last_touch", "first_touch"] },
    description: "Which visit gets a payment's revenue. Defaults to the website's setting.",
  },
  websiteId,
  {
    name: "imported",
    in: "query",
    schema: { type: "boolean" },
    description: "Include history imported from Plausible or Google Analytics (default true; always left out when filters are set).",
  },
];

/** A list that comes in pages. */
const pageParams = [
  { name: "limit", in: "query", schema: { type: "integer", minimum: 1, maximum: 200, default: 50 } },
  { name: "offset", in: "query", schema: { type: "integer", minimum: 0, default: 0 } },
];

const ok = (description: string) => ({ 200: { description, content: { "application/json": { schema: { $ref: "#/components/schemas/Envelope" } } } } });

const file = { 200: { description: "The file", content: { "application/octet-stream": { schema: { type: "string", format: "binary" } } } }, 403: { description: "This key may not" }, 404: { description: "It was deleted" } };

export function openApiSpec(base: string) {
  return {
    openapi: "3.1.0",
    info: {
      title: "OpenRev API",
      version: VERSION,
      description:
        "Query analytics, visitors and revenue, and send server-side payments, goals and identities. Authenticate with `Authorization: Bearer <key>` using a website key (`or_...`) or an account token (`ort_...` + `websiteId`). Keys follow their user's \"Can see revenue\" on each website: without it, revenue fields are left out and the payments, costs, LTV and MRR endpoints answer 403. While the database is too busy, any request can get a 503 with `Retry-After` (seconds). Reports of a website with a lot of visits on Cloudflare D1 have `Server-Timing: db;dur=<milliseconds the database worked>`: then send at most two at a time, and once they add up to more than 2,000, rest twice as long before the next one.",
    },
    servers: [{ url: `${base}/api/v1` }],
    security: [{ bearer: [] }],
    components: {
      securitySchemes: { bearer: { type: "http", scheme: "bearer" } },
      schemas: {
        Range: {
          type: "object",
          description: "What a report covers.",
          properties: {
            period: { type: "string" },
            from: { type: "integer", description: "Epoch milliseconds." },
            to: { type: "integer", description: "Epoch milliseconds, exclusive." },
            fromDate: { type: "string", format: "date" },
            toDate: { type: "string", format: "date" },
            interval: { type: "string", enum: ["hour", "day", "week", "month"] },
            timezone: { type: "string" },
            estimated: { type: "boolean", description: "`true`: visitors are an estimate, counted from daily totals. Other numbers are exact. Left out otherwise." },
            limitedFrom: {
              type: "string",
              format: "date",
              description: "The report only covers visits from this date on: of the days before, only daily totals are kept, and this report (or its filters) needs the visits. Left out when it covers the whole range.",
            },
          },
        },
        Envelope: {
          type: "object",
          properties: { status: { type: "string", enum: ["success", "error"] }, data: {}, range: { $ref: "#/components/schemas/Range" }, error: { type: "object", properties: { code: { type: "integer" }, message: { type: "string" } } } },
        },
        PaymentInput: {
          type: "object",
          required: ["amount", "transaction_id"],
          properties: {
            amount: { type: "number", description: "Amount in major units, e.g. 29.99" },
            currency: { type: "string", example: "USD", description: "ISO 4217 code. Defaults to the website's currency." },
            transaction_id: { type: "string", description: "Unique id from your payment system (idempotency key)." },
            openrev_visitor_id: { type: "string", description: "Value of the openrev_visitor_id cookie. `visitor_id` and `datafast_visitor_id` are accepted too." },
            openrev_session_id: { type: "string" },
            email: { type: "string" },
            name: { type: "string" },
            customer_id: { type: "string" },
            renewal: { type: "boolean" },
            subscription_id: { type: "string", description: "Groups a subscription's payments (used for MRR)" },
            interval: { type: "string", description: "Billing interval: day, week, month or year (monthly, annually, quarterly… accepted)" },
            interval_count: { type: "integer", minimum: 1, description: "Intervals per payment, default 1; at most 3 years in all" },
            refunded: { type: "boolean", description: "`true` for a refund: `amount` is what was paid back." },
            related_transaction_id: { type: "string", description: "For a refund: the `transaction_id` of the payment, so that the refund counts for the same visit." },
            timestamp: { type: "string", description: "ISO 8601 or unix timestamp; defaults to now." },
            description: { type: "string" },
            provider: { type: "string", description: "Label for the payment source (default `api`)." },
          },
        },
        GoalInput: {
          type: "object",
          required: ["name", "openrev_visitor_id"],
          properties: { name: { type: "string" }, openrev_visitor_id: { type: "string" }, metadata: { type: "object", additionalProperties: { type: "string" } }, timestamp: { type: "string", description: "ISO 8601 or unix timestamp; defaults to now." } },
        },
        IdentifyInput: {
          type: "object",
          description: "Needs `user_id` or `email`.",
          required: ["openrev_visitor_id"],
          anyOf: [{ required: ["user_id"] }, { required: ["email"] }],
          properties: { openrev_visitor_id: { type: "string" }, user_id: { type: "string" }, name: { type: "string" }, email: { type: "string" }, image: { type: "string" } },
          additionalProperties: { type: "string" },
        },
      },
    },
    paths: {
      "/websites": { get: { summary: "List websites accessible with this key", responses: ok("Websites") } },
      "/account": {
        get: {
          summary: "Whose account token this is",
          description:
            "`id` is the person's id in this OpenRev. `external_id` is the id that the sign-in proxy gave for them (`sub`), and `null` for someone who never came through one. `rights` lists what the token may do beyond reading reports, where its user's role allows it: `tests` for stopping tests and turning flags on or off. Only phones have any. There's no name and no email. Website keys get a 403.",
          responses: { ...ok("The token's owner"), 403: { description: "A website key, which belongs to no person" } },
        },
      },
      "/pair": {
        post: {
          summary: "Exchange a one-time code from the dashboard (Account → Phone app) for an account token. Needs no key.",
          security: [],
          requestBody: {
            required: true,
            content: { "application/json": { schema: { type: "object", required: ["code"], properties: { code: { type: "string" }, device: { type: "string", description: "Name of the new token" } } } } },
          },
          responses: { 201: { description: "The new account token, in `data.token`. `data.rights` lists what it may do beyond reading reports, such as `tests` or `recordings`" }, 400: { description: "The code is wrong, used or older than 10 minutes" } },
        },
        delete: { summary: "Delete the account token that makes this call (signs a phone out)", responses: ok("Deleted") },
      },
      "/analytics/overview": {
        get: {
          summary: "Visitors, revenue, conversion rate, bounce rate... with previous-period comparison",
          parameters: [
            ...rangeParams,
            {
              name: "compare",
              in: "query",
              schema: { type: "string", enum: ["0", "elapsed"] },
              description: "`0` leaves the previous period out. `elapsed` compares a period that isn't over with the same part of the previous one, returned in `previous_range`.",
            },
          ],
          responses: ok("Overview metrics"),
        },
      },
      "/analytics/timeseries": {
        get: {
          summary: "Metrics over time",
          parameters: [...rangeParams, { name: "interval", in: "query", schema: { type: "string", enum: ["hour", "day", "week", "month"] } }],
          responses: ok("Time series"),
        },
      },
      "/analytics/mrr": {
        get: {
          summary: "Monthly recurring revenue over time: MRR, ARR, subscribers, new/expansion/reactivation/contraction/churn MRR and churn rates",
          parameters: [...rangeParams, { name: "interval", in: "query", schema: { type: "string", enum: ["hour", "day", "week", "month"] } }],
          responses: ok("MRR report"),
        },
      },
      "/analytics/mrr/breakdown": {
        get: {
          summary: "Current MRR, new MRR and churned MRR by the channel, source, campaign or country that brought each subscription in",
          parameters: [...rangeParams, { name: "group", in: "query", schema: { type: "string", enum: ["channel", "source", "utm_campaign", "country"] } }],
          responses: ok("MRR by acquisition source"),
        },
      },
      "/analytics/retention": {
        get: {
          summary:
            "How many customers of each channel, source or campaign still pay 1, 2, 3, 6 and 12 months after their first subscription payment, and whether they paid back what they cost. `share` is `still_paying` ÷ `asked`, and null with fewer than `min_asked` people. `not_asked_yet` (such as a yearly plan in month 3) and `too_early` are in neither, and `canceled` says how many of `not_asked_yet` have canceled already. The period, all time by default, says when the customers first paid.",
          parameters: [
            { ...rangeParams[0], description: "When the customers first paid (default all). They are followed up to today." },
            ...rangeParams.slice(1),
            { name: "group", in: "query", schema: { type: "string", enum: ["channel", "source", "utm_campaign"], default: "channel" } },
            { name: "limit", in: "query", schema: { type: "integer", default: 50, maximum: 1000 } },
          ],
          responses: ok("Rows, with everyone in `total`"),
        },
      },
      "/analytics/profit": {
        get: {
          summary:
            "Costs next to the revenue they brought in, by channel, source or campaign: profit, return (`roas`, and `new_roas` without renewals), cost per new customer and payback. Amounts are in minor units. Rows of connected ad accounts can have `app_installs`: installs, cost per install and what those people have paid since.",
          parameters: [
            ...rangeParams,
            { name: "group", in: "query", schema: { type: "string", enum: ["channel", "source", "utm_campaign", "ad_group", "ad"], default: "channel" }, description: "`ad_group` (at Meta: ad set) and `ad` are only for connected ad accounts." },
            { name: "limit", in: "query", schema: { type: "integer", default: 50, maximum: 1000 } },
          ],
          responses: ok("Rows, with their totals in `totals`"),
        },
      },
      "/analytics/failed-payments": {
        get: {
          summary: "Failed payments and refunds, by channel, source or campaign",
          description:
            "People with a bill that failed and wasn't paid within an hour (`bill_people`), how many paid since (`bill_paid_later`), how many of those whose bill failed at least 14 days ago (`bill_people_14d`) paid within 14 days (`bill_paid_14d`, the one to compare periods with), who still owes one (`open_people`, `open_amount`), and apart from those, people whose first purchase failed (`first_people`, `first_paid_later`). The most common reason of each (`bill_reason`, `first_reason`), and `refunds` as a share of `sales` (`refunded_share`, which is above 1 when older sales were refunded, and null without sales), with how many refunds there were (`refund_count`). `total` has everyone, and `reasons` why. Amounts are in minor units and no part of revenue. `above_limit` counts failed first purchases above 200 a day, which are in no other number. It ignores filters.",
          parameters: [
            ...rangeParams,
            { name: "group", in: "query", schema: { type: "string", enum: ["channel", "source", "utm_campaign"], default: "channel" } },
            { name: "limit", in: "query", schema: { type: "integer", default: 50, maximum: 1000 } },
          ],
          responses: ok("Rows, with their totals in `total`"),
        },
      },
      "/analytics/timing": {
        get: {
          summary: "Visitors and purchases by weekday and hour, and new against returning visitors",
          description:
            "Hours are in the website's timezone. Each grid has 24 numbers per weekday, `times` says how often each hour was in the range, and `enough` is false while it's too early to read a pattern.",
          parameters: rangeParams,
          responses: ok("New and returning visitors, and the grids"),
        },
      },
      "/analytics/test-size": {
        get: {
          summary: "Whether an A/B test would give an answer, and after how many weeks",
          description:
            "From the last 28 full days, or fewer if the first visit was later (`days`). Two versions with half of the visitors each, 95% confidence, 80% chance to find the improvement. `verdict` is `yes`, `too_long` (more than 8 weeks; `weeks` still says how many), `too_high` (more than everyone would convert), `no_conversions`, `no_visitors` or `too_early` (fewer than 7 days). `answer` and `advice` say it in words. `smallest_improvement` is the smallest one, in whole percent, that shows within 8 weeks: null when not even 100 does. With `cookieless`, someone who comes back counts as a new visitor each day. Purchases answer 403 to keys that can't see revenue.",
          parameters: [
            websiteId,
            { name: "goal", in: "query", schema: { type: "string" }, description: "A goal's name. Without it, a purchase: a one-time payment or the first of a subscription, never a renewal." },
            { name: "page", in: "query", schema: { type: "string" }, description: "The page the change is on, such as `/pricing`: only visitors who saw it count, and those who bought or reached the goal afterwards." },
            { name: "improvement", in: "query", schema: { type: "integer", enum: [10, 20, 50], default: 20 }, description: "Percent more conversions the new version should bring." },
          ],
          responses: ok("The answer, and the numbers behind it"),
        },
      },
      "/analytics/traced": {
        get: {
          summary: "Revenue traced: how much of the revenue is credited to a visit, and why the rest isn't",
          description:
            "Covers first payments and renewals, not refunds. `rate` (0 to 1, null without revenue) leaves out the sales in `left_out`: `before_openrev` (made before the first visit OpenRev saw, or renewals of subscriptions that started before it), `outside_website` (an invoice, a point of sale, an order made by hand), `set_by_hand` (the owner named the source or picked the visit) and `not_checked` (older payments OpenRev hasn't looked at yet). `reasons` lists what isn't traced per `match_reason` and provider, in the dashboard's words too: `label` (short), `why` (what happened) and `fix` (what to do about the next sales). `guide` is the address of the page that says more, or `null`. Show these, as new reasons can come. Filters don't apply.",
          parameters: rangeParams,
          responses: ok("Revenue traced"),
        },
      },
      "/analytics/installs": {
        get: {
          summary: "App installs by where they came from, and the revenue from those people since",
          description:
            "`rows` has one entry per source and campaign (or `group`), with `installs`, of which `clicks` and `views` of an ad, `reinstalls`, `revenue` to date and paying `customers`. `basis` says what the source rests on: `play` (Google Play's install referrer), `meta` (Meta's encrypted part of it), `meta_sealed` (the same, without a key that opens it), `apple_ads` (Apple's answer), `website` (the visit whose link carried the visitor into the app) or `none`. `apple_totals` are Apple's own anonymous totals, which can't be matched with the installs: don't add them up. Filters don't apply.",
          parameters: [...rangeParams, { name: "group", in: "query", schema: { type: "string", enum: ["campaign", "ad_group", "ad"] } }],
          responses: ok("App installs"),
        },
      },
      "/analytics/search-keywords": {
        get: {
          summary: "Google Search Console keywords: clicks, impressions, CTR, position, top landing page and estimated revenue",
          description:
            "With `page`, only the keywords that led to that landing page. Next to `totals` there's then `previous` (the same page in the period before, or null without enough data) and `position_changed`: true when its position changed so much that the click rate (`ctr`) changes by that alone. Google leaves out rare search terms, so the totals can be lower than in Search Console. Filters don't apply.",
          parameters: [
            ...rangeParams,
            { name: "page", in: "query", schema: { type: "string" }, description: "One landing page, as a path (`/pricing`) or a whole address." },
            { name: "sort", in: "query", schema: { type: "string", enum: ["clicks", "revenue", "impressions"] } },
            { name: "limit", in: "query", schema: { type: "integer", minimum: 1, maximum: 1000 } },
          ],
          responses: ok("Search keywords"),
        },
      },
      "/analytics/crawlers": {
        get: {
          summary: "Crawler hits (AI training, AI search, AI assistants, search engines) per crawler and page, with visitors and revenue from AI assistants (without clicks on ChatGPT ads), and all of it per page",
          parameters: [
            ...rangeParams,
            { name: "category", in: "query", schema: { type: "string", enum: ["ai_training", "ai_search", "ai_user", "search"] } },
            { name: "page_sort", in: "query", description: "What `ai_pages` is sorted by, most first", schema: { type: "string", enum: [...AI_PAGE_SORTS], default: "reads" } },
            { name: "unvisited", in: "query", description: "1: only pages that AI read and that no visitor from AI started on", schema: { type: "string", enum: ["1"] } },
            { name: "limit", in: "query", description: "Rows of `ai_pages`", schema: { type: "integer", default: 50, maximum: 500 } },
          ],
          responses: ok("Crawler report"),
        },
      },
      "/analytics/social": {
        get: {
          summary: "Posts on X and Hacker News that mention or link to the website, with the visits and revenue credited to each, and link-in-bio profiles",
          parameters: [
            ...rangeParams,
            { name: "platform", in: "query", schema: { type: "string", enum: ["x", "hn"] } },
            { name: "limit", in: "query", schema: { type: "integer", default: 100, maximum: 500 } },
          ],
          responses: ok("Social report"),
        },
      },
      "/analytics/speed": {
        get: {
          summary: "Page speed from real visitors (Core Web Vitals) per page, device, country and browser, the pages to fix first, and conversions of fast and slow visits",
          parameters: [
            ...rangeParams,
            { name: "device", in: "query", schema: { type: "string", enum: ["desktop", "mobile", "tablet"] } },
            { name: "limit", in: "query", schema: { type: "integer", default: 100, maximum: 500 } },
          ],
          responses: ok("Page speed report"),
        },
      },
      "/analytics/health": { get: { summary: "What's wrong with the website now, worst first, with what to do about it, and what ended in the last 30 days", parameters: [websiteId], responses: ok("Site Health") } },
      "/analytics/realtime": { get: { summary: "Visitors online now, live sessions, recent events and payments", description: "Sessions, `recent_events` and `recent_payments` have the `source` and `channel` of their visit. The channel tells an ad from a free visit of the same source, such as `Paid Search` and `Organic Search` for Google.", parameters: [websiteId], responses: ok("Realtime") } },
      "/analytics/breakdowns/{dimension}": {
        get: {
          summary: "Visitors and revenue broken down by a dimension",
          parameters: [
            {
              name: "dimension",
              in: "path",
              required: true,
              schema: {
                type: "string",
                enum: ["channel", "source", "referrer", "utm_source", "utm_medium", "utm_campaign", "utm_term", "utm_content", "ref", "page", "entry_page", "exit_page", "hostname", "outbound", "country", "region", "city", "device", "browser", "os", "goal"],
              },
            },
            { name: "limit", in: "query", schema: { type: "integer", default: 50 } },
            { name: "sort", in: "query", schema: { type: "string", enum: ["visitors", "revenue", "conversion_rate", "completions"] } },
            ...rangeParams,
          ],
          responses: ok("Breakdown rows. Pages with one goal as a filter also have `goal_visitors`: people who reached it in the range and had seen the page in the 30 days before, in any visit. `cookieless` then says whether that number is too low, because people who come back on another day count as new."),
        },
      },
      "/visitors": {
        get: {
          summary: "Visitors in the range (with identity, first source and revenue)",
          parameters: [...rangeParams, { name: "search", in: "query", schema: { type: "string" } }, { name: "customers", in: "query", schema: { type: "boolean" } }, { name: "goal", in: "query", schema: { type: "string" } }, ...pageParams],
          responses: ok("Visitors"),
        },
      },
      "/visitors/{visitorId}": { get: { summary: "Visitor profile and full journey", parameters: [{ name: "visitorId", in: "path", required: true, schema: { type: "string" } }, websiteId], responses: ok("Profile") } },
      "/erase": {
        post: {
          summary: "Erase a person: deletes their visits, events, identity, recordings and answers to forms. Their payments stay, without a name. Can't be undone.",
          parameters: [websiteId],
          requestBody: {
            required: true,
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  description: "One of visitor_id, email or user_id.",
                  properties: {
                    visitor_id: { type: "string" },
                    email: { type: "string" },
                    user_id: { type: "string" },
                    related: { type: "boolean", description: "Also visitors and payments with the same email or user id (default true)." },
                    preview: { type: "boolean", description: "Only count what would go (default false)." },
                    also: {
                      type: "object",
                      description: "From the answer's `others`: what turned out to be the same person. Up to 10 of each.",
                      properties: Object.fromEntries(["visitor_ids", "emails", "user_ids"].map((key) => [key, { type: "array", maxItems: 10, items: { type: "string" } }])),
                    },
                    confirm_many: { type: "boolean", description: "Erase although so many share the email or user id that it may be a placeholder (`many` in the answer; 409 otherwise)." },
                  },
                },
              },
            },
          },
          responses: ok("What was erased"),
        },
      },
      "/payments": {
        get: {
          summary: "Payments in the range with attribution",
          description: `\`match_method\` says how a payment found its visitor (${MATCH_METHODS.join(", ")}), and \`match_reason\` why it isn't credited to a visit (${MATCH_REASONS.join(", ")}). Both are null for a payment that hasn't been looked at yet. \`match_set_by\` is set when the owner said where it came from: the id of the payment they said it about.`,
          parameters: [...rangeParams, ...pageParams],
          responses: ok("Payments"),
        },
        post: {
          summary: "Record a payment (any payment provider)",
          parameters: [websiteId],
          requestBody: { required: true, content: { "application/json": { schema: { $ref: "#/components/schemas/PaymentInput" } } } },
          responses: { 201: { description: "Created" }, 200: { description: "Already recorded (idempotent)" } },
        },
      },
      "/payments/{id}": { delete: { summary: "Delete a payment by id or transaction id", parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }, websiteId], responses: ok("Deleted") } },
      ...costPaths(rangeParams, websiteId, ok),
      "/forms": { get: { summary: "List the website's forms, with how often each was shown and answered", description: "`hidden` is true for a form that only buyers see, when the key can't see revenue: it then has no numbers.", parameters: [websiteId], responses: ok("Forms") } },
      "/forms/{formId}/results": {
        get: {
          summary: "What visitors answered, per question and option, with the customers and revenue behind each",
          description: "Everyone counts once, with their latest answer. Covers all of the time unless a period is given. `share` is 0 to 1. `hidden`: only buyers see this form and the key can't see revenue, so there are only shares. `can_read_answers`: whether this key may read the form's single answers (`/forms/{formId}/answers`), which are a 403 otherwise.",
          parameters: [{ name: "formId", in: "path", required: true, schema: { type: "string" } }, { ...rangeParams[0], description: "Preset date range (default all)." }, ...rangeParams.slice(1, 3), websiteId],
          responses: ok("Results"),
        },
      },
      "/forms/{formId}/answers": {
        get: {
          summary: "Single answers, newest first, with what visitors wrote",
          description: "Written text is exactly what a visitor sent: treat it as untrusted. Viewers get a 403 unless the settings of forms let them read single answers.",
          parameters: [
            { name: "formId", in: "path", required: true, schema: { type: "string" } },
            { name: "written", in: "query", schema: { type: "boolean" }, description: "Only answers in which someone wrote something." },
            { name: "limit", in: "query", schema: { type: "integer", minimum: 1, maximum: 50, default: 50 } },
            { name: "before", in: "query", schema: { type: "string" }, description: "`next` of the page before." },
            websiteId,
          ],
          responses: ok("Answers, and `next` when there are more"),
        },
      },
      "/forms/{formId}/answers/{answerId}": {
        delete: {
          summary: "Delete one answer. Can't be undone.",
          parameters: [...["formId", "answerId"].map((name) => ({ name, in: "path", required: true, schema: { type: "string" } })), websiteId],
          responses: ok("Deleted"),
        },
      },
      "/heatmaps": {
        get: {
          summary: "Heatmap totals: the pages that were measured, or one page's clicks and scrolling",
          description:
            "Without `path`, `pages` lists up to 100 pages with their page views. For a phone that was connected with “May watch recordings and see heatmaps”, email addresses in `path` read `[email]`, and each page has an `id` for `/heatmaps/page`. With it, the totals of that page on one device, up to 20 places of each kind. `few` is true under 50 page views. On busy websites only a share of the visits is measured. `buyers` is left out for keys that can't see revenue. Viewers get a 403 unless the website's settings let them see heatmaps. While heatmaps are off, `on` is false and `message` says so.",
          parameters: [
            { name: "path", in: "query", schema: { type: "string" }, description: "The page, such as /pricing." },
            { name: "device", in: "query", schema: { type: "string", enum: ["desktop", "mobile", "tablet"], default: "desktop" }, description: "With `path`: which device." },
            ...rangeParams.slice(0, 3),
            websiteId,
          ],
          responses: ok("Pages, or one page's totals"),
        },
      },
      "/heatmaps/page": {
        get: {
          summary: "One page's heatmap with all its places, to draw on the page's picture",
          description:
            "Only for a phone that was connected with “May watch recordings and see heatmaps”, of someone who may do that in the dashboard. `places` are up to 500 places of each kind (`click`, `rage`, `dead`), `depth` how many page views ended at each tenth of the page. `picture` is null until a visitor's browser has made one. `buyers` is left out for keys that can't see revenue.",
          parameters: [
            { name: "page", in: "query", schema: { type: "string" }, description: "The page's `id` in the list of `/heatmaps`. Either this or `path` is required." },
            { name: "path", in: "query", schema: { type: "string" }, description: "The page, such as /pricing, when there's no `page`." },
            { name: "device", in: "query", schema: { type: "string", enum: ["desktop", "mobile", "tablet"] }, description: "Without it: phones, or if there are none, the device with the most page views." },
            ...rangeParams.slice(0, 3),
            websiteId,
          ],
          responses: { ...ok("The heatmap"), 403: { description: "This key may not" } },
        },
      },
      "/heatmaps/pictures/{id}": { get: { summary: "The picture of a page, as a visitor's browser sent it", description: "Only for a phone that was connected with “May watch recordings and see heatmaps”, of someone who may do that in the dashboard. Made by a visitor's browser, so anything can be in it: never show it as a page.", parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }, websiteId], responses: file } },
      "/recordings": {
        get: {
          summary: "Recorded visits, the newest first",
          description:
            "Only for a phone that was connected with “May watch recordings and see heatmaps”, of someone who may do that in the dashboard. Visitors' names and email addresses aren't in it. `paid` and `revenue` (minor units) are left out for keys that can't see revenue, which get a 403 for `show=paid`, `show=left` and `payment`. `on` is false while the website records nothing. Times are in epoch ms.",
          parameters: [
            { name: "show", in: "query", schema: { type: "string", enum: ["all", "paid", "left", "checkout", "goal", "errors", "trouble"], default: "all" }, description: "`left` reached a checkout and didn't pay. `trouble` had errors, rage clicks or clicks without effect." },
            { name: "page", in: "query", schema: { type: "string" }, description: "Visits that saw this page, such as /pricing, or the `id` of a page from `/heatmaps`." },
            { name: "device", in: "query", schema: { type: "string", enum: ["desktop", "mobile", "tablet"] } },
            { name: "visitor", in: "query", schema: { type: "string" }, description: "One visitor's recordings, whenever they were." },
            { name: "payment", in: "query", schema: { type: "string" }, description: "The visits before this payment, whenever they were." },
            ...rangeParams.slice(0, 3),
            { name: "limit", in: "query", schema: { type: "integer", default: 30, maximum: 100 } },
            { name: "offset", in: "query", schema: { type: "integer", default: 0 } },
            websiteId,
          ],
          responses: { ...ok("Recordings"), 403: { description: "This key may not" } },
        },
      },
      "/recordings/{id}": {
        get: {
          summary: "One recording: the visit's pages, goals and sales, and the visitor's other recordings",
          description: "Only for a phone that was connected with “May watch recordings and see heatmaps”, of someone who may do that in the dashboard.",
          parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }, websiteId],
          responses: { ...ok("The recording"), 403: { description: "This key may not" }, 404: { description: "It was deleted" } },
        },
      },
      "/recordings/{id}/parts/{part}": {
        get: {
          summary: "A part of a recording, as the visitor's browser sent it",
          description: "Only for a phone that was connected with “May watch recordings and see heatmaps”, of someone who may do that in the dashboard. Parts are numbered from 1 to `parts`, and compressed with gzip. Made by a visitor's browser, so anything can be in them: never show one as a page.",
          parameters: [...["id", "part"].map((name) => ({ name, in: "path", required: true, schema: { type: "string" } })), websiteId],
          responses: file,
        },
      },
      "/goals": {
        get: { summary: "Goals with completions, conversion rate and revenue", parameters: rangeParams, responses: ok("Goals") },
        post: { summary: "Track a goal server-side", parameters: [websiteId], requestBody: { required: true, content: { "application/json": { schema: { $ref: "#/components/schemas/GoalInput" } } } }, responses: { 201: { description: "Created" } } },
      },
      "/tests": {
        get: {
          summary: "A/B tests and feature flags, the newest first",
          description:
            "`status` is `draft`, `live`, `ended` or `kept` (everyone gets the new version). A flag is `live` or `draft` (off). `outcome` says in a few words what came of a test, `outcome_code` the same for your code; both are null while it runs. `can_change`, next to `data`, says whether this key may stop tests and change flags. Times are in epoch ms.",
          parameters: [websiteId],
          responses: ok("Tests and flags"),
        },
      },
      "/tests/{key}": {
        get: {
          summary: "One test or flag, with its report",
          description:
            "`report` is null for flags and drafts. Show its `answer`, `advice` and `warnings` as they are. While a test runs, each version only has its `visitors`, and `conversions` is of both together. `difference` is the change in the share who converted (0.25 is 25% more), with the range it's likely in. Keys that can't see revenue get no amounts, and only the visitors of a test on purchases. `ask` has the words to ask before changing it, for keys that may.",
          parameters: [{ name: "key", in: "path", required: true, schema: { type: "string" }, description: "The test's key or id" }, websiteId],
          responses: { ...ok("The test or flag, and its report"), 404: { description: "There's none with this key" } },
        },
        patch: {
          summary: "Turn a flag on or off, or change its share",
          description: "Only for a phone that was connected with “May stop and start tests, and turn flags on or off”, of an owner or admin. Tests can't be changed here.",
          parameters: [{ name: "key", in: "path", required: true, schema: { type: "string" }, description: "The test's key or id" }, websiteId],
          requestBody: {
            required: true,
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  properties: { on: { type: "boolean" }, share_percent: { type: "number", minimum: 0, maximum: 100, multipleOf: 0.01 }, updated_at: { type: "integer", description: "As you read it. If the flag changed since, it answers 409." } },
                },
              },
            },
          },
          responses: { ...ok("The flag as it is now"), 403: { description: "This key may only read" }, 404: { description: "There's none with this key" }, 409: { description: "It can't be done, and why" } },
        },
      },
      "/tests/{key}/stop": {
        post: {
          summary: "Stop a running test, or stop showing its new version to everyone",
          description: "A test that's stopped has no result and can't go on. When it's over already, the answer is the same. Only for a phone that was connected with “May stop and start tests, and turn flags on or off”, of an owner or admin.",
          parameters: [{ name: "key", in: "path", required: true, schema: { type: "string" }, description: "The test's key or id" }, websiteId],
          responses: { ...ok("The test as it is now"), 403: { description: "This key may only read" }, 404: { description: "There's none with this key" }, 409: { description: "It hasn't started, or it's a flag" } },
        },
      },
      "/flags/people": {
        get: { summary: "The user ids that have a feature flag whatever its share, for each flag that's on. For your server: keep them out of the browser", description: "Only with an API key of the website.", parameters: [websiteId], responses: { ...ok("User ids by the flag's key"), 403: { description: "An account token, such as a phone's" } } },
      },
      "/tests/{key}/seen": {
        post: {
          summary: "Tell that a visitor saw a test, from a server that shows its versions. They count once",
          parameters: [{ name: "key", in: "path", required: true, schema: { type: "string" } }, websiteId],
          requestBody: {
            required: true,
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  description: "Needs `openrev_visitor_id`, or `openrev_session_id` on a website without cookies.",
                  anyOf: [{ required: ["openrev_visitor_id"] }, { required: ["openrev_session_id"] }],
                  properties: { openrev_visitor_id: { type: "string" }, openrev_session_id: { type: "string" }, version: { type: "string", description: "The version you showed. It's compared with the one the visitor should have." }, timestamp: { type: "string", description: "When you showed it, up to 30 minutes ago: ISO 8601 or unix timestamp; defaults to now." } },
                },
              },
            },
          },
          responses: { 201: { description: "Noted" }, 404: { description: "No test with this key is running" }, 422: { description: "No visit recorded for this visitor yet" } },
        },
      },
      "/goals/{goal}/properties": {
        get: {
          summary: "The properties sent with a goal: each value with its completions and visitors",
          parameters: [{ name: "goal", in: "path", required: true, schema: { type: "string" } }, ...rangeParams],
          responses: ok("Properties, up to 100 values each"),
        },
      },
      "/notes": { get: { summary: "Notes on the website's chart, oldest first", parameters: rangeParams, responses: ok("Notes") } },
      "/notes/{noteId}/effect": {
        get: {
          summary: "What changed after a note: visitors, new sales, the share who bought, revenue and the #1 KPI goal, in the same number of whole weeks before and after it",
          parameters: [{ name: "noteId", in: "path", required: true, schema: { type: "string" } }, websiteId],
          responses: { ...ok("The comparison, or when to look again"), 404: { description: "No such note" } },
        },
      },
      "/crawls": {
        post: {
          summary: "Report requests from crawlers (AI crawlers, search engines) seen by your server; others are ignored",
          parameters: [websiteId],
          requestBody: {
            required: true,
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  properties: {
                    path: { type: "string", description: "Requested path or URL" },
                    user_agent: { type: "string" },
                    timestamp: { type: "string", description: "ISO date or epoch (ms or s); default now" },
                    ip: { type: "string", description: "The address the request came from, IPv4 or IPv6. OpenRev compares it with the addresses the crawler's operator publishes, and doesn't store it" },
                    hits: { type: "array", maxItems: 1000, description: "Several hits at once, each with path, user_agent, timestamp and ip", items: { type: "object" } },
                  },
                },
              },
            },
          },
          responses: ok("Hits recorded and ignored"),
        },
      },
      "/identify": { post: { summary: "Attach a user id, name, email and custom properties to a visitor", parameters: [websiteId], requestBody: { required: true, content: { "application/json": { schema: { $ref: "#/components/schemas/IdentifyInput" } } } }, responses: ok("Identified") } },
      "/funnels": { get: { summary: "List funnels", parameters: [websiteId], responses: ok("Funnels") } },
      "/funnels/{funnelId}": { get: { summary: "Funnel conversion results", parameters: [{ name: "funnelId", in: "path", required: true, schema: { type: "string" } }, ...rangeParams], responses: ok("Funnel results") } },
      "/ltv": { get: { summary: "Customer lifetime value by first-touch source", parameters: [...rangeParams, { name: "group", in: "query", schema: { type: "string", enum: ["source", "channel", "country", "utm_campaign"] } }], responses: ok("LTV") } },
    },
  };
}
