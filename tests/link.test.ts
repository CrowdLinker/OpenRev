import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { Runtime } from "../src/server/context";
import type { Database } from "../src/server/db/types";
import { linkLikeCustomer } from "../src/server/services/link";
import { explainAgain, explainOldPayments } from "../src/server/services/match";
import { attachVisitorToPayments, recordPayment, type NormalizedPayment, type PaymentRow } from "../src/server/services/payments";
import { getSite, type Site } from "../src/server/services/sites";
import { realPostgresDb, TEST_DATABASE_URL, testDb, testRuntime } from "./helpers";
import { pgliteDb } from "./pglite";

const DATABASES: [string, () => Promise<Database>][] = [
  ["sqlite", testDb],
  ["pglite", pgliteDb],
  ...(TEST_DATABASE_URL ? ([["postgres", realPostgresDb]] as [string, () => Promise<Database>][]) : []),
];
const DAY = 86_400_000;

describe.each(DATABASES)("payments follow their customer (%s)", (_name, makeDb) => {
  let rt: Runtime;
  let site: Site;
  let n = 0;
  const now = Date.now();

  beforeAll(async () => {
    rt = await testRuntime(await makeDb());
  });
  afterAll(async () => rt.db.close?.());
  beforeEach(async () => {
    const id = `link-${++n}`;
    await rt.db.run("INSERT INTO sites (id, domain, name, timezone, currency, settings, created_at) VALUES (?, 'example.com', 'Example', 'UTC', 'USD', '{}', 1)", [id]);
    site = (await getSite(rt.db, id))!;
  });

  const visit = async (visitor: string, daysAgo: number) => {
    const at = now - daysAgo * DAY;
    await rt.db.run("INSERT INTO visitors (site_id, id, first_seen, last_seen, sessions) VALUES (?, ?, ?, ?, 1) ON CONFLICT (site_id, id) DO NOTHING", [site.id, visitor, at, at]);
    await rt.db.run("INSERT INTO sessions (id, site_id, visitor_id, started_at, last_seen_at, source, channel) VALUES (?, ?, ?, ?, ?, 'Google', 'Organic Search')", [`${site.id}-${visitor}-${daysAgo}`, site.id, visitor, at, at]);
  };
  const pay = async (transactionId: string, daysAgo: number, p: Partial<NormalizedPayment> = {}, explain = true) =>
    (await recordPayment(rt, site, { provider: "stripe", transactionId, type: "new", amount: 1000, currency: "USD", timestamp: now - daysAgo * DAY, customerId: "cus_1", ...p }, { explain })).payment;
  const get = async (tx: string) => (await rt.db.first<PaymentRow>("SELECT * FROM payments WHERE site_id = ? AND transaction_id = ?", [site.id, tx]))!;
  const how = async (tx: string) => {
    const p = await get(tx);
    return [p.visitor_id, p.last_session_id, p.match_method, p.match_reason];
  };
  const by = (visitor: string, daysAgo: number, method = "customer") => [visitor, `${site.id}-${visitor}-${daysAgo}`, method, null];

  it("a renewal that came before its first sale", async () => {
    await visit("visitor-aaaa", 40);
    expect((await pay("renewal", 1, { type: "renewal" })).last_session_id).toBeNull();
    await pay("first", 31, { visitorId: "visitor-aaaa" });
    expect(await how("renewal")).toEqual(by("visitor-aaaa", 40));
  });

  it("earlier sales, once the checkout passes the id, but only to visits from before them", async () => {
    await visit("visitor-bbbb", 20);
    await pay("too early", 30, { subscriptionId: "sub_1" });
    await pay("earlier", 10, { subscriptionId: "sub_1" });
    await visit("visitor-bbbb", 5);
    await pay("now", 1, { visitorId: "visitor-bbbb", subscriptionId: "sub_1" });
    expect(await how("earlier")).toEqual(by("visitor-bbbb", 20));
    expect(await how("too early")).toEqual([null, null, null, "before_script"]);
    expect(await how("now")).toEqual(by("visitor-bbbb", 5, "checkout"));
  });

  it("not other customers, nor the same id at another provider", async () => {
    await visit("visitor-cccc", 20);
    await pay("other", 10, { customerId: "cus_2" });
    await pay("nobody", 10, { customerId: null });
    await pay("elsewhere", 10, { provider: "paddle" });
    await pay("now", 1, { visitorId: "visitor-cccc" });
    for (const tx of ["other", "nobody", "elsewhere"]) expect((await get(tx)).last_session_id, tx).toBeNull();
  });

  it("not on the word of an email that anyone can claim, but when the success page tells", async () => {
    await visit("visitor-dddd", 20);
    await visit("visitor-eeee", 20);
    await pay("old", 10);
    await pay("sale", 0, { email: "a@example.com", ref: "cs_1" });
    await attachVisitorToPayments(rt, site, { visitorId: "visitor-dddd", email: "a@example.com" });
    expect((await get("sale")).match_method).toBe("email");
    expect((await get("old")).last_session_id).toBeNull();
    await pay("sale 2", 0, { customerId: "cus_3", ref: "cs_2" });
    await pay("old 2", 10, { customerId: "cus_3" });
    await attachVisitorToPayments(rt, site, { visitorId: "visitor-eeee", ref: "cs_2" });
    expect(await how("old 2")).toEqual(by("visitor-eeee", 20));
  });

  it("not on that word one payment later either", async () => {
    await visit("visitor-hhhh", 200);
    await pay("old", 150);
    await rt.db.run("UPDATE visitors SET email = 'h@example.com' WHERE site_id = ? AND id = 'visitor-hhhh'", [site.id]);
    expect((await pay("by email", 30, { email: "h@example.com" })).match_method).toBe("email");
    expect((await pay("next", 1, { type: "renewal" })).match_method).toBe("customer");
    await explainOldPayments(rt);
    expect((await get("old")).last_session_id).toBeNull();
  });

  it("a refund doesn't guess between sales with different answers", async () => {
    await pay("before", 50);
    await visit("visitor-gues", 20);
    await pay("refund", 5, { type: "refund", amount: 1000, relatedTransactionId: "before" });
    await pay("smaller", 12, { amount: 300 });
    await pay("with id", 10, { visitorId: "visitor-gues" });
    expect(await how("smaller")).toEqual(by("visitor-gues", 20));
    expect((await get("refund")).last_session_id).toBeNull();
    // The same buyer, but two visits from different sources.
    await visit("visitor-gues", 9);
    await pay("again", 8, { visitorId: "visitor-gues" });
    await pay("either", 4, { type: "refund" });
    await rt.db.run("UPDATE payments SET visitor_id = NULL, first_session_id = NULL, last_session_id = NULL, touch_session_id = NULL, match_method = NULL WHERE site_id = ? AND transaction_id = 'either'", [site.id]);
    expect(await linkLikeCustomer(rt.db, site.id, await get("either"))).toBe(false);
  });

  it("a refund goes to the visit of its sale, not to a later one", async () => {
    await visit("visitor-iiii", 40);
    await pay("sale", 30);
    await visit("visitor-iiii", 20);
    await pay("other sale", 15, { amount: 500 });
    await visit("visitor-iiii", 10);
    await pay("refund", 5, { type: "refund" });
    await pay("told", 5, { type: "refund", amount: 100, relatedTransactionId: "other sale" });
    await pay("now", 1, { visitorId: "visitor-iiii" });
    expect(await how("sale")).toEqual(by("visitor-iiii", 40));
    expect(await how("refund")).toEqual(by("visitor-iiii", 40, "refund"));
    await pay("told later", 0, { type: "refund", amount: 100, relatedTransactionId: "other sale" });
    expect(await how("told later")).toEqual(by("visitor-iiii", 20, "refund"));
  });

  it("not over another visitor that the payment named", async () => {
    await visit("visitor-kkkk", 5);
    await pay("named", 10, { visitorId: "visitor-kkkk" });
    await visit("visitor-llll", 20);
    await pay("now", 1, { visitorId: "visitor-llll" });
    expect((await get("named")).visitor_id).toBe("visitor-kkkk");
  });

  it("all of a customer with many, and after an import", async () => {
    await visit("visitor-mmmm", 90);
    for (let i = 1; i <= 60; i++) await pay(`m${i}`, i, { type: "renewal" });
    await pay("first", 61, { visitorId: "visitor-mmmm" });
    const left = async () => Number((await rt.db.first<{ c: number }>("SELECT COUNT(*) AS c FROM payments WHERE site_id = ? AND last_session_id IS NULL", [site.id]))!.c);
    expect(await left()).toBe(10);
    await explainOldPayments(rt);
    expect(await left()).toBe(0);

    await pay("stored", 2, { customerId: "cus_9" });
    await pay("imported", 1, { customerId: "cus_9", visitorId: "visitor-mmmm" }, false);
    await explainAgain(rt.db, site.id, "stripe");
    await explainOldPayments(rt);
    expect(await how("stored")).toEqual(by("visitor-mmmm", 90));
  });

  it("imported ones, by the job", async () => {
    await visit("visitor-ffff", 40);
    await pay("i2", 1, { type: "renewal" }, false);
    await pay("i1", 31, { visitorId: "visitor-ffff" }, false);
    await explainOldPayments(rt);
    expect(await how("i2")).toEqual(by("visitor-ffff", 40));
  });

  it("never one whose source was set by hand", async () => {
    await visit("visitor-gggg", 40);
    const p = await pay("hand", 10, { ref: "cs_3" });
    await rt.db.run("UPDATE payments SET match_set_by = ?, match_reason = 'outside_website' WHERE id = ?", [p.id, p.id]);
    await pay("now", 1, { visitorId: "visitor-gggg" });
    await attachVisitorToPayments(rt, site, { visitorId: "visitor-gggg", ref: "cs_3" });
    await pay("hand", 10, { visitorId: "visitor-gggg" });
    expect(await how("hand")).toEqual([null, null, null, "outside_website"]);
  });
});
