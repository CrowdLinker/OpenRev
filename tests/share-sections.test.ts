import { beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../src/server/app";
import type { Runtime } from "../src/server/context";
import type { Database } from "../src/server/db/types";
import { badgeData, clearBadgeCache } from "../src/server/services/badge";
import { ingestEvent } from "../src/server/services/ingest";
import { recordPayment } from "../src/server/services/payments";
import { getSite, SHARE_SECTIONS, type ShareSection } from "../src/server/services/sites";
import { testDb, testRuntime } from "./helpers";
import { pgliteDb } from "./pglite";

// "What the link shows" (Settings → Public dashboard): a share link only shows, and only answers for, the tabs picked.

const BASE = "http://openrev.test";
const CHROME = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36";
type Json = any; // eslint-disable-line @typescript-eslint/no-explicit-any

/** Two-step handshake: `reached` resolves when the code under test gets there, which then waits for `release()`. */
function barrier() {
  let arrive = () => {};
  let go = () => {};
  const reached = new Promise<void>((r) => (arrive = r));
  const released = new Promise<void>((r) => (go = r));
  return { reached, released, arrive: () => arrive(), release: () => go() };
}

let clients = 0;
function client(app: ReturnType<typeof createApp>) {
  let cookie = "";
  const n = ++clients;
  const ip = `10.7.${n >> 8}.${n & 255}`;
  return async (path: string, init: { method?: string; body?: unknown; held?: ReturnType<typeof barrier> } = {}) => {
    const headers: Record<string, string> = { "User-Agent": CHROME, "X-Forwarded-For": ip };
    if (cookie) headers.Cookie = cookie;
    const payload = init.body !== undefined ? JSON.stringify(init.body) : undefined;
    if (payload !== undefined) headers["Content-Type"] = "application/json";
    // A held body arrives only on release(), as over a slow connection: the route has already read the website by then.
    const held = init.held;
    if (payload !== undefined && held) headers["Content-Length"] = String(new TextEncoder().encode(payload).length);
    const body =
      payload !== undefined && held
        ? new ReadableStream<Uint8Array>(
            {
              async pull(ctrl) {
                held.arrive();
                await held.released;
                ctrl.enqueue(new TextEncoder().encode(payload));
                ctrl.close();
              },
            },
            { highWaterMark: 0 },
          )
        : payload;
    const res = await app.request(BASE + path, {
      method: init.method ?? (payload !== undefined ? "POST" : "GET"),
      headers,
      body,
      ...(held ? { duplex: "half" } : {}),
    } as RequestInit);
    const setCookie = res.headers.get("set-cookie");
    if (setCookie?.startsWith("openrev_auth=")) cookie = setCookie.split(";")[0];
    const text = await res.text();
    let json: Json = text;
    try {
      json = JSON.parse(text);
    } catch {
      /* SVG or text */
    }
    return { status: res.status, json };
  };
}

/** Each share-link endpoint, with the tabs that need it (any one of them opens it). */
function endpoints(funnelId: string): [string, ShareSection[], { body?: unknown }?][] {
  return [
    ["/overview?period=today", ["dashboard", "revenue"]],
    ["/timeseries?period=today", ["dashboard"]],
    ["/breakdown/source?period=today", ["dashboard", "revenue"]],
    ["/breakdown/goal?period=today", ["dashboard"]],
    ["/goals/signup/properties?period=today", ["dashboard"]],
    ["/timing?period=today", ["dashboard"]],
    ["/live", ["dashboard"]],
    ["/goal-names", ["dashboard", "visitors"]],
    ["/search-keywords?period=today", ["dashboard"]],
    ["/notes?period=today", ["dashboard"]],
    ["/realtime", ["realtime"]],
    ["/payments?period=today", ["revenue"]],
    ["/ltv?period=today", ["revenue"]],
    ["/failed-payments?period=today", ["revenue"]],
    ["/mrr?period=today", ["mrr"]],
    ["/mrr/breakdown?period=today", ["mrr"]],
    ["/retention?period=today", ["mrr"]],
    [`/funnels/${funnelId}?period=today`, ["funnels", "dashboard"]],
    // Only for members: who builds a funnel can ask about any page.
    ["/funnels/preview?period=today", [], { body: { steps: [{ type: "page", value: "/pricing" }] } }],
    ["/tests", ["tests"]],
    ["/social?period=today", ["social"]],
    ["/crawlers?period=today", ["crawlers"]],
    ["/crawlers/pages?period=today", ["crawlers"]],
  ];
}

/** Without the ones only a demo instance has (tests/demo-tabs.test.ts). */
const PUBLIC_TABS = SHARE_SECTIONS.filter((s) => !["visitors", "recordings", "heatmaps", "speed", "health"].includes(s));

describe.each([
  ["sqlite", testDb],
  ["pglite", pgliteDb],
] as [string, () => Promise<Database>][])("share link tabs (%s)", (_name, makeDb) => {
  let rt: Runtime;
  let app: ReturnType<typeof createApp>;
  let owner: ReturnType<typeof client>;
  let siteId = "";
  let token = "";
  let funnelId = "";

  beforeAll(async () => {
    rt = await testRuntime(await makeDb());
    app = createApp(() => rt);
    owner = client(app);
    await owner("/api/auth/signup", { body: { email: "owner@example.com", password: "supersecret" } });
    siteId = (await owner("/api/sites", { body: { domain: "example.com", timezone: "UTC", currency: "USD" } })).json.site.id;
    const site = (await getSite(rt.db, siteId))!;
    const geo = { ip: "1.2.3.4", userAgent: CHROME, geo: { country: "CA", city: "Toronto" } };
    await ingestEvent(rt, { type: "pageview", websiteId: siteId, href: "https://example.com/pricing", referrer: "https://www.google.com/", visitorId: "visitor-tab-0001", sessionId: "session-tab-0001" }, geo);
    await ingestEvent(rt, { type: "goal", websiteId: siteId, href: "https://example.com/pricing", name: "signup", visitorId: "visitor-tab-0001", sessionId: "session-tab-0001" }, geo);
    await recordPayment(rt, site, {
      provider: "stripe",
      transactionId: "pi_tab_1",
      type: "new",
      amount: 4900,
      currency: "USD",
      visitorId: "visitor-tab-0001",
      subscriptionId: "sub_tab_1",
      interval: { unit: "month", count: 1 },
    });
    funnelId = (await owner(`/api/sites/${siteId}/funnels`, { body: { name: "Buy", steps: [{ type: "page", value: "/pricing" }, { type: "payment" }] } })).json.funnel.id;
    token = (await owner(`/api/sites/${siteId}/share`, { body: { enabled: true } })).json.share_token;
  });

  const setSettings = (settings: Record<string, unknown>) => owner(`/api/sites/${siteId}`, { method: "PATCH", body: { settings } });
  const share = () => client(app);
  const stats = (path: string) => `/api/share/${token}/stats${path}`;

  it("shows every tab by default, but not the ones that came later", async () => {
    const meta = (await share()(stats("/meta"))).json;
    expect(meta.sections).toEqual(PUBLIC_TABS.filter((s) => s !== "tests"));
    for (const [path, tabs, init] of endpoints(funnelId)) expect((await share()(stats(path), init)).status, path).toBe(tabs.length && !tabs.includes("tests") ? 200 : 403);
  });

  it("answers only for the tabs the link shows, one tab at a time", async () => {
    const viewer = share();
    for (const tab of PUBLIC_TABS) {
      expect((await setSettings({ shareSections: [tab] })).status).toBe(200);
      expect((await viewer(stats("/meta"))).json.sections, tab).toEqual([tab]);
      for (const [path, tabs, init] of endpoints(funnelId)) {
        const r = await viewer(stats(path), init);
        expect(r.status, `${tab}: ${path}`).toBe(tabs.includes(tab) ? 200 : 403);
        if (r.status === 403) expect(r.json.error).toMatch(/doesn't share this/);
      }
    }
    // Members still see everything.
    for (const [path, , init] of endpoints(funnelId)) expect((await owner(`/api/sites/${siteId}/stats${path}`, init)).status, path).toBe(200);
  });

  it("can share traffic and visitors without MRR", async () => {
    await setSettings({ shareSections: ["dashboard", "realtime", "funnels", "social", "crawlers"] });
    const viewer = share();
    const meta = (await viewer(stats("/meta"))).json;
    expect(meta.sections).toEqual(["dashboard", "realtime", "funnels", "social", "crawlers"]);
    expect((await viewer(stats("/overview?period=today"))).json.current.visitors).toBe(1);
    expect((await viewer(stats("/mrr?period=today"))).status).toBe(403);
    expect((await viewer(stats("/payments?period=today"))).status).toBe(403);
  });

  it("leaves funnels and goal names out of the page data when no shared tab shows them", async () => {
    await setSettings({ shareSections: ["mrr"] });
    const meta = (await share()(stats("/meta"))).json;
    expect(meta.funnels).toEqual([]);
    expect(meta.goals).toEqual([]);
    await setSettings({ shareSections: ["funnels"] });
    const withFunnels = (await share()(stats("/meta"))).json;
    expect(withFunnels.funnels.map((f: { id: string }) => f.id)).toEqual([funnelId]);
    expect(withFunnels.goals).toEqual([]);
  });

  it("reads the goal names only for pages that list them", async () => {
    await setSettings({ shareSections: ["dashboard"] });
    const viewer = share();
    const all = (await viewer(stats("/meta"))).json;
    expect(all.goals.length).toBeGreaterThan(0);
    expect((await viewer(stats("/goal-names"))).json).toEqual({ goals: all.goals });
    expect((await viewer(stats("/meta?goals=0"))).json).toEqual({ ...all, goals: [] });
  });

  it("leaves the #1 KPI goal out unless the link shows the Dashboard", async () => {
    await setSettings({ kpiGoal: "signup", shareSections: ["revenue", "mrr"] });
    const viewer = share();
    expect((await viewer(stats("/meta"))).json.site.kpiGoal).toBeNull();
    const overview = (await viewer(stats("/overview?period=today"))).json;
    expect(overview.current.revenue).toBe(4900);
    expect(overview.current.kpi).toBeNull();
    expect(overview.previous.kpi).toBeNull();
    await setSettings({ shareSections: ["dashboard"] });
    expect((await viewer(stats("/meta"))).json.site.kpiGoal).toBe("signup");
    expect((await viewer(stats("/overview?period=today"))).json.current.kpi.goal).toBe("signup");
    // Members always get it.
    await setSettings({ shareSections: ["mrr"] });
    expect((await owner(`/api/sites/${siteId}/stats/overview?period=today`)).json.current.kpi.goal).toBe("signup");
    await setSettings({ kpiGoal: null });
  });

  it("drops Revenue and MRR while revenue is hidden on share links", async () => {
    await setSettings({ shareSections: ["dashboard", "revenue", "mrr"], hideRevenue: true });
    const viewer = share();
    expect((await viewer(stats("/meta"))).json.sections).toEqual(["dashboard"]);
    expect((await viewer(stats("/payments?period=today"))).status).toBe(403);
    await setSettings({ hideRevenue: false });
    expect((await viewer(stats("/meta"))).json.sections).toEqual(["dashboard", "revenue", "mrr"]);
  });

  it("checks the tabs it's given", async () => {
    expect((await setSettings({ shareSections: ["dashboard", "payroll"] })).json.error).toMatch(/"payroll" isn't a dashboard tab/);
    expect((await setSettings({ shareSections: [] })).status).toBe(400);
    // Kept in the dashboard's order, once each.
    const saved = await setSettings({ shareSections: ["mrr", "dashboard", "mrr"] });
    expect(saved.json.site.settings.shareSections).toEqual(["dashboard", "mrr"]);
  });

  it("a tab save that started before Hide revenue was turned on doesn't turn it off again", async () => {
    await setSettings({ hideRevenue: false, shareSections: ["dashboard"] });
    // The tab save reads the website, then its body arrives slowly. Meanwhile another save hides revenue.
    const held = barrier();
    const slow = owner(`/api/sites/${siteId}`, { method: "PATCH", body: { settings: { shareSections: ["dashboard", "realtime"] } }, held });
    await held.reached;
    expect((await setSettings({ hideRevenue: true })).status).toBe(200);
    held.release();
    expect((await slow).status).toBe(200);
    const settings = (await getSite(rt.db, siteId))!.settings;
    expect(settings.hideRevenue).toBe(true);
    expect(settings.shareSections).toEqual(["dashboard", "realtime"]);
    await setSettings({ hideRevenue: false });
  });

  it("re-applies a settings save over a change written between its read and its write", async () => {
    await setSettings({ hideRevenue: false, shareSections: ["dashboard"] });
    const db = rt.db;
    const gate = barrier();
    let held = false;
    // Holds the first conditional update until another save has changed the settings.
    rt.db = new Proxy(db, {
      get(target, key, receiver) {
        if (key !== "batch") return Reflect.get(target, key, receiver);
        return async (statements: { sql: string }[]) => {
          if (!held && statements.some((st) => st.sql.includes("AND settings = ?"))) {
            held = true;
            gate.arrive();
            await gate.released;
          }
          return target.batch(statements as never);
        };
      },
    });
    try {
      const tabs = setSettings({ shareSections: ["dashboard", "social"] });
      await gate.reached;
      rt.db = db; // the other save goes straight through
      expect((await setSettings({ hideRevenue: true })).status).toBe(200);
      gate.release();
      expect((await tabs).status).toBe(200);
    } finally {
      rt.db = db;
    }
    const settings = (await getSite(rt.db, siteId))!.settings;
    expect(settings.hideRevenue).toBe(true);
    expect(settings.shareSections).toEqual(["dashboard", "social"]);
    await setSettings({ hideRevenue: false });
  });

  /** Swaps in a database whose conditional settings updates run `before` first (with the real database). */
  async function withConditionalUpdates<T>(before: (db: Database) => Promise<void>, work: () => Promise<T>): Promise<{ result: T; conditional: number }> {
    const db = rt.db;
    let conditional = 0;
    rt.db = new Proxy(db, {
      get(target, key, receiver) {
        if (key !== "batch") return Reflect.get(target, key, receiver);
        return async (statements: { sql: string }[]) => {
          if (statements.some((st) => st.sql.includes("AND settings = ?") && st.sql.startsWith("UPDATE sites SET"))) {
            conditional++;
            await before(target);
          }
          return target.batch(statements as never);
        };
      },
    });
    try {
      return { result: await work(), conditional };
    } finally {
      rt.db = db;
    }
  }

  it("keeps the Search Console history when a timezone change doesn't apply", async () => {
    await rt.db.run("INSERT INTO search_console (site_id, property, config, oldest, newest, recent_synced_at, created_at) VALUES (?, ?, '{}', ?, ?, ?, ?)", [
      siteId,
      "sc-domain:example.com",
      "2026-01-01",
      "2026-11-27",
      Date.now(),
      Date.now(),
    ]);
    await rt.db.run("INSERT INTO search_stats (site_id, ts, query, page, clicks, impressions, position) VALUES (?, ?, 'openrev', '/pricing', 1, 10, 30)", [siteId, Date.now() - 86_400_000]);
    try {
      // Every attempt loses to another settings save, so the save gives up without changing the timezone.
      let n = 0;
      const { result, conditional } = await withConditionalUpdates(
        (db) => db.run("UPDATE sites SET settings = ? WHERE id = ?", [JSON.stringify({ excludedIps: [`10.0.0.${++n}`] }), siteId]).then(() => {}),
        () => owner(`/api/sites/${siteId}`, { method: "PATCH", body: { timezone: "America/Toronto", settings: { cookieless: true } } }),
      );
      expect(result.status).toBe(409);
      expect(conditional).toBe(3);
      const after = (await getSite(rt.db, siteId))!;
      expect(after.timezone).toBe("UTC");
      expect(await rt.db.first<{ n: number }>("SELECT COUNT(*) AS n FROM search_stats WHERE site_id = ?", [siteId])).toEqual({ n: 1 });
      expect((await rt.db.first<{ oldest: string }>("SELECT oldest FROM search_console WHERE site_id = ?", [siteId]))?.oldest).toBe("2026-01-01");
    } finally {
      await rt.db.run("DELETE FROM search_stats WHERE site_id = ?", [siteId]);
      await rt.db.run("DELETE FROM search_console WHERE site_id = ?", [siteId]);
      await rt.db.run("UPDATE sites SET settings = '{}' WHERE id = ?", [siteId]);
    }
  });

  it("counts a save as done once its update applied, even if another save lands right after", async () => {
    await setSettings({ hideRevenue: false, shareSections: ["dashboard"] });
    let conditional = 0;
    const db = rt.db;
    // The other save commits just after this one's update, before the request finishes.
    rt.db = new Proxy(db, {
      get(target, key, receiver) {
        if (key !== "batch") return Reflect.get(target, key, receiver);
        return async (statements: { sql: string }[]) => {
          const out = await target.batch(statements as never);
          if (statements.some((st) => st.sql.includes("AND settings = ?")) && ++conditional === 1) {
            const current = (await getSite(target, siteId))!.settings;
            await target.run("UPDATE sites SET settings = ? WHERE id = ?", [JSON.stringify({ ...current, hideRevenue: true }), siteId]);
          }
          return out;
        };
      },
    });
    let res;
    try {
      res = await setSettings({ shareSections: ["dashboard", "crawlers"] });
    } finally {
      rt.db = db;
    }
    expect(res.status).toBe(200);
    expect(conditional).toBe(1); // not tried again
    const settings = (await getSite(rt.db, siteId))!.settings;
    // Applied once: the later save's change stays.
    expect(settings.shareSections).toEqual(["dashboard", "crawlers"]);
    expect(settings.hideRevenue).toBe(true);
    await setSettings({ hideRevenue: false });
  });

  it("lets only members who can see revenue add Revenue or MRR", async () => {
    await setSettings({ shareSections: ["dashboard", "revenue", "mrr"] });
    const link = await owner(`/api/sites/${siteId}/invites`, { body: { email: "admin@agency.example", role: "admin", can_see_revenue: false } });
    const admin = client(app);
    const code = new URL(link.json.url).pathname.split("/").pop();
    expect((await admin("/api/auth/signup", { body: { email: "admin@agency.example", password: "supersecret", invite: code } })).status).toBe(200);
    const patch = (shareSections: string[]) => admin(`/api/sites/${siteId}`, { method: "PATCH", body: { settings: { shareSections } } });
    // Removing them is fine, and so is adding a tab without revenue.
    expect((await patch(["dashboard"])).status).toBe(200);
    expect((await patch(["dashboard", "realtime"])).status).toBe(200);
    const refused = await patch(["dashboard", "realtime", "mrr"]);
    expect(refused.status).toBe(403);
    expect(refused.json.error).toMatch(/Only members who can see revenue/);
    expect((await getSite(rt.db, siteId))!.settings.shareSections).toEqual(["dashboard", "realtime"]);
  });

  it("shows the live badge only while the link shows Dashboard or Realtime", async () => {
    clearBadgeCache();
    await setSettings({ shareSections: ["mrr"] });
    expect((await share()(`/api/badge/${token}`)).status).toBe(404);
    await setSettings({ shareSections: ["realtime"] });
    expect((await share()(`/api/badge/${token}`)).status).toBe(200);
    await setSettings({ shareSections: ["social"] });
    expect((await share()(`/api/badge/${token}`)).status).toBe(404);
    await setSettings({ shareSections: ["dashboard"] });
    expect((await share()(`/api/badge/${token}`)).json.today).toBe(1);
  });

  it("doesn't cache badge counts read while the tabs were changing", async () => {
    await setSettings({ shareSections: ["dashboard"] });
    clearBadgeCache();
    // Hold the count query until the link stops showing Dashboard and Realtime.
    let reached!: () => void;
    let release!: () => void;
    const atCount = new Promise<void>((r) => (reached = r));
    const gate = new Promise<void>((r) => (release = r));
    const db = new Proxy(rt.db, {
      get(target, key, receiver) {
        if (key !== "first") return Reflect.get(target, key, receiver);
        return async (sql: string, params?: unknown[]) => {
          if (sql.includes("COUNT(DISTINCT visitor_id)")) {
            reached();
            await gate;
          }
          return target.first(sql, params as never);
        };
      },
    });
    const inFlight = badgeData(db, token);
    await atCount;
    await setSettings({ shareSections: ["mrr"] });
    release();
    expect((await inFlight)?.today).toBe(1); // read before the change
    expect(await badgeData(rt.db, token)).toBeNull(); // but not kept
    expect((await share()(`/api/badge/${token}`)).status).toBe(404);
  });

  it("forgets badge counts for a link created while the tabs were being saved", async () => {
    await setSettings({ shareSections: ["dashboard"] });
    await owner(`/api/sites/${siteId}/share`, { body: { enabled: false } });
    // The tab save reads the website (no link yet), then its body arrives slowly. Meanwhile a link is created and its
    // badge is shown.
    const held = barrier();
    const save = owner(`/api/sites/${siteId}`, { method: "PATCH", body: { settings: { shareSections: ["mrr"] } }, held });
    await held.reached;
    token = (await owner(`/api/sites/${siteId}/share`, { body: { enabled: true } })).json.share_token;
    expect((await share()(`/api/badge/${token}`)).status).toBe(200);
    held.release();
    expect((await save).status).toBe(200);
    expect((await share()(`/api/badge/${token}`)).status).toBe(404);
  });

  it("can leave out the Visitors tab on a demo instance", async () => {
    rt.config.demoMode = true;
    try {
      await setSettings({ shareSections: [...SHARE_SECTIONS] });
      const viewer = share();
      expect((await viewer("/api/instance")).json.demoMode).toBe(true);
      expect((await viewer(stats("/meta"))).json.sections).toEqual(SHARE_SECTIONS);
      expect((await viewer(stats("/visitors?period=today"))).status).toBe(200);
      await setSettings({ shareSections: ["dashboard"] });
      const meta = (await viewer(stats("/meta"))).json;
      expect(meta.visitors).toBe(false);
      expect((await viewer(stats("/visitors?period=today"))).status).toBe(403);
    } finally {
      rt.config.demoMode = false;
    }
  });
});
