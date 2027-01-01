import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../src/server/app";
import type { Runtime } from "../src/server/context";
import type { Database } from "../src/server/db/types";
import { tryLinkPassword } from "../src/server/lib/link-password";
import { CACHE_STATUS_HEADER } from "../src/server/lib/share-cache";
import { badgeData, clearBadgeCache } from "../src/server/services/badge";
import { ingestEvent } from "../src/server/services/ingest";
import { recordPayment } from "../src/server/services/payments";
import { getSite } from "../src/server/services/sites";
import { d1Db } from "./d1";
import { testDb, testRuntime, withoutIds } from "./helpers";
import { pgliteDb } from "./pglite";

// Links for clients: each shows its own tabs and nothing else, and none of them changes the public dashboard's link.

const BASE = "http://openrev.test";
const CHROME = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36";
type Json = any; // eslint-disable-line @typescript-eslint/no-explicit-any

let clients = 0;
function client(app: ReturnType<typeof createApp>) {
  let cookie = "";
  const n = ++clients;
  const ip = `10.9.${n >> 8}.${n & 255}`;
  return async (path: string, init: { method?: string; body?: unknown; key?: string } = {}) => {
    const headers: Record<string, string> = { "User-Agent": CHROME, "X-Forwarded-For": ip };
    if (cookie) headers.Cookie = cookie;
    if (init.key) headers["X-Share-Key"] = init.key;
    if (init.body !== undefined) headers["Content-Type"] = "application/json";
    const res = await app.request(BASE + path, { method: init.method ?? (init.body !== undefined ? "POST" : "GET"), headers, body: init.body === undefined ? undefined : JSON.stringify(init.body) });
    const setCookie = res.headers.get("set-cookie");
    if (setCookie?.startsWith("openrev_auth=")) cookie = setCookie.split(";")[0];
    const text = await res.text();
    let json: Json = text;
    try {
      json = JSON.parse(text);
    } catch {
      /* SVG or text */
    }
    return { status: res.status, json, text, cache: res.headers.get(CACHE_STATUS_HEADER), setCookie };
  };
}

/** Every address a link can be asked for, with the tabs that open it. */
const ENDPOINTS: [string, string[], { body?: unknown }?][] = [
  ["stats/overview?period=today", ["dashboard", "revenue"]],
  ["stats/timeseries?period=today", ["dashboard"]],
    // What the Revenue tab shows revenue by, and as filters
  ...["channel", "source", "utm_campaign", "country", "entry_page"].map((d): [string, string[]] => [`stats/breakdown/${d}?period=today`, ["dashboard", "revenue"]]),
  ["stats/overview?period=today&filter_country=CA", ["dashboard", "revenue"]],
  ...["goal", "page", "exit_page", "outbound", "device", "city", "hostname", "referrer", "utm_content", "ref"].map((d): [string, string[]] => [`stats/breakdown/${d}?period=today`, ["dashboard"]]),
  ["stats/overview?period=today&filter_goal=signup", ["dashboard"]],
  ["stats/overview?period=today&filter_page=/pricing", ["dashboard"]],
  ["stats/breakdown/source?period=today&filter_device=desktop", ["dashboard"]],
  ["stats/goals/signup/properties?period=today", ["dashboard"]],
  ["stats/live", ["dashboard"]],
  ["stats/goal-names", ["dashboard"]],
  ["stats/timing?period=today", ["dashboard"]],
  ["stats/search-keywords?period=today", ["dashboard"]],
  ["stats/notes?period=today", ["dashboard"]],
  ["stats/notes/note-link-0001/effect", ["dashboard"]],
  ["stats/realtime", ["realtime"]],
  ["stats/payments?period=today", ["revenue"]],
  ["stats/payments?period=today&filter_goal=signup", []],
  ["stats/mrr?period=today&filter_page=/pricing", []],
  ["stats/test-size?goal=signup", ["funnels"]],
  ["stats/ltv?period=today", ["revenue"]],
  ["stats/failed-payments?period=today", ["revenue"]],
  ["stats/mrr?period=today", ["mrr"]],
  ["stats/mrr/breakdown?period=today", ["mrr"]],
  ["stats/retention?period=today", ["mrr"]],
  ["stats/funnels/preview?period=today", [], { body: { steps: [{ type: "page", value: "/pricing" }] } }],
  ["stats/tests", ["tests"]],
  ["stats/tests/test-goal-won", ["tests"]],
  ["stats/tests/test-running", ["tests"]],
  ["stats/social?period=today", ["social"]],
  ["stats/crawlers?period=today", ["crawlers"]],
  ["stats/crawlers/pages?period=today", ["crawlers"]],
  // Never, whatever the link shows
  ["stats/visitors?period=today", []],
  ["stats/visitors/visitor-link-0001", []],
  ["stats/traced?period=today", []],
  ["stats/installs?period=today", []],
  ["stats/speed?period=today", []],
  ["stats/health", []],
  // A draft, and a test by its key
  ["stats/tests/test-draft", []],
  ["stats/tests/the-key-goal-won", []],
  ["tests", []],
  ["replay/recordings", []],
  ["heatmaps", []],
  ["forms", []],
];
const TABS = ["dashboard", "realtime", "revenue", "mrr", "funnels", "tests", "social", "crawlers"];
/** Off for the public dashboard until someone picks it. */
const LATER = ["tests"];

