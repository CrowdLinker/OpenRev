/**
 * Local users for trusted proxy sign-in (lib/proxy-auth.ts). Each person the proxy signs in has one local user, found
 * by the proxy's id for them (`external_id`), linked by email the first time, or created. Their role and revenue
 * follow the proxy: owners and admins of the proxy are instance admins, members are viewers of every website unless a
 * site_members row says otherwise. A request whose claims match the stored user writes nothing.
 *
 * Order: the proxy may send the person's `version` with a sync or in a token, a number it raises on every change to
 * them. proxy_versions keeps the highest version a sync applied for each `sub`. A sync or token with a lower version
 * is stale: it changes nothing. One with the same version applies again (for a resend of the same change, nothing
 * differs). Only syncs raise the stored version, and only once what they say is in place: a sync refused for a
 * conflict leaves it alone. Sends without a version work as before and leave it alone.
 */
import type { AuthUser } from "../context";
import type { Database, SqlValue, Statement } from "../db/types";
import { uuid } from "../lib/ids";
import type { ProxyIdentity, ProxyRole } from "../lib/proxy-auth";
import { allAlertScope, moveAccountEmail } from "./account-email";
import { NO_PASSWORD } from "./auth";

export interface ProxyUserRow {
  id: string;
  email: string;
  name: string | null;
  is_admin: number;
  external_id: string | null;
  proxy_role: string | null;
  proxy_revenue: number;
}

/** What the proxy says about one person: from a token, or from POST /api/setup/proxy-users. */
export interface ProxyUserInput {
  sub: string;
  /** Required unless `role` is "removed". Lowercase. */
  email?: string;
  name?: string | null;
  role: ProxyRole | "removed";
  revenue: boolean;
  /** The person's version in the proxy (see the top of this file). Optional. */
  version?: number;
}

export type ProxyUserResult =
  /**
   * `stale`: the send's version is lower than the stored one (`stored`), so nothing changed and `user` is the account
   * as it is. A token that is stale this way still signs in as that account.
   */
  | { ok: true; user: ProxyUserRow | null; changed: boolean; stale?: true; stored?: number }
  /**
   * `conflict`: the email belongs to an account linked to another `sub`. `removed`: a token for someone the proxy
   * removed. `stale`: a token older than the stored version, for someone with no account.
   */
  | { ok: false; reason: "conflict" | "removed" | "stale" };

const COLUMNS = "id, email, name, is_admin, external_id, proxy_role, proxy_revenue";
/** For the `users` row named `alias`: 1 when a site_members row gives them less than owner somewhere. */
const hasLesserRows = (alias: string) =>
  `CASE WHEN EXISTS (SELECT 1 FROM site_members m WHERE m.user_id = ${alias}.id AND m.role <> 'owner') THEN 1 ELSE 0 END AS lesser`;
/** True unless the proxy removed `sub` before they had an account here (the one parameter is `sub`). */
const NOT_REMOVED = "NOT EXISTS (SELECT 1 FROM proxy_removals WHERE sub = ?)";
/** 1 when proxy_removals has a note for `sub` (the one parameter is `sub`). */
const NOTED = "CASE WHEN EXISTS (SELECT 1 FROM proxy_removals WHERE sub = ?) THEN 1 ELSE 0 END AS noted";
/** The version a sync applied for `sub`, or null (the one parameter is `sub`). */
const STORED = "(SELECT version FROM proxy_versions WHERE sub = ?) AS stored_version";
/** An account the proxy removed, as removeUser leaves it. */
const REMOVED = "proxy_role = 'removed' AND is_admin = 0 AND proxy_revenue = 0";

