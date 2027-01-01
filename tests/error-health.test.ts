// Errors on the website's pages in Site Health: which are listed, whether their visitors bought less, and who sees what.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../src/server/app";
import type { Runtime } from "../src/server/context";
import type { Database, Statement } from "../src/server/db/types";
import { digestMessage } from "../src/server/services/alerts";
import { createApiKey, createSession, SESSION_COOKIE } from "../src/server/services/auth";
import { erasePerson } from "../src/server/services/erase";
import { describeError, errorAccess, MAX_COMPARED, salesVerdict, type ErrorDetail } from "../src/server/services/error-health";
import { checkSite, healthReport, type HealthProblem } from "../src/server/services/health";
import { deleteOldErrors } from "../src/server/services/page-errors";
import { getSite, invalidateSite, type Site } from "../src/server/services/sites";
import { sharedD1 } from "./d1";
import { realPostgresDb, TEST_DATABASE_URL, testDb, testRuntime } from "./helpers";
import { pgliteDb } from "./pglite";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;

describe("whether an error costs sales", () => {
  const say = (had: [number, number], others: [number, number]) => salesVerdict({ visitors: had[0], bought: had[1] }, { visitors: others[0], bought: others[1] });
  it("is only said when the numbers carry it", () => {
    expect(say([200, 2], [1000, 100])).toBe("costs");
    expect(say([40, 0], [200, 60])).toBe("costs");
    // About the same, more, or a difference that chance explains.
    expect(say([200, 19], [1000, 100])).toBe("unclear");
    expect(say([200, 40], [1000, 100])).toBe("unclear");
    expect(say([60, 3], [1000, 100])).toBe("unclear");
  });
  it("is too early with few visitors or sales", () => {
    expect(say([29, 0], [1000, 500])).toBe("too_early");
    expect(say([200, 0], [30, 9])).toBe("too_early");
    // Two sales were to be expected: none can be chance.
    expect(say([40, 0], [1000, 50])).toBe("too_early");
    expect(say([200, 0], [1000, 0])).toBe("too_early");
    expect(say([200, 5], [0, 0])).toBe("too_early");
    expect(say([0, 0], [0, 0])).toBe("too_early");
  });
});

describe("an error in words", () => {
  const base: ErrorDetail = { type: "error", message: "TypeError: x", file: "/pay.js", line: 7, visitors: 40, pages: [{ page: "/checkout", visitors: 40 }], browsers: [{ browser: "Safari", loads: 40 }] };
  const words = (d: ErrorDetail) => describeError({ ...base, ...d } as Record<string, unknown>);
  it("says what, where, in which browser, and how it compares", () => {
    expect(words({})).toEqual({
      title: "A script fails on /checkout: TypeError: x",
      text: "40 visitors had this in the last 7 days, all in Safari. It comes from /pay.js, line 7.",
      fix: "Open the page in Safari and try what visitors do there. Give the message, file and line to whoever builds your website.",
    });
    const sales = (verdict: "costs" | "unclear" | "too_early") => words({ sales: { verdict, page: "/checkout", with: { visitors: 40, bought: 1 }, without: { visitors: 1200, bought: 300 } } }).text;
    expect(sales("costs")).toContain("Of the 40 visitors who had it on /checkout, 1 bought. Of the 1,200 visitors who saw that page in the same days without it, 300 did. So it probably costs you sales.");
    expect(sales("unclear")).toContain("That's no clear difference.");
    expect(sales("too_early")).toContain("It's too early to say");
    expect(words({ sales: { verdict: "too_early" } }).text).toContain("fewer than 30 visitors had it");
    expect(words({ sales: { verdict: "too_many" } }).text).toContain("only for the 10 errors with the most visitors");
    expect(words({ file: "", browsers: [{ browser: "Safari", loads: 5 }, { browser: "Chrome", loads: 5 }] }).text).toBe("40 visitors had this in the last 7 days. It comes from line 7 of the page itself.");
    expect(words({ type: "script", message: "", file: "js.pay.test/v3" }).title).toBe("A script doesn't load on /checkout: js.pay.test/v3");
    expect(words({ type: "style", message: "", file: "/a.css" }).title).toBe("A stylesheet doesn't load on /checkout: /a.css");
  });
  it("says less without the text, and nothing once it's deleted", () => {
    const { message: _m, file: _f, line: _l, ...some } = base;
    const w = describeError(some as Record<string, unknown>);
    expect(JSON.stringify(w)).not.toMatch(/TypeError|pay\.js|line 7/);
    expect(w.fix).toContain("An owner or admin can see which error it is");
    expect(describeError({}).title).toBe("A script fails");
  });
});

