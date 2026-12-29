import type { Runtime } from "../context";
import { unlimitedReads, type Database, type SqlValue, type Statement } from "../db/types";
import { convertMinor, currencyDigits, getRates, isValidCurrency, toMinor } from "../lib/currency";
import { costBetween, dayNumber, daysOverlap, isDay, positionOf } from "../lib/cost-days";
import { sha256Hex } from "../lib/crypto";
import { ratesOn } from "../lib/fx-history";
import { adAccounts, adCostsBetween, adNames, adTags, coveringAccount, uncoveredCost } from "./ads";
import { uuid } from "../lib/ids";
import { CHANNELS, classify, type Channel } from "../lib/referrers";
import { formatLocalDate, type ResolvedRange } from "../lib/time";
import type { Site } from "./sites";

/**
 * Marketing costs: what was spent on a channel, source or campaign, on a day, over a period or every month. People type
 * them in or upload a file, and the API and AI assistants can send them.
 *
 * The same cost never counts twice. One that arrives again (the same id, or the same target and days) replaces the
 * first. One for a target that already has a cost on those days isn't saved unless the sender says what to do: the
 * answer names the cost that's in the way.
 */

export type CostOrigin = "manual" | "file" | "api" | "assistant";

export interface CostRow {
  id: string;
  site_id: string;
  cost_key: string;
  external_id: string | null;
  day_from: string;
  day_to: string | null;
  monthly: number;
  amount: number;
  currency: string;
  cost: number;
  cost_currency: string;
  channel: string | null;
  /** 1 when nobody chose the channel: it was taken from the visits. */
  channel_auto: number;
  source: string | null;
  campaign: string | null;
  name: string | null;
  clicks: number | null;
  impressions: number | null;
  origin: CostOrigin;
  created_by: string | null;
  created_at: number;
  updated_at: number;
}

/** Costs in one request to the API or from an assistant. */
export const MAX_COSTS_PER_REQUEST = 500;
/**
 * Costs in an uploaded file. A file goes in one request, so its rows are compared with each other too. That's 715
 * statements to save them (ROWS_PER_INSERT): a Worker invocation may run 1,000.
 */
export const MAX_COSTS_PER_FILE = 5000;
/** Costs a website can have: every report reads the ones in its range. */
export const MAX_COSTS_PER_SITE = 50_000;
const MAX_AMOUNT = 1_000_000_000;
const MAX_DAYS = 3660;
/** The channels money is usually spent on: when a source has visits from several, its cost belongs to these. */
const BOUGHT: readonly Channel[] = ["Paid Search", "Paid Social", "Display", "Affiliate", "Paid Other", "Email", "Referral"];

export class CostError extends Error {}

/** What to do with a cost for a target that already has one on those days. */
export type OnConflict = "skip" | "replace" | "keep";

export interface CostResult {
  /** Position in the request. */
  index: number;
  status: "created" | "updated" | "unchanged" | "conflict" | "error";
  id?: string;
  error?: string;
  /** With `conflict`: the saved cost in the way, or the position of the one in the same request. */
  conflict?: ReturnType<typeof publicCost>;
  conflict_index?: number;
  /** With `conflict`: how many saved costs are in the way, and what they add up to in the website's currency. */
  conflict_count?: number;
  conflict_total?: number;
}

type Draft = Omit<CostRow, "id" | "site_id" | "cost_key" | "cost" | "cost_currency" | "origin" | "created_by" | "created_at" | "updated_at">;

const text = (v: unknown, max: number, field: string): string | null => {
  if (v === undefined || v === null || v === "") return null;
  if (typeof v !== "string" && typeof v !== "number") throw new CostError(`\`${field}\` must be text`);
  return String(v).trim().slice(0, max) || null;
};

const count = (v: unknown, field: string): number | null => {
  if (v === undefined || v === null || v === "") return null;
  const n = typeof v === "number" ? v : typeof v === "string" ? Number(v) : NaN;
  if (!Number.isFinite(n) || n < 0 || n > 1e12) throw new CostError(`\`${field}\` must be a number, zero or more`);
  return Math.round(n);
};

