import { describe, expect, it } from "vitest";
import type { Database } from "../src/server/db/types";
import { createApp } from "../src/server/app";
import { SPEED_BINS, SPEED_COLUMNS, SPEED_INFO, SPEED_METRICS, speedColumn } from "../src/server/lib/speed";
import { startOfLocalDay } from "../src/server/lib/time";
import { ingestEvent, type IncomingEvent } from "../src/server/services/ingest";
import { getSite, invalidateSite, type Site } from "../src/server/services/sites";
import { deleteOldSpeed, SPEED_DAILY_TARGET, speedRate, speedSampled, SPEED_VIEWS, updateSpeedRates } from "../src/server/services/speed";
import { realPostgresDb, TEST_DATABASE_URL, testDb, testRuntime } from "./helpers";
import { pgliteDb } from "./pglite";

const UA = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36";
const meta = { ip: "203.0.113.7", userAgent: UA, geo: { country: "NL", region: null, city: null, latitude: null, longitude: null } };
const DAY = 86_400_000;

let made = 0;
async function site(db: Database, settings: object = { speed: true }, timezone = "UTC"): Promise<Site> {
  const id = `speed-site-${++made}`;
  await db.run("INSERT INTO sites (id, domain, name, timezone, currency, settings, created_at) VALUES (?, 'shop.test', 'Shop', ?, 'USD', ?, 0)", [id, timezone, JSON.stringify(settings)]);
  invalidateSite(id);
  return (await getSite(db, id))!;
}

/** The counters that aren't zero, per row: { "page /pricing desktop": { l3: 1 } }. */
async function counters(db: Database, siteId: string) {
  const rows = await db.all<Record<string, unknown>>("SELECT * FROM speed_stats WHERE site_id = ?", [siteId]);
  return Object.fromEntries(
    rows.map((r) => [`${r.dim} ${r.value} ${r.device}`, Object.fromEntries(SPEED_COLUMNS.filter((c) => Number(r[c])).map((c) => [c, Number(r[c])]))]),
  );
}

describe("speed counters", () => {
  it("splits exactly at Google's limits", () => {
    for (const m of SPEED_METRICS) {
      const { limits, good, poor, column } = SPEED_INFO[m];
      expect(limits).toHaveLength(SPEED_BINS - 1);
      expect([...limits].sort((a, b) => a - b)).toEqual(limits);
      expect(limits).toContain(good);
      expect(limits).toContain(poor);
      const unit = m === "cls" ? 1000 : 1;
      expect(speedColumn(m, good / unit)).toBe(`${column}${limits.indexOf(good)}`);
      expect(speedColumn(m, (good + 1) / unit)).toBe(`${column}${limits.indexOf(good) + 1}`);
      expect(speedColumn(m, 0)).toBe(`${column}0`);
      expect(speedColumn(m, limits.at(-1)! * 2 / unit)).toBe(`${column}11`);
    }
  });

  it("refuses what isn't a plausible measurement", () => {
    for (const v of [undefined, null, "900", -1, NaN, Infinity, 1e9, {}]) expect(speedColumn("lcp", v)).toBeNull();
  });
});

describe("which visits are measured", () => {
  const s = (rate: number | null, speed = true) => ({ settings: { speed }, speed_rate: rate }) as Site;
  it("none when it's off, all without a rate, and about the rate otherwise", () => {
    expect(speedSampled(s(null, false), "session-1")).toBe(false);
    expect(speedSampled(s(null), "session-1")).toBe(true);
    const picked = Array.from({ length: 20_000 }, () => crypto.randomUUID()).filter((id) => speedSampled(s(0.1), id)).length;
    expect(picked).toBeGreaterThan(1700);
    expect(picked).toBeLessThan(2300);
    expect(speedSampled(s(0.5), "session-1")).toBe(speedSampled(s(0.5), "session-1"));
    for (const id of [undefined, null, 5, {}, ["session-1"]]) expect(speedSampled(s(0.5), id)).toBe(false);
  });
  it("aims for the daily target", () => {
    expect(speedRate(0)).toBe(1);
    expect(speedRate(SPEED_DAILY_TARGET)).toBe(1);
    expect(speedRate(SPEED_DAILY_TARGET * 10)).toBe(0.1);
  });
});

