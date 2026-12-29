import { createPace, type Pace } from "../../shared/pace";
import type { Runtime } from "../context";
import { paced } from "../db/while-busy";
import { isBusy } from "../services/rollup-reports";
import type { Site } from "../services/sites";

/** Reports may keep D1 busy for this long before they rest, in milliseconds. */
export const FREE_WORK = 1500;

/** One for each database that this server instance reads: D1's limit is for all of it. */
const paces = new WeakMap<object, Pace>();

function paceOf(rt: Runtime): Pace {
  const key = rt.dbKey ?? rt.db;
  let pace = paces.get(key);
  if (!pace) paces.set(key, (pace = createPace(FREE_WORK)));
  return pace;
}

/**
 * For one request of the REST API or MCP server. Unlike the dashboard, its clients may send any number at once and don't
 * have to rest in between, so all their reports share one pace, as far as this server instance knows of them.
 */
export function reportPace(rt: Runtime) {
  let slow: Runtime | undefined;
  return {
    /** What a report of `site` runs with: the same runtime, unless it's a busy website on D1. */
    runtime(site: Site): Runtime {
      if (!rt.db.limitedQueries || !isBusy(site)) return rt;
      return (slow ??= { ...rt, db: paced(rt.db, { pace: paceOf(rt), again: false, inTime: true }) });
    },
    /** The Server-Timing header, which tells the client how long to rest. Null when there's no need. */
    timing: (): string | null => slow ? `db;dur=${Math.round(rt.db.busyMs?.() ?? 0)}` : null,
  };
}
