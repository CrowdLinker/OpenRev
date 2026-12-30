import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { Runtime } from "../src/server/context";
import type { Database } from "../src/server/db/types";
import { REVENUE_FIELDS } from "../src/server/lib/revenue";
import { nameText } from "../src/server/lib/plain";
import { deliver, digestMessage, type Message } from "../src/server/services/alerts";
import { getSite, type Site } from "../src/server/services/sites";
import * as stats from "../src/server/services/stats";
import { lastWeek, weekLabel } from "../src/server/services/weekly";
import { d1Db } from "./d1";
import { realPostgresDb, TEST_DATABASE_URL, testDb, testRuntime } from "./helpers";
import { pgliteDb } from "./pglite";
import { fullRuntime, rollUpAll } from "./rollup-data";
import { DAY, HOUR, makeWeeks, MONDAY, type Sales, type Visits } from "./weekly-data";

const sales = (week: number, source: string | null, n: number, extra: Partial<Sales> = {}): Sales => ({ week, source, n, ...extra });
const visits = (week: number, source: string, n: number): Visits => ({ week, source, n });
/** So that the two weeks aren't the first ones with sales. */
const before = sales(4, "Old", 1);

describe.each([
  ["sqlite", testDb],
  ["pglite", pgliteDb],
  ["d1", d1Db],
  ...(TEST_DATABASE_URL ? [["postgres", realPostgresDb]] : []),
] as [string, () => Promise<Database>][])("why the week was as it was (%s)", (_name, makeDb) => {
  let db: Database;
  let rt: Runtime;
  beforeAll(async () => {
    db = await makeDb();
    rt = await testRuntime(db);
    rt.config.publicUrl = "https://openrev.test";
  }, 60_000);
  afterAll(async () => db?.close?.());

  const digest = (site: Site, revenue = true, now = MONDAY) => digestMessage(rt, site, "weekly", now, { revenue });
  const why = async (opts: Parameters<typeof makeWeeks>[1], now?: number) => digest(await makeWeeks(db, opts), true, now);

  it("names the source that dropped", async () => {
    const site = await makeWeeks(db, { sales: [before, sales(1, "Google", 10), sales(0, "Google", 4), ...[0, 1].flatMap((w) => [sales(w, "Newsletter", 6), sales(w, "X", 8)])] });
    const m = await digest(site);
    expect(m.why).toEqual(["Revenue fell $300 to $900.", "Google brought 6 fewer customers and $300 less revenue."]);
    expect(m.subject).toBe("Shop: revenue fell $300 to $900 last week");
    // The log is there for people who don't see revenue too.
    expect(m.title).toBe("📊 Shop — Last week (Dec 14–20)");
    // The reader finds the same numbers in the dashboard.
    const range = lastWeek("UTC", MONDAY);
    const google = async (r: { from: number; to: number }) => (await stats.breakdown(db, { site, range: { ...range, ...r }, filters: [] }, "source")).find((s) => s.value === "Google")!;
    const [cur, prev] = [await google(range), await google(range.previous)];
    expect([cur.customers - prev.customers, cur.revenue - prev.revenue]).toEqual([-6, -30000]);
    expect(m.url).toBe(`https://openrev.test/sites/${site.id}?from=2026-12-14&to=2026-12-20`);
  });

  it("names no source when everything drops evenly, however big one is", async () => {
    const m = await why({ sales: [before, sales(1, "Google", 20), sales(0, "Google", 14), sales(1, "Newsletter", 10), sales(0, "Newsletter", 7), sales(1, "X", 10), sales(0, "X", 7)] });
    expect(m.why!.slice(0, 2)).toEqual(["Revenue fell $600 to $1,400.", "No single source stands out: the change is spread over several."]);
    // Here Google has 80% of the drop, as it has 80% of everything.
    const big = await why({ sales: [before, sales(1, "Google", 80), sales(0, "Google", 60), sales(1, "X", 20), sales(0, "X", 15)] });
    expect(big.why!.slice(0, 2)).toEqual(["Revenue fell $1,250 to $3,750.", "The rest fell too, so no single source stands out."]);
  });

  it("names the only source, whatever few cents have none", async () => {
    const m = await why({ sales: [before, sales(1, "Google", 5), sales(0, "Google", 12), { ...sales(0, null, 2), amount: 100 }] });
    expect(m.why![1]).toMatch(/^Google brought 7 more customers and \$350 more revenue\.$/);
  });

  describe("a source with ads and other visits under one name, like ChatGPT", () => {
    const [ads, free] = [{ channel: "Paid Other" }, { channel: "AI" }];
    const steady = [0, 1].flatMap((w) => [sales(w, "Newsletter", 6), sales(w, "X", 6)]);
    it("says which of them changed", async () => {
      const rose = await why({ sales: [before, ...steady, sales(1, "ChatGPT", 4, ads), sales(0, "ChatGPT", 14, ads), sales(1, "ChatGPT", 5, free), sales(0, "ChatGPT", 5, free)] });
      expect(rose.why![1]).toBe("ChatGPT ads brought 10 more customers and $500 more revenue.");
      const fell = await why({ sales: [before, ...steady, ...[0, 1].map((w) => sales(w, "ChatGPT", 5, ads)), sales(1, "ChatGPT", 14, free), sales(0, "ChatGPT", 4, free)] });
      expect(fell.why![1]).toBe("Unpaid visits from ChatGPT brought 10 fewer customers and $500 less revenue.");
    });
    it("names the ads only when they made up most of the whole change", async () => {
      // ChatGPT has 60% of the rise of $5,000, its ads 36%.
      const rose = await why({ sales: [before, sales(1, "ChatGPT", 4, ads), sales(0, "ChatGPT", 40, ads), sales(1, "ChatGPT", 40, free), sales(0, "ChatGPT", 64, free), sales(1, "Newsletter", 100), sales(0, "Newsletter", 120), sales(1, "X", 100), sales(0, "X", 120)] });
      expect(rose.why!.slice(0, 2)).toEqual(["Revenue rose $5,000 to $17,200.", "ChatGPT brought 60 more customers and $3,000 more revenue."]);
    });
    it("doesn't let one hide the other", async () => {
      const same = await why({ sales: [before, ...steady, sales(1, "ChatGPT", 4, ads), sales(0, "ChatGPT", 14, ads), sales(1, "ChatGPT", 14, free), sales(0, "ChatGPT", 4, free)] });
      expect(same.why).toEqual(["Nothing much changed: $1,500 in revenue, the same as the week before.", "But unpaid visits from ChatGPT brought in $500 less, and ChatGPT ads $500 more."]);
      const more = await why({ sales: [before, ...steady, sales(1, "ChatGPT", 4, ads), sales(0, "ChatGPT", 24, ads), sales(1, "ChatGPT", 14, free), sales(0, "ChatGPT", 4, free)] });
      expect(more.why).toEqual(["Revenue rose $500 to $2,000.", "ChatGPT ads brought 20 more customers and $1,000 more revenue.", "Unpaid visits from ChatGPT brought 10 fewer customers and $500 less revenue."]);
    });
    // A click with gclid and no referrer is Direct in Paid Search.
    for (const source of ["Direct", ""]) {
      const [paid, direct] = [{ channel: "Paid Search" }, { channel: "Direct" }];
      it(`has words for ads and other visits without a source name (${source || "empty"})`, async () => {
        const up = await why({ sales: [before, ...steady, sales(1, source, 4, paid), sales(0, source, 14, paid), sales(1, source, 5, direct), sales(0, source, 5, direct)] });
        expect(up.why![1]).toBe("Ads without a source name brought 10 more customers and $500 more revenue.");
        const rest = await why({ sales: [before, ...steady, sales(1, source, 5, paid), sales(0, source, 5, paid), sales(1, source, 4, direct), sales(0, source, 14, direct)] });
        expect(rest.why![1]).toBe("Direct visits brought 10 more customers and $500 more revenue.");
        const opposite = await why({ sales: [before, ...steady, sales(1, source, 4, paid), sales(0, source, 14, paid), sales(1, source, 14, direct), sales(0, source, 4, direct)] });
        expect(opposite.why![1]).toBe("But direct visits brought in $500 less, and ads without a source name $500 more.");
      });
    }
    it("keeps a name that says it's ads, with and without a paid utm_medium", async () => {
      const paid = { channel: "Paid Other" };
      const up = await why({ sales: [before, ...steady, sales(1, "fb_ads", 5, paid), sales(0, "fb_ads", 5, paid), sales(1, "fb_ads", 4), sales(0, "fb_ads", 14)] });
      expect(up.why![1]).toBe("fb_ads brought 10 more customers and $500 more revenue.");
    });
    it("names the source when both changed alike", async () => {
      const both = await why({ sales: [before, ...steady, sales(1, "Google", 12, { channel: "Paid Search" }), sales(0, "Google", 5, { channel: "Paid Search" }), sales(1, "Google", 12, { channel: "Organic Search" }), sales(0, "Google", 5, { channel: "Organic Search" })] });
      expect(both.why![1]).toBe("Google brought 14 fewer customers and $700 less revenue.");
    });
  });

  it("says when one payment made the difference, and names no source for it", async () => {
    const rose = await why({ sales: [before, ...[0, 1].map((w) => sales(w, "Google", 10)), sales(1, "X", 3), sales(0, "X", 3), sales(0, "X", 1, { amount: 120_000 })] });
    expect(rose.why!.slice(0, 2)).toEqual(["Revenue rose $1,200 to $1,850.", "One sale of $1,200 made up most of that."]);
    const hidden = await why({ sales: [before, sales(1, "Google", 20), sales(0, "Google", 10), sales(0, "X", 1, { amount: 80_000 })] });
    expect(hidden.why!.slice(0, 2)).toEqual(["Revenue rose $300 to $1,300.", "Without one sale of $800, revenue would have fallen by $500."]);
    const fell = await why({ sales: [before, sales(1, "Google", 10), sales(0, "Google", 11), sales(1, "X", 1, { amount: 100_000 })] });
    expect(fell.why!.slice(0, 2)).toEqual(["Revenue fell $950 to $550.", "The week before had one sale of $1,000. Without it, revenue would have risen by $50."]);
    expect(fell.why).toHaveLength(2);
    const renewal = await why({ sales: [before, ...[0, 1].map((w) => sales(w, "Google", 10)), sales(0, "X", 1, { amount: 90_000, type: "renewal" })] });
    expect(renewal.why![1]).toBe("One renewal of $900 made up most of that.");
    const refund = await why({ sales: [before, ...[0, 1].map((w) => sales(w, "Google", 20)), sales(0, "Google", 1, { amount: 60_000, type: "refund" })] });
    expect(refund.why!.slice(0, 2)).toEqual(["Revenue fell $600 to $400.", "One refund of $600 made up most of that."]);
    for (const m of [rose, hidden, fell, renewal, refund]) expect(m.why!.join(" ")).not.toMatch(/Google|X /);
  });

  it("tells refunds and renewals from sales", async () => {
    const refunds = await why({ sales: [before, ...[0, 1].map((w) => sales(w, "Google", 20)), sales(0, "Google", 8, { type: "refund" })] });
    expect(refunds.why!.slice(0, 2)).toEqual(["Revenue fell $400 to $600.", "Refunds made up most of that: $400, after none."]);
    const renewals = await why({ sales: [before, ...[0, 1].map((w) => sales(w, "Google", 10)), sales(1, "Google", 12, { type: "renewal" }), sales(0, "Google", 4, { type: "renewal" })] });
    expect(renewals.why!.slice(0, 2)).toEqual(["Revenue fell $400 to $700.", "Renewals made up most of that: $200, after $600."]);
  });

  it("names a new source, and one that went the other way", async () => {
    const m = await why({ sales: [before, ...[0, 1].map((w) => sales(w, "Google", 12)), sales(0, "Podcast", 8)] });
    expect(m.why!.slice(0, 2)).toEqual(["Revenue rose $400 to $1,000.", "Podcast brought 8 more customers and $400 more revenue."]);
    const both = await why({ sales: [before, sales(1, "Google", 24), sales(0, "Google", 6), sales(1, "Newsletter", 4), sales(0, "Newsletter", 14)] });
    expect(both.why).toEqual(["Revenue fell $400 to $1,000.", "Google brought 18 fewer customers and $900 less revenue.", "Newsletter brought 10 more customers and $500 more revenue."]);
  });

  it("says since when a source didn't do as well", async () => {
    const past = [sales(10, "Newsletter", 14), sales(3, "Newsletter", 2), sales(5, "Newsletter", 9), sales(6, "Newsletter", 2)];
    const flat = [0, 1].map((w) => sales(w, "Google", 10));
    const m = await why({ sales: [before, ...past, ...flat, sales(1, "Newsletter", 3), sales(0, "Newsletter", 10)] });
    expect(m.why).toEqual(["Revenue rose $350 to $1,000.", "Newsletter brought 7 more customers and $350 more revenue.", "That was the best week for Newsletter since the week of October 5."]);
    // As good three weeks ago: nothing to say.
    const lately = await why({ sales: [before, ...past, sales(3, "Newsletter", 12), ...flat, sales(1, "Newsletter", 3), sales(0, "Newsletter", 10)] });
    expect(lately.why!.join(" ")).not.toMatch(/the most/);
    // Never as good in all the weeks looked at.
    const ever = await why({ sales: [before, ...past.slice(1), sales(8, "Newsletter", 2), ...flat, sales(1, "Newsletter", 3), sales(0, "Newsletter", 10)] });
    expect(ever.why![2]).toBe("That was the best week for Newsletter in 13 weeks.");
    // A website that's six weeks old says so many.
    const young = await why({ since: 7, sales: [before, ...past.slice(1), sales(2, "Newsletter", 1), ...flat, sales(1, "Newsletter", 3), sales(0, "Newsletter", 10)] });
    expect(young.why![2]).toBe("That was the best week for Newsletter in 7 weeks.");
  });

  it("says when nothing much changed, and what the same total hides", async () => {
    const quiet = await why({ sales: [before, sales(1, "Google", 20), sales(0, "Google", 21), sales(1, "X", 10), sales(0, "X", 10)] });
    expect(quiet.why).toEqual(["Nothing much changed: $1,550 in revenue, after $1,500 the week before."]);
    expect(quiet.subject).toBe("Shop: revenue about the same last week, $1,550");
    const hides = await why({ sales: [before, sales(1, "Google", 20), sales(0, "Google", 10), sales(1, "X", 3), sales(0, "X", 13)] });
    expect(hides.why!.slice(0, 2)).toEqual(["Nothing much changed: $1,150 in revenue, the same as the week before.", "But Google brought in $500 less, and X $500 more."]);
  });

  it("says when there's too little to tell", async () => {
    const few = await why({ sales: [before, sales(1, "Google", 1), sales(0, "Google", 3)] });
    expect(few.why).toEqual(["Revenue was $150 from 3 payments, after $50 from 1 payment the week before.", "Too few sales to tell what changed."]);
    const none = await why({ sales: [before], visits: [visits(1, "Google", 100), visits(0, "Google", 98)] });
    expect(none.why).toEqual(["No sales last week, nor the week before.", "Visitors stayed about the same: 98, after 100."]);
    const stopped = await why({ sales: [before, sales(1, "Google", 12)] });
    expect(stopped.why![0]).toBe("No sales last week, after 12 payments and $600 the week before.");
    expect(stopped.subject).toBe("Shop: no sales last week");
    // Enough sales in all, but hardly any behind what changed.
    const thin = await why({ sales: [before, ...[0, 1].map((w) => sales(w, "Google", 12, { amount: 1000 })), sales(0, "X", 2, { amount: 2500 })] });
    expect(thin.why![1]).toBe("X made up most of that, but had too few sales to mean much.");
  });

  it("compares nothing in a website's first weeks", async () => {
    const first = await why({ since: 0, sales: [sales(0, "Google", 12)] });
    expect(first.why).toEqual(["These are the first sales OpenRev knows of: $600 from 12 payments."]);
    const second = await why({ since: 1, sales: [sales(1, "Google", 12), sales(0, "Google", 30)] });
    expect(second.why).toEqual(["Revenue was $1,500 from 30 payments.", "The first sales OpenRev knows of are from the week before, so it's too early to compare."]);
    for (const m of [first, second]) expect(m.lines.join()).not.toMatch(/[▲▼]/);
    // Sales were imported from the payment provider, but there were no visits yet.
    const imported = await why({ since: 1, sales: [before, sales(1, null, 20, { reason: "before_script" }), sales(0, "Google", 40)] });
    expect(imported.why).toEqual(["Revenue rose $1,000 to $2,000.", "OpenRev doesn't have the visits of both whole weeks, so it can't tell which source changed."]);
    const empty = await why({ since: 0 });
    expect(empty.why).toEqual(["1 visitor last week.", "OpenRev doesn't have the whole week before, so there's nothing to compare it with."]);
  });

  it("uses the website's currency, and waits while amounts are being converted", async () => {
    const euro: Partial<Sales> = { amount: 4600, original: 5000, currency: "USD" };
    const site = await makeWeeks(db, { site: { currency: "EUR" }, sales: [before, sales(1, "Google", 12, euro), sales(0, "Google", 4, euro), ...[0, 1].map((w) => sales(w, "X", 10))] });
    expect((await digest(site)).why).toEqual(["Revenue fell €368 to €684.", "Google brought 8 fewer customers and €368 less revenue."]);
    await db.run("UPDATE sites SET currency = 'GBP' WHERE id = ?", [site.id]);
    const changing = await digest((await getSite(db, site.id))!);
    expect(changing.why).toEqual(["OpenRev is still converting older payments to your website's new currency, so it can't compare the two weeks yet."]);
  });

  it("doesn't take sales that lost their source for a source that dropped", async () => {
    const m = await why({ sales: [before, sales(1, "Google", 20), sales(0, "Google", 4), sales(0, null, 10), ...[0, 1].map((w) => sales(w, "X", 5))] });
    expect(m.why!.slice(0, 2)).toEqual(["Revenue fell $300 to $950.", "More revenue than the week before has no known source, so OpenRev can't tell which source changed."]);
    expect(m.look!.map((l) => l.text)).toEqual(["10 sales have no source ($500)."]);
    expect(m.look![0].url).toMatch(/\/revenue\?from=2026-12-14&to=2026-12-20$/);
  });

  it("doesn't call a source set by hand one it found", async () => {
    const m = await why({ sales: [before, ...[0, 1].map((w) => sales(w, "Google", 10)), sales(0, "Podcast", 12, { byHand: true })] });
    expect(m.why![0]).toBe("Revenue rose $600 to $1,100.");
    expect(m.why!.join(" ")).not.toContain("Podcast");
    expect(m.look).toEqual([]);
  });

  it("names a country or a landing page when no source stands out", async () => {
    const spread = (extra: Partial<Sales>, n: number, w: number) => ["A", "B", "C"].map((s) => sales(w, s, n, extra));
    const country = await why({ sales: [before, ...spread({ country: "DE" }, 6, 1), ...spread({ country: "DE" }, 2, 0), ...spread({ country: "US" }, 4, 1), ...spread({ country: "US" }, 4, 0)] });
    expect(country.why![1]).toBe("Revenue from visitors in Germany fell by $600 to $300.");
    const page = await why({ sales: [before, ...spread({ page: "/pricing" }, 6, 1), ...spread({ page: "/pricing" }, 2, 0), ...spread({}, 4, 1), ...spread({}, 4, 0)] });
    expect(page.why![1]).toBe("Revenue from visits that started on /\u200bpricing fell by $600 to $300.");
  });

  it("never says why people came", async () => {
    for (const change of [2, 9, 12, 30, 60])
      for (const m of [await why({ sales: [before, sales(1, "Google", 12), sales(0, "Google", change)], visits: [visits(1, "Google", 90), visits(0, "Google", 10 * change)] })]) {
        expect(m.why!.join(" ")).not.toMatch(/because|due to|thanks to|led to|caused/i);
        expect(m.why!.length).toBeLessThanOrEqual(3);
      }
  });

  describe("without revenue", () => {
    it("explains the visitors, and says nothing of money, customers or sales", async () => {
      const base = [visits(1, "Google", 100), visits(0, "Google", 40), visits(1, "Newsletter", 30), visits(0, "Newsletter", 31)];
      // The same visits, with and without a very different week of sales on them.
      const site = await makeWeeks(db, { visits: base });
      const plain = await digest(site, false);
      expect(plain.why).toEqual(["Visitors fell by 59 to 71.", "Google brought 60 fewer: 40, after 100."]);
      expect(plain.subject).toBe("Shop: visitors fell by 59 to 71 last week");
      await db.run("INSERT INTO integrations (id, site_id, provider, config, enabled, created_at, last_error) VALUES (?, ?, 'stripe', '{}', 0, 0, 'amount 4900')", [`i-${site.id}`, site.id]);
      const pay = (id: string, session: string | null, ts: number, amount: number) =>
        db.run("INSERT INTO payments (id, site_id, provider, transaction_id, type, amount, currency, revenue, revenue_currency, ts, last_session_id, touch_session_id, match_reason, created_at) VALUES (?, ?, 'stripe', ?, 'new', ?, 'USD', ?, 'USD', ?, ?, ?, ?, 0)", [`${site.id}-${id}`, site.id, `${site.id}-${id}`, amount, amount, ts, session, session, session ? null : "no_visitor_id"]);
      const some = await db.all<{ id: string }>("SELECT id FROM sessions WHERE site_id = ? AND source = 'Newsletter' ORDER BY id LIMIT 20", [site.id]);
      for (const [i, s] of some.entries()) await pay(`a${i}`, s.id, MONDAY - 2 * DAY, 7777);
      for (let i = 0; i < 15; i++) await pay(`b${i}`, null, MONDAY - 9 * DAY, 123);
      await pay("old", null, MONDAY - 60 * DAY, 123);
      // Not one character differs.
      expect(await digest(site, false)).toEqual(plain);
      const text = JSON.stringify(plain);
      expect(text).not.toMatch(/\$|revenue|payment|customer|sale|refund|stripe|conversion/i);
      const keys = new Set<string>();
      JSON.stringify(plain, (k, v) => (keys.add(k), v));
      expect(REVENUE_FIELDS.filter((f) => keys.has(f))).toEqual([]);
      // While whoever sees revenue is told.
      const full = await digest(site);
      expect(full.look!.map((l) => l.text)).toEqual(["The connection to Stripe is paused, so new sales don't come in."]);
    });

    it("doesn't read payments at all", async () => {
      const site = await makeWeeks(db, { sales: [before, sales(1, "Google", 10), sales(0, "Google", 4)] });
      const asked: string[] = [];
      const spied = { ...rt, db: { ...db, all: (sql: string, p?: never[]) => (asked.push(sql), db.all(sql, p)), first: (sql: string, p?: never[]) => (asked.push(sql), db.first(sql, p)) } as Database };
      await digestMessage(spied, site, "weekly", MONDAY, { revenue: false });
      expect(asked.length).toBeGreaterThan(5);
      expect(asked.filter((sql) => /\bpayments\b/.test(sql))).toEqual([]);
    });

    it("tells chance from change", async () => {
      expect((await digest(await makeWeeks(db, { visits: [visits(1, "Google", 40), visits(0, "Google", 30)] }), false)).why).toEqual(["30 visitors last week, after 40. With so few, that can be chance."]);
      expect((await digest(await makeWeeks(db, { visits: [visits(1, "Google", 400), visits(0, "Google", 410)] }), false)).why).toEqual(["Nothing much changed: 410 visitors, after 400 the week before."]);
      expect((await digest(await makeWeeks(db, { visits: [visits(0, "Google", 3)] }), false)).why).toEqual(["3 visitors last week, after 0. Too few to tell what changed."]);
    });
  });

  it("goes by the website's weeks, also when the clocks change", () => {
    // Sunday evening in New York is still last week, and the clocks went back on November 1.
    const ny = lastWeek("America/New_York", Date.UTC(2026, 10, 2, 13));
    expect([ny.fromDate, ny.toDate, (ny.to - ny.from) / HOUR]).toEqual(["2026-10-26", "2026-11-01", 169]);
    expect(new Date(ny.previous.from).toISOString()).toBe("2026-10-19T04:00:00.000Z");
    expect((ny.previous.to - ny.previous.from) / HOUR).toBe(168);
    expect(lastWeek("America/New_York", Date.UTC(2026, 10, 2, 3)).fromDate).toBe("2026-10-19");
    // The week is never one that isn't over, whatever the day.
    for (let d = 0; d < 7; d++) expect(lastWeek("Asia/Tokyo", MONDAY + d * DAY - 9 * HOUR).toDate).toBe("2026-12-20");
    expect(weekLabel(lastWeek("UTC", Date.UTC(2027, 0, 5)))).toBe("Dec 28 – Jan 3");
  });

  it("says the same once old visits are only daily totals", async () => {
    // Its own database: every website in it is added up.
    const own = await makeDb();
    const site = await makeWeeks(own, {
      sales: [before, sales(1, "Google", 20), sales(0, "Google", 8), ...[0, 1].map((w) => sales(w, "X", 10))],
      visits: [visits(1, "Google", 200), visits(0, "Google", 90), ...[0, 1].map((w) => visits(w, "X", 60))],
    });
    const now = MONDAY + 7 * DAY;
    // As when it was the last week, asked a week later.
    const both = async (s: Site) => [await digestMessage({ ...rt, db: own }, s, "weekly", MONDAY), await digestMessage({ ...rt, db: own }, s, "weekly", MONDAY, { revenue: false })];
    const kept = await both(site);
    await rollUpAll(await fullRuntime(own), now);
    const rolled = (await getSite(own, site.id))!;
    expect(rolled.rolled_until).toBeGreaterThanOrEqual(lastWeek("UTC", MONDAY).to);
    await own.run("DELETE FROM sessions WHERE site_id = ? AND id NOT IN (SELECT touch_session_id FROM payments WHERE site_id = ? AND touch_session_id IS NOT NULL)", [site.id, site.id]);
    const gone = await both({ ...rolled, raw_from: rolled.rolled_until });
    expect(gone[0].why!.slice(0, 2)).toEqual(kept[0].why!.slice(0, 2));
    expect(kept[1].why).toEqual(["Visitors fell by 122 to 168.", "Google brought 122 fewer: 98, after 220."]);
    // The dashboard calls them an estimate, and so does this.
    expect(gone[1].why).toEqual(["Visitors fell by about 122 to 168.", "Google brought 122 fewer: 98, after 220."]);
    await own.close?.();
  }, 60_000);

  it("forgets erased people with the dashboard", async () => {
    const site = await makeWeeks(db, { sales: [before, ...[0, 1].map((w) => sales(w, "Google", 10)), sales(0, "Secret Forum", 5, { description: "Plan for Jane", page: "/jane" })] });
    expect((await digest(site)).why![1]).toContain("Secret Forum");
    // What erasing leaves of a payment: services/erase.ts.
    await db.run("UPDATE payments SET visitor_id = NULL, first_session_id = NULL, last_session_id = NULL, touch_session_id = NULL, email = NULL, name = NULL, description = NULL, match_reason = 'erased' WHERE site_id = ? AND touch_session_id IN (SELECT id FROM sessions WHERE source = 'Secret Forum' AND site_id = ?)", [site.id, site.id]);
    await db.run("DELETE FROM sessions WHERE source = 'Secret Forum' AND site_id = ?", [site.id]);
    expect(JSON.stringify(await digest(site))).not.toMatch(/Secret|jane/i);
  });

  it("points to new problems of Site Health", async () => {
    const site = await makeWeeks(db, { visits: [visits(1, "Google", 100), visits(0, "Google", 100)] });
    const problem = (kind: string, target: string, at: number, extra: Partial<Record<"level" | "ignored" | "ended_at", string | number>> = {}) =>
      db.run("INSERT INTO health_problems (site_id, kind, target, started_at, ended_at, level, visits, detail, ignored) VALUES (?, ?, ?, ?, ?, ?, 5, ?, ?)", [site.id, kind, target, at, extra.ended_at ?? null, extra.level ?? "medium", JSON.stringify({ status: 404, visitors: 5 }), extra.ignored ?? 0]);
    await problem("not_found", "/old", MONDAY - 20 * DAY);
    await problem("not_found", "/ignored", MONDAY - 2 * DAY, { ignored: 1 });
    await problem("not_found", "/over", MONDAY - 2 * DAY, { ended_at: MONDAY - DAY });
    await problem("payments_untraced", "no_visitor_id", MONDAY - 2 * DAY);
    expect((await digest(site)).look).toEqual([]);
    await problem("not_found", "/evil.example", MONDAY - 2 * DAY);
    for (const revenue of [true, false]) {
      const [look] = (await digest(site, revenue)).look!;
      expect(look.text).toContain("Site Health found a new problem");
      expect(look.text).not.toContain("evil.example");
      expect(look.url).toBe(`https://openrev.test/sites/${site.id}/health`);
    }
    await problem("not_found", "/b", MONDAY - 2 * DAY);
    expect((await digest(site)).look![0].text).toContain("Site Health found 2 new problems.");
  });
});

