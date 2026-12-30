import type { Database, Statement } from "../db/types";
import { formatLocalDate, startOfLocalDay } from "../lib/time";
import type { Site } from "./sites";

/**
 * Whether a website is up, from one look to the next (services/uptime.ts asks it). Only what was seen counts: time
 * between two looks that are too far apart, or that couldn't tell, is neither up nor down.
 *
 * Kept are the outages and two numbers per day (uptime_outages, uptime_days), not every look. What the last one saw is
 * in health_runs.
 */

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

/** How often a website is asked, at most. */
export const LOOK_EVERY = 10 * MINUTE;
/** After a failure, and after the first good look in an outage, where the scheduled jobs run that often. */
export const LOOK_AGAIN = 4 * MINUTE;
/** Two failures closer together than this are one. */
const APART = 3 * MINUTE;
/** With more between two looks, nobody knows what was in between. Jobs that wait their turn can take three runs. */
export const MAX_GAP = 35 * MINUTE;
/** An outage that nobody could look at for this long is over: there's no telling when it ended. */
const LOST = DAY;
/** For how long no answer says nothing, after visitors loaded pages while OpenRev got none. */
const BLIND = DAY;
const PERIODS = [7, 30, 90] as const;
/** Days kept: the longest period, and a bit for time zones. */
export const KEEP_DAYS = 93;
export const KEEP_OUTAGES = 180 * DAY;
const MAX_OUTAGES = 20;

export type Reason = "unreachable" | "certificate" | "circles" | number;
/** Why a look couldn't tell. */
export type Why = "refused" | "visitors" | "not_allowed" | "no_visits" | "never" | "server";
/**
 * `visitors`: a visitor loaded a page since it failed. That never means "up": an error page can have the tracking code too. It
 * only means that no answer at all may be OpenRev's own problem.
 */
export type Look = { visitors?: boolean } & ({ saw: "up" } | { saw: "down"; reason: Reason } | { saw: "nothing"; why: Why });

export interface UptimeState {
  /** The last look. */
  at?: number;
  saw?: "up" | "down" | "nothing";
  why?: Why;
  /** The last time it could tell. */
  known?: number;
  /** The first failure, which isn't an outage yet. */
  failing?: number;
  /** The outage it's in: when it began, and the first good look since. */
  down?: number;
  reason?: Reason;
  better?: number;
  /** A visitor loaded a page while OpenRev got no answer: when. */
  blind?: number;
  /** Where it answered (https or not, with or without www.), what its robots.txt says to OpenRevBot, and when that was read. */
  base?: string;
  robotsAt?: number;
  robots?: string;
  /** Whether the website has visits, and when a whole month was last searched for one. */
  visits?: boolean;
  visitsAt?: number;
}

export interface Step {
  state: UptimeState;
  /** Time that was seen, up or down. */
  seen?: { from: number; to: number; up: boolean };
  began?: { at: number; reason: Reason };
  /** `sure`: it was seen to work again. */
  ended?: { began: number; at: number; sure: boolean };
}

