import { describe, expect, it } from "vitest";
import { comparedSoFar, localParts, planBuckets, resolveRange, startOfLocalDay, zonedTime } from "../src/server/lib/time";

const local = (tz: string, utcMs: number) => {
  const p = localParts(tz, utcMs);
  return { year: p.year, month: p.month, day: p.day, hour: p.hour, minute: p.minute };
};

describe("zonedTime", () => {
  it("starts a day at the transition when clocks spring forward at midnight west of UTC", () => {
    const santiago = zonedTime("America/Santiago", 2026, 9, 6);
    expect(santiago).toBe(Date.UTC(2026, 8, 6, 4));
    expect(local("America/Santiago", santiago)).toEqual({ year: 2026, month: 9, day: 6, hour: 1, minute: 0 });

    const havana = zonedTime("America/Havana", 2026, 3, 8);
    expect(havana).toBe(Date.UTC(2026, 2, 8, 5));
    expect(local("America/Havana", havana)).toEqual({ year: 2026, month: 3, day: 8, hour: 1, minute: 0 });
  });

  it("keeps the first valid instant east of UTC, fall-back days and normal days", () => {
    const beirut = zonedTime("Asia/Beirut", 2026, 3, 29);
    expect(beirut).toBe(Date.UTC(2026, 2, 28, 22));
    expect(local("Asia/Beirut", beirut)).toEqual({ year: 2026, month: 3, day: 29, hour: 1, minute: 0 });

    const fallBack = zonedTime("America/Santiago", 2026, 4, 5);
    expect(fallBack).toBe(Date.UTC(2026, 3, 5, 4));
    expect(local("America/Santiago", fallBack)).toEqual({ year: 2026, month: 4, day: 5, hour: 0, minute: 0 });

    const toronto = zonedTime("America/Toronto", 2026, 6, 15);
    expect(toronto).toBe(Date.UTC(2026, 5, 15, 4));
    expect(local("America/Toronto", toronto)).toEqual({ year: 2026, month: 6, day: 15, hour: 0, minute: 0 });
  });

  it("handles a day that overflows into the spring-forward date", () => {
    expect(zonedTime("America/Santiago", 2026, 9, 5 + 1)).toBe(zonedTime("America/Santiago", 2026, 9, 6));
    expect(zonedTime("America/Havana", 2026, 2, 28 + 8)).toBe(zonedTime("America/Havana", 2026, 3, 8));
  });
});

describe("day buckets across a spring-forward midnight", () => {
  it("startOfLocalDay keeps the previous day's last hour out of the new day", () => {
    // 00:30 local on Sep 6 doesn't exist; 01:30 (-03) is the first hour of the day
    expect(startOfLocalDay("America/Santiago", Date.UTC(2026, 8, 6, 4, 30))).toBe(Date.UTC(2026, 8, 6, 4));
    // 23:30 (-04) on Sep 5 still belongs to Sep 5
    expect(startOfLocalDay("America/Santiago", Date.UTC(2026, 8, 6, 3, 30))).toBe(Date.UTC(2026, 8, 5, 4));
  });

  it("planBuckets gives the short day 23 hours", () => {
    const tz = "America/Santiago";
    const plan = planBuckets(tz, zonedTime(tz, 2026, 9, 5), zonedTime(tz, 2026, 9, 8), "day");
    expect(plan.buckets.map((b) => b.label)).toEqual(["2026-09-05", "2026-09-06", "2026-09-07"]);
    const [sep5, sep6, sep7] = plan.buckets.map((b) => b.start);
    expect(sep6 - sep5).toBe(24 * 3_600_000);
    expect(sep7 - sep6).toBe(23 * 3_600_000);
  });
});

describe("comparedSoFar", () => {
  const HOUR = 3_600_000;
  const now = Date.UTC(2026, 5, 15, 10, 30);

  it("compares today with yesterday until the same time", () => {
    const today = resolveRange("UTC", { period: "today" }, now);
    expect(comparedSoFar(today, "UTC", now).previous).toEqual({ from: today.from - 24 * HOUR, to: now - 24 * HOUR });
    expect(comparedSoFar(today, "UTC", now)).toMatchObject({ from: today.from, to: today.to });
  });

  it("cuts longer periods that aren't over by the same amount", () => {
    const month = resolveRange("UTC", { period: "30d" }, now);
    expect(comparedSoFar(month, "UTC", now).previous).toEqual({ from: month.from - 30 * 24 * HOUR, to: now - 30 * 24 * HOUR });
  });

  it("leaves periods that are over alone, and never goes backwards for future ones", () => {
    const yesterday = resolveRange("UTC", { period: "yesterday" }, now);
    expect(comparedSoFar(yesterday, "UTC", now)).toEqual(yesterday);
    const future = resolveRange("UTC", { from: "2027-01-01", to: "2027-01-02" }, now);
    const { previous } = comparedSoFar(future, "UTC", now);
    expect(previous.to).toBe(previous.from);
  });

  it("compares the same times on the clock when the clocks changed", () => {
    const tz = "America/New_York";
    const previous = (now: number, period = "today") => comparedSoFar(resolveRange(tz, { period }, now), tz, now).previous;
    // 01:30 on the day with 23 hours, and 10:30 with an hour less behind it.
    expect(previous(Date.UTC(2026, 2, 8, 6, 30))).toEqual({ from: Date.UTC(2026, 2, 7, 5), to: Date.UTC(2026, 2, 7, 6, 30) });
    expect(previous(Date.UTC(2026, 2, 8, 14, 30))).toEqual({ from: Date.UTC(2026, 2, 7, 5), to: Date.UTC(2026, 2, 7, 15, 30) });
    // The day after: 02:30 didn't exist the day before, when clocks went from 02:00 to 03:00.
    expect(previous(Date.UTC(2026, 2, 9, 6, 30))).toEqual({ from: Date.UTC(2026, 2, 8, 5), to: Date.UTC(2026, 2, 8, 7) });
    // The day with 25 hours, and seven days with the change in them.
    expect(previous(Date.UTC(2026, 10, 1, 15, 30))).toEqual({ from: Date.UTC(2026, 9, 31, 4), to: Date.UTC(2026, 9, 31, 14, 30) });
    expect(previous(Date.UTC(2026, 2, 10, 14, 30), "7d")).toEqual({ from: Date.UTC(2026, 1, 25, 5), to: Date.UTC(2026, 2, 3, 15, 30) });
  });

  it("compares the last 24 hours by their length", () => {
    const at = Date.UTC(2026, 2, 8, 14, 30);
    const day = resolveRange("America/New_York", { period: "24h" }, at);
    expect(comparedSoFar(day, "America/New_York", at).previous).toEqual({ from: day.from - 24 * HOUR, to: at - 24 * HOUR });
  });
});
