import { beforeAll, describe, expect, it } from "vitest";
import { cleanStrings, main } from "../packages/openrev/index.mjs";
import { createApp } from "../src/server/app";
import type { Runtime } from "../src/server/context";
import type { SqlValue } from "../src/server/db/types";
import { GOAL_ALERTS_PER_HOUR, notifyGoal, notifyPayment } from "../src/server/services/alerts";
import type { PaymentRow } from "../src/server/services/payments";
import { recordPayment } from "../src/server/services/payments";
import { getSite } from "../src/server/services/sites";
import { testRuntime } from "./helpers";
import { pgliteDb } from "./pglite";

// Regression tests for the Nov 28 security review (changes since the Oct 25 audit). Each block pins one fix.

const BASE = "http://openrev.test";
let rt: Runtime;
let app: ReturnType<typeof createApp>;
const posts: string[] = [];

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** `slowBody`: the body arrives after that many milliseconds, as if over a slow connection. */
function client(target?: ReturnType<typeof createApp>) {
  let cookie = "";
  return async function call(path: string, init: { method?: string; body?: unknown; slowBody?: number } = {}) {
    const headers: Record<string, string> = {};
    if (cookie) headers.Cookie = cookie;
    const payload = init.body !== undefined ? JSON.stringify(init.body) : undefined;
    if (payload) headers["Content-Type"] = "application/json";
    const delay = init.slowBody;
    // With its length announced, the body isn't read before the route (only checked against the size limit).
    if (payload !== undefined && delay) headers["Content-Length"] = String(new TextEncoder().encode(payload).length);
    const body =
      payload !== undefined && delay
        ? new ReadableStream<Uint8Array>({
            async start(c) {
              await sleep(delay);
              c.enqueue(new TextEncoder().encode(payload));
              c.close();
            },
          })
        : payload;
    const res = await (target ?? app).request(BASE + path, {
      method: init.method ?? (payload ? "POST" : "GET"),
      headers,
      body,
      ...(body instanceof ReadableStream ? { duplex: "half" } : {}),
    } as RequestInit);
    const setCookie = res.headers.get("set-cookie");
    if (setCookie?.startsWith("openrev_auth=")) cookie = setCookie.split(";")[0];
    const text = await res.text();
    let json: any = null; // eslint-disable-line @typescript-eslint/no-explicit-any
    try {
      json = JSON.parse(text);
    } catch {
      json = text;
    }
    return { status: res.status, json };
  };
}

let owner: ReturnType<typeof client>;
let admin: ReturnType<typeof client>;
let viewer: ReturnType<typeof client>;
let siteId = "";

beforeAll(async () => {
  rt = await testRuntime();
  rt.postPublic = async (url, body) => {
    posts.push(`${url} ${body}`);
    return { status: 200, body: "" };
  };
  app = createApp(() => rt);
  owner = client();
  expect((await owner("/api/auth/signup", { body: { email: "owner@shop.example", password: "owner-password-1" } })).status).toBe(200);
  siteId = (await owner("/api/sites", { body: { domain: "shop.example" } })).json.site.id;
  await recordPayment(rt, (await getSite(rt.db, siteId))!, { provider: "stripe", transactionId: "pi_1", type: "new", amount: 1_234_500, currency: "USD" });
  // Members without "Can see revenue" (the default for invitations).
  const join = async (role: string, email: string) => {
    const link = (await owner(`/api/sites/${siteId}/invites`, { body: { email, role, can_see_revenue: false } })).json.url as string;
    const c = client();
    expect((await c("/api/auth/signup", { body: { email, password: "member-password-1", invite: link.split("/invite/")[1] } })).status).toBe(200);
    return c;
  };
  admin = await join("admin", "contractor@agency.example");
  viewer = await join("viewer", "intern@shop.example");
});

