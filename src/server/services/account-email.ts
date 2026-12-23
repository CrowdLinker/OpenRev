import type { Database, SqlValue, Statement } from "../db/types";
import { uuid } from "../lib/ids";
import { invalidateAlerts } from "./alerts";

/**
 * The email alerts whose addresses follow an account's address: `from` is the rest of a query on `alerts a` that
 * selects them, and `params` its values. Each query adds at most two values, as D1 binds at most 100 per statement.
 */
export interface AlertScope {
  from: string;
  params: SqlValue[];
}

/** The email alerts on the websites the user is a member of, or on `siteId` when they're a member of it. */
export const memberAlertScope = (userId: string, siteId?: string): AlertScope => ({
  from: `FROM alerts a JOIN site_members m ON m.site_id = a.site_id AND m.user_id = ? WHERE a.channel = 'email'${siteId ? " AND a.site_id = ?" : ""}`,
  params: siteId ? [userId, siteId] : [userId],
});

/** The email alerts on the websites the user is not a member of, which they only see as an instance admin. */
export const nonMemberAlertScope = (userId: string): AlertScope => ({
  from: "FROM alerts a WHERE a.channel = 'email' AND NOT EXISTS (SELECT 1 FROM site_members m WHERE m.site_id = a.site_id AND m.user_id = ?)",
  params: [userId],
});

/** Every email alert, for people who can see every website. */
export const allAlertScope: AlertScope = { from: "FROM alerts a WHERE a.channel = 'email'", params: [] };

/**
 * A member's email alerts follow their new sign-in address. Email alerts decide who gets the version without revenue
 * by matching members' current addresses, so an address left behind would be treated as an outsider and get revenue.
 * Without `to`, the address is taken out instead, and an alert with no one left is turned off.
 * Returns the email alerts in scope as read (`seen`), the updates that move the address, and the websites whose alerts
 * change. The updates apply only while the account has the address `marker`.
 */
async function emailAlertMoves(db: Database, scope: AlertScope, userId: string, from: string, to: string | null, marker: string) {
  const seen = await db.all<{ id: string; site_id: string; config: string }>(`SELECT a.id, a.site_id, a.config ${scope.from}`, scope.params);
  const statements: Statement[] = [];
  const sites = new Set<string>();
  for (const row of seen) {
    let cfg: { email?: string };
    try {
      cfg = JSON.parse(row.config || "{}");
    } catch {
      continue;
    }
    const list = String(cfg.email ?? "").split(",").map((e) => e.trim()).filter(Boolean);
    if (!list.some((e) => e.toLowerCase() === from)) continue;
    const next = to === null ? list.filter((e) => e.toLowerCase() !== from) : [...new Set(list.map((e) => (e.toLowerCase() === from ? to : e)))];
    // Only if this attempt is changing the address, in the same transaction.
    statements.push({
      sql: `UPDATE alerts SET config = ?${next.length ? "" : ", enabled = 0"} WHERE id = ? AND config = ? AND EXISTS (SELECT 1 FROM users WHERE id = ? AND email = ?)`,
      params: [JSON.stringify({ ...cfg, email: next.join(", ") }), row.id, row.config, userId, marker],
    });
    sites.add(row.site_id);
  }
  return { seen, statements, sites: [...sites] };
}

/**
 * A condition for moving the address (proxy sign-in uses it for the person's version, see services/proxy-users.ts).
 * `first` runs first in the move's transaction and changes no row when the move must not happen. `check`, with
 * `params`, is added to the statement the rest of the move depends on.
 */
export interface MoveGuard {
  first: Statement;
  check: string;
  params: SqlValue[];
}

