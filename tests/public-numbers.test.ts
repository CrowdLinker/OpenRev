import { afterEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../src/server/app";
import type { Database } from "../src/server/db/types";
import { inDollars, publicNumbers, rangeOf, revenueText, scaleOf, type Look } from "../src/server/lib/public-numbers";
import { getProvider } from "../src/server/providers";
import { encryptConfig } from "../src/server/services/integrations";
import { readDueNumbers, repeatedNumbers } from "../src/server/services/public-numbers";
import { scheduledWork } from "../src/server/services/scheduled-work";
import { d1Db } from "./d1";
import { pgliteDb } from "./pglite";
import { testDb, testRuntime, withoutIds } from "./helpers";

type Json = any; // eslint-disable-line @typescript-eslint/no-explicit-any
const DAY = 86_400_000;
const open: Database[] = [];
afterEach(async () => {
  vi.unstubAllGlobals();
  for (const db of open.splice(0)) await db.close?.();
});

const settings = { exact: false, growth: true, channel: true };
const found = (o: Partial<Look> = {}): Look => ({ at: 0, currency: "USD", scale: 1, revenue: 1_234_567, customers: 9, before: 1_000_000, customersBefore: 9, channel: "Email", linked: 1, read: ["Stripe"], leftOut: [], marks: [], chosen: false, ...o });

describe("what is shown", () => {
  it("shows a range, or two digits", () => {
    expect(publicNumbers("a.test", settings, found(), false, 0)).toEqual({
      status: "ok", website: "a.test", as_of: "1970-01-01T00:00:00.000Z", read_today: true, source: ["Stripe"], currency: "USD", revenue: { from: 10_000, to: 25_000 }, growth: 23, channel: "Email",
    });
    const exact = publicNumbers("a.test", { exact: true, growth: false, channel: false }, found(), false, 0);
    expect(exact).toMatchObject({ revenue: { about: 12_000 }, growth: null, channel: null });
    expect(revenueText(exact)).toBe("about $12K");
    expect([0, 999, 1000, 2_000_000].map((n) => rangeOf(n, 1))).toEqual([{ from: 0, to: 1000 }, { from: 0, to: 1000 }, { from: 1000, to: 5000 }, { from: 1_000_000, to: null }]);
    expect([500, 3000, 2_000_000].map((n) => revenueText(publicNumbers("a", settings, found({ revenue: n * 100 }), false, 0)))).toEqual(["under $1K", "$1K to $5K", "over $1M"]);
    const yen = publicNumbers("a", settings, found({ currency: "JPY", scale: 100, revenue: 1_500_000 }), false, 0);
    expect([yen.revenue, inDollars(yen, { USD: 1, JPY: 150 }), inDollars(exact, {})]).toEqual([{ from: 1_000_000, to: 2_500_000 }, 6_700, 12_000]);
    expect([scaleOf("JPY", { JPY: 150 }), scaleOf("EUR", { EUR: 0.9 }), scaleOf("KWD", { KWD: 0.3 })]).toEqual([100, 1, 1]);
  });

  it("shows nothing of fewer than five customers", () => {
    expect(publicNumbers("a", settings, found({ customers: 4 }), false, 0)).toMatchObject({ status: "too_few_customers", currency: null, revenue: null, growth: null, channel: null });
    expect(publicNumbers("a", settings, found({ customersBefore: 4 }), false, 0)).toMatchObject({ status: "ok", growth: null });
  });

  it("says when it's from another day, and forgets it after a week", () => {
    expect(publicNumbers("a", settings, found(), true, 6 * DAY)).toMatchObject({ status: "ok", read_today: false });
    expect(publicNumbers("a", settings, found(), true, 8 * DAY)).toMatchObject({ status: "not_read", as_of: null, revenue: null });
  });
});

describe.each([["sqlite", testDb], ["pglite", pgliteDb]] as [string, () => Promise<Database>][])("public numbers (%s)", (_name, make) => {
  async function setup() {
    const db = await make();
    open.push(db);
    const rt = await testRuntime(db);
    const app = createApp(() => rt);
    let ip = 0;
    const client = () => {
      let cookie = "";
      const from = `10.3.0.${++ip}`;
      return async (path: string, body?: unknown, method?: string) => {
        const res = await app.request(`http://openrev.test${path}`, {
          method: method ?? (body === undefined ? "GET" : "POST"),
          headers: { "X-Forwarded-For": from, ...(cookie ? { Cookie: cookie } : {}), ...(body === undefined ? {} : { "Content-Type": "application/json" }) },
          body: body === undefined ? undefined : JSON.stringify(body),
        });
        const set = res.headers.get("set-cookie");
        if (set?.startsWith("openrev_auth=")) cookie = set.split(";")[0];
        const text = await res.text();
        return { status: res.status, text, json: (text.startsWith("{") ? JSON.parse(text) : null) as Json };
      };
    };
    const owner = client();
    await owner("/api/auth/signup", { email: "owner@example.com", password: "password123", name: "Owner" });
    const site = (await owner("/api/sites", { domain: "shop.example", name: "Shop", timezone: "UTC", currency: "USD" })).json.site.id as string;
    const connect = async (id: string, provider: string, config: Record<string, string>) =>
      db.run("INSERT INTO integrations (id, site_id, provider, config, enabled, created_at) VALUES (?, ?, ?, ?, 1, 1)", [id, site, provider, await encryptConfig(rt, config)]);
    const path = `/api/sites/${site}/public-numbers`;
    return { db, rt, client, owner, site, connect, path };
  }
  const ago = (days: number) => Math.floor((Date.now() - days * DAY) / 1000);
  const charge = (n: number, days: number, extra: Record<string, unknown> = {}) => ({
    id: `ch_${n}_${days}`, paid: true, status: "succeeded", amount: 200_000, amount_captured: 200_000, amount_refunded: 0, disputed: false, currency: "usd", created: ago(days),
    invoice: `in_${n}_${days}`, payment_intent: `pi_${n}_${days}`, customer: `cus_${n}`, livemode: true, ...extra,
  });
  const stripe = (pages: Json[][], calls: string[] = []) =>
    vi.stubGlobal("fetch", async (url: string | URL | Request) => {
      const u = String(url instanceof Request ? url.url : url);
      if (!u.startsWith("https://api.stripe.com/")) throw new Error("offline");
      calls.push(u);
      const after = new URL(u).searchParams.get("starting_after");
      const i = after ? pages.findIndex((p) => p[p.length - 1].id === after) + 1 : 0;
      return Response.json({ data: pages[i], has_more: i + 1 < pages.length });
    });

  it("adds up what Stripe lists, never what is stored, and shows it only when the owner says so", async () => {
    const s = await setup();
    await s.connect("i1", "stripe", { webhookSecret: "whsec_x", apiKey: "rk_live_x" });
    const calls: string[] = [];
    const now = [1, 2, 3, 4, 5, 6].map((n) => charge(n, 3));
    stripe([
      [...now, charge(7, 4, { amount_refunded: 150_000 }), charge(8, 4, { disputed: true }), charge(9, 4, { paid: false, status: "failed" }), charge(10, 4, { livemode: false })],
      [1, 2, 3, 4, 5].map((n) => charge(n, 40)),
    ], calls);
    // Six visits from the newsletter paid. The owner also wrote a big payment of their own.
    for (const n of [1, 2, 3, 4, 5, 6]) {
      await s.db.run("INSERT INTO sessions (id, site_id, visitor_id, started_at, last_seen_at, pageviews, channel, source) VALUES (?, ?, ?, ?, ?, 1, 'Email', 'News')", [`s${n}`, s.site, `v${n}`, Date.now() - 4 * DAY, Date.now() - 4 * DAY]);
    }
    const pay = (id: string, amount: number, session: string | null) =>
      s.db.run("INSERT INTO payments (id, site_id, provider, transaction_id, type, amount, currency, revenue, revenue_currency, ts, visitor_id, first_session_id, last_session_id, touch_session_id, received_via, created_at) VALUES (?, ?, 'stripe', ?, 'new', ?, 'USD', ?, 'USD', ?, ?, ?, ?, ?, 'webhook', 1)", [
        id, s.site, id, amount, amount, Date.now() - 3 * DAY, session && `v${session}`, session && `s${session}`, session && `s${session}`, session && `s${session}`,
      ]);
    for (const n of [1, 2, 3]) await pay(`in_${n}_3`, 200_000, String(n));
    for (const n of [4, 5]) await pay(`pi_${n}_3`, 200_000, String(n));
    await pay("made-up", 99_999_999, "6");

    expect((await s.owner(s.path)).json).toEqual({ on: false, shared: false });
    expect((await s.owner(`${s.path}/read`, {})).status).toBe(409);
    expect((await s.owner(s.path, { on: true, shared: true }, "PATCH")).status).toBe(409);
    expect((await s.owner(s.path, { on: true, growth: true, channel: true }, "PATCH")).json).toMatchObject({ on: true, shared: false, waiting: true, public: { status: "not_read" } });
    const read = (await s.owner(`${s.path}/read`, {})).json;
    // 6 × $2,000, and $500 that was kept of the seventh.
    expect(read.public).toMatchObject({ status: "ok", website: "shop.example", read_today: true, source: ["Stripe"], currency: "USD", revenue: { from: 10_000, to: 25_000 }, growth: 25, channel: "Email" });
    expect(calls).toHaveLength(2);
    expect(calls[0]).toContain("/v1/charges?limit=100&created[gte]=");

    const link = new URL(read.url).pathname;
    const visitor = s.client();
    expect((await visitor(link)).status).toBe(404);
    expect((await s.owner(s.path, { shared: true, exact: true }, "PATCH")).json.public.revenue).toEqual({ about: 13_000 });
    const seen = await visitor(link);
    expect(seen.json).toEqual((await s.owner(s.path)).json.public);
    expect(withoutIds(seen.text)).not.toMatch(/cus_|in_\d|@|1250000|12500/);
    expect((await visitor(`${link}/badge.svg`)).text).toContain("About $13K in 30 days · +25% · most from Email · read from Stripe");

    // All public ones in one list, for an admin or the instance's own secret.
    s.rt.config.provisioningSecret = "p".repeat(40);
    expect((await visitor("/api/numbers")).status).toBe(401);
    expect((await s.owner("/api/numbers")).json).toEqual({ websites: [{ id: s.site, url: read.url, ...seen.json, usd: 13_000 }] });
    const list = await createApp(() => s.rt).request("http://openrev.test/api/numbers", { headers: { Authorization: `Bearer ${"p".repeat(40)}` } });
    expect(((await list.json()) as Json).websites).toHaveLength(1);
    await s.owner(s.path, { shared: false }, "PATCH");
    expect((await s.owner("/api/numbers")).json).toEqual({ websites: [] });
    await s.owner(s.path, { shared: true }, "PATCH");

    // One look a day.
    await s.owner(`${s.path}/read`, {});
    await readDueNumbers(s.rt, Date.now());
    expect(calls).toHaveLength(2);
    await readDueNumbers(s.rt, Date.now() + DAY + 1);
    expect(calls).toHaveLength(4);

    expect((await s.owner(s.path, { on: false }, "PATCH")).json).toEqual({ on: false, shared: false });
    expect((await visitor(link)).status).toBe(404);
    expect(await s.db.first(scheduledWork(s.rt, Date.now() + 9 * DAY)["public-numbers"].sql, [Date.now() + 9 * DAY])).toBeNull();
    // On again: private again, and it doesn't read a second time that day.
    expect((await s.owner(s.path, { on: true }, "PATCH")).json).toMatchObject({ on: true, shared: false });
  });

  it("lists one payment account once, for the website that was turned on first", async () => {
    const s = await setup();
    const other = (await s.owner("/api/sites", { domain: "second.example", name: "Second", timezone: "UTC", currency: "EUR" })).json.site.id as string;
    const second = s.path.replace(s.site, other);
    await s.connect("i1", "stripe", { apiKey: "rk_live_x" });
    // Another key of the same account, read later: a sale more, and the oldest one is gone.
    await s.db.run("INSERT INTO integrations (id, site_id, provider, config, enabled, created_at) VALUES ('i2', ?, 'stripe', ?, 1, 1)", [other, await encryptConfig(s.rt, { apiKey: "rk_live_y" })]);
    const sales = Array.from({ length: 60 }, (_, i) => charge(i, 1 + (i % 50)));
    const publish = async (path: string) => {
      await s.owner(path, { on: true }, "PATCH");
      await s.owner(`${path}/read`, {});
      return (await s.owner(path, { shared: true }, "PATCH")).json;
    };
    stripe([sales.slice(1)]);
    expect(await publish(s.path)).toMatchObject({ shared: true, repeated: false });
    await s.db.run("UPDATE public_numbers SET created_at = 1");
    stripe([[charge(99, 0), ...sales.slice(0, 55)]]);
    expect(await publish(second)).toMatchObject({ shared: true, repeated: true, public: { status: "ok" } });
    const listed = async () => (await s.owner("/api/numbers")).json.websites.map((w: Json) => w.website);
    expect(await listed()).toEqual(["shop.example"]);
    expect((await s.owner("/api/numbers")).text).not.toContain("marks");
    // The first one isn't public any more, so the second one takes its place.
    await s.owner(s.path, { shared: false }, "PATCH");
    expect(await listed()).toEqual(["second.example"]);
    expect((await s.owner(second)).json.repeated).toBe(false);
    // An account of its own.
    await s.owner(s.path, { shared: true }, "PATCH");
    stripe([[1, 2, 3, 4, 5].map((n) => charge(n + 1000, 2))]);
    await s.db.run("UPDATE public_numbers SET tried_at = NULL WHERE site_id = ?", [other]);
    await s.owner(`${second}/read`, {});
    expect(await listed()).toEqual(["shop.example", "second.example"]);
  });

  it("is for owners only, and goes with its website", async () => {
    const s = await setup();
    await s.owner(s.path, { on: true }, "PATCH");
    const other = s.client();
    await s.db.run("DELETE FROM instance WHERE key = 'signups'");
    expect((await other(s.path)).status).toBe(401);
    const user = (await s.db.first<{ user_id: string }>("SELECT user_id FROM site_members WHERE site_id = ?", [s.site]))!.user_id;
    await s.db.run("UPDATE users SET is_admin = 0 WHERE id = ?", [user]);
    await s.db.run("UPDATE site_members SET role = 'admin' WHERE user_id = ?", [user]);
    for (const res of [await s.owner(s.path), await s.owner(s.path, { shared: true }, "PATCH"), await s.owner(`${s.path}/read`, {})]) expect(res.status).toBe(403);
    await s.db.run("UPDATE site_members SET role = 'owner' WHERE user_id = ?", [user]);
    expect((await s.owner(s.path, { exact: "yes" }, "PATCH")).status).toBe(400);
    expect((await s.owner(`/api/sites/${s.site}`, undefined, "DELETE")).status).toBe(200);
    expect(await s.db.first("SELECT 1 FROM public_numbers")).toBeNull();
  });

  it("says what's wrong instead of showing zero", async () => {
    const s = await setup();
    await s.owner(s.path, { on: true }, "PATCH");
    const read = async () => (await s.owner(`${s.path}/read`, {})).json;
    expect((await read()).problem.code).toBe("no_provider");

    // A changed connection may be tried at once.
    await s.connect("i1", "stripe", { apiKey: "rk_live_x" });
    await s.connect("i2", "gumroad", { token: "tok_1234567890" });
    vi.stubGlobal("fetch", async () => Response.json({ error: { message: "rk_live_x may not", type: "invalid_request_error" } }, { status: 403 }));
    let r = await read();
    expect(r).toMatchObject({ problem: { code: "key", message: "The key lacks a permission: Charges and Refunds: Read. Edit the key in Stripe to add it, then try again." }, may_look: false, public: { status: "not_read", revenue: null } });
    expect(JSON.stringify(r)).not.toContain("rk_live_x");

    const change = async (config: Record<string, string>) => s.db.run("UPDATE integrations SET config = ? WHERE id = 'i1'", [await encryptConfig(s.rt, config)]);
    await change({ apiKey: "rk_live_y" });
    let n = 0;
    vi.stubGlobal("fetch", async () => Response.json({ data: [charge(++n, 1)], has_more: true }));
    r = await read();
    expect([r.problem.code, n]).toEqual(["too_many", 100]);

    await change({ apiKey: "rk_live_z", productIds: "prod_1" });
    expect((await read()).problem.code).toBe("products");
    await change({ apiKey: "rk_test_z" });
    expect((await read()).problem.code).toBe("no_provider");

    await change({ apiKey: "rk_live_ok" });
    stripe([[1, 2, 3, 4, 5].map((i) => charge(i, 1))]);
    r = await read();
    expect(r).toMatchObject({ problem: null, public: { status: "ok" }, left_out: [{ name: "Gumroad", why: "unsupported" }] });
    // The next day Stripe doesn't answer: the old numbers stay, and say so.
    vi.stubGlobal("fetch", async () => Response.json({}, { status: 500 }));
    await readDueNumbers(s.rt, Date.now() + DAY + 1);
    expect((await s.owner(s.path)).json).toMatchObject({ problem: { code: "no_answer" }, public: { status: "ok", read_today: false } });
  });

  it("counts only the chosen products, and shows nothing of the others once the list changes", async () => {
    const s = await setup();
    await s.connect("i1", "paddle", { apiKey: "pdl_live_apikey_x", webhookSecret: "pdl_ntfset_x" });
    const [ours, theirs] = ["pro_01h1vjes1y163xfj1rh1tkfb65", "pro_01h1vjes1y163xfj1rh1tkfb66"];
    const sale = (n: number, amount: string, product: string | null) => ({
      id: `txn_${n}`, status: "completed", customer_id: `ctm_${n}`, currency_code: "USD", billed_at: new Date(Date.now() - DAY).toISOString(), items: [],
      details: { totals: { grand_total: amount }, line_items: [{ price_id: "pri_1", quantity: 1, totals: { total: amount }, ...(product ? { product: { id: product } } : {}) }] },
    });
    const data = [...[1, 2, 3, 4, 5].map((n) => sale(n, "10000", ours)), ...[6, 7, 8, 9].map((n) => sale(n, "900000", theirs)), sale(10, "900000", null), { ...sale(11, "900000", ours), status: "past_due" }];
    vi.stubGlobal("fetch", async () => Response.json({ data, meta: { pagination: { has_more: false } } }));
    await s.owner(s.path, { on: true, exact: true }, "PATCH");
    expect((await s.owner(`${s.path}/read`, {})).json.public.revenue).toEqual({ about: 46_000 });
    const { url } = (await s.owner(s.path, { shared: true }, "PATCH")).json;
    const open = async () => (await s.owner(new URL(url).pathname)).json;

    const connection = `/api/sites/${s.site}/integrations/i1`;
    expect((await s.owner(connection, { name: "Mine" }, "PATCH")).status).toBe(200);
    expect((await open()).status).toBe("ok");
    expect((await s.owner(connection, { config: { productIds: ours } }, "PATCH")).status).toBe(200);
    expect(await open()).toMatchObject({ status: "not_read", revenue: null });
    await readDueNumbers(s.rt, Date.now());
    expect((await open()).revenue).toEqual({ about: 500 });

    // Stripe's list of charges doesn't say what was sold: no number, and not the old one either.
    await s.db.run("DELETE FROM integrations");
    await s.connect("i2", "stripe", { apiKey: "rk_live_x", productIds: "prod_1" });
    await readDueNumbers(s.rt, Date.now() + DAY + 1);
    expect((await s.owner(s.path)).json).toMatchObject({ problem: { code: "products" }, public: { status: "not_read", revenue: null } });
  });

  it("takes sales with the same id or the same email for one person's", async () => {
    const s = await setup();
    await s.connect("i1", "stripe", { apiKey: "rk_live_x" });
    const look = async (sales: Json[]) => {
      stripe([sales]);
      await s.db.run("UPDATE public_numbers SET tried_at = NULL");
      return (await s.owner(`${s.path}/read`, {})).json.public.status;
    };
    await s.owner(s.path, { on: true }, "PATCH");
    const by = (n: number, customer: string | null, email: string | null) => charge(n, 1, { customer, billing_details: { email } });
    const five = [1, 2, 3, 4, 5];
    expect(await look(five.map((n) => by(n, "cus_1", `a${n}@x.test`)))).toBe("too_few_customers");
    // Stripe makes a new customer for each purchase as a guest.
    expect(await look(five.map((n) => by(n, `cus_${n}`, n % 2 ? "A@x.test" : "a@x.test")))).toBe("too_few_customers");
    // 1 and 2 share an id, 2 and 3 an email.
    expect(await look([by(1, "cus_1", "a@x.test"), by(2, "cus_1", "b@x.test"), by(3, null, "b@x.test"), by(4, "cus_4", null), by(5, "cus_5", null), by(6, "cus_6", null)])).toBe("too_few_customers");
    expect(await look(five.map((n) => by(n, `cus_${n}`, `a${n}@x.test`)))).toBe("ok");
  });

  it("stays off when it's turned off during another save, and says in the image when a number is old", async () => {
    const s = await setup();
    await s.connect("i1", "stripe", { apiKey: "rk_live_x" });
    stripe([[1, 2, 3, 4, 5].map((n) => charge(n, 1))]);
    await s.owner(s.path, { on: true }, "PATCH");
    await s.owner(`${s.path}/read`, {});
    const { badge_url } = (await s.owner(s.path, { shared: true }, "PATCH")).json;
    const badge = async () => (await s.owner(new URL(badge_url).pathname)).text;
    const day = new Date().toISOString().slice(0, 10);
    expect(await badge()).not.toContain("not today");
    await s.db.run("UPDATE public_numbers SET problem = ?", [JSON.stringify({ code: "no_answer", message: "x" })]);
    expect(await badge()).toContain(`read from Stripe on ${day}, not today`);

    const run = s.rt.db.run.bind(s.rt.db);
    let once = true;
    vi.spyOn(s.rt.db, "run").mockImplementation(async (sql, params) => {
      if (once && sql.startsWith("UPDATE public_numbers SET enabled")) {
        once = false;
        await run("UPDATE public_numbers SET enabled = 0, shared = 0");
      }
      return run(sql, params);
    });
    expect((await s.owner(s.path, { exact: true }, "PATCH")).json).toEqual({ on: false, shared: false });
    expect(once).toBe(false);
    expect(await s.db.first("SELECT enabled, shared FROM public_numbers")).toEqual({ enabled: 0, shared: 0 });
  });

  it("doesn't store what it read when the products change meanwhile", async () => {
    const s = await setup();
    await s.connect("i1", "paddle", { apiKey: "pdl_live_apikey_x", webhookSecret: "pdl_ntfset_x" });
    await s.owner(s.path, { on: true }, "PATCH");
    const productIds = "pro_01h1vjes1y163xfj1rh1tkfb65";
    vi.stubGlobal("fetch", async () => {
      expect((await s.owner(`/api/sites/${s.site}/integrations/i1`, { config: { productIds } }, "PATCH")).status).toBe(200);
      const data = [1, 2, 3, 4, 5].map((n) => ({ id: `txn_${n}`, status: "completed", customer_id: `ctm_${n}`, currency_code: "USD", billed_at: new Date().toISOString(), items: [], details: { totals: { grand_total: "10000" } } }));
      return Response.json({ data, meta: { pagination: { has_more: false } } });
    });
    await readDueNumbers(s.rt, Date.now());
    expect(await s.db.first("SELECT look, problem, tried_at FROM public_numbers")).toEqual({ look: null, problem: null, tried_at: null });
  });

  it("lists websites that share a few sales, but not one that shows another's again", () => {
    const row = (site_id: string, marks: string[], chosen: boolean) => ({ site_id, look: JSON.stringify(found({ marks, chosen })) });
    const [a, b] = [["1", "2", "3", "4", "5"], ["5", "6", "7", "8", "9"]];
    expect([...repeatedNumbers([row("a", a, true), row("b", b, true)])]).toEqual([]);
    expect([...repeatedNumbers([row("a", a, true), row("b", ["2", "3", "4", "5", "6"], true)])]).toEqual(["b"]);
    // One of them shows the whole account.
    expect([...repeatedNumbers([row("a", a, false), row("b", b, true)])]).toEqual(["b"]);
  });

  it("doesn't count one account twice, and names no channel that is only a guess", async () => {
    const s = await setup();
    await s.connect("i1", "stripe", { apiKey: "rk_live_x" });
    await s.connect("i2", "stripe", { apiKey: "rk_live_x2" });
    stripe([[1, 2, 3, 4, 5].map((i) => charge(i, 1, { amount_captured: 10_000 }))]);
    await s.owner(s.path, { on: true, exact: true, channel: true }, "PATCH");
    expect((await s.owner(`${s.path}/read`, {})).json.public).toMatchObject({ revenue: { about: 500 }, channel: null });
  });
});

it("reads in the scheduled job on Cloudflare's own D1", async () => {
  const db = await d1Db();
  open.push(db);
  const rt = await testRuntime(db);
  await db.run("INSERT INTO sites (id, domain, name, timezone, currency, created_at) VALUES ('s', 'shop.example', 'Shop', 'UTC', 'USD', 1)");
  await db.run("INSERT INTO integrations (id, site_id, provider, config, enabled, created_at) VALUES ('i', 's', 'stripe', ?, 1, 1)", [await encryptConfig(rt, { apiKey: "rk_live_x" })]);
  await db.run("INSERT INTO public_numbers (site_id, token, enabled, settings, created_at) VALUES ('s', 't', 1, '{}', 1)");
  let pages = 0;
  vi.stubGlobal("fetch", async () => {
    pages++;
    return Response.json({ data: [1, 2, 3, 4, 5].map((n) => ({ id: `ch_${n}`, paid: true, status: "succeeded", amount_captured: 100_000, currency: "usd", created: Date.now() / 1000 - 60, customer: `c${n}`, livemode: true })), has_more: pages > 1 });
  });
  await readDueNumbers(rt, Date.now());
  const row = () => db.first<{ look: string; problem: string | null }>("SELECT look, problem FROM public_numbers");
  expect(JSON.parse((await row())!.look)).toMatchObject({ revenue: 500_000, customers: 5, read: ["Stripe"] });
  // On the Free plan a run may send 50 requests, so a look stops at 30 pages.
  await readDueNumbers({ ...rt, freePlan: true }, Date.now() + DAY + 1);
  expect(pages).toBe(31);
  expect(JSON.parse((await row())!.problem!).code).toBe("too_many");
}, 60_000);

it("says at the click when no provider can be read, also on Cloudflare, and asks none", async () => {
  const db = await d1Db();
  open.push(db);
  const rt = await testRuntime(db);
  const app = createApp(() => rt);
  const asked = vi.fn(async () => Response.json({ data: [], has_more: false }));
  vi.stubGlobal("fetch", asked);
  let cookie = "";
  const call = async (path: string, body: unknown, method = "POST") => {
    const res = await app.request(`http://openrev.test${path}`, { method, headers: { "Content-Type": "application/json", Cookie: cookie }, body: JSON.stringify(body) });
    cookie = res.headers.get("set-cookie")?.split(";")[0] || cookie;
    return (await res.json()) as Json;
  };
  await call("/api/auth/signup", { email: "owner@example.com", password: "password123", name: "Owner" });
  const site = (await call("/api/sites", { domain: "shop.example", name: "Shop", timezone: "UTC", currency: "USD" })).site.id as string;
  const path = `/api/sites/${site}/public-numbers`;
  await call(path, { on: true }, "PATCH");
  expect(await call(`${path}/read`, {})).toMatchObject({ waiting: false, problem: { code: "no_provider" }, may_look: false });

  const connect = async (config: Record<string, string>) => {
    await db.run("DELETE FROM integrations");
    await db.run("INSERT INTO integrations (id, site_id, provider, config, enabled, created_at) VALUES ('i', ?, 'stripe', ?, 1, 1)", [site, await encryptConfig(rt, config)]);
  };
  await connect({ apiKey: "rk_test_x" });
  expect(await call(`${path}/read`, {})).toMatchObject({ waiting: false, problem: { code: "no_provider" } });
  await connect({ apiKey: "rk_live_x", productIds: "prod_1" });
  expect(await call(`${path}/read`, {})).toMatchObject({ waiting: false, problem: { code: "products" } });

  // One that can be read waits for the scheduled job.
  await connect({ apiKey: "rk_live_x" });
  expect(await call(`${path}/read`, {})).toMatchObject({ waiting: true });
  expect(asked).not.toHaveBeenCalled();
  await readDueNumbers(rt, Date.now());
  expect(asked).toHaveBeenCalled();
}, 60_000);

describe("recent sales at the other providers", () => {
  const since = Date.parse("2026-01-01T00:00:00Z");
  it("reads Polar newest first, until the sales are too old", async () => {
    const calls: string[] = [];
    const order = (id: string, day: string, extra: Record<string, unknown> = {}) => ({ id, status: "paid", paid: true, total_amount: 1200, currency: "usd", created_at: `${day}T00:00:00Z`, customer_id: "c1", product_id: "p", ...extra });
    vi.stubGlobal("fetch", async (url: string) => {
      calls.push(url);
      return Response.json({ items: calls.length === 1 ? [order("a", "2026-02-01"), order("b", "2026-01-20", { status: "partially_refunded", refunded_amount: 500, refunded_tax_amount: 100 })] : [order("c", "2025-12-01")], pagination: { max_page: 9 } });
    });
    const polar = getProvider("polar")!.recentSales!;
    const one = await polar.read({ accessToken: "polar_oat_x" }, since, null);
    expect(one.sales.map((s) => [s.ids, s.amount, s.customer])).toEqual([[["a"], 1200, ["c1", null]], [["b"], 600, ["c1", null]]]);
    expect(one.nextCursor).toBe("2");
    expect((await polar.read({ accessToken: "polar_oat_x" }, since, "2")).nextCursor).toBeNull();
    expect(calls[0]).toContain("sorting=-created_at");
  });

  it("takes Paddle's refunds and chargebacks off the sale", async () => {
    let asked = "";
    vi.stubGlobal("fetch", async (url: string) => {
      asked = url;
      return Response.json({
        data: [{ id: "txn_1", status: "completed", customer_id: "ctm_1", currency_code: "EUR", billed_at: "2026-02-01T00:00:00Z", details: { totals: { grand_total: "5000" } }, items: [], adjustments_totals: { breakdown: { credit: "900", refund: "1000", chargeback: "500" } } }],
        meta: { pagination: { has_more: true } },
      });
    });
    const page = await getProvider("paddle")!.recentSales!.read({ apiKey: "pdl_live_apikey_x" }, since, null);
    expect(page).toEqual({ sales: [{ ids: ["txn_1"], amount: 3500, currency: "EUR", at: Date.parse("2026-02-01T00:00:00Z"), customer: ["ctm_1"], test: false }], nextCursor: "txn_1" });
    expect(decodeURIComponent(asked)).toContain("updated_at[GTE]=2026-01-01T00:00:00.000Z");
  });

  it("counts a Paddle invoice on the day it was paid, not billed", async () => {
    const sale = { id: "txn_1", status: "completed", customer_id: "ctm_1", currency_code: "EUR", billed_at: "2025-11-01T00:00:00Z", details: { totals: { grand_total: "5000" } }, items: [] };
    const payments = [{ status: "captured", captured_at: "2026-02-03T00:00:00Z" }, { status: "error", captured_at: null }];
    vi.stubGlobal("fetch", async () => Response.json({ data: [{ ...sale, payments }, { ...sale, payments: [] }], meta: {} }));
    const { sales } = await getProvider("paddle")!.recentSales!.read({ apiKey: "pdl_live_apikey_x" }, since, null);
    expect(sales.map((x) => x.at)).toEqual([Date.parse("2026-02-03T00:00:00Z"), Date.parse("2025-11-01T00:00:00Z")]);
  });

  it("names both permissions when Paddle refuses the key, and never what else Paddle wrote", async () => {
    const read = async (code: string) => {
      vi.stubGlobal("fetch", async () => Response.json({ error: { code, detail: "pdl_live_apikey_x can't" } }, { status: 403 }));
      return getProvider("paddle")!.recentSales!.read({ apiKey: "pdl_live_apikey_x" }, since, null).catch((err) => err);
    };
    expect(await read("forbidden")).toMatchObject({ problem: "permission", message: 'Paddle refused the key ("forbidden"). It needs two permissions: Transactions: Read and Adjustments: Read. Edit the key in Paddle, then try again.' });
    expect((await read("pdl_live_apikey_x")).message).toMatch(/^Paddle refused the key\. It needs/);
    expect(await read("invalid_token")).toMatchObject({ problem: "key" });
  });
});
