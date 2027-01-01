// Recordings, Heatmaps, Speed and Health on share links: a demo instance (DEMO_MODE, made-up data) has them. On every
// other instance they show real people's visits, and no setting, default or address may bring them to a share link.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../src/server/app";
import type { Runtime } from "../src/server/context";
import type { Database } from "../src/server/db/types";
import { pagePolicy } from "../src/server/lib/page-policy";
import type { ResponseCache } from "../src/server/lib/share-cache";
import { startOfLocalDay } from "../src/server/lib/time";
import { createSession, SESSION_COOKIE } from "../src/server/services/auth";
import { forgetPictures, pictureRules } from "../src/server/services/heat-pictures";
import { getSite, invalidateSite, SHARE_SECTIONS, sharedSections } from "../src/server/services/sites";
import { realPostgresDb, TEST_DATABASE_URL, testDb, testRuntime } from "./helpers";
import { pgliteDb } from "./pglite";

const NOW = Date.now() - 60_000;
const HOUR = 3_600_000;
const TOKEN = "demotabstoken";
const PICTURE = "11111111-0000-4000-8000-000000000001";
const ASKED = "11111111-0000-4000-8000-000000000002";
const TABS = ["recordings", "heatmaps", "speed", "health"] as const;
const UA = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36";
const zipped = (text: string) => new Response(new Blob([text]).stream().pipeThrough(new CompressionStream("gzip") as never)).arrayBuffer();

/** Every address of the four tabs, with the tab it belongs to. */
const READS: [string, (typeof TABS)[number]][] = [
  ["/replay/recordings", "recordings"],
  ["/replay/recordings?show=rage&visitor=v-a", "recordings"],
  ["/replay/recordings/a", "recordings"],
  ["/replay/recordings/a/parts/1", "recordings"],
  ["/heatmaps", "heatmaps"],
  ["/heatmaps?path=/&period=7d", "heatmaps"],
  [`/heatmaps/pictures/${PICTURE}`, "heatmaps"],
  ["/stats/speed?period=7d", "speed"],
  ["/stats/health", "health"],
];

/** What a website's settings could say, from an old version, by hand or by mistake. */
const SAVED: [string, Record<string, unknown>][] = [
  ["nothing", {}],
  ["every tab picked", { shareSections: [...SHARE_SECTIONS] }],
  ["only these tabs", { shareSections: [...TABS] }],
  ["words that aren't settings", { demoMode: true, demo: true, DEMO_MODE: "1", isPublic: false }],
  ["viewers may watch", { viewers: true }],
];

