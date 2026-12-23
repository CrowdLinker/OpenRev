import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../src/server/app";
import type { Runtime } from "../src/server/context";
import type { Database } from "../src/server/db/types";
import { sha256Hex } from "../src/server/lib/crypto";
import { createSession, SESSION_COOKIE } from "../src/server/services/auth";
import { erasePerson, MAX_SAME_PERSON, previewErase, TooManyVisitors } from "../src/server/services/erase";
import { identifyVisitor, ingestEvent, type IncomingEvent } from "../src/server/services/ingest";
import { recordPayment, type NormalizedPayment, type PaymentRow } from "../src/server/services/payments";
import { getSite, type Site } from "../src/server/services/sites";
import { realPostgresDb, TEST_DATABASE_URL, testDb, testRuntime } from "./helpers";
import { pgliteDb } from "./pglite";

const CHROME = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36";
const DATABASES: [string, () => Promise<Database>][] = [
  ["sqlite", testDb],
  ["pglite", pgliteDb],
  ...(TEST_DATABASE_URL ? ([["postgres", realPostgresDb]] as [string, () => Promise<Database>][]) : []),
];
const JANE = "jane@example.com";

describe.each(DATABASES)("erasing a person (%s)", (_name, makeDb) => {
  let rt: Runtime;
  let db: Database;
  let site: Site;
  let n = 0;

  beforeAll(async () => {
    db = await makeDb();
    rt = await testRuntime(db);
  });
  afterAll(async () => db.close?.());

  /** Each test has its own website. */
  beforeEach(async () => {
    const id = `erase-site-${++n}`;
    await db.run("INSERT INTO sites (id, domain, name, timezone, currency, settings, created_at) VALUES (?, 'example.com', 'Example', 'UTC', 'USD', '{}', 0)", [id]);
    site = (await getSite(db, id))!;
  });

  const meta = { ip: "203.0.113.7", userAgent: CHROME, geo: null };
  const event = (visitorId: string, extra: Partial<IncomingEvent> = {}) => ingestEvent(rt, { type: "pageview", websiteId: site.id, href: "https://example.com/", visitorId, ...extra }, meta);
  const identify = (visitorId: string, who: { userId?: string; name?: string; email?: string }) => identifyVisitor(rt, site, { visitorId, ...who });
  const pay = async (transactionId: string, p: Partial<NormalizedPayment> = {}) =>
    (await recordPayment(rt, site, { provider: "stripe", transactionId, type: "new", amount: 1000, currency: "USD", ...p })).payment;
  const count = async (table: string, where = "1 = 1", params: unknown[] = []) =>
    Number((await db.first<{ n: number }>(`SELECT COUNT(*) AS n FROM ${table} WHERE site_id = ? AND (${where})`, [site.id, ...params] as never[]))!.n);
  const payment = (id: string) => db.first<PaymentRow>("SELECT * FROM payments WHERE site_id = ? AND transaction_id = ?", [site.id, id]);
  const NAMELESS = { visitor_id: null, first_session_id: null, last_session_id: null, touch_session_id: null, email: null, name: null, ref: null, description: null, match_method: null, match_reason: "erased" };
  /** Every value the website's tables hold, as text. */
  const everything = async () => {
    const tables = ["visitors", "sessions", "events", "payments", "customers", "checkout_refs", "payment_links", "replay_recordings", "erased"];
    return JSON.stringify(await Promise.all(tables.map((t) => db.all(`SELECT * FROM ${t} WHERE site_id = ?`, [site.id]))));
  };
  /** Jane on her laptop, where she bought, and on her phone; and Bob. */
  const people = async () => {
    for (const id of ["visitor-laptop", "visitor-phone", "visitor-bob"]) await event(id);
    await event("visitor-laptop", { type: "payment", ref: "cs_jane" });
    await identify("visitor-laptop", { userId: "usr-jane", name: "Jane Doe", email: JANE });
    await identify("visitor-phone", { userId: "usr-jane" });
    await identify("visitor-bob", { userId: "usr-bob", name: "Bob", email: "bob@example.com" });
    await pay("tx-1", { visitorId: "visitor-laptop", customerId: "cus_jane", email: JANE, name: "Jane Doe", description: "Plan for Jane", ref: "cs_jane", subscriptionId: "sub_1" });
    await pay("tx-bob", { visitorId: "visitor-bob", customerId: "cus_bob", email: "bob@example.com", name: "Bob" });
  };

  it("deletes everything about them, keeps the amounts, and leaves others alone", async () => {
    await people();
    const bob = await payment("tx-bob");
    const counts = await erasePerson(rt, site, { visitorId: "visitor-laptop" });
    expect(counts).toMatchObject({ visitors: 2, visits: 2, payments: 1, emails: [JANE], userIds: ["usr-jane"] });
    expect(counts!.events).toBeGreaterThanOrEqual(2);
    expect(await everything()).not.toMatch(/jane|visitor-laptop|visitor-phone/i);
    const kept = (await db.first<PaymentRow>("SELECT * FROM payments WHERE site_id = ? AND customer_id LIKE 'erased%'", [site.id]))!;
    expect(kept).toMatchObject({ ...NAMELESS, amount: 1000 });
    for (const table of ["visitors", "sessions", "customers"]) expect(await count(table), table).toBe(1);
    expect(await payment("tx-bob")).toEqual(bob);
  });

  it.each([
    ["email", { email: " Jane@Example.com " }],
    ["user id", { userId: "usr-jane" }],
  ])("finds the same person by %s", async (_by, who) => {
    await people();
    expect(await erasePerson(rt, site, who)).toMatchObject({ visitors: 2, payments: 1 });
    expect(await count("visitors")).toBe(1);
  });

  it("can erase one visitor and leave the others with the same email", async () => {
    await people();
    expect(await erasePerson(rt, site, { visitorId: "visitor-phone" }, { related: false })).toMatchObject({ visitors: 1, payments: 0 });
    expect(await count("visitors", "id = 'visitor-laptop'")).toBe(1);
    expect((await payment("tx-1"))!.email).toBe(JANE);
    // The email isn't on the list: only that visitor was erased.
    expect((await pay("tx-later", { email: JANE, visitorId: "visitor-laptop" })).email).toBe(JANE);
  });

  it("finds a buyer that never had a visit", async () => {
    await pay("tx-only", { customerId: "cus_only", email: JANE, name: "Jane Doe" });
    await pay("tx-only-2", { customerId: "cus_only", type: "renewal" });
    expect(await erasePerson(rt, site, { email: JANE })).toMatchObject({ visitors: 0, payments: 2 });
    const rows = await db.all<PaymentRow>("SELECT * FROM payments WHERE site_id = ?", [site.id]);
    expect(rows.map((r) => r.email)).toEqual([null, null]);
    // Still one customer in the numbers.
    expect(new Set(rows.map((r) => r.customer_id)).size).toBe(1);
  });

  it("counts first without deleting anything, and says when there's nothing", async () => {
    await people();
    const before = await everything();
    expect(await previewErase(rt, site, { email: JANE })).toMatchObject({ visitors: 2, payments: 1 });
    expect(await everything()).toBe(before);
    expect(await erasePerson(rt, site, { email: "nobody@example.com" })).toBeNull();
    expect(await erasePerson(rt, site, { visitorId: "visitor-none" })).toBeNull();
    expect(await everything()).toBe(before);
  });

  it("refuses an email that many visitors share", async () => {
    for (let i = 0; i <= MAX_SAME_PERSON; i++) {
      await db.run("INSERT INTO visitors (site_id, id, first_seen, last_seen, email) VALUES (?, ?, 0, 0, 'test@example.com')", [site.id, `visitor-many-${i}`]);
    }
    await expect(erasePerson(rt, site, { email: "test@example.com" })).rejects.toThrow(TooManyVisitors);
    expect(await count("visitors")).toBe(MAX_SAME_PERSON + 1);
    expect(await erasePerson(rt, site, { visitorId: "visitor-many-3" }, { related: false })).toMatchObject({ visitors: 1 });
  });

  it("doesn't let a later webhook, import or identify bring them back", async () => {
    await people();
    await erasePerson(rt, site, { email: JANE });
    // The same payment delivered again, a renewal known by one id each, a refund, and a new purchase with the email.
    const full = { name: "Jane Doe", description: "Plan for Jane", visitorId: "visitor-laptop" };
    await pay("tx-1", { ...full, customerId: "cus_jane", email: JANE, ref: "cs_jane" });
    await pay("tx-renewal-1", { type: "renewal", name: "Jane Doe", customerId: "cus_jane", email: "jane.new@example.com" });
    await pay("tx-renewal-2", { type: "renewal", name: "Jane Doe", customerId: "cus_other", subscriptionId: "sub_1" });
    await pay("tx-refund", { type: "refund", name: "Jane Doe", relatedTransactionId: "tx-1" });
    await pay("tx-new", { ...full, provider: "paddle", email: "JANE@example.com" });
    const rows = await db.all<PaymentRow>("SELECT * FROM payments WHERE site_id = ? AND transaction_id <> 'tx-bob'", [site.id]);
    expect(rows).toHaveLength(5);
    for (const row of rows) expect(row, row.transaction_id).toMatchObject(NAMELESS);
    expect(new Set(rows.map((r) => r.customer_id)).size).toBe(1);
    // Their browser still has its cookie. Its visits count, without a name.
    await event("visitor-laptop");
    await event("visitor-laptop", { type: "identify", props: { user_id: "usr-jane", name: "Jane Doe", email: JANE } } as never);
    await identify("visitor-laptop", { name: "Jane Doe" });
    await identify("visitor-new", { userId: "usr-jane", name: "Jane Doe" });
    expect(await count("visitors", "id = 'visitor-laptop' AND name IS NULL AND email IS NULL AND user_id IS NULL")).toBe(1);
    expect(await count("visitors", "LOWER(name) LIKE '%jane%' OR LOWER(email) LIKE '%jane%' OR user_id = 'usr-jane'")).toBe(0);
    expect(await count("customers", "LOWER(name) LIKE '%jane%' OR LOWER(email) LIKE '%jane%'")).toBe(0);
  });

  it("keeps the list scrambled with a key of its own, and per website", async () => {
    await people();
    await erasePerson(rt, site, { email: JANE });
    const hashes = (await db.all<{ hash: string }>("SELECT hash FROM erased WHERE site_id = ?", [site.id])).map((r) => r.hash);
    // Not a plain hash, which anyone with a list of emails could look up.
    for (const guess of [JANE, `email:${JANE}`]) expect(hashes).not.toContain(await sha256Hex(guess));
    const other = `${site.id}-b`;
    await db.run("INSERT INTO sites (id, domain, name, timezone, currency, settings, created_at) VALUES (?, 'example.org', 'Other', 'UTC', 'USD', '{}', 0)", [other]);
    const there = await recordPayment(rt, (await getSite(db, other))!, { provider: "stripe", transactionId: "tx", type: "new", amount: 5, currency: "USD", email: JANE });
    expect(there.payment.email).toBe(JANE);
  });

  it("doesn't erase through a payment that already lost its name", async () => {
    await people();
    await erasePerson(rt, site, { email: JANE });
    await event("visitor-laptop");
    expect(await erasePerson(rt, site, { visitorId: "visitor-laptop" })).toMatchObject({ visitors: 1, payments: 0 });
    expect(await count("visitors")).toBe(1);
  });

  describe("over HTTP", () => {
    let app: ReturnType<typeof createApp>;
    const cookies: Record<string, string> = {};
    const post = (path: string, who: string | null, body: unknown) =>
      app.request(`http://localhost${path}`, { method: "POST", headers: { "Content-Type": "application/json", ...(who ? { cookie: cookies[who] } : {}) }, body: JSON.stringify(body) });

    beforeEach(async () => {
      app = createApp(() => rt);
      for (const [role, revenue] of [["owner", 1], ["admin", 0], ["viewer", 1]] as const) {
        const id = `${site.id}-${role}`;
        await db.run("INSERT INTO users (id, email, password_hash, is_admin, created_at) VALUES (?, ?, 'x', 0, 0)", [id, `${id}@example.com`]);
        await db.run("INSERT INTO site_members (site_id, user_id, role, can_see_revenue, created_at) VALUES (?, ?, ?, ?, 0)", [site.id, id, role, revenue]);
        cookies[role] = `${SESSION_COOKIE}=${await createSession(db, id)}`;
      }
      await people();
    });

    it("is for owners and admins, and shows payments only to who may see revenue", async () => {
      const url = `/api/sites/${site.id}/erase`;
      const body = { visitor_id: "visitor-laptop", preview: true };
      expect((await post(url, null, body)).status).toBe(401);
      expect((await post(url, "viewer", body)).status).toBe(403);
      expect(await (await post(url, "owner", body)).json()).toMatchObject({ erased: false, visitors: 2, payments: 1, emails: [JANE] });
      const admin = await (await post(url, "admin", body)).json();
      expect(admin).toMatchObject({ erased: false, visitors: 2 });
      for (const key of ["payments", "emails", "user_ids", "userIds"]) expect(admin).not.toHaveProperty(key);
      expect(await count("visitors")).toBe(3);
      expect(await (await post(url, "owner", { visitor_id: "visitor-laptop" })).json()).toMatchObject({ erased: true });
      expect(await count("visitors")).toBe(1);
      expect((await post(url, "owner", { visitor_id: "visitor-laptop" })).status).toBe(404);
    });

    it("refuses what isn't clear, and erases nothing", async () => {
      const url = `/api/sites/${site.id}/erase`;
      for (const bad of [{}, { email: "jane" }, { email: JANE, user_id: "usr-jane" }, { email: JANE, preview: "true" }, { email: JANE, related: false }, { visitor_id: "visitor-laptop", related: "no" }]) {
        expect((await post(url, "owner", bad)).status, JSON.stringify(bad)).toBe(422);
      }
      expect(await count("visitors")).toBe(3);
    });

    it("keeps the list when the website is reset, and drops it when it's deleted", async () => {
      await post(`/api/sites/${site.id}/erase`, "owner", { email: JANE });
      await post(`/api/sites/${site.id}/reset`, "owner", {});
      expect((await pay("tx-again", { email: JANE, name: "Jane Doe" })).email).toBeNull();
      expect((await app.request(`http://localhost/api/sites/${site.id}`, { method: "DELETE", headers: { cookie: cookies.owner } })).status).toBe(200);
      expect(await count("erased")).toBe(0);
    });
  });
});
