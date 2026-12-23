import type { Runtime } from "../context";
import type { Database, Statement } from "../db/types";
import { hmacHex } from "../lib/crypto";
import { randomId, randomToken } from "../lib/ids";
import { getInstanceValue } from "./instance";
import type { NormalizedPayment } from "./payments";
import { deleteVisitorRecordings } from "./replay";
import type { Site } from "./sites";

/**
 * Erasing a person. Their visits, events, identity and recordings are deleted. Their payments stay, as amounts without
 * a name. A list of scrambled keys (the `erased` table) then keeps a later webhook, import or identify call from
 * bringing the name back.
 */

export interface Who {
  visitorId?: string | null;
  email?: string | null;
  userId?: string | null;
}

export interface EraseOptions {
  /** Also the other visitors with the same email or user id, and the payments with that email. Default true. */
  related?: boolean;
}

export interface EraseCounts {
  visitors: number;
  visits: number;
  events: number;
  recordings: number;
  payments: number;
  emails: string[];
  userIds: string[];
}

/** More visitors than this don't share an email or user id because they're one person: an app sent a placeholder. */
export const MAX_SAME_PERSON = 20;

export class TooManyVisitors extends Error {
  constructor() {
    super(`More than ${MAX_SAME_PERSON} visitors or customers share this email or user id, so it may be a placeholder and not one person. Nothing was erased.`);
  }
}

type PaymentKeys = { id: string; provider: string; transaction_id: string; customer_id: string | null; subscription_id: string | null };
type Customer = { provider: string; customer_id: string };

interface Person {
  visitors: string[];
  emails: string[];
  userIds: string[];
  customers: Customer[];
  payments: PaymentKeys[];
}

/** What erasing left in place of a customer id: the same for all of a person's payments, so they count as one customer. */
export const TOKEN = "erased_";
const marks = (list: unknown[]) => list.map(() => "?").join(", ");
/** An IN condition for a list that may be empty. */
const inList = (column: string, list: string[]) => (list.length ? `${column} IN (${marks(list)})` : "1 = 0");
const chunks = <T>(list: T[], size: number) => Array.from({ length: Math.ceil(list.length / size) }, (_, i) => list.slice(i * size, i * size + size));
const cleanEmail = (email: string) => email.trim().toLowerCase();

/** Everything the website has about a person. Null when it has nothing. */
async function findPerson(db: Database, siteId: string, who: Who, related: boolean): Promise<Person | null> {
  const visitors = new Set<string>(who.visitorId ? [who.visitorId] : []);
  const emails = new Set<string>(who.email ? [cleanEmail(who.email)] : []);
  const userIds = new Set<string>(who.userId ? [who.userId] : []);
  const customers = new Map<string, Customer>();
  let payments: PaymentKeys[] = [];
  let found = false;
  // One step finds what the next one needs: a visitor's payment has an email, which another visitor has too.
  for (let step = 0; step < 4; step++) {
    const before = `${visitors.size} ${emails.size} ${userIds.size} ${customers.size}`;
    const [v, e, u] = [[...visitors], [...emails], [...userIds]];
    const rows = await db.all<{ id: string; email: string | null; user_id: string | null }>(
      `SELECT id, email, user_id FROM visitors WHERE site_id = ? AND (${inList("id", v)}${related ? ` OR ${inList("LOWER(email)", e)} OR ${inList("user_id", u)}` : ""}) LIMIT ${MAX_SAME_PERSON + 1}`,
      [siteId, ...v, ...(related ? [...e, ...u] : [])],
    );
    const byCustomer = [...customers.values()];
    const known = await db.all<Customer & { email: string | null }>(
      `SELECT provider, customer_id, email FROM customers WHERE site_id = ? AND (${inList("visitor_id", v)}${related ? ` OR ${inList("LOWER(email)", e)}` : ""}) LIMIT ${MAX_SAME_PERSON + 1}`,
      [siteId, ...v, ...(related ? e : [])],
    );
    payments = await db.all<PaymentKeys & { email: string | null }>(
      `SELECT id, provider, transaction_id, customer_id, subscription_id, email FROM payments WHERE site_id = ? AND (${inList("visitor_id", v)}${related ? ` OR ${inList("LOWER(email)", e)}` : ""}${byCustomer
        .map(() => " OR (provider = ? AND customer_id = ?)")
        .join("")})`,
      [siteId, ...v, ...(related ? e : []), ...byCustomer.flatMap((c) => [c.provider, c.customer_id])],
    );
    found ||= rows.length + known.length + payments.length > 0;
    for (const row of rows) {
      visitors.add(row.id);
      if (row.email) emails.add(cleanEmail(row.email));
      if (row.user_id) userIds.add(row.user_id);
    }
    for (const row of [...known, ...(payments as (PaymentKeys & { email: string | null })[])]) {
      if (row.customer_id && !row.customer_id.startsWith(TOKEN)) customers.set(`${row.provider}:${row.customer_id}`, { provider: row.provider, customer_id: row.customer_id });
      if (row.email) emails.add(cleanEmail(row.email));
    }
    // Also keeps every statement under D1's 100 parameters.
    if (Math.max(visitors.size, emails.size, userIds.size, customers.size) > MAX_SAME_PERSON) throw new TooManyVisitors();
    if (before === `${visitors.size} ${emails.size} ${userIds.size} ${customers.size}`) break;
  }
  if (!found) return null;
  return { visitors: [...visitors], emails: related ? [...emails] : [], userIds: related ? [...userIds] : [], customers: [...customers.values()], payments };
}

