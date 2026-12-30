import { nameText } from "./plain";

/**
 * Why a week was better or worse than the one before, in at most three sentences. Fixed rules over the dashboard's own
 * numbers: docs/features/alerts.md has them in words. A sentence says what changed and by how much, never what caused it:
 * OpenRev knows which source the money came from, not why people came.
 */

/** One value of a dimension in one of the two weeks. Amounts are in minor units of the website's currency. */
export interface Part {
  revenue: number;
  /** Sales and renewals. Refunds aren't counted, but they are in `revenue`. */
  payments: number;
  /** Visitors who bought for the first time, as in the dashboard's tables. */
  customers: number;
  /** Payments whose source someone set by hand. */
  byHand: number;
}
export interface Group {
  value: string;
  cur: Part;
  prev: Part;
  /** Only its ads, or only its visits that weren't from ads. Left out: both, or a source without ads. */
  only?: "ads" | "unpaid";
}
/** Payments of one kind in one of the weeks: what they brought (below zero for refunds) and the biggest of them. */
export interface Kind {
  type: "new" | "renewal" | "refund";
  cur: { revenue: number; count: number; biggest: number };
  prev: { revenue: number; count: number; biggest: number };
}

export interface MoneyWeeks {
  kinds: Kind[];
  sources: Group[];
  /** The same, with each source's ads and other visits apart: they can have one name, as ChatGPT and Google do. */
  parts: Group[];
  countries: Group[];
  /** By the page the credited visit started on. */
  pages: Group[];
  /** "known": there were sales before both weeks. "previous" and "current": the first one ever is in that week. */
  firstSale: "known" | "previous" | "current" | "never";
  /** Some amounts are still in the currency the website had before. */
  converting: boolean;
  /** The visits of a part of the two weeks aren't there: before the script was, or deleted since. */
  beforeScript: boolean;
}
export interface VisitorWeeks {
  cur: number;
  prev: number;
  /** Counted from daily totals, so the dashboard calls them an estimate. */
  estimated: boolean;
  /** Why the two weeks can't be compared, if they can't. */
  unknown: "no_week_before" | "imported" | null;
}
/** Visitors per source in both weeks. */
export interface SourceVisitors {
  value: string;
  cur: number;
  prev: number;
}
/** A source's revenue in the weeks before, the latest first. */
export interface PastWeek {
  /** As in "October 5". */
  label: string;
  revenue: number;
}

export interface Why {
  sentences: string[];
  /** The main fact, for a subject line: "revenue fell $420 to $1,930". "last week" follows it, unless it's in there. */
  fact: string;
}

/** The value the reports give payments without a visit. */
export const NO_SOURCE = "__unattributed__";

/** Less than this, compared with the week before, is no change worth explaining. */
const QUIET = 0.1;
/** What one value has to make up of the change before it's named. */
const MOST = 0.6;
/** What the others together have to make up of it before it counts that they changed too. */
const SOME = 0.05;
/** Sales in both weeks together, under which nothing can be told from them. */
const MIN_SALES = 10;
/** The same for visitors. */
const MIN_VISITORS = 50;
/** How much bigger than the others a sale has to be to be told apart. */
const BIG = 3;
/** Weeks since a source did as well, before that's worth saying. */
const LONG_AGO = 5;

