import { beforeAll, describe, expect, it, vi } from "vitest";
import { createApp } from "../src/server/app";
import type { Runtime } from "../src/server/context";
import { migrate, MIGRATION_LOCK, migrations } from "../src/server/db/migrations";
import { unlimitedReads, type Database, type SqlValue } from "../src/server/db/types";
import { decryptString, encryptString } from "../src/server/lib/crypto";
import { statementTimeoutFromEnv, StatementTimeoutError, withStatementTimeout } from "../src/server/db/postgres";
import { createApiKey } from "../src/server/services/auth";
import { notifyGoal, sealAlertSecrets, UNREADABLE_ALERT_ERROR } from "../src/server/services/alerts";
import { setInstanceValue } from "../src/server/services/instance";
import { recomputeRevenue, relinkCheckoutHints } from "../src/server/services/payments";
import { getSite } from "../src/server/services/sites";
import { TEST_DATABASE_URL, testDb, testRuntime } from "./helpers";
import { pgliteDb } from "./pglite";

// Regression tests for the pre-launch security pass: alert destination secrets, MCP keys in URLs, the PostgreSQL read
// timeout and the invitation email limit.

const BASE = "http://openrev.test";

function client(app: () => ReturnType<typeof createApp>) {
  let cookie = "";
  return async function call(path: string, init: { method?: string; body?: unknown; headers?: Record<string, string> } = {}) {
    const headers: Record<string, string> = { ...(init.headers ?? {}) };
    if (cookie) headers.Cookie = cookie;
    if (init.body !== undefined) headers["Content-Type"] = "application/json";
    const res = await app().request(BASE + path, {
      method: init.method ?? (init.body !== undefined ? "POST" : "GET"),
      headers,
      body: init.body !== undefined ? JSON.stringify(init.body) : undefined,
    });
    const setCookie = res.headers.get("set-cookie");
    if (setCookie?.startsWith("openrev_auth=")) cookie = setCookie.split(";")[0];
    const text = await res.text();
    let json: any = text; // eslint-disable-line @typescript-eslint/no-explicit-any
    try {
      json = JSON.parse(text);
    } catch {
      /* not JSON */
    }
    return { status: res.status, json, headers: res.headers };
  };
}

async function setup(makeDb: () => Promise<Runtime["db"]> = testDb) {
  const rt = await testRuntime(await makeDb());
  const posts: string[] = [];
  rt.postPublic = async (url, body) => {
    posts.push(`${url} ${body}`);
    return { status: 200, body: "" };
  };
  const app = createApp(() => rt);
  const owner = client(() => app);
  expect((await owner("/api/auth/signup", { body: { email: "owner@shop.example", password: "owner-password-1" } })).status).toBe(200);
  const siteId = (await owner("/api/sites", { body: { domain: "shop.example" } })).json.site.id as string;
  return { rt, app, owner, siteId, posts };
}

const SLACK = "https://hooks.slack.com/services/T0000/B0000/abcdefghijklmnopqrstuvwx";
const TOKEN = "123456789:AAEhBP0av28Q_iZ9xYz1234567890abcdef";

