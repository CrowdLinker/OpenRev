import { describe, expect, it, onTestFinished } from "vitest";
import { createApp } from "../src/server/app";
import type { PublicResponse, Runtime } from "../src/server/context";
import { runsOften } from "../src/runtime/vercel";
import { migrate } from "../src/server/db/migrations";
import type { Database } from "../src/server/db/types";
import { createSession, SESSION_COOKIE } from "../src/server/services/auth";
import { healthReport } from "../src/server/services/health";
import { runSiteChecks } from "../src/server/services/health-check";
import { invalidateSite, parseSite, type Site } from "../src/server/services/sites";
import { parseRobots, robotsAllow, rulesToKeep } from "../src/server/lib/page-check";
import { runUptime, stopUptime, watchedPath } from "../src/server/services/uptime";
import { KEEP_DAYS, lasted, oldUptime, step, type Look, type UptimeState } from "../src/server/services/uptime-state";
import { sharedD1 } from "./d1";
import { realPostgresDb, TEST_DATABASE_URL, testDb, testRuntime } from "./helpers";
import { pgliteDb } from "./pglite";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const NOW = Date.UTC(2026, 5, 10, 12);
const up: Look = { saw: "up" };
const bad: Look = { saw: "down", reason: 500 };
const none: Look = { saw: "nothing", why: "refused" };

/** Looks every 10 minutes, and what they add up to. */
function looks(list: Look[], every = 10 * MINUTE) {
  let state: UptimeState = {};
  const out = { up: 0, down: 0, began: [] as number[], ended: [] as [number, number, boolean][], state };
  list.forEach((look, i) => {
    const s = step(state, look, NOW + i * every);
    state = out.state = s.state;
    if (s.seen) out[s.seen.up ? "up" : "down"] += (s.seen.to - s.seen.from) / MINUTE;
    if (s.began) out.began.push((s.began.at - NOW) / MINUTE);
    if (s.ended) out.ended.push([(s.ended.began - NOW) / MINUTE, (s.ended.at - NOW) / MINUTE, s.ended.sure]);
  });
  return out;
}

describe("what the looks mean", () => {
  it("counts the time between two good ones, and none before the first", () => {
    expect(looks([up])).toMatchObject({ up: 0, down: 0 });
    expect(looks([up, up, up])).toMatchObject({ up: 20, down: 0 });
  });

  it("needs two failures in a row, and counts from the first", () => {
    // The time around a single one isn't counted.
    expect(looks([up, bad, up, up])).toMatchObject({ up: 20, down: 0, began: [] });
    expect(looks([up, bad, bad, bad])).toMatchObject({ up: 10, down: 20, began: [10] });
    // Too close together is one.
    expect(looks([up, bad, bad], 2 * MINUTE).began).toEqual([]);
    expect(looks([up, bad, bad, bad], 2 * MINUTE).began).toEqual([2]);
  });

  it("needs two good ones to be back, and ends at the first", () => {
    expect(looks([up, bad, bad, up, bad, bad, up, up, up])).toMatchObject({ began: [10], ended: [[10, 60, true]], down: 50, up: 30 });
  });

  it("counts nothing when it can't tell, or didn't look for long", () => {
    expect(looks([up, none, up, up])).toMatchObject({ up: 10 + 10, down: 0 });
    expect(looks([up, bad, none, bad]).began).toEqual([]);
    expect(looks([up, up, up], HOUR)).toMatchObject({ up: 0, down: 0 });
    // Jobs that run once an hour still find an outage, but not how much of the time it was down.
    expect(looks([up, bad, bad], HOUR)).toMatchObject({ began: [60], down: 0 });
  });

  it("doesn't let an outage go on that nobody can look at", () => {
    expect(looks([up, bad, bad, ...Array(150).fill(none)]).ended).toEqual([[10, 20, false]]);
    expect(looks([up, bad, bad, ...Array(150).fill(none)]).state.down).toBeUndefined();
  });

  it("doesn't trust itself when it gets no answer and visits come in", () => {
    const silent: Look = { saw: "down", reason: "unreachable" };
    const busy: Look = { ...silent, visitors: true };
    const r = looks([up, silent, busy, silent, silent, silent]);
    expect(r).toMatchObject({ began: [], down: 0 });
    expect(r.state).toMatchObject({ saw: "nothing", why: "visitors" });
    // Until it answers again.
    expect(looks([up, silent, busy, silent, up, silent, silent]).began).toEqual([50]);
    // Visits in an outage end it, without saying that it works.
    expect(looks([up, silent, silent, silent, busy, silent])).toMatchObject({ began: [10], ended: [[10, 30, false]], down: 20, up: 10 });
  });

  it("calls any other failure down, visits or not", () => {
    for (const reason of [500, 404, "certificate", "circles"] as const) {
      const look: Look = { saw: "down", reason, visitors: true };
      expect(looks([up, look, look, look])).toMatchObject({ began: [10], down: 20, ended: [] });
    }
    expect(looks([up, { ...bad, visitors: true }, { ...bad, visitors: true }]).state.blind).toBeUndefined();
  });

  it("says how long in words", () => {
    expect([1, 20 * MINUTE, HOUR, 200 * MINUTE, 25 * HOUR, 48 * HOUR].map(lasted)).toEqual(["1 minute", "20 minutes", "1 hour", "3 hours and 20 minutes", "1 day and 1 hour", "2 days"]);
  });
});

