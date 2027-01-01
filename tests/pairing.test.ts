import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../src/server/app";
import type { Runtime } from "../src/server/context";
import type { Database } from "../src/server/db/types";
import { createPairing, PAIRING_TTL } from "../src/server/services/auth";
import { realPostgresDb, TEST_DATABASE_URL, testDb, testRuntime } from "./helpers";
import { pgliteDb } from "./pglite";

// Signing a phone in with a QR code: POST /api/account/pairing makes a one-time code, POST /api/v1/pair exchanges it
// for an account token, DELETE /api/v1/pair signs the phone out.

type Json = any; // eslint-disable-line @typescript-eslint/no-explicit-any

const DATABASES: [string, () => Promise<Database>][] = [
  ["sqlite", testDb],
  ["pglite", pgliteDb],
  ...(TEST_DATABASE_URL ? ([["postgres", realPostgresDb]] as [string, () => Promise<Database>][]) : []),
];

// Counts on across databases: they share the limits per address.
let clients = 0;

describe.each(DATABASES)("pairing a phone (%s)", (_name, makeDb) => {
  let rt: Runtime;
  let app: ReturnType<typeof createApp>;
  let cookie = "";
  let ip = "";

  async function call(path: string, init: { method?: string; body?: unknown; key?: string; signedIn?: boolean } = {}) {
    const headers: Record<string, string> = { "X-Forwarded-For": ip };
    if (init.signedIn) headers.Cookie = cookie;
    if (init.key) headers.Authorization = `Bearer ${init.key}`;
    if (init.body !== undefined) headers["Content-Type"] = "application/json";
    const res = await app.request("http://openrev.test" + path, {
      method: init.method ?? (init.body !== undefined ? "POST" : "GET"),
      headers,
      body: init.body !== undefined ? JSON.stringify(init.body) : undefined,
    });
    const set = res.headers.get("set-cookie");
    if (set?.startsWith("openrev_auth=")) cookie = set.split(";")[0];
    return { status: res.status, headers: res.headers, json: (await res.json()) as Json };
  }
  const newCode = async () => (await call("/api/account/pairing", { body: {}, signedIn: true })).json as { id: string; code: string; expiresIn: number };
  const pair = (code: unknown, device: unknown = "Jane's iPhone") => call("/api/v1/pair", { body: { code, device } });
  const tokens = async () => (await call("/api/account/tokens", { signedIn: true })).json.tokens as Json[];

  beforeEach(async () => {
    ip = `10.7.0.${++clients}`;
    rt = await testRuntime(await makeDb());
    app = createApp(() => rt);
    await call("/api/auth/signup", { body: { email: "jane@example.com", password: "correct horse" } });
    await call("/api/sites", { body: { domain: "example.com", name: "Example" }, signedIn: true });
  });
  afterEach(() => void vi.restoreAllMocks());

  it("exchanges a code once for an account token named after the device", async () => {
    const { id, code, expiresIn } = await newCode();
    expect(code).toMatch(/^[a-f0-9]{40}$/);
    expect(expiresIn).toBe(PAIRING_TTL);
    expect(await tokens()).toEqual([]);

    const paired = await pair(code);
    expect(paired.status).toBe(201);
    expect(paired.headers.get("cache-control")).toBe("no-store");
    const token = paired.json.data.token as string;
    const sites = await call("/api/v1/websites", { key: token });
    expect(sites.json.data).toMatchObject([{ domain: "example.com", role: "owner" }]);
    // The code's id is the token's, which is how the page that shows the code knows that this phone has connected.
    expect(await tokens()).toMatchObject([{ id, name: "Jane's iPhone", prefix: token.slice(0, 10) }]);

    expect((await pair(code)).status).toBe(400);
    expect(await tokens()).toHaveLength(1);
  });

  it("tells an app whose token it has, without a name or an email, and a website's key nothing", async () => {
    const { user } = (await call("/api/auth/me", { signedIn: true })).json;
    const token = (await pair((await newCode()).code)).json.data.token as string;
    const other = (await call("/api/account/tokens", { body: { name: "script" }, signedIn: true })).json.key as string;
    for (const key of [token, other]) expect((await call("/api/v1/account", { key })).json).toEqual({ status: "success", data: { id: user.id, external_id: null, rights: [] } });

    const [{ id: site }] = (await call("/api/v1/websites", { key: token })).json.data;
    const siteKey = (await call(`/api/sites/${site}/keys`, { body: { name: "site" }, signedIn: true })).json.key as string;
    const refused = await call("/api/v1/account", { key: siteKey });
    expect([refused.status, refused.json.error.message]).toEqual([403, expect.stringContaining("website's key")]);
    expect((await call("/api/v1/account")).status).toBe(401);
  });

  it("tells a phone what it may do, as when it was connected", async () => {
    const { code } = (await call("/api/account/pairing", { body: { rights: ["tests"] }, signedIn: true })).json;
    const { token, rights } = (await pair(code)).json.data;
    expect(rights).toEqual(["tests"]);
    expect((await call("/api/v1/account", { key: token })).json.data.rights).toEqual(["tests"]);
  });

  it("gives one token when two phones send the same code at once", async () => {
    const { code } = await newCode();
    const answers = await Promise.all([pair(code), pair(code)]);
    expect(answers.map((a) => a.status).sort()).toEqual([201, 400]);
    expect(await tokens()).toHaveLength(1);
  });

  it("refuses expired, replaced and made-up codes, and needs a signed-in user to make one", async () => {
    const first = await newCode();
    const second = await newCode();
    expect((await pair(first.code)).status).toBe(400);
    const now = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(now + PAIRING_TTL + 1000);
    expect((await pair(second.code)).status).toBe(400);
    clock.mockRestore();
    for (const bad of [undefined, null, 42, "", "nope", "%", "a".repeat(40), "pair:" + "a".repeat(40)]) expect((await pair(bad)).status).toBe(400);
    expect((await call("/api/account/pairing", { body: {} })).status).toBe(401);
    expect(await tokens()).toEqual([]);
  });

  it("leaves one code when several are asked for at once", async () => {
    await newCode();
    const user = (await rt.db.all<{ id: string }>("SELECT id FROM users"))[0].id;
    for (let round = 0; round < 5; round++) {
      await Promise.all(Array.from({ length: 6 }, () => createPairing(rt.db, user)));
      expect(await rt.db.all("SELECT id FROM api_keys")).toHaveLength(1);
    }
  });

  it("never accepts the code itself as a key", async () => {
    const { code } = await newCode();
    for (const key of [code, `ort_${code}`, `ort_${code}00000000`, `pair:${code}`]) expect((await call("/api/v1/websites", { key })).status).toBe(401);
  });

  it("limits failed codes per network, not successful ones", async () => {
    for (let i = 0; i < 20; i++) await pair("b".repeat(40));
    expect((await pair("b".repeat(40))).status).toBe(429);
    ip = `10.8.0.${clients}`;
    expect((await pair((await newCode()).code)).status).toBe(201);
  });

  it("signs the phone out, and leaves website keys alone", async () => {
    const token = (await pair((await newCode()).code)).json.data.token as string;
    const site = (await call("/api/v1/websites", { key: token })).json.data[0];
    const websiteKey = (await call(`/api/sites/${site.id}/keys`, { body: { name: "backend" }, signedIn: true })).json.key as string;
    expect((await call("/api/v1/pair", { method: "DELETE", key: websiteKey })).status).toBe(400);
    expect((await call("/api/v1/websites", { key: websiteKey })).status).toBe(200);
    expect((await call("/api/v1/pair", { method: "DELETE" })).status).toBe(401);
    expect((await call("/api/v1/pair", { method: "DELETE", key: token })).status).toBe(200);
    expect((await call("/api/v1/websites", { key: token })).status).toBe(401);
  });

  it("compares a day that isn't over with the same part of the day before when asked", async () => {
    const token = (await pair((await newCode()).code)).json.data.token as string;
    const site = (await call("/api/v1/websites", { key: token })).json.data[0];
    const overview = async (extra: string) => (await call(`/api/v1/analytics/overview?period=today&timezone=UTC&websiteId=${site.id}${extra}`, { key: token })).json;
    // Two visits yesterday, at 09:00 and 21:00, and one today at 09:00. It's 10:00.
    const now = Date.UTC(2026, 5, 15, 10);
    const visits = [now - 25 * 3_600_000, now - 13 * 3_600_000, now - 3_600_000];
    for (const [i, ts] of visits.entries()) {
      await rt.db.run(
        "INSERT INTO sessions (id, site_id, visitor_id, started_at, last_seen_at, pageviews, channel) VALUES (?, ?, ?, ?, ?, 1, 'Direct')",
        [`s${i}`, site.id, `v${i}`, ts, ts],
      );
    }
    vi.spyOn(Date, "now").mockReturnValue(now);
    const whole = await overview("");
    expect([whole.data.visitors, whole.previous.visitors]).toEqual([1, 2]);
    expect(whole).not.toHaveProperty("previous_range");
    const soFar = await overview("&compare=elapsed");
    expect([soFar.data.visitors, soFar.previous.visitors]).toEqual([1, 1]);
    expect(soFar.previous_range).toEqual({ from: Date.UTC(2026, 5, 14), to: now - 24 * 3_600_000 });
  });
});