/* eslint-disable @typescript-eslint/no-explicit-any */
describe.each([
  ["sqlite", testDb],
  ["pglite", pgliteDb],
  ["d1", sharedD1()],
  ...(TEST_DATABASE_URL ? [["postgres", realPostgresDb]] : []),
] as [string, () => Promise<Database>][])("errors in Site Health (%s)", (_name, makeDb) => {
  const NOW = Date.now();
  let db: Database;
  let rt: Runtime;
  let site: Site;
  let sent: any[];
  let ids = 0;

  const settings = async (value: object) => {
    await db.run("UPDATE sites SET settings = ? WHERE id = 'site'", [JSON.stringify({ errors: true, ...value })]);
    invalidateSite("site");
    site = (await getSite(db, "site"))!;
  };
  beforeEach(async () => {
    db = await makeDb();
    sent = [];
    rt = { ...(await testRuntime(db)), postPublic: async (_url, body) => (sent.push(JSON.parse(body)), { status: 200, body: "" }) };
    await db.run("INSERT INTO sites (id, domain, name, created_at, timezone, share_token) VALUES ('site', 'shop.test', 'x', 0, 'UTC', 'sharetokenabcdefgh')");
    await settings({});
  }, 30_000);
  afterEach(async () => {
    vi.restoreAllMocks();
    await db.close?.();
  });

  /** Many rows per INSERT, as few as D1 takes. */
  const write = async (statements: Statement[]) => {
    const by = new Map<string, Statement[]>();
    for (const s of statements) by.set(s.sql, [...(by.get(s.sql) ?? []), s]);
    const all: Statement[] = [];
    for (const [sql, rows] of by) {
      const [head, values] = sql.split(" VALUES ");
      const size = Math.floor(90 / rows[0].params!.length);
      for (let i = 0; i < rows.length; i += size) all.push({ sql: `${head} VALUES ${rows.slice(i, i + size).map(() => values).join(", ")}`, params: rows.slice(i, i + size).flatMap((r) => r.params!) });
    }
    await db.batch(all);
  };
  interface Visit {
    page?: string;
    host?: string;
    at?: number;
    error?: string;
    errorPage?: string;
    paid?: number;
    type?: string;
    visitor?: string;
  }
  /** Visitors who see a page, and may have an error on it and buy. */
  const visits = (count: number, o: Visit = {}): Statement[] =>
    Array.from({ length: count }, () => {
      const id = `v${++ids}`;
      const visitor = o.visitor ?? id;
      const at = o.at ?? NOW - 2 * DAY;
      const page = o.page ?? "/checkout";
      return [
        { sql: "INSERT INTO sessions (id, site_id, visitor_id, started_at, last_seen_at, source, channel, entry_page, pageviews) VALUES (?, 'site', ?, ?, ?, 'Direct', 'Direct', ?, 1)", params: [id, visitor, at, at, page] },
        { sql: "INSERT INTO events (id, site_id, session_id, visitor_id, ts, type, path, status, hostname) VALUES (?, 'site', ?, ?, ?, 'pageview', ?, 200, ?)", params: [id, id, visitor, at, page, o.host ?? "shop.test"] },
        ...(o.error ? [{ sql: "INSERT INTO error_visits (site_id, error, session_id, page, visitor_id, ts) VALUES ('site', ?, ?, ?, ?, ?)", params: [o.error, id, o.errorPage ?? page, visitor, at + 2000] }] : []),
        ...(o.paid !== undefined ? [{ sql: "INSERT INTO payments (id, site_id, provider, transaction_id, ts, type, amount, currency, revenue, revenue_currency, visitor_id, created_at) VALUES (?, 'site', 'stripe', ?, ?, ?, 100, 'USD', 100, 'USD', ?, 0)", params: [id, id, at + o.paid, o.type ?? "new", visitor] }] : []),
      ];
    }).flat();
  const text = (error: string, o: { page?: string; browser?: string; kind?: string; message?: string; file?: string; loads?: number; at?: number } = {}): Statement => ({
    sql: "INSERT INTO error_days (site_id, day, error, page, browser, kind, message, file, line, loads, left_out, different, shared) VALUES ('site', ?, ?, ?, ?, ?, ?, ?, 7, ?, 0, 0, 1)",
    params: [new Date(o.at ?? NOW - 2 * DAY).toISOString().slice(0, 10), error, o.page ?? "/checkout", o.browser ?? "Safari", o.kind ?? "error", o.message ?? `TypeError: secret ${error}`, o.file ?? "/pay.js", o.loads ?? 5],
  });
  const ALL = { texts: true, watch: true };
  const report = async (now = NOW, o: Partial<Parameters<typeof healthReport>[2]> = {}) => (await healthReport(db, site, { revenue: true, errors: ALL, now, ...o })) as { problems: HealthProblem[]; ignored: HealthProblem[]; ended: HealthProblem[]; page_errors?: { on: boolean; collected: boolean; left_out: { day: string; errors: number }[] } };
  const errors = async (now = NOW, o = {}) => (await report(now, o)).problems.filter((p) => p.kind === "script_error");
  const check = async (now = NOW) => {
    // As runHealthChecks does, which takes the websites whose turn it is.
    await db.run("INSERT INTO health_runs (site_id, kind, ran_at) VALUES ('site', 'data', ?) ON CONFLICT (site_id, kind) DO UPDATE SET ran_at = excluded.ran_at", [now]);
    const news = await checkSite(rt, site, now);
    await news?.send();
  };

  it("are listed once three visitors had them, and go when nobody has them any more", async () => {
    await db.run("INSERT INTO alerts (id, site_id, type, channel, config, enabled, created_at) VALUES ('a', 'site', 'health', 'webhook', ?, 1, 0)", [JSON.stringify({ url: "https://hooks.example.com/x" })]);
    await write(visits(5, { page: "/" }));
    await check(NOW - 6 * HOUR);
    await write([
      ...visits(3, { error: "several" }),
      ...visits(1, { error: "several", page: "/cart" }),
      ...visits(3, { error: "one-visitor", visitor: "same" }),
      ...visits(2, { error: "two" }),
      ...visits(5, { error: "old", at: NOW - 4 * DAY }),
      text("several", { message: "TypeError: older", at: NOW - 3 * DAY, loads: 9 }),
      text("several"),
      text("several", { browser: "Chrome", loads: 2, page: "/cart" }),
      ...["one-visitor", "two", "old"].map((e) => text(e)),
    ]);
    await check();
    const [p, ...more] = await errors();
    expect(more).toEqual([]);
    expect(p).toMatchObject({ target: "several", level: "medium", visits: 4, revenue: 0, title: "A script fails on /checkout: TypeError: secret several" });
    expect(p.detail).toEqual({
      type: "error",
      message: "TypeError: secret several",
      file: "/pay.js",
      line: 7,
      visitors: 4,
      pages: [{ page: "/checkout", visitors: 3 }, { page: "/cart", visitors: 1 }],
      browsers: [{ browser: "Safari", loads: 14 }, { browser: "Chrome", loads: 2 }],
      // Nothing was ever sold.
      sales: null,
    });
    expect(p.text).toBe("4 visitors had this in the last 7 days, most in Safari, also on 1 other page. It comes from /pay.js, line 7.");
    // The alert says that a script fails, and not which text.
    expect(sent).toHaveLength(1);
    // With its address made unclickable.
    expect(sent[0].title.replace(/\u200b/g, "")).toBe("🩺 New problem: A script fails on /checkout");
    expect(JSON.stringify(sent)).not.toMatch(/secret|pay\.js/);
    // Nor does the weekly email.
    const { look } = await digestMessage(rt, site, "weekly", NOW, { revenue: true });
    expect(look!.map((l) => l.text.replace(/\u200b/g, ""))).toContain("Site Health found a new problem: A script fails on /checkout.");
    await check(NOW + 6 * HOUR);
    expect(sent).toHaveLength(1);
    await check(NOW + 2 * DAY);
    expect(await errors(NOW + 2 * DAY)).toEqual([]);
    expect((await report(NOW + 2 * DAY)).ended.map((e) => e.target)).toEqual(["several"]);
  });

  it("cost sales when their visitors bought less than the others on the page, in the same days", async () => {
    await write([
      ...visits(40, { error: "e" }),
      ...visits(1, { error: "e", paid: HOUR }),
      // Still has time to buy.
      ...visits(3, { error: "e", at: NOW - HOUR / 2 }),
      ...visits(60, { paid: HOUR }),
      ...visits(100),
      // None of these belong in the comparison: another host or page, before it began, or the error on another page only.
      ...visits(7, { host: "blog.shop.test" }),
      ...visits(7, { page: "/pricing", paid: HOUR }),
      ...visits(7, { at: NOW - 5 * DAY, paid: HOUR }),
      ...visits(7, { error: "e", errorPage: "/pricing" }),
      // Bought before they came, or only renewed.
      ...visits(2, { paid: -HOUR }),
      ...visits(2, { paid: HOUR, type: "renewal" }),
      text("e"),
    ]);
    await check();
    const [p] = await errors();
    expect(p.detail.sales).toEqual({ verdict: "costs", page: "/checkout", at: NOW, with: { visitors: 41, bought: 1 }, without: { visitors: 164, bought: 60 } });
    expect([p.level, p.revenue]).toEqual(["high", 0]);
    expect(p.text).toContain("So it probably costs you sales.");
    // Who doesn't see revenue doesn't hear of it in any way.
    const [q] = await errors(NOW, { revenue: false });
    expect(q.level).toBe("medium");
    expect(JSON.stringify(q)).not.toMatch(/bought|sales|costs/);
  });

  it("are compared once a day, and at once when enough visitors had them", async () => {
    await write([...visits(20, { error: "e" }), ...visits(60, { paid: HOUR }), ...visits(100), text("e")]);
    const sales = async (now: number) => ((await errors(now))[0].detail as ErrorDetail).sales!;
    await check();
    expect(await sales(NOW)).toEqual({ verdict: "too_early" });
    await write(visits(20, { error: "e" }));
    await check(NOW + 6 * HOUR);
    expect(await sales(NOW + 6 * HOUR)).toMatchObject({ verdict: "costs", at: NOW + 6 * HOUR, with: { visitors: 40 } });
    await write(visits(10, { error: "e", at: NOW - DAY }));
    await check(NOW + 12 * HOUR);
    expect(await sales(NOW + 12 * HOUR)).toMatchObject({ at: NOW + 6 * HOUR, with: { visitors: 40 } });
    expect((await errors(NOW + 12 * HOUR))[0].detail).toMatchObject({ visitors: 50 });
    await check(NOW + 30 * HOUR);
    expect(await sales(NOW + 30 * HOUR)).toMatchObject({ at: NOW + 30 * HOUR, with: { visitors: 50 } });
  });

  it("aren't said to cost sales when it's too early, or when there's no clear difference", async () => {
    await write([
      ...visits(29, { error: "few" }),
      ...visits(40, { error: "same", page: "/cart" }),
      ...visits(12, { error: "same", page: "/cart", paid: HOUR }),
      ...visits(60, { page: "/cart", paid: HOUR }),
      ...visits(200, { page: "/cart" }),
      ...visits(40, { error: "nosales", page: "/blog" }),
      ...visits(200, { page: "/blog" }),
      ...["few", "same", "nosales"].map((e) => text(e)),
    ]);
    await check();
    const by = Object.fromEntries((await errors()).map((p) => [p.target, p]));
    expect(by.few.detail.sales).toEqual({ verdict: "too_early" });
    expect(by.same.detail.sales).toMatchObject({ verdict: "unclear", with: { visitors: 52, bought: 12 }, without: { visitors: 260, bought: 60 } });
    expect(by.nosales.detail.sales).toMatchObject({ verdict: "too_early", with: { visitors: 40, bought: 0 }, without: { visitors: 200, bought: 0 } });
    expect(Object.values(by).map((p) => p.level)).toEqual(["medium", "medium", "medium"]);
  });

  it("are listed up to a limit, and compared up to one", async () => {
    const many = Array.from({ length: 25 }, (_, i) => `e${String(i).padStart(2, "0")}`);
    await write([...many.flatMap((e, i) => [...visits(i < MAX_COMPARED + 1 ? 40 - i : 3, { error: e }), text(e)]), ...visits(1, { paid: HOUR })]);
    await check();
    const list = await errors();
    expect(list.map((p) => p.target).sort()).toEqual(many.slice(0, 20));
    const verdicts = Object.fromEntries(list.map((p) => [p.target, (p.detail as ErrorDetail).sales!.verdict]));
    expect(verdicts.e10).toBe("too_many");
    expect(Object.values(verdicts).filter((v) => v === "too_many")).toHaveLength(1);
    expect(list.filter((p) => (p.detail as ErrorDetail).sales!.with)).toHaveLength(MAX_COMPARED);
    // One that's listed stays when others get more visitors.
    await write([...visits(20, { error: "e24" }), ...visits(20, { error: "new" }), text("new")]);
    await check(NOW + HOUR);
    expect((await errors(NOW + HOUR)).map((p) => p.target).sort()).toEqual(many.slice(0, 20));
  });

  it("link a recording that ran while it happened, for who may watch", async () => {
    await settings({ replay: { enabled: true } });
    await write([...visits(3, { error: "e" }), text("e")]);
    const [first, second, third] = [ids - 2, ids - 1, ids].map((i) => `v${i}`);
    const record = (id: string, session: string, from: number, to: number, deleted: number | null = null) =>
      db.run("INSERT INTO replay_recordings (id, site_id, session_id, visitor_id, started_at, last_at, parts, deleted_at) VALUES (?, 'site', ?, ?, ?, ?, 1, ?)", [id, session, session, from, to, deleted]);
    const at = NOW - 2 * DAY;
    await record("rec-good", first, at, at + 60_000);
    await record("rec-ended", second, at - 60_000, at + 1000);
    await record("rec-deleted", third, at, at + 60_000, NOW);
    await check();
    expect((await errors())[0].detail.recording).toBe("rec-good");
    expect((await errors(NOW, { errors: { texts: true, watch: false } }))[0].detail).not.toHaveProperty("recording");
    // Deleted since.
    await db.run("UPDATE replay_recordings SET deleted_at = 1 WHERE id = 'rec-good'");
    expect((await errors())[0].detail).not.toHaveProperty("recording");
  });

  it("tell of every day of the week, also after the clocks changed", async () => {
    await db.run("UPDATE sites SET timezone = 'America/New_York' WHERE id = 'site'");
    await settings({});
    // Half past midnight in New York, on the day after one of 23 hours, and after one of 25.
    for (const [now, day] of [["2027-03-15T04:30:00Z", "2027-03-14"], ["2027-11-08T05:30:00Z", "2027-11-07"]]) {
      const last = Array.from({ length: 8 }, (_, i) => new Date(Date.parse(day) + (1 - i) * DAY).toISOString().slice(0, 10));
      await write(last.map((d) => ({ sql: "INSERT INTO error_days (site_id, day, error, page, browser, kind, message, file, loads, left_out, different, shared) VALUES ('site', ?, '', '', '', '', '', '', 5, 1, 1, 1)", params: [d] })));
      const told = (await report(Date.parse(now))).page_errors!.left_out.map((l) => l.day);
      expect(told.sort()).toEqual(last.slice(0, 7).sort());
    }
  });

  it("search the pageviews only when visitors are compared", async () => {
    const asked: string[] = [];
    const first = db.first;
    db.first = ((sql: string, params?: never) => (asked.push(sql), first.call(db, sql, params))) as Database["first"];
    const searched = async (now = NOW) => {
      asked.length = 0;
      await check(now);
      return asked.filter((sql) => sql.includes("OFFSET 100000")).length;
    };
    rt = { ...rt, db };
    await write([...visits(5, { error: "e" }), text("e"), ...visits(1, { paid: HOUR })]);
    expect(await searched()).toBe(0);
    await write(visits(40, { error: "e" }));
    expect(await searched(NOW + HOUR)).toBe(1);
    expect(await searched(NOW + 2 * HOUR)).toBe(0);
  });

  it("leave out excluded pages, say how many were left out, and are gone once turned off", async () => {
    await write([...visits(3, { error: "e" }), ...visits(4, { error: "e", page: "/admin/x" }), ...visits(3, { error: "admin", page: "/admin/y" }), text("e"), text("admin")]);
    await db.run("INSERT INTO error_days (site_id, day, error, page, browser, kind, message, file, loads, left_out, different, shared) VALUES ('site', ?, '', '', '', '', '', '', 5, 12, 1, 1)", [new Date(NOW - DAY).toISOString().slice(0, 10)]);
    await settings({ excludedPaths: ["/admin/*"] });
    await check();
    expect((await errors()).map((p) => [p.target, (p.detail as ErrorDetail).pages])).toEqual([["e", [{ page: "/checkout", visitors: 3 }]]]);
    expect((await report()).page_errors).toEqual({ on: true, collected: true, left_out: [{ day: new Date(NOW - DAY).toISOString().slice(0, 10), errors: 12 }] });
    await settings({ errors: false });
    const off = await report();
    expect([off.page_errors, off.problems.filter((p) => p.kind === "script_error")]).toEqual([{ on: false, collected: false, left_out: [] }, []]);
  });

  it("name their pages without emails, and compare by the page as it is", async () => {
    const page = "/u/jane@example.com/pay";
    await write([...visits(40, { error: "e", page }), ...visits(5, { error: "e", page: "/u/bob%40example.com/pay" }), ...visits(100, { page, paid: HOUR }), text("e")]);
    await check();
    const [p] = await errors();
    expect(p.detail.pages).toEqual([{ page: "/u/[email]/pay", visitors: 45 }]);
    expect(p.detail.sales).toMatchObject({ verdict: "costs", page: "/u/[email]/pay", with: { visitors: 40, bought: 0 }, without: { visitors: 100, bought: 100 } });
    expect(JSON.stringify(await db.all("SELECT * FROM health_problems"))).not.toMatch(/jane|bob/);
    // Compared once a day: the page is the same one at the next check.
    await check(NOW + HOUR);
    expect(((await errors(NOW + HOUR))[0].detail.sales as { at: number }).at).toBe(NOW);
  });

  it("lose a page in Site Health that only an erased person had, until the next check", async () => {
    await write([...visits(3, { error: "e" }), ...visits(1, { error: "e", page: "/u/jane-roe", visitor: "jane" }), ...visits(4, { error: "other" }), ...visits(1, { error: "other", visitor: "jane" }), text("e"), text("other")]);
    await check();
    const stored = async () => Object.fromEntries((await db.all<{ target: string; detail: string }>("SELECT target, detail FROM health_problems WHERE kind = 'script_error'")).map((r) => [r.target, r.detail]));
    expect((await stored()).e).toContain("jane-roe");
    const { other } = await stored();
    await erasePerson(rt, site, { visitorId: "jane" });
    expect(await stored()).toEqual({ e: "{}", other });
    await check(NOW + HOUR);
    expect(JSON.parse((await stored()).e)).toMatchObject({ message: "TypeError: secret e", pages: [{ page: "/checkout", visitors: 3 }] });
  });

  it("lose their text in Site Health when it's deleted elsewhere", async () => {
    await write([...visits(3, { error: "e" }), text("e")]);
    const people = [ids - 2, ids - 1, ids].map((i) => `v${i}`);
    await write([...visits(3, { error: "stays" }), text("stays")]);
    await check();
    const stored = async () => (await db.all<{ target: string; detail: string }>("SELECT target, detail FROM health_problems WHERE kind = 'script_error' ORDER BY target")).map((r) => [r.target, r.detail.includes("secret")]);
    expect(await stored()).toEqual([["e", true], ["stays", true]]);
    for (const visitorId of people) await erasePerson(rt, site, { visitorId });
    expect(await stored()).toEqual([["e", false], ["stays", true]]);
    expect((await errors()).find((p) => p.target === "e")!.title).toBe("A script fails");
    await deleteOldErrors(rt, NOW + 40 * DAY);
    expect(await stored()).toEqual([["e", false], ["stays", false]]);
  });

  it("show each reader what they may see, everywhere", async () => {
    const app = createApp(() => rt);
    await write([...visits(40, { error: "e" }), ...visits(60, { paid: HOUR }), ...visits(100), text("e")]);
    await settings({ replay: { enabled: true, viewers: true } });
    const session = `v${ids - 199}`;
    await db.run("INSERT INTO replay_recordings (id, site_id, session_id, visitor_id, started_at, last_at, parts) VALUES ('rec-1', 'site', ?, ?, ?, ?, 1)", [session, session, NOW - 3 * DAY, NOW]);
    await check();
    const as = async (role: string, revenue: number) => {
      const id = `${role}${revenue}`;
      await db.run("INSERT INTO users (id, email, name, password_hash, created_at) VALUES (?, ?, 'U', 'x', 0)", [id, `${id}@example.com`]);
      await db.run("INSERT INTO site_members (site_id, user_id, role, can_see_revenue, created_at) VALUES ('site', ?, ?, ?, 0)", [id, role, revenue]);
      const { key } = await createApiKey(db, { userId: id, siteId: "site", name: "k" });
      const bearer = { Authorization: `Bearer ${key}`, "Content-Type": "application/json" };
      const [dash, api, mcp] = [
        await app.request("http://openrev.test/api/sites/site/stats/health", { headers: { Cookie: `${SESSION_COOKIE}=${await createSession(db, id)}` } }),
        await app.request("http://openrev.test/api/v1/analytics/health", { headers: bearer }),
        await app.request("http://openrev.test/mcp", { method: "POST", headers: bearer, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "get_site_health", arguments: {} } }) }),
      ];
      expect([dash.status, api.status, mcp.status]).toEqual([200, 200, 200]);
      const see = (r: any) => {
        const p = r.problems.find((x: any) => x.kind === "script_error");
        const all = JSON.stringify(p);
        return [/secret|pay\.js/.test(all), /bought|sales|"high"/.test(all), all.includes("rec-1")];
      };
      return [see(await dash.json()), see(((await api.json()) as any).data), see(JSON.parse(((await mcp.json()) as any).result.content[0].text))];
    };
    // [the text, the buying numbers, a recording], in the dashboard, the API and for an assistant.
    expect(await as("owner", 1)).toEqual([[true, true, true], [true, true, false], [true, true, false]]);
    expect(await as("admin", 0)).toEqual([[true, false, true], [true, false, false], [true, false, false]]);
    expect(await as("viewer", 1)).toEqual([[false, true, true], [false, true, false], [false, true, false]]);
    expect(await as("viewer", 0)).toEqual([[false, false, true], [false, false, false], [false, false, false]]);
    expect(errorAccess("viewer", { ...site, settings: {} }, false)).toEqual({ texts: false, watch: false });
    // A share link has no Health, but on a demo instance. Its data is made up, so the errors are there with their texts.
    const share = () => app.request("http://openrev.test/api/share/sharetokenabcdefgh/stats/health");
    expect((await share()).status).toBe(403);
    rt.config.demoMode = true;
    const res = await share();
    expect(res.status).toBe(200);
    const shown = (await res.json()) as any;
    expect(shown.page_errors).toMatchObject({ on: true });
    const shared = JSON.stringify(shown.problems.find((p: any) => p.kind === "script_error"));
    expect(shared).toMatch(/secret/);
    expect(shared).toMatch(/bought/);
    expect(shared).not.toContain("rec-1");
    // With revenue hidden, nothing tells of sales.
    await settings({ replay: { enabled: true, viewers: true }, hideRevenue: true });
    const hidden = JSON.stringify((await (await share()).json()) as any);
    expect(hidden).toMatch(/script_error/);
    expect(hidden).not.toMatch(/bought|"sales"|"high"/);
    // Turned off, none of it is there.
    await db.run("UPDATE sites SET settings = '{}' WHERE id = 'site'");
    expect(await (await share()).text()).not.toMatch(/script_error|secret/);
  });

  it("aren't compared while someone waits for the page", async () => {
    await write([...visits(3, { error: "e" }), text("e")]);
    await check();
    const seen: string[] = [];
    const spy = { ...db, all: (sql: string, p?: any) => (seen.push(sql), db.all(sql, p)), first: (sql: string, p?: any) => (seen.push(sql), db.first(sql, p)) } as Database;
    await healthReport(spy, site, { revenue: true, errors: ALL, now: NOW });
    expect(seen.length).toBeGreaterThan(2);
    expect(seen.filter((sql) => /\b(events|sessions|payments|error_visits)\b/.test(sql))).toEqual([]);
  });
});