/** Checks one cost as sent by the dashboard, the API or an assistant (amounts in major units, e.g. 29.99). */
export function parseCost(site: Pick<Site, "currency">, input: unknown): Draft {
  if (!input || typeof input !== "object" || Array.isArray(input)) throw new CostError("Each cost must be an object");
  const c = input as Record<string, unknown>;
  // Only a number, or a number as text: Number() would read null, true and [] as 0 or 1.
  const amount = typeof c.amount === "number" ? c.amount : typeof c.amount === "string" && c.amount.trim() ? Number(c.amount) : NaN;
  if (!Number.isFinite(amount) || amount < 0) throw new CostError("`amount` must be a number, zero or more (e.g. 29.99)");
  if (amount > MAX_AMOUNT) throw new CostError("`amount` is too large");
  const currency = String(c.currency || site.currency).toUpperCase();
  if (!isValidCurrency(currency)) throw new CostError("`currency` must be an ISO 4217 code like USD");

  const monthly = c.repeat === "monthly";
  if (c.repeat !== undefined && c.repeat !== null && c.repeat !== "" && c.repeat !== "none" && !monthly) throw new CostError("`repeat` can only be monthly");
  const from = c.from || c.date;
  if (!isDay(from)) throw new CostError("A cost needs a day: `date`, or `from` and `to`, written YYYY-MM-DD");
  const to = c.to || (monthly ? null : from);
  if (to !== null && !isDay(to)) throw new CostError("`to` must be a day written YYYY-MM-DD");
  if (to !== null && to < from) throw new CostError("The last day is before the first");
  if (from < "2000-01-01" || (to ?? from) > "2100-01-01") throw new CostError("The dates must be between 2000 and 2100");
  if (!monthly && dayNumber(to!) - dayNumber(from) > MAX_DAYS) throw new CostError("A cost can cover at most 10 years");

  const channelText = text(c.channel, 100, "channel");
  const channel = channelText ? (CHANNELS.find((x) => x.toLowerCase() === channelText.toLowerCase()) ?? null) : null;
  if (channelText && !channel) throw new CostError(`"${channelText}" isn't a channel. Use one of: ${CHANNELS.join(", ")}`);
  const sourceText = text(c.source, 200, "source");
  // The name visits get for the same utm_source: "google" is Google, "fb" is Facebook.
  const source = sourceText ? classify({ utm: { source: sourceText } }).source : null;
  const campaign = text(c.campaign, 200, "campaign");
  if (!channel && !source && !campaign) throw new CostError("Say what the cost was for: a channel, a source or a campaign");
  return {
    external_id: text(c.id, 200, "id"),
    day_from: from,
    day_to: to,
    monthly: monthly ? 1 : 0,
    amount: toMinor(amount, currency),
    currency,
    channel,
    channel_auto: 0,
    source,
    campaign,
    name: text(c.name, 200, "name"),
    clicks: count(c.clicks, "clicks"),
    impressions: count(c.impressions, "impressions"),
  };
}

const same = (a: string | null, b: string | null) => (a ?? "").toLowerCase() === (b ?? "").toLowerCase();
/** The channel someone chose, not one taken from the visits. */
const chosen = (c: Draft) => (c.channel_auto ? null : c.channel);
const differ = (a: string | null, b: string | null) => a !== null && b !== null && !same(a, b);

/** What makes a cost the same one when it arrives again. Taken before a missing channel is filled in: that can change. */
async function keyOf(d: Draft): Promise<string> {
  if (d.external_id) return `id:${await sha256Hex(d.external_id)}`;
  const target = [d.channel, d.source, d.campaign, d.name].map((x) => (x ?? "").toLowerCase());
  return `for:${await sha256Hex(JSON.stringify([...target, d.day_from, d.day_to ?? "", d.monthly]))}`;
}

/**
 * Whether two costs may be the same money: they share a day, and one is for the other's source or campaign, or for a
 * part of it. Two names say they're different things ("Agency fee", "Ads"), and a cost for a whole channel only stands
 * in the way of another one for the whole channel. A channel nobody chose tells nothing apart.
 */
export function mayBeSame(a: Draft, b: Draft): boolean {
  if (!daysOverlap(a, b)) return false;
  if (differ(chosen(a), chosen(b)) || differ(a.source, b.source) || differ(a.campaign, b.campaign) || differ(a.name, b.name)) return false;
  if (a.source !== null && b.source !== null) return true;
  if (a.campaign !== null && b.campaign !== null) return true;
  const wholeChannel = (c: Draft) => c.source === null && c.campaign === null;
  return wholeChannel(a) && wholeChannel(b);
}

