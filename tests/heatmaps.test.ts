// Heatmaps on the server: which page views are taken in, how they're added up, and who sees them.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../src/server/app";
import type { Runtime } from "../src/server/context";
import type { Database } from "../src/server/db/types";
import { startOfLocalDay } from "../src/server/lib/time";
import { createSession, SESSION_COOKIE } from "../src/server/services/auth";
import { forgetPictures, purgePictures } from "../src/server/services/heat-pictures";
import { DAILY_VIEWS, deleteOldHeat, foldViews, forgetRates, isTarget, MAX_ROWS, nextRate } from "../src/server/services/heatmap";
import { deleteVisitorRecordings } from "../src/server/services/replay";
import { invalidateSite } from "../src/server/services/sites";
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
    expect(nextRate({ day: 0, views: DAILY_VIEWS, rate: 0.01, full_at: 1000 })).toBe(0.01);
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
    expect(await open("a")).toEqual({ ok: true, load: ["heatmap", "replay"] });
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
    expect(rows.map((r) => [r.target, Number(r.others)])).toEqual([["", 60]]);
  });

  it("asks one visit for a picture, takes it once, and shows it only as a file", async () => {
    expect((await open("a")).load).toEqual(["heatmap", "replay"]);
    const start = (id: string) => post("/api/replay", { sessionId: uuid(`s${id}`), href: "https://site.example.com/" });
    const { json } = await start("a");
    // The visit itself isn't recorded.
    expect(json).toMatchObject({ ok: false, reason: "off", maskText: "personal", excludedPaths: [] });
    expect(json.id).toBeUndefined();
    expect((await open("b")).load).toEqual(["heatmap"]);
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

  it("keeps a page view with its visitor when they consent and get another id", async () => {
    await configure({ cookieless: true });
    const event = (more: Record<string, unknown>) => post("/api/events", { websiteId: "site", domain: "site.example.com", href: "https://site.example.com/", ...more });
    const sessionId = uuid("sa");
    const first = (await event({ type: "pageview", sessionId })).json;
    expect(first.load).toContain("heatmap");
    expect((await post("/api/heat", { sessionId, href: "https://site.example.com/", view: "aaaaaa", depth: 1 })).json.ok).toBe(true);
    await event({ type: "consent", visitorId: uuid("va"), sessionId });
    expect((await db.first<{ visitor_id: string }>("SELECT visitor_id FROM heat_views"))!.visitor_id).toBe(uuid("va"));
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
    const res = await app.request("http://openrev.test/api/sites/site", { method: "DELETE", headers: { Cookie: cookies.owner, "Content-Type": "application/json", Origin: "http://openrev.test" }, body: '{"confirm":"site.example.com"}' });
    expect(res.status).toBe(200);
    expect([await count("heat_views"), await count("heat_days"), await count("heat_pictures", "deleted_at IS NULL")]).toEqual([0, 0, 0]);
    await purgePictures(rt, Date.now() + 5 * 60_000);
    expect(files.size).toBe(0);
  });
});
