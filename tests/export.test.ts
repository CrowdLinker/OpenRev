// Downloads of whole tables: every row once, however many there are, and nothing that looks complete when it isn't.
import { serve } from "@hono/node-server";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { download, newDownload, PART_TRIES, partPath } from "../src/dashboard/lib/download";
import { createApp } from "../src/server/app";
import type { Runtime } from "../src/server/context";
import type { Database } from "../src/server/db/types";
import { createSession, SESSION_COOKIE } from "../src/server/services/auth";
import { PAGE, SHORT_PAGE } from "../src/server/services/export";
import { invalidateSite } from "../src/server/services/sites";
import { d1Db } from "./d1";
import { realPostgresDb, TEST_DATABASE_URL, testDb, testRuntime } from "./helpers";
import { pgliteDb } from "./pglite";

const TZ = "America/New_York";
const T0 = Date.UTC(2026, 5, 1, 4); // Midnight in New York.
const DAY = 86_400_000;
const MANY = PAGE * 2 + 7;
const noSleep = async () => {};

async function fill(db: Database) {
  await db.run("INSERT INTO sites (id, domain, name, created_at, timezone, currency) VALUES ('site', 'example.com', 'Example', 0, ?, 'USD'), ('other', 'other.example', 'Other', 0, 'UTC', 'USD')", [TZ]);
  for (const [user, role, revenue] of [["owner", "owner", 1], ["admin", "admin", 0], ["viewer", "viewer", 1]] as const) {
    await db.run("INSERT INTO users (id, email, password_hash, created_at) VALUES (?, ?, 'x', 0)", [user, `${user}@team.example`]);
    await db.run("INSERT INTO site_members (site_id, user_id, role, can_see_revenue, created_at) VALUES ('site', ?, ?, ?, 0)", [user, role, revenue]);
  }
  const n = (max: number) => `WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i < ${max - 1})`;
  // 900 rows share each moment, so pages end in the middle of one.
  const time = `${T0} + (i / 900) * ${DAY / 2}`;
  await db.run(`INSERT INTO sessions (id, site_id, visitor_id, started_at, last_seen_at, channel, source) ${n(MANY)} SELECT 's' || i, 'site', 'v' || i, ${time}, ${time} + 5000, 'Direct', '=1+' || i FROM n`);
  await db.run(`INSERT INTO visitors (site_id, id, first_seen, last_seen, sessions, email) ${n(MANY)} SELECT 'site', 'v' || i, ${time}, ${time}, 1, 'v' || i || '@example.org' FROM n`);
  await db.run(`INSERT INTO payments (id, site_id, provider, transaction_id, type, amount, currency, revenue, revenue_currency, ts, created_at) ${n(12)} SELECT 'p' || i, 'site', 'stripe', 't' || i, 'new', 100, 'USD', 100, 'USD', ${T0} + i * ${DAY}, 0 FROM n`);
  for (const [id, from, to] of [["c1", "2026-06-01", "2026-06-01"], ["c2", "2026-06-02", "2026-06-20"], ["c3", "2026-06-05", null]]) {
    await db.run("INSERT INTO costs (id, site_id, cost_key, day_from, day_to, amount, currency, cost, cost_currency, origin, created_at, updated_at) VALUES (?, 'site', ?, ?, ?, 1, 'USD', 1, 'USD', 'api', 0, 0)", [id, id, from, to]);
  }
  // Not theirs.
  await db.run("INSERT INTO sessions (id, site_id, visitor_id, started_at, last_seen_at, channel) VALUES ('x', 'other', 'x', ?, ?, 'Direct')", [T0, T0]);
}