/**
 * Fills in the channel of costs that only name a source or campaign, from the last 30 days of visits: the channel most
 * of them came from, among those people pay for. A search engine, a social network or ChatGPT without paid visits still
 * means ads.
 */
async function fillChannels(db: Database, site: Site, drafts: Draft[], now: number): Promise<void> {
  const open = drafts.filter((d) => !d.channel);
  if (!open.length) return;
  const seen = await db.all<{ channel: Channel; source: string | null; campaign: string | null; n: number }>(
    `SELECT channel, source, utm_campaign AS campaign, COUNT(*) AS n FROM sessions
     WHERE site_id = ? AND started_at > ? AND channel NOT IN ('Direct', 'Organic Search') GROUP BY channel, source, utm_campaign ORDER BY n DESC LIMIT 5000`,
    [site.id, now - 30 * 86_400_000],
  );
  const done = new Map<string, string | null>();
  for (const d of open) {
    const k = JSON.stringify([d.source, d.campaign].map((x) => x?.toLowerCase() ?? null));
    let channel = done.get(k);
    if (channel === undefined) {
      const votes = new Map<Channel, number>();
      const vote = (byCampaign: boolean) => {
        for (const s of seen) {
          if (d.source && !same(d.source, s.source)) continue;
          if (byCampaign && !same(d.campaign, s.campaign)) continue;
          if (BOUGHT.includes(s.channel)) votes.set(s.channel, (votes.get(s.channel) ?? 0) + Number(s.n));
        }
      };
      if (d.campaign) vote(true);
      if (!votes.size && d.source) vote(false);
      channel = [...votes.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? null;
      if (!channel && d.source) {
        const guess = classify({ utm: { source: d.source, medium: "cpc" } }).channel;
        // ChatGPT too: without a channel, its cost would stand next to the free visits as well.
        if (guess === "Paid Search" || guess === "Paid Social" || d.source === "ChatGPT") channel = guess;
      }
      done.set(k, channel);
    }
    d.channel = channel;
    d.channel_auto = 1;
  }
}

const COLUMNS = [
  "id", "site_id", "cost_key", "external_id", "day_from", "day_to", "monthly", "amount", "currency", "cost", "cost_currency",
  "channel", "channel_auto", "source", "campaign", "name", "clicks", "impressions", "origin", "created_by", "created_at", "updated_at",
] as const;
/** A cost keeps its id, and who added it when, for as long as it's the same cost. */
const KEPT = new Set<string>(["id", "site_id", "cost_key", "created_by", "created_at"]);
/** Checked, whole numbers: written into the statement, which leaves 14 parameters a row. D1 allows 100 per statement. */
const NUMBERS = new Set<string>(["monthly", "amount", "cost", "channel_auto", "clicks", "impressions", "created_at", "updated_at"]);
const ROWS_PER_INSERT = 7;
const literal = (v: SqlValue) => (v === null ? "NULL" : String(Math.round(Number(v))));

function saveStatements(rows: CostRow[]): Statement[] {
  const out: Statement[] = [];
  for (let i = 0; i < rows.length; i += ROWS_PER_INSERT) {
    const part = rows.slice(i, i + ROWS_PER_INSERT);
    out.push({
      sql: `INSERT INTO costs (${COLUMNS.join(", ")}) VALUES ${part.map((r) => `(${COLUMNS.map((c) => (NUMBERS.has(c) ? literal(r[c] as SqlValue) : "?")).join(", ")})`).join(", ")}
            ON CONFLICT (site_id, cost_key) DO UPDATE SET ${COLUMNS.filter((c) => !KEPT.has(c)).map((c) => `${c} = excluded.${c}`).join(", ")}`,
      params: part.flatMap((r) => COLUMNS.filter((c) => !NUMBERS.has(c)).map((c) => r[c] as SqlValue)),
    });
  }
  return out;
}

const removeStatements = (siteId: string, ids: string[]): Statement[] => {
  const out: Statement[] = [];
  for (let i = 0; i < ids.length; i += 90) {
    const part = ids.slice(i, i + 90);
    out.push({ sql: `DELETE FROM costs WHERE site_id = ? AND id IN (${part.map(() => "?").join(", ")})`, params: [siteId, ...part] });
  }
  return out;
};

const numbers = (r: CostRow): CostRow => ({
  ...r,
  monthly: Number(r.monthly),
  amount: Number(r.amount),
  cost: Number(r.cost),
  channel_auto: Number(r.channel_auto),
  clicks: r.clicks === null ? null : Number(r.clicks),
  impressions: r.impressions === null ? null : Number(r.impressions),
  created_at: Number(r.created_at),
  updated_at: Number(r.updated_at),
});

/** The costs that share a day with a span (`to` null: no end). */
async function costsOver(db: Database, siteId: string, from: string, to: string | null): Promise<CostRow[]> {
  const rows = await db.all<CostRow>(
    `SELECT * FROM costs WHERE site_id = ? AND (day_to IS NULL OR day_to >= ?)${to === null ? "" : " AND day_from <= ?"} ORDER BY day_from DESC, created_at DESC, id`,
    to === null ? [siteId, from] : [siteId, from, to],
  );
  return rows.map(numbers);
}

/** Costs with their amount in the website's currency, also those that wait to be converted (recomputeCosts). */
async function converted(db: Database, site: Site, rows: CostRow[]): Promise<CostRow[]> {
  if (rows.every((r) => r.cost_currency === site.currency)) return rows;
  const rates = await getRates(db);
  return rows.map((r) => (r.cost_currency === site.currency ? r : { ...r, cost: convertMinor(r.amount, r.currency, site.currency, rates) }));
}

const versionOf = async (db: Database, siteId: string) => (await db.first<{ version: string }>("SELECT version FROM cost_versions WHERE site_id = ?", [siteId]))?.version ?? "";

/**
 * Runs `work`, which reads costs and then writes with `commit`. If someone else saved costs of the website in between,
 * nothing is written and it runs again, so that it sees theirs. A version that isn't the one that was read becomes
 * NULL, which the column refuses: that undoes the whole batch, on every database.
 */
async function alone<T>(db: Database, siteId: string, work: (commit: (statements: Statement[]) => Promise<{ changes: number }[]>) => Promise<T>): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    const version = await versionOf(db, siteId);
    const claim: Statement = {
      sql: `INSERT INTO cost_versions (site_id, version) VALUES (?, ?)
            ON CONFLICT (site_id) DO UPDATE SET version = CASE WHEN cost_versions.version = ? THEN excluded.version ELSE NULL END`,
      params: [siteId, uuid(), version],
    };
    try {
      return await work(async (statements) => (await db.batch([claim, ...statements])).slice(1));
    } catch (err) {
      if (attempt >= 5 || (await versionOf(db, siteId)) === version) throw err;
    }
  }
}

