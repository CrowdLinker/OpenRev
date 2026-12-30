import type { Runtime } from "../context";
import type { Database, Statement } from "../db/types";
import { sha256Hex } from "../lib/crypto";
import { convertMinor, getRates } from "../lib/currency";
import type { ProviderMode } from "../lib/seller-report";
import { getProvider } from "../providers";
import type { ProviderConfig } from "../providers/types";
import { decryptConfig, UNREADABLE_CONFIG_ERROR, type IntegrationRow } from "./integrations";
import type { NormalizedPayment, PaymentRow } from "./payments";
import { onlyListed } from "./products";
import type { Site } from "./sites";

/**
 * Looks up a website's payments at their provider again, with the key the owner saved for importing, and marks the
 * ones both have. It only reads at the provider, and never adds or corrects a payment here: that's what an import is for.
 */

const DAY = 86_400_000;
/** D1 accepts at most 100 bound parameters per query. */
const CHUNK = 90;
/** A webhook without a date of its own is dated on arrival, and providers retry for up to three days. */
const DATE_TOLERANCE = 3 * DAY;

/** The setting each provider's importHistory reads its key from. */
const KEY_FIELDS: Record<string, string> = { stripe: "apiKey", lemonsqueezy: "apiKey", paddle: "apiKey", dodo: "apiKey", polar: "accessToken", paystack: "secretKey" };

export interface CheckState {
  provider: string;
  name: string;
  mode: ProviderMode;
  /** What the payments themselves said so far, when the key doesn't tell the mode. */
  seen?: "live" | "test";
  /** Why it can't be checked: the provider can't list payments, or there's no key. */
  blocked?: "unsupported" | "no_key" | "unreadable";
  started: number | null;
  cursor: string | null;
  done: boolean;
  read: number;
  missing: number;
  missingRefunds: number;
  different: number;
  account: string | null;
  missingBefore: number;
  notFound: number | null;
  filtered: boolean;
  /** Changes when the settings are saved again: the other key may read another account. */
  settings: string;
}

/** Whether an integration's settings are for real payments, where they tell. */
export function providerMode(provider: string, config: ProviderConfig): ProviderMode {
  const key = config[KEY_FIELDS[provider] ?? ""] ?? "";
  if (provider === "polar") return config.environment === "sandbox" ? "test" : "live";
  if (provider === "dodo") return config.environment === "test" ? "test" : "live";
  if (provider === "paddle" && key) return /_sdbx_/.test(key) ? "test" : "live";
  if (/^[a-z]+_test_/.test(key)) return "test";
  if (/^[a-z]+_live_/.test(key)) return "live";
  return "unknown";
}

/** The owner says that this connection is to a test or sandbox account. */
const ownTest = (row: IntegrationRow) => !!Number(row.test_mode);

export async function newCheck(rt: Runtime, row: IntegrationRow): Promise<CheckState> {
  const provider = getProvider(row.provider);
  const config = await decryptConfig(rt, row);
  const blocked = !provider?.importHistory ? "unsupported" : !config ? "unreadable" : !config[KEY_FIELDS[row.provider]] ? "no_key" : undefined;
  return {
    provider: row.provider,
    name: provider?.name ?? row.provider,
    mode: ownTest(row) ? "test" : config ? providerMode(row.provider, config) : "unknown",
    ...(blocked ? { blocked } : {}),
    started: null,
    cursor: null,
    done: false,
    read: 0,
    missing: 0,
    missingRefunds: 0,
    different: 0,
    account: null,
    missingBefore: 0,
    notFound: null,
    filtered: !!(config?.productIds ?? config?.storeId)?.trim(),
    settings: await sha256Hex(row.config),
  };
}

/**
 * Whether the stored payment is the one the provider lists: type, amount, currency, date, the converted amount, and
 * what customers and MRR are counted by.
 */
