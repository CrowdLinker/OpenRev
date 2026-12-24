import { afterEach, describe, expect, it, vi } from "vitest";
import type { Database, SqlValue } from "../src/server/db/types";
import type { Site } from "../src/server/services/sites";
import { realtime } from "../src/server/services/stats";
import { testDb } from "./helpers";
import { pgliteDb } from "./pglite";

// The realtime feed is asked for every few seconds. The conversion rates behind its buyer-intent score read 90 days of
// sessions, so they are read once an hour per process, by one request at a time.

const T0 = Date.UTC(2026, 11, 1, 12, 0, 0);
const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
let sites = 0;

/** Counts the reads of 90 days of sessions; `hold` and `fail` act on the read of the customers, which comes first. */
function watched(db: Database) {
  const state = { customers: 0, visitors: 0, fail: false, hold: null as Promise<void> | null };
  const watchedDb: Database = {
    ...db,
    async all<T>(sql: string, params?: SqlValue[]) {
      if (sql.includes("SELECT DISTINCT visitor_id FROM payments")) {
        state.customers++;
        if (state.hold) await state.hold;
        if (state.fail) throw new Error("the database is busy");
      }
      if (sql.startsWith("SELECT channel, COUNT(DISTINCT visitor_id)")) state.visitors++;
      return db.all<T>(sql, params);
    },
  };
  return { db: watchedDb, state };
}

