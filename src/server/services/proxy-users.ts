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
 *
 * A sync writes in one batch (one transaction): linking or creating the account, moving its address, its values,
 * deleting a removal note and the rows an admin no longer needs, and storing its version. Each write is conditioned on
 * the account being as the sync leaves it, so a batch that another request beat writes nothing, and the sync reads
 * again. A removal note is deleted only by the batch that links or creates the account, or brings it back.
 *
 * Lock order, so that two requests never wait on each other: the person's row in proxy_versions, then their removal
 * note, then email alerts, then the account, then the rows that hang off it.
 */
import type { AuthUser, Runtime } from "../context";
import type { Database, SqlValue, Statement } from "../db/types";
import { uuid } from "../lib/ids";
import type { ProxyIdentity, ProxyRole } from "../lib/proxy-auth";
import { allAlertScope, moveAccountEmail, removeWithAlerts } from "./account-email";
import { NO_PASSWORD } from "./auth";
import { disconnectGoogle, isGooglePurpose } from "./google-oauth";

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
 * How a sync or token with a version takes part in the order. `first` starts its write batch: it takes the person's
 * row in proxy_versions (making it with 0 when there's none) without changing the version, and changes no row when a
 * sync applied a newer version meanwhile. Every other write in the batch adds `check` (with `params`), which holds
 * unless a newer version was applied. A sync's batch ends with `raise`, which stores its version only when a condition
 * shows that what the sync says is in place now. So a write that another request beat (an email claimed meanwhile,
 * say) doesn't store a version that wasn't applied.
 *
 * On PostgreSQL at READ COMMITTED, `first` keeps the row taken until the batch commits, also when it changes nothing
 * (ON CONFLICT DO UPDATE takes the row before it checks the WHERE clause). A send that `first` made wait reads the
 * stored version as the other one committed it. The stored version can't change again before the batch ends, and each
 * later statement, which reads the database as it is when that statement starts, checks the version as it is now.
 * This is the same reason a token takes the removal note's row first in removeUser.
 */
interface Fence {
  /** The send's version. */
  version: number;
  first: Statement;
  check: string;
  params: SqlValue[];
  /** A sync's last statement: stores its version when `cond` (with `condParams`) holds. Null for a token. */
  raise: ((cond: string, condParams: SqlValue[]) => Statement) | null;
}

function versionFence(sub: string, version: number, source: "token" | "sync"): Fence {
  return {
    version,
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
 * - A token links an account in a write of its own, then applies its claims. A sync does both in one write.
 * - With a version (see the top of this file), only a sync raises the stored one. A stale token signs in as the
 *   account as it is, and a stale sync answers `stale`. Either changes nothing. A send that turns stale while it runs
 *   answers stale, also when its email belongs to another account by then.
 */
export async function applyProxyUser(db: Database, input: ProxyUserInput, source: "token" | "sync"): Promise<ProxyUserResult> {
  const revenue = input.revenue ? 1 : 0;
  const token = source === "token";
  const fence = input.version === undefined ? null : versionFence(input.sub, input.version, source);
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
      const updated = await updateUser(db, user, { ...input, email: input.email!, role: input.role }, source, {
        lesserRows: Number(lesserRows) === 1,
        noted: Number(noted) === 1,
        fence,
        force: !token && when === "newer",
      });
      if (updated) return updated;
      continue;
    }
    // Nobody is linked yet. A token for someone the proxy removed before they had an account here gets nothing.
    if (token && (await db.first("SELECT sub FROM proxy_removals WHERE sub = ?", [input.sub]))) return { ok: false, reason: "removed" };
    if (when === "stale") return token ? { ok: false, reason: "stale" } : { ok: true, user: null, changed: false, stale: true, stored: stored! };
    const byEmail = input.email ? await db.first<ProxyUserRow>(`SELECT ${COLUMNS} FROM users WHERE email = ?`, [input.email]) : null;
    if (byEmail && byEmail.external_id === null) {
      // The account the person had before proxy sign-in, or one an admin made for them: it's theirs from now on.
      const user = normalize(byEmail);
      if (!token) {
        // A sync links it in the same write as the rest of what it says, which takes back a removal note. Whether rows
        // give an admin less isn't known here: the write deletes any.
        const done =
          input.role === "removed"
            ? await removeUser(db, user, { fence, force: when === "newer", link: input.sub })
            : await updateUser(db, user, { ...input, email: input.email!, role: input.role }, source, { lesserRows: admin, noted: false, fence, force: when === "newer", link: true });
        if (done) return done;
        continue;
      }
      // A token links it, and doesn't if the removal was noted meanwhile, or if the account no longer has the address
      // the token found it by. Reading again applies its claims, or finds no account and makes one.
      const results = await db.batch(
        fenced(fence, [
          {
            sql: `UPDATE users SET external_id = ? WHERE id = ? AND external_id IS NULL AND email = ? AND ${NOT_REMOVED}`,
            params: [input.sub, user.id, user.email, input.sub],
          },
        ]),
      );
      // A newer version was applied meanwhile: reading again answers stale.
      if (fence && !results[0].changes) continue;
      if (results[results.length - 1].changes && (await removedMeanwhile(db, input.sub))) return { ok: false, reason: "removed" };
      continue;
    }
    if (input.role === "removed") {
      const removed = await rememberRemoval(db, input.sub, fence, when === "newer");
      if (removed) return removed;
      continue;
    }
    // Linked to them since the first read: read it again.
    if (byEmail?.external_id === input.sub) continue;
    if (byEmail) {
      // Linked to someone else in the proxy: the address can't be theirs too. Who has it and the stored version are
      // read together, so a send that a newer version made stale since its first read answers stale, not a conflict.
      const now = await db.first<{ holder: string | null; stored_version?: unknown }>(
        `SELECT (SELECT external_id FROM users WHERE email = ?) AS holder${fence ? `, ${STORED}` : ""}`,
        [input.email!, ...(fence ? [input.sub] : [])],
      );
      if (fence && order(input.version, storedVersion(now?.stored_version)) === "stale") continue;
      if (now?.holder && now.holder !== input.sub) return { ok: false, reason: "conflict" };
      continue;
    }
    const user: ProxyUserRow = {
      id: uuid(),
      email: input.email!,
      name: input.name ?? null,
      is_admin: input.role === "member" ? 0 : 1,
      external_id: input.sub,
      proxy_role: input.role,
      proxy_revenue: revenue,
    };
    // No password: they sign in through the proxy only. Another request may create them, or take the address, at the
    // same moment: then the insert writes nothing. A removal noted meanwhile stops a token from creating them. A sync
    // takes back a removal note, only when this write creates the account (the note's row is taken first, see the top
    // of this file), and stores its version only then. (The WHERE clause also lets SQLite parse ON CONFLICT.)
    const made = "EXISTS (SELECT 1 FROM users WHERE id = ?)";
    const conds = [...(token ? [NOT_REMOVED] : []), ...(fence ? [fence.check] : [])];
    const results = await db.batch([
      ...(fence ? [fence.first] : []),
      ...(token ? [] : [guard(fence, lockNote(input.sub))]),
      {
        sql: `INSERT INTO users (id, email, name, password_hash, is_admin, created_at, external_id, proxy_role, proxy_revenue)
              SELECT ?, ?, ?, ?, CAST(? AS INTEGER), CAST(? AS BIGINT), ?, ?, CAST(? AS INTEGER) WHERE ${conds.length ? conds.join(" AND ") : "1 = 1"} ON CONFLICT DO NOTHING`,
        params: [user.id, user.email, user.name, NO_PASSWORD, user.is_admin, Date.now(), user.external_id, user.proxy_role, user.proxy_revenue, ...(token ? [input.sub] : []), ...(fence?.params ?? [])],
      },
      ...(token ? [] : [guard(fence, { sql: `DELETE FROM proxy_removals WHERE sub = ? AND ${made}`, params: [input.sub, user.id] })]),
      ...(fence?.raise ? [fence.raise(made, [user.id])] : []),
    ]);
    if (fence && !results[0].changes) continue;
    if (results[(fence ? 1 : 0) + (token ? 0 : 1)].changes) {
      if (token && (await removedMeanwhile(db, input.sub))) return { ok: false, reason: "removed" };
      return { ok: true, user, changed: true };
    }
  }
  throw new Error("The account kept changing while proxy sign-in updated it");
}

/**
 * Takes the removal note's row for `sub`, if there is one, without changing it: the first write of a batch that may
 * delete the note later on, once it knows the account is as the batch leaves it (see the lock order at the top).
 */
function lockNote(sub: string): Statement {
  return { sql: "UPDATE proxy_removals SET removed_at = removed_at WHERE sub = ?", params: [sub] };
}

/**
 * Applies the differences, in one batch. Null when the account changed meanwhile, or a newer version was applied, to
 * read it again.
 * - `lesserRows`: the account has rows that give it less than owner on some website (removed for an admin).
 * - `noted`: the read showed a removal note, which a sync takes back.
 * - `force`: a sync newer than the stored version, which writes everything it says (see below).
 * - `link`: a sync for an account no one is linked to yet (`user.external_id` is null), which links it in the batch.
 */
async function updateUser(
  db: Database,
  user: ProxyUserRow,
  input: ProxyUserInput & { email: string; role: ProxyRole },
  source: "token" | "sync",
  opts: { lesserRows: boolean; noted: boolean; fence: Fence | null; force: boolean; link?: boolean },
): Promise<ProxyUserResult | null> {
  const { lesserRows, noted, fence, force, link = false } = opts;
  const sub = input.sub;
  const isAdmin = input.role === "member" ? 0 : 1;
  const next = {
    email: input.email,
    // A token without a name keeps the one the account has.
    name: input.name ?? user.name,
    is_admin: isAdmin,
    proxy_role: input.role as string,
    proxy_revenue: input.revenue ? 1 : 0,
  };
  let move = false;
  if (next.email !== user.email) {
    // Whether another account has the address, read with the stored version: a send that a newer version made stale
    // since it read the account reads it again (and answers stale) rather than answer a conflict.
    const check = await db.first<{ taken: string | null; stored_version?: unknown }>(
      `SELECT (SELECT id FROM users WHERE email = ? AND id <> ?) AS taken${fence ? `, ${STORED}` : ""}`,
      [next.email, user.id, ...(fence ? [sub] : [])],
    );
    if (fence && order(input.version, storedVersion(check?.stored_version)) === "stale") return null;
    if (check?.taken) {
      if (source === "sync") return { ok: false, reason: "conflict" };
      warnEmailTaken();
      next.email = user.email;
    } else {
      move = true;
    }
  }
  const same = next.name === user.name && next.is_admin === user.is_admin && next.proxy_role === user.proxy_role && next.proxy_revenue === user.proxy_revenue;
  // A sync that finds a removal note deletes it with the values, written even when they match: a token may have
  // finished that removal since the account was read. One that links the account takes back a note too.
  // A sync newer than the stored version (`force`) does all of this whatever the read said: a send older than it may
  // have been applied after the read, before this batch's fence. So it writes its values even when they match, deletes
  // a removal note, and deletes rows that give an admin less if there are any by then.
  const dropNote = noted || force || link;
  // Owners and admins of the proxy own every website. Rows that gave them less would win over that, so they go, also
  // rows from before the proxy made them admins. Only when there are some: a request that changes nothing writes nothing.
  const cleanup = next.is_admin === 1 && (lesserRows || force);
  const write = !same || dropNote;
  // Whether the batch must leave the account as this call says: then every write in it depends on that.
  const final = write || move;
  if (!final && !cleanup) return { ok: true, user: { ...user, ...next }, changed: false };
  // A call without a name keeps the name the account has when the batch runs, not the one read before it.
  const name = input.name ?? null;
  // The account as this call leaves it. With a version or a new address, the address must be the one this call leaves:
  // an older send may have moved it since the read, and the batch writes the rest only once the address has moved.
  const pin = !!fence || move;
  const target = `id = ? AND external_id = ? AND is_admin = ? AND proxy_role = ? AND proxy_revenue = ? AND (CAST(? AS TEXT) IS NULL OR name = ?)${pin ? " AND email = ?" : ""}`;
  const targetParams: SqlValue[] = [user.id, sub, next.is_admin, next.proxy_role, next.proxy_revenue, name, name, ...(pin ? [next.email] : [])];
  const isTarget = `EXISTS (SELECT 1 FROM users WHERE ${target})`;
  const writes: Statement[] = [];
  const at: { link?: number; update?: number; applied?: number; rows?: number; note?: number } = {};
  // Only while it has the address the sync found it by: its owner may have changed it since. If it doesn't link, the
  // rest of the batch, which needs the account linked to them, writes nothing, and the sync reads again.
  if (link) at.link = writes.push({ sql: "UPDATE users SET external_id = ? WHERE id = ? AND external_id IS NULL AND email = ?", params: [sub, user.id, user.email] }) - 1;
  if (write) {
    // A token never brings back someone the proxy removed, even when the removal lands while it's applied. The row is
    // written only when it differs, so the answer's `changed` says what this batch changed.
    at.update =
      writes.push({
        sql: `UPDATE users SET name = COALESCE(?, name), is_admin = ?, proxy_role = ?, proxy_revenue = ?
              WHERE id = ? AND external_id = ?${source === "token" ? " AND (proxy_role IS NULL OR proxy_role <> 'removed')" : ""}${pin ? " AND email = ?" : ""}
              AND (is_admin <> ? OR proxy_role IS NULL OR proxy_role <> ? OR proxy_revenue <> ? OR (CAST(? AS TEXT) IS NOT NULL AND (name IS NULL OR name <> ?)))`,
        params: [name, next.is_admin, next.proxy_role, next.proxy_revenue, user.id, sub, ...(pin ? [next.email] : []), next.is_admin, next.proxy_role, next.proxy_revenue, name, name],
      }) - 1;
  }
  // Changes nothing: matches when the account is as this call leaves it, written now or before.
  if (final) at.applied = writes.push({ sql: `UPDATE users SET email = email WHERE ${target}`, params: targetParams }) - 1;
  if (cleanup) {
    // Only while the account is an admin, and when the batch writes values, only once the account is as it leaves it:
    // a write that another request beat must not drop rows for an account that stays as it was.
    at.rows =
      writes.push({
        sql: `DELETE FROM site_members WHERE user_id = ? AND role <> 'owner' AND ${final ? isTarget : "EXISTS (SELECT 1 FROM users WHERE id = ? AND is_admin = 1)"}`,
        params: [user.id, ...(final ? targetParams : [user.id])],
      }) - 1;
  }
  // Only once the account is linked to them and as this call leaves it.
  if (dropNote) at.note = writes.push({ sql: `DELETE FROM proxy_removals WHERE sub = ? AND ${isTarget}`, params: [sub, ...targetParams] }) - 1;
  const before = dropNote ? [lockNote(sub)] : [];
  const raise = fence?.raise ? [fence.raise(isTarget, targetParams)] : [];
  const fenceAll = (statements: Statement[]) => statements.map((st) => guard(fence, st));
  let changes: number[];
  if (move) {
    // The address, the alerts that follow it and the rest in one transaction (see moveAccountEmail). Members see every
    // website, so the address moves in every email alert.
    const moved = await moveAccountEmail(db, user, next.email, { scope: allAlertScope, ...(fence ? { guard: fence } : {}), before: fenceAll(before), after: [...fenceAll(writes), ...raise] });
    if (!moved) return null;
    changes = moved.after;
  } else {
    const results = await db.batch([...(fence ? [fence.first] : []), ...fenceAll(before), ...fenceAll(writes), ...raise]);
    // A newer version was applied meanwhile: read again.
    if (fence && !results[0].changes) return null;
    changes = results.slice((fence ? 1 : 0) + before.length).map((r) => r.changes);
  }
  const n = (i: number | undefined) => (i === undefined ? 0 : changes[i]);
  // The account was removed or changed meanwhile: read it again (a token is refused).
  if (final && !n(at.applied)) return null;
  const changed = move || [at.link, at.update, at.rows, at.note].some((i) => n(i) > 0);
  if (write && name === null) {
    const row = await db.first<{ name: string | null }>("SELECT name FROM users WHERE id = ?", [user.id]);
    if (row) next.name = row.name;
  }
  return { ok: true, user: { ...user, ...next, external_id: sub }, changed };
}

/**
 * The writes that remove the account `who` picks (with `params`): it loses every way in. Its API keys, connected
 * assistants, sessions, memberships, password links, pending invitations and Google sign-in states are deleted, and it's
 * no longer an admin. The account's row is written only when it differs, so its changes count only then, and the rest
 * only once it is removed.
 */
function removalWrites(who: string, params: SqlValue[]): Statement[] {
  const removed = `SELECT id FROM users WHERE ${who} AND ${REMOVED}`;
  return [
    {
      sql: `UPDATE users SET proxy_role = 'removed', is_admin = 0, proxy_revenue = 0 WHERE ${who} AND (proxy_role IS NULL OR proxy_role <> 'removed' OR is_admin <> 0 OR proxy_revenue <> 0)`,
      params,
    },
    ...["api_keys", "assistants", "auth_sessions", "site_members", "password_resets"].map((table) => ({ sql: `DELETE FROM ${table} WHERE user_id IN (${removed})`, params })),
    { sql: `DELETE FROM invites WHERE created_by IN (${removed})`, params },
    { sql: `DELETE FROM google_oauth_states WHERE user_id IN (${removed})`, params },
  ];
}

/**
 * The proxy removed the person: their account stays (so names on notes and history still read), but it loses every
 * way in (removalWrites). A second removal changes nothing.
 *
 * `onlyIfNoted` (a token finishing a removal, with the sub): only while the removal note is still there when the batch
 * runs, since a sync with a role may have taken it back since the account was read. Otherwise nothing changes.
 *
 * Otherwise one batch, and only while the account is linked to them (`link`: a sync for an account no one is linked to
 * yet links it first); else nothing changes and the answer is null, to read again. `fence` (a sync with a version):
 * only unless a newer version was applied, and the version is stored once the account is removed. `force`: the sync is
 * newer than the stored version, so the removal is written even when the account as read was removed already (an older
 * send may have brought them back since). `changed` says what the batch changed.
 */
async function removeUser(
  db: Database,
  user: ProxyUserRow,
  opts: { onlyIfNoted?: string; fence?: Fence | null; force?: boolean; link?: string } = {},
): Promise<ProxyUserResult | null> {
  const { onlyIfNoted, fence = null, force = false, link } = opts;
  const already = user.proxy_role === "removed" && !user.is_admin && !user.proxy_revenue;
  if (already && !force && !link) return { ok: true, user, changed: false };
  const removed = { ...user, proxy_role: "removed", is_admin: 0, proxy_revenue: 0 };
  if (onlyIfNoted) {
    // The first statement takes the note's row, or waits for a sync deleting it to commit (then it matches nothing),
    // so on PostgreSQL the next one sees whether the note is there now; the others follow that one. A sync with a role
    // also takes the note before the account (see the lock order at the top), so the two can't deadlock.
    const writes = removalWrites("id = ?", [user.id]);
    const results = await db.batch([
      lockNote(onlyIfNoted),
      { sql: `UPDATE users SET proxy_role = 'removed', is_admin = 0, proxy_revenue = 0 WHERE id = ? AND EXISTS (SELECT 1 FROM proxy_removals WHERE sub = ?)`, params: [user.id, onlyIfNoted] },
      ...writes.slice(1),
    ]);
    if (!results[1].changes) return { ok: true, user, changed: false };
    return { ok: true, user: removed, changed: !already };
  }
  const sub = link ?? user.external_id!;
  const who = "id = ? AND external_id = ?";
  const whoParams: SqlValue[] = [user.id, sub];
  const writes: Statement[] = [
    // Only while it has the address the sync found it by (see updateUser).
    ...(link ? [{ sql: "UPDATE users SET external_id = ? WHERE id = ? AND external_id IS NULL AND email = ?", params: [link, user.id, user.email] }] : []),
    ...removalWrites(who, whoParams),
    // Changes nothing: matches when the account is linked to them, removed.
    { sql: `UPDATE users SET proxy_role = proxy_role WHERE ${who} AND ${REMOVED}`, params: whoParams },
  ];
  const results = await db.batch(fenced(fence, writes, { cond: `EXISTS (SELECT 1 FROM users WHERE ${who} AND ${REMOVED})`, params: whoParams }));
  const changes = results.slice(fence ? 1 : 0, (fence ? 1 : 0) + writes.length).map((r) => r.changes);
  if (fence && !results[0].changes) return null;
  if (!changes[changes.length - 1]) return null;
  return { ok: true, user: { ...removed, external_id: sub }, changed: changes.slice(0, -1).some((c) => c > 0) };
}

/**
 * The proxy removed someone OpenRev has no account for. Noted in proxy_removals, so a token signed before the removal
 * can't create or link their account; a later sync with a role deletes the note. Answers `user: null`, or the account
 * when a token made one meanwhile.
 *
 * One batch writes the note and removes an account a token made just before it, and with a `fence` (a sync with a
 * version) only unless a newer version was applied (else the answer is null, to read again), storing the version once
 * the note is there and no account for `sub` is left with a role. It takes the note's row before the account's, like a
 * token that finishes a removal. `force`: the sync is newer than the stored version, so it writes even when the note is
 * there already.
 *
 * A token's account can commit while the batch runs, and on PostgreSQL the token may then miss the note too. So once
 * the batch has committed, the removal looks again: it's done only when no account for `sub` has a role and its
 * version is stored. Otherwise the answer is null: the sync reads again, removes the account and stores its version.
 */
async function rememberRemoval(db: Database, sub: string, fence: Fence | null, force: boolean): Promise<ProxyUserResult | null> {
  if (!force) {
    // The note and the stored version, read together: a newer version may have been applied since the first read.
    const now = await db.first<{ noted: unknown; stored_version?: unknown }>(`SELECT ${NOTED}${fence ? `, ${STORED}` : ""}`, [sub, ...(fence ? [sub] : [])]);
    if (Number(now?.noted) === 1) {
      // Then reading again answers stale.
      if (fence && (storedVersion(now?.stored_version) ?? 0) > fence.version) return null;
      return { ok: true, user: null, changed: false };
    }
  }
  // The note is there and no account for them is left with a role.
  const done = "EXISTS (SELECT 1 FROM proxy_removals WHERE sub = ?) AND NOT EXISTS (SELECT 1 FROM users WHERE external_id = ? AND (proxy_role IS NULL OR proxy_role <> 'removed'))";
  const writes: Statement[] = [
    fence
      ? { sql: `INSERT INTO proxy_removals (sub, removed_at) SELECT ?, CAST(? AS BIGINT) WHERE ${fence.check} ON CONFLICT (sub) DO NOTHING`, params: [sub, Date.now(), ...fence.params] }
      : { sql: "INSERT INTO proxy_removals (sub, removed_at) VALUES (?, CAST(? AS BIGINT)) ON CONFLICT (sub) DO NOTHING", params: [sub, Date.now()] },
    ...[
      // The insert takes no row when the note was there already: this does, before the account (see the top).
      lockNote(sub),
      // A token may have made their account just before the note: then it's removed like any other.
      ...removalWrites("external_id = ?", [sub]),
      // Changes nothing: matches when the removal is in place.
      { sql: `UPDATE proxy_removals SET removed_at = removed_at WHERE sub = ? AND ${done}`, params: [sub, sub, sub] },
    ].map((st) => guard(fence, st)),
  ];
  const raise = fence?.raise ? [fence.raise(done, [sub, sub])] : [];
  const results = await db.batch([...(fence ? [fence.first] : []), ...writes, ...raise]);
  const changes = results.slice(fence ? 1 : 0, (fence ? 1 : 0) + writes.length).map((r) => r.changes);
  if (fence && !results[0].changes) return null;
  // A token's account the batch missed: read again, to remove it (and store the version).
  if (!changes[changes.length - 1]) return null;
  // Committed: look again, with the stored version.
  const now = await db.first<{ done: unknown; stored_version?: unknown }>(
    `SELECT CASE WHEN ${done} THEN 1 ELSE 0 END AS done${fence ? `, ${STORED}` : ""}`,
    [sub, sub, ...(fence ? [sub] : [])],
  );
  const raised = raise.length > 0 && results[results.length - 1].changes > 0;
  const stored = storedVersion(now?.stored_version);
  // Unless a newer version was applied since this batch stored its own: that sync's write decides now.
  if (!(raised && stored !== null && stored > fence!.version)) {
    if (Number(now?.done) !== 1) return null;
    // The version write found an account with a role (it changed nothing), or this version was stored already.
    if (raise.length && !raised && stored !== fence!.version) return null;
  }
  // The batch removed an account a token made: the answer shows it.
  const removed = changes[2] ? await db.first<ProxyUserRow>(`SELECT ${COLUMNS} FROM users WHERE external_id = ?`, [sub]) : null;
  return { ok: true, user: removed && normalize(removed), changed: changes.filter((_, i) => i !== 1 && i !== changes.length - 1).some((c) => c > 0) };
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

/** The address of an account whose person was forgotten. It isn't an email address, so nobody can have it. */
const forgottenEmail = (userId: string) => `removed:${userId}`;

/**
 * Erases what still names a person the proxy removed: their name and address on the account, their address in email
 * alerts (one with no one left is turned off) and in invitations, and the Google connections they made, which are
 * revoked at Google. The account's row stays, linked to their `sub`, for the records that point at it. The address is
 * free again for another person.
 *
 * Only while they're removed, and only for the address read here, both checked in the same transaction: a sync with a
 * role that lands first keeps everything, and an address that changed meanwhile is read again. Erasing twice changes
 * nothing. Returns the account as it is now, or null when there's none; `changed` also when they were let in again right
 * after the erasing.
 */
export async function forgetProxyUser(rt: Runtime, sub: string, fetchFn: typeof fetch = fetch): Promise<{ user: ProxyUserRow; changed: boolean } | null> {
  const read = async () => {
    const row = await rt.db.first<ProxyUserRow>(`SELECT ${COLUMNS} FROM users WHERE external_id = ?`, [sub]);
    return row && normalize(row);
  };
  let user = await read();
  let changed = false;
  for (let attempt = 0; user?.proxy_role === "removed" && (user.email !== forgottenEmail(user.id) || user.name !== null); attempt++) {
    if (attempt === 3) throw new Error("The account kept changing while it was being erased");
    const erased = await removeWithAlerts(
      rt.db,
      user.id,
      allAlertScope,
      [
        { sql: "DELETE FROM invites WHERE LOWER(email) = ?", params: [user.email] },
        // Last: the rest of the transaction depends on the address the account has while it runs.
        { sql: "UPDATE users SET email = ?, name = NULL WHERE id = ?", params: [forgottenEmail(user.id), user.id] },
      ],
      { check: `${REMOVED} AND email = ?`, params: [user.email] },
    );
    if (erased) changed = true;
    user = await read();
  }
  if (user?.proxy_role !== "removed") return user && { user, changed };
  const connections = await rt.db.all<{ site_id: string; purpose: string }>("SELECT site_id, purpose FROM google_connections WHERE created_by = ?", [user.id]);
  for (const { site_id, purpose } of connections) {
    if (isGooglePurpose(purpose) && (await disconnectGoogle(rt, site_id, purpose, fetchFn, { createdBy: user.id }))) changed = true;
  }
  return { user, changed };
}

/** The signed-in user for a verified token, or null (the proxy removed them, or their email is another person's). */
export async function userFromProxyIdentity(db: Database, identity: ProxyIdentity): Promise<AuthUser | null> {
  const result = await applyProxyUser(db, identity, "token");
  if (!result.ok || !result.user) return null;
  const { id, email, name, is_admin } = result.user;
  return { id, email, name, is_admin };
}
