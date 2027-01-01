import type { Runtime } from "../context";
import type { Database, Statement } from "../db/types";
import { hmacHex } from "../lib/crypto";
import { randomId, randomToken } from "../lib/ids";
import { forgetBefore, handSessionId, handSiteId } from "./by-hand";
import { answersNaming, eraseAnswers, unsay, type Mention } from "./form-answers";
import { erasePages } from "./health-erase";
import { getInstanceValue } from "./instance";
import { eraseErrors } from "./page-errors";
import type { NormalizedPayment } from "./payments";
import { deleteVisitorRecordings } from "./replay";
import { eraseStatements } from "./rollups";
import type { Site } from "./sites";
import { eraseFromFlags, eraseFromTests, flagsNaming } from "./tests";

/**
 * Erasing a person. Their visits, events, identity, recordings, answers to forms and which errors they had are deleted. Their payments stay, as amounts without
 * a name. A list of scrambled keys (the `erased` table) then keeps a later webhook, import or identify call from
 * bringing the name back.
 *
 * Anyone can call identify from a browser with any email and user id, and people share browsers. So only what has the
 * email, user id or visitor id that was asked for is erased. What's found with it but names someone else (`others`) is
 * only shown, for a person to decide.
 */

export interface Who {
  visitorId?: string | null;
  email?: string | null;
  userId?: string | null;
}

export interface EraseOptions {
  /** For a visitor: also what has the same email or user id. Default true. */
  related?: boolean;
  /** From `others`: what turned out to be the same person. */
  also?: { visitorIds?: string[]; emails?: string[]; userIds?: string[] };
  /** Erase although it may be a placeholder and not one person (`many`). */
  confirmMany?: boolean;
}

interface VisitorRow {
  id: string;
  name: string | null;
  email: string | null;
  user_id: string | null;
}

export interface EraseCounts {
  visitors: number;
  visits: number;
  events: number;
  recordings: number;
  /** Forms they answered. */
  answers: number;
  /** Written answers of others with one of their emails in it. The text is deleted. */
  mentions: number;
  /** Feature flags with them on the list of who always has it. */
  flags: number;
  payments: number;
  emails: string[];
  userIds: string[];
  others: { visitors: VisitorRow[]; emails: string[]; userIds: string[] };
  /** So many visitors, customers or names that an app may have sent the same email or user id for everyone. */
  many: boolean;
  /** One call does so much; there's more, so call again. */
  more: boolean;
  morePayments: boolean;
  moreVisitors: boolean;
}

export const MANY = 20;
const MANY_NAMES = 3;
/** Visitors or payments per call, to stay well under what D1 allows per request. */
const PER_CALL = 1500;
export const MAX_ALSO = 10;

export class MaybePlaceholder extends Error {
  constructor() {
    super("This email or user id may be a placeholder that many visitors, customers or names share, and not one person. Nothing was erased. Look at the preview, and send `confirm_many: true` if it's right.");
  }
}

type Customer = { provider: string; customer_id: string };
type Payment = { id: string; provider: string; transaction_id: string; customer_id: string | null; subscription_id: string | null; visitor_id: string | null; email: string | null; name: string | null };

interface Person {
  visitors: Map<string, VisitorRow | null>;
  /** Everything with these is erased, and they go on the list. */
  emails: string[];
  userIds: string[];
  /** The emails a payment of these visitors may have. Another one is someone else's payment. */
  ownEmails: string[];
  customers: Customer[];
  payments: Payment[];
  mentions: Mention[];
  flags: number;
  others: EraseCounts["others"];
  many: boolean;
  morePayments: boolean;
  moreVisitors: boolean;
}

