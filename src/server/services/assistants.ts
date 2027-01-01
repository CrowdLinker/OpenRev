import type { ApiKeyAuth, Runtime } from "../context";
import type { Database, Statement } from "../db/types";
import { appFromDocument, documentUrl, isLoopback, OAuthError, READ, PEOPLE, ANSWERS, EXTRAS, TESTS, redirectAllowed, sameResource, verifierMatches, type AppDetails } from "../lib/assistants";
import { sha256Hex } from "../lib/crypto";
import { randomToken, uuid } from "../lib/ids";
import { proxyAuthEnabled } from "../lib/proxy-auth";
import type { TestLimits } from "../lib/test-limits";
import { stopProgramTests } from "./tests";
import { proxySitesFor, roleAtLeast, seesRevenue, type Role } from "./sites";

/**
 * Assistants (ChatGPT, Claude...) that people connect to the MCP server by signing in. The app sends the person to the
 * consent page; when they allow it, it gets a one-time code, exchanges it for an access token and a refresh token, and
 * calls /mcp with the access token. Rules without storage are in lib/assistants.ts.
 *
 * A connection acts as the person who made it, within what they allowed. Both are read on every call, so losing a
 * website, revenue or the account takes effect at once. Tokens only count while their row in `assistants` is there and
 * not marked as ended: deleting that one row disconnects the assistant, and the daily clean-up removes what's left.
 */

const MINUTE = 60_000;
const DAY = 86_400_000;

/** How long an app has to exchange its code. It does so right after the person comes back to it. */
export const CODE_TTL = 2 * MINUTE;
export const ACCESS_TTL = 60 * MINUTE;
/** A connection nobody uses for this long ends: each refresh starts it again. */
export const REFRESH_TTL = 90 * DAY;
/**
 * A refresh token works once. For this long after, it still gives new tokens, so an app that lost the answer or that
 * refreshes from two servers at once isn't cut off, as long as it then goes on with one of the answers (refreshTokens).
 * Later, using it again ends the connection.
 */
export const REFRESH_SLACK = 30_000;
/** How often it does so before it's refused. */
export const MAX_REUSES = 5;
/** How often a connection gets new tokens in 15 minutes. Each stays stored until it expires. An app needs one an hour. */
export const MAX_REFRESHES = 60;
/** How long the person's list shows a connection that OpenRev ended because someone may have copied its tokens. */
const ENDED_KEPT = 30 * DAY;
/** How long an app's description is used before it's read again. */
const DOCUMENT_TTL = 5 * MINUTE;
const MAX_DOCUMENT = 20_000;
/** Apps can register without anyone signed in, so the number that nobody has allowed yet is limited. */
export const MAX_UNUSED_APPS = 1000;
/** A new app is kept at least this long, even beyond that number: its person may still be signing in. */
export const NEW_APP_KEPT = 15 * MINUTE;
/** How many apps are kept per person that they opened the consent page of, but never allowed. */
export const MAX_OPENED_APPS = 50;
const UNUSED_APP_KEPT = 7 * DAY;
/** Apps keep the ID they registered with, so it stays valid long after the last connection is gone. */
const USED_APP_KEPT = 180 * DAY;

const EXPIRED = "This sign-in has expired or was already used. Connect again.";

// ---------------------------------------------------------------------------
// Apps
// ---------------------------------------------------------------------------

export interface App extends AppDetails {
  id: string;
  /** The site that describes the app and gets the answer, when its client ID is an address there. */
  site: string | null;
}