/**
 * How a sync or token with a version takes part in the order. `first` starts each of its write batches: it takes the
 * person's row in proxy_versions (making it with 0 when there's none) without changing the version, and changes no row
 * when a sync applied a newer version meanwhile. Every other write in the batch adds `check` (with `params`), which
 * holds unless a newer version was applied. A sync's batch ends with `raise`, which stores its version only when a
 * condition shows that what the sync says is in place now. So a write that another request beat (an email claimed
 * meanwhile, say) doesn't store a version that wasn't applied.
 *
 * On PostgreSQL at READ COMMITTED, `first` keeps the row taken until the batch commits, also when it changes nothing
 * (ON CONFLICT DO UPDATE takes the row before it checks the WHERE clause). A send that `first` made wait reads the
 * stored version as the other one committed it. The stored version can't change again before the batch ends, and each
 * later statement, which reads the database as it is when that statement starts, checks the version as it is now.
 * This is the same reason a token takes the removal note's row first in removeUser.
 */
interface Fence {
  first: Statement;
  check: string;
  params: SqlValue[];
  /** A sync's last statement: stores its version when `cond` (with `condParams`) holds. Null for a token. */
  raise: ((cond: string, condParams: SqlValue[]) => Statement) | null;
}

function versionFence(sub: string, version: number, source: "token" | "sync"): Fence {
  return {
    // 0 is older than every version, so a send that makes the row at the same moment as another waits for it.
    first: {
      sql: "INSERT INTO proxy_versions (sub, version) VALUES (?, 0) ON CONFLICT (sub) DO UPDATE SET version = proxy_versions.version WHERE proxy_versions.version <= CAST(? AS BIGINT)",
      params: [sub, version],
    },
    check: "EXISTS (SELECT 1 FROM proxy_versions WHERE sub = ? AND version <= CAST(? AS BIGINT))",
    params: [sub, version],
    // A token never raises the version.
    raise:
      source === "sync"
        ? (cond, condParams) => ({
            sql: `UPDATE proxy_versions SET version = CAST(? AS BIGINT) WHERE sub = ? AND version < CAST(? AS BIGINT) AND ${cond}`,
            params: [version, sub, version, ...condParams],
          })
        : null,
  };
}

/** A statement that ends in a WHERE clause, with the fence's `check` added. Unchanged without a fence. */
function guard(fence: Fence | null, st: Statement): Statement {
  return fence ? { sql: `${st.sql} AND ${fence.check}`, params: [...(st.params ?? []), ...fence.params] } : st;
}

/**
 * `statements` (each ends in a WHERE clause) after the fence's `first`, each with its `check`, then a sync's `raise`
 * when `done` (a condition and its parameters) holds. Unchanged without a fence. Statement `i` answers at `i + 1`.
 */
function fenced(fence: Fence | null, statements: Statement[], done?: { cond: string; params: SqlValue[] }): Statement[] {
  if (!fence) return statements;
  return [fence.first, ...statements.map((st) => guard(fence, st)), ...(done && fence.raise ? [fence.raise(done.cond, done.params)] : [])];
}

/**
 * Where a send with `version` stands against the `stored` one: "stale" when a sync applied a newer version, "same",
 * or "newer" (also when nothing is stored, or only a token's 0). "none" without a version.
 */
function order(version: number | undefined, stored: number | null): "none" | "stale" | "same" | "newer" {
  if (version === undefined) return "none";
  if (stored === null || version > stored) return "newer";
  return version < stored ? "stale" : "same";
}

function storedVersion(value: unknown): number | null {
  return value === null || value === undefined ? null : Number(value);
}

function normalize(row: ProxyUserRow): ProxyUserRow {
  return { ...row, is_admin: Number(row.is_admin), proxy_revenue: Number(row.proxy_revenue) };
}

let lastEmailWarning = 0;
function warnEmailTaken() {
  if (Date.now() - lastEmailWarning < 60_000) return;
  lastEmailWarning = Date.now();
  console.warn("[openrev] proxy sign-in: a user's new email belongs to another account, so the old one was kept");
}

