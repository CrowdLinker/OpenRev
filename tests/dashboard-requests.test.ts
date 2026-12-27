import { afterEach, describe, expect, it, vi } from "vitest";
import { createLimiter, databaseTime, isStatsRequest, retryDelayMs, sleep } from "../src/dashboard/lib/requests";

// The dashboard runs its reports a few at a time, so one page load doesn't send a dozen database-heavy requests at
// once, and waits out a 503 (database busy) before asking again.

function deferred() {
  let resolve = () => {};
  const promise = new Promise<void>((r) => (resolve = r));
  return { promise, resolve };
}
const tick = () => new Promise((r) => setTimeout(r, 0));

describe("dashboard request pacing", () => {
  afterEach(() => void vi.useRealTimers());

  it("runs heavy reports one at a time, with a rest after each", async () => {
    vi.useFakeTimers({ now: 0, toFake: ["setTimeout", "Date"] });
    const limiter = createLimiter(4);
    const started: string[] = [];
    /** A page's reports: each takes `ms`, all of it in the database. */
    const page = (name: string, count: number, ms: number, busy = true) =>
      Promise.all(
        Array.from({ length: count }, (_, i) =>
          limiter.run(async () => {
            started.push(`${name}${i} ${Date.now()}`);
            await sleep(ms);
            limiter.took(busy ? ms : null);
          }),
        ),
      );
    // Nothing is known yet.
    let done = page("a", 4, 10);
    await vi.advanceTimersByTimeAsync(10);
    await done;
    expect(started.splice(0)).toEqual(["a0 0", "a1 0", "a2 0", "a3 0"]);
    // From now on the first one goes alone. It's light, so the others go together.
    done = page("b", 4, 10);
    await vi.advanceTimersByTimeAsync(100);
    await done;
    expect(started.splice(0)).toEqual(["b0 10", "b1 20", "b2 20", "b3 20"]);
    // Two seconds are free, less the 40 ms of the pages before, and what's more costs twice as long.
    done = page("c", 3, 3000);
    await vi.advanceTimersByTimeAsync(25_000);
    await done;
    expect(started.splice(0)).toEqual(["c0 110", "c1 5190", "c2 14190"]);
    // Then a quiet website: its first page still begins with one report, and after that they go together again.
    for (const name of ["d", "e"]) {
      done = page(name, 2, 10, false);
      await vi.advanceTimersByTimeAsync(20);
      await done;
    }
    expect(started).toEqual(["d0 25110", "d1 25120", "e0 25130", "e1 25130"]);
  });

  it("reads the database time only where the server sends it", () => {
    expect(databaseTime("db;dur=1234")).toBe(1234);
    expect(databaseTime("cfCacheStatus;desc=DYNAMIC, db;dur=0")).toBe(0);
    for (const other of [null, "", "app;dur=5", "mydb;dur=5"]) expect(databaseTime(other)).toBeNull();
  });

  it("runs at most N requests at once, the rest in order", async () => {
    const limiter = createLimiter(2);
    const gates = Array.from({ length: 5 }, deferred);
    const started: number[] = [];
    const done = gates.map((g, i) =>
      limiter.run(async () => {
        started.push(i);
        await g.promise;
        return i;
      }),
    );
    await tick();
    expect(started).toEqual([0, 1]);
    expect(limiter.waiting).toBe(3);
    gates[1].resolve();
    await tick();
    expect(started).toEqual([0, 1, 2]);
    gates[0].resolve();
    gates[2].resolve();
    await tick();
    expect(started).toEqual([0, 1, 2, 3, 4]);
    gates[3].resolve();
    gates[4].resolve();
    expect(await Promise.all(done)).toEqual([0, 1, 2, 3, 4]);
    expect(limiter.running).toBe(0);
  });

  it("frees the slot when a request fails, and drops one aborted while waiting", async () => {
    const limiter = createLimiter(1);
    const gate = deferred();
    const first = limiter.run(async () => {
      await gate.promise;
      throw new Error("boom");
    });
    const ctrl = new AbortController();
    let ran = false;
    const aborted = limiter.run(async () => void (ran = true), ctrl.signal);
    const third = limiter.run(async () => "third");
    ctrl.abort();
    await expect(aborted).rejects.toMatchObject({ name: "AbortError" });
    gate.resolve();
    await expect(first).rejects.toThrow("boom");
    expect(await third).toBe("third");
    expect(ran).toBe(false);
    expect(limiter.running).toBe(0);
  });

  it("only paces the reports", () => {
    expect(isStatsRequest("GET", "/api/share/abc/stats/overview?period=30d")).toBe(true);
    expect(isStatsRequest("GET", "/api/sites/s1/stats/breakdown/source")).toBe(true);
    expect(isStatsRequest("POST", "/api/share/abc/stats/funnels/preview")).toBe(false);
    expect(isStatsRequest("GET", "/api/instance")).toBe(false);
  });

  it("waits the server's Retry-After, with jitter and bounds", () => {
    expect(retryDelayMs("5", () => 0.5)).toBe(5000);
    expect(retryDelayMs("5", () => 0)).toBe(3750);
    expect(retryDelayMs("5", () => 1)).toBe(6250);
    expect(retryDelayMs("120", () => 0.5)).toBe(10_000);
    expect(retryDelayMs(null, () => 0.5)).toBe(3000);
    expect(retryDelayMs("Wed, 21 Oct 2026 07:28:00 GMT", () => 0.5)).toBe(3000);
  });

  it("stops waiting when the request is aborted", async () => {
    const ctrl = new AbortController();
    const wait = sleep(60_000, ctrl.signal);
    ctrl.abort();
    await expect(wait).rejects.toMatchObject({ name: "AbortError" });
    await expect(sleep(1)).resolves.toBeUndefined();
  });
});
