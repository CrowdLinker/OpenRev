import { describe, expect, it, vi } from "vitest";
import { createVercelHandler, databaseUrl } from "../src/runtime/vercel";
import { nodeSqliteDatabase } from "../src/server/db/sqlite-node";

// The scheduler's FX job would fetch rates from the network.
vi.mock("../src/server/lib/currency", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/server/lib/currency")>()),
  getRates: async () => ({}),
}));

const ENV = { DATABASE_URL: "postgres://user:pass@db.example/openrev", OPENREV_SECRET: "test-secret" };
const T = 3_600_000 * 493_333; // on the hour, so hourly alerts aren't due

/** A handler on an empty in-memory database, with the background tasks it hands to waitUntil. */
async function setup(env: Record<string, string> = ENV, now = () => T) {
  const background: Promise<unknown>[] = [];
  const db = await nodeSqliteDatabase(":memory:");
  const handler = createVercelHandler({ env, openDatabase: async () => db, waitUntil: (p) => background.push(p), now });
  return { ...handler, db, background, settle: () => Promise.all(background) };
}

describe("Vercel runtime", () => {
  it("takes the PostgreSQL URL from DATABASE_URL, then POSTGRES_URL", () => {
    expect(databaseUrl({ DATABASE_URL: "postgres://a/b", POSTGRES_URL: "postgres://c/d" })).toBe("postgres://a/b");
    expect(databaseUrl({ POSTGRES_URL: "postgresql://c/d" })).toBe("postgresql://c/d");
    expect(databaseUrl({ DATABASE_URL: "./data/openrev.db", POSTGRES_URL: "postgres://c/d" })).toBe("postgres://c/d");
    expect(databaseUrl({})).toBeNull();
  });

  it("explains a missing database instead of failing", async () => {
    const { fetch } = createVercelHandler({ env: {} });
    const res = await fetch(new Request("https://openrev.vercel.app/api/health"));
    expect(res.status).toBe(503);
    expect((await res.json()).error).toMatch(/DATABASE_URL/);
  });

  it("serves the API as the vercel platform and migrates an empty database", async () => {
    const { fetch, settle } = await setup();
    const health = await fetch(new Request("https://openrev.vercel.app/api/health"));
    expect(await health.json()).toMatchObject({ ok: true, platform: "vercel" });
    const instance = await fetch(new Request("https://openrev.vercel.app/api/instance"));
    expect(await instance.json()).toMatchObject({ hasUsers: false, signupEnabled: true });
    await settle();
  });

  it("starts the scheduler from requests at most once a minute per instance", async () => {
    let now = T;
    const { fetch, db, background, settle } = await setup(ENV, () => now);
    await fetch(new Request("https://openrev.vercel.app/api/health"));
    await fetch(new Request("https://openrev.vercel.app/api/health"));
    expect(background).toHaveLength(1);
    await settle();
    expect((await db.all<{ name: string }>("SELECT name FROM jobs ORDER BY name")).map((r) => r.name)).toEqual([
      "ads",
      "alert-secrets",
      "checkout-hints",
      "cleanup",
      "explain-payments",
      "fx-rates",
      "health",
      "heatmaps",
      "installs",
      "replay",
      "search-console",
      "site-check",
      "social",
      "speed-rates",
    ]);
    now += 61_000;
    await fetch(new Request("https://openrev.vercel.app/api/health"));
    expect(background).toHaveLength(2);
    await settle();
  });

  it("reads PROVISIONING_SECRET: the owner set-up route exists, and sign-up can't create the first account", async () => {
    const { fetch, settle } = await setup({ ...ENV, PROVISIONING_SECRET: "provisioning-secret-for-tests" });
    const post = (path: string, body: unknown, headers: Record<string, string> = {}) =>
      fetch(new Request(`https://openrev.vercel.app${path}`, { method: "POST", headers: { "Content-Type": "application/json", ...headers }, body: JSON.stringify(body) }));
    expect((await post("/api/auth/signup", { email: "squatter@example.com", password: "supersecret" })).status).toBe(403);
    const owner = await post("/api/setup/owner", { email: "owner@example.com" }, { Authorization: "Bearer provisioning-secret-for-tests" });
    expect(owner.status).toBe(200);
    expect((await owner.json()).user).toMatchObject({ email: "owner@example.com", is_admin: 1 });
    await settle();
  });

  it("requires CRON_SECRET on /api/cron when the project has one", async () => {
    const { fetch, settle } = await setup({ ...ENV, CRON_SECRET: "s3cret" });
    const denied = await fetch(new Request("https://openrev.vercel.app/api/cron", { headers: { authorization: "Bearer nope" } }));
    expect(denied.status).toBe(401);
    expect((await fetch(new Request("https://openrev.vercel.app/api/cron"))).status).toBe(401);
    const ok = await fetch(new Request("https://openrev.vercel.app/api/cron", { headers: { authorization: "Bearer s3cret" } }));
    expect(ok.status).toBe(200);
    expect((await ok.json()).ran.sort()).toEqual(["ads", "alert-secrets", "checkout-hints", "cleanup", "explain-payments", "fx-rates", "health", "heatmaps", "installs", "replay", "search-console", "site-check", "social", "speed-rates"]);
    await settle();
  });

  it("limits /api/cron like request-started runs when there is no CRON_SECRET", async () => {
    const { fetch, settle } = await setup();
    const first = await fetch(new Request("https://openrev.vercel.app/api/cron"));
    expect((await first.json()).ran).toHaveLength(14);
    const again = await fetch(new Request("https://openrev.vercel.app/api/cron"));
    expect(await again.json()).toEqual({ ok: true, ran: [] });
    await settle();
  });

  it("lets a caller holding PROVISIONING_SECRET read instance usage", async () => {
    const { fetch, settle } = await setup({ ...ENV, PROVISIONING_SECRET: "provisioning-secret-for-tests" });
    const usage = (authorization?: string) =>
      fetch(new Request("https://openrev.vercel.app/api/usage", authorization ? { headers: { Authorization: authorization } } : {}));
    expect((await usage()).status).toBe(401);
    expect((await usage("Bearer wrong")).status).toBe(401);
    const res = await usage("Bearer provisioning-secret-for-tests");
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ timezone: "UTC", sites: [] });
    await settle();
  });
});
