import type { Runtime } from "../context";
import type { Database } from "../db/types";
import { publicIntegration, type IntegrationRow } from "./integrations";
import { checkWebhook, isStale } from "./one-key";
import type { MatchMethod, MatchReason } from "./match";
import type { PaymentRow } from "./payments";
import type { Site } from "./sites";
import { lastTestPayments } from "./test-payments";

/**
 * done: seen working. problem: seen failing, `reason` says how. waiting: set up, nothing came in yet. todo: not started,
 * or an earlier step has to work first.
 */
export type StepState = "done" | "problem" | "waiting" | "todo";

export interface SetupStep {
  id: "script" | "visit" | "provider" | "checkout" | "sale";
  state: StepState;
  /** For `visit`, a REFUSALS value; for `checkout` and `sale`, a match reason; for `provider`: paused, missing, error,
   * and for a webhook that OpenRev made: unfinished, switched_off or deleted. */
  reason?: string;
  /** What the reason is about: the hostname that was refused, the missing setting, the provider's error. */
  detail?: string;
  /** The payment provider it's about. */
  provider?: string;
  /** OpenRev made the webhook itself, so there's nothing to add by hand. */
  managed?: boolean;
  /** Events for failed payments, which its webhook may lack. The step is done without them. */
  addEvents?: string[];
  /** Only a payment made in the provider's test mode shows it so far. */
  test?: boolean;
}

/** Why the tracker's requests are refused although the script runs, as far as the owner can do something about it. */
const REFUSALS = new Set(["hostname_not_allowed", "app_not_allowed", "excluded", "bot"]);
const refusalKey = (siteId: string) => `refused:${siteId}`;

/** When each website's refusal was last written, so that a busy page doesn't write one per request. */
const noted = new Map<string, number>();
const NOTE_EVERY_MS = 10_000;
/** Websites a bot was noted for. Once is enough, and bots, which come all the time, cost nothing after that. */
const botNoted = new Set<string>();

/** Remembers the last refused request of a website that has no visit yet: its script is there, but something is set wrong. */
export async function noteRefusal(db: Database, siteId: unknown, reason: string | undefined, href: unknown): Promise<void> {
  if (typeof siteId !== "string" || !reason || !REFUSALS.has(reason)) return;
  // Anyone can send a request as a bot. It mustn't hide what's wrong with the owner's own visits, so it has its own memory.
  const bot = reason === "bot";
  const now = Date.now();
  if (bot ? botNoted.has(siteId) : now - (noted.get(siteId) ?? 0) < NOTE_EVERY_MS) return;
  if (noted.size > 5000) noted.clear();
  if (botNoted.size > 5000) botNoted.clear();
  if (bot) botNoted.add(siteId);
  else noted.set(siteId, now);
  let hostname = "";
  try {
    hostname = new URL(String(href)).hostname.toLowerCase().slice(0, 100);
  } catch {
    // Without an address there's nothing to name.
  }
  await db.run(
    `INSERT INTO instance (key, value)
     SELECT ?, ? FROM sites WHERE id = ? AND NOT EXISTS (SELECT 1 FROM sessions WHERE site_id = ?)
       AND NOT EXISTS (SELECT 1 FROM rollup_days WHERE site_id = ? AND visits > 0)
     ON CONFLICT (key) DO ${bot ? "NOTHING" : "UPDATE SET value = excluded.value"}`,
    [refusalKey(siteId), JSON.stringify({ reason, hostname }), siteId, siteId, siteId],
  );
}

export const deleteRefusal = (siteId: string) => ({ sql: "DELETE FROM instance WHERE key = ?", params: [refusalKey(siteId)] });

/** Sales that say nothing about the checkout. */
const NO_EVIDENCE = new Set<string>(["before_script", "outside_website"] satisfies MatchReason[]);
/** The checkout named a visitor of the website, but no visit came before the sale. */
const CHECKOUT_WORKS = new Set<string>(["no_visit", "visit_deleted"] satisfies MatchReason[]);

