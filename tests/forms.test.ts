// Forms: what the owner makes. What visitors answer is in form-answers.test.ts.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../src/server/app";
import type { Database } from "../src/server/db/types";
import { deleteSiteStatements } from "../src/server/routes/sites";
import { createSession, SESSION_COOKIE } from "../src/server/services/auth";
import { createForm, getForm, publishForms, updateForm } from "../src/server/services/forms";
import { getSite, getSiteCached, invalidateSite } from "../src/server/services/sites";
import { changeForm, cleanForm, FORM_LIMITS, FormError, matchesPage, notReady, onPage, type FormConfig, type FormGone } from "../src/shared/forms";
import { TEMPLATES } from "../src/dashboard/lib/form-templates";
import { realPostgresDb, TEST_DATABASE_URL, testDb, testRuntime } from "./helpers";
import { pgliteDb } from "./pglite";

let ids = 0;
const newId = () => `n${++ids}`;
const HEARD = { questions: [{ id: "q1", type: "one", title: "How did you hear about us?", options: [{ id: "pod", label: "Podcast" }, { id: "friend", label: "A friend" }], other: true }] };
const NONE: FormGone = { questions: [], options: {} };

describe("a form's checks", () => {
  it("don't take an id that every object has", () => {
    const form = cleanForm({ questions: [{ ...HEARD.questions[0], id: "constructor", options: [{ id: "constructor", label: "A" }, { label: "B" }] }] }, newId);
    expect(JSON.stringify(form)).not.toContain("constructor");
    expect(changeForm(form, NONE, cleanForm({ questions: [] }, newId), newId).gone.questions).toHaveLength(1);
  });

  it("fills in what's missing and leaves out what it doesn't know", () => {
    const form = cleanForm({ ...HEARD, evil: 1, look: { color: "#ABCDEF", x: 2 } }, newId);
    expect(form).toMatchObject({ repeat: "until", include: [], look: { shape: "card", color: "#abcdef", credit: false }, when: { on: "seconds", seconds: 10 }, words: { next: "Next" } });
    // A buyer isn't asked in each visit.
    expect(cleanForm({ when: { on: "sale" }, repeat: "visit" }, newId).repeat).toBe("until");
    expect(JSON.stringify(form)).not.toMatch(/evil|"x"/);
    expect(cleanForm(form, newId)).toEqual(form);
    expect(notReady(form)).toBeNull();
  });

  it("gives every question and option an id of its own", () => {
    const option = { label: "A" };
    const form = cleanForm({ questions: [{ title: "1", options: [option, option, { id: "other", label: "B" }] }, { id: "same", title: "2" }, { id: "same", title: "3" }, { id: "<b>", title: "4" }] }, newId);
    expect(new Set(form.questions.map((q) => q.id)).size).toBe(4);
    expect(form.questions.every((q) => /^[a-z0-9]+$/.test(q.id))).toBe(true);
    const own = form.questions[0].options.map((o) => o.id);
    expect(new Set(own).size).toBe(3);
    expect(own).not.toContain("other");
  });

  it("refuses what can't work, and says why", () => {
    const refused: [unknown, RegExp][] = [
      [null, /object/],
      [{ questions: {} }, /list/],
      [{ questions: Array(11).fill({ title: "x" }) }, /at most 10 questions/],
      [{ questions: [{ options: Array(21).fill({ label: "x" }) }] }, /at most 20 options/],
      [{ questions: [{ title: "x".repeat(201) }] }, /at most 200 characters/],
      [{ questions: [{ type: "file" }] }, /must be one of/],
      [{ look: { color: "red;}" } }, /colour/i],
      [{ when: { seconds: -1 } }, /whole number/],
      [{ when: { percent: 101 } }, /whole number/],
      [{ include: ["pricing"] }, /start with a slash/],
      [{ include: Array.from({ length: 21 }, (_, i) => `/${i}`) }, /at most 20/],
      [{ repeat: "always" }, /How often/],
      [{ look: { credit: "no" } }, /true or false/],
    ];
    for (const [input, why] of refused) {
      expect(() => cleanForm(input, newId), JSON.stringify(input)).toThrow(FormError);
      expect(() => cleanForm(input, newId)).toThrow(why);
    }
    const problem = (input: unknown) => notReady(cleanForm(input, newId));
    expect(problem({})).toMatch(/Add a question/);
    expect(problem({ questions: [{ type: "short" }] })).toMatch(/no text/);
    expect(problem({ questions: [{ title: "x", options: [{ label: "A" }] }] })).toMatch(/two options/);
    expect(problem({ questions: [{ title: "x", options: [{ label: "A" }, { label: "" }] }] })).toMatch(/without text/);
    expect(problem({ questions: [{ title: "x", options: [{ label: "A" }, { label: "a" }] }] })).toMatch(/twice/);
    expect(problem({ questions: [{ type: "short", title: "x" }], when: { on: "click" } })).toMatch(/button or link/);
  });

  it("keeps the names of questions and options that were removed", () => {
    const before = cleanForm({ questions: [...HEARD.questions, { id: "q2", type: "stars", title: "Stars?" }] }, newId);
    const without = cleanForm({ questions: [{ ...HEARD.questions[0], options: [{ id: "pod", label: "A podcast" }, { id: "ad", label: "An ad" }] }] }, newId);
    const one = changeForm(before, NONE, without, newId);
    expect(one.changed).toBe(true);
    expect(one.gone.options).toEqual({ q1: [{ id: "friend", label: "A friend" }] });
    expect(one.gone.questions.map((q) => q.title)).toEqual(["Stars?"]);
    // It comes back: it isn't gone any more, and the question that is stays.
    const two = changeForm(one.form, one.gone, cleanForm(HEARD, newId), newId);
    expect(two.gone.options).toEqual({ q1: [{ id: "ad", label: "An ad" }] });
    expect(two.gone.questions).toHaveLength(1);
    // Only the look changed.
    expect(changeForm(two.form, two.gone, { ...two.form, repeat: "once" }, newId).changed).toBe(false);
  });

  it("makes a question of another kind a new question, but not one that stores the same", () => {
    const before = cleanForm(HEARD, newId);
    const many = changeForm(before, NONE, cleanForm({ questions: [{ ...HEARD.questions[0], type: "many" }] }, newId), newId);
    expect(many.form.questions[0].id).toBe("q1");
    const stars = changeForm(before, NONE, cleanForm({ questions: [{ id: "q1", type: "stars", title: "Stars?" }] }, newId), newId);
    expect(stars.form.questions[0].id).not.toBe("q1");
    expect(stars.gone.questions[0]).toMatchObject({ id: "q1", options: [{ id: "pod" }, { id: "friend" }] });
  });

  it("matches pages", () => {
    const yes = [["/", "/"], ["/blog/*", "/blog/a/b"], ["*", "/x"], ["/*/thanks", "/shop/1/thanks"], ["*a*b*", "/xaxxb"], ["/a*", "/a"], ["/a*a", "/aa"]];
    const no = [["/", "/x"], ["/blog/*", "/blog"], ["/a*a", "/a"], ["/*/thanks", "/thanks"], ["*ab*ab", "/ab"]];
    for (const [p, path] of yes) expect([p, path, matchesPage(p, path)]).toEqual([p, path, true]);
    for (const [p, path] of no) expect([p, path, matchesPage(p, path)]).toEqual([p, path, false]);
    expect(onPage({ include: [], exclude: ["/admin*"] }, "/admin/x")).toBe(false);
    expect(onPage({ include: ["/pricing"], exclude: [] }, "/")).toBe(false);
    expect(onPage({ include: [], exclude: [] }, "/")).toBe(true);
    // A pattern that would keep a regular expression busy for hours.
    const began = Date.now();
    expect(matchesPage("/" + "*a".repeat(90), "/" + "a".repeat(80) + "b".repeat(5000))).toBe(false);
    expect(Date.now() - began).toBeLessThan(100);
  });
});

