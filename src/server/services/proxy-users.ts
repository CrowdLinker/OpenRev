/**
 * Local users for trusted proxy sign-in (lib/proxy-auth.ts). Each person the proxy signs in has one local user, found
 * by the proxy's id for them (`external_id`), linked by email the first time, or created. Their role and revenue
 * follow the proxy: owners and admins of the proxy are instance admins, members are viewers of every website unless a
 * site_members row says otherwise. A request whose claims match the stored user writes nothing.
 */
import type { AuthUser } from "../context";
import type { Database, Statement } from "../db/types";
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
}

export type ProxyUserResult =
  | { ok: true; user: ProxyUserRow | null; changed: boolean }
  /** `conflict`: the email belongs to an account linked to another `sub`. `removed`: a token for someone the proxy removed. */
  | { ok: false; reason: "conflict" | "removed" };

const COLUMNS = "id, email, name, is_admin, external_id, proxy_role, proxy_revenue";
/** For a `users` row: 1 when a site_members row gives them less than owner somewhere. */
const HAS_LESSER_ROWS = "CASE WHEN EXISTS (SELECT 1 FROM site_members m WHERE m.user_id = users.id AND m.role <> 'owner') THEN 1 ELSE 0 END AS lesser";
/** True unless the proxy removed `sub` before they had an account here (the one parameter is `sub`). */
const NOT_REMOVED = "NOT EXISTS (SELECT 1 FROM proxy_removals WHERE sub = ?)";
/** 1 when proxy_removals has a note for `sub` (the one parameter is `sub`). */
const NOTED = "CASE WHEN EXISTS (SELECT 1 FROM proxy_removals WHERE sub = ?) THEN 1 ELSE 0 END AS noted";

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
 *   in again).
 * - A token whose new email belongs to another account keeps the old email; a sync answers `conflict`.
 */
export async function applyProxyUser(db: Database, input: ProxyUserInput, source: "token" | "sync"): Promise<ProxyUserResult> {
  const revenue = input.revenue ? 1 : 0;
  const token = source === "token";
  // A sync with a role takes back a removal noted before they had an account (rememberRemoval).
  const forgetRemoval: Statement[] = source === "sync" && input.role !== "removed" ? [{ sql: "DELETE FROM proxy_removals WHERE sub = ?", params: [input.sub] }] : [];
  // Owners and admins of the proxy: whether rows give them less on some website (updateUser removes them).
  const lesser = input.role === "owner" || input.role === "admin" ? `, ${HAS_LESSER_ROWS}` : "";
  for (let attempt = 0; attempt < 4; attempt++) {
    const linked = await db.first<ProxyUserRow & { noted: unknown; lesser?: unknown }>(
      `SELECT ${COLUMNS}, ${NOTED}${lesser} FROM users WHERE external_id = ?`,
      [input.sub, input.sub],
    );
    if (linked) {
      const { noted, lesser: lesserRows, ...row } = linked;
      const user = normalize(row);
      if (input.role === "removed") return removeUser(db, user);
      // A note here: the removal was noted while a token linked or created this account, and that request stopped
      // before it looked again (removedMeanwhile). A token finishes the removal, unless a sync with a role took the
      // note back since the read: then it reads the account again. A sync with a role takes it back (updateUser).
      if (token && Number(noted) === 1) {
        const removed = await removeUser(db, user, input.sub);
        if (removed.ok && removed.user?.proxy_role === "removed") return { ok: false, reason: "removed" };
        continue;
      }
      if (token && user.proxy_role === "removed") return { ok: false, reason: "removed" };
      const updated = await updateUser(db, user, { ...input, email: input.email!, role: input.role }, source, Number(lesserRows) === 1, Number(noted) === 1);
      if (updated) return updated;
      continue;
    }
    // Nobody is linked yet. A token for someone the proxy removed before they had an account here gets nothing.
    if (token && (await db.first("SELECT sub FROM proxy_removals WHERE sub = ?", [input.sub]))) return { ok: false, reason: "removed" };
    const byEmail = input.email ? await db.first<ProxyUserRow>(`SELECT ${COLUMNS} FROM users WHERE email = ?`, [input.email]) : null;
    if (byEmail && byEmail.external_id === null) {
      // The account the person had before proxy sign-in, or one an admin made for them: it's theirs from now on. A
      // token doesn't link it if the removal was noted meanwhile.
      const results = await db.batch([
        ...forgetRemoval,
        { sql: `UPDATE users SET external_id = ? WHERE id = ? AND external_id IS NULL${token ? ` AND ${NOT_REMOVED}` : ""}`, params: [input.sub, byEmail.id, ...(token ? [input.sub] : [])] },
      ]);
      if (token && results[results.length - 1].changes && (await removedMeanwhile(db, input.sub))) return { ok: false, reason: "removed" };
      continue;
    }
    if (input.role === "removed") return rememberRemoval(db, input.sub);
    // Linked to someone else in the proxy: the address can't be theirs too.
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
    const results = await db.batch([
      ...forgetRemoval,
      {
        sql: `INSERT INTO users (id, email, name, password_hash, is_admin, created_at, external_id, proxy_role, proxy_revenue)
              SELECT ?, ?, ?, ?, CAST(? AS INTEGER), CAST(? AS BIGINT), ?, ?, CAST(? AS INTEGER) WHERE ${NOT_REMOVED} ON CONFLICT DO NOTHING`,
        params: [user.id, user.email, user.name, NO_PASSWORD, user.is_admin, Date.now(), user.external_id, user.proxy_role, user.proxy_revenue, input.sub],
      },
    ]);
    if (results[results.length - 1].changes) {
      if (token && (await removedMeanwhile(db, input.sub))) return { ok: false, reason: "removed" };
      return { ok: true, user, changed: true };
    }
  }
  throw new Error("The account kept changing while proxy sign-in updated it");
}

