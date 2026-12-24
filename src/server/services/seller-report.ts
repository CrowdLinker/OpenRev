import { VERSION, type Runtime } from "../context";
import { unlimitedReads } from "../db/types";
import { formatLocalDate, planBuckets, zonedTime, type ResolvedRange } from "../lib/time";
import {
  EVIDENCE,
  mergeMonths,
  mergeSmall,
  MIN_CUSTOMERS,
  namesSomeone,
  REPORT_SECTIONS,
  roundStep,
  share,
  tens,
  type Evidence,
  type Group,
  type MonthRow,
  type MrrChange,
  type MrrSection,
  type ProviderCheck,
  type ProviderMonth,
  type ProviderMonths,
  type ProviderRow,
  type ReportSection,
  type RevenueRow,
  type SellerReport,
} from "../lib/seller-report";
import { getProvider } from "../providers";
import { GRACE_MS, loadSubscriptions, mrrAt, type Subscription } from "./mrr";
import type { CheckState } from "./seller-report-check";
import type { Site } from "./sites";
import { SET_BY_HAND, type MatchReason } from "./match";
import { leftOut } from "./traced";
import { rangeNotes } from "./rollup-reports";
import { attributionColumn, breakdown, firstDataTimestamp, timeseries, type StatsQuery } from "./stats";

/**
 * Builds the data of a seller's report. It reads every payment up to the period's end, so it needs nothing kept aside:
 * payments are never deleted by retention. Visits can be: the report says from which month it has any.
 */

const PAGE = 5000;
/** The average length of a month, as MRR counts it. */
const MONTH_MS = (365.25 / 12) * 86_400_000;
const MAX_SOURCES = 25;
const MAX_CAMPAIGNS = 15;

export const UNLINKED = "Not linked to a visit";
/**
 * Money whose source the owner set by hand has a row of its own, not the channel they named: a buyer reads the tables
 * as measured, and it would let a seller move money to a nicer channel.
 */
export const SET_BY_SELLER = "Set by the seller";
const isMeasured = (channel: string) => channel !== UNLINKED && channel !== SET_BY_SELLER;
const SMALL = "Smaller ones together";
const IN_REPORT_CURRENCY = "";

/** Too few customers to show anything without pointing at one of them, and other reasons the owner can act on. */
export class ReportError extends Error {}

export interface ReportPeriod {
  /** YYYY-MM */
  from: string;
  to: string;
}

const month = (ym: string) => ym.split("-").map(Number) as [number, number];

/** The period in time, cut at `now` when its last month isn't over. */
export function periodRange(tz: string, period: ReportPeriod, now: number): { from: number; to: number; partial: boolean } {
  const [y1, m1] = month(period.from);
  const [y2, m2] = month(period.to);
  const end = zonedTime(tz, y2, m2 + 1, 1);
  return { from: zonedTime(tz, y1, m1, 1), to: Math.min(end, now), partial: end > now };
}

interface PaymentLine {
  id: string;
  ts: number;
  type: string;
  provider: string;
  currency: string;
  amount: number;
  revenue: number;
  customer_id: string | null;
  email: string | null;
  subscription_id: string | null;
  visitor_id: string | null;
  match_reason: MatchReason | null;
  /** The owner said where it came from. OpenRev didn't link it. */
  by_hand: number;
  received_via: string | null;
  checked_at: number | null;
  checked_as: string | null;
  sid: string | null;
  channel: string | null;
  source: string | null;
  campaign: string | null;
}

/** Payments and refunds that belong together, and the customers behind them. */
interface Sum extends Group {
  payments: number;
  /** Money paid, before refunds, and how much of it was found again at the provider. */
  paid: number;
  checked: number;
}
interface MonthSum extends Sum {
  from: string;
  to: string;
  channels: Map<string, Sum>;
}

