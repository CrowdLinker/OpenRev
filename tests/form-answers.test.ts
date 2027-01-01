// What visitors answer: who may, what's stored of it, and that all of it goes when it has to.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../src/server/app";
import type { Runtime } from "../src/server/context";
import { limitQueries } from "../src/server/db/query-budget";
import type { Database } from "../src/server/db/types";
import { createSession, SESSION_COOKIE } from "../src/server/services/auth";
import { erasePerson, previewErase } from "../src/server/services/erase";
import { answersKept, cleanAnswers, deleteOldAnswers, deleteResponse, deleteResponses, forgetPublished, recordAnswer, textCutoff } from "../src/server/services/form-answers";
import { createForm, deleteForm, getForm, updateForm } from "../src/server/services/forms";
import { ingestEvent } from "../src/server/services/ingest";
import { deleteSiteStatements } from "../src/server/routes/sites";
import { optionalFiles } from "../src/server/services/optional-files";
import { clearDay } from "../src/server/services/raw-rows";
import { getSite, invalidateSite } from "../src/server/services/sites";
import { cleanForm } from "../src/shared/forms";
import { realPostgresDb, TEST_DATABASE_URL, testDb, testRuntime } from "./helpers";
import { pgliteDb } from "./pglite";

const CHROME = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36";
const DAY = 86_400_000;
/** The limit per address is one for the whole process. */
let address = 0;
const CONFIG = {
  questions: [
    { id: "heard", type: "one", title: "How did you hear about us?", options: [{ id: "pod", label: "Podcast" }, { id: "friend", label: "A friend" }], other: true },
    { id: "stars", type: "stars", title: "How is it?", optional: true },
    { id: "more", type: "long", title: "Anything else?", optional: true },
  ],
};

