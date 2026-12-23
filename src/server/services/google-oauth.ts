import type { AuthUser, Runtime } from "../context";
import type { Database } from "../db/types";
import { decryptString, encryptString, sha256Hex } from "../lib/crypto";
import { authorizeUrl, exchangeCode, GOOGLE_SCOPES, GoogleError, oauthClient, pkcePair, revokeToken, type GoogleCredentials } from "../lib/google";
import { randomToken } from "../lib/ids";
import { getSecret } from "./instance";
import { getMembership, getSite, roleAtLeast } from "./sites";

/**
 * "Connect with Google": a site admin signs in with Google for one purpose (importing GA4 history, or Search Console),
 * and OpenRev keeps the refresh token, encrypted, as that website's connection for the purpose.
 *
 * The sign-in is the authorization code flow with PKCE. Its `state` is a random value whose SHA-256 is stored with the
 * user, website and purpose that started it and the (encrypted) PKCE verifier; it expires after 10 minutes and works
 * once. Tokens never reach the browser: the callback redirects to a fixed dashboard page with a status code.
 */

export const GOOGLE_PURPOSES = ["ga4", "search-console", "google-ads"] as const;
export type GooglePurpose = (typeof GOOGLE_PURPOSES)[number];
export const isGooglePurpose = (v: unknown): v is GooglePurpose => (GOOGLE_PURPOSES as readonly unknown[]).includes(v);

const STATE_TTL = 10 * 60_000;
/** Sign-ins a user can have under way at once. */
const MAX_PENDING = 10;

/**
 * Why a sign-in didn't complete, sent back to the dashboard as `google_error` (the dashboard has the messages, so the
 * address can't carry text of someone else's choosing).
 */
export type OAuthErrorCode = "state" | "expired" | "forbidden" | "denied" | "scope" | "exchange" | "client" | "not_configured";

export class GoogleOAuthError extends Error {}

/** The dashboard page each purpose is set up on. The callback only ever redirects to these. */
export function returnPath(siteId: string, purpose: GooglePurpose): string {
  return `/sites/${encodeURIComponent(siteId)}/settings/${purpose === "search-console" ? "general" : "data"}`;
}

/**
 * Whether `user` may connect or disconnect Google for the website: its admins and owners, as in `siteForUser`. An ad
 * account is about costs, so it also takes seeing revenue.
 */
async function mayConnect(db: Database, siteId: string, purpose: GooglePurpose, user: Pick<AuthUser, "id" | "is_admin">): Promise<boolean> {
  if (!(await getSite(db, siteId))) return false;
  const member = (await getMembership(db, siteId, user.id)) ?? (user.is_admin ? { role: "owner" as const, canSeeRevenue: true } : null);
  return !!member && roleAtLeast(member.role, "admin") && (purpose !== "google-ads" || member.canSeeRevenue);
}

/** Starts a sign-in and returns Google's consent page for it. `redirectUri` must be registered on the OAuth client. */
export async function startGoogleAuthorization(
  rt: Runtime,
  opts: { userId: string; siteId: string; purpose: GooglePurpose; redirectUri: string },
  now = Date.now(),
): Promise<string> {
  const client = oauthClient(rt.config);
  if (!client) throw new GoogleOAuthError("Connect with Google isn't set up on this instance: its operator needs to set GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET.");
  if (opts.purpose === "google-ads" && !rt.config.googleAds) throw new GoogleOAuthError("Connect with Google isn't set up for Google Ads on this instance. Use a service account key, or ask its operator to set GOOGLE_ADS_CONNECT.");
  await rt.db.run("DELETE FROM google_oauth_states WHERE expires_at < ?", [now]);
  const pending = await rt.db.first<{ n: number }>("SELECT COUNT(*) AS n FROM google_oauth_states WHERE user_id = ?", [opts.userId]);
  if (Number(pending?.n ?? 0) >= MAX_PENDING) throw new GoogleOAuthError("Too many Google sign-ins under way. Finish one, or try again in 10 minutes.");
  const state = randomToken(32);
  const { verifier, challenge } = await pkcePair();
  await rt.db.run("INSERT INTO google_oauth_states (id, user_id, site_id, purpose, verifier, redirect_uri, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?)", [
    await sha256Hex(state),
    opts.userId,
    opts.siteId,
    opts.purpose,
    await encryptString(await getSecret(rt), verifier),
    opts.redirectUri,
    now + STATE_TTL,
  ]);
  return authorizeUrl(client, { redirectUri: opts.redirectUri, scope: GOOGLE_SCOPES[opts.purpose], state, codeChallenge: challenge });
}

