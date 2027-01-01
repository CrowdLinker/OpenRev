import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { Runtime } from "../src/server/context";
import type { Database } from "../src/server/db/types";
import { deleteSiteStatements } from "../src/server/routes/sites";
import { handSiteId, setByHand, undoByHand } from "../src/server/services/by-hand";
import { paymentMessage } from "../src/server/services/alerts";
import { linkCustomer } from "../src/server/services/link";
import { deleteOldRows } from "../src/server/services/retention";
import { searchKeywords } from "../src/server/services/search-console";
import { mrrBreakdown } from "../src/server/services/mrr";
import { resolveRange } from "../src/server/lib/time";
import { recordPayment, type NormalizedPayment, type PaymentRow, settleTrials } from "../src/server/services/payments";
import { getSite, type Site } from "../src/server/services/sites";
import { breakdown, listPayments, overview, type StatsQuery } from "../src/server/services/stats";
import { suggestVisits } from "../src/server/services/suggest";
import { tracedRevenue } from "../src/server/services/traced";
import { realPostgresDb, TEST_DATABASE_URL, testDb, testRuntime } from "./helpers";
import { pgliteDb } from "./pglite";

const DATABASES: [string, () => Promise<Database>][] = [
  ["sqlite", testDb],
  ["pglite", pgliteDb],
  ...(TEST_DATABASE_URL ? ([["postgres", realPostgresDb]] as [string, () => Promise<Database>][]) : []),
];
const MINUTE = 60_000;
const DAY = 1440 * MINUTE;

