import { afterEach, describe, expect, it, vi } from "vitest";
import type { PublicResponse, Runtime } from "../src/server/context";
import { createApp } from "../src/server/app";
import type { Database } from "../src/server/db/types";
import { healthReport, runHealthChecks } from "../src/server/services/health";
import { openWebsite, runSiteChecks, stopSiteChecks } from "../src/server/services/health-check";
import { getSite, invalidateSite, type Site } from "../src/server/services/sites";
import { realPostgresDb, TEST_DATABASE_URL, testDb, testRuntime } from "./helpers";
import { pgliteDb } from "./pglite";

const MINUTE = 60_000;
const DAY = 86_400_000;
const NOW = Date.UTC(2026, 10, 20, 12);

type Answer = Partial<PublicResponse> | Error;
const html = (body: string, o: Partial<PublicResponse> = {}): Partial<PublicResponse> => ({ headers: { "content-type": "text/html; charset=utf-8" }, body, ...o });
/** A page with nothing wrong. */
const good = (s: Site, path: string, extra = "") =>
  html(`<html><head><title>T</title><meta name="description" content="d"><link rel="canonical" href="https://shop.test${path}"><script src="/js/script.js" data-website-id="${s.id}"></script>${extra}</head><body></body></html>`);
const moved = (location: string): Partial<PublicResponse> => ({ status: 301, headers: { location } });

let made = 0;
async function site(db: Database, settings: object = { siteCheck: true }): Promise<Site> {
  const id = `check-site-${++made}`;
  await db.run("INSERT INTO sites (id, domain, name, timezone, currency, settings, created_at, share_token) VALUES (?, 'shop.test', 'Shop', 'UTC', 'USD', ?, 0, ?)", [id, JSON.stringify(settings), `checktoken${made}abcdefg`]);
  invalidateSite(id);
  return (await getSite(db, id))!;
}
let ids = 0;
async function visits(db: Database, s: Site, path: string, times: number, o: { ts?: number; channel?: string; status?: number; host?: string } = {}) {
  const ts = o.ts ?? NOW - DAY;
  for (let i = 0; i < times; i++) {
    const id = `c${++ids}`;
    await db.batch([
      { sql: "INSERT INTO sessions (id, site_id, visitor_id, started_at, last_seen_at, source, channel, entry_page, hostname, pageviews) VALUES (?, ?, ?, ?, ?, 'x', ?, ?, ?, 1)", params: [id, s.id, id, ts, ts, o.channel ?? "Direct", path, o.host ?? "shop.test"] },
      { sql: "INSERT INTO events (id, site_id, session_id, visitor_id, ts, type, path, status, hostname) VALUES (?, ?, ?, ?, ?, 'pageview', ?, ?, ?)", params: [id, s.id, id, id, ts, path, o.status ?? 200, o.host ?? "shop.test"] },
    ]);
  }
}

