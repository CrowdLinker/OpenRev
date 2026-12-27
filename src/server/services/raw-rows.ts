import type { Runtime } from "../context";
import { unlimitedReads, type Database } from "../db/types";
import { inBackground } from "../db/while-busy";
import { archiveDay, archivedDay } from "./archive";
import { getInstanceValue, setInstanceValue } from "./instance";
import { BACKUP_GAP, takeBatch, type DeleteBudget } from "./retention";
import { CHANGED, compareDay, noteProblem, rollUpDay, rollupProblems, versionOf } from "./rollups";
import { getSite, type Site } from "./sites";

/**
 * Keeps the database under RAW_MAX_GB by letting raw rows of the oldest days go, once their daily totals are there
 * (rollups.ts). A day goes in two runs:
 *
 * 1. Its totals are checked against its raw rows once more, and it's archived when there is object storage. Then
 *    `sites.raw_from` moves past it, if nothing changed since. From then on reports read its totals, and it's never
 *    checked or added up again.
 * 2. The next run deletes its rows, in small batches. It can stop anywhere, and goes on the next time.
 *
 * A day whose raw rows are partly gone already (a deleted person, or a backup from the middle of a delete) keeps its
 * totals. What's left of it is archived too, unless the archive has a copy with more of it.
 *
 * Kept for ever: every visit and event of people who paid, so revenue is still credited to the sources, pages and goals
 * it came from. People often pay long after they came, so of everyone who's identified, the first visit, the last one
 * and the last one that wasn't direct stay too; and of others for as long as they come back. Someone who isn't
 * identified, never paid and stayed away since is forgotten.
 */

const GB = 1_000_000_000;
const DAY = 86_400_000;
/** Raw rows are never deleted before this, however big the database is. */
export const MIN_WINDOW = 35 * DAY;
/** Days checked and archived per run. */
const MAX_DAYS = 8;
const ROWS = 1000;
const VISITORS = 300;
/** About what a row takes with its indexes, to tell how many days have to go. */
const EVENT_BYTES = 450;
const SESSION_BYTES = 700;

export const roomBudget = (ms = 20_000): DeleteBudget => ({ batches: 40, until: Date.now() + ms });

/** Whether the visitor `id` of `o` ever paid. */
const paid = (id: string) =>
  `(EXISTS (SELECT 1 FROM payments p WHERE p.site_id = o.site_id AND p.visitor_id = o.${id}) OR EXISTS (SELECT 1 FROM customers c WHERE c.site_id = o.site_id AND c.visitor_id = o.${id}))`;
const LATER = "SELECT 1 FROM sessions l WHERE l.site_id = o.site_id AND l.visitor_id = o.visitor_id AND l.started_at > o.started_at";
const EARLIER = "SELECT 1 FROM sessions l WHERE l.site_id = o.site_id AND l.visitor_id = o.visitor_id AND l.started_at < o.started_at";
const IDENTIFIED = "SELECT 1 FROM visitors v WHERE v.site_id = o.site_id AND v.id = o.visitor_id AND (v.user_id IS NOT NULL OR v.email IS NOT NULL)";
/** A visit a later payment could be credited to: the first one, the last one, and the last one that wasn't direct. */
const CREDITED = `(
  (EXISTS (${IDENTIFIED}) AND NOT EXISTS (${LATER}))
  OR ((EXISTS (${LATER}) OR EXISTS (${IDENTIFIED})) AND (NOT EXISTS (${EARLIER}) OR (o.channel <> 'Direct' AND NOT EXISTS (${LATER} AND l.channel <> 'Direct')))))`;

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

export interface RoomState {
  /**
   * Bytes the deletes of the last runs should have freed, and bytes the database got smaller. If the size stops going
   * down, something is wrong with it (a database that reports it late, or never), and deleting more wouldn't help.
   */
  expected: number;
  dropped: number;
  /** The size before the days that are being deleted now, and what they should free. */
  before?: number;
  freeing?: number;
  at: number;
  /** Set while the database is too big and there's nothing left to delete. */
  full?: { since: number; size: number; max: number; said: number };
}
/** Where it's kept, in `instance`. */
export const ROOM_STATE = "make-room";
const ENOUGH_TO_TELL = 20_000_000;

