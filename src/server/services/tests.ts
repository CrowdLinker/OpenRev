import type { Statement } from "../db/types";

/** Tests and flags: what's stored of them. shared/tests.ts calculates who gets which version. */

const marks = (list: unknown[]) => list.map(() => "?").join(", ");
const OF_SITE = "test_id IN (SELECT id FROM tests WHERE site_id = ?)";

/** Deletes that these visitors saw tests: at most 40 of them, for D1's limit on values. */
export const eraseFromTests = {
  /** By the ids of their visits, so while the visits are still there. */
  byVisit: (siteId: string, visitors: string[]): Statement => ({
    sql: `DELETE FROM test_visitors WHERE ${OF_SITE} AND unit IN (SELECT id FROM sessions WHERE site_id = ? AND visitor_id IN (${marks(visitors)}))`,
    params: [siteId, siteId, ...visitors],
  }),
  byVisitor: (siteId: string, visitors: string[]): Statement => ({
    sql: `DELETE FROM test_visitors WHERE ${OF_SITE} AND unit IN (${marks(visitors)})`,
    params: [siteId, ...visitors],
  }),
};

/** When a website is deleted, or (`all` is false) reset: then its tests and flags stay as they are, without what was counted. */
export const deleteTests = (siteId: string, all: boolean): Statement[] => [
  { sql: `DELETE FROM test_visitors WHERE ${OF_SITE}`, params: [siteId] },
  all ? { sql: "DELETE FROM tests WHERE site_id = ?", params: [siteId] } : { sql: "UPDATE tests SET result = NULL, wrong = 0, late = 0 WHERE site_id = ?", params: [siteId] },
];