describe.each([
  ["SQLite", testDb],
  ["PGlite", pgliteDb],
  ...(TEST_DATABASE_URL ? [["PostgreSQL", realPostgresDb] as [string, () => Promise<Database>]] : []),
])("the daily look at a website (%s)", (_name, makeDb) => {
  let db: Database;
  afterEach(() => db.close?.());
  /** A website that answers from a list; anything else is a 404. */
  async function setup(answers: Record<string, Answer> = {}) {
    db = await makeDb();
    const web: Record<string, Answer> = {
      "https://shop.test/robots.txt": { body: "User-agent: *\nAllow: /", certificateEnds: NOW + 60 * DAY },
      "http://shop.test/": moved("https://shop.test/"),
      "https://shop.test/sitemap.xml": { body: "<urlset></urlset>" },
      ...answers,
    };
    const asked: string[] = [];
    const sent: { title: string; text: string; data: { total: number } }[] = [];
    const rt: Runtime = {
      ...(await testRuntime(db)),
      openPage: async (url) => {
        asked.push(url.href);
        const a = web[url.href] ?? { status: 404 };
        if (a instanceof Error) throw a;
        return { status: 200, headers: {}, body: "", truncated: false, certificateEnds: null, ...a };
      },
      postPublic: async (_url, body) => (sent.push(JSON.parse(body)), { status: 200, body: "" }),
    };
    const alert = (s: Site) => db.run("INSERT INTO alerts (id, site_id, type, channel, config, enabled, created_at) VALUES (?, ?, 'health', 'webhook', ?, 1, 0)", [`alert-${s.id}`, s.id, JSON.stringify({ url: "https://hooks.example.com/x" })]);
    const look = (now = NOW) => runSiteChecks(rt, now, { pauseMs: 0 });
    const report = (s: Site, now = NOW) => healthReport(db, s, { revenue: true, now });
    const kinds = async (s: Site, now = NOW) => ((await report(s, now)) as { problems: { kind: string; target: string }[] }).problems.map((p) => `${p.kind} ${p.target}`.trim()).sort();
    return { rt, web, asked, sent, alert, look, report, kinds };
  }

  it("asks nothing until it's turned on, and nothing of other websites", async () => {
    const t = await setup();
    const off = await site(db, {});
    await site(db, { siteCheck: false });
    await t.look();
    expect(t.asked).toEqual([]);
    expect(await t.report(off)).toMatchObject({ site_check: { on: false, checked_at: null, outcome: null, pages: 0 } });
  });

  it("finds nothing wrong on a good website, and looks once a day", async () => {
    const t = await setup();
    const s = await site(db);
    t.web["https://shop.test/"] = good(s, "/");
    t.web["https://shop.test/pricing"] = good(s, "/pricing");
    await visits(db, s, "/pricing", 3);
    await t.look();
    expect(t.asked).toEqual(["https://shop.test/robots.txt", "http://shop.test/", "https://shop.test/sitemap.xml", "https://shop.test/", "https://shop.test/pricing"]);
    expect(await t.report(s)).toMatchObject({ problems: [], site_check: { on: true, checked_at: NOW, outcome: "ok", pages: 2 } });
    await t.look(NOW + DAY - MINUTE);
    expect(t.asked).toHaveLength(5);
    await t.look(NOW + DAY);
    expect(t.asked).toHaveLength(10);
  });

  it("finds what's wrong with pages, and says each in words", async () => {
    const t = await setup({
      "https://shop.test/robots.txt": { body: "User-agent: Googlebot\nDisallow: /\nUser-agent: *\nAllow: /", certificateEnds: NOW + 5 * DAY },
      "http://shop.test/": { status: 200 },
      "https://shop.test/sitemap.xml": { body: "<urlset><url><loc>https://shop.test/order/thank-you</loc></url><url><loc>https://shop.test/lost</loc></url></urlset>" },
      "https://shop.test/ad?utm_source=openrev_check": moved("/ad/"),
      "https://shop.test/loop": moved("/loop"),
    });
    const s = await site(db);
    t.web["https://shop.test/"] = good(s, "/", '<img src="http://cdn.test/a.png">');
    t.web["https://shop.test/ad/"] = good(s, "/ad/");
    t.web["https://shop.test/hidden"] = { ...good(s, "/hidden"), headers: { "content-type": "text/html", "x-robots-tag": "noindex" } };
    t.web["https://shop.test/copy"] = html(`<head><title>T</title><meta name=description content=d><link rel=canonical href="https://other.test/x"><script data-website-id="${s.id}"></script></head>`);
    t.web["https://shop.test/bare"] = html(`<head><script data-website-id="${s.id}"></script></head>`);
    t.web["https://shop.test/order/thank-you"] = html("<head><title>Thanks</title></head>");
    await visits(db, s, "/ad", 3, { channel: "Paid Search" });
    for (const p of ["/hidden", "/copy", "/bare", "/loop"]) await visits(db, s, p, 3);
    await t.look();
    expect(await t.kinds(s)).toEqual(
      ["broken_page /loop", "broken_page /lost", "canonical_away /copy", "certificate", "missing_tags /bare", "mixed_content /", "no_https", "no_script /order/thank-you", "noindex /hidden", "robots_blocked", "tags_lost /ad"].sort(),
    );
    const { problems } = (await t.report(s)) as { problems: { title: string; text: string; fix: string }[] };
    for (const p of problems) expect(p.title + p.text + p.fix).not.toMatch(/undefined|NaN|null|Invalid/);
  });

  it("says a website is down only when it fails again and no visits come in", async () => {
    const t = await setup();
    const s = await site(db);
    await t.alert(s);
    t.web["https://shop.test/"] = good(s, "/");
    await t.look();
    const refused = new Error("connect ECONNREFUSED");
    for (const h of ["https://shop.test", "https://www.shop.test"]) t.web[`${h}/robots.txt`] = refused;
    const later = NOW + DAY;
    await t.look(later);
    expect(await t.kinds(s, later)).toEqual([]);
    expect(await t.report(s, later)).toMatchObject({ site_check: { outcome: "no_answer" } });
    await t.look(later + 29 * MINUTE);
    expect(await t.report(s, later)).toMatchObject({ site_check: { checked_at: later } });
    // A visit came in: it's OpenRev that isn't let in.
    await visits(db, s, "/", 1, { ts: later + 20 * MINUTE });
    await t.look(later + 30 * MINUTE);
    expect(await t.report(s, later + 30 * MINUTE)).toMatchObject({ problems: [], site_check: { outcome: "refused" } });
    const next = later + 2 * DAY;
    await t.look(next);
    expect(t.sent).toEqual([]);
    await t.look(next + 30 * MINUTE);
    expect(await t.kinds(s, next + 30 * MINUTE)).toEqual(["site_down"]);
    expect(t.sent.map((x) => x.title).join()).toContain("doesn't answer");
    t.web["https://shop.test/robots.txt"] = { status: 404 };
    await t.look(next + 60 * MINUTE);
    expect(await t.kinds(s, next + 60 * MINUTE)).toEqual([]);
    expect(t.sent).toHaveLength(1);
  });

  it("looks again at a page with a problem the next day, and keeps the problem when it isn't let in", async () => {
    const t = await setup();
    const s = await site(db);
    await t.alert(s);
    t.web["https://shop.test/"] = good(s, "/");
    for (let i = 0; i < 12; i++) {
      t.web[`https://shop.test/p${i}`] = good(s, `/p${i}`);
      await visits(db, s, `/p${i}`, 15 - i);
    }
    await t.look();
    // Those whose turn wasn't yesterday are opened today.
    delete t.web["https://shop.test/p9"];
    await t.look(NOW + DAY);
    expect(await t.kinds(s, NOW + DAY)).toEqual(["broken_page /p9"]);
    expect(t.sent).toHaveLength(1);
    t.web["https://shop.test/"] = { status: 403 };
    await t.look(NOW + 2 * DAY);
    expect(await t.kinds(s, NOW + 2 * DAY)).toEqual(["broken_page /p9"]);
    // The checks of OpenRev's own data leave it alone.
    await runHealthChecks(t.rt, NOW + 2 * DAY);
    expect(await t.kinds(s, NOW + 2 * DAY)).toContain("broken_page /p9");
    t.web["https://shop.test/"] = good(s, "/");
    t.web["https://shop.test/p9"] = good(s, "/p9");
    await t.look(NOW + 3 * DAY);
    expect(await t.kinds(s, NOW + 3 * DAY)).not.toContain("broken_page /p9");
    expect(t.asked.length).toBeLessThanOrEqual(4 * 24);
  });

  it("follows robots.txt, and leaves out addresses that do something", async () => {
    const t = await setup({ "https://shop.test/robots.txt": { body: "User-agent: *\nDisallow: /private" } });
    const s = await site(db);
    t.web["https://shop.test/"] = good(s, "/");
    for (const p of ["/private/x", "/logout", "/unsubscribe/me", "/u/ann@shop.test", "/reset/abc", "/i/9f8e7d6c5b4a39281706f5e4d3c2b1a0", "/ok"]) await visits(db, s, p, 3);
    await visits(db, s, "/", 3, { host: "evil.example" });
    await t.look();
    expect(t.asked.slice(3)).toEqual(["https://shop.test/", "https://shop.test/ok"]);
    t.web["https://shop.test/robots.txt"] = { body: "User-agent: OpenRevBot\nDisallow: /" };
    t.asked.length = 0;
    await t.look(NOW + DAY);
    expect(t.asked).toEqual(["https://shop.test/robots.txt"]);
    expect(await t.report(s, NOW + DAY)).toMatchObject({ site_check: { outcome: "not_allowed" } });
  });

  it("asks nothing off Cloudflare without the guarded fetcher, and takes Workers' request limit for what it is", async () => {
    const t = await setup();
    const s = await site(db);
    const spy = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("Too many subrequests by single Worker invocation."));
    const opts = { deadline: Date.now() + 60_000, pauseMs: 0 };
    expect(await openWebsite({ ...t.rt, openPage: undefined, platform: "node" }, s, null, NOW, opts)).toMatchObject({ refused: true });
    expect(spy).not.toHaveBeenCalled();
    expect(await openWebsite({ ...t.rt, openPage: undefined, platform: "cloudflare" }, s, null, NOW, opts)).toBeNull();
    expect(spy).toHaveBeenCalled();
    spy.mockRestore();
  });

  it("drops its problems when it's turned off, also while it was looking", async () => {
    const t = await setup({ "https://shop.test/": { status: 500 } });
    const s = await site(db);
    await t.look();
    expect(await t.kinds(s)).toEqual(["broken_page /"]);
    await db.run("UPDATE sites SET settings = '{}' WHERE id = ?", [s.id]);
    await stopSiteChecks(db, s.id, NOW + 1);
    invalidateSite(s.id);
    const now = (await getSite(db, s.id))!;
    expect(await t.report(now, NOW + 1)).toMatchObject({ problems: [], site_check: { on: false, checked_at: null } });
    const during = await site(db);
    const open = t.rt.openPage!;
    t.rt.openPage = async (...a) => (await db.run("UPDATE sites SET settings = '{}' WHERE id = ?", [during.id]), open(...a));
    await t.look();
    expect(await db.all("SELECT 1 FROM health_problems WHERE site_id = ?", [during.id])).toEqual([]);
  });
});