/** What erasing left in place of a customer id: the same for all of a person's payments, so they count as one customer. */
const TOKEN = "erased_";
/** The whole shape: a payment provider may have customer ids of its own that begin like this. */
export const isErasedToken = (customerId: string | null | undefined) => /^erased_[0-9a-zA-Z]{16}$/.test(customerId ?? "");
const marks = (list: unknown[]) => list.map(() => "?").join(", ");
/** An IN condition for a list that may be empty. */
const inList = (column: string, list: string[]) => (list.length ? `${column} IN (${marks(list)})` : "1 = 0");
const chunks = <T>(list: T[], size: number) => Array.from({ length: Math.ceil(list.length / size) }, (_, i) => list.slice(i * size, i * size + size));
const cleanEmail = (email: string) => email.trim().toLowerCase();
const unique = (list: (string | null | undefined)[]) => [...new Set(list.filter((x): x is string => !!x))];
const customerKey = (c: Customer) => `${c.provider}:${c.customer_id}`;

/** Everything the website has about a person. Null when it has nothing. */
async function findPerson(db: Database, siteId: string, who: Who, { related = true, also = {} }: EraseOptions): Promise<Person | null> {
  const visitors: Person["visitors"] = new Map();
  const COLUMNS = "SELECT id, name, email, user_id FROM visitors WHERE site_id = ? AND";
  const byId = async (ids: string[]) => (await Promise.all(chunks(ids, 90).map((part) => db.all<VisitorRow>(`${COLUMNS} ${inList("id", part)}`, [siteId, ...part])))).flat();

  const asked = unique([who.visitorId, ...(also.visitorIds ?? [])]);
  const askedRows = asked.length ? await byId(asked) : [];
  for (const id of asked) visitors.set(id, askedRows.find((r) => r.id === id) ?? null);
  const askedEmails = unique(askedRows.map((r) => r.email && cleanEmail(r.email)));
  const emails = unique([who.email && cleanEmail(who.email), ...(also.emails ?? []).map(cleanEmail), ...(related ? askedEmails : [])]);
  const userIds = unique([who.userId, ...(also.userIds ?? []), ...(related ? askedRows.map((r) => r.user_id) : [])]);
  const ownEmails = unique([...emails, ...askedEmails]);
  const own = (email: string | null) => !email || ownEmails.includes(cleanEmail(email));

  if (emails.length + userIds.length) {
    const rows = await db.all<VisitorRow>(`${COLUMNS} (${inList("LOWER(email)", emails)} OR ${inList("user_id", userIds)}) LIMIT ${PER_CALL + 1}`, [siteId, ...emails, ...userIds]);
    for (const row of rows) visitors.set(row.id, row);
  }

  const payments = new Map<string, Payment>();
  const customers = new Map<string, Customer>();
  const others = { visitors: [] as VisitorRow[], emails: new Set<string>(), userIds: new Set<string>() };
  const PAYMENTS = "SELECT id, provider, transaction_id, customer_id, subscription_id, visitor_id, email, name FROM payments WHERE site_id = ? AND";
  const CUSTOMERS = "SELECT provider, customer_id, visitor_id, email FROM customers WHERE site_id = ? AND";
  type CustomerRow = Customer & { visitor_id: string | null; email: string | null };
  const addCustomer = (c: { provider: string; customer_id: string | null }) => {
    if (c.customer_id && !isErasedToken(c.customer_id)) customers.set(customerKey(c as Customer), { provider: c.provider, customer_id: c.customer_id });
  };

  /** Visitors who made the person's payments: theirs when nothing says otherwise, else for a person to decide. */
  const addPaying = async (ids: (string | null)[]) => {
    const linked = unique(ids).filter((id) => !visitors.has(id) && !others.visitors.some((v) => v.id === id)).slice(0, PER_CALL);
    const rows = new Map((await byId(linked)).map((r) => [r.id, r]));
    for (const id of linked) {
      const row = rows.get(id) ?? null;
      if (row && (!own(row.email) || (row.user_id && !userIds.includes(row.user_id)))) others.visitors.push(row);
      else visitors.set(id, row);
    }
  };

  if (emails.length) {
    const paid = await db.all<Payment>(`${PAYMENTS} ${inList("LOWER(email)", emails)} LIMIT ${PER_CALL + 1}`, [siteId, ...emails]);
    const known = await db.all<CustomerRow>(`${CUSTOMERS} ${inList("LOWER(email)", emails)} LIMIT ${PER_CALL + 1}`, [siteId, ...emails]);
    for (const p of paid) payments.set(p.id, p);
    for (const row of [...paid, ...known]) addCustomer(row);
    await addPaying([...paid, ...known].map((row) => row.visitor_id));
  }
  const moreVisitors = visitors.size > PER_CALL;
  if (moreVisitors) {
    // Those asked for go last: the others are found through them.
    for (const id of asked) visitors.delete(id);
    // Those without a name first: only a payment leads to them, and payments lose that link before the rest is done.
    const named = ([, row]: [string, VisitorRow | null]) => Number(!!(row?.email || row?.user_id));
    for (const [id] of [...visitors].sort((a, b) => named(a) - named(b)).slice(PER_CALL)) visitors.delete(id);
  }

  for (const part of chunks([...visitors.keys()], 90)) {
    for (const p of await db.all<Payment>(`${PAYMENTS} ${inList("visitor_id", part)} LIMIT ${PER_CALL + 1}`, [siteId, ...part])) {
      if (own(p.email)) {
        payments.set(p.id, p);
        addCustomer(p);
      } else others.emails.add(cleanEmail(p.email!));
    }
    for (const c of await db.all<CustomerRow>(`${CUSTOMERS} ${inList("visitor_id", part)} LIMIT ${PER_CALL + 1}`, [siteId, ...part])) {
      if (own(c.email)) addCustomer(c);
      else others.emails.add(cleanEmail(c.email!));
    }
  }
  // All payments of the same customer at the payment provider. Without `related`, a customer another visitor has too isn't
  // this visitor's alone.
  for (const part of chunks([...customers.values()], 40)) {
    const rows = await db.all<Payment>(`${PAYMENTS} (${part.map(() => "(provider = ? AND customer_id = ?)").join(" OR ")}) LIMIT ${PER_CALL + 1}`, [
      siteId,
      ...part.flatMap((c) => [c.provider, c.customer_id]),
    ]);
    const shared = new Set(related ? [] : rows.filter((p) => p.visitor_id && !visitors.has(p.visitor_id)).map((p) => customerKey(p as Customer)));
    for (const key of shared) customers.delete(key);
    // Visitors that only such a payment leads to: it loses its link, so they're erased with it.
    if (related) await addPaying(rows.map((p) => p.visitor_id));
    for (const p of rows) {
      if (shared.has(customerKey(p as Customer))) continue;
      payments.set(p.id, p);
      if (!own(p.email)) others.emails.add(cleanEmail(p.email!));
    }
  }
  // An install can have two visitors: the website's, and the app's own from before a link said who it was. What they did
  // until then stays with the second. Someone else can have opened the link, so it's for a person to decide.
  for (const part of related ? chunks([...visitors.keys()], 40) : []) {
    const rows = await db.all<{ visitor_id: string; app_visitor_id: string }>(
      `SELECT visitor_id, app_visitor_id FROM installs WHERE site_id = ? AND app_visitor_id IS NOT NULL AND (${inList("visitor_id", part)} OR ${inList("app_visitor_id", part)}) LIMIT ${MANY}`,
      [siteId, ...part, ...part],
    );
    const ids = unique(rows.flatMap((i) => [i.visitor_id, i.app_visitor_id])).filter((id) => !visitors.has(id) && !others.visitors.some((v) => v.id === id));
    const named = new Map((await byId(ids)).map((v) => [v.id, v]));
    for (const id of ids) others.visitors.push(named.get(id) ?? { id, name: null, email: null, user_id: null });
  }
  for (const row of visitors.values()) {
    if (related && row?.email && !own(row.email)) others.emails.add(cleanEmail(row.email));
    if (related && row?.user_id && !userIds.includes(row.user_id)) others.userIds.add(row.user_id);
  }

  // Their own answers go as a whole.
  const mentions = (await answersNaming(db, siteId, emails)).filter((m) => !visitors.has(m.visitor_id));
  const flags = await flagsNaming(db, siteId, [...emails, ...userIds]);
  const known = flags + mentions.length + payments.size + customers.size + others.visitors.length + [...visitors.values()].filter(Boolean).length > 0;
  if (!known && !(await hasVisits(db, siteId, [...visitors.keys()]))) return null;
  const all = [...payments.values()];
  return {
    visitors,
    emails,
    userIds,
    ownEmails,
    customers: [...customers.values()],
    payments: all.slice(0, PER_CALL),
    mentions,
    flags,
    others: { visitors: others.visitors.slice(0, MANY), emails: [...others.emails].slice(0, MANY), userIds: [...others.userIds].slice(0, MANY) },
    many: Math.max(visitors.size, customers.size) > MANY || new Set(all.map((p) => p.name?.trim().toLowerCase()).filter(Boolean)).size > MANY_NAMES,
    morePayments: all.length > PER_CALL,
    moreVisitors,
  };
}