/** Stores an app that registers itself, and returns its client ID. */
export async function registerApp(db: Database, app: AppDetails, now = Date.now()): Promise<string> {
  // Not the ones whose consent page someone opened: those have their own limit (opened).
  const UNUSED = "used_at IS NULL AND opened_at IS NULL";
  const unused = Number((await db.first<{ n: number }>(`SELECT COUNT(*) AS n FROM assistant_clients WHERE ${UNUSED}`))?.n);
  if (unused >= MAX_UNUSED_APPS) {
    // The oldest make room. Turning new apps away instead would let anyone block everyone's connections. It says which
    // ones to keep, not how many to delete, so many registrations at once don't delete more than one would.
    const makeRoom = (keep: number, before: number) =>
      db.run(`DELETE FROM assistant_clients WHERE ${UNUSED} AND created_at < ? AND id NOT IN (SELECT id FROM assistant_clients WHERE ${UNUSED} ORDER BY created_at DESC, id LIMIT ?)`, [before, keep]);
    await makeRoom(MAX_UNUSED_APPS - 100, now - NEW_APP_KEPT);
    if (unused >= 10 * MAX_UNUSED_APPS) await makeRoom(10 * MAX_UNUSED_APPS - 100, now);
  }
  const id = `app_${randomToken(16)}`;
  await db.run("INSERT INTO assistant_clients (id, name, redirect_uris, created_at) VALUES (?, ?, ?, ?)", [id, app.name, JSON.stringify(app.redirectUris), now]);
  return id;
}

/** Reads an app's description from its client ID, an https address the app chose. */
async function readDocument(rt: Runtime, url: URL): Promise<string> {
  const unreachable = new OAuthError("invalid_client", `OpenRev couldn't read the app's description at ${url.href}. Try again in a minute.`);
  const headers = { Accept: "application/json", "User-Agent": "OpenRev" };
  try {
    if (rt.getPublic) {
      const { status, body } = await rt.getPublic(url, headers, MAX_DOCUMENT);
      if (status !== 200) throw unreachable;
      return body;
    }
    // Workers can't reach private networks. Elsewhere, plain fetch could.
    if (rt.platform !== "cloudflare") throw unreachable;
    const res = await fetch(url, { headers, redirect: "manual", signal: AbortSignal.timeout(5000) });
    if (res.status !== 200 || !res.body) throw unreachable;
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let text = "";
    for (let size = 0; ; ) {
      const { done, value } = await reader.read();
      if (done) return text + decoder.decode();
      size += value.length;
      if (size > MAX_DOCUMENT) {
        await reader.cancel();
        throw unreachable;
      }
      text += decoder.decode(value, { stream: true });
    }
  } catch {
    throw unreachable;
  }
}

/**
 * Notes who last opened the app's consent page, so new registrations don't push the app out. Of the apps a person opened
 * and never allowed, only the last few stay.
 */
async function opened(db: Database, clientId: string, userId: string, now: number) {
  await db.run("UPDATE assistant_clients SET opened_at = ?, opened_by = ? WHERE id = ? AND used_at IS NULL", [now, userId, clientId]);
  await db.run(
    `DELETE FROM assistant_clients WHERE used_at IS NULL AND opened_by = ? AND id <> ?
       AND id NOT IN (SELECT id FROM assistant_clients WHERE used_at IS NULL AND opened_by = ? ORDER BY opened_at DESC, id LIMIT ?)`,
    [userId, clientId, userId, MAX_OPENED_APPS],
  );
}

/** The app behind a client ID. Only for signed-in people: it can make OpenRev read an address the app chose. */
export async function findApp(rt: Runtime, clientId: string, userId: string, now = Date.now()): Promise<App> {
  const row = await rt.db.first<{ name: string; redirect_uris: string; fetched_at: number | null; used_at: number | null }>("SELECT name, redirect_uris, fetched_at, used_at FROM assistant_clients WHERE id = ?", [clientId]);
  const url = documentUrl(clientId);
  const known = row && (!url || now - Number(row.fetched_at) < DOCUMENT_TTL);
  if (known && !row.used_at) await opened(rt.db, clientId, userId, now);
  if (known) return { id: clientId, name: row.name, redirectUris: JSON.parse(row.redirect_uris), site: url && url.host };
  if (!url) throw new OAuthError("invalid_client", "OpenRev doesn't know this app any more. Remove the connection in the app and add it again.");
  const app = appFromDocument(clientId, await readDocument(rt, url));
  await rt.db.run(
    `INSERT INTO assistant_clients (id, name, redirect_uris, created_at, fetched_at) VALUES (?, ?, ?, ?, ?)
     ON CONFLICT (id) DO UPDATE SET name = excluded.name, redirect_uris = excluded.redirect_uris, fetched_at = excluded.fetched_at`,
    [clientId, app.name, JSON.stringify(app.redirectUris), now, now],
  );
  if (!row?.used_at) await opened(rt.db, clientId, userId, now);
  return { id: clientId, ...app, site: url.host };
}