const DAY = 86_400_000;
const side = (visitors: number, conversions: number, buyers: number, money: number) => ({ visitors, conversions, buyers, money, squares: money * 4900 });
/** One of each kind, with everything that the link mustn't say. */
async function addTests(db: Database, siteId: string) {
  const now = Date.now();
  const won = { decided: { at: now - 5 * DAY, verdict: "new" }, final: { original: side(2000, 100, 40, 196000), new: side(2000, 180, 60, 294000), currency: "USD" }, cleared: true };
  const harm = { harm: { original: side(900, 90, 90, 441000), new: side(900, 20, 20, 98000), currency: "USD", at: now - 30 * DAY } };
  const rows: [id: string, name: string, kind: string, status: string, goal: string | null, more: Record<string, unknown>][] = [
    ["test-goal-won", "New headline", "test", "ended", "signup", { started_at: now - 40 * DAY, ends_at: now - 26 * DAY, ended_at: now - 26 * DAY, end_reason: "time", result: JSON.stringify(won) }],
    ["test-harm", "Shorter checkout", "test", "ended", null, { started_at: now - 50 * DAY, ends_at: now - 29 * DAY, ended_at: now - 30 * DAY, end_reason: "harm", result: JSON.stringify(harm) }],
    ["test-running", "Yearly first", "test", "live", null, { started_at: now - 3 * DAY, ends_at: now + 11 * DAY }],
    ["test-draft", "Secret plan", "test", "draft", null, {}],
    ["flag-on", "New search", "flag", "live", null, {}],
    ["flag-off", "Secret flag", "flag", "draft", null, {}],
  ];
  for (const [id, name, kind, status, goal, more] of rows) {
    const config = { about: "Our private thoughts", pages: ["/pricing"], not: ["/hidden-page"], goal, weeks: 2, improvement: 20, share: kind === "flag" ? 2000 : 0, changes: null, checked: null };
    const row = { id, site_id: siteId, key: `the-key-${id.slice(5)}`, name, kind, status, config: JSON.stringify(config), preview: "preview-secret-0001", app: JSON.stringify({ client: "c", user: "u", name: "Aunt Helper" }), created_at: now, updated_at: now, ...more };
    await db.run(`INSERT INTO tests (${Object.keys(row).join(", ")}) VALUES (${Object.keys(row).map(() => "?").join(", ")})`, Object.values(row) as never);
  }
}

