import { describe, expect, it, vi } from "vitest";
import { runScheduled } from "../src/server/services/scheduler";
import type { Database } from "../src/server/db/types";
import { testDb, testRuntime } from "./helpers";
import { pgliteDb } from "./pglite";

// What each sync saw of the shared budget when it started. Each one then spends 500 statements.
const calls = vi.hoisted(() => [] as { job: string; left: number | undefined }[]);
const spend = (job: string) => async (_rt: unknown, _now: number, budget?: { left: number; wrote: boolean }) => {
  calls.push({ job, left: budget?.left });
  if (budget) {
    budget.left -= 500;
    budget.wrote = true;
  }
};

vi.mock("../src/server/services/search-console", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/server/services/search-console")>()),
  syncAllSearchConsole: (...args: [unknown, number, { left: number; wrote: boolean }?]) => spend("search-console")(...args),
}));
vi.mock("../src/server/services/social", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/server/services/social")>()),
  syncAllSocial: (...args: [unknown, number, { left: number; wrote: boolean }?]) => spend("social")(...args),
}));
vi.mock("../src/server/services/ads", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/server/services/ads")>()),
  syncAllAds: (...args: [unknown, number, { left: number; wrote: boolean }?]) => spend("ads")(...args),
}));
vi.mock("../src/server/lib/currency", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/server/lib/currency")>()),
  getRates: async () => ({}),
}));

describe("scheduler", () => {
  it("gives the syncs one statement budget per run, and they take turns going first", async () => {
    const rt = await testRuntime(await testDb());
    const t = 600_000 * 2_960_000; // the start of a 10-minute slot, at minute 0 so alerts don't run
    await runScheduled(rt, t);
    await runScheduled(rt, t + 600_000);
    await runScheduled(rt, t + 1_200_000);
    expect(calls.map((c) => c.left)).toEqual([600, 100, -400, 600, 100, -400, 600, 100, -400]);
    const order = [0, 3, 6].map((i) => calls.slice(i, i + 3).map((c) => c.job));
    expect(new Set(order.map((o) => o[0]))).toEqual(new Set(["search-console", "social", "ads"]));
    for (const o of order) expect([...o].sort()).toEqual(["ads", "search-console", "social"]);
  });

  it.each([
    ["SQLite", () => testDb()],
    ["PostgreSQL", () => pgliteDb()],
  ])("runs each job once when two instances start the scheduler at the same moment (%s)", async (_name, makeDb) => {
    const db = await makeDb();
    const [a, b] = [await testRuntime(db), await testRuntime(db)];
    const t = 3_600_000 * 493_333 + 600_000; // 10 minutes past the hour, so that hour's alerts are due too
    const ran = (await Promise.all([runScheduled(a, t), runScheduled(b, t)])).flat();
    expect(ran.sort()).toEqual(["ads", "alert-secrets", "alerts:493333", "cleanup", "explain-payments", "fx-rates", "health", "installs", "replay", "search-console", "site-check", "social", "speed-rates"]);
    expect(await runScheduled(b, t + 60_000)).toEqual([]);
    expect((await runScheduled(b, t + 600_000)).sort()).toEqual(["ads", "explain-payments", "health", "installs", "replay", "search-console", "site-check", "social"]);
    // Alert destinations left in plain text are encrypted 200 at a time, so the job comes back hourly, not daily.
    expect(await runScheduled(b, t + 3_000_000)).not.toContain("alert-secrets");
    expect(await runScheduled(b, t + 3_600_000)).toContain("alert-secrets");
  });

  it("runs the other jobs when one can't even be claimed", async () => {
    const db = await testDb();
    // As when a job used up D1's queries for the invocation: claiming the next one fails.
    const failing: Database = {
      dialect: db.dialect,
      all: (sql, params) => db.all(sql, params),
      first: (sql, params) => db.first(sql, params),
      run: (sql, params) =>
        sql.startsWith("INSERT INTO jobs") && params?.[0] === "alert-secrets" ? Promise.reject(new Error("Too many API requests")) : db.run(sql, params),
      batch: (list) => db.batch(list),
      exec: (sql) => db.exec(sql),
    };
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const ran = await runScheduled(await testRuntime(failing), 3_600_000 * 493_333 + 600_000);
      expect(ran.sort()).toEqual(["ads", "alerts:493333", "cleanup", "explain-payments", "fx-rates", "health", "installs", "replay", "search-console", "site-check", "social", "speed-rates"]);
      expect(error).toHaveBeenCalledWith("[openrev] scheduled job alert-secrets failed:", expect.any(Error));
    } finally {
      error.mockRestore();
    }
  });

  it("spreads clean-up and Site Health over runs on Cloudflare, whose free plan allows few queries", async () => {
    const rt = { ...(await testRuntime(await testDb())), platform: "cloudflare" as const };
    const t = 3_600_000 * 493_333 + 600_000;
    const seen: string[] = [];
    for (let i = 0; i < 6; i++) {
      const ran = (await runScheduled(rt, t + i * 600_000)).filter((n) => ["cleanup", "health", "site-check"].includes(n));
      expect(ran).toHaveLength(1);
      seen.push(...ran);
    }
    expect(seen).toEqual(["cleanup", "site-check", "health", "health", "site-check", "health"]);
  });
});
