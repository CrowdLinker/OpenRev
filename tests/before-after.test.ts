import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../src/server/app";
import type { Database, Statement } from "../src/server/db/types";
import { countChange, shareChange, windowsAround } from "../src/server/lib/before-after";
import { REVENUE_FIELDS } from "../src/server/lib/revenue";
import { zonedTime } from "../src/server/lib/time";
import { noteEffect } from "../src/server/services/before-after";
import { getSite } from "../src/server/services/sites";
import { d1Db } from "./d1";
import { realPostgresDb, TEST_DATABASE_URL, testDb, testRuntime } from "./helpers";
import { pgliteDb } from "./pglite";
import { fullRuntime, rollUpAll } from "./rollup-data";

const DAY = 86_400_000;
const HOUR = 3_600_000;
const day = (d: string) => Date.parse(`${d}T00:00:00Z`);

describe("what chance allows", () => {
  it("is about 31% either way with 80 sales on both sides, and 10% with 800", () => {
    const small = countChange(80, 80, [], 4);
    expect(small.range!.map((v) => Math.round(v * 100))).toEqual([-31, 31]);
    expect(countChange(800, 800, [], 4).range!.map((v) => Math.round(v * 100))).toEqual([-10, 10]);
    expect(small.verdict).toBe("none");
  });
  it("calls it more or less only beyond that, and beyond the usual change", () => {
    expect(countChange(80, 100, [], 4).verdict).toBe("none");
    // The range is above zero, but chance does this once in 20 times.
    expect(countChange(80, 109, [], 4)).toMatchObject({ verdict: "none", change: expect.closeTo(0.3625) });
    expect(countChange(80, 120, [], 4).verdict).toBe("more");
    expect(countChange(120, 80, [], 4).verdict).toBe("less");
    // Usually it doubles or halves from week to week.
    expect(countChange(80, 120, [10, 20, 10, 20, 10, 20], 4)).toMatchObject({ verdict: "none", usual: expect.closeTo(0.95, 1) });
    expect(countChange(80, 120, [20, 20, 21, 20, 20, 21], 4).verdict).toBe("more");
    // Two changes aren't enough to call one usual.
    expect(countChange(80, 120, [10, 30, 10], 4)).toMatchObject({ verdict: "more", usual: null });
  });
  it("says when it's too few, also from and to nothing", () => {
    expect(countChange(2, 7, [], 4)).toMatchObject({ verdict: "too_little", range: null });
    expect(countChange(0, 0, [0, 0, 0, 0, 0], 4)).toMatchObject({ verdict: "too_little", change: null });
    expect(countChange(0, 40, [0, 0, 0, 0, 0], 4)).toMatchObject({ verdict: "more", change: null, range: null });
    const gone = countChange(40, 0, [], 4);
    expect(gone).toMatchObject({ verdict: "less", change: -1 });
    expect(gone.range![0]).toBe(-1);
    expect(gone.range![1]).toBeCloseTo(-0.9, 1);
  });
  it("compares shares with the limits of the page speed report", () => {
    expect(shareChange({ of: 99, conversions: 50 }, { of: 5000, conversions: 90 }, [], 4).verdict).toBe("too_little");
    expect(shareChange({ of: 1000, conversions: 2 }, { of: 1000, conversions: 6 }, [], 4).verdict).toBe("too_little");
    expect(shareChange({ of: 4000, conversions: 80 }, { of: 4000, conversions: 80 }, [], 4).range!.map((v) => Math.round(v * 100))).toEqual([-31, 31]);
    expect(shareChange({ of: 4000, conversions: 80 }, { of: 8000, conversions: 160 }, [], 4)).toMatchObject({ verdict: "none", change: 0 });
    expect(shareChange({ of: 4000, conversions: 80 }, { of: 4000, conversions: 140 }, [], 4)).toMatchObject({ verdict: "more", change: expect.closeTo(0.75) });
    expect(shareChange({ of: 200, conversions: 200 }, { of: 200, conversions: 200 }, [], 4)).toMatchObject({ verdict: "none", change: 0 });
  });
  it("says when it was already going this way", () => {
    const growing = [130, 120, 110, 100, 90, 80, 70, 60];
    expect(countChange(460, 620, growing, 4)).toMatchObject({ verdict: "more", already: true });
    expect(countChange(460, 300, growing, 4)).not.toHaveProperty("already");
    expect(countChange(400, 600, Array(8).fill(100), 4)).not.toHaveProperty("already");
  });
});

