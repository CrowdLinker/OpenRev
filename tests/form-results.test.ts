// The report of a form: who counts, and what they paid. The money is worked out by hand in the comments.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../src/server/app";
import type { Runtime } from "../src/server/context";
import type { Database } from "../src/server/db/types";
import { withoutEmails, withoutLinks } from "../src/server/lib/plain";
import { csvValue } from "../src/server/lib/csv";
import { REVENUE_FIELDS } from "../src/server/lib/revenue";
import { resolveRange } from "../src/server/lib/time";
import { createApiKey, createSession, SESSION_COOKIE } from "../src/server/services/auth";
import { createForm, getForm, updateForm } from "../src/server/services/forms";
import { recordPayment } from "../src/server/services/payments";
import { getSite, invalidateSite } from "../src/server/services/sites";
import { overview } from "../src/server/services/stats";
import { realPostgresDb, TEST_DATABASE_URL, testDb, testRuntime } from "./helpers";
import { pgliteDb } from "./pglite";

const DAY = 86_400_000;
const NOW = Date.now();
const QUESTIONS = [
  { id: "heard", type: "one", title: "How did you hear about us?", options: [{ id: "pod", label: "Podcast" }, { id: "friend", label: "A friend" }, { id: "ad", label: "An ad" }], other: true, source: true },
  { id: "why", type: "many", title: "What do you like?", optional: true, options: [{ id: "price", label: "Price" }, { id: "speed", label: "Speed" }] },
  { id: "score", type: "score", title: "Would you recommend us?", optional: true },
  { id: "more", type: "long", title: "Anything else?", optional: true },
];

it("text from visitors has no links and, if need be, no emails for an assistant", () => {
  const plain = (s: string) => withoutLinks(s).replaceAll("\u200b", "");
  expect(plain("See [this](https://a.example/x?q=1) and http://me:pw@b.example:80/y, www.c.example/z. Or d.example/?k#f")).toBe("See [this]([link to a.example]) and [link to b.example:80] [link to www.c.example] Or [link to d.example]");
  // The name of a website is often the answer. It stays, and isn't a link.
  expect(plain("Reddit.com, 3.5 stars and/or more")).toBe("Reddit.com, 3.5 stars and/or more");
  expect(withoutLinks("Reddit.com")).not.toContain("Reddit.com");
  expect(withoutEmails("a.b+c@d.example, x%40y.example/z and jörg@müller.example")).toBe("[email], [email]/z and [email]");
  // The rest of an address stays, and so does a name in one that isn't an email.
  expect(withoutEmails("/invite/jane@b.example/ok?to=a%2Bb%40c.example&x=1")).toBe("/invite/[email]/ok?to=[email]&x=1");
  expect(withoutEmails("https://posts.example/@some.name/1")).toBe("https://posts.example/@some.name/1");
  // The name before the @ can be in quotes, with spaces and quotes in it.
  expect(withoutEmails('I am "jane doe"@b.example, or "jane \\"jd\\" doe"@b.example.')).toBe("I am [email], or [email].");
  expect(withoutEmails("/invite/%22jane%20doe%22%40b.example")).toBe("/invite/[email]");
  expect(withoutEmails('We say "hello" @ work')).toBe('We say "hello" @ work');
  // Long nonsense doesn't take long.
  const start = performance.now();
  for (const s of ["a", "a.", "é", "a-", "a@", "a@a.", "a%40a.", "%40", "://", "a://", '"', '"a', '"a"', '\\"']) for (const f of [withoutLinks, withoutEmails]) f(s.repeat(2000));
  expect(performance.now() - start).toBeLessThan(1500);
});

