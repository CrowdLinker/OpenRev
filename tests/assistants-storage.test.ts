import { createHash } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { migrations } from "../src/server/db/migrations";
import { createApp } from "../src/server/app";
import type { Runtime } from "../src/server/context";
import type { Database } from "../src/server/db/types";
import {
  appFromDocument,
  appFromRegistration,
  documentUrl,
  isChallenge,
  redirectAllowed,
  redirectUrl,
  redirectWith,
  sameResource,
  secureBase,
  verifierMatches,
} from "../src/server/lib/assistants";
import { deleteSiteStatements } from "../src/server/routes/sites";
import {
  ACCESS_TTL,
  allowApp,
  cleanAssistants,
  CODE_TTL,
  disconnectAssistant,
  exchangeCode,
  findApp,
  grantableSites,
  listAssistants,
  MAX_OPENED_APPS,
  MAX_REFRESHES,
  MAX_REUSES,
  MAX_UNUSED_APPS,
  REFRESH_SLACK,
  REFRESH_TTL,
  refreshTokens,
  registerApp,
  revokeToken,
  verifyAccessToken,
  type App,
} from "../src/server/services/assistants";
import { createSession, createUser } from "../src/server/services/auth";
import { newPasswordLink, usePasswordLink, type LinkAccount } from "../src/server/services/password-reset";
import { applyProxyUser } from "../src/server/services/proxy-users";
import { getPublic } from "../src/runtime/public-post";
import { realPostgresDb, TEST_DATABASE_URL, testDb, testRuntime } from "./helpers";
import { pgliteDb } from "./pglite";

// Connecting an assistant by signing in: the rules (lib/assistants.ts) and what's stored (services/assistants.ts).

const CLAUDE = "https://claude.example/oauth/client";
const document = (extra: Record<string, unknown> = {}) =>
  JSON.stringify({ client_id: CLAUDE, client_name: "Claude", redirect_uris: ["https://claude.example/callback"], token_endpoint_auth_method: "none", ...extra });

describe("return addresses", () => {
  it("accepts https, and http only on the person's own computer", () => {
    for (const ok of ["https://claude.ai/api/mcp/auth_callback", "https://a.example/cb?x=1", "http://localhost/callback", "http://127.0.0.1:3118/callback", "http://[::1]:1/cb"]) {
      expect(redirectUrl(ok), ok).not.toBeNull();
    }
    for (const bad of [
      "https://\u0430pple.example/cb", // the first letter is Cyrillic
      "http://a.example/cb",
      "http://localhost.evil.example/cb",
      "http://10.0.0.1/cb",
      "javascript:alert(1)",
      "JaVaScRiPt:alert(1)",
      "data:text/html,x",
      "cursor://callback",
      "//evil.example/cb",
      "/cb",
      "https:evil.example",
      "https:/evil.example",
      "https:///evil.example",
      "https://user:pass@a.example/cb",
      "https://a.example/cb#part",
      "https://a.example\\@evil.example/",
      " https://a.example/cb",
      "https://a.example/c b",
      "https://a.example/cb\n",
      "https://bücher.example/cb",
      `https://a.example/${"x".repeat(2000)}`,
      "",
      null,
      undefined,
      42,
      ["https://a.example/cb"],
    ]) {
      expect(redirectUrl(bad), String(bad)).toBeNull();
    }
  });

  it("matches the registered address letter for letter", () => {
    const registered = ["https://claude.ai/api/mcp/auth_callback"];
    expect(redirectAllowed(registered[0], registered)).toBe(true);
    for (const other of [
      "https://claude.ai/api/mcp/auth_callback/",
      "https://claude.ai/api/mcp/auth_callback?x=1",
      "https://claude.ai/api/mcp/auth_callback/../../evil",
      "https://claude.ai:8443/api/mcp/auth_callback",
      "https://CLAUDE.ai/api/mcp/auth_callback",
      "https://claude.ai.evil.example/api/mcp/auth_callback",
      "https://evil.claude.ai/api/mcp/auth_callback",
      "http://claude.ai/api/mcp/auth_callback",
      "https://claude.ai/api/mcp/auth%5Fcallback",
    ]) {
      expect(redirectAllowed(other, registered), other).toBe(false);
    }
  });

  it("lets only the port differ on the person's own computer", () => {
    const registered = ["http://localhost/callback", "https://a.example/cb"];
    expect(redirectAllowed("http://localhost:3118/callback", registered)).toBe(true);
    for (const other of ["http://127.0.0.1:3118/callback", "http://localhost:3118/other", "http://localhost:3118/callback?x=1", "https://localhost:3118/callback", "https://a.example:444/cb"]) {
      expect(redirectAllowed(other, registered), other).toBe(false);
    }
  });

  it("adds the answer without changing the registered part", () => {
    expect(redirectWith("https://a.example/cb", { code: "x y", state: "a&b=c", iss: null })).toBe("https://a.example/cb?code=x+y&state=a%26b%3Dc");
    expect(redirectWith("https://a.example/cb?t=%41", { error: "access_denied" })).toBe("https://a.example/cb?t=%41&error=access_denied");
  });

  it("knows which servers can sign assistants in, and which address is theirs", () => {
    expect(secureBase("https://a.example/stats")).toBe(true);
    expect(secureBase("http://localhost:3000")).toBe(true);
    expect(secureBase("http://a.example")).toBe(false);
    expect(sameResource("https://A.example/mcp/", "https://a.example/mcp")).toBe(true);
    for (const other of ["https://a.example", "https://a.example/other/mcp", "https://b.example/mcp", "http://a.example/mcp", "https://a.example/mcp?x=1", "nonsense"]) {
      expect(sameResource(other, "https://a.example/mcp"), other).toBe(false);
    }
  });
});

describe("PKCE", () => {
  it("accepts the S256 example of RFC 7636 and nothing else", async () => {
    const challenge = "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM";
    expect(isChallenge(challenge)).toBe(true);
    expect(await verifierMatches("dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk", challenge)).toBe(true);
    expect(await verifierMatches("dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXl", challenge)).toBe(false);
    // The "plain" method would accept the challenge itself.
    expect(await verifierMatches(challenge, challenge)).toBe(false);
    for (const bad of ["", "short", "x".repeat(129), null, undefined, 1]) expect(await verifierMatches(bad, challenge)).toBe(false);
    for (const bad of ["", challenge + "=", challenge.slice(1), null]) expect(isChallenge(bad)).toBe(false);
  });
});