describe("the weeks", () => {
  const first = day("2026-01-05");
  const at = (note: string, now: string, since = first) => windowsAround("UTC", day(note) + 15 * HOUR, since, day(now) + 9 * HOUR);
  it("are whole, as many on both sides, without the note's day and today", () => {
    const w = at("2026-06-10", "2026-12-01");
    expect(w).toMatchObject({ state: "ready", weeks: 4, before: { from: day("2026-05-13"), to: day("2026-06-10") }, after: { from: day("2026-06-11"), to: day("2026-07-09") } });
    expect(w.history).toHaveLength(8);
    // June 17 is the seventh day after it: over on the 18th.
    expect(at("2026-06-10", "2026-06-17")).toMatchObject({ state: "too_early", lookAgain: "2026-06-18" });
    expect(at("2026-06-10", "2026-06-18")).toMatchObject({ state: "ready", weeks: 1 });
    expect(at("2026-06-10", "2026-06-10")).toMatchObject({ state: "too_early", lookAgain: "2026-06-18" });
    expect(at("2026-08-01", "2026-06-10")).toMatchObject({ state: "too_early", lookAgain: "2026-08-09" });
  });
  it("need a whole week before, without the website's first day", () => {
    expect(at("2026-01-05", "2026-06-01").state).toBe("no_before");
    expect(at("2026-01-12", "2026-06-01").state).toBe("no_before");
    expect(at("2026-01-13", "2026-06-01")).toMatchObject({ state: "ready", weeks: 1 });
    expect(at("2025-12-01", "2026-06-01").state).toBe("no_before");
    expect(windowsAround("UTC", first, null, first + 90 * DAY).state).toBe("no_before");
  });
  it("go by the calendar when the clocks change", () => {
    // New York: an hour more on November 1, 2026.
    const w = windowsAround("America/New_York", zonedTime("America/New_York", 2026, 11, 4, 23), first, zonedTime("America/New_York", 2026, 11, 12, 0));
    expect(w).toMatchObject({ state: "ready", weeks: 1 });
    expect([w.before.from, w.before.to, w.after.from, w.after.to]).toEqual([28, 35, 36, 43].map((d) => zonedTime("America/New_York", 2026, 10, d)));
    expect((w.before.to - w.before.from) / HOUR).toBe(169);
    expect((w.after.to - w.after.from) / HOUR).toBe(168);
  });
});

const DATABASES: [string, () => Promise<Database>][] = [["sqlite", testDb], ["pglite", pgliteDb], ["d1", d1Db], ...(TEST_DATABASE_URL ? ([["postgres", realPostgresDb]] as [string, () => Promise<Database>][]) : [])];

