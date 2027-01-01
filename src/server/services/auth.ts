import { readRights, storedRights, type PhoneRight } from "../../shared/phone-rights";
import type { Database } from "../db/types";
import type { AppConfig, AuthUser } from "../context";
import { hashPassword, sha256Hex, verifyPassword } from "../lib/crypto";
import { randomToken, uuid } from "../lib/ids";
import { getInstanceValue } from "./instance";

export const SESSION_COOKIE = "openrev_auth";
export const SESSION_TTL = 30 * 24 * 60 * 60 * 1000;

/**
 * The `password_hash` of an account that has no password yet, like the owner created by POST /api/setup/owner: they
 * set one with a set-password link. The column can't be NULL; an empty string never matches, because verifyPassword
 * only accepts the `pbkdf2$...` format.
 */
export const NO_PASSWORD = "";

export async function userCount(db: Database): Promise<number> {
  const row = await db.first<{ c: number }>("SELECT COUNT(*) AS c FROM users");
  return Number(row?.c ?? 0);
}

/**
 * Whether sign-up is open. The first account can always sign up, except with PROVISIONING_SECRET: that instance's
 * first account comes from POST /api/setup/owner, so nobody can claim it first.
 */
export async function signupEnabled(db: Database, config: Pick<AppConfig, "disableSignup" | "provisioningSecret">): Promise<boolean> {
  if ((await userCount(db)) === 0) return !config.provisioningSecret;
  if (config.disableSignup) return false;
  return (await getInstanceValue(db, "signup_enabled")) === "true";
}

export async function createUser(
  db: Database,
  input: { email: string; password: string; name?: string | null; isAdmin?: boolean },
): Promise<AuthUser> {
  const id = uuid();
  const email = input.email.trim().toLowerCase();
  const hash = await hashPassword(input.password);
  await db.run("INSERT INTO users (id, email, name, password_hash, is_admin, created_at) VALUES (?, ?, ?, ?, ?, ?)", [
    id,
    email,
    input.name?.trim() || null,
    hash,
    input.isAdmin ? 1 : 0,
    Date.now(),
  ]);
  return { id, email, name: input.name?.trim() || null, is_admin: input.isAdmin ? 1 : 0 };
}

export async function authenticate(db: Database, email: string, password: string): Promise<AuthUser | null> {
  const row = await db.first<AuthUser & { password_hash: string }>(
    "SELECT id, email, name, is_admin, password_hash FROM users WHERE email = ?",
    [email.trim().toLowerCase()],
  );
  if (!row || row.password_hash === NO_PASSWORD) {
    // Takes as long as a wrong password, so the answer doesn't tell which emails have an account (or a password).
    await hashPassword(password);
    return null;
  }
  if (!(await verifyPassword(password, row.password_hash))) return null;
  return { id: row.id, email: row.email, name: row.name, is_admin: Number(row.is_admin) };
}

export async function createSession(db: Database, userId: string): Promise<string> {
  const token = randomToken(32);
  const now = Date.now();
  await db.run("INSERT INTO auth_sessions (id, user_id, expires_at, created_at) VALUES (?, ?, ?, ?)", [
    await sha256Hex(token),
    userId,
    now + SESSION_TTL,
    now,
  ]);
  return token;
}

export async function userFromSession(db: Database, token: string): Promise<AuthUser | null> {
  if (!token || token.length > 128) return null;
  const row = await db.first<AuthUser & { expires_at: number }>(
    `SELECT u.id, u.email, u.name, u.is_admin, s.expires_at FROM auth_sessions s JOIN users u ON u.id = s.user_id WHERE s.id = ?`,
    [await sha256Hex(token)],
  );
  if (!row || Number(row.expires_at) < Date.now()) return null;
  return { id: row.id, email: row.email, name: row.name, is_admin: Number(row.is_admin) };
}

export async function deleteSession(db: Database, token: string) {
  await db.run("DELETE FROM auth_sessions WHERE id = ?", [await sha256Hex(token)]);
}

// ---------------------------------------------------------------------------
// API keys: `or_...` (website key) and `ort_...` (account token)
// ---------------------------------------------------------------------------