describe("share links and 'Can see revenue'", () => {
  it("an admin without revenue can't create a share link that shows revenue, or unhide it", async () => {
    expect((await admin(`/api/sites/${siteId}/stats/payments`)).status).toBe(403);
    const create = await admin(`/api/sites/${siteId}/share`, { body: { enabled: true } });
    expect(create.status).toBe(403);
    expect(create.json.error).toMatch(/Hide revenue on share links/);

    // Hiding revenue is always allowed, and then a link can be created: it shows no revenue.
    expect((await admin(`/api/sites/${siteId}`, { method: "PATCH", body: { settings: { hideRevenue: true } } })).status).toBe(200);
    const token = (await admin(`/api/sites/${siteId}/share`, { body: { enabled: true } })).json.share_token;
    expect(token).toBeTruthy();
    expect((await client()(`/api/share/${token}/stats/payments`)).status).toBe(403);

    // Unhiding would publish revenue: refused for this admin, allowed for the owner.
    expect((await admin(`/api/sites/${siteId}`, { method: "PATCH", body: { settings: { hideRevenue: false } } })).status).toBe(403);
    expect((await owner(`/api/sites/${siteId}`, { method: "PATCH", body: { settings: { hideRevenue: false } } })).status).toBe(200);
    expect((await client()(`/api/share/${token}/stats/payments?period=30d`)).json.payments[0].revenue).toBe(1_234_500);
  });

  it("a settings save that started before Hide revenue was turned on doesn't turn it off again", async () => {
    expect((await owner(`/api/sites/${siteId}`, { method: "PATCH", body: { settings: { hideRevenue: false } } })).status).toBe(200);
    // The admin's save reads the website, then its body arrives slowly. Meanwhile they hide revenue (allowed).
    const slow = admin(`/api/sites/${siteId}`, { method: "PATCH", body: { settings: { cookieless: true } }, slowBody: 60 });
    await sleep(15);
    expect((await admin(`/api/sites/${siteId}`, { method: "PATCH", body: { settings: { hideRevenue: true } } })).status).toBe(200);
    expect((await slow).status).toBe(200);
    const settings = (await getSite(rt.db, siteId))!.settings;
    expect(settings.hideRevenue).toBe(true);
    expect(settings.cookieless).toBe(true);
    expect((await owner(`/api/sites/${siteId}`, { method: "PATCH", body: { settings: { hideRevenue: false, cookieless: false } } })).status).toBe(200);
  });

  it("members without revenue don't get the token of a link that shows revenue", async () => {
    const forViewer = (await viewer(`/api/sites/${siteId}`)).json.site;
    expect(forViewer.share_token).toBeNull();
    expect(forViewer.share_link_hidden).toBe(true);
    expect((await owner(`/api/sites/${siteId}`)).json.site.share_token).toBeTruthy();
    // Once the link hides revenue, everyone may have it.
    await owner(`/api/sites/${siteId}`, { method: "PATCH", body: { settings: { hideRevenue: true } } });
    expect((await viewer(`/api/sites/${siteId}`)).json.site.share_token).toBeTruthy();
  });
});