/** What a cost is for, and when. */
const TARGET = ["day_from", "day_to", "monthly", "source", "campaign", "name"] as const;
const sameTarget = (a: Draft, b: Draft) => chosen(a) === chosen(b) && TARGET.every((f) => a[f] === b[f]);
/** The fields that change what a cost says. A cost sent again with the same ones is left alone. */
const CONTENT = [...TARGET, "channel", "channel_auto", "amount", "currency", "clicks", "impressions"] as const;

/**
 * Saves costs. Each gets its own result, in order: one that can't be read, or stands in the way of another, doesn't
 * stop the rest. With `dryRun` nothing is saved, and the results say what would happen.
 */
export async function saveCosts(
  rt: Runtime,
  site: Site,
  inputs: unknown[],
  opts: SaveOptions,
): Promise<CostResult[]> {
  return alone(rt.db, site.id, (commit) => trySave(rt, site, inputs, opts, commit));
}

interface SaveOptions {
  origin: CostOrigin;
  userId?: string | null;
  onConflict?: OnConflict;
  dryRun?: boolean;
  now?: number;
}

async function trySave(rt: Runtime, site: Site, inputs: unknown[], opts: SaveOptions, commit: (statements: Statement[]) => Promise<unknown>): Promise<CostResult[]> {
  const now = opts.now ?? Date.now();
  const onConflict = opts.onConflict ?? "skip";
  const results: CostResult[] = [];
  const drafts: { index: number; draft: Draft }[] = [];
  inputs.forEach((input, index) => {
    try {
      drafts.push({ index, draft: parseCost(site, input) });
    } catch (err) {
      if (!(err instanceof CostError)) throw err;
      results[index] = { index, status: "error", error: err.message };
    }
  });
  if (!drafts.length) return results;

  const db = rt.db;
  const keys = await Promise.all(drafts.map(({ draft }) => keyOf(draft)));
  await fillChannels(db, site, drafts.map((d) => d.draft), now);
  const from = drafts.reduce((a, { draft }) => (draft.day_from < a ? draft.day_from : a), "9999");
  const to = drafts.reduce<string | null>((a, { draft }) => (a === null || draft.day_to === null ? null : draft.day_to > a ? draft.day_to : a), "0000");
  // Costs sent with an id may have moved to other days since: they're found by their key.
  const moved: CostRow[] = [];
  const idKeys = [...new Set(keys.filter((k) => k.startsWith("id:")))];
  for (let i = 0; i < idKeys.length; i += 90) {
    const part = idKeys.slice(i, i + 90);
    moved.push(...(await db.all<CostRow>(`SELECT * FROM costs WHERE site_id = ? AND cost_key IN (${part.map(() => "?").join(", ")})`, [site.id, ...part])).map(numbers));
  }
  const saved = new Map((await converted(db, site, [...(await costsOver(db, site.id, from, to)), ...moved])).map((r) => [r.id, r]));
  const byKey = new Map([...saved.values()].map((r) => [r.cost_key, r]));
  // Only costs with the same source, campaign or whole channel can be in the way: found by those, not one by one.
  const targets = new Map<string, Set<CostRow>>();
  const targetKeys = (c: Draft) => {
    const k = [c.source !== null && `s:${c.source.toLowerCase()}`, c.campaign !== null && `c:${c.campaign.toLowerCase()}`].filter((x): x is string => !!x);
    return k.length ? k : [`ch:${c.channel}`];
  };
  const index = (r: CostRow) => targetKeys(r).forEach((k) => (targets.get(k) ?? targets.set(k, new Set()).get(k)!).add(r));
  const unindex = (r: CostRow) => targetKeys(r).forEach((k) => targets.get(k)?.delete(r));
  saved.forEach(index);

  const { n } = (await db.first<{ n: number }>("SELECT COUNT(*) AS n FROM costs WHERE site_id = ?", [site.id])) ?? { n: 0 };
  let room = MAX_COSTS_PER_SITE - Number(n);
  const foreign = drafts.filter(({ draft }) => draft.currency !== site.currency);
  const rates = foreign.length ? await ratesOn(db, foreign.map(({ draft }) => draft.day_from), fetch, now) : null;

  const writes: CostRow[] = [];
  /** Costs this request already spoke of, with their position in it. */
  const handled = new Map<string, number>();
  const removed = new Set<string>();
  const times = new Map<string, number>();
  drafts.forEach(({ index: at, draft }, i) => {
    const nth = (times.get(keys[i]) ?? 0) + 1;
    times.set(keys[i], nth);
    if (nth > 1 && draft.external_id) {
      results[at] = { index: at, status: "error", error: `The id "${draft.external_id}" is used twice in this request. Each cost needs its own` };
      return;
    }
    // The second cost for the same thing in one request may be another charge. Once both are kept, it's found again by
    // its place, so the same list can be sent any number of times.
    let key = nth === 1 ? keys[i] : `${keys[i]}#${nth}`;
    let existing = byKey.get(key) ?? null;
    const inTheWay = new Set<CostRow>();
    // Someone who types the same cost again is asked: the first one may have been forgotten, or be another charge.
    const typedAgain = existing !== null && !draft.external_id && opts.origin === "manual";
    if (typedAgain) inTheWay.add(existing!);
    // Whatever else is there was accepted when this cost was first saved, as long as it's for the same thing and days.
    if (!existing || !sameTarget(existing, draft)) {
      for (const k of targetKeys(draft)) {
        for (const r of targets.get(k) ?? []) {
          // Two ids in one request are two costs: their sender tells them apart.
          const told = draft.external_id !== null && r.external_id !== null && handled.has(r.id);
          if (r !== existing && !told && mayBeSame(draft, r)) inTheWay.add(r);
        }
      }
    }
    if (inTheWay.size && onConflict !== "keep") {
      const fromRequest = [...inTheWay].find((r) => handled.has(r.id));
      if (onConflict === "skip" || fromRequest) {
        const before = [...inTheWay].filter((r) => !handled.has(r.id));
        results[at] = fromRequest
          ? { index: at, status: "conflict", conflict_index: handled.get(fromRequest.id) }
          : { index: at, status: "conflict", ...conflictOf(before) };
        return;
      }
      for (const r of inTheWay) {
        if (r === existing) continue;
        removed.add(r.id);
        unindex(r);
        byKey.delete(r.cost_key);
        room++;
      }
    } else if (typedAgain) {
      let place = 2;
      while (byKey.has(`${keys[i]}#${place}`)) place++;
      key = `${keys[i]}#${place}`;
      existing = null;
    }
    if (existing && existing.cost_currency === site.currency && CONTENT.every((f) => existing![f] === draft[f])) {
      handled.set(existing.id, at);
      results[at] = { index: at, status: "unchanged", id: existing.id };
      return;
    }
    if (!existing && room <= 0) {
      results[at] = { index: at, status: "error", error: `A website can have at most ${MAX_COSTS_PER_SITE.toLocaleString("en-US")} costs` };
      return;
    }
    const row: CostRow = {
      ...draft,
      id: existing?.id ?? uuid(),
      site_id: site.id,
      cost_key: key,
      ...inSiteCurrency(site, draft, rates),
      origin: opts.origin,
      created_by: existing?.created_by ?? opts.userId ?? null,
      created_at: existing?.created_at ?? now,
      updated_at: now,
    };
    if (existing) unindex(existing);
    else room--;
    byKey.set(key, row);
    index(row);
    handled.set(row.id, at);
    writes.push(row);
    results[at] = { index: at, status: existing ? "updated" : "created", id: row.id };
  });
  if (!opts.dryRun && (writes.length || removed.size)) await commit([...removeStatements(site.id, [...removed]), ...saveStatements(writes)]);
  // A dry run made ids up for costs it didn't save.
  return opts.dryRun ? results.map(({ id: _id, ...r }) => r) : results;
}

