import type { Runtime } from "../context";
import type { Statement } from "../db/types";
import { CRAWLER_LISTS, type Crawler, type CrawlerListId } from "../lib/crawlers";
import { expandIpv6, ipv4Parts, isPublicIp } from "../lib/net";

/**
 * Is it really GPTBot? Anyone can copy a user agent. Some operators publish the addresses their crawlers use, so when the
 * website's server says which address a request came from, OpenRev compares the two.
 *
 * The lists are kept in the `instance` table and fetched again every day. When that fails, the old one stays. Nothing is
 * fetched until a website sends the first address. Only the fixed addresses in CRAWLER_LISTS are ever asked: nothing that
 * a visitor, a crawler or a website sends has a part in it.
 *
 * A real crawler that's called fake is the worse mistake, so in doubt the answer is "not known".
 */

const DAY = 86_400_000;
/** Lists are fetched again after this long: a little less than a day, as the job runs every hour. */
const FRESH = DAY - 30 * 60_000;
/** Operators add addresses. A list that's older or newer than the request by more than this can't call it fake. */
const TRUSTED = 7 * DAY;
/** How long a process uses what it read from the database. */
const CACHED = 10 * 60_000;
const TIMEOUT = 8000;
const MAX_BYTES = 1024 * 1024;
const MAX_PREFIXES = 20_000;

const IDS = Object.keys(CRAWLER_LISTS) as CrawlerListId[];
const keyOf = (id: CrawlerListId) => `crawler-list:${id}`;
/** Set once a website has sent an address. */
const WANTED = "crawler-lists:wanted";

/** For scheduled-work.ts. */
export const listsWanted: Statement = { sql: "SELECT 1 FROM instance WHERE key = ?", params: [WANTED] };

interface AddressList {
  /** When it was fetched. */
  at: number;
  /** The beginnings of the addresses, as `bits/length/beginning`, and which lengths there are. */
  prefixes: Set<string>;
  lengths: { 32: number[]; 128: number[] };
}
/** Each is only taken apart when a crawler needs it: on Cloudflare's Free plan a request may compute for 10 ms. */
export type CrawlerLists = Map<CrawlerListId, () => AddressList>;

interface Address {
  bits: 32 | 128;
  value: bigint;
}

/** An address as a number. IPv4 written as IPv6 (::ffff:192.0.2.1), as Node.js gives it, is IPv4. */
function parseAddress(text: string): Address | null {
  const v4 = ipv4Parts(text);
  const number = (parts: number[], size: bigint) => parts.reduce((n, p) => (n << size) | BigInt(p), 0n);
  if (v4) return { bits: 32, value: number(v4, 8n) };
  const v6 = /^[0-9a-f:.]+$/i.test(text) && text.includes(":") ? expandIpv6(text) : null;
  if (!v6) return null;
  if (v6.slice(0, 5).every((g) => g === 0) && v6[5] === 0xffff) return { bits: 32, value: number(v6.slice(6), 16n) };
  return { bits: 128, value: number(v6, 16n) };
}

const prefixKey = ({ bits, value }: Address, length: number) => `${bits}/${length}/${value >> BigInt(bits - length)}`;

export function toList(at: number, prefixes: string[]): AddressList {
  const list: AddressList = { at, prefixes: new Set(), lengths: { 32: [], 128: [] } };
  for (const p of prefixes) {
    const [text, length] = p.split("/");
    const address = parseAddress(text)!;
    list.prefixes.add(prefixKey(address, Number(length)));
    if (!list.lengths[address.bits].includes(Number(length))) list.lengths[address.bits].push(Number(length));
  }
  return list;
}

/** What's in an operator's file, as `address/length`. Throws when it isn't such a list. */
export function parseList(text: string): string[] {
  const { prefixes } = JSON.parse(text) as { prefixes?: unknown };
  if (!Array.isArray(prefixes) || !prefixes.length || prefixes.length > MAX_PREFIXES) throw new Error("not a list of addresses");
  return prefixes.map((p: Record<string, unknown> | null) => {
    const raw = p?.ipv4Prefix ?? p?.ipv6Prefix;
    const m = typeof raw === "string" ? /^([0-9a-f:.]+)(?:\/(\d{1,3}))?$/i.exec(raw.trim()) : null;
    const address = m && parseAddress(m[1]);
    // Amazon leaves out the length for single addresses.
    const length = address && (m![2] === undefined ? address.bits : Number(m![2]));
    // A list with a very wide range is a mistake, and would make everyone real.
    if (!address || length! > address.bits || length! < (address.bits === 32 ? 8 : 20)) throw new Error("it has something that isn't a range of addresses");
    return `${m![1]}/${length}`;
  });
}