describe("the page to ask for", () => {
  const pick = (v: unknown) => watchedPath(v, (why) => { throw new Error(why); });
  it("is a page of the website", () => {
    expect([pick(""), pick("/"), pick(undefined), pick(" /pricing "), pick("/de/")]).toEqual([undefined, undefined, undefined, "/pricing", "/de/"]);
    for (const no of ["pricing", "//other.test/", "https://other.test/", "/a?b=1", "/a#b", "/a b", "/a\\b", `/${"a".repeat(300)}`]) expect(() => pick(no), no).toThrow(/path/);
    for (const no of ["/logout", "/unsubscribe", "/reset/abc", "/u/8f14e45fceea167a5a36dedd4bea2543"]) expect(() => pick(no), no).toThrow(/Pick another/);
  });
});

describe("the robots.txt that's kept", () => {
  const says = (text: string, path: string) => robotsAllow(parseRobots(text), "OpenRevBot", path);
  const kept = (text: string, path = "/") => rulesToKeep(parseRobots(text), "OpenRevBot", path);

  it("says the same as the whole one, for OpenRevBot only", () => {
    const own = "User-agent: *\nDisallow: /\n\nUser-agent: OpenRevBot\nDisallow: /a*/b$\nDisallow: /caf\u00e9%2F\nAllow: /a/c";
    expect(kept(own)).not.toContain("Disallow: /\n");
    for (const text of [own, "User-agent: other\nDisallow: /", "", "User-agent: *\nDisallow: /x"])
      for (const p of ["/", "/a1/b", "/a1/bc", "/a/c", "/caf%C3%A9%2Fx", "/x"]) expect(says(kept(text), p), `${text} ${p}`).toBe(says(text, p));
  });

  it("is short: of a long one, only whether the page may be opened", () => {
    const long = (more: string) => `User-agent: *\n${more}\n${Array.from({ length: 900 }, (_, i) => `Disallow: /private/${i}`).join("\n")}`;
    const open = kept(long(""), "/pricing");
    expect(open.length).toBeLessThan(4000);
    expect(["/pricing", "/pricing/", "/pricing/x", "/other"].map((p) => says(open, p))).toEqual([true, true, false, false]);
    expect(says(kept(long("Disallow: /pricing"), "/pricing"), "/pricing")).toBe(false);
    // Never more than that, also when the page has a wildcard or an end sign in its name.
    expect(says(kept(long("Disallow: /foo-secret"), "/foo*"), "/foo-secret")).toBe(false);
    expect(["/a$", "/a$b", "/a"].map((p) => says(kept(long(""), "/a$"), p))).toEqual([true, false, false]);
    expect(says(kept(long("").repeat(3), "/pricing"), "/pricing")).toBe(false);
  });
});