interface Evidence {
  provider: string;
  /** Credited to a visit, also one that was deleted since because it was old. */
  linked: boolean;
  /** The checkout, or the page after it, said who bought. The buyer's email or an earlier sale doesn't show that. */
  named: boolean;
  reason: string | null;
  at: number;
  test: boolean;
}

/** Sales looked at. Invoices and the like say nothing about the checkout, and there may be many of them. */
const SALES = 300;
/** Among this many payments: a website may have far more renewals. */
const PAYMENTS = 3000;
const NAMED = new Set<string>(["checkout", "success_page", "unknown"] satisfies MatchMethod[]);

/** What the last sales, real and test, say about the checkout. Newest first. */
async function salesEvidence(rt: Runtime, site: Site, integrations: IntegrationRow[]) {
  const rows = await rt.db.all<Pick<PaymentRow, "provider" | "ts" | "received_via" | "last_session_id" | "match_method" | "match_reason" | "match_set_by">>(
    `SELECT provider, ts, received_via, last_session_id, match_method, match_reason, match_set_by
       FROM (SELECT * FROM payments WHERE site_id = ? ORDER BY ts DESC LIMIT ${PAYMENTS}) p WHERE type = 'new' ORDER BY ts DESC LIMIT ${SALES}`,
    [site.id],
  );
  const connected = new Set(integrations.map((i) => i.provider));
  // Payments sent to the API can carry any provider's name.
  const providerOf = (r: { provider: string; received_via: string | null }) => (r.received_via === "api" && !connected.has(r.provider) ? "api" : r.provider);
  // Without cookies there's no id to pass: any way to find the buyer is as good as it gets.
  const named = (method: string | null) => !!site.settings.cookieless || !method || NAMED.has(method);
  const sales: Evidence[] = rows
    .filter((r) => !r.match_set_by && (r.last_session_id || (r.match_reason && !NO_EVIDENCE.has(r.match_reason))))
    .map((r) => ({ provider: providerOf(r), linked: !!r.last_session_id, named: !!r.last_session_id && named(r.match_method), reason: r.match_reason, at: Number(r.ts), test: false }));
  const tests = await lastTestPayments(rt, site.id);
  for (const i of integrations) {
    const t = tests.get(i.id);
    if (t && !NO_EVIDENCE.has(t.match_reason ?? "")) sales.push({ provider: i.provider, linked: t.source !== null, named: t.source !== null && named(t.match_method), reason: t.match_reason, at: t.received_at, test: true });
  }
  // The website sends payments to the API itself, also since the last connection was added.
  const since = Math.max(0, ...integrations.map((i) => Number(i.created_at)));
  const viaApi = rows.some((r) => r.received_via === "api" && !connected.has(r.provider) && Number(r.ts) >= since);
  // A test that worked says nothing any more once a real sale after it wasn't linked: the test keys may be set up
  // right, and the live ones not.
  const missed = Math.max(0, ...sales.filter((s) => !s.test && !s.linked).map((s) => s.at));
  return { sales: sales.filter((s) => !s.test || s.at > missed).sort((a, b) => b.at - a.at), viaApi };
}

function providerStep(integrations: Awaited<ReturnType<typeof publicIntegration>>[], viaApi: boolean): SetupStep {
  const stopped = (i: (typeof integrations)[number]) => i.managed?.state === "off" || i.managed?.state === "gone";
  const working = integrations.find((i) => i.enabled && i.last_event_at && !i.last_error && !stopped(i));
  if (working) return { id: "provider", state: "done", provider: working.provider, ...(working.add_events ? { addEvents: working.add_events } : {}) };
  const i = integrations.at(-1);
  const api: SetupStep = { id: "provider", state: "done", provider: "api" };
  if (!i) return viaApi ? api : { id: "provider", state: "todo" };
  const step = { id: "provider" as const, provider: i.provider, ...(i.managed ? { managed: true } : {}) };
  if (!i.enabled) return { ...step, state: "problem", reason: "paused" };
  if (i.managed?.unfinished && i.missing.length) return { ...step, state: "problem", reason: "unfinished" };
  if (stopped(i)) return { ...step, state: "problem", reason: i.managed!.state === "off" ? "switched_off" : "deleted" };
  if (i.missing.length) return { ...step, state: "problem", reason: "missing", detail: i.missing.join(", ") };
  if (i.last_error) return { ...step, state: "problem", reason: "error", detail: i.last_error };
  return viaApi ? api : { ...step, state: "waiting" };
}