describe("alert destinations are stored encrypted and shown masked", () => {
  // decryptString returns plain text unchanged, so a value is checked for the prefix before it is decrypted.
  const ENCRYPTED = /^enc:v1:/;
  let ctx: Awaited<ReturnType<typeof setup>>;
  beforeAll(async () => {
    ctx = await setup();
  });
  const stored = async (id: string) => JSON.parse((await ctx.rt.db.first<{ config: string }>("SELECT config FROM alerts WHERE id = ?", [id]))!.config);

  it("encrypts a webhook URL, never returns it, and still delivers to it", async () => {
    const created = await ctx.owner(`/api/sites/${ctx.siteId}/alerts`, { body: { type: "traffic_spike", channel: "slack", config: { url: SLACK } } });
    expect(created.status).toBe(200);
    const alert = created.json.alert;
    expect(alert.config.url).toBe("https://hooks.slack.com/••••uvwx");
    expect(JSON.stringify((await ctx.owner(`/api/sites/${ctx.siteId}/alerts`)).json)).not.toContain("abcdefghijkl");
    const row = await stored(alert.id);
    expect(row.url).toMatch(/^enc:v1:/);
    expect(JSON.stringify(row)).not.toContain("abcdefghijkl");

    ctx.posts.length = 0;
    expect((await ctx.owner(`/api/sites/${ctx.siteId}/alerts/${alert.id}/test`, { body: {} })).status).toBe(200);
    expect(ctx.posts).toHaveLength(1);
    expect(ctx.posts[0].startsWith(SLACK + " ")).toBe(true);
  });

  it("keeps the saved URL when the masked value comes back, and replaces it with a new one", async () => {
    const alert = (await ctx.owner(`/api/sites/${ctx.siteId}/alerts`, { body: { type: "traffic_spike", channel: "webhook", config: { url: "https://hooks.example.com/openrev/secret-path-1" } } })).json.alert;
    const before = (await stored(alert.id)).url;
    // The dashboard sends the whole config back, masked URL included, when another field changes.
    const edited = await ctx.owner(`/api/sites/${ctx.siteId}/alerts/${alert.id}`, { method: "PATCH", body: { config: { ...alert.config, multiplier: 6 } } });
    expect(edited.status).toBe(200);
    expect((await stored(alert.id)).url).toBe(before);
    expect((await stored(alert.id)).multiplier).toBe(6);

    const replaced = await ctx.owner(`/api/sites/${ctx.siteId}/alerts/${alert.id}`, { method: "PATCH", body: { config: { url: "https://hooks.example.com/openrev/secret-path-2" } } });
    expect(replaced.json.alert.config.url).toBe("https://hooks.example.com/••••th-2");
    ctx.posts.length = 0;
    await ctx.owner(`/api/sites/${ctx.siteId}/alerts/${alert.id}/test`, { body: {} });
    expect(ctx.posts[0]).toMatch(/^https:\/\/hooks\.example\.com\/openrev\/secret-path-2 /);

    // A new value is checked as typed: a masked or private URL isn't accepted.
    expect((await ctx.owner(`/api/sites/${ctx.siteId}/alerts`, { body: { type: "traffic_spike", channel: "slack", config: { url: "https://hooks.slack.com/••••uvwx" } } })).status).toBe(400);
    expect((await ctx.owner(`/api/sites/${ctx.siteId}/alerts/${alert.id}`, { method: "PATCH", body: { config: { url: "https://127.0.0.1/hook" } } })).status).toBe(400);
  });

  it("pauses and resumes an alert without its secret being sent back", async () => {
    const slack = (await ctx.owner(`/api/sites/${ctx.siteId}/alerts`, { body: { type: "traffic_spike", channel: "slack", config: { url: SLACK } } })).json.alert;
    const telegram = (await ctx.owner(`/api/sites/${ctx.siteId}/alerts`, { body: { type: "traffic_spike", channel: "telegram", config: { botToken: TOKEN, chatId: "7" } } })).json.alert;
    for (const a of [slack, telegram]) {
      const before = await stored(a.id);
      expect((await ctx.owner(`/api/sites/${ctx.siteId}/alerts/${a.id}`, { method: "PATCH", body: { enabled: false } })).status).toBe(200);
      expect((await ctx.owner(`/api/sites/${ctx.siteId}/alerts/${a.id}`, { method: "PATCH", body: { enabled: true } })).status).toBe(200);
      expect(await stored(a.id)).toEqual(before);
    }
  });

  it("encrypts and masks Telegram bot tokens the same way", async () => {
    const alert = (await ctx.owner(`/api/sites/${ctx.siteId}/alerts`, { body: { type: "traffic_spike", channel: "telegram", config: { botToken: TOKEN, chatId: "42" } } })).json.alert;
    expect(alert.config.botToken).toBe("••••cdef");
    expect((await stored(alert.id)).botToken).toMatch(/^enc:v1:/);
    expect((await ctx.owner(`/api/sites/${ctx.siteId}/alerts/${alert.id}`, { method: "PATCH", body: { config: { ...alert.config, chatId: "43" } } })).status).toBe(200);
    ctx.posts.length = 0;
    await ctx.owner(`/api/sites/${ctx.siteId}/alerts/${alert.id}/test`, { body: {} });
    expect(ctx.posts[0]).toContain(`https://api.telegram.org/bot${TOKEN}/sendMessage`);
    expect(ctx.posts[0]).toContain('"chat_id":"43"');
  });

  it("still sends alerts saved in plain text by earlier versions, and encrypts them on the scheduled run", async () => {
    const id = "legacy-alert";
    await ctx.rt.db.run("INSERT INTO alerts (id, site_id, type, channel, config, enabled, created_at) VALUES (?, ?, 'traffic_spike', 'discord', ?, 1, ?)", [
      id,
      ctx.siteId,
      JSON.stringify({ url: "https://discord.com/api/webhooks/1/legacy-token-value" }),
      Date.now(),
    ]);
    const listed = (await ctx.owner(`/api/sites/${ctx.siteId}/alerts`)).json.alerts.find((a: { id: string }) => a.id === id);
    expect(listed.config.url).toBe("https://discord.com/••••alue");
    ctx.posts.length = 0;
    expect((await ctx.owner(`/api/sites/${ctx.siteId}/alerts/${id}/test`, { body: {} })).status).toBe(200);
    expect(ctx.posts[0]).toMatch(/^https:\/\/discord\.com\/api\/webhooks\/1\/legacy-token-value /);

    expect(await sealAlertSecrets(ctx.rt)).toBeGreaterThanOrEqual(1);
    expect((await stored(id)).url).toMatch(/^enc:v1:/);
    expect(await sealAlertSecrets(ctx.rt)).toBe(0);
    ctx.posts.length = 0;
    await ctx.owner(`/api/sites/${ctx.siteId}/alerts/${id}/test`, { body: {} });
    expect(ctx.posts[0]).toMatch(/^https:\/\/discord\.com\/api\/webhooks\/1\/legacy-token-value /);
  });

  it("refuses a URL or bot token that isn't text, on any channel, and keeps what was saved", async () => {
    const count = async () => (await ctx.rt.db.first<{ n: number }>("SELECT COUNT(*) AS n FROM alerts WHERE site_id = ?", [ctx.siteId]))!.n;
    const before = await count();
    const post = (channel: string, config: Record<string, unknown>) => ctx.owner(`/api/sites/${ctx.siteId}/alerts`, { body: { type: "traffic_spike", channel, config } });
    // An array of one URL would pass the URL check as its text, then be stored and shown as sent.
    const array = await post("webhook", { url: ["https://hooks.example.com/openrev/secret-path-3"] });
    expect(array.status).toBe(400);
    expect(array.json.error).toBe("Enter the URL as text");
    // A field the channel doesn't use is checked too.
    expect((await post("telegram", { botToken: TOKEN, chatId: "7", url: { href: "https://hooks.example.com/openrev/secret-path-4" } })).json.error).toBe("Enter the URL as text");
    expect((await post("slack", { url: SLACK, botToken: [TOKEN] })).json.error).toBe("Enter the bot token as text");
    expect(await count()).toBe(before);

    const alert = (await post("slack", { url: SLACK })).json.alert;
    const saved = await stored(alert.id);
    for (const config of [{ url: [SLACK] }, { botToken: 123456789 }, { ...alert.config, botToken: { token: TOKEN } }]) {
      expect((await ctx.owner(`/api/sites/${ctx.siteId}/alerts/${alert.id}`, { method: "PATCH", body: { config } })).status).toBe(400);
    }
    expect(await stored(alert.id)).toEqual(saved);
  });

  it("never shows a destination that was saved as something other than text", async () => {
    const id = "non-text-alert";
    await ctx.rt.db.run("INSERT INTO alerts (id, site_id, type, channel, config, enabled, created_at) VALUES (?, ?, 'traffic_spike', 'webhook', ?, 1, ?)", [
      id,
      ctx.siteId,
      JSON.stringify({ url: ["https://hooks.example.com/openrev/secret-path-5"], botToken: { token: TOKEN } }),
      Date.now(),
    ]);
    const listed = (await ctx.owner(`/api/sites/${ctx.siteId}/alerts`)).json.alerts.find((a: { id: string }) => a.id === id);
    // An array, which earlier versions took and read as its text, is masked like text.
    expect(listed.config).toEqual({ url: "https://hooks.example.com/••••th-5", botToken: "••••" });
    // Neither stops the alert being paused: the URL is saved as encrypted text, the unused field as it was.
    expect((await ctx.owner(`/api/sites/${ctx.siteId}/alerts/${id}`, { method: "PATCH", body: { enabled: false } })).status).toBe(200);
    const saved = await stored(id);
    expect(saved.url).toMatch(ENCRYPTED);
    expect(await decryptString("test-secret", saved.url)).toBe("https://hooks.example.com/openrev/secret-path-5");
    expect(saved.botToken).toEqual({ token: TOKEN });
    // The listed config sent back as it is keeps both. A channel that would send with the non-text field needs it again.
    const patch = (body: Record<string, unknown>) => ctx.owner(`/api/sites/${ctx.siteId}/alerts/${id}`, { method: "PATCH", body });
    expect((await patch({ config: listed.config, enabled: true })).status).toBe(200);
    expect(await stored(id)).toEqual(saved);
    expect((await patch({ channel: "telegram", config: { ...listed.config, chatId: "7" } })).json.error).toBe("Enter the full bot token");
    expect(await stored(id)).toEqual(saved);
  });

  it("keeps destinations that earlier versions took as arrays, and encrypts them as the text they were sent as", async () => {
    const insert = (id: string, channel: string, config: Record<string, unknown>) =>
      ctx.rt.db.run("INSERT INTO alerts (id, site_id, type, channel, config, enabled, created_at) VALUES (?, ?, 'traffic_spike', ?, ?, 1, ?)", [
        id,
        ctx.siteId,
        channel,
        JSON.stringify(config),
        Date.now(),
      ]);
    const URL = "https://hooks.example.com/openrev/legacy-array-1";
    await insert("array-webhook", "webhook", { url: [URL] });
    await insert("array-telegram", "telegram", { botToken: [TOKEN], chatId: "9" });
    await insert("array-sweep", "slack", { url: [SLACK] });
    // Earlier versions checked and sent an array as String(value), its items joined with commas.
    const JOINED = "https://hooks.example.com/openrev/legacy-two,legacy-token";
    await insert("array-two", "webhook", { url: ["https://hooks.example.com/openrev/legacy-two", "legacy-token"] });
    ctx.posts.length = 0;
    expect((await ctx.owner(`/api/sites/${ctx.siteId}/alerts/array-webhook/test`, { body: {} })).status).toBe(200);
    expect(ctx.posts[0].startsWith(URL + " ")).toBe(true);

    // Paused without the destination being sent back, which saves it as encrypted text.
    for (const id of ["array-webhook", "array-telegram"]) {
      expect((await ctx.owner(`/api/sites/${ctx.siteId}/alerts/${id}`, { method: "PATCH", body: { enabled: false } })).status).toBe(200);
    }
    expect((await stored("array-webhook")).url).toMatch(ENCRYPTED);
    expect(await decryptString("test-secret", (await stored("array-webhook")).url)).toBe(URL);
    expect((await stored("array-telegram")).botToken).toMatch(ENCRYPTED);
    expect(await decryptString("test-secret", (await stored("array-telegram")).botToken)).toBe(TOKEN);

    // The scheduled run encrypts those that aren't changed.
    expect(await sealAlertSecrets(ctx.rt)).toBeGreaterThanOrEqual(2);
    expect((await stored("array-sweep")).url).toMatch(ENCRYPTED);
    expect(await decryptString("test-secret", (await stored("array-sweep")).url)).toBe(SLACK);
    expect((await stored("array-two")).url).toMatch(ENCRYPTED);
    expect(await decryptString("test-secret", (await stored("array-two")).url)).toBe(JOINED);
    for (const [id, url] of [["array-sweep", SLACK], ["array-two", JOINED]]) {
      ctx.posts.length = 0;
      expect((await ctx.owner(`/api/sites/${ctx.siteId}/alerts/${id}/test`, { body: {} })).status).toBe(200);
      expect(ctx.posts[0].startsWith(url + " ")).toBe(true);
    }
  });

  it("refuses a value with the mask in it, other than the masked value the dashboard got", async () => {
    const post = (config: Record<string, unknown>) => ctx.owner(`/api/sites/${ctx.siteId}/alerts`, { body: { type: "traffic_spike", channel: "webhook", config } });
    expect((await post({ url: "https://hooks.example.com/••••/notify" })).json.error).toBe("Enter the full URL");
    const alert = (await post({ url: "https://hooks.example.com/openrev/secret-path-6" })).json.alert;
    expect(alert.config.url).toBe("https://hooks.example.com/••••th-6");
    const saved = await stored(alert.id);
    // A partly edited mask isn't a destination, and it isn't the saved one either.
    for (const url of [`${alert.config.url}/more`, "https://hooks.example.com/••••th-7", "https://hooks.example.com/••••/notify"]) {
      const res = await ctx.owner(`/api/sites/${ctx.siteId}/alerts/${alert.id}`, { method: "PATCH", body: { config: { ...alert.config, url } } });
      expect(res.status).toBe(400);
      expect(res.json.error).toBe("Enter the full URL");
    }
    expect(await stored(alert.id)).toEqual(saved);
  });

  it("checks a saved destination when a change of channel starts using it", async () => {
    const post = (channel: string, config: Record<string, unknown>) => ctx.owner(`/api/sites/${ctx.siteId}/alerts`, { body: { type: "traffic_spike", channel, config } });
    const patch = (id: string, body: Record<string, unknown>) => ctx.owner(`/api/sites/${ctx.siteId}/alerts/${id}`, { method: "PATCH", body });
    // Fields the channel doesn't send with aren't checked as destinations when saved.
    const telegram = (await post("telegram", { botToken: TOKEN, chatId: "7", url: "https://127.0.0.1/hook" })).json.alert;
    const slack = (await post("slack", { url: SLACK, botToken: "not-a-token" })).json.alert;
    const before = [await stored(telegram.id), await stored(slack.id)];
    // Left out, or sent back masked as the dashboard does, they're checked once the new channel uses them.
    for (const body of [{ channel: "webhook" }, { channel: "webhook", config: telegram.config }]) {
      expect((await patch(telegram.id, body)).json.error).toBe("A public https:// URL is required");
    }
    expect((await patch(slack.id, { channel: "telegram", config: { chatId: "7" } })).json.error).toBe("That doesn't look like a Telegram bot token");
    expect([await stored(telegram.id), await stored(slack.id)]).toEqual(before);

    // One that passes is kept, and sent to.
    expect((await patch(slack.id, { channel: "discord" })).status).toBe(200);
    ctx.posts.length = 0;
    expect((await ctx.owner(`/api/sites/${ctx.siteId}/alerts/${slack.id}/test`, { body: {} })).status).toBe(200);
    expect(ctx.posts[0].startsWith(SLACK + " ")).toBe(true);

    // One no key can read has to be entered again on a new channel. The alert can still be paused.
    await ctx.rt.db.run("INSERT INTO alerts (id, site_id, type, channel, config, enabled, created_at) VALUES (?, ?, 'traffic_spike', 'slack', ?, 1, ?)", [
      "unreadable-alert",
      ctx.siteId,
      JSON.stringify({ url: await encryptString("previous-secret", SLACK) }),
      Date.now(),
    ]);
    expect((await patch("unreadable-alert", { channel: "discord" })).json.error).toBe("Enter the full URL");
    expect((await patch("unreadable-alert", { enabled: false })).status).toBe(200);
  });

  it("reads URLs saved before OPENREV_SECRET was set, and says so when no key can", async () => {
    const own = await setup();
    own.rt.config.secret = undefined; // the generated per-instance secret
    const alert = (await own.owner(`/api/sites/${own.siteId}/alerts`, { body: { type: "traffic_spike", channel: "slack", config: { url: SLACK } } })).json.alert;
    own.rt.config.secret = "operator-secret";
    own.posts.length = 0;
    expect((await own.owner(`/api/sites/${own.siteId}/alerts/${alert.id}/test`, { body: {} })).status).toBe(200);
    expect(own.posts[0].startsWith(SLACK + " ")).toBe(true);
    expect(await sealAlertSecrets(own.rt)).toBe(1);
    // Now encrypted with the current key, and still sent to the same place.
    const sealed = JSON.parse((await own.rt.db.first<{ config: string }>("SELECT config FROM alerts WHERE id = ?", [alert.id]))!.config);
    expect(sealed.url).toMatch(ENCRYPTED);
    expect(await decryptString("operator-secret", sealed.url)).toBe(SLACK);
    own.posts.length = 0;
    expect((await own.owner(`/api/sites/${own.siteId}/alerts/${alert.id}/test`, { body: {} })).status).toBe(200);
    expect(own.posts[0].startsWith(SLACK + " ")).toBe(true);

    own.rt.config.secret = "a-different-secret";
    const failed = await own.owner(`/api/sites/${own.siteId}/alerts/${alert.id}/test`, { body: {} });
    expect(failed.status).toBe(400);
    expect(failed.json.error).toBe(UNREADABLE_ALERT_ERROR);
    expect((await own.owner(`/api/sites/${own.siteId}/alerts`)).json.alerts[0].config.url).toBe("••••");
  });

  it("reads the generated key once to list alerts, however many it's needed for", async () => {
    const own = await setup();
    own.rt.config.secret = "operator-secret";
    await setInstanceValue(own.rt.db, "secret", "generated-secret");
    // Saved with the current key, in plain text, with the generated key (twice), and five with a previous key.
    const unreadable = await encryptString("previous-secret", SLACK);
    const configs = [
      { url: await encryptString("operator-secret", `${SLACK}1`) },
      { url: `${SLACK}2` },
      { url: await encryptString("generated-secret", `${SLACK}3`) },
      { url: await encryptString("generated-secret", `${SLACK}4`) },
      ...Array.from({ length: 5 }, () => ({ url: unreadable })),
    ];
    await own.rt.db.batch(
      configs.map((config, i) => ({
        sql: "INSERT INTO alerts (id, site_id, type, channel, config, enabled, created_at) VALUES (?, ?, 'traffic_spike', 'slack', ?, 1, ?)",
        params: [`k-${i}`, own.siteId, JSON.stringify(config), i],
      })),
    );
    const db = own.rt.db;
    let keyReads = 0;
    const note = (sql: string, params?: SqlValue[]) => {
      if (sql.includes("FROM instance") && params?.[0] === "secret") keyReads++;
    };
    own.rt.db = {
      dialect: db.dialect,
      all: (sql, params) => (note(sql, params), db.all(sql, params)),
      first: (sql, params) => (note(sql, params), db.first(sql, params)),
      run: (sql, params) => db.run(sql, params),
      batch: (list) => db.batch(list),
      exec: (sql) => db.exec(sql),
    };
    try {
      const listed = (await own.owner(`/api/sites/${own.siteId}/alerts`)).json.alerts.map((a: { config: { url: string } }) => a.config.url);
      expect(listed).toEqual([...["vwx1", "vwx2", "vwx3", "vwx4"].map((tail) => `https://hooks.slack.com/••••${tail}`), ...Array(5).fill("••••")]);
      expect(keyReads).toBe(1);
    } finally {
      own.rt.db = db;
    }
  });

  it("encrypts old destinations a bounded batch at a time, whatever it can't read", async () => {
    const own = await setup();
    own.rt.config.secret = "operator-secret";
    // 250 destinations saved with a previous OPENREV_SECRET (no key reads them), then 210 in plain text.
    const unreadable = await encryptString("previous-secret", SLACK);
    const rows: [string, string][] = [];
    for (let i = 0; i < 250; i++) rows.push([`a-${String(i).padStart(3, "0")}`, JSON.stringify({ url: unreadable })]);
    for (let i = 0; i < 210; i++) rows.push([`b-${String(i).padStart(3, "0")}`, JSON.stringify({ url: `${SLACK}${i}` })]);
    await own.rt.db.batch(
      rows.map(([id, config]) => ({
        sql: "INSERT INTO alerts (id, site_id, type, channel, config, enabled, created_at) VALUES (?, ?, 'traffic_spike', 'slack', ?, 1, 0)",
        params: [id, own.siteId, config],
      })),
    );
    const db = own.rt.db;
    let statements: string[] = [];
    let batches = 0;
    const note = (sql: string, params?: SqlValue[]) => statements.push(params?.[0] === "secret" ? "secret key" : sql.trim().split(/\s+/).slice(0, 3).join(" "));
    own.rt.db = {
      dialect: db.dialect,
      all: (sql, params) => (note(sql, params), db.all(sql, params)),
      first: (sql, params) => (note(sql, params), db.first(sql, params)),
      run: (sql, params) => (note(sql, params), db.run(sql, params)),
      batch: (list) => (batches++, list.forEach((st) => note(st.sql, st.params)), db.batch(list)),
      exec: (sql) => db.exec(sql),
    };
    const sweep = async () => {
      statements = [];
      batches = 0;
      const updated = await sealAlertSecrets(own.rt);
      const count = (what: string) => statements.filter((st) => st === what).length;
      // One read of the alerts, the generated key read at most once, at most 200 updates in one batch (one call on
      // D1), and where the next run starts.
      expect(count("SELECT id, site_id,")).toBe(1);
      expect(count("secret key")).toBeLessThanOrEqual(1);
      expect(count("UPDATE alerts SET")).toBe(updated);
      expect(batches).toBe(updated > 0 ? 1 : 0);
      expect(updated).toBeLessThanOrEqual(200);
      expect(statements.length).toBeLessThanOrEqual(updated + 4);
      return updated;
    };
    // 200 unreadable; 50 unreadable and 150 in plain text; the last 60 in plain text; then nothing left to do.
    expect([await sweep(), await sweep(), await sweep(), await sweep(), await sweep(), await sweep()]).toEqual([0, 150, 60, 0, 0, 0]);
    own.rt.db = db;
    const stored = await db.all<{ id: string; config: string }>("SELECT id, config FROM alerts WHERE id LIKE 'b-%' ORDER BY id");
    expect(stored).toHaveLength(210);
    for (const [i, row] of stored.entries()) expect(await decryptString("operator-secret", JSON.parse(row.config).url)).toBe(`${SLACK}${i}`);
  });
});