export async function createApiKey(db: Database, input: { userId: string; siteId: string | null; name: string }) {
  const prefix = input.siteId ? "or_" : "ort_";
  const key = prefix + randomToken(24);
  const id = uuid();
  await db.run(
    "INSERT INTO api_keys (id, key_hash, prefix, name, user_id, site_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
    [id, await sha256Hex(key), key.slice(0, prefix.length + 6), input.name.slice(0, 100), input.userId, input.siteId, Date.now()],
  );
  return { id, key };
}

export async function verifyApiKey(db: Database, key: string) {
  if (!/^ort?_[a-f0-9]{48}$/.test(key)) return null;
  const row = await db.first<{ id: string; user_id: string; site_id: string | null; last_used_at: number | null; proxy_role: string | null; rights: string | null }>(
    "SELECT k.id, k.user_id, k.site_id, k.last_used_at, k.rights, u.proxy_role FROM api_keys k LEFT JOIN users u ON u.id = k.user_id WHERE k.key_hash = ?",
    [await sha256Hex(key)],
  );
  // Keys of someone a sign-in proxy removed stop working, even one created in the moment before the removal.
  if (!row || row.proxy_role === "removed") return null;
  const now = Date.now();
  if (!row.last_used_at || now - Number(row.last_used_at) > 60_000) {
    await db.run("UPDATE api_keys SET last_used_at = ? WHERE id = ?", [now, row.id]).catch(() => {});
  }
  return { id: row.id, userId: row.user_id, siteId: row.site_id, rights: readRights(row.rights) };
}

// ---------------------------------------------------------------------------
// Pairing: signs a phone in with a QR code or link from the dashboard, without typing a token
// ---------------------------------------------------------------------------

/** How long a pairing code works. */
export const PAIRING_TTL = 10 * 60 * 1000;

/**
 * A pairing is an account token that doesn't exist yet: a row in api_keys whose key_hash is "pair:" and the hash of a
 * one-time code. No key hashes to that, so it can't sign anything in until the code is exchanged for a real token.
 */
const PAIRING = "pair:";
/** Leaves pairings that are still waiting out of a list of tokens. */
export const NOT_A_PAIRING = `key_hash NOT LIKE '${PAIRING}%'`;

/**
 * Creates a one-time code that `claimPairing` exchanges for an account token. A new code replaces the last one. `rights`: what
 * the phone may do beyond reading reports. No other key ever gets one.
 */
export async function createPairing(db: Database, userId: string, rights: PhoneRight[] = []): Promise<{ id: string; code: string; expiresIn: number }> {
  // The token keeps this id once a phone has it, so whoever shows the code can tell it from other new tokens.
  const id = uuid();
  const code = randomToken(20);
  const now = Date.now();
  await db.batch([
    // Changes nothing, but holds the user's row: two codes asked for at the same moment replace each other in turn.
    { sql: "UPDATE users SET name = name WHERE id = ?", params: [userId] },
    { sql: `DELETE FROM api_keys WHERE user_id = ? AND key_hash LIKE '${PAIRING}%'`, params: [userId] },
    {
      sql: "INSERT INTO api_keys (id, key_hash, prefix, name, user_id, site_id, created_at, rights) VALUES (?, ?, ?, ?, ?, NULL, ?, ?)",
      params: [id, PAIRING + (await sha256Hex(code)), "ort_", "Waiting for a phone", userId, now, storedRights(rights)],
    },
  ]);
  return { id, code, expiresIn: PAIRING_TTL };
}

/** Exchanges a pairing code for a new account token named after the device. Null when it's wrong, used or expired. */
export async function claimPairing(db: Database, code: unknown, device: string | null): Promise<{ token: string; rights: PhoneRight[] } | null> {
  if (typeof code !== "string" || !/^[a-f0-9]{40}$/.test(code)) return null;
  const key = "ort_" + randomToken(24);
  const now = Date.now();
  // The update is the claim: only one request can find the code's row, so a code works once.
  const { changes } = await db.run("UPDATE api_keys SET key_hash = ?, prefix = ?, name = ?, created_at = ? WHERE key_hash = ? AND created_at > ?", [
    await sha256Hex(key),
    key.slice(0, 10),
    (device?.trim() || "Phone").slice(0, 100),
    now,
    PAIRING + (await sha256Hex(code)),
    now - PAIRING_TTL,
  ]);
  if (!changes) return null;
  const row = await db.first<{ rights: string | null }>("SELECT rights FROM api_keys WHERE key_hash = ?", [await sha256Hex(key)]);
  return { token: key, rights: readRights(row?.rights) };
}