// ---------------------------------------------------------------------------
// Connections
// ---------------------------------------------------------------------------

export interface GrantableSite {
  id: string;
  name: string;
  domain: string;
  /** Whether the person sees revenue there: a connection never sees more than they do. */
  revenue: boolean;
  /** Whether they may start tests there themselves: only then can they let an assistant do it. */
  admin: boolean;
}

/** The websites a person can let an assistant read: the ones their own account token reaches. */
export async function grantableSites(rt: Runtime, userId: string): Promise<GrantableSite[]> {
  if (proxyAuthEnabled(rt.config)) {
    const sites = await proxySitesFor(rt.db, userId, "s.id, s.name, s.domain");
    return sites.map(({ row, access }) => ({ id: String(row.id), name: String(row.name), domain: String(row.domain), revenue: access.canSeeRevenue, admin: roleAtLeast(access.role, "admin") }));
  }
  const rows = await rt.db.all<{ id: string; name: string; domain: string; role: string; can_see_revenue: number }>(
    "SELECT s.id, s.name, s.domain, m.role, m.can_see_revenue FROM sites s JOIN site_members m ON m.site_id = s.id WHERE m.user_id = ? ORDER BY s.created_at",
    [userId],
  );
  return rows.map(({ role, can_see_revenue, ...site }) => ({ ...site, revenue: seesRevenue(role, can_see_revenue), admin: roleAtLeast(role as Role, "admin") }));
}

/** How the person who allows an app is signed in: with this session token, or through the sign-in proxy. */
export type SignedInBy = { session: string } | "proxy";

/**
 * Records that a person allowed an app, and returns the one-time code the app exchanges for its tokens. Null when the
 * person was signed out meanwhile.
 *
 * Everything it depends on is read again in the same transaction, after taking the account's row, which a new password,
 * a removal from a website and a removal by the proxy take too. So each of them comes before this, and it stops here,
 * or after it, and ends the connection.
 */