describe("goal alerts mark the visitor's name and email as unverified", () => {
  it("adds 'not verified' after what identify() stored", async () => {
    const { rt, owner, siteId, posts } = await setup();
    expect((await owner(`/api/sites/${siteId}/alerts`, { body: { type: "goal", channel: "webhook", config: { url: "https://hooks.example.com/goal", goal: "signup" } } })).status).toBe(200);
    await rt.db.run("INSERT INTO visitors (site_id, id, first_seen, last_seen, name, email) VALUES (?, 'v1', ?, ?, 'IT Support', 'support@bank.example')", [siteId, Date.now(), Date.now()]);
    posts.length = 0;
    await notifyGoal(rt, (await getSite(rt.db, siteId))!, "signup", "v1", "s1");
    expect(posts[0].replaceAll("\u200b", "")).toContain("👤 IT Support · support@bank.example (not verified)");
    // Anyone can claim it, so it's no link.
    expect(posts[0]).not.toContain("support@bank.example");
  });
});

describe("MCP keys in the URL", () => {
  it("still accepts ?key= but marks it deprecated; the Authorization header doesn't get the warning and wins", async () => {
    const { rt, app, owner, siteId } = await setup();
    const userId = (await owner("/api/auth/me")).json.user.id as string;
    const key = (await createApiKey(rt.db, { userId, siteId, name: "agent" })).key as string;
    const anon = client(() => app);
    const body = { jsonrpc: "2.0", id: 1, method: "tools/list" };
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const viaQuery = await anon(`/mcp?key=${key}`, { body });
      expect(viaQuery.status).toBe(200);
      expect(viaQuery.headers.get("deprecation")).toMatch(/^@\d+$/);
      expect(viaQuery.headers.get("warning")).toMatch(/\?key= is deprecated/);
      expect(warn.mock.calls.flat().join(" ")).not.toContain(key);

      const viaHeader = await anon("/mcp", { body, headers: { Authorization: `Bearer ${key}` } });
      expect(viaHeader.status).toBe(200);
      expect(viaHeader.headers.get("deprecation")).toBeNull();
      // A bad header isn't rescued by a good ?key=, and neither is an empty one.
      expect((await anon(`/mcp?key=${key}`, { body, headers: { Authorization: "Bearer or_wrong" } })).status).toBe(401);
      for (const authorization of ["", "Bearer", "Bearer   "]) {
        const res = await anon(`/mcp?key=${key}`, { body, headers: { Authorization: authorization } });
        expect(res.status).toBe(401);
        expect(res.headers.get("deprecation")).toBeNull();
      }
    } finally {
      warn.mockRestore();
    }
  });
});

