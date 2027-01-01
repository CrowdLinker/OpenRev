import type { Database, Statement } from "../db/types";
import { withoutEmails } from "../lib/plain";

/**
 * Site Health names pages: the one a problem is about, and those visitors came from. When a person is erased, those that
 * only they had go too. Errors on pages have their own, in page-errors.ts.
 */

const DAY = 86_400_000;
/** Addresses with an email that are looked through for one name. */
const MAX_ALIKE = 5000;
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
    parsed: JSON.parse(r.detail) as { from?: From[] },
  }));
  const run = await db.first<{ ran_at: number; result: string | null }>("SELECT ran_at, result FROM health_runs WHERE site_id = ? AND kind = 'check'", [siteId]);
  const check = JSON.parse(run?.result ?? "{}") as { pages?: { path: string; listed?: boolean }[] };
  const pages = check.pages ?? [];
  // The website's own, whoever opens them.
  const own = new Set(["/", ...pages.filter((p) => p.listed).map((p) => p.path)]);

  /** Where a name comes from. */
  interface Where {
    column: string;
    from: string;
    time: string;
  }
  const views = "events WHERE site_id = ? AND type = 'pageview'";
  const PATH: Where = { column: "path", from: views, time: "ts" };
  /** A page of another host than the website's own domain is named with it (pageName in health.ts). */
  const HOSTED: Where = { column: "(hostname || path)", from: views, time: "ts" };
  const REFERRER: Where = { column: "referrer", from: "sessions WHERE site_id = ?", time: "started_at" };

  /** Of what's named, what only they had. Details may have it without its emails. */
  const onlyTheirs = async (named: (string | undefined)[], { column, from, time }: Where) => {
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
  /** What no longer names anyone who's left. Without its email, a name can be that of several people. */
  const namesGone = async (only: string[], named: (string | undefined)[], { column, from, time }: Where) => {
    const shared = [...new Set(only.map(withoutEmails))].filter((name) => name.includes("[email]") && named.includes(name));
    const left = new Set<string>();
    for (let i = 0; i < shared.length; i += 50) {
      const starts = [...new Set(shared.slice(i, i + 50).map((name) => name.slice(0, name.indexOf("[email]"))))];
      const found = await db.all<{ name: string }>(
        `SELECT DISTINCT ${column} AS name FROM ${from} AND ${time} >= ? AND visitor_id NOT IN (${marks(visitors)}) AND (${column} LIKE '%@%' OR ${column} LIKE '%!%40%' ESCAPE '!')
           AND (${starts.map((s) => `SUBSTR(${column}, 1, ${[...s].length}) = ?`).join(" OR ")}) LIMIT ${MAX_ALIKE}`,
        [siteId, now - 30 * DAY, ...visitors, ...starts],
      );
      for (const r of found) left.add(withoutEmails(r.name));
      // There are more than it looked through. The name has no email in it, so it can stay, and the next check makes the list anew.
      if (found.length >= MAX_ALIKE) for (const name of shared.slice(i, i + 50)) left.add(name);
    }
    return [...only, ...shared.filter((name) => !left.has(name))];
  };
  const froms = rows.flatMap((r) => r.parsed.from ?? []);
  const [fromPages, fromAddresses] = [froms.map((f) => f.page), froms.map((f) => f.address)];
  // Others have no page: a reason, or nothing.
  const targets = rows.map((r) => r.target).filter((target) => target.includes("/"));
  const paths = await onlyTheirs([...targets.filter((t) => t.startsWith("/")), ...fromPages, ...pages.map((p) => p.path)], PATH);
  const hosted = await onlyTheirs(targets.filter((t) => !t.startsWith("/")), HOSTED);
  const addresses = await onlyTheirs(fromAddresses, REFERRER);
  if (!paths.length && !hosted.length && !addresses.length) return [];

  const gone = new Set([...paths, ...hosted]);
  const goneFrom = new Set([...(await namesGone(paths, fromPages, PATH)), ...(await namesGone(addresses, fromAddresses, REFERRER))]);
  const statements: Statement[] = [];
  for (const r of rows) {
    const which = "WHERE site_id = ? AND kind = ? AND target = ? AND started_at = ?";
    const params = [siteId, r.kind, r.target, r.started_at];
    if (gone.has(r.target)) {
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