async function start(db: Database) {
  const rt: Runtime = await testRuntime(db);
  const app = createApp(() => rt);
  const cookies: Record<string, string> = {};
  for (const user of ["owner", "admin", "viewer"]) {
    const session = (await createSession(db, user)) as string | { token: string };
    cookies[user] = `${SESSION_COOKIE}=${typeof session === "string" ? session : session.token}`;
  }
  const get = async (kind: string, query = "", as = "owner") => app.request(`http://openrev.test/api/sites/site/export/${kind}${query && `?${query}`}`, { headers: { Cookie: cookies[as] } });
  /** As the dashboard does it. */
  const inParts = async (kind: string, opts: Parameters<typeof partPath>[1]) => {
    const d = newDownload();
    let parts = 0;
    await download(d, (after) => (parts++, get(kind, partPath("", opts, after).slice(1))), () => {}, undefined, noSleep);
    return { d, parts, text: await new Blob(d.parts).text() };
  };
  return { rt, app, cookies, get, inParts };
}
const ids = (csv: string) => {
  const [head, ...rows] = csv.split("\n").map((r) => r.split(","));
  return rows.map((r) => r[head.indexOf("id")]);
};

describe.each([
  ["sqlite", testDb],
  ["pglite", pgliteDb],
  ["d1", d1Db],
  ...(TEST_DATABASE_URL ? [["postgres", realPostgresDb]] : []),
] as [string, () => Promise<Database>][])("downloads (%s)", (_name, makeDb) => {
  let db: Database;
  let at: Awaited<ReturnType<typeof start>>;
  beforeAll(async () => {
    db = await makeDb();
    await fill(db);
    at = await start(db);
    at.rt.paidPlan = true;
  }, 60_000);
  afterAll(async () => {
    invalidateSite("site");
    await db.close?.();
  });

  it.each(["sessions", "visitors"])("has every row of %s once, whole and in parts", async (kind) => {
    const res = await at.get(kind);
    expect(res.headers.get("X-Total-Rows")).toBe(String(MANY));
    // The name says how many rows there should be, for whoever saves it without the dashboard.
    expect(res.headers.get("Content-Disposition")).toBe(`attachment; filename="openrev-example.com-${kind}-${MANY}-rows.csv"`);
    const whole = await res.text();
    expect(ids(whole)).toHaveLength(MANY);
    expect(new Set(ids(whole)).size).toBe(MANY);
    const { d, parts, text } = await at.inParts(kind, { format: "csv" });
    expect(text).toBe(whole);
    expect([d.rows, d.total, d.done, d.file]).toEqual([MANY, MANY, true, `openrev-example.com-${kind}.csv`]);
    // D1 answers one page per request.
    expect(parts).toBe(db.limitedQueries ? 3 : 1);
  }, 60_000);

  it.runIf(_name === "d1")("on Cloudflare's Free plan, comes in small parts, and whole only when it fits in one", async () => {
    at.rt.paidPlan = false;
    try {
      for (const format of ["csv", "json"]) {
        const res = await at.get("sessions", `format=${format}`);
        expect(res.status).toBe(422);
        expect((await res.json()).error).toMatch(new RegExp(`${MANY} rows.*part=1.*D1_QUERIES_PER_RUN`));
      }
      for (const kind of ["sessions", "visitors"]) {
        const { parts, text } = await at.inParts(kind, { format: "csv" });
        expect(parts).toBe(Math.ceil(MANY / SHORT_PAGE));
        expect(new Set(ids(text)).size).toBe(MANY);
      }
      expect(ids(await (await at.get("payments")).text())).toHaveLength(12);
      // Exactly one full part is all there is, and one more isn't.
      const day = async (n: number) => {
        await db.run("DELETE FROM events WHERE site_id = 'site'");
        await db.run(`INSERT INTO events (site_id, visitor_id, session_id, name, type, ts) WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i < ${n - 1}) SELECT 'site', 'v', 's', 'e', 'goal', ${T0} + i FROM n`);
        return at.get("events");
      };
      const full = await day(SHORT_PAGE);
      expect([full.status, ids(await full.text()).length]).toEqual([200, SHORT_PAGE]);
      expect((await day(SHORT_PAGE + 1)).status).toBe(422);
      await db.run("DELETE FROM events WHERE site_id = 'site'");
      // Few are in the range, but finding them takes many pages.
      expect((await at.get("visitors", "from=2026-06-03&to=2026-06-03")).status).toBe(422);
    } finally {
      at.rt.paidPlan = true;
    }
  }, 60_000);

  it("is the same as JSON", async () => {
    const whole = await (await at.get("sessions", "format=json")).text();
    const rows = JSON.parse(whole);
    expect(rows).toHaveLength(MANY);
    // Formulas are only changed for spreadsheets.
    expect(rows.at(-1).source).toMatch(/^=1\+/);
    expect((await at.inParts("sessions", { format: "json" })).text).toBe(whole);
    const none = await at.get("payments", "format=json&from=2027-01-01");
    expect([none.headers.get("Content-Type"), JSON.parse(await none.text())]).toEqual(["application/json; charset=utf-8", []]);
  }, 60_000);

  it("takes days in the website's timezone, the last one included", async () => {
    // Two moments a day: midnight and noon.
    const day = await at.inParts("sessions", { format: "csv", from: "2026-06-02", to: "2026-06-02" });
    expect(day.d.total).toBe(1800);
    expect(ids(day.text).every((id) => Number(id.slice(1)) >= 1800 && Number(id.slice(1)) < 3600)).toBe(true);
    expect(day.d.file).toBe("openrev-example.com-sessions-from-2026-06-02-to-2026-06-02.csv");
    expect(ids(await (await at.get("payments", "from=2026-06-11")).text())).toEqual(["p11", "p10"]);
    expect(ids(await (await at.get("payments", "to=2026-06-02")).text())).toEqual(["p1", "p0"]);
    // Costs that go on over several days, or have no end.
    expect(ids(await (await at.get("costs", "from=2026-06-03&to=2026-06-04")).text())).toEqual(["c2"]);
    expect(ids(await (await at.get("costs", "from=2026-06-21")).text())).toEqual(["c3"]);
    expect(ids(await (await at.get("costs")).text())).toEqual(["c3", "c2", "c1"]);
    // Pages without anyone in the range don't end it.
    const visitors = await at.inParts("visitors", { format: "json", from: "2026-06-03", to: "2026-06-03" });
    expect(JSON.parse(visitors.text)).toHaveLength(MANY - 3600);
    expect([visitors.d.total, visitors.d.rows]).toEqual([MANY - 3600, MANY - 3600]);
  }, 60_000);

  it("has visitors whose visit began before the period and went on into it", async () => {
    const midnight = T0 + 40 * DAY;
    // [id, when the visit began, when it ended], in minutes from midnight.
    for (const [id, began, ended] of [["on", -20, 15], ["before", -20, -5], ["long-ago", -3000, -2990], ["in", 10, 20], ["open-tab", -20 * 1440, 30]] as const) {
      const [a, b] = [midnight + began * 60_000, midnight + ended * 60_000];
      await db.run("INSERT INTO visitors (site_id, id, first_seen, last_seen, sessions) VALUES ('site', ?, ?, ?, 1)", [id, a, a]);
      await db.run("INSERT INTO sessions (id, site_id, visitor_id, started_at, last_seen_at, channel) VALUES (?, 'site', ?, ?, ?, 'Direct')", [`visit-${id}`, id, a, b]);
    }
    try {
      const { d, text } = await at.inParts("visitors", { format: "json", from: "2026-07-11" });
      const rows = JSON.parse(text) as { id: string; last_seen: number }[];
      expect(rows.map((r) => r.id)).toEqual(["in", "on", "open-tab"]);
      expect(Number(rows[1].last_seen)).toBe(midnight + 15 * 60_000);
      expect([d.total, d.rows]).toEqual([3, 3]);
    } finally {
      for (const table of ["visitors", "sessions"]) await db.run(`DELETE FROM ${table} WHERE ${table === "visitors" ? "id" : "visitor_id"} IN ('on', 'before', 'long-ago', 'in', 'open-tab')`);
    }
  }, 60_000);

  it("has the failed payments that are this website's, without what only OpenRev needs", async () => {
    const add = (id: string, first: number, counts: number, site = "site") =>
      db.run(`INSERT INTO failed_payments (id, site_id, integration_id, provider, payment_id, kind, status, counts, amount, currency, value, value_currency, reason, attempts, first_failed_at, last_failed_at, look_at, forget_at)
              VALUES (?, ?, 'int', 'stripe', ?, 'renewal', 'open', ?, 2900, 'USD', 2900, 'USD', 'expired', 2, ?, ?, 1, 2)`, [id, site, `in_${id}`, counts, first, first + DAY]);
    await add("f1", T0, 1);
    await add("f2", T0 + DAY, 1);
    await add("unsure", T0 + DAY, 0);
    await add("theirs", T0 + DAY, 1, "other");
    const res = await at.get("failed_payments", "format=json");
    expect(res.headers.get("X-Total-Rows")).toBe("2");
    const rows = (await res.json()) as Record<string, unknown>[];
    expect(rows.map((r) => r.id)).toEqual(["f2", "f1"]);
    expect(rows[0]).toMatchObject({ provider: "stripe", payment_id: "in_f2", status: "open", reason: "expired" });
    for (const ours of ["integration_id", "counts", "look_at", "looks", "forget_at", "alerted_at"]) expect(rows[0]).not.toHaveProperty(ours);
    expect(ids(await (await at.get("failed_payments", "from=2026-06-02&to=2026-06-02")).text())).toEqual(["f2"]);
    expect(ids((await at.inParts("failed_payments", { format: "csv" })).text)).toEqual(["f2", "f1"]);
  });

  it("refuses what it can't understand", async () => {
    for (const query of ["from=2026-02-30", "from=yesterday", "to=2026-1-1", "from=2026-06-02&to=2026-06-01", "format=xls", "after=1", "after=1,2,n,abc,x", "after=1,2,s,%25E0,x"]) expect((await at.get("sessions", query)).status, query).toBe(400);
    expect((await at.get("users")).status).toBe(404);
  });
});