export async function allowApp(
  db: Database,
  input: { userId: string; by: SignedInBy; app: App; redirectUri: string; challenge: string; resource: string; sites: Pick<GrantableSite, "id" | "revenue">[]; /** What was ticked besides READ. */ extras?: readonly string[]; /** On which of the websites it may start tests, and within which limits. */ tests?: { sites: string[]; limits: TestLimits } },
  now = Date.now(),
): Promise<string | null> {
  const { userId, by, app, redirectUri } = input;
  if (!redirectAllowed(redirectUri, app.redirectUris)) throw new OAuthError("invalid_request", "The app asked to return to an address it hasn't registered");
  const id = uuid();
  const code = `orc_${randomToken(32)}`;
  const signedIn: Statement =
    by === "proxy"
      ? { sql: "EXISTS (SELECT 1 FROM users WHERE id = ? AND (proxy_role IS NULL OR proxy_role <> 'removed'))", params: [userId] }
      : { sql: "EXISTS (SELECT 1 FROM auth_sessions WHERE id = ? AND user_id = ? AND expires_at > ?)", params: [await sha256Hex(by.session), userId, now] };
  const access =
    "EXISTS (SELECT 1 FROM site_members m WHERE m.site_id = s.id AND m.user_id = a.user_id)" +
    (by === "proxy" ? " OR EXISTS (SELECT 1 FROM users u WHERE u.id = a.user_id AND (u.is_admin = 1 OR u.proxy_role = 'member'))" : "");
  const statements: Statement[] = [
    // Changes nothing: it takes the account's row.
    { sql: "UPDATE users SET password_hash = password_hash WHERE id = ?", params: [userId] },
    {
      sql: `INSERT INTO assistants (id, user_id, client_id, name, host, scope, resource, created_at)
            SELECT ?, ?, ?, ?, ?, ?, ?, CAST(? AS BIGINT) WHERE ${signedIn.sql}`,
      params: [id, userId, app.id, app.name, isLoopback(new URL(redirectUri)) ? "" : new URL(redirectUri).host, [READ, ...EXTRAS.filter((e) => input.extras?.includes(e)), ...(input.tests?.sites.length ? [TESTS] : [])].join(" "), input.resource, now, ...(signedIn.params ?? [])],
    },
    {
      sql: "INSERT INTO assistant_codes (id, assistant_id, redirect_uri, challenge, expires_at) SELECT ?, id, ?, ?, CAST(? AS BIGINT) FROM assistants WHERE id = ?",
      params: [await sha256Hex(code), redirectUri, input.challenge, now + CODE_TTL, id],
    },
    { sql: "UPDATE assistant_clients SET used_at = ? WHERE id = ? AND EXISTS (SELECT 1 FROM assistants WHERE id = ?)", params: [now, app.id, id] },
  ];
  // D1 takes up to 100 parameters per statement.
  for (const revenue of [true, false]) {
    const ids = input.sites.filter((site) => site.revenue === revenue).map((site) => site.id);
    for (let i = 0; i < ids.length; i += 90) {
      const some = ids.slice(i, i + 90);
      statements.push({
        sql: `INSERT INTO assistant_sites (assistant_id, site_id, revenue)
              SELECT a.id, s.id, CAST(? AS INTEGER) FROM assistants a JOIN sites s ON s.id IN (${some.map(() => "?").join(", ")}) WHERE a.id = ? AND (${access})`,
        params: [revenue ? 1 : 0, ...some, id],
      });
    }
  }
  const testing = input.tests?.sites ?? [];
  for (let i = 0; i < testing.length; i += 90) {
    const some = testing.slice(i, i + 90);
    statements.push({ sql: `UPDATE assistant_sites SET tests = ? WHERE assistant_id = ? AND site_id IN (${some.map(() => "?").join(", ")})`, params: [JSON.stringify(input.tests!.limits), id, ...some] });
  }
  const [, added] = await db.batch(statements);
  return added.changes ? code : null;
}

export interface ConnectedAssistant {
  id: string;
  name: string;
  /** The site it answers to. Empty for an app on someone's computer. */
  host: string;
  connected_at: number;
  last_used_at: number | null;
  ended_at: number | null;
  /** Who ended it: the app, or OpenRev because its code or refresh token was used twice, so someone may have copied it. */
  ended_by: "app" | "openrev" | null;
  /** The websites it can read now, and what it may do with tests there. */
  sites: (GrantableSite & { tests: TestLimits | null })[];
  /** How many of its tests run now. They go on when it's disconnected. */
  running: number;
  /** Whether it can read names, emails and single visitors, and what visitors wrote in forms. */
  people: boolean;
  answers: boolean;
}

/** A person's connected assistants, newest first. */
export async function listAssistants(rt: Runtime, userId: string): Promise<ConnectedAssistant[]> {
  const rows = await rt.db.all<Omit<ConnectedAssistant, "sites" | "people" | "answers" | "running"> & { scope: string; client_id: string }>(
    "SELECT id, client_id, name, host, scope, connected_at, last_used_at, ended_at, ended_by FROM assistants WHERE user_id = ? AND connected_at IS NOT NULL ORDER BY connected_at DESC, id",
    [userId],
  );
  if (!rows.length) return [];
  const picked = await rt.db.all<{ assistant_id: string; site_id: string; revenue: number; tests: string | null }>(
    "SELECT s.assistant_id, s.site_id, s.revenue, s.tests FROM assistant_sites s JOIN assistants a ON a.id = s.assistant_id WHERE a.user_id = ?",
    [userId],
  );
  const now = await grantableSites(rt, userId);
  const tests = rows.some((row) => row.scope.split(" ").includes(TESTS)) ? await runningTests(rt.db, now) : [];
  return rows.map(({ scope, client_id, ...row }) => {
    const scopes = scope.split(" ");
    const own = new Map(picked.filter((p) => p.assistant_id === row.id).map((p) => [p.site_id, p]));
    return { ...row, people: scopes.includes(PEOPLE), answers: scopes.includes(ANSWERS), running: tests.filter((t) => t.app.client === client_id && t.app.user === userId).length, sites: row.ended_at ? [] : now.filter((s) => own.has(s.id)).map((s) => ({ ...s, revenue: s.revenue && Number(own.get(s.id)!.revenue) === 1, tests: s.admin ? limitsOf(own.get(s.id)!.tests) : null })) };
  });
}

