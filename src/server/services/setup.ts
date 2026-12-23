import type { Runtime } from "../context";
import type { Database } from "../db/types";
import { publicIntegration, type IntegrationRow } from "./integrations";
import type { MatchReason } from "./match";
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
  /** For `visit`, a REFUSALS value; for `checkout` and `sale`, a match reason; for `provider`: paused, missing or error. */
  reason?: string;
  /** What the reason is about: the hostname that was refused, the missing setting, the provider's error. */
  detail?: string;
  /** The payment provider it's about. */
  provider?: string;
  /** Only a payment made in the provider's test mode shows it so far. */
  test?: boolean;
}

/** Why the tracker's requests are refused although the script runs, as far as the owner can do something about it. */
const REFUSALS = new Set(["hostname_not_allowed", "app_not_allowed", "excluded", "bot"]);
const refusalKey = (siteId: string) => `refused:${siteId}`;

/** When each website's refusal was last written, so that a busy page doesn't write one per request. */
const noted = new Map<string, number>();
const NOTE_EVERY_MS = 10_000;

/** Remembers the last refused request of a website that has no visit yet: its script is there, but something is set wrong. */
export async function noteRefusal(db: Database, siteId: unknown, reason: string | undefined, href: unknown): Promise<void> {
  if (typeof siteId !== "string" || !reason || !REFUSALS.has(reason)) return;
  const now = Date.now();
  if (now - (noted.get(siteId) ?? 0) < NOTE_EVERY_MS) return;
  if (noted.size > 5000) noted.clear();
  noted.set(siteId, now);
  let hostname = "";
  try {
    hostname = new URL(String(href)).hostname.toLowerCase().slice(0, 100);
  } catch {
    // Without an address there's nothing to name.
  }
  await db.run(
    `INSERT INTO instance (key, value)
     SELECT ?, ? FROM sites WHERE id = ? AND NOT EXISTS (SELECT 1 FROM sessions WHERE site_id = ?)
     ON CONFLICT (key) DO UPDATE SET value = excluded.value`,
    [refusalKey(siteId), JSON.stringify({ reason, hostname }), siteId, siteId],
  );
}

export const deleteRefusal = (siteId: string) => ({ sql: "DELETE FROM instance WHERE key = ?", params: [refusalKey(siteId)] });

/** Sales that say nothing about the checkout. */
const NO_EVIDENCE = new Set<string>(["before_script", "outside_website"] satisfies MatchReason[]);
/** The checkout named a visitor of the website, but no visit came before the sale. */
const CHECKOUT_WORKS = new Set<string>(["no_visit", "visit_deleted"] satisfies MatchReason[]);

interface Evidence {
  provider: string;
  linked: boolean;
  reason: string | null;
  at: number;
  test: boolean;
}

/** What the last sales, real and test, say about the checkout. Newest first. */
async function salesEvidence(rt: Runtime, site: Site, integrations: IntegrationRow[]): Promise<Evidence[]> {
  const rows = await rt.db.all<{ provider: string; ts: number; session: string | null; match_reason: string | null }>(
    `SELECT p.provider, p.ts, s.id AS session, p.match_reason
       FROM payments p LEFT JOIN sessions s ON s.id = p.last_session_id
      WHERE p.site_id = ? AND p.type = 'new' AND p.match_set_by IS NULL
      ORDER BY p.ts DESC LIMIT 20`,
    [site.id],
  );
  const sales = rows
    .filter((r) => r.session || (r.match_reason && !NO_EVIDENCE.has(r.match_reason)))
    .map((r) => ({ provider: r.provider, linked: !!r.session, reason: r.match_reason, at: Number(r.ts), test: false }));
  const tests = await lastTestPayments(rt, site.id);
  for (const i of integrations) {
    const t = tests.get(i.id);
    if (t) sales.push({ provider: i.provider, linked: t.source !== null, reason: t.match_reason, at: t.received_at, test: true });
  }
  return sales.sort((a, b) => b.at - a.at);
}

function providerStep(integrations: Awaited<ReturnType<typeof publicIntegration>>[], sales: Evidence[]): SetupStep {
  const working = integrations.find((i) => i.enabled && i.last_event_at && !i.last_error);
  // A test checkout that OpenRev looked up itself doesn't show that events come in.
  const sale = sales.find((s) => !s.test);
  if (working || sale) return { id: "provider", state: "done", provider: working?.provider ?? sale?.provider };
  const i = integrations.at(-1);
  if (!i) return { id: "provider", state: "todo" };
  const step = { id: "provider" as const, provider: i.provider };
  if (!i.enabled) return { ...step, state: "problem", reason: "paused" };
  if (i.missing.length) return { ...step, state: "problem", reason: "missing", detail: i.missing.join(", ") };
  if (i.last_error) return { ...step, state: "problem", reason: "error", detail: i.last_error };
  return { ...step, state: "waiting" };
}

/** Whether a sale can be traced on this website, step by step, from what OpenRev has seen. Says no amounts. */
export async function setupSteps(rt: Runtime, site: Site): Promise<SetupStep[]> {
  const [visit, refused, rows] = await Promise.all([
    rt.db.first("SELECT id FROM sessions WHERE site_id = ? LIMIT 1", [site.id]),
    rt.db.first<{ value: string }>("SELECT value FROM instance WHERE key = ?", [refusalKey(site.id)]),
    rt.db.all<IntegrationRow>("SELECT * FROM integrations WHERE site_id = ? ORDER BY created_at ASC", [site.id]),
  ]);
  const refusal = !visit && refused ? (JSON.parse(refused.value) as { reason: string; hostname: string }) : null;
  const sales = await salesEvidence(rt, site, rows);
  const provider = providerStep(await Promise.all(rows.map((r) => publicIntegration(rt, r, ""))), sales);

  const linked = sales.find((s) => s.linked && !s.test) ?? sales.find((s) => s.linked);
  const last = sales[0];
  const about = { provider: (linked ?? last)?.provider ?? provider.provider };
  const failing = last && !linked ? { state: "problem" as const, reason: last.reason ?? "unknown", ...(last.test ? { test: true } : {}) } : null;
  // A sale also needs the provider to tell OpenRev about it.
  const traced = !!linked && provider.state === "done";
  const checkoutWorks = !!linked || (!!failing && CHECKOUT_WORKS.has(failing.reason));
  return [
    { id: "script", state: visit || refusal ? "done" : "todo" },
    refusal ? { id: "visit", state: "problem", reason: refusal.reason, detail: refusal.hostname } : { id: "visit", state: visit ? "done" : "todo" },
    provider,
    { id: "checkout", ...about, ...(checkoutWorks ? { state: "done" } : (failing ?? { state: "todo" })) },
    { id: "sale", ...about, ...(traced ? { state: "done", ...(linked.test ? { test: true } : {}) } : checkoutWorks && failing ? failing : { state: "todo" }) },
  ];
}
