import { DatabaseSync } from "node:sqlite";
import { describe, expect, it, vi } from "vitest";
import type { D1DatabaseBinding, D1PreparedStatement } from "../src/server/db/d1";

// The Worker entry imports cloudflare:sockets for SMTP, which only exists on Workers.
vi.mock("cloudflare:sockets", () => ({ connect: vi.fn() }));
// The scheduler's FX job would fetch rates from the network.
vi.mock("../src/server/lib/currency", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/server/lib/currency")>()),
  getRates: async () => ({}),
}));

const { default: worker } = await import("../src/runtime/cloudflare");

/** A D1 binding over an in-memory SQLite database: enough of the API for OpenRev's adapter. */
function fakeD1(): D1DatabaseBinding {
  const db = new DatabaseSync(":memory:");
  const statement = (sql: string, params: unknown[] = []): D1PreparedStatement => ({
    bind: (...values) => statement(sql, values),
    all: async <T>() => ({ results: db.prepare(sql).all(...(params as never[])) as T[] }),
    first: async <T>() => (db.prepare(sql).get(...(params as never[])) as T) ?? null,
    run: async () => ({ meta: { changes: Number(db.prepare(sql).run(...(params as never[])).changes) } }),
  });
  return {
    prepare: (sql) => statement(sql),
    batch: async (statements) => {
      db.exec("BEGIN");
      try {
        const out = [];
        for (const s of statements) out.push(await s.run());
        db.exec("COMMIT");
        return out;
      } catch (err) {
        db.exec("ROLLBACK");
        throw err;
      }
    },
  };
}

const ctx = () => {
  const pending: Promise<unknown>[] = [];
  return { waitUntil: (p: Promise<unknown>) => void pending.push(p.catch(() => {})), settle: () => Promise.all(pending) };
};
const cronRequest = (init: RequestInit = {}) => new Request("https://analytics.example.com/api/cron", { method: "POST", ...init });

describe("Cloudflare runtime: /api/cron for Workers without Cron Triggers", () => {
  it("doesn't exist unless CRON_SECRET is set", async () => {
    const env = { DB: fakeD1(), OPENREV_SECRET: "test-secret" };
    const c = ctx();
    const res = await worker.fetch(cronRequest({ headers: { Authorization: "Bearer anything" } }), env, c);
    expect(res.status).toBe(404);
    await c.settle();
  });

  it("runs the scheduled jobs for a caller with the secret, and refuses everyone else", async () => {
    const env = { DB: fakeD1(), OPENREV_SECRET: "test-secret", CRON_SECRET: "cron-secret-for-tests" };
    const c = ctx();
    expect((await worker.fetch(new Request("https://analytics.example.com/api/cron"), env, c)).status).toBe(405);
    expect((await worker.fetch(cronRequest(), env, c)).status).toBe(401);
    expect((await worker.fetch(cronRequest({ headers: { Authorization: "Bearer wrong" } }), env, c)).status).toBe(401);

    // The first call sets up the empty database, which takes most of a run's queries. So most jobs wait for the next one.
    const setUp = await worker.fetch(cronRequest({ headers: { Authorization: "Bearer cron-secret-for-tests" } }), env, c);
    const first = (await setUp.json()) as { ok: boolean; ran: string[] };
    expect(first.ok).toBe(true);
    expect(first.ran).not.toContain("fx-rates");
    const res = await worker.fetch(cronRequest({ headers: { Authorization: "Bearer cron-secret-for-tests" } }), env, c);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { ok: boolean; ran: string[] };
    expect(body.ok).toBe(true);
    expect(body.ran).toEqual(expect.arrayContaining(["fx-rates"]));
    // Each job records its last run, so an immediate second call repeats none of them.
    const again = (await (await worker.fetch(cronRequest({ headers: { Authorization: "Bearer cron-secret-for-tests" } }), env, c)).json()) as {
      ran: string[];
    };
    expect(again.ran).not.toContain("fx-rates");
    // The rest of the app is unaffected.
    const health = await worker.fetch(new Request("https://analytics.example.com/api/health"), env, c);
    expect(await health.json()).toMatchObject({ ok: true, platform: "cloudflare" });
    await c.settle();
  });
});

