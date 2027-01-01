import { createTest, startTest } from "../src/server/services/tests";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { Runtime } from "../src/server/context";
import type { Database } from "../src/server/db/types";
import { getProvider } from "../src/server/providers";
import { erasePerson } from "../src/server/services/erase";
import { lookAtFailedPayments, recordFailed } from "../src/server/services/failed-payments";
import { recordAnswer, recordShown } from "../src/server/services/form-answers";
import { createForm, updateForm } from "../src/server/services/forms";
import { addView } from "../src/server/services/heatmap";
import { identifyVisitor, ingestEvent, recordServerGoal } from "../src/server/services/ingest";
import { encryptConfig } from "../src/server/services/integrations";
import { recordPayment } from "../src/server/services/payments";
import { startRecording } from "../src/server/services/replay";
import { getSite, type Site } from "../src/server/services/sites";
import { realPostgresDb, TEST_DATABASE_URL, testDb, testRuntime } from "./helpers";
import { pgliteDb } from "./pglite";
import { split } from "./split";

const CHROME = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36";
const JANE = "jane@example.com";
const VISITOR = "visitor-laptop";
const STRIPE = { apiKey: "rk_live_x", webhookSecret: "whsec_x" };
/** Everything a visitor id or something the person wrote is stored in, but test payments: those may keep the ids of the test for 30 days. */
const TABLES = [
  "visitors", "sessions", "events", "payments", "customers", "checkout_refs", "payment_links", "installs",
  "failed_payments", "replay_recordings", "heat_views", "heat_pictures", "form_responses", "form_answers", "error_visits", "error_days", "test_visitors",
];
/** A test's visitors have no website of their own. */
const ROWS: Record<string, string> = { test_visitors: "SELECT CASE WHEN v.unit NOT LIKE 'session-%' THEN v.unit END AS visitor_id, CASE WHEN v.unit LIKE 'session-%' THEN v.unit END AS session_id, v.goal_at FROM test_visitors v JOIN tests t ON t.id = v.test_id WHERE t.site_id = ?" };

/**
 * Someone is erased while something of theirs is being stored: at every step of storing it, the whole erase runs. And
 * the other way round, at every step of the erase it's stored.
 */
