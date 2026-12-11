import { afterEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../src/server/app";
import type { Runtime } from "../src/server/context";
import type { Database } from "../src/server/db/types";
import { verifyPassword } from "../src/server/lib/crypto";
import { authenticate, NO_PASSWORD } from "../src/server/services/auth";
import { realPostgresDb, TEST_DATABASE_URL, testDb, testRuntime } from "./helpers";
import { pgliteDb } from "./pglite";

// PROVISIONING_SECRET and POST /api/setup/owner: a script or a hosting control plane creates the first account.

const BASE = "http://openrev.test";
const SECRET = "provisioning-secret-for-tests";
type Json = any; // eslint-disable-line @typescript-eslint/no-explicit-any

const DATABASES: [string, () => Promise<Database>][] = [
  ["sqlite", testDb],
  ["pglite", pgliteDb],
  ...(TEST_DATABASE_URL ? ([["postgres", realPostgresDb]] as [string, () => Promise<Database>][]) : []),
];

let peers = 0;

async function instance(makeDb: () => Promise<Database>, provisioningSecret?: string) {
  const rt: Runtime = await testRuntime(await makeDb());
  rt.config.provisioningSecret = provisioningSecret;
  rt.config.publicUrl = "https://analytics.example.com";
  const app = createApp(() => rt);
  /** A request from its own network address, with a session cookie when `cookie` is given. */
  const call = async (path: string, init: { method?: string; body?: unknown; headers?: Record<string, string>; cookie?: { value: string } } = {}) => {
    const n = ++peers;
    const headers: Record<string, string> = { "X-Forwarded-For": `10.3.${n >> 8}.${n & 255}`, ...init.headers };
    if (init.body !== undefined) headers["Content-Type"] = "application/json";
    if (init.cookie?.value) headers.Cookie = init.cookie.value;
    const res = await app.request(BASE + path, {
      method: init.method ?? (init.body !== undefined ? "POST" : "GET"),
      headers,
      body: init.body !== undefined ? JSON.stringify(init.body) : undefined,
    });
    const setCookie = res.headers.get("set-cookie");
    if (init.cookie && setCookie?.startsWith("openrev_auth=")) init.cookie.value = setCookie.split(";")[0];
    const text = await res.text();
    let json: Json = text;
    try {
      json = JSON.parse(text);
    } catch {
      /* not JSON */
    }
    return { status: res.status, json, headers: res.headers };
  };
  const setup = (body: unknown, auth = `Bearer ${SECRET}`) => call("/api/setup/owner", { body, headers: { Authorization: auth } });
  return { rt, app, call, setup };
}

const tokenOf = (url: string) => url.match(/\/reset-password#([a-f0-9]{64})$/)![1];

describe.each(DATABASES)("owner set-up with PROVISIONING_SECRET (%s)", (_name, makeDb) => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it("doesn't exist without PROVISIONING_SECRET, and the first sign-up becomes the admin as before", async () => {
    const { call, setup } = await instance(makeDb);
    for (const method of ["GET", "POST", "PUT"]) {
      const r = await call("/api/setup/owner", { method, headers: { Authorization: `Bearer ${SECRET}` } });
      expect(r.status, method).toBe(404);
    }
    expect((await setup({ email: "owner@example.com" })).status).toBe(404);
    expect((await call("/api/instance")).json).toMatchObject({ hasUsers: false, signupEnabled: true });
    const first = await call("/api/auth/signup", { body: { email: "first@example.com", password: "supersecret" } });
    expect(first.status).toBe(200);
    expect(first.json.user.is_admin).toBe(1);
  });

  it("refuses other methods and callers without the secret", async () => {
    const { call, setup, rt } = await instance(makeDb, SECRET);
    for (const method of ["GET", "PUT", "DELETE"]) {
      const r = await call("/api/setup/owner", { method, headers: { Authorization: `Bearer ${SECRET}` } });
      expect(r.status, method).toBe(405);
      expect(r.headers.get("allow")).toBe("POST");
    }
    for (const auth of ["", SECRET, `Bearer ${SECRET.slice(0, -1)}`, `Bearer ${SECRET}x`, `bearer ${SECRET}`, "Bearer "]) {
      expect((await setup({ email: "owner@example.com" }, auth)).status, auth).toBe(401);
    }
    expect((await call("/api/setup/owner", { body: { email: "owner@example.com" } })).status).toBe(401);
    expect((await rt.db.first<{ n: number }>("SELECT COUNT(*) AS n FROM users"))?.n).toBe(0);
  });

  it("refuses to create the first account by sign-up until the owner is set up", async () => {
    const { call, rt } = await instance(makeDb, SECRET);
    expect((await call("/api/instance")).json).toMatchObject({ hasUsers: false, signupEnabled: false });
    const r = await call("/api/auth/signup", { body: { email: "squatter@example.com", password: "supersecret" } });
    expect(r.status).toBe(403);
    expect(r.json.error).toBe("This OpenRev instance isn't set up yet.");
    expect((await rt.db.first<{ n: number }>("SELECT COUNT(*) AS n FROM users"))?.n).toBe(0);
  });

  it("creates the owner as an admin without a password, closes sign-up, and returns a 7-day set-password link", async () => {
    const { call, setup, rt } = await instance(makeDb, SECRET);
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() });
    const r = await setup({ email: " Owner@Example.com ", name: " Olive " });
    expect(r.status).toBe(200);
    expect(r.json).toMatchObject({
      user: { email: "owner@example.com", name: "Olive", is_admin: 1 },
      expiresAt: Date.now() + 7 * 24 * 60 * 60 * 1000,
      emailed: false,
    });
    expect(r.json.setPasswordUrl).toMatch(/^https:\/\/analytics\.example\.com\/reset-password#[a-f0-9]{64}$/);
    const row = await rt.db.first<{ password_hash: string; is_admin: number }>("SELECT password_hash, is_admin FROM users WHERE id = ?", [r.json.user.id]);
    expect(row).toMatchObject({ password_hash: NO_PASSWORD, is_admin: 1 });
    expect((await call("/api/instance")).json).toMatchObject({ hasUsers: true, signupEnabled: false });
    expect((await call("/api/auth/signup", { body: { email: "late@example.com", password: "supersecret" } })).status).toBe(403);

    // Only once.
    const again = await setup({ email: "second@example.com" });
    expect(again.status).toBe(409);
    expect((await rt.db.first<{ n: number }>("SELECT COUNT(*) AS n FROM users"))?.n).toBe(1);

    // The link works for 7 days, then signs the owner in.
    vi.setSystemTime(Date.now() + 7 * 24 * 60 * 60 * 1000 - 60_000);
    const browser = { value: "" };
    const set = await call("/api/auth/password-reset/confirm", { body: { token: tokenOf(r.json.setPasswordUrl), password: "owner-password" }, cookie: browser });
    expect(set.status).toBe(200);
    expect((await call("/api/auth/me", { cookie: browser })).json.user).toMatchObject({ email: "owner@example.com", is_admin: 1 });
    expect((await call("/api/auth/login", { body: { email: "owner@example.com", password: "owner-password" } })).status).toBe(200);
  });

  it("can't sign in to the owner account before its password is set", async () => {
    const { call, setup, rt } = await instance(makeDb, SECRET);
    expect((await setup({ email: "owner@example.com" })).status).toBe(200);
    for (const password of ["", " ", NO_PASSWORD, "null", "undefined", "pbkdf2", "supersecret"]) {
      const r = await call("/api/auth/login", { body: { email: "owner@example.com", password } });
      expect(r.status, JSON.stringify(password)).toBe(password ? 401 : 400);
      expect(await authenticate(rt.db, "owner@example.com", password)).toBeNull();
    }
    expect(await verifyPassword("", NO_PASSWORD)).toBe(false);
  });

  it("expires the owner link after 7 days; the owner can still use Forgot password", async () => {
    const { call, setup } = await instance(makeDb, SECRET);
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() });
    const r = await setup({ email: "owner@example.com" });
    vi.setSystemTime(Date.now() + 7 * 24 * 60 * 60 * 1000 + 1);
    const late = await call("/api/auth/password-reset/confirm", { body: { token: tokenOf(r.json.setPasswordUrl), password: "owner-password" } });
    expect(late.status).toBe(400);
  });

  it("checks the email address, and that the body is a JSON object", async () => {
    const { setup } = await instance(makeDb, SECRET);
    for (const body of [{}, { email: "" }, { email: "not-an-email" }, { email: 42 }, null, [], "owner@example.com", 42]) {
      expect((await setup(body)).status, JSON.stringify(body)).toBe(400);
    }
  });

  it("emails the link with sendEmail when email works", async () => {
    const { setup, rt } = await instance(makeDb, SECRET);
    rt.config.resendApiKey = "re_test";
    const sent: { to: string[]; subject: string; text: string }[] = [];
    vi.stubGlobal("fetch", async (_url: string | URL, init?: RequestInit) => {
      sent.push(JSON.parse(String(init?.body)));
      return new Response("{}");
    });
    const r = await setup({ email: "owner@example.com", sendEmail: true });
    expect(r.status).toBe(200);
    expect(r.json.emailed).toBe(true);
    expect(sent).toHaveLength(1);
    expect(sent[0].to).toEqual(["owner@example.com"]);
    expect(sent[0].subject).toBe("Set your OpenRev password");
    expect(sent[0].text).toContain(r.json.setPasswordUrl);
    expect(sent[0].text).toContain("expires in 7 days");
  });

  it("doesn't email without sendEmail, and returns the link when sending fails", async () => {
    const { setup, rt } = await instance(makeDb, SECRET);
    rt.config.resendApiKey = "re_test";
    vi.stubGlobal("fetch", async () => new Response("quota exceeded", { status: 429 }));
    const failed = await setup({ email: "owner@example.com", sendEmail: true });
    expect(failed.status).toBe(200);
    expect(failed.json).toMatchObject({ emailed: false });
    expect(failed.json.emailError).toContain("429");
    expect(failed.json.setPasswordUrl).toContain("/reset-password#");

    const other = await instance(makeDb, SECRET);
    other.rt.config.resendApiKey = "re_test";
    const quiet = vi.fn(async () => new Response("{}"));
    vi.stubGlobal("fetch", quiet);
    expect((await other.setup({ email: "owner@example.com" })).json.emailed).toBe(false);
    expect(quiet).not.toHaveBeenCalled();
  });

  it("gives the same owner a new link while they have no password, and nobody else one", async () => {
    const { call, setup, rt } = await instance(makeDb, SECRET);
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() });
    const first = await setup({ email: "owner@example.com", name: "Olive" });
    expect(first.status).toBe(200);

    // The first link expired unused: the same call gives a new one for the same account, and the old one stops working.
    vi.setSystemTime(Date.now() + 8 * 24 * 60 * 60 * 1000);
    const again = await setup({ email: " Owner@example.com ", name: "Someone else" });
    expect(again.status).toBe(200);
    expect(again.json).toMatchObject({ user: { id: first.json.user.id, email: "owner@example.com", name: "Olive", is_admin: 1 } });
    expect(again.json.expiresAt).toBe(Date.now() + 7 * 24 * 60 * 60 * 1000);
    expect(again.json.setPasswordUrl).not.toBe(first.json.setPasswordUrl);
    expect((await rt.db.first<{ n: number }>("SELECT COUNT(*) AS n FROM users"))?.n).toBe(1);
    expect((await setup({ email: "other@example.com" })).status).toBe(409);

    const browser = { value: "" };
    expect((await call("/api/auth/password-reset/confirm", { body: { token: tokenOf(first.json.setPasswordUrl), password: "owner-password" } })).status).toBe(400);
    const set = await call("/api/auth/password-reset/confirm", { body: { token: tokenOf(again.json.setPasswordUrl), password: "owner-password" }, cookie: browser });
    expect(set.status).toBe(200);

    // Once the owner has a password, set-up is done for good.
    expect((await setup({ email: "owner@example.com" })).status).toBe(409);
  });

  it("creates one owner when set-up is called several times at once", async () => {
    const { setup, rt } = await instance(makeDb, SECRET);
    const results = await Promise.all([setup({ email: "a@example.com" }), setup({ email: "b@example.com" }), setup({ email: "c@example.com" })]);
    expect(results.map((r) => r.status).sort()).toEqual([200, 409, 409]);
    expect((await rt.db.first<{ n: number }>("SELECT COUNT(*) AS n FROM users"))?.n).toBe(1);
    expect(await rt.db.first("SELECT value FROM instance WHERE key = 'owner_setup'")).toBeNull();
  });
});
