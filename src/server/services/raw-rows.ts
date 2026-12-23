import type { Runtime } from "../context";
import { unlimitedReads, type Database } from "../db/types";
import { archiveDay } from "./archive";
import { getInstanceValue, setInstanceValue } from "./instance";
import { takeBatch, type DeleteBudget } from "./retention";
import { checkDay, rawTotals, rollUpDay } from "./rollups";
import { getSite, type Site } from "./sites";

/**
 * Keeps the database under RAW_MAX_GB by letting raw rows of the oldest days go, once their daily totals are there
 * (rollups.ts). A day goes in two runs:
 *
 * 1. Its totals are checked against its raw rows once more, and it's archived when there is object storage. Then
 *    `sites.raw_from` moves past it, so reports read its totals.
 * 2. The next run deletes its rows, in small batches. It can stop anywhere, and goes on the next time.
 *
 * Kept for ever: every visit and event of people who paid, so revenue is still credited to the sources, pages and goals
 * it came from. Of others who came back or are identified, the first visit and the last one that wasn't direct, so a
 * later payment is credited right too. Someone who isn't identified, never paid and stayed away since is forgotten.
 */

const GB = 1_000_000_000;
const DAY = 86_400_000;
/** Raw rows are never deleted before this, however big the database is. */
export const MIN_WINDOW = 35 * DAY;
/** Days checked and archived per run. */
const MAX_DAYS = 3;
const ROWS = 1000;
const VISITORS = 300;
/** About what a row takes with its indexes, to tell how many days have to go. */
const EVENT_BYTES = 450;
const SESSION_BYTES = 700;

export const roomBudget = (): DeleteBudget => ({ batches: 40, until: Date.now() + 20_000 });

/** Whether the visitor `id` of `o` ever paid. */
const paid = (id: string) =>
  `(EXISTS (SELECT 1 FROM payments p WHERE p.site_id = o.site_id AND p.visitor_id = o.${id}) OR EXISTS (SELECT 1 FROM customers c WHERE c.site_id = o.site_id AND c.visitor_id = o.${id}))`;
const LATER = "SELECT 1 FROM sessions l WHERE l.site_id = o.site_id AND l.visitor_id = o.visitor_id AND l.started_at > o.started_at";
const EARLIER = "SELECT 1 FROM sessions l WHERE l.site_id = o.site_id AND l.visitor_id = o.visitor_id AND l.started_at < o.started_at";
const IDENTIFIED = "SELECT 1 FROM visitors v WHERE v.site_id = o.site_id AND v.id = o.visitor_id AND (v.user_id IS NOT NULL OR v.email IS NOT NULL)";
/** A visit a later payment could be credited to: the first one, and the last one that wasn't direct. */
const CREDITED = `((EXISTS (${LATER}) OR EXISTS (${IDENTIFIED})) AND (NOT EXISTS (${EARLIER}) OR (o.channel <> 'Direct' AND NOT EXISTS (${LATER} AND l.channel <> 'Direct'))))`;

/**
 * Deletes a day's raw rows, except the ones that are kept for ever. Returns false when the budget ran out first. The
 * next run looks through all three tables again, so it needs a budget of three batches to get anywhere.
 */
