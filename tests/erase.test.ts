import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../src/server/app";
import type { Runtime } from "../src/server/context";
import type { Database } from "../src/server/db/types";
import { sha256Hex } from "../src/server/lib/crypto";
import { createSession, SESSION_COOKIE } from "../src/server/services/auth";
import { setByHand, undoByHand } from "../src/server/services/by-hand";
import { erasePerson, MANY, MaybePlaceholder, previewErase, unnameErased } from "../src/server/services/erase";
import { identifyVisitor, ingestEvent, type IncomingEvent } from "../src/server/services/ingest";
import { explainUntraced } from "../src/server/services/match";
import { recordPayment, saveRef, type NormalizedPayment, type PaymentRow } from "../src/server/services/payments";
import { getSite, invalidateSite, type Site } from "../src/server/services/sites";
import { realPostgresDb, TEST_DATABASE_URL, testDb, testRuntime } from "./helpers";
import { pgliteDb } from "./pglite";
import { fullRuntime, rollUpAll } from "./rollup-data";

const CHROME = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36";
const DATABASES: [string, () => Promise<Database>][] = [
  ["sqlite", testDb],
  ["pglite", pgliteDb],
  ...(TEST_DATABASE_URL ? ([["postgres", realPostgresDb]] as [string, () => Promise<Database>][]) : []),
];
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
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
  const TABLES = ["visitors", "sessions", "events", "payments", "customers", "checkout_refs", "payment_links", "test_payments", "replay_recordings", "installs", "erased"];
  const everything = async () => JSON.stringify(await Promise.all(TABLES.map((t) => db.all(`SELECT * FROM ${t} WHERE site_id = ?`, [site.id]))));
  /** Where the website's tables hold it, as "table.column: value". Without the random ids that stand for erased people: they can spell anything. */
  const found = async (pattern: RegExp) => {
    const rows = await Promise.all(TABLES.map((t) => db.all<Record<string, unknown>>(`SELECT * FROM ${t} WHERE site_id = ?`, [site.id])));
    return TABLES.flatMap((t, i) => rows[i].flatMap((row) => Object.entries(row).map(([column, value]) => `${t}.${column}: ${JSON.stringify(value)}`)))
      .filter((line) => pattern.test(line.slice(line.indexOf(": ")).replace(/"erased_[0-9a-z]{16}"/, "")));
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

  it("takes them out of the daily totals of days that still have all visits, and leaves older days alone", async () => {
    await people();
    const today = Math.floor(Date.now() / DAY) * DAY;
    const [old, recent] = [today - 60 * DAY, today - 10 * DAY];
    // A day whose visits are gone, but for those of someone who paid, and a day that has them all.
    await db.run("UPDATE sessions SET started_at = ?, last_seen_at = ? WHERE site_id = ?", [recent + HOUR, recent + HOUR, site.id]);
    await db.run("UPDATE sessions SET started_at = ?, last_seen_at = ? WHERE site_id = ? AND visitor_id = 'visitor-phone'", [old + HOUR, old + HOUR, site.id]);
    await db.run("UPDATE events SET ts = (SELECT s.started_at FROM sessions s WHERE s.id = events.session_id) WHERE site_id = ?", [site.id]);
    const full = await fullRuntime(db);
    const totals = async () => (await db.all<{ ts: number; visits: number }>("SELECT ts, visits FROM rollup_days WHERE site_id = ? ORDER BY ts", [site.id])).map((r) => [Number(r.ts), Number(r.visits)]);
    await rollUpAll(full, Date.now());
    expect(await totals()).toEqual([[old, 1], [recent, 2]]);
    await db.run("UPDATE rollup_days SET visits = 7 WHERE site_id = ? AND ts = ?", [site.id, old]);
    await db.run("UPDATE sites SET raw_from = ? WHERE id = ?", [recent, site.id]);
    invalidateSite(site.id);
    expect(await erasePerson(rt, site, { visitorId: "visitor-laptop" })).toMatchObject({ visitors: 2, visits: 2 });
    await rollUpAll(full, Date.now());
    expect(await totals()).toEqual([[old, 7], [recent, 1]]);
    expect(await count("rollup_days", "redo > 0 OR erased > 0")).toBe(0);
  });

  it("deletes everything about them, keeps the amounts, and leaves others alone", async () => {
    await people();
    const bob = await payment("tx-bob");
    await db.run("INSERT INTO test_payments (site_id, provider, transaction_id, integration_id, type, ts, received_at, visitor_id) VALUES (?, 'stripe', 'tx-test', 'int', 'new', 0, 0, 'visitor-laptop')", [site.id]);
    const counts = await erasePerson(rt, site, { visitorId: "visitor-laptop" });
    expect(counts).toMatchObject({ visitors: 2, visits: 2, payments: 1, emails: [JANE], userIds: ["usr-jane"] });
    expect(counts!.events).toBeGreaterThanOrEqual(2);
    expect(await found(/jane|visitor-laptop|visitor-phone/i)).toEqual([]);
    const kept = (await db.first<PaymentRow>("SELECT * FROM payments WHERE site_id = ? AND customer_id LIKE 'erased%'", [site.id]))!;
    expect(kept).toMatchObject({ ...NAMELESS, amount: 1000 });
    for (const table of ["visitors", "sessions", "customers"]) expect(await count(table), table).toBe(1);
    expect(await payment("tx-bob")).toEqual(bob);
  });

  it("finds them by email or user id, and lists what else may be theirs", async () => {
    await people();
    const byEmail = { visitors: 1, payments: 1, others: { visitors: [], emails: [], userIds: ["usr-jane"] } };
    expect(await previewErase(rt, site, { email: " Jane@Example.com " })).toMatchObject(byEmail);
    // The payment has an email that wasn't asked for.
    expect(await previewErase(rt, site, { userId: "usr-jane" })).toMatchObject({ visitors: 2, payments: 0, others: { emails: [JANE] } });
    expect(await erasePerson(rt, site, { userId: "usr-jane" }, { also: { emails: [JANE] } })).toMatchObject({ visitors: 2, payments: 1, others: { visitors: [], emails: [], userIds: [] } });
    expect(await count("visitors")).toBe(1);
    expect(await found(/jane/i)).toEqual([]);
  });

  it("isn't led to someone else by a forged identify call or a shared browser", async () => {
    await people();
    // Anyone can send this from a browser console.
    await event("visitor-evil", { type: "identify", userId: "usr-jane", email: "bob@example.com" } as never);
    // Bob buys on Jane's laptop.
    await pay("tx-shared", { visitorId: "visitor-laptop", customerId: "cus_bob2", email: "bob@example.com", name: "Bob" });
    const counts = await erasePerson(rt, site, { visitorId: "visitor-laptop" });
    expect(counts).toMatchObject({ visitors: 3, payments: 1, emails: [JANE], others: { emails: ["bob@example.com"] } });
    expect(await count("visitors", "id = 'visitor-bob' AND name = 'Bob'")).toBe(1);
    expect(await payment("tx-bob")).toMatchObject({ name: "Bob", visitor_id: "visitor-bob" });
    // It keeps the name and loses the visit, which is gone.
    expect(await payment("tx-shared")).toMatchObject({ name: "Bob", customer_id: "cus_bob2", visitor_id: null, last_session_id: null });
    expect((await pay("tx-bob-3", { type: "renewal", customerId: "cus_bob2", email: "bob@example.com", name: "Bob" })).name).toBe("Bob");
  });

  it("offers the visitor who paid with this email under another name", async () => {
    await event("visitor-work");
    await identify("visitor-work", { name: "Jane Doe", email: "jane@work.example" });
    await pay("tx-home", { visitorId: "visitor-work", customerId: "cus_home", email: JANE });
    expect(await previewErase(rt, site, { email: JANE })).toMatchObject({ visitors: 0, payments: 1, others: { visitors: [{ id: "visitor-work", email: "jane@work.example" }] } });
    expect(await erasePerson(rt, site, { email: JANE }, { also: { visitorIds: ["visitor-work"] } })).toMatchObject({ visitors: 1, payments: 1 });
    expect(await found(/jane|visitor-work/i)).toEqual([]);
  });

  it("doesn't bring them back when a source set by hand is undone", async () => {
    await event("visitor-old");
    await event("visitor-new");
    // Bob's sale was linked to Jane's browser, whose visit was deleted since. The owner then chose Bob's own visit.
    await identify("visitor-old", { name: "Jane Doe", email: JANE });
    await pay("tx-b", { visitorId: "visitor-old", customerId: "cus_b", email: "bob@example.com", name: "Bob" });
    const sale = (await payment("tx-b"))!;
    await db.run("DELETE FROM sessions WHERE site_id = ? AND visitor_id = 'visitor-old'", [site.id]);
    const visit = (await db.first<{ id: string }>("SELECT id FROM sessions WHERE site_id = ? AND visitor_id = 'visitor-new'", [site.id]))!.id;
    await db.run("UPDATE payments SET ts = ts + 60000 WHERE id = ?", [sale.id]);
    await setByHand(rt, site, sale.id, { visit });
    expect((await payment("tx-b"))!.match_before).toContain("visitor-old");
    await erasePerson(rt, site, { visitorId: "visitor-old" });
    expect(await found(/visitor-old/)).toEqual([]);
    expect(await payment("tx-b")).toMatchObject({ name: "Bob", visitor_id: "visitor-new" });
    expect(await undoByHand(rt, site, sale.id)).toBe(1);
    expect(await payment("tx-b")).toMatchObject({ name: "Bob", visitor_id: null, last_session_id: null });
  });

  it("deletes the source that was named by hand for their sale", async () => {
    await pay("tx-1", { customerId: "cus_jane", email: JANE });
    await pay("tx-2", { type: "renewal", customerId: "cus_jane", email: JANE });
    await setByHand(rt, site, (await payment("tx-1"))!.id, { source: "Jane's podcast" });
    const named = async () => Number((await db.first<{ n: number }>("SELECT COUNT(*) AS n FROM sessions WHERE site_id = ?", [`by-hand:${site.id}`]))!.n);
    expect([await named(), (await payment("tx-2"))!.match_method]).toEqual([1, "by_hand"]);
    await erasePerson(rt, site, { email: JANE });
    expect(await named()).toBe(0);
    for (const id of ["tx-1", "tx-2"]) expect(await payment(id)).toMatchObject({ ...NAMELESS, match_set_by: null, match_before: null });
    // The next renewal stays without a name and a source.
    expect(await pay("tx-3", { type: "renewal", customerId: "cus_jane", email: JANE })).toMatchObject({ email: null, last_session_id: null });
  });

  it("knows a refund as theirs by the payment's other id too", async () => {
    await pay("in_1", { customerId: "cus_jane", email: JANE, name: "Jane Doe" });
    await saveRef(db, site.id, "stripe", { ref: "pi_1", transactionId: "in_1" });
    await erasePerson(rt, site, { email: JANE });
    const refund = await pay("re_1", { type: "refund", amount: -1000, relatedTransactionId: "pi_1", customerId: "cus_new", email: "jane2@example.com", name: "Jane Doe" });
    expect(refund).toMatchObject({ name: null, email: null, amount: -1000, customer_id: (await payment("in_1"))!.customer_id });
  });

  it("finds what's left of a visitor without a profile", async () => {
    await event("visitor-rest");
    await db.run("DELETE FROM visitors WHERE site_id = ? AND id = 'visitor-rest'", [site.id]);
    expect(await erasePerson(rt, site, { visitorId: "visitor-rest" })).toMatchObject({ visits: 1 });
    expect(await count("events")).toBe(0);
  });

  const install = (id: string, visitorId: string, appVisitorId: string | null = null) =>
    db.run("INSERT INTO installs (site_id, id, visitor_id, app_visitor_id, ts, app_id, kind, basis) VALUES (?, ?, ?, ?, 0, 'com.example', 'install', 'none')", [site.id, id, visitorId, appVisitorId]);

  it("deletes the installs of the visitor", async () => {
    await people();
    await install("install-jane", "visitor-phone");
    await install("install-bob", "visitor-bob");
    await erasePerson(rt, site, { visitorId: "visitor-laptop" });
    expect(await count("installs")).toBe(1);
    expect(await count("installs", "id = 'install-bob'")).toBe(1);
    expect(await found(/visitor-phone|install-jane/)).toEqual([]);
  });

  it("deletes the installs that had the visitor before a link said who it was", async () => {
    await event("visitor-app");
    await install("install-jane", "visitor-web", "visitor-app");
    await install("install-bob", "visitor-bob", "visitor-bobs-app");
    await erasePerson(rt, site, { visitorId: "visitor-app" });
    expect(await count("installs")).toBe(1);
    expect(await found(/visitor-app|install-jane/)).toEqual([]);
  });

  it("offers the app's own visitor of an install, and the website's", async () => {
    await people();
    await event("visitor-app");
    await pay("tx-app", { visitorId: "visitor-app" });
    await install("install-jane", "visitor-laptop", "visitor-app");
    expect(await previewErase(rt, site, { visitorId: "visitor-laptop" })).toMatchObject({ visitors: 2, payments: 1, others: { visitors: [{ id: "visitor-app" }] } });
    expect((await previewErase(rt, site, { visitorId: "visitor-app" }))!.others.visitors).toMatchObject([{ id: "visitor-laptop", email: JANE }]);
    expect((await previewErase(rt, site, { visitorId: "visitor-laptop" }, { related: false }))!.others.visitors).toEqual([]);
    expect(await erasePerson(rt, site, { visitorId: "visitor-laptop" }, { also: { visitorIds: ["visitor-app"] } })).toMatchObject({ visitors: 3, payments: 2, others: { visitors: [] } });
    expect(await found(/visitor-app|visitor-laptop|install-jane/)).toEqual([]);
  });

  it("finds a visitor of whom only an install is left", async () => {
    await install("install-old", "visitor-old", "visitor-older");
    expect(await previewErase(rt, site, { visitorId: "visitor-older" })).toMatchObject({ visits: 0 });
    expect(await erasePerson(rt, site, { visitorId: "visitor-old" })).toMatchObject({ visits: 0 });
    expect(await count("installs")).toBe(0);
  });

  it("lets someone else use the browser afterwards", async () => {
    await people();
    await erasePerson(rt, site, { visitorId: "visitor-laptop" });
    await event("visitor-laptop");
    await identify("visitor-laptop", { userId: "usr-carl", name: "Carl", email: "carl@example.com" });
    expect(await count("visitors", "name = 'Carl'")).toBe(1);
    expect(await pay("tx-carl", { visitorId: "visitor-laptop", email: "carl@example.com", name: "Carl" })).toMatchObject({ name: "Carl", visitor_id: "visitor-laptop" });
    // An app's payment may name them by their user id alone.
    expect(await pay("tx-app", { visitorId: "visitor-laptop", userIds: ["usr-carl"], customerId: "cus_carl" })).toMatchObject({ customer_id: "cus_carl", visitor_id: "visitor-laptop" });
    // Without any name it could be either.
    expect((await pay("tx-who", { visitorId: "visitor-laptop", name: "Jane Doe" })).name).toBeNull();
  });

  /** The runtime, with something that happens just before the first batch that has this SQL. */
  const interrupted = (sql: string, first: () => Promise<unknown>): Runtime => {
    let done = false;
    const between = Object.create(db) as Database;
    between.batch = async (statements) => {
      if (!done && statements.some((s) => s.sql.includes(sql))) {
        done = true;
        await first();
      }
      return db.batch(statements);
    };
    return { ...rt, db: between };
  };

  it("wins against what was checked before and stored after", async () => {
    await people();
    const erase = () => erasePerson(rt, site, { email: JANE }, { also: { userIds: ["usr-jane"] } });
    await recordPayment(interrupted("INSERT INTO payments", erase), site, { provider: "stripe", transactionId: "tx-late", type: "new", amount: 5, currency: "USD", customerId: "cus_late", email: JANE, name: "Jane Doe" });
    expect(await payment("tx-late")).toMatchObject(NAMELESS);
    expect(await found(/jane/i)).toEqual([]);
    for (const store of [
      (r: Runtime) => identifyVisitor(r, site, { visitorId: "visitor-x", userId: "usr-kim", name: "Kim", email: "kim@example.com" }),
      (r: Runtime) => ingestEvent(r, { type: "identify", websiteId: site.id, href: "https://example.com/", visitorId: "visitor-y", userId: "usr-kim", email: "kim@example.com" } as never, meta),
    ]) {
      await db.run("DELETE FROM erased WHERE site_id = ?", [site.id]);
      await event("visitor-kim");
      await identify("visitor-kim", { userId: "usr-kim", email: "kim@example.com" });
      await store(interrupted("UPDATE visitors SET user_id", () => erasePerson(rt, site, { email: "kim@example.com" })));
      expect(await found(/kim@|usr-kim/i)).toEqual([]);
    }
  });

  it("takes the name off the visitor of a payment that was on its way, but not off someone else's", async () => {
    await people();
    // The browser is used by someone else when the payment gets there.
    const store = (later: Runtime) => recordPayment(later, site, { provider: "stripe", transactionId: "tx-1", type: "new", amount: 1000, currency: "USD", email: JANE, name: "Jane Doe", customerId: "cus_jane" });
    await store(interrupted("INSERT INTO payments", async () => {
      await erasePerson(rt, site, { visitorId: "visitor-laptop" });
      await identify("visitor-laptop", { userId: "usr-ann" });
    }));
    expect(await db.first("SELECT user_id, email, name FROM visitors WHERE site_id = ? AND id = 'visitor-laptop'", [site.id])).toEqual({ user_id: "usr-ann", email: null, name: null });
    expect(await payment("tx-1")).toMatchObject(NAMELESS);
    // Ann's own name and email came after Jane's.
    await unnameErased(db, site.id, { visitorId: "visitor-laptop", email: JANE, name: "Jane Doe" });
    await identify("visitor-laptop", { userId: "usr-ann", name: "Ann", email: "ann@example.com" });
    await unnameErased(db, site.id, { visitorId: "visitor-laptop", email: JANE, name: "Jane Doe" });
    expect(await db.first("SELECT user_id, email, name FROM visitors WHERE site_id = ? AND id = 'visitor-laptop'", [site.id])).toEqual({ user_id: "usr-ann", email: "ann@example.com", name: "Ann" });
  });

  it("also takes the name off when a later step fails", async () => {
    await people();
    const fails = (part: string, erase: () => Promise<unknown>): Runtime => {
      const run = async (sql: string, params?: never[]) => {
        if (!sql.includes(part)) return db.run(sql, params);
        await erase();
        throw new Error("database is away");
      };
      return { ...rt, db: Object.assign(Object.create(db), { run }) };
    };
    const later = fails("payment_links", () => erasePerson(rt, site, { visitorId: "visitor-laptop" }));
    await expect(recordPayment(later, site, { provider: "stripe", transactionId: "tx-late", type: "new", amount: 5, currency: "USD", email: JANE, name: "Jane Doe" })).rejects.toThrow("away");
    expect(await payment("tx-late")).toMatchObject({ email: null, name: null });
    await identify("visitor-kim", { userId: "usr-kim" });
    await pay("tx-kim", { email: "kim@example.com" });
    const broken = { ...rt, db: Object.assign(Object.create(db), { all: async (sql: string, params?: never[]) => {
      if (!sql.includes("FROM payments") || sql.includes("SELECT id, provider, transaction_id, customer_id")) return db.all(sql, params);
      await erasePerson(rt, site, { email: "kim@example.com" });
      throw new Error("database is away");
    } }) } as Runtime;
    await identifyVisitor(broken, site, { visitorId: "visitor-kim", name: "Kim", email: "kim@example.com" }).catch(() => {});
    expect(await found(/kim@|"Kim"/)).toEqual([]);
  });

  it("gives payments one customer when a person is erased twice at once", async () => {
    for (let i = 0; i < 4; i++) await pay(`tx-${i}`, { email: JANE, customerId: `cus_${i}` });
    await Promise.all([erasePerson(rt, site, { email: JANE }), erasePerson(rt, site, { email: JANE })]);
    const stored = await db.all<{ token: string }>("SELECT DISTINCT token FROM erased WHERE site_id = ?", [site.id]);
    expect(stored).toHaveLength(1);
    expect(await count("payments", "customer_id = ?", [stored[0].token])).toBe(4);
  });

  it("deletes test payments of their customers, and knows its own mark from a provider's customer id", async () => {
    await pay("tx-1", { email: JANE, customerId: "erased_customer42" });
    expect(await explainUntraced(rt, site, (await payment("tx-1"))!)).not.toBe("erased");
    await db.run("INSERT INTO test_payments (site_id, provider, transaction_id, integration_id, type, ts, received_at, customer_id) VALUES (?, 'stripe', 'tx-test', 'int', 'new', 0, 0, 'erased_customer42')", [site.id]);
    await erasePerson(rt, site, { email: JANE });
    expect(await count("test_payments")).toBe(0);
    expect((await payment("tx-1"))!.customer_id).not.toBe("erased_customer42");
    expect(await explainUntraced(rt, site, (await payment("tx-1"))!)).toBe("erased");
  });

  it("also deletes a recording that starts while it runs", async () => {
    await people();
    const start = () =>
      db.run("INSERT INTO replay_recordings (id, site_id, session_id, visitor_id, started_at, last_at) SELECT ?, site_id, id, visitor_id, 0, 0 FROM sessions WHERE site_id = ? AND visitor_id = 'visitor-laptop'", [
        `${site.id}-rec`,
        site.id,
      ]);
    await erasePerson(interrupted("DELETE FROM sessions", start), site, { visitorId: "visitor-laptop" });
    expect(await count("replay_recordings")).toBe(1);
    expect(await count("replay_recordings", "deleted_at IS NULL")).toBe(0);
    expect(await found(/visitor-laptop/)).toEqual([]);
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
    expect(await previewErase(rt, site, { email: JANE })).toMatchObject({ visitors: 1, payments: 1 });
    expect(await everything()).toBe(before);
    expect(await erasePerson(rt, site, { email: "nobody@example.com" })).toBeNull();
    expect(await erasePerson(rt, site, { visitorId: "visitor-none" })).toBeNull();
    expect(await everything()).toBe(before);
  });

  it("leaves a customer alone that another visitor has too, when only one visitor is erased", async () => {
    await people();
    await pay("tx-phone", { visitorId: "visitor-phone", customerId: "cus_jane", email: JANE, name: "Jane Doe" });
    await db.run("UPDATE visitors SET email = ? WHERE site_id = ? AND id = 'visitor-phone'", [JANE, site.id]);
    expect(await erasePerson(rt, site, { visitorId: "visitor-phone" }, { related: false })).toMatchObject({ visitors: 1, payments: 1 });
    expect((await payment("tx-1"))!.name).toBe("Jane Doe");
    // The same browser doesn't get its name back.
    await event("visitor-phone");
    await identify("visitor-phone", { userId: "usr-jane", email: JANE });
    expect(await count("visitors", "id = 'visitor-phone' AND email IS NULL AND user_id IS NULL")).toBe(1);
  });

  it("asks before it erases an email that many share", async () => {
    for (let i = 0; i <= MANY; i++) {
      await db.run("INSERT INTO visitors (site_id, id, first_seen, last_seen, email) VALUES (?, ?, 0, 0, 'test@example.com')", [site.id, `visitor-many-${i}`]);
    }
    await expect(erasePerson(rt, site, { email: "test@example.com" })).rejects.toThrow(MaybePlaceholder);
    expect(await count("visitors")).toBe(MANY + 1);
    expect(await previewErase(rt, site, { email: "test@example.com" })).toMatchObject({ visitors: MANY + 1, many: true });
    expect(await erasePerson(rt, site, { visitorId: "visitor-many-3" }, { related: false })).toMatchObject({ visitors: 1 });
    expect(await erasePerson(rt, site, { email: "test@example.com" }, { confirmMany: true })).toMatchObject({ visitors: MANY, more: false });
    expect(await count("visitors")).toBe(0);
    // The same for orders without an account.
    for (const name of ["Ann", "Ben", "Cid", "Dan"]) await pay(`tx-${name}`, { email: "guest@example.com", name });
    await expect(erasePerson(rt, site, { email: "guest@example.com" })).rejects.toThrow(MaybePlaceholder);
    expect(await count("payments", "name IS NOT NULL")).toBe(4);
  });

  it("erases a visitor that only a payment without an email leads to, and offers one with another name", async () => {
    await event("visitor-byhand");
    await event("visitor-ann");
    await identify("visitor-ann", { name: "Ann", email: "ann@example.com" });
    await pay("tx-1", { customerId: "cus_jane", email: JANE, name: "Jane Doe" });
    await pay("tx-2", { type: "renewal", customerId: "cus_jane" });
    await pay("tx-3", { type: "renewal", customerId: "cus_jane" });
    // As a source set by hand leaves them.
    await db.run("UPDATE payments SET visitor_id = 'visitor-byhand', email = NULL WHERE site_id = ? AND transaction_id = 'tx-2'", [site.id]);
    await db.run("UPDATE payments SET visitor_id = 'visitor-ann', email = NULL WHERE site_id = ? AND transaction_id = 'tx-3'", [site.id]);
    const counts = await erasePerson(rt, site, { email: JANE });
    expect(counts).toMatchObject({ visitors: 1, visits: 1, payments: 3, others: { visitors: [{ id: "visitor-ann" }] } });
    expect(await count("sessions", "visitor_id = 'visitor-byhand'")).toBe(0);
    expect(await count("visitors", "id = 'visitor-ann' AND name = 'Ann'")).toBe(1);
  });

  it("takes several calls for a very long history, and gets to the end", async () => {
    const add = (table: string, columns: string, row: (i: number) => string, n: number) =>
      Promise.all(Array.from({ length: n / 100 }, (_, k) => db.run(`INSERT INTO ${table} (${columns}) VALUES ${Array.from({ length: 100 }, (_, i) => row(k * 100 + i)).join(", ")}`)));
    await add("visitors", "site_id, id, first_seen, last_seen, email", (i) => `('${site.id}', 'visitor-l${i}', 0, 0, '${JANE}')`, 2000);
    await add("payments", "id, site_id, provider, transaction_id, type, amount, currency, revenue, revenue_currency, ts, email, created_at", (i) => `('${site.id}-${i}', '${site.id}', 'stripe', 'tx-l${i}', 'new', 1, 'USD', 1, 'USD', 0, '${JANE}', 0)`, 1600);
    // A visitor without a name, that only one of the payments leads to.
    await event("visitor-byhand");
    await db.run("UPDATE payments SET visitor_id = 'visitor-byhand' WHERE site_id = ? AND transaction_id = 'tx-l3'", [site.id]);
    // Each payment with a customer of its own, and a test payment for one that the first call takes.
    await db.run("UPDATE payments SET customer_id = 'cus-' || transaction_id WHERE site_id = ?", [site.id]);
    for (const i of [0, 800, 1599]) await db.run("INSERT INTO test_payments (site_id, provider, transaction_id, integration_id, type, ts, received_at, customer_id) VALUES (?, 'stripe', ?, 'int', 'new', 0, 0, ?)", [site.id, `test-${i}`, `cus-tx-l${i}`]);
    let calls = 0;
    for (let more = true; more && calls < 10; calls++) more = !!(await erasePerson(rt, site, { visitorId: "visitor-l7" }, { confirmMany: true }))?.more;
    expect(calls).toBeLessThan(6);
    expect(await count("visitors")).toBe(0);
    expect(await count("payments", "email IS NOT NULL")).toBe(0);
    expect(await count("sessions")).toBe(0);
    expect(await count("test_payments")).toBe(0);
  }, 30_000);

  it("doesn't let a later webhook, import or identify bring them back", async () => {
    await people();
    await erasePerson(rt, site, { visitorId: "visitor-laptop" });
    // The same payment delivered again, a renewal known by one id each, a refund, and a new purchase with the email.
    const full = { name: "Jane Doe", description: "Plan for Jane", visitorId: "visitor-laptop" };
    await pay("tx-1", { ...full, customerId: "cus_jane", email: JANE, ref: "cs_jane" });
    await pay("tx-renewal-1", { type: "renewal", name: "Jane Doe", customerId: "cus_jane", email: "jane.new@example.com" });
    await pay("tx-renewal-2", { type: "renewal", name: "Jane Doe", customerId: "cus_other", subscriptionId: "sub_1" });
    await pay("tx-refund", { type: "refund", name: "Jane Doe", relatedTransactionId: "tx-1" });
    await pay("tx-new", { ...full, provider: "paddle", email: "JANE@example.com" });
    // What came with the new purchase is known from then on, whatever the next payment says.
    await pay("tx-new-2", { ...full, visitorId: null, customerId: "cus_new", subscriptionId: "sub_new", email: JANE });
    await pay("tx-new-3", { type: "renewal", name: "Jane Doe", subscriptionId: "sub_new", customerId: "cus_newer", email: "j.doe@example.com" });
    await pay("tx-new-4", { type: "refund", name: "Jane Doe", customerId: "cus_new" });
    const rows = await db.all<PaymentRow>("SELECT * FROM payments WHERE site_id = ? AND transaction_id <> 'tx-bob'", [site.id]);
    expect(rows).toHaveLength(8);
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

  it("knows them by the user id that an app's payment names", async () => {
    await people();
    await erasePerson(rt, site, { visitorId: "visitor-laptop" });
    await pay("app-1", { provider: "revenuecat", customerId: "$RCAnonymousID:1", userIds: ["usr-jane"], name: "Jane Doe" });
    expect(await payment("app-1")).toMatchObject({ ...NAMELESS, customer_id: expect.stringMatching(/^erased_/) });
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
    // Bob, and the phone that only has the user id in common.
    expect(await count("visitors")).toBe(2);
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
      // Someone who only paid looks like someone who isn't there.
      await pay("tx-only", { email: "only@example.com" });
      const answers = await Promise.all(["only@example.com", "none@example.com"].map(async (email) => (await post(url, "admin", { email, preview: true })).json()));
      expect(answers[0]).toEqual(answers[1]);
      // Nor does the question whether it's one person: it's always asked. And a long list is done in one go.
      for (const name of ["Ann", "Ben", "Cid", "Dan"]) await pay(`tx-${name}`, { email: "guest@example.com", name });
      for (const email of ["guest@example.com", "none@example.com"]) expect((await post(url, "admin", { email })).status).toBe(409);
      expect(await (await post(url, "admin", { email: "guest@example.com", preview: true })).json()).toEqual(answers[1]);
      const rows = Array.from({ length: 1600 }, (_, i) => `('${site.id}-g${i}', '${site.id}', 'stripe', 'tx-g${i}', 'new', 1, 'USD', 1, 'USD', 0, 'guest@example.com', 0)`);
      for (let i = 0; i < 1600; i += 100) await db.run(`INSERT INTO payments (id, site_id, provider, transaction_id, type, amount, currency, revenue, revenue_currency, ts, email, created_at) VALUES ${rows.slice(i, i + 100).join(", ")}`);
      const [some, none] = await Promise.all(["guest@example.com", "none@example.com"].map(async (email) => (await post(url, "admin", { email, confirm_many: true })).json()));
      expect(some).toEqual(none);
      expect(await count("payments", "email = 'guest@example.com'")).toBe(0);
      for (const key of ["payments", "emails", "user_ids", "userIds", "others"]) expect(admin).not.toHaveProperty(key);
      expect(await count("visitors")).toBe(3);
      expect(await (await post(url, "owner", { visitor_id: "visitor-laptop" })).json()).toMatchObject({ erased: true });
      expect(await count("visitors")).toBe(1);
      expect((await post(url, "owner", { visitor_id: "visitor-laptop" })).status).toBe(404);
    });

    it("refuses what isn't clear, and erases nothing", async () => {
      const url = `/api/sites/${site.id}/erase`;
      for (const bad of [{}, { email: "jane" }, { email: JANE, user_id: "usr-jane" }, { email: JANE, preview: "true" }, { email: JANE, related: false }, { visitor_id: "visitor-laptop", related: "no" }, { email: JANE, also: [] }, { email: JANE, also: { emails: "x" } }, { email: JANE, confirm_many: 1 }]) {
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