const sum = (name: string): Sum => ({ name, revenue: 0, payments: 0, paid: 0, checked: 0, who: new Set() });
function join<T extends Sum>(into: T, s: Sum): T {
  into.revenue += s.revenue;
  into.payments += s.payments;
  into.paid += s.paid;
  into.checked += s.checked;
  for (const w of s.who) into.who.add(w);
  return into;
}
const joinSmall = (into: Sum | null, s: Sum) => join(into ?? sum(SMALL), s);
function joinMonths(into: MonthSum, m: MonthSum): MonthSum {
  join(into, m);
  into.to = m.to;
  for (const [name, s] of m.channels) into.channels.set(name, join(into.channels.get(name) ?? sum(name), s));
  return into;
}
function entry<K, V>(map: Map<K, V>, key: K, make: () => V): V {
  let v = map.get(key);
  if (v === undefined) map.set(key, (v = make()));
  return v;
}

/**
 * Who paid: payments with the same customer id or the same email are one customer, also when only a third payment ties
 * the two together. Splitting one customer in two would make the business look less dependent on them than it is.
 */
class Customers {
  private readonly ids = new Map<string, number>();
  private readonly parent: number[] = [];
  root(i: number): number {
    while (this.parent[i] !== i) i = this.parent[i] = this.parent[this.parent[i]];
    return i;
  }
  private index(key: string): number {
    return entry(this.ids, key, () => this.parent.push(this.parent.length) - 1);
  }
  /** Null when the payment doesn't tell who paid. */
  of(p: PaymentLine): number | null {
    const keys: string[] = [];
    if (p.customer_id) keys.push(`c:${p.provider}:${p.customer_id}`);
    if (p.email) keys.push(`e:${p.email.toLowerCase()}`);
    if (!keys.length && p.visitor_id) keys.push(`v:${p.visitor_id}`);
    if (!keys.length) return null;
    const first = this.root(this.index(keys[0]));
    if (keys[1]) this.parent[this.root(this.index(keys[1]))] = first;
    return first;
  }
  /** Replaces indices taken along the way by each customer's final one. */
  settle(who: Set<number>) {
    const roots = [...who].map((i) => this.root(i));
    who.clear();
    for (const r of roots) who.add(r);
  }
}

