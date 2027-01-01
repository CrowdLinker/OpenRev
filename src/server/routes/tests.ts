import { Hono, type Context } from "hono";
import { getCookie } from "hono/cookie";
import { VERSION, type AppEnv } from "../context";
import { TEST_LIMITS, TEST_WEEKS, TestError } from "../../shared/test-rules";
import type { LiveTests } from "../../shared/tests";
import { revokeTests, testingAssistants } from "../services/assistants";
import { SESSION_COOKIE } from "../services/auth";
import { changeSettings, getSite, getSiteCached } from "../services/sites";
import { createTest, deleteTest, getTest, keepTest, listTests, liveTests, startTest, stopProgramTests, stopTest, TestChanged, updateTest, type Test } from "../services/tests";
import { editKey, editOnPage, linePages, mayEdit } from "../services/test-edit";
import { tellStarted } from "../services/test-emails";
import { lookBefore } from "../services/test-page";
import { outcomeOf, testReport } from "../services/test-results";
import { fail, readJson, requireUser, siteForUser } from "./helpers";

const NOT_FOUND = "Test not found";
const siteId = (c: Context<AppEnv>) => c.req.param("siteId")!;

/** Without the stored result: it can tell of sales, and the report says who may see what. */
/** Not why it ended: that a test on purchases did harm is about sales. The report says it to whoever may see it. */
const shown = ({ result: _result, end_reason: _reason, app, ...test }: Test) => ({ ...test, app: app && { name: app.name, looked: !!app.looked } });

/** Says why something isn't possible. */
async function checked<T>(work: Promise<T>): Promise<NonNullable<T>> {
  let result: T;
  try {
    result = await work;
  } catch (err) {
    if (err instanceof TestError) fail(400, err.message);
    if (err instanceof TestChanged) fail(409, err.message);
    throw err;
  }
  return result || fail(404, NOT_FOUND);
}

