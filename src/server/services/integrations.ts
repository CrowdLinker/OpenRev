import type { Runtime } from "../context";
import { decryptString, encryptString } from "../lib/crypto";
import { getProvider } from "../providers";
import type { ProviderConfig, WebhookRequest } from "../providers/types";
import { recordServerGoal } from "./ingest";
import { explainAgain } from "./match";
import { unnamePayments, withoutErased } from "./erase";
import { boughtAfterAll, recordFailed, settleFailed } from "./failed-payments";
import { isKnownVisitor, linkSubscription, recordPayment, saveRef, settleTrials, visitorOfUser, type NormalizedGoal, type PaymentRow } from "./payments";
import { getInstanceValue, getSecret } from "./instance";
import { getSite, type Site } from "./sites";
import { managedOf, publicManaged } from "./one-key";
import { endSubscription, failedSeenKey, leftOutOf, onlyListed, rememberLeftOut } from "./products";
import { countsAsRevenue, recordTestPayment } from "./test-payments";
import { notifyPayment } from "./notify";

export interface IntegrationRow {
  id: string;
  site_id: string;
  provider: string;
  name: string | null;
  config: string;
  enabled: number;
  created_at: number;
  last_event_at: number | null;
  last_error: string | null;
  /** 1 when the owner says it's a test or sandbox account. */
  test_mode: number;
}

export async function encryptConfig(rt: Runtime, config: ProviderConfig): Promise<string> {
  return encryptString(await getSecret(rt), JSON.stringify(config));
}

/** Shown on an integration whose saved settings no key can decrypt. */
export const UNREADABLE_CONFIG_ERROR =
  "Can't read this integration's saved keys: OPENREV_SECRET was changed or removed. Restore the previous value, or re-enter the keys here.";

async function tryDecrypt(secret: string, stored: string): Promise<ProviderConfig | null> {
  try {
    return JSON.parse(await decryptString(secret, stored)) as ProviderConfig;
  } catch {
    return null;
  }
}

/**
 * Decrypts an integration's settings, or returns null when no key can. Settings saved before OPENREV_SECRET was set
 * are encrypted with the generated per-instance secret: those are still read, and re-encrypted with the current key.
 * That happens when each integration is next read, so until then a database dump still holds both its keys and the
 * secret that decrypts them.
 */
export async function decryptConfig(rt: Runtime, row: Pick<IntegrationRow, "id" | "config">): Promise<ProviderConfig | null> {
  const current = await getSecret(rt);
  const config = await tryDecrypt(current, row.config);
  if (config) return config;
  const generated = await getInstanceValue(rt.db, "secret");
  const old = generated && generated !== current ? await tryDecrypt(generated, row.config) : null;
  if (old) {
    // Only if the row still holds what was read: keys saved meanwhile (PATCH) must not be overwritten.
    await rt.db
      .run("UPDATE integrations SET config = ? WHERE id = ? AND config = ?", [await encryptConfig(rt, old), row.id, row.config])
      .catch(() => {});
    return old;
  }
  console.error(`[openrev] integration ${row.id}: ${UNREADABLE_CONFIG_ERROR}`);
  return null;
}

/** Integration as returned to the dashboard: secret values are masked. */
export async function publicIntegration(rt: Runtime, row: IntegrationRow, baseUrl: string) {
  const provider = getProvider(row.provider);
  const decrypted = await decryptConfig(rt, row);
  const config = decrypted ?? {};
  const managed = await publicManaged(rt, row, config, baseUrl);
  const masked: Record<string, string | null> = {};
  for (const field of provider?.fields ?? []) {
    const v = config[field.key];
    // A key that can make webhooks can do more than one that reads, so not even its end is sent.
    masked[field.key] = v ? (field.secret ? "••••" + (managed && field.key === provider?.oneKey?.field ? "" : v.slice(-4)) : v) : null;
  }
  const missing = (provider?.fields ?? []).filter((f) => f.required && !config[f.key]).map((f) => f.label);
  const tokenQuery = config.token ? `?token=${encodeURIComponent(config.token)}` : "";
  return {
    id: row.id,
    provider: row.provider,
    name: row.name ?? provider?.name ?? row.provider,
    missing,
    enabled: !!row.enabled,
    test_mode: !!row.test_mode,
    created_at: Number(row.created_at),
    last_event_at: row.last_event_at ? Number(row.last_event_at) : null,
    last_error: decrypted ? row.last_error : UNREADABLE_CONFIG_ERROR,
    config: masked,
    webhook_url: `${baseUrl}/api/webhooks/${row.id}${tokenQuery}`,
    /** The webhook that OpenRev made with a key, or null when it was made by hand. */
    managed,
    /** Events a webhook made by hand may lack, until one of them has come. */
    add_events: !managed && provider?.failedEvents && row.last_event_at && !(await getInstanceValue(rt.db, failedSeenKey(row.id))) ? provider.failedEvents : null,
  };
}

