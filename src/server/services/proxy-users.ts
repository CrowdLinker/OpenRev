/**
 * Local users for trusted proxy sign-in (lib/proxy-auth.ts). Each person the proxy signs in has one local user, found
 * by the proxy's id for them (`external_id`), linked by email the first time, or created. Their role and revenue
 * follow the proxy: owners and admins of the proxy are instance admins, members are viewers of every website unless a
 * site_members row says otherwise. A request whose claims match the stored user writes nothing.
 */
import type { AuthUser } from "../context";
import type { Database } from "../db/types";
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
 *   a few seconds, so a token signed just before the removal can still arrive after it.
 * - A token whose new email belongs to another account keeps the old email; a sync answers `conflict`.
 */
export async function applyProxyUser(db: Database, input: ProxyUserInput, source: "token" | "sync"): Promise<ProxyUserResult> {
  const revenue = input.revenue ? 1 : 0;
  for (let attempt = 0; attempt < 4; attempt++) {
    const linked = await db.first<ProxyUserRow>(`SELECT ${COLUMNS} FROM users WHERE external_id = ?`, [input.sub]);
    if (linked) {
      const user = normalize(linked);
      if (input.role === "removed") return removeUser(db, user);
      if (source === "token" && user.proxy_role === "removed") return { ok: false, reason: "removed" };
      const updated = await updateUser(db, user, { ...input, email: input.email!, role: input.role }, source);
      if (updated) return updated;
      continue;
    }
    if (!input.email) return { ok: true, user: null, changed: false };
    const byEmail = await db.first<ProxyUserRow>(`SELECT ${COLUMNS} FROM users WHERE email = ?`, [input.email]);
    if (byEmail) {
      // Linked to someone else in the proxy: the address can't be theirs too (and a removal leaves that account alone).
      if (byEmail.external_id !== null) return input.role === "removed" ? { ok: true, user: null, changed: false } : { ok: false, reason: "conflict" };
      // The account the person had before proxy sign-in, or one an admin made for them: it's theirs from now on.
      await db.run("UPDATE users SET external_id = ? WHERE id = ? AND external_id IS NULL", [input.sub, byEmail.id]);
      continue;
    }
    // Nobody yet. A person the proxy removed before they ever signed in has nothing here to remove.
    if (input.role === "removed") return { ok: true, user: null, changed: false };
    const user: ProxyUserRow = {
      id: uuid(),
      email: input.email,
      name: input.name ?? null,
      is_admin: input.role === "member" ? 0 : 1,
      external_id: input.sub,
      proxy_role: input.role,
      proxy_revenue: revenue,
    };
    // No password: they sign in through the proxy only. Another request may create them at the same moment.
    const { changes } = await db.run(
      `INSERT INTO users (id, email, name, password_hash, is_admin, created_at, external_id, proxy_role, proxy_revenue)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING`,
      [user.id, user.email, user.name, NO_PASSWORD, user.is_admin, Date.now(), user.external_id, user.proxy_role, user.proxy_revenue],
    );
    if (changes) return { ok: true, user, changed: true };
  }
  throw new Error("The account kept changing while proxy sign-in updated it");
}

/** Applies the differences. Null when the account changed meanwhile, to read it again. */
async function updateUser(
  db: Database,
  user: ProxyUserRow,
  input: ProxyUserInput & { email: string; role: ProxyRole },
  source: "token" | "sync",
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
  if (!same) {
    await db.batch([
      { sql: "UPDATE users SET name = ?, is_admin = ?, proxy_role = ?, proxy_revenue = ? WHERE id = ?", params: [next.name, next.is_admin, next.proxy_role, next.proxy_revenue, user.id] },
      // Owners and admins of the proxy own every website. Rows that gave them less would win over that, so they go.
      ...(next.is_admin && !user.is_admin ? [{ sql: "DELETE FROM site_members WHERE user_id = ? AND role <> 'owner'", params: [user.id] }] : []),
    ]);
    changed = true;
  }
  return { ok: true, user: { ...user, ...next }, changed };
}

/**
 * The proxy removed the person: their account stays (so names on notes and history still read), but it loses every
 * way in. Its API keys, sessions, memberships, password links, pending invitations and Google sign-in states are
 * deleted, and it's no longer an admin. A second removal changes nothing.
 */
async function removeUser(db: Database, user: ProxyUserRow): Promise<ProxyUserResult> {
  if (user.proxy_role === "removed" && !user.is_admin && !user.proxy_revenue) return { ok: true, user, changed: false };
  await db.batch([
    { sql: "UPDATE users SET proxy_role = 'removed', is_admin = 0, proxy_revenue = 0 WHERE id = ?", params: [user.id] },
    { sql: "DELETE FROM api_keys WHERE user_id = ?", params: [user.id] },
    { sql: "DELETE FROM auth_sessions WHERE user_id = ?", params: [user.id] },
    { sql: "DELETE FROM site_members WHERE user_id = ?", params: [user.id] },
    { sql: "DELETE FROM password_resets WHERE user_id = ?", params: [user.id] },
    { sql: "DELETE FROM invites WHERE created_by = ?", params: [user.id] },
    { sql: "DELETE FROM google_oauth_states WHERE user_id = ?", params: [user.id] },
  ]);
  return { ok: true, user: { ...user, proxy_role: "removed", is_admin: 0, proxy_revenue: 0 }, changed: true };
}

/** The signed-in user for a verified token, or null (the proxy removed them, or their email is another person's). */
export async function userFromProxyIdentity(db: Database, identity: ProxyIdentity): Promise<AuthUser | null> {
  const result = await applyProxyUser(db, identity, "token");
  if (!result.ok || !result.user) return null;
  const { id, email, name, is_admin } = result.user;
  return { id, email, name, is_admin };
}