describe.each([
  ["sqlite", testDb],
  ["pglite", pgliteDb],
  ...(TEST_DATABASE_URL ? [["postgres", realPostgresDb]] : []),
] as [string, () => Promise<Database>][])("forms of a website (%s)", (_name, makeDb) => {
  let db: Database;
  let app: ReturnType<typeof createApp>;
  const cookies: Record<string, string> = {};

  const call = async (as: string, method: string, path = "", body?: unknown, site = "site") => {
    const res = await app.request(`http://openrev.test/api/sites/${site}/forms${path}`, {
      method,
      headers: { Origin: "http://openrev.test", "Content-Type": "application/json", ...(as ? { Cookie: cookies[as] } : {}) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    return { status: res.status, json: (await res.json()) as any };
  };
  const live = async () => (await getSite(db, "site"))!.settings.forms?.live;

  beforeEach(async () => {
    db = await makeDb();
    const rt = await testRuntime(db);
    app = createApp(() => rt);
    for (const id of ["site", "another"]) await db.run("INSERT INTO sites (id, domain, name, created_at, timezone, settings) VALUES (?, ?, 'Example', 0, 'UTC', '{\"kpiGoal\":\"signup\"}')", [id, `${id}.example.com`]);
    for (const [user, role] of [["owner", "owner"], ["admin", "admin"], ["viewer", "viewer"], ["stranger", null]] as const) {
      await db.run("INSERT INTO users (id, email, password_hash, created_at) VALUES (?, ?, 'x', 0)", [user, `${user}@team.example`]);
      for (const site of ["site", "another"]) if (role && (site === "site" || role === "owner")) await db.run("INSERT INTO site_members (site_id, user_id, role, can_see_revenue, created_at) VALUES (?, ?, ?, 0, 0)", [site, user, role]);
      const session = (await createSession(db, user)) as string | { token: string };
      cookies[user] = `${SESSION_COOKIE}=${typeof session === "string" ? session : session.token}`;
    }
  });
  afterEach(async () => {
    for (const id of ["site", "another"]) invalidateSite(id);
    await db.close?.();
  });

  it("are made, changed, published, paused and deleted", async () => {
    const made = await call("admin", "POST", "", { name: " Heard ", config: HEARD });
    expect([made.status, made.json.form.name, made.json.form.status, made.json.form.version]).toEqual([201, "Heard", "draft", 1]);
    const id = made.json.form.id as string;
    expect(await live()).toBeUndefined();

    // The cached website knows at once that it's live.
    await getSiteCached(db, "site");
    const on = await call("admin", "PATCH", `/${id}`, { status: "live", config: { ...made.json.form.config, include: ["/thanks*"] } });
    expect([on.status, on.json.form.status, on.json.form.version]).toEqual([200, "live", 1]);
    expect((await getSiteCached(db, "site"))!.settings).toMatchObject({ kpiGoal: "signup", forms: { live: [{ id, include: ["/thanks*"], exclude: [] }] } });

    // Other words: another version. The pages follow.
    const changed = await call("admin", "PATCH", `/${id}`, { config: { ...HEARD, questions: [{ ...HEARD.questions[0], title: "Where from?" }] } });
    expect(changed.json.form.version).toBe(2);
    expect(await live()).toEqual([{ id, include: [], exclude: [] }]);
    // A live form can't lose what it needs.
    expect(await call("admin", "PATCH", `/${id}`, { config: {} })).toMatchObject({ status: 400, json: { error: /Add a question/ } });

    expect((await call("viewer", "GET")).json).toMatchObject({ canEdit: false, forms: [{ id, status: "live", questions: 1, on: "seconds", shown: 0, responses: 0 }], settings: { textMonths: 12, viewers: false, dailyMax: 2000 } });
    expect((await call("admin", "PATCH", `/${id}`, { status: "paused" })).json.form.status).toBe("paused");
    expect(await live()).toBeUndefined();
    expect((await call("admin", "PATCH", `/${id}`, { status: "draft" })).status).toBe(400);
    expect((await call("admin", "DELETE", `/${id}`)).status).toBe(200);
    expect((await call("admin", "DELETE", `/${id}`)).status).toBe(404);
    expect((await call("viewer", "GET")).json.forms).toEqual([]);
  });

  it("are for members only, and only owners and admins change them", async () => {
    const { json } = await call("owner", "POST", "", { name: "A", config: HEARD });
    const id = json.form.id;
    expect((await call("viewer", "GET", `/${id}`)).json).toMatchObject({ canEdit: false, form: { id } });
    for (const [method, path, body] of [["POST", "", { name: "B" }], ["PATCH", `/${id}`, { status: "live" }], ["PATCH", "/settings", { viewers: true }], ["DELETE", `/${id}`, undefined]] as const) {
      expect((await call("viewer", method, path, body)).status, `${method} ${path}`).toBe(403);
      expect((await call("stranger", method, path, body)).status).toBe(404);
      expect((await call("", method, path, body)).status).toBe(401);
    }
    expect((await call("stranger", "GET")).status).toBe(404);
    // Another website's owner can't reach it through their own.
    for (const method of ["GET", "PATCH", "DELETE"]) expect((await call("owner", method, `/${id}`, method === "PATCH" ? { name: "X" } : undefined, "another")).status).toBe(404);
    expect((await getForm(db, "site", id))!.name).toBe("A");
    expect((await call("owner", "POST", "", { name: "" })).status).toBe(400);
  });

  it("doesn't tell who can't see revenue how many buyers saw a form, also after it asks others", async () => {
    const ids = [];
    for (const on of ["sale", "seconds"]) {
      const { id } = await createForm(db, "site", { name: on, config: { ...HEARD, when: { on } } });
      ids.push(id);
      await db.run("INSERT INTO form_days (site_id, day, form_id, shown, responses) VALUES ('site', '2026-01-01', ?, 5, 2), ('site', '2026-01-02', ?, 5, 1)", [id, id]);
      for (const who of ["a", "b", "c"]) await db.run("INSERT INTO form_responses (id, site_id, form_id, version, visitor_id, session_id, ts, completed, has_text, request_id) VALUES (?, 'site', ?, 1, ?, 's', 1, 1, 0, 'r')", [`${id}${who}`, id, who]);
    }
    const seen = async (as: string) => Object.fromEntries((await call(as, "GET")).json.forms.map((f: any) => [f.name, [f.shown, f.responses]]));
    expect(await seen("owner")).toEqual({ sale: [10, 3], seconds: [10, 3] });
    expect(await seen("viewer")).toEqual({ sale: [null, null], seconds: [10, 3] });
    await updateForm(db, "site", ids[0], { config: { ...HEARD, when: { on: "code" } } });
    await updateForm(db, "site", ids[0], { config: { ...HEARD, when: { on: "scroll" } } });
    expect((await seen("viewer")).sale).toEqual([null, null]);
  });

  it("doesn't write over someone else's change", async () => {
    const form = await createForm(db, "site", { name: "A", config: HEARD });
    const mine = await call("owner", "PATCH", `/${form.id}`, { name: "Mine", updated_at: form.updated_at });
    expect(mine.status).toBe(200);
    expect(await call("admin", "PATCH", `/${form.id}`, { name: "Theirs", updated_at: form.updated_at })).toMatchObject({ status: 409, json: { error: /Someone else/ } });
    expect((await getForm(db, "site", form.id))!.name).toBe("Mine");
  });

  it("knows all live forms after several go live at once, and stops at the limits", async () => {
    const forms = [];
    for (let i = 0; i < FORM_LIMITS.live + 1; i++) forms.push(await createForm(db, "site", { name: `F${i}`, config: HEARD }));
    await Promise.all(forms.slice(0, 3).map((f) => updateForm(db, "site", f.id, { status: "live" })));
    expect((await live())!.map((f) => f.id).sort()).toEqual(forms.slice(0, 3).map((f) => f.id).sort());
    for (const f of forms.slice(3, -1)) await updateForm(db, "site", f.id, { status: "live" });
    await expect(updateForm(db, "site", forms.at(-1)!.id, { status: "live" })).rejects.toThrow(/At most 10/);
    // One that is live already can still be changed.
    expect((await updateForm(db, "site", forms[0].id, { name: "Still" }))!.name).toBe("Still");
    for (let i = forms.length; i < FORM_LIMITS.forms; i++) await createForm(db, "site", { name: `F${i}` });
    await expect(createForm(db, "site", { name: "one more" })).rejects.toThrow(/at most 50/);
    // The other website has room.
    await createForm(db, "another", { name: "x" });
  });

  it("aren't live in the settings when one is paused while it goes live", async () => {
    const { id } = await createForm(db, "site", { name: "A", config: HEARD });
    let paused = false;
    // With this, pausing leaves the settings as they are, so nothing tells the other one that it's too late.
    await publishForms(db, "site");
    // Just before the list with the form in it is written.
    const slow = new Proxy(db, {
      get: (target, key) => {
        const value = Reflect.get(target, key);
        if (key !== "run") return typeof value === "function" ? value.bind(target) : value;
        return async (sql: string, params: unknown[]) => {
          if (/^UPDATE sites SET settings/.test(sql) && !paused) {
            paused = true;
            await updateForm(db, "site", id, { status: "paused" });
          }
          return target.run(sql, params as never);
        };
      },
    });
    await updateForm(slow, "site", id, { status: "live" });
    expect([paused, (await getForm(db, "site", id))!.status, await live()]).toEqual([true, "paused", undefined]);
  });

  it("have settings for the whole website", async () => {
    expect((await call("admin", "PATCH", "/settings", { textMonths: 3, viewers: true, dailyMax: 50 })).json.settings).toEqual({ textMonths: 3, viewers: true, dailyMax: 50 });
    // A form that goes live doesn't lose them, and saving other settings doesn't lose the forms.
    const { id } = await createForm(db, "site", { name: "A", config: HEARD });
    await updateForm(db, "site", id, { status: "live" });
    await app.request("http://openrev.test/api/sites/site", { method: "PATCH", headers: { Cookie: cookies.owner, Origin: "http://openrev.test" }, body: '{"settings":{"kpiGoal":"buy","forms":{"live":[]}}}' });
    expect((await getSite(db, "site"))!.settings).toMatchObject({ kpiGoal: "buy", forms: { textMonths: 3, live: [{ id }] } });
    for (const bad of [{ textMonths: -1 }, { textMonths: 121 }, { dailyMax: 1 }, { dailyMax: "9" }, { viewers: 1 }]) expect((await call("admin", "PATCH", "/settings", bad)).status, JSON.stringify(bad)).toBe(400);
  });

  it("stay after a reset without their answers, and go with the website", async () => {
    for (const site of ["site", "another"]) {
      const { id } = await createForm(db, site, { name: "A", config: HEARD });
      await updateForm(db, site, id, { status: "live" });
      await db.run("INSERT INTO form_responses (id, site_id, form_id, version, visitor_id, session_id, ts, completed, has_text, request_id) VALUES (?, ?, ?, 1, 'v', 's', 0, 1, 1, 'r')", [`r-${site}`, site, id]);
      await db.run("INSERT INTO form_answers (response_id, question_id, n, site_id, form_id, text) VALUES (?, 'q1', 0, ?, ?, 'hello')", [`r-${site}`, site, id]);
      await db.run("INSERT INTO form_days (site_id, day, form_id, shown, responses) VALUES (?, '2026-01-01', ?, 5, 1)", [site, id]);
    }
    const count = async (table: string, site: string) => Number((await db.first<{ n: number }>(`SELECT COUNT(*) AS n FROM ${table} WHERE site_id = ?`, [site]))!.n);
    const all = async (site: string) => Promise.all(["forms", "form_responses", "form_answers", "form_days"].map((t) => count(t, site)));
    await db.batch(deleteSiteStatements("site", false));
    expect(await all("site")).toEqual([1, 0, 0, 0]);
    expect(await live()).toHaveLength(1);
    expect(await all("another")).toEqual([1, 1, 1, 1]);
    await db.batch(deleteSiteStatements("site", true));
    expect(await all("site")).toEqual([0, 0, 0, 0]);
    await publishForms(db, "site");
    // Deleting a form takes its answers too.
    const [{ id }] = await db.all<{ id: string }>("SELECT id FROM forms WHERE site_id = 'another'");
    expect((await call("owner", "DELETE", `/${id}`, undefined, "another")).status).toBe(200);
    expect(await all("another")).toEqual([0, 0, 0, 0]);
  });
});

/** The type is what the editor sends. */
const _typed: FormConfig = cleanForm({}, newId);
void _typed;

describe("the forms to start with", () => {
  it.each(TEMPLATES)("$name can go live as it is", ({ config }) => {
    const form = cleanForm(config, newId);
    expect(notReady(form)).toBeNull();
    // Nothing got lost or cut on the way.
    expect(form.questions.map((q) => [q.type, q.title, q.options.map((o) => o.label)])).toEqual(config.questions.map((q) => [q.type, q.title, (q.options ?? []).map((o) => o.label)]));
    expect(form.when).toMatchObject(config.when ?? {});
  });
});