export async function buildReport(rt: Runtime, site: Site, period: ReportPeriod, sections: ReportSection[], checks: CheckState[], now = Date.now(), leaveOut: ReadonlyMap<string, "few" | "anonymous"> = new Map()): Promise<SellerReport> {
  const db = unlimitedReads(rt.db);
  const tz = site.timezone;
  const { from, to, partial } = periodRange(tz, period, now);
  const has = (s: ReportSection) => sections.includes(s);

  // ---- evidence -------------------------------------------------------------------------------------------------

  /** When each provider's finished look-up started. Payments marked before that belong to an earlier one. */
  const checkedSince = new Map<string, number>();
  const modes = new Map<string, Set<string>>();
  /** Asked, without an answer to whether it's live: what was imported from there may be tests. */
  const unsure = new Set<string>();
  for (const c of checks) {
    entry(modes, c.provider, () => new Set()).add(c.mode);
    if (c.mode === "unknown" && !c.blocked) unsure.add(c.provider);
    if (c.done && c.started) checkedSince.set(c.provider, Math.min(c.started, checkedSince.get(c.provider) ?? Infinity));
  }
  const foundAgain = (p: PaymentLine) => p.checked_at !== null && p.checked_as !== "different" && Number(p.checked_at) >= (checkedSince.get(p.provider) ?? Infinity);
  let maybeTests = false;
  const evidenceOf = (p: PaymentLine): Evidence => {
    if (foundAgain(p)) return p.checked_as === "test" || p.checked_as === "unknown" ? p.checked_as : "checked";
    const provider = getProvider(p.provider);
    if (p.received_via === "api" && provider && !provider.ownerRun) maybeTests = true;
    if (p.received_via === "api" || provider?.ownerRun) return "owner";
    const mode = modes.get(p.provider);
    if (mode?.has("test")) return mode.size === 1 ? "test" : "unknown";
    if (p.received_via === null || (p.received_via === "import" && unsure.has(p.provider))) return "unknown";
    return p.received_via === "webhook" ? "signed" : p.received_via === "import" ? "imported" : "address";
  };

  // ---- one pass over the payments --------------------------------------------------------------------------------

  const plan = planBuckets(tz, from, to, "month");
  const starts = plan.buckets.map((b) => b.start);
  const labels = plan.buckets.map((b) => b.label.slice(0, 7));
  const monthOf = (ts: number) => {
    let i = starts.length - 1;
    while (i > 0 && starts[i] > ts) i--;
    return i;
  };
  const newMonth = (label: string): MonthSum => ({ ...sum(label), from: label, to: label, channels: new Map() });

  const customers = new Customers();
  const firstPaid = new Map<number, number>();
  const spent = new Map<number, number>();
  const channelOf = new Map<string, string>();
  const setBySeller = new Map<string, boolean>();
  const subscriber = new Map<string, number>();
  let unknownPayments = 0;
  let firstStored = Infinity;
  const total = sum("");
  const refunds = sum("");
  const months = labels.map(newMonth);
  const channels = new Map<string, Sum>();
  const sources = new Map<string, Map<string, Sum>>();
  const campaigns = new Map<string, Sum>();
  const evidence = new Map<Evidence, Sum>();
  const providers = new Map<string, { provider: string; currency: string; found: number; anonymous: boolean; months: MonthSum[] }>();
  const traced = { linked: 0, deleted: 0, unlinked: 0, before_openrev: 0, outside_website: 0, set_by_hand: 0, not_checked: 0, at: 0, ofChecked: 0 };

  const attr = attributionColumn(site);
  let last = { ts: -1, id: "" };
  for (;;) {
    const rows = await db.all<PaymentLine>(
      `SELECT p.id, p.ts, p.type, p.provider, p.currency, p.amount, p.revenue, p.customer_id, p.email, p.subscription_id, p.visitor_id, p.match_reason, CASE WHEN ${SET_BY_HAND} THEN 1 ELSE 0 END AS by_hand, p.received_via, p.checked_at, p.checked_as,
              p.${attr} AS sid, s.channel, s.source, s.utm_campaign AS campaign
       FROM payments p LEFT JOIN sessions s ON s.id = p.${attr}
       WHERE p.site_id = ? AND p.ts < ? AND (p.ts > ? OR (p.ts = ? AND p.id > ?))
       ORDER BY p.ts, p.id LIMIT ${PAGE}`,
      [site.id, to, last.ts, last.ts, last.id],
    );
    for (const p of rows) {
      const ts = Number(p.ts);
      const revenue = Number(p.revenue);
      const refund = p.type === "refund";
      const who = customers.of(p);
      const byHand = Number(p.by_hand) === 1;
      if (p.sid && p.channel && !byHand) channelOf.set(p.sid, p.channel);
      // A subscription belongs to what brought its first charge.
      if (p.subscription_id && !refund && revenue > 0) {
        const key = `${p.provider}:${p.subscription_id}`;
        if (!setBySeller.has(key)) setBySeller.set(key, byHand);
      }
      if (who !== null && p.subscription_id) subscriber.set(`${p.provider}:${p.subscription_id}`, who);
      if (!refund && who !== null && !firstPaid.has(who)) firstPaid.set(who, ts);
      firstStored = Math.min(firstStored, ts);
      const way = `${p.provider} ${p.currency}`;
      if (ts < from || leaveOut.has(way)) continue;
      const kind = evidenceOf(p);
      const line: Sum = {
        name: "",
        revenue,
        payments: refund ? 0 : 1,
        paid: refund ? 0 : revenue,
        checked: !refund && kind === "checked" ? revenue : 0,
        who: new Set(who === null ? [] : [who]),
      };
      const channel = byHand ? SET_BY_SELLER : (p.channel ?? UNLINKED);
      join(total, line);
      const m = months[monthOf(ts)];
      join(m, line);
      join(entry(m.channels, channel, () => sum(channel)), line);
      join(entry(channels, channel, () => sum(channel)), line);
      if (who !== null) spent.set(who, (spent.get(who) ?? 0) + revenue);
      else if (!refund) unknownPayments++;
      if (p.channel || byHand) {
        const source = byHand ? SET_BY_SELLER : p.source || "Direct or unknown";
        join(entry(entry(sources, channel, () => new Map()), source, () => sum(source)), line);
      }
      const campaign = byHand ? SET_BY_SELLER : p.campaign || "No campaign";
      join(entry(campaigns, campaign, () => sum(campaign)), line);

      const pr = entry(providers, way, () => ({ provider: p.provider, currency: p.currency, found: 0, anonymous: false, months: labels.map(newMonth) }));
      // Money in the provider's own currency, and in the report's for when it's put together with others.
      join(pr.months[monthOf(ts)], { ...line, revenue: Number(p.amount) });
      join(entry(pr.months[monthOf(ts)].channels, IN_REPORT_CURRENCY, () => sum(IN_REPORT_CURRENCY)), line);
      if (foundAgain(p)) pr.found++;
      if (who === null) pr.anonymous = true;
      if (refund) {
        join(refunds, { ...line, revenue: -revenue, payments: 1 });
        continue;
      }
      join(entry(evidence, kind, () => sum(kind)), line);
      traced[byHand ? "set_by_hand" : p.channel ? "linked" : p.sid ? "deleted" : (leftOut(p.match_reason) ?? "unlinked")] += revenue;
      if (p.channel && !byHand && kind === "checked") {
        traced.ofChecked += revenue;
        if (p.checked_as === "link") traced.at += revenue;
      }
    }
    if (rows.length < PAGE) break;
    last = { ts: Number(rows[rows.length - 1].ts), id: rows[rows.length - 1].id };
  }

  const settle = (s: Sum) => customers.settle(s.who);
  [total, refunds, ...channels.values(), ...campaigns.values()].forEach(settle);
  for (const bySource of sources.values()) bySource.forEach(settle);
  for (const m of [...months, ...[...providers.values()].flatMap((p) => p.months)]) {
    settle(m);
    m.channels.forEach(settle);
  }

  // Whoever knows the total and the other providers' amounts knows this one's. So no provider is there with fewer
  // customers than that: small ones are put together, and left out of the whole report when they're too few even so.
  const customersOf = (p: { months: MonthSum[] }) => new Set(p.months.flatMap((m) => [...m.who]));
  const smallWays = [...providers].filter(([, p]) => customersOf(p).size < MIN_CUSTOMERS);
  const smallTogether = new Set(smallWays.flatMap(([, p]) => [...customersOf(p)]));
  if (smallWays.length && smallTogether.size < MIN_CUSTOMERS && smallWays.length < providers.size)
    return buildReport(rt, site, period, sections, checks, now, new Map(smallWays.map(([way, p]) => [way, p.anonymous ? "anonymous" : "few"])));

  if (total.who.size < MIN_CUSTOMERS)
    throw new ReportError(`A report needs at least ${MIN_CUSTOMERS} paying customers in its period, so that its numbers don't point at one of them. This period has ${total.who.size}.${unknownPayments ? " Payments without a customer id or an email don't tell who paid, and don't count." : ""}`);

  // ---- rows ------------------------------------------------------------------------------------------------------

  // At most 1% of the revenue, as much as the whole percents beside it tell.
  const step = roundStep(total.paid / 2);
  const row = (s: Sum, small = false): RevenueRow => ({
    name: s.name,
    ...(small ? { small: true as const } : {}),
    revenue: Math.round(s.revenue / step) * step,
    share: share(s.revenue, total.revenue),
    customers: s.who.size - (s.who.size % 5),
    checked: tens(s.checked, s.paid),
  });
  const rowsOf = (groups: Iterable<Sum>, opts: Parameters<typeof mergeSmall<Sum>>[2] = {}) => {
    const { shown, small } = mergeSmall([...groups], joinSmall, opts);
    return [...shown.map((s) => row(s)), ...(small ? [row(small, true)] : [])];
  };
  const channelRows = rowsOf(channels.values());
  const shownChannels = channelRows.filter((r) => !r.small && r.name !== UNLINKED).map((r) => r.name);

  const monthGroups = mergeMonths(months, joinMonths);
  const monthStep = roundStep(Math.max(...monthGroups.map((m) => Math.max(m.paid, Math.abs(m.revenue)))));
  const monthRows = monthGroups.map((m): MonthRow => {
    const out: MonthRow = { from: m.from, to: m.to, revenue: Math.round(m.revenue / monthStep) * monthStep, customers: m.who.size, payments: m.payments, checked: tens(m.checked, m.paid) };
    if (!has("channels") || !m.revenue) return out;
    // Only whole percents, and only the channels that have a row for the whole period, so that a small one can't be
    // worked out from the others.
    const { shown, small } = mergeSmall([...m.channels.values()], joinSmall, { hide: (s) => !channelRows.some((r) => !r.small && r.name === s.name) });
    const parts = [...shown, ...(small ? [small] : [])].filter((s) => s.revenue > 0);
    const base = parts.reduce((a, s) => a + s.revenue, 0);
    return { ...out, channels: parts.map((s) => ({ name: s.name, share: share(s.revenue, base) ?? 0 })) };
  });

  const nameOf = (provider: string) => getProvider(provider)?.name ?? (provider === "api" ? "Payments API" : provider);
  const small = new Set(smallWays.map(([way]) => way));
  const large = [...providers].filter(([way]) => !small.has(way)).map(([, p]) => p);
  // One list of months per provider, the small ones as the last list.
  const lists = large.map((p) => p.months);
  if (small.size)
    lists.push(labels.map((label, i) => smallWays.reduce((into, [, p]) => {
      const m = p.months[i].channels.get(IN_REPORT_CURRENCY);
      return m ? join(into, m) : into;
    }, newMonth(label))));
  // Made of the same groups as the months above: groups that overlap could be subtracted from each other.
  const together = mergeMonths(
    monthGroups.map(({ from: a, to: b, who, revenue }) => {
      const parts = lists.map((l) => l.slice(labels.indexOf(a), labels.indexOf(b) + 1).reduce(joinMonths, newMonth(a)));
      return { from: a, to: b, who: new Set(who), revenue: revenue || (parts.some((p) => p.revenue) ? 1 : 0), parts };
    }),
    (into, m) => {
      into.to = m.to;
      for (const w of m.who) into.who.add(w);
      into.parts.forEach((part, i) => joinMonths(part, m.parts[i]));
      return into;
    },
    (m) => m.parts.every((part) => (!part.who.size && !part.revenue) || part.who.size >= MIN_CUSTOMERS),
  );
  const monthsOf = (i: number): ProviderMonths => {
    const own = roundStep(Math.max(...together.map((m) => Math.max(m.parts[i].paid, Math.abs(m.parts[i].revenue)))));
    return {
      total: together.reduce((a, m) => a + m.parts[i].revenue, 0),
      months: together.map((m): ProviderMonth => ({ from: m.from, to: m.to, amount: Math.round(m.parts[i].revenue / own) * own, payments: m.parts[i].payments })),
      rounded_to: own,
    };
  };

  const providerRows = large.map((p, i): ProviderRow => ({ provider: p.provider, name: nameOf(p.provider), currency: p.currency, ...monthsOf(i), found: p.found }));
  providerRows.sort((a, b) => (a.name + a.currency < b.name + b.currency ? -1 : 1));

  const checkRows = checks.map(
    (c): ProviderCheck => ({
      provider: c.provider,
      name: c.name,
      account: c.account ?? null,
      mode: c.mode,
      state: c.blocked ?? (c.done ? "done" : "unfinished"),
      at: c.started ? new Date(c.started).toISOString() : null,
      missing: c.missing,
      missing_refunds: c.missingRefunds,
      different: c.different,
      missing_before: c.missingBefore,
      not_found: c.notFound,
      filtered: c.filtered,
    }),
  );
  const wayText = (way: string) => `${nameOf(way.slice(0, way.lastIndexOf(" ")))} · ${way.slice(way.lastIndexOf(" ") + 1)}`;

  // Under every index a customer had before their payments turned out to belong together.
  const firstPaidBy = new Map<number, number>();
  for (const [i, ts] of firstPaid) firstPaidBy.set(customers.root(i), Math.min(ts, firstPaidBy.get(customers.root(i)) ?? Infinity));
  const spentBy = new Map<number, number>();
  for (const [i, v] of spent) spentBy.set(customers.root(i), (spentBy.get(customers.root(i)) ?? 0) + v);

  const report: SellerReport = {
    format: 1,
    site: { name: site.name, domain: site.domain },
    currency: site.currency,
    timezone: tz,
    period: { ...period, partial },
    made_at: new Date(now).toISOString(),
    openrev: VERSION,
    sections: REPORT_SECTIONS.filter(has),
    left_out: REPORT_SECTIONS.filter((s) => !has(s)),
    attribution: site.settings.attribution ?? "last_non_direct",
    total: {
      revenue: total.revenue,
      payments: total.payments,
      customers: total.who.size,
      unknown_payments: unknownPayments,
      new_customers: [...total.who].filter((w) => (firstPaidBy.get(w) ?? 0) >= from).length,
    },
    stored_since: formatLocalDate(tz, firstStored).slice(0, 7),
    rounded_to: step,
    months: monthRows,
    months_rounded_to: monthStep,
    counts_tests: !!site.settings.countTestPayments,
    maybe_tests: maybeTests,
    evidence: EVIDENCE.filter((k) => evidence.has(k)).map((kind) => ({ kind, share: share(evidence.get(kind)!.paid, total.paid) ?? 0 })),
    providers: providerRows,
    checks: checkRows,
    small_providers: small.size ? { names: [...small].map(wayText).sort(), ...monthsOf(large.length) } : null,
    left_out_providers: [...leaveOut].map(([way, reason]) => ({ name: wayText(way), reason })).sort((a, b) => (a.name < b.name ? -1 : 1)),
    traced: {
      linked: share(traced.linked, total.paid),
      deleted: share(traced.deleted, total.paid),
      unlinked: share(traced.unlinked, total.paid),
      before: share(traced.before_openrev, total.paid),
      elsewhere: share(traced.outside_website, total.paid),
      by_hand: share(traced.set_by_hand, total.paid),
      not_checked: share(traced.not_checked, total.paid),
      of_traceable: traced.not_checked ? null : share(traced.linked, traced.linked + traced.deleted + traced.unlinked),
      at_provider: share(traced.at, traced.ofChecked),
    },
  };

  // ---- the parts the owner picked ----------------------------------------------------------------------------------

  if (has("channels")) report.channels = channelRows;
  if (has("sources")) {
    // Within each channel, so that a channel's total and its sources never leave a few customers over.
    const all = shownChannels.flatMap((channel) => {
      const { shown, small } = mergeSmall([...sources.get(channel)!.values()], joinSmall, { limit: MAX_SOURCES, hide: (s) => namesSomeone(s.name) });
      return [...shown.map((s) => ({ ...row(s), channel })), ...(small ? [{ ...row(small, true), channel }] : [])];
    });
    report.sources = all;
  }
  if (has("campaigns")) report.campaigns = rowsOf(campaigns.values(), { limit: MAX_CAMPAIGNS, hide: (s) => namesSomeone(s.name) });

  if (has("customers")) {
    const fewRefunds = refunds.payments > 0 && refunds.who.size < MIN_CUSTOMERS;
    const biggest = [...channels.values()].filter((s) => isMeasured(s.name)).sort((a, b) => b.revenue - a.revenue)[0];
    const amounts = [...spentBy.values()].sort((a, b) => b - a);
    const top = (n: number) => share(amounts.slice(0, n).reduce((a, v) => a + v, 0), total.revenue);
    report.customers = {
      refunds: fewRefunds ? null : refunds.revenue,
      refund_share: fewRefunds ? null : share(refunds.revenue, total.paid),
      refund_payments: fewRefunds ? null : refunds.payments,
      biggest_channel: biggest ? { name: shownChannels.includes(biggest.name) ? biggest.name : null, share: share(biggest.revenue, total.revenue) } : null,
      biggest: top(1),
      top5: top(5),
      top10: top(10),
    };
  }

  const range: ResolvedRange = {
    period: "custom",
    from,
    to,
    interval: "month",
    previous: { from, to: from },
    fromDate: formatLocalDate(tz, from),
    toDate: formatLocalDate(tz, to - 1),
  };
  const q: StatsQuery = { site, range, filters: [], revenue: false };

  if (has("mrr") || has("retention")) {
    const subs = await loadSubscriptions(db, q, now, new Set(leaveOut.keys()));
    const customer = (s: Subscription) => (subscriber.has(s.key) ? customers.root(subscriber.get(s.key)!) : null);
    if (has("mrr")) report.mrr = mrrSection(subs, starts, labels, from, to, partial, customer);
    if (has("retention")) report.retention = retention(subs, (s) => (setBySeller.get(s.key) ? SET_BY_SELLER : (s.session && channelOf.get(s.session)) || UNLINKED), to, customer);
  }

  if (has("traffic")) {
    const [series, own, byChannel, firstDay] = await Promise.all([
      timeseries(db, q, "month"),
      timeseries(db, { ...q, imported: false }, "month"),
      breakdown(db, q, "channel", { limit: 50 }),
      firstDataTimestamp(db, site.id, { payments: false }),
    ]);
    const visits = (rows: { sessions: number }[]) => rows.reduce((n, r) => n + r.sessions, 0);
    // Months before the first visit have no numbers rather than 0: the script wasn't there, or the visits were deleted.
    const first = series.findIndex((p) => p.sessions > 0 || p.pageviews > 0);
    report.traffic = {
      since: first > 0 ? series[first].date.slice(0, 7) : null,
      since_day: first >= 0 && firstDay !== null && firstDay >= from + 86_400_000 ? formatLocalDate(tz, firstDay) : null,
      months: (first < 0 ? [] : series.slice(first)).map((p) => ({ month: p.date.slice(0, 7), visitors: p.visitors, visits: p.sessions, pageviews: p.pageviews })),
      channels: byChannel.filter((r) => r.visitors > 0).map((r) => ({ name: r.value || "Direct", visitors: r.visitors })),
      imported: share(visits(series) - visits(own), visits(series)),
      ...rangeNotes(q),
    };
  }
  return report;
}