const count = (n: number, one: string, many = `${one}s`) => `${n.toLocaleString("en-US")} ${n === 1 ? one : many}`;
const isDirect = (value: string) => value === "" || value === "Direct";
const sourceName = (value: string) => (isDirect(value) ? "Direct visits" : nameText(value));
/** "ChatGPT", "ChatGPT ads" or "Unpaid visits from ChatGPT". An ad's click without a referrer or a utm_source is Direct too. */
const groupName = (g: Group) => {
  const name = sourceName(g.value);
  if (isDirect(g.value)) return g.only === "ads" ? "Ads without a source name" : name;
  return g.only === "ads" ? `${name} ads` : g.only === "unpaid" ? `Unpaid visits from ${name}` : name;
};
/** The sources, with ads apart from the rest where a source has ads. A name like "fb_ads" says it all, also without a paid utm_medium. */
const apart = (w: MoneyWeeks) => w.sources.flatMap((s) => {
  if (/(^|[^a-z])ads?$/i.test(s.value)) return [s];
  const parts = w.parts.filter((p) => p.value === s.value);
  return parts.some((p) => p.only === "ads") ? parts : [s];
});
/** As a part of what there was. Without anything before, any change is beyond measure. */
const relative = (delta: number, before: number) => (delta === 0 ? 0 : before > 0 ? Math.abs(delta) / before : Infinity);

type Mover<T> = { how: "one" | "like_others" | "spread"; top: T };

/**
 * Which part made up most of a change, if one did. Not when the others changed about as much in proportion: the biggest
 * source also has the biggest part of a change that every source shares.
 */
function mover<T>(parts: T[], cur: (p: T) => number, prev: (p: T) => number): Mover<T> | null {
  const total = parts.reduce((n, p) => n + cur(p) - prev(p), 0);
  const sign = Math.sign(total);
  if (!sign) return null;
  const by = (p: T) => (cur(p) - prev(p)) * sign;
  const same = parts.filter((p) => by(p) > 0).sort((a, b) => by(b) - by(a));
  const top = same[0];
  if (!top) return null;
  const moved = same.reduce((n, p) => n + by(p), 0);
  if (by(top) < MOST * Math.abs(total) || by(top) < MOST * moved) return { how: "spread", top };
  const rest = total * sign - by(top);
  const restBefore = parts.reduce((n, p) => n + prev(p), 0) - prev(top);
  if (rest >= SOME * Math.abs(total) && relative(rest, restBefore) >= relative(by(top), prev(top)) / 2) return { how: "like_others", top };
  return { how: "one", top };
}

const sum = (list: number[]) => list.reduce((a, b) => a + b, 0);
/** Enough sales behind a change of one source, country or page to say something about it. */
const enough = (g: Group) => {
  const d = Math.abs(g.cur.payments - g.prev.payments);
  const all = g.cur.payments + g.prev.payments;
  return all >= MIN_SALES || (d >= 3 && d >= Math.sqrt(all) && Math.sign(g.cur.payments - g.prev.payments) === Math.sign(change(g)));
};
const change = (g: Group) => g.cur.revenue - g.prev.revenue;
/** Revenue without a source changed the other way by at least half as much: sales that lost or found their source look like a source that changed. */
function foundAgain(w: MoneyWeeks, g: Group): boolean {
  const none = w.sources.find((x) => x.value === NO_SOURCE);
  return !!none && none !== g && Math.sign(change(none)) === -Math.sign(change(g)) && Math.abs(change(none)) >= Math.abs(change(g)) / 2;
}
const byHand = (g: Group) => g.cur.byHand > 0 || g.prev.byHand > 0;

/** A change of the revenue of one source, with the customers when they changed the same way. */
function sourceSentence(g: Group, money: (minor: number) => string): string {
  const d = change(g);
  const more = d > 0 ? "more" : "less";
  if (g.value === NO_SOURCE) return `Revenue without a known source ${d > 0 ? "rose" : "fell"} by ${money(Math.abs(d))} to ${money(g.cur.revenue)}.`;
  const customers = g.cur.customers - g.prev.customers;
  if (Math.abs(customers) >= 2 && Math.sign(customers) === Math.sign(d))
    return `${groupName(g)} brought ${count(Math.abs(customers), `${customers > 0 ? "more" : "fewer"} customer`)} and ${money(Math.abs(d))} ${more} revenue.`;
  return `${groupName(g)} brought in ${money(Math.abs(d))} ${more}: ${money(g.cur.revenue)}, after ${money(g.prev.revenue)}.`;
}