/**
 * Brings the local user for `input.sub` in line with the proxy. `source` is "token" for a sign-in and "sync" for the
 * provisioning endpoint. The differences:
 * - A token never brings back someone the proxy removed: only a sync with a role does. A proxy may cache tokens for
 *   a few seconds, so a token signed just before the removal can still arrive after it. That holds for people removed
 *   before they had an account here too (proxy_removals), and for a removal that lands while the token is applied:
 *   after a token links or creates an account it looks for a removal again (removedMeanwhile), and a removal looks for
 *   an account after noting itself (rememberRemoval), so one of the two always sees the other, on PostgreSQL too. A
 *   linked account with a removal note is one whose request stopped before it looked again: a token removes it (only
 *   while the note is still there) and is refused, and a sync with a role deletes the note (the proxy is letting them
 *   in again). This holds whatever the token's version.
 * - A token whose new email belongs to another account keeps the old email; a sync answers `conflict`.
 * - With a version (see the top of this file), only a sync raises the stored one. A stale token signs in as the
 *   account as it is, and a stale sync answers `stale`. Either changes nothing.
 */
export async function applyProxyUser(db: Database, input: ProxyUserInput, source: "token" | "sync"): Promise<ProxyUserResult> {
  const revenue = input.revenue ? 1 : 0;
  const token = source === "token";
  const fence = input.version === undefined ? null : versionFence(input.sub, input.version, source);
  // A sync with a role takes back a removal noted before they had an account (rememberRemoval).
  const forgetRemoval: Statement[] = source === "sync" && input.role !== "removed" ? [{ sql: "DELETE FROM proxy_removals WHERE sub = ?", params: [input.sub] }] : [];
  // Owners and admins of the proxy: whether rows give them less on some website (updateUser removes them).
  const admin = input.role === "owner" || input.role === "admin";
  // With a version, the stored version is read in the same statement as the account, and comes back without one too:
  // a stale token is refused only when that same read shows no account.
  const read = fence
    ? `SELECT u.id, u.email, u.name, u.is_admin, u.external_id, u.proxy_role, u.proxy_revenue, ${NOTED}${admin ? `, ${hasLesserRows("u")}` : ""}, ${STORED}
       FROM (SELECT 1 AS here) one LEFT JOIN users u ON u.external_id = ?`
    : `SELECT ${COLUMNS}, ${NOTED}${admin ? `, ${hasLesserRows("users")}` : ""} FROM users WHERE external_id = ?`;
  for (let attempt = 0; attempt < 4; attempt++) {
    const found = await db.first<ProxyUserRow & { noted: unknown; lesser?: unknown; stored_version?: unknown }>(read, [input.sub, ...(fence ? [input.sub] : []), input.sub]);
    const stored = storedVersion(found?.stored_version);
    const when = order(input.version, stored);
    if (found && found.id !== null) {
      const { noted, lesser: lesserRows, stored_version: _, ...row } = found;
      const user = normalize(row);
      if (input.role === "removed") {
        if (when === "stale") return { ok: true, user, changed: false, stale: true, stored: stored! };
        const removed = await removeUser(db, user, { fence, force: when === "newer" });
        if (removed) return removed;
        continue;
      }
      // A note here: the removal was noted while a token linked or created this account, and that request stopped
      // before it looked again (removedMeanwhile). A token finishes the removal, unless a sync with a role took the
      // note back since the read: then it reads the account again. A sync with a role takes it back (updateUser).
      if (token && Number(noted) === 1) {
        const removed = await removeUser(db, user, { onlyIfNoted: input.sub });
        if (removed?.ok && removed.user?.proxy_role === "removed") return { ok: false, reason: "removed" };
        continue;
      }
      if (token && user.proxy_role === "removed") return { ok: false, reason: "removed" };
      // Older than what a sync applied: nothing changes. A token signs in as the account as it is.
      if (when === "stale") return { ok: true, user, changed: false, stale: true, stored: stored! };
      const updated = await updateUser(
        db,
        user,
        { ...input, email: input.email!, role: input.role },
        source,
        Number(lesserRows) === 1,
        Number(noted) === 1,
        fence,
        !token && when === "newer",
      );
      if (updated) return updated;
      continue;
    }
    // Nobody is linked yet. A token for someone the proxy removed before they had an account here gets nothing.
    if (token && (await db.first("SELECT sub FROM proxy_removals WHERE sub = ?", [input.sub]))) return { ok: false, reason: "removed" };
    if (when === "stale") return token ? { ok: false, reason: "stale" } : { ok: true, user: null, changed: false, stale: true, stored: stored! };
    const byEmail = input.email ? await db.first<ProxyUserRow>(`SELECT ${COLUMNS} FROM users WHERE email = ?`, [input.email]) : null;
    if (byEmail && byEmail.external_id === null) {
      // The account the person had before proxy sign-in, or one an admin made for them: it's theirs from now on. A
      // token doesn't link it if the removal was noted meanwhile.
      const results = await db.batch(
        fenced(fence, [
          ...forgetRemoval,
          { sql: `UPDATE users SET external_id = ? WHERE id = ? AND external_id IS NULL${token ? ` AND ${NOT_REMOVED}` : ""}`, params: [input.sub, byEmail.id, ...(token ? [input.sub] : [])] },
        ]),
      );
      // A newer version was applied meanwhile: reading again answers stale.
      if (fence && !results[0].changes) continue;
      if (token && results[results.length - 1].changes && (await removedMeanwhile(db, input.sub))) return { ok: false, reason: "removed" };
      continue;
    }
    if (input.role === "removed") {
      const removed = await rememberRemoval(db, input.sub, fence, when === "newer");
      if (removed) return removed;
      continue;
    }
    // Linked to them since the first read: read it again. Linked to someone else in the proxy: the address can't be
    // theirs too.
    if (byEmail?.external_id === input.sub) continue;
    if (byEmail) return { ok: false, reason: "conflict" };
    const user: ProxyUserRow = {
      id: uuid(),
      email: input.email!,
      name: input.name ?? null,
      is_admin: input.role === "member" ? 0 : 1,
      external_id: input.sub,
      proxy_role: input.role,
      proxy_revenue: revenue,
    };
    // No password: they sign in through the proxy only. Another request may create them at the same moment, and a
    // removal noted meanwhile stops a token from creating them. (The WHERE clause also lets SQLite parse ON CONFLICT.)
    // A sync's version is stored only when this account was created.
    const results = await db.batch([
      ...(fence ? [fence.first] : []),
      ...forgetRemoval.map((st) => guard(fence, st)),
      {
        sql: `INSERT INTO users (id, email, name, password_hash, is_admin, created_at, external_id, proxy_role, proxy_revenue)
              SELECT ?, ?, ?, ?, CAST(? AS INTEGER), CAST(? AS BIGINT), ?, ?, CAST(? AS INTEGER) WHERE ${NOT_REMOVED}${fence ? ` AND ${fence.check}` : ""} ON CONFLICT DO NOTHING`,
        params: [user.id, user.email, user.name, NO_PASSWORD, user.is_admin, Date.now(), user.external_id, user.proxy_role, user.proxy_revenue, input.sub, ...(fence?.params ?? [])],
      },
      ...(fence?.raise ? [fence.raise("EXISTS (SELECT 1 FROM users WHERE id = ?)", [user.id])] : []),
    ]);
    if (fence && !results[0].changes) continue;
    if (results[(fence ? 1 : 0) + forgetRemoval.length].changes) {
      if (token && (await removedMeanwhile(db, input.sub))) return { ok: false, reason: "removed" };
      return { ok: true, user, changed: true };
    }
  }
  throw new Error("The account kept changing while proxy sign-in updated it");
}