function same(p: NormalizedPayment, row: PaymentRow, site: Site, rates: Record<string, number>, trials: Set<string>): boolean {
  const amount = p.type === "refund" ? -Math.abs(Math.round(p.amount)) : Math.abs(Math.round(p.amount));
  // Providers list the first charge after a free trial as a renewal; OpenRev counts it as the new sale (settleTrials).
  const settled = p.type === "renewal" && row.type === "new" && !!row.subscription_id && trials.has(row.subscription_id);
  if ((row.type !== p.type && !settled) || Number(row.amount) !== amount || row.currency !== p.currency.toUpperCase()) return false;
  // Refunds are dated differently by webhooks and lists, so only payments must be from the same days.
  if (p.type !== "refund" && p.timestamp && Math.abs(Number(row.ts) - p.timestamp) > DATE_TOLERANCE) return false;
  // By id when both have one, else by email.
  if (p.customerId && row.customer_id) {
    if (row.customer_id !== p.customerId.slice(0, 200)) return false;
  } else if (p.email && row.email && row.email.toLowerCase() !== p.email.trim().toLowerCase()) return false;
  // One the provider doesn't mention may be linked by it elsewhere, unless the owner added it with the API.
  if (row.subscription_id && (p.subscriptionId ? row.subscription_id !== p.subscriptionId.slice(0, 200) : row.received_via === "api")) return false;
  if (row.billing_interval && (p.interval ? row.billing_interval !== p.interval.unit || Number(row.billing_interval_count) !== p.interval.count : row.received_via === "api")) return false;
  const revenue = Number(row.revenue);
  if (row.currency === site.currency) return revenue === amount;
  // Converted at the rate of its day, which isn't kept: far from today's rate means that it was changed.
  const today = convertMinor(amount, row.currency, site.currency, rates);
  return Math.abs(today) < 100 ? Math.abs(revenue) < 300 : revenue / today > 1 / 3 && revenue / today < 3;
}

