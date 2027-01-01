import type { Database, Statement } from "../db/types";
import { withoutEmails } from "../lib/plain";

/**
 * Site Health names pages: the one a problem is about, and those visitors came from. When a person is erased, those that
 * only they had go too. Errors on pages have their own, in page-errors.ts.
 */

const DAY = 86_400_000;
const marks = (list: unknown[]) => list.map(() => "?").join(", ");

interface From {
  page?: string;
  address?: string;
}

/**
 * What to write when these visitors are erased. To be asked while their visits are still there. Who else had a page is
 * seen from the last 30 days, which is as far back as the checks themselves look.
 */
export async function erasePages(db: Database, siteId: string, visitors: string[], now = Date.now()): Promise<Statement[]> {
  const rows = (await db.all<{ kind: string; target: string; started_at: number; detail: string }>("SELECT kind, target, started_at, detail FROM health_problems WHERE site_id = ? AND kind <> 'script_error'", [siteId])).map((r) => ({
    ...r,
    // Of another host too: the page is what comes after it.
    path: r.target.includes("/") ? r.target.slice(r.target.indexOf("/")) : "",
    parsed: JSON.parse(r.detail) as { from?: From[] },
  }));
  const run = await db.first<{ ran_at: number; result: string | null }>("SELECT ran_at, result FROM health_runs WHERE site_id = ? AND kind = 'check'", [siteId]);
  const check = JSON.parse(run?.result ?? "{}") as { pages?: { path: string; listed?: boolean }[] };
  const pages = check.pages ?? [];
  // The website's own, whoever opens them.
  const own = new Set(["/", ...pages.filter((p) => p.listed).map((p) => p.path)]);

  /** Of what's named, what only they had. Details may have it without its emails. */
  const onlyTheirs = async (named: (string | undefined)[], column: "path" | "referrer", from: string, time: string) => {
    const names = new Set(named.filter(Boolean));
    if (!names.size) return [];
    const had = await db.all<{ name: string }>(`SELECT DISTINCT ${column} AS name FROM ${from} AND ${column} IS NOT NULL AND visitor_id IN (${marks(visitors)})`, [siteId, ...visitors]);
    const theirs = had.map((r) => r.name).filter((name) => !own.has(name) && (names.has(name) || names.has(withoutEmails(name))));
    const others = new Set<string>();
    // D1 takes 100 values, and there are up to 40 visitors.
    for (let i = 0; i < theirs.length; i += 50) {
      const some = theirs.slice(i, i + 50);
      const found = await db.all<{ name: string }>(`SELECT DISTINCT ${column} AS name FROM ${from} AND ${time} >= ? AND ${column} IN (${marks(some)}) AND visitor_id NOT IN (${marks(visitors)})`, [siteId, now - 30 * DAY, ...some, ...visitors]);
      for (const r of found) others.add(r.name);
    }
    return theirs.filter((name) => !others.has(name));
  };
  const froms = rows.flatMap((r) => r.parsed.from ?? []);
  const paths = await onlyTheirs([...rows.map((r) => r.path), ...froms.map((f) => f.page), ...pages.map((p) => p.path)], "path", "events WHERE site_id = ? AND type = 'pageview'", "ts");
  const addresses = await onlyTheirs(froms.map((f) => f.address), "referrer", "sessions WHERE site_id = ?", "started_at");
  if (!paths.length && !addresses.length) return [];

  const gone = new Set(paths);
  const goneFrom = new Set([...paths, ...addresses].flatMap((name) => [name, withoutEmails(name)]));
  const statements: Statement[] = [];
  for (const r of rows) {
    const which = "WHERE site_id = ? AND kind = ? AND target = ? AND started_at = ?";
    const params = [siteId, r.kind, r.target, r.started_at];
    if (gone.has(r.path)) {
      statements.push({ sql: `DELETE FROM health_problems ${which}`, params });
      continue;
    }
    const left = r.parsed.from?.filter((f) => !goneFrom.has(f.page ?? f.address ?? ""));
    if (left && left.length < r.parsed.from!.length) statements.push({ sql: `UPDATE health_problems SET detail = ? ${which} AND detail = ?`, params: [JSON.stringify({ ...r.parsed, from: left }), ...params, r.detail] });
  }
  // What the daily look at the website knows of its pages.
  if (pages.some((p) => gone.has(p.path))) {
    statements.push({ sql: "UPDATE health_runs SET result = ? WHERE site_id = ? AND kind = 'check' AND ran_at = ?", params: [JSON.stringify({ ...check, pages: pages.filter((p) => !gone.has(p.path)) }), siteId, run!.ran_at] });
  }
  return statements;
}
