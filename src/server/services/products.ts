import type { Database, Statement } from "../db/types";
import { countsHere, isListed, productFilter, type Product, type Sold } from "../providers/products";
import type { ImportPage, ProviderConfig, ProviderResult } from "../providers/types";
import { getInstanceValue } from "./instance";
import type { NormalizedPayment } from "./payments";

/**
 * "Products to count" (providers/products.ts), decided the same way for every provider:
 *
 * - A refund counts when its sale is stored here, whatever the list says by now.
 * - A sale counts in full when one of its products is listed.
 * - A sale with products, none of them listed, doesn't.
 * - A sale without any product counts when something else shows that it's this website's: the visitor id it carries is
 *   of a visitor here, or its subscription has a payment here.
 */

type Entry = Pick<NormalizedPayment, "visitorId" | "subscriptionId"> & Partial<Pick<NormalizedPayment, "type" | "transactionId" | "relatedTransactionId">> & { sold?: Sold };

/** Why something isn't counted, and what it was for. */
export interface LeftOut {
  reason: string;
  products: Product[];
}

/** D1 takes 100 values per statement. */
const CHUNK = 40;

/** Which of `ids` a query finds. `sql` gets the placeholders of one chunk. */
async function found(db: Database, ids: (string | null | undefined)[], sql: (marks: string) => string, before: string[], times = 1): Promise<Set<string>> {
  const all = [...new Set(ids.filter((id): id is string => !!id).map((id) => id.slice(0, 200)))];
  const out = new Set<string>();
  for (let i = 0; i < all.length; i += CHUNK) {
    const chunk = all.slice(i, i + CHUNK);
    const rows = await db.all<Record<string, string | null>>(sql(chunk.map(() => "?").join(",")), [...before, ...Array.from({ length: times }, () => chunk).flat()]);
    for (const r of rows) for (const v of Object.values(r)) if (v) out.add(v);
  }
  return out;
}

/** The ids of sales and refunds that are stored, as revenue or as a test, by any id a refund can name them with. */
async function storedSales(db: Database, siteId: string, provider: string, ids: (string | null | undefined)[]): Promise<Set<string>> {
  const out = new Set<string>();
  for (const table of ["payments", "test_payments"])
    for (const id of await found(db, ids, (m) => `SELECT transaction_id, ref FROM ${table} WHERE site_id = ? AND provider = ? AND (transaction_id IN (${m}) OR ref IN (${m}))`, [siteId, provider], 2)) out.add(id);
  const refs = await found(
    db,
    ids,
    (m) =>
      `SELECT r.ref FROM payment_refs r WHERE r.site_id = ? AND r.provider = ? AND r.ref IN (${m})
         AND (EXISTS (SELECT 1 FROM payments p WHERE p.site_id = r.site_id AND p.provider = r.provider AND p.transaction_id = r.transaction_id)
           OR EXISTS (SELECT 1 FROM test_payments t WHERE t.site_id = r.site_id AND t.provider = r.provider AND t.transaction_id = r.transaction_id))`,
    [siteId, provider],
  );
  for (const id of refs) out.add(id);
  return out;
}

async function productsOfSale(sold: Sold | undefined): Promise<Product[]> {
  if (typeof sold?.products !== "function") return sold?.products ?? [];
  try {
    return await sold.products();
  } catch (err) {
    throw new Error(`Products to count: OpenRev couldn't find out what was sold. ${err instanceof Error ? err.message : String(err)}`);
  }
}

/** For each entry, why the list leaves it out, or null when it counts. */
async function decide(db: Database, siteId: string, provider: string, config: ProviderConfig, entries: Entry[]): Promise<(LeftOut | null)[]> {
  const refunds = entries.filter((e) => e.type === "refund");
  const has = (ids: Set<string>, id: string | null | undefined) => !!id && ids.has(id.slice(0, 200));
  const here = refunds.length ? await storedSales(db, siteId, provider, refunds.flatMap((e) => [e.relatedTransactionId, e.transactionId])) : new Set<string>();
  const out: (LeftOut | null)[] = entries.map(() => null);
  const unknown: { i: number; reason: string; products: Product[] }[] = [];
  for (const [i, e] of entries.entries()) {
    if (e.type === "refund" && (has(here, e.relatedTransactionId) || has(here, e.transactionId))) continue;
    const products = await productsOfSale(e.sold);
    const answer = countsHere(config, { what: e.sold?.what ?? "payment", products, more: e.sold?.more });
    if (answer.counts === true) continue;
    if (answer.counts === false) out[i] = { reason: answer.reason, products };
    else if (e.type === "refund") out[i] = { reason: "refund of a payment that isn't counted here", products };
    else unknown.push({ i, reason: answer.reason, products });
  }
  if (!unknown.length) return out;
  const visitors = await found(db, unknown.map(({ i }) => entries[i].visitorId), (m) => `SELECT id FROM visitors WHERE site_id = ? AND id IN (${m})`, [siteId]);
  const subscriptions = await found(
    db,
    unknown.map(({ i }) => entries[i].subscriptionId),
    (m) => `SELECT DISTINCT subscription_id FROM payments WHERE site_id = ? AND provider = ? AND subscription_id IN (${m})`,
    [siteId, provider],
  );
  // Or one that's counted in the same page of an import.
  const waiting = new Set(unknown.map(({ i }) => i));
  for (const [i, e] of entries.entries()) if (e.type && e.type !== "refund" && !out[i] && !waiting.has(i) && e.subscriptionId) subscriptions.add(e.subscriptionId.slice(0, 200));
  for (const { i, reason, products } of unknown)
    if (!has(visitors, entries[i].visitorId) && !has(subscriptions, entries[i].subscriptionId)) out[i] = { reason, products };
  return out;
}