/** Applies the differences. Null when the account changed meanwhile, to read it again. */
async function updateUser(
  db: Database,
  user: ProxyUserRow,
  input: ProxyUserInput & { email: string; role: ProxyRole },
  source: "token" | "sync",
  lesserRows: boolean,
  noted: boolean,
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
      if (!(await moveAccountEmail(db, user, next.email, { scope: allAlertScope }))) return null;
      changed = true;
    }
  }
  const same = next.name === user.name && next.is_admin === user.is_admin && next.proxy_role === user.proxy_role && next.proxy_revenue === user.proxy_revenue;
  // Owners and admins of the proxy own every website. Rows that gave them less would win over that, so they go, also
  // rows from before the proxy made them admins. Only when there are some: a request that changes nothing writes nothing.
  const cleanup = next.is_admin === 1 && lesserRows;
  // A sync that finds a removal note deletes it in the same batch as the values, written even when they match: a token
  // may have finished that removal since the account was read.
  const write = !same || noted;
  if (write || cleanup) {
    const results = await db.batch([
      ...(noted ? [{ sql: "DELETE FROM proxy_removals WHERE sub = ?", params: [input.sub] }] : []),
      ...(!write
        ? []
        : [
            {
              // A token never brings back someone the proxy removed, even when the removal lands while it's applied.
              sql: `UPDATE users SET name = ?, is_admin = ?, proxy_role = ?, proxy_revenue = ? WHERE id = ?${source === "token" ? " AND (proxy_role IS NULL OR proxy_role <> 'removed')" : ""}`,
              params: [next.name, next.is_admin, next.proxy_role, next.proxy_revenue, user.id],
            },
          ]),
      ...(cleanup ? [{ sql: "DELETE FROM site_members WHERE user_id = ? AND role <> 'owner'", params: [user.id] }] : []),
    ]);
    // Removed meanwhile: read it again, which refuses the token.
    if (write && !results[noted ? 1 : 0].changes) return null;
    changed = true;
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
 */
async function removeUser(db: Database, user: ProxyUserRow, onlyIfNoted?: string): Promise<ProxyUserResult> {
  if (user.proxy_role === "removed" && !user.is_admin && !user.proxy_revenue) return { ok: true, user, changed: false };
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
      : statements,
  );
  if (onlyIfNoted && !results[1].changes) return { ok: true, user, changed: false };
  return { ok: true, user: { ...user, proxy_role: "removed", is_admin: 0, proxy_revenue: 0 }, changed: true };
}

/**
 * The proxy removed someone OpenRev has no account for. Noted in proxy_removals, so a token signed before the removal
 * can't create or link their account; a later sync with a role deletes the note. Answers `user: null`.
 */
async function rememberRemoval(db: Database, sub: string): Promise<ProxyUserResult> {
  if (await db.first("SELECT sub FROM proxy_removals WHERE sub = ?", [sub])) return { ok: true, user: null, changed: false };
  await db.run("INSERT INTO proxy_removals (sub, removed_at) VALUES (?, CAST(? AS BIGINT)) ON CONFLICT (sub) DO NOTHING", [sub, Date.now()]);
  // A token may have created their account just before the note: then it's removed like any other.
  const linked = await db.first<ProxyUserRow>(`SELECT ${COLUMNS} FROM users WHERE external_id = ?`, [sub]);
  if (linked) return removeUser(db, normalize(linked));
  return { ok: true, user: null, changed: true };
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
  const removed = await removeUser(db, normalize(linked), sub);
  return removed.ok && removed.user?.proxy_role === "removed";
}

/** The signed-in user for a verified token, or null (the proxy removed them, or their email is another person's). */
export async function userFromProxyIdentity(db: Database, identity: ProxyIdentity): Promise<AuthUser | null> {
  const result = await applyProxyUser(db, identity, "token");
  if (!result.ok || !result.user) return null;
  const { id, email, name, is_admin } = result.user;
  return { id, email, name, is_admin };
}