async function count(db: Database, siteId: string, person: Person): Promise<EraseCounts> {
  const own = inList("visitor_id", person.visitors);
  const row = await db.first<{ visits: number; events: number; recordings: number }>(
    `SELECT (SELECT COUNT(*) FROM sessions WHERE site_id = ? AND ${own}) AS visits,
            (SELECT COUNT(*) FROM events WHERE site_id = ? AND ${own}) AS events,
            (SELECT COUNT(*) FROM replay_recordings WHERE site_id = ? AND deleted_at IS NULL AND ${own}) AS recordings`,
    [siteId, ...person.visitors, siteId, ...person.visitors, siteId, ...person.visitors],
  );
  return {
    visitors: person.visitors.length,
    visits: Number(row?.visits ?? 0),
    events: Number(row?.events ?? 0),
    recordings: Number(row?.recordings ?? 0),
    payments: person.payments.length,
    emails: person.emails,
    userIds: person.userIds,
  };
}

/** What erasing would delete, without deleting it. */
export async function previewErase(rt: Runtime, site: Site, who: Who, { related = true }: EraseOptions = {}): Promise<EraseCounts | null> {
  const person = await findPerson(rt.db, site.id, who, related);
  return person && count(rt.db, site.id, person);
}

/** Erases a person. Null when the website has nothing about them. */
export async function erasePerson(rt: Runtime, site: Site, who: Who, { related = true }: EraseOptions = {}): Promise<EraseCounts | null> {
  const db = rt.db;
  const person = await findPerson(db, site.id, who, related);
  if (!person) return null;
  const counts = await count(db, site.id, person);
  const { visitors, emails, customers, payments } = person;

  // First the list, so that a webhook that arrives now is already refused the name.
  const key = await eraseKey(db, true);
  const hashes = await scramble(key!, [
    ...visitors.map((id) => `visitor:${id}`),
    ...emails.map((email) => `email:${email}`),
    ...person.userIds.map((id) => `user:${id}`),
    ...customers.map((c) => `customer:${c.provider}:${c.customer_id}`),
    ...payments.flatMap((p) => [`payment:${p.provider}:${p.transaction_id}`, ...(p.subscription_id ? [`subscription:${p.provider}:${p.subscription_id}`] : [])]),
  ]);
  const token = (await tokenOf(db, site.id, hashes)) ?? TOKEN + randomId(16);
  const now = Date.now();
  const listed: Statement[] = chunks(hashes, 20).map((part) => ({
    sql: `INSERT INTO erased (site_id, hash, token, created_at) VALUES ${part.map(() => "(?, ?, ?, ?)").join(", ")} ON CONFLICT (site_id, hash) DO NOTHING`,
    params: part.flatMap((hash) => [site.id, hash, token, now]),
  }));
  for (const part of chunks(listed, 50)) await db.batch(part);

  // Recordings before the visits: they're found through them.
  for (const id of visitors) await deleteVisitorRecordings(rt, site.id, id);

  const nameless = "visitor_id = NULL, first_session_id = NULL, last_session_id = NULL, touch_session_id = NULL, email = NULL, name = NULL, ref = NULL, description = NULL, match_method = NULL, match_reason = 'erased', customer_id = ?";
  for (const part of chunks(payments, 90)) {
    await db.run(`UPDATE payments SET ${nameless} WHERE site_id = ? AND id IN (${marks(part)})`, [token, site.id, ...part.map((p) => p.id)]);
  }
  const own = (table: string): Statement => ({ sql: `DELETE FROM ${table} WHERE site_id = ? AND ${inList("visitor_id", visitors)}`, params: [site.id, ...visitors] });
  await db.batch([
    // Those that arrived while this ran.
    { sql: `UPDATE payments SET ${nameless} WHERE site_id = ? AND (${inList("visitor_id", visitors)} OR ${inList("LOWER(email)", emails)})`, params: [token, site.id, ...visitors, ...emails] },
    {
      sql: `DELETE FROM customers WHERE site_id = ? AND (${inList("visitor_id", visitors)} OR ${inList("LOWER(email)", emails)}${customers.map(() => " OR (provider = ? AND customer_id = ?)").join("")})`,
      params: [site.id, ...visitors, ...emails, ...customers.flatMap((c) => [c.provider, c.customer_id])],
    },
    own("checkout_refs"),
    own("events"),
    own("sessions"),
    { sql: `DELETE FROM visitors WHERE site_id = ? AND ${inList("id", visitors)}`, params: [site.id, ...visitors] },
  ]);
  return counts;
}