/** A new cost's amount in the website's currency. It counts as not converted yet if its day's rate couldn't be fetched. */
function inSiteCurrency(site: Site, d: Draft, rates: Awaited<ReturnType<typeof ratesOn>> | null): Pick<CostRow, "cost" | "cost_currency"> {
  const foreign = d.currency !== site.currency;
  return { cost: convertMinor(d.amount, d.currency, site.currency, foreign && rates ? rates(d.day_from) : {}), cost_currency: foreign && rates && !rates.exact(d.day_from) ? "" : site.currency };
}

/** The saved costs in the way of a new one: the first of them, and how much money it's about. */
function conflictOf(rows: CostRow[]): Pick<CostResult, "conflict" | "conflict_count" | "conflict_total"> {
  return { conflict: publicCost(rows[0]), conflict_count: rows.length, conflict_total: rows.reduce((sum, r) => sum + r.cost, 0) };
}

/** Changes one cost. Fields that aren't sent stay. Returns null when there's no such cost. */
export async function updateCost(
  rt: Runtime,
  site: Site,
  id: string,
  patch: Record<string, unknown>,
  opts: { onConflict?: OnConflict; now?: number } = {},
): Promise<CostResult | null> {
  return alone(rt.db, site.id, (commit) => tryUpdate(rt, site, id, patch, opts, commit));
}