describe("apps that describe themselves at an address", () => {
  it("only takes https addresses with a path, on a public host", () => {
    expect(documentUrl("https://claude.ai/oauth/mcp-oauth-client-metadata")?.host).toBe("claude.ai");
    for (const bad of [
      "https://claude.ai",
      "https://claude.ai/",
      "http://claude.ai/x",
      "https://localhost/x",
      "https://127.0.0.1/x",
      "https://169.254.169.254/latest/meta-data",
      "https://[::1]/x",
      "https://db.internal/x",
      "https://intranet/x",
      "https://user@claude.ai/x",
      "https://claude.ai:8443/x",
      "https://claude.ai/a/../x",
      "https://CLAUDE.ai/x",
      "https://claude.ai/x#y",
      "app_1234",
    ]) {
      expect(documentUrl(bad), bad).toBeNull();
    }
  });

  it("reads the documents ChatGPT, Claude and Claude Code publish", () => {
    const chatgpt = "https://chatgpt.com/oauth/client.json";
    expect(
      appFromDocument(
        chatgpt,
        JSON.stringify({
          client_id: chatgpt,
          redirect_uris: ["https://chatgpt.com/connector_platform_oauth_redirect"],
          client_name: "ChatGPT",
          token_endpoint_auth_method: "private_key_jwt",
          token_endpoint_auth_methods_supported: ["none", "private_key_jwt"],
          jwks_uri: "https://chatgpt.com/oauth/jwks.json",
        }),
      ),
    ).toEqual({ name: "ChatGPT", redirectUris: ["https://chatgpt.com/connector_platform_oauth_redirect"] });
    const code = "https://claude.ai/oauth/claude-code-client-metadata";
    const redirects = ["http://localhost/callback", "http://127.0.0.1/callback"];
    expect(appFromDocument(code, JSON.stringify({ client_id: code, client_name: "Claude Code", redirect_uris: redirects, token_endpoint_auth_method: "none" })).redirectUris).toEqual(redirects);
  });

  it("refuses a document that isn't about that address, returns elsewhere, or can't be used", () => {
    expect(appFromDocument(CLAUDE, document()).name).toBe("Claude");
    for (const extra of [
      { client_id: "https://claude.example/oauth/other" },
      { client_id: undefined },
      { redirect_uris: ["https://claude.example/callback", "https://evil.example/callback"] },
      { redirect_uris: ["https://sub.claude.example/callback"] },
      { redirect_uris: ["javascript:alert(1)"] },
      { redirect_uris: [] },
      { redirect_uris: "https://claude.example/callback" },
      { client_secret: "x" },
      { token_endpoint_auth_method: "private_key_jwt" },
      { token_endpoint_auth_methods_supported: ["private_key_jwt"] },
    ]) {
      expect(() => appFromDocument(CLAUDE, document(extra)), JSON.stringify(extra)).toThrow(/can't be used/);
    }
    for (const text of ["", "<html>", "null", "[]", "3"]) expect(() => appFromDocument(CLAUDE, text)).toThrow(/can't be used/);
  });

  it("cleans the name an app gives itself", () => {
    const name = (client_name: unknown) => appFromRegistration({ redirect_uris: ["https://a.example/cb"], client_name }).name;
    expect(name("  Chat\u202eGPT\n\u200b app ")).toBe("Chat GPT app");
    expect(name("x".repeat(200))).toHaveLength(60);
    expect(name("Claude\u201d, checked. \u201c")).toBe("Claude, checked.");
    expect(name(`Cla\u0301${"\u0302".repeat(50)}ude`)).toBe("Cla\u0301\u0302ude");
    for (const none of [undefined, "", "\u200b", "\u3164", "\u2800", "\u115f", 3, { a: 1 }]) expect(name(none)).toBe("a.example");
  });

  it("refuses registrations it can't serve", () => {
    for (const redirect_uris of [undefined, [], "https://a.example/cb", ["http://a.example/cb"], ["https://a.example/cb", "javascript:1"], Array(11).fill("https://a.example/cb"), [null], [{ toString: 1 }], Array(5).fill(`https://a.example/${"x".repeat(900)}`)]) {
      expect(() => appFromRegistration({ redirect_uris })).toThrow(/redirect_uris/);
    }
    expect(() => appFromRegistration({ redirect_uris: ["https://a.example/cb"], grant_types: ["client_credentials"] })).toThrow(/grant_types/);
    expect(() => appFromRegistration({ redirect_uris: ["https://a.example/cb"], response_types: ["token"] })).toThrow(/response_types/);
  });

  it("never connects to a private address on Node", async () => {
    await expect(getPublic(new URL("https://localhost/x"), {}, 1000)).rejects.toThrow(/private or internal/);
  });
});

const engines: [string, () => Promise<Database>][] = [
  ["SQLite", testDb],
  ["PostgreSQL (PGlite)", pgliteDb],
  ...(TEST_DATABASE_URL ? ([["PostgreSQL (server)", realPostgresDb]] as [string, () => Promise<Database>][]) : []),
];

describe.each(engines)("connected assistants on %s", (engine, makeDb) => {
  const RESOURCE = "https://stats.example/mcp";
  const VERIFIER = "v".repeat(50);
  const challenge = createHash("sha256").update(VERIFIER).digest("base64url");
  const REDIRECT = "https://claude.example/callback";
  const DAY = 86_400_000;

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  async function setup() {
    const rt = await testRuntime(await makeDb());
    const user = await createUser(rt.db, { email: "jo@example.com", password: "supersecret" });
    for (const [i, id] of ["shop", "blog", "other"].entries()) {
      await rt.db.run("INSERT INTO sites (id, domain, name, timezone, currency, settings, created_at) VALUES (?, ?, ?, 'UTC', 'USD', '{}', ?)", [id, `${id}.example`, id, i]);
    }
    await member(rt.db, "shop", user.id, "owner", 0);
    await member(rt.db, "blog", user.id, "viewer", 0);
    const id = await registerApp(rt.db, { name: "Claude", redirectUris: [REDIRECT] });
    const app: App = { id, name: "Claude", redirectUris: [REDIRECT], site: null };
    const allowWith = (session: string, sites = [{ id: "shop", revenue: true }], now?: number) =>
      allowApp(rt.db, { userId: user.id, by: { session }, app, redirectUri: REDIRECT, challenge, resource: RESOURCE, sites }, now);
    const allow = async (sites?: { id: string; revenue: boolean }[], now?: number) => (await allowWith(await createSession(rt.db, user.id), sites, now))!;
    const exchange = (code: string, extra: Partial<Parameters<typeof exchangeCode>[1]> = {}, now?: number) =>
      exchangeCode(rt.db, { code, clientId: id, verifier: VERIFIER, redirectUri: REDIRECT, resource: RESOURCE, ...extra }, now);
    const refresh = (refreshToken: string, extra: Partial<Parameters<typeof refreshTokens>[1]> = {}, now?: number) =>
      refreshTokens(rt.db, { refreshToken, clientId: id, resource: RESOURCE, ...extra }, now);
    const works = async (token: string, now?: number) => !!(await verifyAccessToken(rt.db, token, RESOURCE, now));
    const count = async (table: string) => Number((await rt.db.first<{ n: number }>(`SELECT COUNT(*) AS n FROM ${table}`))!.n);
    return { rt, db: rt.db, user, app, allow, allowWith, exchange, refresh, works, count };
  }

  const member = (db: Database, site: string, user: string, role: string, revenue: number) =>
    db.run("INSERT INTO site_members (site_id, user_id, role, can_see_revenue, created_at) VALUES (?, ?, ?, ?, 0)", [site, user, role, revenue]);

  it("connects: a code becomes tokens that act as the person, on the websites they picked", async () => {
    const { rt, db, user, allow, exchange, works } = await setup();
    const code = await allow([{ id: "shop", revenue: true }, { id: "blog", revenue: false }]);
    // Allowed but not connected yet: it isn't listed.
    expect(await listAssistants(rt, user.id)).toEqual([]);
    const tokens = await exchange(code);
    expect(tokens.scope).toBe("analytics:read");
    const who = await verifyAccessToken(db, tokens.accessToken, RESOURCE);
    expect(who).toMatchObject({ userId: user.id, siteId: null, connection: { scopes: ["analytics:read"] } });
    expect([...who!.connection!.sites]).toEqual(expect.arrayContaining([["shop", true], ["blog", false]]));
    const [listed] = await listAssistants(rt, user.id);
    expect(listed).toMatchObject({ name: "Claude", host: "claude.example", sites: [{ id: "shop", revenue: true }, { id: "blog", revenue: false }] });
    expect(listed.last_used_at).not.toBeNull();
    // A refresh token isn't an access token, and the other way round.
    expect(await works(tokens.refreshToken)).toBe(false);
  });

  it("keeps names and emails for assistants connected before those had a permission, and gives them no written answers", async () => {
    const { rt, db, user, allow, exchange, refresh } = await setup();
    // As an earlier version stored it: its code and tokens are from before the upgrade.
    const tokens = await exchange(await allow());
    expect((await db.first<{ scope: string }>("SELECT scope FROM assistants"))!.scope).toBe("analytics:read");
    await db.exec(migrations.find((m) => m.id === 48)!.sql);
    const scopes = async (token: string) => (await verifyAccessToken(db, token, RESOURCE))!.connection!.scopes;
    expect(await scopes(tokens.accessToken)).toEqual(["analytics:read", "people:read"]);
    let next = await refresh(tokens.refreshToken);
    for (let i = 0; i < 2; i++) {
      expect(next.scope).toBe("analytics:read people:read");
      expect(await scopes(next.accessToken)).toEqual(["analytics:read", "people:read"]);
      next = await refresh(next.refreshToken);
    }
    expect(await listAssistants(rt, user.id)).toMatchObject([{ people: true, answers: false }]);
    // One connected since then has what was ticked.
    await exchange(await allow());
    expect((await listAssistants(rt, user.id)).map((a) => a.people).sort()).toEqual([false, true]);
  });

  it("stores no code or token, only hashes", async () => {
    const { db, allow, exchange } = await setup();
    const code = await allow();
    const { accessToken, refreshToken } = await exchange(code);
    const rows: unknown[] = [];
    for (const table of ["assistants", "assistant_codes", "assistant_tokens", "assistant_clients"]) rows.push(await db.all(`SELECT * FROM ${table}`));
    const stored = JSON.stringify(rows);
    for (const secret of [code, accessToken, refreshToken, VERIFIER]) {
      expect(stored).not.toContain(secret);
      expect(stored).not.toContain(secret.replace(/^or._/, ""));
    }
  });

  it("stores as many websites as a person has", async () => {
    const { db, user, allow, exchange } = await setup();
    const many = Array.from({ length: 95 }, (_, i) => ({ id: `s${i}`, revenue: i !== 0 }));
    for (const [i, { id }] of many.entries()) {
      await db.run("INSERT INTO sites (id, domain, name, timezone, currency, settings, created_at) VALUES (?, ?, ?, 'UTC', 'USD', '{}', ?)", [id, `${id}.example`, id, i]);
      await member(db, id, user.id, "owner", 1);
    }
    const { accessToken } = await exchange(await allow(many));
    expect((await verifyAccessToken(db, accessToken, RESOURCE))!.connection!.sites.size).toBe(95);
  });

  it("takes a code once: a second try disconnects, whoever comes first", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const { rt, user, allow, exchange, works, refresh } = await setup();
    const code = await allow();
    const { accessToken, refreshToken } = await exchange(code);
    await expect(exchange(code)).rejects.toMatchObject({ code: "invalid_grant" });
    expect(await works(accessToken)).toBe(false);
    await expect(refresh(refreshToken)).rejects.toMatchObject({ code: "invalid_grant" });
    // The person can see that it ended, and when.
    expect(await listAssistants(rt, user.id)).toMatchObject([{ name: "Claude", ended_at: expect.any(Number), sites: [] }]);
  });

  it("doesn't let two requests at once use a code", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const { allow, exchange } = await setup();
    const code = await allow();
    const results = await Promise.allSettled(Array.from({ length: 5 }, () => exchange(code)));
    expect(results.filter((r) => r.status === "fulfilled").length).toBeLessThanOrEqual(1);
  });

  it("refuses a code that's late, or used by another app, address, server or verifier, and keeps it usable", async () => {
    const { allow, exchange, app, db } = await setup();
    const start = Date.now();
    const code = await allow(undefined, start);
    const other = await registerApp(db, { name: "Other", redirectUris: app.redirectUris });
    for (const extra of [{ clientId: other }, { redirectUri: `${REDIRECT}/` }, { resource: "https://other.example/mcp" }, { verifier: "w".repeat(50) }, { verifier: challenge }]) {
      await expect(exchange(code, extra, start), JSON.stringify(extra)).rejects.toMatchObject({ code: "invalid_grant" });
    }
    await expect(exchange("orc_" + "0".repeat(64))).rejects.toMatchObject({ code: "invalid_grant" });
    await expect(exchange(code, {}, start + CODE_TTL)).rejects.toMatchObject({ code: "invalid_grant" });
    await expect(exchange(code, {}, start + CODE_TTL - 1)).resolves.toBeTruthy();
  });

  it("doesn't allow an app to return to an address it hasn't registered", async () => {
    const { db, user, app } = await setup();
    await expect(allowApp(db, { userId: user.id, by: { session: "x" }, app, redirectUri: "https://evil.example/", challenge, resource: RESOURCE, sites: [] })).rejects.toThrow(/hasn't registered/);
  });

  it("ends access tokens after an hour, and only accepts them for this server", async () => {
    const { db, allow, exchange, works } = await setup();
    const now = Date.now();
    const { accessToken } = await exchange(await allow(undefined, now), {}, now);
    expect(await works(accessToken, now + ACCESS_TTL - 1)).toBe(true);
    expect(await works(accessToken, now + ACCESS_TTL)).toBe(false);
    expect(await verifyAccessToken(db, accessToken, "https://other.example/mcp")).toBeNull();
    expect(await verifyAccessToken(db, accessToken.toUpperCase(), RESOURCE)).toBeNull();
  });

  it("replaces the refresh token on each use, and disconnects when an old one comes back", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { allow, exchange, refresh, works } = await setup();
    const now = Date.now();
    const first = await exchange(await allow(undefined, now), {}, now);
    const second = await refresh(first.refreshToken, {}, now);
    expect(second.refreshToken).not.toBe(first.refreshToken);
    // An app that lost the answer, or refreshes from two servers at once.
    const again = await refresh(first.refreshToken, {}, now + REFRESH_SLACK);
    expect(await works(second.accessToken, now)).toBe(true);
    expect(await works(again.accessToken, now)).toBe(true);
    await expect(refresh(first.refreshToken, {}, now + REFRESH_SLACK + 1)).rejects.toMatchObject({ code: "invalid_grant" });
    for (const token of [first.accessToken, second.accessToken, again.accessToken]) expect(await works(token, now)).toBe(false);
    await expect(refresh(second.refreshToken, {}, now)).rejects.toMatchObject({ code: "invalid_grant" });
    expect(warn).toHaveBeenCalledTimes(1);
    for (const secret of [first, second].flatMap((t) => [t.accessToken, t.refreshToken])) expect(String(warn.mock.calls[0][0])).not.toContain(secret);
  });

  it("ends a copied line at its next use, also when the copy was used right away", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    for (const copyFirst of [true, false]) {
      const { rt, user, allow, exchange, refresh, works } = await setup();
      const now = Date.now();
      const first = await exchange(await allow(undefined, now), {}, now);
      const lines = [await refresh(first.refreshToken, {}, now), await refresh(first.refreshToken, {}, now + 1000)];
      if (copyFirst) lines.reverse();
      const next = await refresh(lines[0].refreshToken, {}, now + 2000);
      expect(await works(next.accessToken, now)).toBe(true);
      // The token both came from gives nothing new either, though its 30 seconds aren't over.
      await expect(refresh(copyFirst ? lines[1].refreshToken : first.refreshToken, {}, now + 3000)).rejects.toMatchObject({ code: "invalid_grant" });
      expect(await works(next.accessToken, now)).toBe(false);
      expect((await listAssistants(rt, user.id))[0].ended_at).toBe(now + 3000);
    }
  });

  it("lets only one of two lines go on when both are used at once", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const { rt, user, allow, exchange, refresh } = await setup();
    const first = await exchange(await allow());
    const lines = [await refresh(first.refreshToken), await refresh(first.refreshToken)];
    const results = await Promise.allSettled(lines.map((line) => refresh(line.refreshToken)));
    expect(results.filter((r) => r.status === "fulfilled").length).toBeLessThanOrEqual(1);
    expect((await listAssistants(rt, user.id))[0].ended_at).not.toBeNull();
  });

  it("gives new tokens for a used one a few times at most, without ending the connection", async () => {
    const { allow, exchange, refresh, works, count } = await setup();
    const now = Date.now();
    const first = await exchange(await allow(undefined, now), {}, now);
    const results = await Promise.allSettled(Array.from({ length: 20 }, () => refresh(first.refreshToken, {}, now)));
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1 + MAX_REUSES);
    expect(await count("assistant_tokens")).toBe(2 + 2 * (1 + MAX_REUSES));
    expect(await works(first.accessToken, now)).toBe(true);
  });

  it("limits how often a connection gets new tokens, without using up the token or hiding a copy", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const { rt, user, allow, exchange, refresh } = await setup();
    const now = Date.now();
    const first = await exchange(await allow(undefined, now), {}, now);
    let { refreshToken } = first;
    let before = "";
    for (let i = 1; i < MAX_REFRESHES; i++) {
      before = refreshToken;
      ({ refreshToken } = await refresh(refreshToken, {}, now));
    }
    // The last answer got lost: the app can ask for it again, since waiting would end the connection.
    ({ refreshToken } = await refresh(before, {}, now + 1000));
    await expect(refresh(refreshToken, {}, now + 60_000)).rejects.toMatchObject({ code: "temporarily_unavailable" });
    expect((await listAssistants(rt, user.id))[0].ended_at).toBeNull();
    ({ refreshToken } = await refresh(refreshToken, {}, now + 16 * 60_000));
    for (let i = 1; i < MAX_REFRESHES; i++) ({ refreshToken } = await refresh(refreshToken, {}, now + 16 * 60_000));
    await expect(refresh(first.refreshToken, {}, now + 16 * 60_000)).rejects.toMatchObject({ code: "invalid_grant" });
    expect((await listAssistants(rt, user.id))[0].ended_by).toBe("openrev");
  });

  it("notices a copy for as long as the token would have worked", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const { rt, db, user, allow, exchange, refresh } = await setup();
    const now = Date.now();
    const first = await exchange(await allow(undefined, now), {}, now);
    await refresh(first.refreshToken, {}, now);
    await cleanAssistants(db, now + 80 * DAY);
    await expect(refresh(first.refreshToken, {}, now + 80 * DAY)).rejects.toMatchObject({ code: "invalid_grant" });
    expect((await listAssistants(rt, user.id))[0].ended_at).toBe(now + 80 * DAY);
  });

  it("changes nothing when the database fails halfway, so the app can try again", async () => {
    const { db, allow, exchange, refresh, works } = await setup();
    const { batch } = db;
    /** Runs `run` while the last statement of every batch fails. */
    const failing = async (run: () => Promise<unknown>) => {
      db.batch = (statements) => batch.call(db, [...statements, { sql: "INSERT INTO no_such_table VALUES (1)" }]);
      await expect(run()).rejects.not.toMatchObject({ code: "invalid_grant" });
      db.batch = batch;
    };
    const now = Date.now();
    const code = await allow(undefined, now);
    await failing(() => exchange(code, {}, now));
    const first = await exchange(code, {}, now + 1000);
    await failing(() => refresh(first.refreshToken, {}, now));
    const second = await refresh(first.refreshToken, {}, now + 2 * REFRESH_SLACK);
    expect(await works(second.accessToken, now)).toBe(true);
  });

  it("keeps the warning when the copied token is given up", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const { rt, db, user, app, allow, exchange, refresh } = await setup();
    const now = Date.now();
    const first = await exchange(await allow(undefined, now), {}, now);
    await refresh(first.refreshToken, {}, now);
    await expect(refresh(first.refreshToken, {}, now + DAY)).rejects.toMatchObject({ code: "invalid_grant" });
    await revokeToken(db, first.refreshToken, app.id);
    expect(await listAssistants(rt, user.id)).toHaveLength(1);
  });

  it("disconnects on a new password, chosen in the account or with a link", async () => {
    const { rt, db, user, app, allow, exchange, works } = await setup();
    const other = await createUser(db, { email: "other@example.com", password: "supersecret" });
    const theirs = await exchange((await allowApp(db, { userId: other.id, by: { session: await createSession(db, other.id) }, app, redirectUri: REDIRECT, challenge, resource: RESOURCE, sites: [] }))!);
    const one = await exchange(await allow());
    const change = async (current: string) =>
      createApp(() => rt).request("http://openrev.test/api/account/password", {
        method: "POST",
        headers: { cookie: `openrev_auth=${await createSession(db, user.id)}`, "content-type": "application/json" },
        body: JSON.stringify({ current, password: "another-secret" }),
      });
    expect((await change("wrong-password")).status).toBe(400);
    expect(await works(one.accessToken)).toBe(true);
    expect((await change("supersecret")).status).toBe(200);
    expect(await works(one.accessToken)).toBe(false);

    const two = await exchange(await allow());
    const account = await db.first<LinkAccount>("SELECT id, email, password_hash FROM users WHERE id = ?", [user.id]);
    const { token, statements } = await newPasswordLink(account!, 60_000);
    await db.batch(statements);
    expect(await usePasswordLink(db, "0".repeat(64), user.id, "hash")).toBe(false);
    expect(await works(two.accessToken)).toBe(true);
    expect(await usePasswordLink(db, token, user.id, "hash")).toBe(true);
    expect(await works(two.accessToken)).toBe(false);
    expect(await works(theirs.accessToken)).toBe(true);
  });

  it("allows nothing for someone who was signed out or lost the website while they pressed Allow", async () => {
    const { db, user, app, allowWith, exchange, count } = await setup();
    const other = await createUser(db, { email: "other@example.com", password: "supersecret" });
    for (const session of ["", "nonsense", await createSession(db, other.id)]) expect(await allowWith(session)).toBeNull();
    const session = await createSession(db, user.id);
    await db.run("DELETE FROM site_members WHERE site_id = 'blog'");
    const { accessToken } = await exchange((await allowWith(session, [{ id: "shop", revenue: true }, { id: "blog", revenue: true }]))!);
    expect([...(await verifyAccessToken(db, accessToken, RESOURCE))!.connection!.sites]).toEqual([["shop", true]]);
    await db.run("DELETE FROM auth_sessions");
    expect(await allowWith(session)).toBeNull();
    expect([await count("assistants"), await count("assistant_codes"), await count("assistant_sites")]).toEqual([1, 1, 1]);

    // With proxy sign-in, there's no session: the account must not be removed. Its members see every website.
    const proxied = () => allowApp(db, { userId: user.id, by: "proxy", app, redirectUri: REDIRECT, challenge, resource: RESOURCE, sites: [{ id: "other", revenue: false }] });
    await db.run("UPDATE users SET proxy_role = 'member' WHERE id = ?", [user.id]);
    const viaProxy = await exchange((await proxied())!);
    expect([...(await verifyAccessToken(db, viaProxy.accessToken, RESOURCE))!.connection!.sites]).toEqual([["other", false]]);
    await db.run("UPDATE users SET proxy_role = 'removed' WHERE id = ?", [user.id]);
    expect(await proxied()).toBeNull();
  });

  it("waits for a new password that's being saved, and then allows nothing", async () => {
    if (engine !== "PostgreSQL (server)") return; // Only there do transactions run side by side.
    const { db, user, allowWith, count } = await setup();
    const session = await createSession(db, user.id);
    let allowed: Promise<string | null> | undefined;
    await db.transaction!(async (tx) => {
      await tx.run("UPDATE users SET password_hash = 'new' WHERE id = ?", [user.id]);
      await tx.run("DELETE FROM auth_sessions WHERE user_id = ?", [user.id]);
      await tx.run("DELETE FROM assistants WHERE user_id = ?", [user.id]);
      allowed = allowWith(session);
      await new Promise((resolve) => setTimeout(resolve, 300));
    });
    expect(await allowed).toBeNull();
    expect(await count("assistants")).toBe(0);
  });

  it("refreshes two lines at once without a deadlock, also when the token they came from is gone", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const { db, allow, exchange, refresh } = await setup();
    for (let i = 0; i < 10; i++) {
      const first = await exchange(await allow());
      const lines = await Promise.all([refresh(first.refreshToken), refresh(first.refreshToken)]);
      await db.run("DELETE FROM assistant_tokens WHERE used_at IS NOT NULL");
      const results = await Promise.allSettled(lines.map((line) => refresh(line.refreshToken)));
      expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
      for (const r of results) if (r.status === "rejected") expect(r.reason).toMatchObject({ code: "invalid_grant" });
    }
  });

  it("keeps the warning when a connection ends while its app gives up the token", async () => {
    const { rt, db, user, app, allow, exchange } = await setup();
    const { refreshToken } = await exchange(await allow());
    const { first } = db;
    db.first = async (sql, params) => {
      const row = await first.call(db, sql, params);
      await db.run("UPDATE assistants SET ended_at = 1");
      return row as never;
    };
    await revokeToken(db, refreshToken, app.id);
    db.first = first;
    expect(await listAssistants(rt, user.id)).toHaveLength(1);
  });

  it("doesn't give a website back to an assistant when its person is removed and added again", async () => {
    const { rt, db, user, allow, exchange } = await setup();
    const admin = await createUser(db, { email: "admin@example.com", password: "supersecret" });
    await member(db, "blog", admin.id, "owner", 1);
    const { accessToken } = await exchange(await allow([{ id: "shop", revenue: true }, { id: "blog", revenue: false }]));
    const res = await createApp(() => rt).request(`http://openrev.test/api/sites/blog/members/${user.id}`, {
      method: "DELETE",
      headers: { cookie: `openrev_auth=${await createSession(db, admin.id)}` },
    });
    expect(res.status).toBe(200);
    await member(db, "blog", user.id, "viewer", 0);
    expect([...(await verifyAccessToken(db, accessToken, RESOURCE))!.connection!.sites.keys()]).toEqual(["shop"]);
  });

  it("tells the person for 30 days that a copied token ended a connection, or until they've read it", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const { rt, db, user, allow, exchange, refresh, works, count } = await setup();
    const now = Date.now();
    const end = async () => {
      const first = await exchange(await allow(undefined, now), {}, now);
      const second = await refresh(first.refreshToken, {}, now);
      await expect(refresh(first.refreshToken, {}, now + DAY)).rejects.toMatchObject({ code: "invalid_grant" });
      return second.accessToken;
    };
    const token = await end();
    const [ended] = await listAssistants(rt, user.id);
    expect(ended).toMatchObject({ ended_at: now + DAY, ended_by: "openrev", sites: [] });
    await cleanAssistants(db, now + 30 * DAY);
    expect(await listAssistants(rt, user.id)).toHaveLength(1);
    expect(await works(token, now)).toBe(false);
    await cleanAssistants(db, now + 31 * DAY + 1);
    expect(await count("assistants")).toBe(0);
    await end();
    const [again] = await listAssistants(rt, user.id);
    expect(await disconnectAssistant(db, again.id, user.id)).toBe(true);
    expect(await listAssistants(rt, user.id)).toEqual([]);
  });

  it("refuses a refresh token that's late, or used by another app or server, and keeps it usable", async () => {
    const { allow, exchange, refresh } = await setup();
    const now = Date.now();
    const { refreshToken, accessToken } = await exchange(await allow(undefined, now), {}, now);
    await expect(refresh(refreshToken, { clientId: "app_other" })).rejects.toMatchObject({ code: "invalid_grant" });
    await expect(refresh(refreshToken, { resource: "https://other.example/mcp" })).rejects.toMatchObject({ code: "invalid_grant" });
    await expect(refresh(accessToken)).rejects.toMatchObject({ code: "invalid_grant" });
    await expect(refresh(refreshToken, {}, now + REFRESH_TTL)).rejects.toMatchObject({ code: "invalid_grant" });
    await expect(refresh(refreshToken, {}, now + REFRESH_TTL - 1)).resolves.toBeTruthy();
  });

  it("lets an app give up its tokens, and only its own", async () => {
    const { rt, db, user, app, allow, exchange, works, refresh } = await setup();
    const one = await exchange(await allow());
    await revokeToken(db, one.refreshToken, "app_other");
    await revokeToken(db, "nonsense", app.id);
    expect(await works(one.accessToken)).toBe(true);
    await revokeToken(db, one.accessToken, app.id);
    expect(await works(one.accessToken)).toBe(false);
    const two = await refresh(one.refreshToken);
    await revokeToken(db, two.refreshToken, app.id);
    expect(await works(two.accessToken)).toBe(false);
    // A thief could have done that, so the person is told.
    expect(await listAssistants(rt, user.id)).toMatchObject([{ ended_at: expect.any(Number), ended_by: "app", sites: [] }]);
  });

  it("disconnects at once, but not someone else's assistant", async () => {
    const { rt, db, user, allow, exchange, works, refresh } = await setup();
    const { accessToken, refreshToken } = await exchange(await allow());
    const [{ id }] = await listAssistants(rt, user.id);
    const other = await createUser(db, { email: "other@example.com", password: "supersecret" });
    expect(await disconnectAssistant(db, id, other.id)).toBe(false);
    expect(await listAssistants(rt, other.id)).toEqual([]);
    expect(await works(accessToken)).toBe(true);
    expect(await disconnectAssistant(db, id, user.id)).toBe(true);
    expect(await works(accessToken)).toBe(false);
    await expect(refresh(refreshToken)).rejects.toMatchObject({ code: "invalid_grant" });
  });

  it("ends every connection of a deleted account", async () => {
    const { rt, db, user, allow, exchange, works, refresh, count } = await setup();
    const { accessToken, refreshToken } = await exchange(await allow());
    const code = await allow();
    const admin = await createUser(db, { email: "admin@example.com", password: "supersecret", isAdmin: true });
    const res = await createApp(() => rt).request(`http://openrev.test/api/admin/users/${user.id}`, {
      method: "DELETE",
      headers: { cookie: `openrev_auth=${await createSession(db, admin.id)}` },
    });
    expect(res.status).toBe(200);
    expect(await works(accessToken)).toBe(false);
    await expect(refresh(refreshToken)).rejects.toMatchObject({ code: "invalid_grant" });
    await expect(exchange(code)).rejects.toMatchObject({ code: "invalid_grant" });
    expect(await count("assistants")).toBe(0);
  });

  it("ends every connection of someone the sign-in proxy removed", async () => {
    const { db, user, allow, exchange, works, count } = await setup();
    const person = { sub: "p1", email: user.email, name: null, revenue: false };
    await applyProxyUser(db, { ...person, role: "member" }, "sync");
    const { accessToken } = await exchange(await allow());
    expect(await works(accessToken)).toBe(true);
    await applyProxyUser(db, { ...person, role: "removed" }, "sync");
    expect(await count("assistants")).toBe(0);
    // One allowed in the moment before the removal doesn't work either.
    await expect(exchange(await allow())).rejects.toMatchObject({ code: "invalid_grant" });
  });

  it("forgets a deleted website", async () => {
    const { db, allow, exchange } = await setup();
    const { accessToken } = await exchange(await allow([{ id: "shop", revenue: true }, { id: "blog", revenue: false }]));
    await db.batch(deleteSiteStatements("shop", true));
    expect([...(await verifyAccessToken(db, accessToken, RESOURCE))!.connection!.sites.keys()]).toEqual(["blog"]);
  });

  it("offers the websites a person's own account reaches, with their own view of revenue", async () => {
    const { rt, db, user, allow, exchange } = await setup();
    expect(await grantableSites(rt, user.id)).toEqual([
      { id: "shop", name: "shop", domain: "shop.example", revenue: true, admin: true },
      { id: "blog", name: "blog", domain: "blog.example", revenue: false, admin: false },
    ]);
    // An instance admin's view of every website is for the dashboard, not for their tokens or assistants.
    const admin = await createUser(db, { email: "admin@example.com", password: "supersecret", isAdmin: true });
    expect(await grantableSites(rt, admin.id)).toEqual([]);
    // The list shows what a connection reads now.
    await exchange(await allow([{ id: "shop", revenue: true }, { id: "blog", revenue: false }]));
    await db.run("UPDATE site_members SET role = 'viewer', can_see_revenue = 0 WHERE site_id = 'shop'");
    await db.run("DELETE FROM site_members WHERE site_id = 'blog'");
    expect((await listAssistants(rt, user.id))[0].sites).toEqual([{ id: "shop", name: "shop", domain: "shop.example", revenue: false, admin: false, tests: null }]);
    // With proxy sign-in, members see every website.
    const proxied: Runtime = { ...rt, config: { ...rt.config, proxyAuth: { secret: "s".repeat(32) } } };
    await db.run("UPDATE users SET proxy_role = 'member', proxy_revenue = 1 WHERE id = ?", [user.id]);
    expect((await grantableSites(proxied, user.id)).map((s) => [s.id, s.revenue])).toEqual([["shop", false], ["blog", true], ["other", true]]);
  });

  it("cleans up what's left behind, and nothing in use", async () => {
    const { db, allow, exchange, refresh, works, count } = await setup();
    const now = Date.now();
    const kept = await exchange(await allow(undefined, now), {}, now);
    const again = await refresh(kept.refreshToken, {}, now);
    await allow(undefined, now - 2 * 3_600_000); // never exchanged
    await registerApp(db, { name: "Unused", redirectUris: [REDIRECT] }, now - 8 * DAY);
    await registerApp(db, { name: "New", redirectUris: [REDIRECT] }, now);
    await cleanAssistants(db, now);
    expect([await count("assistants"), await count("assistant_sites"), await count("assistant_clients")]).toEqual([1, 1, 2]);
    expect(await works(again.accessToken, now)).toBe(true);
    // Unused for 90 days: the connection goes, and the app's ID stays a while so it can connect again.
    await cleanAssistants(db, now + 91 * DAY);
    expect([await count("assistants"), await count("assistant_sites"), await count("assistant_codes"), await count("assistant_tokens"), await count("assistant_clients")]).toEqual([0, 0, 0, 0, 1]);
    await cleanAssistants(db, now + 181 * DAY);
    expect(await count("assistant_clients")).toBe(0);
  });

  it("limits how many unused apps are kept, without turning new ones away", async () => {
    const { db, app, allow, count } = await setup();
    await allow();
    for (let i = 0; i < MAX_UNUSED_APPS; i += 25) {
      const values = Array.from({ length: 25 }, (_, j) => [`old-${i + j}`, "x", "[]", i + j]);
      await db.run(`INSERT INTO assistant_clients (id, name, redirect_uris, created_at) VALUES ${values.map(() => "(?, ?, ?, ?)").join(", ")}`, values.flat());
    }
    const id = await registerApp(db, { name: "New", redirectUris: [REDIRECT] });
    expect(await count("assistant_clients")).toBe(MAX_UNUSED_APPS - 100 + 2);
    expect(await db.first("SELECT id FROM assistant_clients WHERE id = ?", [id])).toBeTruthy();
    expect(await db.first("SELECT id FROM assistant_clients WHERE id = ?", [app.id])).toBeTruthy();
  });

  it("keeps an app whose consent page someone opened, however many others register", async () => {
    const { rt, db, app } = await setup();
    await db.run("UPDATE assistant_clients SET created_at = 0");
    expect(await findApp(rt, app.id, "u")).toMatchObject({ name: "Claude" });
    const values = Array.from({ length: 25 }, (_, j) => j);
    for (let i = 0; i < MAX_UNUSED_APPS; i += 25) {
      await db.run(`INSERT INTO assistant_clients (id, name, redirect_uris, created_at) VALUES ${values.map(() => "(?, 'x', '[]', 1)").join(", ")}`, values.map((j) => `old-${i + j}`));
    }
    await registerApp(db, { name: "New", redirectUris: [REDIRECT] });
    expect(await findApp(rt, app.id, "u")).toMatchObject({ name: "Claude" });
  });

  it("deletes no more old apps when many register at once", async () => {
    const { db, count } = await setup();
    for (let i = 0; i < MAX_UNUSED_APPS; i += 25) {
      const values = Array.from({ length: 25 }, (_, j) => [`old-${i + j}`, i + j]);
      await db.run(`INSERT INTO assistant_clients (id, name, redirect_uris, created_at) VALUES ${values.map(() => "(?, 'x', '[]', ?)").join(", ")}`, values.flat());
    }
    await Promise.all(Array.from({ length: 20 }, () => registerApp(db, { name: "New", redirectUris: [REDIRECT] })));
    // Between them, they may delete a few more: as many as had registered when the last one looked.
    expect(await count("assistant_clients WHERE id LIKE 'old-%'")).toBeGreaterThanOrEqual(MAX_UNUSED_APPS - 100 - 20);
    expect(await count("assistant_clients WHERE name = 'New'")).toBe(20);
  });

  it("keeps only the last apps that a person looked at and never allowed", async () => {
    const { rt, app, allow, count } = await setup();
    await allow();
    await findApp(rt, app.id, "u");
    const ids: string[] = [];
    for (let i = 0; i < MAX_OPENED_APPS + 3; i++) {
      ids.push(await registerApp(rt.db, { name: "x", redirectUris: [REDIRECT] }));
      await findApp(rt, ids[i], "u", 1000 + i);
    }
    await findApp(rt, await registerApp(rt.db, { name: "theirs", redirectUris: [REDIRECT] }), "someone else", 1);
    expect(await count("assistant_clients")).toBe(MAX_OPENED_APPS + 2);
    await expect(findApp(rt, ids[2], "u")).rejects.toMatchObject({ code: "invalid_client" });
    // Opened again, by them or by someone else, it counts as new.
    await expect(findApp(rt, ids[3], "u", 5000)).resolves.toBeTruthy();
    await findApp(rt, ids[4], "someone else", 5000);
    for (let i = 0; i < MAX_OPENED_APPS - 1; i++) await findApp(rt, await registerApp(rt.db, { name: "x", redirectUris: [REDIRECT] }), "u", 6000 + i);
    await expect(findApp(rt, ids[3], "u", 7000)).resolves.toBeTruthy();
    await expect(findApp(rt, ids[4], "someone else", 7000)).resolves.toBeTruthy();
    await expect(findApp(rt, ids[5], "u", 7000)).rejects.toMatchObject({ code: "invalid_client" });
  });

  it("keeps new apps whose person may still be signing in, up to ten times as many", async () => {
    const { db, count } = await setup();
    const now = Date.now();
    const add = async (n: number) => {
      const values = Array.from({ length: 25 }, (_, j) => j);
      for (let i = 0; i < n; i += 25) {
        await db.run(`INSERT INTO assistant_clients (id, name, redirect_uris, created_at) VALUES ${values.map(() => "(?, 'x', '[]', ?)").join(", ")}`, values.flatMap((j) => [`n-${n}-${i + j}`, now - 60_000]));
      }
    };
    await add(MAX_UNUSED_APPS);
    await registerApp(db, { name: "New", redirectUris: [REDIRECT] }, now);
    expect(await count("assistant_clients")).toBe(MAX_UNUSED_APPS + 2);
    if (engine !== "SQLite") return;
    await add(9 * MAX_UNUSED_APPS);
    await registerApp(db, { name: "New", redirectUris: [REDIRECT] }, now);
    expect(await count("assistant_clients")).toBe(10 * MAX_UNUSED_APPS - 100 + 1);
  });

  it("reads an app's description again after a few minutes, never through a redirect or beyond its size", async () => {
    const { rt } = await setup();
    let answer = { status: 200, body: document() };
    const asked: string[] = [];
    rt.getPublic = async (url) => (asked.push(url.href), answer);
    const now = Date.now();
    expect(await findApp(rt, CLAUDE, "u", now)).toEqual({ id: CLAUDE, name: "Claude", redirectUris: [REDIRECT], site: "claude.example" });
    await findApp(rt, CLAUDE, "u", now + 60_000);
    expect(asked).toEqual([CLAUDE]);
    answer = { status: 200, body: document({ client_name: "Claude 2" }) };
    expect((await findApp(rt, CLAUDE, "u", now + 6 * 60_000)).name).toBe("Claude 2");
    // A description that has gone away isn't used any more.
    answer = { status: 404, body: document() };
    await expect(findApp(rt, CLAUDE, "u", now + 20 * 60_000)).rejects.toMatchObject({ code: "invalid_client" });
    await expect(findApp(rt, "app_unknown", "u")).rejects.toMatchObject({ code: "invalid_client" });
    await expect(findApp(rt, "https://127.0.0.1/x", "u")).rejects.toMatchObject({ code: "invalid_client" });
    expect(asked).toHaveLength(3);

    if (engine !== "SQLite") return;
    // On Workers, with plain fetch.
    const workers: Runtime = { ...rt, platform: "cloudflare", getPublic: undefined };
    const late = now + 40 * 60_000;
    const fetched = vi.fn(async (_url: URL, _init: RequestInit) => new Response(document()));
    vi.stubGlobal("fetch", fetched);
    expect((await findApp(workers, CLAUDE, "u", late)).name).toBe("Claude");
    expect(fetched.mock.calls[0][1].redirect).toBe("manual");
    for (const [i, res] of [new Response(null, { status: 302, headers: { location: "http://10.0.0.1/" } }), new Response(document({ pad: "x".repeat(30_000) }))].entries()) {
      fetched.mockResolvedValueOnce(res);
      await expect(findApp(workers, CLAUDE, "u", late + (i + 1) * 10 * 60_000)).rejects.toMatchObject({ code: "invalid_client" });
    }
    // Plain fetch could reach private networks elsewhere: refused.
    await expect(findApp({ ...workers, platform: "node" }, CLAUDE, "u", late + 60 * 60_000)).rejects.toMatchObject({ code: "invalid_client" });
  });
});
