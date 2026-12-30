// "New answer" alerts: which answers they're for, who gets what, and how many go out.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../src/server/app";
import type { Runtime } from "../src/server/context";
import type { Database } from "../src/server/db/types";
import { ALERTS_PER_HOUR, invalidateAlerts } from "../src/server/services/alerts";
import { createSession, SESSION_COOKIE } from "../src/server/services/auth";
import { forgetPublished, recordAnswer } from "../src/server/services/form-answers";
import { createForm, deleteForm, updateForm } from "../src/server/services/forms";
import { ingestEvent } from "../src/server/services/ingest";
import { invalidateSite } from "../src/server/services/sites";
import { realPostgresDb, TEST_DATABASE_URL, testDb, testRuntime } from "./helpers";
import { pgliteDb } from "./pglite";

const CHROME = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36";
const HOOK = "https://hooks.example.com/answers";
const QUESTIONS = [
  { id: "heard", type: "one", title: "How did you hear about us?", options: [{ id: "pod", label: "Podcast" }, { id: "friend", label: "A friend" }], other: true, optional: true },
  { id: "stars", type: "stars", title: "How is it?", optional: true },
  { id: "score", type: "score", title: "Would you recommend us?", optional: true },
  { id: "more", type: "long", title: "Anything else?", optional: true },
];