async function resolveGoalVisitor(rt: Runtime, site: Site, provider: string, g: NormalizedGoal): Promise<string | null> {
  const db = rt.db;
  // As with payments, an id the provider sent only counts once the website has seen that visitor.
  if (g.visitorId && (await isKnownVisitor(db, site.id, g.visitorId))) return g.visitorId;
  if (g.customerId) {
    const c = await db.first<{ visitor_id: string | null }>(
      "SELECT visitor_id FROM customers WHERE site_id = ? AND provider = ? AND customer_id = ?",
      [site.id, provider, g.customerId],
    );
    if (c?.visitor_id && (await isKnownVisitor(db, site.id, c.visitor_id))) return c.visitor_id;
  }
  if (g.ref) {
    const r = await db.first<{ visitor_id: string }>("SELECT visitor_id FROM checkout_refs WHERE site_id = ? AND ref = ?", [site.id, g.ref]);
    if (r) return r.visitor_id;
  }
  const user = await visitorOfUser(db, site.id, g.userIds);
  if (user) return user;
  if (g.email) {
    // Emails can be claimed from the tracker, so only use one that a single visitor has (as resolveVisitor does).
    const vs = await db.all<{ id: string }>("SELECT id FROM visitors WHERE site_id = ? AND LOWER(email) = ? LIMIT 2", [site.id, g.email.toLowerCase()]);
    if (vs.length === 1) return vs[0].id;
  }
  return g.visitorId ?? null;
}

export interface WebhookOutcome {
  status: number;
  body: Record<string, unknown>;
}

export async function handleWebhook(rt: Runtime, integrationId: string, req: WebhookRequest): Promise<WebhookOutcome> {
  const db = rt.db;
  const row = await db.first<IntegrationRow>("SELECT * FROM integrations WHERE id = ?", [integrationId]);
  if (!row) return { status: 404, body: { error: "Unknown integration" } };
  if (!row.enabled) return { status: 200, body: { received: true, ignored: "integration disabled" } };
  const provider = getProvider(row.provider);
  if (!provider) return { status: 400, body: { error: `Unknown provider ${row.provider}` } };
  const site = await getSite(db, row.site_id);
  if (!site) return { status: 404, body: { error: "Unknown website" } };
  const config = await decryptConfig(rt, row);

  const setStatus = (error: string | null) =>
    db.run("UPDATE integrations SET last_event_at = ?, last_error = ? WHERE id = ?", [Date.now(), error, row.id]).catch(() => {});

  if (!config) {
    await setStatus(UNREADABLE_CONFIG_ERROR);
    return { status: 401, body: { error: "Integration is not fully configured" } };
  }

  const missing = provider.fields.filter((f) => f.required && !config[f.key]);
  if (missing.length) {
    // It's being set up right now, or that stopped halfway, which the connection says itself.
    if (!managedOf(config)) await setStatus(`Missing ${missing.map((f) => f.label).join(", ")} — add it in Settings → Revenue.`);
    return { status: 401, body: { error: "Integration is not fully configured" } };
  }

  const verified = async (c: ProviderConfig) => {
    try {
      return await provider.verify(req, c);
    } catch {
      return false;
    }
  };
  const managed = managedOf(config);
  let valid = await verified(config);
  /** Sent by the webhook that ours took over from. */
  let old = false;
  for (const webhookSecret of valid ? [] : (managed?.oldSecrets ?? [])) if (await verified({ ...config, webhookSecret })) old = valid = true;
  if (!valid) {
    await setStatus(
      managed?.id
        ? `Invalid webhook signature — another webhook in ${provider.name} may send to this address, or someone changed the secret there.`
        : "Invalid webhook signature — check the signing secret.",
    );
    return { status: 401, body: { error: "Invalid signature" } };
  }

  try {
    const parsed = await provider.parse(req, config);
    const test = !!row.test_mode || !!parsed.test;
    // First, as finding out what was sold can fail.
    if (parsed.settled) await settleFailed(db, site.id, provider.id, parsed.settled, provider.askFailed ? undefined : row.id);
    if (parsed.failed && !managedOf(config)) await db.run("INSERT INTO instance (key, value) SELECT ?, '1' FROM integrations WHERE id = ? ON CONFLICT (key) DO NOTHING", [failedSeenKey(row.id), row.id]);
    if (parsed.failed && (!test || site.settings.countTestPayments)) {
      const problem = await recordFailed(rt, site, row.id, provider, config, parsed.failed);
      if (problem) parsed.ignored = problem;
    }
    const out = await leftOutOf(db, site.id, provider.id, config, parsed);
    const result = out ? { ...parsed, payments: [], goals: [], links: [], ignored: out.reason } : parsed;
    // Trials and subscriptions of a test account aren't real either.
    const counted = !test || !!site.settings.countTestPayments;
    if (out && counted && parsed.sold?.subscription && out.products.length) await endSubscription(db, site.id, provider.id, parsed.sold.subscription);
    // A test sale that wouldn't count anyway says nothing about the list.
    if (out && parsed.payments.some((p) => p.type !== "refund") && counted) await rememberLeftOut(db, row.id, out.products);
    // A test payment that the website counts proves no sale, so it gets the weakest evidence.
    const receivedVia = test ? "api" : provider.signsWebhooks?.(config) === false ? "webhook_token" : "webhook";
    const recorded: PaymentRow[] = [];
    let tests = 0;
    for (const p of result.payments) {
      if (test && !(await countsAsRevenue(db, site, provider.id, p))) {
        await recordTestPayment(rt, site, row.id, { ...p, provider: provider.id });
        tests++;
        continue;
      }
      const { payment, created } = await recordPayment(rt, site, { ...p, provider: provider.id, receivedVia });
      recorded.push(payment);
      // A refund of 0 was taken back before OpenRev heard of it.
      if (created && (payment.type !== "refund" || Number(payment.amount))) rt.waitUntil(notifyPayment(rt, site, payment).catch(() => {}));
      // Also when the event comes again, as this may have failed the first time.
      if (payment.type === "new" && payment.visitor_id) await boughtAfterAll(db, site.id, payment.visitor_id, Number(payment.ts));
    }
    // Ours sent the same event. A payment is stored once however often it comes, but a goal would count twice.
    const twice = old && !!managed?.at && !!result.sentAt && result.sentAt >= managed.at;
    const goals = counted && !twice ? (result.goals ?? []) : [];
    if (counted) for (const l of result.links ?? []) await linkSubscription(db, site.id, provider.id, l);
    if (counted) for (const r of result.refs ?? []) await saveRef(db, site.id, provider.id, r);
    for (const g of goals) {
      const visitorId = await resolveGoalVisitor(rt, site, provider.id, g);
      if (visitorId) await recordServerGoal(rt, site, { name: g.name, visitorId, props: g.props, timestamp: g.timestamp, eventId: g.eventId ? `${provider.id}:${g.eventId}` : null });
    }
    if (!result.unsigned) await setStatus(null);
    return {
      status: 200,
      body: { received: true, payments: recorded.length, goals: goals.length, ...(test ? { test: true, test_payments: tests } : {}), ...(result.ignored ? { ignored: result.ignored } : {}) },
    };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    await setStatus(message.slice(0, 500));
    return { status: 500, body: { error: message } };
  }
}