/**
 * Applies the differences. Null when the account changed meanwhile, or a newer version was applied, to read it again.
 * `force`: a sync newer than the stored version, which writes everything it says (see below).
 */
async function updateUser(
  db: Database,
  user: ProxyUserRow,
  input: ProxyUserInput & { email: string; role: ProxyRole },
  source: "token" | "sync",
  lesserRows: boolean,
  noted: boolean,
  fence: Fence | null,
  force: boolean,
): Promise<ProxyUserResult | null> {
  const isAdmin = input.role === "member" ? 0 : 1;
  const next = {
    email: input.email,
    // A token without a name keeps the one the account has.
    name: input.name ?? user.name,
    is_admin: isAdmin,
    proxy_role: input.role as string,
    proxy_revenue: input.revenue ? 1 : 0,
  };
  let changed = false;
  if (next.email !== user.email) {
    const taken = await db.first<{ id: string }>("SELECT id FROM users WHERE email = ? AND id <> ?", [next.email, user.id]);
    if (taken) {
      if (source === "sync") return { ok: false, reason: "conflict" };
      warnEmailTaken();
      next.email = user.email;
    } else {
      // Members see every website, so the address moves in every email alert (see moveAccountEmail).
      if (!(await moveAccountEmail(db, user, next.email, { scope: allAlertScope, ...(fence ? { guard: fence } : {}) }))) return null;
      changed = true;
    }
  }
  const same = next.name === user.name && next.is_admin === user.is_admin && next.proxy_role === user.proxy_role && next.proxy_revenue === user.proxy_revenue;
  // A sync that finds a removal note deletes it in the same batch as the values, written even when they match: a token
  // may have finished that removal since the account was read.
  // A sync newer than the stored version (`force`) does all of this whatever the read said: a send older than it may
  // have been applied after the read, before this batch's fence. So it writes its values even when they match, deletes
  // a removal note, and deletes rows that give an admin less if there are any by then.
  const dropNote = noted || force;
  // Owners and admins of the proxy own every website. Rows that gave them less would win over that, so they go, also
  // rows from before the proxy made them admins. Only when there are some: a request that changes nothing writes nothing.
  const cleanup = next.is_admin === 1 && (lesserRows || force);
  const write = !same || dropNote;
  if (write || cleanup) {
    // A call without a name keeps the name the account has when the batch runs, not the one read before it.
    const name = input.name ?? null;
    // The account as this call leaves it. With a version, the address must still be the one this call left: an older
    // send may have moved it since the read.
    const target = `id = ? AND is_admin = ? AND proxy_role = ? AND proxy_revenue = ? AND (CAST(? AS TEXT) IS NULL OR name = ?)${fence ? " AND email = ?" : ""}`;
    const targetParams: SqlValue[] = [user.id, next.is_admin, next.proxy_role, next.proxy_revenue, name, name, ...(fence ? [next.email] : [])];
    const statements: Statement[] = [];
    const at: { note?: number; update?: number; applied?: number; rows?: number } = {};
    if (dropNote) {
      // With a version, only while the address is the one the values need (they are written right after).
      at.note =
        statements.push({
          sql: `DELETE FROM proxy_removals WHERE sub = ?${fence ? " AND EXISTS (SELECT 1 FROM users WHERE id = ? AND email = ?)" : ""}`,
          params: [input.sub, ...(fence ? [user.id, next.email] : [])],
        }) - 1;
    }
    if (write) {
      // A token never brings back someone the proxy removed, even when the removal lands while it's applied. The row is
      // written only when it differs, so the answer's `changed` says what this batch changed.
      at.update =
        statements.push({
          sql: `UPDATE users SET name = COALESCE(?, name), is_admin = ?, proxy_role = ?, proxy_revenue = ?
                WHERE id = ?${source === "token" ? " AND (proxy_role IS NULL OR proxy_role <> 'removed')" : ""}${fence ? " AND email = ?" : ""}
                AND (is_admin <> ? OR proxy_role IS NULL OR proxy_role <> ? OR proxy_revenue <> ? OR (CAST(? AS TEXT) IS NOT NULL AND (name IS NULL OR name <> ?)))`,
          params: [name, next.is_admin, next.proxy_role, next.proxy_revenue, user.id, ...(fence ? [next.email] : []), next.is_admin, next.proxy_role, next.proxy_revenue, name, name],
        }) - 1;
      // Changes nothing: matches when the account is as this call leaves it, written now or before.
      at.applied = statements.push({ sql: `UPDATE users SET email = email WHERE ${target}`, params: targetParams }) - 1;
    }
    // Only while the account is an admin: not when the values above didn't apply.
    if (cleanup) {
      at.rows =
        statements.push({
          sql: "DELETE FROM site_members WHERE user_id = ? AND role <> 'owner' AND EXISTS (SELECT 1 FROM users WHERE id = ? AND is_admin = 1)",
          params: [user.id, user.id],
        }) - 1;
    }
    const results = await db.batch(fenced(fence, statements, { cond: `EXISTS (SELECT 1 FROM users WHERE ${target})`, params: targetParams }));
    const changes = (i: number | undefined) => (i === undefined ? 0 : results[i + (fence ? 1 : 0)].changes);
    // A newer version was applied meanwhile, or the account was removed or changed: read it again (a token is refused).
    if (fence && !results[0].changes) return null;
    if (write && !changes(at.applied)) return null;
    if (changes(at.update) || changes(at.note) || changes(at.rows)) changed = true;
    if (write && name === null) {
      const row = await db.first<{ name: string | null }>("SELECT name FROM users WHERE id = ?", [user.id]);
      if (row) next.name = row.name;
    }
  }
  return { ok: true, user: { ...user, ...next }, changed };
}

