import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { createApp } from "../src/server/app";
import type { Runtime } from "../src/server/context";
import { migrate, migrations } from "../src/server/db/migrations";
import { nodeSqliteDatabase } from "../src/server/db/sqlite-node";
import type { Database } from "../src/server/db/types";
import { sha256Hex } from "../src/server/lib/crypto";
import { createUser } from "../src/server/services/auth";
import { realPostgresDb, TEST_DATABASE_URL, testDb, testRuntime } from "./helpers";
import { pgliteDb } from "./pglite";

// Invitations are bound to the address they're sent to (and rate-limited per member).

const BASE = "http://openrev.test";
type Json = any; // eslint-disable-line @typescript-eslint/no-explicit-any

const DATABASES: [string, () => Promise<Database>][] = [
  ["sqlite", testDb],
  ["pglite", pgliteDb],
  ...(TEST_DATABASE_URL ? ([["postgres", realPostgresDb]] as [string, () => Promise<Database>][]) : []),
];

let clients = 0;

/** One person: their own session cookie, and their own address so sign-ups stay under the per-address limit. */
function client(app: ReturnType<typeof createApp>) {
  let cookie = "";
  const n = ++clients;
  const ip = `10.1.${n >> 8}.${n & 255}`;
  /** `slowBody`: the body arrives after that many milliseconds, as if over a slow connection. */
  return async (path: string, init: { method?: string; body?: unknown; slowBody?: number } = {}) => {
    const headers: Record<string, string> = { "X-Forwarded-For": ip };
    if (cookie) headers.Cookie = cookie;
    if (init.body !== undefined) headers["Content-Type"] = "application/json";
    const payload = init.body !== undefined ? JSON.stringify(init.body) : undefined;
    const delay = init.slowBody;
    // With its length announced, the body isn't read before the route (only checked against the size limit).
    if (payload !== undefined && delay) headers["Content-Length"] = String(new TextEncoder().encode(payload).length);
    const body =
      payload !== undefined && delay
        ? new ReadableStream<Uint8Array>({
            async start(c) {
              await new Promise((resolve) => setTimeout(resolve, delay));
              c.enqueue(new TextEncoder().encode(payload));
              c.close();
            },
          })
        : payload;
    const res = await app.request(BASE + path, {
      method: init.method ?? (init.body !== undefined ? "POST" : "GET"),
      headers,
      body,
      ...(body instanceof ReadableStream ? { duplex: "half" } : {}),
    } as RequestInit);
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

const tokenOf = (url: string) => new URL(url).pathname.split("/").pop()!;

describe.each(DATABASES)("invitations (%s)", (_name, makeDb) => {
  let rt: Runtime;
  let app: ReturnType<typeof createApp>;
  let owner: Client;
  let ownerId = "";
  let siteId = "";

  beforeAll(async () => {
    rt = await testRuntime(await makeDb());
    app = createApp(() => rt);
    owner = client(app);
    ownerId = (await owner("/api/auth/signup", { body: { email: "owner@example.com", password: "supersecret" } })).json.user.id;
    siteId = (await owner("/api/sites", { body: { domain: "example.com" } })).json.site.id;
  });

  /** An existing account, signed in. */
  async function signedIn(email: string) {
    await createUser(rt.db, { email, password: "supersecret" });
    const c = client(app);
    expect((await c("/api/auth/login", { body: { email, password: "supersecret" } })).status).toBe(200);
    return c;
  }

  const invite = async (email: string, role = "viewer", by: Client = owner) => (await by(`/api/sites/${siteId}/invites`, { body: { email, role } })).json;

  it("needs a valid email to create an invitation, and returns the link to copy", async () => {
    for (const email of [undefined, "", "not-an-email", "a@b"]) {
      const r = await owner(`/api/sites/${siteId}/invites`, { body: { email, role: "viewer" } });
      expect(r.status, String(email)).toBe(400);
      expect(r.json.error).toContain("email");
    }
    const created = await owner(`/api/sites/${siteId}/invites`, { body: { email: " Alice@Example.com ", role: "viewer" } });
    expect(created.status).toBe(200);
    // Email isn't configured here: the link is the only way, and nothing pretends it was sent.
    expect(created.json).toMatchObject({ email: "alice@example.com", emailed: false });
    expect(created.json.emailError).toBeUndefined();
    expect(created.json.url).toContain("/invite/");
    expect((await owner(`/api/invites/${tokenOf(created.json.url)}`)).json).toMatchObject({ email: "alice@example.com", role: "viewer", site: { domain: "example.com" } });
    const pending = (await owner(`/api/sites/${siteId}/members`)).json.invites;
    expect(pending.map((i: { email: string }) => i.email)).toContain("alice@example.com");
  });

  it("only lets the invited address sign up with the link, and a wrong attempt doesn't use it up", async () => {
    const token = tokenOf((await invite("bob@example.com")).url);
    const eve = client(app);
    const wrong = await eve("/api/auth/signup", { body: { email: "eve@example.com", password: "supersecret", invite: token } });
    expect(wrong.status).toBe(403);
    expect(wrong.json.error).toContain("sent to bob@example.com");
    // No account was made, and the invitation still works for Bob.
    expect((await eve("/api/auth/login", { body: { email: "eve@example.com", password: "supersecret" } })).status).toBe(401);
    expect((await eve(`/api/invites/${token}`)).status).toBe(200);

    const bob = client(app);
    const joined = await bob("/api/auth/signup", { body: { email: "BOB@example.com", password: "supersecret", invite: token } });
    expect(joined.status).toBe(200);
    expect((await bob("/api/sites")).json.sites.map((s: { id: string }) => s.id)).toEqual([siteId]);
    // Single use.
    expect((await bob(`/api/invites/${token}`)).status).toBe(404);
  });

  it("only lets an account with the invited address accept it while signed in", async () => {
    const token = tokenOf((await invite("carol@example.com", "admin")).url);
    const dave = await signedIn("dave@example.com");
    const wrong = await dave(`/api/invites/${token}/accept`, { body: {} });
    expect(wrong.status).toBe(403);
    expect(wrong.json.error).toContain("sent to carol@example.com");
    expect(wrong.json.error).toContain("signed in as dave@example.com");
    expect((await dave(`/api/sites/${siteId}`)).status).toBe(404);
    expect((await dave(`/api/invites/${token}`)).status).toBe(200);

    // Carol already has an account: signing up again says to sign in, and leaves the invitation alone.
    await createUser(rt.db, { email: "Carol@Example.com", password: "supersecret" });
    const again = await client(app)("/api/auth/signup", { body: { email: "carol@example.com", password: "supersecret", invite: token } });
    expect(again.status).toBe(409);
    expect(again.json.error).toContain("Sign in");
    const carol = client(app);
    expect((await carol("/api/auth/login", { body: { email: "carol@example.com", password: "supersecret" } })).status).toBe(200);
    const accepted = await carol(`/api/invites/${token}/accept`, { body: {} });
    expect(accepted.status).toBe(200);
    expect(accepted.json.siteId).toBe(siteId);
    const members = (await owner(`/api/sites/${siteId}/members`)).json.members as { email: string; role: string }[];
    expect(members.find((m) => m.email === "carol@example.com")?.role).toBe("admin");
    expect((await carol(`/api/invites/${token}/accept`, { body: {} })).status).toBe(404);
  });

  it("treats an invitation without an email as invalid", async () => {
    const token = "legacy-token-without-email";
    const now = Date.now();
    await rt.db.run("INSERT INTO invites (id, site_id, email, role, can_see_revenue, created_by, created_at, expires_at) VALUES (?, ?, NULL, 'admin', 0, ?, ?, ?)", [
      await sha256Hex(token),
      siteId,
      ownerId,
      now,
      now + 86_400_000,
    ]);
    expect((await client(app)(`/api/invites/${token}`)).status).toBe(404);
    expect((await client(app)("/api/auth/signup", { body: { email: "frank@example.com", password: "supersecret", invite: token } })).status).toBe(400);
    const grace = await signedIn("grace@example.com");
    expect((await grace(`/api/invites/${token}/accept`, { body: {} })).status).toBe(404);
    expect(await rt.db.first("SELECT id FROM invites WHERE id = ?", [await sha256Hex(token)])).toBeNull();
  });

  it("emails the invitation to the invited address, and returns the link with the error when sending fails", async () => {
    const sent: { to: string[]; subject: string; text: string; html: string }[] = [];
    let status = 200;
    rt.config.resendApiKey = "re_test";
    vi.stubGlobal("fetch", async (_url: string | URL, init?: RequestInit) => {
      sent.push(JSON.parse(String(init?.body)));
      return new Response(status === 200 ? "{}" : "quota exceeded", { status });
    });
    try {
      const ok = await invite("heidi@example.com");
      expect(ok).toMatchObject({ email: "heidi@example.com", emailed: true });
      expect(sent).toHaveLength(1);
      expect(sent[0].to).toEqual(["heidi@example.com"]);
      expect(sent[0].text).toContain(ok.url);
      expect(sent[0].text).toContain("This invitation is for heidi@example.com");
      expect(sent[0].html).toContain(ok.url);

      status = 429;
      const failed = await invite("ivan@example.com");
      expect(failed.emailed).toBe(false);
      expect(failed.emailError).toContain("429");
      expect(failed.url).toContain("/invite/");
      expect((await owner(`/api/invites/${tokenOf(failed.url)}`)).status).toBe(200);
    } finally {
      vi.unstubAllGlobals();
      rt.config.resendApiKey = undefined;
    }
  });

  describe("rate limit", () => {
    afterEach(() => vi.useRealTimers());

    it("lets a member create 20 invitations an hour", async () => {
      const judy = await signedIn("judy@example.com");
      const judyId = (await judy("/api/auth/me")).json.user.id;
      await rt.db.run("INSERT INTO site_members (site_id, user_id, role, created_at) VALUES (?, ?, 'admin', ?)", [siteId, judyId, Date.now()]);
      vi.useFakeTimers({ toFake: ["Date"], now: Date.now() });
      // Invalid requests don't count.
      expect((await judy(`/api/sites/${siteId}/invites`, { body: { role: "viewer" } })).status).toBe(400);
      for (let i = 0; i < 20; i++) expect((await judy(`/api/sites/${siteId}/invites`, { body: { email: `teammate${i}@example.com` } })).status).toBe(200);
      const limited = await judy(`/api/sites/${siteId}/invites`, { body: { email: "one-too-many@example.com" } });
      expect(limited.status).toBe(429);
      // Per member: the owner can still invite.
      expect((await invite("kim@example.com")).url).toContain("/invite/");
      vi.setSystemTime(Date.now() + 60 * 60 * 1000 + 1);
      expect((await judy(`/api/sites/${siteId}/invites`, { body: { email: "one-too-many@example.com" } })).status).toBe(200);
    });

    it("counts invitations sent at the same time, while their bodies are still arriving", async () => {
      const lee = await signedIn("lee@example.com");
      const leeId = (await lee("/api/auth/me")).json.user.id;
      await rt.db.run("INSERT INTO site_members (site_id, user_id, role, created_at) VALUES (?, ?, 'admin', ?)", [siteId, leeId, Date.now()]);
      const statuses = await Promise.all(
        Array.from({ length: 25 }, (_, i) => lee(`/api/sites/${siteId}/invites`, { body: { email: `burst${i}@example.com` }, slowBody: 20 }).then((r) => r.status)),
      );
      expect(statuses.filter((s) => s === 200)).toHaveLength(20);
      expect(statuses.filter((s) => s === 429)).toHaveLength(5);
    });
  });
});

/** Applies the migrations up to `last`, as an older OpenRev would have. */
async function migrateUpTo(db: Database, last: number) {
  await db.exec("CREATE TABLE IF NOT EXISTS _migrations (id INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at BIGINT NOT NULL)");
  for (const m of migrations.filter((x) => x.id <= last)) {
    await db.exec(m.sql);
    await db.run("INSERT INTO _migrations (id, name, applied_at) VALUES (?, ?, ?)", [m.id, m.name, Date.now()]);
  }
}

describe.each([
  ["sqlite", () => nodeSqliteDatabase(":memory:")],
  ["pglite", () => pgliteDb({ migrate: false })],
] as [string, () => Promise<Database>][])("upgrading to email-bound invitations (%s)", (_name, makeDb) => {
  it("deletes the invitations that have no email and keeps the others", async () => {
    const db = await makeDb();
    await migrateUpTo(db, 7);
    const now = Date.now();
    const add = (id: string, email: string | null) =>
      db.run("INSERT INTO invites (id, site_id, email, role, can_see_revenue, created_by, created_at, expires_at) VALUES (?, 'site', ?, 'viewer', 0, 'user', ?, ?)", [
        id,
        email,
        now,
        now + 86_400_000,
      ]);
    await add("no-email", null);
    await add("blank-email", "  ");
    await add("with-email", "alice@example.com");
    await migrate(db);
    expect((await db.all<{ id: string }>("SELECT id FROM invites ORDER BY id")).map((r) => r.id)).toEqual(["with-email"]);
    await db.close?.();
  });
});