/** Why an event isn't counted, or null when it is. Throws when the provider has to be asked and doesn't answer. */
export async function leftOutOf(db: Database, siteId: string, provider: string, config: ProviderConfig, result: ProviderResult): Promise<LeftOut | null> {
  const list = productFilter(config);
  const { sold, payments, goals = [], links = [] } = result;
  if (!list || !sold || !(payments.length || goals.length || links.length || sold.subscription)) return null;
  // An event is for one sale or one subscription.
  const about: Partial<NormalizedPayment> = payments[0] ?? { visitorId: goals[0]?.visitorId, subscriptionId: links[0]?.subscriptionId ?? sold.subscription?.id };
  return (await decide(db, siteId, provider, config, [{ ...about, sold }]))[0];
}

/** A page of an import without what the list leaves out, and how many payments that were. */
export async function onlyListed(db: Database, siteId: string, provider: string, config: ProviderConfig, page: ImportPage): Promise<ImportPage & { left: number }> {
  const list = productFilter(config);
  if (!list) return { ...page, left: 0 };
  const links = (page.links ?? []).filter((l) => !page.payments.some((p) => p.transactionId === l.transactionId));
  const entries: Entry[] = [...page.payments, ...links].map((e) => ({ ...e, sold: page.sold?.get(e.transactionId) }));
  const verdicts = await decide(db, siteId, provider, config, entries);
  const out = new Set(entries.filter((_, i) => verdicts[i]).map((e) => e.transactionId));
  const payments = page.payments.filter((p) => !out.has(p.transactionId));
  return { ...page, payments, links: page.links?.filter((l) => !out.has(l.transactionId)), left: page.payments.length - payments.length };
}

/**
 * Ends a subscription at the moment it moved to products that aren't listed: another website counts it from then on.
 * Its MRR would otherwise go on until the period that was paid last is over. A later payment here starts it again.
 */
export async function endSubscription(db: Database, siteId: string, provider: string, subscription: { id: string; at: number }): Promise<void> {
  const id = subscription.id.slice(0, 200);
  const at = Math.round(subscription.at);
  const last = await db.first<{ ts: number | null }>("SELECT MAX(ts) AS ts FROM payments WHERE site_id = ? AND provider = ? AND subscription_id = ? AND type <> 'refund' AND ts <= ?", [siteId, provider, id, at]);
  if (!last?.ts) return;
  // As a bill of nothing for a period without length (services/mrr.ts). Once is enough until it's paid here again.
  await db.run(
    `INSERT INTO payment_links (site_id, provider, transaction_id, subscription_id, partial_tax, billed_at, paid_until, created_at)
     SELECT ?, ?, ?, ?, 1, ?, ?, ?
      WHERE NOT EXISTS (SELECT 1 FROM payment_links e WHERE e.site_id = ? AND e.provider = ? AND e.subscription_id = ? AND e.billed_at = e.paid_until AND e.billed_at BETWEEN ? AND ?)
     ON CONFLICT (site_id, provider, transaction_id) DO NOTHING`,
    [siteId, provider, `moved_${id}`.slice(0, 180) + `_${at}`, id, at, at, Date.now(), siteId, provider, id, Number(last.ts), at],
  );
}

// ---- the last sale left out -------------------------------------------------------------------------------------

/** Shown in Settings, so that a new product that nobody listed is noticed. */
export interface LastLeftOut {
  at: number;
  /** Empty when the sale had no product. */
  products: Product[];
}

const key = (integrationId: string) => `left-out:${integrationId}`;
/** Set once a connection sent an event about a failed payment, so its webhook has them. */
export const failedSeenKey = (integrationId: string) => `failed-seen:${integrationId}`;

/** Kept apart from the connection's settings, which someone may be saving right now. */
export async function rememberLeftOut(db: Database, integrationId: string, products: Product[]): Promise<void> {
  const value: LastLeftOut = { at: Date.now(), products: products.slice(0, 5).map((p) => ({ id: p.id.slice(0, 255), name: p.name?.slice(0, 200) ?? null })) };
  await db.run("INSERT INTO instance (key, value) SELECT ?, ? FROM integrations WHERE id = ? ON CONFLICT (key) DO UPDATE SET value = excluded.value", [key(integrationId), JSON.stringify(value), integrationId]);
}

/** The last sale that was left out, unless the list has one of its products by now. */
export async function lastLeftOut(db: Database, integrationId: string, productIds: string | null | undefined): Promise<LastLeftOut | null> {
  const list = productFilter({ productIds: productIds ?? undefined });
  const value = list && (await getInstanceValue(db, key(integrationId)));
  if (!value) return null;
  const last = JSON.parse(value) as LastLeftOut;
  return isListed(list, last.products) ? null : last;
}

export const forgetLeftOut = (integrationId: string): Statement => ({ sql: "DELETE FROM instance WHERE key IN (?, ?)", params: [key(integrationId), failedSeenKey(integrationId)] });
/** Has to run before the website's connections are deleted. */
export const forgetAllLeftOut = (siteId: string): Statement => ({ sql: "DELETE FROM instance WHERE key IN (SELECT 'left-out:' || id FROM integrations WHERE site_id = ? UNION ALL SELECT 'failed-seen:' || id FROM integrations WHERE site_id = ?)", params: [siteId, siteId] });