describe.each(DATABASES)("before and after a note (%s)", (_name, makeDb) => {
  let db: Database;
  let made = 0;
  const NOTE = day("2026-06-10");
  const NOW = day("2026-08-01");
  beforeAll(async () => {
    db = await makeDb();
  }, 60_000);
  afterAll(() => db.close?.());

  /** `perDay(d)`: what happened on the d-th day from the note's: visitors, of them buyers and goals. */
  async function website(perDay: (d: number) => { visitors?: number; buyers?: number; goals?: number; renewals?: number; refunds?: number }, opts: { days?: [number, number]; settings?: object } = {}) {
    const id = `effect-${++made}`;
    const rows: Statement[] = [];
    const insert = (table: string, row: Record<string, string | number | null>) =>
      rows.push({ sql: `INSERT INTO ${table} (${Object.keys(row).join(", ")}) VALUES (${Object.keys(row).map(() => "?").join(", ")})`, params: Object.values(row) });
    insert("sites", { id, domain: "shop.example", name: "Shop", timezone: "UTC", currency: "USD", settings: JSON.stringify(opts.settings ?? {}), created_at: 0 });
    const [from, to] = opts.days ?? [-60, 35];
    for (let d = from; d <= to; d++) {
      const x = perDay(d);
      const at = NOTE + d * DAY + 12 * HOUR;
      const pay = (kind: "new" | "renewal" | "refund", k: number, visitor: string | null) => {
        const key = `${id}-${d}-${kind}-${k}`;
        insert("payments", { id: key, site_id: id, provider: "stripe", transaction_id: key, type: kind, amount: 1000, currency: "USD", revenue: kind === "refund" ? -1000 : 1000, revenue_currency: "USD", ts: at, visitor_id: visitor, created_at: at });
      };
      for (let k = 0; k < (x.visitors ?? 0); k++) {
        const key = `${id}-${d}-${k}`;
        insert("sessions", { id: key, site_id: id, visitor_id: `v-${key}`, started_at: at, last_seen_at: at, channel: "Direct", is_new: 1, pageviews: 1 });
        if (k < (x.buyers ?? 0)) pay("new", k, `v-${key}`);
        if (k < (x.goals ?? 0)) insert("events", { id: `g-${key}`, site_id: id, session_id: key, visitor_id: `v-${key}`, ts: at, type: "goal", name: "signup" });
      }
      for (let k = 0; k < (x.renewals ?? 0); k++) pay("renewal", k, null);
      for (let k = 0; k < (x.refunds ?? 0); k++) pay("refund", k, null);
    }
    for (let k = 0; k < rows.length; k += 100) await db.batch(rows.slice(k, k + 100));
    return id;
  }
  const note = async (site: string, ts = NOTE + 9 * HOUR, text = "New prices") => {
    const id = `note-${++made}`;
    await db.run("INSERT INTO notes (id, site_id, ts, text, created_at) VALUES (?, ?, ?, ?, 0)", [id, site, ts, text]);
    return id;
  };
  const effect = async (site: string, id: string, opts: { revenue?: boolean; now?: number } = {}) => (await noteEffect(db, (await getSite(db, site))!, id, { revenue: opts.revenue ?? true, now: opts.now ?? NOW }))!;

  it("counts both sides, leaves the note's day out, and adds no renewals", async () => {
    const site = await website(
      (d) => (d === 0 ? { visitors: 50, buyers: 50, goals: 50, refunds: 9 } : { visitors: d < 0 ? 10 : 11, buyers: d < 0 ? 2 : 5, goals: 3, renewals: 4, refunds: d === 3 || d === 5 ? 1 : 0 }),
      { settings: { kpiGoal: "signup" } },
    );
    const e = await effect(site, await note(site));
    expect(e).toMatchObject({
      state: "ready", weeks: 4, before: { from: "2026-05-13", to: "2026-06-09" }, after: { from: "2026-06-11", to: "2026-07-08" }, note: { text: "New prices", date: "2026-06-10" },
      visitors: { before: 280, after: 308, verdict: "none", usual: 0 },
      new_sales: { before: 56, after: 140, verdict: "more", change: 1.5 },
      customers: { people_before: 56, people_after: 140, before: 0.2, verdict: "more" },
      goal: { name: "signup", people_before: 84, people_after: 84, verdict: "none" },
      new_revenue: { before: 56_000, after: 140_000 }, refunds: { before: 0, after: 2000 }, other_notes: [],
    });
    expect(e.caveat).toContain("isn't proof");
    expect(e.new_revenue).not.toHaveProperty("verdict");
    expect(e).not.toHaveProperty("estimated");
  });

  it("names the other notes in these weeks, and only those of the website", async () => {
    const site = await website(() => ({ visitors: 1 }));
    const [a, b] = [await note(site), await note(site, NOTE + 2 * DAY, "Started ads")];
    await note(site, NOTE - 40 * DAY, "Long ago");
    await note(await website(() => ({}), { days: [0, 0] }), NOTE + DAY, "Another website");
    expect((await effect(site, a)).other_notes.map((x) => [x.text, x.date])).toEqual([["Started ads", "2026-06-12"]]);
    expect((await effect(site, b)).other_notes.map((x) => x.text)).toEqual(["New prices"]);
    for (let k = 0; k < 12; k++) await note(site, NOTE + 3 * DAY + k, `More ${k}`);
    const many = await effect(site, a);
    expect([many.other_notes.length, many.other_notes_left_out]).toEqual([10, 3]);
    expect(await noteEffect(db, (await getSite(db, site))!, "note-none", { revenue: true })).toBeNull();
  });

  it("doesn't call it a rise when sales or the goal are only known since later", async () => {
    // The provider was connected, and the goal added, five days after the note.
    const site = await website((d) => ({ visitors: 20, ...(d >= 5 ? { buyers: 4, goals: 4, refunds: 1 } : {}) }), { settings: { kpiGoal: "signup" } });
    const e = await effect(site, await note(site));
    expect(e.visitors!.verdict).toBe("none");
    expect([e.new_sales, e.customers, e.goal]).toEqual([{ first: "2026-06-15" }, { first: "2026-06-15" }, { name: "signup", first: "2026-06-15" }]);
    expect(e).not.toHaveProperty("new_revenue");
    expect(e).not.toHaveProperty("refunds");
  });

  it("says when it's too early, or there's nothing before it", async () => {
    const site = await website(() => ({ visitors: 1 }), { days: [-30, 3] });
    const early = await effect(site, await note(site), { now: NOTE + 3 * DAY });
    expect(early).toMatchObject({ state: "too_early", look_again: "2026-06-18", weeks: 0 });
    expect(early).not.toHaveProperty("visitors");
    expect((await effect(site, await note(site, NOTE + 90 * DAY), { now: NOTE })).state).toBe("too_early");
    expect((await effect(site, await note(site, NOTE - 30 * DAY + 13 * HOUR))).state).toBe("no_before");
  });

  it("tells nothing about sales to who can't see revenue, and doesn't read them", async () => {
    const site = await website((d) => ({ visitors: 10, buyers: d < 0 ? 1 : 5 }));
    const id = await note(site);
    const asked: string[] = [];
    const spied = { ...db, all: (sql: string, p?: never[]) => (asked.push(sql), db.all(sql, p)), first: (sql: string, p?: never[]) => (asked.push(sql), db.first(sql, p)) } as Database;
    const e = await noteEffect(spied, (await getSite(db, site))!, id, { revenue: false, now: NOW });
    expect(asked.length).toBeGreaterThan(5);
    // The budget of a D1 request is 50.
    expect(asked.length).toBeLessThan(25);
    expect(asked.filter((sql) => /\bpayments\b/.test(sql))).toEqual([]);
    const keys = new Set<string>();
    JSON.stringify(e, (k, v) => (keys.add(k), v));
    expect(REVENUE_FIELDS.filter((f) => keys.has(f))).toEqual([]);
  });

  it("says the same once the days are only daily totals, and that visitors are estimated then", async () => {
    // Its own database: every website in it is added up.
    const [shared, own] = [db, await makeDb()];
    db = own;
    try {
      const site = await website((d) => ({ visitors: d < 0 ? 10 : 20, buyers: 2, goals: d < 0 ? 2 : 8 }), { settings: { kpiGoal: "signup" } });
      const id = await note(site);
      const before = await effect(site, id);
      await rollUpAll(await fullRuntime(own), NOW);
      const until = Number((await getSite(own, site))!.rolled_until);
      expect(until).toBeGreaterThan(NOTE + 28 * DAY);
      await own.run("UPDATE sites SET raw_from = ? WHERE id = ?", [until, site]);
      await own.run("DELETE FROM sessions WHERE site_id = ?", [site]);
      await own.run("DELETE FROM events WHERE site_id = ?", [site]);
      const { estimated, ...after } = await effect(site, id);
      expect(estimated).toBe(true);
      expect(after).toEqual(before);
      expect(after).toMatchObject({ visitors: { before: 280, after: 560, verdict: "more" }, goal: { verdict: "more" } });
    } finally {
      db = shared;
      await own.close?.();
    }
  }, 60_000);

  it("answers the same over the API and for assistants, and leaves revenue out there too", async () => {
    const app = createApp(() => rt);
    const rt = await testRuntime(db);
    const headers = { "Content-Type": "application/json" };
    const signup = await app.request("/api/auth/signup", { method: "POST", headers, body: JSON.stringify({ email: "owner@example.com", password: "supersecret" }) });
    const cookie = signup.headers.get("set-cookie")!.split(";")[0];
    const post = async (path: string, body: unknown) => (await (await app.request(path, { method: "POST", headers: { ...headers, Cookie: cookie }, body: JSON.stringify(body) })).json()) as any; // eslint-disable-line @typescript-eslint/no-explicit-any
    const site = await website((d) => ({ visitors: 10, buyers: d < 0 ? 1 : 5 }));
    const owner = (await db.first<{ id: string }>("SELECT id FROM users WHERE email = 'owner@example.com'"))!.id;
    await db.run("INSERT INTO site_members (site_id, user_id, role, can_see_revenue, created_at) VALUES (?, ?, 'owner', 1, 0)", [site, owner]);
    const id = await note(site);
    const { key } = await post(`/api/sites/${site}/keys`, { name: "k" });
    const auth = { ...headers, Authorization: `Bearer ${key}` };
    const tool = async (name: string, args = {}) => {
      const res = await app.request("/mcp", { method: "POST", headers: auth, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }) });
      const { result } = (await res.json()) as any; // eslint-disable-line @typescript-eslint/no-explicit-any
      return result.isError ? result.content[0].text : JSON.parse(result.content[0].text);
    };
    const get = async (path: string, h: Record<string, string>) => {
      const res = await app.request(path, { headers: h });
      return { status: res.status, json: (await res.json()) as any }; // eslint-disable-line @typescript-eslint/no-explicit-any
    };
    const mine = await get(`/api/sites/${site}/stats/notes/${id}/effect`, { Cookie: cookie });
    expect(mine.json).toMatchObject({ currency: "USD", state: "ready", new_sales: { before: 28, after: 140 } });
    const { currency, ...rest } = mine.json;
    expect(currency).toBe("USD");
    expect((await get(`/api/v1/notes/${id}/effect`, auth)).json.data).toEqual(rest);
    expect((await get("/api/v1/notes/none/effect", auth)).status).toBe(404);
    expect((await tool("list_notes")).notes).toEqual([{ id, ts: NOTE + 9 * HOUR, text: "New prices", url: null }]);
    expect((await tool("list_notes", { from: "2026-01-01", to: "2026-02-01" })).notes).toEqual([]);
    expect(await tool("get_note_effect", { note_id: id })).toMatchObject(rest);
    expect(await tool("get_note_effect", { note_id: "none" })).toContain("list_notes");
    await db.run("UPDATE site_members SET role = 'admin', can_see_revenue = 0 WHERE site_id = ?", [site]);
    for (const answer of [(await get(`/api/sites/${site}/stats/notes/${id}/effect`, { Cookie: cookie })).json, (await get(`/api/v1/notes/${id}/effect`, auth)).json.data, await tool("get_note_effect", { note_id: id })]) {
      expect(answer.visitors.before).toBe(280);
      for (const k of ["new_sales", "customers", "new_revenue", "refunds"]) expect(answer).not.toHaveProperty(k);
    }
  });
});