const cors = { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Methods": "GET, OPTIONS", "Access-Control-Max-Age": "86400" };

/** Seconds a browser or a server keeps the answer. With the 30 below, a test that's stopped is gone after about 90. */
const KEEP = 60;
/** Seconds one answer serves everyone near it, where the platform has a cache (Cloudflare). Elsewhere the website's row is cached as long. */
const SHARED = 30;

/** Where websites and servers get the tests and flags that are on. Public, like /api/events: every page of the website may ask. */
export function liveTestRoutes() {
  const app = new Hono<AppEnv>();

  app.options("/api/tests/:websiteId", (c) => c.body(null, 204, cors));

  app.get("/api/tests/:websiteId", async (c) => {
    const rt = c.get("rt");
    const now = Date.now();
    const id = c.req.param("websiteId");
    const known = id.length <= 64;
    const secret = c.req.query("preview");
    // Somebody looks at a draft: that's read now, and nobody else gets it.
    if (secret && known) return c.json(await liveTests(rt.db, await getSite(rt.db, id), now, secret.slice(0, 100)), 200, { ...cors, "Cache-Control": "no-store" });

    const answer = (tests: LiveTests, age: number) => c.json(tests, 200, { ...cors, "Cache-Control": `public, max-age=${KEEP - age}, s-maxage=${KEEP - age}` });
    const cache = known ? rt.responseCache : undefined;
    if (!cache) return answer(await liveTests(rt.db, known ? await getSiteCached(rt.db, id) : null, now), 0);

    const key = `${new URL(c.req.url).origin}/__openrev/tests/${VERSION}/${encodeURIComponent(id)}`;
    const hit = await cache
      .match(key)
      .then((res) => res?.json() as Promise<{ at: number; tests: LiveTests }> | undefined)
      .catch(() => undefined);
    const age = hit ? Math.floor((now - hit.at) / 1000) : -1;
    if (hit && age >= 0 && age < SHARED) return answer({ ...hit.tests, tests: hit.tests.tests.filter((t) => !t.until || t.until > now) }, age);
    // Not from the row's own cache: the two would add up.
    const tests = await liveTests(rt.db, await getSite(rt.db, id), now);
    rt.waitUntil(cache.put(key, new Response(JSON.stringify({ at: now, tests }), { headers: { "Content-Type": "application/json", "Cache-Control": `public, max-age=${SHARED}` } })).catch(() => {}));
    return answer(tests, 0);
  });

  // The editor on the page. It says who it is with the key from its link, and never with a cookie. As plain text, so that
  // the browser doesn't have to ask first.
  app.post("/api/tests/:websiteId/edit", async (c) => {
    const say = (body: object, status: 200 | 400 | 403 | 409 = 200) => c.json(body, status, { ...cors, "Cache-Control": "no-store" });
    const text = await c.req.text();
    let asked: unknown;
    try {
      asked = text.length <= 200_000 && !/\\u0000/i.test(text) ? JSON.parse(text) : null;
    } catch {
      asked = null;
    }
    if (typeof asked !== "object" || asked === null) return say({ error: "This can't be saved" }, 400);
    try {
      const answer = await editOnPage(c.get("rt"), c.req.param("websiteId"), asked as Record<string, unknown>);
      return answer ? say(answer) : say({ error: "This link is over. Open the page again from the test in OpenRev" }, 403);
    } catch (err) {
      if (err instanceof TestError) return say({ error: err.message }, 400);
      if (err instanceof TestChanged) return say({ error: err.message }, 409);
      throw err;
    }
  });

  return app;
}

/** Tests and flags, under /api/sites/:siteId/tests. Members see them, owners and admins change them. Share links have their own view (services/test-share.ts). */
export function testRoutes() {
  const app = new Hono<AppEnv>();

  app.get("/", async (c) => {
    const { site, role, canSeeRevenue } = await siteForUser(c, siteId(c));
    const { db } = c.get("rt");
    const tests = await listTests(db, site.id);
    const allowed = role === "viewer" ? 0 : await testingAssistants(db, site.id);
    return c.json({ assistants: { allowed, personLooks: !!site.settings.personLooks }, tests: tests.map((test) => ({ ...shown(test), outcome: outcomeOf(test, canSeeRevenue) })), canEdit: role !== "viewer", limits: { ...TEST_LIMITS, weeks: TEST_WEEKS } });
  });

  app.get("/:testId", async (c) => {
    const { site, role, canSeeRevenue } = await siteForUser(c, siteId(c));
    const { db } = c.get("rt");
    const test = await checked(getTest(db, site.id, c.req.param("testId")));
    // A flag counts nobody, and a draft hasn't yet.
    const report = test.kind === "test" && test.status !== "draft" ? await testReport(db, site, test, canSeeRevenue) : null;
    const line = test.kind === "test" && test.status !== "ended" ? await linePages(c.get("rt"), site.id, test) : null;
    return c.json({ test: shown(test), report, line, canEdit: role !== "viewer" });
  });

  /** For who may change them. */
  const editor = async (c: Context<AppEnv>) => {
    const { site, canSeeRevenue } = await siteForUser(c, siteId(c), "admin");
    const rt = c.get("rt");
    const user = requireUser(c);
    return { rt, user, db: rt.db, id: site.id, test: c.req.param("testId") ?? "", access: { revenue: canSeeRevenue, userId: user.id, retentionDays: rt.config.retentionDays }, mail: { rt, site, name: user.name || user.email }, lookAt: (test: Test) => lookBefore(rt, site, test) };
  };

  app.post("/", async (c) => {
    const { db, id, access } = await editor(c);
    return c.json({ test: shown(await checked(createTest(db, id, await readJson(c), access))) }, 201);
  });

  app.patch("/assistants", async (c) => {
    const { db, id } = await editor(c);
    const { personLooks } = await readJson<{ personLooks?: unknown }>(c);
    if (typeof personLooks !== "boolean") fail(400, "personLooks must be true or false");
    if ((await changeSettings(db, id, ({ personLooks: _before, ...rest }) => (personLooks ? { ...rest, personLooks } : rest))) === false) fail(409, "The settings changed while saving. Try again");
    return c.json({ ok: true });
  });

  // Every test that an assistant started, at once. First none may start another one, or this wouldn't end it.
  app.post("/stop-assistants", async (c) => {
    const { db, id } = await editor(c);
    await revokeTests(db, id);
    return c.json(await checked(stopProgramTests(db, id).then((stopped) => ({ stopped }))));
  });

  app.patch("/:testId", async (c) => {
    const { db, id, test, access } = await editor(c);
    return c.json({ test: shown(await checked(updateTest(db, id, test, await readJson(c), access))) });
  });

  /** The key for the link that opens a page with the editor. */
  app.post("/:testId/edit", async (c) => {
    const { rt, user, db, id, test } = await editor(c);
    const draft = await checked(getTest(db, id, test).then((found) => found && mayEdit(found)));
    return c.json({ key: await editKey(rt, id, draft.id, user.id, getCookie(c, SESSION_COOKIE) ?? "") });
  });

  app.post("/:testId/start", async (c) => {
    const { db, id, test, access, mail, lookAt } = await editor(c);
    const { updated_at: said, alone } = await readJson(c);
    if (alone !== undefined && typeof alone !== "boolean") fail(400, "alone must be true or false");
    // Other scripts on a page can use the editor's key as well. So a person has to have seen in the dashboard what starts.
    const now = await checked(getTest(db, id, test));
    if (typeof said !== "number" && now.config.changes) fail(409, "Look at what this test changes on the page, then start it from there");
    // Also without changes: some could be saved right after this.
    const updatedAt = typeof said === "number" ? said : now.updated_at;
    const started = await checked(startTest(db, id, test, { ...access, lookAt, updatedAt, alone }));
    if (started.kind === "test") tellStarted(mail.rt, mail.site, started, mail.name);
    return c.json({ ...(alone && started.kind === "test" ? { alone } : {}), test: shown(started) });
  });

  app.post("/:testId/stop", async (c) => {
    const { db, id, test } = await editor(c);
    return c.json({ test: shown(await checked(stopTest(db, id, test))) });
  });

  app.post("/:testId/keep", async (c) => {
    const { db, id, test, lookAt } = await editor(c);
    return c.json({ test: shown(await checked(keepTest(db, id, test, Date.now(), { lookAt }))) });
  });

  app.delete("/:testId", async (c) => {
    const { db, id, test } = await editor(c);
    await checked(deleteTest(db, id, test));
    return c.json({ ok: true });
  });

  return app;
}