/** MRR at each month's end, and its changes added up month by month: a subscriber won and lost again counts as both. */
export function mrrSection(subs: Subscription[], starts: number[], labels: string[], from: number, to: number, partial: boolean, customer: (s: Subscription) => number | null): MrrSection | null {
  if (!subs.length) return null;
  const changes = new Map<MrrChange, Group>();
  const months: MrrSection["months"] = [];
  let highest = 0;
  let newSubscribers = 0;
  let lost = 0;
  let atRisk = 0;
  let left = 0;
  starts.forEach((start, i) => {
    const a = Math.max(start, from) - 1;
    const b = (starts[i + 1] ?? to) - 1;
    let mrr = 0;
    let count = 0;
    const paying = new Set<number>();
    // A month that isn't over has had less time to lose anyone.
    const full = !partial || i < starts.length - 1;
    subs.forEach((s) => {
      const who = customer(s);
      const before = mrrAt(s, a);
      const after = mrrAt(s, b);
      mrr += after;
      if (after) {
        count++;
        if (who !== null) paying.add(who);
      }
      if (before && full) atRisk++;
      // Won and lost within the month: neither of its ends shows it.
      const passing = !before && !after && s.firstTs > a && s.firstTs <= b;
      if (passing) {
        newSubscribers++;
        lost++;
      }
      if (before === after) return;
      const kind: MrrChange = !before ? (s.firstTs > a ? "new" : "returned") : !after ? "lost" : after > before ? "upgrades" : "downgrades";
      if (kind === "new") newSubscribers++;
      if (kind === "lost") {
        lost++;
        if (full) left++;
      }
      const g = entry<MrrChange, Group>(changes, kind, () => ({ name: kind, revenue: 0, who: new Set() }));
      g.revenue += after - before;
      if (who !== null) g.who.add(who);
    });
    highest = Math.max(highest, mrr);
    months.push({ month: labels[i], mrr: count === 0 ? 0 : paying.size < MIN_CUSTOMERS ? null : mrr, subscribers: count });
  });
  const { shown, small } = mergeSmall([...changes.values()], (into, g) => {
    const out = into ?? { name: "small", revenue: 0, who: new Set<number>() };
    out.revenue += g.revenue;
    for (const w of g.who) out.who.add(w);
    return out;
  });
  const atStart = subs.filter((s) => mrrAt(s, from - 1) > 0);
  // The changes add up to the difference between the start and the end: when one of those rests on a few customers,
  // they would tell what these pay.
  const few = (list: Subscription[]) => list.length > 0 && new Set(list.map(customer).filter((w) => w !== null)).size < MIN_CUSTOMERS;
  const telling = few(atStart) || few(subs.filter((s) => mrrAt(s, to - 1) > 0));
  const all = telling ? [] : [...shown, ...(small && small.who.size >= MIN_CUSTOMERS ? [small] : [])];
  const step = roundStep(highest);
  const round = (v: number) => Math.round(v / step) * step;
  return {
    rounded_to: step,
    months: months.map((m) => ({ ...m, mrr: m.mrr === null ? null : round(m.mrr) })),
    changes: all.map((g) => ({ kind: g.name as MrrChange | "small", amount: round(g.revenue) })),
    changes_left_out: telling ? changes.size > 0 : !!small && small.who.size < MIN_CUSTOMERS,
    new_subscribers: newSubscribers,
    lost_subscribers: lost,
    monthly_churn: atRisk ? Math.round((1000 * left) / atRisk) / 10 : null,
    still_paying: share(atStart.filter((s) => mrrAt(s, to - 1) > 0).length, atStart.length),
    assumed_monthly: subs.filter((s) => s.assumedInterval && s.firstTs < to).length,
  };
}

