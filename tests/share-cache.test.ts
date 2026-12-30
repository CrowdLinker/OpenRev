import { beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../src/server/app";
import type { Runtime } from "../src/server/context";
import type { Database } from "../src/server/db/types";
import { CACHE_STATUS_HEADER, type ResponseCache } from "../src/server/lib/share-cache";
import { ingestEvent } from "../src/server/services/ingest";
import { recordPayment } from "../src/server/services/payments";
import { getSite } from "../src/server/services/sites";
import { testDb } from "./helpers";

// Public share links are read-only and the same for every viewer, so on runtimes with a response cache (the Workers
// Cache API) their stats are cached briefly: a dashboard opened by many people costs one set of queries a minute.

const BASE = "http://openrev.test";
const TOKEN = "cachedsharetoken42";
const CHROME = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36";

/** An in-memory stand-in for the Cache API: keeps each response with the max-age it was stored with. */
function memoryCache() {
  const store = new Map<string, { body: string; status: number; headers: [string, string][]; maxAge: number }>();
  let broken = false;
  const cache: ResponseCache = {
    async match(key) {
      if (broken) throw new Error("cache unavailable");
      const e = store.get(key);
      return e ? new Response(e.body, { status: e.status, headers: e.headers }) : undefined;
    },
    async put(key, res) {
      const maxAge = Number(/max-age=(\d+)/.exec(res.headers.get("Cache-Control") ?? "")?.[1]);
      store.set(key, { body: await res.text(), status: res.status, headers: [...res.headers], maxAge });
    },
  };
  return { cache, store, break: () => (broken = true) };
}

/** Counts the queries that read sessions: the stats a cached response doesn't run again. */
function counting(db: Database) {
  let reads = 0;
  const count = (sql: string) => {
    if (sql.includes("FROM sessions")) reads++;
  };
  const wrapped: Database = {
    ...db,
    dialect: db.dialect,
    all: (sql, params) => (count(sql), db.all(sql, params)),
    first: (sql, params) => (count(sql), db.first(sql, params)),
  };
  return { db: wrapped, reads: () => reads };
}

let rt: Runtime;
let mem: ReturnType<typeof memoryCache>;
let reads: () => number;
let pending: Promise<unknown>[];
let app: ReturnType<typeof createApp>;

async function get(path: string, init?: RequestInit) {
  const res = await app.request(`${BASE}/api/share/${TOKEN}/stats${path}`, init);
  const body = await res.text();
  await Promise.all(pending);
  return { status: res.status, cache: res.headers.get(CACHE_STATUS_HEADER), headers: res.headers, body, json: () => JSON.parse(body) };
}

beforeEach(async () => {
  const base = await testDb();
  await base.run("INSERT INTO sites (id, domain, name, timezone, currency, settings, share_token, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)", [
    "site_cache",
    "example.com",
    "Example",
    "UTC",
    "USD",
    "{}",
    TOKEN,
    Date.now() - 86_400_000,
  ]);
  const counted = counting(base);
  reads = counted.reads;
  mem = memoryCache();
  pending = [];
  rt = { platform: "cloudflare", db: counted.db, config: { secret: "test-secret" }, waitUntil: (p) => void pending.push(p), responseCache: mem.cache };
  app = createApp(() => rt);
  const meta = { ip: "1.2.3.4", userAgent: CHROME, geo: { country: "US" } };
  await ingestEvent(rt, { type: "pageview", websiteId: "site_cache", href: "https://example.com/", visitorId: "visitor-cache-0001", sessionId: "session-cache-0001" }, meta);
  const site = (await getSite(rt.db, "site_cache"))!;
  await recordPayment(rt, site, { provider: "stripe", transactionId: "pi_cache", type: "new", amount: 4900, currency: "USD", visitorId: "visitor-cache-0001" });
  await Promise.all(pending);
});

describe("share-link stats cache", () => {
  it("answers the same request from the cache without querying again", async () => {
    const first = await get("/overview?period=30d");
    expect(first.status).toBe(200);
    expect(first.cache).toBe("MISS");
    const queried = reads();
    expect(queried).toBeGreaterThan(0);

    const second = await get("/overview?period=30d");
    expect(second.status).toBe(200);
    expect(second.cache).toBe("HIT");
    expect(second.body).toBe(first.body);
    expect(second.json().current.visitors).toBe(1);
    expect(reads()).toBe(queried);
    // Browsers don't get the stored max-age, and the usual headers are still set.
    expect(second.headers.get("Cache-Control")).toBeNull();
    expect(second.headers.get("X-Content-Type-Options")).toBe("nosniff");
    expect(second.headers.get("Content-Type")).toContain("application/json");
  });

  it("says that the database had nothing to do, and still that the website is a busy one", async () => {
    let busy = 0;
    rt.db = { ...rt.db, limitedQueries: true, busyMs: () => (busy += 700) };
    const timing = async (path: string) => (await get(path)).headers.get("Server-Timing");
    expect(await timing("/notes?period=7d")).toMatch(/^db;dur=[1-9]\d*$/);
    expect(await timing("/notes?period=7d")).toBe("db;dur=0");
    await rt.db.run("UPDATE sites SET raw_days = 9");
    expect(await timing("/notes?period=7d")).toMatch(/^db;dur=[1-9]\d*, busy$/);
    expect(await timing("/notes?period=7d")).toBe("db;dur=0, busy");
  });

  it("keys on the report, period and filters, not on the order of the parameters", async () => {
    await get("/breakdown/source?period=30d&limit=10");
    expect((await get("/breakdown/source?limit=10&period=30d")).cache).toBe("HIT");
    expect((await get("/breakdown/source?period=7d&limit=10")).cache).toBe("MISS");
    expect((await get("/breakdown/country?period=30d&limit=10")).cache).toBe("MISS");
    expect((await get(`/breakdown/source?period=30d&limit=10&filter_country=US`)).cache).toBe("MISS");
  });

  it("caches range reports for a minute, and the live counter and realtime feed for 10 seconds", async () => {
    await get("/overview?period=30d");
    await get("/live");
    await get("/realtime");
    const ages = Object.fromEntries([...mem.store].map(([key, e]) => [key.replace(/^.*\/stats/, ""), e.maxAge]));
    expect(ages).toEqual({ "/overview?period=30d": 60, "/live": 10, "/realtime": 10 });

    rt.config.shareCacheSeconds = 5;
    await get("/overview?period=7d");
    await get("/live?x=1");
    expect(mem.store.get([...mem.store.keys()].find((k) => k.endsWith("/overview?period=7d"))!)?.maxAge).toBe(5);
    expect(mem.store.get([...mem.store.keys()].find((k) => k.endsWith("/live?x=1"))!)?.maxAge).toBe(5);
  });

  it("is off with shareCacheSeconds 0 and on runtimes without a cache", async () => {
    rt.config.shareCacheSeconds = 0;
    expect((await get("/overview?period=30d")).cache).toBeNull();
    expect(mem.store.size).toBe(0);

    rt.config.shareCacheSeconds = undefined;
    rt.responseCache = undefined;
    expect((await get("/overview?period=30d")).status).toBe(200);
    expect((await get("/overview?period=30d")).cache).toBeNull();
  });

  it("stops serving cached answers as soon as the website's sharing settings change", async () => {
    const before = await get("/overview?period=30d");
    expect(before.json().current.revenue).toBe(4900);

    await rt.db.run("UPDATE sites SET settings = ? WHERE id = ?", [JSON.stringify({ hideRevenue: true }), "site_cache"]);
    const after = await get("/overview?period=30d");
    expect(after.cache).toBe("MISS");
    expect(after.json().current.revenue).toBeUndefined();
  });

  it("never answers for a disabled share link", async () => {
    expect((await get("/overview?period=30d")).cache).toBe("MISS");
    await rt.db.run("UPDATE sites SET share_token = NULL WHERE id = ?", ["site_cache"]);
    expect((await get("/overview?period=30d")).status).toBe(404);
  });

  it("doesn't cache errors or POST requests", async () => {
    expect((await get("/breakdown/nope?period=30d")).status).toBe(400);
    const preview = await get("/funnels/preview?period=30d", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ steps: [{ type: "page", value: "/" }] }),
    });
    expect(preview.status).toBe(200);
    expect(preview.cache).toBeNull();
    expect(mem.store.size).toBe(0);
  });

  it("still answers when the cache fails", async () => {
    mem.break();
    const res = await get("/overview?period=30d");
    expect(res.status).toBe(200);
    expect(res.json().current.visitors).toBe(1);
  });
});