const limitsOf = (stored: string | null): TestLimits | null => (stored ? (JSON.parse(stored) as TestLimits) : null);

/** Takes the permission to start tests on a website away from every assistant, whoever connected it. */
export const revokeTests = (db: Database, siteId: string) => db.run("UPDATE assistant_sites SET tests = NULL WHERE site_id = ? AND tests IS NOT NULL", [siteId]);

/** The tests that assistants run on the websites where this person may stop them. */
async function runningTests(db: Database, sites: GrantableSite[], now = Date.now()): Promise<{ site_id: string; app: { client: string; user: string } }[]> {
  const own = new Set(sites.filter((s) => s.admin).map((s) => s.id));
  const rows = await db.all<{ site_id: string; app: string }>("SELECT site_id, app FROM tests WHERE status = 'live' AND kind = 'test' AND ends_at > ? AND app IS NOT NULL", [now]);
  return rows.filter((r) => own.has(r.site_id)).map((r) => ({ site_id: r.site_id, app: JSON.parse(r.app) }));
}

/** Stops the tests of one of a person's assistants, on every website where they may. It can't start another one meanwhile only if it's disconnected first. */
export async function stopTestsOf(rt: Runtime, app: { client: string; user: string }): Promise<number> {
  const running = (await runningTests(rt.db, await grantableSites(rt, app.user))).filter((t) => t.app.client === app.client && t.app.user === app.user);
  let stopped = 0;
  for (const id of new Set(running.map((t) => t.site_id))) stopped += await stopProgramTests(rt.db, id, app);
  return stopped;
}

/** The app behind a person's connection. */
export const appBehind = async (db: Database, id: string, userId: string): Promise<string | null> => (await db.first<{ client_id: string }>("SELECT client_id FROM assistants WHERE id = ? AND user_id = ?", [id, userId]))?.client_id ?? null;

/** How many assistants may make or start tests on a website, whoever connected them. */
export const testingAssistants = async (db: Database, siteId: string): Promise<number> =>
  Number((await db.first<{ n: number }>("SELECT COUNT(*) AS n FROM assistant_sites s JOIN assistants a ON a.id = s.assistant_id WHERE s.site_id = ? AND s.tests IS NOT NULL AND a.connected_at IS NOT NULL AND a.ended_at IS NULL", [siteId]))?.n ?? 0);

/** Ends a connection: its tokens stop working at once. One that has ended already leaves the list. */
export async function disconnectAssistant(db: Database, id: string, userId: string): Promise<boolean> {
  return (await db.run("DELETE FROM assistants WHERE id = ? AND user_id = ?", [id, userId])).changes > 0;
}

// ---------------------------------------------------------------------------
// Tokens
// ---------------------------------------------------------------------------

export interface Tokens {
  accessToken: string;
  refreshToken: string;
  scope: string;
}

/** What every lookup of a code or token starts from: its connection, not ended, whose person still has an account here. */
const LIVE = "JOIN assistants a ON a.id = t.assistant_id AND a.ended_at IS NULL JOIN users u ON u.id = a.user_id AND (u.proxy_role IS NULL OR u.proxy_role <> 'removed')";