/** After this long, a website that sells nothing, or whose sales are traced, isn't being set up any more. */
const SETTLED_MS = 30 * 86_400_000;

/**
 * Whether a sale can be traced on this website, step by step, from what OpenRev has seen. Says no amounts.
 * `shown`: whether the Dashboard has a reason to show it, unless the owner chose. `sales: false` doesn't read payments, for
 * whoever may not know of them: then only the steps about visits say anything, and only visits show that visits came in.
 * `check`: ask the provider about the webhook that OpenRev made, if that's a while ago.
 */
export async function setupSteps(rt: Runtime, site: Site, opts: { sales?: boolean; check?: boolean } = {}): Promise<{ steps: SetupStep[]; shown: boolean }> {
  const [seen, refused, rows] = await Promise.all([
    // Or a day with visits: they may all have been deleted since.
    rt.db.first("SELECT id FROM sessions WHERE site_id = ? UNION ALL SELECT site_id FROM rollup_days WHERE site_id = ? AND visits > 0 LIMIT 1", [site.id, site.id]),
    rt.db.first<{ value: string }>("SELECT value FROM instance WHERE key = ?", [refusalKey(site.id)]),
    rt.db.all<IntegrationRow>("SELECT * FROM integrations WHERE site_id = ? ORDER BY created_at ASC", [site.id]),
  ]);
  const { sales, viaApi } = opts.sales === false ? { sales: [], viaApi: false } : await salesEvidence(rt, site, rows);
  const shownRows = await Promise.all(rows.map((r) => publicIntegration(rt, r, "")));
  // In the background: the list reloads itself, and a slow provider mustn't hold it up.
  const stale = opts.check && shownRows.find((i) => i.managed?.has_key && !i.managed.unfinished && isStale(i.managed.checked_at ? { at: i.managed.checked_at } : null));
  if (stale) rt.waitUntil(checkWebhook(rt, stale.id, site.id).catch(() => {}));
  const provider = providerStep(shownRows, viaApi);
  const best = (of: (s: Evidence) => boolean) => sales.find((s) => of(s) && !s.test) ?? sales.find(of);
  const linked = best((s) => s.linked);
  const named = best((s) => s.named);
  // Old visits may be deleted by now. A sale linked to one shows that they came in.
  const visit = !!seen || !!linked;
  const refusal = !visit && refused ? (JSON.parse(refused.value) as { reason: string; hostname: string }) : null;

  const last = sales[0];
  const about = { provider: (named ?? linked ?? last)?.provider ?? provider.provider };
  const failing = last && !linked ? { state: "problem" as const, reason: last.reason ?? "unknown", ...(last.test ? { test: true } : {}) } : null;
  // A sale also needs the provider to tell OpenRev about it.
  const traced = !!linked && (!linked.test || provider.state === "done");
  const checkoutWorks = !!named || (!!failing && CHECKOUT_WORKS.has(failing.reason));
  const steps: SetupStep[] = [
    { id: "script", state: visit || refusal ? "done" : "todo" },
    refusal ? { id: "visit", state: "problem", reason: refusal.reason, detail: refusal.hostname } : { id: "visit", state: visit ? "done" : "todo" },
    provider,
    { id: "checkout", ...about, ...(checkoutWorks ? { state: "done" } : (failing ?? { state: "todo" })) },
    { id: "sale", ...about, ...(traced ? { state: "done", ...(linked.test ? { test: true } : {}) } : checkoutWorks && failing ? failing : { state: "todo" }) },
  ];
  const sellsNothing = !rows.length && !viaApi && !last;
  const settled = visit && site.created_at < Date.now() - SETTLED_MS && (sellsNothing || (!!linked && !linked.test));
  return { steps, shown: site.settings.hideSetup === undefined ? !settled : !site.settings.hideSetup };
}
