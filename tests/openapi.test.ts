import { HonoRequest } from "hono/request";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { createApp } from "../src/server/app";
import { PHONE_RIGHTS } from "../src/shared/phone-rights";
import { v1Routes } from "../src/server/routes/v1";
import { createForm } from "../src/server/services/forms";
import { testDb, testRuntime } from "./helpers";

// Keeps the API's own description (/api/v1/openapi.json) in step with the routes: the same paths, and for each one the
// query parameters that the route really reads.

/** Other spellings that still work and aren't in the description on purpose. */
const ALIASES = new Set(["website_id", "completed_goal"]);
/** Short for /analytics/breakdowns/{dimension}, and the description itself. */
const NOT_DESCRIBED = new Set(["get /analytics/{}", "get /openapi.json"]);

/** `/costs/:costId` and `/costs/{id}` are the same path. */
const plain = (path: string) => path.replace(/:\w+|\{\w+\}/g, "{}");

type Operation = { parameters?: { name: string; in: string }[] };

describe("the API's description", () => {
  let app: ReturnType<typeof createApp>;
  let paths: Record<string, Record<string, Operation>>;
  let siteId = "";
  let funnelId = "";
  let formId = "";
  let cookie = "";

  const call = (path: string, method = "GET", body?: unknown, headers: Record<string, string> = { Cookie: cookie }) =>
    app.request(`http://openrev.test${path}`, {
      method,
      headers: { "Content-Type": "application/json", ...headers },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  /** As a phone that may do everything gets it. */
  const token = async () => {
    const { code } = (await (await call("/api/account/pairing", "POST", { rights: Object.keys(PHONE_RIGHTS) })).json()) as { code: string };
    return ((await (await call("/api/v1/pair", "POST", { code }, {})).json()) as { data: { token: string } }).data.token;
  };

  beforeAll(async () => {
    const rt = await testRuntime(await testDb());
    app = createApp(() => rt);
    const signup = await call("/api/auth/signup", "POST", { email: "owner@example.com", password: "supersecret" }, {});
    cookie = signup.headers.get("set-cookie")!.split(";")[0];
    siteId = ((await (await call("/api/sites", "POST", { domain: "example.com" })).json()) as { site: { id: string } }).site.id;
    funnelId = "funnel-1";
    await rt.db.run("INSERT INTO funnels (id, site_id, name, steps, created_at) VALUES (?, ?, 'F', ?, ?)", [
      funnelId,
      siteId,
      JSON.stringify([{ type: "page", value: "/" }, { type: "page", value: "/pricing" }]),
      Date.now(),
    ]);
    formId = (await createForm(rt.db, siteId, { name: "Form", config: {} })).id;
    paths = ((await (await call("/api/v1/openapi.json")).json()) as { paths: typeof paths }).paths;
  });
  afterEach(() => vi.restoreAllMocks());

  const operations = () => Object.entries(paths).flatMap(([path, methods]) => Object.entries(methods).map(([method, op]) => ({ path, method, op })));

  it("has every route, and only those", () => {
    const routes = v1Routes()
      .routes.filter((r) => r.method !== "ALL")
      .map((r) => `${r.method.toLowerCase()} ${plain(r.path)}`)
      .filter((r) => !NOT_DESCRIBED.has(r));
    expect(operations().map((o) => `${o.method} ${plain(o.path)}`).sort()).toEqual([...new Set(routes)].sort());
  });

  it("names the query parameters that each route reads", async () => {
    const original = HonoRequest.prototype.query as (this: HonoRequest, key?: string) => unknown;
    const range = paths["/notes"].get.parameters!.map((p) => p.name);
    for (const { path, method, op } of operations()) {
      const auth = { Authorization: `Bearer ${await token()}` };
      const read = new Set<string>();
      vi.spyOn(HonoRequest.prototype, "query").mockImplementation(function (this: HonoRequest, key?: string) {
        // Without a name, a report reads its range and filters from all of them.
        for (const name of key === undefined ? range : [key]) read.add(name);
        return original.call(this, key) as never;
      });
      const url = path.replace("{funnelId}", funnelId).replace("{formId}", formId).replace("{dimension}", "source").replace(/\{\w+\}/g, "unknown-id-0000");
      const res = await call(`/api/v1${url}?websiteId=${siteId}`, method.toUpperCase(), method === "get" || method === "delete" ? undefined : {}, auth);
      vi.restoreAllMocks();
      expect(res.status, `${method} ${path}`).toBeLessThan(500);

      const described = (op.parameters ?? []).filter((p) => p.in === "query").map((p) => p.name);
      // `interval` belongs to the range too, but only the reports over time use it.
      expect(described.filter((name) => name !== "interval").sort(), `${method} ${path}`).toEqual([...read].filter((name) => !ALIASES.has(name)).sort());
    }
  });
});
