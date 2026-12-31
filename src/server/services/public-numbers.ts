import type { Runtime } from "../context";
import { UNFINISHED } from "../db/query-budget";
import type { Database, Statement } from "../db/types";
import { sha256Hex } from "../lib/crypto";
import { convertMinor, getRates } from "../lib/currency";
import { DEFAULT_SETTINGS, MIN_CUSTOMERS, MIN_LINKED, scaleOf, type Look, type LookProblem, type NumberSettings } from "../lib/public-numbers";
import { getProvider } from "../providers";
import { KeyError } from "../providers/one-key";
import type { ListedSale, PaymentProvider, ProviderConfig } from "../providers/types";
import { decryptConfig, UNREADABLE_CONFIG_ERROR, type IntegrationRow } from "./integrations";
import { SET_BY_HAND } from "./match";
import { providerMode } from "./seller-report-check";
import { getSite, type Site } from "./sites";
import { attributionColumn } from "./stats";

/**
 * Revenue that a website's owner shows in public. It's added up from what the payment provider lists, read with the
 * owner's key, and never from the payments stored here: an owner can write those. Stored payments only say which visit a
 * listed sale came from. Off until an owner turns it on (docs/features/public-numbers.md).
 */

const DAY = 86_400_000;
export const LOOK_EVERY = DAY;
/** Pages read in one look, at all of a website's providers together. On Cloudflare's Free plan a run may send 50 requests. */
const PAGES = 100;
const PAGES_FREE = 30;
const LOOK_TIME = 60_000;
/** A payment can be stored a little before or after the provider's own time. */
const SLACK = 3 * DAY;

export interface NumbersRow {
  site_id: string;
  token: string;
  /** Read once a day. */
  enabled: number;
  /** Anyone with the link sees it. */
  shared: number;
  settings: string;
  look: string | null;
  tried_at: number | null;
  problem: string | null;
  /** The connections as they were at the last look, hashed. */
  connections: string | null;
}
export interface Problem {
  code: LookProblem;
  message: string;
}

class LookError extends Error {
  constructor(
    readonly code: LookProblem,
    message: string,
  ) {
    super(message);
  }
}

export const settingsOf = (row: Pick<NumbersRow, "settings">): NumberSettings => ({ ...DEFAULT_SETTINGS, ...(JSON.parse(row.settings) as Partial<NumberSettings>) });
export const lookOf = (row: Pick<NumbersRow, "look">): Look | null => (row.look ? (JSON.parse(row.look) as Look) : null);
export const problemOf = (row: Pick<NumbersRow, "problem">): Problem | null => (row.problem ? (JSON.parse(row.problem) as Problem) : null);

const connectionsOf = (rt: Runtime, siteId: string) => rt.db.all<IntegrationRow>("SELECT * FROM integrations WHERE site_id = ? AND enabled = 1 ORDER BY created_at, id", [siteId]);
const hashOf = (rows: IntegrationRow[]) => sha256Hex(rows.map((r) => `${r.id} ${Number(r.test_mode)} ${r.config}`).join("\n"));

/** Whether a look is due: once a day, or at once when a connection was changed after a look that failed. */
export async function mayLook(rt: Runtime, row: NumbersRow, now = Date.now()): Promise<boolean> {
  if (row.tried_at === null || now - Number(row.tried_at) >= LOOK_EVERY) return true;
  return !!row.problem && row.connections !== (await hashOf(await connectionsOf(rt, row.site_id)));
}

/** Sales kept of each account, hashed, to tell when two websites show the same one. */
const MARKS = 20;
/**
 * The same few sales of an account whenever it's read: those with the smallest hashes. A total can't tell, since two
 * websites are read at different hours.
 */
async function marksOf(ids: string[]): Promise<string[]> {
  const hashes: string[] = [];
  for (let i = 0; i < ids.length; i += 500) hashes.push(...(await Promise.all(ids.slice(i, i + 500).map((id) => sha256Hex(id)))));
  return hashes.map((h) => h.slice(0, 16)).sort().slice(0, MARKS);
}

