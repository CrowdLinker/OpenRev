import { Hono, type Context } from "hono";
import { VERSION, type AppEnv } from "../context";
import { TEST_LIMITS, TEST_WEEKS, TestError } from "../../shared/test-rules";
import type { LiveTests } from "../../shared/tests";
import { getSite, getSiteCached } from "../services/sites";
import { createTest, deleteTest, getTest, keepTest, listTests, liveTests, startTest, stopTest, TestChanged, updateTest, type Test } from "../services/tests";
import { tellOwners } from "../services/test-emails";
import { secondPageProblem } from "../services/test-page";
import { outcomeOf, testReport } from "../services/test-results";
import { fail, readJson, requireUser, siteForUser } from "./helpers";

const NOT_FOUND = "Test not found";
const siteId = (c: Context<AppEnv>) => c.req.param("siteId")!;

/** Without the stored result: it can tell of sales, and the report says who may see what. */
const shown = ({ result: _result, ...test }: Test) => test;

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

  return app;
}

/** Tests and flags, under /api/sites/:siteId/tests. Members see them, owners and admins change them. Never on share links. */
export function testRoutes() {
  const app = new Hono<AppEnv>();

  app.get("/", async (c) => {
    const { site, role, canSeeRevenue } = await siteForUser(c, siteId(c));
    const tests = await listTests(c.get("rt").db, site.id);
    return c.json({ tests: tests.map((test) => ({ ...shown(test), outcome: outcomeOf(test, canSeeRevenue) })), canEdit: role !== "viewer", limits: { ...TEST_LIMITS, weeks: TEST_WEEKS } });
  });

  app.get("/:testId", async (c) => {
    const { site, role, canSeeRevenue } = await siteForUser(c, siteId(c));
    const { db } = c.get("rt");
    const test = await checked(getTest(db, site.id, c.req.param("testId")));
    // A flag counts nobody, and a draft hasn't yet.
    const report = test.kind === "test" && test.status !== "draft" ? await testReport(db, site, test, canSeeRevenue) : null;
    return c.json({ test: shown(test), report, canEdit: role !== "viewer" });
  });

  /** For who may change them. */
  const editor = async (c: Context<AppEnv>) => {
    const { site, canSeeRevenue } = await siteForUser(c, siteId(c), "admin");
    const rt = c.get("rt");
    const user = requireUser(c);
    return { db: rt.db, id: site.id, test: c.req.param("testId") ?? "", access: { revenue: canSeeRevenue, userId: user.id, retentionDays: rt.config.retentionDays }, mail: { rt, site, name: user.name || user.email }, lookAt: (path: string) => secondPageProblem(rt, site, path) };
  };

  app.post("/", async (c) => {
    const { db, id, access } = await editor(c);
    return c.json({ test: shown(await checked(createTest(db, id, await readJson(c), access))) }, 201);
  });

  app.patch("/:testId", async (c) => {
    const { db, id, test, access } = await editor(c);
    return c.json({ test: shown(await checked(updateTest(db, id, test, await readJson(c), access))) });
  });

  app.post("/:testId/start", async (c) => {
    const { db, id, test, access, mail, lookAt } = await editor(c);
    const started = await checked(startTest(db, id, test, { ...access, lookAt }));
    if (started.kind === "test") {
      const { rt, site, name } = mail;
      const until = new Intl.DateTimeFormat("en-US", { dateStyle: "long", timeZone: site.timezone }).format(started.ends_at!);
      rt.waitUntil(tellOwners(rt, site, { title: `The test “${started.name}” has started`, lines: [`${name} started it. Until ${until}, half of the visitors see the new version. You can stop it at any time.`], path: `/tests/${started.id}` }).catch((err) => console.error("[openrev] telling the owners about a test failed:", err)));
    }
    return c.json({ test: shown(started) });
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