/**
 * Whether a request is really from the crawler it says it is. Null: not known. That's so without a list, with an address
 * that nobody on the internet has (behind a proxy, that's the proxy), and when the list is too old for the request.
 * `at`: when the request came.
 */
export function checkCrawler(crawler: Crawler, ip: string, at: number, lists: CrawlerLists): boolean | null {
  const list = crawler.list && lists.get(crawler.list)?.();
  const text = ip.trim().replace(/^\[|\]$/g, "");
  if (!list || text.length > 45 || !isPublicIp(text)) return null;
  const address = parseAddress(text);
  if (!address) return null;
  if (list.lengths[address.bits].some((length) => list.prefixes.has(prefixKey(address, length)))) return true;
  return crawler.partial || Math.abs(at - list.at) > TRUSTED ? null : false;
}

const cache = new WeakMap<object, { until: number; lists: CrawlerLists }>();

async function readLists(rt: Runtime): Promise<{ wanted: boolean; lists: CrawlerLists }> {
  const keys = [WANTED, ...IDS.map(keyOf)];
  const rows = await rt.db.all<{ key: string; value: string }>(`SELECT key, value FROM instance WHERE key IN (${keys.map(() => "?").join(", ")})`, keys);
  const lists: CrawlerLists = new Map();
  for (const id of IDS) {
    const row = rows.find((r) => r.key === keyOf(id));
    if (!row) continue;
    let list: AddressList | undefined;
    lists.set(id, () => {
      if (list) return list;
      const { at, prefixes } = JSON.parse(row.value) as { at: number; prefixes: string[] };
      return (list = toList(at, prefixes));
    });
  }
  return { wanted: rows.some((r) => r.key === WANTED), lists };
}

/** The lists to compare with. The first time any website sends an address, they're fetched first. */
export async function crawlerLists(rt: Runtime, now = Date.now()): Promise<CrawlerLists> {
  const key = rt.dbKey ?? rt.db;
  const known = cache.get(key);
  if (known && known.until > now) return known.lists;
  let { wanted, lists } = await readLists(rt);
  if (!wanted) {
    const first = (await rt.db.run("INSERT INTO instance (key, value) VALUES (?, '1') ON CONFLICT (key) DO NOTHING", [WANTED])).changes > 0;
    // Another request is fetching them: what comes until then stays unknown.
    if (!first) return lists;
    await refreshCrawlerLists(rt, now);
    lists = (await readLists(rt)).lists;
  }
  cache.set(key, { until: now + CACHED, lists });
  return lists;
}

async function fetchList(url: string): Promise<string[]> {
  // Only this address: one that moved has to be changed in CRAWLER_LISTS.
  const res = await fetch(url, { redirect: "manual", signal: AbortSignal.timeout(TIMEOUT), headers: { Accept: "application/json", "User-Agent": "OpenRev" } });
  if (res.status !== 200 || !res.body) {
    await res.body?.cancel();
    throw new Error(`it answered ${res.status}`);
  }
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let text = "";
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.length;
    if (size > MAX_BYTES) {
      await reader.cancel();
      throw new Error("it's too big");
    }
    text += decoder.decode(value, { stream: true });
  }
  return parseList(text + decoder.decode());
}

/** Fetches the lists that are a day old. One that fails keeps what it had, and is tried again in an hour. */
export async function refreshCrawlerLists(rt: Runtime, now = Date.now()): Promise<void> {
  // The time is the first thing in the value, so the lists don't have to be read for it.
  const keys = IDS.map(keyOf);
  const rows = await rt.db.all<{ key: string; head: string }>(`SELECT key, SUBSTR(value, 1, 30) AS head FROM instance WHERE key IN (${keys.map(() => "?").join(", ")})`, keys);
  const fetchedAt = new Map(rows.map((r) => [r.key, Number(/^{"at":(\d+)/.exec(r.head)?.[1] ?? 0)]));
  const due = IDS.filter((id) => now - (fetchedAt.get(keyOf(id)) ?? 0) > FRESH);
  if (!due.length) return;
  const failed: string[] = [];
  const saved = await Promise.all(
    due.map(async (id): Promise<Statement[]> => {
      try {
        const value = JSON.stringify({ at: now, prefixes: await fetchList(CRAWLER_LISTS[id]) });
        return [{ sql: "INSERT INTO instance (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value", params: [keyOf(id), value] }];
      } catch (err) {
        failed.push(`${CRAWLER_LISTS[id]} (${err instanceof Error ? err.message : String(err)})`);
        return [];
      }
    }),
  );
  if (saved.flat().length) await rt.db.batch(saved.flat());
  if (failed.length) console.warn(`[openrev] couldn't fetch these lists of crawler addresses, so the ones from before stay: ${failed.join(", ")}`);
}