async function tryUpdate(
  rt: Runtime,
  site: Site,
  id: string,
  patch: Record<string, unknown>,
  opts: { onConflict?: OnConflict; now?: number },
  commit: (statements: Statement[]) => Promise<{ changes: number }[]>,
): Promise<CostResult | null> {
  const now = opts.now ?? Date.now();
  const stored = await rt.db.first<CostRow>("SELECT * FROM costs WHERE site_id = ? AND id = ?", [site.id, id]);
  if (!stored) return null;
  const old = numbers(stored);
  const { date, ...changes } = patch;
  if (date !== undefined) Object.assign(changes, { from: date, to: changes.to ?? null });
  // The last day of a cost that becomes monthly was the end of one payment, not of the months.
  if (changes.repeat === "monthly" && !old.monthly && changes.to === undefined) changes.to = null;
  const draft = parseCost(site, {
    amount: old.amount / 10 ** currencyDigits(old.currency),
    currency: old.currency,
    from: old.day_from,
    to: old.day_to,
    repeat: old.monthly ? "monthly" : null,
    channel: chosen(old),
    source: old.source,
    campaign: old.campaign,
    name: old.name,
    clicks: old.clicks,
    impressions: old.impressions,
    ...changes,
    id: old.external_id,
  });
  let key = await keyOf(draft);
  await fillChannels(rt.db, site, [draft], now);
  const others = (await costsOver(rt.db, site.id, draft.day_from, draft.day_to)).filter((r) => r.id !== id);
  const twin = others.find((r) => r.cost_key === key);
  const target = !sameTarget(old, draft);
  // Changing only the amount can't bring in a new conflict: one that was there was accepted.
  const inTheWay = target ? others.filter((r) => r === twin || mayBeSame(draft, r)) : [];
  if (inTheWay.length && (opts.onConflict ?? "skip") === "skip") return { index: 0, status: "conflict", ...conflictOf(await converted(rt.db, site, inTheWay)) };
  if (!target) key = old.cost_key;
  // Both stay, so this one needs a key of its own.
  else if (twin && opts.onConflict === "keep") key = `${key}#${uuid()}`;
  const rates = draft.currency === site.currency ? null : await ratesOn(rt.db, [draft.day_from], fetch, now);
  const values: Partial<CostRow> = {
    ...draft,
    cost_key: key,
    ...inSiteCurrency(site, draft, rates),
    updated_at: now,
  };
  const cols = Object.keys(values) as (keyof CostRow)[];
  const done = await commit([
    ...(opts.onConflict === "replace" ? removeStatements(site.id, inTheWay.map((r) => r.id)) : []),
    { sql: `UPDATE costs SET ${cols.map((c) => `${c} = ?`).join(", ")} WHERE site_id = ? AND id = ?`, params: [...cols.map((c) => values[c] as SqlValue), site.id, id] },
  ]);
  // Deleted meanwhile
  if (!done[done.length - 1].changes) return null;
  return { index: 0, status: "updated", id };
}