/**
 * How many subscriptions went on 3, 6 and 12 months after they started, by the channel that brought them. Asked a week
 * later, when a renewal that comes late is in: before it, the last payment still covers someone who has stopped. Only
 * the ones that started long enough ago count, from the whole history. Groups under MIN_CUSTOMERS are left out.
 */
export function retention(subs: Subscription[], channelOf: (s: Subscription) => string, to: number, customer: (s: Subscription) => number | null): NonNullable<SellerReport["retention"]> {
  const groups = new Map<string, Subscription[]>([["All subscriptions", subs.filter((s) => s.firstTs < to)]]);
  for (const s of groups.get("All subscriptions")!) entry(groups, channelOf(s), () => []).push(s);
  const after = (list: Subscription[], months: number) => {
    const asked = (s: Subscription) => s.firstTs + months * MONTH_MS + GRACE_MS;
    const old = list.filter((s) => asked(s) < to);
    if (new Set(old.map(customer).filter((w) => w !== null)).size < MIN_CUSTOMERS) return null;
    return { of: old.length, share: share(old.filter((s) => mrrAt(s, asked(s)) > 0).length, old.length) ?? 0 };
  };
  return [...groups]
    .sort((a, b) => b[1].length - a[1].length)
    .map(([name, list]) => ({ name, after: { "3": after(list, 3), "6": after(list, 6), "12": after(list, 12) } }))
    .filter((r) => r.after["3"]);
}