interface Day {
  site_id: string;
  ts: number;
  ts_end: number;
  created_at: number;
  redo: number;
  erased: number;
}

/** The oldest day of each website that still has all its raw rows, if it's old enough to go. Oldest first. */
async function oldestDays(db: Database, now: number): Promise<Day[]> {
  return db.all<Day>(
    `SELECT d.site_id, d.ts, d.ts_end, d.created_at, d.redo, d.erased FROM rollup_days d
     JOIN (SELECT s.id AS id, MIN(x.ts) AS ts FROM sites s JOIN rollup_days x ON x.site_id = s.id AND x.ts >= COALESCE(s.raw_from, 0) AND x.ts_end <= s.rolled_until GROUP BY s.id) o
       ON d.site_id = o.id AND d.ts = o.ts
     WHERE d.ts_end <= ? ORDER BY d.ts, d.site_id`,
    [now - MIN_WINDOW],
  );
}

/** Whether a website has visits that are old enough to go, but no totals yet: on a big database, adding up all days takes hours. */
async function stillAddingUp(db: Database, now: number): Promise<boolean> {
  const old = "SELECT 1 FROM sessions o WHERE o.site_id = s.id AND o.started_at >= COALESCE(s.rolled_until, 0) AND o.started_at < ?";
  return !!(await db.first(`SELECT 1 AS yes FROM sites s WHERE EXISTS (${old}) LIMIT 1`, [now - MIN_WINDOW - DAY]));
}

/** Deletes the raw rows of the oldest days while the database is bigger than RAW_MAX_GB. Returns the days it began and finished. */
export async function makeRoom(rt: Runtime, now = Date.now(), budget: DeleteBudget = roomBudget()): Promise<{ marked: number; cleared: number }> {
  const done = { marked: 0, cleared: 0 };
  const max = (rt.config.rawMaxGb ?? 0) * GB;
  if (!max) return done;
  const db = inBackground(unlimitedReads(rt.db));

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
  const state: RoomState = { expected: 0, dropped: 0, at: 0, ...(JSON.parse((await getInstanceValue(db, ROOM_STATE)) ?? "{}") as Partial<RoomState>) };
  const save = () => setInstanceValue(db, ROOM_STATE, JSON.stringify(state));
  if (state.before !== undefined) {
    state.expected += state.freeing ?? 0;
    state.dropped += state.before - size;
    delete state.before;
    delete state.freeing;
    if (state.expected >= ENOUGH_TO_TELL && state.dropped >= state.expected / 10) state.expected = state.dropped = 0;
    await save();
  }
  if (size <= max) {
    if (state.full) {
      delete state.full;
      await save();
    }
    return done;
  }
  if (state.expected >= ENOUGH_TO_TELL) {
    if (now - state.at < DAY) return done;
    console.error(`[openrev] RAW_MAX_GB: deleting old visits doesn't make the database smaller (${(size / GB).toFixed(2)} GB). Trying again once a day.`);
    state.expected = state.dropped = 0;
  }

  const problems = await rollupProblems(db, "delete");
  /** Websites whose oldest day can't go in this run. The others still can. */
  const skip = new Set<string>();
  let freeing = 0;
  try {
    for (let looked = 0; freeing < size - max && looked < MAX_DAYS && Date.now() < budget.until; looked++) {
      const days = await oldestDays(db, now);
      if (!days.length) {
        if (await stillAddingUp(db, now)) {
          if (state.full) {
            delete state.full;
            await save();
          }
          break;
        }
        if (!done.marked && now - (state.full?.said ?? 0) >= DAY) {
          console.error(`[openrev] RAW_MAX_GB: the database is ${(size / GB).toFixed(2)} GB, and there are no more old visits to delete. Raw rows of the last ${MIN_WINDOW / DAY} days always stay.`);
          state.full = { since: state.full?.since ?? now, size, max, said: now };
          await save();
        }
        break;
      }
      const day = days.find((d) => !skip.has(d.site_id) && Number(d.created_at) <= now - BACKUP_GAP);
      if (!day) break;
      const site = await getSite(db, day.site_id);
      if (!site) break;
      const freed = await markDay(rt, db, site, day, now, problems);
      if (freed === null) {
        skip.add(site.id);
        continue;
      }
      freeing += freed;
      done.marked++;
    }
  } finally {
    if (done.marked) {
      delete state.full;
      Object.assign(state, { before: size, freeing, at: now });
      await save();
    }
  }
  return done;
}