describe.each([
  ["sqlite", testDb],
  ["pglite", pgliteDb],
  ["d1", d1Db],
] as [string, () => Promise<Database>][])("links for clients (%s)", (_name, makeDb) => {
  let db: Database;
  let rt: Runtime;
  let app: ReturnType<typeof createApp>;
  let owner: ReturnType<typeof client>;
  let admin: ReturnType<typeof client>;
  let viewer: ReturnType<typeof client>;
  let adminId = "";
  let siteId = "";
  let own = "";
  let base = "";

  const make = async (body: Record<string, unknown>, who = owner) => (await who(base, { body: { name: "Client: Acme", sections: ["dashboard"], ...body } })).json.link;
  const change = (id: string, body: Record<string, unknown>, who = owner) => who(`${base}/${id}`, { method: "PATCH", body });
  const visit = (token: string, path = "stats/meta", init: { body?: unknown; key?: string; method?: string } = {}) => client(app)(`/api/share/${token}/${path}`, init);
  const row = async (id: string) => (await owner(base)).json.links.find((l: Json) => l.id === id);

  beforeAll(async () => {
    db = await makeDb();
    rt = await testRuntime(db);
    app = createApp(() => rt);
    owner = client(app);
    admin = client(app);
    viewer = client(app);
    await owner("/api/auth/signup", { body: { email: "owner@example.com", password: "supersecret" } });
    siteId = (await owner("/api/sites", { body: { domain: "example.com", timezone: "UTC", currency: "USD" } })).json.site.id;
    base = `/api/sites/${siteId}/share-links`;
    for (const [who, email, role] of [[admin, "admin@example.com", "admin"], [viewer, "viewer@example.com", "viewer"]] as const) {
      const invite = (await owner(`/api/sites/${siteId}/invites`, { body: { email, role } })).json;
      const token = String(invite.url ?? invite.invite?.url).split("/").pop();
      const joined = await who("/api/auth/signup", { body: { email, password: "supersecret", invite: token } });
      if (role === "admin") adminId = joined.json.user.id;
    }
    const site = (await getSite(db, siteId))!;
    const geo = { ip: "1.2.3.4", userAgent: CHROME, geo: { country: "CA" } };
    const at = { websiteId: siteId, href: "https://example.com/pricing", visitorId: "visitor-link-0001", sessionId: "session-link-0001" };
    await ingestEvent(rt, { type: "pageview", ...at }, geo);
    await ingestEvent(rt, { type: "goal", name: "signup", ...at }, geo);
    await recordPayment(rt, site, { provider: "stripe", transactionId: "pi_link_1", type: "new", amount: 4900, currency: "USD", visitorId: "visitor-link-0001", email: "buyer@customer.example", name: "Bea Buyer" });
    await db.run("INSERT INTO notes (id, site_id, ts, text, created_at) VALUES ('note-link-0001', ?, ?, 'Launch', 0)", [siteId, Date.now()]);
    await addTests(db, siteId);
    own = (await owner(`/api/sites/${siteId}/share`, { body: { enabled: true } })).json.share_token;
  }, 60_000);
  beforeEach(() => clearBadgeCache());
  afterAll(() => db.close?.());

  // Tab by tab: all of them in one test take longer than a test may on D1.
  it.each(TABS)("answers only for the link's own tabs, also when the public dashboard shows them all: %s", async (tab) => {
    const link = await make({ revenue: true });
    expect((await change(link.id, { sections: [tab] })).status).toBe(200);
    expect((await visit(link.token)).json.sections).toEqual([tab]);
    for (const [path, tabs, init] of ENDPOINTS) {
      const r = await visit(link.token, path, init);
      if (tabs.includes(tab)) expect(r.status, `${tab}: ${path}`).toBe(200);
      else expect([403, 404], `${tab}: ${path} ${r.status}`).toContain(r.status);
    }
  });

  it("leaves the public dashboard its own tabs", async () => {
    for (const [path, tabs, init] of ENDPOINTS) if (tabs.length) expect((await visit(own, path, init)).status, path).toBe(tabs.every((t) => LATER.includes(t)) ? 403 : 200);
  });

  it("shows revenue only when the link does, whatever the public dashboard does", async () => {
    const without = await make({ sections: TABS });
    const withIt = await make({ sections: TABS, revenue: true });
    expect(without.revenue).toBe(false);
    expect((await visit(without.token)).json).toMatchObject({ canSeeRevenue: false, sections: TABS.filter((t) => t !== "revenue" && t !== "mrr") });
    const hidden = (await visit(without.token, "stats/overview?period=today")).json.current;
    expect(hidden.visitors).toBe(1);
    expect(hidden.revenue).toBeUndefined();
    expect(hidden.customers).toBeUndefined();
    for (const path of ["payments", "ltv", "mrr", "mrr/breakdown", "failed-payments", "retention"]) expect((await visit(without.token, `stats/${path}?period=today`)).status, path).toBe(403);
    // How many visitors buy is about buyers too; a goal isn't.
    expect([(await visit(without.token, "stats/test-size")).status, (await visit(without.token, "stats/test-size?goal=signup")).status, (await visit(withIt.token, "stats/test-size")).status]).toEqual([403, 200, 200]);
    expect(withoutIds((await visit(without.token, "stats/realtime")).text)).not.toMatch(/\b4900\b/);
    // When people buy is about buyers: only with revenue.
    const [blind, full] = [await visit(without.token, "stats/timing?period=today"), await visit(withIt.token, "stats/timing?period=today")];
    expect([blind.status, full.status]).toEqual([200, 200]);
    expect(full.text).toMatch(/purchases|customers|revenue|payments/);
    expect(blind.text).not.toMatch(/purchases|customers|revenue|payments|conversion/);
    // Nor do the pages that AI reads say what they earned, or allow an order by it.
    const pages = await visit(without.token, "stats/crawlers/pages?period=today&page_sort=revenue");
    expect(pages.status).toBe(200);
    expect(pages.json.sort).toBe("reads");
    expect(pages.text).not.toMatch(/customers|revenue/);
    expect((await visit(withIt.token, "stats/overview?period=today")).json.current.revenue).toBe(4900);

    await owner(`/api/sites/${siteId}`, { method: "PATCH", body: { settings: { hideRevenue: true, shareSections: ["realtime"] } } });
    expect((await visit(own, "stats/overview?period=today")).status).toBe(403);
    expect((await visit(withIt.token, "stats/overview?period=today")).json.current.revenue).toBe(4900);
    await owner(`/api/sites/${siteId}`, { method: "PATCH", body: { settings: { hideRevenue: false, shareSections: TABS } } });
    expect((await visit(without.token, "stats/overview?period=today")).json.current.revenue).toBeUndefined();
  });

  it("shows tests with their results, but of goals and sales only what the link shows elsewhere", async () => {
    const link = await make({ sections: ["tests"] });
    const list = async () => Object.fromEntries((await visit(link.token, "stats/tests")).json.tests.map((t: Json) => [t.id, t]));
    const report = async (id: string) => (await visit(link.token, `stats/tests/${id}`)).json.report;

    // Neither goals nor revenue: that there are tests, and how many visitors saw them.
    let tests = await list();
    expect(Object.keys(tests).sort()).toEqual(["flag-on", "test-goal-won", "test-harm", "test-running"]);
    expect(Object.keys(tests["test-goal-won"]).sort()).toEqual(["config", "ended_at", "ends_at", "id", "kept_at", "kind", "name", "outcome", "started_at", "status"]);
    expect([tests["test-goal-won"].outcome, tests["test-goal-won"].config.goal, tests["test-harm"].outcome, tests["test-harm"].config.goal]).toEqual([null, "", null, null]);
    expect(tests["flag-on"].config.share).toBe(2000);
    expect((await visit(link.token, "stats/tests")).text).not.toContain("/pricing");
    for (const id of ["test-goal-won", "test-harm"]) {
      const { text, json } = await visit(link.token, `stats/tests/${id}`);
      expect(json.report).toMatchObject({ hidden: true, verdict: null });
      expect(json.report.versions.map((v: Json) => Object.keys(v))).toEqual([["name", "visitors"], ["name", "visitors"]]);
      expect(text).not.toMatch(/signup|pricing|conversions|money|difference|"harm"|precaution|currency/);
    }

    // The Dashboard shows goals, so their tests have a result. Still no money.
    await change(link.id, { sections: ["dashboard", "tests"] });
    tests = await list();
    expect([tests["test-goal-won"].outcome, tests["test-goal-won"].config.goal, tests["test-harm"].outcome]).toEqual(["The new version won", "signup", null]);
    expect(tests["test-goal-won"].config.pages).toEqual(["/pricing"]);
    expect(await report("test-goal-won")).toMatchObject({ state: "decided", verdict: "new", versions: [{ conversions: 100 }, { conversions: 180 }] });
    expect(JSON.stringify(await report("test-goal-won"))).not.toMatch(/money|currency|USD|from here/);
    expect(await report("test-harm")).toMatchObject({ hidden: true, state: "stopped" });
    expect(JSON.stringify(await report("test-running"))).not.toMatch(/conversions/);

    await change(link.id, { revenue: true });
    expect((await list())["test-harm"].outcome).toBe("Stopped as a precaution");
    expect(await report("test-harm")).toMatchObject({ state: "harm", currency: "USD", versions: [{ conversions: 90, money: 441000 }, { conversions: 20, money: 98000 }] });
    expect(await report("test-running")).toMatchObject({ state: "running", conversions: 0 });
    expect((await visit(link.token, "stats/tests/flag-on")).json).toMatchObject({ test: { kind: "flag", status: "live" }, report: null });
    for (const [path, method] of [["stats/tests", "POST"], ["stats/tests/flag-on", "PATCH"], ["stats/tests/flag-on", "DELETE"], ["stats/tests/test-running/stop", "POST"]]) expect((await visit(link.token, path, { method })).status, `${method} ${path}`).toBe(404);
  });

  it("shows costs only when the link does, and never without revenue", async () => {
    const today = new Date().toISOString().slice(0, 10);
    expect((await owner(`/api/sites/${siteId}/costs`, { body: { amount: 7, date: today, source: "google" } })).status).toBeLessThan(300);
    await owner(`/api/sites/${siteId}`, { method: "PATCH", body: { settings: { shareCosts: true } } });
    const profit = "stats/profit?period=today&group=channel";
    const link = await make({ sections: ["dashboard", "revenue", "mrr"], revenue: true });
    const retention = async (token: string) => (await visit(token, "stats/retention?period=today")).json.costs_included;
    expect([await retention(own), await retention(link.token)]).toEqual([true, false]);
    expect((await visit(own)).json.showCosts).toBe(true);
    expect((await visit(link.token)).json.showCosts).toBe(false);
    expect((await visit(link.token, profit)).status).not.toBe(200);
    await change(link.id, { costs: true });
    expect((await visit(link.token)).json.showCosts).toBe(true);
    expect((await visit(link.token, profit)).status).toBe(200);
    expect(await retention(link.token)).toBe(true);
    await change(link.id, { revenue: false });
    expect((await visit(link.token)).json.showCosts).toBe(false);
    expect((await visit(link.token, profit)).status).not.toBe(200);
  });

  it("never sends the link's name, other links, or anyone's name, email or ids", async () => {
    const link = await make({ name: "Client: Secret Holdings", sections: TABS, revenue: true });
    for (const [path, , init] of [["stats/meta", []] as (typeof ENDPOINTS)[number], ...ENDPOINTS]) {
      const { text } = await visit(link.token, path, init);
      expect(text, path).not.toMatch(/Secret Holdings|buyer@customer|Bea Buyer|visitor-link-0001|session-link-0001|pi_link_1|Secret (plan|flag)|private thoughts|hidden-page|preview-secret|the-key|Aunt Helper/);
      expect(text, path).not.toContain(own);
    }
  });

  it("ends, switches off and deletes a link, and then answers like for one that never existed", async () => {
    const never = await visit("neverexisted12345678");
    expect(never.status).toBe(404);
    const closed = async (token: string) => {
      for (const init of [["stats/meta"], ["stats/overview?period=today"], ["open", { method: "POST" }], ["unlock", { body: { password: "whatever1" } }]] as [string, Json?][]) {
        const [gone, unknown] = [await visit(token, ...init), await visit("neverexisted12345678", ...init)];
        expect([gone.status, gone.text], init[0]).toEqual([unknown.status, unknown.text]);
        expect(gone.status).toBe(404);
      }
      expect((await client(app)(`/api/badge/${token}`)).status).toBe(404);
    };
    const off = await make({});
    const other = await make({ name: "Client: Other" });
    expect((await visit(off.token)).status).toBe(200);
    await change(off.id, { active: false });
    await closed(off.token);
    await change(off.id, { active: true });
    expect((await visit(off.token)).status).toBe(200);

    const ended = await make({ expires_at: Date.now() + 60_000, password: "a password" });
    expect((await visit(ended.token)).status).toBe(403);
    await db.run("UPDATE share_links SET expires_at = ? WHERE id = ?", [Date.now() - 1, ended.id]);
    await closed(ended.token);

    expect((await owner(`${base}/${off.id}`, { method: "DELETE" })).status).toBe(200);
    await closed(off.token);
    for (const token of [other.token, own]) expect((await visit(token)).status).toBe(200);
  });

  it("gives one link a new address without touching the others", async () => {
    const [a, b] = [await make({ name: "A" }), await make({ name: "B" })];
    const moved = (await change(a.id, { new_address: true })).json.link;
    expect(moved.token).toMatch(/^[a-z0-9]{20}$/);
    expect(moved.token).not.toBe(a.token);
    expect((await visit(a.token)).status).toBe(404);
    for (const token of [moved.token, b.token, own]) expect((await visit(token)).status).toBe(200);

    const before = own;
    own = (await owner(`/api/sites/${siteId}/share`, { body: { enabled: true, new_address: true } })).json.share_token;
    expect(own).not.toBe(before);
    expect((await visit(before)).status).toBe(404);
    for (const token of [moved.token, b.token, own]) expect((await visit(token)).status).toBe(200);
    // Asking for a link that's already there keeps its address.
    expect((await owner(`/api/sites/${siteId}/share`, { body: { enabled: true } })).json.share_token).toBe(own);
  });

  /** Runs `first` right before the next statement that starts with `sql`: another request that was a moment earlier. */
  async function justBefore<T>(sql: string, first: () => Promise<unknown>, request: () => Promise<T>): Promise<T> {
    const run = db.run;
    db.run = async (statement, ...rest) => {
      if (statement.startsWith(sql)) {
        db.run = run;
        await first();
      }
      return run.call(db, statement, ...rest);
    };
    try {
      return await request();
    } finally {
      db.run = run;
    }
  }

  it("never brings back an address that was replaced while another request was on its way", async () => {
    const put = (token: string | null) => () => db.run("UPDATE sites SET share_token = ? WHERE id = ?", [token, siteId]);
    const enable = (who = owner) => who(`/api/sites/${siteId}/share`, { body: { enabled: true } });
    await owner(`/api/sites/${siteId}`, { method: "PATCH", body: { settings: { hideRevenue: true } } });
    for (const [n, who] of [owner, admin].entries()) {
      const before = own;
      const token = `replacedmeanwhile000${n}`;
      const r = await justBefore("UPDATE sites SET share_token", put(token), () => enable(who));
      expect(r.json.share_token).toBe(token);
      expect((await visit(before)).status).toBe(404);
      expect((await visit(token)).status).toBe(200);
      own = token;
      // Switched off meanwhile: a new address, not the old one.
      const again = await justBefore("UPDATE sites SET share_token", put(null), () => enable(who));
      expect(again.status).toBe(200);
      expect(again.json.share_token).not.toBe(token);
      expect((await visit(token)).status).toBe(404);
      own = again.json.share_token;
    }
    // Switching off always works.
    const off = await justBefore("UPDATE sites SET share_token", put("replacedmeanwhile0009"), () => owner(`/api/sites/${siteId}/share`, { body: { enabled: false } }));
    expect(off.status).toBe(200);
    expect((await visit("replacedmeanwhile0009")).status).toBe(404);
    own = (await enable()).json.share_token;
    await owner(`/api/sites/${siteId}`, { method: "PATCH", body: { settings: { hideRevenue: false } } });
  });

  it("doesn't leave a link without tabs when two changes meet", async () => {
    const link = await make({ sections: ["dashboard", "revenue"], revenue: true });
    const onlyRevenue = () => db.run("UPDATE share_links SET sections = ? WHERE id = ?", ['["revenue"]', link.id]);
    expect((await justBefore("UPDATE share_links", onlyRevenue, () => change(link.id, { revenue: false }))).status).toBe(409);
    expect(await row(link.id)).toMatchObject({ sections: ["revenue"], revenue: true });
    // Switching off isn't held up by another change.
    const back = () => db.run("UPDATE share_links SET sections = ? WHERE id = ?", ['["dashboard"]', link.id]);
    expect((await justBefore("UPDATE share_links", back, () => change(link.id, { active: false }))).status).toBe(200);
    expect((await visit(link.token)).status).toBe(404);
  });

  it("asks for the password before anything else, and takes the key only for that link and that password", async () => {
    const link = await make({ password: "correct horse", sections: ["dashboard"] });
    const other = await make({ password: "correct horse", name: "Other" });
    expect(link.has_password).toBe(true);
    expect(JSON.stringify((await owner(base)).json)).not.toContain("pbkdf2");
    const locked = await visit(link.token);
    expect(locked.status).toBe(403);
    expect(locked.json).toEqual({ error: "This dashboard needs a password", password: true });
    expect((await visit(link.token, "open", { method: "POST" })).status).toBe(403);
    expect((await visit(link.token, "unlock", { body: {} })).status).toBe(403);
    expect((await visit(link.token, "unlock", { body: { password: "wrong horse" } })).json).toEqual({ error: "Wrong password", password: true });
    const right = await visit(link.token, "unlock", { body: { password: "correct horse" } });
    const { key } = right.json;
    expect(right.setCookie).toBeNull();
    expect((await visit(link.token, "stats/overview?period=today", { key })).status).toBe(200);
    // Not another link's, not a made-up one, not a longer one.
    expect((await visit(other.token, "stats/meta", { key })).status).toBe(403);
    const [until, signed] = key.split(".");
    expect((await visit(link.token, "stats/meta", { key: `${Number(until) + 1}.${signed}` })).status).toBe(403);
    expect((await visit(link.token, "stats/meta", { key: `${until}.${"0".repeat(64)}` })).status).toBe(403);
    vi.spyOn(Date, "now").mockReturnValue(Number(until) + 1);
    expect((await visit(link.token, "stats/meta", { key })).status).toBe(403);
    vi.restoreAllMocks();
    expect((await db.first<{ password_hash: string }>("SELECT password_hash FROM share_links WHERE id = ?", [link.id]))!.password_hash).toMatch(/^pbkdf2\$100000\$/);
    // It has no live badge, which would show counts without the password.
    expect((await client(app)(`/api/badge/${link.token}`)).status).toBe(404);
    // Another password makes the old key worthless, and none opens the link.
    await change(link.id, { password: "another horse" });
    expect((await visit(link.token, "stats/meta", { key })).status).toBe(403);
    const again = (await visit(link.token, "unlock", { body: { password: "another horse" } })).json.key;
    expect((await visit(link.token, "stats/meta", { key: again })).status).toBe(200);
    await change(link.id, { password: null });
    expect((await visit(link.token)).status).toBe(200);
    // Deleting a link ends the views that are open.
    const { key: open } = (await visit(other.token, "unlock", { body: { password: "correct horse" } })).json;
    expect((await visit(other.token, "stats/live", { key: open })).status).toBe(200);
    await owner(`${base}/${other.id}`, { method: "DELETE" });
    expect((await visit(other.token, "stats/live", { key: open })).status).toBe(404);
  });

  it("shows nobody's email address, and no details about a person that a goal has", async () => {
    await db.run("INSERT INTO sites (id, domain, name, timezone, currency, share_token, created_at) VALUES ('mails', 'mails.example', 'Mails', 'UTC', 'USD', 'mailsmailsmailsmails', ?)", [Date.now() - 864e5]);
    const people = [["jane", "jane.doe@mail.example"], ["bob", "bob%40mail.example"], ["cy", "cy@other.example"]];
    for (const [who, address] of people) {
      const at = { websiteId: "mails", visitorId: `visitor-${who}-000001`, sessionId: `session-${who}-000001`, referrer: "https://news.example/" };
      const geo = { ip: "1.2.3.4", userAgent: CHROME, geo: { country: "CA" } };
      await ingestEvent(rt, { type: "pageview", ...at, href: `https://mails.example/unsubscribe/${address}?utm_source=letter&utm_campaign=to-everyone&utm_content=for:${address}` }, geo);
      await ingestEvent(rt, { type: "pageview", ...at, href: "https://mails.example/done" }, geo);
      await ingestEvent(rt, { type: "goal", name: "signup", ...at, href: "https://mails.example/done", props: { email: address, full_name: "Jane Doe", plan_name: "Pro", note: `from ${address}`, phone: "+1 555 0100", customer: { name: "Jane Doe" } } } as never, geo);
      await ingestEvent(rt, { type: "outbound", url: `https://partner.example/for/${address}`, ...at, href: "https://mails.example/done" } as never, geo);
    }
    await db.run("INSERT INTO notes (id, site_id, ts, text, created_at) VALUES ('note-mails-0001', 'mails', ?, 'Letter to jane.doe@mail.example', 0)", [Date.now()]);
    await db.run("INSERT INTO funnels (id, site_id, name, steps, created_at) VALUES ('funnel-mails', 'mails', 'To jane.doe@mail.example', ?, 0)", [JSON.stringify([{ type: "page", value: "/unsubscribe/jane.doe@mail.example" }])]);
    const ask = (path: string) => visit("mailsmailsmailsmails", `stats/${path}`);
    const dims = ["page", "entry_page", "exit_page", "utm_content", "utm_campaign", "outbound", "goal", "source", "referrer"];
    for (const path of ["meta", "realtime", "notes?period=today", "goal-names", "goals/signup/properties?period=today", "funnels/funnel-mails?period=today", "payments?period=today", "ltv?period=today&group=utm_campaign", "crawlers/pages?period=today", ...dims.map((d) => `breakdown/${d}?period=today&limit=500`)]) {
      const r = await ask(path);
      expect(r.status, path).toBe(200);
      expect(r.text, path).not.toMatch(/jane|bob|other\.example|mail\.example|555 0100/i);
    }
    // A property that holds a person's details isn't there at all; the others are, without addresses.
    expect((await ask("goals/signup/properties?period=today")).json.properties).toEqual([
      { key: "plan_name", values: [{ value: "Pro", completions: 3, visitors: 3 }] },
      { key: "note", values: [{ value: "from [email]", completions: 3, visitors: 3 }] },
    ]);
    // Pages that read the same are one row, and clicking it finds all of them.
    const row = (d: string) => ask(`breakdown/${d}?period=today`).then((r) => r.json.rows.find((x: Json) => x.value.includes("[email]")));
    for (const [d, value] of [["page", "/unsubscribe/[email]"], ["entry_page", "/unsubscribe/[email]"], ["utm_content", "for:[email]"], ["outbound", "https://partner.example/for/[email]"]]) {
      expect(await row(d), d).toMatchObject({ value, visitors: 3 });
      const count = async (op: string, v: string) => (await ask(`overview?period=today&filters=${encodeURIComponent(JSON.stringify([{ dim: d, op, values: [v] }]))}`)).json.current.visitors;
      expect([await count("is", value), await count("is_not", value), await count("contains", value), await count("not_contains", value)], d).toEqual([3, 0, 3, 0]);
      // Whoever knows or guesses an address can't find out whether it's there: every one gets the same answer.
      for (const [known, unknown] of [["jane.doe@mail.example", "nobody@mail.example"], ["jane", "zoe"], ["jan[email]", "zoe[email]"], ["mail.example", "nowhere.example"]]) {
        for (const op of ["is", "is_not", "contains", "not_contains"]) {
          expect(await count(op, value.replace("[email]", known)), `${d} ${op} ${known}`).toBe(await count(op, value.replace("[email]", unknown)));
          expect(await count(op, known), `${d} ${op} ${known}`).toBe(await count(op, unknown));
        }
      }
    }
    const pages = async (op: string, v: string) => (await ask(`breakdown/page?period=today&filters=${encodeURIComponent(JSON.stringify([{ dim: "page", op, values: [v] }]))}`)).json.rows.map((r: Json) => r.value);
    expect(await pages("contains", "unsubscribe")).toEqual(["/unsubscribe/[email]"]);
    expect(await pages("is", "/unsubscribe/[email]")).toEqual(["/unsubscribe/[email]"]);
    expect(await pages("is", "/done")).toEqual(["/done"]);
    expect([(await ask("test-size?goal=signup&page=/unsubscribe/jane.doe@mail.example")).json.visitors, (await ask("test-size?goal=signup&page=/unsubscribe/nobody@mail.example")).json.visitors]).toEqual([0, 0]);
    // Members see it all, as before.
    await db.run("INSERT INTO site_members (site_id, user_id, role, created_at) SELECT 'mails', id, 'owner', 1 FROM users WHERE email = 'owner@example.com'");
    expect((await owner("/api/sites/mails/stats/breakdown/page?period=today")).text).toContain("/unsubscribe/jane.doe@mail.example");
    expect((await owner("/api/sites/mails/stats/goals/signup/properties?period=today")).text).toContain("Jane Doe");
  });

  it("takes no filter, export or live view as a way to a person", async () => {
    const link = await make({ sections: TABS });
    const all = (await visit(link.token, "stats/overview?period=today")).json.current;
    // A filter on a person's details isn't a filter: it changes nothing, so its result tells nothing.
    for (const field of ["email", "name", "user_id", "visitor", "visitor_id", "customer", "form", "answer"]) {
      for (const query of [`filter_${field}=buyer@customer.example`, `filters=${encodeURIComponent(JSON.stringify([{ dim: field, op: "contains", values: ["buyer"] }]))}`]) {
        expect((await visit(link.token, `stats/overview?period=today&${query}`)).json.current, query).toEqual(all);
      }
    }
    for (const path of ["export/visitors", "export/payments", "export/costs", "export/events", "costs", "forms", "stats/export", "stats/costs"]) expect((await visit(link.token, path)).status, path).toBe(404);
    const live = await visit(link.token, "stats/realtime");
    expect(live.json.sessions).toHaveLength(1);
    expect(withoutIds(live.text)).not.toMatch(/buyer@customer|Bea Buyer|visitor-link-0001|session-link-0001|\b4900\b/);
  });

  it("keeps working when its maker loses revenue or leaves, and says so to the team", async () => {
    const by = async (id: string) => (await row(id)).shared_by;
    const revenue = (on: boolean) => owner(`/api/sites/${siteId}/members/${adminId}`, { method: "PATCH", body: { can_see_revenue: on } });
    await revenue(true);
    const link = await make({ revenue: true }, admin);
    expect(await by(link.id)).toEqual({ name: "admin@example.com", on_team: true, sees_revenue: true });
    const shown = async () => (await visit(link.token, "stats/overview?period=today")).json.current.revenue;
    expect(await shown()).toBe(4900);
    await revenue(false);
    expect(await by(link.id)).toEqual({ name: "admin@example.com", on_team: true, sees_revenue: false });
    expect(await shown()).toBe(4900);
    // Whoever turns revenue on answers for it.
    const plain = await make({}, admin);
    await change(plain.id, { revenue: true });
    expect(await by(plain.id)).toEqual({ name: "owner@example.com", on_team: true, sees_revenue: true });
    await db.run("DELETE FROM site_members WHERE site_id = ? AND user_id = ?", [siteId, adminId]);
    expect(await by(link.id)).toEqual({ name: "admin@example.com", on_team: false, sees_revenue: false });
    expect(await shown()).toBe(4900);
    await db.run("UPDATE share_links SET created_by = 'deleted-account' WHERE id = ?", [link.id]);
    expect(await by(link.id)).toEqual({ name: null, on_team: false, sees_revenue: false });
    // None of it goes to the link.
    expect((await visit(link.token)).text).not.toContain("@example.com");
    await db.run("INSERT INTO site_members (site_id, user_id, role, can_see_revenue, created_at) VALUES (?, ?, 'admin', 0, 1)", [siteId, adminId]);
  });

  it("stops someone who guesses passwords", async () => {
    const link = await make({ password: "correct horse" });
    const guesser = client(app);
    const guess = (password: string) => guesser(`/api/share/${link.token}/unlock`, { body: { password } });
    for (let i = 0; i < 10; i++) expect((await guess(`guess number ${i}`)).status).toBe(403);
    expect((await guess("correct horse")).status).toBe(429);
    // Someone else still gets in.
    expect((await visit(link.token, "unlock", { body: { password: "correct horse" } })).status).toBe(200);
    // Neither do many addresses together: a link takes 60 wrong tries in 15 minutes.
    const { password_hash: hash } = (await db.first<{ password_hash: string }>("SELECT password_hash FROM share_links WHERE id = ?", [link.id]))!;
    for (let i = 0; i < 49; i++) await tryLinkPassword(link.id, `address ${i}`, "x".repeat(201), hash);
    expect((await visit(link.token, "unlock", { body: { password: "wrong again" } })).status).toBe(403);
    expect((await visit(link.token, "unlock", { body: { password: "correct horse" } })).status).toBe(429);
  }, 30_000);

  it("counts openings for each link, and keeps nothing about who opened it", async () => {
    const [a, b] = [await make({ name: "A" }), await make({ name: "B" })];
    expect(await row(a.id)).toMatchObject({ opens: 0, last_opened_at: null });
    const start = Date.now();
    // Loading the page's data isn't an opening.
    await visit(a.token);
    await visit(a.token, "open", { method: "POST" });
    await visit(a.token, "open", { method: "POST" });
    await visit(own, "open", { method: "POST" });
    expect((await row(a.id)).opens).toBe(2);
    expect((await row(a.id)).last_opened_at).toBeGreaterThanOrEqual(start);
    expect((await row(b.id)).opens).toBe(0);
    expect((await owner(base)).json.own.opens).toBe(1);
    expect(Object.keys((await db.first("SELECT * FROM share_opens WHERE link_id = ?", [a.id]))!).sort()).toEqual(["last_opened_at", "link_id", "opens", "site_id"]);
    // One address can't run the count up.
    const same = client(app);
    for (let i = 0; i < 35; i++) await same(`/api/share/${b.token}/open`, { method: "POST" });
    expect((await row(b.id)).opens).toBe(30);
    // The public dashboard's link starts over when it's made again.
    await owner(`/api/sites/${siteId}/share`, { body: { enabled: false } });
    expect((await visit(own)).status).toBe(404);
    expect((await visit(a.token)).status).toBe(200);
    own = (await owner(`/api/sites/${siteId}/share`, { body: { enabled: true } })).json.share_token;
    expect((await owner(base)).json.own.opens).toBe(0);
  });

  it("has a live badge only while the link shows visitor counts", async () => {
    const link = await make({ sections: ["funnels"] });
    expect(await badgeData(db, link.token)).toBeNull();
    await change(link.id, { sections: ["realtime"] });
    expect(await badgeData(db, link.token)).toMatchObject({ today: 1 });
    // It doesn't outlive the link, not even for as long as its counts are kept.
    const until = Date.now() + 5_000;
    await change(link.id, { expires_at: until });
    expect(await badgeData(db, link.token, until - 1)).not.toBeNull();
    expect(await badgeData(db, link.token, until)).toBeNull();
    expect(await badgeData(db, own)).not.toBeNull();
  });

  it("lets admins without Can see revenue make links, but not share, read or change one that shows revenue", async () => {
    const shown = await make({ name: "With revenue", revenue: true });
    const plain = await make({ name: "Plain" }, admin);
    expect(plain.url).toContain(plain.token);
    for (const body of [{ revenue: true }, { costs: true }]) {
      expect((await admin(base, { body: { name: "x", sections: ["dashboard"], ...body } })).status).toBe(403);
      expect((await change(plain.id, body, admin)).status).toBe(403);
    }
    const seen = (await admin(base)).json;
    expect(seen.links.find((l: Json) => l.id === shown.id)).toMatchObject({ name: "With revenue", hidden: true, token: null, url: null });
    expect(JSON.stringify(seen)).not.toContain(shown.token);
    for (const body of [{ new_address: true }, { name: "y" }, { revenue: false }, { active: true }, { active: false, new_address: true }, { password: null }]) {
      const r = await change(shown.id, body, admin);
      expect(r.status, JSON.stringify(body)).toBe(403);
    }
    expect((await visit(shown.token)).status).toBe(200);
    // Taking it off the web is always allowed.
    const off = await change(shown.id, { active: false }, admin);
    expect(off.status).toBe(200);
    expect(off.json.link.token).toBeNull();
    expect((await visit(shown.token)).status).toBe(404);
    // With the permission, it's all there.
    await owner(`/api/sites/${siteId}/members/${adminId}`, { method: "PATCH", body: { can_see_revenue: true } });
    expect((await change(shown.id, { active: true }, admin)).json.link.token).toBe(shown.token);
    await owner(`/api/sites/${siteId}/members/${adminId}`, { method: "PATCH", body: { can_see_revenue: false } });
  });

  it("is for admins of that website only", async () => {
    const link = await make({});
    expect((await viewer(base)).status).toBe(403);
    expect((await change(link.id, { name: "x" }, viewer)).status).toBe(403);
    expect((await client(app)(base)).status).toBe(401);
    // What a viewer gets about the website doesn't mention the links.
    expect((await viewer(`/api/sites/${siteId}`)).text).not.toMatch(new RegExp(`${link.token}|Client: Acme`));
    const second = (await owner("/api/sites", { body: { domain: "second.example" } })).json.site.id;
    expect((await owner(`/api/sites/${second}/share-links/${link.id}`, { method: "PATCH", body: { name: "x" } })).status).toBe(404);
    await owner(`/api/sites/${second}/share-links/${link.id}`, { method: "DELETE" });
    expect((await visit(link.token)).status).toBe(200);
    // A reset keeps the links. Deleting the website deletes them.
    const its = (await owner(`/api/sites/${second}/share-links`, { body: { name: "Its own", sections: ["dashboard"] } })).json.link;
    await visit(its.token, "open", { method: "POST" });
    await owner(`/api/sites/${second}/reset`, { method: "POST" });
    expect((await visit(its.token)).status).toBe(200);
    expect((await owner(`/api/sites/${second}`, { method: "DELETE" })).status).toBe(200);
    expect((await visit(its.token)).status).toBe(404);
    for (const table of ["share_links", "share_opens"]) expect(await db.first(`SELECT 1 AS found FROM ${table} WHERE site_id = ?`, [second]), table).toBeFalsy();
  });

  it("refuses what makes no sense", async () => {
    const link = await make({});
    for (const body of [{ name: " " }, { name: "x".repeat(81) }, { sections: [] }, { sections: ["nope"] }, { sections: ["recordings"] }, { sections: ["visitors"] }, { sections: ["revenue"] }, { sections: "dashboard" }, { revenue: 1 }, { active: "no" }, { expires_at: Date.now() - 1 }, { expires_at: "soon" }, { password: "short" }, { password: 12345678 }]) {
      expect((await change(link.id, body)).status, JSON.stringify(body)).toBe(400);
      expect((await owner(base, { body: { name: "n", sections: ["dashboard"], ...body } })).status, JSON.stringify(body)).toBe(400);
    }
    expect((await owner(base, { body: { sections: ["dashboard"] } })).status).toBe(400);
    expect((await owner(base, { body: { name: "n" } })).status).toBe(400);
    expect(await row(link.id)).toMatchObject({ name: "Client: Acme", sections: ["dashboard"], active: true });
  });

  it("only has the tabs with people in them on a demo instance, also for a link that was made on one", async () => {
    rt.config.demoMode = true;
    const link = await make({ sections: ["dashboard", "visitors", "health"] });
    expect((await visit(link.token)).json.sections).toEqual(["dashboard", "visitors", "health"]);
    expect((await visit(link.token, "stats/visitors?period=today")).status).toBe(200);
    const without = await make({ sections: ["dashboard"] });
    expect((await visit(without.token, "stats/visitors?period=today")).status).toBe(403);
    rt.config.demoMode = false;
    expect((await visit(link.token)).json.sections).toEqual(["dashboard"]);
    expect((await visit(link.token, "stats/visitors?period=today")).status).toBe(403);
    expect((await visit(link.token, "stats/health")).status).toBe(403);
  });

  it("keeps one link's cached answers from another, and from itself once it changed", async () => {
    const store = new Map<string, { body: string; headers: [string, string][] }>();
    const pending: Promise<unknown>[] = [];
    rt.responseCache = {
      match: async (key) => (store.has(key) ? new Response(store.get(key)!.body, { headers: store.get(key)!.headers }) : undefined),
      put: async (key, res) => void store.set(key, { body: await res.text(), headers: [...res.headers] }),
    };
    const waitUntil = rt.waitUntil;
    rt.waitUntil = (p) => void pending.push(p);
    const get = async (token: string, init: { key?: string } = {}) => {
      const r = await visit(token, "stats/overview?period=today", init);
      await Promise.all(pending);
      return r;
    };
    const withIt = await make({ name: "With", revenue: true });
    const without = await make({ name: "Without" });
    expect((await get(withIt.token)).cache).toBe("MISS");
    expect((await get(withIt.token)).cache).toBe("HIT");
    const second = await get(without.token);
    expect(second.cache).toBe("MISS");
    expect(second.json.current.revenue).toBeUndefined();
    expect((await get(own)).cache).toBe("MISS");
    // An opening doesn't empty the cache.
    await visit(withIt.token, "open", { method: "POST" });
    expect((await get(withIt.token)).cache).toBe("HIT");
    // Every change does, and a link that's gone has no cached answer.
    await change(withIt.id, { revenue: false });
    const changed = await get(withIt.token);
    expect([changed.cache, changed.json.current.revenue]).toEqual(["MISS", undefined]);
    await change(withIt.id, { sections: ["realtime"] });
    expect((await get(withIt.token)).status).toBe(403);
    await get(without.token);
    await change(without.id, { password: "correct horse" });
    expect((await get(without.token)).status).toBe(403);
    const { key } = (await visit(without.token, "unlock", { body: { password: "correct horse" } })).json;
    await get(without.token, { key });
    expect((await get(without.token, { key })).cache).toBe("HIT");
    expect((await get(without.token)).status).toBe(403);
    await change(without.id, { active: false });
    expect((await get(without.token, { key })).status).toBe(404);
    rt.responseCache = undefined;
    rt.waitUntil = waitUntil;
  });
});