/**
 * The proxy removed the person: their account stays (so names on notes and history still read), but it loses every
 * way in. Its API keys, sessions, memberships, password links, pending invitations and Google sign-in states are
 * deleted, and it's no longer an admin. A second removal changes nothing.
 *
 * `onlyIfNoted` (a token finishing a removal, with the sub): only while the removal note is still there when the batch
 * runs, since a sync with a role may have taken it back since the account was read. Otherwise nothing changes.
 *
 * `fence` (a sync with a version): only unless a newer version was applied, and only while the account is there; else
 * nothing changes and the answer is null, to read again. `force`: the sync is newer than the stored version, so the
 * removal is written even when the account as read was removed already (an older send may have brought them back
 * since). With a fence, `changed` says what the batch changed, not what the read showed.
 */
async function removeUser(
  db: Database,
  user: ProxyUserRow,
  opts: { onlyIfNoted?: string; fence?: Fence | null; force?: boolean } = {},
): Promise<ProxyUserResult | null> {
  const { onlyIfNoted, fence = null, force = false } = opts;
  const already = user.proxy_role === "removed" && !user.is_admin && !user.proxy_revenue;
  if (already && !force) return { ok: true, user, changed: false };
  const statements: Statement[] = [
    { sql: "UPDATE users SET proxy_role = 'removed', is_admin = 0, proxy_revenue = 0 WHERE id = ?", params: [user.id] },
    { sql: "DELETE FROM api_keys WHERE user_id = ?", params: [user.id] },
    { sql: "DELETE FROM auth_sessions WHERE user_id = ?", params: [user.id] },
    { sql: "DELETE FROM site_members WHERE user_id = ?", params: [user.id] },
    { sql: "DELETE FROM password_resets WHERE user_id = ?", params: [user.id] },
    { sql: "DELETE FROM invites WHERE created_by = ?", params: [user.id] },
    { sql: "DELETE FROM google_oauth_states WHERE user_id = ?", params: [user.id] },
  ];
  // The first statement takes the note's row, or waits for a sync deleting it to commit (then it matches nothing), so
  // on PostgreSQL the next one sees whether the note is there now; the others follow that one. A sync with a role also
  // takes the note before the account (updateUser), so the two can't deadlock.
  const results = await db.batch(
    onlyIfNoted
      ? [
          { sql: "UPDATE proxy_removals SET removed_at = removed_at WHERE sub = ?", params: [onlyIfNoted] },
          ...statements.map((st, i) =>
            i === 0
              ? { sql: `${st.sql} AND EXISTS (SELECT 1 FROM proxy_removals WHERE sub = ?)`, params: [...st.params!, onlyIfNoted] }
              : { sql: `${st.sql} AND EXISTS (SELECT 1 FROM users u WHERE u.id = ? AND u.proxy_role = 'removed')`, params: [...st.params!, user.id] },
          ),
        ]
      : fence
        ? fenced(
            fence,
            [
              // Written only when it differs, so `changed` counts it only then.
              { sql: `${statements[0].sql} AND (proxy_role IS NULL OR proxy_role <> 'removed' OR is_admin <> 0 OR proxy_revenue <> 0)`, params: statements[0].params },
              ...statements.slice(1),
              // Changes nothing: matches when the account is there, removed.
              { sql: `UPDATE users SET proxy_role = proxy_role WHERE id = ? AND ${REMOVED}`, params: [user.id] },
            ],
            { cond: `EXISTS (SELECT 1 FROM users WHERE id = ? AND ${REMOVED})`, params: [user.id] },
          )
        : statements,
  );
  const removed = { ...user, proxy_role: "removed", is_admin: 0, proxy_revenue: 0 };
  if (fence) {
    if (!results[0].changes || !results[statements.length + 1].changes) return null;
    return { ok: true, user: removed, changed: results.slice(1, statements.length + 1).some((r) => r.changes > 0) };
  }
  if (onlyIfNoted && !results[1].changes) return { ok: true, user, changed: false };
  return { ok: true, user: removed, changed: !already };
}