async function hasVisits(db: Database, siteId: string, visitors: string[]): Promise<boolean> {
  if (!visitors.length) return false;
  const part = visitors.slice(0, 30);
  const own = inList("visitor_id", part);
  const visit = await db.first(
    `SELECT 1 AS yes WHERE EXISTS (SELECT 1 FROM sessions WHERE site_id = ? AND ${own}) OR EXISTS (SELECT 1 FROM events WHERE site_id = ? AND ${own})
       OR EXISTS (SELECT 1 FROM replay_recordings WHERE site_id = ? AND deleted_at IS NULL AND ${own})`,
    [siteId, ...part, siteId, ...part, siteId, ...part],
  );
  if (visit) return true;
  // What heatmaps, forms, failed payments, errors and app installs keep can be there when the visit isn't any more.
  const kept = await db.first(
    `SELECT 1 AS yes WHERE EXISTS (SELECT 1 FROM heat_views WHERE site_id = ? AND ${own}) OR EXISTS (SELECT 1 FROM heat_pictures WHERE site_id = ? AND deleted_at IS NULL AND ${own})
       OR EXISTS (SELECT 1 FROM form_responses WHERE site_id = ? AND ${own})`,
    [siteId, ...part, siteId, ...part, siteId, ...part],
  );
  if (kept) return true;
  return !!(await db.first(
    `SELECT 1 AS yes WHERE EXISTS (SELECT 1 FROM installs WHERE site_id = ? AND (${own} OR ${inList("app_visitor_id", part)})) OR EXISTS (SELECT 1 FROM failed_payments WHERE site_id = ? AND ${own})
       OR EXISTS (SELECT 1 FROM error_visits WHERE site_id = ? AND ${own})`,
    [siteId, ...part, ...part, siteId, ...part, siteId, ...part],
  ));
}

