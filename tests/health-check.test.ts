import { takenAway } from "./job-work";
import { limitQueries } from "../src/server/db/query-budget";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { PublicResponse, Runtime } from "../src/server/context";
import { createApp } from "../src/server/app";
import type { Database, Statement } from "../src/server/db/types";
import { healthReport, runHealthChecks } from "../src/server/services/health";
import { openWebsite, runSiteChecks, SITE_CHECK_QUERIES, stopSiteChecks } from "../src/server/services/health-check";
import { getSite, invalidateSite, type Site } from "../src/server/services/sites";
import { realPostgresDb, TEST_DATABASE_URL, testDb, testRuntime } from "./helpers";
import { pgliteDb } from "./pglite";
import { split } from "./split";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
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
  // It has the tracking code: a visit, but too long ago for its page to be opened.
  await visits(db, { id } as Site, "/", 1, { ts: NOW - 10 * DAY });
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

describe.each(split([
  ["SQLite", testDb],
  ["PGlite", pgliteDb],
  ...(TEST_DATABASE_URL ? [["PostgreSQL", realPostgresDb] as [string, () => Promise<Database>]] : []),
]))("the daily look at a website (%s)", (_name, makeDb) => {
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
    expect(t.asked).toEqual(["https://shop.test/robots.txt", "https://shop.test/", "http://shop.test/", "https://shop.test/sitemap.xml", "https://shop.test/pricing"]);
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
      "https://shop.test/sitemap.xml": { body: "<urlset><url><loc>https://shop.test/order/thank-you</loc></url><url><loc>https://shop.test/lost</loc></url><url><loc>https://shop.test/loop</loc></url></urlset>" },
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
    // A visit came in after it failed: it's OpenRev that isn't let in.
    await visits(db, s, "/", 1, { ts: later + 20 * MINUTE });
    await t.look(later + 30 * MINUTE);
    expect(await t.report(s, later + 30 * MINUTE)).toMatchObject({ problems: [], site_check: { outcome: "refused" } });
    // It works again, and fails some days later.
    t.web["https://shop.test/robots.txt"] = { status: 404 };
    await t.look(later + 2 * DAY);
    for (const h of ["https://shop.test", "https://www.shop.test"]) t.web[`${h}/robots.txt`] = refused;
    const next = later + 4 * DAY;
    // At this time there usually are visits.
    for (const week of [7, 14]) await visits(db, s, "/", 6, { ts: next - week * DAY + MINUTE });
    // Those just before it failed say nothing.
    await visits(db, s, "/", 1, { ts: next - MINUTE });
    await t.look(next);
    expect(t.sent).toEqual([]);
    await t.look(next + 30 * MINUTE);
    expect(await t.kinds(s, next + 30 * MINUTE)).toEqual(["site_down"]);
    expect(t.sent.map((x) => x.title).join()).toContain("doesn't answer");
    t.web["https://shop.test/robots.txt"] = { status: 404 };
    await t.look(next + 90 * MINUTE);
    expect(await t.kinds(s, next + 90 * MINUTE)).toEqual([]);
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
    t.web["https://shop.test/sitemap.xml"] = { body: "<urlset><url><loc>https://shop.test/p9</loc></url></urlset>" };
    delete t.web["https://shop.test/p9"];
    await t.look(NOW + DAY);
    expect(await t.kinds(s, NOW + DAY)).toEqual(["broken_page /p9"]);
    // Opened for the first time: it may have been broken for years.
    expect(t.sent).toHaveLength(0);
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
    const t = await setup({ "https://shop.test/robots.txt": { body: "User-agent: *\nDisallow: /private/\nDisallow: /*?utm" } });
    const s = await site(db);
    t.web["https://shop.test/"] = good(s, "/");
    for (const p of ["/ok", "/Black-Friday-2024"]) {
      t.web[`https://shop.test${p}`] = good(s, p);
      await visits(db, s, p, 3);
    }
    for (const p of ["/private/x", "/private", "/logout", "/%256cogout", "/%6cogout/%FF", "/log%09out", "/pri%0Avate/x", "/x%5C..%5Cprivate/y", "/%2570rivate/x", "/u/ann%40shop.test", "/confirm/abc", "/approve/12", "/users/sign_out", "/log_out", "/logoff", "/add_to_cart/5", "/disable/2fa", "/redeem/AB12CD34", "/s/7k2m9x4q1w8z5n3b", "/r/9f8e7d6c5b4a", "/s/V1StGXR8_Z5jdHi6B-myT", "/unsubscribe/me", "/u/ann@shop.test", "/reset/abc", "/i/9f8e7d6c5b4a39281706f5e4d3c2b1a0"]) await visits(db, s, p, 3);
    await visits(db, s, "/", 3, { host: "evil.example" });
    await t.look();
    expect(t.asked.slice(4)).toEqual(["https://shop.test/Black-Friday-2024", "https://shop.test/ok"]);
    expect(t.asked.slice(0, 4)).toEqual(["https://shop.test/robots.txt", "https://shop.test/", "http://shop.test/", "https://shop.test/sitemap.xml"]);
    t.web["https://shop.test/robots.txt"] = { body: "User-agent: OpenRevBot\nDisallow: /" };
    t.asked.length = 0;
    await t.look(NOW + DAY);
    expect(t.asked).toEqual(["https://shop.test/robots.txt"]);
    expect(await t.report(s, NOW + DAY)).toMatchObject({ site_check: { outcome: "not_allowed" } });
  });

  it("checks every redirect against robots.txt and what looks like it does something", async () => {
    const t = await setup({
      "https://shop.test/robots.txt": { body: "User-agent: *\nDisallow: /secret\nDisallow: /*?utm\nDisallow: /caf%C3%A9" },
      "https://shop.test/go": moved("/secret/x"),
      "https://shop.test/out": moved("/logout"),
    });
    const s = await site(db);
    t.web["https://shop.test/"] = good(s, "/");
    for (const p of ["/go", "/out", "/café"]) await visits(db, s, p, 3);
    await visits(db, s, "/ad", 3, { channel: "Paid Search" });
    await t.look();
    // Without its tag it may be opened.
    expect(t.asked.slice(4).sort()).toEqual(["https://shop.test/ad", "https://shop.test/ad/", "https://shop.test/go", "https://shop.test/out"]);
    expect(await t.kinds(s)).toEqual([]);
  });

  it("goes on after a page it can't open, whoever sent its address", async () => {
    const t = await setup({ "https://shop.test/app": moved("whatsapp://send"), "https://shop.test/in": moved("https://intranet.shop.test/x") });
    const s = await site(db);
    t.web["https://shop.test/"] = good(s, "/");
    await visits(db, s, "/app", 9);
    await visits(db, s, "/in", 8);
    await visits(db, s, "/x", 9, { host: "intranet.shop.test" });
    for (const p of ["/a", "/b"]) {
      t.web[`https://shop.test${p}`] = good(s, p);
      await visits(db, s, p, 3);
    }
    for (const day of [0, 1]) {
      t.asked.length = 0;
      await t.look(NOW + day * DAY);
      expect(t.asked).toEqual(expect.arrayContaining(["https://shop.test/a", "https://shop.test/b"]));
      expect(t.asked.join()).not.toContain("intranet");
    }
    expect(await t.kinds(s, NOW + DAY)).toEqual([]);
  });

  it("says that robots.txt keeps Google out, also when it keeps OpenRev out", async () => {
    const t = await setup({ "https://shop.test/robots.txt": { body: "User-agent: *\nDisallow: /" } });
    const s = await site(db);
    await t.look();
    expect(await t.kinds(s)).toEqual(["robots_blocked"]);
    expect(await t.report(s)).toMatchObject({ site_check: { outcome: "not_allowed" } });
    t.web["https://shop.test/robots.txt"] = { body: "User-agent: OpenRevBot\nDisallow: /" };
    await t.look(NOW + DAY);
    expect(await t.kinds(s, NOW + DAY)).toEqual([]);
  });

  const list = (...paths: string[]) => ({ body: `<urlset>${paths.map((p) => `<url><loc>https://shop.test${p}</loc></url>`).join("")}</urlset>` });

  it("waits half an hour before it calls a server error a problem", async () => {
    const t = await setup({ "https://shop.test/sitemap.xml": list("/p") });
    const s = await site(db);
    await t.alert(s);
    t.web["https://shop.test/"] = good(s, "/");
    t.web["https://shop.test/p"] = good(s, "/p");
    await t.look();
    t.web["https://shop.test/p"] = { status: 502 };
    await t.look(NOW + DAY);
    expect(await t.kinds(s, NOW + DAY)).toEqual([]);
    // A deploy: it's over by then.
    t.web["https://shop.test/p"] = good(s, "/p");
    t.asked.length = 0;
    await t.look(NOW + DAY + 30 * MINUTE);
    expect(t.asked).toEqual(["https://shop.test/robots.txt", "https://shop.test/p"]);
    expect(await t.kinds(s, NOW + DAY + 30 * MINUTE)).toEqual([]);
    t.web["https://shop.test/p"] = { status: 502 };
    await t.look(NOW + 2 * DAY);
    expect(t.sent).toEqual([]);
    await t.look(NOW + 2 * DAY + 30 * MINUTE);
    expect(await t.kinds(s, NOW + 2 * DAY + 30 * MINUTE)).toEqual(["broken_page /p"]);
    expect(t.sent).toHaveLength(1);
    // Then once a day again.
    t.asked.length = 0;
    for (let m = 40; m < 24 * 60; m += 10) await t.look(NOW + 2 * DAY + m * MINUTE);
    expect(t.asked).toEqual([]);
    await t.look(NOW + 3 * DAY);
    expect(await t.kinds(s, NOW + 3 * DAY)).toEqual(["broken_page /p"]);
    expect(t.sent).toHaveLength(1);
  });

  it("looks again only once, also when it isn't let in then", async () => {
    for (const then of [{ body: "User-agent: *\nDisallow: /p" }, { body: "User-agent: OpenRevBot\nDisallow: /" }, { status: 429 }]) {
      const t = await setup({ "https://shop.test/sitemap.xml": list("/p"), "https://shop.test/p": { status: 500 } });
      const s = await site(db);
      t.web["https://shop.test/"] = good(s, "/");
      await t.look();
      t.web["https://shop.test/robots.txt"] = then;
      t.asked.length = 0;
      for (let m = 10; m < 24 * 60; m += 10) await t.look(NOW + m * MINUTE);
      expect(t.asked).toEqual(["https://shop.test/robots.txt"]);
      if (then.status !== 429) await db.close?.();
    }
  });

  it("keeps a problem until the page is read without it, and doesn't call it new when it's back in sight", async () => {
    const t = await setup({ "https://shop.test/sitemap.xml": list("/p"), "https://www.shop.test/robots.txt": moved("https://shop.test/robots.txt") });
    const s = await site(db);
    await t.alert(s);
    const hidden = (path: string) => ({ ...good(s, path), headers: { "content-type": "text/html", "x-robots-tag": "noindex" } });
    t.web["https://shop.test/"] = hidden("/");
    t.web["https://shop.test/p"] = hidden("/p");
    t.web["https://shop.test/robots.txt"] = { body: "User-agent: Googlebot\nDisallow: /" };
    await t.look();
    await visits(db, s, "/", 1, { ts: NOW + 29 * DAY });
    const all = ["noindex /", "noindex /p", "robots_blocked"];
    expect(await t.kinds(s)).toEqual(all);
    let day = 1;
    for (const answer of [{ status: 403 }, { status: 429 }, { status: 500 }, new Error("timeout"), html("x", { headers: { "content-type": "text/html", "content-encoding": "br" } }), html("_Incapsula_Resource")] as Answer[]) {
      for (const where of ["https://shop.test/p", "https://shop.test/", "https://shop.test/robots.txt"]) {
        const was = t.web[where];
        t.web[where] = answer;
        await t.look(NOW + day * DAY);
        expect(await t.kinds(s, NOW + day * DAY), `${where} ${JSON.stringify(answer)}`).toEqual(all);
        t.web[where] = was;
        await t.look(NOW + ++day * DAY);
        expect(await t.kinds(s, NOW + day * DAY)).toEqual(all);
        day++;
      }
    }
    expect(t.sent).toEqual([]);
    t.web["https://shop.test/p"] = good(s, "/p");
    await t.look(NOW + day * DAY);
    expect(await t.kinds(s, NOW + day * DAY)).toEqual(["noindex /", "robots_blocked"]);
  });

  it("only calls new what it saw to be fine before", async () => {
    const t = await setup({ "https://shop.test/sitemap.xml": list("/p"), "https://shop.test/p": { status: 403 }, "http://shop.test/": new Error("timeout") });
    const s = await site(db);
    await t.alert(s);
    t.web["https://shop.test/"] = good(s, "/");
    await t.look();
    t.web["https://shop.test/p"] = { ...good(s, "/p"), headers: { "content-type": "text/html", "x-robots-tag": "noindex" } };
    t.web["http://shop.test/"] = { status: 200 };
    await t.look(NOW + DAY);
    expect(await t.kinds(s, NOW + DAY)).toEqual(["no_https", "noindex /p"]);
    expect(t.sent).toEqual([]);
    // Port 80 closed: there's nothing to redirect any more.
    t.web["http://shop.test/"] = new Error("refused");
    for (let d = 2; d < 5; d++) await t.look(NOW + d * DAY);
    expect(await t.kinds(s, NOW + 4 * DAY)).toEqual(["noindex /p"]);
  });

  it("opens the home page when robots.txt doesn't want tags, and real pages among made-up ones", async () => {
    const t = await setup({ "https://shop.test/robots.txt": { body: "User-agent: *\nDisallow: /*?" }, "https://shop.test/sitemap.xml": list("/pricing") });
    const s = await site(db);
    for (const p of ["/", "/pricing"]) t.web[`https://shop.test${p}`] = good(s, p);
    await visits(db, s, "/", 3, { channel: "Paid Search" });
    for (let i = 0; i < 35; i++) await visits(db, s, `/made-up-${i}`, 8);
    await visits(db, s, "/pricing", 7);
    await t.look();
    expect(await t.report(s)).toMatchObject({ problems: [], site_check: { outcome: "ok" } });
    expect(t.asked).toEqual(expect.arrayContaining(["https://shop.test/", "https://shop.test/pricing"]));
    for (let d = 1; d < 4; d++) await t.look(NOW + d * DAY);
    expect(await t.kinds(s, NOW + 3 * DAY)).toEqual([]);
  });

  it("isn't held up by a robots.txt and a sitemap made to be slow", async () => {
    // As many rules and wildcards as are still followed.
    const rules = Array.from({ length: 1900 }, (_, i) => `Disallow: /${i < 95 ? "*a".repeat(100) : "a/"}${i}z`).join("\n");
    const t = await setup({ "https://shop.test/robots.txt": { body: `User-agent: *\n${rules}` }, "https://shop.test/sitemap.xml": list(...Array.from({ length: 270 }, (_, i) => `/${i}${"/a".repeat(450)}`)) });
    const s = await site(db);
    t.web["https://shop.test/"] = good(s, "/");
    const start = performance.now();
    await t.look();
    expect(performance.now() - start).toBeLessThan(3000);
    expect(t.asked.length).toBeGreaterThan(3);
  });

  it("isn't fooled by a few pageviews during an outage, or those of other hosts", async () => {
    const t = await setup();
    const s = await site(db);
    t.web["https://shop.test/"] = new Error("timeout");
    for (const week of [7, 14]) await visits(db, s, "/", 30, { ts: NOW - week * DAY + MINUTE });
    await t.look();
    await visits(db, s, "/", 2, { ts: NOW + MINUTE });
    await visits(db, s, "/", 30, { ts: NOW + MINUTE, host: "app.shop.test" });
    await t.look(NOW + 30 * MINUTE);
    expect(await t.kinds(s, NOW + 30 * MINUTE)).toEqual(["site_down"]);
    // Every half hour, then less often.
    t.asked.length = 0;
    for (let m = 40; m <= 10 * 60; m += 10) await t.look(NOW + m * MINUTE);
    expect(t.asked.filter((u) => u.endsWith("robots.txt")).length).toBeLessThan(7);
    t.web["https://shop.test/"] = good(s, "/");
    await t.look(NOW + 12 * 60 * MINUTE);
    expect(await t.kinds(s, NOW + 12 * 60 * MINUTE)).toEqual([]);
  });

  it("says that a certificate has ended", async () => {
    const t = await setup({ "https://shop.test/robots.txt": { certificateEnds: NOW + DAY / 2 } });
    const s = await site(db);
    t.web["https://shop.test/"] = good(s, "/");
    await t.look();
    for (const h of ["https://shop.test", "https://www.shop.test"]) t.web[`${h}/robots.txt`] = Object.assign(new Error("x"), { code: "CERT_HAS_EXPIRED" });
    for (const m of [0, 30, 90]) {
      await t.look(NOW + DAY + m * MINUTE);
      expect(await t.kinds(s, NOW + DAY + m * MINUTE)).toEqual(["certificate"]);
    }
    expect((await t.report(s, NOW + DAY)) as object).toMatchObject({ problems: [{ title: "Your website's certificate has ended" }] });
  });

  it("tells of a broken page once, whoever found it", async () => {
    const t = await setup({ "https://shop.test/sitemap.xml": list("/p") });
    const s = await site(db);
    await t.alert(s);
    for (const p of ["/", "/p"]) t.web[`https://shop.test${p}`] = good(s, p);
    await visits(db, s, "/", 30);
    await runHealthChecks(t.rt, NOW);
    await t.look();
    t.web["https://shop.test/p"] = { status: 404 };
    await t.look(NOW + DAY);
    // It may be a deploy.
    expect(t.sent).toHaveLength(0);
    await t.look(NOW + DAY + 30 * MINUTE);
    expect(t.sent).toHaveLength(1);
    await visits(db, s, "/p", 3, { ts: NOW + DAY + 31 * MINUTE, status: 404 });
    await runHealthChecks(t.rt, NOW + DAY + 40 * MINUTE);
    expect(t.sent).toHaveLength(1);
    expect(await t.kinds(s, NOW + DAY + 40 * MINUTE)).toEqual(["not_found /p"]);
    await t.look(NOW + 2 * DAY);
    expect(await t.report(s, NOW + 2 * DAY)).toMatchObject({ ended: [] });
  });

  it("asks nothing of a website without visits in 30 days, and nobody loses a turn to it", async () => {
    const t = await setup();
    const real = await site(db);
    t.web["https://shop.test/"] = good(real, "/");
    const bare = await site(db);
    await db.run("DELETE FROM events WHERE site_id = ?", [bare.id]);
    await visits(db, bare, "/", 3, { ts: NOW - 31 * DAY });
    await visits(db, bare, "/", 3, { host: "elsewhere.test" });
    await db.run("UPDATE sites SET created_at = -1 WHERE id = ?", [bare.id]);
    await t.look();
    expect(t.asked).toHaveLength(4);
    expect(await t.report(real)).toMatchObject({ site_check: { outcome: "ok" } });
    expect(await t.report(bare)).toMatchObject({ problems: [], site_check: { outcome: "no_visits", pages: 0 } });
  });

  it("keeps a domain's turn when a website is emptied, deleted or added again", async () => {
    const t = await setup();
    const real = await site(db);
    t.web["https://shop.test/"] = good(real, "/");
    await t.look();
    t.asked.length = 0;
    await db.run("DELETE FROM health_runs WHERE site_id = ?", [real.id]);
    await t.look(NOW + 60 * MINUTE);
    expect(t.asked).toEqual([]);
    let turns = 0;
    for (let d = 1; d <= 5; d++) {
      const other = await site(db);
      await db.run("UPDATE sites SET created_at = ? WHERE id = ?", [NOW + d * DAY - MINUTE, other.id]);
      await t.look(NOW + d * DAY);
      turns += (await db.all("SELECT 1 FROM health_runs WHERE site_id = ? AND ran_at = ?", [real.id, NOW + d * DAY])).length;
      await db.batch([{ sql: "DELETE FROM health_runs WHERE site_id = ?", params: [other.id] }, { sql: "DELETE FROM sites WHERE id = ?", params: [other.id] }]);
    }
    expect(turns).toBe(5);
  });

  it("needs few queries, also with many problems and sales", async () => {
    const pages = Array.from({ length: 60 }, (_, i) => `/p${i}`);
    const t = await setup({ "https://shop.test/sitemap.xml": list(...pages) });
    const s = await site(db);
    t.web["https://shop.test/"] = good(s, "/");
    for (const p of pages) t.web[`https://shop.test${p}`] = html('<head><meta name="robots" content="noindex"><link rel="canonical" href="https://other.test/"></head><img src="http://x.test/a.png">');
    for (const p of pages.slice(0, 25)) await visits(db, s, p, 4);
    let count = 0;
    const counted: Database = { ...db, all: (...a) => (count++, db.all(...a)), first: (...a) => (count++, db.first(...a)), run: (...a) => (count++, db.run(...a)), batch: (b) => (count++, db.batch(b)) } as Database;
    for (let d = 0; d < 25; d++) {
      await db.run("INSERT INTO payments (id, site_id, provider, transaction_id, ts, type, amount, currency, revenue, revenue_currency, created_at, visitor_id) SELECT CAST(? AS TEXT), site_id, 'stripe', id, CAST(? AS BIGINT), 'new', 100, 'USD', 100, 'USD', 0, visitor_id FROM events WHERE site_id = ? AND path = ? LIMIT 1", [`pay${s.id}${d}`, NOW + d * DAY - 1, s.id, `/p${d}`]);
      count = 0;
      await runSiteChecks({ ...t.rt, db: counted, platform: "cloudflare" }, NOW + d * DAY, { pauseMs: 0 });
      expect(count).toBeLessThanOrEqual(SITE_CHECK_QUERIES - 5);
    }
    expect((await t.kinds(s, NOW + 24 * DAY)).length).toBeGreaterThan(60);
  });

  it("opens addresses as they are, and doesn't judge what it can't see", async () => {
    const t = await setup({
      "https://shop.test/sitemap.xml": { body: "<urlset><url><loc>https://shop.test/product?id=5</loc></url><url><loc>https://shop.test/listed/</loc></url></urlset>" },
      "https://shop.test/ad?utm_source=openrev_check": moved("/ad/"),
      "https://shop.test/cookie": { status: 302, headers: { location: "/cookie", "set-cookie": "a=1" } },
      "https://shop.test/projects": moved("/login"),
      "https://shop.test/login": html('<head><meta name="robots" content="noindex"></head>'),
      "https://shop.test/robot": html('<head><meta name="robots" content="noindex"></head><script src="/_Incapsula_Resource?x"></script>'),
    });
    const s = await site(db);
    t.web["https://shop.test/"] = good(s, "/", "<title>İİİİ</title>");
    t.web["https://shop.test/listed/"] = good(s, "/listed/");
    t.web["https://shop.test/about/"] = good(s, "/about/");
    t.web["https://shop.test/ad/?utm_source=openrev_check"] = good(s, "/ad/");
    for (const p of ["/cookie", "/projects", "/robot", "/about"]) await visits(db, s, p, 3);
    await visits(db, s, "/ad", 3, { channel: "Paid Search" });
    await t.look();
    expect(await t.kinds(s)).toEqual([]);
    expect(t.asked).not.toContain("https://shop.test/product");
  });

  it("follows http to its end, and keeps what it knew when there was no answer", async () => {
    const t = await setup({ "http://shop.test/": moved("http://www.shop.test/"), "http://www.shop.test/": moved("https://www.shop.test/") });
    const s = await site(db);
    t.web["https://shop.test/"] = good(s, "/");
    await t.look();
    expect(await t.kinds(s)).toEqual([]);
    t.web["http://shop.test/"] = { status: 200 };
    t.web["https://shop.test/sitemap.xml"] = { status: 404 };
    await t.look(NOW + DAY);
    // A sitemap that was there has to be gone twice.
    expect(await t.kinds(s, NOW + DAY)).toEqual(["no_https"]);
    await t.look(NOW + 2 * DAY);
    expect(await t.kinds(s, NOW + 2 * DAY)).toEqual(["no_https", "no_sitemap"]);
    t.web["http://shop.test/"] = new Error("reset");
    t.web["https://shop.test/sitemap.xml"] = { status: 503 };
    await t.look(NOW + 3 * DAY);
    expect(await t.kinds(s, NOW + 3 * DAY)).toEqual(["no_https", "no_sitemap"]);
    // Being turned away on http doesn't say where visitors get to.
    for (const [day, answer] of [{ status: 403 }, html("<title>Just a moment...</title>", { status: 200 })].entries()) {
      t.web["http://shop.test/"] = answer;
      await t.look(NOW + (4 + day) * DAY);
      expect(await t.kinds(s, NOW + (4 + day) * DAY)).toContain("no_https");
    }
    t.web["http://shop.test/"] = moved("https://shop.test/");
    await t.look(NOW + 6 * DAY);
    t.web["http://shop.test/"] = html("<title>Just a moment...</title>");
    await t.look(NOW + 7 * DAY);
    expect(await t.kinds(s, NOW + 7 * DAY)).toEqual(["no_sitemap"]);
  });

  it("takes the certificate's new date, also when the pages turn it away", async () => {
    const t = await setup({ "https://shop.test/robots.txt": { certificateEnds: NOW + 5 * DAY } });
    const s = await site(db);
    t.web["https://shop.test/"] = good(s, "/");
    await t.look();
    expect(await t.kinds(s)).toEqual(["certificate"]);
    t.web["https://shop.test/robots.txt"] = { certificateEnds: NOW + 90 * DAY };
    t.web["https://shop.test/"] = { status: 403 };
    await t.look(NOW + 7 * DAY);
    expect(await t.kinds(s, NOW + 7 * DAY)).toEqual([]);
  });

  it("doesn't call a website down for its own network's fault, and does without visits after 12 hours", async () => {
    const t = await setup();
    const s = await site(db);
    const fail = (code: string) => {
      for (const h of ["https://shop.test", "https://www.shop.test"]) t.web[`${h}/robots.txt`] = Object.assign(new Error(code), { code });
    };
    t.web["https://shop.test/"] = good(s, "/");
    await t.look(NOW - DAY);
    t.asked.length = 0;
    fail("EAI_AGAIN");
    // After 1, 2 and 4 hours.
    for (let h = 0; h < 7; h += 0.5) await t.look(NOW + h * 60 * MINUTE);
    expect(t.asked).toHaveLength(3);
    expect(await t.report(s)).toMatchObject({ problems: [], site_check: { checked_at: NOW + 3 * 60 * MINUTE, outcome: "slow" } });
    // The same words for a name that doesn't exist and one that leads to a private address.
    const start = NOW + 7 * 60 * MINUTE;
    fail("EPRIVATEADDR");
    await t.look(start);
    expect(await t.report(s, start)).toMatchObject({ site_check: { outcome: "no_answer" } });
    await t.look(start + 30 * MINUTE);
    expect(await t.kinds(s, start + 30 * MINUTE)).toEqual([]);
    for (let m = 60; m <= 11 * 60; m += 30) await t.look(start + m * MINUTE);
    expect(await t.kinds(s, start + 11 * 60 * MINUTE)).toEqual([]);
    for (let m = 12 * 60; m <= 14 * 60; m += 30) await t.look(start + m * MINUTE);
    expect(await t.kinds(s, start + 14 * 60 * MINUTE)).toEqual(["site_down"]);
    expect(t.asked.length).toBeLessThan(60);
  });

  it("doesn't call a small website down that never let OpenRev in, or turned it away before", async () => {
    for (const first of ["never", "refused"]) {
      const t = await setup();
      const s = await site(db);
      if (first === "refused") {
        t.web["https://shop.test/"] = good(s, "/");
        await t.look(NOW - 2 * DAY);
        t.web["https://shop.test/"] = { status: 403 };
        await t.look(NOW - DAY);
      }
      for (const h of ["https://shop.test", "https://www.shop.test"]) t.web[`${h}/robots.txt`] = new Error("connect ETIMEDOUT");
      for (let h = 0; h < 72; h++) await t.look(NOW + h * 60 * MINUTE);
      expect(await t.kinds(s, NOW + 3 * DAY), first).toEqual([]);
      if (first === "never") await db.close?.();
    }
  });

  it("says that only the home page is broken when visitors reach the others, and looks at those too", async () => {
    const t = await setup();
    const s = await site(db);
    await t.alert(s);
    t.web["https://shop.test/"] = good(s, "/");
    t.web["https://shop.test/p"] = good(s, "/p");
    await visits(db, s, "/p", 5);
    await t.look();
    t.web["https://shop.test/"] = { status: 500 };
    await visits(db, s, "/p", 5, { ts: NOW + DAY + MINUTE });
    await t.look(NOW + DAY);
    expect(await t.kinds(s, NOW + DAY)).toEqual([]);
    await t.look(NOW + DAY + 30 * MINUTE);
    expect(await t.kinds(s, NOW + DAY + 30 * MINUTE)).toEqual(["broken_page /"]);
    expect(t.sent).toHaveLength(1);
    t.asked.length = 0;
    t.web["https://shop.test/p"] = html(`<head><meta name="robots" content="noindex"></head>`);
    for (let m = 60; m <= 25 * 60; m += 10) await t.look(NOW + DAY + m * MINUTE);
    expect(t.asked.filter((u) => u.endsWith("/p"))).toHaveLength(1);
    expect(await t.kinds(s, NOW + 2 * DAY + 60 * MINUTE)).toContain("noindex /p");
    t.web["https://shop.test/"] = good(s, "/");
    await t.look(NOW + 3 * DAY);
    expect(await t.kinds(s, NOW + 3 * DAY)).not.toContain("broken_page /");
    // Visitors who open the home page mean that only OpenRev gets the error.
    t.web["https://shop.test/"] = { status: 500 };
    await visits(db, s, "/", 5, { ts: NOW + 4 * DAY + MINUTE });
    await t.look(NOW + 4 * DAY);
    await t.look(NOW + 4 * DAY + 30 * MINUTE);
    expect(await t.report(s, NOW + 4 * DAY + 30 * MINUTE)).toMatchObject({ site_check: { outcome: "ok" } });
    expect(await t.kinds(s, NOW + 4 * DAY + 30 * MINUTE)).not.toContain("broken_page /");
  });

  // Days of looks: over 10 seconds with PostgreSQL on GitHub, and twice that on a slow machine.
  it("asks at most 24 times a day, whatever fails", { timeout: 60_000 }, async () => {
    const list7 = Array.from({ length: 7 }, (_, i) => `/p${i}`);
    const cases: ((web: Record<string, Answer>) => void)[] = [
      (web) => {
        for (let i = 0; i < 5; i++) web[`https://shop.test/${i ? `r${i}` : ""}`] = moved(`/r${i + 1}`);
        web["https://shop.test/r5"] = { status: 500 };
      },
      (web) => (web["https://shop.test/"] = { status: 500 }),
      (web) => list7.forEach((p) => (web[`https://shop.test${p}`] = { status: 500 })),
      (web) => ["https://shop.test", "https://www.shop.test"].forEach((h) => (web[`${h}/robots.txt`] = new Error("connect ECONNREFUSED"))),
    ];
    for (const [i, breakIt] of cases.entries()) {
      const t = await setup({ "https://shop.test/sitemap.xml": list(...list7) });
      const s = await site(db);
      for (const p of ["/", ...list7]) t.web[`https://shop.test${p}`] = good(s, p);
      for (const p of list7) await visits(db, s, p, 3);
      await t.look();
      breakIt(t.web);
      for (let d = 1; d < 4; d++) {
        t.asked.length = 0;
        for (let m = 0; m < 24 * 60; m += 10) await t.look(NOW + d * DAY + m * MINUTE);
        expect(t.asked.length, `case ${i}, day ${d}`).toBeLessThanOrEqual(24);
      }
      // Nor when others have the same domain, or it's turned off and on.
      for (let k = 0; k < 3; k++) await visits(db, await site(db), "/", 3, { ts: NOW + 4 * DAY });
      for (let d = 4; d < 7; d++) {
        t.asked.length = 0;
        for (let m = 0; m < 24 * 60; m += 10) {
          if (m % 120 === 0) await stopSiteChecks(db, s.id, NOW + d * DAY + m * MINUTE);
          await t.look(NOW + d * DAY + m * MINUTE);
        }
        expect(t.asked.length, `case ${i}, day ${d}`).toBeLessThanOrEqual(24);
      }
      if (i < cases.length - 1) await db.close?.();
    }
  });

  it("reports a page that broke also when the second look comes much later", async () => {
    const t = await setup();
    const s = await site(db);
    await t.alert(s);
    t.web["https://shop.test/"] = good(s, "/");
    const paths = Array.from({ length: 25 }, (_, i) => `/v${i}`);
    for (const p of paths) {
      t.web[`https://shop.test${p}`] = good(s, p);
      await visits(db, s, p, 30 - Number(p.slice(2)));
    }
    for (let d = 0; d < 5; d++) await t.look(NOW + d * DAY);
    t.web["https://shop.test/v3"] = moved("/v3");
    let first = -1;
    for (let d = 5; d < 12; d++) {
      await visits(db, s, "/v3", 9, { ts: NOW + d * DAY - 1000, status: 404 });
      await t.look(NOW + d * DAY);
      if (first < 0 && t.asked.slice(-10).some((u) => u.endsWith("/v3"))) first = d;
      // Never news after one look.
      if (first === d) expect(t.sent).toEqual([]);
    }
    expect(first).toBeGreaterThan(0);
    expect(await t.kinds(s, NOW + 11 * DAY)).toContain("broken_page /v3");
    expect(t.sent).toHaveLength(1);
  });

  it("doesn't call a page broken that visitors get, or a website down whose other pages work", async () => {
    const t = await setup();
    const s = await site(db);
    await t.alert(s);
    for (const p of ["/", "/a"]) t.web[`https://shop.test${p}`] = good(s, p);
    await visits(db, s, "/a", 5);
    await t.look();
    t.web["https://shop.test/a"] = { status: 503 };
    await t.look(NOW + DAY);
    await visits(db, s, "/a", 5, { ts: NOW + DAY + 10 * MINUTE });
    await t.look(NOW + DAY + 30 * MINUTE);
    expect(await t.kinds(s, NOW + DAY + 30 * MINUTE)).toEqual([]);
    // Without any visits, one other page tells.
    t.web["https://shop.test/a"] = good(s, "/a");
    await t.look(NOW + 2 * DAY);
    t.web["https://shop.test/"] = { status: 500 };
    await t.look(NOW + 3 * DAY);
    await t.look(NOW + 3 * DAY + 30 * MINUTE);
    expect(await t.kinds(s, NOW + 3 * DAY + 30 * MINUTE)).toEqual(["broken_page /"]);
    expect(t.sent).toHaveLength(1);
  });

  it("doesn't take error pages with the tracking code for visitors who get through", async () => {
    const t = await setup();
    const s = await site(db);
    t.web["https://shop.test/"] = good(s, "/");
    for (const week of [7, 14]) await visits(db, s, "/", 30, { ts: NOW + DAY - week * DAY + MINUTE });
    await t.look();
    for (const p of ["", "robots.txt"]) t.web[`https://shop.test/${p}`] = { status: 500 };
    await visits(db, s, "/", 40, { ts: NOW + DAY + MINUTE, status: 500 });
    await t.look(NOW + DAY);
    await t.look(NOW + DAY + 30 * MINUTE);
    expect(await t.kinds(s, NOW + DAY + 30 * MINUTE)).toEqual(["site_down"]);
  });

  it("says that the address without www. is refused, also when www. works", async () => {
    const t = await setup({ "https://shop.test/robots.txt": { certificateEnds: NOW + 5 * DAY }, "https://www.shop.test/robots.txt": { certificateEnds: NOW + 80 * DAY } });
    const s = await site(db);
    for (const h of ["https://shop.test/", "https://www.shop.test/"]) t.web[h] = good(s, "/");
    await t.look();
    expect(await t.kinds(s)).toEqual(["certificate"]);
    t.web["https://shop.test/robots.txt"] = Object.assign(new Error("x"), { code: "CERT_HAS_EXPIRED" });
    await t.look(NOW + 6 * DAY);
    expect(await t.report(s, NOW + 6 * DAY)).toMatchObject({ problems: [{ title: "Your website's certificate has ended" }] });
    t.web["https://shop.test/robots.txt"] = { certificateEnds: NOW + 90 * DAY };
    await t.look(NOW + 7 * DAY);
    expect(await t.kinds(s, NOW + 7 * DAY)).toEqual([]);
    t.web["https://shop.test/robots.txt"] = Object.assign(new Error("x"), { code: "ERR_TLS_CERT_ALTNAME_INVALID" });
    await t.look(NOW + 8 * DAY);
    expect(await t.report(s, NOW + 8 * DAY)).toMatchObject({ problems: [{ title: "Browsers refuse your address without www" }] });
  });

  it("gives every page of every sitemap its turn, also with many that make money or are forbidden", async () => {
    const stories = Array.from({ length: 20 }, (_, i) => `/success-stories/s${i}`);
    const plain = Array.from({ length: 10 }, (_, i) => `/n${i}`);
    const goods = Array.from({ length: 10 }, (_, i) => `/goods/g${i}`);
    const forbidden = Array.from({ length: 55 }, (_, i) => `/checkout/c${i}`);
    const t = await setup({
      "https://shop.test/robots.txt": { body: "User-agent: *\nDisallow: /checkout/" },
      "https://shop.test/sitemap.xml": { body: "<sitemapindex><sitemap><loc>https://shop.test/a.xml</loc></sitemap><sitemap><loc>https://shop.test/b.xml</loc></sitemap></sitemapindex>" },
      "https://shop.test/a.xml": list(...forbidden, ...stories, ...plain),
      "https://shop.test/b.xml": list(...goods),
    });
    const s = await site(db);
    for (const p of ["/", ...stories, ...plain, ...goods]) t.web[`https://shop.test${p}`] = good(s, p);
    for (const day of [20, 40]) await visits(db, s, "/", 1, { ts: NOW + day * DAY });
    for (let d = 0; d < 60; d++) await t.look(NOW + d * DAY);
    for (const p of [...stories, ...plain, ...goods]) expect(t.asked, p).toContain(`https://shop.test${p}`);
    expect(t.asked.join()).not.toContain("/checkout/");
  });

  it("ends problems it can't see any more", async () => {
    const t = await setup({ "https://shop.test/ad?utm_source=openrev_check": moved("/ad") });
    const s = await site(db);
    for (const p of ["/", "/ad", "/ad/"]) t.web[`https://shop.test${p}`] = good(s, p);
    t.web["https://shop.test/ad/?utm_source=openrev_check"] = moved("/ad");
    t.web["https://shop.test/p"] = good(s, "/p");
    await visits(db, s, "/p", 4);
    await visits(db, s, "/ad", 3, { channel: "Paid Search" });
    await t.look();
    t.web["https://shop.test/p"] = { status: 500 };
    await t.look(NOW + DAY);
    await t.look(NOW + DAY + 30 * MINUTE);
    expect(await t.kinds(s, NOW + DAY + 30 * MINUTE)).toEqual(["broken_page /p", "tags_lost /ad"]);
    t.web["https://shop.test/p"] = { status: 403 };
    t.web["https://shop.test/robots.txt"] = { body: "User-agent: *\nDisallow: /*?" };
    await t.look(NOW + 2 * DAY);
    expect(await t.kinds(s, NOW + 2 * DAY)).toEqual([]);
    t.web["http://shop.test/"] = { status: 200 };
    await t.look(NOW + 3 * DAY);
    expect(await t.kinds(s, NOW + 3 * DAY)).toEqual(["no_https"]);
    await t.look(NOW + 40 * DAY);
    expect(await t.report(s, NOW + 40 * DAY)).toMatchObject({ problems: [], site_check: { outcome: "no_visits" } });
  });

  it("tells one outage once, and soon sees that it's over", async () => {
    for (const others of [2, 4, 9]) {
      const t = await setup();
      const s = await site(db);
      await t.alert(s);
      const paths = ["/", ...Array.from({ length: others }, (_, i) => `/p${i}`)];
      for (const p of paths) t.web[`https://shop.test${p}`] = good(s, p);
      for (const p of paths) await visits(db, s, p, 3);
      await t.look();
      const from = NOW + DAY;
      for (const p of paths) t.web[`https://shop.test${p}`] = { status: 500 };
      for (let m = 0; m < 4 * 60; m += 10) await t.look(from + m * MINUTE);
      expect(await t.kinds(s, from + 4 * 60 * MINUTE)).toEqual(["site_down"]);
      expect(t.sent).toHaveLength(1);
      expect(JSON.stringify(t.sent[0])).not.toContain("/p0");
      for (const p of paths) t.web[`https://shop.test${p}`] = good(s, p);
      for (let m = 4 * 60; m <= 8 * 60; m += 10) await t.look(from + m * MINUTE);
      expect(await t.kinds(s, from + 8 * 60 * MINUTE), `${others} others`).toEqual([]);
      if (others < 9) await db.close?.();
    }
  });

  it("doesn't say that the website is down when only the home page gives a 503", async () => {
    const t = await setup();
    const s = await site(db);
    for (const p of ["/", "/a"]) t.web[`https://shop.test${p}`] = good(s, p);
    await visits(db, s, "/a", 5);
    await t.look();
    t.web["https://shop.test/"] = { status: 503 };
    for (let m = 0; m < 20 * 60; m += 10) await t.look(NOW + DAY + m * MINUTE);
    expect(await t.kinds(s, NOW + DAY + 20 * 60 * MINUTE)).toEqual(["broken_page /"]);
  });

  // Days of looks: over 10 seconds with PostgreSQL on GitHub, and twice that on a slow machine.
  it("leaves a page alone that visitors get, day after day, until they don't", { timeout: 60_000 }, async () => {
    for (const status of [404, 500]) {
      const t = await setup({ "https://shop.test/sitemap.xml": list("/p") });
      const s = await site(db);
      await t.alert(s);
      t.web["https://shop.test/"] = good(s, "/");
      t.web["https://shop.test/p"] = { status };
      const day = async (d: number, seen: boolean) => {
        for (let m = 0; m < 24 * 60; m += 30) {
          if (seen) await visits(db, s, "/p", 1, { ts: NOW + d * DAY + m * MINUTE - 1000 });
          await visits(db, s, "/", 1, { ts: NOW + d * DAY + m * MINUTE - 1000 });
          await t.look(NOW + d * DAY + m * MINUTE);
          if (seen) expect(await t.kinds(s, NOW + d * DAY + m * MINUTE), `${status}, day ${d}`).not.toContain("broken_page /p");
        }
      };
      for (let d = 0; d < 6; d++) await day(d, true);
      expect(t.sent).toEqual([]);
      for (let d = 6; d < 12; d++) await day(d, false);
      expect(await t.kinds(s, NOW + 12 * DAY)).toContain("broken_page /p");
      if (status === 404) await db.close?.();
    }
  });

  it("lets go of a page that none of several sitemaps has any more, and says when all of them are gone", async () => {
    const t = await setup({
      "https://shop.test/sitemap.xml": { body: "<sitemapindex><sitemap><loc>https://shop.test/a.xml</loc></sitemap><sitemap><loc>https://shop.test/b.xml</loc></sitemap></sitemapindex>" },
      "https://shop.test/a.xml": list("/gone", "/x"),
      "https://shop.test/b.xml": list("/y"),
    });
    const s = await site(db);
    for (const p of ["/", "/x", "/y"]) t.web[`https://shop.test${p}`] = good(s, p);
    const days = async (from: number, to: number) => {
      for (let d = from; d < to; d++) {
        await visits(db, s, "/", 1, { ts: NOW + d * DAY - 1000 });
        for (const m of [0, 30]) await t.look(NOW + d * DAY + m * MINUTE);
      }
    };
    await days(0, 6);
    expect(await t.kinds(s, NOW + 6 * DAY)).toEqual(["broken_page /gone"]);
    t.web["https://shop.test/a.xml"] = list("/x");
    await days(6, 13);
    expect(await t.kinds(s, NOW + 13 * DAY)).toEqual([]);
    t.web["https://shop.test/robots.txt"] = { body: "Sitemap: https://shop.test/one.xml\nSitemap: https://shop.test/two.xml" };
    await days(13, 18);
    expect(await t.kinds(s, NOW + 18 * DAY)).toContain("no_sitemap");
  });

  it("sees a repair of something serious within days, however many small problems there are", async () => {
    const many = Array.from({ length: 200 }, (_, i) => `/s${i}`);
    const t = await setup({ "https://shop.test/sitemap.xml": list("/m", ...many) });
    const s = await site(db);
    t.web["https://shop.test/"] = good(s, "/");
    for (const p of many) t.web[`https://shop.test${p}`] = html("<head><title>x</title></head>");
    for (const p of ["/b1", "/b2", "/m"]) t.web[`https://shop.test${p}`] = good(s, p);
    const day = async (d: number) => {
      for (const p of ["/", "/b1", "/b2"]) await visits(db, s, p, 3, { ts: NOW + d * DAY - 1000, status: 404 });
      for (const m of [0, 30]) await t.look(NOW + d * DAY + m * MINUTE);
    };
    t.web["https://shop.test/m"] = html(`<head><meta name="robots" content="noindex"><title>x</title></head>`);
    for (let d = 0; d < 3; d++) await day(d);
    for (const p of ["/b1", "/b2"]) t.web[`https://shop.test${p}`] = { status: 404 };
    for (let d = 3; d < 30; d++) await day(d);
    expect(await t.kinds(s, NOW + 30 * DAY)).toEqual(expect.arrayContaining(["broken_page /b1", "broken_page /b2", "noindex /m"]));
    t.web["https://shop.test/m"] = good(s, "/m");
    for (let d = 30; d < 34; d++) await day(d);
    expect(await t.kinds(s, NOW + 34 * DAY)).not.toContain("noindex /m");
  });

  it("keeps the turn of a page or a sitemap there were no requests left for", async () => {
    const [a, b] = [0, 1].map((k) => Array.from({ length: 6 }, (_, i) => `/n${i * 2 + k}`));
    const t = await setup({
      "https://shop.test/robots.txt": moved("https://www.shop.test/robots.txt"),
      "http://www.shop.test/": moved("http://shop.test/"),
      "http://shop.test/": moved("https://shop.test/"),
      "https://shop.test/": moved("https://www.shop.test/"),
      "https://www.shop.test/robots.txt": { body: "User-agent: *\nAllow: /" },
      "https://www.shop.test/sitemap.xml": { body: "<sitemapindex><sitemap><loc>https://www.shop.test/a.xml</loc></sitemap><sitemap><loc>https://www.shop.test/b.xml</loc></sitemap></sitemapindex>" },
      "https://www.shop.test/a.xml": list(...a),
      "https://www.shop.test/b.xml": list(...b),
    });
    const s = await site(db);
    const read: string[] = [];
    for (const p of ["/", ...a, ...b]) t.web[`https://www.shop.test${p}`] = good(s, p);
    const slashed = Array.from({ length: 7 }, (_, i) => `/v${i}`);
    for (const p of slashed) [t.web[`https://www.shop.test${p}`], t.web[`https://www.shop.test${p}/`]] = [moved(`https://www.shop.test${p}/`), good(s, p)];
    // One that only gives OpenRev an error, so that there's a second look every now and then.
    t.web["https://www.shop.test/v0"] = { status: 500 };
    for (let d = 0; d < 30; d++) {
      for (const p of slashed) await visits(db, s, p, 3, { ts: NOW + d * DAY - 1000 });
      for (const m of [0, 30]) await t.look(NOW + d * DAY + m * MINUTE);
    }
    read.push(...t.asked.filter((u) => u.endsWith(".xml") && !u.endsWith("sitemap.xml")));
    const [na, nb] = ["a.xml", "b.xml"].map((x) => read.filter((u) => u.endsWith(x)).length);
    expect(Math.abs(na - nb)).toBeLessThanOrEqual(1);
    for (const p of [...a, ...b]) expect(t.asked, p).toContain(`https://www.shop.test${p}`);
  });

  it("doesn't send the same doubtful news every week", async () => {
    const t = await setup({ "https://shop.test/sitemap.xml": list("/p") });
    const s = await site(db);
    await t.alert(s);
    for (const p of ["/", "/p"]) t.web[`https://shop.test${p}`] = good(s, p);
    await t.look();
    t.web["https://shop.test/p"] = { status: 500 };
    for (let d = 1; d < 40; d++) {
      await visits(db, s, "/", 1, { ts: NOW + d * DAY - 1000 });
      if (d % 7 === 3) await visits(db, s, "/p", 3, { ts: NOW + d * DAY - 1000 });
      for (const m of [0, 30]) await t.look(NOW + d * DAY + m * MINUTE);
    }
    expect(t.sent.length).toBeLessThanOrEqual(1);
    // Once OpenRev gets the page itself, it's news again when it breaks.
    const before = t.sent.length;
    t.web["https://shop.test/p"] = good(s, "/p");
    for (const d of [40, 41, 42]) await t.look(NOW + d * DAY);
    t.web["https://shop.test/p"] = { status: 500 };
    for (const d of [43, 44, 45]) for (const m of [0, 30]) await t.look(NOW + d * DAY + m * MINUTE);
    expect(t.sent.length).toBe(before + 1);
  });

  it("opens the other visited pages too when some never answer, or cost many requests", async () => {
    const t = await setup({ "https://shop.test/sitemap.xml": list(...Array.from({ length: 20 }, (_, i) => `/s${i}`)) });
    const s = await site(db);
    const [silent, ads, fine] = [["/q0", "/q1", "/q2"], ["/ad0", "/ad1", "/ad2", "/ad3"], ["/v0", "/v1", "/v2", "/v3"]];
    for (const p of ["/", ...silent, ...fine, ...Array.from({ length: 20 }, (_, i) => `/s${i}`)]) t.web[`https://shop.test${p}`] = good(s, p);
    for (const p of ads) {
      t.web[`https://shop.test${p}/`] = good(s, p);
      for (const q of ["", "/"]) t.web[`https://shop.test${p}${q}?utm_source=openrev_check`] = moved(`${p}/`);
    }
    const day = async (d: number) => {
      for (const p of [...silent, ...fine]) await visits(db, s, p, 5, { ts: NOW + d * DAY - 1000 });
      for (const p of ads) await visits(db, s, p, 5, { ts: NOW + d * DAY - 1000, channel: "Paid Search" });
      for (const m of [0, 30]) await t.look(NOW + d * DAY + m * MINUTE);
    };
    for (let d = 0; d < 5; d++) await day(d);
    for (const p of silent) t.web[`https://shop.test${p}`] = { status: 504 };
    await day(5);
    for (const p of silent) t.web[`https://shop.test${p}`] = new Error("connect ETIMEDOUT");
    t.asked.length = 0;
    for (let d = 6; d < 30; d++) await day(d);
    for (const p of fine) expect(t.asked.filter((u) => u === `https://shop.test${p}`).length, p).toBeGreaterThan(2);
    expect(t.asked.filter((u) => /\/s\d+$/.test(u)).length).toBeGreaterThan(8);
    expect(t.asked.filter((u) => /\/q\d$/.test(u)).length).toBeLessThan(40);
  });

  it("keeps a broken page listed for as long as one of many sitemaps has it", async () => {
    const parts = Array.from({ length: 8 }, (_, i) => `https://shop.test/part${i}.xml`);
    const t = await setup({
      "https://shop.test/robots.txt": { body: "Sitemap: https://shop.test/news.xml\nSitemap: https://shop.test/index.xml" },
      "https://shop.test/news.xml": list("/n"),
      "https://shop.test/index.xml": { body: `<sitemapindex>${parts.map((p) => `<sitemap><loc>${p}</loc></sitemap>`).join("")}</sitemapindex>` },
      ...Object.fromEntries(parts.map((p, i) => [p, i ? list(`/x${i}`) : list("/dead")])),
    });
    const s = await site(db);
    for (const p of ["/", "/n", ...parts.map((_, i) => `/x${i}`)]) t.web[`https://shop.test${p}`] = good(s, p);
    const days = async (from: number, to: number) => {
      const seen: boolean[] = [];
      for (let d = from; d < to; d++) {
        await visits(db, s, "/", 1, { ts: NOW + d * DAY - 1000 });
        for (const m of [0, 30]) await t.look(NOW + d * DAY + m * MINUTE);
        seen.push((await t.kinds(s, NOW + d * DAY + 40 * MINUTE)).includes("broken_page /dead"));
      }
      return seen;
    };
    await days(0, 4);
    expect(new Set(await days(4, 50))).toEqual(new Set([true]));
    t.web["https://shop.test/part0.xml"] = list("/x0");
    expect((await days(50, 90)).pop()).toBe(false);
    // One that's only refused doesn't mean that there is none.
    t.web["https://shop.test/news.xml"] = { status: 404 };
    t.web["https://shop.test/index.xml"] = { status: 403 };
    await days(90, 100);
    expect(await t.kinds(s, NOW + 100 * DAY)).not.toContain("no_sitemap");
  });

  it("keeps to the requests, and to the other websites' turns, when a run is stopped halfway", async () => {
    const t = await setup();
    const s = await site(db);
    const other = await site(db);
    await db.run("UPDATE sites SET domain = 'other.test' WHERE id = ?", [other.id]);
    for (const p of ["/", ...Array.from({ length: 6 }, (_, i) => `/v${i}`)]) {
      t.web[`https://shop.test${p}`] = good(s, p);
      await visits(db, s, p, 5);
    }
    t.web["https://other.test/"] = good(other, "/");
    await visits(db, other, "/", 5, { host: "other.test" });
    // Cloudflare stops a run without a word: nothing is written after that.
    const gone = () => new Promise<never>(() => {});
    const stopped = (now: number) => {
      let asked = 0;
      let dead = false;
      let stop = () => {};
      const end = new Promise<void>((done) => (stop = done));
      const guard = <F extends (...a: never[]) => Promise<unknown>>(f: F) => ((...a: never[]) => (dead ? gone() : f(...a))) as F;
      const rt = { ...t.rt, db: { ...db, all: guard(db.all), first: guard(db.first), run: guard(db.run), batch: guard(db.batch) } as Database, openPage: (async (u: URL, ...rest: unknown[]) => {
        if (dead || (u.hostname === "shop.test" && ++asked > 7)) return ((dead = true), stop(), gone());
        return (t.rt.openPage as unknown as (...a: unknown[]) => Promise<unknown>)(u, ...rest);
      }) as unknown as Runtime["openPage"] };
      // Over when it returns or is stopped, however long that takes.
      return Promise.race([runSiteChecks(rt, now, { pauseMs: 0 }), end]);
    };
    for (let d = 0; d < 2; d++) {
      t.asked.length = 0;
      for (let m = 0; m < 24 * 60; m += 60) await stopped(NOW + d * DAY + m * MINUTE);
      expect(t.asked.filter((u) => u.includes("//shop.test")).length, `day ${d}`).toBeLessThanOrEqual(24);
      expect(t.asked.some((u) => u.includes("//other.test/")), `day ${d}`).toBe(true);
    }
  }, 30_000);

  it("opens four pages on Cloudflare's Free plan, and the others the next day", async () => {
    const t = await setup();
    const s = await site(db);
    const pages = ["/", ...Array.from({ length: 7 }, (_, i) => `/v${i}`)];
    for (const p of pages) {
      t.web[`https://shop.test${p}`] = good(s, p);
      await visits(db, s, p, 5);
    }
    const opened = () => new Set(t.asked.filter((u) => u.startsWith("https://shop.test/") && !/robots|sitemap/.test(u))).size;
    await runSiteChecks({ ...t.rt, freePlan: true }, NOW, { pauseMs: 0 });
    expect(opened()).toBe(4);
    for (let d = 1; d < 4; d++) await runSiteChecks({ ...t.rt, freePlan: true }, NOW + d * DAY, { pauseMs: 0 });
    expect(opened()).toBe(8);
  });

  it("still opens the visited pages with four a day, when a problem stays and the sitemap has pages without visits", async () => {
    const t = await setup();
    const s = await site(db);
    await t.alert(s);
    const noindex = (p: string) => ({ ...good(s, p), headers: { "content-type": "text/html", "x-robots-tag": "noindex" } });
    t.web["https://shop.test/sitemap.xml"] = { body: `<urlset>${["/u1", "/u2", "/u3", "/u4"].map((p) => `<url><loc>https://shop.test${p}</loc></url>`).join("")}</urlset>` };
    for (const p of ["/", "/top", "/top2", "/u1", "/u2", "/u3", "/u4"]) t.web[`https://shop.test${p}`] = good(s, p);
    for (const p of ["/bad1", "/bad2", "/bad3"]) t.web[`https://shop.test${p}`] = noindex(p);
    const counts = new Map<string, number>();
    for (let d = 0; d < 20; d++) {
      for (const [p, n] of [["/", 9], ["/top", 8], ["/top2", 3], ["/bad1", 5], ["/bad2", 5], ["/bad3", 5]] as const) await visits(db, s, p, n, { ts: NOW + d * DAY - HOUR });
      if (d === 8) t.web["https://shop.test/top"] = noindex("/top");
      t.asked.length = 0;
      await runSiteChecks({ ...t.rt, freePlan: true }, NOW + d * DAY, { pauseMs: 0 });
      const opened = new Set(t.asked.map((u) => new URL(u).pathname).filter((p) => !/robots|sitemap/.test(p)));
      expect(opened.size, `day ${d}`).toBeLessThanOrEqual(4);
      for (const p of opened) counts.set(p, (counts.get(p) ?? 0) + 1);
    }
    for (const p of ["/top", "/top2", "/bad1", "/bad2", "/bad3", "/u1", "/u2", "/u3", "/u4"]) expect(counts.get(p) ?? 0, p).toBeGreaterThanOrEqual(2);
    expect(await t.kinds(s, NOW + 19 * DAY)).toEqual(expect.arrayContaining(["noindex /top", "noindex /bad1", "noindex /bad2", "noindex /bad3"]));
  });

  it("keeps a domain's turn when a run is stopped right after its look was saved", async () => {
    const t = await setup();
    const [a, b] = [await site(db), await site(db)];
    t.web["https://shop.test/"] = good(a, "/");
    for (const s of [a, b]) await visits(db, s, "/", 5);
    let stopped = false;
    let stop = () => {};
    const end = new Promise<void>((done) => (stop = done));
    const on = { ...db, batch: async (list: Statement[]) => {
      if (stopped) return new Promise<never>(() => {});
      const res = await db.batch(list);
      if (!list.some((x) => /SET ran_at = \?, result/.test(x.sql))) return res;
      stopped = true;
      stop();
      return new Promise<never>(() => {});
    } } as Database;
    void runSiteChecks({ ...t.rt, db: on }, NOW, { pauseMs: 0 });
    await end;
    const asked = t.asked.length;
    await t.look(NOW + 20 * MINUTE);
    expect(t.asked).toHaveLength(asked);
  });

  it("loses no alert of a look, and sends none twice, wherever a run is stopped", async () => {
    for (let nth = 1, over = false; !over; nth++) {
      const t = await setup();
      const s = await site(db);
      const domain = `${s.id}.test`;
      await db.run("UPDATE sites SET domain = ? WHERE id = ?", [domain, s.id]);
      t.web[`https://${domain}/`] = good(s, "/");
      await visits(db, s, "/", 5, { host: domain });
      await t.look();
      for (const id of ["h1", "h2", "h3"]) {
        await db.run("INSERT INTO alerts (id, site_id, type, channel, config, enabled, created_at) VALUES (?, ?, 'health', 'webhook', ?, 1, 0)", [`${id}-${s.id}`, s.id, JSON.stringify({ url: `https://hooks.example.com/${id}` })]);
      }
      t.web[`https://${domain}/`] = { ...good(s, "/"), headers: { "content-type": "text/html", "x-robots-tag": "noindex" } };
      const got: string[] = [];
      const start = (on: Database, now: number) => runSiteChecks(limitQueries({ ...t.rt, db: on, platform: "cloudflare", postPublic: async (url) => (got.push(String(url).slice(-2)), { status: 200, body: "" }) }, 50), now, { pauseMs: 0 });
      const cut = takenAway(db, nth, true);
      over = await Promise.race([start(cut.db, NOW + DAY).then(() => true), cut.gone.then(() => false)]);
      const stored = await db.first("SELECT 1 AS n FROM health_problems WHERE site_id = ? AND kind = 'noindex'", [s.id]);
      for (const m of [10, 20, 30, 40, 50, 60]) await start(db, NOW + DAY + m * MINUTE);
      for (const m of [0, 10, 20, 30]) await start(db, NOW + 2 * DAY + HOUR + m * MINUTE);
      expect(new Set(got).size, `trip ${nth}`).toBe(got.length);
      expect(got.length, `trip ${nth}`).toBeGreaterThanOrEqual(over || !stored ? 3 : 2);
      await db.run("DELETE FROM sites WHERE id = ?", [s.id]);
    }
  }, 60_000);

  it("looks again soon when a run was stopped, and only the next day when the look failed", async () => {
    const t = await setup();
    const s = await site(db);
    t.web["https://shop.test/"] = good(s, "/");
    const never = new Promise<never>(() => {});
    let stop = () => {};
    const end = new Promise<void>((done) => (stop = done));
    void runSiteChecks({ ...t.rt, openPage: () => (stop(), never) }, NOW, { pauseMs: 0 });
    await end;
    expect(await db.all("SELECT site_id FROM health_runs WHERE kind = 'check'")).toHaveLength(1);
    await t.look(NOW + 10 * MINUTE);
    expect(t.asked).toEqual([]);
    await t.look(NOW + 20 * MINUTE);
    expect(await t.report(s, NOW + 20 * MINUTE)).toMatchObject({ site_check: { outcome: "ok" } });
    const asked = t.asked.length;
    await t.look(NOW + 40 * MINUTE);
    expect(t.asked).toHaveLength(asked);
    // One that fails for good, here because the result can't be saved.
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const failing = { ...db, batch: async (list) => (list.some((x) => /SET ran_at = \?, result/.test(x.sql)) ? Promise.reject(new Error("no")) : db.batch(list)) } as Database;
    const day = NOW + DAY + HOUR;
    await runSiteChecks({ ...t.rt, db: failing }, day, { pauseMs: 0 });
    error.mockRestore();
    t.asked.length = 0;
    await t.look(day + HOUR);
    expect(t.asked).toEqual([]);
    await t.look(day + DAY);
    expect(t.asked.length).toBeGreaterThan(0);
  });

  it("reads pages behind a firewall that lets it in", async () => {
    const t = await setup({ "https://shop.test/sitemap.xml": list("/p") });
    const s = await site(db);
    const script = '<script src="/cdn-cgi/challenge-platform/scripts/jsd/main.js"></script>';
    t.web["https://shop.test/"] = good(s, "/", script);
    t.web["https://shop.test/p"] = html(`<head><meta name="robots" content="noindex"><title>T</title><meta name="description" content="d"><link rel="canonical" href="/p"><script src="/_Incapsula_Resource?x"></script></head>${"<p>text</p>".repeat(400)}`);
    await t.look();
    expect(await t.report(s)).toMatchObject({ site_check: { outcome: "ok", pages: 2 } });
    expect(await t.kinds(s)).toEqual(["noindex /p"]);
  });

  it("measures a short certificate by its own length", async () => {
    const t = await setup();
    const s = await site(db);
    t.web["https://shop.test/"] = good(s, "/");
    const robots = (left: number, whole: number) => (t.web["https://shop.test/robots.txt"] = { certificateEnds: NOW + left, certificateStarts: NOW + left - whole });
    robots(3 * DAY, 6 * DAY);
    await t.look();
    expect(await t.kinds(s)).toEqual([]);
    robots(2 * DAY, 6 * DAY);
    await t.look(NOW + DAY);
    expect(await t.kinds(s, NOW + DAY)).toEqual(["certificate"]);
    robots(12 * DAY, 90 * DAY);
    await t.look(NOW + 2 * DAY);
    expect(await t.kinds(s, NOW + 2 * DAY)).toEqual(["certificate"]);
  });

  it("takes a robots.txt that stays forbidden for one that's gone", async () => {
    const t = await setup();
    const s = await site(db);
    t.web["https://shop.test/"] = good(s, "/");
    await t.look();
    t.web["https://shop.test/robots.txt"] = { status: 403 };
    for (const [day, outcome] of [[1, "refused"], [3, "refused"], [4, "ok"], [5, "ok"]] as const) {
      await t.look(NOW + day * DAY);
      expect(await t.report(s, NOW + day * DAY), String(day)).toMatchObject({ site_check: { outcome } });
    }
  });

  it("goes straight to www. when that's the website's address", async () => {
    const t = await setup({
      "https://shop.test/robots.txt": moved("https://www.shop.test/robots.txt"),
      "https://www.shop.test/robots.txt": { body: "" },
      "http://shop.test/": moved("https://www.shop.test/"),
      "https://www.shop.test/sitemap.xml": { body: "<urlset><url><loc>https://www.shop.test/listed/</loc></url></urlset>" },
    });
    const s = await site(db);
    for (const p of ["/", "/listed/", "/p"]) t.web[`https://www.shop.test${p}`] = good(s, p);
    for (const p of ["/listed", "/p"]) await visits(db, s, p, 3);
    await t.look();
    expect(t.asked).toEqual(["https://shop.test/robots.txt", "https://www.shop.test/robots.txt", "https://www.shop.test/", "http://shop.test/", "https://www.shop.test/sitemap.xml", "https://www.shop.test/listed/", "https://www.shop.test/p"]);
    expect(await t.kinds(s)).toEqual([]);
  });

  it("keeps many small problems, and still looks at what matters", async () => {
    const pages = Array.from({ length: 80 }, (_, i) => `/p${i}`);
    const t = await setup({ "https://shop.test/sitemap.xml": list(...pages) });
    const s = await site(db);
    t.web["https://shop.test/"] = good(s, "/");
    for (const p of pages) t.web[`https://shop.test${p}`] = html(`<head><title>T</title><script data-website-id="${s.id}"></script></head>`);
    for (const day of [20, 45]) await visits(db, s, "/", 1, { ts: NOW + day * DAY });
    // Six pages that are worse, more than get a place each day.
    for (const p of pages.slice(0, 6)) t.web[`https://shop.test${p}`] = { status: 404 };
    for (let d = 0; d < 60; d++) await t.look(NOW + d * DAY);
    const at = NOW + 59 * DAY;
    expect((await t.kinds(s, at)).filter((k) => k.startsWith("missing_tags")).length).toBeGreaterThan(60);
    expect((await t.kinds(s, at)).filter((k) => k.startsWith("broken_page"))).toHaveLength(6);
    for (const p of pages.slice(0, 6)) t.web[`https://shop.test${p}`] = good(s, p);
    for (let d = 60; d < 64; d++) await t.look(NOW + d * DAY);
    expect((await t.kinds(s, NOW + 63 * DAY)).filter((k) => k.startsWith("broken_page"))).toEqual([]);
  });

  it("asks less and less about websites without visits", async () => {
    const t = await setup();
    const s = await site(db);
    await db.run("DELETE FROM events WHERE site_id = ?", [s.id]);
    const at: number[] = [];
    for (let h = 0; h < 60; h++) {
      await t.look(NOW + h * 60 * MINUTE);
      const { site_check } = (await t.report(s)) as { site_check: { checked_at: number } };
      if (site_check.checked_at === NOW + h * 60 * MINUTE) at.push(h);
    }
    expect(at).toEqual([0, 2, 8, 32, 56]);
    expect(t.asked).toEqual([]);
  });

  it("looks at a domain once a day, however many websites have it, and at one website per run on Cloudflare", async () => {
    const t = await setup();
    const [a, b] = [await site(db), await site(db)];
    t.web["https://shop.test/"] = good(a, "/");
    for (let m = 0; m < 24 * 60; m += 10) await t.look(NOW + m * MINUTE);
    expect(t.asked).toHaveLength(4);
    await t.look(NOW + DAY);
    expect(t.asked).toHaveLength(8);
    const looked = await db.all<{ site_id: string }>("SELECT site_id FROM health_runs WHERE kind = 'check' AND site_id IN (?, ?)", [a.id, b.id]);
    expect(looked).toHaveLength(2);
    for (const d of ["one.test", "two.test"]) {
      const s = await site(db);
      await db.run("UPDATE sites SET domain = ? WHERE id = ?", [d, s.id]);
      await visits(db, s, "/", 1, { host: d });
    }
    t.asked.length = 0;
    await runSiteChecks({ ...t.rt, platform: "cloudflare" }, NOW + DAY, { pauseMs: 0 });
    expect(new Set(t.asked.map((u) => new URL(u).hostname.replace("www.", ""))).size).toBe(1);
    t.rt.config.siteChecksOff = true;
    t.asked.length = 0;
    await t.look(NOW + 5 * DAY);
    expect(t.asked).toEqual([]);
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
    const t = await setup({ "https://shop.test/": { status: 404 } });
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
  // When it looked last stays, so that switching it off and on doesn't ask the website more often.
  expect(await db.all("SELECT ran_at, result FROM health_runs WHERE site_id = ? AND kind = 'check'", [id])).toEqual([{ ran_at: 1, result: null }]);
  rt.config.siteChecksOff = true;
  expect((await call(`/api/sites/${id}`, "PATCH", { settings: { siteCheck: true } })).status).toBe(400);
  rt.config.siteChecksOff = false;
  await db.run("UPDATE site_members SET role = 'viewer' WHERE site_id = ?", [id]);
  expect((await call(`/api/sites/${id}`, "PATCH", { settings: { siteCheck: true } })).status).toBe(403);
  await db.close?.();
});