it("is turned on and off by admins only", async () => {
  const db = await testDb();
  const rt = await testRuntime(db);
  const app = createApp(() => rt);
  let cookie = "";
  const call = async (path: string, method: string, body?: unknown) => {
    const res = await app.request(`http://openrev.test${path}`, { method, headers: { "Content-Type": "application/json", Cookie: cookie }, body: body ? JSON.stringify(body) : undefined });
    const set = res.headers.get("set-cookie");
    if (set) cookie = set.split(";")[0];
    return { status: res.status, json: (await res.json()) as any };
  };
  await call("/api/auth/signup", "POST", { email: "a@shop.test", password: "long enough password" });
  const made = await call("/api/sites", "POST", { domain: "shop.test", timezone: "UTC", currency: "USD" });
  const id = made.json.site.id;
  expect((await call(`/api/sites/${id}`, "PATCH", { settings: { siteCheck: true } })).json.site.settings.siteCheck).toBe(true);
  await db.run("INSERT INTO health_runs (site_id, kind, ran_at, result) VALUES (?, 'check', 1, '{}')", [id]);
  await call(`/api/sites/${id}`, "PATCH", { settings: { siteCheck: false } });
  expect(await db.all("SELECT 1 FROM health_runs WHERE site_id = ? AND kind = 'check'", [id])).toEqual([]);
  await db.run("UPDATE site_members SET role = 'viewer' WHERE site_id = ?", [id]);
  expect((await call(`/api/sites/${id}`, "PATCH", { settings: { siteCheck: true } })).status).toBe(403);
  await db.close?.();
});