interface Holder {
  assistant_id: string;
  client_id: string;
  resource: string;
  scope: string;
  expires_at: number;
  used_at: number | null;
}

/** The app must be the one the code or token was made for, and this server the one it's for. */
function checkHolder(row: Holder | null, input: { clientId: string; resource: string }): asserts row is Holder {
  if (!row || row.client_id !== input.clientId || !sameResource(row.resource, input.resource)) throw new OAuthError("invalid_grant", EXPIRED);
}

/** Someone used a code or refresh token that was used before: one of the two copied it, so neither keeps access. */
async function endCopied(db: Database, row: Holder, now: number): Promise<never> {
  await db.run("UPDATE assistants SET ended_at = ?, ended_by = 'openrev' WHERE id = ? AND ended_at IS NULL", [now, row.assistant_id]);
  console.warn(`[openrev] A used code or refresh token of connected assistant ${row.assistant_id} was used again. The assistant was disconnected.`);
  throw new OAuthError("invalid_grant", EXPIRED);
}

/**
 * Writes new tokens in the same batch as `claim`, the update that marks the code or refresh token as used, and only if
 * it did. So of two requests at the same moment one gets tokens, and when the database fails halfway, nothing has
 * happened and the app can try again. Null when the claim changed nothing.
 */
async function newTokens(
  db: Database,
  row: Holder,
  now: number,
  source: { table: "assistant_codes" | "assistant_tokens"; id: string },
  steps: (claim: string) => { claim: Statement; after?: Statement[] },
): Promise<Tokens | null> {
  const accessToken = `ora_${randomToken(32)}`;
  const refreshToken = `orr_${randomToken(32)}`;
  // Known to this request only, so it also says which one claimed.
  const claim = await sha256Hex(refreshToken);
  const { claim: mark, after = [] } = steps(claim);
  const insert = (id: string, kind: string, ttl: number): Statement => ({
    sql: `INSERT INTO assistant_tokens (id, assistant_id, kind, expires_at, parent)
          SELECT ?, assistant_id, ?, CAST(? AS BIGINT), ? FROM ${source.table} WHERE id = ? AND claim = ?`,
    params: [id, kind, now + ttl, source.table === "assistant_tokens" ? source.id : null, source.id, claim],
  });
  const [, claimed] = await db.batch([
    // Changes nothing: it takes the connection's row, so PostgreSQL runs exchanges for one connection in turn.
    { sql: "UPDATE assistants SET ended_at = ended_at WHERE id = ?", params: [row.assistant_id] },
    mark,
    insert(await sha256Hex(accessToken), "access", ACCESS_TTL),
    insert(claim, "refresh", REFRESH_TTL),
    ...after,
  ]);
  return claimed.changes ? { accessToken, refreshToken, scope: row.scope } : null;
}

/** Exchanges the one-time code from the consent page. `resource` is this server's own address. */
export async function exchangeCode(
  db: Database,
  input: { code: string; clientId: string; verifier: string; redirectUri: string | null; resource: string },
  now = Date.now(),
): Promise<Tokens> {
  const id = await sha256Hex(input.code);
  const row = await db.first<Holder & { redirect_uri: string; challenge: string }>(
    `SELECT t.assistant_id, t.redirect_uri, t.challenge, t.expires_at, t.used_at, a.client_id, a.resource, a.scope FROM assistant_codes t ${LIVE} WHERE t.id = ?`,
    [id],
  );
  checkHolder(row, input);
  // Before the code counts as used: someone who only saw the code can't use it up, or end the connection with it.
  if (input.redirectUri !== null && input.redirectUri !== row.redirect_uri) throw new OAuthError("invalid_grant", "redirect_uri isn't the address this sign-in returned to");
  if (!(await verifierMatches(input.verifier, row.challenge))) throw new OAuthError("invalid_grant", "code_verifier doesn't match this sign-in");
  if (row.used_at !== null) return endCopied(db, row, now);
  if (Number(row.expires_at) <= now) throw new OAuthError("invalid_grant", EXPIRED);
  const tokens = await newTokens(db, row, now, { table: "assistant_codes", id }, (claim) => ({
    claim: { sql: "UPDATE assistant_codes SET used_at = ?, claim = ? WHERE id = ? AND used_at IS NULL", params: [now, claim, id] },
    after: [{ sql: "UPDATE assistants SET connected_at = ? WHERE id = ? AND EXISTS (SELECT 1 FROM assistant_codes WHERE id = ? AND claim = ?)", params: [now, row.assistant_id, id, claim] }],
  }));
  return tokens ?? endCopied(db, row, now);
}