describe("what's taken from an answer", () => {
  const config = cleanForm({ questions: [...CONFIG.questions, { id: "many", type: "many", title: "Which?", options: [{ id: "a", label: "A" }, { id: "b", label: "B" }] }, { id: "score", type: "score", title: "0 to 10" }] }, () => "new");
  const clean = (answers: unknown, gone = { questions: [], options: {} } as Parameters<typeof cleanAnswers>[0]["gone"]) => cleanAnswers({ config, gone }, answers).map(({ question, n, choice, score, text }) => [question, n, choice, score, text]);

  it("is only what the form asks and offers", () => {
    expect(clean([{ q: "heard", choices: ["pod", "friend"] }, { q: "stars", score: 5 }, { q: "more", text: " Hi \r\n you " }, { q: "many", choices: ["b", "a", "b", "z"] }, { q: "score", score: 0 }])).toEqual([
      ["heard", 0, "pod", null, null],
      ["stars", 0, null, 5, null],
      ["more", 0, null, null, "Hi \n you"],
      ["many", 0, "b", null, null],
      ["many", 1, "a", null, null],
      ["score", 0, null, 0, null],
    ]);
    for (const bad of [null, "x", {}, [null, 1, "heard"], [{ q: "nope", text: "x" }], [{ q: "__proto__" }], [{ q: "heard", choices: "pod" }], [{ q: "heard", choices: [{}, 1, "nope"] }], [{ q: "stars", score: 6 }], [{ q: "stars", score: "5" }], [{ q: "score", score: 1.5 }], [{ q: "more", text: { a: 1 } }], [{ q: "more", text: " \u0000 " }]]) {
      expect(clean(bad), JSON.stringify(bad)).toEqual([]);
    }
    // The first answer to a question counts, and text only comes with "Something else".
    expect(clean([{ q: "heard", choices: ["pod"], text: "secret" }, { q: "heard", choices: ["friend"] }])).toEqual([["heard", 0, "pod", null, null]]);
    expect(clean([{ q: "heard", choices: ["other"], text: "A sign" }])).toEqual([["heard", 0, "other", null, "A sign"]]);
  });

  it("is text a database can keep", () => {
    const [[, , , , text]] = clean([{ q: "more", text: `a\u0000b\u001b[31m\ud800c😀${"x".repeat(5000)}` }]);
    expect(text).toMatch(/^ab\[31mc😀x+$/);
    expect((text as string).length).toBeLessThanOrEqual(2000);
    // Cut in the middle of an emoji: no half of it stays.
    expect(clean([{ q: "more", text: `${"x".repeat(1999)}😀` }])[0][4]).toBe("x".repeat(1999));
  });

  it("can be to a question or an option that was just removed", () => {
    const gone = { questions: [{ ...config.questions[1], id: "old", type: "short" as const }], options: { heard: [{ id: "ad", label: "An ad" }] } };
    expect(clean([{ q: "heard", choices: ["ad"] }, { q: "old", text: "yes" }], gone)).toHaveLength(2);
  });
});

it("counts the months text is kept for by the calendar", () => {
  const cutoff = (textMonths: number, now: string) => new Date(textCutoff({ settings: { forms: { textMonths } } as never }, Date.parse(now))).toISOString();
  expect(cutoff(12, "2026-12-29T10:00:00Z")).toBe("2025-12-29T10:00:00.000Z");
  expect(cutoff(1, "2026-03-31T10:00:00Z")).toBe("2026-02-28T10:00:00.000Z");
  expect(cutoff(12, "2028-02-29T10:00:00Z")).toBe("2027-02-28T10:00:00.000Z");
  expect(textCutoff({ settings: { forms: { textMonths: 0 } } as never })).toBe(0);
});

describe.each([
  ["sqlite", testDb],
  ["pglite", pgliteDb],
  ...(TEST_DATABASE_URL ? [["postgres", realPostgresDb]] : []),
] as [string, () => Promise<Database>][])("answers (%s)", (_name, makeDb) => {
  let db: Database;
  let rt: Runtime;
  let app: ReturnType<typeof createApp>;
  let formId: string;
  const meta = { ip: "203.0.113.7", userAgent: CHROME, geo: null };

  beforeEach(async () => {
    db = await makeDb();
    rt = await testRuntime(db);
    app = createApp(() => rt);
    forgetPublished();
    await db.run("INSERT INTO sites (id, domain, name, created_at, timezone, settings) VALUES ('site', 'example.com', 'Example', 0, 'UTC', '{}'), ('another', 'another.example', 'Another', 0, 'UTC', '{}')");
    formId = await make();
  });
  afterEach(async () => {
    vi.useRealTimers();
    for (const id of ["site", "another"]) invalidateSite(id);
    await db.close?.();
  });

  const make = async (config: Record<string, unknown> = {}, site = "site") => {
    const { id } = await createForm(db, site, { name: "Heard", config: { ...CONFIG, ...config } });
    await updateForm(db, site, id, { status: "live" });
    return id;
  };
  const settings = async (value: Record<string, unknown>) => {
    const now = (await getSite(db, "site"))!.settings;
    await db.run("UPDATE sites SET settings = ? WHERE id = 'site'", [JSON.stringify({ ...now, ...value })]);
    invalidateSite("site");
  };
  const visit = (visitorId: string, sessionId = `session-${visitorId}`, extra = {}) =>
    ingestEvent(rt, { type: "pageview", websiteId: "site", href: "https://example.com/pricing?ref=newsletter", visitorId, sessionId, ...extra }, meta);
  const GOOD = [{ q: "heard", choices: ["pod"] }];
  const body = (visitorId: string, extra: Record<string, unknown> = {}) => ({ type: "answer", websiteId: "site", formId, version: 1, href: "https://example.com/pricing", visitorId, sessionId: `session-${visitorId}`, ms: 4000, completed: true, answers: GOOD, ...extra });
  /** Over HTTP, each from another address unless it says one: the limit per address has its own test. */
  const send = async (data: unknown, headers: Record<string, string> = {}) => {
    const res = await app.request("http://openrev.test/api/forms", { method: "POST", headers: { "Content-Type": "text/plain", "User-Agent": CHROME, "X-Forwarded-For": `198.51.${++address >> 8}.${address & 255}`, ...headers }, body: typeof data === "string" ? data : JSON.stringify(data) });
    return { status: res.status, headers: res.headers, json: (await res.json()) as any };
  };
  const rows = <T = any>(table: string, site = "site") => db.all<T>(`SELECT * FROM ${table} WHERE site_id = ?`, [site]);
  const days = async () => (await rows("form_days")).map((d) => [Number(d.shown), Number(d.responses)]);

  it("are stored with the visit's source, once per visitor", async () => {
    await visit("visitor-1");
    expect(await send(body("visitor-1", { type: "shown" }))).toMatchObject({ status: 202, json: { ok: true } });
    const sent = await send(body("visitor-1", { answers: [{ q: "heard", choices: ["other"], text: "<b>A sign</b>" }, { q: "stars", score: 4 }] }));
    expect([sent.status, sent.json, sent.headers.get("access-control-allow-origin")]).toEqual([202, { ok: true }, "*"]);
    const [response] = await rows("form_responses");
    expect(response).toMatchObject({ form_id: formId, visitor_id: "visitor-1", session_id: "session-visitor-1", path: "/pricing", source: "newsletter" });
    expect([Number(response.completed), Number(response.has_text), Number(response.version)]).toEqual([1, 1, 1]);
    expect((await rows("form_answers")).map((a) => [a.question_id, a.choice, a.score === null ? null : Number(a.score), a.text]).sort()).toEqual([["heard", "other", null, "<b>A sign</b>"], ["stars", null, 4, null]]);
    expect(await days()).toEqual([[1, 1]]);
    // Again, also in another visit.
    expect((await send(body("visitor-1"))).json).toEqual({ ok: false, reason: "answered" });
    await visit("visitor-1", "session-later");
    expect((await send(body("visitor-1", { sessionId: "session-later" }))).json.reason).toBe("answered");
    expect(await rows("form_responses")).toHaveLength(1);
    expect(await days()).toEqual([[1, 1]]);
  });

  it("come from an app only to its own forms, and from a website only to the website's", async () => {
    const forWebsite = formId;
    const forApp = await make({ when: { on: "app" }, include: ["/pricing"] });
    const ids = async (query = "") => ((await (await app.request(`http://openrev.test/api/forms?website=site${query}`)).json()) as any).forms.map((f: any) => f.id);
    expect([await ids(), await ids("&app=1")]).toEqual([[forWebsite], [forApp]]);
    // The app's code says where, so the page is gone. And no page of the website loads anything for it.
    expect((await getForm(db, "site", forApp))!.config.include).toEqual([]);
    await updateForm(db, "site", forWebsite, { status: "paused" });
    expect(await optionalFiles(rt, { type: "pageview", websiteId: "site", href: "https://example.com/pricing" }, false)).toEqual({});
    await updateForm(db, "site", forWebsite, { status: "live" });

    const phone = { ip: "203.0.113.9", userAgent: "okhttp/4.12", geo: null };
    await settings({ appIds: ["com.example.app"] });
    await ingestEvent(rt, { type: "pageview", websiteId: "site", href: "app://com.example.app/Thanks%3F", visitorId: "visitor-1", sessionId: "session-visitor-1", app: { os: "ios", version: "1.0" } } as never, phone);
    const fromApp = (extra = {}) => body("visitor-1", { formId: forApp, href: "app://com.example.app/Thanks%3F", ...extra });
    const reason = async (data: unknown) => (await send(data, { "User-Agent": "okhttp/4.12" })).json.reason;
    expect(await reason(fromApp({ href: "app://com.other/Thanks" }))).toBe("app_not_allowed");
    expect(await reason(fromApp({ href: "https://example.com/pricing" }))).toBe("not_live");
    expect(await reason(fromApp({ formId: forWebsite }))).toBe("not_live");
    expect(await reason(fromApp({ sessionId: "session-nobody" }))).toBe("no_visit");
    // An app's user agent isn't checked for bots. That's no way in for one: writing app:// in its request doesn't help.
    const bot = { "User-Agent": "Googlebot/2.1 (+http://www.google.com/bot.html)" };
    for (const type of ["shown", "answer"]) {
      expect((await send(fromApp({ type, formId: forWebsite }), bot)).json.reason).toBe("not_live");
      expect((await send(fromApp({ type, href: "app://com.other/Thanks" }), bot)).json.reason).toBe("app_not_allowed");
    }
    expect(await rows("form_responses")).toEqual([]);
    expect(await rows("form_days")).toEqual([]);
    expect((await send(fromApp({ type: "shown" }), { "User-Agent": "okhttp/4.12" })).json).toEqual({ ok: true });
    // One tap can answer a form, and the app wouldn't ask again: it isn't refused for being fast.
    expect((await send(fromApp({ ms: 100 }), { "User-Agent": "okhttp/4.12" })).json).toEqual({ ok: true });
    expect(await reason(fromApp())).toBe("answered");
    expect(await rows("form_responses")).toMatchObject([{ form_id: forApp, visitor_id: "visitor-1", path: "/Thanks?" }]);
  });

  it("can come once per visit, if the form says so", async () => {
    formId = await make({ repeat: "visit" });
    for (const session of ["session-a", "session-b"]) {
      await visit("visitor-1", session);
      expect((await send(body("visitor-1", { sessionId: session }))).json).toEqual({ ok: true });
      expect((await send(body("visitor-1", { sessionId: session }))).json.reason).toBe("answered");
    }
    expect(await rows("form_responses")).toHaveLength(2);
  });

  it("can be finished later in the same visit, and count once", async () => {
    await visit("visitor-1");
    expect((await send(body("visitor-1", { completed: false, answers: [{ q: "heard", choices: ["pod"] }, { q: "more", text: "half" }] }))).json.ok).toBe(true);
    const [first] = await rows("form_responses");
    expect(Number(first.completed)).toBe(0);
    // Also when the day is full by then.
    await db.run("UPDATE form_days SET responses = 2000");
    expect((await send(body("visitor-1", { answers: [{ q: "heard", choices: ["friend"] }] }))).json.ok).toBe(true);
    const [second] = await rows("form_responses");
    expect([second.id, Number(second.ts), Number(second.completed), Number(second.has_text)]).toEqual([first.id, Number(first.ts), 1, 0]);
    expect((await rows("form_answers")).map((a) => a.choice)).toEqual(["friend"]);
    expect(await days()).toEqual([[0, 2000]]);
    // "Finished" is what the server sees, not what the browser says.
    await visit("visitor-2");
    await db.run("UPDATE form_days SET responses = 0");
    await send(body("visitor-2", { answers: [{ q: "stars", score: 1 }] }));
    expect((await rows("form_responses")).filter((r) => r.visitor_id === "visitor-2").map((r) => Number(r.completed))).toEqual([0]);
  });

  it("aren't stored twice when several arrive at once, or when a try got through unheard", async () => {
    await visit("visitor-1");
    const all = await Promise.all(Array.from({ length: 6 }, () => send(body("visitor-1"))));
    expect(all.filter((r) => r.json.ok)).toHaveLength(1);
    expect(await rows("form_responses")).toHaveLength(1);
    expect(await rows("form_answers")).toHaveLength(1);
    expect(await days()).toEqual([[0, 1]]);
    await visit("visitor-2");
    // All in one millisecond: the same request twice, and then the rest of an answer that was left halfway.
    const now = Date.now();
    const again = (request: string, part: Record<string, unknown>) => recordAnswer(rt, body("visitor-2", part), { ...meta, optedOut: false }, request, now);
    expect([await again("one", { completed: false }), await again("one", { completed: false })]).toEqual([{ ok: true }, { ok: true }]);
    expect(await days()).toEqual([[0, 2]]);
    expect(await again("two", {})).toEqual({ ok: true });
    expect(await days()).toEqual([[0, 2]]);
    expect((await rows("form_responses")).map((r) => r.request_id)).toContain("two");
  });

  it("know who just bought something, for a form after a sale", async () => {
    formId = await make({ when: { on: "sale" } });
    await visit("visitor-1");
    await visit("visitor-2");
    const ask = async (visitor: string, extra = {}, headers = {}) => (await send(body(visitor, { type: "sale", ...extra }), headers)).json;
    const sale = (visitor: string, type: string, ts: number) =>
      db.run("INSERT INTO payments (id, site_id, provider, transaction_id, type, amount, currency, revenue, revenue_currency, ts, visitor_id, created_at) VALUES (?, 'site', 'api', ?, ?, 100, 'USD', 100, 'USD', ?, ?, 0)", [`p${type}${ts}`, `t${type}${ts}`, type, ts, visitor]);
    expect(await ask("visitor-1")).toEqual({ ok: false, reason: "no_sale" });
    // A renewal, and a sale long ago.
    await sale("visitor-1", "renewal", Date.now() - DAY);
    await sale("visitor-1", "new", Date.now() - 31 * DAY);
    expect(await ask("visitor-1")).toEqual({ ok: false, reason: "no_sale" });
    await sale("visitor-1", "new", Date.now() - 29 * DAY);
    expect(await ask("visitor-1")).toEqual({ ok: true });
    expect(await ask("visitor-2")).toEqual({ ok: false, reason: "no_sale" });
    // Nobody learns it about someone else, or with Do Not Track.
    expect(await ask("visitor-2", { sessionId: "session-visitor-1" })).toEqual({ ok: false, reason: "no_visit" });
    expect(await ask("visitor-1", {}, { DNT: "1" })).toEqual({ ok: false, reason: "opted_out" });
    // Asking isn't showing or answering.
    expect([await days(), await rows("form_responses")]).toEqual([[], []]);
  });

  it("are refused when something isn't right, and leave nothing behind", async () => {
    await visit("visitor-1");
    await visit("visitor-2");
    const draft = (await createForm(db, "site", { name: "Draft", config: CONFIG })).id;
    const elsewhere = await make({}, "another");
    const refused: [string, Record<string, unknown>, Record<string, string>?][] = [
      ["not_live", { formId: draft }],
      ["not_live", { formId: elsewhere }],
      ["not_live", { websiteId: "nope" }],
      ["not_live", { websiteId: "another" }],
      ["invalid", { formId: "x' OR 1=1" }],
      ["invalid", { sessionId: 5 }],
      ["invalid", { href: "not a url" }],
      ["hostname_not_allowed", { href: "https://evil.example/pricing" }],
      ["hostname_not_allowed", { href: "javascript:alert(1)" }],
      ["no_visit", { sessionId: "session-unknown" }],
      // Someone else's visit, with their own id or without any.
      ["no_visit", { sessionId: "session-visitor-2" }],
      ["no_visit", { visitorId: undefined }],
      ["too_fast", { ms: 100 }],
      ["too_fast", { ms: undefined }],
      ["too_fast", { ms: "9999" }],
      ["spam", { website: "https://spam.example" }],
      ["empty", { answers: [] }],
      ["empty", { answers: [{ q: "heard", choices: ["nope"] }] }],
      ["bot", {}, { "User-Agent": "Googlebot/2.1 (+http://www.google.com/bot.html)" }],
      ["opted_out", {}, { DNT: "1" }],
      ["opted_out", {}, { "Sec-GPC": "1" }],
    ];
    for (const [reason, extra, headers] of refused) expect((await send(body("visitor-1", extra), headers)).json, `${reason} ${JSON.stringify(extra)}`).toEqual({ ok: false, reason });
    for (const bad of ["", "{", "null", "[]", '"x"', '{"type":"other"}']) expect((await send(bad)).status, bad).toBe(400);
    expect((await send({ ...body("visitor-1"), answers: "x".repeat(66_000) })).status).toBe(413);
    // An old visit, and one that was deleted.
    await db.run("UPDATE sessions SET last_seen_at = last_seen_at - ? WHERE id = 'session-visitor-1'", [2 * DAY]);
    expect((await send(body("visitor-1"))).json.reason).toBe("no_visit");
    for (const table of ["form_responses", "form_answers", "form_days"]) expect(await rows(table), table).toEqual([]);
    // Someone who clicked to open it wants to answer.
    formId = await make({ when: { on: "click", selector: "#feedback" } });
    expect((await send(body("visitor-2"), { DNT: "1" })).json).toEqual({ ok: true });
  });

  it("can be ten long ones in any language", async () => {
    await visit("visitor-1");
    formId = await make({ questions: Array.from({ length: 10 }, (_, i) => ({ id: `q${i}`, type: "long", title: "What else?" })) });
    expect((await send(body("visitor-1", { answers: Array.from({ length: 10 }, (_, i) => ({ q: `q${i}`, text: "語".repeat(2000) })) }))).json).toEqual({ ok: true });
    expect((await rows("form_answers")).map((a) => a.text.length)).toEqual(Array(10).fill(2000));
  });

  it("keep the page of a website that has its pages in the hash", async () => {
    await visit("visitor-1");
    await visit("visitor-2");
    await send(body("visitor-1", { href: "https://example.com/#/checkout" }));
    await send(body("visitor-2", { href: "https://example.com/pricing#faq" }));
    expect((await rows("form_responses")).map((r) => r.path).sort()).toEqual(["/#/checkout", "/pricing"]);
  });

  it("count a form as shown only for a visitor's own visit", async () => {
    await visit("visitor-1");
    await visit("visitor-2");
    expect((await send(body("visitor-1", { type: "shown", sessionId: "session-visitor-2" }))).json).toEqual({ ok: false, reason: "no_visit" });
    expect((await send(body("visitor-1", { type: "shown" }))).json).toEqual({ ok: true });
    expect(await days()).toEqual([[1, 0]]);
  });

  it("can't break the address with names every object has", async () => {
    // Saving a form refuses such an id. This one got into the database in another way.
    const stored = (await db.first<{ config: string }>("SELECT config FROM forms WHERE id = ?", [formId]))!;
    const config = JSON.parse(stored.config);
    config.questions[0].id = "constructor";
    await db.run("UPDATE forms SET config = ? WHERE id = ?", [JSON.stringify(config), formId]);
    await visit("visitor-1");
    for (const name of ["__proto__", "toString", "valueOf"]) {
      expect((await send(body("visitor-1", { answers: [{ q: name, choices: [name] }] }))).json).toEqual({ ok: false, reason: "empty" });
      expect((await send(body("visitor-1", { answers: [{ q: "constructor", choices: [name] }] }))).json).toEqual({ ok: false, reason: "empty" });
      expect((await send(body("visitor-1", { formId: name }))).status).toBeLessThan(500);
    }
    expect((await send(body("visitor-1", { answers: [{ q: "constructor", choices: ["pod"] }] }))).json).toEqual({ ok: true });
  });

  it("have a script that only goes to the form's pages", async () => {
    await updateForm(db, "site", formId, { status: "paused" });
    const loads = async (path: string) => !!(await optionalFiles(rt, { websiteId: "site", href: `https://example.com${path}` } as never, true)).load?.includes("forms");
    expect(await loads("/pricing")).toBe(false);
    await make({ include: ["/pricing", "/#/plans"] });
    const pages = ["/pricing", "/pricing/?ref=x", "/#/plans", "/#/plans?oppref=abc", "/#/plans?tab=2", "/", "/#/other", "/plans"];
    expect(await Promise.all(pages.map(loads))).toEqual([true, true, true, true, true, false, false, false]);
  });

  it("say the same about what doesn't exist and what isn't theirs", async () => {
    await visit("visitor-1");
    const paused = await make();
    await updateForm(db, "site", paused, { status: "paused" });
    const foreign = await make({}, "another");
    const reply = async (extra: Record<string, unknown>) => {
      const { status, json } = await send(body("visitor-1", extra));
      return [status, json];
    };
    const unknown = await reply({ formId: "nothere" });
    expect(await reply({ formId: paused })).toEqual(unknown);
    expect(await reply({ formId: foreign })).toEqual(unknown);
    expect(await reply({ websiteId: "nothere" })).toEqual(unknown);
    // A visit that isn't there, and one of somebody else.
    const nobody = await reply({ sessionId: "session-nobody" });
    expect(await reply({ visitorId: "visitor-2" })).toEqual(nobody);
    expect(await rows("form_responses")).toEqual([]);
  });

  it("stay when a visitor who answered consents in a visit in which they had answered too", async () => {
    await visit("visitor-1");
    expect((await send(body("visitor-1"))).json).toEqual({ ok: true });
    await visit(undefined as never, "session-consent", { visitorId: undefined, cookieless: true });
    expect(await recordAnswer(rt, body("visitor-1", { visitorId: undefined, sessionId: "session-consent" }), { ...meta, optedOut: false }, "r1")).toEqual({ ok: true });
    await visit("visitor-1", "session-consent", { type: "consent" });
    // Both are theirs now, and reports count the latest. There's no third one.
    expect((await rows("form_responses")).map((r) => r.visitor_id)).toEqual(["visitor-1", "visitor-1"]);
    expect((await recordAnswer(rt, body("visitor-1", { sessionId: "session-consent" }), { ...meta, optedOut: false }, "r2")).ok).toBe(false);
    expect(await rows("form_responses")).toHaveLength(2);
  });

  it("stay when old visits become daily totals", async () => {
    await visit("visitor-1");
    expect((await send(body("visitor-1"))).json).toEqual({ ok: true });
    const start = Math.floor(Date.now() / DAY) * DAY;
    expect(await clearDay(db, "site", start - DAY, start + DAY, Date.now() + DAY, { batches: Infinity, until: Infinity })).toBe(true);
    expect([await rows("sessions"), await rows("visitors")]).toEqual([[], []]);
    expect(await rows("form_responses")).toMatchObject([{ visitor_id: "visitor-1", source: "newsletter" }]);
    expect(await rows("form_answers")).toHaveLength(1);
  });

  it("follow the website's exclusions", async () => {
    await visit("visitor-1");
    await settings({ excludedPaths: ["/pricing"] });
    expect((await send(body("visitor-1"))).json.reason).toBe("excluded");
  });

  it("stop when the form is paused or deleted, also in the middle of a request", async () => {
    await visit("visitor-1");
    const before = { ...rt, db: { ...db, batch: async (statements: Parameters<Database["batch"]>[0]) => (await db.run("UPDATE forms SET status = 'paused'"), db.batch(statements)) } } as Runtime;
    expect(await recordAnswer(before, body("visitor-1"), { ...meta, optedOut: false }, "r1")).toMatchObject({ ok: false });
    await db.run("UPDATE forms SET status = 'live'");
    await updateForm(db, "site", formId, { status: "paused" });
    expect((await send(body("visitor-1"))).json.reason).toBe("not_live");
    expect(await rows("form_responses")).toEqual([]);
  });

  it("have a limit per day for the whole website, and one per address", async () => {
    await settings({ forms: { ...(await getSite(db, "site"))!.settings.forms, dailyMax: 2 } });
    const second = await make();
    for (const id of ["visitor-1", "visitor-2", "visitor-3"]) await visit(id);
    expect((await send(body("visitor-1"))).json.ok).toBe(true);
    expect((await send(body("visitor-2", { formId: second }))).json.ok).toBe(true);
    expect((await send(body("visitor-3"))).json.reason).toBe("daily_limit");
    expect(await rows("form_responses")).toHaveLength(2);
    // The one who answered already hears that, not the limit.
    expect((await send(body("visitor-1"))).json.reason).toBe("answered");
    const same = { "X-Forwarded-For": `192.0.2.${++address % 250}` };
    const limited = createApp(() => ({ ...rt, config: { ...rt.config, trustProxy: true } }) as Runtime);
    const statuses = [];
    for (let i = 0; i < 61; i++) statuses.push((await limited.request("http://openrev.test/api/forms", { method: "POST", headers: { ...same, "User-Agent": CHROME }, body: JSON.stringify(body("visitor-1", { ms: 1 })) })).status);
    expect(statuses.filter((s) => s === 429)).toHaveLength(1);
  });

  it("belong to a cookieless visitor of today, whatever id the browser sends", async () => {
    await settings({ cookieless: true });
    await visit("ignored-1", "session-quiet");
    const [{ visitor_id }] = await db.all<{ visitor_id: string }>("SELECT visitor_id FROM sessions WHERE id = 'session-quiet'");
    const from = (ip: string, extra = {}) => recordAnswer(rt, body("x", { sessionId: "session-quiet", ...extra }), { ...meta, ip, optedOut: false }, `r-${ip}`);
    // Even with the right id, which someone could have found out: the server works it out itself.
    expect(await from("203.0.113.99", { visitorId: visitor_id })).toEqual({ ok: false, reason: "no_visit" });
    expect(await from(meta.ip, { visitorId: undefined })).toEqual({ ok: true });
    expect((await rows("form_responses"))[0].visitor_id).toBe(visitor_id);
  });

  it("move with the visit when its visitor consents, also one that isn't finished", async () => {
    await visit(undefined as never, "session-consent", { visitorId: undefined, cookieless: true });
    const before = (await db.first<{ visitor_id: string }>("SELECT visitor_id FROM sessions WHERE id = 'session-consent'"))!.visitor_id;
    const answer = (extra: Record<string, unknown>, id: string) => recordAnswer(rt, body("visitor-new", { sessionId: "session-consent", ...extra }), { ...meta, optedOut: false }, id);
    expect(await answer({ completed: false }, "r1")).toEqual({ ok: true });
    expect((await rows("form_responses"))[0].visitor_id).toBe(before);
    await visit("visitor-new", "session-consent", { type: "consent" });
    const owner = (await db.first<{ visitor_id: string }>("SELECT visitor_id FROM sessions WHERE id = 'session-consent'"))!.visitor_id;
    expect(owner).toBe("visitor-new");
    expect((await rows("form_responses"))[0].visitor_id).toBe("visitor-new");
    expect(await answer({}, "r2")).toEqual({ ok: true });
    expect((await rows("form_responses")).map((r) => [r.visitor_id, Number(r.completed)])).toEqual([["visitor-new", 1]]);
  });

  it("show the live forms to anyone, and nothing else about them", async () => {
    const get = async (website: string) => {
      const res = await app.request(`http://openrev.test/api/forms?website=${website}`);
      return { status: res.status, cache: res.headers.get("cache-control"), cors: res.headers.get("access-control-allow-origin"), json: (await res.json()) as any };
    };
    await createForm(db, "site", { name: "Secret draft", config: CONFIG });
    const got = await get("site");
    expect(got).toMatchObject({ status: 200, cache: "public, max-age=60", cors: "*", json: { forms: [{ id: formId, version: 1, repeat: "until" }] } });
    expect(got.json.forms).toHaveLength(1);
    expect(JSON.stringify(got.json)).not.toMatch(/Secret|Heard"|site_id|created_at|"gone"/);
    // No form, no query for forms.
    const all = vi.spyOn(db, "all");
    for (const id of ["another", "nope", ""]) expect((await get(id)).json).toEqual({ forms: [] });
    expect(all.mock.calls.filter(([sql]) => /FROM forms/.test(sql))).toEqual([]);
    expect((await app.request("http://openrev.test/api/forms", { method: "OPTIONS" })).status).toBe(204);
  });

  // ---- everything goes when it has to ---------------------------------------------------

  const answerAs = async (visitorId: string, text: string, form = formId) => {
    await visit(visitorId);
    expect((await send(body(visitorId, { formId: form, answers: [{ q: "heard", choices: ["pod"] }, { q: "more", text }] }))).json).toEqual({ ok: true });
  };
  const texts = async () => (await rows("form_answers")).map((a) => a.text).filter(Boolean).sort();

  it("go with a person who is erased, and so does what others wrote with their email", async () => {
    await answerAs("visitor-ann", "I am ann@example.com");
    await answerAs("visitor-bob", "Ask Ann@Example.com, she knows");
    await answerAs("visitor-joe", "I am joann@example.com, or ann@example.com.au");
    await db.run("UPDATE visitors SET email = 'ann@example.com' WHERE id = 'visitor-ann' AND site_id = 'site'");
    const site = (await getSite(db, "site"))!;
    const who = { visitorId: "visitor-ann" };
    expect(await previewErase(rt, site, who)).toMatchObject({ visitors: 1, visits: 1, answers: 1, mentions: 1 });
    expect(await texts()).toHaveLength(3);
    await erasePerson(rt, site, who);
    expect(await texts()).toEqual(["I am joann@example.com, or ann@example.com.au"]);
    const left = await rows("form_responses");
    expect(left.map((r) => [r.visitor_id, Number(r.has_text)]).sort()).toEqual([["visitor-bob", 0], ["visitor-joe", 1]]);
    // What Bob picked stays: it's his.
    expect((await rows("form_answers")).filter((a) => a.choice === "pod")).toHaveLength(2);
    expect(JSON.stringify(await rows("form_answers"))).not.toMatch(/[^o]ann@example\.com[^.]/i);
  });

  it("are found for someone who is only in what others wrote, or whose visits are gone", async () => {
    await answerAs("visitor-bob", "Say hi to only@example.org!");
    const site = (await getSite(db, "site"))!;
    expect(await erasePerson(rt, site, { email: "only@example.org" })).toMatchObject({ visitors: 0, answers: 0, mentions: 1 });
    expect(await texts()).toEqual([]);
    for (const table of ["sessions", "events", "visitors"]) await db.run(`DELETE FROM ${table} WHERE site_id = 'site'`);
    expect(await erasePerson(rt, site, { visitorId: "visitor-bob" })).toMatchObject({ answers: 1 });
    expect(await rows("form_responses")).toEqual([]);
    expect(await erasePerson(rt, site, { visitorId: "visitor-bob" })).toBeNull();
  });

  it("can't arrive for a visit that was erased meanwhile", async () => {
    await visit("visitor-1");
    const site = (await getSite(db, "site"))!;
    const slow = { ...rt, db: { ...db, batch: async (statements: Parameters<Database["batch"]>[0]) => (await erasePerson(rt, site, { visitorId: "visitor-1" }), db.batch(statements)) } } as Runtime;
    expect(await recordAnswer(slow, body("visitor-1"), { ...meta, optedOut: false }, "r1")).toEqual({ ok: false, reason: "no_visit" });
    for (const table of ["form_responses", "form_answers", "form_days"]) expect(await rows(table)).toEqual([]);
  });

  it("don't tell who can't see revenue whether someone wrote about a person", async () => {
    await answerAs("visitor-bob", "only@example.org");
    const { token } = (await member("admin", 0)) as { token: string };
    const res = await app.request("http://openrev.test/api/sites/site/erase", { method: "POST", headers: { Cookie: token, Origin: "http://openrev.test", "Content-Type": "application/json" }, body: JSON.stringify({ email: "only@example.org", preview: true }) });
    const json = (await res.json()) as object;
    expect(res.status).toBe(200);
    expect(json).not.toHaveProperty("mentions");
    expect(json).not.toHaveProperty("answers");
  });

  async function member(role: string, revenue: number) {
    await db.run("INSERT INTO users (id, email, password_hash, created_at) VALUES (?, ?, 'x', 0)", [role, `${role}@team.example`]);
    await db.run("INSERT INTO site_members (site_id, user_id, role, can_see_revenue, created_at) VALUES ('site', ?, ?, ?, 0)", [role, role, revenue]);
    const session = (await createSession(db, role)) as string | { token: string };
    return { token: `${SESSION_COOKIE}=${typeof session === "string" ? session : session.token}` };
  }

  it("lose their text after 12 months, and keep what was picked", async () => {
    for (const id of ["visitor-1", "visitor-2", "visitor-3"]) await answerAs(id, `text of ${id}`);
    const now = Date.now();
    const age = (id: string, days: number) => db.run("UPDATE form_responses SET ts = ? WHERE visitor_id = ?", [now - days * DAY, id]);
    await age("visitor-1", 370);
    await age("visitor-2", 350);
    await deleteOldAnswers(rt, now);
    expect(await texts()).toEqual(["text of visitor-2", "text of visitor-3"]);
    expect((await rows("form_answers")).filter((a) => a.choice === "pod")).toHaveLength(3);
    // A shorter time applies at once.
    const { token } = await member("owner", 1);
    const patch = async (textMonths: number) => (await app.request("http://openrev.test/api/sites/site/forms/settings", { method: "PATCH", headers: { Cookie: token, Origin: "http://openrev.test", "Content-Type": "application/json" }, body: JSON.stringify({ textMonths }) })).status;
    expect(await patch(1)).toBe(200);
    expect(await texts()).toEqual(["text of visitor-3"]);
    // 0 keeps it.
    expect(await patch(0)).toBe(200);
    await age("visitor-3", 5000);
    await deleteOldAnswers(rt, now);
    expect(await texts()).toEqual(["text of visitor-3"]);
  });

  it("go as a whole with RETENTION_DAYS, and when their form is gone", async () => {
    for (const id of ["visitor-1", "visitor-2"]) await answerAs(id, id);
    const now = Date.now();
    await db.run("UPDATE form_responses SET ts = ? WHERE visitor_id = 'visitor-1'", [now - 40 * DAY]);
    await db.run("INSERT INTO form_days (site_id, day, form_id, shown, responses) VALUES ('site', ?, ?, 9, 9)", [new Date(now - 40 * DAY).toISOString().slice(0, 10), formId]);
    await deleteOldAnswers(rt, now);
    expect(await rows("form_responses")).toHaveLength(2);
    await deleteOldAnswers({ ...rt, config: { ...rt.config, retentionDays: 30 } }, now);
    expect(await texts()).toEqual(["visitor-2"]);
    expect(await rows("form_answers")).toHaveLength(2);
    expect(await days()).toEqual([[0, 2]]);
    // One that was being stored while its form was deleted.
    await db.run("DELETE FROM forms WHERE id = ?", [formId]);
    await deleteOldAnswers(rt, now);
    for (const table of ["form_responses", "form_answers"]) expect(await rows(table)).toEqual([]);
  });

  it("are worked through in parts when there are many", async () => {
    const now = Date.now();
    for (let part = 0; part < 12; part++) {
      const ids = Array.from({ length: 100 }, (_, i) => `r${part * 100 + i}`);
      await db.batch(ids.flatMap((id) => [
        { sql: "INSERT INTO form_responses (id, site_id, form_id, version, visitor_id, session_id, ts, completed, has_text, request_id) VALUES (?, 'site', ?, 1, ?, 's', ?, 1, 1, 'r')", params: [id, formId, id, now - 400 * DAY] },
        { sql: "INSERT INTO form_answers (response_id, question_id, n, site_id, form_id, text) VALUES (?, 'more', 0, 'site', ?, 'hello')", params: [id, formId] },
      ]));
    }
    expect(await deleteOldAnswers(limitQueries(rt, 9), now)).toBeDefined();
    const left = (await texts()).length;
    expect(left).toBeGreaterThan(0);
    expect(left).toBeLessThan(1200);
    expect(await deleteOldAnswers(rt, now)).toBeUndefined();
    expect(await texts()).toEqual([]);
    expect(await rows("form_responses")).toHaveLength(1200);
  });

  it("lose their old text on every website, also when a run has few queries", async () => {
    const now = Date.now();
    const add = async (site: string, age: number) => {
      await db.run("INSERT INTO sites (id, domain, name, created_at, timezone, settings) VALUES (?, ?, 'x', 0, 'UTC', '{}')", [site, `${site}.example`]);
      await db.run("INSERT INTO form_responses (id, site_id, form_id, version, visitor_id, session_id, ts, completed, has_text, request_id) VALUES (?, ?, ?, 1, 'v', 's', ?, 1, 1, 'r')", [site, site, formId, now - age * DAY]);
      await db.run("INSERT INTO form_answers (response_id, question_id, n, site_id, form_id, text) VALUES (?, 'more', 0, ?, ?, 'hello')", [site, site, formId]);
    };
    for (let i = 0; i < 12; i++) await add(`a${i}`, 10);
    await add("z", 400);
    expect(await deleteOldAnswers(limitQueries(rt, 9), now)).toBeUndefined();
    expect((await db.first<{ n: number }>("SELECT COUNT(*) AS n FROM form_answers WHERE text IS NOT NULL"))!.n).toBe(12);
    expect(await rows("form_answers", "z")).toMatchObject([{ text: null }]);
  });

  it("have a daily job as long as something is counted", async () => {
    expect(await db.first(answersKept.sql)).toBeNull();
    await visit("visitor-1");
    await send(body("visitor-1", { type: "shown" }));
    expect(await db.first(answersKept.sql)).not.toBeNull();
  });

  it("can be deleted one by one, for a time, with the form, and with a reset", async () => {
    const other = await make();
    for (const id of ["visitor-1", "visitor-2", "visitor-3"]) await answerAs(id, id);
    await answerAs("visitor-1", "other form", other);
    const form = (await getForm(db, "site", formId))!;
    const [first] = (await rows("form_responses")).filter((r) => r.visitor_id === "visitor-1" && r.form_id === formId);
    expect(await deleteResponse(db, { id: formId, site_id: "another" }, first.id)).toBe(false);
    expect(await deleteResponse(db, { id: formId, site_id: "site" }, first.id)).toBe(true);
    expect(await texts()).toEqual(["other form", "visitor-2", "visitor-3"]);
    await db.run("UPDATE form_responses SET ts = 1000 WHERE visitor_id = 'visitor-2'");
    expect(await deleteResponses(db, form, 1000, 1001)).toBe(1);
    expect(await texts()).toEqual(["other form", "visitor-3"]);
    await deleteForm(db, "site", formId);
    expect(await texts()).toEqual(["other form"]);
    await db.batch(deleteSiteStatements("site", false));
    for (const table of ["form_responses", "form_answers", "form_days"]) expect(await rows(table)).toEqual([]);
  });
});