describe.each([
  ["sqlite", testDb],
  ["pglite", pgliteDb],
] as [string, () => Promise<Database>][])("conversion rates of the realtime feed (%s)", (_name, makeDb) => {
  afterEach(() => vi.restoreAllMocks());

  /** 40 visitors from Search (8 bought), 40 from Direct (none did), 2 from Email (1 did), and one live visitor from each. */
  async function setup(opts: { payments?: boolean } = {}) {
    const raw = await makeDb();
    const site = { id: `site-rates-${++sites}` } as Site;
    const session = (id: string, visitor: string, channel: string, ts: number) =>
      raw.run("INSERT INTO sessions (id, site_id, visitor_id, started_at, last_seen_at, channel) VALUES (?, ?, ?, ?, ?, ?)", [
        `${site.id}-${id}`,
        site.id,
        visitor,
        ts,
        ts,
        channel,
      ]);
    const pay = (id: string, visitor: string | null, type = "payment") =>
      raw.run(
        `INSERT INTO payments (id, site_id, provider, transaction_id, type, amount, currency, revenue, revenue_currency, ts, visitor_id, created_at)
         VALUES (?, ?, 'api', ?, ?, 100, 'USD', 100, 'USD', ?, ?, ?)`,
        [`${site.id}-${id}`, site.id, id, type, T0 - 2 * DAY, visitor, T0],
      );
    for (let i = 0; i < 39; i++) {
      await session(`s${i}`, `search-${i}`, "Search", T0 - 3 * DAY);
      await session(`d${i}`, `direct-${i}`, "Direct", T0 - 3 * DAY);
    }
    await session("e0", "email-0", "Email", T0 - 3 * DAY);
    await session("live-s", "search-live", "Search", T0 - MINUTE);
    await session("live-d", "direct-live", "Direct", T0 - MINUTE);
    await session("live-e", "email-live", "Email", T0 - MINUTE);
    if (opts.payments !== false) {
      for (let i = 0; i < 8; i++) await pay(`p${i}`, `search-${i}`);
      // A second payment from the same customer, a refund alone, and a payment nobody is known for count for nothing.
      await pay("again", "search-0");
      await pay("refund", "direct-0", "refund");
      await pay("unknown", null);
      await pay("email", "email-0");
      // Bought, but last came by more than 90 days ago.
      await session("old", "direct-old", "Direct", T0 - 100 * DAY);
      await pay("old", "direct-old");
    }
    const { db, state } = watched(raw);
    const scores = async (now: number, revenue?: boolean) => {
      const r = await realtime(db, site, now, { revenue });
      return Object.fromEntries(r.sessions.map((s) => [String((s as unknown as { channel: string }).channel), s.buyer_score]));
    };
    return { site, db, state, scores };
  }

  it("scores each channel by the share of its visitors who bought", async () => {
    const { scores } = await setup();
    const got = await scores(T0);
    expect(got.Search).toBeCloseTo(8 / 40);
    expect(got.Direct).toBeCloseTo(0.005); // nobody bought: the floor
    expect(got.Email).toBeCloseTo(9 / 82); // under 20 visitors: the website's own rate
  });

  it("leaves out days whose visits were deleted, except those of buyers", async () => {
    const { scores, db, site } = await setup();
    await db.run("INSERT INTO sites (id, domain, name, timezone, currency, settings, created_at, raw_from) VALUES (?, 'rates.test', 'Rates', 'UTC', 'USD', '{}', 1, ?)", [site.id, T0 - 10 * DAY]);
    for (let i = 0; i < 30; i++) {
      await db.run("INSERT INTO sessions (id, site_id, visitor_id, started_at, last_seen_at, channel) VALUES (?, ?, ?, ?, ?, 'Direct')", [`${site.id}-b${i}`, site.id, `buyer-${i}`, T0 - 40 * DAY, T0 - 40 * DAY]);
      await db.run(
        `INSERT INTO payments (id, site_id, provider, transaction_id, type, amount, currency, revenue, revenue_currency, ts, visitor_id, created_at)
         VALUES (?, ?, 'api', ?, 'new', 100, 'USD', 100, 'USD', ?, ?, ?)`,
        [`${site.id}-b${i}`, site.id, `b${i}`, T0 - 40 * DAY, `buyer-${i}`, T0],
      );
    }
    expect((await scores(T0)).Direct).toBeCloseTo(0.005);
  });

  it("reads the rates once an hour", async () => {
    const { scores, state } = await setup();
    const first = await scores(T0);
    for (let i = 1; i <= 5; i++) expect(await scores(T0 + i * 5000)).toEqual(first);
    expect([state.customers, state.visitors]).toEqual([1, 1]);
  });

  it("doesn't read them while nobody is online", async () => {
    const { scores, state } = await setup();
    expect(await scores(T0 + 10 * MINUTE)).toEqual({});
    expect(state.customers).toBe(0);
  });

  it("reads them again after an hour while people are online", async () => {
    const { db, site, state } = await setup();
    await realtime(db, site, T0);
    await db.run("UPDATE sessions SET last_seen_at = ? WHERE site_id = ? AND visitor_id = 'search-live'", [T0 + 61 * MINUTE, site.id]);
    await realtime(db, site, T0 + 61 * MINUTE);
    expect([state.customers, state.visitors]).toEqual([2, 2]);
  });

  it("skips the read of every session on a website without payments", async () => {
    const { scores, state } = await setup({ payments: false });
    expect((await scores(T0)).Search).toBeCloseTo(0.005);
    expect([state.customers, state.visitors]).toEqual([1, 0]);
  });

  it("doesn't read them for someone who can't see revenue", async () => {
    const { scores, state } = await setup();
    const got = await scores(T0, false);
    expect(got.Search).toBeCloseTo(0.01);
    expect(got.Direct).toBeCloseTo(0.01);
    expect(state.customers).toBe(0);
  });

  it("lets one request read them while the others answer without waiting", async () => {
    const { scores, state } = await setup();
    let release = () => {};
    state.hold = new Promise<void>((resolve) => (release = resolve));
    const first = scores(T0);
    await vi.waitFor(() => expect(state.customers).toBe(1));
    expect((await scores(T0 + 5000)).Search).toBeCloseTo(0.01);
    expect(state.customers).toBe(1);
    // Also when the read is slow.
    expect((await scores(T0 + 3 * MINUTE)).Search).toBeCloseTo(0.01);
    expect(state.customers).toBe(1);
    release();
    expect((await first).Search).toBeCloseTo(8 / 40);
    expect((await scores(T0 + 10_000)).Search).toBeCloseTo(8 / 40);
    expect(state.customers).toBe(1);
  });

  it("still answers when the read fails, and tries again a minute later", async () => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    const { scores, state } = await setup();
    state.fail = true;
    expect((await scores(T0)).Search).toBeCloseTo(0.01);
    expect(logged).toHaveBeenCalledTimes(1);
    state.fail = false;
    await scores(T0 + 30_000);
    expect(state.customers).toBe(1);
    expect((await scores(T0 + 61_000)).Search).toBeCloseTo(8 / 40);
    expect(state.customers).toBe(2);
  });

  it("waits a minute from the failure, not from the start of a slow read", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const { scores, state } = await setup();
    let release = () => {};
    state.hold = new Promise<void>((resolve) => (release = resolve));
    state.fail = true;
    const clock = vi.spyOn(Date, "now").mockReturnValue(T0);
    const first = scores(T0);
    await vi.waitFor(() => expect(state.customers).toBe(1));
    clock.mockReturnValue(T0 + 45_000);
    release();
    await first;
    state.fail = false;
    await scores(T0 + 61_000);
    expect(state.customers).toBe(1);
    await scores(T0 + 106_000);
    expect(state.customers).toBe(2);
  });

  it("reads them again when a read never ends", async () => {
    const { db, site, scores, state } = await setup();
    state.hold = new Promise<void>(() => {});
    void scores(T0);
    await vi.waitFor(() => expect(state.customers).toBe(1));
    state.hold = null;
    await db.run("UPDATE sessions SET last_seen_at = ? WHERE site_id = ? AND visitor_id = 'search-live'", [T0 + 5 * MINUTE, site.id]);
    expect((await scores(T0 + 5 * MINUTE)).Search).toBeCloseTo(8 / 40);
    expect(state.customers).toBe(2);
  });
});
