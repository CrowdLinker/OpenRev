import { afterEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../src/server/app";
import { d1Database, isD1Overloaded, type D1DatabaseBinding, type D1PreparedStatement } from "../src/server/db/d1";
import { DatabaseBusyError, type Database } from "../src/server/db/types";
import { inBackground } from "../src/server/db/while-busy";
import { testRuntime } from "./helpers";

// When a D1 database uses too much CPU within 10 seconds, D1 refuses its queries for a moment. Reads are tried again
// after a short wait; if D1 still refuses, the API answers 503 with Retry-After instead of 500.

const OVERLOADED = "D1_ERROR: D1 DB is overloaded. Too many resources consumed within a 10 second window.";

/** A D1 binding that refuses the first `refusals` calls as overloaded, then answers. Records every call. */
function flakyD1(refusals: number, error = OVERLOADED) {
  const calls: string[] = [];
  let left = refusals;
  const attempt = <T>(sql: string, value: T): Promise<T> => {
    calls.push(sql);
    if (left > 0) {
      left--;
      return Promise.reject(new Error(error));
    }
    return Promise.resolve(value);
  };
  const statement = (sql: string): D1PreparedStatement => ({
    bind: () => statement(sql),
    all: <T>() => attempt(sql, { results: [{ n: 1 }] as T[] }),
    run: () => attempt(sql, { meta: { changes: 1 } }),
  });
  const binding: D1DatabaseBinding = {
    prepare: (sql) => statement(sql),
    batch: (statements) => attempt(`batch of ${statements.length}`, statements.map(() => ({ meta: { changes: 1 } }))),
  };
  return { binding, calls };
}

function adapter(refusals: number, error?: string) {
  const d1 = flakyD1(refusals, error);
  const waits: number[] = [];
  const db = d1Database(d1.binding, { retryDelays: [300, 1000], sleep: async (ms) => void waits.push(ms), random: () => 0.5 });
  return { db, calls: d1.calls, waits };
}

describe("D1 adapter: overloaded database", () => {
  it("recognises D1's overloaded errors", () => {
    expect(isD1Overloaded(new Error(OVERLOADED))).toBe(true);
    expect(isD1Overloaded(new Error("D1_ERROR: D1 DB is overloaded. Requests queued for too long."))).toBe(true);
    expect(isD1Overloaded(new Error("D1_ERROR: no such table: nope"))).toBe(false);
  });

  it("tries a read again after a short jittered wait", async () => {
    const { db, calls, waits } = adapter(2);
    expect(await db.all("SELECT 1 AS n")).toEqual([{ n: 1 }]);
    expect(calls).toHaveLength(3);
    // 300 ms then 1 s, each stretched by the random half here.
    expect(waits).toEqual([450, 1500]);

    const again = adapter(1);
    expect(await again.db.first("WITH x AS (SELECT 1 AS n) SELECT n FROM x")).toEqual({ n: 1 });
    expect(again.calls).toHaveLength(2);
  });

  it("gives up after its retries with a DatabaseBusyError", async () => {
    const { db, calls } = adapter(5);
    const err = await db.all("SELECT 1").catch((e) => e);
    expect(err).toBeInstanceOf(DatabaseBusyError);
    expect(err.retryAfter).toBeGreaterThan(0);
    expect(String(err.cause)).toContain("overloaded");
    expect(calls).toHaveLength(3);
  });

  it("counts how long D1 worked, however the query was sent", async () => {
    const statement: D1PreparedStatement = { bind: () => statement, all: async <T>() => ({ results: [{ n: 1 }] as T[], meta: { duration: 5 } }), run: async () => ({ meta: { changes: 1, duration: 7 } }) };
    const db = d1Database({ prepare: () => statement, batch: async (list) => list.map(() => ({ results: [], meta: { duration: 10 } })) });
    expect(await db.first("SELECT 1 AS n")).toEqual({ n: 1 });
    expect(db.busyMs!()).toBe(5);
    await db.all("SELECT 1 AS n");
    await db.run("UPDATE sites SET name = 'a'");
    expect(db.busyMs!()).toBe(17);
    await db.batch([{ sql: "DELETE FROM a" }, { sql: "DELETE FROM b" }]);
    await db.reads!([{ sql: "SELECT 1" }]);
    expect(db.busyMs!()).toBe(47);
  });

  it("doesn't send a slow read again", async () => {
    vi.useFakeTimers({ now: 0, toFake: ["Date"] });
    const { db, calls, waits } = adapter(1);
    const read = db.all("SELECT everything");
    vi.setSystemTime(1500);
    await expect(read).rejects.toBeInstanceOf(DatabaseBusyError);
    vi.useRealTimers();
    expect(calls).toHaveLength(1);
    expect(waits).toEqual([]);
  });

  it("never repeats a write, but still reports it as busy", async () => {
    for (const write of [
      (db: Database) => db.run("UPDATE sites SET name = ? WHERE id = ?", ["x", "y"]),
      (db: Database) => db.batch([{ sql: "INSERT INTO notes (id) VALUES (?)", params: ["n"] }]),
      (db: Database) => db.first("INSERT INTO instance (key, value) VALUES ('a', 'b') RETURNING value"),
      (db: Database) => db.exec("ALTER TABLE sites ADD COLUMN x TEXT"),
    ]) {
      const { db, calls, waits } = adapter(1);
      await expect(write(db)).rejects.toBeInstanceOf(DatabaseBusyError);
      expect(calls).toHaveLength(1);
      expect(waits).toEqual([]);
    }
  });

  it("repeats the migration check's CREATE ... IF NOT EXISTS", async () => {
    const { db, calls } = adapter(1);
    await db.exec("CREATE TABLE IF NOT EXISTS _migrations (id INTEGER PRIMARY KEY)");
    expect(calls).toHaveLength(2);
  });

  it("leaves other errors alone", async () => {
    const { db, calls } = adapter(1, "D1_ERROR: no such column: nope");
    const err = await db.all("SELECT nope FROM sites").catch((e) => e);
    expect(err).not.toBeInstanceOf(DatabaseBusyError);
    expect(err.message).toContain("no such column");
    expect(calls).toHaveLength(1);
  });
});

describe("API: a busy database answers 503 with Retry-After", () => {
  /** A database that refuses every query mentioning `needle` as busy. */
  function busyWhen(db: Database, needle: string): Database {
    const check = (sql: string) => {
      if (sql.includes(needle)) throw new DatabaseBusyError(new Error(OVERLOADED));
    };
    return {
      ...db,
      dialect: db.dialect,
      all: async (sql, params) => (check(sql), db.all(sql, params)),
      first: async (sql, params) => (check(sql), db.first(sql, params)),
    } as Database;
  }

  it("on share links, the dashboard's API and the public API", async () => {
    const rt = await testRuntime();
    await rt.db.run("INSERT INTO sites (id, domain, name, timezone, currency, settings, share_token, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)", [
      "site_busy",
      "example.com",
      "Example",
      "UTC",
      "USD",
      "{}",
      "busysharetoken1234",
      Date.now(),
    ]);
    rt.db = busyWhen(rt.db, "FROM sessions s");
    const app = createApp(() => rt);

    const res = await app.request("http://openrev.test/api/share/busysharetoken1234/stats/overview?period=30d");
    expect(res.status).toBe(503);
    expect(res.headers.get("Retry-After")).toBe("5");
    expect(await res.json()).toEqual({ error: "The database is busy. Try again in a few seconds." });

    // Other requests are unaffected.
    expect((await app.request("http://openrev.test/api/share/busysharetoken1234/stats/notes?period=30d")).status).toBe(200);

    rt.db = busyWhen(rt.db, "FROM users");
    const instance = await app.request("http://openrev.test/api/instance");
    expect(instance.status).toBe(503);
    expect(instance.headers.get("Retry-After")).toBe("5");

    rt.db = busyWhen(rt.db, "FROM api_keys");
    const v1 = await app.request("http://openrev.test/api/v1/stats/overview", { headers: { Authorization: `Bearer or_${"a".repeat(48)}` } });
    expect(v1.status).toBe(503);
    expect(v1.headers.get("Retry-After")).toBe("5");
    expect(await v1.json()).toMatchObject({ status: "error", error: { code: 503 } });
  });

  it("sends a busy website's reports one query at a time, and says how long they took", async () => {
    const rt = await testRuntime();
    const { db } = rt;
    await db.run("INSERT INTO sites (id, domain, name, timezone, currency, settings, share_token, created_at) VALUES ('s', 'example.com', 'Example', 'UTC', 'USD', '{}', 'busysharetoken5678', ?)", [Date.now()]);
    let running = 0;
    let most = 0;
    const slow = <A extends unknown[], R>(query: (...args: A) => Promise<R>) => async (...args: A) => {
      most = Math.max(most, ++running);
      await new Promise((resolve) => setTimeout(resolve, 5));
      return query(...args).finally(() => running--);
    };
    let busy = 0;
    rt.db = { ...db, limitedQueries: true, busyMs: () => (busy += 3), all: slow(db.all) as Database["all"], first: slow(db.first) as Database["first"] };
    const app = createApp(() => rt);
    const report = () => app.request("http://openrev.test/api/share/busysharetoken5678/stats/overview?period=30d");

    const quiet = await report();
    expect(quiet.status).toBe(200);
    // The dashboard hears how much it was, in case it was a lot this time.
    expect(quiet.headers.get("Server-Timing")).toMatch(/^db;dur=[1-9]\d*$/);
    expect(most).toBeGreaterThan(1);

    await db.run("UPDATE sites SET raw_days = 9");
    most = 0;
    const res = await report();
    expect(await res.json()).toEqual(await quiet.json());
    expect(res.headers.get("Server-Timing")).toMatch(/^db;dur=[1-9]\d*, busy$/);
    expect(most).toBe(1);

    // Other databases don't refuse, so they have nothing to say.
    rt.db = db;
    expect((await report()).headers.get("Server-Timing")).toBeNull();
  });

  it("answers /api/v1 in its own format when the migration check is busy", async () => {
    const rt = await testRuntime();
    rt.db = busyWhen(rt.db, "FROM _migrations");
    rt.dbKey = {}; // a database the migration check hasn't seen yet, so it runs on this request
    const app = createApp(() => rt);

    const v1 = await app.request("http://openrev.test/api/v1/stats/overview", { headers: { Authorization: `Bearer or_${"a".repeat(48)}` } });
    expect(v1.status).toBe(503);
    expect(v1.headers.get("Retry-After")).toBe("5");
    expect(await v1.json()).toEqual({ status: "error", error: { code: 503, message: "The database is busy. Try again in a few seconds." } });
    // The API's CORS headers, even though its own middleware never ran: browsers on other sites can read the 503.
    expect(v1.headers.get("Access-Control-Allow-Origin")).toBe("*");
    expect(v1.headers.get("Access-Control-Expose-Headers")).toBe("Retry-After");
    const spec = await app.request("http://openrev.test/api/v1/openapi.json", { headers: { Origin: "https://elsewhere.example" } });
    expect(spec.status).toBe(503);
    expect(spec.headers.get("Access-Control-Allow-Origin")).toBe("*");

    // The dashboard's API keeps its own format, and a failed check is tried again on the next request.
    const instance = await app.request("http://openrev.test/api/instance");
    expect(instance.status).toBe(503);
    expect(instance.headers.get("Access-Control-Allow-Origin")).toBeNull();
    expect(await instance.json()).toEqual({ error: "The database is busy. Try again in a few seconds." });
  });
});

describe("Background work on D1", () => {
  afterEach(() => void vi.useRealTimers());

  /** A database whose queries each take 100 ms. The first `refusals` of them are refused. */
  function slowDb(refusals = 0) {
    const log: string[] = [];
    let running = 0;
    let busy = 0;
    const query = async (sql: string) => {
      const at = Date.now();
      expect(running++).toBe(0);
      await new Promise((resolve) => setTimeout(resolve, 100));
      running--;
      log.push(`${sql} ${at}`);
      if (refusals-- > 0) throw new DatabaseBusyError(new Error(OVERLOADED));
      busy += 100;
    };
    const db = {
      dialect: "sqlite",
      limitedQueries: true,
      busyMs: () => busy,
      all: async (sql: string) => (await query(sql), []),
      first: async (sql: string) => (await query(sql), null),
      run: async (sql: string) => (await query(sql), { changes: 1 }),
      batch: async (list: { sql: string }[]) => (await query(list.map((s) => s.sql).join("+")), list.map(() => ({ changes: 1 }))),
    } as unknown as Database;
    return { db, log };
  }

  it("sends one query at a time and rests after each", async () => {
    vi.useFakeTimers({ now: 0, toFake: ["setTimeout", "Date"] });
    const { db, log } = slowDb();
    const slow = inBackground(db);
    const all = Promise.all([slow.first("a"), slow.all("b"), slow.batch([{ sql: "c" }, { sql: "d" }])]);
    await vi.advanceTimersByTimeAsync(2000);
    expect(await all).toEqual([null, [], [{ changes: 1 }, { changes: 1 }]]);
    // 100 ms of work, then 200 ms of rest.
    expect(log).toEqual(["a 0", "b 300", "c+d 600"]);
  });

  it("tries what was refused again, and goes on after something that fails", async () => {
    vi.useFakeTimers({ now: 0, toFake: ["setTimeout", "Date"] });
    const { db, log } = slowDb(1);
    const slow = inBackground(db);
    const write = slow.run("a");
    await vi.advanceTimersByTimeAsync(5000);
    expect(await write).toEqual({ changes: 1 });
    expect(log).toHaveLength(2);

    db.all = async () => Promise.reject(new Error("no such table"));
    const again = inBackground(db);
    await expect(again.all("b")).rejects.toThrow("no such table");
    const next = again.first("c");
    await vi.advanceTimersByTimeAsync(1000);
    expect(await next).toBeNull();
  });

  it("changes nothing on other databases", async () => {
    const { db } = await testRuntime();
    expect(inBackground(db)).toBe(db);
  });
});

describe("Visits while the database is busy", () => {
  afterEach(() => void vi.useRealTimers());

  const START = Date.UTC(2026, 5, 10, 12);

  /** An app with one website whose database refuses writes as long as `busy(sql)` says so, before or after doing them. */
  async function busyApp(busy: (sql: string) => false | "before" | "after") {
    const rt = await testRuntime();
    const { db } = rt;
    await db.run("INSERT INTO sites (id, domain, name, timezone, currency, settings, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)", [`busy-${Math.random()}`, "example.com", "Example", "UTC", "USD", "{}", START]);
    const id = (await db.first<{ id: string }>("SELECT id FROM sites"))!.id;
    const refuse = () => {
      throw new DatabaseBusyError(new Error(OVERLOADED));
    };
    const guard = async <T>(sql: string, run: () => Promise<T>): Promise<T> => {
      const when = busy(sql);
      if (when === "before") refuse();
      const result = await run();
      if (when === "after") refuse();
      return result;
    };
    rt.db = {
      ...db,
      all: (sql, params) => guard(sql, () => db.all(sql, params)),
      first: (sql, params) => guard(sql, () => db.first(sql, params)),
      batch: (statements) => guard(statements.map((s) => s.sql).join(";"), () => db.batch(statements)),
    } as Database;
    const background: Promise<unknown>[] = [];
    rt.waitUntil = (p) => void background.push(p);
    const app = createApp(() => rt);
    vi.useFakeTimers({ now: START, toFake: ["setTimeout", "Date"] });
    const send = (body: object) =>
      Promise.resolve(
        app.request("http://openrev.test/api/events", {
          method: "POST",
          headers: { "Content-Type": "text/plain", "User-Agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36" },
          body: JSON.stringify({ websiteId: id, href: "https://example.com/pricing", visitorId: "visitor-0001-abcd", sessionId: "session-0001-abcd", ...body }),
        }),
      );
    return { rt, db, send, background };
  }

  it("stores a visit once the database answers again, with the time it came in", async () => {
    let until = START + 9_000;
    const { db, send, background } = await busyApp((sql) => (sql.includes("INSERT INTO events") && Date.now() < until ? "before" : false));
    const answer = send({ type: "pageview" });
    await vi.advanceTimersByTimeAsync(20_000);
    const res = await answer;
    // Kept going by the runtime too, for a visitor who leaves meanwhile.
    expect(background.length).toBeGreaterThan(0);
    expect(res.status).toBe(202);
    expect(await res.json()).toMatchObject({ ok: true });
    expect(await db.all("SELECT ts, path FROM events")).toEqual([{ ts: START, path: "/pricing" }]);
    expect(await db.all("SELECT started_at, pageviews FROM sessions")).toEqual([{ started_at: START, pageviews: 1 }]);

    // The next one, while it's busy again, is one more pageview of the same visit.
    until = Date.now() + 5_000;
    const next = send({ type: "pageview", href: "https://example.com/docs" });
    await vi.advanceTimersByTimeAsync(20_000);
    expect((await next).status).toBe(202);
    expect(await db.all("SELECT pageviews FROM sessions")).toEqual([{ pageviews: 2 }]);
  });

  it("doesn't store it twice if the database had stored it after all", async () => {
    let refusals = 1;
    const { db, send } = await busyApp((sql) => (sql.includes("INSERT INTO events") && refusals-- > 0 ? "after" : false));
    const answer = send({ type: "goal", name: "signup" });
    await vi.advanceTimersByTimeAsync(20_000);
    expect((await answer).status).toBe(202);
    expect(await db.all("SELECT name FROM events")).toEqual([{ name: "signup" }]);
    expect(await db.all("SELECT goals FROM sessions")).toEqual([{ goals: 1 }]);
  });

  it("gives up after a while, with an answer the page can read", async () => {
    let tries = 0;
    const { db, send } = await busyApp((sql) => (sql.includes("INSERT INTO events") ? (tries++, "before") : false));
    const answer = send({ type: "pageview" });
    await vi.advanceTimersByTimeAsync(70_000);
    const res = await answer;
    expect(res.status).toBe(503);
    expect(res.headers.get("Access-Control-Allow-Origin")).toBe("*");
    expect(res.headers.get("Retry-After")).toBe("5");
    expect(await res.json()).toEqual({ ok: false, reason: "busy" });
    expect(tries).toBeGreaterThanOrEqual(5);
    expect(await db.all("SELECT id FROM events")).toEqual([]);
  });

  it("waits for the migration check of a new isolate too", async () => {
    const { rt, db, send } = await busyApp((sql) => (sql.includes("_migrations") && Date.now() < START + 4_000 ? "before" : false));
    rt.dbKey = {};
    const answer = send({ type: "pageview" });
    await vi.advanceTimersByTimeAsync(20_000);
    expect((await answer).status).toBe(202);
    expect(await db.all("SELECT ts, path FROM events")).toEqual([{ ts: START, path: "/pricing" }]);
  });

  it("doesn't try again when something else is wrong", async () => {
    const { db, send } = await busyApp(() => false);
    const broken = vi.spyOn(console, "error").mockImplementation(() => {});
    await db.exec("DROP TABLE events");
    expect((await send({ type: "pageview" })).status).toBe(500);
    broken.mockRestore();
  });
});
