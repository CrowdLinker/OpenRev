import { describe, expect, it } from "vitest";
import { createApp } from "../src/server/app";
import { d1Database, isD1Overloaded, type D1DatabaseBinding, type D1PreparedStatement } from "../src/server/db/d1";
import { DatabaseBusyError, type Database } from "../src/server/db/types";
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
    first: <T>() => attempt(sql, { n: 1 } as T),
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
