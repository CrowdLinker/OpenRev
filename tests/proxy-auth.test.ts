import { createHmac } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../src/server/app";
import type { Runtime } from "../src/server/context";
import { mayRedirectToLogin, redirectToProxyLogin } from "../src/dashboard/lib/proxy-auth";
import { postgresDatabase } from "../src/server/db/postgres";
import type { Database, SqlValue, Statement } from "../src/server/db/types";
import {
  isProxyOffPage,
  isProxyOffRoute,
  proxyAuthConfigFromEnv,
  proxyAuthEnabled,
  proxyAuthProblems,
  proxyLoginUrl,
  verifyProxyToken,
  type ProxyAuthConfig,
} from "../src/server/lib/proxy-auth";
import { REVENUE_GRANT } from "../src/server/lib/revenue";
import { notifyPayment } from "../src/server/services/alerts";
import { createApiKey, createSession, createUser, NO_PASSWORD } from "../src/server/services/auth";
import { recordPayment } from "../src/server/services/payments";
import { forgetProxyUser } from "../src/server/services/proxy-users";
import { getSite } from "../src/server/services/sites";
import { realPostgresDb, TEST_DATABASE_URL, testDb, testRuntime } from "./helpers";
import { pgliteDb } from "./pglite";

// Trusted proxy sign-in (PROXY_AUTH_SECRET): a proxy in front of OpenRev signs people in and adds a short-lived HS256
// token to each request. See docs/self-hosting/proxy-sign-in.md.

const BASE = "http://openrev.test";
const SECRET = "a-proxy-secret-that-is-long-enough-0123456789";
const PROVISIONING = "provisioning-secret-for-tests";
type Json = any; // eslint-disable-line @typescript-eslint/no-explicit-any

const b64url = (v: string | Buffer) => Buffer.from(v).toString("base64url");

/** Signs a token the way a proxy would. `header` and `secret` can be changed to make bad ones. */
function mint(claims: Record<string, unknown>, opts: { header?: Record<string, unknown>; secret?: string } = {}): string {
  const head = b64url(JSON.stringify(opts.header ?? { alg: "HS256", typ: "JWT" }));
  const body = b64url(JSON.stringify(claims));
  const sig = createHmac("sha256", opts.secret ?? SECRET).update(`${head}.${body}`).digest("base64url");
  return `${head}.${body}.${sig}`;
}

const now = () => Math.floor(Date.now() / 1000);
/** Claims for a person, valid for 60 seconds from now. */
const claims = (extra: Record<string, unknown> = {}) => ({
  sub: "user-1",
  email: "Person@Example.com",
  name: "  Pat Person ",
  role: "member",
  revenue: false,
  iat: now(),
  exp: now() + 60,
  ...extra,
});

describe("proxy token verification", () => {
  const cfg: ProxyAuthConfig = { secret: SECRET };
  const verify = (token: string | null, c: ProxyAuthConfig = cfg, at?: number) => verifyProxyToken(token, c, at);

  it("accepts a valid token and returns who it signs in", async () => {
    expect(await verify(mint(claims({ revenue: true })))).toEqual({ sub: "user-1", email: "person@example.com", name: "Pat Person", role: "member", revenue: true });
    // Only `true` turns revenue on.
    expect((await verify(mint(claims({ revenue: "true" }))))?.revenue).toBe(false);
    expect((await verify(mint(claims({ role: "owner" }))))?.role).toBe("owner");
    expect((await verify(mint(claims({ name: undefined }))))?.name).toBeNull();
  });

  it("refuses a bad signature", async () => {
    expect(await verify(mint(claims(), { secret: SECRET + "x" }))).toBeNull();
    const [head, body, sig] = mint(claims()).split(".");
    const other = b64url(JSON.stringify({ ...claims(), role: "owner" }));
    expect(await verify(`${head}.${other}.${sig}`)).toBeNull();
    const otherHead = b64url(JSON.stringify({ alg: "HS256", typ: "JWT", kid: "x" }));
    expect(await verify(`${otherHead}.${body}.${sig}`)).toBeNull();
    expect(await verify(`${head}.${body}.`)).toBeNull();
    // Another spelling of the same signature bytes (padding, or a changed unused bit) is refused too.
    expect(await verify(`${head}.${body}.${sig}=`)).toBeNull();
    const last = sig[sig.length - 1];
    const sibling = "AEIMQUYcgkosw048".includes(last) ? String.fromCharCode(last.charCodeAt(0) + 1) : last;
    if (sibling !== last) expect(await verify(`${head}.${body}.${sig.slice(0, -1)}${sibling}`)).toBeNull();
  });

  it("refuses every algorithm but HS256, and headers it doesn't understand", async () => {
    for (const alg of ["HS512", "HS384", "RS256", "ES256", "none", "hs256", ""]) {
      expect(await verify(mint(claims(), { header: { alg, typ: "JWT" } })), alg).toBeNull();
    }
    expect(await verify(mint(claims(), { header: { typ: "JWT" } }))).toBeNull();
    // "none" with no signature at all.
    const unsigned = `${b64url(JSON.stringify({ alg: "none" }))}.${b64url(JSON.stringify(claims()))}.`;
    expect(await verify(unsigned)).toBeNull();
    expect(await verify(mint(claims(), { header: { alg: "HS256", crit: ["exp"] } }))).toBeNull();
  });

  it("checks iat, exp and nbf, with 30 seconds of clock skew and at most 300 seconds of lifetime", async () => {
    const t = now();
    const at = (s: number) => s * 1000;
    // Expired, and still accepted within the skew.
    expect(await verify(mint(claims({ iat: t - 100, exp: t - 31 })), cfg, at(t))).toBeNull();
    expect(await verify(mint(claims({ iat: t - 100, exp: t - 29 })), cfg, at(t))).not.toBeNull();
    // Issued in the future.
    expect(await verify(mint(claims({ iat: t + 31, exp: t + 60 })), cfg, at(t))).toBeNull();
    expect(await verify(mint(claims({ iat: t + 29, exp: t + 60 })), cfg, at(t))).not.toBeNull();
    // Too long a lifetime, or none.
    expect(await verify(mint(claims({ iat: t, exp: t + 301 })), cfg, at(t))).toBeNull();
    expect(await verify(mint(claims({ iat: t, exp: t + 300 })), cfg, at(t))).not.toBeNull();
    expect(await verify(mint(claims({ iat: t, exp: t })), cfg, at(t))).toBeNull();
    // Missing or not numbers.
    expect(await verify(mint(claims({ iat: undefined })), cfg, at(t))).toBeNull();
    expect(await verify(mint(claims({ exp: undefined })), cfg, at(t))).toBeNull();
    expect(await verify(mint(claims({ exp: String(t + 60) })), cfg, at(t))).toBeNull();
    // Not before.
    expect(await verify(mint(claims({ nbf: t + 31 })), cfg, at(t))).toBeNull();
    expect(await verify(mint(claims({ nbf: t })), cfg, at(t))).not.toBeNull();
  });

  it("requires sub, email and role", async () => {
    for (const extra of [
      { sub: undefined },
      { sub: "" },
      { sub: 42 },
      { sub: "a\nb" },
      { sub: "x".repeat(256) },
      { email: undefined },
      { email: "not-an-email" },
      { role: undefined },
      { role: "superuser" },
      { role: "removed" },
    ]) {
      expect(await verify(mint(claims(extra))), JSON.stringify(extra)).toBeNull();
    }
  });

  it("reads an optional version, and refuses a token whose version isn't a whole number from 1 to 2^53 - 1", async () => {
    expect(await verify(mint(claims({ version: 7 })))).toMatchObject({ sub: "user-1", version: 7 });
    expect(await verify(mint(claims({ version: 1_766_000_000_000 })))).toMatchObject({ version: 1_766_000_000_000 });
    expect(await verify(mint(claims({ version: Number.MAX_SAFE_INTEGER })))).toMatchObject({ version: Number.MAX_SAFE_INTEGER });
    // Without one, or null, the identity has none.
    expect(await verify(mint(claims()))).not.toHaveProperty("version");
    expect(await verify(mint(claims({ version: null })))).not.toHaveProperty("version");
    for (const version of [0, -1, 1.5, "3", true, [3], 2 ** 53, 1e300]) {
      expect(await verify(mint(claims({ version }))), JSON.stringify(version)).toBeNull();
    }
  });

  it("checks iss and aud only when they're configured", async () => {
    const strict: ProxyAuthConfig = { secret: SECRET, issuer: "https://login.example.com", audience: "analytics" };
    expect(await verify(mint(claims({ iss: "https://evil.example.com", aud: "analytics" })), strict)).toBeNull();
    expect(await verify(mint(claims({ iss: "https://login.example.com", aud: "other" })), strict)).toBeNull();
    expect(await verify(mint(claims({ aud: "analytics" })), strict)).toBeNull();
    expect(await verify(mint(claims({ iss: "https://login.example.com", aud: "analytics" })), strict)).not.toBeNull();
    expect(await verify(mint(claims({ iss: "https://login.example.com", aud: ["x", "analytics"] })), strict)).not.toBeNull();
    expect(await verify(mint(claims({ iss: "anything", aud: "anything" })))).not.toBeNull();
  });

  it("refuses malformed tokens and short secrets", async () => {
    for (const token of [null, "", "abc", "a.b", "a.b.c.d", "a b.c.d", "x".repeat(9000)]) expect(await verify(token)).toBeNull();
    const notJson = `${b64url("{")}.${b64url(JSON.stringify(claims()))}`;
    expect(await verify(`${notJson}.${createHmac("sha256", SECRET).update(notJson).digest("base64url")}`)).toBeNull();
    expect(await verify(mint(claims(), { secret: "short" }), { secret: "short" })).toBeNull();
  });
});

describe("proxy sign-in settings", () => {
  it("reads the environment, and is off without a long enough secret", () => {
    expect(proxyAuthConfigFromEnv({})).toBeUndefined();
    const cfg = proxyAuthConfigFromEnv({ PROXY_AUTH_SECRET: SECRET, PROXY_LOGIN_URL: " https://login.example.com/login ", PROXY_AUTH_AUDIENCE: "" });
    expect(cfg).toMatchObject({ secret: SECRET, loginUrl: "https://login.example.com/login", audience: undefined });
    expect(proxyAuthEnabled({ proxyAuth: cfg })).toBe(true);
    expect(proxyAuthEnabled({ proxyAuth: { secret: "x".repeat(31) } })).toBe(false);
    expect(proxyAuthEnabled({})).toBe(false);
  });

  it("explains settings it can't use", () => {
    expect(proxyAuthProblems({})).toEqual([]);
    expect(proxyAuthProblems({ proxyAuth: { secret: "short" } })).toEqual([expect.stringContaining("at least 32 characters")]);
    const problems = proxyAuthProblems({ proxyAuth: { secret: SECRET, header: "Bad Header", loginUrl: "/login", logoutUrl: "javascript:alert(1)" } });
    expect(problems.join("\n")).toMatch(/PROXY_AUTH_HEADER/);
    expect(problems.join("\n")).toMatch(/PROXY_LOGIN_URL must be a full/);
    expect(problems.join("\n")).toMatch(/PROXY_LOGOUT_URL must be a full/);
  });

  it("adds `next` to the login URL, keeping its own query", () => {
    expect(proxyLoginUrl("https://login.example.com/login?team=7", "https://example.com/analytics/sites/x?period=7d")).toBe(
      "https://login.example.com/login?team=7&next=https%3A%2F%2Fexample.com%2Fanalytics%2Fsites%2Fx%3Fperiod%3D7d",
    );
  });

  it("knows which routes and pages are off", () => {
    for (const path of [
      "/api/auth/login",
      "/api/auth/signup",
      "/api/auth/logout",
      "/api/auth/password-reset",
      "/api/auth/password-reset/confirm",
      "/api/setup/owner",
      "/api/account",
      "/api/account/password",
      "/api/admin/users/u1/password-link",
      "/api/sites/s1/invites",
      "/api/sites/s1/invites/abc",
      "/api/invites/tok",
      "/api/invites/tok/accept",
    ]) {
      expect(isProxyOffRoute(path), path).toBe(true);
    }
    for (const path of ["/api/auth/me", "/api/account/tokens", "/api/admin/users", "/api/sites/s1/members", "/api/setup/proxy-users", "/api/instance"]) {
      expect(isProxyOffRoute(path), path).toBe(false);
    }
    for (const path of ["/login", "/signup", "/forgot-password", "/reset-password", "/invite/abc"]) expect(isProxyOffPage(path), path).toBe(true);
    for (const path of ["/", "/sites/x", "/account", "/share/abc", "/loginx"]) expect(isProxyOffPage(path), path).toBe(false);
  });
});

describe("dashboard trips to the proxy's login page", () => {
  const proxy = { loginUrl: "https://login.example.com/login", logoutUrl: null, accountUrl: null };
  const blocked = () => {
    throw new Error("storage is blocked");
  };
  /** A tab on the dashboard, with `storage` as its session storage. Returns the spy for navigation. */
  const tab = (storage: Pick<Storage, "getItem" | "setItem">) => {
    const assign = vi.fn();
    vi.stubGlobal("window", { location: { href: "https://analytics.example.com/sites/x", assign } });
    vi.stubGlobal("sessionStorage", storage);
    return assign;
  };
  afterEach(() => vi.unstubAllGlobals());

  it("goes on its own at most once a minute", () => {
    const store = new Map<string, string>();
    const assign = tab({ getItem: (k) => store.get(k) ?? null, setItem: (k, v) => void store.set(k, v) });
    expect(mayRedirectToLogin()).toBe(true);
    expect(redirectToProxyLogin(proxy, { auto: true })).toBe(true);
    expect(assign).toHaveBeenCalledWith("https://login.example.com/login?next=https%3A%2F%2Fanalytics.example.com%2Fsites%2Fx");
    expect(mayRedirectToLogin()).toBe(false);
  });

  it("doesn't go on its own when it can't note the trip, but the Sign in button still goes", () => {
    let assign = tab({ getItem: blocked, setItem: blocked });
    expect(mayRedirectToLogin()).toBe(false);
    expect(redirectToProxyLogin(proxy, { auto: true })).toBe(false);
    expect(assign).not.toHaveBeenCalled();
    expect(redirectToProxyLogin(proxy, { auto: false })).toBe(true);
    expect(assign).toHaveBeenCalledOnce();
    // Readable, but the time can't be written.
    assign = tab({ getItem: () => null, setItem: blocked });
    expect(mayRedirectToLogin()).toBe(true);
    expect(redirectToProxyLogin(proxy, { auto: true })).toBe(false);
    expect(assign).not.toHaveBeenCalled();
  });
});

const DATABASES: [string, () => Promise<Database>][] = [
  ["sqlite", testDb],
  ["pglite", pgliteDb],
  ...(TEST_DATABASE_URL ? ([["postgres", realPostgresDb]] as [string, () => Promise<Database>][]) : []),
];

let peers = 0;
let logRuns = 0;