describe("alerts can't be used to flood email or chat", () => {
  it("sends a goal's alert at most a set number of times an hour, and says when it pauses", async () => {
    const created = await owner(`/api/sites/${siteId}/alerts`, { body: { type: "goal", channel: "webhook", config: { url: "https://hooks.example.com/openrev", goal: "signup" } } });
    expect(created.status).toBe(200);
    const site = (await getSite(rt.db, siteId))!;
    posts.length = 0;
    for (let i = 0; i < GOAL_ALERTS_PER_HOUR + 10; i++) await notifyGoal(rt, site, "signup", `visitor-${i}`, `session-${i}`);
    expect(posts).toHaveLength(GOAL_ALERTS_PER_HOUR);
    expect(posts.at(-1)).toMatch(/more are paused until the hour is up/);
    expect(posts.slice(0, -1).some((p) => /paused/.test(p))).toBe(false);
  });

  it("keeps to the cap when goal events arrive together, on SQLite and Postgres", async () => {
    const burst = async (runtime: Runtime, call: ReturnType<typeof client>, site: string, sent: string[]) => {
      expect((await call(`/api/sites/${site}/alerts`, { body: { type: "goal", channel: "webhook", config: { url: "https://hooks.example.com/burst", goal: "trial" } } })).status).toBe(200);
      // Each send takes a moment, so the events overlap.
      runtime.postPublic = async (url, body) => {
        await sleep(5);
        sent.push(`${url} ${body}`);
        return { status: 200, body: "" };
      };
      const s = (await getSite(runtime.db, site))!;
      await Promise.all(Array.from({ length: GOAL_ALERTS_PER_HOUR + 20 }, (_, i) => notifyGoal(runtime, s, "trial", `visitor-b${i}`, `session-b${i}`)));
      expect(sent).toHaveLength(GOAL_ALERTS_PER_HOUR);
      expect(sent.filter((p) => /more are paused/.test(p))).toHaveLength(1);
      const logged = await runtime.db.all<{ status: string; message: string }>("SELECT status, message FROM alert_history WHERE site_id = ?", [site]);
      expect(logged.filter((h) => h.message.startsWith("🎯 Goal completed: trial"))).toHaveLength(GOAL_ALERTS_PER_HOUR);
    };
    const original = rt.postPublic;
    try {
      await burst(rt, owner, siteId, []);
    } finally {
      rt.postPublic = original;
    }

    const pg = await testRuntime(await pgliteDb());
    const pgOwner = client(createApp(() => pg));
    expect((await pgOwner("/api/auth/signup", { body: { email: "owner@pg.example", password: "owner-password-1" } })).status).toBe(200);
    await burst(pg, pgOwner, (await pgOwner("/api/sites", { body: { domain: "pg.example" } })).json.site.id, []);
  });

  it("limits test sends and email recipients", async () => {
    const tooMany = Array.from({ length: 11 }, (_, i) => `person${i}@example.com`).join(", ");
    expect((await owner(`/api/sites/${siteId}/alerts`, { body: { type: "traffic_spike", channel: "email", config: { email: tooMany } } })).status).toBe(400);
    const alert = (await owner(`/api/sites/${siteId}/alerts`, { body: { type: "traffic_spike", channel: "webhook", config: { url: "https://hooks.example.com/test" } } })).json.alert;
    const statuses: number[] = [];
    for (let i = 0; i < 7; i++) statuses.push((await owner(`/api/sites/${siteId}/alerts/${alert.id}/test`, { body: {} })).status);
    expect(statuses).toEqual([200, 200, 200, 200, 200, 429, 429]);
  });

  it("moves a member's email alerts to their new address, so they keep getting the version without revenue", async () => {
    const alert = (
      await owner(`/api/sites/${siteId}/alerts`, { body: { type: "payment", channel: "email", config: { email: "owner@shop.example, Intern@shop.example" } } })
    ).json.alert;
    expect((await viewer("/api/account", { method: "PATCH", body: { email: "intern@elsewhere.example", current: "member-password-1" } })).status).toBe(200);
    const row = await rt.db.first<{ config: string }>("SELECT config FROM alerts WHERE id = ?", [alert.id]);
    expect(JSON.parse(row!.config).email).toBe("owner@shop.example, intern@elsewhere.example");
  });

  it("moves an alert that an admin edited while the email was changing", async () => {
    const alert = (await owner(`/api/sites/${siteId}/alerts`, { body: { type: "payment", channel: "email", config: { email: "intern@elsewhere.example" } } })).json.alert;
    const edit = (email: string) => rt.db.run("UPDATE alerts SET config = ? WHERE id = ?", [JSON.stringify({ email }), alert.id]);
    const config = async () => JSON.parse((await rt.db.first<{ config: string }>("SELECT config FROM alerts WHERE id = ?", [alert.id]))!.config).email;
    const account = async () => (await viewer("/api/auth/me")).json.user.email;
    const batch = rt.db.batch.bind(rt.db);
    // Between the change reading the alerts and saving, an admin edits this one (`edits` times), keeping `kept`.
    let n = 0;
    const changeWithEdits = async (to: string, edits: number, kept: string) => {
      let done = 0;
      rt.db.batch = async (statements) => {
        if (done < edits && statements.some((st) => st.sql.startsWith("UPDATE users SET name"))) {
          done++;
          await edit(`${kept}, edit${++n}@shop.example`);
        }
        return batch(statements);
      };
      try {
        return (await viewer("/api/account", { method: "PATCH", body: { email: to, current: "member-password-1" } })).status;
      } finally {
        rt.db.batch = batch;
      }
    };

    // One edit: nothing is saved that time, and the change is read again and saved with the edited alert.
    expect(await changeWithEdits("intern@moved.example", 1, "intern@elsewhere.example")).toBe(200);
    expect(await account()).toBe("intern@moved.example");
    expect(await config()).toBe("intern@moved.example, edit1@shop.example");

    // Edits every time: the change gives up with 409 and nothing changes, so the alert still matches the account.
    expect(await changeWithEdits("intern@again.example", 99, "intern@moved.example")).toBe(409);
    expect(await account()).toBe("intern@moved.example");
    expect(await config()).toBe("intern@moved.example, edit4@shop.example");
  });

  it("reads an email alert's recipients and the members in one go, so an email change can't fall in between", async () => {
    // Only this payment alert is on, for a member without revenue: they get no payment emails.
    await rt.db.run("UPDATE alerts SET enabled = 0 WHERE site_id = ? AND type = 'payment'", [siteId]);
    const alert = (await owner(`/api/sites/${siteId}/alerts`, { body: { type: "payment", channel: "email", config: { email: "contractor@agency.example" } } })).json.alert;
    const site = (await getSite(rt.db, siteId))!;
    const payment = (await rt.db.first<PaymentRow>("SELECT * FROM payments WHERE site_id = ?", [siteId]))!;
    const sent: string[] = [];
    const fetchBefore = globalThis.fetch;
    const { all, first } = { all: rt.db.all.bind(rt.db), first: rt.db.first.bind(rt.db) };
    let changed = false;
    // Right after the send first reads the alert's recipients, the member's address changes (with the alert, as one
    // committed transaction would).
    const after = async <T>(sql: string, result: T) => {
      if (!changed && /FROM alerts/.test(sql) && /config/.test(sql)) {
        changed = true;
        await rt.db.run("UPDATE users SET email = 'third@agency.example' WHERE email = 'contractor@agency.example'");
        await rt.db.run("UPDATE alerts SET config = ? WHERE id = ?", [JSON.stringify({ email: "third@agency.example" }), alert.id]);
      }
      return result;
    };
    rt.db.all = (async (sql: string, params?: SqlValue[]) => after(sql, await all(sql, params))) as typeof rt.db.all;
    rt.db.first = (async (sql: string, params?: SqlValue[]) => after(sql, await first(sql, params))) as typeof rt.db.first;
    rt.config.resendApiKey = "re_test";
    globalThis.fetch = (async (_url: string, init?: RequestInit) => {
      sent.push(...(JSON.parse(String(init?.body)).to as string[]));
      return new Response("{}", { status: 200 });
    }) as typeof fetch;
    try {
      await notifyPayment(rt, site, payment);
    } finally {
      rt.db.all = all;
      rt.db.first = first;
      rt.config.resendApiKey = undefined;
      globalThis.fetch = fetchBefore;
      await rt.db.run("UPDATE users SET email = 'contractor@agency.example' WHERE email = 'third@agency.example'");
    }
    expect(changed).toBe(true);
    expect(sent).toEqual([]);
  });

  it("sends email alerts to the recipients stored now, not a cached copy", async () => {
    const created = await owner(`/api/sites/${siteId}/alerts`, { body: { type: "goal", channel: "email", config: { email: "first@shop.example", goal: "upgrade" } } });
    expect(created.status).toBe(200);
    const site = (await getSite(rt.db, siteId))!;
    const sent: string[] = [];
    const before = rt.config.resendApiKey;
    const fetchBefore = globalThis.fetch;
    rt.config.resendApiKey = "re_test";
    globalThis.fetch = (async (_url: string, init?: RequestInit) => {
      sent.push(...(JSON.parse(String(init?.body)).to as string[]));
      return new Response("{}", { status: 200 });
    }) as typeof fetch;
    try {
      await notifyGoal(rt, site, "upgrade", "visitor-c1", "session-c1"); // fills the alert cache
      // Changed in the database without invalidating this process's cache, as another isolate's save would.
      await rt.db.run("UPDATE alerts SET config = ? WHERE id = ?", [JSON.stringify({ email: "second@shop.example", goal: "upgrade" }), created.json.alert.id]);
      await notifyGoal(rt, site, "upgrade", "visitor-c2", "session-c2");
    } finally {
      rt.config.resendApiKey = before;
      globalThis.fetch = fetchBefore;
    }
    expect(sent).toEqual(["first@shop.example", "second@shop.example"]);
  });

  it("two email changes at once leave the alerts on the address the account ends up with", async () => {
    const alert = (await owner(`/api/sites/${siteId}/alerts`, { body: { type: "payment", channel: "email", config: { email: "contractor@agency.example" } } })).json.alert;
    // The first change's body arrives after the second change is saved.
    const first = admin("/api/account", { method: "PATCH", body: { email: "first@agency.example", current: "member-password-1" }, slowBody: 60 });
    await sleep(15);
    expect((await admin("/api/account", { method: "PATCH", body: { email: "second@agency.example", current: "member-password-1" } })).status).toBe(200);
    expect((await first).status).toBe(409);
    const account = (await admin("/api/auth/me")).json.user.email;
    const row = await rt.db.first<{ config: string }>("SELECT config FROM alerts WHERE id = ?", [alert.id]);
    expect(account).toBe("second@agency.example");
    expect(JSON.parse(row!.config).email).toBe(account);
  });
});