/**
 * Of rows in the order they were turned on: the websites that show the sales of an earlier one again. Two websites that
 * each count their own products can share a few sales, of several products at once. For those it takes half of the marks.
 */
export function repeatedNumbers(rows: Pick<NumbersRow, "site_id" | "look">[]): Set<string> {
  const first: { marks: Set<string>; chosen: boolean }[] = [];
  const repeated = new Set<string>();
  for (const row of rows) {
    const found = lookOf(row);
    if (!found?.marks.length) continue;
    const { marks, chosen } = found;
    const same = first.some((f) => {
      const both = marks.filter((m) => f.marks.has(m)).length;
      return chosen && f.chosen ? both * 2 >= Math.min(marks.length, f.marks.size) : both > 0;
    });
    if (same) repeated.add(row.site_id);
    else first.push({ marks: new Set(marks), chosen });
  }
  return repeated;
}

/**
 * The connections whose sales can be read, and the names of the others. Asks no provider, and throws when it's clear
 * already that there will be no numbers.
 */
async function readable(rt: Runtime, connections: IntegrationRow[]) {
  const ask: { provider: string; name: string; config: ProviderConfig; sales: NonNullable<PaymentProvider["recentSales"]> }[] = [];
  const leftOut: Look["leftOut"] = [];
  for (const row of connections) {
    const provider = getProvider(row.provider);
    const name = provider?.name ?? row.provider;
    if (!provider?.recentSales) {
      leftOut.push({ name, why: "unsupported" });
      continue;
    }
    const config = await decryptConfig(rt, row);
    if (!config) throw new LookError("key", UNREADABLE_CONFIG_ERROR);
    if (!config[provider.recentSales.field]) {
      leftOut.push({ name, why: "no_key" });
      continue;
    }
    if (Number(row.test_mode) || providerMode(row.provider, config) === "test") {
      leftOut.push({ name, why: "test" });
      continue;
    }
    if (config.productIds?.trim() && !provider.recentSales.byProduct) {
      throw new LookError("products", `${name} counts only some products here, and OpenRev can't read public numbers for those yet.`);
    }
    ask.push({ provider: row.provider, name, config, sales: provider.recentSales });
  }
  if (!ask.length) throw new LookError("no_provider", "No connected provider can be read. It needs Stripe, Polar or Paddle with an API key, and not in test mode.");
  return { ask, leftOut };
}

/** Whether a look has to ask a provider. If not, it only says why there are no numbers, so it can run at once. */
export async function asksProvider(rt: Runtime, siteId: string): Promise<boolean> {
  try {
    await readable(rt, await connectionsOf(rt, siteId));
    return true;
  } catch (err) {
    if (err instanceof LookError) return false;
    throw err;
  }
}

/** The sales of the last 60 days at every provider that can list them. */
async function readSales(rt: Runtime, connections: IntegrationRow[], since: number) {
  const { ask, leftOut } = await readable(rt, connections);
  const read = new Set<string>();
  const marks: string[] = [];
  // By id: one account can be connected twice, and a sale made meanwhile moves the pages on.
  const sales = new Map<string, ListedSale & { provider: string }>();
  const until = Date.now() + LOOK_TIME;
  let pages = rt.freePlan ? PAGES_FREE : PAGES;
  for (const { provider, name, config, sales: list } of ask) {
    const ids: string[] = [];
    let cursor: string | null = null;
    do {
      if (!pages-- || Date.now() > until) throw new LookError("too_many", "There are more sales than OpenRev reads in one go, so today's numbers couldn't be read.");
      const page = await list.read(config, since, cursor);
      for (const s of page.sales) {
        if (s.test || s.at < since) continue;
        const id = `${provider} ${s.ids[0]}`;
        sales.set(id, { ...s, provider });
        ids.push(id);
      }
      cursor = page.nextCursor;
    } while (cursor);
    read.add(name);
    marks.push(...(await marksOf(ids)));
  }
  return { read: [...read], leftOut, marks, chosen: ask.some((a) => !!a.config.productIds?.trim()), sales: [...sales.values()] };
}