// ---- keeping them out -----------------------------------------------------------

const KEY = "erase_key";

/** The key that scrambles the list, or null while nothing was ever erased here. It isn't OPENREV_SECRET, which can change. */
async function eraseKey(db: Database, create = false): Promise<string | null> {
  const key = await getInstanceValue(db, KEY);
  if (key || !create) return key;
  await db.run("INSERT INTO instance (key, value) VALUES (?, ?) ON CONFLICT (key) DO NOTHING", [KEY, randomToken(32)]);
  return getInstanceValue(db, KEY);
}

const scramble = async (key: string, values: string[]) => Promise.all([...new Set(values)].map((value) => hmacHex("SHA-256", key, value)));

async function tokenOf(db: Database, siteId: string, hashes: string[]): Promise<string | null> {
  for (const part of chunks(hashes, 90)) {
    const row = await db.first<{ token: string }>(`SELECT token FROM erased WHERE site_id = ? AND hash IN (${marks(part)}) LIMIT 1`, [siteId, ...part]);
    if (row) return row.token;
  }
  return null;
}

/** Whether someone was erased: identify calls for them are ignored, whether they come from the browser or a server. */
export async function wasErased(db: Database, siteId: string, who: Who): Promise<boolean> {
  const key = await eraseKey(db);
  if (!key) return false;
  const values = [who.visitorId && `visitor:${who.visitorId}`, who.email && `email:${cleanEmail(who.email)}`, who.userId && `user:${who.userId}`].filter((x) => !!x) as string[];
  return !!(await tokenOf(db, siteId, await scramble(key, values)));
}

/**
 * A payment as it may be stored: without anything that names the person when they were erased. The amount counts either
 * way. Any of the payment's ids can tell, so a renewal, a refund or an import that names them differently is caught too.
 */
export async function withoutErased(db: Database, siteId: string, p: NormalizedPayment): Promise<NormalizedPayment> {
  const key = await eraseKey(db);
  if (!key) return p;
  // Cut like recordPayment stores them.
  const id = (kind: string, value: string | null | undefined) => (value ? [`${kind}:${p.provider}:${value.slice(0, 200)}`] : []);
  const values = [
    ...(p.visitorId ? [`visitor:${p.visitorId}`] : []),
    ...(p.email ? [`email:${cleanEmail(p.email).slice(0, 254)}`] : []),
    ...id("payment", p.transactionId),
    ...id("payment", p.relatedTransactionId),
    ...id("customer", p.customerId),
    ...id("subscription", p.subscriptionId),
  ];
  const token = await tokenOf(db, siteId, await scramble(key, values));
  if (!token) return p;
  return { ...p, visitorId: null, sessionId: null, customerId: token, email: null, name: null, ref: null, description: null };
}