/** Counts writes, to check that a request whose claims match the stored user writes nothing. */
function countingDb(db: Database) {
  const counter = { writes: 0 };
  const wrapped: Database = {
    dialect: db.dialect,
    all: (sql, params) => db.all(sql, params),
    first: (sql, params) => db.first(sql, params),
    run: (sql, params) => {
      counter.writes++;
      return db.run(sql, params);
    },
    batch: (statements) => {
      counter.writes++;
      return db.batch(statements);
    },
    exec: (sql) => db.exec(sql),
  };
  return { wrapped, counter };
}

/**
 * Runs `during` once, right after the first read whose SQL starts with `prefix`: a request that lands between another
 * request's read and its write. Returns a function that puts the database back.
 */
function interleave(db: Database, prefix: string, during: () => Promise<unknown>) {
  const first = db.first;
  let pending = true;
  db.first = (async (sql: string, params?: SqlValue[]) => {
    const row = await first(sql, params);
    if (pending && sql.trimStart().startsWith(prefix)) {
      pending = false;
      await during();
    }
    return row;
  }) as Database["first"];
  return () => {
    db.first = first;
  };
}

/**
 * Runs `during` once, right after the first batch with a statement whose SQL starts with `prefix` has committed: a
 * request that lands between another request's write and what that request does next. Returns a function that puts
 * the database back.
 */
function afterBatch(db: Database, prefix: string, during: () => Promise<unknown>) {
  const { batch } = db;
  let pending = true;
  db.batch = async (statements) => {
    const results = await batch(statements);
    if (pending && statements.some((s) => s.sql.trimStart().startsWith(prefix))) {
      pending = false;
      await during();
    }
    return results;
  };
  return () => {
    db.batch = batch;
  };
}

/**
 * Replays an order PostgreSQL allows: `during` runs right after the first batch with a statement whose SQL starts with
 * `prefix`, and can't see the account that batch linked to `sub` or wrote, as if it hadn't committed yet (the account
 * is unlinked while `during` runs). Returns a function that puts the database back.
 */
function overlap(db: Database, prefix: string, sub: string, during: () => Promise<unknown>) {
  const { batch } = db;
  let pending = true;
  db.batch = async (statements) => {
    const results = await batch(statements);
    if (pending && statements.some((s) => s.sql.trimStart().startsWith(prefix))) {
      pending = false;
      const hidden = await db.first<{ id: string }>("SELECT id FROM users WHERE external_id = ?", [sub]);
      if (hidden) await db.run("UPDATE users SET external_id = NULL WHERE id = ?", [hidden.id]);
      try {
        await during();
      } finally {
        if (hidden) await db.run("UPDATE users SET external_id = ? WHERE id = ?", [sub, hidden.id]);
      }
    }
    return results;
  };
  return () => {
    db.batch = batch;
  };
}

