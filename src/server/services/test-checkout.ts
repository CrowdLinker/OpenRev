import type { Runtime } from "../context";
import { getProvider } from "../providers";
import { decryptConfig, type IntegrationRow } from "./integrations";
import type { NormalizedPayment } from "./payments";
import type { Site } from "./sites";
import { matchTest, recordTestPayment } from "./test-payments";

/** How far back a checkout still is the one that the owner just opened. */
const OPENED_WITHIN_MS = 30 * 60_000;

export interface TestedCheckout {
  provider: string;
  /** When the checkout was opened. */
  at: number;
  /** Opened with the provider's test keys. */
  test: boolean;
  /** The source of the visit it names. Null when it names none, and `match_reason` says why. */
  source: string | null;
  match_reason: string | null;
  /** How the buyer was found. Only "checkout" and "success_page" show that the checkout says who buys. */
  match_method: string | null;
}

const canLook = (row: IntegrationRow) => !!row.enabled && !!getProvider(row.provider)?.lastCheckout;

/** The connections whose provider tells which checkouts were opened: whether one has a key for it. Null when there are none. */
export async function checkoutLook(rt: Runtime, rows: IntegrationRow[]): Promise<{ provider: string; ready: boolean } | null> {
  const able = rows.filter(canLook);
  for (const row of able) if ((await decryptConfig(rt, row))?.apiKey) return { provider: row.provider, ready: true };
  return able.length ? { provider: able[0].provider, ready: false } : null;
}

/**
 * Asks the payment provider for the checkout that was opened last, and whether it names a visitor of the website.
 * Nobody has to pay, so it also works with live keys. Kept like a test payment: it's never revenue.
 */
export async function lastOpenedCheckout(rt: Runtime, site: Site): Promise<TestedCheckout | null> {
  const rows = await rt.db.all<IntegrationRow>("SELECT * FROM integrations WHERE site_id = ? ORDER BY created_at ASC", [site.id]);
  let found: { row: IntegrationRow; p: NormalizedPayment & { test?: boolean } } | null = null;
  let failed: unknown = null;
  let asked = false;
  for (const row of rows.filter(canLook)) {
    const config = await decryptConfig(rt, row);
    if (!config?.apiKey) continue;
    try {
      const p = await getProvider(row.provider)!.lastCheckout!(config, Date.now() - OPENED_WITHIN_MS);
      asked = true;
      if (p && (!found || (p.timestamp ?? 0) > (found.p.timestamp ?? 0))) found = { row, p };
    } catch (err) {
      failed = err;
    }
  }
  if (!found) {
    // With two connections, one may have worked and found nothing: that isn't an answer while the other fails.
    if (failed) throw failed;
    if (!asked) throw new Error("Add an API key to the connection first.");
    return null;
  }
  const { row, p } = found;
  await recordTestPayment(rt, site, row.id, { ...p, provider: row.provider });
  return { provider: row.provider, at: p.timestamp ?? Date.now(), test: !!p.test, ...(await wouldCredit(rt, site, p)) };
}

/** The visit that a sale of this checkout would be credited to. Stores nothing. */
async function wouldCredit(rt: Runtime, site: Site, p: NormalizedPayment): Promise<Pick<TestedCheckout, "source" | "match_reason" | "match_method">> {
  const { session_id, match_reason, match_method } = await matchTest(rt, site, p, p.timestamp ?? Date.now());
  const session = session_id ? await rt.db.first<{ source: string | null }>("SELECT source FROM sessions WHERE id = ? AND site_id = ?", [session_id, site.id]) : null;
  return session ? { source: session.source ?? "Direct", match_reason: null, match_method } : { source: null, match_reason: match_reason ?? "unknown", match_method };
}

/**
 * What would happen to a sale whose checkout sends this visitor id. For payment providers that OpenRev can't ask, so it
 * says nothing about the checkout itself. Stores nothing.
 */
export async function simulateSale(rt: Runtime, site: Site, provider: string, visitorId: string) {
  return wouldCredit(rt, site, { provider, transactionId: "simulated", type: "new", amount: 0, currency: site.currency, timestamp: Date.now(), visitorId, origin: "checkout" });
}