export async function clearDay(db: Database, siteId: string, start: number, end: number, now: number, budget: DeleteBudget): Promise<boolean> {
  const rows = budget.rows ?? ROWS;
  for (const [table, time, keep] of [["events", "ts", ""], ["sessions", "started_at", ` AND NOT ${CREDITED}`]] as const) {
    for (let deleted = rows; deleted >= rows; ) {
      if (!(await takeBatch(budget))) return false;
      deleted = (
        await db.run(
          `DELETE FROM ${table} WHERE id IN (
             SELECT o.id FROM ${table} o WHERE o.site_id = ? AND o.${time} >= ? AND o.${time} < ? AND NOT ${paid("visitor_id")}${keep} LIMIT ${rows})`,
          [siteId, start, end],
        )
      ).changes;
    }
  }
  // A visitor's last_seen is the start of their last visit. Whoever hasn't been there since this day, didn't pay and
  // isn't identified goes with everything that was kept of them. Not their events of the next day, though: a visit can
  // run past midnight, and that day's totals are still to be checked.
  const visitors = Math.min(rows, VISITORS);
  const gone = `SELECT o.id FROM visitors o WHERE o.site_id = ? AND o.last_seen >= ? AND o.last_seen < ? AND o.user_id IS NULL AND o.email IS NULL
      AND NOT ${paid("id")} AND NOT EXISTS (SELECT 1 FROM sessions l WHERE l.site_id = o.site_id AND l.visitor_id = o.id AND l.started_at >= ?)
    ORDER BY o.last_seen, o.id LIMIT ${visitors}`;
  const which = [siteId, start, end, end];
  for (let deleted = visitors; deleted >= visitors; ) {
    if (!(await takeBatch(budget))) return false;
    // "+ 0" keeps SQLite on the (site_id, visitor_id) indexes.
    const results = await db.batch([
      { sql: `DELETE FROM events WHERE site_id = ? AND ts + 0 < ? AND visitor_id IN (${gone})`, params: [siteId, end, ...which] },
      { sql: `DELETE FROM sessions WHERE site_id = ? AND started_at + 0 < ? AND visitor_id IN (${gone})`, params: [siteId, end, ...which] },
      { sql: `DELETE FROM visitors WHERE site_id = ? AND id IN (${gone})`, params: [siteId, ...which] },
    ]);
    deleted = results[2].changes;
  }
  await db.run("UPDATE rollup_days SET cleared_at = ? WHERE site_id = ? AND ts = ?", [now, siteId, start]);
  return true;
}

/**
 * Whether a day's totals match its raw rows. If they don't, it's added up again. `rolled_until` goes back meanwhile, so
 * a run that's cut short here, or a day that can't be added up, leaves no hole: rollUp does the days from there again.
 */
async function verifyDay(db: Database, site: Site, start: number, end: number, now: number): Promise<string[]> {
  const [raw, stored] = await Promise.all([
    rawTotals(db, site.id, start, end),
    db.first<Record<string, number>>("SELECT * FROM rollup_days WHERE site_id = ? AND ts = ?", [site.id, start]),
  ]);
  const wrong = await checkDay(db, site.id, start, end, raw);
  for (const [key, value] of Object.entries(raw)) if (Number(stored?.[key] ?? 0) !== value) wrong.push(`day ${key}: ${stored?.[key]} instead of ${value}`);
  if (!wrong.length) return [];
  console.error(`[openrev] The totals of ${site.id} for ${new Date(start).toISOString()} changed since they were added up, so they're added up again: ${wrong.slice(0, 5).join("; ")}`);
  await db.run("UPDATE sites SET rolled_until = ? WHERE id = ?", [start, site.id]);
  const still = await rollUpDay(db, site, start, end, now);
  if (!still.length) await db.run("UPDATE sites SET rolled_until = ? WHERE id = ?", [site.rolled_until ?? end, site.id]);
  return still;
}

/**
 * What the last deletes did to the database's size. If the size stops going down, something is wrong with it (a
 * database that reports it late, or never), and deleting more wouldn't help.
 */
interface RoomState {
  /** Bytes the deletes of these runs should have freed, and bytes the database got smaller. */
  expected: number;
  dropped: number;
  /** The size before the days that are being deleted now, and what they should free. */
  before?: number;
  freeing?: number;
  at: number;
  /** When it was last said that nothing more can go. */
  full?: number;
}
const STATE = "make-room";
const ENOUGH_TO_TELL = 20_000_000;