/** The source to look up the weeks before of: the one that rose the most. */
export function risingSource(w: MoneyWeeks): string | null {
  if (w.converting || w.firstSale !== "known" || w.beforeScript) return null;
  const up = w.sources
    .filter((g) => g.value !== NO_SOURCE && g.value !== "" && g.value !== "Direct" && !byHand(g) && g.cur.payments >= 3 && change(g) > 0)
    .sort((a, b) => change(b) - change(a));
  return up[0] && !foundAgain(w, up[0]) ? up[0].value : null;
}

/** "Newsletter brought in $600, the most since the week of October 5." Null when it did as well lately, or too little is known. `told`: the sentence before has the amount. */
function bestWeek(source: string, revenue: number, past: PastWeek[], money: (minor: number) => string, told = false): string | null {
  const say = (when: string) => (told ? `That was the best week for ${sourceName(source)} ${when}.` : `${sourceName(source)} brought in ${money(revenue)}, the most ${when}.`);
  const at = past.findIndex((w) => w.revenue >= revenue);
  // `past` begins with the week before.
  if (at >= 0) return at + 1 >= LONG_AGO ? say(`since the week of ${past[at].label}`) : null;
  // Of weeks it brought something in: a new source has no record to beat.
  if (past.filter((w) => w.revenue > 0).length < LONG_AGO - 1) return null;
  return say(`in ${past.length + 1} weeks`);
}

/** The one payment that made the difference, when there is one: a sale, a renewal or a refund far bigger than the others. */
function onePayment(kinds: Kind[], delta: number, money: (minor: number) => string): string | null {
  const all = kinds.flatMap((k) =>
    (["cur", "prev"] as const).map((week) => ({ type: k.type, week, size: k[week].biggest, effect: k[week].biggest * (k.type === "refund" ? -1 : 1) * (week === "cur" ? 1 : -1) })),
  );
  const top = all.filter((p) => p.size > 0 && Math.sign(p.effect) === Math.sign(delta)).sort((a, b) => b.size - a.size)[0];
  if (!top || top.size < MOST * Math.abs(delta)) return null;
  const others = sum(kinds.map((k) => k.cur.count + k.prev.count)) - 1;
  const gross = sum(kinds.map((k) => Math.abs(k.cur.revenue) + Math.abs(k.prev.revenue))) - top.size;
  if (others < 1 || top.size < (BIG * gross) / others) return null;
  const what = `one ${top.type === "new" ? "sale" : top.type} of ${money(top.size)}`;
  const without = delta - top.effect;
  if (without !== 0 && Math.sign(without) !== Math.sign(delta)) {
    const instead = `revenue would have ${without > 0 ? "risen" : "fallen"} by ${money(Math.abs(without))}`;
    return top.week === "cur" ? `Without ${what}, ${instead}.` : `The week before had ${what}. Without it, ${instead}.`;
  }
  return top.week === "cur" ? `${what[0].toUpperCase()}${what.slice(1)} made up most of that.` : `The week before had ${what}, which made up most of the difference.`;
}