it("text can't become a formula in a spreadsheet", () => {
  for (const bad of ["=1+1", "+1", "-1", "@SUM(A1)", "\t=1", "\r=1", "＝1+1", "＋1", "－1", "＠SUM(A1)"]) expect(csvValue(bad)).toMatch(/^"?'/);
  expect([csvValue(-5), csvValue(null), csvValue('a "b", c'), csvValue("a\nb")]).toEqual(["-5", "", '"a ""b"", c"', '"a\nb"']);
  // A spreadsheet that splits at semicolons begins a cell after each, and a row after each line break.
  for (const [text, safe] of [
    ["a;=1+1", "a;'=1+1"], ["a;＝1+1;b", "a;'＝1+1;b"], ['a;"=1+1"', "a;'\"=1+1\""], ["a\n=1+1", "a\n'=1+1"], ["a;@SUM(A1)", "a;'@SUM(A1)"], ["a;-SUM(A1)", "a;'-SUM(A1)"], ["a;+cmd|' /C x'!A0", "a;'+cmd|' /C x'!A0"],
    ["a;-Sheet2!A1", "a;'-Sheet2!A1"],
  ]) expect(csvValue(text)).toBe(`"${safe.replace(/"/g, '""')}"`);
  // What people write stays as it is, only in quotes.
  for (const text of ["Hi ;-)", "sad ;-( today", "milk;-5 degrees", "I like:\n- the price\n- the charts (all)", "a; b", "me;@jane", "two\n+1 from me!"]) expect(csvValue(text)).toBe(`"${text}"`);
});

describe.each([
  ["sqlite", testDb],
  ["pglite", pgliteDb],
  ...(TEST_DATABASE_URL ? [["postgres", realPostgresDb]] : []),
] as [string, () => Promise<Database>][])("results (%s)", (_name, makeDb) => {
  let db: Database;
  let rt: Runtime;
  let app: ReturnType<typeof createApp>;
  let id: string;
  let n = 0;
  const cookies: Record<string, string> = {};

  beforeEach(async () => {
    db = await makeDb();
    rt = await testRuntime(db);
    app = createApp(() => rt);
    await db.run("INSERT INTO sites (id, domain, name, created_at, timezone, currency) VALUES ('site', 'example.com', 'Example', 0, 'UTC', 'USD')");
    for (const [user, role, revenue] of [["owner", "owner", 1], ["admin", "admin", 0], ["viewer", "viewer", 0], ["paid", "viewer", 1]] as const) {
      await db.run("INSERT INTO users (id, email, password_hash, created_at) VALUES (?, ?, 'x', 0)", [user, `${user}@team.example`]);
      await db.run("INSERT INTO site_members (site_id, user_id, role, can_see_revenue, created_at) VALUES ('site', ?, ?, ?, 0)", [user, role, revenue]);
      const session = (await createSession(db, user)) as string | { token: string };
      cookies[user] = `${SESSION_COOKIE}=${typeof session === "string" ? session : session.token}`;
    }
    id = await make("seconds");
  });
  afterEach(async () => {
    invalidateSite("site");
    await db.close?.();
  });

  const make = async (on: string) => {
    const form = await createForm(db, "site", { name: "Heard", config: { questions: QUESTIONS, when: { on } } }, NOW - 400 * DAY);
    return (await updateForm(db, "site", form.id, { status: "live" }))!.id;
  };
  const request = async (as: string, path: string, method = "GET") => {
    const res = await app.request(`http://openrev.test/api/sites/site/forms${path && `/${path}`}`, { method, headers: { Origin: "http://openrev.test", Cookie: cookies[as] } });
    const text = await res.text();
    return { status: res.status, text, json: text.startsWith("{") ? JSON.parse(text) : null };
  };
  const answer = async (visitor: string, given: Record<string, string[] | number | string>, at = NOW - DAY, form = id) => {
    const response = (++n).toString(16).padStart(32, "0");
    const rows = Object.entries(given).flatMap(([q, v]) => (Array.isArray(v) ? v.map((choice, i) => [q, i, choice.split(":")[0], null, choice.split(":")[1] ?? null]) : [[q, 0, null, typeof v === "number" ? v : null, typeof v === "string" ? v : null]]));
    await db.run("INSERT INTO form_responses (id, site_id, form_id, version, visitor_id, session_id, ts, completed, has_text, request_id, path, source, channel) VALUES (?, 'site', ?, 1, ?, 's', ?, 1, ?, 'r', '/pricing', 'google', 'Organic search')", [response, form, `visitor-${visitor}`, at, Number(rows.some((r) => r[4] !== null))]);
    for (const [q, i, choice, score, text] of rows) await db.run("INSERT INTO form_answers (response_id, question_id, n, site_id, form_id, choice, score, text) VALUES (?, ?, ?, 'site', ?, ?, ?, ?)", [response, q, i, form, choice, score, text]);
    return response;
  };
  const pay = async (visitor: string, type: "new" | "renewal" | "refund", amount: number, extra: Record<string, unknown> = {}) =>
    recordPayment(rt, (await getSite(db, "site"))!, { provider: "api", transactionId: `t${++n}`, type, amount, currency: "USD", visitorId: `visitor-${visitor}`, timestamp: NOW - DAY / 2, ...extra } as Parameters<typeof recordPayment>[2]);
  const rowsOf = (json: any, question: string) => Object.fromEntries(json.questions.find((q: any) => q.id === question).rows.map((r: any) => [r.id, [r.people, r.customers, r.revenue, r.bought_after]]));

  it.runIf(_name === "sqlite")("look up each visitor's answers, and don't go through all of them for each", async () => {
    // Without it, 4,000 answers took 19 seconds on SQLite. PostgreSQL knows how many rows there are, SQLite and D1 don't.
    const plans: string[] = [];
    const all = db.all.bind(db);
    db.all = (async (sql: string, params: unknown[]) => {
      if (sql.includes("latest")) plans.push((await all<{ detail: string }>(`EXPLAIN QUERY PLAN ${sql}`, params as never)).map((r) => r.detail).join("\n"));
      return all(sql, params as never);
    }) as typeof db.all;
    expect((await request("owner", `${id}/results`)).status).toBe(200);
    expect(plans.length).toBeGreaterThan(0);
    for (const plan of plans) expect(plan).toMatch(/SEARCH n USING .*INDEX form_responses_visitor \(site_id=\? AND visitor_id=\? AND form_id=\?/);
  });

  it("have the net money of each answer, with each buyer counted once", async () => {
    await answer("ann", { heard: ["pod"], why: ["price", "speed"], score: 10 });
    await answer("bob", { heard: ["pod"], score: 9 });
    await answer("cid", { heard: ["friend"], why: ["speed"], score: 3 });
    await answer("dee", { heard: ["other:A sign"], score: 8 });
    await answer("eve", { heard: ["pod"], score: 0 });
    // Ann: 50.00 and 30.00, less 10.00 = 70.00. One customer.
    await pay("ann", "new", 5000);
    await pay("ann", "renewal", 3000);
    await pay("ann", "refund", 1000);
    // Bob bought before he answered, and got everything back: a customer with 0.00.
    await pay("bob", "new", 2000, { timestamp: NOW - 3 * DAY });
    await pay("bob", "refund", 2000);
    // Cid pays in euros.
    await pay("cid", "new", 1000, { currency: "EUR" });
    // Never answered.
    await pay("zoe", "new", 99900);
    const euros = Number((await db.first<{ revenue: number }>("SELECT revenue FROM payments WHERE visitor_id = 'visitor-cid'"))!.revenue);
    expect(euros).not.toBe(1000);

    const { status, json } = await request("owner", `${id}/results`);
    expect(status).toBe(200);
    expect(rowsOf(json, "heard")).toEqual({ pod: [3, 2, 7000, 1], friend: [1, 1, euros, 1], other: [1, 0, 0, 0], ad: [0, 0, 0, 0] });
    // Ann picked both and is in both rows, and once in the total.
    expect(rowsOf(json, "why")).toEqual({ price: [1, 1, 7000, 1], speed: [2, 2, 7000 + euros, 2] });
    expect(json.totals).toEqual({ people: 5, customers: 3, revenue: 7000 + euros, bought_after: 2, shown: 0, responses: 5, completed: 5 });
    expect(json).toMatchObject({ currency: "USD", early: true, hidden: false, canRead: true });
    const score = json.questions.find((q: any) => q.id === "score");
    // (10 + 9 + 3 + 8 + 0) / 5 = 6. Two of five would, two wouldn't.
    expect([score.average, score.nps, score.people, score.rows.length]).toEqual([6, 0, 5, 11]);
    expect(json.questions.find((q: any) => q.id === "heard").written).toBe(1);

    // The same as the dashboard says, once Zoe is left out.
    const site = (await getSite(db, "site"))!;
    const report = (await overview(db, { site, range: resolveRange("UTC", { period: "30d" }), filters: [] } as unknown as Parameters<typeof overview>[1])) as any;
    expect(json.totals.revenue).toBe(Number(report.current.revenue) - 99900);
    expect(json.totals.customers).toBe(Number(report.current.customers) - 1);
  });

  it("don't need the visits, and count someone's latest answer", async () => {
    await answer("ann", { heard: ["pod"] }, NOW - 9 * DAY);
    await answer("ann", { heard: ["friend"] }, NOW - 2 * DAY);
    await pay("ann", "new", 5000);
    expect(rowsOf((await request("owner", `${id}/results`)).json, "heard")).toMatchObject({ pod: [0, 0, 0, 0], friend: [1, 1, 5000, 1] });
    const all = (await request("owner", `${id}/results`)).json.totals;
    expect([all.people, all.responses]).toEqual([1, 2]);
    // The latest one within the time that's asked for.
    const day = (days: number) => new Date(NOW - days * DAY).toISOString().slice(0, 10);
    const then = (await request("owner", `${id}/results?from=${day(10)}&to=${day(8)}`)).json;
    expect(rowsOf(then, "heard")).toMatchObject({ pod: [1, 1, 5000, 1], friend: [0, 0, 0, 0] });
    expect((await request("owner", `${id}/results?period=today`)).json.totals.people).toBe(0);
  });

  it("say when it's too early to compare", async () => {
    for (let i = 0; i < 29; i++) await answer(`v${i}`, { heard: ["pod"] });
    expect((await request("owner", `${id}/results`)).json.early).toBe(true);
    await answer("v0", { heard: ["friend"] }, NOW - 1000);
    expect((await request("owner", `${id}/results`)).json.early).toBe(true);
    await answer("v29", { heard: ["pod"] });
    expect((await request("owner", `${id}/results`)).json.early).toBe(false);
  });

  it("keep the names of what was removed", async () => {
    await answer("ann", { heard: ["ad"], more: "Nice" });
    await updateForm(db, "site", id, { config: { ...(await getForm(db, "site", id))!.config, questions: [{ ...QUESTIONS[0], options: QUESTIONS[0].options!.slice(0, 2) }] } });
    const { json } = await request("owner", `${id}/results`);
    expect(json.questions.map((q: any) => [q.id, q.gone])).toEqual([["heard", false], ["more", true]]);
    expect(json.questions[0].rows[0]).toMatchObject({ id: "ad", label: "An ad", gone: true, people: 1 });
    expect((await request("owner", `${id}/answers`)).json.responses[0].answers).toEqual([
      { question: "How did you hear about us?", picked: ["An ad"], score: null, text: null },
      { question: "Anything else?", picked: [], score: null, text: "Nice" },
    ]);
  });

  it("have no money for members who can't see revenue, and no numbers when only buyers are asked", async () => {
    const sale = await make("sale");
    for (const [who, choice] of [["ann", "pod"], ["bob", "pod"], ["cid", "friend"]]) {
      for (const form of [id, sale]) await answer(who, { heard: [choice], score: 9, more: "secret-words" }, NOW - DAY, form);
      await pay(who, "new", 12345);
    }
    const keys = (v: unknown): string[] => (v && typeof v === "object" ? Object.entries(v).flatMap(([k, x]) => [...(Array.isArray(v) ? [] : [k]), ...keys(x)]) : []);
    for (const who of ["admin", "viewer"]) {
      const open = await request(who, `${id}/results`);
      expect(keys(open.json).filter((k) => (REVENUE_FIELDS as readonly string[]).includes(k))).toEqual([]);
      expect(open.json.totals.people).toBe(3);
      const hidden = await request(who, `${sale}/results?period=today`);
      expect(keys(hidden.json).filter((k) => (REVENUE_FIELDS as readonly string[]).includes(k) || ["people", "written", "shown", "responses", "completed", "average"].includes(k))).toEqual([]);
      expect(hidden.json).toMatchObject({ hidden: true, totals: null, early: null, canRead: false, period: "all" });
      expect(hidden.json.questions[0].rows.map((r: any) => [r.id, r.share])).toEqual([["pod", 0.67], ["friend", 0.33], ["ad", 0], ["other", 0]]);
      const list = await request(who, "");
      expect(list.json.forms.map((f: any) => [f.id === sale, f.shown, f.responses]).sort()).toEqual([[false, 0, 3], [true, null, null]]);
      for (const [path, method] of [[`${sale}/answers`, "GET"], [`${sale}/export`, "GET"], [`${sale}/answers?from=0&to=${NOW}`, "DELETE"]]) {
        const res = await request(who, path, method);
        expect([path, res.status]).toEqual([path, 403]);
        expect(res.text).not.toContain("secret-words");
      }
    }
    expect((await request("owner", `${sale}/results`)).json).toMatchObject({ hidden: false, totals: { customers: 3, revenue: 37035 } });
  });

  it("show single answers to owners and admins, and to viewers if the owner wants", async () => {
    await answer("ann", { more: "<img src=x onerror=alert(1)>" });
    expect((await request("admin", `${id}/answers`)).json.responses[0].answers[0].text).toBe("<img src=x onerror=alert(1)>");
    expect((await request("viewer", `${id}/results`)).json.canRead).toBe(false);
    expect((await request("viewer", `${id}/answers`)).status).toBe(403);
    await db.run("UPDATE sites SET settings = '{\"forms\":{\"viewers\":true}}' WHERE id = 'site'");
    invalidateSite("site");
    expect((await request("viewer", `${id}/answers`)).status).toBe(200);
    // Only reading.
    expect((await request("viewer", `${id}/export`)).status).toBe(403);
    expect((await request("viewer", `${id}/answers?from=0&to=${NOW}`, "DELETE")).status).toBe(403);
  });

  it("come page by page, and can be deleted one by one or by time", async () => {
    // Many in one millisecond: none may be skipped or come twice.
    for (let i = 0; i < 120; i++) await answer(`v${i}`, i % 2 ? { heard: ["pod"] } : { heard: ["other:x"] }, NOW - DAY + Math.floor(i / 70));
    const seen: string[] = [];
    let before: string | null = "";
    for (let page = 0; before !== null && page < 9; page++) {
      const { json }: { json: any } = await request("owner", `${id}/answers?before=${before}`);
      seen.push(...json.responses.map((r: any) => r.id));
      before = json.next;
    }
    expect([seen.length, new Set(seen).size]).toEqual([120, 120]);
    expect((await request("owner", `${id}/answers?written=1`)).json.responses.every((r: any) => r.answers[0].text === "x")).toBe(true);

    const other = await make("seconds");
    expect((await request("owner", `${other}/answers/${seen[0]}`, "DELETE")).status).toBe(404);
    expect((await request("owner", `${id}/answers/${seen[0]}`, "DELETE")).status).toBe(200);
    for (const bad of ["", "?from=1", "?to=5", "?from=5&to=5", "?from=a&to=b"]) expect([bad, (await request("owner", `${id}/answers${bad}`, "DELETE")).status]).toEqual([bad, 400]);
    expect((await request("owner", `${id}/answers?from=${NOW - DAY}&to=${NOW - DAY + 1}`, "DELETE")).json.deleted).toBe(70);
    expect((await request("owner", `${id}/results`)).json.totals.responses).toBe(49);
    expect((await request("owner", "")).json.forms.find((f: any) => f.id === id).responses).toBe(49);
    expect(Number((await db.first<{ n: number }>("SELECT COUNT(*) AS n FROM form_answers"))!.n)).toBe(49);
  });

  const visit = (id: string, visitor: string, source: string | null, site = "site") =>
    db.run("INSERT INTO sessions (id, site_id, visitor_id, started_at, last_seen_at, channel, source, entry_page, exit_page) VALUES (?, ?, ?, ?, ?, 'Direct', ?, '/', '/')", [id, site, `visitor-${visitor}`, NOW - 2 * DAY, NOW - 2 * DAY, source]);

  it("say next to each answer where the same people's sales were tracked to", async () => {
    // Ann came with Google and says podcast. Bob came directly. Cid's visit is unknown.
    await visit("s-ann", "ann", "Google");
    await visit("s-bob", "bob", null);
    for (const who of ["ann", "bob", "cid"]) await answer(who, { heard: ["pod"], why: ["price"] });
    await answer("dee", { heard: ["friend"] });
    await pay("ann", "new", 5000);
    await pay("ann", "refund", 1000);
    await pay("bob", "new", 2000);
    await pay("cid", "new", 700);
    const question = async (who: string, name: string) => (await request(who, `${id}/results`)).json.questions.find((q: any) => q.id === name);
    expect((await question("owner", "heard")).tracked).toEqual([
      { id: "pod", state: "traced", source: "Google", customers: 1, revenue: 4000 },
      { id: "pod", state: "traced", source: null, customers: 1, revenue: 2000 },
      { id: "pod", state: "none", source: null, customers: 1, revenue: 700 },
    ]);
    // Only for the question that's about it, and only for who sees revenue.
    expect((await question("owner", "why")).tracked).toBeUndefined();
    expect((await question("viewer", "heard")).tracked).toBeUndefined();
    expect((await question("admin", "heard")).tracked).toBeUndefined();
  });

  it("are suggested as a sale's source, and only a click takes them over", async () => {
    await answer("cid", { heard: ["other:A radio show"] }, NOW - 2 * DAY);
    await answer("cid", { heard: ["pod"], why: ["price"] }, NOW - DAY);
    await answer("dee", { heard: ["other"] });
    await pay("cid", "new", 700);
    const said = async (who: string) => (await request(who, "said?visitors=visitor-cid,visitor-dee,visitor-nobody")).json.said;
    expect(await said("owner")).toEqual({ "visitor-cid": { form_id: id, question: "How did you hear about us?", answer: "Podcast", ts: NOW - DAY } });
    expect(await said("paid")).toEqual({});
    const sale = async () => (await db.first<any>("SELECT id, match_method, match_set_by, last_session_id FROM payments WHERE visitor_id = 'visitor-cid'"))!;
    const before = await sale();
    expect([before.match_set_by, before.last_session_id]).toEqual([null, null]);
    const tracked = async () => (await request("owner", `${id}/results`)).json.questions[0].tracked;
    expect((await tracked())[0]).toMatchObject({ state: "none", revenue: 700 });

    const res = await app.request(`http://openrev.test/api/sites/site/payments/${before.id}/source`, { method: "POST", headers: { Origin: "http://openrev.test", "Content-Type": "application/json", Cookie: cookies.owner }, body: JSON.stringify({ source: "Podcast" }) });
    expect(res.status).toBe(200);
    expect(await sale()).toMatchObject({ match_method: "by_hand", match_set_by: expect.any(String) });
    // It isn't something that was measured, here or in "Revenue traced".
    expect(await tracked()).toEqual([{ id: "pod", state: "by_hand", source: null, customers: 1, revenue: 700 }]);
    const traced = await (await app.request("http://openrev.test/api/sites/site/stats/traced?period=30d", { headers: { Cookie: cookies.owner } })).json() as any;
    expect([traced.traced_revenue, traced.left_out.set_by_hand.revenue]).toEqual([0, 700]);
  });

  it("are on the visitor's page, for who may read them", async () => {
    const sale = await make("sale");
    await answer("ann", { heard: ["pod"], more: "Hi" });
    await answer("ann", { heard: ["friend"] }, NOW - 1000, sale);
    await answer("bob", { more: "Someone else" });
    const seen = async (who: string) => (await request(who, "visitors/visitor-ann")).json.answers.map((r: any) => [r.form_id === sale, r.answers.map((a: any) => a.picked[0] ?? a.text)]);
    expect(await seen("owner")).toEqual([[true, ["A friend"]], [false, ["Podcast", "Hi"]]]);
    // That Ann bought something is revenue.
    expect(await seen("admin")).toEqual([[false, ["Podcast", "Hi"]]]);
    expect(await seen("viewer")).toEqual([]);
  });

  describe("over the API and MCP", () => {
    const keys: Record<string, string> = {};
    const v1 = async (as: string, path: string, method = "GET") => {
      keys[as] ??= (await createApiKey(db, { userId: as, siteId: "site", name: "k" })).key;
      const res = await app.request(`http://openrev.test/api/v1/forms${path}`, { method, headers: { Authorization: `Bearer ${keys[as]}` } });
      return { status: res.status, json: (await res.json()) as any };
    };
    const tool = async (as: string, name: string, args: Record<string, unknown> = {}) => {
      keys[as] ??= (await createApiKey(db, { userId: as, siteId: "site", name: "k" })).key;
      const res = await app.request("http://openrev.test/mcp", { method: "POST", headers: { Authorization: `Bearer ${keys[as]}` }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }) });
      const { content, isError } = ((await res.json()) as any).result;
      return isError ? `Error: ${content[0].text}` : JSON.parse(content[0].text);
    };
    beforeEach(() => Object.keys(keys).forEach((k) => delete keys[k]));

    it("a key sees what the person who made it sees", async () => {
      const sale = await make("sale");
      for (const form of [id, sale]) await answer("ann", { heard: ["pod"], more: "secret-words" }, NOW - DAY, form);
      await pay("ann", "new", 5000);
      const names = (v: unknown): string[] => (v && typeof v === "object" ? Object.entries(v).flatMap(([k, x]) => [...(Array.isArray(v) ? [] : [k]), ...names(x)]) : []);

      expect((await v1("owner", "")).json.data.map((f: any) => [f.id === sale, f.hidden, f.responses]).sort()).toEqual([[false, false, 1], [true, false, 1]]);
      expect((await v1("owner", `/${id}/results`)).json).toMatchObject({ currency: "USD", data: { period: "all", totals: { people: 1, customers: 1, revenue: 5000, bought_after: 1 } } });
      expect((await v1("owner", `/${id}/results?period=today`)).json.data.totals.people).toBe(0);
      const [given] = (await v1("owner", `/${id}/answers`)).json.data;
      expect(given).toMatchObject({ visitor_id: "visitor-ann", answers: [{ picked: ["Podcast"] }, { text: "secret-words" }] });

      for (const who of ["admin", "viewer"]) {
        const seen = [(await v1(who, "")).json, (await v1(who, `/${id}/results`)).json, (await v1(who, `/${sale}/results`)).json, await tool(who, "list_forms"), await tool(who, "get_form_results", { form_id: id }), await tool(who, "get_form_results", { form_id: sale })];
        expect(names(seen).filter((k) => (REVENUE_FIELDS as readonly string[]).includes(k))).toEqual([]);
        // A form for buyers has no numbers at all, and says why.
        expect(seen[0].data.find((f: any) => f.id === sale)).not.toHaveProperty("responses");
        for (const report of [seen[2].data, seen[5]]) expect(names(report).filter((k) => ["people", "responses", "shown", "written"].includes(k))).toEqual([]);
        expect(seen[5]).toMatchObject({ hidden: true, note: expect.stringMatching(/Only buyers see this form.*can't see revenue/) });
        expect([(await v1(who, `/${sale}/answers`)).status, await tool(who, "get_form_answers", { form_id: sale })]).toEqual([403, expect.stringMatching(/^Error: You can't see revenue/)]);
      }
      // Each says beforehand whether the single answers are open to it.
      const open = async (who: string, form = id) => (await v1(who, `/${form}/results`)).json.data.can_read_answers;
      expect([await open("owner"), await open("owner", sale), await open("admin"), await open("admin", sale)]).toEqual([true, true, true, false]);
      expect((await v1("admin", `/${id}/answers`)).json.data).toHaveLength(1);
      for (const who of ["viewer", "paid"]) {
        expect(await open(who)).toBe(false);
        expect((await v1(who, `/${id}/answers`)).status).toBe(403);
        expect(await tool(who, "get_form_answers", { form_id: id })).toMatch(/^Error: Only owners and admins/);
      }
      await db.run("UPDATE sites SET settings = '{\"forms\":{\"viewers\":true}}' WHERE id = 'site'");
      invalidateSite("site");
      expect((await v1("viewer", `/${id}/answers`)).json.data).toHaveLength(1);
      expect([await open("viewer"), await open("viewer", sale)]).toEqual([true, false]);
      expect((await tool("viewer", "get_form_answers", { form_id: id })).answers).toHaveLength(1);
    });

    it("gives answers in pages, and deletes one", async () => {
      for (const [i, who] of ["ann", "bob", "cid"].entries()) await answer(who, { heard: ["pod"], ...(who === "bob" ? {} : { more: who }) }, NOW - DAY + i);
      const first = await v1("owner", `/${id}/answers?limit=2`);
      expect([first.json.data.map((r: any) => r.visitor_id), first.json.form]).toEqual([["visitor-cid", "visitor-bob"], { id, name: "Heard" }]);
      const second = await v1("owner", `/${id}/answers?limit=2&before=${first.json.next}`);
      expect([second.json.data.map((r: any) => r.visitor_id), second.json.next]).toEqual([["visitor-ann"], null]);
      expect((await v1("owner", `/${id}/answers?written=1`)).json.data).toHaveLength(2);
      const mcp = await tool("owner", "get_form_answers", { form_id: id, limit: 1, written_only: true });
      expect((await tool("owner", "get_form_answers", { form_id: id, limit: 1, written_only: true, before: mcp.next })).answers[0].visitor_id).toBe("visitor-ann");

      const one = `/${id}/answers/${second.json.data[0].id}`;
      expect((await v1("viewer", one, "DELETE")).status).toBe(403);
      expect((await v1("admin", one, "DELETE")).json).toEqual({ status: "success", data: { deleted: true } });
      expect((await v1("admin", one, "DELETE")).status).toBe(404);
      expect((await v1("owner", `/${id}/answers`)).json.data).toHaveLength(2);
      expect((await v1("owner", "/nope/results")).status).toBe(404);
      expect(await tool("owner", "get_form_results", { form_id: "nope" })).toMatch(/Form not found/);
    });
  });

  it("can be saved as a file with more answers than are read at once", async () => {
    await db.run(
      `INSERT INTO form_responses (id, site_id, form_id, version, visitor_id, session_id, ts, completed, has_text, request_id)
       WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 1203)
       SELECT 'r' || i, 'site', ?, 1, 'v' || i, 's', 1000000 + i / 700, 1, 0, 'q' FROM n`,
      [id],
    );
    await db.run("INSERT INTO form_answers (response_id, question_id, n, site_id, form_id, score) SELECT id, 'score', 0, 'site', form_id, LENGTH(id) FROM form_responses");
    const rows = (await request("admin", `${id}/export`)).text.split("\n").slice(1).map((r) => r.split(","));
    expect(rows).toHaveLength(1203);
    expect(new Set(rows.map((r) => r[5])).size).toBe(1203);
    expect(rows.every((r) => Number(r[8]) === r[5].length)).toBe(true);
  });

  it("stops a CSV download when the questions change, so that no answer lands under another question", async () => {
    await db.run(
      `INSERT INTO form_responses (id, site_id, form_id, version, visitor_id, session_id, ts, completed, has_text, request_id)
       WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 51)
       SELECT 'r' || i, 'site', ?, 1, 'v' || i, 's', 1000000 + i, 1, 0, 'q' FROM n`,
      [id],
    );
    // Parts of 50 answers, as on Cloudflare's Free plan.
    rt.db = { ...db, limitedQueries: true } as Database;
    const get = (query: string) => app.request(`http://openrev.test/api/sites/site/forms/${id}/export?${query}`, { headers: { Cookie: cookies.admin } });
    expect((await get("")).status).toBe(422);
    const next = async (format: string) => {
      const res = await get(`part=1&format=${format}`);
      expect(res.headers.get("X-Last")).toBeNull();
      return `format=${format}&after=${encodeURIComponent(res.headers.get("X-Next")!)}`;
    };
    const [csv, json] = [await next("csv"), await next("json")];
    // Another wording keeps its column.
    const change = async (questions: unknown[]) => expect(await updateForm(db, "site", id, { config: { questions, when: { on: "seconds" } } } as never)).not.toBeNull();
    await change(QUESTIONS.map((q) => (q.id === "more" ? { ...q, title: "Anything to add?" } : q)));
    const same = await get(csv);
    expect([same.status, same.headers.get("X-Last"), same.headers.get("X-Next"), (await same.text()).trim().split("\n").length]).toEqual([200, "1", null, 1]);
    await change([...QUESTIONS].reverse());
    const changed = await get(csv);
    expect([changed.status, (await changed.json()).error]).toEqual([409, "The form was changed during the download. Start again."]);
    // In JSON each answer has its question.
    expect((await get(json)).status).toBe(200);
    // Exactly one full part is a whole file.
    await db.run("DELETE FROM form_responses WHERE id = 'r51'");
    expect((await get("")).status).toBe(200);
  });

  it("can be saved as a file", async () => {
    await answer("ann", { heard: ["other:=HYPERLINK(1)"], why: ["price", "speed"], score: 7, more: "=1+1" }, Date.UTC(2026, 0, 2));
    await answer("bob", { heard: ["pod"] }, Date.UTC(2026, 0, 3));
    expect((await request("admin", `${id}/export`)).text.split("\n")).toEqual([
      "answered_at,finished,page,source,channel,visitor_id,How did you hear about us?,What do you like?,Would you recommend us?,Anything else?",
      "2026-01-03T00:00:00.000Z,yes,/pricing,google,Organic search,visitor-bob,Podcast,,,",
      '2026-01-02T00:00:00.000Z,yes,/pricing,google,Organic search,visitor-ann,Other: =HYPERLINK(1),"Price; Speed",7,\'=1+1',
    ]);
    // As JSON, each answer says what was asked: two questions can have the same title.
    const json = JSON.parse((await request("admin", `${id}/export?format=json`)).text);
    expect(json).toHaveLength(2);
    expect(json[1]).toEqual({
      answered_at: "2026-01-02T00:00:00.000Z", finished: true, page: "/pricing", source: "google", channel: "Organic search", visitor_id: "visitor-ann",
      answers: [
        { question: "How did you hear about us?", answer: "Other: =HYPERLINK(1)" },
        { question: "What do you like?", answer: "Price; Speed" },
        { question: "Would you recommend us?", answer: 7 },
        { question: "Anything else?", answer: "=1+1" },
      ],
    });
    const day = (await request("admin", `${id}/export?from=2026-01-03&to=2026-01-03`)).text.split("\n");
    expect([day.length, day[1]]).toEqual([2, expect.stringContaining("visitor-bob")]);
    // Without answers, there are still the questions.
    expect((await request("admin", `${id}/export?from=2027-01-01`)).text).toMatch(/^answered_at,.*Anything else\?$/);
  });
});