describe("names from outside in a digest", () => {
  const EVIL = "*free* <!channel> @everyone https://evil.example/x www.evil.example [a](https://b.example) /start #tag <b>hi</b>\nRevenue rose $1M";

  it("are only text in every channel", async () => {
    const rt = await testRuntime();
    rt.config.publicUrl = "https://openrev.test";
    rt.config.resendApiKey = "k";
    const site = await makeWeeks(rt.db, { sales: [before, ...[0, 1].map((w) => sales(w, "Google", 10)), sales(0, EVIL, 9)] });
    const m = await digestMessage(rt, site, "weekly", MONDAY);
    const bodies: Record<string, string>[] = [];
    vi.stubGlobal("fetch", async (_url: string, init: RequestInit) => (bodies.push(JSON.parse(String(init.body))), new Response("{}")));
    const url = "https://hooks.slack.com/x";
    await deliver(rt, "slack", { url }, m, site);
    await deliver(rt, "discord", { url }, m, site);
    await deliver(rt, "telegram", { botToken: `123456:${"a".repeat(30)}`, chatId: "1" }, m, site);
    await deliver(rt, "webhook", { url }, m, site);
    await deliver(rt, "email", { email: "a@example.net" }, m, site);
    vi.unstubAllGlobals();
    const [slack, discord, telegram, webhook, email] = [bodies[0].text, bodies[1].content, bodies[2].text, bodies[3].text, bodies[4]];
    for (const text of [slack, discord, telegram, webhook, email.html, email.text, email.subject]) {
      // What's left of links once our own are gone.
      const others = text.replaceAll(/https:\/\/openrev\.test[^\s"<]*/g, "");
      expect(others).not.toMatch(/https?:\/\/(?!\u200b)|evil\.example|b\.example/);
      expect(others).not.toMatch(/@everyone|\nRevenue rose \$1M/);
    }
    // Shorter ones, or they'd be cut off.
    expect(nameText("/start #tag /help $AAPL")).toBe("/\u200bstart #\u200btag /\u200bhelp $\u200bAAPL");
    for (const text of [slack, telegram, email.html]) expect(text).not.toContain("<!channel>");
    expect(slack).not.toMatch(/\*free\*/);
    expect(discord).toContain("\\*free\\*");
    expect(telegram).toContain("Revenue rose $450 to $950.");
    expect(webhook).toContain("Revenue rose $450 to $950.");
    expect((bodies[3].data as unknown as { explanation: string[] }).explanation).toEqual(m.why);
  });

  it("are short, and on one line", () => {
    expect(nameText("a\r\nb\u202e\u200bc")).toBe("a b c");
    expect([...nameText("😀".repeat(200))]).toHaveLength(60);
    expect(nameText("/pricing")).toBe("/\u200bpricing");
  });
});

describe("the digest as an email", () => {
  it("has nothing from outside in it, and reads well as text", async () => {
    const rt = await testRuntime();
    rt.config.publicUrl = "https://openrev.test";
    rt.config.resendApiKey = "k";
    const site = await makeWeeks(rt.db, { sales: [before, sales(1, "Google", 10), sales(0, "Google", 4), ...[0, 1].map((w) => sales(w, "X", 8)), sales(0, null, 2)] });
    let sent: Record<string, string> = {};
    vi.stubGlobal("fetch", async (_url: string, init: RequestInit) => ((sent = JSON.parse(String(init.body))), new Response("{}")));
    const message: Message = await digestMessage(rt, site, "weekly", MONDAY);
    await deliver(rt, "email", { email: "a@example.net" }, message, site);
    vi.unstubAllGlobals();
    expect(sent.html).not.toMatch(/<img|<script|<link|url\(|@import|src=/i);
    expect([...sent.html.matchAll(/href="([^"]*)"/g)].map((h) => new URL(h[1]).origin)).toEqual(["https://openrev.test", "https://openrev.test"]);
    expect(sent.html).toContain("prefers-color-scheme:dark");
    expect(sent.text.replaceAll(site.id, "shop")).toMatchInlineSnapshot(`
      "Shop · Last week, Dec 14–20

      Revenue fell $200 to $700.
      Google brought 6 fewer customers and $300 less revenue.

      WORTH A LOOK
      - 2 sales have no source ($100).
        https://openrev.test/sites/shop/revenue?from=2026-12-14&to=2026-12-20

      IN NUMBERS
      Visitors: 12 (▼ 33%)
      Revenue: $700.00 (▼ 22%)
      Payments: 14
      Conversion rate: 100.00%
      Revenue per visitor: $58.33

      TOP SOURCES
      - X: 8 visitors, $400.00
      - Google: 4 visitors, $200.00
      - Unattributed: 0 visitors, $100.00

      Open the dashboard: https://openrev.test/sites/shop?from=2026-12-14&to=2026-12-20

      Sent by OpenRev for shop.example. Change it in OpenRev under Settings → Alerts."
    `);
  });
});