export async function deleteCosts(db: Database, siteId: string, ids: string[]): Promise<number> {
  if (!ids.length) return 0;
  // A change that replaces other costs, and is under way, has to see that its own cost is gone.
  const claim: Statement = {
    sql: "INSERT INTO cost_versions (site_id, version) VALUES (?, ?) ON CONFLICT (site_id) DO UPDATE SET version = excluded.version",
    params: [siteId, uuid()],
  };
  return (await db.batch([claim, ...removeStatements(siteId, ids)])).slice(1).reduce((n, r) => n + r.changes, 0);
}

/** A cost as the API and the dashboard see it: amounts in minor units, like payments. */
export function publicCost(r: CostRow) {
  return {
    id: r.id,
    external_id: r.external_id,
    from: r.day_from,
    to: r.day_to,
    repeat: r.monthly ? ("monthly" as const) : null,
    amount: r.amount,
    currency: r.currency,
    /** The amount in the website's currency. */
    cost: r.cost,
    channel: r.channel,
    /** Whether the channel was taken from the visits, as nobody chose one. */
    channel_auto: !!r.channel_auto,
    source: r.source,
    campaign: r.campaign,
    name: r.name,
    clicks: r.clicks,
    impressions: r.impressions,
    /** Where it came from: typed in, a file, the API or an assistant. */
    origin: r.origin,
    created_at: r.created_at,
    updated_at: r.updated_at,
  };
}

/** The first day a cost can have. "All time" starts at the first visit or payment, but costs may come before them. */
const FIRST_DAY = "2000-01-01";

export async function hasCosts(db: Database, siteId: string): Promise<boolean> {
  return !!(await db.first("SELECT 1 AS found FROM costs WHERE site_id = ? UNION ALL SELECT 1 FROM ad_costs WHERE site_id = ? LIMIT 1", [siteId, siteId]));
}

/** A range as positions, up to the end of today: days that haven't come yet have no costs. */
export function costSpan(tz: string, range: Pick<ResolvedRange, "from" | "to" | "period">, now = Date.now()): { from: number; to: number } {
  const tomorrow = dayNumber(formatLocalDate(tz, now)) + 1;
  return { from: range.period === "all" ? dayNumber(FIRST_DAY) : positionOf(tz, range.from), to: Math.min(positionOf(tz, range.to), tomorrow) };
}

/** The costs that share a day with a range, latest first. */
export async function costsInRange(db: Database, site: Site, range: ResolvedRange): Promise<CostRow[]> {
  const rows = await costsOver(db, site.id, range.period === "all" ? FIRST_DAY : range.fromDate, range.toDate);
  return converted(db, site, rows);
}