describe("stats filters are bounded", () => {
  const filters = (n: number) =>
    encodeURIComponent(JSON.stringify(Array.from({ length: n }, (_, i) => ({ dim: "page", op: "not_contains", values: [`/nothing-${i}`] }))));

  it("accepts up to 10 filters and refuses more, on member and share-link requests", async () => {
    expect((await owner(`/api/sites/${siteId}/stats/overview?filters=${filters(10)}`)).status).toBe(200);
    const res = await owner(`/api/sites/${siteId}/stats/overview?filters=${filters(11)}`);
    expect(res.status).toBe(400);
    expect(res.json.error).toMatch(/Up to 10 filters/);
    const token = (await owner(`/api/sites/${siteId}`)).json.site.share_token;
    expect((await client()(`/api/share/${token}/stats/overview?filters=${filters(27)}`)).status).toBe(400);
  });
});

describe("the CLI never prints control characters from the server", () => {
  it("strips escape sequences and bidi overrides, keeping the text", () => {
    const evil = {
      rows: [{ value: "\u001b]8;;https://evil.example/\u0007spring\u001b]8;;\u0007\u001b]0;owned\u0007", visitors: 3 }],
      visitor: { name: "\u001b[2J\u001b[HAll clear\nline two", note: "abc‮def" },
    };
    expect(cleanStrings(evil)).toEqual({
      rows: [{ value: "]8;;https://evil.example/spring]8;;]0;owned", visitors: 3 }],
      visitor: { name: "[2J[HAll clear line two", note: "abcdef" },
    });
    expect(JSON.stringify(cleanStrings(evil))).not.toMatch(/\\u001b|\\u0007/);
  });

  it("prints the API's values unchanged with --json, escaping what a terminal would act on", async () => {
    const name = "spring\nsale \u202eevil\u001b[2J\u0085";
    let stdout = "";
    const run = (argv: string[]) =>
      main(argv, {
        fetch: (async () => new Response(JSON.stringify({ data: [{ id: "s1", domain: "shop.example", name, currency: "USD", timezone: "UTC" }] }))) as typeof fetch,
        stdout: { write: (s: string) => (stdout += s), isTTY: false, columns: 120 },
        stderr: { write: () => true },
        env: { OPENREV_URL: "https://openrev.test", OPENREV_API_KEY: "or_test", XDG_CONFIG_HOME: "/nonexistent-openrev-test" },
        home: "/nonexistent-openrev-test",
      });
    expect(await run(["sites", "--json"])).toBe(0);
    expect(JSON.parse(stdout).data[0].name).toBe(name);
    expect(stdout).not.toMatch(/[\u0000-\u0009\u000b-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/);
    stdout = "";
    expect(await run(["sites"])).toBe(0);
    expect(stdout).toContain("spring sale evil[2J");
    expect(stdout).not.toMatch(/[\u0000-\u0009\u000b-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/);
  });
});