interface StateRow {
  id: string;
  user_id: string;
  site_id: string;
  purpose: string;
  verifier: string;
  redirect_uri: string;
  expires_at: number;
}

/**
 * Takes a sign-in's state out of the database. Each state works once, also when two requests bring it at the same
 * time: only the one whose DELETE removed the row gets it.
 */
async function takeState(db: Database, state: unknown): Promise<StateRow | null> {
  if (typeof state !== "string" || !/^[0-9a-f]{64}$/.test(state)) return null;
  const id = await sha256Hex(state);
  const row = await db.first<StateRow>("SELECT * FROM google_oauth_states WHERE id = ?", [id]);
  if (!row) return null;
  const { changes } = await db.run("DELETE FROM google_oauth_states WHERE id = ?", [id]);
  return changes === 1 ? row : null;
}

export interface CallbackResult {
  /** The website and purpose to go back to, once the state is known to be this user's; else null. */
  siteId: string | null;
  purpose: GooglePurpose | null;
  error: OAuthErrorCode | null;
}

/**
 * Completes a sign-in from Google's redirect: checks the state against the signed-in user, trades the code (with the
 * PKCE verifier) for tokens, and saves the refresh token as the website's connection.
 */
export async function completeGoogleAuthorization(
  rt: Runtime,
  params: { user: Pick<AuthUser, "id" | "is_admin">; state?: string; code?: string; error?: string },
  fetchFn: typeof fetch = fetch,
  now = Date.now(),
): Promise<CallbackResult> {
  const row = await takeState(rt.db, params.state);
  // An unknown or used state, or another user's, says nothing trustworthy about where to go back to.
  if (!row || row.user_id !== params.user.id || !isGooglePurpose(row.purpose)) return { siteId: null, purpose: null, error: "state" };
  const back = { siteId: row.site_id, purpose: row.purpose };
  if (Number(row.expires_at) < now) return { ...back, error: "expired" };
  if (!(await mayConnect(rt.db, row.site_id, row.purpose, params.user))) return { siteId: null, purpose: null, error: "forbidden" };
  if (params.error) return { ...back, error: params.error === "access_denied" ? "denied" : "exchange" };
  if (!params.code) return { ...back, error: "exchange" };
  const client = oauthClient(rt.config);
  if (!client) return { ...back, error: "not_configured" };

  let verifier: string;
  try {
    verifier = await decryptString(await getSecret(rt), row.verifier);
  } catch {
    return { ...back, error: "state" };
  }
  let tokens: { refreshToken: string; scopes: string[] };
  try {
    tokens = await exchangeCode(client, { code: params.code, redirectUri: row.redirect_uri, codeVerifier: verifier }, fetchFn, now);
  } catch (err) {
    // Also when Google can't be reached: the state is used up, so the user signs in again.
    console.error(`[openrev] Google sign-in for website ${row.site_id} failed: ${err instanceof Error ? err.message : String(err)}`);
    return { ...back, error: err instanceof GoogleError && err.code === "invalid_client" ? "client" : "exchange" };
  }
  // The user can untick the scope on Google's consent page. Such a token can't read anything, so it isn't kept. It
  // isn't revoked either: revoking ends the whole grant, which other connections of the same account may rely on.
  if (!tokens.scopes.includes(GOOGLE_SCOPES[row.purpose])) return { ...back, error: "scope" };

  const config: StoredConnection = { refresh_token: tokens.refreshToken, scopes: tokens.scopes };
  // Saved only if the website still exists and the user may still connect it (as in mayConnect): the exchange took time,
  // so both are checked again in the statement that saves it.
  const saved = await rt.db.run(
    `INSERT INTO google_connections (site_id, purpose, config, created_by, created_at)
     SELECT ?, ?, ?, ?, CAST(? AS BIGINT)
      WHERE EXISTS (SELECT 1 FROM sites WHERE id = ?)
        AND (EXISTS (SELECT 1 FROM site_members WHERE site_id = ? AND user_id = ? AND role IN ('owner', 'admin')${row.purpose === "google-ads" ? " AND (role = 'owner' OR can_see_revenue = 1)" : ""})
          OR (NOT EXISTS (SELECT 1 FROM site_members WHERE site_id = ? AND user_id = ?) AND EXISTS (SELECT 1 FROM users WHERE id = ? AND is_admin = 1)))
     ON CONFLICT (site_id, purpose) DO UPDATE SET config = excluded.config, created_by = excluded.created_by, created_at = excluded.created_at`,
    [
      row.site_id,
      row.purpose,
      await encryptString(await getSecret(rt), JSON.stringify(config)),
      params.user.id,
      now,
      row.site_id,
      row.site_id,
      params.user.id,
      row.site_id,
      params.user.id,
      params.user.id,
    ],
  );
  if (!saved.changes) return { siteId: null, purpose: null, error: "forbidden" };
  return { ...back, error: null };
}