export function step(before: UptimeState, look: Look, now: number): Step {
  const { at, failing, down, better, blind, ...kept } = before;
  const gap = at !== undefined && now - at <= MAX_GAP ? { from: at, to: now } : null;
  const state: UptimeState = { ...kept, at: now, saw: look.saw, why: undefined, blind: blind !== undefined && now - blind < BLIND ? blind : undefined };
  let { saw } = look;
  if (look.saw === "nothing") state.why = look.why;
  else if (look.saw === "up" || look.reason !== "unreachable") state.blind = undefined;
  else {
    // The first failure waits for the second in any case. A website that keeps OpenRev out, and has few visitors, would
    // seem down whenever none is there, so this holds until it answers.
    if (look.visitors && (failing !== undefined || down !== undefined)) state.blind = now;
    if (state.blind !== undefined) [saw, state.why] = ["nothing", "visitors"];
  }
  state.saw = saw;
  if (saw !== "nothing") state.known = now;

  if (down !== undefined) {
    const lost = before.known ?? down;
    if (now - lost > LOST) {
      // Nobody looked for too long. What this look saw starts afresh.
      const fresh = step({ ...kept, blind }, look, now);
      return { ...fresh, state: { ...fresh.state, reason: undefined }, ended: { began: down, at: better ?? lost, sure: false } };
    }
    if (saw === "up" && better !== undefined) return { state: { ...state, reason: undefined }, seen: gap ? { ...gap, up: true } : undefined, ended: { began: down, at: better, sure: true } };
    const still = { ...state, down };
    // Visitors get through, so it may not be down any more. Nor was it seen to be up.
    if (saw === "nothing" && state.blind !== undefined) return { state: { ...state, reason: undefined }, ended: { began: down, at: better ?? lost, sure: false } };
    if (saw === "nothing") return { state: { ...still, better } };
    // A first good look can be luck: until the second, the time up to it was down.
    return { state: saw === "up" ? { ...still, better: now } : still, seen: gap ? { ...gap, up: false } : undefined };
  }

  if (saw === "nothing") return { state };
  // It failed once, and then it didn't: there's no telling for how long.
  if (saw === "up") return { state, seen: gap && failing === undefined ? { ...gap, up: true } : undefined };
  const reason = (look as { reason: Reason }).reason;
  if (failing === undefined || now - failing > LOST) return { state: { ...state, failing: now }, seen: gap && failing === undefined && before.saw === "up" ? { ...gap, up: true } : undefined };
  if (now - failing < APART) return { state: { ...state, at: before.at, failing } };
  return { state: { ...state, down: failing, reason }, seen: gap ? { ...gap, up: false } : undefined, began: { at: failing, reason } };
}

/** When the next look is due. */
export const nextLook = (s: UptimeState, now: number) => now + (s.failing !== undefined || s.better !== undefined ? LOOK_AGAIN : LOOK_EVERY);

/** Only while the website still has it on, with the same domain and address: it may have changed during the look. */
export interface Still {
  siteId: string;
  domain: string;
  settings: string;
}
const FROM = "FROM sites WHERE id = ? AND domain = ? AND settings = ?";
const still = (s: Still) => [s.siteId, s.domain, s.settings];

export function stepStatements(s: Still, timezone: string, done: Step, ranAt: number): Statement[] {
  const out: Statement[] = [
    {
      sql: `INSERT INTO health_runs (site_id, kind, ran_at, result) SELECT id, 'uptime', CAST(? AS BIGINT), CAST(? AS TEXT) ${FROM}
            ON CONFLICT (site_id, kind) DO UPDATE SET ran_at = excluded.ran_at, result = excluded.result`,
      params: [ranAt, JSON.stringify(done.state), ...still(s)],
    },
  ];
  if (done.seen) {
    const { from, to, up } = done.seen;
    // Midnight can be in between.
    const midnight = Math.max(from, Math.min(to, startOfLocalDay(timezone, to)));
    for (const [a, b] of [[from, midnight], [midnight, to]]) {
      if (b <= a) continue;
      out.push({
        sql: `INSERT INTO uptime_days (site_id, day, up_ms, down_ms) SELECT id, CAST(? AS TEXT), CAST(? AS BIGINT), CAST(? AS BIGINT) ${FROM}
              ON CONFLICT (site_id, day) DO UPDATE SET up_ms = uptime_days.up_ms + excluded.up_ms, down_ms = uptime_days.down_ms + excluded.down_ms`,
        params: [formatLocalDate(timezone, a), up ? b - a : 0, up ? 0 : b - a, ...still(s)],
      });
    }
  }
  if (done.ended) out.push({ sql: "UPDATE uptime_outages SET ended_at = ?, sure = ? WHERE site_id = ? AND started_at = ?", params: [done.ended.at, done.ended.sure ? 1 : 0, s.siteId, done.ended.began] });
  if (done.began) {
    out.push({
      sql: `INSERT INTO uptime_outages (site_id, started_at, reason, sure) SELECT id, CAST(? AS BIGINT), CAST(? AS TEXT), 1 ${FROM} ON CONFLICT (site_id, started_at) DO NOTHING`,
      params: [done.began.at, String(done.began.reason), ...still(s)],
    });
  }
  return out;
}