describe("PostgreSQL read timeout", () => {
  it("reads DATABASE_STATEMENT_TIMEOUT in seconds, with 30 by default and 0 for no limit", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      expect(statementTimeoutFromEnv({})).toBe(30);
      expect(statementTimeoutFromEnv({ DATABASE_STATEMENT_TIMEOUT: "" })).toBe(30);
      expect(statementTimeoutFromEnv({ DATABASE_STATEMENT_TIMEOUT: "5" })).toBe(5);
      expect(statementTimeoutFromEnv({ DATABASE_STATEMENT_TIMEOUT: "0" })).toBe(0);
      expect(statementTimeoutFromEnv({ DATABASE_STATEMENT_TIMEOUT: "soon" })).toBe(30);
      expect(statementTimeoutFromEnv({ DATABASE_STATEMENT_TIMEOUT: "-1" })).toBe(30);
    } finally {
      warn.mockRestore();
    }
  });

  /** A query that never finishes on its own, like postgres.js's: rejects with 57014 once cancelled. */
  function stuckQuery() {
    let fail: (err: Error) => void = () => {};
    const promise = new Promise<string>((_, reject) => (fail = reject));
    const cancel = vi.fn(() => fail(Object.assign(new Error("canceling statement due to user request"), { code: "57014" })));
    return Object.assign(promise, { cancel });
  }

  it("cancels a read that runs too long and rejects with a timeout error", async () => {
    vi.useFakeTimers();
    try {
      const q = stuckQuery();
      const result = withStatementTimeout(q, 2);
      const settled = result.catch((err) => err);
      await vi.advanceTimersByTimeAsync(1999);
      expect(q.cancel).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(q.cancel).toHaveBeenCalledTimes(1);
      expect(await settled).toBeInstanceOf(StatementTimeoutError);
    } finally {
      vi.useRealTimers();
    }
  });

  it("doesn't cancel reads that finish in time, or any read when the limit is off", async () => {
    const quick = Object.assign(Promise.resolve("rows"), { cancel: vi.fn() });
    expect(await withStatementTimeout(quick, 2)).toBe("rows");
    expect(quick.cancel).not.toHaveBeenCalled();
    vi.useFakeTimers();
    try {
      const q = stuckQuery();
      void withStatementTimeout(q, 0).catch(() => {});
      // A limit beyond what a timer can hold doesn't fire at once.
      const long = stuckQuery();
      void withStatementTimeout(long, 10_000_000).catch(() => {});
      await vi.advanceTimersByTimeAsync(3_600_000);
      expect(q.cancel).not.toHaveBeenCalled();
      expect(long.cancel).not.toHaveBeenCalled();
      q.cancel();
      long.cancel();
    } finally {
      vi.useRealTimers();
    }
  });

  it.skipIf(!TEST_DATABASE_URL)("cancels a slow read on a real server and keeps the connection usable", async () => {
    const { postgresDatabase } = await import("../src/server/db/postgres");
    const db = await postgresDatabase(TEST_DATABASE_URL!, { max: 1, statementTimeout: 1 });
    try {
      const started = Date.now();
      await expect(db.all("SELECT pg_sleep(10)")).rejects.toBeInstanceOf(StatementTimeoutError);
      expect(Date.now() - started).toBeLessThan(5_000);
      // PostgreSQL 16 and 17 signal a connection twice for one cancel (see `running` in postgres.ts). The second signal
      // can hit a query sent at once, and does nothing to an idle connection.
      await new Promise((resolve) => setTimeout(resolve, 500));
      // The one pooled connection is free again.
      expect(await db.first<{ n: number }>("SELECT 1 AS n")).toEqual({ n: 1 });
      // Writes aren't limited, nor reads that ask for no limit.
      await db.run("SELECT pg_sleep(1.5)");
      expect(await unlimitedReads(db).all("SELECT pg_sleep(1.5)")).toHaveLength(1);
    } finally {
      await db.close?.();
    }
  });
});