/** Deletes the raw rows of the oldest days while the database is bigger than RAW_MAX_GB. Returns the days it began and finished. */
export async function makeRoom(rt: Runtime, now = Date.now(), budget: DeleteBudget = roomBudget()): Promise<{ marked: number; cleared: number }> {
  const done = { marked: 0, cleared: 0 };
  const max = (rt.config.rawMaxGb ?? 0) * GB;
  if (!max) return done;
  const db = unlimitedReads(rt.db);

  // The day RETENTION_DAYS is in the middle of waits until it's over: that job deletes to the minute.
  const cutoff = rt.config.retentionDays ? now - rt.config.retentionDays * DAY : 0;
  const pending = await db.all<{ site_id: string; ts: number; ts_end: number }>(
    `SELECT d.site_id, d.ts, d.ts_end FROM rollup_days d JOIN sites s ON s.id = d.site_id
     WHERE d.cleared_at IS NULL AND d.ts_end <= s.raw_from AND NOT (d.ts < ? AND d.ts_end > ?) ORDER BY d.ts LIMIT 50`,
    [cutoff, cutoff],
  );
  for (const day of pending) {
    if (!(await clearDay(db, day.site_id, Number(day.ts), Number(day.ts_end), now, budget))) return done;
    done.cleared++;
  }
  if (pending.length === 50) return done;

  const size = (await rt.db.size?.()) ?? 0;
  const state: RoomState = { expected: 0, dropped: 0, at: 0, ...(JSON.parse((await getInstanceValue(db, STATE)) ?? "{}") as Partial<RoomState>) };
  const save = () => setInstanceValue(db, STATE, JSON.stringify(state));
  if (state.before !== undefined) {
    state.expected += state.freeing ?? 0;
    state.dropped += state.before - size;
    delete state.before;
    delete state.freeing;
    if (state.expected >= ENOUGH_TO_TELL && state.dropped >= state.expected / 10) state.expected = state.dropped = 0;
    await save();
  }
  if (size <= max) return done;
  if (state.expected >= ENOUGH_TO_TELL) {
    if (now - state.at < DAY) return done;
    console.error(`[openrev] RAW_MAX_GB: deleting old visits doesn't make the database smaller (${(size / GB).toFixed(2)} GB). Trying again once a day.`);
    state.expected = state.dropped = 0;
  }

  let freeing = 0;
  while (freeing < size - max && done.marked < MAX_DAYS && Date.now() < budget.until) {
    const day = await db.first<{ site_id: string; ts: number; ts_end: number }>(
      `SELECT d.site_id, d.ts, d.ts_end FROM rollup_days d JOIN sites s ON s.id = d.site_id
       WHERE d.cleared_at IS NULL AND d.ts >= COALESCE(s.raw_from, 0) AND d.ts_end <= s.rolled_until AND d.ts_end <= ? ORDER BY d.ts, d.site_id LIMIT 1`,
      [now - MIN_WINDOW],
    );
    if (!day) {
      if (!done.marked && now - (state.full ?? 0) >= DAY) {
        console.error(`[openrev] RAW_MAX_GB: the database is ${(size / GB).toFixed(2)} GB, and there are no more old visits to delete. Raw rows of the last ${MIN_WINDOW / DAY} days always stay.`);
        state.full = now;
        await save();
      }
      break;
    }
    const [start, end] = [Number(day.ts), Number(day.ts_end)];
    const site = await getSite(db, day.site_id);
    if (!site) break;
    // Rows between the days with totals, such as a goal sent for a day without visits, need totals first.
    const between = await db.first(
      `SELECT 1 AS found WHERE EXISTS (SELECT 1 FROM events WHERE site_id = ? AND ts >= ? AND ts < ?) OR EXISTS (SELECT 1 FROM sessions WHERE site_id = ? AND started_at >= ? AND started_at < ?)`,
      [site.id, site.raw_from ?? 0, start, site.id, site.raw_from ?? 0, start],
    );
    if (between) {
      await db.run("UPDATE sites SET rolled_until = ? WHERE id = ?", [site.raw_from ?? 0, site.id]);
      break;
    }
    // Written and read back before the last check, so the check also covers the time that took.
    const archived = rt.archive ? await archiveDay(db, rt.archive, site, start, end) : null;
    const wrong = await verifyDay(db, site, start, end, now);
    const [events, sessions] = await Promise.all([
      db.first<{ n: number }>("SELECT COUNT(*) AS n FROM events WHERE site_id = ? AND ts >= ? AND ts < ?", [site.id, start, end]),
      db.first<{ n: number }>("SELECT COUNT(*) AS n FROM sessions WHERE site_id = ? AND started_at >= ? AND started_at < ?", [site.id, start, end]),
    ]);
    const counts = { events: Number(events?.n ?? 0), sessions: Number(sessions?.n ?? 0) };
    if (archived && (archived.events !== counts.events || archived.sessions !== counts.sessions)) wrong.push(`the archive has ${archived.events} events and ${archived.sessions} visits instead of ${counts.events} and ${counts.sessions}`);
    if (wrong.length) {
      console.error(`[openrev] The raw rows of ${site.id} for ${new Date(start).toISOString()} stay for now: ${wrong.slice(0, 5).join("; ")}`);
      break;
    }
    await db.run("UPDATE sites SET raw_from = ? WHERE id = ? AND COALESCE(raw_from, 0) < ?", [end, site.id, end]);
    freeing += counts.events * EVENT_BYTES + counts.sessions * SESSION_BYTES;
    done.marked++;
  }
  if (done.marked) {
    Object.assign(state, { before: size, freeing, at: now });
    await save();
  }
  return done;
}
