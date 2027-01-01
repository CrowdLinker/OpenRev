import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { PHONE_RIGHTS, type PhoneRight } from "../src/shared/phone-rights";
import { createApp } from "../src/server/app";
import type { Runtime } from "../src/server/context";
import type { Database } from "../src/server/db/types";
import { startOfLocalDay } from "../src/server/lib/time";
import { createApiKey, createPairing } from "../src/server/services/auth";
import { pictureRules } from "../src/server/services/heat-pictures";
import { getSite, invalidateSite } from "../src/server/services/sites";
import { sharedD1 } from "./d1";
import { realPostgresDb, TEST_DATABASE_URL, testDb, testRuntime, withoutIds } from "./helpers";
import { pgliteDb } from "./pglite";

// Recordings and heatmap pictures for the phone apps: only a phone that was allowed to, of a person who may watch now.

type Json = any; // eslint-disable-line @typescript-eslint/no-explicit-any

const HOUR = 3_600_000;
const BUY = "#plans>a:nth-of-type(1)@1.0/4.2";
const DB: [string, () => Promise<Database>][] = [["sqlite", testDb], ["pglite", pgliteDb], ["d1", sharedD1()], ...(TEST_DATABASE_URL ? ([["postgres", realPostgresDb]] as [string, () => Promise<Database>][]) : [])];