describe("who can download", () => {
  it("is for admins, and money for those who can see it", async () => {
    const db = await testDb();
    await fill(db);
    const { get } = await start(db);
    for (const kind of ["sessions", "visitors", "payments"]) expect((await get(kind, "part=1", "viewer")).status).toBe(403);
    for (const kind of ["payments", "failed_payments", "costs"]) {
      for (const query of ["", "part=1", "after=1,2,n,3,x"]) expect((await get(kind, query, "admin")).status).toBe(403);
    }
    expect((await get("visitors", "part=1", "admin")).status).toBe(200);
    invalidateSite("site");
  });
});

describe("while it runs", () => {
  /** `db`, with something that happens before the page number `n` is read. */
  const before = (db: Database, n: number, what: (db: Database) => Promise<unknown>): Database => {
    let pages = 0;
    return { ...db, all: async (sql, params) => (/ORDER BY .* LIMIT \d+$/.test(sql) && ++pages === n && (await what(db)), db.all(sql, params)) } as Database;
  };

  it("has everyone who was there when it began, also when they come back, and nobody who came later", async () => {
    const db = await testDb();
    await fill(db);
    const { inParts, rt } = await start(db);
    rt.db = before({ ...db, limitedQueries: true }, 2, async () => {
      const later = Date.now() + 1000;
      await db.run("UPDATE visitors SET last_seen = ? WHERE id = 'v999'", [later]);
      await db.run("INSERT INTO visitors (site_id, id, first_seen, last_seen) VALUES ('site', 'v9999', ?, ?)", [later, later]);
      await db.run("INSERT INTO sessions (id, site_id, visitor_id, started_at, last_seen_at, channel) VALUES ('new', 'site', 'v9999', ?, ?, 'Direct')", [later, later]);
    });
    const visitors = ids((await inParts("visitors", { format: "csv" })).text);
    expect([visitors.length, new Set(visitors).size, visitors.includes("v999"), visitors.includes("v9999")]).toEqual([MANY, MANY, true, false]);
    invalidateSite("site");
  });

  it("breaks off when a page can't be read, instead of ending like a whole file", async () => {
    const db = await testDb();
    await fill(db);
    const { app, rt, cookies } = await start(db);
    const server = serve({ fetch: app.fetch, port: 0, hostname: "127.0.0.1" });
    const quiet = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      await new Promise((resolve) => (server.listening ? resolve(null) : server.once("listening", resolve)));
      const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/sites/site/export/sessions`;
      const get = () => fetch(url, { headers: { Cookie: cookies.owner } });
      expect(ids(await (await get()).text())).toHaveLength(MANY);
      rt.db = before(db, 3, async () => Promise.reject(new Error("gone")));
      // Node may drop the connection before or after the first rows are out. Neither ends like a file.
      await expect(get().then((res) => res.text())).rejects.toThrow();
      // A problem before the first row is an error like any other.
      rt.db = before(db, 1, async () => Promise.reject(new Error("gone")));
      expect((await get()).status).toBe(500);
    } finally {
      quiet.mockRestore();
      await new Promise((resolve) => server.close(resolve));
      invalidateSite("site");
    }
  });

  it("lets other work go on between pages", async () => {
    const db = await testDb();
    await fill(db);
    const { get, rt } = await start(db);
    let turns = 0;
    const seen: number[] = [];
    rt.db = { ...db, all: async (sql, params) => (/LIMIT \d+$/.test(sql) && seen.push(turns), db.all(sql, params)) } as Database;
    for (const query of ["", "part=1"]) {
      seen.length = turns = 0;
      let on = true;
      const work = () => on && (turns++, setTimeout(work, 0));
      work();
      await (await get("sessions", query)).text();
      on = false;
      expect(seen).toHaveLength(3);
      expect(seen[1]).toBeGreaterThan(seen[0]);
      expect(seen[2]).toBeGreaterThan(seen[1]);
    }
    invalidateSite("site");
  });

  it("leaves D1 alone between pages", async () => {
    const db = await testDb();
    await fill(db);
    const { get, inParts, rt } = await start(db);
    rt.paidPlan = true;
    let busy = 0;
    const times: number[] = [];
    rt.db = { ...db, limitedQueries: true, busyMs: () => busy, all: async (sql, params) => (times.push(Date.now()), (busy += 40), db.all(sql, params)) } as Database;
    await (await get("sessions")).text();
    // Each page took 40 ms of the database's time, so it rests for 80.
    const gaps = times.slice(-3).map((t, i, all) => (i ? t - all[i - 1] : 0)).slice(1);
    for (const gap of gaps) expect(gap).toBeGreaterThanOrEqual(75);
    // In parts, the dashboard hears how long it took and rests.
    busy = 0;
    const res = await get("sessions", "part=1");
    expect(res.headers.get("Server-Timing")).toMatch(/^db;dur=\d+$/);
    expect((await inParts("sessions", { format: "csv" })).parts).toBe(3);
    invalidateSite("site");
  });

  it("refuses a whole file with more rows than Workers Paid can surely send", async () => {
    const db = await testDb();
    await fill(db);
    const { get, rt } = await start(db);
    rt.paidPlan = true;
    let n = 1_000_000;
    rt.db = { ...db, limitedQueries: true, first: async (sql, params) => (/^SELECT COUNT\(\*\) AS n FROM sessions/.test(sql) ? { n } : db.first(sql, params)) } as Database;
    const fits = await get("sessions");
    expect(fits.status).toBe(200);
    await fits.body?.cancel();
    n++;
    expect((await get("sessions")).status).toBe(422);
    expect((await get("sessions", "part=1")).status).toBe(200);
    invalidateSite("site");
  });

  it("doesn't read all rows at once or sort them", async () => {
    const db = await testDb();
    await fill(db);
    const { inParts, rt } = await start(db);
    const seen: [string, unknown[]][] = [];
    rt.db = { ...db, all: async (sql, params) => (/LIMIT \d+$/.test(sql) && seen.push([sql, params ?? []]), db.all(sql, params)), first: async (sql, params) => (/COUNT.*FROM visitors v/.test(sql) && counts.push([sql, params ?? []]), db.first(sql, params)) } as Database;
    const counts: [string, unknown[]][] = [];
    for (const kind of ["sessions", "events", "payments", "failed_payments", "costs", "visitors"]) await inParts(kind, { format: "csv" });
    expect(seen.length).toBeGreaterThan(8);
    for (const [sql, params] of seen) {
      const plan = (await db.all<{ detail: string }>(`EXPLAIN QUERY PLAN ${sql}`, params as never)).map((r) => r.detail).join("; ");
      expect(plan, sql).not.toMatch(/SCAN|TEMP B-TREE FOR ORDER BY/);
      // Each visitor's own visits, not all of the website for each of them.
      if (/FROM visitors v/.test(sql)) expect(plan).toMatch(/sessions_visitor \(site_id=\? AND visitor_id=\?\)/);
    }
    const plan = (await db.all<{ detail: string }>(`EXPLAIN QUERY PLAN ${counts[0][0]}`, counts[0][1] as never)).map((r) => r.detail).join("; ");
    expect(plan).toMatch(/visitors_last_seen .*sessions_visitor \(site_id=\? AND visitor_id=\?\)/);
    invalidateSite("site");
  });
});

describe("the dashboard's download", () => {
  const part = (rows: number, next: string | null, more: Record<string, string> = {}) => new Response("x".repeat(rows), { headers: { "X-Rows": String(rows), ...(next ? { "X-Next": next } : { "X-Last": "1" }), ...more } });
  const first = { "X-Total-Rows": "9", "Content-Disposition": 'attachment; filename="a.csv"' };

  it("asks again when the server is busy or the connection breaks, and goes on from the last part", async () => {
    const answers = [part(3, "a", first), new Error("network"), new Response("{}", { status: 503, headers: { "Retry-After": "2" } }), part(6, "b"), part(9, null)];
    const asked: (string | null)[] = [];
    const d = newDownload();
    await download(d, async (after) => {
      asked.push(after);
      const a = answers.shift()!;
      if (a instanceof Error) throw a;
      return a;
    }, () => {}, undefined, noSleep);
    expect(asked).toEqual([null, "a", "a", "a", "b"]);
    expect([d.rows, d.total, d.done, d.file, d.parts.length]).toEqual([9, 9, true, "a.csv", 3]);
  });

  it("keeps what it has when it stops, and can continue", async () => {
    const d = newDownload();
    let asked = 0;
    let works = false;
    const get = async (after: string | null) => {
      asked++;
      if (!after) return part(3, "a", first);
      if (!works) throw new Error("offline");
      return part(9, null);
    };
    await expect(download(d, get, () => {}, undefined, noSleep)).rejects.toThrow("offline");
    expect([asked, d.done, d.rows, d.after]).toEqual([1 + PART_TRIES, false, 3, "a"]);
    works = true;
    await download(d, get, () => {}, undefined, noSleep);
    expect([d.done, d.parts.length]).toEqual([true, 2]);
  });

  it("stops at once when the server says no, or when it's canceled", async () => {
    let asked = 0;
    await expect(download(newDownload(), async () => (asked++, new Response('{"error":"Not for you"}', { status: 403 })), () => {}, undefined, noSleep)).rejects.toThrow("Not for you");
    const ctrl = new AbortController();
    ctrl.abort();
    await expect(download(newDownload(), async () => (asked++, Promise.reject(new Error("aborted"))), () => {}, ctrl.signal, noSleep)).rejects.toThrow("aborted");
    expect(asked).toBe(2);
  });

  it("doesn't take a part for the whole when a proxy removes the headers", async () => {
    const d = newDownload();
    await expect(download(d, async () => new Response("a,b\n1,2"), () => {}, undefined, noSleep)).rejects.toThrow("proxy");
    expect(d.done).toBe(false);
    await expect(download(newDownload(), async () => part(3, null), () => {}, undefined, noSleep)).rejects.toThrow("proxy");
    // Only X-Next is gone, from the first part or a later one.
    const without = (res: Response) => (res.headers.delete("X-Next"), res);
    const one = newDownload();
    await expect(download(one, async () => without(part(3, "a", first)), () => {}, undefined, noSleep)).rejects.toThrow("proxy");
    expect([one.done, one.parts.length]).toEqual([false, 0]);
    const two = newDownload();
    await expect(download(two, async (after) => (after ? without(part(6, "b")) : part(3, "a", first)), () => {}, undefined, noSleep)).rejects.toThrow("proxy");
    expect([two.done, two.rows, two.after]).toEqual([false, 3, "a"]);
  });
});