/** Polls `sql` until it returns a row (PostgreSQL tests: waits for another connection to reach a lock). */
async function waitUntil(db: Database, sql: string, params?: SqlValue[]) {
  for (let i = 0; i < 250; i++) {
    if (await db.first(sql, params)) return;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error(`Timed out waiting for: ${sql}`);
}

async function instance(makeDb: () => Promise<Database>, opts: { proxy?: ProxyAuthConfig | null; provisioning?: boolean; basePath?: string } = {}) {
  const { wrapped, counter } = countingDb(await makeDb());
  const rt: Runtime = await testRuntime(wrapped);
  rt.config.publicUrl = "https://analytics.example.com";
  if (opts.basePath) rt.config.basePath = opts.basePath;
  if (opts.provisioning !== false) rt.config.provisioningSecret = PROVISIONING;
  if (opts.proxy !== null) {
    rt.config.proxyAuth = opts.proxy ?? {
      secret: SECRET,
      loginUrl: "https://login.example.com/login",
      logoutUrl: "https://login.example.com/logout",
      accountUrl: "https://login.example.com/workspaces",
    };
  }
  const app = createApp(() => rt);
  const call = async (path: string, init: { method?: string; body?: unknown; token?: string; headers?: Record<string, string> } = {}) => {
    const n = ++peers;
    const headers: Record<string, string> = { "X-Forwarded-For": `10.7.${n >> 8}.${n & 255}`, ...init.headers };
    if (init.body !== undefined) headers["Content-Type"] = "application/json";
    if (init.token) headers["X-Proxy-Identity"] = init.token;
    const res = await app.request(BASE + path, {
      method: init.method ?? (init.body !== undefined ? "POST" : "GET"),
      headers,
      body: init.body !== undefined ? JSON.stringify(init.body) : undefined,
    });
    const text = await res.text();
    let json: Json = text;
    try {
      json = JSON.parse(text);
    } catch {
      /* not JSON */
    }
    return { status: res.status, json, headers: res.headers };
  };
  /** Calls as the person `c` (claims), with a freshly signed token. */
  const as = (c: Record<string, unknown>) => (path: string, init: { method?: string; body?: unknown } = {}) => call(path, { ...init, token: mint(claims(c)) });
  const sync = (body: unknown, auth = `Bearer ${PROVISIONING}`) => call("/api/setup/proxy-users", { body, headers: { Authorization: auth } });
  const user = (sub: string) =>
    rt.db.first<{ id: string; email: string; name: string | null; is_admin: number; proxy_role: string | null; proxy_revenue: number; password_hash: string }>(
      "SELECT id, email, name, is_admin, proxy_role, proxy_revenue, password_hash FROM users WHERE external_id = ?",
      [sub],
    );
  return { rt, app, call, as, sync, user, counter };
}

const OWNER = { sub: "owner-1", email: "owner@example.com", name: "Olivia Owner", role: "owner" };
const ADMIN = { sub: "admin-1", email: "admin@example.com", name: "Adam Admin", role: "admin" };
const MEMBER = { sub: "member-1", email: "member@example.com", name: "Mia Member", role: "member", revenue: false };

describe.each(DATABASES)("proxy sign-in (%s)", (name, makeDb) => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it("changes nothing with PROXY_AUTH_SECRET unset", async () => {
    const { call, as, sync } = await instance(makeDb, { proxy: null });
    // The header means nothing, OpenRev's own sign-in works, and the sync endpoint doesn't exist.
    expect((await as(OWNER)("/api/auth/me")).json).toEqual({ user: null });
    const instanceInfo = (await call("/api/instance")).json;
    expect(instanceInfo).not.toHaveProperty("proxyAuth");
    expect(instanceInfo).toMatchObject({ signupEnabled: false, hasUsers: false });
    expect((await sync({ sub: "x", email: "x@example.com", role: "member" })).status).toBe(404);
    expect((await call("/login")).status).not.toBe(302);
  });

  it("stays off with a short secret", async () => {
    const { call, as } = await instance(makeDb, { proxy: { secret: "too-short", loginUrl: "https://login.example.com/login" } });
    expect((await as(OWNER)("/api/auth/me")).json).toEqual({ user: null });
    expect((await call("/api/instance")).json).not.toHaveProperty("proxyAuth");
    expect((await call("/api/auth/login", { body: { email: "a@example.com", password: "nopenopenope" } })).status).toBe(401);
  });

  it("creates the user on first sign-in, then writes nothing while the claims match", async () => {
    const { as, user, counter } = await instance(makeDb);
    const me = await as(MEMBER)("/api/auth/me");
    expect(me.json.user).toMatchObject({ email: "member@example.com", name: "Mia Member", is_admin: 0 });
    expect(Object.keys(me.json.user).sort()).toEqual(["email", "id", "is_admin", "name"]);
    const stored = await user("member-1");
    expect(stored).toMatchObject({ proxy_role: "member", proxy_revenue: 0, password_hash: NO_PASSWORD });

    const before = counter.writes;
    for (let i = 0; i < 3; i++) expect((await as(MEMBER)("/api/sites")).status).toBe(200);
    expect(counter.writes).toBe(before);

    // A change in the claims is written once.
    await as({ ...MEMBER, name: "Mia M.", revenue: true })("/api/auth/me");
    expect(await user("member-1")).toMatchObject({ name: "Mia M.", proxy_revenue: 1 });
    const after = counter.writes;
    await as({ ...MEMBER, name: "Mia M.", revenue: true })("/api/auth/me");
    expect(counter.writes).toBe(after);
  });

  it("links an existing account by email, and refuses an email linked to someone else", async () => {
    const { rt, as, user, call } = await instance(makeDb);
    const local = await createUser(rt.db, { email: "admin@example.com", password: "supersecret", isAdmin: true });
    const me = await as(ADMIN)("/api/auth/me");
    expect(me.json.user.id).toBe(local.id);
    expect((await user("admin-1"))?.id).toBe(local.id);

    // Another person in the proxy with the same address gets nothing.
    expect((await as({ ...ADMIN, sub: "someone-else" })("/api/auth/me")).json.user).toBeNull();
    expect((await call("/api/sites", { token: mint(claims({ ...ADMIN, sub: "someone-else" })) })).status).toBe(401);
  });

  it("treats a bad token as no token, and never logs it", async () => {
    // The message is logged at most once a minute: each run starts later than the last.
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(Date.now() + ++logRuns * 10 * 60_000);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { call } = await instance(makeDb);
    const bad = mint(claims(OWNER), { secret: SECRET.replace("a", "b") });
    const r = await call("/api/sites", { token: bad });
    expect(r.status).toBe(401);
    expect(JSON.stringify(r.json)).not.toContain(bad.split(".")[1]);
    expect(warn).toHaveBeenCalledWith("[openrev] invalid proxy identity");
    for (const args of warn.mock.calls) expect(args.join(" ")).not.toContain(bad.split(".")[1]);
  });

  it("maps roles: owners and admins are instance admins, members are viewers of every website", async () => {
    const { as } = await instance(makeDb);
    const site = (await as(ADMIN)("/api/sites", { body: { domain: "shop.example.com" } })).json.site;
    const sites = (who: Record<string, unknown>) => as(who)("/api/sites").then((r) => r.json.sites as Json[]);

    expect((await sites(OWNER)).map((s) => [s.id, s.role, s.canSeeRevenue])).toEqual([[site.id, "owner", true]]);
    expect((await sites(MEMBER)).map((s) => [s.id, s.role, s.canSeeRevenue])).toEqual([[site.id, "viewer", false]]);
    expect((await sites({ ...MEMBER, revenue: true })).map((s) => [s.role, s.canSeeRevenue])).toEqual([["viewer", true]]);

    // A member can read the dashboard but not change settings; revenue follows the claim.
    expect((await as(MEMBER)(`/api/sites/${site.id}`)).json).toMatchObject({ role: "viewer", canSeeRevenue: false });
    expect((await as(MEMBER)(`/api/sites/${site.id}`, { method: "PATCH", body: { name: "x" } })).status).toBe(403);
    expect((await as(MEMBER)(`/api/sites/${site.id}/stats/overview?period=today`)).status).toBe(200);
    expect((await as(MEMBER)(`/api/sites/${site.id}/stats/payments?period=today`)).status).toBe(403);
    expect((await as({ ...MEMBER, revenue: true })(`/api/sites/${site.id}/stats/payments?period=today`)).status).toBe(200);
    expect((await as(MEMBER)(`/api/sites/${site.id}/export/events`)).status).toBe(403);

    // A role change in the proxy applies on the next request, both ways.
    expect((await as({ ...MEMBER, role: "admin" })("/api/auth/me")).json.user.is_admin).toBe(1);
    expect((await as({ ...MEMBER, role: "admin" })(`/api/sites/${site.id}`)).json.role).toBe("owner");
    expect((await as(MEMBER)("/api/auth/me")).json.user.is_admin).toBe(0);
    expect((await as(MEMBER)(`/api/sites/${site.id}`)).json.role).toBe("viewer");
    // Instance administration follows: members can't list users.
    expect((await as(MEMBER)("/api/admin/users")).status).toBe(403);
    const users = (await as(OWNER)("/api/admin/users")).json.users as Json[];
    expect(users.find((u) => u.email === "member@example.com")).toMatchObject({ proxy_role: "member", is_admin: 0 });
    // The proxy decides who its people's admins are.
    const memberId = users.find((u) => u.email === "member@example.com").id;
    expect((await as(OWNER)(`/api/admin/users/${memberId}`, { method: "PATCH", body: { is_admin: true } })).status).toBe(400);
  });

  it("lets a site_members row override a member's default, and Reset removes it", async () => {
    const { as, rt } = await instance(makeDb);
    const site = (await as(OWNER)("/api/sites", { body: { domain: "shop.example.com" } })).json.site;
    const memberId = (await as(MEMBER)("/api/auth/me")).json.user.id;
    await as(ADMIN)("/api/auth/me");

    const team = await as(OWNER)(`/api/sites/${site.id}/members`);
    expect(team.json).toMatchObject({ invites: [], proxyAuth: true });
    const byEmail = (rows: Json[]) => Object.fromEntries(rows.map((m) => [m.email, m]));
    expect(byEmail(team.json.members)).toMatchObject({
      "owner@example.com": { role: "owner", override: true, locked: true },
      "admin@example.com": { role: "owner", override: false, locked: true },
      "member@example.com": { role: "viewer", can_see_revenue: false, override: false, locked: false },
    });

    // Admin on this website, with revenue: a row is created for them.
    const patch = await as(OWNER)(`/api/sites/${site.id}/members/${memberId}`, { method: "PATCH", body: { role: "admin", can_see_revenue: true } });
    expect(patch.status).toBe(200);
    expect((await as(MEMBER)(`/api/sites/${site.id}`)).json).toMatchObject({ role: "admin", canSeeRevenue: true });
    expect(byEmail((await as(OWNER)(`/api/sites/${site.id}/members`)).json.members)["member@example.com"]).toMatchObject({ role: "admin", override: true });
    // The row wins over the claim's revenue.
    expect((await as({ ...MEMBER, revenue: false })(`/api/sites/${site.id}`)).json.canSeeRevenue).toBe(true);

    // Owners and admins of the proxy can't be changed here.
    const adminId = byEmail(team.json.members)["admin@example.com"].id;
    expect((await as(OWNER)(`/api/sites/${site.id}/members/${adminId}`, { method: "PATCH", body: { role: "viewer" } })).status).toBe(400);
    expect((await as(OWNER)(`/api/sites/${site.id}/members/${adminId}`, { method: "DELETE" })).status).toBe(400);

    // Reset: back to the default.
    expect((await as(OWNER)(`/api/sites/${site.id}/members/${memberId}`, { method: "DELETE" })).status).toBe(200);
    expect((await as(MEMBER)(`/api/sites/${site.id}`)).json).toMatchObject({ role: "viewer", canSeeRevenue: false });

    // A member who becomes an admin in the proxy loses rows that gave them less.
    await as(OWNER)(`/api/sites/${site.id}/members/${memberId}`, { method: "PATCH", body: { role: "viewer" } });
    await as({ ...MEMBER, role: "admin" })("/api/auth/me");
    expect(await rt.db.first("SELECT role FROM site_members WHERE user_id = ?", [memberId])).toBeNull();
    expect((await as({ ...MEMBER, role: "admin" })(`/api/sites/${site.id}`)).json.role).toBe("owner");

    // A website whose only owner row is a member's can still lose it: the proxy's owners and admins own every website.
    await as(MEMBER)("/api/auth/me");
    const theirs = (await as(MEMBER)("/api/sites", { body: { domain: "blog.example.com" } })).json.site;
    expect((await as(OWNER)(`/api/sites/${theirs.id}/members/${memberId}`, { method: "PATCH", body: { role: "viewer" } })).status).toBe(200);
    expect((await as(MEMBER)(`/api/sites/${theirs.id}`)).json.role).toBe("viewer");
  });

  it("applies the member default to API keys, MCP and the v1 API", async () => {
    const { as, call } = await instance(makeDb);
    const site = (await as(OWNER)("/api/sites", { body: { domain: "shop.example.com" } })).json.site;
    const token = (await as(MEMBER)("/api/account/tokens", { body: { name: "cli" } })).json.key as string;
    const auth = { Authorization: `Bearer ${token}` };

    // Whoever stands in front knows its own people by this id.
    const memberId = (await as(MEMBER)("/api/auth/me")).json.user.id;
    expect((await call("/api/v1/account", { headers: auth })).json.data).toEqual({ id: memberId, external_id: MEMBER.sub, rights: [] });
    const websites = await call("/api/v1/websites", { headers: auth });
    expect(websites.json.data.map((w: Json) => [w.id, w.role])).toEqual([[site.id, "viewer"]]);
    const overview = await call(`/api/v1/analytics/overview?websiteId=${site.id}&period=today`, { headers: auth });
    expect(overview.status).toBe(200);
    expect(overview.json.data).not.toHaveProperty("revenue");
    expect((await call(`/api/v1/payments?websiteId=${site.id}`, { headers: auth })).status).toBe(403);

    const mcp = (name: string, args: Record<string, unknown> = {}) =>
      call("/mcp", { body: { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }, headers: auth });
    const list = await mcp("list_websites");
    expect(JSON.parse(list.json.result.content[0].text).map((w: Json) => w.id)).toEqual([site.id]);
    const mcpOverview = await mcp("get_overview", { websiteId: site.id, period: "today" });
    expect(mcpOverview.json.result.isError).toBeFalsy();
    expect(JSON.parse(mcpOverview.json.result.content[0].text)).not.toHaveProperty("current.revenue");
  });

  it("removes a person: their keys stop working, tokens are refused until a sync brings them back", async () => {
    const { as, call, sync, rt } = await instance(makeDb);
    const site = (await as(OWNER)("/api/sites", { body: { domain: "shop.example.com" } })).json.site;
    const key = (await as(MEMBER)("/api/account/tokens", { body: { name: "cli" } })).json.key as string;
    const memberId = (await as(MEMBER)("/api/auth/me")).json.user.id;
    await as(OWNER)(`/api/sites/${site.id}/members/${memberId}`, { method: "PATCH", body: { role: "admin" } });
    const siteKey = (await as(MEMBER)(`/api/sites/${site.id}/keys`, { body: { name: "site key" } })).json.key as string;
    expect((await call("/api/v1/websites", { headers: { Authorization: `Bearer ${key}` } })).status).toBe(200);

    const removed = await sync({ sub: MEMBER.sub, role: "removed" });
    expect(removed.json).toMatchObject({ ok: true, changed: true, user: { role: "removed", is_admin: 0 } });
    for (const k of [key, siteKey]) {
      for (const path of ["websites", "account"]) expect((await call(`/api/v1/${path}`, { headers: { Authorization: `Bearer ${k}` } })).status).toBe(401);
      expect((await call("/mcp", { body: { jsonrpc: "2.0", id: 1, method: "tools/list" }, headers: { Authorization: `Bearer ${k}` } })).status).toBe(401);
    }
    expect(await rt.db.first("SELECT id FROM api_keys WHERE user_id = ?", [memberId])).toBeNull();
    expect(await rt.db.first("SELECT role FROM site_members WHERE user_id = ?", [memberId])).toBeNull();
    // A token signed before the removal (the proxy may cache one for a few seconds) doesn't bring them back.
    expect((await as(MEMBER)("/api/sites")).status).toBe(401);
    // Removing again changes nothing.
    expect((await sync({ sub: MEMBER.sub, role: "removed" })).json).toMatchObject({ ok: true, changed: false });

    // Even a key made in the moment before the removal is refused.
    const late = await createApiKey(rt.db, { userId: memberId, siteId: null, name: "late" });
    expect((await call("/api/v1/websites", { headers: { Authorization: `Bearer ${late.key}` } })).status).toBe(401);

    // A sync with a role lets them in again, with the default access.
    expect((await sync({ sub: MEMBER.sub, email: MEMBER.email, role: "member" })).json).toMatchObject({ changed: true, user: { role: "member" } });
    expect((await as(MEMBER)(`/api/sites/${site.id}`)).json.role).toBe("viewer");
  });

  it("pairs a phone for a person without a password, and signs it out when they're removed", async () => {
    const { as, call, sync, rt } = await instance(makeDb);
    await as(OWNER)("/api/sites", { body: { domain: "shop.example.com" } });
    const code = async () => (await as(MEMBER)("/api/account/pairing", { body: {} })).json.code as string;
    const pair = (code: string) => call("/api/v1/pair", { body: { code, device: "Mia's iPhone" } });
    const websites = (token: string) => call("/api/v1/websites", { headers: { Authorization: `Bearer ${token}` } });

    const paired = await pair(await code());
    expect(paired.status).toBe(201);
    const token = paired.json.data.token as string;
    expect((await websites(token)).json.data).toMatchObject([{ domain: "shop.example.com" }]);

    const waiting = await code();
    const memberId = (await as(MEMBER)("/api/auth/me")).json.user.id;
    expect(await rt.db.all("SELECT id FROM api_keys WHERE user_id = ?", [memberId])).toHaveLength(2);
    await sync({ sub: MEMBER.sub, role: "removed" });
    expect((await websites(token)).status).toBe(401);
    expect((await pair(waiting)).status).toBe(400);
    expect(await rt.db.all("SELECT id FROM api_keys WHERE user_id = ?", [memberId])).toEqual([]);
  });

  it("doesn't let a token applied while a removal lands bring the person back", async () => {
    const { rt, as, sync, user } = await instance(makeDb);
    await as(MEMBER)("/api/auth/me");
    // The removal commits after the request read the account, before it saves the new name.
    const restore = interleave(rt.db, "SELECT id, email, name, is_admin, external_id, proxy_role, proxy_revenue, CASE WHEN EXISTS (SELECT 1 FROM proxy_removals", () =>
      sync({ sub: MEMBER.sub, role: "removed" }),
    );
    expect((await as({ ...MEMBER, name: "Mia M." })("/api/auth/me")).json.user).toBeNull();
    restore();
    expect(await user(MEMBER.sub)).toMatchObject({ name: "Mia Member", proxy_role: "removed", is_admin: 0 });
    expect((await as(MEMBER)("/api/sites")).status).toBe(401);
  });

  it("keeps the removal of someone who never signed in, so an older token can't create their account", async () => {
    const { rt, as, sync, user } = await instance(makeDb);
    const GHOST = { sub: "ghost-1", email: "ghost@example.com", name: "Gus Ghost", role: "owner" };
    expect((await sync({ sub: GHOST.sub, role: "removed" })).json).toEqual({ ok: true, user: null, changed: true });
    // A token signed before the removal neither creates an account nor links the one with their email.
    expect((await as(GHOST)("/api/auth/me")).json.user).toBeNull();
    expect((await as(GHOST)("/api/sites")).status).toBe(401);
    expect(await user(GHOST.sub)).toBeNull();
    const local = await createUser(rt.db, { email: GHOST.email, password: "supersecret" });
    expect((await as(GHOST)("/api/auth/me")).json.user).toBeNull();
    expect(await rt.db.first("SELECT external_id FROM users WHERE id = ?", [local.id])).toEqual({ external_id: null });
    // Someone never removed still signs in the first time.
    expect((await as(MEMBER)("/api/auth/me")).json.user).toMatchObject({ email: MEMBER.email });
    // A sync with a role takes the removal back.
    expect((await sync({ sub: GHOST.sub, email: GHOST.email, role: "member" })).json).toMatchObject({ ok: true, changed: true, user: { id: local.id, role: "member" } });
    expect((await as({ ...GHOST, role: "member" })("/api/auth/me")).json.user).toMatchObject({ id: local.id });
    expect(await rt.db.first("SELECT sub FROM proxy_removals WHERE sub = ?", [GHOST.sub])).toBeNull();
  });

  it("removes an account a token wrote while a removal landed, when the removal couldn't see it yet", async () => {
    const { rt, as, sync, user } = await instance(makeDb);
    const GHOST = { sub: "ghost-1", email: "ghost@example.com", name: "Gus Ghost", role: "owner" };
    // First sign-in: the removal notes itself and looks for an account while the token's insert isn't visible to it.
    let restore = overlap(rt.db, "INSERT INTO users", GHOST.sub, () => sync({ sub: GHOST.sub, role: "removed" }));
    expect((await as(GHOST)("/api/auth/me")).json.user).toBeNull();
    restore();
    expect(await user(GHOST.sub)).toMatchObject({ proxy_role: "removed", is_admin: 0 });
    expect((await as(GHOST)("/api/sites")).status).toBe(401);

    // Linking an existing account by email, the same way.
    const local = await createUser(rt.db, { email: "lee@example.com", password: "supersecret", isAdmin: true });
    const LEE = { sub: "lee-1", email: "lee@example.com", name: "Lee", role: "admin" };
    restore = overlap(rt.db, "UPDATE users SET external_id", LEE.sub, () => sync({ sub: LEE.sub, role: "removed" }));
    expect((await as(LEE)("/api/auth/me")).json.user).toBeNull();
    restore();
    expect(await user(LEE.sub)).toMatchObject({ id: local.id, proxy_role: "removed", is_admin: 0 });
    expect((await as(LEE)("/api/sites")).status).toBe(401);
  });

  it("finishes the removal when a token's request stopped before it looked again", async () => {
    const { rt, as, sync, user } = await instance(makeDb);
    const note = (sub: string) => rt.db.run("INSERT INTO proxy_removals (sub, removed_at) VALUES (?, CAST(? AS BIGINT))", [sub, Date.now()]);
    // What that request leaves: a linked account with its role, and a removal note for its sub.
    const ownerId = (await as(OWNER)("/api/auth/me")).json.user.id;
    await as(OWNER)("/api/account/tokens", { body: { name: "cli" } });
    await createSession(rt.db, ownerId);
    await note(OWNER.sub);
    expect((await as(OWNER)("/api/sites")).status).toBe(401);
    expect(await user(OWNER.sub)).toMatchObject({ id: ownerId, proxy_role: "removed", is_admin: 0 });
    expect(await rt.db.first("SELECT id FROM api_keys WHERE user_id = ?", [ownerId])).toBeNull();
    expect(await rt.db.first("SELECT id FROM auth_sessions WHERE user_id = ?", [ownerId])).toBeNull();
    expect((await as(OWNER)("/api/auth/me")).json.user).toBeNull();

    // A sync with a role lets them in again and deletes the note.
    expect((await sync({ sub: OWNER.sub, email: OWNER.email, role: "owner" })).json).toMatchObject({ ok: true, changed: true, user: { role: "owner" } });
    expect(await rt.db.first("SELECT sub FROM proxy_removals WHERE sub = ?", [OWNER.sub])).toBeNull();
    expect((await as(OWNER)("/api/auth/me")).json.user).toMatchObject({ id: ownerId, is_admin: 1 });

    // Also when that sync arrives first and changes nothing else.
    const memberId = (await as(MEMBER)("/api/auth/me")).json.user.id;
    await note(MEMBER.sub);
    expect((await sync({ sub: MEMBER.sub, email: MEMBER.email, role: "member", revenue: false })).json).toMatchObject({ ok: true, user: { role: "member" } });
    expect(await rt.db.first("SELECT sub FROM proxy_removals WHERE sub = ?", [MEMBER.sub])).toBeNull();
    expect((await as(MEMBER)("/api/auth/me")).json.user).toMatchObject({ id: memberId });
  });

  it("doesn't finish a removal that a sync with a role took back meanwhile", async () => {
    const { rt, as, sync, user } = await instance(makeDb);
    const site = (await as(OWNER)("/api/sites", { body: { domain: "shop.example.com" } })).json.site;
    const memberId = (await as(MEMBER)("/api/auth/me")).json.user.id;
    await as(OWNER)(`/api/sites/${site.id}/members/${memberId}`, { method: "PATCH", body: { role: "admin" } });
    await as(MEMBER)("/api/account/tokens", { body: { name: "cli" } });
    await createSession(rt.db, memberId);
    await rt.db.run("INSERT INTO proxy_removals (sub, removed_at) VALUES (?, CAST(? AS BIGINT))", [MEMBER.sub, Date.now()]);
    // A token reads the account and its note, then a sync with a role takes the note back before the token removes it.
    const restore = interleave(rt.db, "SELECT id, email, name, is_admin, external_id, proxy_role, proxy_revenue, CASE WHEN EXISTS (SELECT 1 FROM proxy_removals", () =>
      sync({ sub: MEMBER.sub, email: MEMBER.email, role: "member", revenue: false }),
    );
    expect((await as(MEMBER)("/api/auth/me")).json.user).toMatchObject({ id: memberId });
    restore();
    expect(await user(MEMBER.sub)).toMatchObject({ proxy_role: "member" });
    expect(await rt.db.first("SELECT sub FROM proxy_removals WHERE sub = ?", [MEMBER.sub])).toBeNull();
    expect(await rt.db.first("SELECT user_id FROM api_keys WHERE user_id = ?", [memberId])).not.toBeNull();
    expect(await rt.db.first("SELECT user_id FROM auth_sessions WHERE user_id = ?", [memberId])).not.toBeNull();
    expect(await rt.db.first("SELECT role FROM site_members WHERE site_id = ? AND user_id = ?", [site.id, memberId])).toEqual({ role: "admin" });

    // The same after a token created the account: the sync lands between its look for the note and the removal.
    const GHOST = { sub: "ghost-1", email: "ghost@example.com", name: "Gus Ghost", role: "owner" };
    const restoreRead = interleave(rt.db, "SELECT id, email, name, is_admin, external_id, proxy_role, proxy_revenue FROM users WHERE external_id", () =>
      sync({ sub: GHOST.sub, email: GHOST.email, role: "owner" }),
    );
    const restoreWrite = overlap(rt.db, "INSERT INTO users", GHOST.sub, () => sync({ sub: GHOST.sub, role: "removed" }));
    expect((await as(GHOST)("/api/auth/me")).json.user).toMatchObject({ email: GHOST.email, is_admin: 1 });
    restoreWrite();
    restoreRead();
    expect(await user(GHOST.sub)).toMatchObject({ proxy_role: "owner", is_admin: 1 });
    expect(await rt.db.first("SELECT sub FROM proxy_removals WHERE sub = ?", [GHOST.sub])).toBeNull();
    expect((await as(GHOST)("/api/auth/me")).json.user).toMatchObject({ email: GHOST.email });

    // And when the token removes them after the sync read the account: the sync still writes its values.
    const LEE = { sub: "lee-1", email: "lee@example.com", name: "Lee", role: "member", revenue: false };
    const leeId = (await as(LEE)("/api/auth/me")).json.user.id;
    await rt.db.run("INSERT INTO proxy_removals (sub, removed_at) VALUES (?, CAST(? AS BIGINT))", [LEE.sub, Date.now()]);
    const restoreSync = interleave(rt.db, "SELECT id, email, name, is_admin, external_id, proxy_role, proxy_revenue, CASE WHEN EXISTS (SELECT 1 FROM proxy_removals", () =>
      as(LEE)("/api/auth/me"),
    );
    expect((await sync({ sub: LEE.sub, email: LEE.email, name: LEE.name, role: "member", revenue: false })).json).toMatchObject({ ok: true, user: { role: "member" } });
    restoreSync();
    expect(await user(LEE.sub)).toMatchObject({ id: leeId, proxy_role: "member" });
    expect(await rt.db.first("SELECT sub FROM proxy_removals WHERE sub = ?", [LEE.sub])).toBeNull();
    expect((await as(LEE)("/api/auth/me")).json.user).toMatchObject({ id: leeId });
  });

  it.runIf(name === "postgres")("doesn't finish a removal when a role sync commits while the token waits for the account", async () => {
    // The order PostgreSQL allows under READ COMMITTED: the sync has deleted the note and restored the role but not
    // committed; a token reads the note, starts its removal and waits on the sync's locks; then the sync commits. The
    // removal must not apply. Locks, not timers, hold each step in place.
    const { rt, as, sync, user } = await instance(makeDb);
    const site = (await as(OWNER)("/api/sites", { body: { domain: "shop.example.com" } })).json.site;
    const memberId = (await as(MEMBER)("/api/auth/me")).json.user.id;
    await as(OWNER)(`/api/sites/${site.id}/members/${memberId}`, { method: "PATCH", body: { role: "admin" } });
    await as(MEMBER)("/api/account/tokens", { body: { name: "cli" } });
    await createSession(rt.db, memberId);
    await rt.db.run("INSERT INTO proxy_removals (sub, removed_at) VALUES (?, CAST(? AS BIGINT))", [MEMBER.sub, Date.now()]);
    const key = 1 + Math.floor(Math.random() * 2 ** 30);
    // The sync's own batch (note and values) ends on a lock this connection holds, so it stays uncommitted.
    const { batch } = rt.db;
    rt.db.batch = async (statements) => {
      if (!statements.some((s) => s.sql.startsWith("DELETE FROM proxy_removals"))) return batch(statements);
      rt.db.batch = batch;
      return (await batch([...statements, { sql: "SELECT pg_advisory_xact_lock(CAST(? AS BIGINT))", params: [key] }])).slice(0, statements.length);
    };
    const holder = await postgresDatabase(TEST_DATABASE_URL!, { max: 1 });
    try {
      await holder.first("SELECT pg_advisory_lock(CAST(? AS BIGINT))", [key]);
      const restored = sync({ sub: MEMBER.sub, email: MEMBER.email, role: "member", revenue: false });
      await waitUntil(holder, "SELECT 1 AS one FROM pg_locks WHERE locktype = 'advisory' AND CAST(objid AS BIGINT) = CAST(? AS BIGINT) AND NOT granted", [key]);
      const signIn = as(MEMBER)("/api/auth/me");
      // The token still sees the note and waits on a row the sync holds.
      await waitUntil(holder, "SELECT 1 AS one FROM pg_stat_activity WHERE wait_event_type = 'Lock' AND (query LIKE 'UPDATE users SET proxy_role%' OR query LIKE 'UPDATE proxy_removals%')");
      await holder.first("SELECT pg_advisory_unlock(CAST(? AS BIGINT))", [key]);
      expect((await restored).json).toMatchObject({ ok: true, user: { role: "member" } });
      expect((await signIn).json.user).toMatchObject({ id: memberId });
    } finally {
      rt.db.batch = batch;
      await holder.close?.();
    }
    expect(await user(MEMBER.sub)).toMatchObject({ proxy_role: "member" });
    expect(await rt.db.first("SELECT sub FROM proxy_removals WHERE sub = ?", [MEMBER.sub])).toBeNull();
    expect(await rt.db.first("SELECT user_id FROM api_keys WHERE user_id = ?", [memberId])).not.toBeNull();
    expect(await rt.db.first("SELECT user_id FROM auth_sessions WHERE user_id = ?", [memberId])).not.toBeNull();
    expect(await rt.db.first("SELECT role FROM site_members WHERE site_id = ? AND user_id = ?", [site.id, memberId])).toEqual({ role: "admin" });
  });

  it("refuses a Reset that would show revenue to someone who can't see it", async () => {
    const { as } = await instance(makeDb);
    const site = (await as(OWNER)("/api/sites", { body: { domain: "shop.example.com" } })).json.site;
    const RICH = { ...MEMBER, revenue: true };
    const SAM = { sub: "member-2", email: "sam@example.com", name: "Sam", role: "member", revenue: false };
    const memberId = (await as(RICH)("/api/auth/me")).json.user.id;
    const samId = (await as(SAM)("/api/auth/me")).json.user.id;
    // Sam administers this website without revenue. Mia's row hides the revenue the proxy gives her.
    await as(OWNER)(`/api/sites/${site.id}/members/${samId}`, { method: "PATCH", body: { role: "admin" } });
    await as(OWNER)(`/api/sites/${site.id}/members/${memberId}`, { method: "PATCH", body: { can_see_revenue: false } });
    expect((await as(RICH)(`/api/sites/${site.id}`)).json.canSeeRevenue).toBe(false);

    const reset = await as(SAM)(`/api/sites/${site.id}/members/${memberId}`, { method: "DELETE" });
    expect(reset).toMatchObject({ status: 403, json: { error: REVENUE_GRANT } });
    // Not on her own row either.
    expect((await as(RICH)(`/api/sites/${site.id}/members/${memberId}`, { method: "DELETE" })).status).toBe(403);
    expect((await as(RICH)(`/api/sites/${site.id}`)).json.canSeeRevenue).toBe(false);
    // Someone who sees revenue can, and a Reset that shows no revenue needs nothing.
    expect((await as(OWNER)(`/api/sites/${site.id}/members/${memberId}`, { method: "DELETE" })).status).toBe(200);
    expect((await as(RICH)(`/api/sites/${site.id}`)).json.canSeeRevenue).toBe(true);
    expect((await as(SAM)(`/api/sites/${site.id}/members/${samId}`, { method: "DELETE" })).status).toBe(200);
  });

  it("refuses a Reset when a sync turns the default's revenue on during it", async () => {
    const { rt, as, sync } = await instance(makeDb);
    const site = (await as(OWNER)("/api/sites", { body: { domain: "shop.example.com" } })).json.site;
    const SAM = { sub: "member-2", email: "sam@example.com", name: "Sam", role: "member", revenue: false };
    const memberId = (await as(MEMBER)("/api/auth/me")).json.user.id;
    const samId = (await as(SAM)("/api/auth/me")).json.user.id;
    await as(OWNER)(`/api/sites/${site.id}/members/${samId}`, { method: "PATCH", body: { role: "admin" } });
    await as(OWNER)(`/api/sites/${site.id}/members/${memberId}`, { method: "PATCH", body: { role: "viewer" } });
    // Sam, who can't see revenue, resets Mia while the proxy starts giving her revenue.
    const restore = interleave(rt.db, "SELECT is_admin, external_id, proxy_role, proxy_revenue FROM users WHERE id", () =>
      sync({ sub: MEMBER.sub, email: MEMBER.email, role: "member", revenue: true }),
    );
    expect(await as(SAM)(`/api/sites/${site.id}/members/${memberId}`, { method: "DELETE" })).toMatchObject({ status: 403, json: { error: REVENUE_GRANT } });
    restore();
    expect(await rt.db.first("SELECT role FROM site_members WHERE site_id = ? AND user_id = ?", [site.id, memberId])).toEqual({ role: "viewer" });
    expect((await as({ ...MEMBER, revenue: true })(`/api/sites/${site.id}`)).json.canSeeRevenue).toBe(false);
  });

  it("doesn't keep a row from a Team change when a removal lands first", async () => {
    const { rt, as, sync } = await instance(makeDb);
    const site = (await as(OWNER)("/api/sites", { body: { domain: "shop.example.com" } })).json.site;
    const memberId = (await as(MEMBER)("/api/auth/me")).json.user.id;
    // The removal commits after the change read the person's profile, before it writes the row.
    const restore = interleave(rt.db, "SELECT is_admin, external_id, proxy_role, proxy_revenue FROM users WHERE id", () => sync({ sub: MEMBER.sub, role: "removed" }));
    await as(OWNER)(`/api/sites/${site.id}/members/${memberId}`, { method: "PATCH", body: { role: "admin" } });
    restore();
    expect(await rt.db.first("SELECT role FROM site_members WHERE user_id = ?", [memberId])).toBeNull();
    // Brought back, they have the default.
    await sync({ sub: MEMBER.sub, email: MEMBER.email, role: "member" });
    expect((await as(MEMBER)(`/api/sites/${site.id}`)).json).toMatchObject({ role: "viewer", canSeeRevenue: false });
  });

  it("removes rows that give an owner or admin of the proxy less, also when they were an admin already", async () => {
    const { rt, as, counter } = await instance(makeDb);
    const site = (await as(OWNER)("/api/sites", { body: { domain: "shop.example.com" } })).json.site;
    const viewerRow = (userId: string, role: string) =>
      rt.db.run("INSERT INTO site_members (site_id, user_id, role, can_see_revenue, created_at) VALUES (?, ?, ?, 0, ?)", [site.id, userId, role, Date.now()]);
    // An instance admin from before proxy sign-in, a viewer on this website, signs in as an admin of the proxy.
    const local = await createUser(rt.db, { email: ADMIN.email, password: "supersecret", isAdmin: true });
    await viewerRow(local.id, "viewer");
    expect((await as(ADMIN)(`/api/sites/${site.id}`)).json).toMatchObject({ role: "owner", canSeeRevenue: true });
    expect(await rt.db.first("SELECT role FROM site_members WHERE user_id = ?", [local.id])).toBeNull();

    // A row that turns up later (made while proxy sign-in was off, say) goes on their next request, with nothing else
    // changed. Then requests write nothing again.
    await viewerRow(local.id, "admin");
    expect((await as(ADMIN)(`/api/sites/${site.id}`)).json.role).toBe("owner");
    expect(await rt.db.first("SELECT role FROM site_members WHERE user_id = ?", [local.id])).toBeNull();
    const before = counter.writes;
    expect((await as(ADMIN)(`/api/sites/${site.id}`)).json.role).toBe("owner");
    expect(counter.writes).toBe(before);
  });

  it("syncs people with POST /api/setup/proxy-users", async () => {
    const { sync, call, as, user } = await instance(makeDb);
    // Guarded like owner set-up.
    expect((await call("/api/setup/proxy-users", { headers: { Authorization: `Bearer ${PROVISIONING}` } })).status).toBe(405);
    expect((await sync({ sub: "a", email: "a@example.com", role: "member" }, "Bearer wrong")).status).toBe(401);
    expect((await sync({ sub: "a", email: "a@example.com", role: "member" }, "")).status).toBe(401);
    for (const body of [
      {},
      { sub: "a", email: "a@example.com" },
      { sub: "a", email: "a@example.com", role: "root" },
      { sub: "a", role: "member" },
      { sub: "a", email: "nope", role: "member" },
      { sub: "a", email: "a@example.com", role: "member", revenue: "yes" },
      { sub: "", email: "a@example.com", role: "member" },
    ]) {
      expect((await sync(body)).status, JSON.stringify(body)).toBe(400);
    }

    // Before they ever sign in.
    const created = await sync({ sub: "new-1", email: "New@Example.com", name: "Nia New", role: "member", revenue: true });
    expect(created.status).toBe(200);
    expect(created.json).toMatchObject({ ok: true, changed: true, user: { email: "new@example.com", name: "Nia New", role: "member", revenue: true, is_admin: 0 } });
    expect((await sync({ sub: "new-1", email: "new@example.com", name: "Nia New", role: "member", revenue: true })).json.changed).toBe(false);
    expect((await sync({ sub: "new-1", email: "new@example.com", role: "admin" })).json).toMatchObject({ changed: true, user: { is_admin: 1, role: "admin" } });
    expect((await as({ sub: "new-1", email: "new@example.com", role: "admin" })("/api/auth/me")).json.user.email).toBe("new@example.com");

    // An email that belongs to someone else.
    await as(MEMBER)("/api/auth/me");
    expect((await sync({ sub: "new-1", email: MEMBER.email, role: "admin" })).status).toBe(409);
    expect((await sync({ sub: "other", email: MEMBER.email, role: "member" })).status).toBe(409);
    expect((await user("new-1"))?.email).toBe("new@example.com");
    // Removing someone OpenRev never knew is noted once (see the test for tokens after such a removal).
    expect((await sync({ sub: "ghost", role: "removed" })).json).toEqual({ ok: true, user: null, changed: true });
    expect((await sync({ sub: "ghost", role: "removed" })).json).toEqual({ ok: true, user: null, changed: false });
  });

  it("doesn't have the sync endpoint without PROVISIONING_SECRET", async () => {
    const { sync } = await instance(makeDb, { provisioning: false });
    expect((await sync({ sub: "a", email: "a@example.com", role: "member" })).status).toBe(404);
  });

  it("turns OpenRev's own sign-in off", async () => {
    const { rt, call, as } = await instance(makeDb);
    const local = await createUser(rt.db, { email: "local@example.com", password: "supersecret", isAdmin: true });
    const site = (await as(OWNER)("/api/sites", { body: { domain: "shop.example.com" } })).json.site;
    for (const [path, init] of [
      ["/api/auth/login", { body: { email: "local@example.com", password: "supersecret" } }],
      ["/api/auth/signup", { body: { email: "x@example.com", password: "supersecret" } }],
      ["/api/auth/logout", { body: {} }],
      ["/api/auth/password-reset", { body: { email: "local@example.com" } }],
      ["/api/auth/password-reset/confirm", { body: { token: "x", password: "supersecret" } }],
      ["/api/setup/owner", { body: { email: "x@example.com" }, headers: { Authorization: `Bearer ${PROVISIONING}` } }],
      ["/api/account", { method: "PATCH", body: { name: "x" }, token: mint(claims(OWNER)) }],
      ["/api/account/password", { body: { current: "x", password: "supersecret" }, token: mint(claims(OWNER)) }],
      [`/api/admin/users/${local.id}/password-link`, { body: {}, token: mint(claims(OWNER)) }],
      [`/api/sites/${site.id}/invites`, { body: { email: "x@example.com" }, token: mint(claims(OWNER)) }],
      ["/api/invites/abc", {}],
      ["/api/invites/abc/accept", { body: {}, token: mint(claims(OWNER)) }],
    ] as [string, Json][]) {
      expect((await call(path, init)).status, path).toBe(404);
    }
    // A session cookie made before the switch doesn't sign anyone in.
    const session = await createSession(rt.db, local.id);
    expect((await call("/api/auth/me", { headers: { Cookie: `openrev_auth=${session}` } })).json.user).toBeNull();
    expect((await call("/api/sites", { headers: { Cookie: `openrev_auth=${session}` } })).status).toBe(401);
    // API keys and the rest work as before.
    expect((await call("/api/health")).status).toBe(200);

    const info = (await call("/api/instance")).json;
    expect(info).toMatchObject({
      signupEnabled: false,
      passwordReset: false,
      proxyAuth: { loginUrl: "https://login.example.com/login", logoutUrl: "https://login.example.com/logout", accountUrl: "https://login.example.com/workspaces" },
    });
  });

  it("sends page loads of the sign-in pages to the login URL, under a prefix too", async () => {
    const { call } = await instance(makeDb);
    for (const page of ["/login", "/signup", "/forgot-password", "/reset-password", "/invite/abc"]) {
      const r = await call(page);
      expect(r.status, page).toBe(302);
      expect(r.headers.get("location")).toBe("https://login.example.com/login?next=https%3A%2F%2Fanalytics.example.com%2F");
    }
    const prefixed = await instance(makeDb, { basePath: "/analytics" });
    expect((await prefixed.call("/login")).headers.get("location")).toBe("https://login.example.com/login?next=https%3A%2F%2Fanalytics.example.com%2Fanalytics%2F");

    const noLogin = await instance(makeDb, { proxy: { secret: SECRET } });
    expect((await noLogin.call("/login")).status).toBe(404);
    expect((await noLogin.call("/api/instance")).json.proxyAuth).toEqual({ loginUrl: null, logoutUrl: null, accountUrl: null });
    // URLs that aren't absolute http(s) URLs are ignored.
    const relative = await instance(makeDb, { proxy: { secret: SECRET, loginUrl: "/login", accountUrl: "javascript:alert(1)" } });
    expect((await relative.call("/api/instance")).json.proxyAuth).toEqual({ loginUrl: null, logoutUrl: null, accountUrl: null });
  });

  it("checks iss and aud when they're set, and reads the token from PROXY_AUTH_HEADER", async () => {
    const { call } = await instance(makeDb, { proxy: { secret: SECRET, issuer: "https://login.example.com", audience: "analytics-1", header: "X-Signed-User" } });
    const good = mint(claims({ ...OWNER, iss: "https://login.example.com", aud: "analytics-1" }));
    expect((await call("/api/auth/me", { headers: { "X-Signed-User": good } })).json.user?.email).toBe("owner@example.com");
    expect((await call("/api/auth/me", { headers: { "X-Proxy-Identity": good } })).json.user).toBeNull();
    const wrongAud = mint(claims({ ...OWNER, iss: "https://login.example.com", aud: "analytics-2" }));
    expect((await call("/api/auth/me", { headers: { "X-Signed-User": wrongAud } })).json.user).toBeNull();
  });

  it("matches members without a row in email alerts, and moves their address when it changes", async () => {
    const { rt, as } = await instance(makeDb);
    const site = (await as(OWNER)("/api/sites", { body: { domain: "shop.example.com" } })).json.site;
    await as(MEMBER)("/api/auth/me");
    await as({ ...MEMBER, sub: "member-2", email: "rich@example.com", revenue: true })("/api/auth/me");
    const to = "owner@example.com, member@example.com, rich@example.com, investor@example.org";
    const alert = (await as(OWNER)(`/api/sites/${site.id}/alerts`, { body: { type: "payment", channel: "email", config: { email: to } } })).json.alert.id as string;

    const sent: { to: string[] }[] = [];
    rt.config.resendApiKey = "re_test";
    vi.stubGlobal("fetch", async (url: string | URL, init?: RequestInit) => {
      // Everyone gets an email of their own, with their own link to stop: together in one request.
      if (String(url) === "https://api.resend.com/emails/batch") sent.push(...JSON.parse(String(init?.body ?? "[]")));
      return new Response("{}", { status: 200 });
    });
    const s = (await getSite(rt.db, site.id))!;
    const { payment } = await recordPayment(rt, s, { provider: "stripe", transactionId: "pi_proxy_1", type: "new", amount: 2500, currency: "USD", visitorId: "visitor-proxy-0001" });
    await notifyPayment(rt, s, payment);
    // The member without revenue gets no payment alert; the one with it does.
    expect(sent.map((e) => e.to)).toEqual([["owner@example.com"], ["rich@example.com"], ["investor@example.org"]]);

    // A new address from the proxy moves in the alert too, so it isn't treated as an outsider.
    await as({ ...MEMBER, email: "mia@example.com" })("/api/auth/me");
    const config = await rt.db.first<{ config: string }>("SELECT config FROM alerts WHERE id = ?", [alert]);
    expect(JSON.parse(config!.config).email).toBe("owner@example.com, mia@example.com, rich@example.com, investor@example.org");
    sent.length = 0;
    const second = await recordPayment(rt, s, { provider: "stripe", transactionId: "pi_proxy_2", type: "new", amount: 2500, currency: "USD", visitorId: "visitor-proxy-0001" });
    await notifyPayment(rt, s, second.payment);
    expect(sent.map((e) => e.to)).toEqual([["owner@example.com"], ["rich@example.com"], ["investor@example.org"]]);
    rt.config.resendApiKey = undefined;
  });

  it("sends no email alerts to people the proxy removed, and only to its people with ALERT_EMAILS_MEMBERS_ONLY", async () => {
    const { rt, as, sync } = await instance(makeDb);
    const site = (await as(OWNER)("/api/sites", { body: { domain: "shop.example.com" } })).json.site;
    // An admin and members without a row on the website: the proxy signs them in to every website.
    await as({ sub: "admin-2", email: "ada@example.com", name: "Ada Admin", role: "admin" })("/api/auth/me");
    await as({ ...MEMBER, revenue: true })("/api/auth/me");
    await as({ ...MEMBER, sub: "member-2", email: "gone@example.com", revenue: true })("/api/auth/me");
    const alerts = `/api/sites/${site.id}/alerts`;
    const body = (email: string) => ({ body: { type: "payment", channel: "email", config: { email } } });
    await as(OWNER)(alerts, body("owner@example.com, ada@example.com, member@example.com, gone@example.com, investor@example.org"));

    const sent: { to: string[] }[] = [];
    rt.config.resendApiKey = "re_test";
    vi.stubGlobal("fetch", async (url: string | URL, init?: RequestInit) => {
      // Everyone gets an email of their own, with their own link to stop: together in one request.
      if (String(url) === "https://api.resend.com/emails/batch") sent.push(...JSON.parse(String(init?.body ?? "[]")));
      return new Response("{}", { status: 200 });
    });
    const s = (await getSite(rt.db, site.id))!;
    let n = 0;
    const pay = async () => {
      sent.length = 0;
      const { payment } = await recordPayment(rt, s, { provider: "stripe", transactionId: `pi_gone_${++n}`, type: "new", amount: 2500, currency: "USD", visitorId: "visitor-proxy-0001" });
      await notifyPayment(rt, s, payment);
      return sent.map((e) => e.to);
    };
    expect(await pay()).toEqual([["owner@example.com"], ["ada@example.com"], ["member@example.com"], ["gone@example.com"], ["investor@example.org"]]);
    // Their account stays, without access. Their address isn't an outsider's.
    await sync({ sub: "member-2", role: "removed" });
    expect(await pay()).toEqual([["owner@example.com"], ["ada@example.com"], ["member@example.com"], ["investor@example.org"]]);

    rt.config.alertEmailsMembersOnly = true;
    expect(await pay()).toEqual([["owner@example.com"], ["ada@example.com"], ["member@example.com"]]);
    expect((await as(OWNER)(alerts, body("ada@example.com, member@example.com"))).status).toBe(200);
    for (const email of ["gone@example.com", "investor@example.org"]) expect((await as(OWNER)(alerts, body(email))).status, email).toBe(400);
    rt.config.resendApiKey = undefined;
  });

  it("forgets a removed person: their name, address, alerts and Google connections", async () => {
    const { rt, as, sync, user } = await instance(makeDb);
    const site = (await as(OWNER)("/api/sites", { body: { domain: "shop.example.com" } })).json.site;
    await as(MEMBER)("/api/auth/me");
    const mia = (await user(MEMBER.sub))!;
    const alerts = `/api/sites/${site.id}/alerts`;
    const alert = async (email: string) => (await as(OWNER)(alerts, { body: { type: "payment", channel: "email", config: { email } } })).json;
    await alert("owner@example.com, member@example.com");
    await alert("Member@example.com");
    const connect = (purpose: string, by: string) =>
      rt.db.run("INSERT INTO google_connections (site_id, purpose, config, created_by, created_at) VALUES (?, ?, 'unreadable', ?, CAST(? AS BIGINT))", [site.id, purpose, by, Date.now()]);
    await connect("ga4", mia.id);
    await connect("search-console", (await user(OWNER.sub))!.id);

    for (const bad of [{ ...MEMBER, forget: true }, { sub: MEMBER.sub, role: "removed", forget: "yes" }]) expect((await sync(bad)).status).toBe(400);
    const res = await sync({ sub: MEMBER.sub, role: "removed", forget: true });
    expect(res.json).toMatchObject({ ok: true, changed: true, user: { id: mia.id, email: `removed:${mia.id}`, name: null, role: "removed" } });
    const configs = await rt.db.all<{ config: string; enabled: number }>("SELECT config, enabled FROM alerts ORDER BY config DESC");
    expect(configs.map((r) => [JSON.parse(r.config).email, Number(r.enabled)]).sort()).toEqual([["", 0], ["owner@example.com", 1]]);
    expect((await rt.db.all<{ purpose: string }>("SELECT purpose FROM google_connections")).map((r) => r.purpose)).toEqual(["search-console"]);
    // Again changes nothing, and neither does someone OpenRev never knew.
    expect((await sync({ sub: MEMBER.sub, role: "removed", forget: true })).json).toMatchObject({ ok: true, changed: false });
    expect((await sync({ sub: "nobody", role: "removed", forget: true })).json).toMatchObject({ ok: true, user: null });

    // The address is free for someone else, and she can come back with another one.
    expect((await sync({ sub: "member-9", email: MEMBER.email, role: "member" })).json).toMatchObject({ ok: true, user: { email: MEMBER.email } });
    expect((await sync({ sub: MEMBER.sub, email: "mia@example.net", name: "Mia", role: "member" })).json).toMatchObject({ user: { id: mia.id, email: "mia@example.net", name: "Mia" } });
  });

  it("forgets someone removed before, but not someone let in again meanwhile", async () => {
    const { rt, as, sync, user } = await instance(makeDb);
    await as(OWNER)("/api/auth/me");
    await as(MEMBER)("/api/auth/me");
    await sync({ sub: MEMBER.sub, role: "removed", version: 5 });
    // A stale call changes nothing.
    expect((await sync({ sub: MEMBER.sub, role: "removed", version: 4, forget: true })).json).toMatchObject({ stale: true, user: { email: MEMBER.email } });
    // Let in again just as the erasing starts: everything stays.
    const restore = interleave(rt.db, "SELECT id, email FROM users WHERE id", () => sync({ ...MEMBER, version: 7 }));
    const res = await sync({ sub: MEMBER.sub, role: "removed", version: 6, forget: true });
    restore();
    expect(res.status).toBe(200);
    expect(await user(MEMBER.sub)).toMatchObject({ email: MEMBER.email, name: MEMBER.name, proxy_role: "member" });
    expect((await sync({ sub: MEMBER.sub, role: "removed", version: 8, forget: true })).json).toMatchObject({ changed: true, user: { name: null } });
  });

  it("erases the address they have now, and says so when they're let in again right after", async () => {
    const { rt, as, sync, user } = await instance(makeDb);
    const site = (await as(OWNER)("/api/sites", { body: { domain: "shop.example.com" } })).json.site;
    await as(MEMBER)("/api/auth/me");
    await sync({ sub: MEMBER.sub, role: "removed" });
    // Let in with another address, invited there, and removed again, all after the account was read.
    let restore = interleave(rt.db, "SELECT id, email, name, is_admin, external_id, proxy_role, proxy_revenue FROM users WHERE external_id", async () => {
      await sync({ ...MEMBER, email: "mia@example.net" });
      await sync({ sub: MEMBER.sub, role: "removed" });
      await rt.db.run("INSERT INTO invites (id, site_id, email, role, created_at, expires_at) VALUES ('invite-1', ?, 'mia@example.net', 'viewer', ?, ?)", [site.id, Date.now(), Date.now() + 60_000]);
    });
    expect(await forgetProxyUser(rt, MEMBER.sub)).toMatchObject({ changed: true, user: { name: null } });
    restore();
    expect((await user(MEMBER.sub))!.email).toMatch(/^removed:/);
    expect(await rt.db.all("SELECT id FROM invites")).toEqual([]);

    await sync(MEMBER);
    await sync({ sub: MEMBER.sub, role: "removed" });
    restore = afterBatch(rt.db, "DELETE FROM invites WHERE LOWER(email)", () => sync(MEMBER));
    expect(await forgetProxyUser(rt, MEMBER.sub)).toMatchObject({ changed: true, user: { email: MEMBER.email, proxy_role: "member" } });
    restore();
  });

  it("forgets someone whose account was made and removed while the call ran", async () => {
    const { rt, as, sync, user } = await instance(makeDb);
    await as(OWNER)("/api/auth/me");
    const restore = interleave(rt.db, "SELECT id, email, name, is_admin, external_id, proxy_role, proxy_revenue, CASE", async () => {
      await as(MEMBER)("/api/auth/me");
      await sync({ sub: MEMBER.sub, role: "removed" });
    });
    const res = await sync({ sub: MEMBER.sub, role: "removed", forget: true });
    restore();
    expect(res.json).toMatchObject({ ok: true, changed: true, user: { name: null, role: "removed" } });
    expect(await user(MEMBER.sub)).toMatchObject({ name: null, email: expect.stringMatching(/^removed:/) });
  });

  it("leaves a Google connection that someone else has made again meanwhile", async () => {
    const { rt, as, sync, user } = await instance(makeDb);
    const site = (await as(OWNER)("/api/sites", { body: { domain: "shop.example.com" } })).json.site;
    await as(MEMBER)("/api/auth/me");
    const [mia, owner] = [(await user(MEMBER.sub))!.id, (await user(OWNER.sub))!.id];
    for (const purpose of ["ga4", "search-console"]) {
      await rt.db.run("INSERT INTO google_connections (site_id, purpose, config, created_by, created_at) VALUES (?, ?, 'hers', ?, CAST(? AS BIGINT))", [site.id, purpose, mia, Date.now()]);
    }
    // While the first of her two is being disconnected, the owner connects both again.
    const restore = interleave(rt.db, "SELECT * FROM google_connections", () => rt.db.run("UPDATE google_connections SET config = 'his', created_by = ?", [owner]));
    expect((await sync({ sub: MEMBER.sub, role: "removed", forget: true })).status).toBe(200);
    restore();
    const left = await rt.db.all<{ purpose: string; config: string }>("SELECT purpose, config FROM google_connections ORDER BY purpose");
    expect(left).toEqual([{ purpose: "ga4", config: "his" }, { purpose: "search-console", config: "his" }]);
  });
});

