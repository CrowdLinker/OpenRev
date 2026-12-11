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
const cronRequest = (init: RequestInit = {}) => new Request("https://t-a1.openrev.si/api/cron", { method: "POST", ...init });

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
    expect((await worker.fetch(new Request("https://t-a1.openrev.si/api/cron"), env, c)).status).toBe(405);
    expect((await worker.fetch(cronRequest(), env, c)).status).toBe(401);
    expect((await worker.fetch(cronRequest({ headers: { Authorization: "Bearer wrong" } }), env, c)).status).toBe(401);

    const res = await worker.fetch(cronRequest({ headers: { Authorization: "Bearer cron-secret-for-tests" } }), env, c);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { ok: boolean; ran: string[] };
    expect(body.ok).toBe(true);
    expect(body.ran).toEqual(expect.arrayContaining(["cleanup"]));
    // Each job records its last run, so an immediate second call repeats none of them.
    const again = (await (await worker.fetch(cronRequest({ headers: { Authorization: "Bearer cron-secret-for-tests" } }), env, c)).json()) as {
      ran: string[];
    };
    expect(again.ran).not.toContain("cleanup");
    // The rest of the app is unaffected.
    const health = await worker.fetch(new Request("https://t-a1.openrev.si/api/health"), env, c);
    expect(await health.json()).toMatchObject({ ok: true, platform: "cloudflare" });
    await c.settle();
  });
});

describe("Cloudflare runtime: PROVISIONING_SECRET", () => {
  it("lets a caller holding the secret read instance usage", async () => {
    const env = { DB: fakeD1(), OPENREV_SECRET: "test-secret", PROVISIONING_SECRET: "provisioning-secret-for-tests" };
    const c = ctx();
    const usage = (authorization?: string) =>
      worker.fetch(new Request("https://t-a1.openrev.si/api/usage", authorization ? { headers: { Authorization: authorization } } : {}), env, c);
    expect((await usage()).status).toBe(401);
    expect((await usage("Bearer wrong")).status).toBe(401);
    const res = await usage("Bearer provisioning-secret-for-tests");
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ timezone: "UTC", sites: [] });
    await c.settle();
  });
});
