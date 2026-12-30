import { afterEach, describe, expect, it, vi } from "vitest";
import { createLimiter, databaseTime, isBusyWebsite, isStatsRequest, retryDelayMs, sleep } from "../src/dashboard/lib/requests";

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
            limiter.took(busy ? ms : null, busy);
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

  it("starts what's marked first before the rest of what's asked for together", async () => {
    const limiter = createLimiter(2);
    const started: string[] = [];
    const run = (name: string, first = false) => limiter.run(async () => (started.push(name), await tick()), undefined, first);
    await Promise.all([run("list 1"), run("list 2"), run("list 3"), run("numbers", true), run("chart", true)]);
    expect(started).toEqual(["numbers", "chart", "list 1", "list 2", "list 3"]);
  });

  it("goes one at a time while a quiet website's reports are heavy, and the top of the page doesn't wait for a rest", async () => {
    vi.useFakeTimers({ now: 0, toFake: ["setTimeout", "Date"] });
    const limiter = createLimiter(4);
    const started: string[] = [];
    const run = (name: string, ms: number, first = false) =>
      limiter.run(
        async () => {
          started.push(`${name} ${Date.now()}`);
          await sleep(ms);
          limiter.took(ms, false);
        },
        undefined,
        first,
      );
    // The first page of a while. A light report in between doesn't let the others go together.
    void run("page data", 3000);
    await vi.advanceTimersByTimeAsync(3000);
    let done: Promise<unknown> = Promise.all([run("list 1", 10), run("list 2", 600), run("list 3", 10), run("list 4", 10), run("numbers", 1000, true)]);
    await vi.advanceTimersByTimeAsync(30_000);
    await done;
    // 4 seconds of work, of which 2 are free: the rest is 4 seconds, and it's 20 ms after the 10 ms of list 1.
    expect(started.splice(0)).toEqual(["page data 0", "numbers 3000", "list 1 8000", "list 2 8030", "list 3 9830", "list 4 9860"]);
    // The next page is light from its first reports on, so they go together again.
    done = Promise.all(["a", "b", "c", "d", "e"].map((name) => run(name, 10)));
    await vi.advanceTimersByTimeAsync(100);
    await done;
    done = Promise.all(["f", "g", "h"].map((name) => run(name, 10)));
    await vi.advanceTimersByTimeAsync(100);
    await done;
    expect(started.slice(-3).map((s) => s.split(" ")[1])).toEqual(Array(3).fill(started.at(-1)!.split(" ")[1]));
  });

  it("never holds back a small website's reports, or those of other databases", async () => {
    vi.useFakeTimers({ now: 0, toFake: ["setTimeout", "Date"] });
    for (const said of [30, null]) {
      const limiter = createLimiter(4);
      const started: number[] = [];
      const begin = Date.now();
      const done = Promise.all(Array.from({ length: 12 }, () => limiter.run(async () => (started.push(Date.now() - begin), await sleep(30), limiter.took(said, false)))));
      await vi.advanceTimersByTimeAsync(100);
      await done;
      expect(started, String(said)).toEqual([0, 0, 0, 0, 30, 30, 30, 30, 60, 60, 60, 60]);
    }
  });

  it("holds all reports back when one was refused, and then goes on one at a time", async () => {
    vi.useFakeTimers({ now: 0, toFake: ["setTimeout", "Date"] });
    const limiter = createLimiter(2);
    const started: string[] = [];
    const run = (name: string, first = false, refusals = 0) =>
      limiter.run(
        async () => {
          started.push(`${name} ${Date.now()}`);
          await sleep(100);
          if (refusals) limiter.refused(5000);
          else limiter.took(100, false);
          return !refusals;
        },
        undefined,
        first,
      );
    const numbers = run("numbers", true, 1).then((ok) => ok || run("numbers", true));
    const done = Promise.all([numbers, run("list 1"), run("list 2"), run("list 3")]);
    await vi.advanceTimersByTimeAsync(10_000);
    await done;
    // Those that were under way come through or not. Nothing else starts before the wait is over, and the refused one is next.
    expect(started).toEqual(["numbers 0", "list 1 0", "numbers 5100", "list 2 5200", "list 3 5300"]);
  });

  it("knows a busy website from what the server says", () => {
    expect(isBusyWebsite("db;dur=12, busy")).toBe(true);
    expect(isBusyWebsite("busy,db;dur=12")).toBe(true);
    for (const other of [null, "", "db;dur=12", "db;dur=12, busybox", "notbusy"]) expect(isBusyWebsite(other)).toBe(false);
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