describe.each(DATABASES)("proxy versions (%s)", (name, makeDb) => {
  /** The account read a sync or token starts with (applyProxyUser), for `interleave`. */
  const LINKED_READ = "SELECT u.id, u.email, u.name, u.is_admin, u.external_id, u.proxy_role, u.proxy_revenue, CASE WHEN EXISTS (SELECT 1 FROM proxy_removals";
  /** The look for an account with the person's email (applyProxyUser), for `interleave`. */
  const EMAIL_READ = "SELECT id, email, name, is_admin, external_id, proxy_role, proxy_revenue FROM users WHERE email";
  const GHOST = { sub: "ghost-1", email: "ghost@example.com", name: "Gus Ghost", role: "owner" };

  async function setup() {
    const inst = await instance(makeDb);
    /** A sync for Mia with `version`, her values, and `extra` on top. */
    const v = (version: number, extra: Record<string, unknown> = {}) =>
      inst.sync({ sub: MEMBER.sub, email: MEMBER.email, name: MEMBER.name, role: "member", revenue: false, version, ...extra });
    const stored = async (sub: string) => {
      const row = await inst.rt.db.first<{ version: unknown }>("SELECT version FROM proxy_versions WHERE sub = ?", [sub]);
      return row ? Number(row.version) : null;
    };
    return { ...inst, v, stored };
  }

  it("refuses a sync older than one applied, and applies a newer one", async () => {
    const { v, user, stored, counter } = await setup();
    // Older, then newer: both apply.
    const first = await v(1);
    expect(first.json).toMatchObject({ ok: true, changed: true, stale: false, version: 1, user: { email: MEMBER.email, role: "member", is_admin: 0 } });
    expect((await v(2, { role: "admin" })).json).toMatchObject({ ok: true, changed: true, stale: false, version: 2, user: { role: "admin", is_admin: 1 } });
    expect(await stored(MEMBER.sub)).toBe(2);

    // Newer, then older: the older one changes nothing and answers the account as it is, and the version it has.
    const before = counter.writes;
    const late = await v(1, { name: "Old Name", revenue: true });
    expect(late.status).toBe(200);
    expect(late.json).toEqual({ ok: true, changed: false, stale: true, version: 2, user: { ...first.json.user, role: "admin", is_admin: 1 } });
    expect(counter.writes).toBe(before);
    expect(await user(MEMBER.sub)).toMatchObject({ name: MEMBER.name, proxy_role: "admin", is_admin: 1, proxy_revenue: 0 });
    expect(await stored(MEMBER.sub)).toBe(2);

    expect((await v(3, { revenue: true })).json).toMatchObject({ changed: true, stale: false, version: 3, user: { role: "member", revenue: true } });
    expect(await stored(MEMBER.sub)).toBe(3);
  });

  it("applies the same version again: a resend changes nothing, and puts back what a call without a version changed", async () => {
    const { sync, v, user, stored, counter } = await setup();
    await v(5, { role: "admin" });
    const before = counter.writes;
    expect((await v(5, { role: "admin" })).json).toMatchObject({ ok: true, changed: false, stale: false, version: 5, user: { role: "admin" } });
    expect(counter.writes).toBe(before);

    // A call without a version applies and leaves the stored version alone. The same version puts the values back.
    expect((await sync({ sub: MEMBER.sub, email: MEMBER.email, role: "member" })).json).toMatchObject({ changed: true, user: { role: "member" } });
    expect(await stored(MEMBER.sub)).toBe(5);
    expect((await v(5, { role: "admin" })).json).toMatchObject({ changed: true, stale: false, version: 5, user: { role: "admin" } });
    expect((await v(4)).json).toMatchObject({ changed: false, stale: true, version: 5, user: { role: "admin" } });
    expect(await user(MEMBER.sub)).toMatchObject({ proxy_role: "admin" });
  });

  it("keeps calls without a version as they were", async () => {
    const { sync, v, user, stored } = await setup();
    const plain = await sync({ sub: MEMBER.sub, email: MEMBER.email, role: "member" });
    expect(Object.keys(plain.json).sort()).toEqual(["changed", "ok", "user"]);
    expect(await stored(MEMBER.sub)).toBeNull();
    // `null` is the same as no version.
    expect(Object.keys((await sync({ sub: MEMBER.sub, email: MEMBER.email, role: "member", version: null })).json).sort()).toEqual(["changed", "ok", "user"]);
    expect(await stored(MEMBER.sub)).toBeNull();

    // After a call with a version, one without still applies, and isn't ordered.
    await v(3);
    const after = await sync({ sub: MEMBER.sub, email: MEMBER.email, role: "admin" });
    expect(Object.keys(after.json).sort()).toEqual(["changed", "ok", "user"]);
    expect(after.json).toMatchObject({ changed: true, user: { role: "admin" } });
    expect(await stored(MEMBER.sub)).toBe(3);
    expect((await v(2)).json).toMatchObject({ stale: true, version: 3, user: { role: "admin" } });
    expect(await user(MEMBER.sub)).toMatchObject({ proxy_role: "admin" });
  });

  it("refuses a version that isn't a whole number from 1 to 2^53 - 1", async () => {
    const { v, stored } = await setup();
    for (const version of [0, -1, 1.5, "5", true, [5], { n: 5 }, 2 ** 53, 1e300]) {
      const r = await v(version as number);
      expect(r.status, JSON.stringify(version)).toBe(400);
      expect(r.json.error).toContain("`version`");
    }
    expect(await stored(MEMBER.sub)).toBeNull();
    expect((await v(Number.MAX_SAFE_INTEGER)).json).toMatchObject({ ok: true, version: Number.MAX_SAFE_INTEGER });
    expect(await stored(MEMBER.sub)).toBe(Number.MAX_SAFE_INTEGER);
  });

  it("refuses an older re-add after a removal, for an account and for someone OpenRev never knew", async () => {
    const { rt, sync, v, as, user, stored } = await setup();
    await v(1);
    expect((await sync({ sub: MEMBER.sub, role: "removed", version: 3 })).json).toMatchObject({ changed: true, stale: false, version: 3, user: { role: "removed" } });
    expect((await v(2)).json).toMatchObject({ ok: true, changed: false, stale: true, version: 3, user: { role: "removed", is_admin: 0 } });
    expect(await user(MEMBER.sub)).toMatchObject({ proxy_role: "removed" });
    expect((await as(MEMBER)("/api/sites")).status).toBe(401);
    // A newer removal raises the version, also when they're removed already.
    expect((await sync({ sub: MEMBER.sub, role: "removed", version: 5 })).json).toMatchObject({ changed: false, stale: false, version: 5 });
    expect((await v(4)).json).toMatchObject({ stale: true, version: 5 });
    expect((await v(6)).json).toMatchObject({ changed: true, stale: false, version: 6, user: { role: "member" } });
    expect((await as(MEMBER)("/api/sites")).status).toBe(200);

    // Someone removed before they had an account: the note stays, and no account is made.
    expect((await sync({ sub: GHOST.sub, role: "removed", version: 10 })).json).toEqual({ ok: true, user: null, changed: true, stale: false, version: 10 });
    const readd = { sub: GHOST.sub, email: GHOST.email, name: GHOST.name, role: "owner" };
    expect((await sync({ ...readd, version: 9 })).json).toEqual({ ok: true, user: null, changed: false, stale: true, version: 10 });
    expect(await user(GHOST.sub)).toBeNull();
    expect(await rt.db.first("SELECT sub FROM proxy_removals WHERE sub = ?", [GHOST.sub])).not.toBeNull();
    expect((await as(GHOST)("/api/sites")).status).toBe(401);
    // The same removal again changes nothing; a newer one raises the version.
    expect((await sync({ sub: GHOST.sub, role: "removed", version: 10 })).json).toMatchObject({ changed: false, stale: false, version: 10 });
    expect((await sync({ sub: GHOST.sub, role: "removed", version: 11 })).json).toMatchObject({ changed: false, stale: false, version: 11 });
    expect((await sync({ ...readd, version: 10 })).json).toMatchObject({ stale: true, version: 11 });
    // A re-add at that version or newer lets them in.
    expect((await sync({ ...readd, version: 11 })).json).toMatchObject({ changed: true, stale: false, version: 11, user: { email: GHOST.email, role: "owner" } });
    expect(await rt.db.first("SELECT sub FROM proxy_removals WHERE sub = ?", [GHOST.sub])).toBeNull();
    expect((await as(GHOST)("/api/auth/me")).json.user).toMatchObject({ email: GHOST.email, is_admin: 1 });
    expect(await stored(GHOST.sub)).toBe(11);
  });


  it("refuses an older sync whose write comes after a newer one landed", async () => {
    const { rt, sync, v, user, stored } = await setup();
    await v(1);
    // The older sync reads the account, then the newer one is applied, then the older one writes.
    let restore = interleave(rt.db, LINKED_READ, () => v(3, { role: "admin" }));
    expect((await v(2, { revenue: true })).json).toMatchObject({ ok: true, changed: false, stale: true, version: 3, user: { role: "admin" } });
    restore();
    expect(await user(MEMBER.sub)).toMatchObject({ proxy_role: "admin", proxy_revenue: 0 });
    expect(await stored(MEMBER.sub)).toBe(3);

    // An older removal, the same way.
    restore = interleave(rt.db, LINKED_READ, () => v(5));
    expect((await sync({ sub: MEMBER.sub, role: "removed", version: 4 })).json).toMatchObject({ changed: false, stale: true, version: 5, user: { role: "member" } });
    restore();
    expect(await user(MEMBER.sub)).toMatchObject({ proxy_role: "member" });

    // An older sync that would create an account, while a newer removal of that person lands.
    const readd = { sub: GHOST.sub, email: GHOST.email, name: GHOST.name, role: "owner" };
    restore = interleave(rt.db, LINKED_READ, () => sync({ sub: GHOST.sub, role: "removed", version: 7 }));
    expect((await sync({ ...readd, version: 6 })).json).toEqual({ ok: true, user: null, changed: false, stale: true, version: 7 });
    restore();
    expect(await user(GHOST.sub)).toBeNull();
    expect(await rt.db.first("SELECT sub FROM proxy_removals WHERE sub = ?", [GHOST.sub])).not.toBeNull();
  });

  it("writes all of a newer sync's values when an older one landed after the newer one read the account, and says it changed them", async () => {
    const { rt, sync, v, as, user, stored } = await setup();
    const site = (await as(OWNER)("/api/sites", { body: { domain: "shop.example.com" } })).json.site;
    await v(1);
    // The newer sync reads Mia as the member it says she is. An older one makes her an admin before the newer one writes.
    let restore = interleave(rt.db, LINKED_READ, () => v(2, { role: "admin" }));
    expect((await v(3)).json).toMatchObject({ ok: true, changed: true, stale: false, version: 3, user: { role: "member" } });
    restore();
    expect(await user(MEMBER.sub)).toMatchObject({ proxy_role: "member", is_admin: 0 });
    expect((await as(MEMBER)(`/api/sites/${site.id}`)).json.role).toBe("viewer");

    // A newer removal reads her removed already. An older re-add lands before the removal writes.
    await sync({ sub: MEMBER.sub, role: "removed", version: 4 });
    restore = interleave(rt.db, LINKED_READ, () => v(5));
    expect((await sync({ sub: MEMBER.sub, role: "removed", version: 6 })).json).toMatchObject({ ok: true, changed: true, stale: false, version: 6, user: { role: "removed" } });
    restore();
    expect(await user(MEMBER.sub)).toMatchObject({ proxy_role: "removed", is_admin: 0 });
    expect((await as(MEMBER)("/api/sites")).status).toBe(401);

    // The newer sync's address is the one she has. An older one moves it before the newer one writes.
    await v(7, { name: "Mia" });
    restore = interleave(rt.db, LINKED_READ, () => v(8, { email: "old@example.com" }));
    expect((await v(9, { name: "Mia M." })).json).toMatchObject({ changed: true, stale: false, version: 9, user: { email: MEMBER.email, name: "Mia M." } });
    restore();
    expect(await user(MEMBER.sub)).toMatchObject({ email: MEMBER.email, name: "Mia M.", proxy_role: "member" });
    expect(await stored(MEMBER.sub)).toBe(9);

    // With nothing in between, a newer sync that matches the account writes it but says nothing changed.
    expect((await v(10, { name: "Mia M." })).json).toMatchObject({ changed: false, stale: false, version: 10 });
    expect(await stored(MEMBER.sub)).toBe(10);
    expect((await sync({ sub: MEMBER.sub, role: "removed", version: 11 })).json).toMatchObject({ changed: true, version: 11 });
    expect((await sync({ sub: MEMBER.sub, role: "removed", version: 12 })).json).toMatchObject({ changed: false, version: 12 });
    expect(await stored(MEMBER.sub)).toBe(12);
  });

  it("doesn't store a sync's version, or drop rows, when another request beats its write", async () => {
    const { rt, sync, v, as, user, stored } = await setup();
    const site = (await as(OWNER)("/api/sites", { body: { domain: "shop.example.com" } })).json.site;
    const miaId = (await v(1)).json.user.id as string;
    await as(OWNER)(`/api/sites/${site.id}/members/${miaId}`, { method: "PATCH", body: { role: "admin" } });
    // The newer sync reads Mia at her address and makes her an admin. Before it writes, an older one moves her to
    // another address, and someone else takes hers.
    let restore = interleave(rt.db, LINKED_READ, async () => {
      await v(2, { email: "mia.new@example.com" });
      await sync({ sub: "other-1", email: MEMBER.email, role: "member" });
    });
    expect((await v(5, { role: "admin" })).status).toBe(409);
    restore();
    expect(await user(MEMBER.sub)).toMatchObject({ email: "mia.new@example.com", proxy_role: "member", is_admin: 0 });
    expect(await rt.db.first("SELECT role FROM site_members WHERE site_id = ? AND user_id = ?", [site.id, miaId])).toEqual({ role: "admin" });
    expect(await stored(MEMBER.sub)).toBe(2);
    // So a later change with a version between the two still applies.
    expect((await v(4, { email: "mia.new@example.com", role: "admin" })).json).toMatchObject({ changed: true, stale: false, version: 4, user: { role: "admin" } });
    expect(await rt.db.first("SELECT role FROM site_members WHERE site_id = ? AND user_id = ?", [site.id, miaId])).toBeNull();

    // Someone with no account yet: another account takes the address after the sync looked for one.
    restore = interleave(rt.db, EMAIL_READ, () => sync({ sub: "other-2", email: GHOST.email, role: "member" }));
    expect((await sync({ sub: GHOST.sub, email: GHOST.email, name: GHOST.name, role: "owner", version: 5 })).status).toBe(409);
    restore();
    expect(await user(GHOST.sub)).toBeNull();
    expect(await stored(GHOST.sub)).toBe(0);
    expect((await sync({ sub: GHOST.sub, email: "gus@example.com", role: "owner", version: 3 })).json).toMatchObject({ changed: true, stale: false, version: 3 });
    expect(await stored(GHOST.sub)).toBe(3);
  });

  it("answers stale, not 409, when a newer version lands and another account takes the address while it runs", async () => {
    const { rt, sync, v, user, stored } = await setup();
    await v(1);
    // Version 2 reads Mia while the address it moves her to is free. Version 3 lands, then someone else takes it.
    let restore = interleave(rt.db, LINKED_READ, async () => {
      await v(3, { name: "Mia Three" });
      await sync({ sub: "other-1", email: "mia.two@example.com", role: "member" });
    });
    expect((await v(2, { email: "mia.two@example.com" })).json).toMatchObject({ ok: true, changed: false, stale: true, version: 3, user: { email: MEMBER.email } });
    restore();
    expect(await user(MEMBER.sub)).toMatchObject({ email: MEMBER.email, name: "Mia Three" });
    expect(await stored(MEMBER.sub)).toBe(3);

    // Someone with no account: a newer removal lands after the re-add's first read, then someone else takes the address.
    restore = interleave(rt.db, LINKED_READ, async () => {
      await sync({ sub: GHOST.sub, role: "removed", version: 3 });
      await sync({ sub: "other-2", email: GHOST.email, role: "member" });
    });
    expect((await sync({ sub: GHOST.sub, email: GHOST.email, name: GHOST.name, role: "owner", version: 2 })).json).toEqual({ ok: true, user: null, changed: false, stale: true, version: 3 });
    restore();
    // A send that isn't stale still gets the conflict.
    expect((await sync({ sub: GHOST.sub, email: GHOST.email, role: "owner", version: 4 })).status).toBe(409);
    expect(await stored(GHOST.sub)).toBe(3);
  });

  it("links an account in the same write as the rest of a sync", async () => {
    const { rt, sync, as, user, stored } = await setup();
    // Version 3 links Gus's account and makes him an owner. A version-4 removal lands right after that write.
    const local = await createUser(rt.db, { email: GHOST.email, password: "supersecret" });
    let restore = afterBatch(rt.db, "UPDATE users SET external_id", () => sync({ sub: GHOST.sub, role: "removed", version: 4 }));
    expect((await sync({ sub: GHOST.sub, email: GHOST.email, name: GHOST.name, role: "owner", version: 3 })).json).toMatchObject({
      ok: true,
      changed: true,
      stale: false,
      version: 3,
      user: { id: local.id, role: "owner" },
    });
    restore();
    expect(await user(GHOST.sub)).toMatchObject({ id: local.id, proxy_role: "removed", is_admin: 0 });
    expect(await stored(GHOST.sub)).toBe(4);
    expect((await as(GHOST)("/api/sites")).status).toBe(401);

    // A removal that links an account removes it in the same write. A version-6 re-add lands right after it.
    const LEE = { sub: "lee-1", email: "lee@example.com", name: "Lee", role: "admin" };
    const lee = await createUser(rt.db, { email: LEE.email, password: "supersecret" });
    restore = afterBatch(rt.db, "UPDATE users SET external_id", () => sync({ ...LEE, version: 6 }));
    expect((await sync({ sub: LEE.sub, email: LEE.email, role: "removed", version: 5 })).json).toMatchObject({ changed: true, stale: false, version: 5, user: { id: lee.id, role: "removed" } });
    restore();
    expect(await user(LEE.sub)).toMatchObject({ id: lee.id, proxy_role: "admin", is_admin: 1 });
    expect(await stored(LEE.sub)).toBe(6);
  });

  it("keeps a removal note when a re-add's write doesn't create or link the account", async () => {
    const { rt, sync, as, user, stored } = await setup();
    const note = () => rt.db.first("SELECT sub FROM proxy_removals WHERE sub = ?", [GHOST.sub]);
    await sync({ sub: GHOST.sub, role: "removed", version: 3 });
    // Someone else takes the address after the re-add looked for an account with it: the insert writes nothing.
    let restore = interleave(rt.db, EMAIL_READ, () => sync({ sub: "other-1", email: GHOST.email, role: "member" }));
    expect((await sync({ sub: GHOST.sub, email: GHOST.email, name: GHOST.name, role: "owner", version: 5 })).status).toBe(409);
    restore();
    expect(await note()).not.toBeNull();
    expect(await stored(GHOST.sub)).toBe(3);
    // So a token signed before the removal still can't create their account, at another address.
    expect((await as({ ...GHOST, email: "gus@example.com" })("/api/sites")).status).toBe(401);
    expect(await user(GHOST.sub)).toBeNull();

    // The same without a version, when the account the re-add would link is linked to someone else meanwhile.
    await createUser(rt.db, { email: "gus.local@example.com", password: "supersecret" });
    restore = interleave(rt.db, EMAIL_READ, () => sync({ sub: "other-2", email: "gus.local@example.com", role: "member" }));
    expect((await sync({ sub: GHOST.sub, email: "gus.local@example.com", role: "owner" })).status).toBe(409);
    restore();
    expect(await note()).not.toBeNull();
    expect((await as({ ...GHOST, email: "gus@example.com" })("/api/sites")).status).toBe(401);

    // A re-add that creates the account takes the note back.
    expect((await sync({ sub: GHOST.sub, email: "gus@example.com", role: "owner", version: 6 })).json).toMatchObject({ changed: true, stale: false, version: 6 });
    expect(await note()).toBeNull();
    expect(await stored(GHOST.sub)).toBe(6);
  });

  it("moves the address in the same write as the rest of a sync", async () => {
    const { rt, sync, v, user, stored } = await setup();
    await v(1);
    // Version 3 moves Mia's address and makes her an admin. A version-4 removal lands right after that write.
    const restore = afterBatch(rt.db, "UPDATE users SET email = ? WHERE id = ? AND email = ? AND (SELECT COUNT(*)", () =>
      sync({ sub: MEMBER.sub, role: "removed", version: 4 }),
    );
    expect((await v(3, { email: "mia.new@example.com", role: "admin" })).json).toMatchObject({
      ok: true,
      changed: true,
      stale: false,
      version: 3,
      user: { email: "mia.new@example.com", role: "admin" },
    });
    restore();
    expect(await user(MEMBER.sub)).toMatchObject({ email: "mia.new@example.com", proxy_role: "removed", is_admin: 0 });
    expect(await stored(MEMBER.sub)).toBe(4);
  });

  it("stores a removal's version when a token finishes removing an account it made meanwhile", async () => {
    const { rt, sync, as, user, stored } = await setup();
    // The removal reads no account. A token creates one, and stops before it looks for a removal. The removal writes;
    // then the token looks, finds the removal and removes the account; then the removal goes on.
    const { batch } = rt.db;
    let inserted!: () => void;
    const tokenInserted = new Promise<void>((resolve) => (inserted = resolve));
    let resume!: () => void;
    const removalWrote = new Promise<void>((resolve) => (resume = resolve));
    let signIn: Promise<{ status: number }> | undefined;
    rt.db.batch = async (statements) => {
      const results = await batch(statements);
      const starts = (prefix: string) => statements.some((s) => s.sql.trimStart().startsWith(prefix));
      if (starts("INSERT INTO users")) {
        inserted();
        await removalWrote;
      } else if (starts("INSERT INTO proxy_removals")) {
        resume();
        await signIn;
      }
      return results;
    };
    const restore = interleave(rt.db, LINKED_READ, async () => {
      signIn = as(GHOST)("/api/sites");
      await tokenInserted;
    });
    try {
      expect((await sync({ sub: GHOST.sub, role: "removed", version: 7 })).json).toMatchObject({ ok: true, stale: false, version: 7 });
    } finally {
      restore();
      rt.db.batch = batch;
    }
    expect((await signIn!).status).toBe(401);
    expect(await user(GHOST.sub)).toMatchObject({ proxy_role: "removed", is_admin: 0 });
    expect(await stored(GHOST.sub)).toBe(7);
    // So an older re-add is stale.
    expect((await sync({ sub: GHOST.sub, email: GHOST.email, name: GHOST.name, role: "owner", version: 6 })).json).toMatchObject({ stale: true, version: 7 });
    expect(await user(GHOST.sub)).toMatchObject({ proxy_role: "removed" });
  });

  it("drops an admin's lesser rows only in the write that leaves the account as the sync says", async () => {
    const { rt, sync, v, as, user } = await setup();
    const site = (await as(OWNER)("/api/sites", { body: { domain: "shop.example.com" } })).json.site;
    const miaId = (await v(1, { role: "admin" })).json.user.id as string;
    // A row from before the proxy made her an admin.
    await rt.db.run("INSERT INTO site_members (site_id, user_id, role, created_at) VALUES (?, ?, ?, CAST(? AS BIGINT))", [site.id, miaId, "admin", Date.now()]);
    const row = () => rt.db.first("SELECT role FROM site_members WHERE site_id = ? AND user_id = ?", [site.id, miaId]);
    // Version 5 reads Mia as the admin it says she is. Before it writes, her address changes, and someone else takes the
    // old one: version 5 answers 409.
    const restore = interleave(rt.db, LINKED_READ, async () => {
      await rt.db.run("UPDATE users SET email = ? WHERE id = ?", ["mia.new@example.com", miaId]);
      await sync({ sub: "other-1", email: MEMBER.email, role: "member" });
    });
    expect((await v(5, { role: "admin" })).status).toBe(409);
    restore();
    expect(await row()).toEqual({ role: "admin" });
    // A sync without a version then makes her a member: the row still gives her that website.
    expect((await sync({ sub: MEMBER.sub, email: "mia.new@example.com", role: "member" })).json).toMatchObject({ user: { role: "member" } });
    expect(await user(MEMBER.sub)).toMatchObject({ is_admin: 0 });
    expect(await row()).toEqual({ role: "admin" });
  });

  it("links an account only while it has the address the sync found it by", async () => {
    const { rt, sync, stored } = await setup();
    // The account's owner changes its address after the sync found it by the old one.
    const local = await createUser(rt.db, { email: GHOST.email, password: "supersecret" });
    let restore = interleave(rt.db, EMAIL_READ, () => rt.db.run("UPDATE users SET email = ? WHERE id = ?", ["gus.new@example.com", local.id]));
    const made = await sync({ sub: GHOST.sub, email: GHOST.email, name: GHOST.name, role: "owner", version: 3 });
    restore();
    // Nobody has the address now: the sync makes a new account with it, and leaves the other one alone.
    expect(made.json).toMatchObject({ changed: true, stale: false, version: 3, user: { email: GHOST.email, role: "owner" } });
    expect(made.json.user.id).not.toBe(local.id);
    expect(await rt.db.first("SELECT external_id, email FROM users WHERE id = ?", [local.id])).toEqual({ external_id: null, email: "gus.new@example.com" });
    expect(await stored(GHOST.sub)).toBe(3);

    // A removal that would link an account: the account at its new address keeps its way in.
    const LEE = { sub: "lee-1", email: "lee@example.com" };
    const lee = await createUser(rt.db, { email: LEE.email, password: "supersecret" });
    await createSession(rt.db, lee.id);
    restore = interleave(rt.db, EMAIL_READ, () => rt.db.run("UPDATE users SET email = ? WHERE id = ?", ["lee.new@example.com", lee.id]));
    expect((await sync({ sub: LEE.sub, email: LEE.email, role: "removed", version: 2 })).json).toMatchObject({ ok: true, user: null, stale: false, version: 2 });
    restore();
    expect(await rt.db.first("SELECT external_id, proxy_role FROM users WHERE id = ?", [lee.id])).toEqual({ external_id: null, proxy_role: null });
    expect(await rt.db.first("SELECT user_id FROM auth_sessions WHERE user_id = ?", [lee.id])).not.toBeNull();
    expect(await rt.db.first("SELECT sub FROM proxy_removals WHERE sub = ?", [LEE.sub])).not.toBeNull();
    expect(await stored(LEE.sub)).toBe(2);
  });

  it.each([
    ["without a version", {}],
    ["with a version", { version: 4 }],
  ])("links an account to a token only while it has the address the token found it by, %s", async (_, extra) => {
    const { rt, as, user } = await setup();
    // The account's owner changes its address after the token found it by the old one.
    const local = await createUser(rt.db, { email: GHOST.email, password: "supersecret" });
    const restore = interleave(rt.db, EMAIL_READ, () => rt.db.run("UPDATE users SET email = ? WHERE id = ?", ["gus.new@example.com", local.id]));
    const me = await as({ ...GHOST, ...extra })("/api/auth/me");
    restore();
    // Nobody has the address now: the token signs in to a new account with it, and leaves the other one alone.
    expect(me.json.user).toMatchObject({ email: GHOST.email, is_admin: 1 });
    expect(me.json.user.id).not.toBe(local.id);
    expect(await user(GHOST.sub)).toMatchObject({ id: me.json.user.id, email: GHOST.email, proxy_role: "owner" });
    expect(await rt.db.first("SELECT external_id, email FROM users WHERE id = ?", [local.id])).toEqual({ external_id: null, email: "gus.new@example.com" });
  });

  it.each([
    ["with versions", true],
    ["without versions", false],
  ])("answers a committed address move as applied when a newer call moves the address on right after it, %s", async (_, versioned) => {
    const { rt, sync, user, stored } = await setup();
    const mia = (email: string, version: number) =>
      sync({ sub: MEMBER.sub, email, name: MEMBER.name, role: "member", revenue: false, ...(versioned ? { version } : {}) });
    await mia(MEMBER.email, 1);
    // Right after the move to the second address commits, before it reads the address again, a newer call moves it on.
    const restore = afterBatch(rt.db, "UPDATE users SET email = ?, name = COALESCE", () => mia("mia.3@example.com", 3));
    const moved = await mia("mia.2@example.com", 2);
    restore();
    expect(moved.json).toMatchObject({ ok: true, changed: true, user: { email: "mia.2@example.com" } });
    if (versioned) {
      expect(moved.json).toMatchObject({ stale: false, version: 2 });
      expect(await stored(MEMBER.sub)).toBe(3);
    }
    // The newer address stays: the first call doesn't move it back.
    expect(await user(MEMBER.sub)).toMatchObject({ email: "mia.3@example.com" });
  });

  it("answers stale when a newer removal lands before a resent removal finds the note", async () => {
    const { rt, sync, stored } = await setup();
    await sync({ sub: GHOST.sub, role: "removed", version: 5 });
    // The resend reads the stored version (5, its own), then a newer removal lands before it looks for the note.
    const restore = interleave(rt.db, LINKED_READ, () => sync({ sub: GHOST.sub, role: "removed", version: 6 }));
    const resend = await sync({ sub: GHOST.sub, role: "removed", version: 5 });
    restore();
    expect(resend.json).toMatchObject({ ok: true, user: null, changed: false, stale: true, version: 6 });
    expect(await stored(GHOST.sub)).toBe(6);
  });

  it("keeps the name the account has when a sync without one writes", async () => {
    const { rt, sync, v, user, stored } = await setup();
    await v(1);
    // The newer sync sends no name. An older one renames Mia after the newer one read her, before it writes.
    const restore = interleave(rt.db, LINKED_READ, () => v(2, { name: "Sam" }));
    expect((await sync({ sub: MEMBER.sub, email: MEMBER.email, role: "member", version: 3 })).json).toMatchObject({ stale: false, version: 3, user: { name: "Sam" } });
    restore();
    expect(await user(MEMBER.sub)).toMatchObject({ name: "Sam" });
    expect(await stored(MEMBER.sub)).toBe(3);
    // A name sent with the call still replaces it.
    expect((await v(4, { name: "Mia" })).json).toMatchObject({ changed: true, user: { name: "Mia" } });
  });

  it("signs a token older than the stored version in as the account as it is, and writes nothing", async () => {
    const { v, as, user, counter } = await setup();
    await v(5, { role: "admin" });
    const stale = { ...MEMBER, name: "Old Name", version: 4 };
    expect((await as(stale)("/api/auth/me")).json.user).toMatchObject({ email: MEMBER.email, name: MEMBER.name, is_admin: 1 });
    const before = counter.writes;
    expect((await as(stale)("/api/sites")).status).toBe(200);
    expect((await as(stale)("/api/admin/users")).status).toBe(200);
    expect(counter.writes).toBe(before);
    expect(await user(MEMBER.sub)).toMatchObject({ name: MEMBER.name, proxy_role: "admin", is_admin: 1 });
  });

  it("applies a token at the stored version or newer, without raising the stored version", async () => {
    const { v, as, user, stored } = await setup();
    await v(5, { role: "admin" });
    expect((await as({ ...MEMBER, role: "admin", name: "Mia M.", version: 5 })("/api/auth/me")).json.user).toMatchObject({ name: "Mia M.", is_admin: 1 });
    expect((await as({ ...MEMBER, role: "admin", name: "Mia M.", revenue: true, version: 7 })("/api/auth/me")).json.user).toMatchObject({ name: "Mia M." });
    expect(await user(MEMBER.sub)).toMatchObject({ name: "Mia M.", proxy_revenue: 1 });
    expect(await stored(MEMBER.sub)).toBe(5);
    // So a sync between the two still applies.
    expect((await v(6)).json).toMatchObject({ stale: false, version: 6, user: { role: "member", name: MEMBER.name } });
    // A token without a version applies as before.
    expect((await as({ ...MEMBER, name: "Mia" })("/api/auth/me")).json.user).toMatchObject({ name: "Mia" });
    expect(await stored(MEMBER.sub)).toBe(6);
  });

  it("never lets a token bring back someone the proxy removed, whatever its version", async () => {
    const { sync, v, as, user } = await setup();
    await v(1);
    await sync({ sub: MEMBER.sub, role: "removed", version: 8 });
    expect((await as({ ...MEMBER, version: 9 })("/api/sites")).status).toBe(401);
    expect(await user(MEMBER.sub)).toMatchObject({ proxy_role: "removed" });
    await sync({ sub: GHOST.sub, role: "removed", version: 2 });
    expect((await as({ ...GHOST, version: 3 })("/api/sites")).status).toBe(401);
    expect(await user(GHOST.sub)).toBeNull();
  });

  it("refuses a token older than the stored version for someone with no account, and creates it at that version", async () => {
    const { sync, v, as, user, stored } = await setup();
    await as(OWNER)("/api/auth/me");
    // An admin deletes the account a sync made.
    const mia = (await v(5)).json.user.id as string;
    expect((await as(OWNER)(`/api/admin/users/${mia}`, { method: "DELETE" })).status).toBe(200);
    expect((await as({ ...MEMBER, version: 4 })("/api/sites")).status).toBe(401);
    expect(await user(MEMBER.sub)).toBeNull();
    expect((await as({ ...MEMBER, version: 5 })("/api/auth/me")).json.user).toMatchObject({ email: MEMBER.email });
    expect(await stored(MEMBER.sub)).toBe(5);

    // A token with a version for someone no sync told OpenRev about signs in, and any sync with a version applies after it.
    expect((await as({ ...GHOST, version: 40 })("/api/auth/me")).json.user).toMatchObject({ email: GHOST.email });
    expect(await stored(GHOST.sub)).toBe(0);
    expect((await sync({ sub: GHOST.sub, email: GHOST.email, role: "member", version: 1 })).json).toMatchObject({ stale: false, version: 1, user: { role: "member" } });
  });

  it("signs in a token older than a sync that made the account while the token looked for it", async () => {
    const { rt, v, as, user } = await setup();
    // The sync gives the account another address than the token's.
    let restore = interleave(rt.db, LINKED_READ, () => v(2, { email: "mia.new@example.com", name: "Mia New" }));
    expect((await as({ ...MEMBER, name: "Mia Old", version: 1 })("/api/auth/me")).json.user).toMatchObject({ email: "mia.new@example.com", name: "Mia New" });
    restore();
    expect(await user(MEMBER.sub)).toMatchObject({ email: "mia.new@example.com", name: "Mia New" });

    // The same address: the token finds the account by email, linked to them now.
    const GUS = { ...GHOST, role: "member" };
    restore = interleave(rt.db, LINKED_READ, () => v(2, { sub: GUS.sub, email: GUS.email, name: "Gus New" }));
    expect((await as({ ...GUS, name: "Gus Old", version: 1 })("/api/auth/me")).json.user).toMatchObject({ email: GUS.email, name: "Gus New" });
    restore();
    expect(await user(GUS.sub)).toMatchObject({ name: "Gus New" });
  });

  it("doesn't let a token whose read came before a newer sync write its older claims", async () => {
    const { rt, v, as, user } = await setup();
    await v(1);
    const restore = interleave(rt.db, LINKED_READ, () => v(2, { name: "Mia New" }));
    expect((await as({ ...MEMBER, name: "Mia Old", version: 1 })("/api/auth/me")).json.user).toMatchObject({ name: "Mia New" });
    restore();
    expect(await user(MEMBER.sub)).toMatchObject({ name: "Mia New" });
  });

  /**
   * PostgreSQL: the first batch that `match` picks stops on a lock another connection holds, so it stays uncommitted
   * until `release`. It stops at its end, or before the statement `at` picks. Locks, not timers, hold each step in place.
   */
  async function holdBatch(db: Database, match: (statements: Statement[]) => boolean, at: (statements: Statement[]) => number = (s) => s.length) {
    const key = 1 + Math.floor(Math.random() * 2 ** 30);
    const { batch } = db;
    db.batch = async (statements) => {
      if (!match(statements)) return batch(statements);
      db.batch = batch;
      const i = at(statements);
      const results = await batch([...statements.slice(0, i), { sql: "SELECT pg_advisory_xact_lock(CAST(? AS BIGINT))", params: [key] }, ...statements.slice(i)]);
      return [...results.slice(0, i), ...results.slice(i + 1)];
    };
    const holder = await postgresDatabase(TEST_DATABASE_URL!, { max: 1 });
    await holder.first("SELECT pg_advisory_lock(CAST(? AS BIGINT))", [key]);
    return {
      /** Resolves once the held batch has run its statements and waits on the lock. */
      reached: () => waitUntil(holder, "SELECT 1 AS one FROM pg_locks WHERE locktype = 'advisory' AND CAST(objid AS BIGINT) = CAST(? AS BIGINT) AND NOT granted", [key]),
      /** Resolves once another statement starting with `prefix` waits on a lock. */
      waiting: (prefix: string) => waitUntil(holder, "SELECT 1 AS one FROM pg_stat_activity WHERE wait_event_type = 'Lock' AND query LIKE ?", [`${prefix}%`]),
      release: () => holder.first("SELECT pg_advisory_unlock(CAST(? AS BIGINT))", [key]),
      done: async () => {
        db.batch = batch;
        await holder.close?.();
      },
    };
  }
  const versionWrite = (statements: Statement[]) => !!statements[0]?.sql.startsWith("INSERT INTO proxy_versions");

  it.runIf(name === "postgres")("refuses an older sync that waits for a newer one to commit", async () => {
    // A newer sync has written but not committed. An older one reads the account as it was, then waits on the person's
    // row in proxy_versions. Once the newer one commits, the older one must change nothing.
    const { rt, v, user, stored } = await setup();
    await v(1);
    const hold = await holdBatch(rt.db, versionWrite);
    try {
      const newer = v(3, { role: "admin" });
      await hold.reached();
      const older = v(2, { revenue: true });
      await hold.waiting("INSERT INTO proxy_versions");
      await hold.release();
      expect((await newer).json).toMatchObject({ ok: true, changed: true, stale: false, version: 3 });
      expect((await older).json).toMatchObject({ ok: true, changed: false, stale: true, version: 3, user: { role: "admin" } });
    } finally {
      await hold.done();
    }
    expect(await user(MEMBER.sub)).toMatchObject({ proxy_role: "admin", proxy_revenue: 0 });
    expect(await stored(MEMBER.sub)).toBe(3);
  });

  it.runIf(name === "postgres")("refuses an older re-add that waits for a newer removal of someone OpenRev never knew", async () => {
    // Neither has a row in proxy_versions to start with: the re-add waits on the row the removal is inserting.
    const { rt, sync, user, stored } = await setup();
    const hold = await holdBatch(rt.db, versionWrite);
    try {
      const removal = sync({ sub: GHOST.sub, role: "removed", version: 2 });
      await hold.reached();
      const readd = sync({ sub: GHOST.sub, email: GHOST.email, name: GHOST.name, role: "owner", version: 1 });
      await hold.waiting("INSERT INTO proxy_versions");
      await hold.release();
      expect((await removal).json).toEqual({ ok: true, user: null, changed: true, stale: false, version: 2 });
      expect((await readd).json).toEqual({ ok: true, user: null, changed: false, stale: true, version: 2 });
    } finally {
      await hold.done();
    }
    expect(await user(GHOST.sub)).toBeNull();
    expect(await rt.db.first("SELECT sub FROM proxy_removals WHERE sub = ?", [GHOST.sub])).not.toBeNull();
    expect(await stored(GHOST.sub)).toBe(2);
  });

  it.runIf(name === "postgres")("doesn't let a token write its claims after a newer sync commits while it waits", async () => {
    const { rt, v, as, user, stored } = await setup();
    await v(1);
    const hold = await holdBatch(rt.db, versionWrite);
    try {
      const newer = v(2, { name: "Mia New" });
      await hold.reached();
      const signIn = as({ ...MEMBER, name: "Mia Old", version: 1 })("/api/auth/me");
      await hold.waiting("INSERT INTO proxy_versions");
      await hold.release();
      expect((await newer).json).toMatchObject({ stale: false, version: 2 });
      expect((await signIn).json.user).toMatchObject({ name: "Mia New" });
    } finally {
      await hold.done();
    }
    expect(await user(MEMBER.sub)).toMatchObject({ name: "Mia New" });
    expect(await stored(MEMBER.sub)).toBe(2);
  });

  it.runIf(name === "postgres").each([
    ["before it writes its version", (s: Statement[]) => s.length - 1],
    ["after it writes its version", (s: Statement[]) => s.length],
  ])("removes an account a token commits while a removal's batch runs, %s, and stores the version", async (_, at) => {
    // The removal's batch finds no account and stays uncommitted. A token creates the account meanwhile, can't see the
    // note yet, and signs in. Once the removal commits, it must still remove that account and store its version.
    const { rt, sync, as, user, stored } = await setup();
    const hold = await holdBatch(rt.db, (s) => s.some((st) => st.sql.startsWith("INSERT INTO proxy_removals")), at);
    try {
      const removal = sync({ sub: GHOST.sub, role: "removed", version: 7 });
      await hold.reached();
      expect((await as(GHOST)("/api/auth/me")).json.user).toMatchObject({ email: GHOST.email });
      await hold.release();
      expect((await removal).json).toMatchObject({ ok: true, stale: false, version: 7, user: { role: "removed" } });
    } finally {
      await hold.done();
    }
    expect(await user(GHOST.sub)).toMatchObject({ proxy_role: "removed", is_admin: 0 });
    expect(await stored(GHOST.sub)).toBe(7);
    expect((await sync({ sub: GHOST.sub, email: GHOST.email, name: GHOST.name, role: "owner", version: 6 })).json).toMatchObject({ stale: true, version: 7 });
    expect((await as(GHOST)("/api/sites")).status).toBe(401);
  });

  it.runIf(name === "postgres")("stores a removal's version when a token finished the removal before the removal looked again", async () => {
    // The removal's batch stops before it writes its version. A token creates the account meanwhile, so the version
    // write changes nothing. After the commit, a token sees the note and removes the account. The removal is done
    // then, but its version isn't stored: it must read again and store it.
    const { rt, sync, as, user, stored } = await setup();
    const hold = await holdBatch(rt.db, (s) => s.some((st) => st.sql.startsWith("INSERT INTO proxy_removals")), (s) => s.length - 1);
    const { first } = rt.db;
    try {
      const removal = sync({ sub: GHOST.sub, role: "removed", version: 7 });
      await hold.reached();
      expect((await as(GHOST)("/api/auth/me")).json.user).toMatchObject({ email: GHOST.email });
      let pending = true;
      rt.db.first = (async (sql: string, params?: SqlValue[]) => {
        if (pending && sql.startsWith("SELECT CASE WHEN EXISTS (SELECT 1 FROM proxy_removals")) {
          pending = false;
          expect((await as(GHOST)("/api/sites")).status).toBe(401);
        }
        return first(sql, params);
      }) as Database["first"];
      await hold.release();
      expect((await removal).json).toMatchObject({ ok: true, stale: false, version: 7 });
      expect(pending).toBe(false);
    } finally {
      rt.db.first = first;
      await hold.done();
    }
    expect(await user(GHOST.sub)).toMatchObject({ proxy_role: "removed", is_admin: 0 });
    expect(await stored(GHOST.sub)).toBe(7);
    expect((await sync({ sub: GHOST.sub, email: GHOST.email, name: GHOST.name, role: "owner", version: 6 })).json).toMatchObject({ stale: true, version: 7 });
  });

  it.runIf(name === "postgres")("takes the removal note before the account, like a token finishing a removal", async () => {
    // The note is there already. A token made an account after the removal read none. The removal's batch has removed
    // that account and stays uncommitted; then a token finishes the removal. Both take the note first, so the token
    // waits, and neither request fails on a deadlock.
    const { rt, sync, as, user, stored } = await setup();
    await sync({ sub: GHOST.sub, role: "removed", version: 1 });
    const restore = interleave(rt.db, LINKED_READ, () =>
      rt.db.run(
        "INSERT INTO users (id, email, name, password_hash, is_admin, created_at, external_id, proxy_role, proxy_revenue) VALUES (?, ?, ?, ?, 1, CAST(? AS BIGINT), ?, 'owner', 0)",
        ["ghost-account", GHOST.email, GHOST.name, NO_PASSWORD, Date.now(), GHOST.sub],
      ),
    );
    const hold = await holdBatch(
      rt.db,
      (s) => s.some((st) => st.sql.startsWith("INSERT INTO proxy_removals")),
      (s) => s.findIndex((st) => st.sql.startsWith("UPDATE users SET proxy_role = 'removed'")) + 1,
    );
    try {
      const removal = sync({ sub: GHOST.sub, role: "removed", version: 2 });
      await hold.reached();
      restore();
      const signIn = as(GHOST)("/api/sites");
      await hold.waiting("UPDATE ");
      await hold.release();
      expect((await removal).json).toMatchObject({ ok: true, stale: false, version: 2 });
      expect((await signIn).status).toBe(401);
    } finally {
      restore();
      await hold.done();
    }
    expect(await user(GHOST.sub)).toMatchObject({ proxy_role: "removed", is_admin: 0 });
    expect(await stored(GHOST.sub)).toBe(2);
  });
});