/** Which source, country or page the change came from, as far as that can be told. */
function whereFrom(w: MoneyWeeks, delta: number, money: (minor: number) => string): { text: string; source?: Group } | null {
  if (w.beforeScript) return { text: "OpenRev doesn't have the visits of both whole weeks, so it can't tell which source changed." };
  const revenue = (week: "cur" | "prev") => (g: Group) => g[week].revenue;
  let found = mover(w.sources, revenue("cur"), revenue("prev"));
  // One source: was it its ads, or the rest of it? None: a source's ads and other visits can have changed in opposite ways.
  // Either has to make up most of the whole change, not only of its source's.
  const part = mover(apart(w), revenue("cur"), revenue("prev"));
  if (part?.how === "one" && (found?.how !== "one" || part.top.value === found.top.value)) found = part;
  const top = found?.top;
  if (top && foundAgain(w, top)) return { text: `${delta < 0 ? "More" : "Less"} revenue than the week before has no known source, so OpenRev can't tell which source changed.` };
  const named = found?.how === "one" && !byHand(found.top) ? found.top : null;
  if (named && enough(named)) return { text: sourceSentence(named, money), source: named };
  if (named) return { text: `${named.value === NO_SOURCE ? "Revenue without a known source" : groupName(named)} made up most of that, but had too few sales to mean much.`, source: named };
  for (const [groups, of] of [
    [w.countries, (v: string) => `visitors in ${regionName(v)}`],
    [w.pages, (v: string) => `visits that started on ${nameText(v)}`],
  ] as const) {
    const m = mover(groups, revenue("cur"), revenue("prev"));
    // With a single country, that it's this one says nothing.
    if (m?.how !== "one" || !m.top.value || m.top.value === NO_SOURCE || byHand(m.top) || !enough(m.top) || groups.length < 2) continue;
    const d = change(m.top);
    return { text: `Revenue from ${of(m.top.value)} ${d > 0 ? "rose" : "fell"} by ${money(Math.abs(d))} to ${money(m.top.cur.revenue)}.` };
  }
  if (found?.how === "like_others") return { text: `The rest ${delta > 0 ? "rose" : "fell"} too, so no single source stands out.` };
  // A source someone set by hand isn't one OpenRev found: it says nothing about it.
  if (found?.how === "spread" && !byHand(found.top)) return { text: `No single source stands out: the change is spread over several.` };
  return null;
}

let regions: Intl.DisplayNames | null = null;
function regionName(code: string): string {
  try {
    regions ??= new Intl.DisplayNames(["en"], { type: "region" });
    const name = regions.of(code) ?? code;
    return /^(United|Netherlands|Philippines|Bahamas|Maldives)/.test(name) ? `the ${name}` : nameText(name);
  } catch {
    return nameText(code);
  }
}

/** Whether the visitors of two weeks differ by more than chance and the usual ups and downs. */
const visitorsMoved = (cur: number, prev: number) => Math.abs(cur - prev) >= Math.max(10, 2 * Math.sqrt(cur + prev)) && relative(cur - prev, prev) >= QUIET;

function visitorSentence(v: VisitorWeeks): string {
  const about = v.estimated ? "about " : "";
  if (!visitorsMoved(v.cur, v.prev))
    return `${relative(v.cur - v.prev, v.prev) < QUIET ? "Visitors stayed about the same" : "Visitors"}: ${v.cur.toLocaleString("en-US")}, after ${v.prev.toLocaleString("en-US")}.`;
  return `Visitors ${v.cur > v.prev ? "rose" : "fell"} by ${about}${Math.abs(v.cur - v.prev).toLocaleString("en-US")} to ${v.cur.toLocaleString("en-US")}.`;
}