/** The costs in a range, latest first, each with its part of the range (`in_range`), and their total. */
export async function listCosts(db: Database, site: Site, range: ResolvedRange, opts: { limit?: number; offset?: number; now?: number } = {}) {
  const limit = Math.min(Math.max(Math.trunc(opts.limit ?? 50) || 50, 1), 500);
  const offset = Math.max(Math.trunc(opts.offset ?? 0) || 0, 0);
  const span = costSpan(site.timezone, range, opts.now);
  let total = 0;
  const accounts = await adAccounts(db, site.id);
  const names = accounts.length ? await adNames(db, site.id) : new Map<string, string>();
  const tags = accounts.length ? await adTags(db, site.id) : new Map<string, Set<string>>();
  const all = (await costsInRange(db, site, range)).map((r) => {
    // A connected ad account's own numbers count instead, on the days it has.
    const account = coveringAccount(r, accounts, names, tags);
    const in_range = uncoveredCost(r, span.from, span.to, account);
    total += in_range;
    return { r, in_range, replaced_by: account && in_range !== costBetween(r, r.cost, span.from, span.to) ? account.ad_platform : null };
  });
  // What connected ad accounts cost is one amount here: the profit report has it by campaign and ad group.
  const connected = accounts.map((a) => ({ ad_platform: a.ad_platform, account_name: a.account_name, cost: 0 }));
  if (accounts.length) {
    for (const c of await adCostsBetween(db, site.id, "campaign", span.from, span.to, positionOf(site.timezone, opts.now ?? Date.now()))) {
      const a = connected.find((x) => x.ad_platform === c.ad_platform);
      if (a) a.cost += c.cost;
      total += c.cost;
    }
  }
  return {
    connected,
    costs: all.slice(offset, offset + limit).map(({ r, in_range, replaced_by }) => ({ ...publicCost(r), in_range, replaced_by })),
    count: all.length,
    total,
  };
}

/** Days and currencies converted at once: one statement each, and a Worker invocation may run 1,000. */
const MAX_CONVERSIONS = 400;

/**
 * Converts costs that aren't in the website's currency yet, a day and currency at a time: all of them after that
 * currency changed, and new ones whose rate couldn't be fetched. Until then they're read at today's rate.
 */
export async function recomputeCosts(rt: Runtime, site: Pick<Site, "id" | "currency">): Promise<void> {
  const groups = await unlimitedReads(rt.db).all<Pick<CostRow, "currency" | "day_from">>(
    `SELECT currency, day_from FROM costs WHERE site_id = ? AND cost_currency <> ? GROUP BY currency, day_from ORDER BY RANDOM() LIMIT ${MAX_CONVERSIONS}`,
    [site.id, site.currency],
  );
  if (!groups.length) return;
  // In random order, so that days whose rates keep failing don't hold up the others.
  const rates = await ratesOn(rt.db, groups.map((g) => g.day_from));
  const statements: Statement[] = groups.filter((g) => rates.exact(g.day_from) || g.currency === site.currency).map((g) => ({
    sql: "UPDATE costs SET cost = CAST(ROUND(amount * CAST(? AS DOUBLE PRECISION)) AS BIGINT), cost_currency = ? WHERE site_id = ? AND currency = ? AND day_from = ? AND cost_currency <> ?",
    // The rate between two currencies in minor units, from an amount large enough to carry its digits.
    params: [String(convertMinor(1e10, g.currency, site.currency, rates(g.day_from)) / 1e10), site.currency, site.id, g.currency, g.day_from, site.currency],
  }));
  for (let i = 0; i < statements.length; i += 50) await rt.db.batch(statements.slice(i, i + 50));
}

/** Goes on with the costs that still wait to be converted, for one website per run, a random one. */
export async function convertWaitingCosts(rt: Runtime): Promise<void> {
  const site = await rt.db.first<Pick<Site, "id" | "currency">>(
    "SELECT s.id, s.currency FROM sites s WHERE EXISTS (SELECT 1 FROM costs c WHERE c.site_id = s.id AND c.cost_currency <> s.currency) ORDER BY RANDOM() LIMIT 1",
  );
  if (site) await recomputeCosts(rt, site);
}