describe.each([
  ["sqlite", testDb],
  ["pglite", pgliteDb],
  ...(TEST_DATABASE_URL ? [["postgres", realPostgresDb]] : []),
] as [string, () => Promise<Database>][])("alerts about answers (%s)", (_name, makeDb) => {
  let db: Database;
  let rt: Runtime;
  let app: ReturnType<typeof createApp>;
  let form: string;
  let sale: string;
  let hooks: any[] = [];
  let emails: { to: string[]; subject: string; text: string; html: string }[] = [];
  let work: Promise<unknown>[] = [];
  let n = 0;
  const cookies: Record<string, string> = {};
  const meta = { ip: "203.0.113.7", userAgent: CHROME, geo: null, optedOut: false };

  beforeEach(async () => {
    [hooks, emails, work, n] = [[], [], [], 0];
    db = await makeDb();
    rt = await testRuntime(db);
    rt.config = { ...rt.config, publicUrl: "https://openrev.test", resendApiKey: "re_test" };
    rt.waitUntil = (p) => void work.push(p.catch(() => {}));
    rt.postPublic = async (_url, body) => (hooks.push(JSON.parse(body)), { status: 200, body: "" });
    vi.stubGlobal("fetch", async (_url: string | URL, init?: RequestInit) => (emails.push(...[JSON.parse(String(init?.body))].flat()), new Response("{}", { status: 200 })));
    app = createApp(() => rt);
    forgetPublished();
    await db.run("INSERT INTO sites (id, domain, name, created_at, timezone, settings) VALUES ('site', 'example.com', 'Example', 0, 'UTC', '{}')");
    for (const [user, role, revenue] of [["owner", "owner", 1], ["admin", "admin", 0], ["viewer", "viewer", 0], ["paid", "viewer", 1]] as const) {
      await db.run("INSERT INTO users (id, email, password_hash, created_at) VALUES (?, ?, 'x', 0)", [user, `${user}@team.example`]);
      await db.run("INSERT INTO site_members (site_id, user_id, role, can_see_revenue, created_at) VALUES ('site', ?, ?, ?, 0)", [user, role, revenue]);
      const session = (await createSession(db, user)) as string | { token: string };
      cookies[user] = `${SESSION_COOKIE}=${typeof session === "string" ? session : session.token}`;
    }
    form = await make("Feedback", "click");
    sale = await make("Buyers", "sale");
  });
  afterEach(async () => {
    vi.unstubAllGlobals();
    invalidateSite("site");
    invalidateAlerts("site");
    await db.close?.();
  });

  const make = async (name: string, on: string) => {
    const { id } = await createForm(db, "site", { name, config: { questions: QUESTIONS, when: { on, selector: "#a" } } });
    await updateForm(db, "site", id, { status: "live" });
    return id;
  };
  const call = async (as: string, path: string, method: string, body?: unknown) => {
    const res = await app.request(`http://openrev.test/api/sites/site/alerts${path}`, { method, headers: { Origin: "http://openrev.test", "Content-Type": "application/json", Cookie: cookies[as] }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: res.status, json: (await res.json()) as any };
  };
  const add = async (config: Record<string, unknown> = {}, channel = "webhook", as = "owner") => {
    const res = await call(as, "", "POST", { type: "answer", channel, config: { ...(channel === "webhook" ? { url: HOOK } : {}), ...config } });
    expect(res.json.error, JSON.stringify(res.json)).toBeUndefined();
    return res.json.alert as { id: string; config: Record<string, unknown> };
  };
  const settle = async () => {
    while (work.length) await Promise.all(work.splice(0));
  };
  const answer = async (answers: unknown[], opts: { form?: string; visitor?: string; completed?: boolean; request?: string } = {}) => {
    const visitor = opts.visitor ?? `visitor-${++n}`;
    await ingestEvent(rt, { type: "pageview", websiteId: "site", href: "https://example.com/pricing?ref=newsletter", visitorId: visitor, sessionId: `session-${visitor}` }, meta);
    const res = await recordAnswer(rt, { type: "answer", websiteId: "site", formId: opts.form ?? form, version: 1, href: "https://example.com/pricing", visitorId: visitor, sessionId: `session-${visitor}`, ms: 4000, completed: opts.completed ?? true, answers }, meta, opts.request ?? `request-${++n}`);
    await settle();
    return res;
  };
  const POD = [{ q: "heard", choices: ["pod"] }];
  const EVIL = "See https://evil.example <!channel>\nSecond line";

  it("say what was picked, and what was written only when that's turned on", async () => {
    await add();
    await add({ includeText: true });
    expect(await answer([...POD, { q: "score", score: 9 }, { q: "more", text: EVIL }])).toEqual({ ok: true });
    expect(hooks).toHaveLength(2);
    const [closed, open] = hooks.sort((a, b) => Number(JSON.stringify(a).includes("evil")) - Number(JSON.stringify(b).includes("evil")));
    expect(closed).toMatchObject({ event: "form.answered", title: "📝 New answer: Feedback", url: `https://openrev.test/sites/site/forms/${form}` });
    expect(closed.data).toEqual({
      form: { id: form, name: "Feedback" },
      answer_id: expect.any(String),
      finished: true,
      page: "/pricing",
      source: "newsletter",
      channel: expect.any(String),
      visitor_id: "visitor-1",
      answers: [
        { question: "How did you hear about us?", picked: ["Podcast"], score: null, has_text: false },
        { question: "Would you recommend us?", picked: [], score: 9, has_text: false },
        { question: "Anything else?", picked: [], score: null, has_text: true },
      ],
      left_out: 0,
    });
    expect(closed.text).toContain("How did you hear about us? Podcast\nWould you recommend us? 9\nAnything else? (with text)");
    expect(JSON.stringify(closed)).not.toMatch(/evil|Second/);
    // As it was written in the data. In the message it's one line, without a link.
    expect(open.data.answers[2].text).toBe(EVIL);
    expect(open.text).toMatch(/^Anything else\? “See .* Second line”$/m);
    expect(open.text).not.toMatch(/https:\/\/evil|evil\.example/);
  });

  it("are for one form, low scores or one option, if someone picks that", async () => {
    await add({ form, only: "option", question: "heard", option: "friend" });
    await answer(POD);
    await answer([{ q: "heard", choices: ["friend"] }], { form: sale });
    expect(hooks).toHaveLength(0);
    await answer([{ q: "heard", choices: ["friend"] }]);
    expect(hooks).toHaveLength(1);
    await add({ only: "low" });
    hooks = [];
    for (const [q, score] of [["score", 7], ["score", 6], ["stars", 3], ["stars", 2], ["stars", 1], ["score", 0]]) await answer([{ q, score }]);
    expect(hooks.map((h) => h.data.answers[0].score)).toEqual([6, 2, 1, 0]);
  });

  it("go out once per answer, also when it's finished later or sent again", async () => {
    await add({ only: "low" });
    await add();
    const visitor = "visitor-one";
    await answer(POD, { visitor, completed: false, request: "one" });
    await answer(POD, { visitor, completed: false, request: "one" });
    expect(hooks.map((h) => [h.data.finished, h.text.includes("Stopped before the end")])).toEqual([[false, true]]);
    // Now it's also one with a low score.
    await answer([...POD, { q: "stars", score: 1 }], { visitor });
    expect(hooks.map((h) => h.data.finished)).toEqual([false, true]);
    expect((await answer(POD, { visitor })).ok).toBe(false);
    expect(hooks).toHaveLength(2);
  });

  it("stop at a number per hour, and then say how many were left out", async () => {
    const { id } = await add();
    for (let i = 0; i < ALERTS_PER_HOUR + 3; i++) await answer(POD);
    // One that was left out and is then finished counts once.
    await answer(POD, { visitor: "visitor-late", completed: false });
    await answer([...POD, { q: "stars", score: 5 }], { visitor: "visitor-late" });
    expect(hooks).toHaveLength(ALERTS_PER_HOUR);
    expect(hooks.map((h) => /more are paused/.test(h.text)).lastIndexOf(false)).toBe(ALERTS_PER_HOUR - 2);
    expect(hooks.at(-1).text).toContain("more are paused");
    await db.run("UPDATE alert_history SET ts = ts - 3600001");
    await answer(POD);
    expect(hooks.at(-1).data.left_out).toBe(4);
    expect(hooks.at(-1).text).toContain("4 answers before this one came without an alert");
    await answer(POD);
    expect(hooks.at(-1).data.left_out).toBe(0);
    // A message that didn't arrive doesn't lose the number.
    for (const i of [1, 2]) await db.run("INSERT INTO jobs (name, last_run_at) VALUES (?, 0)", [`answers-left-out:${id}:any:${i}`]);
    rt.postPublic = async () => ({ status: 500, body: "" });
    await answer(POD);
    rt.postPublic = async (_url, body) => (hooks.push(JSON.parse(body)), { status: 200, body: "" });
    await answer(POD);
    expect(hooks.at(-1).data.left_out).toBe(2);
    await call("owner", `/${id}`, "DELETE");
    expect(await db.all("SELECT name FROM jobs WHERE name LIKE 'answers-left-out:%'")).toEqual([]);
  });

  it("count an answer that was left out once, and not with its own alert", async () => {
    await add({ only: "low" });
    for (let i = 0; i < ALERTS_PER_HOUR; i++) await db.run("INSERT INTO alert_history (id, alert_id, site_id, ts, status) SELECT ?, id, 'site', ?, 'sent' FROM alerts", [`x${i}`, Date.now()]);
    const left = async () => (await db.all("SELECT name FROM jobs WHERE name LIKE 'answers-left-out:%'")).length;
    const low = [...POD, { q: "stars", score: 1 }];
    // Only what's added at the end makes it one with a low score.
    await answer(POD, { visitor: "visitor-a", completed: false });
    expect(await left()).toBe(0);
    await answer(low, { visitor: "visitor-a" });
    expect(await left()).toBe(1);
    await answer(low, { visitor: "visitor-b", completed: false });
    expect(await left()).toBe(2);
    await db.run("UPDATE alert_history SET ts = ts - 3600001");
    await answer([...low, { q: "score", score: 1 }], { visitor: "visitor-b" });
    expect(hooks.map((h) => h.data.left_out)).toEqual([1]);
    expect(await left()).toBe(0);
  });

  it("don't count answers from buyers for who may not know of them", async () => {
    const { id } = await add({ email: "owner@team.example, admin@team.example" }, "email");
    for (const k of ["any:1", "buyer:2", "buyer:3"]) await db.run("INSERT INTO jobs (name, last_run_at) VALUES (?, 0)", [`answers-left-out:${id}:${k}`]);
    await answer(POD);
    expect(emails.map((e) => [e.to[0].split("@")[0], /1 answer before this one/.test(e.text)]).sort()).toEqual([["admin", true], ["owner", true]]);
    emails = [];
    await answer(POD, { form: sale });
    expect(emails.map((e) => [e.to[0].split("@")[0], /2 answers before this one/.test(e.text)])).toEqual([["owner", true]]);
  });

  it("follow what's set now, not what another server process still has in its cache", async () => {
    const { id } = await add({ includeText: true });
    const theirs = await add({}, "webhook", "admin");
    await answer([...POD, { q: "more", text: "secret-words" }]);
    expect(hooks.filter((h) => JSON.stringify(h).includes("secret-words"))).toHaveLength(1);
    // Changed by another process, so this one's cache still has the alerts as they were.
    const row = (await db.first<{ config: string }>("SELECT config FROM alerts WHERE id = ?", [id]))!;
    await db.run("UPDATE alerts SET config = ? WHERE id = ?", [JSON.stringify({ ...JSON.parse(row.config), includeText: false }), id]);
    await db.run("UPDATE alerts SET enabled = 0 WHERE id = ?", [theirs.id]);
    hooks = [];
    await answer([...POD, { q: "more", text: "secret-words" }]);
    expect(hooks).toHaveLength(1);
    expect(JSON.stringify(hooks)).not.toContain("secret-words");
  });

  it("give email readers only what they may see", async () => {
    const everyone = "owner@team.example, admin@team.example, viewer@team.example, paid@team.example, else@where.example";
    await add({ email: everyone, includeText: true }, "email");
    const got = async (which: string) => {
      emails = [];
      await answer([...POD, { q: "more", text: "secret-words" }], { form: which });
      return Object.fromEntries(emails.map((e) => [e.to[0].split("@")[0], `${e.subject}${e.text}${e.html}`.includes("Podcast") && `${e.text}${e.html}`.includes("secret-words")]));
    };
    expect(await got(form)).toEqual({ owner: true, admin: true, else: true, viewer: false, paid: false });
    for (const e of emails.filter((e) => /viewer|paid/.test(e.to[0]))) expect(`${e.subject}${e.text}${e.html}`).not.toMatch(/Podcast|secret|newsletter|pricing/);
    for (const e of emails) expect(e.text).toContain("https://openrev.test/api/stop-emails?t=");
    // Whoever answers this one is a customer.
    expect(await got(sale)).toEqual({ owner: true, else: true, paid: false });
    // The owner lets viewers read answers.
    await db.run("UPDATE sites SET settings = ? WHERE id = 'site'", [JSON.stringify({ ...JSON.parse((await db.first<{ settings: string }>("SELECT settings FROM sites WHERE id = 'site'"))!.settings), viewers: undefined }).replace('"forms":{', '"forms":{"viewers":true,')]);
    expect(await got(form)).toEqual({ owner: true, admin: true, else: true, viewer: true, paid: true });
    expect(await got(sale)).toEqual({ owner: true, else: true, paid: true });
  });

  it("don't tell an admin without revenue who bought", async () => {
    const refused = await call("admin", "", "POST", { type: "answer", channel: "webhook", config: { url: HOOK, form: sale } });
    expect([refused.status, refused.json.error]).toEqual([400, expect.stringMatching(/Only buyers see this form/)]);
    // The browser can't say it may.
    const theirs = await add({ buyers: true }, "webhook", "admin");
    expect(theirs.config.buyers).toBe(false);
    await answer(POD, { form: sale });
    expect(hooks).toHaveLength(0);
    await answer(POD);
    expect(hooks).toHaveLength(1);
    // Pausing it doesn't change that, and neither does turning a form into one for buyers.
    await call("owner", `/${theirs.id}`, "PATCH", { enabled: false });
    await call("owner", `/${theirs.id}`, "PATCH", { enabled: true });
    const chosen = await add({ form }, "webhook", "admin");
    await updateForm(db, "site", form, { config: { questions: QUESTIONS, when: { on: "sale" } } });
    invalidateSite("site");
    const changed = await call("admin", `/${chosen.id}`, "PATCH", { config: { form, includeText: true } });
    expect([changed.status, changed.json.error]).toEqual([400, expect.stringMatching(/Only buyers see this form/)]);
    expect((await call("admin", `/${chosen.id}`, "PATCH", { enabled: false })).status).toBe(200);
    await answer(POD);
    await answer(POD, { form: sale });
    expect(hooks).toHaveLength(1);

    const owners = await add();
    for (const [path, method, body] of [[`/${owners.id}`, "PATCH", { config: { url: "https://mine.example/x" } }], [`/${owners.id}`, "PATCH", { enabled: false }], [`/${owners.id}/test`, "POST", {}]] as const) expect((await call("admin", path, method, body)).status).toBe(403);
    await answer(POD, { form: sale });
    expect(hooks).toHaveLength(2);
    const history = async (as: string) => (await call(as, "", "GET")).json.history.map((h: any) => h.message);
    expect(await history("owner")).toContain("📝 New answer: Buyers");
    expect(await history("admin")).toEqual(["📝 New answer: Feedback"]);
    expect((await call("admin", `/${owners.id}`, "DELETE")).status).toBe(200);
  });

  it("only watch what a form has, and can be paused when the form is gone", async () => {
    const tried = async (config: Record<string, unknown>) => (await call("owner", "", "POST", { type: "answer", channel: "webhook", config: { url: HOOK, ...config } })).json.error;
    expect(await tried({ form: "nope" })).toMatch(/not found/);
    expect(await tried({ only: "option" })).toMatch(/Pick the form/);
    expect(await tried({ form, only: "option", question: "heard", option: "nope" })).toMatch(/Pick the answer/);
    expect(await tried({ form, only: "option", question: "heard", option: "other" })).toBeUndefined();
    const { id } = await createForm(db, "site", { name: "Text", config: { questions: [QUESTIONS[3]] } });
    expect(await tried({ form: id, only: "low" })).toMatch(/no question with stars or a score/);
    const alert = await add({ form: id });
    expect((await call("owner", `/${alert.id}/test`, "POST", {})).status).toBe(200);
    expect(hooks.at(-1)).toMatchObject({ event: "test", text: expect.stringContaining("Your new answer alert") });
    await deleteForm(db, "site", id);
    expect((await call("owner", `/${alert.id}`, "PATCH", { enabled: false })).status).toBe(200);
  });
});