/** Where the callback sends the browser: a fixed dashboard page, with `google` (the purpose) and `google_error`. */
export function callbackRedirect(result: CallbackResult): string {
  if (!result.siteId || !result.purpose) return `/?google_error=${result.error ?? "state"}`;
  const q = new URLSearchParams({ google: result.purpose });
  if (result.error) q.set("google_error", result.error);
  return `${returnPath(result.siteId, result.purpose)}?${q}`;
}

// ---------------------------------------------------------------------------
// Connections
// ---------------------------------------------------------------------------

interface ConnectionRow {
  site_id: string;
  purpose: GooglePurpose;
  config: string;
  created_by: string | null;
  created_at: number;
}

/** What `google_connections.config` holds, encrypted. */
interface StoredConnection {
  refresh_token: string;
  scopes: string[];
}

async function getConnection(db: Database, siteId: string, purpose: GooglePurpose): Promise<ConnectionRow | null> {
  return db.first<ConnectionRow>("SELECT * FROM google_connections WHERE site_id = ? AND purpose = ?", [siteId, purpose]);
}

async function readConnection(rt: Runtime, row: ConnectionRow): Promise<StoredConnection | null> {
  try {
    const stored = JSON.parse(await decryptString(await getSecret(rt), row.config)) as StoredConnection;
    return typeof stored?.refresh_token === "string" ? stored : null;
  } catch {
    return null;
  }
}

/**
 * The credentials of a website's Google connection for `purpose`, or null when it has none. Throws a GoogleError when
 * the connection can't be used: the instance lost its OAuth client, or OPENREV_SECRET changed.
 */
export async function googleOAuthCredentials(rt: Runtime, siteId: string, purpose: GooglePurpose): Promise<GoogleCredentials | null> {
  const row = await getConnection(rt.db, siteId, purpose);
  if (!row) return null;
  const client = oauthClient(rt.config);
  if (!client) {
    throw new GoogleError(
      "Connect with Google is no longer set up on this OpenRev instance. Its operator can set it up again, or you can use a service account key.",
      0,
      "invalid_client",
    );
  }
  const stored = await readConnection(rt, row);
  if (!stored) throw new GoogleError("The saved Google connection can't be read (OPENREV_SECRET changed). Connect with Google again.", 0, "invalid_grant");
  return { type: "oauth", client, refreshToken: stored.refresh_token };
}

/** A website's connections as the dashboard sees them: who connected and when, never a token. */
export async function publicGoogleConnections(db: Database, siteId: string) {
  const rows = await db.all<{ purpose: string; created_at: number; email: string | null }>(
    "SELECT g.purpose, g.created_at, u.email FROM google_connections g LEFT JOIN users u ON u.id = g.created_by WHERE g.site_id = ?",
    [siteId],
  );
  const out: Record<GooglePurpose, { connected_by: string | null; created_at: number } | null> = { ga4: null, "search-console": null, "google-ads": null };
  for (const r of rows) if (isGooglePurpose(r.purpose)) out[r.purpose] = { connected_by: r.email, created_at: Number(r.created_at) };
  return out;
}

/**
 * Revokes a website's connection at Google, best effort, then deletes it. Returns false when there was none.
 * Google may end the account's whole grant to the OAuth client, so other connections made with the same Google account
 * on this instance can stop working too: they then say to connect again. With `revoke: false` (cancelling the property
 * choice right after signing in) it's only deleted, so those other connections aren't affected. With `createdBy`, only
 * a connection that person made: one another person has replaced it with stays.
 */
export async function disconnectGoogle(
  rt: Runtime,
  siteId: string,
  purpose: GooglePurpose,
  fetchFn: typeof fetch = fetch,
  options: { revoke?: boolean; createdBy?: string } = {},
): Promise<boolean> {
  const row = await getConnection(rt.db, siteId, purpose);
  if (!row || (options.createdBy && row.created_by !== options.createdBy)) return false;
  const stored = options.revoke === false ? null : await readConnection(rt, row);
  if (stored && !(await revokeToken(stored.refresh_token, oauthClient(rt.config), fetchFn))) console.warn(`[openrev] Google didn't confirm revoking the ${purpose} connection of website ${siteId}`);
  // Only the connection that was revoked: one saved meanwhile (a new sign-in) stays.
  await rt.db.run("DELETE FROM google_connections WHERE site_id = ? AND purpose = ? AND config = ?", [siteId, purpose, row.config]);
  return true;
}
