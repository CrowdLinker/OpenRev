// Finding and opening recordings: who may, which ones a filter finds, and what's left out without revenue.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../src/server/app";
import type { Runtime } from "../src/server/context";
import type { Database } from "../src/server/db/types";
import { createSession, SESSION_COOKIE } from "../src/server/services/auth";
import { invalidateSite } from "../src/server/services/sites";
import { realPostgresDb, TEST_DATABASE_URL, testDb, testRuntime, withoutIds } from "./helpers";
import { pgliteDb } from "./pglite";

const NOW = Date.now() - 60_000;
const HOUR = 3_600_000;

describe.each([
  ["sqlite", testDb],
  ["pglite", pgliteDb],
  ...(TEST_DATABASE_URL ? [["postgres", realPostgresDb]] : []),
] as [string, () => Promise<Database>][])("recordings (%s)", (_name, makeDb) => {
  let db: Database;
  let rt: Runtime;
  let app: ReturnType<typeof createApp>;
  let files: Map<string, Uint8Array>;
  const cookies: Record<string, string> = {};
  let n = 0;

  const get = async (as: string, path: string, site = "site") => {
    const res = await app.request(`http://openrev.test/api/sites/${site}/replay/recordings${path}`, { headers: as ? { Cookie: cookies[as] } : {} });
    const text = await res.text();
    return { status: res.status, headers: res.headers, text, json: res.headers.get("content-type")?.includes("json") ? JSON.parse(text) : null };
  };
  const found = async (as: string, path: string) => {
    const res = await get(as, path);
    expect(res.status, res.text).toBe(200);
    return (res.json.recordings as { id: string }[]).map((r) => r.id).sort();
  };
  const configure = async (replay: Record<string, unknown>) => {
    await db.run("UPDATE sites SET settings = ? WHERE id = 'site'", [JSON.stringify({ replay: { enabled: true, ...replay } })]);
    invalidateSite("site");
  };
  /** A recorded visit `id` of visitor `v-id`. */
  const recorded = async (id: string, more: { site?: string; visitor?: string; at?: number; device?: string; parts?: number; rage?: number } = {}) => {
    const site = more.site ?? "site";
    const visitor = more.visitor ?? `v-${id}`;
    const at = more.at ?? NOW - HOUR;
    await db.run("INSERT INTO visitors (id, site_id, first_seen, last_seen, name, email) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING", [visitor, site, at, at, `Name ${id}`, `${id}@example.com`]);
    await db.run("INSERT INTO sessions (id, site_id, visitor_id, started_at, last_seen_at, channel, source, device) VALUES (?, ?, ?, ?, ?, 'Direct', 'Google', ?)", [`s-${id}`, site, visitor, at, at, more.device ?? "desktop"]);
    await db.run("INSERT INTO replay_recordings (id, site_id, session_id, visitor_id, started_at, last_at, entry_page, parts, rage) VALUES (?, ?, ?, ?, ?, ?, '/', ?, ?)", [id, site, `s-${id}`, visitor, at, at + 60_000, more.parts ?? 1, more.rage ?? 0]);
    files.set(`replay/${site}/${id}/1.gz`, new TextEncoder().encode(`part of ${id}`));
  };
  const event = async (id: string, type: string, name: string | null, path: string, at = NOW - HOUR) => {
    await db.run("INSERT INTO events (id, site_id, session_id, visitor_id, ts, type, name, path) VALUES (?, 'site', ?, ?, ?, ?, ?, ?)", [`e-${++n}`, `s-${id}`, `v-${id}`, at + n, type, name, path]);
    if (type === "goal") await db.run("UPDATE sessions SET goals = goals + 1 WHERE id = ?", [`s-${id}`]);
  };
  const pay = (id: string, at = NOW - HOUR / 2) =>
    db.run(
      `INSERT INTO payments (id, site_id, provider, transaction_id, type, amount, currency, revenue, revenue_currency, ts, visitor_id, last_session_id, created_at)
       VALUES (?, 'site', 'stripe', ?, 'new', 4900, 'USD', 4900, 'USD', ?, ?, ?, ?)`,
      [`p-${id}`, `tx-${id}`, at, `v-${id}`, `s-${id}`, at],
    );

  beforeEach(async () => {
    db = await makeDb();
    rt = await testRuntime(db);
    files = new Map();
    rt.replay = { store: { put: async (k, v) => void files.set(k, v), get: async (k) => files.get(k) ?? null, delete: async (keys) => keys.forEach((k) => files.delete(k)) }, kind: "folder", prefix: "" };
    app = createApp(() => rt);
    for (const site of ["site", "other"]) await db.run("INSERT INTO sites (id, domain, name, created_at) VALUES (?, ?, 'Example', ?)", [site, `${site}.example.com`, NOW - 90 * 24 * HOUR]);
    await configure({});
    for (const [user, role, revenue] of [
      ["owner", "owner", 1],
      ["blind", "admin", 0],
      ["viewer", "viewer", 1],
      ["stranger", null, 0],
    ] as const) {
      await db.run("INSERT INTO users (id, email, password_hash, created_at) VALUES (?, ?, 'x', ?)", [user, `${user}@team.example`, NOW]);
      if (role) await db.run("INSERT INTO site_members (site_id, user_id, role, can_see_revenue, created_at) VALUES ('site', ?, ?, ?, ?)", [user, role, revenue, NOW]);
      const session = (await createSession(db, user)) as string | { token: string };
      cookies[user] = `${SESSION_COOKIE}=${typeof session === "string" ? session : session.token}`;
    }
  });
  afterEach(async () => {
    invalidateSite("site");
    await db.close?.();
  });

  it("shows recordings to owners and admins, to viewers only when they're let, and to nobody else", async () => {
    await recorded("a");
    for (const path of ["", "/a", "/a/parts/1"]) {
      for (const [who, status] of [["owner", 200], ["blind", 200], ["viewer", 403], ["stranger", 404], ["", 401]] as const) {
        expect([path, who, (await get(who, path)).status]).toEqual([path, who, status]);
      }
    }
    await configure({ viewers: true });
    expect((await get("viewer", "/a/parts/1")).status).toBe(200);
    // Watching isn't deleting.
    expect((await get("viewer", "/a")).json.canDelete).toBe(false);
    const del = await app.request("http://openrev.test/api/sites/site/replay/recordings/a", { method: "DELETE", headers: { Cookie: cookies.viewer } });
    expect(del.status).toBe(403);
  });

  it("doesn't answer a picture, style or font that a recording asks for with the watcher's sign-in", async () => {
    await recorded("a");
    const ask = async (dest: string) => (await app.request("http://openrev.test/api/sites/site/replay/recordings", { headers: { Cookie: cookies.owner, ...(dest ? { "Sec-Fetch-Dest": dest } : {}) } })).status;
    for (const dest of ["image", "style", "font", "iframe", "script", "video"]) expect([dest, await ask(dest)]).toEqual([dest, 403]);
    for (const dest of ["empty", "document", ""]) expect([dest, await ask(dest)]).toEqual([dest, 200]);
    // Icons are pictures, and public.
    expect((await app.request("http://openrev.test/api/favicon/x", { headers: { "Sec-Fetch-Dest": "image" } })).status).toBe(204);
  });

  it("never gives one website's recording to another's members", async () => {
    await recorded("theirs", { site: "other" });
    expect((await get("owner", "/theirs")).status).toBe(404);
    expect((await get("owner", "/theirs/parts/1")).status).toBe(404);
    expect((await get("owner", "?visitor=v-theirs")).json.recordings).toEqual([]);
    expect((await get("owner", "", "other")).status).toBe(404);
  });

  it("sends a part as a file that a browser never shows as a page, and nothing in between keeps", async () => {
    await recorded("a");
    const res = await get("owner", "/a/parts/1");
    expect(res.text).toBe("part of a");
    expect(Object.fromEntries(["content-type", "content-disposition", "content-security-policy", "x-content-type-options", "cache-control"].map((h) => [h, res.headers.get(h)]))).toEqual({
      "content-type": "application/octet-stream",
      "content-disposition": "attachment",
      "content-security-policy": "default-src 'none'; sandbox",
      "x-content-type-options": "nosniff",
      "cache-control": "no-store",
    });
    for (const part of ["0", "2", "-1", "1.5", "x", "..%2f..%2fother"]) expect([part, (await get("owner", `/a/parts/${part}`)).status]).toEqual([part, 404]);
    await db.run("UPDATE replay_recordings SET deleted_at = ? WHERE id = 'a'", [NOW]);
    expect((await get("owner", "/a/parts/1")).status).toBe(404);
    expect((await get("owner", "/a")).status).toBe(404);
  });

  it("finds the visits that paid, left at the checkout, reached a goal or had trouble", async () => {
    for (const id of ["buyer", "left", "goal", "angry", "plain"]) await recorded(id, { rage: id === "angry" ? 2 : 0, device: id === "plain" ? "mobile" : "desktop" });
    await recorded("empty", { parts: 0 });
    await recorded("old", { at: NOW - 200 * 24 * HOUR });
    await event("buyer", "pageview", null, "/checkout");
    await event("left", "pageview", null, "/checkout/pay");
    await event("goal", "goal", "signup", "/");
    await event("goal", "pageview", null, "/pricing");
    await pay("buyer");
    expect(await found("owner", "")).toEqual(["angry", "buyer", "goal", "left", "plain"]);
    expect(await found("owner", "?show=paid")).toEqual(["buyer"]);
    expect(await found("owner", "?show=left")).toEqual(["left"]);
    expect(await found("owner", "?show=checkout")).toEqual(["buyer", "left"]);
    expect(await found("owner", "?show=goal")).toEqual(["goal"]);
    expect(await found("owner", "?show=trouble")).toEqual(["angry"]);
    expect(await found("owner", "?goal=signup")).toEqual(["goal"]);
    expect(await found("owner", "?page=/pricing")).toEqual(["goal"]);
    expect(await found("owner", "?on=mobile")).toEqual(["plain"]);
    expect(await found("owner", "?visitor=v-old")).toEqual(["old"]);
    expect(await found("owner", "?payment=p-buyer")).toEqual(["buyer"]);
    expect(await found("owner", `?filters=${encodeURIComponent(JSON.stringify([{ dim: "device", op: "is", values: ["mobile"] }]))}`)).toEqual(["plain"]);
    const [buyer] = (await get("owner", "?show=paid")).json.recordings;
    expect(buyer).toMatchObject({ visitor_name: "Name buyer", source: "Google", paid: 1 });
    expect(Number(buyer.revenue)).toBe(4900);
  });

  it("finds who reached a funnel step, and who got no further", async () => {
    await db.run("INSERT INTO funnels (id, site_id, name, steps, created_at) VALUES ('f', 'site', 'Buy', ?, ?)", [
      JSON.stringify([{ type: "page", value: "/pricing" }, { type: "goal", value: "signup" }, { type: "payment" }]),
      NOW,
    ]);
    for (const id of ["one", "two", "three"]) {
      await recorded(id);
      await event(id, "pageview", null, "/pricing");
    }
    await event("two", "goal", "signup", "/");
    await event("three", "goal", "signup", "/");
    await pay("three", NOW);
    expect(await found("owner", "?funnel=f&step=0")).toEqual(["one", "three", "two"]);
    expect(await found("owner", "?funnel=f&step=0&left=1")).toEqual(["one"]);
    expect(await found("owner", "?funnel=f&step=1&left=1")).toEqual(["two"]);
    expect(await found("owner", "?funnel=f&step=2")).toEqual(["three"]);
    // More than D1 takes in one query.
    const filters = encodeURIComponent(JSON.stringify(["country", "browser", "os", "source", "device"].map((dim) => ({ dim, op: "is", values: Array.from({ length: 20 }, (_, n) => `v${n}`) }))));
    const many = await get("owner", `?funnel=f&step=2&filters=${filters}`);
    expect([many.status, JSON.stringify(many)]).toEqual([400, expect.stringContaining("Too many filters")]);
    expect((await get("owner", "?funnel=f&step=2&left=1")).status).toBe(400);
    expect((await get("owner", "?funnel=nope&step=0")).status).toBe(404);
    // Who stopped before paying says who paid.
    expect((await get("blind", "?funnel=f&step=1&left=1")).status).toBe(400);
    expect((await get("blind", "?funnel=f&step=2")).status).toBe(400);
    expect(await found("blind", "?funnel=f&step=0&left=1")).toEqual(["one"]);
  });

  it("doesn't tell who paid to people who can't see revenue", async () => {
    await recorded("buyer");
    await event("buyer", "pageview", null, "/checkout");
    await pay("buyer");
    for (const path of ["?show=paid", "?show=left", "?payment=p-buyer"]) expect([path, (await get("blind", path)).status]).toEqual([path, 403]);
    const list = await get("blind", "");
    const one = await get("blind", "/buyer");
    expect(list.json.recordings).toHaveLength(1);
    for (const text of [list.text, one.text]) expect(withoutIds(text)).not.toMatch(/"paid"|"revenue"|\b4900\b|stripe/);
    expect((await get("owner", "/buyer")).json).toMatchObject({ payments: [{ provider: "stripe" }], recording: { visitor_name: "Name buyer" }, canDelete: true });
  });

  it("lists the visitor's other recordings, and thirty at a time", async () => {
    for (let i = 0; i < 32; i++) await recorded(`r${i}`, { at: NOW - i * 60_000, visitor: i < 2 ? "same" : undefined });
    const first = await get("owner", "");
    expect(first.json.recordings).toHaveLength(30);
    expect(first.json.more).toBe(true);
    const second = await get("owner", "?offset=30");
    expect([second.json.recordings.length, second.json.more]).toEqual([2, false]);
    const all = await get("owner", "?limit=200");
    expect([all.json.recordings.length, all.json.more]).toEqual([32, false]);
    expect((await get("owner", "?offset=100001")).json).toMatchObject({ recordings: [], more: false });
    expect((await get("owner", "/r0")).json.others.map((o: { id: string }) => o.id)).toEqual(["r1"]);
  });
});
