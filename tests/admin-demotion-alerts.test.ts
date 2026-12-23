import { beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../src/server/app";
import type { Database } from "../src/server/db/types";
import { testDb, testRuntime } from "./helpers";
import { pgliteDb } from "./pglite";

// An instance admin sees every website, so their address counts as a member's in every website's email alerts. When
// they stop being an admin, it leaves the alerts of the websites they aren't a member of, as a removed member's does.

const BASE = "http://openrev.test";

describe.each<[string, () => Promise<Database>]>([
  ["sqlite", testDb],
  ["pglite", pgliteDb],
])("demoting an instance admin (%s)", (_name, makeDb) => {
  let app: ReturnType<typeof createApp>;

  function session() {
    let cookie = "";
    return async (path: string, body?: unknown, method?: string) => {
      const res = await app.request(BASE + path, {
        method: method ?? (body === undefined ? "GET" : "POST"),
        headers: { "Content-Type": "application/json", ...(cookie ? { Cookie: cookie } : {}) },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      const setCookie = res.headers.get("set-cookie");
      if (setCookie?.startsWith("openrev_auth=")) cookie = setCookie.split(";")[0];
      return { status: res.status, json: (await res.json()) as any }; // eslint-disable-line @typescript-eslint/no-explicit-any
    };
  }

  beforeAll(async () => {
    const rt = await testRuntime(await makeDb());
    app = createApp(() => rt);
  });

  it("takes their address out of the email alerts of websites they aren't a member of", async () => {
    const owner = session();
    await owner("/api/auth/signup", { email: "owner@example.com", password: "supersecret", name: "Owner" });
    const siteId = (await owner("/api/sites", { domain: "example.com" })).json.site.id;
    await owner("/api/admin/settings", { signupEnabled: true }, "PATCH");
    const helper = session();
    const helperId = (await helper("/api/auth/signup", { email: "helper@example.com", password: "supersecret", name: "Helper" })).json.user.id;
    const own = (await helper("/api/sites", { domain: "helper.example" })).json.site.id;
    expect((await owner(`/api/admin/users/${helperId}`, { is_admin: true }, "PATCH")).status).toBe(200);

    const alert = async (site: string, who: ReturnType<typeof session>, email: string) =>
      (await who(`/api/sites/${site}/alerts`, { type: "payment", channel: "email", config: { email } })).json.alert.id as string;
    const shared = await alert(siteId, owner, "owner@example.com, Helper@Example.com");
    const alone = await alert(siteId, owner, "helper@example.com");
    const theirs = await alert(own, helper, "helper@example.com");
    const read = async (site: string, who: ReturnType<typeof session>) =>
      Object.fromEntries(((await who(`/api/sites/${site}/alerts`)).json.alerts as { id: string; enabled: boolean; config: { email: string } }[]).map((a) => [a.id, a]));

    expect((await owner(`/api/admin/users/${helperId}`, { is_admin: false }, "PATCH")).status).toBe(200);
    const after = await read(siteId, owner);
    expect(after[shared].config.email).toBe("owner@example.com");
    expect(after[shared].enabled).toBe(true);
    expect(after[alone].config.email).toBe("");
    expect(after[alone].enabled).toBe(false);
    // Their own website's alert, and their account, are as they were.
    expect((await read(own, helper))[theirs]).toMatchObject({ enabled: true, config: { email: "helper@example.com" } });
    expect((await helper("/api/auth/me")).json.user).toMatchObject({ email: "helper@example.com", is_admin: 0 });
    expect((await helper(`/api/sites/${siteId}`)).status).toBe(404);
  });
});