describe.each([
  ["sqlite", testDb],
  ["pglite", pgliteDb],
  ...(TEST_DATABASE_URL ? [["postgres", realPostgresDb]] : []),
] as [string, () => Promise<Database>][])("the demo's tabs on share links (%s)", (_name, makeDb) => {
  let db: Database;
  let rt: Runtime;
  let app: ReturnType<typeof createApp>;
  let files: Map<string, Uint8Array>;
  let cookie = "";
  let ip = 0;

  const ask = async (path: string, init: RequestInit = {}) => {
    const res = await app.request(`http://openrev.test${path}`, { ...init, headers: { "User-Agent": UA, "X-Forwarded-For": `10.9.0.${ip}`, ...(init.headers as Record<string, string>) } });
    const text = await res.text();
    return { status: res.status, headers: res.headers, text, json: res.headers.get("content-type")?.includes("json") ? JSON.parse(text) : null };
  };
  const share = (path: string, init?: RequestInit) => ask(`/api/share/${TOKEN}${path}`, init);
  const configure = async (settings: Record<string, unknown>) => {
    const { viewers, ...more } = settings;
    await db.run("UPDATE sites SET settings = ? WHERE id = 'site'", [JSON.stringify({ speed: true, replay: { enabled: true, heatmaps: true, ...(viewers ? { viewers } : {}) }, ...more })]);
    invalidateSite("site");
    forgetPictures();
  };
  const demo = (on: boolean) => {
    rt.config.demoMode = on;
  };
  /** Everything stored, to see that reading changes nothing. */
  const everything = async () => {
    const rows: Record<string, unknown> = {};
    for (const table of ["sites", "visitors", "sessions", "events", "replay_recordings", "heat_views", "heat_totals", "heat_days", "heat_pictures", "speed_stats", "health_problems", "health_runs"]) {
      rows[table] = (await db.all(`SELECT * FROM ${table}`)).map((r) => JSON.stringify(r)).sort();
    }
    return { rows, files: [...files.keys()].sort() };
  };

  beforeEach(async () => {
    ip = (ip + 1) % 250;
    db = await makeDb();
    rt = await testRuntime(db);
    files = new Map();
    rt.replay = { store: { put: async (k, v) => void files.set(k, v), get: async (k) => files.get(k) ?? null, delete: async (keys) => keys.forEach((k) => files.delete(k)) }, kind: "folder", prefix: "" };
    app = createApp(() => rt);
    await db.run("INSERT INTO sites (id, domain, name, timezone, currency, share_token, created_at) VALUES ('site', 'site.example.com', 'Example', 'UTC', 'USD', ?, ?)", [TOKEN, NOW - 90 * 24 * HOUR]);
    await db.run("INSERT INTO sites (id, domain, name, created_at) VALUES ('other', 'other.example.com', 'Other', ?)", [NOW - 90 * 24 * HOUR]);
    await configure({});
    for (const [id, site] of [["a", "site"], ["theirs", "other"]]) {
      const at = NOW - HOUR;
      await db.run("INSERT INTO visitors (id, site_id, first_seen, last_seen, name, email) VALUES (?, ?, ?, ?, 'Ada Example', 'ada@example.com')", [`v-${id}`, site, at, at]);
      await db.run("INSERT INTO sessions (id, site_id, visitor_id, started_at, last_seen_at, channel, source, device) VALUES (?, ?, ?, ?, ?, 'Direct', 'Direct', 'desktop')", [`s-${id}`, site, `v-${id}`, at, at]);
      await db.run("INSERT INTO events (id, site_id, session_id, visitor_id, ts, type, path) VALUES (?, ?, ?, ?, ?, 'pageview', '/')", [`e-${id}`, site, `s-${id}`, `v-${id}`, at]);
      await db.run("INSERT INTO replay_recordings (id, site_id, session_id, visitor_id, started_at, last_at, entry_page, parts, rage) VALUES (?, ?, ?, ?, ?, ?, '/', 1, 1)", [id, site, `s-${id}`, `v-${id}`, at, at + 60_000]);
      files.set(`replay/${site}/${id}/1.gz`, new TextEncoder().encode(`part of ${id}`));
    }
    await db.run("INSERT INTO heat_totals (site_id, day, path, device, kind, target, buyers, others) VALUES ('site', ?, '/', 'desktop', 'view', '', 2, 10)", [startOfLocalDay("UTC", NOW - 24 * HOUR)]);
    await db.run("INSERT INTO speed_stats (site_id, dim, ts, value, device, l3) VALUES ('site', 'page', ?, '/', 'desktop', 40)", [startOfLocalDay("UTC", NOW)]);
    await db.run("INSERT INTO health_problems (site_id, kind, target, started_at, level, visits, detail) VALUES ('site', 'not_found', '/gone', ?, 'problem', 9, '{}')", [NOW - HOUR]);
    // One picture taken, made under today's rules, and one that a browser was asked for.
    await db.run("INSERT INTO heat_pictures (id, site_id, path, device, session_id, visitor_id, asked_at, taken_at, bytes, rules) VALUES (?, 'site', '/', 'desktop', 's-a', 'v-a', ?, ?, 9, '')", [PICTURE, NOW, NOW]);
    await db.run("INSERT INTO heat_pictures (id, site_id, path, device, session_id, visitor_id, asked_at) VALUES (?, 'site', '/', 'mobile', 's-a', 'v-a', ?)", [ASKED, NOW]);
    files.set(`heat/site/${PICTURE}.gz`, new TextEncoder().encode("picture"));
    await db.run("INSERT INTO users (id, email, password_hash, created_at) VALUES ('owner', 'owner@team.example', 'x', ?)", [NOW]);
    await db.run("INSERT INTO site_members (site_id, user_id, role, can_see_revenue, created_at) VALUES ('site', 'owner', 'owner', 1, ?)", [NOW]);
    const session = (await createSession(db, "owner")) as string | { token: string };
    cookie = `${SESSION_COOKIE}=${typeof session === "string" ? session : session.token}`;
  });
  afterEach(async () => {
    invalidateSite("site");
    await db.close?.();
  });
  /** Gives the picture the rules of the website's settings as they are: other pictures aren't shown. */
  const freshPicture = async (id = PICTURE) => void (await db.run("UPDATE heat_pictures SET rules = ? WHERE id = ?", [await pictureRules((await getSite(db, "site"))!), id]));

  it.each(SAVED)("aren't there without DEMO_MODE, with %s in the settings", async (_what, settings) => {
    await configure(settings);
    await freshPicture();
    const meta = (await share("/stats/meta")).json;
    for (const tab of [...TABS, "visitors"]) expect(meta.sections).not.toContain(tab);
    for (const flag of ["recordings", "heatmaps", "speed"]) expect(meta).not.toHaveProperty(flag);
    for (const demoMode of [undefined, false]) {
      rt.config.demoMode = demoMode;
      for (const [path, tab] of READS) {
        const res = await share(path);
        // Recordings and heatmaps: as if the address didn't exist. The two reports: refused, as before.
        expect([path, res.status]).toEqual([path, tab === "recordings" || tab === "heatmaps" ? 404 : 403]);
        expect(res.text).not.toMatch(/part of|picture"|ada@|Ada|\/gone/);
      }
    }
  });

  it("aren't there without DEMO_MODE for the owner either, who has them in the dashboard", async () => {
    await freshPicture();
    for (const [path] of READS) {
      expect([path, (await share(path, { headers: { Cookie: cookie } })).status]).toEqual([path, path.startsWith("/stats/") ? 403 : 404]);
      expect([path, (await ask(`/api/sites/site${path}`, { headers: { Cookie: cookie } })).status]).toEqual([path, 200]);
    }
  });

  it("answer to no other spelling of the address, no header and no query", async () => {
    for (const path of ["/replay/recordings/", "//replay/recordings", "/stats/../replay/recordings", "/stats/replay/recordings", "/%72eplay/recordings", "/replay/recordings?demo=1&demoMode=true", "/stats/recordings", "/stats/heatmaps", "/Replay/recordings", "/replay/recordings/a/parts/1?token=x"]) {
      const res = await share(path, { headers: { "X-Demo-Mode": "true", "X-Forwarded-Host": "demo.example.com" } });
      expect([path, res.status >= 400]).toEqual([path, true]);
    }
    // Nor does the website's own address open for someone who isn't signed in, on a demo instance or not.
    for (const on of [false, true]) {
      demo(on);
      for (const [path] of READS) expect([on, path, (await ask(`/api/sites/site${path}`)).status]).toEqual([on, path, 401]);
    }
  });

  it("can't be picked by an owner without DEMO_MODE, or stay when an instance stops being a demo", async () => {
    demo(true);
    await configure({ shareSections: ["dashboard", ...TABS] });
    expect((await share("/replay/recordings/a/parts/1")).status).toBe(200);
    demo(false);
    for (const [path] of READS) expect([path, (await share(path)).status >= 403]).toEqual([path, true]);
    expect((await share("/stats/meta")).json.sections).toEqual(["dashboard"]);
    // Only these tabs saved: the link shows nothing, not everything.
    expect(sharedSections({ shareSections: [...TABS] } as never, false)).toEqual([]);
  });

  it("are there on a demo instance, and only read", async () => {
    demo(true);
    await freshPicture();
    const before = await everything();
    const meta = (await share("/stats/meta")).json;
    expect(meta.sections).toEqual(SHARE_SECTIONS.filter((s) => s !== "tests"));
    expect(meta).toMatchObject({ recordings: true, heatmaps: true, speed: true, visitors: true });
    for (const [path] of READS) expect([path, (await share(path)).status]).toEqual([path, 200]);
    expect((await share("/replay/recordings")).json.recordings).toMatchObject([{ id: "a", visitor_email: "ada@example.com" }]);
    expect((await share("/replay/recordings/a")).json).toMatchObject({ canDelete: false });
    expect((await share("/heatmaps?path=/&period=7d")).json).toMatchObject({ on: true, views: { all: 12, buyers: 2 }, picture: { id: PICTURE } });
    expect((await share("/stats/health")).text).toContain("/gone");
    expect(await everything()).toEqual(before);
  });

  it("change nothing on a demo instance: no deleting, settings, checks or uploads", async () => {
    demo(true);
    await freshPicture();
    const before = await everything();
    for (const [method, path] of [
      ["DELETE", "/replay/recordings/a"],
      ["DELETE", "/replay/recordings"],
      ["PATCH", "/replay"],
      ["PUT", "/replay/recordings/a"],
      ["POST", "/replay/recordings"],
      ["DELETE", `/heatmaps/pictures/${PICTURE}`],
      ["POST", "/heatmaps"],
      ["POST", "/health/check"],
      ["PATCH", "/health"],
      ["POST", "/stats/health"],
      ["POST", "/stats/speed"],
      ["GET", "/replay"],
      ["GET", "/export"],
    ]) {
      const res = await share(path, { method, headers: { "Content-Type": "application/json", Cookie: cookie }, ...(method === "GET" ? {} : { body: JSON.stringify({ enabled: false, url: "http://127.0.0.1/", path: "/" }) }) });
      expect([method, path, res.status]).toEqual([method, path, 404]);
    }
    expect(await everything()).toEqual(before);
  });

  it("give the files only as files, of this website only", async () => {
    demo(true);
    await freshPicture();
    for (const path of ["/replay/recordings/a/parts/1", `/heatmaps/pictures/${PICTURE}`]) {
      const res = await share(path);
      expect(["content-type", "content-disposition", "content-security-policy", "x-content-type-options"].map((h) => res.headers.get(h))).toEqual(["application/octet-stream", "attachment", "default-src 'none'; sandbox", "nosniff"]);
    }
    for (const path of ["/replay/recordings/theirs", "/replay/recordings/theirs/parts/1", "/replay/recordings/a/parts/2", "/replay/recordings/a/parts/..%2f..%2fother", `/heatmaps/pictures/${ASKED}`]) expect([path, (await share(path)).status]).toEqual([path, 404]);
    expect((await share("/replay/recordings?visitor=v-theirs")).json.recordings).toEqual([]);
  });

  it("are left out one by one on a demo instance, by the server", async () => {
    demo(true);
    await freshPicture();
    for (const left of TABS) {
      await configure({ shareSections: SHARE_SECTIONS.filter((s) => s !== left) });
      await freshPicture();
      expect((await share("/stats/meta")).json.sections).not.toContain(left);
      for (const [path, tab] of READS) expect([left, path, (await share(path)).status]).toEqual([left, path, tab === left ? 403 : 200]);
    }
  });

  it("don't name people when the link leaves out Visitors, or buyers when it hides revenue", async () => {
    demo(true);
    await configure({ shareSections: SHARE_SECTIONS.filter((s) => s !== "visitors") });
    for (const path of ["/replay/recordings", "/replay/recordings/a"]) {
      const res = await share(path);
      expect(res.status).toBe(200);
      expect(res.text).not.toMatch(/Ada|ada@/);
    }
    await configure({ hideRevenue: true });
    expect((await share("/replay/recordings?show=paid")).status).toBe(403);
    expect((await share("/heatmaps?path=/&period=7d")).text).not.toContain("buyers");
  });

  it("take no pages from strangers: browsers can't send in recordings or pictures to a demo instance", async () => {
    const upload = async () => (await ask(`/api/heat/${ASKED}`, { method: "POST", body: await zipped("a stranger's page") })).json;
    const visit = { visitorId: "aaaaaaaa-0000-4000-8000-000000000001", sessionId: "aaaaaaaa-0000-4000-8000-000000000002" };
    const open = async () => (await ask("/api/events", { method: "POST", body: JSON.stringify({ type: "pageview", websiteId: "site", domain: "site.example.com", href: "https://site.example.com/", ...visit }) })).json;
    const start = async () => (await ask("/api/replay", { method: "POST", body: JSON.stringify({ sessionId: visit.sessionId, href: "https://site.example.com/" }) })).json;
    await freshPicture(ASKED);
    await open();
    demo(true);
    const stored = [...files.keys()];
    expect(await upload()).toEqual({ ok: false });
    expect((await start()).id).toBeUndefined();
    expect([...files.keys()]).toEqual(stored);
    // The same two, where the visits are the website's own.
    demo(false);
    expect(await upload()).toEqual({ ok: true });
    expect((await start()).id).toBeTruthy();
  });

  it("are cached like the other reports, and never across DEMO_MODE", async () => {
    const store = new Map<string, Response>();
    const cache: ResponseCache = { match: async (key) => store.get(key)?.clone(), put: async (key, res) => void store.set(key, res) };
    rt.responseCache = cache;
    demo(true);
    await freshPicture();
    for (const [path] of READS) {
      expect([path, (await share(path)).headers.get("x-openrev-cache")]).toEqual([path, "MISS"]);
      await new Promise((r) => setTimeout(r, 0));
      const again = await share(path);
      expect([path, again.headers.get("x-openrev-cache")]).toEqual([path, "HIT"]);
      if (path.includes("/parts/")) expect([again.text, again.headers.get("content-security-policy")]).toEqual(["part of a", "default-src 'none'; sandbox"]);
    }
    demo(false);
    for (const [path] of READS) expect([path, (await share(path)).status >= 403]).toEqual([path, true]);
  });

  it("stop giving files to someone who takes too many", async () => {
    demo(true);
    let last = 200;
    for (let i = 0; i < 1201; i++) last = (await share("/replay/recordings/a/parts/1", { headers: { "X-Forwarded-For": "10.8.8.8" } })).status;
    expect(last).toBe(429);
    // Someone else, and the lists, aren't held up.
    expect((await share("/replay/recordings/a/parts/1", { headers: { "X-Forwarded-For": "10.8.8.9" } })).status).toBe(200);
  });

  it("show the same heatmap as the dashboard", async () => {
    demo(true);
    const mine = (await ask("/api/sites/site/heatmaps?path=/&period=7d", { headers: { Cookie: cookie } })).json;
    expect((await share("/heatmaps?path=/&period=7d")).json).toEqual(mine);
  });
});

describe("the page of a share link that draws recorded pages", () => {
  it("is as strict as every other share page: no scripts, styles or fonts from other servers, no sending out", async () => {
    const html = "<html><head></head><body></body></html>";
    const usual = await pagePolicy(html, "/share/abcdefghij");
    for (const path of ["/share/abcdefghij/recordings", "/share/abcdefghij/recordings/r1", "/share/abcdefghij/heatmaps", "/share/sites/x/recordings/r1", "/share/abcdefghij/sites/x/heatmaps"]) {
      const policy = await pagePolicy(html, path);
      expect([path, policy]).toEqual([path, usual]);
    }
    expect(usual).toContain("script-src 'self';");
    expect(usual).toContain("connect-src 'self'");
    expect(usual).not.toMatch(/(style|font|script|connect)-src[^;]*https:/);
  });
});
