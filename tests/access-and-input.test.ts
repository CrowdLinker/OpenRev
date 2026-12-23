import { beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../src/server/app";
import type { Runtime } from "../src/server/context";
import type { Database } from "../src/server/db/types";
import { realPostgresDb, TEST_DATABASE_URL, testDb, testRuntime } from "./helpers";
import { pgliteDb } from "./pglite";

// Requests that got further than they should have: an instance admin's token over MCP, an invitation id that matched
// every invitation, and values of the wrong type or with a NUL character that failed as a 500.

const DATABASES: [string, () => Promise<Database>][] = [
  ["sqlite", testDb],
  ["pglite", pgliteDb],
  ...(TEST_DATABASE_URL ? ([["postgres", realPostgresDb]] as [string, () => Promise<Database>][]) : []),
];
const BASE = "http://openrev.test";

describe.each(DATABASES)("access and input (%s)", (_name, makeDb) => {
  let rt: Runtime;
  let app: ReturnType<typeof createApp>;
  let siteId = "";

  function client(auth: { token?: string } = {}) {
    let cookie = "";
    return async (path: string, body?: unknown, method?: string) => {
      const res = await app.request(BASE + path, {
        method: method ?? (body === undefined ? "GET" : "POST"),
        headers: { "Content-Type": "application/json", ...(cookie ? { Cookie: cookie } : {}), ...(auth.token ? { Authorization: `Bearer ${auth.token}` } : {}) },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      const setCookie = res.headers.get("set-cookie");
      if (setCookie?.startsWith("openrev_auth=")) cookie = setCookie.split(";")[0];
      return { status: res.status, json: (await res.json().catch(() => null)) as any }; // eslint-disable-line @typescript-eslint/no-explicit-any
    };
  }
  const owner = client();
  const admin = client();

  beforeAll(async () => {
    rt = await testRuntime(await makeDb());
    app = createApp(() => rt);
    await owner("/api/auth/signup", { email: "owner@example.com", password: "supersecret", name: "Owner" });
    siteId = (await owner("/api/sites", { domain: "example.com" })).json.site.id;
    await owner("/api/admin/settings", { signupEnabled: true }, "PATCH");
    const adminId = (await admin("/api/auth/signup", { email: "admin@example.com", password: "supersecret", name: "Admin" })).json.user.id;
    expect((await owner(`/api/admin/users/${adminId}`, { is_admin: true }, "PATCH")).status).toBe(200);
  });

  it("gives an instance admin's account token the same answer over MCP as over the API on a website they aren't a member of", async () => {
    const token = (await admin("/api/account/tokens", { name: "cli" })).json.key as string;
    const withToken = client({ token });
    expect((await withToken(`/api/v1/analytics/overview?websiteId=${siteId}`)).status).toBe(404);
    // The same request from a member's token is answered, so the 404 above is about membership.
    const ownerToken = client({ token: (await owner("/api/account/tokens", { name: "cli" })).json.key as string });
    expect((await ownerToken(`/api/v1/analytics/overview?websiteId=${siteId}`)).status).toBe(200);
    const tool = async (name: string, args: Record<string, unknown>) =>
      (await withToken("/mcp", { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: { websiteId: siteId, ...args } } })).json.result;
    for (const [name, args] of [
      ["get_overview", {}],
      ["list_payments", {}],
      ["add_note", { text: "from a token" }],
    ] as const) {
      const result = await tool(name, args);
      expect(result.isError, name).toBe(true);
      expect(result.content[0].text).toBe("Website not found");
    }
    expect((await withToken("/mcp", { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "list_websites", arguments: {} } })).json.result.content[0].text).toBe("[]");
    expect((await owner(`/api/sites/${siteId}/notes`)).json.notes).toEqual([]);
    // Signed in to the dashboard, the admin still sees the website.
    expect((await admin(`/api/sites/${siteId}`)).status).toBe(200);
  });

  it("revokes one invitation by the id the list gives, and refuses anything shorter", async () => {
    for (const email of ["a@example.com", "b@example.com", "c@example.com"]) {
      expect((await owner(`/api/sites/${siteId}/invites`, { email, role: "viewer" })).status).toBe(200);
    }
    const listed = async () => (await owner(`/api/sites/${siteId}/members`)).json.invites as { id: string; email: string }[];
    const before = await listed();
    expect(before).toHaveLength(3);
    for (const id of ["%", "%25", "_", before[0].id.slice(0, 4), `${before[0].id.slice(0, 11)}%25`]) {
      expect((await owner(`/api/sites/${siteId}/invites/${id}`, undefined, "DELETE")).status, id).toBe(400);
    }
    expect(await listed()).toHaveLength(3);
    expect((await owner(`/api/sites/${siteId}/invites/${before[0].id}`, undefined, "DELETE")).status).toBe(200);
    expect((await listed()).map((i) => i.email).sort()).toEqual(before.slice(1).map((i) => i.email).sort());
  });

  it("answers 400, not 500, to a number where text belongs", async () => {
    expect((await owner("/api/account", { name: 5 }, "PATCH")).status).toBe(400);
    expect((await owner("/api/account", { email: 5 }, "PATCH")).status).toBe(400);
    expect((await owner("/api/account/tokens", { name: 5 })).status).toBe(400);
    expect((await owner("/api/sites", { domain: 5 })).status).toBe(400);
    expect((await owner("/api/sites", { domain: "other.example.com", name: 5 })).status).toBe(400);
    expect((await owner(`/api/sites/${siteId}/keys`, { name: 5 })).status).toBe(400);
    expect((await owner("/api/auth/me")).json.user.name).toBe("Owner");
  });

  it("refuses a NUL character in a request body, and drops one from the address bar", async () => {
    expect((await owner("/api/account", { name: "Ow\u0000ner" }, "PATCH")).status).toBe(400);
    expect((await owner(`/api/sites/${siteId}/notes`, { text: "Launch\u0000 day", date: "2026-01-05" })).status).toBe(400);
    expect((await owner(`/api/sites/${siteId}/notes`, { "te\u0000xt": "Launch day" })).status).toBe(400);
    expect((await owner("/api/auth/me")).json.user.name).toBe("Owner");
    expect((await owner(`/api/sites/${siteId}/stats/overview?period=7d&filter_page=${encodeURIComponent("/a\u0000b")}`)).status).toBe(200);
  });

  it("gives no extra sign-in or reset attempts for an address with NUL characters in it", async () => {
    // Each spelling would have had its own counter while reaching the same account. None gets as far as a counter now.
    const guest = client();
    for (let i = 0; i < 12; i++) {
      const email = `owner${"\u0000".repeat(i + 1)}@example.com`;
      expect((await guest("/api/auth/login", { email, password: "wrong-password" })).status).toBe(400);
      expect((await guest("/api/auth/password-reset", { email })).status).toBe(400);
    }
    // Those twelve used up none of the account's ten attempts (counters are per process, so one check per database).
    expect((await guest("/api/auth/login", { email: "owner@example.com", password: "wrong-password" })).status).toBe(401);
  });
});