/**
 * The proxy removed someone OpenRev has no account for. Noted in proxy_removals, so a token signed before the removal
 * can't create or link their account; a later sync with a role deletes the note. Answers `user: null`.
 *
 * With a `fence` (a sync with a version), the note is written only unless a newer version was applied (then the answer
 * is null, to read again). The version is stored once the note is there and no account for `sub` is left with a role:
 * removeUser stores it for an account a token made meanwhile. `force`: the sync is newer than the stored version, so
 * it stores the version even when the note is there already.
 */
async function rememberRemoval(db: Database, sub: string, fence: Fence | null, force: boolean): Promise<ProxyUserResult | null> {
  if (!force && (await db.first("SELECT sub FROM proxy_removals WHERE sub = ?", [sub]))) return { ok: true, user: null, changed: false };
  let changed = true;
  if (fence) {
    const results = await db.batch([
      fence.first,
      { sql: `INSERT INTO proxy_removals (sub, removed_at) SELECT ?, CAST(? AS BIGINT) WHERE ${fence.check} ON CONFLICT (sub) DO NOTHING`, params: [sub, Date.now(), ...fence.params] },
      ...(fence.raise
        ? [
            fence.raise(
              "EXISTS (SELECT 1 FROM proxy_removals WHERE sub = ?) AND NOT EXISTS (SELECT 1 FROM users WHERE external_id = ? AND (proxy_role IS NULL OR proxy_role <> 'removed'))",
              [sub, sub],
            ),
          ]
        : []),
    ]);
    if (!results[0].changes) return null;
    changed = results[1].changes > 0;
  } else {
    await db.run("INSERT INTO proxy_removals (sub, removed_at) VALUES (?, CAST(? AS BIGINT)) ON CONFLICT (sub) DO NOTHING", [sub, Date.now()]);
  }
  // A token may have created their account just before the note: then it's removed like any other.
  const linked = await db.first<ProxyUserRow>(`SELECT ${COLUMNS} FROM users WHERE external_id = ?`, [sub]);
  if (linked) return removeUser(db, normalize(linked), { fence });
  return { ok: true, user: null, changed };
}

/**
 * After a token linked or created the account for `sub`: whether the proxy's removal of them was noted meanwhile (on
 * PostgreSQL, a removal can commit while that write is under way, and miss it). Then the account is removed, as
 * rememberRemoval would have done, unless a sync with a role took the note back first.
 */
async function removedMeanwhile(db: Database, sub: string): Promise<boolean> {
  if (!(await db.first("SELECT sub FROM proxy_removals WHERE sub = ?", [sub]))) return false;
  const linked = await db.first<ProxyUserRow>(`SELECT ${COLUMNS} FROM users WHERE external_id = ?`, [sub]);
  if (!linked) return true;
  const removed = await removeUser(db, normalize(linked), { onlyIfNoted: sub });
  return !!removed?.ok && removed.user?.proxy_role === "removed";
}

/** The signed-in user for a verified token, or null (the proxy removed them, or their email is another person's). */
export async function userFromProxyIdentity(db: Database, identity: ProxyIdentity): Promise<AuthUser | null> {
  const result = await applyProxyUser(db, identity, "token");
  if (!result.ok || !result.user) return null;
  const { id, email, name, is_admin } = result.user;
  return { id, email, name, is_admin };
}