/** The channel of each stored payment since a time, by every id its provider may list it under. Not what a person set by hand. */
async function channelsOf(rt: Runtime, site: Site, since: number): Promise<Map<string, string>> {
  const rows = await rt.db.all<{ provider: string; transaction_id: string; ref: string | null; other: string | null; channel: string }>(
    `SELECT p.provider, p.transaction_id, p.ref, r.ref AS other, s.channel
       FROM payments p JOIN sessions s ON s.id = p.${attributionColumn(site)}
       LEFT JOIN payment_refs r ON r.site_id = p.site_id AND r.provider = p.provider AND r.transaction_id = p.transaction_id
      WHERE p.site_id = ? AND p.ts >= ? AND p.type <> 'refund' AND s.channel IS NOT NULL AND NOT (${SET_BY_HAND})
      ORDER BY p.ts DESC LIMIT 20000`,
    [site.id, since],
  );
  const out = new Map<string, string>();
  for (const r of rows) for (const id of [r.transaction_id, r.ref, r.other]) if (id) out.set(`${r.provider} ${id}`, r.channel);
  return out;
}

/** Who paid each sale, as one key per person: sales that share an id or an email are of the same one. */
function payers(sales: (ListedSale & { provider: string })[]): (string | null)[] {
  const parent = new Map<string, string>();
  const root = (k: string): string => {
    let top = k;
    while (parent.get(top) !== top) top = parent.get(top)!;
    parent.set(k, top);
    return top;
  };
  const keys = sales.map((s) => s.customer.filter((c): c is string => !!c).map((c) => (c.includes("@") ? c.trim().toLowerCase() : `${s.provider} ${c}`)));
  for (const own of keys) {
    for (const k of own) if (!parent.has(k)) parent.set(k, k);
    for (const k of own.slice(1)) parent.set(root(k), root(own[0]));
  }
  return keys.map((own) => (own.length ? root(own[0]) : null));
}

export async function lookAt(rt: Runtime, site: Site, connections: IntegrationRow[], now: number): Promise<Look> {
  const month = now - 30 * DAY;
  const { sales, read, leftOut, marks, chosen } = await readSales(rt, connections, now - 60 * DAY);
  const rates = await getRates(rt.db);
  const channels = await channelsOf(rt, site, month - SLACK);
  const sums = { revenue: 0, before: 0, linked: 0 };
  const customers = new Set<string>();
  const customersBefore = new Set<string>();
  const byChannel = new Map<string, { revenue: number; who: Set<string> }>();
  const who = payers(sales);
  for (const [i, s] of sales.entries()) {
    // A sale that was given back in full is no sale.
    if (s.amount <= 0) continue;
    const amount = convertMinor(s.amount, s.currency, site.currency, rates);
    if (s.at < month) {
      sums.before += amount;
      if (who[i]) customersBefore.add(who[i]);
      continue;
    }
    sums.revenue += amount;
    if (who[i]) customers.add(who[i]);
    const channel = s.ids.map((id) => channels.get(`${s.provider} ${id}`)).find((c) => c);
    if (!channel) continue;
    sums.linked += amount;
    const c = byChannel.get(channel) ?? { revenue: 0, who: new Set() };
    c.revenue += amount;
    if (who[i]) c.who.add(who[i]);
    byChannel.set(channel, c);
  }
  const linked = sums.revenue ? sums.linked / sums.revenue : 0;
  const best = [...byChannel].sort((a, b) => b[1].revenue - a[1].revenue)[0];
  return {
    at: now,
    currency: site.currency,
    scale: scaleOf(site.currency, rates),
    revenue: sums.revenue,
    customers: customers.size,
    before: sums.before,
    customersBefore: customersBefore.size,
    channel: best && linked >= MIN_LINKED && best[1].who.size >= MIN_CUSTOMERS ? best[0] : null,
    linked,
    read,
    leftOut,
    marks,
    chosen,
  };
}