/**
 * Exchanges a refresh token for new tokens. It works once (see REFRESH_SLACK).
 *
 * Within the slack, one token can give several new ones. Only the first of them that is used goes on: its use marks the
 * others, and the token they came from, as used long ago. So a copied token can't live on quietly next to the app's own:
 * whichever of the two comes second ends the connection.
 */
export async function refreshTokens(db: Database, input: { refreshToken: string; clientId: string; resource: string }, now = Date.now()): Promise<Tokens> {
  const id = await sha256Hex(input.refreshToken);
  const row = await db.first<Holder & { parent: string | null }>(
    `SELECT t.assistant_id, t.expires_at, t.used_at, t.parent, a.client_id, a.resource, a.scope FROM assistant_tokens t ${LIVE} WHERE t.id = ? AND t.kind = 'refresh'`,
    [id],
  );
  checkHolder(row, input);
  if (Number(row.expires_at) <= now) throw new OAuthError("invalid_grant", EXPIRED);
  // Before the token counts as used, so the app can try again later. Not for a used one: trying that again later would end the
  // connection, and it has its own limit (MAX_REUSES).
  if (row.used_at === null) {
    const recent = await db.first<{ n: number }>("SELECT COUNT(*) AS n FROM assistant_tokens WHERE assistant_id = ? AND kind = 'refresh' AND expires_at > ?", [
      row.assistant_id,
      now + REFRESH_TTL - 15 * MINUTE,
    ]);
    if (Number(recent?.n) >= MAX_REFRESHES) throw new OAuthError("temporarily_unavailable", "Too many refreshes. Try again in a few minutes.");
  }
  const source = { table: "assistant_tokens", id } as const;
  const first =
    row.used_at === null &&
    (await newTokens(db, row, now, source, (claim) => ({
      claim: { sql: "UPDATE assistant_tokens SET used_at = ?, claim = ? WHERE id = ? AND used_at IS NULL", params: [now, claim, id] },
      after: [
        {
          sql: `UPDATE assistant_tokens SET used_at = 0 WHERE (id = ? OR (parent = ? AND id <> ? AND kind = 'refresh'))
                  AND EXISTS (SELECT 1 FROM assistant_tokens m WHERE m.id = ? AND m.claim = ?)`,
          params: [row.parent, row.parent, id, id, claim],
        },
      ],
    })));
  const tokens =
    first ||
    (await newTokens(db, row, now, source, (claim) => ({
      claim: { sql: "UPDATE assistant_tokens SET reuses = reuses + 1, claim = ? WHERE id = ? AND used_at >= ? AND reuses < ?", params: [claim, id, now - REFRESH_SLACK, MAX_REUSES] },
    })));
  if (tokens) return tokens;
  // Too often within the slack: refused, but no sign of a copy yet.
  const last = await db.first<{ used_at: number }>("SELECT used_at FROM assistant_tokens WHERE id = ?", [id]);
  if (last && Number(last.used_at) >= now - REFRESH_SLACK) throw new OAuthError("invalid_grant", EXPIRED);
  return endCopied(db, row, now);
}

/**
 * An app gives up a token (RFC 7009). A refresh token ends the connection, and the person's list says so for a while:
 * someone with a copy could also have sent it. Unknown tokens are ignored.
 */