it("finds a visit's pageviews by the visit, not by reading the website's", async () => {
  const db = await testDb();
  const plan = await db.all<{ detail: string }>(`EXPLAIN QUERY PLAN ${SPEED_VIEWS}`, ["session-1", "site-1"]);
  expect(plan.map((p) => p.detail).join("\n")).toContain("USING INDEX events_session");
  expect(plan.map((p) => p.detail).join("\n")).not.toContain("events_site");
});

describe.each([
  ["sqlite", testDb],
  ["pglite", pgliteDb],
  ...(TEST_DATABASE_URL ? [["postgres", realPostgresDb]] : []),
] as [string, () => Promise<Database>][])("page speed (%s)", (_name, makeDb) => {
  async function setup(settings?: object, timezone?: string) {
    const db = await makeDb();
    const rt = await testRuntime(db);
    const s = await site(db, settings, timezone);
    const send = (body: Partial<IncomingEvent>) =>
      ingestEvent(rt, { websiteId: s.id, href: "https://shop.test/", visitorId: "visitor-1", sessionId: "session-1", ...body }, meta);
    const view = (path: string, sessionId = "session-1") => send({ type: "pageview", href: `https://shop.test${path}`, sessionId });
    const speed = (pages: object[], sessionId = "session-1") => send({ type: "speed", sessionId, pages });
    const lcps = async () => (await db.all<{ path: string; lcp: number | null }>("SELECT path, lcp FROM events WHERE site_id = ? ORDER BY ts, path", [s.id])).map((r) => [r.path, r.lcp]);
    return { db, rt, s, send, view, speed, lcps };
  }

  it("counts a page per page, country and browser, and keeps the LCP on its pageview", async () => {
    const { db, s, view, speed, lcps } = await setup();
    await view("/pricing");
    expect(await speed([{ href: "https://shop.test/pricing?utm_source=x", lcp: 2501, fcp: 900, ttfb: 120, inp: 40, cls: 0.02 }])).toMatchObject({ ok: true });
    const c = { l6: 1, f2: 1, t1: 1, i1: 1, c2: 1 };
    expect(await counters(db, s.id)).toEqual({ "page /pricing desktop": c, "country NL desktop": c, "browser Chrome desktop": c });
    expect(await lcps()).toEqual([["/pricing", 2501]]);
    // A second load of the page in the visit counts too, and doesn't change the first one's LCP.
    await speed([{ href: "https://shop.test/pricing", lcp: 30 }]);
    expect((await counters(db, s.id))["page /pricing desktop"]).toEqual({ ...c, l0: 1 });
    expect(await lcps()).toEqual([["/pricing", 2501]]);
    await db.close?.();
  });

  it("keeps the LCP on the view it was measured on, not on a later one or for the back button", async () => {
    const { db, s, view, speed, lcps } = await setup();
    const now = Date.now();
    for (const p of ["/", "/a", "/"]) await view(p);
    const views = await db.all<{ id: string; path: string }>("SELECT id, path FROM events WHERE site_id = ? ORDER BY ts, path", [s.id]);
    const home = views.filter((v) => v.path === "/");
    await db.run("UPDATE events SET ts = ? WHERE id = ?", [now - 60_000, home[0].id]);
    await db.run("UPDATE events SET ts = ? WHERE id = ?", [now - 30_000, views.find((v) => v.path === "/a")!.id]);
    await speed([{ href: "https://shop.test/", age: 10, restored: true, lcp: 30 }]);
    expect((await lcps()).map((r) => r[1])).toEqual([null, null, null]);
    expect(await speed([{ href: "https://shop.test/", age: 41 * 60_000, lcp: 900 }])).toEqual({ ok: false, reason: "unknown_page" });
    await speed([{ href: "https://shop.test/", age: 59_900, lcp: 900 }]);
    expect(await lcps()).toEqual([["/", 900], ["/a", null], ["/", null]]);
    await db.close?.();
  });

  it("counts a visit that ends on an excluded page", async () => {
    const { db, s, view, send } = await setup({ speed: true, excludedPaths: ["/admin"] });
    await view("/");
    const pages = [{ href: "https://shop.test/", lcp: 500 }, { href: "https://shop.test/admin", inp: 50 }];
    expect(await send({ type: "speed", href: "https://shop.test/admin", pages })).toMatchObject({ ok: true });
    expect(Object.keys(await counters(db, s.id)).filter((k) => k.startsWith("page"))).toEqual(["page / desktop"]);
    await db.close?.();
  });

  it("counts every page of a single-page app visit from one request", async () => {
    const { db, s, view, speed } = await setup();
    await view("/");
    await view("/app");
    await speed([{ href: "https://shop.test/", lcp: 500, inp: 10, cls: 0 }, { href: "https://shop.test/app", inp: 600, cls: 0 }]);
    const rows = await counters(db, s.id);
    expect(rows["page / desktop"]).toEqual({ l0: 1, i0: 1, c0: 1 });
    expect(rows["page /app desktop"]).toEqual({ i9: 1, c0: 1 });
    expect(rows["browser Chrome desktop"]).toEqual({ l0: 1, i0: 1, i9: 1, c0: 2 });
    await db.close?.();
  });

  it("files a measurement under the day in the website's timezone", async () => {
    const { db, s, view, speed } = await setup({ speed: true }, "Pacific/Auckland");
    await view("/");
    await speed([{ href: "https://shop.test/", lcp: 500 }]);
    const row = await db.first<{ ts: number }>("SELECT ts FROM speed_stats WHERE site_id = ? LIMIT 1", [s.id]);
    expect(Number(row?.ts)).toBe(startOfLocalDay("Pacific/Auckland", Date.now()));
    await db.close?.();
  });

  it("counts nothing for a page the visit has no pageview of, a wrong body, or when it's off", async () => {
    const { db, s, view, speed, send } = await setup();
    await view("/");
    expect(await speed([{ href: "https://shop.test/made-up", lcp: 500 }])).toEqual({ ok: false, reason: "unknown_page" });
    expect(await speed([{ href: "https://shop.test/", lcp: 500 }], "session-2")).toEqual({ ok: false, reason: "unknown_page" });
    expect(await speed([{ href: "https://shop.test/", lcp: "fast" }])).toEqual({ ok: false, reason: "unknown_page" });
    for (const pages of [undefined, [], "x", [null], { length: 3 }]) expect(await send({ type: "speed", pages })).toEqual({ ok: false, reason: "invalid_speed" });
    expect(await counters(db, s.id)).toEqual({});
    await db.run("UPDATE sites SET settings = '{}' WHERE id = ?", [s.id]);
    invalidateSite(s.id);
    expect(await speed([{ href: "https://shop.test/", lcp: 500 }])).toEqual({ ok: false, reason: "speed_off" });
    expect(await counters(db, s.id)).toEqual({});
    await db.close?.();
  });

  it("takes nothing from a visit that isn't measured, and only so much from one that is", async () => {
    const { db, s, view, speed } = await setup();
    const ids = Array.from({ length: 200 }, (_, i) => `session-${i}`);
    await db.run("UPDATE sites SET speed_rate = 0.5 WHERE id = ?", [s.id]);
    invalidateSite(s.id);
    const now = (await getSite(db, s.id))!;
    const inside = ids.find((id) => speedSampled(now, id))!;
    const outside = ids.find((id) => !speedSampled(now, id))!;
    await view("/", inside);
    await view("/", outside);
    const pages = [{ href: "https://shop.test/", lcp: 500 }];
    expect(await speed(pages, outside)).toEqual({ ok: false, reason: "not_measured" });
    // Five loads of a page, however they're sent; its other pages still count.
    expect(await speed(Array.from({ length: 10 }, () => pages[0]), inside)).toMatchObject({ ok: true });
    expect(await speed(pages, inside)).toEqual({ ok: false, reason: "too_many" });
    await view("/other", inside);
    expect(await speed([{ href: "https://shop.test/other", lcp: 500 }], inside)).toMatchObject({ ok: true });
    for (let i = 0; i < 57; i++) await speed(pages, inside);
    await view("/third", inside);
    expect(await speed([{ href: "https://shop.test/third", lcp: 500 }], inside)).toEqual({ ok: false, reason: "too_many" });
    const rows = await counters(db, s.id);
    expect([rows["page / desktop"], rows["page /other desktop"], rows["page /third desktop"]]).toEqual([{ l0: 5 }, { l0: 1 }, undefined]);
    await db.close?.();
  });

  it("counts requests that arrive at once", async () => {
    const { db, s, view, speed } = await setup();
    for (let i = 0; i < 8; i++) for (const p of ["/a", "/b"]) await view(p, `session-${i}`);
    await Promise.all(
      Array.from({ length: 8 }, (_, i) => {
        const pages = ["/a", "/b"].map((p) => ({ href: `https://shop.test${p}`, lcp: 500 }));
        return speed(i % 2 ? pages : pages.reverse(), `session-${i}`);
      }),
    );
    expect(await counters(db, s.id)).toMatchObject({ "page /a desktop": { l0: 8 }, "page /b desktop": { l0: 8 }, "browser Chrome desktop": { l0: 16 } });
    await db.close?.();
  });

  it("measures fewer visits when a website is busy, and all of them again when it isn't", async () => {
    const { db, s } = await setup();
    const now = Date.now();
    const off = await site(db, {});
    const pageviews = async (siteId: string, count: number, ts: number) => {
      const tag = `${siteId}-${ts}`;
      for (let i = 0; i < count; i += 1000) {
        await db.run(
          `WITH RECURSIVE n (i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 1000)
           INSERT INTO events (id, site_id, session_id, visitor_id, ts, type, path) SELECT ? || i, ?, 's', 'v', ${ts}, 'pageview', '/' FROM n`,
          [`${tag}-${i}-`, siteId],
        );
      }
    };
    const rate = async (id: string) => (await db.first<{ speed_rate: number | null }>("SELECT speed_rate FROM sites WHERE id = ?", [id]))?.speed_rate ?? null;
    await pageviews(s.id, 1000, now - 20 * 3_600_000);
    await pageviews(off.id, 5000, now - 1000);
    await updateSpeedRates(db, now);
    expect(await rate(s.id)).toBeNull();
    // 1,000 pageviews in the last 3 hours is a pace of 8,000 a day.
    await pageviews(s.id, 1000, now - 1000);
    await updateSpeedRates(db, now);
    expect(await rate(s.id)).toBe(0.25);
    await updateSpeedRates(db, now + 4 * 3_600_000);
    expect(await rate(s.id)).toBe(1);
    expect(await rate(off.id)).toBeNull();
    await db.close?.();
  });

  it("deletes counters after 13 months", async () => {
    const { db, s } = await setup();
    const now = Date.now();
    for (const [ts, dim] of [[now - 401 * DAY, "page"], [now - 401 * DAY, "browser"], [now - 390 * DAY, "page"]]) {
      await db.run("INSERT INTO speed_stats (site_id, dim, ts, value, device, l0) VALUES (?, ?, ?, '/', 'desktop', 1)", [s.id, dim, ts]);
    }
    expect((await deleteOldSpeed(db, now)).changes).toBe(2);
    expect(await db.all("SELECT ts FROM speed_stats")).toHaveLength(1);
    await db.close?.();
  });

  it("asks for the file only in the answer to a pageview, on a website that measures speed", async () => {
    const { db, rt, s } = await setup();
    const off = await site(db, {});
    const app = createApp(() => rt);
    const post = async (body: object) => {
      const res = await app.request("/api/events", { method: "POST", headers: { "user-agent": UA }, body: JSON.stringify({ href: "https://shop.test/", sessionId: "session-1", visitorId: "visitor-1", ...body }) });
      return res.json();
    };
    expect(await post({ type: "pageview", websiteId: s.id })).toEqual({ ok: true, load: ["speed"] });
    expect(await post({ type: "goal", name: "signup", websiteId: s.id })).toEqual({ ok: true });
    expect(await post({ type: "pageview", websiteId: off.id })).toEqual({ ok: true });
    await db.close?.();
  });
});