function chunks<T>(items: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

/**
 * Gives the account the address `marker`, and only if it still has the address `user.email` and the email alerts in
 * scope are the ones read (`seen`), unchanged. Their rows are locked first. What follows in the same transaction
 * depends on the marker, so it happens only then. The alerts are compared in parts, as D1 binds at most 100 values per
 * statement: the address is put back if any part differs.
 */
function claim(user: { id: string; email: string }, marker: string, scope: AlertScope, seen: { id: string; config: string }[], guard?: Pick<MoveGuard, "check" | "params">): Statement[] {
  return [
    ...chunks(seen, 90).map((part) => ({ sql: `UPDATE alerts SET config = config WHERE id IN (${part.map(() => "?").join(", ")})`, params: part.map((r) => r.id) })),
    {
      sql: `UPDATE users SET email = ? WHERE id = ? AND email = ? AND (SELECT COUNT(*) ${scope.from}) = ?${guard ? ` AND ${guard.check}` : ""}`,
      params: [marker, user.id, user.email, ...scope.params, seen.length, ...(guard?.params ?? [])],
    },
    ...chunks(seen, 40).map((part) => ({
      sql: `UPDATE users SET email = ? WHERE id = ? AND email = ?
              AND (SELECT COUNT(*) ${scope.from} AND (${part.map(() => "(a.id = ? AND a.config = ?)").join(" OR ")})) <> ?`,
      params: [user.email, user.id, marker, ...scope.params, ...part.flatMap((r) => [r.id, r.config]), part.length],
    })),
  ];
}

/**
 * Changes an account's address from `user.email` to `to` (lowercase), and its name when `name` is given, moving the
 * address in the email alerts of `scope` too. Returns null when the account changed meanwhile and nothing was saved, or
 * the guard refused the move.
 *
 * `before` and `after` are the caller's own writes, in the same transaction: `before` right after the guard's `first`,
 * before any row of the move is taken, and `after` at the end. Each attempt runs them, also when the address doesn't
 * move, so they need their own conditions (on the new address, say). The answer has their changes, from the attempt
 * that moved the address.
 *
 * One transaction changes the address and the alerts that follow it, and only if the account still has the address
 * this call started with and the email alerts in scope are the ones read, unchanged. Otherwise nothing changes and the
 * move is read again. Within the transaction the account first gets a placeholder address unique to this attempt (see
 * claim); the alert updates and the new address need it, so a batch that didn't make the change (another request did)
 * writes nothing.
 */
export async function moveAccountEmail(
  db: Database,
  user: { id: string; email: string },
  to: string,
  opts: { name?: string | null; scope: AlertScope; guard?: MoveGuard; before?: Statement[]; after?: Statement[] },
): Promise<{ before: number[]; after: number[] } | null> {
  const { scope, guard, before = [], after = [] } = opts;
  for (let attempt = 0; ; attempt++) {
    const marker = `changing:${uuid()}`;
    const moves = await emailAlertMoves(db, scope, user.id, user.email, to, marker);
    const statements: Statement[] = [
      ...(guard ? [guard.first] : []),
      ...before,
      ...claim(user, marker, scope, moves.seen, guard),
      ...moves.statements,
    ];
    const moved = statements.push({ sql: "UPDATE users SET email = ?, name = COALESCE(?, name) WHERE id = ? AND email = ?", params: [to, opts.name ?? null, user.id, marker] }) - 1;
    // Reset links emailed to the old address stop working once the address changes.
    statements.push({ sql: "DELETE FROM password_resets WHERE user_id = ? AND EXISTS (SELECT 1 FROM users WHERE id = ? AND email = ?)", params: [user.id, user.id, to] }, ...after);
    const results = await db.batch(statements);
    // The guard refused the move: nothing changed, and trying again wouldn't help.
    if (guard && !results[0].changes) return null;
    // The address moved when this transaction's last address write changed the row, even if another request has
    // changed it again since. Only when it didn't is the address read again.
    const now = results[moved].changes ? { email: to } : await db.first<{ email: string }>("SELECT email FROM users WHERE id = ?", [user.id]);
    if (now?.email === to) {
      for (const siteId of moves.sites) invalidateAlerts(siteId);
      const changes = results.map((r) => r.changes);
      const start = guard ? 1 : 0;
      return { before: changes.slice(start, start + before.length), after: changes.slice(changes.length - after.length) };
    }
    if (now?.email !== user.email || attempt === 2) return null;
  }
}

/**
 * Runs `removal`, which takes someone off a website or deletes their account, and takes their address out of the email
 * alerts of `scope`, in one transaction. An address left behind would count as an outsider's, which gets revenue.
 *
 * It happens only if the address and the email alerts in scope are still the ones read. Otherwise nothing changes and
 * they're read again. Returns false, with nothing removed, when they changed every time. Each statement of `removal`
 * ends in a WHERE clause, which gets one more condition. With `only`, a condition and its values, it also happens only
 * while that holds.
 */
export async function removeWithAlerts(
  db: Database,
  userId: string,
  scope: AlertScope,
  removal: { sql: string; params: SqlValue[] }[],
  only?: Pick<MoveGuard, "check" | "params">,
): Promise<boolean> {
  for (let attempt = 0; attempt < 5; attempt++) {
    const user = await db.first<{ id: string; email: string }>("SELECT id, email FROM users WHERE id = ?", [userId]);
    if (!user) {
      // The account is gone already: there's no address to take out.
      await db.batch(removal);
      return true;
    }
    const marker = `changing:${uuid()}`;
    const { seen, statements, sites } = await emailAlertMoves(db, scope, user.id, user.email.toLowerCase(), null, marker);
    const results = await db.batch([
      ...claim(user, marker, scope, seen, only),
      ...statements,
      ...removal.map((r) => ({ sql: `${r.sql} AND EXISTS (SELECT 1 FROM users WHERE id = ? AND email = ?)`, params: [...r.params, user.id, marker] })),
      { sql: "UPDATE users SET email = ? WHERE id = ? AND email = ?", params: [user.email, user.id, marker] },
    ]);
    // It happened if the account still had the marker at the end: the last write put the address back, or the removal's
    // own last one deleted the account.
    if (results.slice(-2).some((r) => r.changes)) {
      for (const siteId of sites) invalidateAlerts(siteId);
      return true;
    }
  }
  return false;
}