export async function revokeToken(db: Database, token: string, clientId: string, now = Date.now()): Promise<void> {
  const id = await sha256Hex(token);
  const row = await db.first<{ assistant_id: string; kind: string }>(
    "SELECT t.assistant_id, t.kind FROM assistant_tokens t JOIN assistants a ON a.id = t.assistant_id WHERE t.id = ? AND a.client_id = ? AND a.ended_at IS NULL",
    [id, clientId],
  );
  if (row?.kind === "refresh") await db.run("UPDATE assistants SET ended_at = ?, ended_by = 'app' WHERE id = ? AND ended_at IS NULL", [now, row.assistant_id]);
  else if (row) await db.run("DELETE FROM assistant_tokens WHERE id = ?", [id]);
}

/** Who an access token acts as, and what they allowed. Null unless it's valid now, for the server at `resource`. */
export async function verifyAccessToken(db: Database, token: string, resource: string, now = Date.now()): Promise<ApiKeyAuth | null> {
  if (!/^ora_[a-f0-9]{64}$/.test(token)) return null;
  const row = await db.first<{ id: string; user_id: string; client_id: string; name: string; scope: string; resource: string; last_used_at: number | null }>(
    `SELECT a.id, a.user_id, a.client_id, a.name, a.scope, a.resource, a.last_used_at FROM assistant_tokens t ${LIVE} WHERE t.id = ? AND t.kind = 'access' AND t.expires_at > ?`,
    [await sha256Hex(token), now],
  );
  if (!row || !sameResource(row.resource, resource)) return null;
  const sites = await db.all<{ site_id: string; revenue: number; tests: string | null }>("SELECT site_id, revenue, tests FROM assistant_sites WHERE assistant_id = ?", [row.id]);
  if (!row.last_used_at || now - Number(row.last_used_at) > MINUTE) {
    await db.run("UPDATE assistants SET last_used_at = ? WHERE id = ?", [now, row.id]).catch(() => {});
  }
  return {
    id: row.id,
    userId: row.user_id,
    siteId: null,
    connection: {
      scopes: row.scope.split(" "),
      sites: new Map(sites.map((s) => [s.site_id, Number(s.revenue) === 1])),
      tests: new Map(sites.flatMap((s) => (s.tests ? [[s.site_id, limitsOf(s.tests)!]] : []))),
      app: { client: row.client_id, name: row.name },
    },
  };
}

/** The daily clean-up: what has expired, what's left of ended connections, and apps nobody uses. */
export async function cleanAssistants(db: Database, now = Date.now()): Promise<void> {
  await db.run("DELETE FROM assistant_codes WHERE expires_at < ?", [now - DAY]);
  // Used refresh tokens stay as long as they would have worked: until then, a second use means that someone copied one.
  await db.run("DELETE FROM assistant_tokens WHERE expires_at < ?", [now]);
  await db.run("DELETE FROM assistants WHERE ended_at < ?", [now - ENDED_KEPT]);
  // Never exchanged, unused for as long as a refresh token lasts, or of a deleted account.
  await db.run(
    `DELETE FROM assistants WHERE (connected_at IS NULL AND created_at < ?)
       OR (connected_at IS NOT NULL AND ended_at IS NULL AND NOT EXISTS (SELECT 1 FROM assistant_tokens t WHERE t.assistant_id = assistants.id AND t.kind = 'refresh'))
       OR NOT EXISTS (SELECT 1 FROM users u WHERE u.id = assistants.user_id)`,
    [now - 60 * MINUTE],
  );
  for (const table of ["assistant_codes", "assistant_tokens", "assistant_sites"]) {
    await db.run(`DELETE FROM ${table} WHERE NOT EXISTS (SELECT 1 FROM assistants a WHERE a.id = ${table}.assistant_id)`);
  }
  await db.run(
    `DELETE FROM assistant_clients WHERE ((used_at IS NULL AND created_at < ?) OR used_at < ?)
       AND NOT EXISTS (SELECT 1 FROM assistants a WHERE a.client_id = assistant_clients.id)`,
    [now - UNUSED_APP_KEPT, now - USED_APP_KEPT],
  );
}
