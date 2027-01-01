// Heatmaps on the server: which page views are taken in, how they're added up, and who sees them.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../src/server/app";
import type { Runtime } from "../src/server/context";
import { limitQueries } from "../src/server/db/query-budget";
import type { Database } from "../src/server/db/types";
import { startOfLocalDay } from "../src/server/lib/time";
import { reached } from "../src/dashboard/lib/heat";
import { createApiKey, createSession, SESSION_COOKIE } from "../src/server/services/auth";
import { forgetPictures, MAX_PICTURES, purgePictures } from "../src/server/services/heat-pictures";
import { DAILY_VIEWS, deleteOldHeat, foldAll, foldViews, forgetRates, GIVE_UP_DAYS, heatmap, isTarget, MAX_PLACES, MAX_ROWS, nextRate } from "../src/server/services/heatmap";
import { erasePerson } from "../src/server/services/erase";
import { deleteVisitorRecordings } from "../src/server/services/replay";
import { getSite, invalidateSite } from "../src/server/services/sites";
import { realPostgresDb, TEST_DATABASE_URL, testDb, testRuntime } from "./helpers";
import { pgliteDb } from "./pglite";

const DAY = 86_400_000;
const UA = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36";
const PHONE = "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1";
const BUY = "#plans>div:nth-of-type(2)>a:nth-of-type(1)@1.0/4.2";
const zipped = (text: string) => new Response(new Blob([text]).stream().pipeThrough(new CompressionStream("gzip") as never)).arrayBuffer();

describe("places and rates", () => {
  it("knows a place from anything else", () => {
    for (const ok of [BUY, "body@0.0/1.1", "#a>my-box:nth-of-type(3)@7.7/8.8"]) expect([ok, isTarget(ok)]).toEqual([ok, true]);
    for (const bad of ["", 5, null, "body", "div@0.0/1.1", "#a b@0.0/1.1", "#a>script@0.0/1.1", "body>a:has(b)@0.0/1.1", "body>a:nth-of-type(0)@0.0/1.1", "body@8.0/8.8", `#${"a".repeat(70)}@0.0/1.1`, "<img>@0.0/1.1", `body${">div:nth-of-type(1)".repeat(26)}@0.0/1.1`]) {
      expect([bad, isTarget(bad)]).toEqual([bad, false]);
    }
  });

  it("measures a share of the visits that spreads the views over the day", () => {
    expect(nextRate({ day: 0, views: 400, rate: 100, full_at: null })).toBe(100);
    // Full after six hours: four times too many.
    expect(nextRate({ day: 0, views: DAILY_VIEWS, rate: 100, full_at: DAY / 4 })).toBe(25);
    expect(nextRate({ day: 0, views: 500, rate: 10, full_at: null })).toBe(20);
    expect(nextRate({ day: 0, views: DAILY_VIEWS, rate: 0.01, full_at: 1000 })).toBe(0.1);
    // Nobody was measured for a day, then for two.
    const full = { day: 0, views: DAILY_VIEWS, rate: 100, full_at: 300_000 };
    expect([1, 2, 3, 9].map((day) => nextRate(full, day * DAY))).toEqual([0.35, 3.5, 35, 100]);
  });
});