describe("Cloudflare runtime: PROVISIONING_SECRET", () => {
  const json = (url: string, body: unknown, headers: Record<string, string> = {}) =>
    new Request(url, { method: "POST", headers: { "Content-Type": "application/json", "CF-Connecting-IP": "10.4.0.1", ...headers }, body: JSON.stringify(body) });

  it("without it, there's no set-up route and the first sign-up works as before", async () => {
    const env = { DB: fakeD1(), OPENREV_SECRET: "test-secret" };
    const c = ctx();
    const setup = await worker.fetch(json("https://analytics.example.com/api/setup/owner", { email: "owner@example.com" }, { Authorization: "Bearer anything" }), env, c);
    expect(setup.status).toBe(404);
    const signup = await worker.fetch(json("https://analytics.example.com/api/auth/signup", { email: "first@example.com", password: "supersecret" }), env, c);
    expect(signup.status).toBe(200);
    await c.settle();
  });

  it("with it, sign-up can't take the fresh instance, and the caller holding it sets up the owner", async () => {
    const env = { DB: fakeD1(), OPENREV_SECRET: "test-secret", PROVISIONING_SECRET: "provisioning-secret-for-tests" };
    const c = ctx();
    const signup = await worker.fetch(json("https://analytics.example.com/api/auth/signup", { email: "squatter@example.com", password: "supersecret" }), env, c);
    expect(signup.status).toBe(403);
    const url = "https://analytics.example.com/api/setup/owner";
    expect((await worker.fetch(new Request(url), env, c)).status).toBe(405);
    expect((await worker.fetch(json(url, { email: "owner@example.com" }, { Authorization: "Bearer wrong" }), env, c)).status).toBe(401);
    const setup = await worker.fetch(json(url, { email: "owner@example.com" }, { Authorization: "Bearer provisioning-secret-for-tests" }), env, c);
    expect(setup.status).toBe(200);
    const body = (await setup.json()) as { user: { email: string; is_admin: number }; setPasswordUrl: string };
    expect(body.user).toMatchObject({ email: "owner@example.com", is_admin: 1 });
    expect(body.setPasswordUrl).toMatch(/^https:\/\/analytics\.example\.com\/reset-password#[a-f0-9]{64}$/);
    const again = await worker.fetch(json(url, { email: "other@example.com" }, { Authorization: "Bearer provisioning-secret-for-tests" }), env, c);
    expect(again.status).toBe(409);
    await c.settle();
  });

  it("lets a caller holding the secret read instance usage", async () => {
    const env = { DB: fakeD1(), OPENREV_SECRET: "test-secret", PROVISIONING_SECRET: "provisioning-secret-for-tests" };
    const c = ctx();
    const usage = (authorization?: string) =>
      worker.fetch(new Request("https://analytics.example.com/api/usage", authorization ? { headers: { Authorization: authorization } } : {}), env, c);
    expect((await usage()).status).toBe(401);
    expect((await usage("Bearer wrong")).status).toBe(401);
    const res = await usage("Bearer provisioning-secret-for-tests");
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ timezone: "UTC", sites: [] });
    await c.settle();
  });
});

describe("Cloudflare runtime: share links use the Cache API", () => {
  /** caches.default for the test: a Map of responses, as the Workers runtime provides. */
  function installCaches() {
    const store = new Map<string, Response>();
    const cache = {
      match: async (key: string) => store.get(key)?.clone(),
      put: async (key: string, res: Response) => void store.set(key, res),
    };
    (globalThis as unknown as { caches?: unknown }).caches = { default: cache };
    return store;
  }

  async function withSharedSite(env: { DB: D1DatabaseBinding }, c: ReturnType<typeof ctx>) {
    // The first request runs the migrations.
    await worker.fetch(new Request("https://analytics.example.com/api/health"), env as never, c);
    await env.DB.prepare("INSERT INTO sites (id, domain, name, timezone, currency, settings, share_token, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
      .bind("site_cf", "example.com", "Example", "UTC", "USD", "{}", "cfsharetoken123456", Date.now())
      .run();
  }

  it("caches share-link stats in caches.default, for SHARE_CACHE_SECONDS", async () => {
    const store = installCaches();
    try {
      const env = { DB: fakeD1(), OPENREV_SECRET: "test-secret", SHARE_CACHE_SECONDS: "30" };
      const c = ctx();
      await withSharedSite(env, c);
      const url = "https://analytics.example.com/api/share/cfsharetoken123456/stats/overview?period=7d";
      const first = await worker.fetch(new Request(url), env, c);
      expect(first.status).toBe(200);
      expect(first.headers.get("X-OpenRev-Cache")).toBe("MISS");
      await c.settle();
      expect(store.size).toBe(1);
      expect([...store.values()][0].headers.get("Cache-Control")).toBe("public, max-age=30");
      const second = await worker.fetch(new Request(url), env, c);
      expect(second.headers.get("X-OpenRev-Cache")).toBe("HIT");
      expect(await second.json()).toEqual(await first.json());
      await c.settle();
    } finally {
      delete (globalThis as unknown as { caches?: unknown }).caches;
    }
  });

  it("turns the cache off with SHARE_CACHE_SECONDS 0, as a number or a string", async () => {
    const store = installCaches();
    try {
      for (const off of [0, "0"]) {
        const env = { DB: fakeD1(), OPENREV_SECRET: "test-secret", SHARE_CACHE_SECONDS: off };
        const c = ctx();
        await withSharedSite(env, c);
        const res = await worker.fetch(new Request("https://analytics.example.com/api/share/cfsharetoken123456/stats/overview?period=7d"), env, c);
        expect(res.status).toBe(200);
        expect(res.headers.get("X-OpenRev-Cache")).toBeNull();
        await c.settle();
      }
      expect(store.size).toBe(0);
    } finally {
      delete (globalThis as unknown as { caches?: unknown }).caches;
    }
  });

  it("works without the Cache API", async () => {
    const env = { DB: fakeD1(), OPENREV_SECRET: "test-secret" };
    const c = ctx();
    await withSharedSite(env, c);
    const res = await worker.fetch(new Request("https://analytics.example.com/api/share/cfsharetoken123456/stats/overview?period=7d"), env, c);
    expect(res.status).toBe(200);
    expect(res.headers.get("X-OpenRev-Cache")).toBeNull();
    await c.settle();
  });
});