async function count(db: Database, siteId: string, person: Person): Promise<EraseCounts> {
  const sum = { visits: 0, events: 0, recordings: 0, answers: 0 };
  // D1 takes 100 values per statement.
  for (const part of chunks([...person.visitors.keys()], 24)) {
    const own = inList("visitor_id", part);
    const row = await db.first<typeof sum>(
      `SELECT (SELECT COUNT(*) FROM sessions WHERE site_id = ? AND ${own}) AS visits,
              (SELECT COUNT(*) FROM events WHERE site_id = ? AND ${own}) AS events,
              (SELECT COUNT(*) FROM replay_recordings WHERE site_id = ? AND deleted_at IS NULL AND ${own}) AS recordings,
              (SELECT COUNT(*) FROM form_responses WHERE site_id = ? AND ${own}) AS answers`,
      [siteId, ...part, siteId, ...part, siteId, ...part, siteId, ...part],
    );
    for (const key of ["visits", "events", "recordings", "answers"] as const) sum[key] += Number(row?.[key] ?? 0);
  }
  return {
    visitors: person.visitors.size,
    ...sum,
    mentions: person.mentions.length,
    flags: person.flags,
    payments: person.payments.length,
    emails: person.emails,
    userIds: person.userIds,
    others: person.others,
    many: person.many,
    more: person.morePayments || person.moreVisitors,
    morePayments: person.morePayments,
    moreVisitors: person.moreVisitors,
  };
}