describe.each([
  ["sqlite", testDb],
  ["pglite", pgliteDb],
  ...(TEST_DATABASE_URL ? [["postgres", realPostgresDb]] : []),
] as [string, () => Promise<Database>][])("heatmaps (%s)", (_name, makeDb) => {
  let db: Database;
  let rt: Runtime;
  let app: ReturnType<typeof createApp>;
  let files: Map<string, Uint8Array>;
  const cookies: Record<string, string> = {};
  let n = 0;

  const configure = async (replay: Record<string, unknown>, more: Record<string, unknown> = {}) => {
    await db.run("UPDATE sites SET settings = ? WHERE id = 'site'", [JSON.stringify({ ...more, replay: { heatmaps: true, ...replay } })]);
    invalidateSite("site");
    forgetRates();
    forgetPictures();
  };
  const post = async (path: string, body: unknown, headers: Record<string, string> = {}) => {
    const res = await app.request(`http://openrev.test${path}`, { method: "POST", headers: { "User-Agent": UA, ...headers }, body: body instanceof ArrayBuffer ? body : JSON.stringify(body) });
    return { status: res.status, json: JSON.parse((await res.text()) || "null") };
  };
  const uuid = (id: string) => `${id.padEnd(8, "0").slice(0, 8).replace(/[^0-9a-f]/g, "a")}-0000-4000-8000-${id.split("").map((c) => c.charCodeAt(0).toString(16)).join("").padEnd(12, "0").slice(0, 12)}`;
  /** Opens a page as visitor `id`: what the tracker sends, and the files it's told to load. */
  const open = async (id: string, path = "/", headers: Record<string, string> = {}) => (await post("/api/events", { type: "pageview", websiteId: "site", domain: "site.example.com", href: `https://site.example.com${path}`, visitorId: uuid(`v${id}`), sessionId: uuid(`s${id}`) }, headers)).json;
  const send = (id: string, more: Record<string, unknown> = {}, headers: Record<string, string> = {}) => post("/api/heat", { sessionId: uuid(`s${id}`), href: "https://site.example.com/", view: `view${id}00`, depth: 5, click: [[BUY, 2]], ...more }, headers);
  const get = async (as: string, path = "?path=/&period=7d", headers: Record<string, string> = {}) => {
    const res = await app.request(`http://openrev.test/api/sites/site/heatmaps${path}`, { headers: { ...(as ? { Cookie: cookies[as] } : {}), ...headers } });
    const text = await res.text();
    return { status: res.status, headers: res.headers, json: res.headers.get("content-type")?.includes("json") ? JSON.parse(text) : null };
  };
  const pay = (id: string, type = "new") =>
    db.run(
      `INSERT INTO payments (id, site_id, provider, transaction_id, type, amount, currency, revenue, revenue_currency, ts, visitor_id, created_at)
       VALUES (?, 'site', 'stripe', ?, ?, 4900, 'USD', 4900, 'USD', ?, ?, ?)`,
      [`p-${++n}`, `tx-${n}`, type, Date.now(), uuid(`v${id}`), Date.now()],
    );
  const count = async (table: string, where = "1 = 1") => Number((await db.first<{ n: number }>(`SELECT COUNT(*) AS n FROM ${table} WHERE ${where}`))!.n);
  /** Moves what was taken in `days` into the past. */
  const age = async (days: number) => {
    const day = startOfLocalDay("UTC", Date.now() - days * DAY);
    await db.run("UPDATE heat_views SET ts = ts - ?, day = ?", [days * DAY, day]);
    await db.run("UPDATE payments SET ts = ts - ?", [days * DAY]);
  };

  beforeEach(async () => {
    db = await makeDb();
    rt = await testRuntime(db);
    files = new Map();
    rt.replay = { store: { put: async (k, v) => void files.set(k, v), get: async (k) => files.get(k) ?? null, delete: async (keys) => keys.forEach((k) => files.delete(k)) }, kind: "folder", prefix: "" };
    app = createApp(() => rt);
    await db.run("INSERT INTO sites (id, domain, name, created_at, timezone) VALUES ('site', 'site.example.com', 'Example', ?, 'UTC')", [Date.now() - 90 * DAY]);
    await configure({});
    for (const [user, role, revenue] of [["owner", "owner", 1], ["blind", "admin", 0], ["viewer", "viewer", 1], ["stranger", null, 0]] as const) {
      await db.run("INSERT INTO users (id, email, password_hash, created_at) VALUES (?, ?, 'x', ?)", [user, `${user}@team.example`, Date.now()]);
      if (role) await db.run("INSERT INTO site_members (site_id, user_id, role, can_see_revenue, created_at) VALUES ('site', ?, ?, ?, ?)", [user, role, revenue, Date.now()]);
      const session = (await createSession(db, user)) as string | { token: string };
      cookies[user] = `${SESSION_COOKIE}=${typeof session === "string" ? session : session.token}`;
    }
  });
  afterEach(async () => {
    invalidateSite("site");
    await db.close?.();
  });

  it("is off until it's turned on, which needs storage", async () => {
    await db.run("UPDATE sites SET settings = '{}' WHERE id = 'site'");
    invalidateSite("site");
    expect(await open("a")).toEqual({ ok: true });
    expect((await send("a")).json).toEqual({ ok: false, reason: "off" });
    const patch = () => app.request("http://openrev.test/api/sites/site/replay", { method: "PATCH", headers: { Cookie: cookies.owner, "Content-Type": "application/json", Origin: "http://openrev.test" }, body: '{"heatmaps":true}' });
    const { replay } = rt;
    rt.replay = undefined;
    expect((await patch()).status).toBe(409);
    rt.replay = replay;
    const on = (await (await patch()).json()) as { settings: Record<string, unknown> };
    // Recording stays off.
    expect([on.settings.heatmaps, on.settings.enabled]).toEqual([true, false]);
    forgetRates();
    expect(await open("a")).toEqual({ ok: true, load: ["heatmap", "replay"], picture: true });
  });

  it("keeps the last version of a page view, and nothing that isn't one", async () => {
    expect((await send("a")).json).toEqual({ ok: false, reason: "no_visit" });
    await open("a");
    expect(await send("a")).toEqual({ status: 202, json: { ok: true } });
    await send("a", { depth: 99, click: [[BUY, 3], ["evil<script>", 1], [BUY, "x"], null], rage: "x", dead: [["body@0.0/1.1", 1e9]] });
    expect(await count("heat_views")).toBe(1);
    const { data } = (await db.first<{ data: string }>("SELECT data FROM heat_views"))!;
    expect(JSON.parse(data)).toEqual({ depth: 10, click: [[BUY, 3]], dead: [["body@0.0/1.1", 50]] });
    // A page this visit never opened, an excluded one, another website's, and junk.
    expect((await send("a", { view: "another1", href: "https://site.example.com/made-up" })).json.reason).toBe("no_page");
    expect((await send("a", { view: "another1", href: "https://evil.example/" })).json.reason).toBe("invalid");
    expect((await send("a", { view: "../x" })).json.reason).toBe("invalid");
    expect((await send("a", { view: "another1" }, { DNT: "1" })).json.reason).toBe("opted_out");
    await configure({ excludedPaths: ["/"] });
    expect((await send("a", { view: "another1" })).json.reason).toBe("excluded");
    expect((await post("/api/heat", "x")).status).toBe(400);
    expect(await count("heat_views")).toBe(1);
  });

  it("asks nobody who opted out or has no cookies, unless the owner allows it", async () => {
    expect(await open("a", "/", { "Sec-GPC": "1" })).toEqual({ ok: true });
    await configure({}, { cookieless: true });
    expect((await open("b")).load).toBeUndefined();
    await configure({ cookieless: true }, { cookieless: true });
    expect((await open("c")).load).toEqual(["heatmap", "replay"]);
  });

  it("stops at the day's limit, and counts a path in the hash only when OpenRev does", async () => {
    await open("a");
    expect((await send("a", { href: "https://site.example.com/#/account", hash: true })).json.ok).toBe(true);
    expect((await db.first<{ path: string }>("SELECT path FROM heat_views"))!.path).toBe("/");
    await db.run("UPDATE heat_days SET views = ?", [DAILY_VIEWS - 1]);
    await open("b");
    expect((await send("b")).json.ok).toBe(true);
    expect(await count("heat_days", "full_at IS NOT NULL")).toBe(1);
    expect((await open("c")).load).toBeUndefined();
    expect((await send("c")).json).toEqual({ ok: false, reason: "not_sampled" });
    // One that was taken in already can still be completed.
    expect((await send("b", { depth: 9 })).json.ok).toBe(true);
  });

  it("splits buyers from others, the same before and after the views are added up", async () => {
    for (const id of ["a", "b", "c", "d"]) await open(id);
    await open("e", "/", { "User-Agent": PHONE });
    await pay("a");
    await pay("b", "renewal");
    await pay("d", "refund");
    await send("a", { depth: 10 });
    await send("b", { depth: 10, rage: [["body@0.0/1.1", 1]] });
    await send("c", { depth: 3, click: [] });
    await send("d", { depth: 3 });
    await send("e", {}, { "User-Agent": PHONE });
    const expected = {
      on: true,
      views: { all: 4, buyers: 2 },
      devices: { desktop: 4, mobile: 1, tablet: 0 },
      picture: null,
      places: [
        { kind: "click", target: BUY, all: 6, buyers: 4 },
        { kind: "rage", target: "body@0.0/1.1", all: 1, buyers: 1 },
      ],
    };
    const depth = (json: { depth: { target: string }[] }) => json.depth.sort((x, y) => Number(x.target) - Number(y.target));
    const deep = [
      { kind: "depth", target: "3", all: 2, buyers: 0 },
      { kind: "depth", target: "10", all: 2, buyers: 2 },
    ];
    const before = (await get("owner")).json;
    expect(before).toMatchObject(expected);
    expect(depth(before)).toEqual(deep);
    // Too early: they may still buy.
    expect(await foldViews(rt)).toBe(false);
    await age(8);
    while (await foldViews(rt));
    expect([await count("heat_views"), await count("heat_totals")]).toEqual([0, 8]);
    const after = (await get("owner", "?path=/&period=30d")).json;
    expect(after).toMatchObject(expected);
    expect(depth(after)).toEqual(deep);
    expect((await get("owner", "?period=30d")).json.pages).toEqual([{ path: "/", views: 5 }]);
    expect((await get("owner", "?path=/&period=30d&device=mobile")).json.views).toEqual({ all: 1, buyers: 0 });
    // Nothing in the totals tells who.
    expect(JSON.stringify(await db.all("SELECT * FROM heat_totals"))).not.toMatch(/-0000-4000-8000-/);
  });

  it("adds places beyond the day's limit to one row", async () => {
    await open("a");
    await send("a", { click: Array.from({ length: 80 }, (_, i) => [`#a${i}@0.0/1.1`, 1]) });
    await age(8);
    const day = Number((await db.first<{ day: number }>("SELECT day FROM heat_views"))!.day);
    for (let i = 0; i < MAX_ROWS; i += 12) {
      const rows = Array.from({ length: Math.min(12, MAX_ROWS - i) }, (_, j) => i + j);
      await db.run(`INSERT INTO heat_totals (site_id, day, path, device, kind, target, buyers, others) VALUES ${rows.map((r) => `('site', ${day}, '/x', 'desktop', 'click', '#b${r}@0.0/1.1', 0, 1)`).join(", ")}`);
    }
    await foldViews(rt);
    const rows = await db.all<{ target: string; others: number }>("SELECT target, others FROM heat_totals WHERE path = '/' AND kind = 'click'");
    expect(rows.map((r) => [r.target, Number(r.others)])).toEqual([["", 30]]);
    // Places that are there already go on counting.
    await send("a", { view: "another1", click: [["#a0@0.0/1.1", 1], ["#c@0.0/1.1", 1]] });
    await age(8);
    await db.run("UPDATE heat_views SET path = '/x', day = ?", [day]);
    await db.run("UPDATE heat_totals SET target = '#a0@0.0/1.1' WHERE target = '#b0@0.0/1.1'");
    await foldViews(rt);
    const more = await db.all<{ target: string; others: number }>("SELECT target, others FROM heat_totals WHERE path = '/x' AND target IN ('', '#a0@0.0/1.1') AND kind = 'click' ORDER BY target");
    expect(more.map((r) => [r.target, Number(r.others)])).toEqual([["", 1], ["#a0@0.0/1.1", 2]]);
  });

  it("isn't filled up, or made slow, by one visit", async () => {
    await open("a");
    await open("a", "/b");
    const many = (n: number) => Array.from({ length: 180 }, (_, i) => [`#${"x".repeat(55)}${i}>div:nth-of-type(${n + 1})@0.0/1.1`, 1]);
    // The same page view again and again, for another page each time.
    for (let i = 0; i < 6; i++) await send("a", { href: `https://site.example.com/${i % 2 ? "b" : ""}`, click: many(0) });
    expect(Number((await db.first<{ views: number }>("SELECT views FROM heat_days"))!.views)).toBe(1);
    const sizes: boolean[] = [];
    for (let i = 0; i < 40; i++) sizes.push((await send("a", { view: `view${100 + i}`, click: many(i), rage: many(i), dead: many(i) })).json.ok);
    expect(sizes.filter(Boolean)).toHaveLength(29);
    expect(Number((await db.first<{ n: number }>("SELECT MAX(LENGTH(data)) AS n FROM heat_views"))!.n)).toBeLessThan(5000);
    const { places: all, views } = (await get("owner")).json;
    const places = all.filter((p: { kind: string }) => p.kind === "click");
    expect([places.length, places.at(-1).target, places.reduce((n: number, p: { all: number }) => n + p.all, 0) > MAX_PLACES, views.all]).toEqual([MAX_PLACES + 1, "", true, 30]);
    await age(8);
    await foldAll(rt);
    expect(await count("heat_views")).toBe(0);
    expect((await get("owner", "?path=/&period=30d")).json.views.all).toBe(30);
  });

  it("asks the database few questions, however many visitors there are", async () => {
    await open("a");
    await send("a");
    const { data } = (await db.first<{ data: string }>("SELECT data FROM heat_views"))!;
    const day = startOfLocalDay("UTC", Date.now());
    const now = Date.now();
    for (let i = 0; i < 1500; i += 10) {
      const rows = Array.from({ length: 10 }, (_, j) => i + j);
      await db.run(`INSERT INTO heat_views (session_id, view_id, site_id, visitor_id, ts, day, path, device, data) VALUES ${rows.map((r) => `('many-${r}', 'v', 'site', 'visitor-${r}', ${now - 5000}, ${day}, '/', 'desktop', '${data.replace("5", String((r % 9) + 1))}')`).join(", ")}`);
    }
    let asked = 0;
    const counting = Object.create(db) as Database;
    counting.all = ((sql: string, params?: never[]) => (asked++, db.all(sql, params))) as typeof db.all;
    counting.first = ((sql: string, params?: never[]) => (asked++, db.first(sql, params))) as typeof db.first;
    counting.run = (sql, params) => (asked++, db.run(sql, params));
    counting.batch = (list) => ((asked += list.length), db.batch(list));
    expect((await heatmap(counting, (await getSite(db, "site"))!, "/", "desktop", { from: day, to: day + DAY })).views).toEqual({ buyers: 0, others: 1501 });
    expect(asked).toBeLessThanOrEqual(5);
    await age(8);
    asked = 0;
    // One go with the 50 queries of D1's Free plan, and as many as it needs with 1,000.
    await foldAll(limitQueries({ ...rt, db: counting, platform: "cloudflare" }, 50));
    expect([asked <= 13, await count("heat_views")]).toEqual([true, 1501 - 90]);
    const paid = limitQueries({ ...rt, platform: "cloudflare" }, 1000);
    await foldAll(paid);
    expect(paid.queriesLeft!()).toBeGreaterThan(50);
    expect(await count("heat_views")).toBe(0);
    expect(Number((await db.first<{ n: number }>("SELECT SUM(others) AS n FROM heat_totals WHERE kind = 'view'"))!.n)).toBe(1501);
  });

  it("counts who bought within a week after, and deletes what waited too long", async () => {
    for (const id of ["a", "b"]) await open(id);
    for (const id of ["a", "b"]) await send(id);
    await age(12);
    await pay("a");
    await db.run("UPDATE payments SET ts = ?", [Date.now() - 6 * DAY]);
    await pay("b");
    expect((await get("owner", "?path=/&period=30d")).json.views).toEqual({ all: 2, buyers: 1 });
    await deleteOldHeat(rt, Date.now());
    expect(await count("heat_views")).toBe(2);
    await deleteOldHeat(rt, Date.now() + (GIVE_UP_DAYS - 11) * DAY);
    expect(await count("heat_views")).toBe(0);
  });

  it("keeps page views no longer than RETENTION_DAYS, and counts who bought in that time", async () => {
    rt.config = { ...rt.config, retentionDays: 3 };
    for (const id of ["a", "b", "c"]) await open(id);
    for (const id of ["a", "b"]) await send(id);
    await age(4);
    for (const id of ["a", "b"]) await pay(id);
    // Two days after the page view, and four.
    await db.run("UPDATE payments SET ts = ? WHERE visitor_id = ?", [Date.now() - 2 * DAY, uuid("va")]);
    const views = async () => (await get("owner", "?path=/&period=30d")).json.views;
    expect(await views()).toEqual({ all: 2, buyers: 1 });
    // Payments tell who bought, also when the old visits are gone.
    await db.run("DELETE FROM sessions WHERE visitor_id IN (?, ?)", [uuid("va"), uuid("vb")]);
    await foldAll(rt);
    expect([await count("heat_views"), await views()]).toEqual([0, { all: 2, buyers: 1 }]);
    await send("c");
    await db.run("UPDATE heat_views SET ts = ts - ?", [3 * DAY + 1000]);
    await deleteOldHeat(rt);
    expect(await count("heat_views")).toBe(0);
  });

  it("deletes what heatmaps have of a person who's erased, by visitor and by email", async () => {
    for (const id of ["a", "b"]) {
      await open(id);
      await send(id);
      const { picture } = (await post("/api/replay", { sessionId: uuid(`s${id}`), href: "https://site.example.com/" })).json;
      await post(`/api/heat/${picture}`, await zipped(id));
      forgetPictures();
      await db.run("UPDATE heat_pictures SET path = ? WHERE visitor_id = ?", [`/${id}`, uuid(`v${id}`)]);
    }
    const site = (await getSite(db, "site"))!;
    const left = async () => [await count("heat_views"), await count("heat_pictures", "deleted_at IS NULL")];
    expect(await left()).toEqual([2, 2]);
    // Also when their visits are gone already.
    await db.run("DELETE FROM events WHERE visitor_id = ?", [uuid("va")]);
    await db.run("DELETE FROM sessions WHERE visitor_id = ?", [uuid("va")]);
    expect(await erasePerson(rt, site, { visitorId: uuid("va") })).not.toBeNull();
    expect(await left()).toEqual([1, 1]);
    await pay("b");
    await db.run("UPDATE payments SET email = 'jane@example.com'");
    expect(await erasePerson(rt, site, { email: "jane@example.com" })).not.toBeNull();
    expect(await left()).toEqual([0, 0]);
  });

  it("tells the heatmap file what to say nothing about", async () => {
    await configure({ block: ["#pin"], mask: [".name"], excludedPaths: ["/account/*"] });
    const ask = (headers = {}) => post("/api/heat", { sessionId: uuid("sa"), href: "https://site.example.com/" }, headers);
    expect((await ask()).json).toEqual({ ok: false, reason: "no_visit" });
    await open("a");
    expect((await ask()).json).toEqual({ ok: true, hide: ["#pin", ".name"], excludedPaths: ["/account/**"] });
    expect((await ask({ DNT: "1" })).json).toEqual({ ok: false, reason: "opted_out" });
    await configure({ heatmaps: false, enabled: true });
    expect((await ask()).json).toEqual({ ok: false, reason: "off" });
  });

  it("counts the visit also when this fails", async () => {
    const { first } = db;
    db.first = (async (sql: string, params?: never[]) => {
      if (sql.includes("heat_days")) throw new Error("no such table");
      return first.call(db, sql, params);
    }) as typeof db.first;
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    expect(await open("a")).toEqual({ ok: true });
    expect(error).toHaveBeenCalled();
    error.mockRestore();
    db.first = first;
    expect(await count("sessions")).toBe(1);
  });

  it("deletes pictures by hand, with recordings, and when less may be seen", async () => {
    const auth = { Cookie: cookies.owner, "Content-Type": "application/json", Origin: "http://openrev.test" };
    const call = async (method: string, path: string, body?: unknown, cookie = cookies.owner) => (await app.request(`http://openrev.test/api/sites/site${path}`, { method, headers: { ...auth, Cookie: cookie }, body: body === undefined ? undefined : JSON.stringify(body) })).status;
    let visits = 0;
    const take = async () => {
      const id = `t${visits++}`;
      expect((await open(id)).load).toContain("replay");
      const { picture } = (await post("/api/replay", { sessionId: uuid(`s${id}`), href: "https://site.example.com/" })).json;
      return picture as string;
    };
    const shown = async () => (await get("owner")).json.picture?.id ?? null;
    let id = await take();
    await post(`/api/heat/${id}`, await zipped("a page"));
    await configure({ viewers: true });
    expect(await call("DELETE", `/heatmaps/pictures/${id}`, undefined, cookies.viewer)).toBe(403);
    expect(await call("DELETE", `/heatmaps/pictures/${id}`)).toBe(200);
    expect([await shown(), await call("DELETE", `/heatmaps/pictures/${id}`)]).toEqual([null, 404]);
    for (const change of [{ maskText: "all" }, { mask: [".x"] }, { block: [".x"] }, { unmask: [".x"] }, { excludedPaths: ["/x"] }, { heatmaps: false }]) {
      id = await take();
      await post(`/api/heat/${id}`, await zipped("a page"));
      // Another setting changes nothing.
      expect(await call("PATCH", "/replay", { sample: 50 })).toBe(200);
      expect(await shown()).toBe(id);
      expect(await call("PATCH", "/replay", change)).toBe(200);
      expect([change, await shown(), (await get("owner", `/pictures/${id}`)).status]).toEqual([change, null, 404]);
    }
    await configure({});
    // One that was asked for under the old rules isn't taken any more.
    id = await take();
    expect(await call("PATCH", "/replay", { maskText: "all" })).toBe(200);
    expect((await post(`/api/heat/${id}`, await zipped("late"))).json).toEqual({ ok: false });
    id = await take();
    await post(`/api/heat/${id}`, await zipped("a page"));
    await send("t0");
    expect(await call("DELETE", "/replay/recordings")).toBe(200);
    expect([await shown(), await count("heat_views")]).toEqual([null, 0]);
    id = await take();
    await post(`/api/heat/${id}`, await zipped("a page"));
    // The form sends the paths with everything else that's excluded.
    expect(await call("PATCH", "", { settings: { excludedPaths: [], excludedIps: ["203.0.113.7"] } })).toBe(200);
    expect(await shown()).toBe(id);
    expect(await call("PATCH", "", { settings: { excludedPaths: ["/x"] } })).toBe(200);
    expect(await shown()).toBe(null);
    id = await take();
    await post(`/api/heat/${id}`, await zipped("a page"));
    expect(await call("PATCH", "", { settings: { excludedPaths: ["/x"], excludedIps: [] } })).toBe(200);
    expect(await shown()).toBe(id);
    expect(await call("PATCH", "", { settings: { excludedHostnames: ["private.example.com"] } })).toBe(200);
    expect(await shown()).toBe(null);
  });

  it("never shows a picture made under other rules, whatever fails or comes late", async () => {
    const start = async (id: string) => (await post("/api/replay", { sessionId: uuid(`s${id}`), href: "https://site.example.com/" })).json.picture as string;
    const shown = async (id: string) => [(await get("owner")).json.picture?.id ?? null, (await get("owner", `/pictures/${id}`)).status];
    const hide = (mask: string[]) => app.request("http://openrev.test/api/sites/site/replay", { method: "PATCH", headers: { Cookie: cookies.owner, "Content-Type": "application/json", Origin: "http://openrev.test" }, body: JSON.stringify({ mask }) });
    for (const id of ["a", "b", "c"]) await open(id);
    const first = await start("a");
    await post(`/api/heat/${first}`, await zipped("a page"));
    expect(await shown(first)).toEqual([first, 200]);
    // Deleting fails after the settings were saved.
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const { run } = db;
    db.run = async (sql, params) => (sql.startsWith("UPDATE heat_pictures SET deleted_at") ? Promise.reject(new Error("gone")) : run.call(db, sql, params));
    expect((await hide([".private"])).status).toBe(500);
    db.run = run;
    error.mockRestore();
    expect(await shown(first)).toEqual([null, 404]);
    expect(await count("heat_pictures", "deleted_at IS NULL")).toBe(1);
    // Saving the same again finishes it.
    expect((await hide([".private"])).status).toBe(200);
    expect(await count("heat_pictures", "deleted_at IS NULL")).toBe(0);
    // Asked for by a server that still remembers the old rules, after everything old was deleted.
    const second = await start("b");
    expect((await hide([".private", ".more"])).status).toBe(200);
    await db.run("UPDATE heat_pictures SET deleted_at = NULL WHERE id = ?", [second]);
    expect((await post(`/api/heat/${second}`, await zipped("too much"))).json).toEqual({ ok: false });
    expect(files.has(`heat/site/${second}.gz`)).toBe(false);
    // And the page still gets one under the new rules.
    const third = await start("c");
    expect((await post(`/api/heat/${third}`, await zipped("a page"))).json).toEqual({ ok: true });
    expect(await shown(third)).toEqual([third, 200]);
  });

  it("leaves no file of a picture that was deleted while it was stored", async () => {
    await open("a");
    const { picture } = (await post("/api/replay", { sessionId: uuid("sa"), href: "https://site.example.com/" })).json;
    const store = rt.replay!.store!;
    const { put } = store;
    store.put = async (key, data) => {
      await db.run("UPDATE heat_pictures SET deleted_at = 1");
      await purgePictures(rt);
      await put(key, data);
    };
    expect((await post(`/api/heat/${picture}`, await zipped("a page"))).json).toEqual({ ok: false });
    expect([files.size, await count("heat_pictures")]).toEqual([0, 0]);
  });

  it("counts pages that were just asked for towards the most a website can have", async () => {
    const old = Date.now() - 2 * DAY;
    for (let i = 0; i < MAX_PICTURES - 1; i++) await db.run("INSERT INTO heat_pictures (id, site_id, path, device, session_id, visitor_id, asked_at, taken_at) VALUES (?, 'site', ?, 'desktop', 'x', 'x', ?, ?)", [`old-${i}`, `/old${i}`, old, old]);
    const start = async (id: string, path: string) => {
      await open(id, path);
      return !!(await post("/api/replay", { sessionId: uuid(`s${id}`), href: `https://site.example.com${path}` })).json.picture;
    };
    expect([await start("a", "/one"), await start("b", "/two"), await start("c", "/old1")]).toEqual([true, false, true]);
  });

  it("stops asking for pictures that don't come", async () => {
    const start = async (id: string, path = "/") => (await post("/api/replay", { sessionId: uuid(`s${id}`), href: `https://site.example.com${path}` })).json.picture as string | undefined;
    for (const id of ["a", "b", "c", "d"]) await open(id);
    const back = (ms: number) => db.run("UPDATE heat_pictures SET asked_at = asked_at - ?", [ms]).then(() => forgetPictures());
    const wait = async (id: string, minutes: number) => {
      await back(minutes * 60_000);
      return !!(await start(id));
    };
    // After ten minutes, an hour, and a day.
    expect([await wait("a", 0), await wait("b", 9), await wait("b", 2), await wait("c", 50), await wait("c", 11), await wait("d", 23 * 60), await wait("d", 61)]).toEqual([true, false, true, false, true, false, true]);
    // One visit can't use up the day.
    for (let i = 0; i < 8; i++) await open("e", `/p${i}`);
    const got = [];
    for (let i = 0; i < 8; i++) got.push(!!(await start("e", `/p${i}`)));
    expect(got.filter(Boolean)).toHaveLength(5);
    // A full day: no visit loads the recorder for nothing.
    const asked = Date.now();
    for (let i = 0; i < 100; i++) await db.run("INSERT INTO heat_pictures (id, site_id, path, device, session_id, visitor_id, asked_at) VALUES (?, 'site', ?, 'desktop', 'x', 'x', ?)", [`full-${i}`, `/full${i}`, asked]);
    await open("f", "/new");
    expect(await start("f", "/new")).toBeUndefined();
    expect((await open("g", "/other")).load).toEqual(["heatmap"]);
  });

  it("asks nobody for a picture for an hour after one couldn't be stored", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    await open("a");
    const { picture } = (await post("/api/replay", { sessionId: uuid("sa"), href: "https://site.example.com/" })).json;
    const { put } = rt.replay!.store!;
    rt.replay!.store!.put = async () => Promise.reject(new Error("no space left"));
    expect((await post(`/api/heat/${picture}`, await zipped("a page"))).status).toBe(503);
    rt.replay!.store!.put = put;
    error.mockRestore();
    expect((await open("b")).load).toEqual(["heatmap"]);
    vi.spyOn(Date, "now").mockReturnValue(Date.now() + 3_700_000);
    expect((await open("c")).load).toContain("replay");
    vi.restoreAllMocks();
  });

  it("asks only one of several visits at the same moment", async () => {
    const ids = ["a", "b", "c", "d", "e"];
    for (const id of ids) await open(id);
    const asked = await Promise.all(ids.map((id) => post("/api/replay", { sessionId: uuid(`s${id}`), href: "https://site.example.com/" })));
    const pictures = asked.map((a) => a.json.picture).filter(Boolean);
    // On PostgreSQL two can slip through. Still only the first upload counts.
    for (const id of pictures) await post(`/api/heat/${id}`, await zipped(id));
    expect(pictures.length).toBeGreaterThan(0);
    expect(await count("heat_pictures", "taken_at > 0 AND deleted_at IS NULL")).toBe(1);
    expect((await get("owner")).json.picture.id).toBe(pictures[0]);
  });

  it("asks a visit for no more pictures once it made five", async () => {
    for (let i = 1; i <= 6; i++) {
      expect((await open("a", `/p${i}`)).picture).toBe(true);
      const { json } = await post("/api/replay", { sessionId: uuid("sa"), href: `https://site.example.com/p${i}` });
      expect(!!json.picture).toBe(i <= 5);
    }
    // Known by now, so its pages don't ask for nothing. Others still do.
    expect(await open("a", "/p7")).toEqual({ ok: true, load: ["heatmap"] });
    expect((await open("b", "/p7")).picture).toBe(true);
  });

  it("asks one visit for a picture, takes it once, and shows it only as a file", async () => {
    expect((await open("a")).load).toEqual(["heatmap", "replay"]);
    const start = (id: string) => post("/api/replay", { sessionId: uuid(`s${id}`), href: "https://site.example.com/" });
    const { json } = await start("a");
    // The visit itself isn't recorded.
    expect(json).toMatchObject({ ok: false, reason: "off", maskText: "personal", excludedPaths: [] });
    expect(json.id).toBeUndefined();
    expect(await open("b")).toEqual({ ok: true, load: ["heatmap"] });
    expect((await start("b")).json).toEqual({ ok: false, reason: "off" });
    expect((await post(`/api/heat/${json.picture}`, "not zipped")).json).toEqual({ ok: false });
    expect((await post("/api/heat/11111111-0000-4000-8000-000000000000", await zipped("x"))).json).toEqual({ ok: false });
    expect((await post(`/api/heat/${json.picture}`, await zipped("a page"))).json).toEqual({ ok: true });
    expect((await post(`/api/heat/${json.picture}`, await zipped("another"))).json).toEqual({ ok: false });
    expect([...files.keys()]).toEqual([`heat/site/${json.picture}.gz`]);
    await send("a");
    expect((await get("owner")).json.picture.id).toBe(json.picture);
    const file = await get("owner", `/pictures/${json.picture}`);
    expect(file.status).toBe(200);
    expect(["content-type", "content-disposition", "content-security-policy", "cache-control"].map((h) => file.headers.get(h))).toEqual(["application/octet-stream", "attachment", "default-src 'none'; sandbox", "no-store"]);
    // Two weeks later a new one takes its place.
    await db.run("UPDATE heat_pictures SET taken_at = taken_at - ?, asked_at = asked_at - ?", [15 * DAY, 15 * DAY]);
    forgetPictures();
    const next = (await start("b")).json.picture;
    expect((await get("owner")).json.picture.id).toBe(json.picture);
    await post(`/api/heat/${next}`, await zipped("newer"));
    expect((await get("owner")).json.picture.id).toBe(next);
    expect((await get("owner", `/pictures/${json.picture}`)).status).toBe(404);
    await purgePictures(rt, Date.now() + 5 * 60_000);
    expect([[...files.keys()], await count("heat_pictures")]).toEqual([[`heat/site/${next}.gz`], 1]);
  });

  it("lets in who may watch, and tells who bought only to who sees revenue", async () => {
    await open("a");
    await pay("a");
    await send("a");
    for (const path of ["?path=/", "", "/pictures/x"]) {
      for (const [who, status] of [["viewer", 403], ["stranger", 404], ["", 401]] as const) expect([path, who, (await get(who, path)).status]).toEqual([path, who, status]);
    }
    const blind = await get("blind");
    expect([blind.status, JSON.stringify(blind.json).includes("buyers"), blind.json.views]).toEqual([200, false, { all: 1 }]);
    await configure({ viewers: true });
    expect((await get("viewer")).json.views).toEqual({ all: 1, buyers: 1 });
  });

  /** The totals as the API gives them to a member's key, and as the assistant's tool does. */
  const totals = async (as: string, params: Record<string, string> = { path: "/" }) => {
    const { key } = await createApiKey(db, { userId: as, siteId: "site", name: "k" });
    const Authorization = `Bearer ${key}`;
    const res = await app.request(`http://openrev.test/api/v1/heatmaps?${new URLSearchParams(params)}`, { headers: { Authorization } });
    const rpc = await app.request("http://openrev.test/mcp", { method: "POST", headers: { Authorization, "Content-Type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "get_heatmap", arguments: params } }) });
    const { result } = (await rpc.json()) as { result: { isError?: boolean; content: { text: string }[] } };
    const json = (await res.json()) as Record<string, any>;
    const said = result.content[0].text;
    return { key, status: res.status, json, data: json.data, text: said, tool: result.isError ? null : (JSON.parse(said) as Record<string, any>) };
  };

  it("gives the totals to keys and assistants: the same as in the dashboard, with 20 places of each kind", async () => {
    for (const id of ["a", "b", "c"]) await open(id);
    await open("e", "/", { "User-Agent": PHONE });
    await open("a", "/b");
    await pay("a");
    const places = Array.from({ length: 25 }, (_, i) => [`#a${i}@0.0/1.1`, 30 - i]);
    await send("a", { depth: 10, click: places, rage: [[BUY, 1]] });
    await send("b", { depth: 3, dead: [[BUY, 4]] });
    await send("c", { depth: 3 });
    await send("e", { depth: 2 }, { "User-Agent": PHONE });
    await send("a", { view: "another1", href: "https://site.example.com/b" });

    const shown = (await get("owner")).json;
    for (const old of [false, true]) {
      if (old) {
        await age(8);
        while (await foldViews(rt));
      }
      const { status, data, tool, json } = await totals("owner", { path: "/", period: "30d" });
      expect(status).toBe(200);
      expect(tool).toMatchObject(data);
      expect(tool!.range).toEqual(json.range);
      expect(data).toMatchObject({ on: true, path: "/", device: "desktop", page_views: shown.views, devices: shown.devices, few: true, few_buyers: true });
      expect(data.page_views).toEqual({ all: 3, buyers: 1 });
      for (const [kind, name] of [["click", "clicks"], ["rage", "rage_clicks"], ["dead", "dead_clicks"]]) {
        const all = shown.places.filter((p: { kind: string }) => p.kind === kind) as { target: string; all: number; buyers: number }[];
        const sum = (list: { all: number; buyers: number }[]) => ({ all: list.reduce((n, p) => n + p.all, 0), buyers: list.reduce((n, p) => n + p.buyers, 0) });
        expect(data[name], name).toMatchObject(sum(all));
        expect(data[name].places).toEqual(all.slice(0, 20).map((p) => ({ place: p.target, all: p.all, buyers: p.buyers })));
        expect(data[name].elsewhere).toEqual(sum(all.slice(20)));
      }
      expect([data.clicks.places.length, data.clicks.elsewhere.all]).toEqual([20, 10 + 9 + 8 + 7 + 6 + 4]);
      expect(data.scroll.map((s: { share: number }) => s.share)).toEqual(reached(shown.depth, "all"));
      expect(data.scroll.map((s: { share_of_buyers: number }) => s.share_of_buyers)).toEqual(reached(shown.depth, "buyers"));
      expect([data.scroll[0], data.scroll[9]]).toEqual([{ down: 0, share: 1, share_of_buyers: 1 }, { down: 90, share: 1 / 3, share_of_buyers: 1 }]);
    }
    const phone = (await totals("owner", { path: "/", period: "30d", device: "mobile" })).data;
    expect(phone).toMatchObject({ device: "mobile", page_views: { all: 1, buyers: 0 } });
    expect(phone.scroll[0]).toEqual({ down: 0, share: 1, share_of_buyers: null });
    expect((await totals("owner", { period: "30d" })).data).toEqual({ on: true, pages: [{ path: "/", page_views: 4, few: true }, { path: "/b", page_views: 1, few: true }] });
    // A page nobody opened, and a device there isn't.
    expect((await totals("owner", { path: "/none" })).data).toMatchObject({ page_views: { all: 0 }, few: true, scroll: [], clicks: { all: 0, places: [] } });
    const watch = await totals("owner", { path: "/", device: "watch" });
    expect([watch.status, watch.tool, watch.text]).toEqual([400, null, "Unknown device. Use desktop, mobile, tablet."]);
    // Enough page views aren't marked.
    await db.run("UPDATE heat_totals SET others = 49 WHERE kind = 'view' AND path = '/b'");
    await db.run("UPDATE heat_totals SET buyers = 1 WHERE kind = 'view' AND path = '/b'");
    expect((await totals("owner", { path: "/b", period: "30d" })).data).toMatchObject({ page_views: { all: 50, buyers: 1 }, few: false, few_buyers: true });
  });

  it("gives the totals to the same people as the dashboard, and never a recording or a picture", async () => {
    const picture = (await open("a")).picture;
    expect(picture).toBe(true);
    await pay("a");
    const { json } = await post("/api/replay", { sessionId: uuid("sa"), href: "https://site.example.com/" });
    await post(`/api/heat/${json.picture}`, await zipped("page"));
    await send("a");
    expect((await get("owner")).json.picture.id).toBe(json.picture);
    const owner = await totals("owner");
    expect(owner.status).toBe(200);
    for (const text of [JSON.stringify(owner.json), owner.text]) expect(text).not.toMatch(new RegExp(`${json.picture}|picture"|taken_at|view_id|session|visitor_id`));
    for (const path of ["", "?path=/", `/pictures/${json.picture}`]) expect([path, (await get("", path, { Authorization: `Bearer ${owner.key}` })).status]).not.toEqual([path, 200]);
    const asKey = (path: string) => app.request(`http://openrev.test${path}`, { headers: { Authorization: `Bearer ${owner.key}` } });
    for (const path of [`/api/v1/heatmaps/pictures/${json.picture}`, "/api/v1/recordings", "/api/sites/site/replay/recordings"]) expect([path, (await asKey(path)).status >= 400]).toEqual([path, true]);

    // Someone who can't see revenue: nothing says that anyone bought, and `all` is the same.
    const blind = await totals("blind");
    expect(blind.data.page_views).toEqual({ all: 1 });
    expect(blind.data.clicks).toEqual({ all: 2, places: [{ place: BUY, all: 2 }], elsewhere: { all: 0 } });
    expect(blind.data.scroll[0]).toEqual({ down: 0, share: 1 });
    expect(JSON.stringify(blind.json)).not.toMatch(/buyers|others/);
    expect(JSON.stringify({ ...blind.tool, note: "" })).not.toMatch(/buyers|others/);
    expect(blind.tool!.note).toMatch(/Revenue is left out/);

    const closed = await totals("viewer");
    expect([closed.status, closed.tool, closed.data]).toEqual([403, null, undefined]);
    expect([closed.text, closed.json.error.message]).toEqual(Array(2).fill("Only owners and admins can see heatmaps of this website. They can let viewers in under Settings → Session replay."));
    expect((await totals("viewer", {})).status).toBe(403);
    await configure({ viewers: true });
    expect((await totals("viewer")).data.page_views).toEqual({ all: 1, buyers: 1 });
  });

  it("says that heatmaps are off, with the numbers from before", async () => {
    await open("a");
    await send("a");
    await configure({ heatmaps: false });
    for (const params of [{}, { path: "/" }] as Record<string, string>[]) {
      const { data, tool } = await totals("owner", params);
      for (const answer of [data, tool]) expect(answer).toMatchObject({ on: false, message: expect.stringMatching(/^Heatmaps are off for this website.*Settings → Session replay/) });
    }
    expect((await totals("owner")).data.page_views.all).toBe(1);
  });

  it("keeps a page view with its visitor when they consent and get another id", async () => {
    await configure({ cookieless: true });
    const event = (more: Record<string, unknown>) => post("/api/events", { websiteId: "site", domain: "site.example.com", href: "https://site.example.com/", ...more });
    const sessionId = uuid("sa");
    const first = (await event({ type: "pageview", sessionId })).json;
    expect(first.load).toContain("heatmap");
    expect((await post("/api/heat", { sessionId, href: "https://site.example.com/", view: "aaaaaa", depth: 1 })).json.ok).toBe(true);
    expect((await post("/api/replay", { sessionId, href: "https://site.example.com/" })).json.picture).toBeTruthy();
    await event({ type: "consent", visitorId: uuid("va"), sessionId });
    for (const table of ["heat_views", "heat_pictures"]) expect([table, (await db.first<{ visitor_id: string }>(`SELECT visitor_id FROM ${table}`))!.visitor_id]).toEqual([table, uuid("va")]);
  });

  it("deletes a visitor's page views and pictures, a website's, and what's old", async () => {
    for (const id of ["a", "b"]) {
      await open(id, id === "a" ? "/" : "/b");
      await send(id, id === "a" ? {} : { href: "https://site.example.com/b" });
      const { picture } = (await post("/api/replay", { sessionId: uuid(`s${id}`), href: `https://site.example.com${id === "a" ? "/" : "/b"}` })).json;
      await post(`/api/heat/${picture}`, await zipped(id));
    }
    expect([await count("heat_views"), files.size]).toEqual([2, 2]);
    await deleteVisitorRecordings(rt, "site", uuid("va"));
    expect([await count("heat_views"), await count("heat_pictures", "deleted_at IS NULL"), await count("heat_pictures", "visitor_id = ''")]).toEqual([1, 1, 1]);
    await purgePictures(rt, Date.now() + 5 * 60_000);
    expect(files.size).toBe(1);
    await deleteOldHeat(rt, Date.now() + 100 * DAY);
    expect(await count("heat_pictures", "deleted_at IS NULL")).toBe(0);
    await db.run("UPDATE heat_pictures SET deleted_at = NULL");
    await open("c");
    await send("c");
    await db.run("INSERT INTO heat_totals (site_id, day, path, device, kind, target, others) VALUES ('site', 0, '/', 'desktop', 'view', '', 1)");
    const tables = async () => [await count("heat_views"), await count("heat_days"), await count("heat_totals"), await count("heat_pictures", "deleted_at IS NULL")];
    expect((await tables()).every((n) => n > 0)).toBe(true);
    const res = await app.request("http://openrev.test/api/sites/site", { method: "DELETE", headers: { Cookie: cookies.owner, "Content-Type": "application/json", Origin: "http://openrev.test" }, body: '{"confirm":"site.example.com"}' });
    expect(res.status).toBe(200);
    expect(await tables()).toEqual([0, 0, 0, 0]);
    await purgePictures(rt, Date.now() + 5 * 60_000);
    expect(files.size).toBe(0);
  });
});