/** The week by its visitors only: for people who may not see revenue, and websites that never sold anything. It says nothing about sales. */
export function whyVisitors(v: VisitorWeeks, sources: SourceVisitors[]): Why {
  const had = `${v.estimated ? "about " : ""}${count(v.cur, "visitor")}`;
  const Had = had[0].toUpperCase() + had.slice(1);
  if (v.unknown === "imported") return { sentences: [`${Had} last week.`, "One of the two weeks has imported visits, so they can't be compared."], fact: had };
  if (v.unknown) return { sentences: [`${Had} last week.`, "OpenRev doesn't have the whole week before, so there's nothing to compare it with."], fact: had };
  if (!v.cur && !v.prev) return { sentences: ["No visitors last week, nor the week before."], fact: "no visitors" };
  if (v.cur + v.prev < MIN_VISITORS) return { sentences: [`${Had} last week, after ${v.prev.toLocaleString("en-US")}. Too few to tell what changed.`], fact: had };
  if (!visitorsMoved(v.cur, v.prev) && relative(v.cur - v.prev, v.prev) >= QUIET)
    return { sentences: [`${Had} last week, after ${v.prev.toLocaleString("en-US")}. With so few, that can be chance.`], fact: had };
  if (!visitorsMoved(v.cur, v.prev)) return { sentences: [`Nothing much changed: ${had}, after ${v.prev.toLocaleString("en-US")} the week before.`], fact: `${had} last week, about the same` };
  const d = v.cur - v.prev;
  const sentences = [visitorSentence(v)];
  const found = mover(sources, (s) => s.cur, (s) => s.prev);
  const say = (s: SourceVisitors) =>
    `${s.value === "" || s.value === "Direct" ? "Direct visits" : nameText(s.value)} brought ${Math.abs(s.cur - s.prev).toLocaleString("en-US")} ${s.cur > s.prev ? "more" : "fewer"}: ${s.cur.toLocaleString("en-US")}, after ${s.prev.toLocaleString("en-US")}.`;
  if (found?.how === "one" && visitorsMoved(found.top.cur, found.top.prev)) sentences.push(say(found.top));
  else if (found?.how === "like_others") sentences.push(`The rest ${d > 0 ? "rose" : "fell"} too, so no single source stands out.`);
  else if (found?.how === "spread") sentences.push("No single source stands out: the change is spread over several.");
  const other = sources
    .filter((s) => Math.sign(s.cur - s.prev) === -Math.sign(d) && Math.abs(s.cur - s.prev) >= Math.abs(d) / 2 && visitorsMoved(s.cur, s.prev))
    .sort((a, b) => Math.abs(b.cur - b.prev) - Math.abs(a.cur - a.prev))[0];
  if (other) sentences.push(say(other));
  return { sentences, fact: `visitors ${d > 0 ? "rose" : "fell"} by ${v.estimated ? "about " : ""}${Math.abs(d).toLocaleString("en-US")} to ${v.cur.toLocaleString("en-US")}` };
}

