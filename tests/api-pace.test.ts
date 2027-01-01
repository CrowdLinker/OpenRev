import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../src/server/app";
import { sha256Hex } from "../src/server/lib/crypto";
import { DatabaseBusyError, type Database } from "../src/server/db/types";
import { createPace } from "../src/shared/pace";
import { testRuntime } from "./helpers";

// The REST API and the MCP server have clients that don't rest between their reports. D1 allows about 5 seconds of work
// in any 10 and then refuses everything, visits too. So on a busy website reports share one pace (lib/report-pace.ts).

const START = Date.UTC(2026, 5, 10, 12);

describe("Reports of a busy website through the API", () => {
  /** Hashes of keys that are being worked out. */
  let hashing = 0;
  beforeEach(() => {
    const digest = crypto.subtle.digest.bind(crypto.subtle);
    vi.spyOn(crypto.subtle, "digest").mockImplementation(async (...args) => {
      hashing++;
      try {
        return await digest(...args);
      } finally {
        hashing--;
      }
    });
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  /**
   * An app on a database that works like D1: one query at a time, each `ms` long when it reads visits or payments.
   * `ran` says when it worked, `sent` how many queries it had at most.
   */
  async function slowApp({ ms = 1000, rawDays = 9 as number | null, d1 = true } = {}) {
    const rt = await testRuntime();
    const { db } = rt;
    await db.run("INSERT INTO users (id, email, name, password_hash, is_admin, created_at) VALUES ('u', 'owner@example.com', 'Owner', 'x', 0, ?)", [START]);
    await db.run("INSERT INTO sites (id, domain, name, timezone, currency, settings, raw_days, created_at) VALUES ('s', 'example.com', 'Example', 'UTC', 'USD', '{}', ?, ?)", [rawDays, START]);
    await db.run("INSERT INTO site_members (site_id, user_id, role, created_at) VALUES ('s', 'u', 'owner', ?)", [START]);
    const key = `or_${"a".repeat(48)}`;
    await db.run("INSERT INTO api_keys (id, site_id, user_id, name, key_hash, prefix, created_at) VALUES ('k', 's', 'u', 'k', ?, 'or_', ?)", [await sha256Hex(key), START]);

    vi.useFakeTimers({ now: START, toFake: ["setTimeout", "Date"] });
    const ran: { from: number; to: number }[] = [];
    let last: Promise<unknown> = Promise.resolve();
    let waiting = 0;
    let most = 0;
    let refuse = false;
    /** Each request has its own, as on Workers: `busyMs` is what that request asked for. */
    const connection = (): Database => {
      let busy = 0;
      const slow =
        <R>(query: (sql: string, params?: never) => Promise<R>) =>
        (sql: string, params?: never): Promise<R> => {
          if (!/\bFROM (sessions|events|payments)\b/.test(sql)) return query(sql, params);
          most = Math.max(most, ++waiting);
          const mine = last.then(async () => {
            if (refuse) throw new DatabaseBusyError(new Error("D1 DB is overloaded"));
            const from = Date.now();
            await new Promise((resolve) => setTimeout(resolve, ms));
            ran.push({ from, to: Date.now() });
            busy += ms;
            return query(sql, params);
          });
          last = mine.catch(() => {}).then(() => waiting--);
          return mine;
        };
      const all = slow(db.all as never) as Database["all"];
      return { ...db, ...(d1 ? { limitedQueries: true, busyMs: () => busy } : {}), all, first: slow(db.first as never) as Database["first"] };
    };
    const dbKey = {};
    const app = createApp(() => ({ ...rt, dbKey, db: connection() }));
    const headers = { Authorization: `Bearer ${key}`, "Content-Type": "application/json" };
    const at = async (answer: Response | Promise<Response>) => {
      const res = await answer;
      return { res, after: Date.now() - START };
    };
    return {
      ran,
      most: () => most,
      refuse: () => void (refuse = true),
      get: (path: string) => at(app.request(`http://openrev.test/api/v1${path}`, { headers })),
      post: (path: string, body: object) => at(app.request(`http://openrev.test/api/v1${path}`, { method: "POST", headers, body: JSON.stringify(body) })),
      mcp: (body: object) => at(app.request("http://openrev.test/mcp", { method: "POST", headers, body: JSON.stringify(body) })),
    };
  }

  /** The most work in any 10 seconds. */
  const busiest = (ran: { from: number; to: number }[]) =>
    Math.max(...ran.map(({ from }) => ran.reduce((sum, r) => sum + Math.max(0, Math.min(r.to, from + 10_000) - Math.max(r.from, from)), 0)));
  /** Lets the time pass until the work is done. A key's hash takes real time, more on a busy machine, so the fake time waits for it. */
  async function finish<T>(work: Promise<T>): Promise<T> {
    let done = false;
    const end = () => void (done = true);
    work.then(end, end);
    for (let i = 0; i < 20; i++) await new Promise((resolve) => setImmediate(resolve));
    while (!done) {
      if (hashing) await new Promise((resolve) => setImmediate(resolve));
      else await vi.advanceTimersByTimeAsync(50);
    }
    return work;
  }
  const tool = (name: string, args: object = {}, id = 1) => ({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } });
  const REPORTS = ["/analytics/overview", "/analytics/timeseries", "/analytics/breakdowns/source", "/analytics/breakdowns/page", "/goals", "/analytics/breakdowns/country"];

  const several = <T>(paths: string[], get: (path: string) => Promise<T>) => finish(Promise.all(paths.map((path) => get(`${path}?period=30d`))));

  it("leaves D1 room for visits when six come at once", async () => {
    const { get, ran, most } = await slowApp({ ms: 400 });
    const answers = await several(REPORTS, get);
    for (const { res, after } of answers) {
      expect(res.status).toBe(200);
      expect(after).toBeLessThan(30_000);
      expect(res.headers.get("Server-Timing")).toMatch(/^db;dur=[1-9]\d*$/);
      expect(res.headers.get("Access-Control-Expose-Headers")).toBe("Retry-After, Server-Timing");
    }
    expect(busiest(ran)).toBeLessThan(5000);
    expect(most()).toBeLessThanOrEqual(2);
  });

  it("refuses the ones that can't begin in time, and says when to come back", async () => {
    const { get, ran } = await slowApp({ ms: 2000 });
    const answers = await several(REPORTS, get);
    const done = answers.filter(({ res }) => res.status === 200);
    const refused = answers.filter(({ res }) => res.status === 503);
    expect(done.length).toBeGreaterThanOrEqual(2);
    expect(refused.length).toBe(REPORTS.length - done.length);
    expect(refused.length).toBeGreaterThan(0);
    // Clients often give up after 60 seconds.
    for (const { after } of done) expect(after).toBeLessThan(55_000);
    for (const { res, after } of refused) {
      expect(after).toBeLessThan(21_000);
      expect(Number(res.headers.get("Retry-After"))).toBeGreaterThan(0);
      expect(await res.json()).toMatchObject({ status: "error", error: { code: 503 } });
      expect(res.headers.get("Server-Timing")).toBe("db;dur=0");
    }
    // Nothing was done for those.
    const worked = done.reduce((sum, { res }) => sum + Number(res.headers.get("Server-Timing")!.slice(7)), 0);
    expect(ran.length * 2000).toBe(worked);
  });

  it("stops resting in time for a report that needs very long", async () => {
    const { get } = await slowApp({ ms: 6000 });
    const { res, after } = await finish(get("/analytics/overview?period=30d"));
    expect(res.status).toBe(200);
    expect(after).toBeLessThan(55_000);
  });

  it("doesn't slow down light reports, or a single one", async () => {
    const light = await slowApp({ ms: 20 });
    for (const { res, after } of await several(REPORTS, light.get)) {
      expect(res.status).toBe(200);
      expect(after).toBeLessThan(2500);
    }
    vi.useRealTimers();
    const one = await slowApp({ ms: 200 });
    const { after } = await finish(one.get("/analytics/overview?period=30d"));
    expect(after).toBeLessThan(2000);
  });

  it("changes nothing for other websites and databases", async () => {
    for (const other of [{ rawDays: null }, { d1: false }]) {
      const { get, mcp, most } = await slowApp({ ms: 400, ...other });
      for (const { res } of await several(REPORTS, get)) {
        expect(res.status).toBe(200);
        expect(res.headers.get("Server-Timing")).toBeNull();
        expect(res.headers.get("Access-Control-Expose-Headers")).toBeNull();
      }
      expect(most()).toBeGreaterThanOrEqual(6);
      expect((await finish(mcp(tool("get_overview")))).res.headers.get("Server-Timing")).toBeNull();
      vi.useRealTimers();
    }
  });

  it("has reports with routes of their own take turns too", async () => {
    const { get, mcp } = await slowApp({ ms: 10 });
    await finish(mcp(tool("add_note", { text: "Launch", date: "2026-05-20" })));
    const listed = (await (await finish(mcp(tool("list_notes")))).res.json()) as { result: { content: { text: string }[] } };
    const note_id = (JSON.parse(listed.result.content[0].text) as { notes: { id: string }[] }).notes[0].id;
    for (const path of ["/heatmaps", "/forms", "/analytics/retention", "/analytics/test-size", `/notes/${note_id}/effect`]) {
      const { res } = await finish(get(path));
      expect([path, res.status, res.headers.get("Server-Timing")]).toEqual([path, 200, expect.stringMatching(/^db;dur=\d+$/)]);
    }
    for (const name of ["get_heatmap", "list_forms", "get_retention", "get_test_size", "list_notes", "get_note_effect"]) {
      const { res } = await finish(mcp(tool(name, { note_id })));
      expect([name, res.headers.get("Server-Timing")]).toEqual([name, expect.stringMatching(/^db;dur=\d+$/)]);
      expect(((await res.json()) as { result: { isError?: boolean } }).result.isError).toBeUndefined();
    }
  });

  it("doesn't let writes wait", async () => {
    const { get, post, mcp } = await slowApp({ ms: 1000 });
    const reports = Promise.all(REPORTS.map((path) => get(`${path}?period=30d`)));
    const started = Date.now();
    const crawl = await finish(post("/crawls", { path: "/", user_agent: "GPTBot/1.2" }));
    const note = await finish(mcp(tool("add_note", { text: "Launch" })));
    expect(crawl.res.status).toBe(200);
    expect(crawl.res.headers.get("Server-Timing")).toBeNull();
    expect(await note.res.text()).toContain("created");
    expect(note.res.headers.get("Server-Timing")).toBeNull();
    expect(Date.now() - started).toBeLessThan(3000);
    await finish(reports);
  });

  it("does the same for assistants, also in one batch, and together with the REST API", async () => {
    const { get, mcp, ran, most } = await slowApp({ ms: 400 });
    const batch = [tool("get_overview", {}, 1), tool("get_timeseries", {}, 2), tool("get_breakdown", { dimension: "source" }, 3)];
    const [answers, rest] = await finish(Promise.all([mcp(batch), get("/analytics/breakdowns/page")]));
    const body = (await answers.res.json()) as { id: number; result: { isError?: boolean } }[];
    expect(body.map((r) => [r.id, r.result.isError])).toEqual([[1, undefined], [2, undefined], [3, undefined]]);
    expect(rest.res.status).toBe(200);
    // Each one says what it asked for itself.
    const ms = [answers, rest].map(({ res }) => Number(/^db;dur=(\d+)$/.exec(res.headers.get("Server-Timing")!)![1]));
    expect(ms[0] + ms[1]).toBe(ran.length * 400);
    expect(busiest(ran)).toBeLessThan(5000);
    expect(most()).toBeLessThanOrEqual(2);
  });

  it("tells an assistant to come back when D1 refuses", async () => {
    const { get, mcp, refuse } = await slowApp({ ms: 10 });
    refuse();
    const { res } = await finish(mcp(tool("get_overview")));
    const { result } = (await res.json()) as { result: { isError: boolean; content: { text: string }[] } };
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toBe("The database is busy. Try again in 5 seconds, one report at a time.");
    const rest = await finish(get("/analytics/overview"));
    expect([rest.res.status, rest.res.headers.get("Retry-After"), rest.res.headers.get("Server-Timing")]).toEqual([503, "5", "db;dur=0"]);
  });
});

describe("A pace that requests share", () => {
  afterEach(() => void vi.useRealTimers());

  it("counts what others have asked for before it's done, and forgets it if they're cut off", () => {
    vi.useFakeTimers({ now: START, toFake: ["Date"] });
    const pace = createPace(1000);
    const counted = pace.starts();
    vi.setSystemTime(START + 2000);
    pace.worked(2000, counted);
    // 2 seconds of work, of which one is free: twice the other.
    expect(pace.rest()).toBe(2000);
    expect(pace.rest(0.5)).toBe(3000);
    vi.setSystemTime(START + 60_000);
    expect(pace.rest()).toBe(0);

    // Never done: it passes.
    pace.starts();
    pace.starts();
    expect(pace.rest()).toBeGreaterThan(0);
    vi.setSystemTime(START + 120_000);
    expect(pace.rest()).toBe(0);
  });

  it("keeps what's counted for a query when an earlier one is done late", () => {
    vi.useFakeTimers({ now: START, toFake: ["Date"] });
    const pace = createPace(1500);
    const first = pace.starts();
    vi.setSystemTime(START + 2000);
    const second = pace.starts();
    vi.setSystemTime(START + 2100);
    const before = pace.rest(0.5);
    expect(before).toBeGreaterThan(0);
    pace.worked(20, first);
    expect(pace.rest(0.5)).toBeGreaterThanOrEqual(before);
    pace.worked(20, second);
    expect(pace.rest(0.5)).toBe(0);
  });
});