/** The first step for one day. Returns about how many bytes deleting it frees, or null when it can't go now. */
async function markDay(rt: Runtime, db: Database, site: Site, day: Day, now: number, problems: Awaited<ReturnType<typeof rollupProblems>>): Promise<number | null> {
  const [start, end] = [Number(day.ts), Number(day.ts_end)];
  const from = site.raw_from ?? 0;
  const label = `${site.id} for ${new Date(start).toISOString()}`;
  // Rows between the days with totals, such as a goal sent for a day without visits, need totals first.
  const between = await db.first(
    "SELECT 1 AS found WHERE EXISTS (SELECT 1 FROM events WHERE site_id = ? AND ts >= ? AND ts < ?) OR EXISTS (SELECT 1 FROM sessions WHERE site_id = ? AND started_at >= ? AND started_at < ?)",
    [site.id, from, start, site.id, from, start],
  );
  if (between) {
    await db.run("UPDATE sites SET rolled_until = ? WHERE id = ?", [from, site.id]);
    return null;
  }
  // Read first: whatever comes in after this stops the last step.
  const version = await versionOf(db, site.id);
  if (version === undefined) return null;
  const [events, sessions] = (
    await Promise.all([
      db.first<{ n: number }>("SELECT COUNT(*) AS n FROM events WHERE site_id = ? AND ts >= ? AND ts < ?", [site.id, start, end]),
      db.first<{ n: number }>("SELECT COUNT(*) AS n FROM sessions WHERE site_id = ? AND started_at >= ? AND started_at < ?", [site.id, start, end]),
    ])
  ).map((row) => Number(row?.n ?? 0));
  const found = await compareDay(db, site.id, start, end);
  if (!found) return null;
  if (found.state === "differs" || (found.state === "right" && Number(day.redo)) || (found.state === "missing" && Number(day.erased))) {
    if (found.wrong.length) console.error(`[openrev] The totals of ${label} changed since they were added up, so they're added up again: ${found.wrong.slice(0, 5).join("; ")}`);
    // Its new totals have to be there for a while too (BACKUP_GAP), so it goes in a later run.
    const wrong = await rollUpDay(db, site, start, end, now, version);
    if (wrong[0] !== CHANGED) await noteProblem(db, problems, site.id, start, wrong, now, version, "delete");
    return null;
  }
  if (found.state === "missing") {
    console.error(`[openrev] Some visits of ${label} are gone already, so its totals stay as they are and the rest goes too: ${found.wrong.slice(0, 5).join("; ")}`);
  }
  // What's left of a day doesn't take the place of a copy with more of it.
  const copy = found.state === "missing" && rt.archive ? await archivedDay(rt.archive, site, start) : null;
  if (rt.archive && !(copy && copy.events >= events && copy.sessions >= sessions)) {
    try {
      const archived = await archiveDay(db, rt.archive, site, start, end, found.state === "missing");
      if (archived.events !== events || archived.sessions !== sessions) return null;
    } catch (err) {
      await noteProblem(db, problems, site.id, start, [`archive: ${err instanceof Error ? err.message : String(err)}`], now, version, "delete");
      throw err;
    }
  }
  // Only if nothing came in since the check. A goal, a reset and new totals change the version; the rows are counted too.
  const { changes } = await db.run(
    `UPDATE sites SET raw_from = ? WHERE id = ? AND COALESCE(raw_from, 0) < ? AND COALESCE(rollup_version, '') = ?
       AND (SELECT COUNT(*) FROM events WHERE site_id = ? AND ts >= ? AND ts < ?) = ?
       AND (SELECT COUNT(*) FROM sessions WHERE site_id = ? AND started_at >= ? AND started_at < ?) = ?
       AND EXISTS (SELECT 1 FROM rollup_days WHERE site_id = ? AND ts = ? AND created_at = ?)`,
    [end, site.id, end, version, site.id, start, end, events, site.id, start, end, sessions, site.id, start, day.created_at],
  );
  if (!changes) return null;
  await noteProblem(db, problems, site.id, start, [], now, version, "delete");
  return events * EVENT_BYTES + sessions * SESSION_BYTES;
}