/** Reads the provider's next page of payments and marks the ones that match. `from` and `to` are the report's period. */
export async function checkPage(rt: Runtime, site: Site, row: IntegrationRow, state: CheckState, from: number, to: number): Promise<CheckState> {
  const provider = getProvider(row.provider);
  if (!provider?.importHistory || state.blocked) throw new Error("This provider's payments can't be looked up.");
  const config = await decryptConfig(rt, row);
  if (!config) throw new Error(UNREADABLE_CONFIG_ERROR);
  if ((await sha256Hex(row.config)) !== state.settings) throw new Error("This integration's settings changed since the report was started. Start a new report.");
  const now = Date.now();
  const page = await provider.importHistory(config, state.cursor);
  const counted = new Set((await onlyListed(rt.db, site.id, provider.id, config, page)).payments.map((p) => p.transactionId));
  const ids = [...new Set(page.payments.map((p) => p.transactionId.slice(0, 200)))];

  const stored = new Map<string, PaymentRow>();
  for (let i = 0; i < ids.length; i += CHUNK) {
    const chunk = ids.slice(i, i + CHUNK);
    const rows = await rt.db.all<PaymentRow>(
      `SELECT * FROM payments WHERE site_id = ? AND provider = ? AND transaction_id IN (${chunk.map(() => "?").join(",")})`,
      [site.id, row.provider, ...chunk],
    );
    for (const r of rows) stored.set(r.transaction_id, r);
  }
  // With Products to count, what isn't listed isn't missing here. A sale stored before the list changed is still compared.
  const payments = page.payments.filter((p) => counted.has(p.transactionId) || stored.has(p.transactionId.slice(0, 200)));
  const listed = new Map(payments.map((p) => [p.transactionId.slice(0, 200), p]));
  const next: CheckState = { ...state, started: state.started ?? now, cursor: page.nextCursor, done: !page.nextCursor, read: state.read + listed.size, account: state.account ?? page.account ?? null };
  const retyped = [...stored.values()].filter((r) => r.subscription_id && r.type === "new" && listed.get(r.transaction_id)?.type === "renewal").map((r) => r.subscription_id!);
  const trials = new Set<string>();
  for (let i = 0; i < retyped.length; i += CHUNK) {
    const chunk = retyped.slice(i, i + CHUNK);
    const rows = await rt.db.all<{ subscription_id: string }>(
      `SELECT subscription_id FROM payment_links WHERE site_id = ? AND provider = ? AND trial_ended_at IS NOT NULL AND subscription_id IN (${chunk.map(() => "?").join(",")})`,
      [site.id, row.provider, ...chunk],
    );
    for (const r of rows) trials.add(r.subscription_id);
  }
  const foreign = [...stored.values()].some((r) => r.currency !== site.currency);
  const rates = foreign ? await getRates(rt.db) : {};

  const keyMode = ownTest(row) ? "test" : providerMode(row.provider, config);
  const isTest = (p: NormalizedPayment) => p.test || (keyMode === "unknown" ? p.test : keyMode === "test");
  // A key that doesn't tell the mode: one real payment makes it a live account. Its tests are still marked as tests.
  // Said only at the end: until then, there may be tests on the pages that weren't read.
  if (keyMode === "unknown") {
    for (const p of payments) if (p.test !== undefined && next.seen !== "live") next.seen = p.test ? "test" : "live";
    if (next.done && next.seen) next.mode = next.seen;
  }

  const marks: Record<"different" | "test" | "unknown" | "link" | "plain", string[]> = { different: [], test: [], unknown: [], link: [], plain: [] };
  const inPeriod = (ts: number) => ts >= from && ts < to;
  for (const [id, p] of listed) {
    const r = stored.get(id);
    if (!r) {
      if (isTest(p)) continue;
      if ((p.timestamp ?? now) < from) next.missingBefore++;
      if (!inPeriod(p.timestamp ?? now)) continue;
      next.missing++;
      if (p.type === "refund") next.missingRefunds++;
    } else if (!same(p, r, site, rates, trials)) {
      marks[isTest(p) ? "test" : "different"].push(r.id);
      if (inPeriod(Number(r.ts)) || inPeriod(p.timestamp ?? now)) next.different++;
    } else marks[isTest(p) ? "test" : isTest(p) === undefined ? "unknown" : p.visitorId && p.visitorId === r.visitor_id ? "link" : "plain"].push(r.id);
  }
  const updates: Statement[] = [];
  for (const [as, rowIds] of Object.entries(marks)) {
    for (let i = 0; i < rowIds.length; i += CHUNK) {
      const chunk = rowIds.slice(i, i + CHUNK);
      updates.push({ sql: `UPDATE payments SET checked_at = ?, checked_as = ? WHERE id IN (${chunk.map(() => "?").join(",")})`, params: [now, as, ...chunk] });
    }
  }
  if (updates.length) await rt.db.batch(updates);
  return next;
}

/**
 * How many of the period's payments weren't in what their provider listed. Counted once all look-ups at it are done,
 * as a website can have two accounts at one provider: the last one to finish gets the number.
 */
export async function countNotFound(db: Database, siteId: string, checks: Record<string, CheckState>, id: string, from: number, to: number): Promise<void> {
  const same = Object.values(checks).filter((c) => c.provider === checks[id].provider && c.started);
  if (!same.length || same.some((c) => !c.done)) return;
  const row = await db.first<{ n: number }>("SELECT COUNT(*) AS n FROM payments WHERE site_id = ? AND provider = ? AND ts >= ? AND ts < ? AND (checked_at IS NULL OR checked_at < ?)", [
    siteId,
    checks[id].provider,
    from,
    to,
    Math.min(...same.map((c) => c.started!)),
  ]);
  for (const c of same) c.notFound = null;
  checks[id].notFound = Number(row?.n ?? 0);
}