const databases: [string, () => Promise<Database>][] = [["sqlite", async () => testDb()], ["pglite", pgliteDb], ["d1", sharedD1()], ...(TEST_DATABASE_URL ? [["postgres", realPostgresDb] as [string, () => Promise<Database>]] : [])];
for (const [name, open] of databases) {
  describe(`is the website up (${name})`, () => {
    let nr = 0;
    async function setup(settings: Site["settings"] = { uptime: true }, domain = "shop.test") {
      const db: Database = await open();
      onTestFinished(() => db.close?.());
      const web: Record<string, Partial<PublicResponse> | Error> = { [`https://${domain}/robots.txt`]: { body: "" }, [`https://${domain}/`]: { body: "<h1>Hi" } };
      const asked: string[] = [];
      const sent: { event: string; title: string; text: string; data: Record<string, unknown> }[] = [];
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
      const add = async (s: Site["settings"], d = domain) => {
        const id = `s${++nr}`;
        await db.run("INSERT INTO sites (id, domain, name, timezone, currency, settings, created_at, share_token) VALUES (?, ?, 'Shop', 'UTC', 'USD', ?, 0, ?)", [id, d, JSON.stringify(s), `t${id}`]);
        await db.run("INSERT INTO alerts (id, site_id, type, channel, config, enabled, created_at) VALUES (?, ?, 'health', 'webhook', ?, 1, 0)", [`a${id}`, id, JSON.stringify({ url: "https://hooks.example.com/x" })]);
        await view(id, NOW - 5 * DAY, "/", d);
        return (await get(id))!;
      };
      const get = async (id: string) => parseSite((await db.first<Parameters<typeof parseSite>[0]>("SELECT * FROM sites WHERE id = ?", [id]))!);
      const view = (id: string, ts: number, path = "/", host = domain, status: number | null = 200) =>
        db.run("INSERT INTO events (id, site_id, visitor_id, session_id, type, ts, path, hostname, status) VALUES (?, ?, 'v', 'x', 'pageview', ?, ?, ?, ?)", [`e${++nr}`, id, ts, path, host, status]);
      const site = await add(settings);
      const look = (minutes = 0) => runUptime(rt, NOW + minutes * MINUTE, { pauseMs: 0 });
      const report = async (minutes = 0, id = site.id) => (await healthReport(db, await get(id), { revenue: true, errors: { texts: true, watch: true }, now: NOW + minutes * MINUTE } as never)) as Awaited<ReturnType<typeof healthReport>> & { problems: { kind: string; title: string; text: string }[] };
      /** A visit that begins, with its page. In a tab someone comes back to, the page has no status: it wasn't loaded. */
      const visit = async (id: string, ts: number, host = domain, status: number | null = 200) => {
        await db.run("INSERT INTO sessions (id, site_id, visitor_id, started_at, last_seen_at, hostname, source, channel) VALUES (?, ?, 'v', ?, ?, ?, 'Direct', 'Direct')", [`v${++nr}`, id, ts, ts, host]);
        await view(id, ts, "/", host, status);
      };
      return { db, rt, web, asked, sent, site, add, view, visit, look, report, get };
    }
    const down = new Error("connect ECONNREFUSED");

    it("asks nothing when it's off, without visits, or where the server doesn't allow it", async () => {
      const t = await setup({});
      await t.look();
      const quiet = await t.add({ uptime: true }, "quiet.test");
      await t.db.run("DELETE FROM events WHERE site_id = ?", [quiet.id]);
      await t.look();
      expect(t.asked).toEqual([]);
      expect((await t.report()).uptime).toMatchObject({ on: false, state: null });
      expect((await t.report(0, quiet.id)).uptime).toMatchObject({ on: true, state: "unknown", why: "no_visits" });
      const u = await setup();
      u.rt.config.siteChecksOff = true;
      await u.look();
      expect(u.asked).toEqual([]);
    });

    it("searches a month for visits once a day, and starts soon after the first", async () => {
      const t = await setup();
      await t.db.run("UPDATE events SET hostname = 'app.shop.test'");
      const seen: number[] = [];
      const { first } = t.rt.db;
      t.rt.db = { ...t.rt.db, first: (sql: string, params?: never[]) => (/FROM events/.test(sql) && seen.push(params![1]), first.call(t.db, sql, params)) } as Database;
      const long = () => seen.filter((since) => since < NOW - DAY).length;
      for (const m of [0, 10, 20, 30]) await t.look(m);
      expect([long(), t.asked]).toEqual([1, []]);
      await t.view(t.site.id, NOW + 38 * MINUTE, "/", "shop.test", null);
      for (const m of [40, 50, 90]) await t.look(m);
      expect([long(), t.asked.length]).toEqual([1, 4]);
      await t.look(24 * 60);
      expect(long()).toBe(2);
    });

    it("asks every 10 minutes, and for robots.txt once a day", async () => {
      const t = await setup();
      for (const m of [0, 5, 10, 20]) await t.look(m);
      expect(t.asked).toEqual(["https://shop.test/robots.txt", "https://shop.test/", "https://shop.test/", "https://shop.test/"]);
      const { uptime } = await t.report(20);
      expect(uptime).toMatchObject({ state: "up", path: "/", outages: [] });
      // 100% of 20 minutes, and it says how little that is.
      expect(uptime.periods.map((p) => [p.days, p.up])).toEqual([[7, 1], [30, 1], [90, 1]]);
      expect(uptime.periods[0].measured).toBeLessThan(0.01);
      await t.look(24 * 60);
      expect(t.asked.filter((a) => a.endsWith("robots.txt"))).toHaveLength(2);
    });

    it("tells when it's down and when it's back, once each", async () => {
      const t = await setup();
      await t.look();
      t.web["https://shop.test/"] = down;
      await t.look(10);
      expect([t.sent.length, (await t.report(10)).problems]).toEqual([0, []]);
      for (const m of [14, 24, 34]) await t.look(m);
      expect(t.sent.map((s) => s.event)).toEqual(["health.problems"]);
      const r = await t.report(34);
      expect(r.uptime).toMatchObject({ state: "down", outages: [{ started_at: NOW + 10 * MINUTE, ended_at: null, reason: "unreachable" }] });
      expect(r.problems[0]).toMatchObject({ kind: "offline", title: "Your website is down" });
      expect(r.problems[0].text).toContain("June 10 at 12:10");
      t.web["https://shop.test/"] = {};
      for (const m of [44, 48, 58]) await t.look(m);
      expect(t.sent.map((s) => s.event)).toEqual(["health.problems", "health.recovered"]);
      expect(JSON.stringify(t.sent[1])).toContain("34 minutes");
      const after = await t.report(58);
      expect(after.problems).toEqual([]);
      expect(after.uptime).toMatchObject({ state: "up", outages: [{ ended_at: NOW + 44 * MINUTE, sure: true }] });
      // Up 10 + 14 minutes, down 34.
      expect(after.uptime.periods[0].up).toBe(0.4137);
      // The next one is news again, though the last was a moment ago.
      t.web["https://shop.test/"] = { status: 503 };
      for (const m of [68, 72]) await t.look(m);
      expect(t.sent).toHaveLength(3);
      expect((await t.report(72)).uptime.outages.map((o) => o.reason)).toEqual([503, "unreachable"]);
    });

    it("stays quiet about it when it's ignored", async () => {
      const t = await setup();
      await t.look();
      t.web["https://shop.test/"] = down;
      for (const m of [10, 20]) await t.look(m);
      await t.db.run("UPDATE health_problems SET ignored = 1 WHERE kind = 'offline'");
      t.web["https://shop.test/"] = {};
      for (const m of [30, 40]) await t.look(m);
      t.web["https://shop.test/"] = down;
      for (const m of [50, 60]) await t.look(m);
      expect(t.sent).toHaveLength(1);
      expect(await t.report(60)).toMatchObject({ problems: [], ignored: [{ kind: "offline" }], uptime: { state: "down" } });
    });

    it("asks also when visits come in, and calls an error down all the same", async () => {
      const t = await setup();
      t.web["https://shop.test/"] = {};
      for (const m of [0, 10, 20, 30]) {
        await t.view(t.site.id, NOW + (m - 1) * MINUTE, "/", "shop.test", m > 5 ? 500 : 200);
        await t.look(m);
        t.web["https://shop.test/"] = { status: 500 };
      }
      expect(t.asked).toHaveLength(5);
      expect((await t.report(30)).uptime).toMatchObject({ state: "down", outages: [{ started_at: NOW + 10 * MINUTE, reason: 500 }] });
      expect(t.sent).toHaveLength(1);
    });

    it("can't tell when it gets no answer and visitors load pages", async () => {
      const t = await setup();
      await t.look();
      t.web["https://shop.test/"] = down;
      await t.look(10);
      await t.visit(t.site.id, NOW + 12 * MINUTE);
      for (const m of [14, 24, 34]) await t.look(m);
      expect(t.sent).toEqual([]);
      expect((await t.report(34)).uptime).toMatchObject({ state: "unknown", why: "visitors", outages: [] });
    });

    it("isn't fooled by an open app, a tab someone comes back to, an error page, a page loaded before, or another host name", async () => {
      const t = await setup();
      await t.look();
      await t.visit(t.site.id, NOW + 9 * MINUTE);
      t.web["https://shop.test/"] = down;
      await t.look(10);
      for (const m of [11, 12, 13]) await t.view(t.site.id, NOW + m * MINUTE, `/app/${m}`, "shop.test", null);
      await t.visit(t.site.id, NOW + 12 * MINUTE, "docs.shop.test");
      await t.visit(t.site.id, NOW + 12 * MINUTE, "shop.test", null);
      await t.visit(t.site.id, NOW + 13 * MINUTE, "shop.test", 503);
      await t.look(14);
      expect(t.sent.map((s) => s.event)).toEqual(["health.problems"]);
      await t.view(t.site.id, NOW + 20 * MINUTE, "/app/20", "shop.test", null);
      await t.look(24);
      expect((await t.report(24)).uptime.state).toBe("down");
    });

    it("asks for the page that was picked", async () => {
      const t = await setup({ uptime: true, uptimePath: "/pricing/" });
      t.web["https://shop.test/pricing/"] = {};
      for (const m of [0, 10]) await t.look(m);
      expect(t.asked.slice(1)).toEqual(["https://shop.test/pricing/", "https://shop.test/pricing/"]);
    });

    it("says when the jobs of this server can't run often enough", async () => {
      const t = await setup();
      for (const jobsWait of [true, false]) expect((await healthReport(t.db, t.site, { revenue: true, now: NOW, jobsWait })).uptime.jobs_wait).toBe(jobsWait);
      for (const s of ["* * * * *", "*/5 * * * *", "*/10 * * * *"]) expect(runsOften(s), s).toBe(true);
      for (const s of [undefined, "", "17 4 * * *", "*/15 * * * *", "0 * * * *", "*/10 9-17 * * *"]) expect(runsOften(s), String(s)).toBe(false);
    });

    it("runs its migration also when lower numbers arrive later", async () => {
      const db = await open();
      const ids = async () => (await db.all<{ id: number }>("SELECT id FROM _migrations ORDER BY id")).map((r) => Number(r.id));
      const all = await ids();
      expect(all).toContain(47);
      await db.run("DELETE FROM _migrations WHERE id = 41");
      for (const table of ["error_days", "error_visits"]) await db.exec(`DROP TABLE ${table}`);
      await migrate(db);
      expect(await ids()).toEqual(all);
      expect(await db.all("SELECT day FROM error_days")).toEqual([]);
    });

    it("can't tell when it's kept out, and never calls that down", async () => {
      for (const [answer, why] of [
        [{ status: 403 }, "refused"],
        [{ status: 429 }, "refused"],
        [{ status: 503, headers: { "cf-mitigated": "challenge" } }, "refused"],
        [Object.assign(new Error("x"), { code: "ENETUNREACH" }), "server"],
      ] as const) {
        const t = await setup();
        await t.look();
        t.web["https://shop.test/"] = answer as Error;
        for (const m of [10, 20, 30]) await t.look(m);
        expect((await t.report(30)).uptime).toMatchObject({ state: "unknown", why, outages: [], periods: [{ up: null }, { up: null }, { up: null }] });
        expect(t.sent).toEqual([]);
      }
    });

    it("follows robots.txt, stays on the website, and finds its www. address", async () => {
      const t = await setup();
      t.web["https://shop.test/robots.txt"] = { body: "User-agent: OpenRevBot\nDisallow: /" };
      await t.look();
      expect([t.asked.length, (await t.report()).uptime.why]).toEqual([1, "not_allowed"]);
      const u = await setup();
      u.web["https://shop.test/"] = { status: 302, headers: { location: "http://169.254.169.254/latest" } };
      await u.look();
      expect(u.asked).toEqual(["https://shop.test/robots.txt", "https://shop.test/"]);
      const w = await setup();
      Object.assign(w.web, { "https://shop.test/robots.txt": down, "https://www.shop.test/robots.txt": { status: 404 }, "https://www.shop.test/": {} });
      for (const m of [0, 10]) await w.look(m);
      expect(w.asked.slice(1)).toEqual(["https://www.shop.test/robots.txt", "https://www.shop.test/", "https://www.shop.test/"]);
      const never = await setup();
      for (const k of Object.keys(never.web)) never.web[k] = down;
      for (const h of ["http://shop.test", "https://www.shop.test", "http://www.shop.test"]) never.web[`${h}/robots.txt`] = down;
      for (const m of [0, 10, 20]) await never.look(m);
      expect((await never.report(20)).uptime).toMatchObject({ state: "unknown", why: "never", outages: [] });
    });

    it("follows robots.txt for redirects too, also when it was read before", async () => {
      const t = await setup();
      t.web["https://shop.test/robots.txt"] = { body: "User-agent: *\nDisallow: /private\nAllow: /private/open" };
      t.web["https://shop.test/"] = { status: 302, headers: { location: "/private" } };
      for (const m of [0, 10]) await t.look(m);
      expect(t.asked).toEqual(["https://shop.test/robots.txt", "https://shop.test/", "https://shop.test/"]);
      expect((await t.report(10)).uptime).toMatchObject({ state: "unknown", why: "not_allowed" });
      t.web["https://shop.test/"] = { status: 302, headers: { location: "/private/open" } };
      t.web["https://shop.test/private/open"] = {};
      await t.look(20);
      expect(t.asked.at(-1)).toBe("https://shop.test/private/open");
      expect((await t.report(20)).uptime.state).toBe("up");
    });

    it("lists 50 problems that ended, not counting outages, and says 57% for 57 of 100", async () => {
      const t = await setup();
      const add = (kind: string, target: string, ended: number) =>
        t.db.run("INSERT INTO health_problems (site_id, kind, target, started_at, ended_at, level, detail) VALUES (?, ?, ?, ?, ?, 'high', '{}')", [t.site.id, kind, target, ended - 1, ended]);
      await add("offline", "", NOW - 1);
      for (let i = 0; i < 50; i++) await add("not_found", `/p${i}`, NOW - HOUR - i);
      await t.db.run("INSERT INTO uptime_days (site_id, day, up_ms, down_ms) VALUES (?, '2026-06-10', 57, 43)", [t.site.id]);
      const r = await t.report();
      expect([r.ended.length, r.ended.some((p) => p.kind === "offline"), r.uptime.periods[0].up]).toEqual([50, false, 0.57]);
    });

    it("asks a domain once for all websites that have it, and one that hangs doesn't hold up the others", async () => {
      const t = await setup();
      const twin = await t.add({ uptime: true });
      const other = await t.add({ uptime: true, uptimePath: "/other" });
      const fast = await t.add({ uptime: true }, "fast.test");
      Object.assign(t.web, { "https://fast.test/robots.txt": {}, "https://fast.test/": {}, "https://shop.test/other": {} });
      const slow = t.rt.openPage!;
      const order: string[] = [];
      t.rt.openPage = async (url, ...rest) => {
        if (url.hostname === "shop.test") await new Promise((r) => setTimeout(r, 150));
        const res = await slow(url, ...rest);
        order.push(url.hostname);
        return res;
      };
      await t.look();
      expect(order.slice(0, 2)).toEqual(["fast.test", "fast.test"]);
      expect(t.asked.filter((a) => a.includes("shop.test"))).toEqual(["https://shop.test/robots.txt", "https://shop.test/"]);
      expect((await t.report(0, twin.id)).uptime.state).toBe("up");
      expect((await t.report(0, fast.id)).uptime.state).toBe("up");
      await t.look(10);
      expect(t.asked.at(-1)).toMatch(/other$/);
      expect((await t.report(10, other.id)).uptime.state).toBe("up");
    });

    it("leaves being down to this, when both looks are on", async () => {
      const t = await setup({ uptime: true, siteCheck: true });
      await t.look();
      for (const h of ["https://shop.test", "https://www.shop.test"]) t.web[`${h}/robots.txt`] = down;
      t.web["https://shop.test/"] = down;
      await t.db.run("INSERT INTO health_problems (site_id, kind, target, started_at, level, detail) VALUES (?, 'site_down', '', 1, 'high', '{}')", [t.site.id]);
      for (const m of [10, 20]) await t.look(m);
      expect((await t.report(20)).problems.map((p) => p.kind)).toEqual(["offline"]);
      await runSiteChecks(t.rt, NOW + 25 * MINUTE, { pauseMs: 0 });
      expect(await t.db.first("SELECT 1 AS n FROM health_problems WHERE kind = 'site_down' AND ended_at IS NULL")).toBeFalsy();
      expect(t.sent).toHaveLength(1);
    });

    it("splits time at midnight, says when it's late, and forgets what's old", async () => {
      const t = await setup();
      for (const m of [715, 725]) await t.look(m);
      expect(await t.db.all("SELECT day, up_ms, down_ms FROM uptime_days ORDER BY day").then((r) => r.map((d) => ({ ...d, up_ms: Number(d.up_ms), down_ms: Number(d.down_ms) })))).toEqual([
        { day: "2026-06-10", up_ms: 5 * MINUTE, down_ms: 0 },
        { day: "2026-06-11", up_ms: 5 * MINUTE, down_ms: 0 },
      ]);
      expect((await t.report(800)).uptime).toMatchObject({ state: "unknown", why: "late" });
      await t.db.batch(oldUptime(NOW + (KEEP_DAYS + 1) * DAY));
      expect(await t.db.all("SELECT day FROM uptime_days")).toEqual([{ day: "2026-06-11" }]);
    });

    it("ends an outage when it's turned off, and writes nothing for a website that changed meanwhile", async () => {
      const t = await setup();
      await t.look();
      t.web["https://shop.test/"] = down;
      for (const m of [10, 20]) await t.look(m);
      await stopUptime(t.db, t.site.id, false);
      expect((await t.report(25)).uptime).toMatchObject({ state: "waiting", outages: [{ ended_at: NOW + 20 * MINUTE, sure: false }] });
      expect((await t.report(25)).problems).toEqual([]);
      const send = t.rt.openPage!;
      t.rt.openPage = async (...a) => (await t.db.run("UPDATE sites SET settings = '{}' WHERE id = ?", [t.site.id]), send(...a));
      await t.look(30);
      expect(await t.db.first("SELECT 1 AS n FROM health_runs WHERE kind = 'uptime'")).toBeFalsy();
      await stopUptime(t.db, t.site.id, true);
      for (const table of ["uptime_days", "uptime_outages"]) expect(await t.db.first(`SELECT 1 AS n FROM ${table}`)).toBeFalsy();
    });

    it("is turned on by admins, with a page that's safe to open", async () => {
      const t = await setup({});
      const user = await t.db.run("INSERT INTO users (id, email, password_hash, name, created_at, is_admin) VALUES ('u', 'u@x.test', 'x', 'U', 0, 1)").then(() => "u");
      const cookie = `${SESSION_COOKIE}=${await createSession(t.db, user)}`;
      const app = createApp(() => t.rt);
      const patch = (settings: object) => app.request(`http://localhost/api/sites/${t.site.id}`, { method: "PATCH", headers: { cookie, "content-type": "application/json", origin: "http://localhost" }, body: JSON.stringify({ settings }) });
      expect((await patch({ uptime: true, uptimePath: "/pricing" })).status).toBe(200);
      invalidateSite(t.site.id);
      expect((await t.get(t.site.id)).settings).toMatchObject({ uptime: true, uptimePath: "/pricing" });
      expect((await patch({ uptimePath: "https://other.test/" })).status).toBe(400);
      expect((await patch({ uptimePath: "/logout" })).status).toBe(400);
      t.web["https://shop.test/pricing"] = {};
      await t.look();
      // Another page: what was seen of the first says nothing about it.
      expect((await patch({ uptimePath: "" })).status).toBe(200);
      expect((await t.report()).uptime).toMatchObject({ path: "/", state: "waiting" });
      t.rt.config.siteChecksOff = true;
      expect((await patch({ uptime: true })).status).toBe(400);
      expect((await patch({ uptime: false })).status).toBe(200);
    });

    it("leaves the picked page out of share links", async () => {
      const t = await setup({ uptime: true, uptimePath: "/pricing" });
      expect(JSON.stringify(await healthReport(t.db, t.site, { revenue: false, now: NOW }))).not.toContain("/pricing");
      // A demo instance's share links show errors, but not this.
      const demo = await healthReport(t.db, t.site, { revenue: false, errors: { texts: true, watch: false }, shared: true, now: NOW });
      expect(demo.uptime.on).toBe(true);
      expect(JSON.stringify(demo)).not.toContain("/pricing");
    });
  });
}