/** What erasing would delete, without deleting it. */
export async function previewErase(rt: Runtime, site: Site, who: Who, options: EraseOptions = {}): Promise<EraseCounts | null> {
  const person = await findPerson(rt.db, site.id, who, options);
  return person && count(rt.db, site.id, person);
}

const NO_VISIT = "visitor_id = NULL, first_session_id = NULL, last_session_id = NULL, touch_session_id = NULL, match_method = NULL, match_set_by = NULL, match_before = NULL";
const NAMELESS = `${NO_VISIT}, email = NULL, name = NULL, ref = NULL, description = NULL, match_reason = 'erased', customer_id = ?`;

/** Erases a person. Null when the website has nothing about them. */
export async function erasePerson(rt: Runtime, site: Site, who: Who, options: EraseOptions = {}): Promise<EraseCounts | null> {
  const db = rt.db;
  const person = await findPerson(db, site.id, who, options);
  if (!person) return null;
  if (person.many && !options.confirmMany) throw new MaybePlaceholder();
  const counts = await count(db, site.id, person);
  const { emails, ownEmails, customers, payments } = person;

  // First the list, so that a webhook that arrives now is already refused the name.
  // Failed payments too: another event of one may not say whose it was, and would store its id again.
  const failed: { provider: string; payment_id: string }[] = [];
  const FAILED = "SELECT provider, payment_id FROM failed_payments WHERE payment_id IS NOT NULL AND site_id = ? AND";
  for (const part of chunks([...person.visitors.keys()], 90)) failed.push(...(await db.all<(typeof failed)[number]>(`${FAILED} ${inList("visitor_id", part)}`, [site.id, ...part])));
  for (const part of chunks(customers, 40))
    failed.push(...(await db.all<(typeof failed)[number]>(`${FAILED} (${part.map(() => "(provider = ? AND customer_id = ?)").join(" OR ")})`, [site.id, ...part.flatMap((c) => [c.provider, c.customer_id])])));
  const key = await eraseKey(db, true);
  const hashes = await scramble(key!, [
    ...emails.map((email) => `email:${email}`),
    ...person.userIds.map((id) => `user:${id}`),
    ...[...person.visitors].flatMap(([id, row]) => [
      `visitor:${id}`,
      // The same browser with the same name again, also when the email itself isn't erased.
      ...unique([row?.email && cleanEmail(row.email)]).map((email) => `visitor:${id}:email:${email}`),
      ...(row?.user_id ? [`visitor:${id}:user:${row.user_id}`] : []),
    ]),
    ...customers.map((c) => `customer:${customerKey(c)}`),
    ...unique(failed.map((f) => `payment:${f.provider}:${f.payment_id}`)),
    ...payments.flatMap((p) => [`payment:${p.provider}:${p.transaction_id}`, ...(p.subscription_id ? [`subscription:${p.provider}:${p.subscription_id}`] : [])]),
  ]);
  const chosen = (await tokenOf(db, site.id, hashes)) ?? TOKEN + randomId(16);
  await addToList(db, site.id, hashes, chosen);
  // The one that's stored: erasing the same person twice at once would otherwise make two customers of them.
  const token = (await tokenOf(db, site.id, hashes)) ?? chosen;

  if (person.flags) await eraseFromFlags(db, site.id, [...emails, ...person.userIds]);

  // What other people wrote with one of their emails in it.
  for (const part of chunks(person.mentions, 25)) await db.batch(part.flatMap((m) => unsay(site.id, m)));

  for (const part of chunks(payments, 90)) {
    await db.run(`UPDATE payments SET ${NAMELESS} WHERE site_id = ? AND id IN (${marks(part)})`, [token, site.id, ...part.map((p) => p.id)]);
    // A source that was named by hand for one of them, unless another payment has it too.
    await db.run(`DELETE FROM sessions WHERE site_id = ? AND id IN (${marks(part)}) AND NOT EXISTS (SELECT 1 FROM payments p WHERE p.site_id = ? AND p.last_session_id = sessions.id)`, [
      handSiteId(site.id),
      ...part.map((p) => handSessionId(p.id)),
      site.id,
    ]);
  }
  // The rest is found through the visitors, so they stay until the last payment is done. Except those only a payment
  // led to: with its link gone, the next call wouldn't find them.
  const asked = [who.visitorId, ...(options.also?.visitorIds ?? [])];
  const now = [...person.visitors].filter(([id, row]) => !person.morePayments || (!row?.email && !row?.user_id && !asked.includes(id))).map(([id]) => id);
  for (const part of chunks(customers, 40)) {
    const theirs = `site_id = ? AND (${part.map(() => "(provider = ? AND customer_id = ?)").join(" OR ")})`;
    const params = [site.id, ...part.flatMap((c) => [c.provider, c.customer_id])];
    // Test payments in every call: the next one may not find this customer any more. The customers themselves lead to the
    // payments that are left.
    await db.batch((person.morePayments ? ["test_payments", "failed_payments"] : ["test_payments", "failed_payments", "customers"]).map((table) => ({ sql: `DELETE FROM ${table} WHERE ${theirs}`, params })));
  }
  const mine = `(email IS NULL OR ${inList("LOWER(email)", ownEmails)})`;
  for (const part of chunks(now, 40)) {
    const theirs = inList("visitor_id", part);
    // Recordings before the visits: they're found through them.
    await deleteVisitorRecordings(rt, site.id, part);
    const own = (table: string): Statement => ({ sql: `DELETE FROM ${table} WHERE site_id = ? AND ${theirs}`, params: [site.id, ...part] });
    const hold = (table: string, column: string): Statement => ({ sql: `UPDATE ${table} SET site_id = site_id WHERE site_id = ? AND ${inList(column, part)}`, params: [site.id, ...part] });
    const named = await erasePages(db, site.id, part);
    await db.batch([
      ...named,
      // Everything stored per visitor is in this list. First the daily totals: the days are found through the visits.
      ...eraseStatements(site.id, part),
      // Payments that arrived while this ran. Someone else's from the same browser keeps its name and loses the visit.
      { sql: `UPDATE payments SET ${NAMELESS} WHERE site_id = ? AND ${theirs} AND ${mine}`, params: [token, site.id, ...part, ...ownEmails] },
      { sql: `UPDATE payments SET ${NO_VISIT}, match_reason = NULL WHERE site_id = ? AND ${theirs}`, params: [site.id, ...part] },
      // Undoing a source set by hand mustn't bring the visitor back.
      ...forgetBefore(site.id, part),
      { sql: `DELETE FROM customers WHERE site_id = ? AND ${theirs} AND ${mine}`, params: [site.id, ...part, ...ownEmails] },
      { sql: `UPDATE customers SET visitor_id = NULL WHERE site_id = ? AND ${theirs}`, params: [site.id, ...part] },
      own("test_payments"),
      // Before the visits: where there were no cookies, they're found through them.
      // On PostgreSQL a test can be noted for a visit at this very moment. It holds the visit: after this it's there.
      ...(db.dialect === "postgres" ? [hold("sessions", "visitor_id"), hold("visitors", "id"), hold("sessions", "visitor_id")] : []),
      eraseFromTests.byVisit(site.id, part),
      // First the visits and the visitor, then what's stored for them. On PostgreSQL something can be saved at this very
      // moment: it holds its visit, or the visitor when the visit is new, so this waits for it. What follows then finds
      // it, a new visit too.
      own("sessions"),
      { sql: `DELETE FROM visitors WHERE site_id = ? AND ${inList("id", part)}`, params: [site.id, ...part] },
      own("sessions"),
      own("checkout_refs"),
      own("failed_payments"),
      own("events"),
      { sql: `DELETE FROM installs WHERE site_id = ? AND (${theirs} OR ${inList("app_visitor_id", part)})`, params: [site.id, ...part, ...part] },
      ...eraseAnswers(site.id, part),
      ...eraseErrors(site.id, part),
      eraseFromTests.byVisitor(site.id, part),
    ]);
    // One that started in between. Without the visit no other can start.
    await deleteVisitorRecordings(rt, site.id, part);
  }
  if (emails.length && !person.moreVisitors && !person.morePayments) {
    await db.batch([
      { sql: `UPDATE payments SET ${NAMELESS} WHERE site_id = ? AND ${inList("LOWER(email)", emails)}`, params: [token, site.id, ...emails] },
      { sql: `DELETE FROM customers WHERE site_id = ? AND ${inList("LOWER(email)", emails)}`, params: [site.id, ...emails] },
    ]);
  }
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

async function tokensOf(db: Database, siteId: string, hashes: string[]): Promise<Map<string, string>> {
  const found = new Map<string, string>();
  for (const part of chunks([...new Set(hashes)], 90)) {
    const rows = await db.all<{ hash: string; token: string }>(`SELECT hash, token FROM erased WHERE site_id = ? AND hash IN (${marks(part)})`, [siteId, ...part]);
    for (const row of rows) found.set(row.hash, row.token);
  }
  return found;
}
const tokenOf = async (db: Database, siteId: string, hashes: string[]): Promise<string | null> => [...(await tokensOf(db, siteId, hashes)).values()][0] ?? null;

async function addToList(db: Database, siteId: string, hashes: string[], token: string) {
  const now = Date.now();
  const listed: Statement[] = chunks(hashes, 20).map((part) => ({
    sql: `INSERT INTO erased (site_id, hash, token, created_at) VALUES ${part.map(() => "(?, ?, ?, ?)").join(", ")} ON CONFLICT (site_id, hash) DO NOTHING`,
    params: part.flatMap((hash) => [siteId, hash, token, now]),
  }));
  for (const part of chunks(listed, 50)) await db.batch(part);
}

/** Whether anyone was erased lately: what was checked before that and stored after needs a second look. */
const erasedLately = async (db: Database, siteId: string) =>
  !!(await db.first("SELECT 1 AS yes FROM erased WHERE site_id = ? AND created_at > ? LIMIT 1", [siteId, Date.now() - 10 * 60_000]));

/** A browser's id says who it is only when nothing else does: someone else may use it now. */
const identityKeys = (visitorId?: string | null, email?: string | null, userId?: string | null) => [
  ...(email ? [`email:${cleanEmail(email)}`] : []),
  ...(userId ? [`user:${userId}`] : []),
  ...(visitorId && email ? [`visitor:${visitorId}:email:${cleanEmail(email)}`] : []),
  ...(visitorId && userId ? [`visitor:${visitorId}:user:${userId}`] : []),
  ...(visitorId && !email && !userId ? [`visitor:${visitorId}`] : []),
];

/** Whether someone was erased: identify calls for them are ignored, whether they come from the browser or a server. */
export async function wasErased(db: Database, siteId: string, who: Who): Promise<boolean> {
  const key = await eraseKey(db);
  return !!key && !!(await tokenOf(db, siteId, await scramble(key, identityKeys(who.visitorId, who.email, who.userId))));
}

/** Takes an erased person's name off a visitor (an SQL expression). Someone else who uses the browser by now keeps theirs. */
function unnameVisitor(siteId: string, visitor: string, params: string[], who: { email?: string | null; userId?: string | null; name?: string | null }): Statement {
  const [email, userId, name] = [who.email ? cleanEmail(who.email) : "", who.userId ?? "", who.name ?? ""];
  return {
    sql: `UPDATE visitors SET user_id = CASE WHEN user_id = ? THEN NULL ELSE user_id END, email = CASE WHEN LOWER(email) = ? THEN NULL ELSE email END, name = NULL, image = NULL, props = NULL
           WHERE site_id = ? AND id = ${visitor} AND (LOWER(email) = ? OR user_id = ? OR name = ?)`,
    params: [userId, email, siteId, ...params, email, userId, name],
  };
}

/** After an identify call was stored: takes the name off again when the person was erased in the meantime. */
export async function unnameErased(db: Database, siteId: string, who: Who & { visitorId: string; name?: string | null }): Promise<void> {
  if ((await erasedLately(db, siteId)) && (await wasErased(db, siteId, who))) await db.batch([unnameVisitor(siteId, "?", [who.visitorId], who)]);
}

// Cut like recordPayment stores them.
const providerKey = (kind: string, p: NormalizedPayment, value: string | null | undefined) => (value ? [`${kind}:${p.provider}:${value.slice(0, 200)}`] : []);
/** The ids that belong to this payment's person alone. */
const paymentKeys = (p: NormalizedPayment) => [
  ...providerKey("payment", p, p.transactionId),
  ...providerKey("payment", p, p.relatedTransactionId),
  ...providerKey("customer", p, p.customerId),
  ...providerKey("subscription", p, p.subscriptionId),
];

/** The token of each payment whose person was erased, or null. Any of its ids can tell. */
async function erasedTokens(db: Database, siteId: string, payments: NormalizedPayment[]): Promise<(string | null)[]> {
  const key = payments.length ? await eraseKey(db) : null;
  if (!key) return payments.map(() => null);
  const strong = await Promise.all(
    payments.map((p) => {
      const email = p.email?.slice(0, 254);
      return scramble(key, [...paymentKeys(p), ...(p.userIds ?? []).flatMap((id) => identityKeys(p.visitorId, null, id)), ...(email ? identityKeys(p.visitorId, email) : [])]);
    }),
  );
  const weak = await Promise.all(payments.map((p) => scramble(key, p.visitorId && !p.email && !p.userIds?.length ? identityKeys(p.visitorId) : [])));
  const listed = await tokensOf(db, siteId, [...strong.flat(), ...weak.flat()]);
  return Promise.all(
    payments.map(async (p, i) => {
      const first = (hashes: string[]) => hashes.map((hash) => listed.get(hash)).find(Boolean) ?? null;
      const token = first(strong[i]);
      const all = token ?? first(weak[i]);
      // Their new customer or subscription is known from now on too: its next payment may have another email, or none.
      const learned = all ? await scramble(key, token ? paymentKeys(p) : providerKey("payment", p, p.transactionId)) : [];
      const fresh = learned.filter((hash) => !listed.has(hash));
      if (fresh.length) await addToList(db, siteId, fresh, all!);
      return all;
    }),
  );
}

/** Payments as they may be stored: without anything that names a person who was erased. The amounts count either way. */
export async function withoutErased(db: Database, siteId: string, payments: NormalizedPayment[]): Promise<NormalizedPayment[]> {
  const tokens = await erasedTokens(db, siteId, payments);
  return payments.map((p, i) => (tokens[i] ? { ...p, visitorId: null, sessionId: null, customerId: tokens[i], userIds: [], email: null, name: null, ref: null, description: null } : p));
}

/** Whether a payment is of someone who was erased. */
export const isOfErased = async (db: Database, siteId: string, p: NormalizedPayment): Promise<boolean> => (await erasedTokens(db, siteId, [p]))[0] !== null;

/** After payments were stored: takes the name off those whose person was erased in the meantime. True if there were any. */
export async function unnamePayments(db: Database, siteId: string, sent: NormalizedPayment[]): Promise<boolean> {
  if (!sent.length || !(await erasedLately(db, siteId))) return false;
  const tokens = await erasedTokens(db, siteId, sent);
  const fixes = sent.flatMap((p, i): Statement[] =>
    tokens[i]
      ? [
          // The visitor first: it's found through the payment. recordPayment gave it the payment's email and name.
          unnameVisitor(siteId, "(SELECT visitor_id FROM payments WHERE site_id = ? AND provider = ? AND transaction_id = ?)", [siteId, p.provider, p.transactionId.slice(0, 200)], {
            email: p.email?.trim().slice(0, 254),
            name: p.name,
          }),
          { sql: `UPDATE payments SET ${NAMELESS} WHERE site_id = ? AND provider = ? AND transaction_id = ?`, params: [tokens[i], siteId, p.provider, p.transactionId.slice(0, 200)] },
          ...(p.customerId ? [{ sql: "DELETE FROM customers WHERE site_id = ? AND provider = ? AND customer_id = ?", params: [siteId, p.provider, p.customerId.slice(0, 200)] }] : []),
        ]
      : [],
  );
  for (const part of chunks(fixes, 50)) await db.batch(part);
  return fixes.length > 0;
}