describe.each(DATABASES)("a source set by hand (%s)", (name, makeDb) => {
  let rt: Runtime;
  let site: Site;
  let n = 0;
  const now = Date.now();
  const q = (): StatsQuery => ({ site, range: resolveRange("UTC", { period: "30d" }), filters: [], revenue: true });

  beforeAll(async () => {
    rt = await testRuntime(await makeDb());
  });
  afterAll(async () => rt.db.close?.());
  beforeEach(async () => {
    const id = `hand-${++n}`;
    await rt.db.run("INSERT INTO sites (id, domain, name, timezone, currency, settings, created_at) VALUES (?, 'example.com', 'Example', 'UTC', 'USD', '{}', 1)", [id]);
    site = (await getSite(rt.db, id))!;
    await visit("visitor-first", 20 * DAY);
  });

  const visit = async (visitor: string, ago: number, who: { email?: string; user?: string } = {}, pages: [string, number][] = []) => {
    const at = now - ago;
    const id = `${site.id}-${visitor}`;
    await rt.db.run("INSERT INTO visitors (site_id, id, first_seen, last_seen, sessions, email, user_id) VALUES (?, ?, ?, ?, 1, ?, ?)", [site.id, visitor, at, at, who.email ?? null, who.user ?? null]);
    await rt.db.run("INSERT INTO sessions (id, site_id, visitor_id, started_at, last_seen_at, source, channel) VALUES (?, ?, ?, ?, ?, 'Google', 'Organic Search')", [id, site.id, visitor, at, at + 5 * MINUTE]);
    for (const [path, minutes] of pages) {
      await rt.db.run("INSERT INTO events (id, site_id, session_id, visitor_id, ts, type, path) VALUES (?, ?, ?, ?, ?, 'pageview', ?)", [`${id}${path}`, site.id, id, visitor, at + minutes * MINUTE, path]);
    }
    return id;
  };
  const pay = async (tx: string, ago: number, p: Partial<NormalizedPayment> = {}) =>
    (await recordPayment(rt, site, { provider: "stripe", transactionId: tx, type: "new", amount: 1000, currency: "USD", timestamp: now - ago, ...p })).payment;
  const get = async (tx: string) => (await rt.db.first<PaymentRow>("SELECT * FROM payments WHERE site_id = ? AND transaction_id = ?", [site.id, tx]))!;
  const link = async (tx: string) => {
    const p = await get(tx);
    return { visitor: p.visitor_id, session: p.last_session_id, method: p.match_method, reason: p.match_reason, by: p.match_set_by };
  };

  it("a named source shows in every report, not as a visit, and can be undone", async () => {
    const p = await pay("t1", DAY, { customerId: "c1", subscriptionId: "s1" });
    const old = await link("t1");
    await setByHand(rt, site, p.id, { source: "My podcast" });
    const rows = await breakdown(rt.db, q(), "source");
    expect(rows.find((r) => r.value === "My podcast")).toMatchObject({ revenue: 1000, visitors: 0 });
    expect((await overview(rt.db, q())).current.visitors).toBe(1);
    expect((await listPayments(rt.db, q()))[0]).toMatchObject({ source: "My podcast", channel: "Referral", match_method: "by_hand", match_set_by: p.id });
    expect(Object.keys((await listPayments(rt.db, q()))[0])).not.toContain("match_before");
    expect(await tracedRevenue(rt.db, q())).toMatchObject({ rate: null, left_out: { set_by_hand: { revenue: 1000, payments: 1 } } });
    expect(JSON.stringify(await mrrBreakdown(rt.db, { ...q(), filters: [{ dim: "source", op: "is", values: ["My podcast"] }] }, "source"))).toContain("My podcast");
    // What the customer pays or gets back later follows, whatever tells that it's theirs.
    await pay("t2", 0, { type: "renewal", customerId: "c1", subscriptionId: "s1" });
    await pay("r1", 0, { type: "refund", relatedTransactionId: "t1", amount: 100 });
    expect((await link("t2")).session).toBe((await link("t1")).session);
    expect(await link("r1")).toMatchObject({ method: "by_hand", by: p.id });
    // A known source gets its usual name.
    await expect(setByHand(rt, site, p.id, { source: "google" })).rejects.toThrow("Undo that first");
    expect(await undoByHand(rt, site, p.id)).toBe(3);
    await setByHand(rt, site, p.id, { source: "google" });
    expect((await listPayments(rt.db, q())).filter((r) => r.source === "Google" && r.channel === "Organic Search")).toHaveLength(2);
    expect(await undoByHand(rt, site, (await get("t2")).id)).toBe(2);
    expect(await link("t1")).toEqual(old);
    expect(await rt.db.all("SELECT id FROM sessions WHERE site_id = ?", [handSiteId(site.id)])).toEqual([]);
  });

  it("a chosen visit is credited, for the customer's later payments too, but doesn't count as traced, and leaves nothing behind", async () => {
    const id = await visit("visitor-aaaa", 3 * DAY);
    const p = await pay("t1", 2 * DAY, { customerId: "c1", email: "a@example.com" });
    await setByHand(rt, site, p.id, { visit: id });
    expect(await link("t1")).toEqual({ visitor: "visitor-aaaa", session: id, method: "chosen", reason: null, by: p.id });
    expect(await tracedRevenue(rt.db, q())).toMatchObject({ rate: null, left_out: { set_by_hand: { revenue: 1000, payments: 1 } } });
    await pay("t2", DAY, { type: "renewal", customerId: "c1", email: "a@example.com" });
    await pay("r1", 0, { type: "refund", relatedTransactionId: "t1", amount: 100 });
    // The provider sends the same payment again.
    await pay("t1", 2 * DAY, { customerId: "c1", email: "a@example.com", name: "Ana" });
    for (const tx of ["t2", "r1"]) expect(await link(tx)).toMatchObject({ session: id, method: "chosen", by: p.id });
    // The renewal is left out as well, and still is once the visit is deleted.
    await rt.db.run("DELETE FROM sessions WHERE site_id = ? AND id = ?", [site.id, id]);
    expect(await tracedRevenue(rt.db, q())).toMatchObject({ rate: null, reasons: [], left_out: { set_by_hand: { revenue: 2000, payments: 2 } } });
    expect(await undoByHand(rt, site, p.id)).toBe(3);
    for (const tx of ["t1", "t2", "r1"]) expect(await link(tx)).toMatchObject({ visitor: null, session: null, by: null });
    // Nor does the next one find the visitor through the customer or the email.
    await pay("t3", 0, { type: "renewal", customerId: "c1", email: "a@example.com" });
    expect((await link("t3")).session).toBeNull();
  });

  it("a sale from elsewhere stops counting, with its renewals but not the customer's other sales", async () => {
    const p = await pay("t1", 3 * DAY, { customerId: "c1", subscriptionId: "s1" });
    await pay("t2", 2 * DAY, { type: "renewal", customerId: "c1", subscriptionId: "s1" });
    await pay("other", 2 * DAY, { customerId: "c1" });
    expect(await setByHand(rt, site, p.id, { outside: true })).toBe(1);
    await pay("t3", DAY, { type: "renewal", customerId: "c1", subscriptionId: "s1" });
    expect(await tracedRevenue(rt.db, q())).toMatchObject({ revenue: 1000, left_out: { outside_website: { revenue: 3000, payments: 3 } } });
    await undoByHand(rt, site, p.id);
    expect((await link("t1")).reason).toBe("no_visitor_id");
    expect([(await link("t2")).reason, (await link("t3")).reason]).toEqual(["earlier_sale_untraced", "earlier_sale_untraced"]);
  });

  it("the word about a sale goes to its own subscription, whatever else the customer buys", async () => {
    await pay("older", 9 * DAY, { customerId: "c1" });
    const p = await pay("t1", 8 * DAY, { customerId: "c1", subscriptionId: "s1" });
    await setByHand(rt, site, p.id, { outside: true });
    await pay("web", 7 * DAY, { customerId: "c1", subscriptionId: "s2", visitorId: "visitor-first" });
    await pay("s1 renewal", 1 * DAY, { type: "renewal", customerId: "c1", subscriptionId: "s1" });
    await pay("s2 renewal", 1 * DAY, { type: "renewal", customerId: "c1", subscriptionId: "s2" });
    await pay("s1 refund", 0, { type: "refund", customerId: "c1", relatedTransactionId: "t1" });
    for (const tx of ["s1 renewal", "s1 refund"]) expect(await link(tx), tx).toMatchObject({ session: null, reason: "outside_website", by: p.id });
    expect(await link("s2 renewal")).toMatchObject({ visitor: "visitor-first", by: null });
    // Without a customer, by the subscription alone.
    const lone = await pay("lone", 3 * DAY, { subscriptionId: "s3" });
    await setByHand(rt, site, lone.id, { outside: true });
    await pay("lone 2", 0, { type: "renewal", subscriptionId: "s3" });
    expect(await undoByHand(rt, site, lone.id)).toBe(2);
    expect((await link("lone 2")).reason).toBe("earlier_sale_untraced");
  });

  it("a refund follows its sale, also with an id OpenRev doesn't know, and undo takes it along", async () => {
    const p = await pay("t1", 3 * DAY, { visitorId: "user_12345678", customerId: "c1" });
    const id = await visit("visitor-aaaa", 4 * DAY);
    await setByHand(rt, site, p.id, { visit: id });
    await rt.db.run("INSERT INTO sessions (id, site_id, visitor_id, started_at, last_seen_at, channel) VALUES (?, ?, 'visitor-aaaa', ?, ?, 'Organic Search')", [`${id}-2`, site.id, now - 2 * DAY, now - 2 * DAY]);
    await pay("r1", DAY, { type: "refund", visitorId: "user_12345678", relatedTransactionId: "t1" });
    expect(await link("r1")).toMatchObject({ session: id, method: "chosen", by: p.id });
    expect(await undoByHand(rt, site, p.id)).toBe(2);
    expect(await link("r1")).toMatchObject({ visitor: "user_12345678", session: null, by: null });
  });

  it("undo finds what was traced meanwhile, and two people don't mix their sources", async () => {
    const p = await pay("t1", 3 * DAY, { customerId: "c1" });
    await setByHand(rt, site, p.id, { source: "Podcast" });
    await pay("t2", DAY, { customerId: "c1", visitorId: "visitor-first" });
    await undoByHand(rt, site, p.id);
    expect(await link("t1")).toMatchObject({ visitor: "visitor-first", method: "customer", by: null });
    const other = await pay("t3", DAY);
    const both = await Promise.allSettled([setByHand(rt, site, other.id, { source: "One" }), setByHand(rt, site, other.id, { source: "Two" })]);
    expect(both.some((r) => r.status === "fulfilled")).toBe(true);
    expect(await rt.db.all("SELECT id FROM sessions WHERE site_id = ?", [handSiteId(site.id)])).toHaveLength(1);
  });

  it("undo gives a renewal, a refund and their sale the visit they named meanwhile", async () => {
    const p = await pay("t1", 3 * DAY, { customerId: "c1", subscriptionId: "s1" });
    await setByHand(rt, site, p.id, { outside: true });
    await pay("t2", DAY, { type: "renewal", customerId: "c1", subscriptionId: "s1", visitorId: "visitor-first" });
    await pay("r1", 0, { type: "refund", customerId: "c1", subscriptionId: "s1", visitorId: "visitor-first", relatedTransactionId: "t1", amount: 100 });
    for (const tx of ["t2", "r1"]) expect(await link(tx), tx).toMatchObject({ session: null, reason: "outside_website", by: p.id });
    expect(await undoByHand(rt, site, p.id)).toBe(3);
    for (const tx of ["t1", "t2", "r1"]) expect(await link(tx), tx).toMatchObject({ visitor: "visitor-first", session: expect.any(String), reason: null, by: null });
  });

  it("undo looks the payments up by id, however many there are", async () => {
    for (let i = 0; i < 20; i++) await pay(`many-${i}`, DAY, { customerId: "c-many" });
    const { id } = await get("many-0");
    await setByHand(rt, site, id, { source: "Podcast" });
    const read: [string, unknown[]][] = [];
    const db: Database = { ...rt.db, all: (sql, params) => (read.push([sql, params ?? []]), rt.db.all(sql, params)) };
    expect(await undoByHand({ ...rt, db }, site, id)).toBe(20);
    const again = read.filter(([sql]) => /FROM payments WHERE .*\bid IN \(/.test(sql));
    expect(again).toHaveLength(1);
    if (rt.db.dialect !== "sqlite") return;
    const plan = await rt.db.all<{ detail: string }>(`EXPLAIN QUERY PLAN ${again[0][0]}`, again[0][1] as string[]);
    expect(plan[0].detail).toMatch(/\(id=\?\)/);
  });

  it("nothing follows what was undone at the same moment", async () => {
    const p = await pay("t1", 3 * DAY, { customerId: "c1" });
    await setByHand(rt, site, p.id, { source: "Podcast" });
    const said = await get("t1");
    await undoByHand(rt, site, p.id);
    const late = await pay("t2", DAY, { type: "renewal", customerId: "c1" });
    await linkCustomer(rt.db, site.id, said);
    expect(await link("t2")).toMatchObject({ session: null, by: null });
    expect(late.match_set_by).toBeNull();
  });

  it("a named source outlives old visits, brings no search keyword revenue, and has no place in alerts", async () => {
    const p = await pay("t1", 3 * DAY, { customerId: "c1" });
    await setByHand(rt, site, p.id, { source: "Google" });
    await deleteOldRows(rt.db, now - DAY);
    expect((await listPayments(rt.db, q()))[0]).toMatchObject({ source: "Google", match_method: "by_hand" });
    await rt.db.run("INSERT INTO search_stats (site_id, ts, query, page, clicks, impressions, position) VALUES (?, ?, 'shoes', '/', 5, 10, 10)", [site.id, now - 3 * DAY]);
    expect(JSON.stringify(await searchKeywords(rt.db, q()))).not.toMatch(/\b1000\b/);
    expect((await paymentMessage(rt, site, await get("t1"))).lines).toEqual(["📣 Source: Google (Organic Search)", "💳 stripe"]);
  });

  it("only for a payment without a source, and a visit of this website before the sale", async () => {
    const later = await visit("visitor-late", 0);
    const p = await pay("t1", 5 * DAY);
    await expect(setByHand(rt, site, p.id, { visit: later })).rejects.toThrow("after the sale");
    await expect(setByHand(rt, site, p.id, { visit: "nope" })).rejects.toThrow("no longer exists");
    const traced = await pay("t2", DAY, { visitorId: "visitor-first" });
    await expect(setByHand(rt, site, traced.id, { source: "x" })).rejects.toThrow("has a source by now");
    // Once its visit is deleted, it has none again.
    await rt.db.run("DELETE FROM sessions WHERE site_id = ?", [site.id]);
    // Also when a later direct visit is still there: the reports go by the one that gets the credit.
    await rt.db.run("INSERT INTO sessions (id, site_id, visitor_id, started_at, last_seen_at, channel) VALUES (?, ?, 'visitor-first', ?, ?, 'Direct')", [`${site.id}-direct`, site.id, now - 2 * DAY, now - 2 * DAY]);
    await rt.db.run("UPDATE payments SET last_session_id = ? WHERE id = ?", [`${site.id}-direct`, traced.id]);
    await setByHand(rt, site, traced.id, { source: "x" });
    expect(await link("t2")).toMatchObject({ method: "by_hand" });
    await rt.db.batch(deleteSiteStatements(site.id, false));
    expect(await rt.db.all("SELECT id FROM sessions WHERE site_id IN (?, ?)", [site.id, handSiteId(site.id)])).toEqual([]);
  });

  it("suggests visits with what speaks for them, most likely first", async () => {
    await visit("visitor-mail", 9 * DAY, { email: "b@example.com" });
    const both = await visit("visitor-user", DAY + 4 * MINUTE, { user: "user_12345678" }, [["/pricing", 1], ["/thanks", 6]]);
    await visit("visitor-mail2", 8 * DAY, { email: "b@example.com" });
    await visit("visitor-after", DAY - 30 * MINUTE, { email: "b@example.com" });
    const p = await pay("t1", DAY, { email: "b@example.com", visitorId: "user_12345678" });
    expect(p.match_reason).toBe("shared_email");
    const found = await suggestVisits(rt.db, site.id, p);
    expect(found.map((s) => s.visitor_id)).toEqual(["visitor-user", "visitor-mail2", "visitor-mail"]);
    expect(found[0]).toMatchObject({ visit: both, evidence: [{ kind: "user_id" }, { kind: "time", minutes: 3, page_before: "/pricing", page_after: "/thanks" }] });
    expect((await get("t1")).last_session_id).toBeNull();
  });

  it("doesn't go by the time when many were there, someone else bought, or nobody had to be", async () => {
    for (const v of ["a", "b", "c"]) await visit(`visitor-busy-${v}`, DAY + 4 * MINUTE);
    const p = await pay("t1", DAY);
    expect(await suggestVisits(rt.db, site.id, p)).toHaveLength(3);
    await pay("t2", DAY, { visitorId: "visitor-busy-a" });
    expect(await suggestVisits(rt.db, site.id, p)).toHaveLength(2);
    for (const v of ["d", "e"]) await visit(`visitor-busy-${v}`, DAY + 4 * MINUTE);
    expect(await suggestVisits(rt.db, site.id, p)).toEqual([]);
    expect(await suggestVisits(rt.db, site.id, { ...p, type: "renewal" })).toEqual([]);
  });

  it("a sale that turns out to be the first after a trial keeps what the owner said", async () => {
    for (const tx of ["said", "asked"]) await pay(tx, DAY, { type: "renewal", customerId: tx, subscriptionId: `sub-${tx}` });
    await setByHand(rt, site, (await get("said")).id, { outside: true });
    for (const tx of ["said", "asked"]) {
      await rt.db.run("INSERT INTO payment_links (site_id, provider, transaction_id, subscription_id, trial_ended_at, created_at) VALUES (?, 'stripe', ?, ?, ?, 1)", [site.id, tx, `sub-${tx}`, Date.now() - DAY]);
      await settleTrials(rt.db, site.id, "stripe", `sub-${tx}`);
    }
    expect(await get("said")).toMatchObject({ type: "new", match_reason: "outside_website" });
    expect(await get("asked")).toMatchObject({ type: "new", match_reason: null });
  });

  // Only PostgreSQL runs two writes at once.
  it.runIf(name === "postgres")("two charges after a trial, stored at once, make one new sale", async () => {
    await pay("later", DAY, { type: "renewal", customerId: "once", subscriptionId: "sub-once", interval: { unit: "month", count: 1 } });
    await rt.db.run("INSERT INTO payment_links (site_id, provider, transaction_id, subscription_id, trial_ended_at, created_at) VALUES (?, 'stripe', 'later', 'sub-once', ?, 1)", [site.id, Date.now() - 3 * DAY]);
    let first: Promise<unknown> | undefined;
    await rt.db.transaction!(async (tx) => {
      await settleTrials(tx, site.id, "stripe", "sub-once");
      // The first charge comes in before the later one's change is saved.
      first = pay("first", 2 * DAY, { type: "renewal", customerId: "once", subscriptionId: "sub-once", interval: { unit: "month", count: 1 } });
      await new Promise((r) => setTimeout(r, 500));
    });
    await first;
    expect([(await get("first")).type, (await get("later")).type]).toEqual(["new", "renewal"]);
  });
});