describe.each(split([
  ["sqlite", testDb],
  ["pglite", pgliteDb],
  ...(TEST_DATABASE_URL ? [["postgres", realPostgresDb]] : []),
] as [string, () => Promise<Database>][]))("erasing someone while they're on the website (%s)", (_name, makeDb) => {
  let rt: Runtime;
  let db: Database;
  let site: Site;
  let formId: string;
  let n = 0;
  let asked: object = {};
  /** What goes on after the answer, such as alerts. */
  let later: Promise<unknown>[] = [];

  beforeAll(async () => {
    db = await makeDb();
  });
  afterAll(async () => db.close?.());

  /** A new website with Jane on it, who bought. */
  const start = async () => {
    rt = { ...(await testRuntime(db)), waitUntil: (p) => void later.push(p) };
    rt.replay = { store: { put: async () => {}, get: async () => null, delete: async () => {} }, kind: "folder", prefix: "" };
    const id = `steps-${++n}`;
    const settings = { appIds: ["com.example.app"], replay: { enabled: true, heatmaps: true, sample: 100 }, errors: true };
    await db.run("INSERT INTO sites (id, domain, name, timezone, currency, settings, created_at) VALUES (?, 'example.com', 'Example', 'UTC', 'USD', ?, 0)", [id, JSON.stringify(settings)]);
    site = (await getSite(db, id))!;
    formId = (await createForm(db, id, { name: "Heard", config: { questions: [{ id: "more", type: "long", title: "Anything else?" }] } })).id;
    await updateForm(db, id, formId, { status: "live" });
    const startNew = async (name: string, pages: string[]) => startTest(db, id, (await createTest(db, id, { name, goal: "signup", pages }, { revenue: true })).id, { revenue: true });
    await startNew("Seen", ["/seen"]);
    await startNew("New", ["/new"]);
    site = (await getSite(db, id))!;
    await send();
    await send({ type: "tests", tests: { seen: null } });
    await send({ type: "identify", userId: "usr-jane", email: JANE, props: { name: "Jane Doe" } });
    await pay("tx-1");
    await db.run("DELETE FROM failed_payments");
    await db.run("INSERT INTO integrations (id, site_id, provider, config, created_at) VALUES (?, ?, 'stripe', ?, 0)", [`int-${id}`, id, await encryptConfig(rt, STRIPE)]);
    // Only the success page said that these checkouts are Jane's.
    asked = { client_reference_id: VISITOR };
    for (const ref of ["cs_hint", "cs_asked"]) await db.run("INSERT INTO checkout_refs (site_id, ref, visitor_id, created_at) VALUES (?, ?, ?, ?)", [id, ref, VISITOR, Date.now()]);
    // Two that failed, and nobody knows yet that they're Jane's.
    await failed("pi_again", { visitorId: null });
    await failed("pi_asked", { visitorId: null });
    await db.run("UPDATE failed_payments SET look_at = CASE WHEN payment_id = 'pi_asked' THEN 1 END");
  };
  beforeEach(start);
  beforeAll(() => {
    // What Stripe says about a failed checkout: whose it was.
    vi.stubGlobal("fetch", async (url: string) =>
      Response.json({ data: /checkout\/sessions/.test(String(url)) ? [{ id: "cs_asked", mode: "payment", status: "open", payment_status: "unpaid", amount_total: 4900, currency: "usd", ...asked }] : [] }));
  });
  afterAll(() => void vi.unstubAllGlobals());

  const here = () => ({ href: "https://example.com/", visitorId: VISITOR, sessionId: `session-laptop-${n}`, websiteId: site.id });
  const meta = { ip: "203.0.113.7", userAgent: CHROME, geo: null, optedOut: false };
  const send = (extra: Record<string, unknown> = {}) => ingestEvent(rt, { type: "pageview", ...here(), ...extra } as never, meta);
  const sale = (transactionId: string) => ({
    provider: "stripe", transactionId, type: "new" as const, amount: 1000, currency: "USD", visitorId: VISITOR,
    customerId: "cus_jane", email: JANE, name: "Jane Doe", description: "Plan for Jane",
  });
  const pay = (transactionId: string) => recordPayment(rt, site, sale(transactionId));
  const failed = (paymentId: string, extra: object = {}) =>
    recordFailed(rt, site, `int-${site.id}`, getProvider("stripe")!, STRIPE, { paymentId, kind: "first", amount: 4900, currency: "USD", at: Date.now(), visitorId: VISITOR, ...extra });
  const answer = { version: 1, ms: 4000, completed: true, answers: [{ q: "more", text: "I am Jane" }] };

  /** What stores something about a visitor. A star: it may keep a visitor without a visit and without a name. */
  const STORES: Record<string, () => Promise<unknown>> = {
    "a page view": () => send(),
    "the first page view of a new visit": () => send({ sessionId: `session-later-${n}` }),
    "a goal": () => send({ type: "goal", name: "signup" }),
    "a click on a link": () => send({ type: "outbound", url: "https://other.example/" }),
    "an error on a page": () => send({ type: "errors", errors: [{ kind: "error", message: "No cart for Jane", file: "https://example.com/shop.js", line: 7 }] }),
    "a test that they saw": () => send({ type: "tests", tests: { new: null } }),
    "a test that a visit without cookies saw": () => send({ type: "tests", tests: { new: null }, visitorId: null }),
    "a success page": () => send({ type: "payment", ref: "cs_jane" }),
    "a success page with an email": () => send({ type: "payment", email: JANE }),
    "identify in the browser": () => send({ type: "identify", userId: "usr-jane", email: JANE, props: { name: "Jane Doe" } }),
    "an app install": () => send({ type: "install", href: "app://com.example.app/", id: `event-install-${n}`, app: { os: "ios", version: "1.0" }, install: { id: `install-${n}` } }),
    "identify on a server*": () => identifyVisitor(rt, site, { visitorId: VISITOR, userId: "usr-jane", name: "Jane Doe", email: JANE }),
    "a goal from a server": () => recordServerGoal(rt, site, { visitorId: VISITOR, name: "signup" }),
    "a payment": () => pay("tx-2"),
    "a failed payment": () => failed("pi_new"),
    "a failed bill of a customer": () => failed("in_new", { kind: "renewal", visitorId: null, customerId: "cus_jane", email: JANE }),
    "another try of a failed payment, which says whose it is": () => failed("pi_again", { at: Date.now() + 1 }),
    "the look at a failed payment, which finds whose it is": () => lookAtFailedPayments(rt),
    "a failed payment that only the success page knows": () => failed("pi_new", { visitorId: null, ref: "cs_hint" }),
    "another try of a failed payment that only the success page knows": () => failed("pi_again", { at: Date.now() + 1, visitorId: null, ref: "cs_hint" }),
    "the look at a failed payment that only the success page knows": async () => {
      asked = {};
      await lookAtFailedPayments(rt);
    },
    "a recording and a picture of the page": () => startRecording(rt, here(), meta),
    "a view for the heatmap": () => addView(rt, { ...here(), view: "abcdef12", depth: 5, clicks: [["#buy", 1]] } as never, meta),
    "a form that's shown": () => recordShown(rt, { ...here(), formId } as never, meta),
    "an answer to a form": () => recordAnswer(rt, { ...here(), formId, ...answer } as never, meta, "request-1"),
  };

  /** What changes nothing in those tables when Jane is known already. */
  const SAME = ["a form that's shown", "identify on a server*"];

  /** What one call stores. */
  const ONE = ["a test that they saw", "a test that a visit without cookies saw"];

  /** Runs `first`, and at its database call number `step` all of `second`. False when it has fewer calls. */
  const during = async (first: () => Promise<unknown>, second: () => Promise<unknown>, step: number) => {
    let calls = 0;
    let ran = false;
    const on = (call: (...args: never[]) => Promise<unknown>) => async (...args: never[]) => {
      if (calls++ === step) {
        ran = true;
        rt.db = db;
        await second();
      }
      return call.apply(db, args);
    };
    rt.db = Object.assign(Object.create(db), { all: on(db.all), first: on(db.first), run: on(db.run), batch: on(db.batch) }) as Database;
    try {
      await first();
      while (later.length) await Promise.all(later.splice(0));
    } finally {
      rt.db = db;
    }
    return ran;
  };

  const rows = async () => Object.fromEntries(await Promise.all(TABLES.map(async (t) => [t, await db.all<Record<string, unknown>>(ROWS[t] ?? `SELECT * FROM ${t} WHERE site_id = ?`, [site.id])]))) as Record<string, Record<string, unknown>[]>;

  /**
   * What's left of someone who was erased, as table.column. A visit that goes on, or a new one, is a new visitor's.
   * Without the random ids that stand for erased people: they can spell anything.
   */
  const left = async () => {
    const all = await rows();
    const visits = new Set(all.sessions.map((s) => s.id));
    const visitors = new Set(all.visitors.map((v) => v.id));
    const found = new Set<string>();
    for (const [table, list] of Object.entries(all)) {
      for (const row of list.filter((r) => !r.deleted_at)) {
        for (const [column, value] of Object.entries(row)) {
          if (typeof value !== "string") continue;
          if (/jane/i.test(value.replace(/^erased_[0-9a-z]{16}$/, ""))) found.add(`${table}.${column}: ${value}`);
          if (column === "visitor_id" && !visitors.has(value)) found.add(`${table}.${column} without its visitor`);
          if (column.endsWith("session_id") && !visits.has(value)) found.add(`${table}.${column} without its visit`);
        }
      }
    }
    return { found: [...found], alone: all.visitors.length > 0 && !all.sessions.length };
  };

  it("leaves nothing of an error on a page of their own, which others had elsewhere", async () => {
    const errors = [{ kind: "error", message: "Error: pay is not a function", file: "https://example.com/pay.js", line: 7 }];
    const other = { visitorId: "visitor-other", sessionId: `session-other-${n}` };
    await send({ href: "https://example.com/u/jane@example.com/hello" });
    await send({ type: "errors", errors, href: "https://example.com/u/jane@example.com/hello" });
    await send({ ...other, href: "https://example.com/pay" });
    await send({ ...other, type: "errors", errors, href: "https://example.com/pay" });
    await erasePerson(rt, site, { visitorId: VISITOR });
    expect((await left()).found).toEqual([]);
    expect((await rows()).error_days.filter((r) => r.error).map((r) => r.message)).toEqual(["Error: pay is not a function"]);
    expect((await rows()).error_visits.map((r) => r.page)).toEqual(["/pay"]);
  });

  it.each(Object.keys(STORES))("leaves nothing of %s", async (name) => {
    const store = STORES[name];
    const erase = () => erasePerson(rt, site, { visitorId: VISITOR });
    // It does store something, or this would prove nothing.
    const before = JSON.stringify(await rows());
    // A second later: some only change when someone was last seen.
    const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 1000);
    try {
      await store();
      while (later.length) await Promise.all(later.splice(0));
    } finally {
      clock.mockRestore();
    }
    if (!SAME.includes(name)) expect(JSON.stringify(await rows())).not.toBe(before);
    for (const [when, first, second] of [["erased during it", store, erase], ["stored during the erase", erase, store]] as const) {
      let step = 0;
      for (; step < 100; step++) {
        await start();
        if (!(await during(first, second, step))) break;
        const { found, alone } = await left();
        expect(found, `${when}, at step ${step}`).toEqual([]);
        if (!name.endsWith("*")) expect(alone, `a visitor without a visit: ${when}, at step ${step}`).toBe(false);
      }
      expect(step, when).toBeGreaterThan(ONE.includes(name) ? 0 : 1);
      expect(step, when).toBeLessThan(100);
    }
  });

  // PostgreSQL runs transactions side by side: one doesn't see what the other hasn't committed. SQLite and D1 don't.
  it.runIf(_name === "postgres").each(Object.keys(STORES))("leaves nothing of %s, in two transactions at once", async (name) => {
    const store = STORES[name];
    const erase = () => erasePerson(rt, site, { visitorId: VISITOR });
    /** Keeps the transactions of `first` open for a moment, and runs `second` meanwhile. */
    const atOnce = async (first: () => Promise<unknown>, second: () => Promise<unknown>, which: RegExp) => {
      let open = () => {};
      const opened = new Promise<void>((resolve) => (open = resolve));
      const batch: Database["batch"] = (statements) => {
        if (!statements.some((q) => which.test(q.sql))) return db.batch(statements);
        setTimeout(open, 100);
        return db.batch([...statements, { sql: "SELECT pg_sleep(0.4)" }]);
      };
      rt.db = Object.assign(Object.create(db), { batch }) as Database;
      const one = first().finally(open);
      await opened;
      rt.db = db;
      await Promise.all([one, second()]);
      while (later.length) await Promise.all(later.splice(0));
    };
    for (const [when, run] of [["erased during it", () => atOnce(store, erase, /./)], ["stored during the erase", () => atOnce(erase, store, /DELETE FROM sessions/)]] as const) {
      await start();
      await run();
      expect((await left()).found, when).toEqual([]);
    }
  });
});
