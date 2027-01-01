import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { createApp } from "../src/server/app";
import type { Runtime } from "../src/server/context";
import { postgresDatabase } from "../src/server/db/postgres";
import type { Database, SqlValue } from "../src/server/db/types";
import { createUser } from "../src/server/services/auth";
import { type LinkAccount, newPasswordLink, passwordLinkUser, RESET_LINK_TTL } from "../src/server/services/password-reset";
import { realPostgresDb, TEST_DATABASE_URL, testDb, testRuntime } from "./helpers";
import { pgliteDb } from "./pglite";

// "Forgot password?" and the set-password links admins create.

const BASE = "http://openrev.test";
type Json = any; // eslint-disable-line @typescript-eslint/no-explicit-any

const DATABASES: [string, () => Promise<Database>][] = [
  ["sqlite", testDb],
  ["pglite", pgliteDb],
  ...(TEST_DATABASE_URL ? ([["postgres", realPostgresDb]] as [string, () => Promise<Database>][]) : []),
];

let clients = 0;

/** Polls until the query returns a row (up to 5 seconds). */
async function waitUntil(db: Database, sql: string, params?: SqlValue[]) {
  for (let i = 0; i < 250; i++) {
    if (await db.first(sql, params)) return;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error(`Timed out waiting for: ${sql}`);
}

/** One person: their own session cookie, and their own network address (rate limits count per address). */
function client(app: ReturnType<typeof createApp>) {
  let cookie = "";
  const n = ++clients;
  const ip = `10.2.${n >> 8}.${n & 255}`;
  return async (path: string, init: { method?: string; body?: unknown; headers?: Record<string, string> } = {}) => {
    const headers: Record<string, string> = { "X-Forwarded-For": ip, ...init.headers };
    if (cookie) headers.Cookie = cookie;
    if (init.body !== undefined) headers["Content-Type"] = "application/json";
    const res = await app.request(BASE + path, {
      method: init.method ?? (init.body !== undefined ? "POST" : "GET"),
      headers,
      body: init.body !== undefined ? JSON.stringify(init.body) : undefined,
    });
    const setCookie = res.headers.get("set-cookie");
    if (setCookie?.startsWith("openrev_auth=")) cookie = setCookie.split(";")[0];
    const text = await res.text();
    let json: Json = text;
    try {
      json = JSON.parse(text);
    } catch {
      /* not JSON */
    }
    return { status: res.status, json };
  };
}
type Client = ReturnType<typeof client>;

/** The token in a set-password link: it's in the fragment, which browsers don't send to the server. */
const tokenOf = (url: string) => {
  const m = url.match(/\/reset-password#([a-f0-9]{64})$/);
  if (!m) throw new Error(`not a set-password link: ${url}`);
  return m[1];
};

describe.each(DATABASES)("password reset (%s)", (name, makeDb) => {
  let rt: Runtime;
  let app: ReturnType<typeof createApp>;
  /** Work handed to waitUntil, i.e. done after the response. */
  let background: Promise<unknown>[] = [];
  const settle = () => Promise.all(background.splice(0));
  /** Emails sent through Resend (stubbed). `hold` keeps the send waiting until it's released. */
  let sent: { to: string[]; subject: string; text: string; html: string }[] = [];
  let hold: Promise<void> | null = null;
  // Rate limits are per process, so each database run uses its own addresses.
  const mail = (local: string) => `${local}.${name}@example.com`;

  beforeAll(async () => {
    rt = { ...(await testRuntime(await makeDb())), waitUntil: (p) => void background.push(p) };
    rt.config.resendApiKey = "re_test";
    rt.config.publicUrl = "https://analytics.example.com";
    app = createApp(() => rt);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  function stubEmail() {
    sent = [];
    vi.stubGlobal("fetch", async (url: string | URL, init?: RequestInit) => {
      if (String(url) !== "https://api.resend.com/emails") throw new Error(`unexpected fetch: ${url}`);
      if (hold) await hold;
      sent.push(JSON.parse(String(init?.body)));
      return new Response("{}");
    });
  }

  /** Asks for a reset email and returns the token from the link in it. */
  async function resetToken(email: string, by: Client = client(app)) {
    stubEmail();
    expect((await by("/api/auth/password-reset", { body: { email } })).status).toBe(200);
    await settle();
    expect(sent).toHaveLength(1);
    return tokenOf(sent[0].text.match(/https:\S+/)![0]);
  }

  async function account(local: string, password = "old-password") {
    const email = mail(local);
    const user = await createUser(rt.db, { email, password });
    const session = client(app);
    expect((await session("/api/auth/login", { body: { email, password } })).status).toBe(200);
    return { email, id: user.id, session };
  }

  const confirm = (token: string, password: string, by: Client = client(app)) => by("/api/auth/password-reset/confirm", { body: { token, password } });
  const canLogIn = async (email: string, password: string) => (await client(app)("/api/auth/login", { body: { email, password } })).status === 200;

  it("answers the same whether or not the account exists, and only emails accounts that do", async () => {
    const { email } = await account("ana");
    stubEmail();
    // The email is sent after the response: held here, the request still returns.
    let release = () => {};
    hold = new Promise((resolve) => (release = resolve));
    const known = await client(app)("/api/auth/password-reset", { body: { email: email.toUpperCase() } });
    const unknown = await client(app)("/api/auth/password-reset", { body: { email: mail("nobody") } });
    expect(known).toEqual({ status: 200, json: { ok: true } });
    expect(unknown).toEqual(known);
    expect(sent).toHaveLength(0);
    release();
    hold = null;
    await settle();
    expect(sent.map((s) => s.to)).toEqual([[email]]);
    expect(sent[0].subject).toBe("Reset your OpenRev password");
    expect(sent[0].text).toContain("expires in 1 hour");
    expect(sent[0].text).toContain("https://analytics.example.com/reset-password#");
    expect(sent[0].html).toContain("https://analytics.example.com/reset-password#");
    // Nothing is stored for the address without an account.
    expect((await rt.db.first<{ n: number }>("SELECT COUNT(*) AS n FROM password_resets WHERE user_id NOT IN (SELECT id FROM users)"))?.n).toBe(0);
  });

  it("stores only a hash of the token", async () => {
    const { id, email } = await account("hash");
    const token = await resetToken(email);
    const rows = await rt.db.all<{ id: string }>("SELECT id FROM password_resets WHERE user_id = ?", [id]);
    expect(rows).toHaveLength(1);
    expect(rows[0].id).not.toBe(token);
    expect(rows[0].id).toMatch(/^[a-f0-9]{64}$/);
  });

  it("sets the new password once, ends every session and signs in", async () => {
    const { email, session } = await account("bea");
    const other = client(app);
    expect((await other("/api/auth/login", { body: { email, password: "old-password" } })).status).toBe(200);
    const token = await resetToken(email);

    // A too-short password doesn't use the link up.
    const short = await confirm(token, "short");
    expect(short.status).toBe(400);
    expect(short.json.error).toContain("8 characters");

    const browser = client(app);
    const done = await confirm(token, "new-password", browser);
    expect(done.status).toBe(200);
    expect(done.json.user).toMatchObject({ email, is_admin: 0 });
    // Signed in where the link was opened, and signed out everywhere else.
    expect((await browser("/api/auth/me")).json.user.email).toBe(email);
    expect((await session("/api/auth/me")).json.user).toBeNull();
    expect((await other("/api/auth/me")).json.user).toBeNull();
    expect(await canLogIn(email, "old-password")).toBe(false);
    expect(await canLogIn(email, "new-password")).toBe(true);

    // Single use.
    const again = await confirm(token, "another-password");
    expect(again.status).toBe(400);
    expect(again.json.error).toContain("invalid or has expired");
    expect(await canLogIn(email, "new-password")).toBe(true);
  });

  it("uses a link once when two requests bring it at the same time", async () => {
    const { email, id } = await account("both");
    const token = await resetToken(email);
    const results = await Promise.all([confirm(token, "first-password"), confirm(token, "second-password")]);
    expect(results.map((r) => r.status).sort()).toEqual([200, 400]);
    const winner = results[0].status === 200 ? "first-password" : "second-password";
    expect(await canLogIn(email, winner)).toBe(true);
    expect(await rt.db.first("SELECT id FROM password_resets WHERE user_id = ?", [id])).toBeNull();
  });

  it("refuses links that are made up", async () => {
    for (const token of [undefined, "", "abc", "0".repeat(64), { $ne: null }]) {
      const r = await client(app)("/api/auth/password-reset/confirm", { body: { token, password: "new-password" } });
      expect(r.status, JSON.stringify(token)).toBe(400);
    }
  });

  it("expires a link after an hour", async () => {
    const { email } = await account("cy");
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() });
    const late = await resetToken(email);
    vi.setSystemTime(Date.now() + 60 * 60 * 1000 + 1);
    expect((await confirm(late, "new-password")).status).toBe(400);
    expect(await canLogIn(email, "old-password")).toBe(true);

    const inTime = await resetToken(email);
    vi.setSystemTime(Date.now() + 59 * 60 * 1000);
    expect((await confirm(inTime, "new-password")).status).toBe(200);
  });

  it("only keeps the newest link", async () => {
    const { email } = await account("dee");
    const first = await resetToken(email);
    const second = await resetToken(email);
    expect((await confirm(first, "new-password")).status).toBe(400);
    expect((await confirm(second, "new-password")).status).toBe(200);
  });

  it("drops unused links when the password or the email changes", async () => {
    const { email, session } = await account("eli");
    const token = await resetToken(email);
    expect((await session("/api/account/password", { body: { current: "old-password", password: "changed-password" } })).status).toBe(200);
    expect((await confirm(token, "new-password")).status).toBe(400);

    const second = await resetToken(email);
    const moved = mail("eli-new");
    expect((await session("/api/account", { method: "PATCH", body: { email: moved, current: "changed-password" } })).status).toBe(200);
    expect((await confirm(second, "new-password")).status).toBe(400);
    expect(await canLogIn(moved, "changed-password")).toBe(true);
  });

  const accountRow = (id: string) => rt.db.first<LinkAccount>("SELECT id, email, password_hash FROM users WHERE id = ?", [id]).then((r) => r!);

  it("only works while the account's address and password are what they were when the link was made", async () => {
    // As if the change raced the link and its own clean-up missed it: the row is still there.
    const { email, id } = await account("moved");
    const before = await accountRow(id);
    const token = await resetToken(email);
    await rt.db.run("UPDATE users SET email = ? WHERE id = ?", [mail("moved-new"), id]);
    expect(await rt.db.first("SELECT id FROM password_resets WHERE user_id = ?", [id])).not.toBeNull();
    expect(await passwordLinkUser(rt.db, token)).toBeNull();
    expect((await confirm(token, "new-password")).status).toBe(400);
    expect(await canLogIn(mail("moved-new"), "old-password")).toBe(true);

    // The same for a password change.
    const second = await resetToken(mail("moved-new"));
    await rt.db.run("UPDATE users SET password_hash = ? WHERE id = ?", [(await accountRow(id)).password_hash + "x", id]);
    expect(await passwordLinkUser(rt.db, second)).toBeNull();
    expect((await confirm(second, "new-password")).status).toBe(400);

    // A link made for the account as it was is never written.
    const stale = await newPasswordLink(before, RESET_LINK_TTL);
    const [written] = await rt.db.batch(stale.statements);
    expect(written.changes).toBe(0);
    expect(await passwordLinkUser(rt.db, stale.token)).toBeNull();
  });

  it("keeps one link per user, also when two are made at once", async () => {
    const { id } = await account("twice");
    const user = await accountRow(id);
    const [a, b] = await Promise.all([newPasswordLink(user, RESET_LINK_TTL), newPasswordLink(user, RESET_LINK_TTL)]);
    await Promise.all([rt.db.batch(a.statements), rt.db.batch(b.statements)]);
    expect((await rt.db.all("SELECT id FROM password_resets WHERE user_id = ?", [id])).length).toBe(1);
    const working = [await passwordLinkUser(rt.db, a.token), await passwordLinkUser(rt.db, b.token)].filter(Boolean);
    expect(working).toEqual([id]);
    // The table itself refuses a second row for the same user.
    await expect(
      rt.db.run("INSERT INTO password_resets (id, user_id, stamp, created_at, expires_at) VALUES (?, ?, 'x', 0, 0)", ["x".repeat(64), id]),
    ).rejects.toThrow();
  });

  it("makes no link for an account as it no longer is", async () => {
    // Owner set-up's re-issue: a link for "no password yet" on an account that has one now.
    const { id } = await account("owner-like");
    const link = await newPasswordLink({ ...(await accountRow(id)), password_hash: "" }, RESET_LINK_TTL);
    const [written] = await rt.db.batch(link.statements);
    expect(written.changes).toBe(0);
    expect(await rt.db.first("SELECT id FROM password_resets WHERE user_id = ?", [id])).toBeNull();
  });

  it.runIf(name === "postgres")("kills a link written while a password change was still committing", async () => {
    // The interleaving PostgreSQL allows under READ COMMITTED: the change has updated the password and deleted the
    // links but not committed; a new link reads the old password, waits on the deleted row, and is written once the
    // change commits. It must not work. Locks, not timers, hold each step in place.
    const { email, id } = await account("interleave");
    const before = await accountRow(id);
    await resetToken(email);
    const key = 1 + Math.floor(Math.random() * 2 ** 30);
    // One connection, so the session lock is taken and released on the same one.
    const holder = await postgresDatabase(TEST_DATABASE_URL!, { max: 1 });
    try {
      await holder.first("SELECT pg_advisory_lock(CAST(? AS BIGINT))", [key]);
      const change = rt.db.batch([
        { sql: "UPDATE users SET password_hash = ? WHERE id = ?", params: [before.password_hash + "changed", id] },
        { sql: "DELETE FROM password_resets WHERE user_id = ?", params: [id] },
        { sql: "SELECT pg_advisory_xact_lock(CAST(? AS BIGINT))", params: [key] },
      ]);
      // The change has run its update and delete and now waits on the lock, uncommitted.
      await waitUntil(holder, "SELECT 1 AS one FROM pg_locks WHERE locktype = 'advisory' AND CAST(objid AS BIGINT) = CAST(? AS BIGINT) AND NOT granted", [key]);
      const late = await newPasswordLink(before, RESET_LINK_TTL);
      const write = rt.db.batch(late.statements);
      // The link write read the old password and now waits on the row the change deleted.
      await waitUntil(holder, "SELECT 1 AS one FROM pg_stat_activity WHERE wait_event_type = 'Lock' AND query LIKE 'INSERT INTO password_resets%'");
      await holder.first("SELECT pg_advisory_unlock(CAST(? AS BIGINT))", [key]);
      await change;
      const [written] = await write;
      expect(written.changes).toBe(1);
      // The change deleted links before this one was written, so it is still there.
      expect(await rt.db.first("SELECT 1 AS one FROM password_resets WHERE user_id = ?", [id])).not.toBeNull();
      expect(await passwordLinkUser(rt.db, late.token)).toBeNull();
      expect((await confirm(late.token, "new-password")).status).toBe(400);
    } finally {
      await holder.close?.();
    }
  });

  it.runIf(name === "postgres")("queues a password change and a link confirmation on one account instead of deadlocking", async () => {
    // Both take the account's row before its link's. A lock holds the change between its two writes while the
    // confirmation starts, so without that order each would hold the row the other needs.
    const { email, id } = await account("crossing");
    const token = await resetToken(email);
    const key = 1 + Math.floor(Math.random() * 2 ** 30);
    const holder = await postgresDatabase(TEST_DATABASE_URL!, { max: 1 });
    try {
      await holder.first("SELECT pg_advisory_lock(CAST(? AS BIGINT))", [key]);
      const change = rt.db.batch([
        { sql: "UPDATE users SET password_hash = password_hash || 'changed' WHERE id = ?", params: [id] },
        { sql: "SELECT pg_advisory_xact_lock(CAST(? AS BIGINT))", params: [key] },
        { sql: "DELETE FROM password_resets WHERE user_id = ?", params: [id] },
      ]);
      await waitUntil(holder, "SELECT 1 AS one FROM pg_locks WHERE locktype = 'advisory' AND CAST(objid AS BIGINT) = CAST(? AS BIGINT) AND NOT granted", [key]);
      const used = confirm(token, "new-password");
      // The confirmation waits on the account's row, which the change holds.
      await waitUntil(holder, "SELECT 1 AS one FROM pg_stat_activity WHERE wait_event_type = 'Lock' AND query LIKE 'UPDATE users%'");
      await holder.first("SELECT pg_advisory_unlock(CAST(? AS BIGINT))", [key]);
      await change;
      // The change came first, so the link no longer works; neither request failed.
      expect((await used).status).toBe(400);
    } finally {
      await holder.close?.();
    }
  });

  it("limits requests per address and per network peer", async () => {
    stubEmail();
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() });
    const { email } = await account("fay");
    const statuses = [];
    // Each request comes from another peer: the address alone is limited to 3 in 15 minutes.
    for (let i = 0; i < 4; i++) statuses.push((await client(app)("/api/auth/password-reset", { body: { email } })).status);
    expect(statuses).toEqual([200, 200, 200, 429]);
    // One peer is limited to 10 in 15 minutes, whatever the addresses.
    const peer = client(app);
    const fromPeer = [];
    for (let i = 0; i < 11; i++) fromPeer.push((await peer("/api/auth/password-reset", { body: { email: mail(`someone${i}`) } })).status);
    expect(fromPeer.slice(0, 10).every((s) => s === 200)).toBe(true);
    expect(fromPeer[10]).toBe(429);
    vi.setSystemTime(Date.now() + 15 * 60 * 1000 + 1);
    expect((await peer("/api/auth/password-reset", { body: { email } })).status).toBe(200);
    await settle();
  });

  it("is only offered when the instance can email a trustworthy link", async () => {
    const config = { ...rt.config };
    try {
      expect((await client(app)("/api/instance")).json.passwordReset).toBe(true);

      // No email: nothing is offered, and asking says to get a link from an admin.
      rt.config.resendApiKey = undefined;
      expect((await client(app)("/api/instance")).json).toMatchObject({ emailEnabled: false, passwordReset: false });
      const noEmail = await client(app)("/api/auth/password-reset", { body: { email: mail("gus") } });
      expect(noEmail.status).toBe(400);
      expect(noEmail.json.error).toContain("Ask an admin");

      // Node without PUBLIC_URL only knows the Host header, which the sender picks.
      rt.config.resendApiKey = "re_test";
      rt.config.publicUrl = undefined;
      expect((await client(app)("/api/instance")).json).toMatchObject({ emailEnabled: true, passwordReset: false });
      expect((await client(app)("/api/auth/password-reset", { body: { email: mail("gus") } })).status).toBe(400);
    } finally {
      Object.assign(rt.config, config);
    }
  });

  it("links to PUBLIC_URL, or the routed hostname on Cloudflare, never a forwarded host", async () => {
    const { email } = await account("hal");
    const forged = { "X-Forwarded-Host": "attacker.example" };
    stubEmail();
    await client(app)("/api/auth/password-reset", { body: { email }, headers: forged });
    await settle();
    expect(sent[0].text).toContain("https://analytics.example.com/reset-password#");
    expect(sent[0].text).not.toContain("attacker");

    const config = { ...rt.config };
    const platform = rt.platform;
    try {
      rt.config.publicUrl = undefined;
      rt.platform = "cloudflare";
      stubEmail();
      const r = await app.request("https://analytics.example.com/api/auth/password-reset", {
        method: "POST",
        headers: { "Content-Type": "application/json", "CF-Connecting-IP": "10.9.9.9", "X-Forwarded-Host": "attacker.example" },
        body: JSON.stringify({ email }),
      });
      expect(r.status).toBe(200);
      await settle();
      expect(sent[0].text).toContain("https://analytics.example.com/reset-password#");
      expect(sent[0].text).not.toContain("attacker");
    } finally {
      Object.assign(rt.config, config);
      rt.platform = platform;
    }
  });

  describe("admin links", () => {
    let admin: Client;

    beforeAll(async () => {
      await createUser(rt.db, { email: mail("admin"), password: "admin-password", isAdmin: true });
      admin = client(app);
      expect((await admin("/api/auth/login", { body: { email: mail("admin"), password: "admin-password" } })).status).toBe(200);
    });

    it.runIf(name === "postgres")("queues deleting a user and a link confirmation instead of deadlocking", async () => {
      // A trigger holds the real deletion after it has removed the user's links, on a lock the test holds, while a
      // confirmation starts. Both take the account's row first, so the confirmation waits for the deletion instead of
      // each holding a row the other needs.
      const { email, id } = await account("leaving");
      const token = await resetToken(email);
      const key = 1 + Math.floor(Math.random() * 2 ** 30);
      const holder = await postgresDatabase(TEST_DATABASE_URL!, { max: 1 });
      await rt.db.exec(`CREATE FUNCTION hold_delete() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN PERFORM pg_advisory_xact_lock(${key}); RETURN NULL; END $$;
        CREATE TRIGGER hold_delete AFTER DELETE ON api_keys FOR EACH STATEMENT EXECUTE FUNCTION hold_delete();`);
      try {
        await holder.first("SELECT pg_advisory_lock(CAST(? AS BIGINT))", [key]);
        const deleting = admin(`/api/admin/users/${id}`, { method: "DELETE" });
        await waitUntil(holder, "SELECT 1 AS one FROM pg_locks WHERE locktype = 'advisory' AND CAST(objid AS BIGINT) = CAST(? AS BIGINT) AND NOT granted", [key]);
        const used = confirm(token, "new-password");
        // The confirmation waits on a row the deletion holds.
        await waitUntil(holder, "SELECT 1 AS one FROM pg_stat_activity WHERE wait_event_type = 'Lock' AND (query LIKE 'UPDATE users%' OR query LIKE 'UPDATE password_resets%')");
        await holder.first("SELECT pg_advisory_unlock(CAST(? AS BIGINT))", [key]);
        expect((await deleting).status).toBe(200);
        expect((await used).status).toBe(400);
      } finally {
        await holder.close?.();
        await rt.db.exec("DROP TRIGGER IF EXISTS hold_delete ON api_keys; DROP FUNCTION IF EXISTS hold_delete();");
      }
    });

    it.runIf(name === "postgres")("queues deleting a user and their email change instead of deadlocking", async () => {
      // A trigger holds the email change after it has taken the rows of their website's email alerts, before it takes
      // the account's row, while the deletion starts.
      const { email, id, session } = await account("moving");
      const siteId = (await admin("/api/sites", { body: { domain: "moving.example" } })).json.site.id;
      await rt.db.run("INSERT INTO site_members (site_id, user_id, role, created_at) VALUES (?, ?, 'viewer', ?)", [siteId, id, Date.now()]);
      const alert = (await admin(`/api/sites/${siteId}/alerts`, { body: { type: "traffic_spike", channel: "email", config: { email: `${email}, someone@example.org` } } })).json.alert.id;
      const key = 1 + Math.floor(Math.random() * 2 ** 30);
      const holder = await postgresDatabase(TEST_DATABASE_URL!, { max: 1 });
      await rt.db.exec(`CREATE FUNCTION hold_move() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN PERFORM pg_advisory_xact_lock(${key}); RETURN NULL; END $$;
        CREATE TRIGGER hold_move AFTER UPDATE ON alerts FOR EACH STATEMENT EXECUTE FUNCTION hold_move();`);
      try {
        await holder.first("SELECT pg_advisory_lock(CAST(? AS BIGINT))", [key]);
        const moving = session("/api/account", { method: "PATCH", body: { email: mail("moved"), current: "old-password" } });
        await waitUntil(holder, "SELECT 1 AS one FROM pg_locks WHERE locktype = 'advisory' AND CAST(objid AS BIGINT) = CAST(? AS BIGINT) AND NOT granted", [key]);
        const deleting = admin(`/api/admin/users/${id}`, { method: "DELETE" });
        // The deletion waits on an alert the email change holds.
        await waitUntil(holder, "SELECT 1 AS one FROM pg_stat_activity WHERE wait_event_type = 'Lock' AND wait_event <> 'advisory' AND query LIKE 'UPDATE alerts%'");
        await holder.first("SELECT pg_advisory_unlock(CAST(? AS BIGINT))", [key]);
        expect((await moving).status).toBe(200);
        expect((await deleting).status).toBe(200);
      } finally {
        await holder.close?.();
        await rt.db.exec("DROP TRIGGER IF EXISTS hold_move ON alerts; DROP FUNCTION IF EXISTS hold_move();");
      }
      expect(await rt.db.first("SELECT id FROM users WHERE id = ?", [id])).toBeNull();
      const row = await rt.db.first<{ config: string }>("SELECT config FROM alerts WHERE id = ?", [alert]);
      expect(JSON.parse(row!.config).email).toBe("someone@example.org");
    });

    it("lets an admin copy a link that sets a user's password, valid 24 hours", async () => {
      const { email, id, session } = await account("ivy");
      vi.useFakeTimers({ toFake: ["Date"], now: Date.now() });
      const created = await admin(`/api/admin/users/${id}/password-link`, { body: {} });
      expect(created.status).toBe(200);
      expect(created.json).toMatchObject({ email, expiresAt: Date.now() + 24 * 60 * 60 * 1000 });
      expect(created.json.url).toMatch(/^https:\/\/analytics\.example\.com\/reset-password#[a-f0-9]{64}$/);

      vi.setSystemTime(Date.now() + 23 * 60 * 60 * 1000);
      expect((await confirm(tokenOf(created.json.url), "admin-set-password")).status).toBe(200);
      expect((await session("/api/auth/me")).json.user).toBeNull();
      expect(await canLogIn(email, "admin-set-password")).toBe(true);

      const expired = await admin(`/api/admin/users/${id}/password-link`, { body: {} });
      vi.setSystemTime(Date.now() + 24 * 60 * 60 * 1000 + 1);
      expect((await confirm(tokenOf(expired.json.url), "too-late-password")).status).toBe(400);
    });

    it("is for admins only, and for users that exist", async () => {
      const { id, session } = await account("jo");
      const r = await session(`/api/admin/users/${id}/password-link`, { body: {} });
      expect(r.status).toBe(403);
      expect((await admin("/api/admin/users/no-such-user/password-link", { body: {} })).status).toBe(404);
    });

    it("replaces a reset link, and is removed with the user", async () => {
      const { email, id } = await account("kai");
      const emailed = await resetToken(email);
      const copied = tokenOf((await admin(`/api/admin/users/${id}/password-link`, { body: {} })).json.url);
      expect((await confirm(emailed, "new-password")).status).toBe(400);
      expect((await admin(`/api/admin/users/${id}`, { method: "DELETE" })).status).toBe(200);
      expect(await rt.db.first("SELECT id FROM password_resets WHERE user_id = ?", [id])).toBeNull();
      expect((await confirm(copied, "new-password")).status).toBe(400);
    });
  });
});