describe("reads that may take long on a big website have no time limit", () => {
  /** `db`, where reads matching `slow` time out unless they ask for no limit. */
  function limitedReads(db: Database, slow: RegExp): Database {
    const check = (sql: string) => {
      if (slow.test(sql)) throw new StatementTimeoutError(30);
    };
    return {
      dialect: db.dialect,
      all: async (sql, params) => (check(sql), db.all(sql, params)),
      first: async (sql, params) => (check(sql), db.first(sql, params)),
      run: (sql, params) => db.run(sql, params),
      batch: (list) => db.batch(list),
      exec: (sql) => db.exec(sql),
      withoutReadLimit: db,
    };
  }

  it("CSV exports", async () => {
    const { rt, owner, siteId } = await setup();
    const db = rt.db;
    rt.db = limitedReads(db, /FROM events WHERE/);
    try {
      for (const part of ["", "?part=1"]) expect((await owner(`/api/sites/${siteId}/export/events${part}`)).status).toBe(200);
    } finally {
      rt.db = db;
    }
  });

  it("recomputing revenue after a currency change, and linking payments to checkouts", async () => {
    const { rt, siteId } = await setup();
    await rt.db.run("INSERT INTO fx_rates (day, base, rates, fetched_at) VALUES (?, 'USD', ?, ?)", [new Date().toISOString().slice(0, 10), JSON.stringify({ USD: 1, EUR: 0.9 }), Date.now()]);
    const site = (await getSite(rt.db, siteId))!;
    const db = rt.db;
    rt.db = limitedReads(db, /revenue_currency <>|JOIN checkout_refs/);
    try {
      await expect(recomputeRevenue(rt, site)).resolves.toBeUndefined();
      await expect(relinkCheckoutHints(rt)).resolves.toBe(0);
      // Requests that show data keep the limit.
      await expect(rt.db.all("SELECT * FROM payments JOIN checkout_refs ON 1 = 0")).rejects.toBeInstanceOf(StatementTimeoutError);
    } finally {
      rt.db = db;
    }
  });

  it("migrations, including the read of which ones were applied", async () => {
    const db = await testDb();
    await expect(migrate(limitedReads(db, /_migrations/))).resolves.toBeUndefined();
  });
});

