import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Runtime } from "../src/server/context";
import { resolveRange } from "../src/server/lib/time";
import { ingestEvent, type RequestMeta } from "../src/server/services/ingest";
import { deleteOldCheckoutHints, recordPayment, relinkCheckoutHints } from "../src/server/services/payments";
import { invalidateSite, type Site } from "../src/server/services/sites";
import * as stats from "../src/server/services/stats";
import { realPostgresDb, TEST_DATABASE_URL, testDb, testRuntime } from "./helpers";
import { pgliteDb } from "./pglite";

const CHROME = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36";
const IPHONE = "Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1";

let rt: Runtime;
let site: Site;

async function createSite(rt: Runtime, overrides: Partial<Site> = {}): Promise<Site> {
  const s: Site = {
    id: "site_test",
    domain: "example.com",
    name: "Example",
    timezone: "America/New_York",
    currency: "USD",
    settings: {},
    share_token: null,
    created_by: null,
    created_at: Date.now(),
    ...overrides,
  };
  await rt.db.run(
    "INSERT INTO sites (id, domain, name, timezone, currency, settings, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
    [s.id, s.domain, s.name, s.timezone, s.currency, JSON.stringify(s.settings), s.created_at],
  );
  invalidateSite(s.id);
  return s;
}

const meta = (ua = CHROME, country = "US"): RequestMeta => ({ ip: "1.2.3.4", userAgent: ua, geo: { country, city: "Boston", region: "Massachusetts" } });

const DATABASES: [string, () => Promise<import("../src/server/db/types").Database>][] = [
  ["sqlite", testDb],
  ["pglite", pgliteDb],
  ...(TEST_DATABASE_URL ? ([["postgres", realPostgresDb]] as [string, () => Promise<import("../src/server/db/types").Database>][]) : []),
];