/** The week by its revenue. `past`: the weeks before of `risingSource`, if they were looked up. */
export function whyRevenue(w: MoneyWeeks, v: VisitorWeeks, money: (minor: number) => string, past: PastWeek[] = []): Why {
  const of = (week: "cur" | "prev", what: "revenue" | "count") => sum(w.kinds.filter((k) => what === "revenue" || k.type !== "refund").map((k) => k[week][what]));
  const [cur, prev, sales, salesBefore] = [of("cur", "revenue"), of("prev", "revenue"), of("cur", "count"), of("prev", "count")];
  const refunds = -(w.kinds.find((k) => k.type === "refund")?.cur.revenue ?? 0);
  const visitors = v.unknown || v.cur + v.prev < MIN_VISITORS ? [] : [visitorSentence(v)];
  const movedVisitors = visitorsMoved(v.cur, v.prev) ? visitors : [];
  if (w.converting) return { sentences: ["OpenRev is still converting older payments to your website's new currency, so it can't compare the two weeks yet."], fact: "your week in numbers" };
  const refunded = refunds > 0 ? [`Refunds came to ${money(refunds)}.`] : [];
  if (!sales && !salesBefore) return { sentences: ["No sales last week, nor the week before.", ...refunded, ...visitors], fact: "no sales" };
  if (w.firstSale === "current") return { sentences: [`These are the first sales OpenRev knows of: ${money(cur)} from ${count(sales, "payment")}.`], fact: `your first sales, ${money(cur)}` };
  const was = `${money(cur)} from ${count(sales, "payment")}`;
  if (w.firstSale === "previous") return { sentences: [sales ? `Revenue was ${was}.` : "No sales last week.", ...(sales ? [] : refunded), "The first sales OpenRev knows of are from the week before, so it's too early to compare."], fact: sales ? `${money(cur)} in revenue` : "no sales" };
  if (sales + salesBefore < MIN_SALES)
    return {
      sentences: [sales ? `Revenue was ${was}, after ${money(prev)} from ${count(salesBefore, "payment")} the week before.` : `No sales last week, after ${count(salesBefore, "payment")} the week before.`, ...(sales ? [] : refunded), "Too few sales to tell what changed."],
      fact: sales ? `${money(cur)} in revenue last week, too few sales to compare` : "no sales",
    };

  const delta = cur - prev;
  const sentences: string[] = [];
  const rising = risingSource(w);
  const best = (told = false) => (rising === null || !past.length ? null : bestWeek(rising, w.sources.find((g) => g.value === rising)!.cur.revenue, past, money, told));
  if (relative(delta, prev) < QUIET) {
    sentences.push(delta ? `Nothing much changed: ${money(cur)} in revenue, after ${money(prev)} the week before.` : `Nothing much changed: ${money(cur)} in revenue, the same as the week before.`);
    // The same total can hide two sources that changed a lot.
    const big = w.beforeScript ? [] : apart(w).filter((g) => g.value !== NO_SOURCE && !byHand(g) && !foundAgain(w, g) && enough(g) && Math.abs(change(g)) >= 0.2 * prev).sort((a, b) => change(b) - change(a));
    const [up, down] = [big[0], big[big.length - 1]];
    const inside = (g: Group) => groupName(g).replace(/^(D(?=irect visits$)|U(?=npaid visits from )|A(?=ds without a source name$))/, (c) => c.toLowerCase());
    if (up && change(up) > 0 && change(down) < 0) sentences.push(`But ${inside(down)} brought in ${money(-change(down))} less, and ${inside(up)} ${money(change(up))} more.`);
    const record = best();
    if (record) sentences.push(record);
    sentences.push(...movedVisitors);
    return { sentences: sentences.slice(0, 3), fact: `revenue about the same last week, ${money(cur)}` };
  }

  const changed = `Revenue ${delta > 0 ? "rose" : "fell"} ${money(Math.abs(delta))} to ${money(cur)}.`;
  sentences.push(sales ? changed : `No sales last week, after ${count(salesBefore, "payment")} and ${money(prev)} the week before.`);
  let named: Group | undefined;
  const one = onePayment(w.kinds, delta, money);
  const kind = mover(w.kinds, (k) => k.cur.revenue, (k) => k.prev.revenue);
  if (!sales) sentences.push(...refunded);
  else if (one) sentences.push(one);
  else if (kind?.how === "one" && kind.top.type !== "new") {
    const { type, cur: now, prev: before } = kind.top;
    sentences.push(`${type === "refund" ? "Refunds" : "Renewals"} made up most of that: ${money(Math.abs(now.revenue))}, after ${before.count ? money(Math.abs(before.revenue)) : "none"}.`);
  } else {
    const from = whereFrom(w, delta, money);
    if (from) sentences.push(from.text);
    named = from?.source;
    // When sales lost their source, what the others did can't be told either.
    const told = !from || named !== undefined;
    const other = told && !w.beforeScript
      ? apart(w)
          .filter((g) => (named?.only || g.value !== named?.value) && g.value !== NO_SOURCE && !byHand(g) && enough(g) && Math.sign(change(g)) === -Math.sign(delta) && Math.abs(change(g)) >= Math.abs(delta) / 2)
          .sort((a, b) => Math.abs(change(b)) - Math.abs(change(a)))[0]
      : undefined;
    const record = told ? best(named?.value === rising && !named?.only) : null;
    if (record) sentences.push(record);
    else if (other) sentences.push(sourceSentence(other, money));
  }
  // `one` can be two sentences.
  const said = sum(sentences.map((s) => (s === one && s.includes(". Without") ? 2 : 1)));
  if (said < 3) sentences.push(...visitors);
  return { sentences: sentences.slice(0, 3), fact: sales ? `revenue ${delta > 0 ? "rose" : "fell"} ${money(Math.abs(delta))} to ${money(cur)}` : "no sales" };
}