/** Imports one page of historical payments; returns the next cursor (null when done). */
export async function importPage(rt: Runtime, row: IntegrationRow, cursor: string | null) {
  const provider = getProvider(row.provider);
  if (!provider?.importHistory) throw new Error("This provider does not support importing past payments.");
  const site = await getSite(rt.db, row.site_id);
  if (!site) throw new Error("Unknown website");
  const config = await decryptConfig(rt, row);
  if (!config) throw new Error(UNREADABLE_CONFIG_ERROR);
  const page = await onlyListed(rt.db, site.id, provider.id, config, await provider.importHistory(config, cursor));
  let imported = 0;
  let tests = 0;
  const sent = page.payments.map((p) => ({ ...p, provider: provider.id, receivedVia: p.test || row.test_mode ? ("api" as const) : ("import" as const) }));
  const allowed = await withoutErased(rt.db, site.id, sent);
  try {
    for (const [i, p] of page.payments.entries()) {
      if ((p.test || row.test_mode) && !(await countsAsRevenue(rt.db, site, provider.id, p))) {
        tests++;
        continue;
      }
      // Explained later: a page is close to what D1 allows per request, and Stripe lists renewals before their first sale.
      await recordPayment(rt, site, allowed[i], { explain: false, checked: true });
      imported++;
    }
  } finally {
    await unnamePayments(rt.db, site.id, sent);
  }
  for (const l of page.links ?? []) {
    // A test payment that isn't counted leaves nothing behind for real ones.
    if ((l.test || row.test_mode) && !site.settings.countTestPayments) continue;
    await linkSubscription(rt.db, site.id, provider.id, l);
  }
  if (!page.nextCursor) await settleTrials(rt.db, site.id, provider.id);
  if (!page.nextCursor) await explainAgain(rt.db, site.id, provider.id);
  return { imported, tests, ...(page.left ? { left_out: page.left } : {}), nextCursor: page.nextCursor };
}