/** Reads a website's numbers and stores them, or why they couldn't be read. False when another run did it meanwhile. */
export async function look(rt: Runtime, row: NumbersRow, now = Date.now()): Promise<boolean> {
  const site = await getSite(rt.db, row.site_id);
  if (!site) return false;
  // Noted before it starts: a run that is stopped in the middle doesn't begin with the same website again.
  const claim = await rt.db.run(`UPDATE public_numbers SET tried_at = ? WHERE site_id = ? AND ${row.tried_at === null ? "tried_at IS NULL" : "tried_at = ?"}`, [
    now,
    site.id,
    ...(row.tried_at === null ? [] : [Number(row.tried_at)]),
  ]);
  if (!claim.changes) return false;
  // Read after that: a list of products that changes from here on takes `tried_at` away, and nothing below is stored.
  const connections = await connectionsOf(rt, site.id);
  await rt.db.run("UPDATE public_numbers SET connections = ? WHERE site_id = ? AND tried_at = ?", [await hashOf(connections), site.id, now]);
  try {
    const found = await lookAt(rt, site, connections, now);
    await rt.db.run("UPDATE public_numbers SET look = ?, problem = NULL WHERE site_id = ? AND tried_at = ?", [JSON.stringify(found), site.id, now]);
  } catch (err) {
    const problem: Problem =
      err instanceof LookError
        ? { code: err.code, message: err.message }
        : err instanceof KeyError
          ? { code: err.problem === "slow" || err.problem === "down" ? "no_answer" : "key", message: err.message }
          : { code: "no_answer", message: "Something went wrong while reading the numbers. OpenRev tries again tomorrow." };
    if (!(err instanceof LookError || err instanceof KeyError)) console.error(`[openrev] public numbers of ${site.id} failed:`, err);
    // Without a provider to read, the old numbers have nothing behind them any more. Nor with a list that can't be read by.
    await rt.db.run(`UPDATE public_numbers SET problem = ?${problem.code === "no_provider" || problem.code === "products" ? ", look = NULL" : ""} WHERE site_id = ? AND tried_at = ?`, [JSON.stringify(problem), site.id, now]);
  }
  return true;
}

/**
 * Saves a connection's settings, `config` being the encrypted ones. With other Products to count (`relisted`), what was
 * read before is of other products: in the same batch it goes, and the numbers are read again within minutes. A look
 * that's under way doesn't store what it found.
 */
export async function saveConnection(db: Database, save: Statement, row: Pick<IntegrationRow, "id" | "site_id">, config: string, relisted: boolean): Promise<{ changes: number }> {
  if (!relisted) return db.run(save.sql, save.params);
  const forget = "UPDATE public_numbers SET look = NULL, problem = NULL, tried_at = NULL WHERE site_id = ? AND EXISTS (SELECT 1 FROM integrations WHERE id = ? AND config = ?)";
  return (await db.batch([save, { sql: forget, params: [row.site_id, row.id, config] }]))[0];
}
/** Whether two settings of a connection count different products. */
export const otherProducts = (a: { productIds?: string } | null | undefined, b: { productIds?: string } | null | undefined) => (a?.productIds ?? "") !== (b?.productIds ?? "");

export const numbersDue = (now: number): Statement => ({ sql: "SELECT 1 FROM public_numbers WHERE enabled = 1 AND (tried_at IS NULL OR tried_at <= ?)", params: [now - LOOK_EVERY] });

/** One website per run: each look can send as many requests as a run may. */
export async function readDueNumbers(rt: Runtime, now: number): Promise<typeof UNFINISHED | void> {
  const due = await rt.db.all<NumbersRow>("SELECT * FROM public_numbers WHERE enabled = 1 AND (tried_at IS NULL OR tried_at <= ?) ORDER BY COALESCE(tried_at, 0), site_id LIMIT 2", [now - LOOK_EVERY]);
  if (due[0]) await look(rt, due[0], now);
  if (due[1]) return UNFINISHED;
}