describe.each(DATABASES)("ingestion + stats (%s)", (_name, makeDb) => {
  beforeEach(async () => {
    rt = await testRuntime(await makeDb());
    site = await createSite(rt);
  });

  it("records sessions, pageviews, goals and attributes revenue", async () => {
    const r1 = await ingestEvent(
      rt,
      {
        type: "pageview",
        websiteId: site.id,
        href: "https://example.com/?utm_source=twitter&utm_medium=social",
        referrer: "https://t.co/abc",
        visitorId: "visitor-aaaa-1111",
        sessionId: "session-aaaa-1111",
      },
      meta(),
    );
    expect(r1.ok).toBe(true);
    await ingestEvent(rt, { type: "pageview", websiteId: site.id, href: "https://example.com/pricing", visitorId: "visitor-aaaa-1111", sessionId: "session-aaaa-1111" }, meta());
    await ingestEvent(rt, { type: "goal", name: "Signup Click", props: { plan: "pro" }, websiteId: site.id, href: "https://example.com/pricing", visitorId: "visitor-aaaa-1111", sessionId: "session-aaaa-1111" }, meta());
    await ingestEvent(rt, { type: "engagement", engagedMs: 42000, websiteId: site.id, href: "https://example.com/pricing", visitorId: "visitor-aaaa-1111", sessionId: "session-aaaa-1111" }, meta());

    // second visitor from Google on mobile, bounces
    await ingestEvent(rt, { type: "pageview", websiteId: site.id, href: "https://www.example.com/blog/post", referrer: "https://www.google.com/", visitorId: "visitor-bbbb-2222", sessionId: "session-bbbb-2222" }, meta(IPHONE, "GB"));
    // third: direct
    await ingestEvent(rt, { type: "pageview", websiteId: site.id, href: "https://example.com/", visitorId: "visitor-cccc-3333", sessionId: "session-cccc-3333" }, meta());

    // rejected: bot, foreign hostname
    expect((await ingestEvent(rt, { type: "pageview", websiteId: site.id, href: "https://example.com/" }, { ip: null, userAgent: "Googlebot/2.1", geo: null })).ok).toBe(false);
    expect((await ingestEvent(rt, { type: "pageview", websiteId: site.id, href: "https://evil.com/" }, meta())).ok).toBe(false);

    const { payment, created } = await recordPayment(rt, site, {
      provider: "stripe",
      transactionId: "pi_1",
      type: "new",
      amount: 4900,
      currency: "USD",
      visitorId: "visitor-aaaa-1111",
      email: "jane@example.com",
    });
    expect(created).toBe(true);
    expect(payment.touch_session_id).toBe("session-aaaa-1111");
    // idempotent
    expect((await recordPayment(rt, site, { provider: "stripe", transactionId: "pi_1", type: "new", amount: 4900, currency: "USD" })).created).toBe(false);
    // unattributed payment in EUR
    await recordPayment(rt, site, { provider: "api", transactionId: "x2", type: "new", amount: 1000, currency: "EUR" });

    const range = resolveRange(site.timezone, { period: "7d" });
    const q = { site, range, filters: [] };
    const ov = await stats.overview(rt.db, q);
    expect(ov.current.visitors).toBe(3);
    expect(ov.current.pageviews).toBe(4);
    expect(ov.current.sessions).toBe(3);
    expect(ov.current.bounce_rate).toBeCloseTo(2 / 3);
    expect(ov.current.revenue).toBeGreaterThan(4900);
    expect(ov.current.payments).toBe(2);
    expect(ov.current.conversion_rate).toBeCloseTo(1 / 3);

    const ts = await stats.timeseries(rt.db, q);
    expect(ts.length).toBe(7);
    expect(ts.reduce((a, p) => a + p.visitors, 0)).toBe(3);

    const channels = await stats.breakdown(rt.db, q, "channel");
    const social = channels.find((c) => c.value === "Organic Social");
    expect(social?.visitors).toBe(1);
    expect(social?.revenue).toBe(4900);
    expect(channels.find((c) => c.value === "Organic Search")?.visitors).toBe(1);
    expect(channels.find((c) => c.value === stats.UNATTRIBUTED)?.revenue).toBeGreaterThan(0);

    const sources = await stats.breakdown(rt.db, q, "source");
    expect(sources.find((s) => s.value === "X")?.meta).toBe("x.com");

    const pages = await stats.breakdown(rt.db, q, "page", { sort: "revenue" });
    expect(pages[0].revenue).toBe(4900);
    expect(pages.find((p) => p.value === "/blog/post")?.visitors).toBe(1);

    const countries = await stats.breakdown(rt.db, q, "country");
    expect(countries.find((c) => c.value === "GB")?.visitors).toBe(1);
    const cities = await stats.breakdown(rt.db, q, "city");
    expect(cities[0].meta).toBeTruthy();

    const devices = await stats.breakdown(rt.db, q, "device");
    expect(devices.find((d) => d.value === "mobile")?.visitors).toBe(1);

    const goals = await stats.breakdown(rt.db, q, "goal");
    expect(goals[0]).toMatchObject({ value: "signup_click", visitors: 1, completions: 1, revenue: 4900 });

    const props = await stats.goalProperties(rt.db, q, "signup_click");
    expect(props[0].key).toBe("plan");

    // filters
    const filtered = await stats.overview(rt.db, { ...q, filters: [{ dim: "country", op: "is", values: ["GB"] }] });
    expect(filtered.current.visitors).toBe(1);
    expect(filtered.current.revenue).toBe(0);
    const byPage = await stats.overview(rt.db, { ...q, filters: [{ dim: "page", op: "is", values: ["/pricing"] }] });
    expect(byPage.current.visitors).toBe(1);
    expect(byPage.current.revenue).toBe(4900);

    const rtStats = await stats.realtime(rt.db, site);
    expect(rtStats.visitors).toBe(3);
    expect(rtStats.sessions[0].buyer_score).toBeGreaterThan(0);

    const funnel = await stats.funnelResults(rt.db, q, [
      { type: "page", value: "/" },
      { type: "page", value: "/pricing" },
      { type: "goal", value: "signup_click" },
      { type: "payment" },
    ]);
    expect(funnel.map((s) => s.visitors)).toEqual([2, 1, 1, 1]);

    const visitors = await stats.listVisitors(rt.db, q, { customersOnly: true });
    expect(visitors).toHaveLength(1);
    expect(visitors[0].revenue).toBe(4900);

    const profile = await stats.visitorProfile(rt.db, site, "visitor-aaaa-1111");
    expect(profile?.sessions).toHaveLength(1);
    expect(profile?.events.length).toBe(3);
    expect(profile?.sessions[0].duration).toBe(42000);

    const ltv = await stats.customerLtv(rt.db, q);
    expect(ltv.find((r) => r.value === "X")?.revenue).toBe(4900);

    for (const interval of ["hour", "week", "month"] as const) {
      const pts = await stats.timeseries(rt.db, q, interval);
      expect(pts.reduce((a, p) => a + p.visitors, 0)).toBeGreaterThanOrEqual(3);
    }
  });

  it("keeps a sale with the ad when the customer came back to the open tab, also inside a social app", async () => {
    const instagram = meta(IPHONE + " Instagram 330.0.0.0");
    const view = (sessionId: string, more: Record<string, unknown>) =>
      ingestEvent(rt, { type: "pageview", websiteId: site.id, referrer: null, visitorId: "visitor-aaaa-1111", sessionId, ...more }, instagram);
    await view("session-aaaa-1111", { href: "https://example.com/?utm_source=ig&utm_medium=paid_social" });
    await rt.db.run("UPDATE sessions SET started_at = started_at - 7200000, last_seen_at = last_seen_at - 7200000");
    await view("session-aaaa-2222", { href: "https://example.com/", back: true });
    const visits = () => rt.db.all("SELECT id, source, channel FROM sessions ORDER BY started_at");
    expect(await visits()).toEqual([
      { id: "session-aaaa-1111", source: "Instagram", channel: "Paid Social" },
      { id: "session-aaaa-2222", source: "Direct", channel: "Direct" },
    ]);
    await recordPayment(rt, site, { provider: "api", transactionId: "x1", type: "new", amount: 1000, currency: "USD", visitorId: "visitor-aaaa-1111" });
    expect(await rt.db.first("SELECT touch_session_id AS touch, last_session_id AS last FROM payments")).toEqual({ touch: "session-aaaa-1111", last: "session-aaaa-2222" });
  });

  it("filters customer lifetime value by the customer's first session", async () => {
    const day = 86_400_000;
    const visit = (n: string, path: string, country: string, referrer: string, session = n) =>
      ingestEvent(rt, { type: "pageview", websiteId: site.id, href: `https://example.com${path}`, referrer, visitorId: `visitor-ltv-${n}`, sessionId: `session-ltv-${session}` }, meta(CHROME, country));
    await visit("aaaa", "/pricing", "US", "https://news.ycombinator.com/");
    // The same person again, an hour later and from Canada, just before paying: the first session still decides.
    await rt.db.run("UPDATE sessions SET started_at = started_at - 3600000 WHERE id = ?", ["session-ltv-aaaa"]);
    await visit("aaaa", "/", "CA", "https://www.google.com/", "aaaa-2");
    await visit("bbbb", "/", "CA", "https://www.google.com/");
    const pay = (id: string, amount: number, type: "new" | "renewal", who: { visitorId?: string; email?: string }) =>
      recordPayment(rt, site, { provider: "stripe", transactionId: id, type, amount, currency: "USD", ...who });
    await pay("pi_ltv_1", 1000, "new", { visitorId: "visitor-ltv-aaaa" });
    await pay("pi_ltv_2", 1000, "renewal", { visitorId: "visitor-ltv-aaaa" });
    await pay("pi_ltv_3", 500, "new", { visitorId: "visitor-ltv-bbbb" });
    // A customer we never saw on the website: no session, so no country either.
    await pay("pi_ltv_4", 9900, "new", { email: "unknown@example.com" });

    const range = { from: Date.now() - day, to: Date.now() + day, period: "custom" } as unknown as stats.StatsQuery["range"];
    const ltv = async (...filters: stats.StatsQuery["filters"]) => {
      const rows = await stats.customerLtv(rt.db, { site, range, filters }, "country");
      return Object.fromEntries(rows.map((r) => [r.value, [r.customers, r.revenue, r.renewals]]));
    };
    const everyone = await ltv();
    expect(everyone).toMatchObject({ US: [1, 2000, 1], CA: [1, 500, 0] });
    expect(Object.keys(everyone)).toHaveLength(3);
    expect(await ltv({ dim: "country", op: "is", values: ["US"] })).toEqual({ US: [1, 2000, 1] });
    // As in the other reports, a filter leaves out payments without a session, also when it excludes something.
    expect(await ltv({ dim: "country", op: "is_not", values: ["US"] })).toEqual({ CA: [1, 500, 0] });
    expect(await ltv({ dim: "page", op: "is", values: ["/pricing"] })).toEqual({ US: [1, 2000, 1] });
    expect(await ltv({ dim: "country", op: "is", values: ["CA"] }, { dim: "page", op: "is", values: ["/pricing"] })).toEqual({});
  });

  it("links payments to visitors from checkout success-page hints", async () => {
    await ingestEvent(rt, { type: "pageview", websiteId: site.id, href: "https://example.com/", referrer: "https://news.ycombinator.com/", visitorId: "visitor-dddd-4444", sessionId: "session-dddd-4444" }, meta());
    // webhook arrives before the success page is seen
    await recordPayment(rt, site, { provider: "stripe", transactionId: "pi_2", type: "new", amount: 1500, currency: "USD", ref: "cs_test_123" });
    await ingestEvent(rt, { type: "payment", ref: "cs_test_123", websiteId: site.id, href: "https://example.com/success?session_id=cs_test_123", visitorId: "visitor-dddd-4444", sessionId: "session-dddd-4444" }, meta());
    const row = await rt.db.first<{ visitor_id: string; touch_session_id: string }>("SELECT visitor_id, touch_session_id FROM payments WHERE transaction_id = 'pi_2'");
    expect(row?.visitor_id).toBe("visitor-dddd-4444");
    expect(row?.touch_session_id).toBe("session-dddd-4444");
  });

  describe("a checkout that sends an id the website has never seen", () => {
    // Apps often pass their own user id as Stripe's client_reference_id, which OpenRev reads as a visitor id.
    const APP_USER = "0c2f6a1e-8b7d-4c3a-9e21-5d4f3b2a1c0e";
    const visit = (visitorId: string, sessionId: string, referrer = "https://news.ycombinator.com/") =>
      ingestEvent(rt, { type: "pageview", websiteId: site.id, href: "https://example.com/pricing", referrer, visitorId, sessionId }, meta());
    const hint = (ref: string, visitorId: string, sessionId: string) =>
      ingestEvent(rt, { type: "payment", ref, websiteId: site.id, href: `https://example.com/success?session_id=${ref}`, visitorId, sessionId }, meta());
    const payment = (transactionId: string, ref: string, extra: Record<string, unknown> = {}) =>
      recordPayment(rt, site, { provider: "stripe", transactionId, type: "new", amount: 1500, currency: "USD", ref, visitorId: APP_USER, customerId: "cus_app", ...extra });
    const row = (transactionId: string) =>
      rt.db.first<{ visitor_id: string; touch_session_id: string | null }>("SELECT visitor_id, touch_session_id FROM payments WHERE transaction_id = ?", [transactionId]);

    it("uses the success-page hint seen before the webhook", async () => {
      await visit("visitor-eeee-5555", "session-eeee-5555");
      await hint("cs_test_456", "visitor-eeee-5555", "session-eeee-5555");
      await payment("pi_5", "cs_test_456");
      expect(await row("pi_5")).toMatchObject({ visitor_id: "visitor-eeee-5555", touch_session_id: "session-eeee-5555" });
      // The customer is linked to the visitor, so a renewal without any hint is attributed too.
      await recordPayment(rt, site, { provider: "stripe", transactionId: "in_5", type: "renewal", amount: 1500, currency: "USD", visitorId: APP_USER, customerId: "cus_app" });
      expect((await row("in_5"))?.visitor_id).toBe("visitor-eeee-5555");
    });

    it("lets the success page replace the unknown id when the webhook came first", async () => {
      await visit("visitor-ffff-6666", "session-ffff-6666");
      await payment("pi_6", "cs_test_789");
      expect((await row("pi_6"))?.visitor_id).toBe(APP_USER);
      await hint("cs_test_789", "visitor-ffff-6666", "session-ffff-6666");
      expect(await row("pi_6")).toMatchObject({ visitor_id: "visitor-ffff-6666", touch_session_id: "session-ffff-6666" });
      const customer = await rt.db.first<{ visitor_id: string }>("SELECT visitor_id FROM customers WHERE customer_id = 'cus_app'");
      expect(customer?.visitor_id).toBe("visitor-ffff-6666");
    });

    it("still trusts an id the website has seen, over a hint for someone else", async () => {
      await visit("visitor-gggg-7777", "session-gggg-7777");
      await visit("visitor-hhhh-8888", "session-hhhh-8888", "https://www.google.com/");
      await hint("cs_test_000", "visitor-hhhh-8888", "session-hhhh-8888");
      await payment("pi_7", "cs_test_000", { visitorId: "visitor-gggg-7777" });
      expect((await row("pi_7"))?.visitor_id).toBe("visitor-gggg-7777");
      // A hint never replaces a visitor the website has seen.
      await hint("cs_test_000", "visitor-hhhh-8888", "session-hhhh-8888");
      expect((await row("pi_7"))?.visitor_id).toBe("visitor-gggg-7777");
    });

    it("attributes a redelivered webhook, and re-links payments stored before the fix", async () => {
      await visit("visitor-iiii-9999", "session-iiii-9999");
      await payment("pi_8", "cs_test_888");
      // A hint stored while the payment already had the app's id (what older versions left behind).
      await rt.db.run("INSERT INTO checkout_refs (site_id, ref, visitor_id, session_id, created_at) VALUES (?, ?, ?, ?, ?)", [
        site.id,
        "cs_test_888",
        "visitor-iiii-9999",
        "session-iiii-9999",
        Date.now(),
      ]);
      await payment("pi_8", "cs_test_888");
      expect(await row("pi_8")).toMatchObject({ visitor_id: "visitor-iiii-9999", touch_session_id: "session-iiii-9999" });

      await visit("visitor-jjjj-0000", "session-jjjj-0000");
      await payment("pi_9", "cs_test_999", { customerId: "cus_other" });
      await rt.db.run("INSERT INTO checkout_refs (site_id, ref, visitor_id, session_id, created_at) VALUES (?, ?, ?, ?, ?)", [
        site.id,
        "cs_test_999",
        "visitor-jjjj-0000",
        "session-jjjj-0000",
        Date.now(),
      ]);
      expect(await relinkCheckoutHints(rt)).toBe(1);
      expect(await row("pi_9")).toMatchObject({ visitor_id: "visitor-jjjj-0000", touch_session_id: "session-jjjj-0000" });
      expect((await rt.db.first<{ visitor_id: string }>("SELECT visitor_id FROM customers WHERE customer_id = 'cus_other'"))?.visitor_id).toBe("visitor-jjjj-0000");
      expect(await relinkCheckoutHints(rt)).toBe(0);
    });

    it("credits a redelivered payment from its stored time, not the time of the redelivery", async () => {
      vi.useFakeTimers({ toFake: ["Date"] });
      try {
        vi.setSystemTime(new Date("2026-10-20T10:00:00Z"));
        await visit("visitor-mmmm-3333", "session-mmmm-old");
        await payment("pi_m", "cs_test_mmm", { timestamp: Date.parse("2026-10-20T10:10:00Z") });
        // Three days later the same visitor comes back, a success-page hint shows up, and the webhook is redelivered
        // without a timestamp.
        vi.setSystemTime(new Date("2026-10-23T10:00:00Z"));
        await visit("visitor-mmmm-3333", "session-mmmm-new");
        await rt.db.run("INSERT INTO checkout_refs (site_id, ref, visitor_id, session_id, created_at) VALUES (?, ?, ?, ?, ?)", [
          site.id,
          "cs_test_mmm",
          "visitor-mmmm-3333",
          null,
          Date.now(),
        ]);
        await payment("pi_m", "cs_test_mmm");
        // The session from before the payment gets the credit, not the one that started three days after it.
        expect(await row("pi_m")).toMatchObject({ visitor_id: "visitor-mmmm-3333", touch_session_id: "session-mmmm-old" });
      } finally {
        vi.useRealTimers();
      }
    });

    it("keeps a visitor the website records while a redelivery is being handled", async () => {
      const otherApp = "1f2e3d4c-5b6a-4789-8abc-def012345678";
      await visit("visitor-nnnn-4444", "session-nnnn-4444");
      await payment("pi_n", "cs_test_nnn", { visitorId: otherApp });
      await rt.db.run("INSERT INTO checkout_refs (site_id, ref, visitor_id, session_id, created_at) VALUES (?, ?, ?, ?, ?)", [
        site.id,
        "cs_test_nnn",
        "visitor-nnnn-4444",
        null,
        Date.now(),
      ]);
      // The redelivery reads the stored id as unknown; before it writes, the tracker records a visit with that id.
      const batch = rt.db.batch.bind(rt.db);
      rt.db.batch = async (statements) => {
        rt.db.batch = batch;
        await visit(otherApp, "session-other-app");
        return batch(statements);
      };
      try {
        await payment("pi_n", "cs_test_nnn", { visitorId: otherApp });
      } finally {
        rt.db.batch = batch;
      }
      expect(await row("pi_n")).toMatchObject({ visitor_id: otherApp, touch_session_id: null });
    });

    it("keeps old hints that payments still wait for, and re-links the oldest first", async () => {
      const day = 86_400_000;
      const oldHint = (ref: string, visitorId: string, sessionId: string, age: number) =>
        rt.db.run("INSERT INTO checkout_refs (site_id, ref, visitor_id, session_id, created_at) VALUES (?, ?, ?, ?, ?)", [site.id, ref, visitorId, sessionId, Date.now() - age]);
      const hints = async () => (await rt.db.all<{ ref: string }>("SELECT ref FROM checkout_refs WHERE site_id = ? ORDER BY ref", [site.id])).map((r) => r.ref);
      await visit("visitor-kkkk-1111", "session-kkkk-1111");
      await visit("visitor-llll-2222", "session-llll-2222");
      // Two payments stored with the app's id, as older versions did; their hints are past the 60 days.
      await payment("pi_l", "cs_test_lll");
      await payment("pi_k", "cs_test_kkk");
      await oldHint("cs_test_kkk", "visitor-kkkk-1111", "session-kkkk-1111", 62 * day);
      await oldHint("cs_test_lll", "visitor-llll-2222", "session-llll-2222", 61 * day);
      await oldHint("cs_test_none", "visitor-llll-2222", "session-llll-2222", 61 * day); // no payment
      const cutoff = Date.now() - 60 * day;

      // One a day here: the oldest goes first, and the other's hint is kept for the next run.
      expect(await relinkCheckoutHints(rt, 1)).toBe(1);
      expect((await row("pi_k"))?.visitor_id).toBe("visitor-kkkk-1111");
      await deleteOldCheckoutHints(rt.db, cutoff);
      expect(await hints()).toEqual(["cs_test_lll"]);

      expect(await relinkCheckoutHints(rt, 1)).toBe(1);
      expect((await row("pi_l"))?.visitor_id).toBe("visitor-llll-2222");
      await deleteOldCheckoutHints(rt.db, cutoff);
      expect(await hints()).toEqual([]);
    });
  });

  it("supports cookieless visitors and exclusions", async () => {
    await rt.db.run("UPDATE sites SET settings = ? WHERE id = ?", [JSON.stringify({ cookieless: true, excludedPaths: ["/admin/*"] }), site.id]);
    invalidateSite(site.id);
    const a = await ingestEvent(rt, { type: "pageview", websiteId: site.id, href: "https://example.com/" }, meta());
    const b = await ingestEvent(rt, { type: "pageview", websiteId: site.id, href: "https://example.com/about" }, meta());
    expect(a.ok && b.ok).toBe(true);
    if (a.ok && b.ok) {
      expect(a.visitorId).toBe(b.visitorId);
      expect(a.sessionId).toBe(b.sessionId);
    }
    const ex = await ingestEvent(rt, { type: "pageview", websiteId: site.id, href: "https://example.com/admin/users" }, meta());
    expect(ex.ok).toBe(false);
  });

  it("moves a cookieless session to the visitor id sent with consent, and only from the same browser", async () => {
    // Before consent the consent build sends no visitor id, only its sessionStorage session id.
    const page = { websiteId: site.id, href: "https://example.com/pricing", sessionId: "session-consent-1" };
    const first = await ingestEvent(rt, { type: "pageview", ...page, referrer: "https://news.ycombinator.com/" }, meta());
    expect(first.ok).toBe(true);
    const cookielessId = first.ok ? first.visitorId : "";
    await recordPayment(rt, site, { provider: "stripe", transactionId: "pi_c1", type: "new", amount: 900, currency: "USD", ref: "cs_test_c1" });
    await ingestEvent(rt, { type: "payment", ref: "cs_test_c1", ...page, href: "https://example.com/success?session_id=cs_test_c1" }, meta());
    await ingestEvent(rt, { type: "identify", ...page, userId: "usr_1", email: "ada@example.com", name: "Ada" }, meta());
    const owner = () => rt.db.first<{ visitor_id: string }>("SELECT visitor_id FROM sessions WHERE id = 'session-consent-1'");

    // A request from another browser can't claim the session, even with its id.
    await ingestEvent(rt, { type: "consent", ...page, visitorId: "visitor-intruder-1" }, { ...meta(), ip: "5.6.7.8" });
    expect((await owner())?.visitor_id).toBe(cookielessId);

    const consent = await ingestEvent(rt, { type: "consent", ...page, visitorId: "visitor-consent-1" }, meta());
    expect(consent).toEqual({ ok: true, visitorId: "visitor-consent-1", sessionId: "session-consent-1" });
    expect((await owner())?.visitor_id).toBe("visitor-consent-1");
    const events = await rt.db.all<{ visitor_id: string }>("SELECT DISTINCT visitor_id FROM events WHERE session_id = 'session-consent-1'");
    expect(events).toEqual([{ visitor_id: "visitor-consent-1" }]);
    expect((await rt.db.first<{ visitor_id: string }>("SELECT visitor_id FROM payments WHERE transaction_id = 'pi_c1'"))?.visitor_id).toBe("visitor-consent-1");
    expect((await rt.db.first<{ visitor_id: string }>("SELECT visitor_id FROM checkout_refs WHERE ref = 'cs_test_c1'"))?.visitor_id).toBe("visitor-consent-1");
    const visitors = await rt.db.all<{ id: string; sessions: number; user_id: string; email: string }>(
      "SELECT id, sessions, user_id, email FROM visitors WHERE site_id = ? ORDER BY id",
      [site.id],
    );
    expect(visitors).toEqual([{ id: "visitor-consent-1", sessions: 1, user_id: "usr_1", email: "ada@example.com" }]);

    // A second consent for the same session, with another visitor id, changes nothing.
    await ingestEvent(rt, { type: "consent", ...page, visitorId: "visitor-consent-x" }, meta());
    expect((await owner())?.visitor_id).toBe("visitor-consent-1");

    // With cookies, the visit carries on in the same session.
    const next = await ingestEvent(rt, { type: "pageview", ...page, href: "https://example.com/checkout", visitorId: "visitor-consent-1" }, meta());
    expect(next.ok && next.sessionId).toBe("session-consent-1");
    expect((await rt.db.first<{ pageviews: number }>("SELECT pageviews FROM sessions WHERE id = 'session-consent-1'"))?.pageviews).toBe(2);

    // A site set to always cookieless ignores consent.
    await rt.db.run("UPDATE sites SET settings = ? WHERE id = ?", [JSON.stringify({ cookieless: true }), site.id]);
    invalidateSite(site.id);
    expect((await ingestEvent(rt, { type: "consent", ...page, visitorId: "visitor-consent-2" }, meta())).ok).toBe(false);
  });

  describe("consent across UTC midnight", () => {
    afterEach(() => vi.useRealTimers());

    it("moves a session that began before midnight, when the daily hash changed", async () => {
      vi.useFakeTimers({ toFake: ["Date"] });
      const page = { websiteId: site.id, href: "https://example.com/", sessionId: "session-midnight-1" };
      vi.setSystemTime(new Date("2026-10-25T23:50:00Z"));
      const before = await ingestEvent(rt, { type: "pageview", ...page }, meta());
      vi.setSystemTime(new Date("2026-10-26T00:10:00Z"));
      const consent = await ingestEvent(rt, { type: "consent", ...page, visitorId: "visitor-midnight-1" }, meta());
      expect(consent.ok).toBe(true);
      const session = await rt.db.first<{ visitor_id: string }>("SELECT visitor_id FROM sessions WHERE id = 'session-midnight-1'");
      expect(session?.visitor_id).toBe("visitor-midnight-1");
      expect(before.ok && before.visitorId).not.toBe("visitor-midnight-1");

      // Two days later, a stale session id can't be claimed.
      const old = { ...page, sessionId: "session-midnight-2" };
      vi.setSystemTime(new Date("2026-10-26T12:00:00Z"));
      await ingestEvent(rt, { type: "pageview", ...old }, meta());
      vi.setSystemTime(new Date("2026-10-28T12:00:00Z"));
      await ingestEvent(rt, { type: "consent", ...old, visitorId: "visitor-midnight-2" }, meta());
      const stale = await rt.db.first<{ visitor_id: string }>("SELECT visitor_id FROM sessions WHERE id = 'session-midnight-2'");
      expect(stale?.visitor_id).not.toBe("visitor-midnight-2");
    });
  });
});