/** "3 hours and 20 minutes". Looks are minutes apart, so nothing finer. */
export function lasted(ms: number): string {
  const count = (n: number, unit: string) => `${n} ${unit}${n === 1 ? "" : "s"}`;
  const minutes = Math.max(1, Math.round(ms / MINUTE));
  const [d, h, m] = [Math.floor(minutes / 1440), Math.floor((minutes % 1440) / 60), minutes % 60];
  const parts = d ? [count(d, "day"), h && count(h, "hour")] : [h && count(h, "hour"), m && count(m, "minute")];
  return parts.filter(Boolean).join(" and ");
}

/** Whether the frequent look can tell how the website is, so that the daily one has nothing to say about it. */
export const tellsUptime = (s: UptimeState, now: number) => s.known !== undefined && now - s.known <= HOUR;

/** `on`: also that whoever runs the server allows it. `address`: false leaves the picked address out, for share links. */
export async function uptimeReport(db: Database, site: Site, state: UptimeState, on: boolean, now: number, opts: { address: boolean; jobsWait?: boolean }) {
  const [days, outages] = await Promise.all([
    db.all<{ day: string; up_ms: number; down_ms: number }>("SELECT day, up_ms, down_ms FROM uptime_days WHERE site_id = ? AND day >= ?", [site.id, formatLocalDate(site.timezone, now - (KEEP_DAYS - 2) * DAY)]),
    db.all<{ started_at: number; ended_at: number | null; reason: string; sure: number }>(`SELECT started_at, ended_at, reason, sure FROM uptime_outages WHERE site_id = ? ORDER BY started_at DESC LIMIT ${MAX_OUTAGES}`, [site.id]),
  ]);
  const late = on && state.at !== undefined && now - state.at > MAX_GAP;
  return {
    on,
    ...(opts.address ? { path: site.settings.uptimePath ?? "/" } : {}),
    state: !on ? null : state.at === undefined ? ("waiting" as const) : late || (state.saw === "nothing" && state.down === undefined) ? ("unknown" as const) : state.down !== undefined ? ("down" as const) : ("up" as const),
    /** Why it can't tell. `late`: the scheduled jobs didn't run. */
    why: !on ? null : late ? ("late" as const) : (state.why ?? null),
    checked_at: on ? (state.at ?? null) : null,
    /** Looks are this far apart at best, and all from one place. */
    every_minutes: LOOK_EVERY / MINUTE,
    /** The scheduled jobs of this server only run when requests come in, or once a day: most of the time may not be measured. */
    jobs_wait: !!opts.jobsWait,
    periods: PERIODS.map((period) => {
      // Whole days, and today so far.
      const from = formatLocalDate(site.timezone, now - (period - 1) * DAY);
      const all = Math.max(1, now - startOfLocalDay(site.timezone, now - (period - 1) * DAY));
      const mine = days.filter((d) => d.day >= from);
      const sum = (key: "up_ms" | "down_ms") => mine.reduce((total, d) => total + Number(d[key]), 0);
      const [up, down] = [sum("up_ms"), sum("down_ms")];
      return {
        days: period,
        /** Of the time that was measured, rounded down: 1 only when no outage was seen. Null when nothing was measured. */
        up: up + down ? Math.floor((up * 10_000) / (up + down)) / 10_000 : null,
        /** The share of the period that was measured, rounded down too. */
        measured: Math.min(1, Math.floor(((up + down) * 1000) / all) / 1000),
      };
    }),
    /** `sure`: false when nobody could look at its end, so it may have been longer. */
    outages: outages.map((o) => ({ started_at: Number(o.started_at), ended_at: o.ended_at === null ? null : Number(o.ended_at), reason: /^\d+$/.test(o.reason) ? Number(o.reason) : o.reason, sure: !!Number(o.sure) })),
  };
}

/** What's too old to show. */
export const oldUptime = (now: number): Statement[] => [
  { sql: "DELETE FROM uptime_days WHERE day < ?", params: [formatLocalDate("UTC", now - KEEP_DAYS * DAY)] },
  { sql: "DELETE FROM uptime_outages WHERE ended_at < ?", params: [now - KEEP_OUTAGES] },
  { sql: "DELETE FROM jobs WHERE name LIKE 'uptime:%' AND last_run_at < ?", params: [now - 2 * DAY] },
];
