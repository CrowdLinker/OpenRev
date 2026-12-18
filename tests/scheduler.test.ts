import { describe, expect, it, vi } from "vitest";
import { runScheduled } from "../src/server/services/scheduler";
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
vi.mock("../src/server/lib/currency", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/server/lib/currency")>()),
  getRates: async () => ({}),
}));

describe("scheduler", () => {
  it("gives the Search Console and social syncs one statement budget per run, and alternates which goes first", async () => {
    const rt = await testRuntime(await testDb());
    const t = 600_000 * 2_960_000; // the start of a 10-minute slot, at minute 0 so alerts don't run
    await runScheduled(rt, t);
    await runScheduled(rt, t + 600_000);
    expect(calls).toEqual([
      { job: "search-console", left: 600 },
      { job: "social", left: 100 },
      { job: "social", left: 600 },
      { job: "search-console", left: 100 },
    ]);
  });

  it.each([
    ["SQLite", () => testDb()],
    ["PostgreSQL", () => pgliteDb()],
  ])("runs each job once when two instances start the scheduler at the same moment (%s)", async (_name, makeDb) => {
    const db = await makeDb();
    const [a, b] = [await testRuntime(db), await testRuntime(db)];
    const t = 3_600_000 * 493_333 + 600_000; // 10 minutes past the hour, so that hour's alerts are due too
    const ran = (await Promise.all([runScheduled(a, t), runScheduled(b, t)])).flat();
    expect(ran.sort()).toEqual(["alert-secrets", "alerts:493333", "cleanup", "fx-rates", "search-console", "social"]);
    expect(await runScheduled(b, t + 60_000)).toEqual([]);
    expect((await runScheduled(b, t + 600_000)).sort()).toEqual(["search-console", "social"]);
    // Alert destinations left in plain text are encrypted 200 at a time, so the job comes back hourly, not daily.
    expect(await runScheduled(b, t + 3_000_000)).not.toContain("alert-secrets");
    expect(await runScheduled(b, t + 3_600_000)).toContain("alert-secrets");
  });
});