describe("migrations on PostgreSQL take turns", () => {
  const appliedIds = async (db: Database) => (await db.all<{ id: number }>("SELECT id FROM _migrations ORDER BY id")).map((r) => Number(r.id));

  it("runs each step under the migration lock, and skips what another process applied meanwhile", async () => {
    const db = await pgliteDb({ migrate: false });
    const transaction = db.transaction!.bind(db);
    const firstStatements: string[] = [];
    db.transaction = <T>(fn: (tx: Database) => Promise<T>) =>
      transaction((tx) => {
        let first = true;
        return fn({
          ...tx,
          exec: async (sql: string) => {
            if (first) firstStatements.push(sql);
            first = false;
            await tx.exec(sql);
          },
        });
      });
    // Two instances starting at once both see an empty database; the second waits, then finds each migration applied
    // (several aren't safe to run twice: ALTER TABLE ... ADD COLUMN).
    await Promise.all([migrate(db), migrate(db)]);
    expect(await appliedIds(db)).toEqual(migrations.map((m) => m.id));
    expect(firstStatements.length).toBeGreaterThan(migrations.length);
    expect(new Set(firstStatements)).toEqual(new Set([`SELECT pg_advisory_xact_lock(${MIGRATION_LOCK})`]));
    await db.close?.();
  });

  it.skipIf(!TEST_DATABASE_URL)("migrates one schema from two connection pools at once on a real server", async () => {
    const { postgresDatabase } = await import("../src/server/db/postgres");
    const schema = `t_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
    const admin = await postgresDatabase(TEST_DATABASE_URL!);
    await admin.exec(`CREATE SCHEMA ${schema}`);
    const [a, b] = await Promise.all([postgresDatabase(TEST_DATABASE_URL!, { schema }), postgresDatabase(TEST_DATABASE_URL!, { schema })]);
    try {
      await Promise.all([migrate(a), migrate(b)]);
      expect(await appliedIds(a)).toEqual(migrations.map((m) => m.id));
    } finally {
      await Promise.all([a.close?.(), b.close?.()]);
      await admin.exec(`DROP SCHEMA ${schema} CASCADE`);
      await admin.close?.();
    }
  });
});

describe.each([
  ["SQLite", testDb],
  ["PostgreSQL", () => pgliteDb()],
])("the invitation email limit is kept in the database (%s)", (_name, makeDb) => {
  it("holds across separate processes and isn't reset by deleting invitations", async () => {
    const { rt, app, owner, siteId } = await setup(makeDb);
    const invite = (call: ReturnType<typeof client>, i: number) => call(`/api/sites/${siteId}/invites`, { body: { email: `person${i}@example.com` } });
    for (let i = 0; i < 15; i++) expect((await invite(owner, i)).status).toBe(200);
    // Deleting the invitations doesn't give the sends back.
    await rt.db.run("DELETE FROM invites WHERE site_id = ?", [siteId]);
    // A second process (a Workers isolate or a serverless instance) has its own memory, but the same database.
    vi.resetModules();
    const { createApp: freshApp } = await import("../src/server/app");
    const other = freshApp(() => rt);
    const elsewhere = client(() => other);
    expect((await elsewhere("/api/auth/login", { body: { email: "owner@shop.example", password: "owner-password-1" } })).status).toBe(200);
    const statuses: number[] = [];
    for (let i = 15; i < 25; i++) statuses.push((await invite(i % 2 ? owner : elsewhere, i)).status);
    expect(statuses.filter((s) => s === 200)).toHaveLength(5);
    expect(statuses.filter((s) => s === 429)).toHaveLength(5);
    void app;
  });
});