describe.each(DB)("recordings and heatmaps on a phone (%s)", (_name, makeDb) => {
  let db: Database;
  let rt: Runtime;
  let app: ReturnType<typeof createApp>;
  let files: Map<string, Uint8Array>;
  let phone: Record<string, string>;
  const NOW = Date.now() - 60_000;

  const call = async (key: string, path: string, site = "one") => {
    const res = await app.request(`http://openrev.test/api/v1${path}${path.includes("?") ? "&" : "?"}websiteId=${site}`, { headers: { Authorization: `Bearer ${key}` } });
    const text = await res.text();
    return { status: res.status, headers: res.headers, text, json: (res.headers.get("content-type")?.includes("json") ? JSON.parse(text) : null) as Json };
  };
  const pair = async (user: string, rights: PhoneRight[]) => {
    const { code } = await createPairing(db, user, rights);
    const res = await app.request("http://openrev.test/api/v1/pair", { method: "POST", body: JSON.stringify({ code, device: "Phone" }), headers: { "Content-Type": "application/json" } });
    return ((await res.json()) as Json).data.token as string;
  };
  const configure = async (replay: Record<string, unknown> = {}) => {
    await db.run("UPDATE sites SET settings = ? WHERE id = 'one'", [JSON.stringify({ replay: { enabled: true, heatmaps: true, ...replay } })]);
    invalidateSite("one");
  };
  const ids = async (query: string, who = "ann") => {
    const res = await call(phone[who], `/recordings${query}`);
    expect(res.status, res.text).toBe(200);
    return res.json.data.map((r: Json) => r.id) as string[];
  };
  /** A recorded visit, `hours` ago. */
  const recorded = async (id: string, hours: number, { site = "one", visitor = `v-${id}`, device = "mobile", errors = 0, rage = 0, page = "/" } = {}) => {
    const at = NOW - hours * HOUR;
    await db.run("INSERT INTO visitors (id, site_id, first_seen, last_seen, name, email) VALUES (?, ?, ?, ?, 'Jane Doe', 'jane@example.com') ON CONFLICT DO NOTHING", [visitor, site, at, at]);
    await db.run("INSERT INTO sessions (id, site_id, visitor_id, started_at, last_seen_at, channel, source, device) VALUES (?, ?, ?, ?, ?, 'Direct', 'Google', ?)", [`s-${id}`, site, visitor, at, at, device]);
    await db.run("INSERT INTO events (id, site_id, session_id, visitor_id, ts, type, path) VALUES (?, ?, ?, ?, ?, 'pageview', ?)", [`e-${id}`, site, `s-${id}`, visitor, at, page]);
    await db.run("INSERT INTO replay_recordings (id, site_id, session_id, visitor_id, started_at, last_at, entry_page, parts, rage, errors, bytes, pages) VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, ?, 2000, 1)", [id, site, `s-${id}`, visitor, at, at + 60_000, page, rage, errors]);
    files.set(`replay/${site}/${id}/1.gz`, new TextEncoder().encode(`part of ${id}`));
  };
  const pay = (id: string, hours: number) =>
    db.run(
      `INSERT INTO payments (id, site_id, provider, transaction_id, type, amount, currency, revenue, revenue_currency, ts, visitor_id, last_session_id, description, created_at)
       VALUES (?, 'one', 'stripe', ?, 'new', 4900, 'USD', 4900, 'USD', ?, ?, ?, 'Plan for Jane Doe', 0)`,
      [`p-${id}`, `tx-${id}`, NOW - hours * HOUR, `v-${id}`, `s-${id}`],
    );
  /** What heatmaps counted today. */
  const heat = async (device: string, views: number, path = "/") => {
    for (const [kind, target, others] of [["view", "", views], ["click", BUY, 3]]) {
      await db.run("INSERT INTO heat_totals (site_id, day, path, device, kind, target, buyers, others) VALUES ('one', ?, ?, ?, ?, ?, 1, ?)", [startOfLocalDay("UTC", Date.now()), path, device, kind, target, others]);
    }
  };

  beforeEach(async () => {
    await db?.close?.();
    db = await makeDb();
    rt = await testRuntime(db);
    files = new Map();
    rt.replay = { store: { put: async (k, v) => void files.set(k, v), get: async (k) => files.get(k) ?? null, delete: async (keys) => keys.forEach((k) => files.delete(k)) }, kind: "folder", prefix: "" };
    app = createApp(() => rt);
    for (const site of ["one", "two"]) {
      await db.run("INSERT INTO sites (id, domain, name, timezone, currency, settings, created_at) VALUES (?, ?, 'One', 'UTC', 'USD', '{}', 0)", [site, `${site}.com`]);
      invalidateSite(site);
    }
    await configure();
    phone = {};
    // eve is an admin without revenue, vic only looks, and zed belongs to the other website.
    for (const [who, role, site, revenue] of [["ann", "owner", "one", 1], ["eve", "admin", "one", 0], ["vic", "viewer", "one", 1], ["zed", "owner", "two", 1]] as const) {
      await db.run("INSERT INTO users (id, email, name, password_hash, created_at) VALUES (?, ?, ?, 'x', 0)", [who, `${who}@example.com`, who]);
      await db.run("INSERT INTO site_members (site_id, user_id, role, can_see_revenue, created_at) VALUES (?, ?, ?, ?, 0)", [site, who, role, revenue]);
      phone[who] = await pair(who, ["recordings"]);
    }
  });
  afterAll(async () => db?.close?.());

  const picture = async (id = "pic") => {
    await db.run("INSERT INTO heat_pictures (id, site_id, path, device, rules, session_id, visitor_id, asked_at, taken_at) VALUES (?, 'one', '/', 'mobile', ?, 's-a', 'v-a', ?, ?)", [id, await pictureRules((await getSite(db, "one"))!), NOW, NOW]);
    files.set(`heat/one/${id}.gz`, new TextEncoder().encode("a page"));
  };
  const ALL = ["/recordings", "/recordings/a", "/recordings/a/parts/1", "/heatmaps/page?path=/", "/heatmaps/pictures/pic"];

  it("lets in only a phone with this right, whose person may watch now", async () => {
    await recorded("a", 1);
    await picture();
    const others = {
      "a token made by hand": (await createApiKey(db, { userId: "ann", siteId: null, name: "Token" })).key,
      "a website's key": (await createApiKey(db, { userId: "ann", siteId: "one", name: "Key" })).key,
      "a phone without a box": await pair("ann", []),
      "a phone with every other box": await pair("ann", (Object.keys(PHONE_RIGHTS) as PhoneRight[]).filter((right) => right !== "recordings")),
    };
    const statuses = async (key: string) => Promise.all(ALL.map(async (path) => (await call(key, path)).status));
    for (const [what, key] of Object.entries(others)) {
      expect([what, await statuses(key)]).toEqual([what, [403, 403, 403, 403, 403]]);
      expect((await call(key, "/recordings")).json.error.message).toContain(PHONE_RIGHTS.recordings.label);
      // What keys could read before, they still can.
      expect((await call(key, "/heatmaps")).status).toBe(200);
    }
    expect(await statuses(phone.ann)).toEqual([200, 200, 200, 200, 200]);
    expect(await statuses(phone.eve)).toEqual([200, 200, 200, 200, 200]);
    expect((await statuses(phone.zed)).every((status) => status === 403 || status === 404)).toBe(true);

    // A viewer, until the owner lets them, and not any more after that.
    expect(await statuses(phone.vic)).toEqual([403, 403, 403, 403, 403]);
    expect((await call(phone.vic, "/recordings")).json.error.message).toMatch(/^Only owners and admins/);
    await configure({ viewers: true });
    expect(await statuses(phone.vic)).toEqual([200, 200, 200, 200, 200]);
    await configure();
    expect(await statuses(phone.vic)).toEqual([403, 403, 403, 403, 403]);
    // Someone who left the team.
    await db.run("DELETE FROM site_members WHERE user_id = 'eve'");
    expect((await statuses(phone.eve)).every((status) => status === 403 || status === 404)).toBe(true);
    // The dashboard's own addresses stay closed to a phone too.
    for (const path of ["/replay/recordings", "/replay/recordings/a/parts/1", "/heatmaps/pictures/pic"]) {
      expect((await app.request(`http://openrev.test/api/sites/one${path}`, { headers: { Authorization: `Bearer ${phone.ann}` } })).status).toBeGreaterThanOrEqual(400);
    }
  });

  it("lists the newest first, and finds what a phone asks for", async () => {
    await recorded("a", 1, { page: "/pricing" });
    await recorded("b", 2, { errors: 2 });
    await recorded("c", 3, { device: "desktop", rage: 1 });
    await recorded("old", 24 * 20);
    await recorded("else", 1, { site: "two" });
    await pay("b", 1.9);
    expect(await ids("")).toEqual(["a", "b", "c"]);
    expect(await ids("?period=30d")).toEqual(["a", "b", "c", "old"]);
    expect(await ids("?page=/pricing")).toEqual(["a"]);
    expect(await ids("?device=mobile")).toEqual(["a", "b"]);
    expect(await ids("?show=paid")).toEqual(["b"]);
    expect(await ids("?show=errors")).toEqual(["b"]);
    expect(await ids("?show=trouble")).toEqual(["b", "c"]);
    expect(await ids("?payment=p-b")).toEqual(["b"]);
    // One visitor's, whenever they were.
    expect(await ids("?visitor=v-old")).toEqual(["old"]);
    expect(await ids("?device=")).toEqual(["a", "b", "c"]);

    const first = (await call(phone.ann, "/recordings?limit=2")).json;
    expect([first.data.map((r: Json) => r.id), first.more, first.on, first.currency]).toEqual([["a", "b"], true, true, "USD"]);
    const rest = (await call(phone.ann, "/recordings?limit=2&offset=2")).json;
    expect([rest.data.map((r: Json) => r.id), rest.more]).toEqual([["c"], false]);
    for (const odd of ["limit=-5", "limit=x", "limit=1e9", "offset=-1", "offset=x"]) expect([odd, (await ids(`?${odd}`)).length]).toEqual([odd, 3]);
    for (const wrong of ["show=everything", "device=watch"]) expect([wrong, (await call(phone.ann, `/recordings?${wrong}`)).status]).toEqual([wrong, 400]);

    await configure({ enabled: false });
    expect((await call(phone.ann, "/recordings")).json).toMatchObject({ on: false, data: [{ id: "a" }, { id: "b" }, { id: "c" }] });
  });

  it("says what was recorded, without names and email addresses", async () => {
    await recorded("a", 1, { visitor: "v-b", page: "/pricing" });
    await recorded("b", 2, { errors: 2, rage: 1 });
    await pay("b", 1.9);
    const list = await call(phone.ann, "/recordings");
    const row = {
      ...{ id: "b", started_at: NOW - 2 * HOUR, ended_at: NOW - 2 * HOUR + 60_000, entry_page: "/", parts: 1, bytes: 2000, pages: 1, clicks: 0, errors: 2, rage_clicks: 1, dead_clicks: 0, goals: 0 },
      ...{ checkout: false, paid: true, revenue: 4900, visitor_id: "v-b", source: "Google", channel: "Direct", country: null, city: null, device: "mobile", browser: null, os: null },
    };
    expect(list.json.data[1]).toEqual(row);
    const one = await call(phone.ann, "/recordings/b");
    const { revenue, ...same } = row;
    expect(one.json.data).toEqual({
      recording: same,
      events: [{ ts: NOW - 2 * HOUR, type: "pageview", name: null, path: "/" }],
      payments: [{ ts: NOW - 1.9 * HOUR, type: "new", revenue }],
      others: [{ id: "a", started_at: NOW - HOUR, ended_at: NOW - HOUR + 60_000, pages: 1 }],
    });
    for (const { text, headers } of [list, one]) {
      expect(text).not.toMatch(/jane/i);
      expect(headers.get("cache-control")).toBe("no-store");
    }
    expect((await call(phone.ann, "/recordings/nothing")).status).toBe(404);
    // Nor in a page's address, a goal or a link.
    await recorded("c", 1, { page: "/unsubscribe/anna@example.org" });
    for (const [i, type, name] of [[1, "goal", "anna@example.org"], [2, "outbound", "mailto:anna%40example.org"]] as const) {
      await db.run("INSERT INTO events (id, site_id, session_id, visitor_id, ts, type, name, path) VALUES (?, 'one', 's-c', 'v-c', ?, ?, ?, '/')", [`more-${i}`, NOW - HOUR + i, type, name]);
    }
    const [listed, opened] = [await call(phone.ann, "/recordings?visitor=v-c"), await call(phone.ann, "/recordings/c")];
    expect([listed.json.data[0].entry_page, opened.json.data.recording.entry_page, ...opened.json.data.events.map((e: Json) => e.path)]).toEqual([...Array(3).fill("/unsubscribe/[email]"), "/", "/"]);
    for (const { text } of [listed, opened]) expect(text).not.toMatch(/anna|example\.org/);
  });

  it("tells nobody who paid who can't see revenue", async () => {
    await recorded("b", 2);
    await pay("b", 1.9);
    await heat("mobile", 60);
    const texts = [];
    for (const path of ["/recordings", "/recordings/b", "/heatmaps/page?path=/"]) {
      const res = await call(phone.eve, path);
      expect([path, res.status]).toEqual([path, 200]);
      texts.push(res.text);
    }
    expect(withoutIds(texts.join())).not.toMatch(/"(paid|revenue|buyers|others":\d)|\b4900\b/);
    expect(JSON.parse(texts[2]).data.page_views).toEqual({ all: 61 });
    for (const query of ["show=paid", "show=left", "payment=p-b"]) expect([query, (await call(phone.eve, `/recordings?${query}`)).status]).toEqual([query, 403]);
  });

  it("gives parts and pictures as files that nothing shows as a page", async () => {
    await recorded("a", 1);
    await recorded("else", 1, { site: "two" });
    await picture();
    for (const [path, body] of [["/recordings/a/parts/1", "part of a"], ["/heatmaps/pictures/pic", "a page"]]) {
      const res = await call(phone.ann, path);
      expect([res.status, res.text]).toEqual([200, body]);
      expect(["content-type", "content-disposition", "content-security-policy", "x-content-type-options", "cache-control"].map((h) => res.headers.get(h))).toEqual(["application/octet-stream", "attachment", "default-src 'none'; sandbox", "nosniff", "no-store"]);
    }
    for (const path of ["/recordings/a/parts/0", "/recordings/a/parts/2", "/recordings/a/parts/x", "/recordings/else", "/recordings/else/parts/1", "/heatmaps/pictures/other"]) expect([path, (await call(phone.ann, path)).status]).toEqual([path, 404]);
    await db.run("UPDATE replay_recordings SET deleted_at = 1 WHERE id = 'a'");
    for (const path of ["/recordings/a", "/recordings/a/parts/1"]) expect([path, (await call(phone.ann, path)).status]).toEqual([path, 404]);
    expect(await ids("")).toEqual([]);
  });

  it("starts heatmaps with phones, or else with the device that has the most page views", async () => {
    await picture();
    await heat("mobile", 60);
    await heat("desktop", 500);
    const page = async (query: string) => (await call(phone.ann, `/heatmaps/page?${query}`)).json.data;
    const mobile = await page("path=/");
    expect(mobile).toMatchObject({ on: true, path: "/", device: "mobile", few: false, page_views: { all: 61, buyers: 1 }, devices: { mobile: 61, desktop: 501, tablet: 0 }, picture: { id: "pic" } });
    expect(mobile.places).toEqual([expect.objectContaining({ kind: "click", target: BUY })]);
    expect(mobile).not.toHaveProperty("message");
    expect(await page("path=/&device=desktop")).toMatchObject({ device: "desktop", page_views: { all: 501 }, picture: null });
    await heat("desktop", 5, "/big");
    await heat("tablet", 9, "/big");
    expect(await page("path=/big")).toMatchObject({ device: "tablet", few: true });
    expect(await page("path=/nobody")).toMatchObject({ device: "mobile", page_views: { all: 0 }, picture: null });
    await configure({ heatmaps: false });
    expect(await page("path=/")).toMatchObject({ on: false, message: expect.stringContaining("off"), page_views: { all: 61 } });
  });

  it("lists pages without the email addresses in them, and finds each by its id", async () => {
    await heat("mobile", 60, "/unsubscribe/anna@example.org");
    await heat("mobile", 20, "/unsubscribe/bob%40example.org");
    await heat("desktop", 5, "/pricing");
    const list = async (who = "ann") => (await call(phone[who], "/heatmaps")).json.data.pages as Json[];
    const pages = await list();
    expect(pages.map(({ path, page_views, few }) => [path, page_views, few])).toEqual([["/unsubscribe/[email]", 61, false], ["/unsubscribe/[email]", 21, true], ["/pricing", 6, true]]);
    expect(new Set(pages.map((p) => p.id)).size).toBe(3);
    for (const { id } of pages) expect(id).toMatch(/^[\w-]{30,}$/);
    // The same rows when it's loaded again, also for somebody else.
    expect((await list("eve")).map((p) => p.id)).toEqual(pages.map((p) => p.id));
    const answers = await Promise.all(pages.map((p) => call(phone.ann, `/heatmaps/page?page=${p.id}`)));
    expect(answers.map(({ json }) => [json.data.path, json.data.device, json.data.page_views.all])).toEqual([["/unsubscribe/[email]", "mobile", 61], ["/unsubscribe/[email]", "mobile", 21], ["/pricing", "desktop", 6]]);
    const totals = await call(phone.ann, "/heatmaps?path=/unsubscribe/anna@example.org&device=mobile");
    expect(totals.json.data).toMatchObject({ path: "/unsubscribe/[email]", page_views: { all: 61 } });
    for (const { text } of [await call(phone.ann, "/heatmaps"), totals, ...answers]) expect(text).not.toMatch(/anna|bob|example\.org/);

    // The visits to one of them are found by it too.
    await recorded("a", 1, { page: "/unsubscribe/anna@example.org" });
    await recorded("b", 1, { page: "/unsubscribe/bob%40example.org" });
    await recorded("c", 1, { page: "/pricing" });
    expect(await Promise.all(pages.map((p) => ids(`?page=${p.id}`)))).toEqual([["a"], ["b"], ["c"]]);
    expect(await ids("?page=nothing")).toEqual([]);

    // Only from here, and only for this website.
    const { id } = pages[0];
    await db.run("INSERT INTO site_members (site_id, user_id, role, can_see_revenue, created_at) VALUES ('two', 'ann', 'owner', 1, 0)");
    for (const [wrong, site] of [[id, "two"], [`${id[0] === "A" ? "B" : "A"}${id.slice(1)}`, "one"], ["x", "one"], ["%00", "one"], ["/pricing", "one"]]) expect([wrong, (await call(phone.ann, `/heatmaps/page?page=${wrong}`, site)).status]).toEqual([wrong, 404]);
    // An app that only knows the addresses hears why there's nothing.
    const old = await call(phone.ann, "/heatmaps/page?path=/unsubscribe/[email]");
    expect([old.status, old.json.error.message]).toEqual([400, expect.stringContaining("Update the app")]);

    // Everyone else gets the addresses, as before.
    const { key } = await createApiKey(db, { userId: "ann", siteId: "one", name: "Key" });
    expect((await call(key, "/heatmaps")).json.data.pages[0]).toEqual({ path: "/unsubscribe/anna@example.org", page_views: 61, few: false });
  });

  it("says no email address in the address it was asked for", async () => {
    const page = async (query: string) => (await call(phone.ann, `/heatmaps/page?${query}`)).json.data;
    expect((await page("path=/unsubscribe/anna%40example.org")).path).toBe("/unsubscribe/[email]");
    for (const wrong of ["", "path=", "path=/&device=watch"]) expect([wrong, (await call(phone.ann, `/heatmaps/page?${wrong}`)).status]).toEqual([wrong, 400]);
  });
});
