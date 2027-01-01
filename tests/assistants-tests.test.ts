import { createHash } from "node:crypto";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../src/server/app";
import type { Runtime } from "../src/server/context";
import type { Database } from "../src/server/db/types";
import { isOnPage } from "../src/shared/tests";
import { cleanLimits, outsideLimits, type TestLimits } from "../src/server/lib/test-limits";
import { createApiKey, createSession, SESSION_COOKIE } from "../src/server/services/auth";
import { invalidateSite } from "../src/server/services/sites";
import { createTest, getTest, markChecked, startTest } from "../src/server/services/tests";
import { sharedD1 } from "./d1";
import { realPostgresDb, TEST_DATABASE_URL, testDb, testRuntime } from "./helpers";
import { pgliteDb } from "./pglite";

// What a connected assistant may do with A/B tests: only what a person ticked, checked on every call.

type Json = any; // eslint-disable-line @typescript-eslint/no-explicit-any

const BASE = "https://stats.example";
const MCP = `${BASE}/mcp`;
const REDIRECT = "https://chat.example/callback";
const VERIFIER = "correct-horse-battery-staple-correct-horse-battery";
const CHALLENGE = createHash("sha256").update(VERIFIER).digest("base64url");
const DAY = 86_400_000;
const LIMITS: TestLimits = { pages: ["/landing", "/blog/*"], not: ["/blog/prices*", "/checkout*"], create: true, start: true, live: 1, weeks: 4 };
const PARTS = { parts: [{ is: "text", at: ["#h"], was: "Old", to: "New" }] };
const BOTH = ["phone", "laptop"];
/** Every test has its own address and day, so the limits on attempts of one don't reach the next. */
let peer = 0;
let START = 0;

describe("the limits of a permission", () => {
  it("are complete, or refused with a sentence", () => {
    expect(cleanLimits(LIMITS)).toEqual(LIMITS);
    for (const [wrong, why] of [
      [null, "Say what it may do"],
      [{ ...LIMITS, pages: [] }, "Name at least one page"],
      [{ ...LIMITS, pages: ["landing"] }, "start"],
      [{ ...LIMITS, pages: undefined }, "page"],
      [{ ...LIMITS, create: false }, "Choose whether"],
      [{ ...LIMITS, create: false, start: false }, "Choose whether"],
      [{ ...LIMITS, start: "yes" }, "Choose whether"],
      [{ ...LIMITS, live: 0 }, "at the same time"],
      [{ ...LIMITS, live: 1000 }, "at the same time"],
      [{ ...LIMITS, weeks: 1 }, "longest test"],
      [{ ...LIMITS, weeks: 2.5 }, "longest test"],
      [{ ...LIMITS, not: ["/checkout?step=1"] }, "Leave out the ?"],
    ] as const) {
      expect(() => cleanLimits(wrong), JSON.stringify(wrong)).toThrow(why);
    }
  });

  it.each([
    [["/landing"], [], null],
    [["/blog/one"], [], null],
    [["/blog/2026/*"], [], null],
    [["/Landing"], [], "page_not_allowed"],
    [["/other"], [], "page_not_allowed"],
    [["/landing", "/other"], [], "page_not_allowed"],
    [["/landing*"], [], "page_not_allowed"],
    [["/blog*"], [], "page_not_allowed"],
    [["*"], [], "page_not_allowed"],
    // No pages is every page.
    [[], [], "page_not_allowed"],
    [["/blog/prices"], [], "page_not_allowed"],
    // The same page for many websites.
    [["/blog/Prices/"], [], "page_not_allowed"],
    // A pattern can reach a closed page, unless the test leaves it out.
    [["/blog/*"], [], "page_not_allowed"],
    [["/blog/*"], ["/blog/prices"], "page_not_allowed"],
    [["/blog/*"], ["/blog/prices*"], null],
    [["/blog/*"], ["/Blog/*"], null],
  ] as [string[], string[], string | null][])("a test on %j without %j: %s", (pages, not, code) => {
    expect(outsideLimits({ pages, not, weeks: 2, changes: null }, LIMITS)?.code ?? null).toBe(code);
  });

  it("know that a page with its address after a # is also the page before it", () => {
    const limits = cleanLimits({ ...LIMITS, pages: ["*"], not: ["/#/checkout*", "/admin"] });
    const code = (pages: string[], not: string[] = []) => outsideLimits({ pages, not, weeks: 2, changes: null }, limits)?.code ?? null;
    for (const page of ["/", "/#/checkout", "/#/Checkout/pay", "/admin#/users", "*"]) expect(code([page]), page).toBe("page_not_allowed");
    for (const page of ["/#/pricing", "/pricing", "/app#/checkout"]) expect(code([page]), page).toBeNull();
    // Left out of the test, so it never runs there.
    expect(code(["/"], ["/#/checkout*"])).toBeNull();
  });

  it("know a page in every spelling", () => {
    const limits = cleanLimits({ ...LIMITS, pages: ["*"], not: ["/caf%C3%A9", "/checkout*", "/checkout*"] });
    expect(limits.not).toEqual(["/caf\u00e9", "/checkout*"]);
    const code = (pages: string[], not: string[] = []) => outsideLimits({ pages, not, weeks: 2, changes: null }, limits)?.code ?? null;
    for (const page of ["/caf\u00e9", "/Checkout", "/C*", "/checkout/pay"]) expect(code([page]), page).toBe("page_not_allowed");
    // Left out is left out in every spelling too, so this test never runs on /Checkout.
    expect(code(["/C*"], ["/checkout*", "/caf\u00e9"])).toBeNull();
    expect(isOnPage({ pages: ["/C*"], not: ["/checkout*", "/caf\u00e9"] }, "/Checkout")).toBe(false);
  });

  it("don't allow a longer test, or a second page", () => {
    const test = { pages: ["/landing"], not: [], weeks: 4, changes: null };
    expect(outsideLimits(test, LIMITS)).toBeNull();
    expect(outsideLimits({ ...test, weeks: 5 }, LIMITS)).toMatchObject({ code: "not_allowed", message: expect.stringContaining("4 weeks") });
    expect(outsideLimits({ ...test, changes: { page: "/landing-b" } }, LIMITS)).toMatchObject({ code: "not_allowed" });
  });
});

describe.each([
  ["sqlite", testDb],
  ["pglite", pgliteDb],
  ["d1", sharedD1()],
  ...(TEST_DATABASE_URL ? [["postgres", realPostgresDb]] : []),
] as [string, () => Promise<Database>][])("tests by a connected assistant (%s)", (_name, makeDb) => {
  let db: Database;
  let rt: Runtime;
  let app: ReturnType<typeof createApp>;
  let sent: { to: string[]; subject: string; html: string }[];
  let waiting: Promise<unknown>[];
  const cookies: Record<string, string> = {};

  async function call(path: string, init: { method?: string; body?: unknown; form?: Record<string, string>; as?: string; token?: string } = {}) {
    const headers: Record<string, string> = { Origin: BASE };
    if (init.as) headers.Cookie = cookies[init.as];
    if (init.token) headers.Authorization = `Bearer ${init.token}`;
    const body = init.form ? new URLSearchParams(init.form).toString() : init.body === undefined ? undefined : JSON.stringify(init.body);
    if (body !== undefined) headers["Content-Type"] = init.form ? "application/x-www-form-urlencoded" : "application/json";
    const res = await app.request(BASE + path, { method: init.method ?? (body === undefined ? "GET" : "POST"), headers, body });
    await Promise.all(waiting.splice(0));
    return { status: res.status, json: (await res.json()) as Json };
  }
  const tests = (path = "", init: Parameters<typeof call>[1] = {}, site = "shop") => call(`/api/sites/${site}/tests${path}`, { as: "ann", ...init });

  let client: string;
  /** What the consent page sends. `null`: the box isn't ticked. */
  async function allow(limits: Partial<TestLimits> & { sites?: string[] } | null, as = "ann", sites = ["shop", "blog"]) {
    const query = new URLSearchParams({ response_type: "code", client_id: client, redirect_uri: REDIRECT, code_challenge: CHALLENGE, code_challenge_method: "S256", state: "s", scope: "analytics:read", resource: MCP }).toString();
    return call("/api/assistants/allow", { as, body: { query, sites, user: as, ...(limits ? { tests: { ...LIMITS, sites: ["shop"], ...limits } } : {}) } });
  }
  async function connect(limits: Parameters<typeof allow>[0] = {}, as = "ann", sites?: string[]) {
    const { status, json } = await allow(limits, as, sites);
    expect(status, JSON.stringify(json)).toBe(200);
    const code = new URL(json.url).searchParams.get("code")!;
    const tokens = await call("/api/oauth/token", { form: { grant_type: "authorization_code", client_id: client, code, code_verifier: VERIFIER, redirect_uri: REDIRECT, resource: MCP } });
    return tokens.json.access_token as string;
  }
  const rpc = async (token: string, method: string, params?: unknown) => (await call("/mcp", { token, body: { jsonrpc: "2.0", id: 1, method, params } })).json;
  /** A tool's answer, or the code of its error. */
  async function tool(token: string, name: string, args: Record<string, unknown> = {}): Promise<Json> {
    const { result } = await rpc(token, "tools/call", { name, arguments: { websiteId: "shop", ...args } });
    if (!result.isError) return JSON.parse(result.content[0].text);
    expect(result.structuredContent?.error.message ?? result.content[0].text).toBe(result.content[0].text);
    return result.structuredContent?.error.code ?? result.content[0].text;
  }
  const make = (token: string, more: Record<string, unknown> = {}) => tool(token, "create_test", { name: "Landing", pages: ["/landing"], weeks: 2, ...more });
  const start = (token: string, { test }: Json, more: Record<string, unknown> = {}) => tool(token, "start_test", { test: test.id, updated_at: test.updated_at, ...more });
  const begin = async (token: string, more: Record<string, unknown> = {}) => start(token, await make(token, more));
  const status = async (id: string) => (await getTest(db, "shop", id))?.status;

  beforeEach(async () => {
    START = Date.UTC(2026, 9, 5, 12) + ++peer * DAY;
    vi.useFakeTimers({ now: START, toFake: ["Date"] });
    await db?.close?.();
    db = await makeDb();
    rt = await testRuntime(db);
    const address = `198.51.100.${peer}`;
    rt.remoteAddress = () => address;
    rt.config.publicUrl = BASE;
    rt.config.resendApiKey = "re_x";
    waiting = [];
    rt.waitUntil = (p) => void waiting.push(p);
    sent = [];
    vi.stubGlobal("fetch", async (_url: string, init: { body: string }) => (sent.push(JSON.parse(init.body)), Response.json({ id: "x" })));
    app = createApp(() => rt);
    for (const id of ["shop", "blog"]) {
      await db.run("INSERT INTO sites (id, domain, name, timezone, currency, settings, created_at) VALUES (?, ?, ?, 'UTC', 'USD', '{}', 0)", [id, `${id}.example`, id]);
      invalidateSite(id);
    }
    for (const [id, role, blog] of [["ann", "owner", "viewer"], ["bob", "admin", "owner"], ["eve", "viewer", "viewer"]]) {
      await db.run("INSERT INTO users (id, email, name, password_hash, created_at) VALUES (?, ?, ?, 'x', 0)", [id, `${id}@example.com`, id]);
      await db.run("INSERT INTO site_members (site_id, user_id, role, can_see_revenue, created_at) VALUES ('shop', ?, ?, 1, 0), ('blog', ?, ?, 1, 0)", [id, role, id, blog]);
      cookies[id] = `${SESSION_COOKIE}=${await createSession(db, id)}`;
    }
    client = (await call("/api/oauth/register", { body: { redirect_uris: [REDIRECT], client_name: "Chat" } })).json.client_id;
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });
  afterAll(async () => db?.close?.());

  it("only reads tests unless the box was ticked, and an API key only ever reads", async () => {
    const { id } = await createTest(db, "shop", { name: "By a person", pages: ["/a"] }, { revenue: true }, START);
    await startTest(db, "shop", id, { revenue: true }, START);
    const { key } = await createApiKey(db, { userId: "ann", siteId: "shop", name: "k" });
    for (const token of [await connect(null), key]) {
      const names = (await rpc(token, "tools/list")).result.tools.map((t: Json) => t.name);
      expect(names).toEqual(expect.arrayContaining(["list_tests", "get_test"]));
      expect(names).not.toEqual(expect.arrayContaining(["start_test"]));
      const list = await tool(token, "list_tests");
      expect(list).not.toHaveProperty("your_limits");
      // Which tests ran and when, for whoever explains a change in the numbers. No result while it runs.
      expect(list.tests).toEqual([expect.objectContaining({ id, status: "live", pages: ["/a"], started_at: new Date(START).toISOString(), ended_early: false, outcome: null, made_by_you: false, assistant: null })]);
      expect((await tool(token, "get_test", { test: id })).report).toMatchObject({ state: "running" });
      expect(await make(token)).toBe("not_allowed");
      expect(await tool(token, "start_test", { test: id, updated_at: START })).toBe("not_allowed");
      expect(await tool(token, "stop_test", { test: id, why: "asked" })).toBe("not_allowed");
    }
    expect(await status(id)).toBe("live");
    expect(await db.all("SELECT id FROM tests")).toHaveLength(1);
  });

  it("the consent page can only allow what the person may do themselves", async () => {
    const wrong = async (...args: Parameters<typeof allow>) => {
      const { status, json } = await allow(...args);
      expect(status, JSON.stringify(json)).toBe(400);
      return json.error as string;
    };
    // Ann only views the blog, and Eve only views both.
    expect(await wrong({ sites: ["blog"] })).toContain("owner or admin");
    expect(await wrong({}, "eve")).toContain("owner or admin");
    // Not picked for reading.
    expect(await wrong({}, "bob", ["blog"])).toContain("picked");
    expect(await wrong({ sites: [] })).toContain("Choose a website");
    expect(await wrong({ pages: [] })).toContain("Name at least one page");
    expect(await wrong({ create: false })).toContain("Choose whether");
    expect(await db.all("SELECT id FROM assistants")).toEqual([]);
    const token = await connect({ sites: ["shop"] });
    expect(await tool(token, "create_test", { websiteId: "blog", name: "Landing", pages: ["/landing"], weeks: 2 })).toBe("not_allowed");
    expect((await tool(token, "list_tests")).your_limits).toEqual({ only_on: LIMITS.pages, never_on: LIMITS.not, may_make_drafts: true, may_start_and_stop: true, at_the_same_time: 1, weeks_at_most: 4 });
    expect((await call("/api/assistants", { as: "ann" })).json.assistants[0]).toMatchObject({ running: 0, sites: [{ id: "shop", tests: LIMITS }, { id: "blog", tests: null }] });
  });

  it("makes, starts and stops a test, and the owners hear of it", async () => {
    const token = await connect();
    const made = await make(token, { about: "Shorter" });
    expect(made.test).toMatchObject({ key: "landing", status: "draft", pages: ["/landing"], weeks: 2, about: "Shorter", decides: "purchases", assistant: "Chat", made_by_you: true });
    // The website's own code shows it, so its server has to get this.
    expect(made.preview_link).toMatch(/^https:\/\/shop\.example\/landing\?openrev_test=landing:new:\w+/);
    expect(sent).toEqual([]);
    // A lost answer: asking again gives the same test. With other content, the key is taken.
    expect((await make(token, { about: "Shorter" })).test.id).toBe(made.test.id);
    expect(await make(token, { about: "Longer" })).toBe("invalid");

    const started = await start(token, made);
    expect(started.test).toMatchObject({ status: "live", ends_at: new Date(START + 14 * DAY).toISOString() });
    expect(sent.map((m) => [m.to, m.subject])).toEqual([[["ann@example.com"], expect.stringContaining("Landing")]]);
    expect(sent[0].html).toContain("a connected assistant");
    expect(await start(token, made)).toMatchObject({ already: true, test: { ends_at: started.test.ends_at } });
    expect((await tests()).json.tests).toEqual([expect.objectContaining({ id: made.test.id, app: { name: "Chat", looked: false } })]);

    expect(await tool(token, "stop_test", { test: "landing", why: "winning" })).toBe("invalid");
    expect(await tool(token, "stop_test", { test: "landing" })).toBe("invalid");
    const stopped = await tool(token, "stop_test", { test: "landing", why: "broken" });
    expect(stopped.test).toMatchObject({ status: "ended", ended_early: true });
    expect(sent[1].html).toContain("work as it should");
    expect(await tool(token, "stop_test", { test: "landing", why: "asked" })).toMatchObject({ already: true });
    expect(sent).toHaveLength(2);
    // It never has a result, so nobody can show the new version to everyone.
    expect((await tests("/landing/keep", { method: "POST" })).status).toBe(400);
    expect(await start(token, made)).toBe("over");
  });

  it("stays within the limits, at every step", async () => {
    const token = await connect();
    expect(await make(token, { pages: ["/other"] })).toBe("page_not_allowed");
    expect(await make(token, { pages: ["/blog/*"] })).toBe("page_not_allowed");
    expect(await make(token, { pages: undefined })).toBe("page_not_allowed");
    expect(await make(token, { weeks: 5 })).toBe("not_allowed");
    expect(await make(token, { changes: { page: "/landing-b" } })).toBe("not_allowed");
    await begin(token);
    const second = await make(token, { name: "Post", pages: ["/blog/post"] });
    expect(await start(token, second)).toBe("too_many_live");
    // A person moved its draft to a page it may not test.
    await tests(`/${second.test.id}`, { method: "PATCH", body: { pages: ["/checkout"] } });
    await tool(token, "stop_test", { test: "landing", why: "limit" });
    expect(await start(token, second)).toBe("changed");
    const now = await getTest(db, "shop", second.test.id);
    expect(await start(token, { test: now })).toBe("page_not_allowed");
    expect(await start(token, { test: { ...now, updated_at: undefined } })).toBe("invalid");
    // One test per page, whoever runs the other one.
    const { id } = await createTest(db, "shop", { name: "By a person", pages: ["/blog/post"] }, { revenue: true });
    await startTest(db, "shop", id, { revenue: true });
    expect(await begin(token, { name: "Same page", pages: ["/blog/post"] })).toBe("page_taken");
    expect(await tool(token, "stop_test", { test: id, why: "asked" })).toBe("not_yours");
    expect(await status(id)).toBe("live");
  });

  it("starts only when no other test runs, if it asks for that", async () => {
    const token = await connect({ live: 3 });
    const [first, second] = [await make(token), await make(token, { name: "Post", pages: ["/blog/post"] })];
    const person = await createTest(db, "shop", { name: "By a person", pages: ["/checkout"] }, { revenue: true });
    await startTest(db, "shop", person.id, { revenue: true });
    sent.length = 0;
    const { result } = await rpc(token, "tools/call", { name: "start_test", arguments: { websiteId: "shop", test: first.test.id, updated_at: first.test.updated_at, alone: true } });
    expect(result).toMatchObject({ isError: true, structuredContent: { error: { code: "not_alone" } } });
    expect(result.content[0].text).toContain('"By a person" runs on /checkout');
    expect(await getTest(db, "shop", first.test.id)).toMatchObject({ status: "draft", started_at: null, updated_at: first.test.updated_at });
    expect(sent).toEqual([]);
    // Something else than yes or no isn't taken for a no.
    for (const alone of ["true", 1, null]) expect(await start(token, first, { alone })).toBe("invalid");

    // Flags don't count, and neither does one that's shown to everyone.
    const flag = await createTest(db, "shop", { kind: "flag", name: "Beta" }, { revenue: true });
    await startTest(db, "shop", flag.id, { revenue: true });
    await db.run("UPDATE tests SET status = 'kept', ended_at = ? WHERE id = ?", [START - 1, person.id]);
    expect(await start(token, first, { alone: true })).toMatchObject({ alone: true, test: { status: "live" } });
    // Without the field, and with a no, everything is as before.
    const began = await start(token, second, { alone: false });
    expect(began.test.status).toBe("live");
    expect(began).not.toHaveProperty("alone");
  });

  it("hears whether it started alone when it asks again", async () => {
    const token = await connect({ live: 3 });
    const [first, second] = [await make(token), await make(token, { name: "Post", pages: ["/blog/post"] })];
    await start(token, first, { alone: true });
    vi.setSystemTime(START + 1000);
    await start(token, second);
    // The second one came later.
    expect(await start(token, first, { alone: true })).toMatchObject({ already: true, alone: true });
    expect(await start(token, second, { alone: true })).toMatchObject({ already: true, alone: false });
    expect(await start(token, first)).not.toHaveProperty("alone");
  });

  it("can see whether this server knows `alone`", async () => {
    const { tools } = (await rpc(await connect(), "tools/list")).result;
    expect(tools.find((t: Json) => t.name === "start_test").inputSchema).toMatchObject({ required: ["test", "updated_at"], properties: { alone: { type: "boolean" } } });
  });

  it("can be allowed to make drafts only", async () => {
    const token = await connect({ start: false });
    const made = await make(token);
    expect(await start(token, made)).toBe("not_allowed");
    expect(await tool(token, "stop_test", { test: made.test.id, why: "asked" })).toBe("not_allowed");
    // A person starts it. Then it's theirs: the assistant's name goes, and it can't stop it.
    expect((await tests(`/${made.test.id}/start`, { method: "POST" })).json.test).toMatchObject({ status: "live", app: null });
    expect(await tool(token, "stop_test", { test: made.test.id, why: "asked" })).toBe("not_yours");
  });

  it("gets a link to its new version that works where the version is shown", async () => {
    const token = await connect();
    expect((await make(token, { changes: PARTS })).preview_link).toMatch(/\/landing#openrev_test=landing:new:\w+$/);
    expect((await make(token, { name: "In code" })).preview_link).toMatch(/\/landing\?openrev_test=in-code:new:\w+$/);
  });

  it("starts only what it made itself", async () => {
    const [ann, bob] = [await connect(), await connect({}, "bob")];
    // Someone still writes this one.
    const draft = await createTest(db, "shop", { name: "By a person", pages: ["/landing"], changes: PARTS }, { revenue: true });
    expect(await start(ann, { test: draft }, { looked_at: BOTH })).toBe("not_yours");
    expect((await getTest(db, "shop", draft.id))).toMatchObject({ status: "draft", config: { checked: null } });
    // The same app, connected by someone else.
    expect(await start(bob, await make(ann))).toBe("not_yours");
  });

  it("can't start and stop all day", async () => {
    const token = await connect();
    const round = async (n: number) => {
      const answer = await begin(token, { name: `Round ${n}` });
      if (typeof answer !== "string") await tool(token, "stop_test", { test: answer.test.id, why: "broken" });
      return answer;
    };
    for (let n = 0; n < 10; n++) expect((await round(n)).test?.status, String(n)).toBe("live");
    expect(await round(10)).toBe("too_many_live");
    // A person still can, and a week later so can it.
    const mine = await createTest(db, "shop", { name: "By a person", pages: ["/a"] }, { revenue: true });
    expect((await startTest(db, "shop", mine.id, { revenue: true }))!.status).toBe("live");
    await db.run("UPDATE tests SET started_at = started_at - ? WHERE started_at IS NOT NULL", [7 * DAY]);
    expect((await round(11)).test?.status).toBe("live");
  });

  it("starts changes that it checked itself on a phone and a computer, unless a person has to", async () => {
    const token = await connect();
    const made = await make(token, { changes: PARTS });
    expect(made.test.changes).toEqual(PARTS);
    for (const looked_at of [undefined, [], ["phone"], "phone, laptop"]) expect(await start(token, made, { looked_at })).toBe("not_checked");
    expect((await tests("/assistants", { method: "PATCH", body: { personLooks: true }, as: "eve" })).status).toBe(403);
    expect((await tests("/assistants", { method: "PATCH", body: { personLooks: "yes" } })).status).toBe(400);
    expect((await tests("/assistants", { method: "PATCH", body: { personLooks: true } })).status).toBe(200);
    expect((await tests()).json.assistants).toEqual({ allowed: 1, personLooks: true });
    expect(await start(token, made, { looked_at: BOTH })).toBe("not_checked");
    expect(await status(made.test.id)).toBe("draft");

    await tests("/assistants", { method: "PATCH", body: { personLooks: false } });
    expect((await start(token, made, { looked_at: BOTH })).test.status).toBe("live");
    // The owner sees who checked it, and when.
    expect((await tests(`/${made.test.id}`)).json.test).toMatchObject({ app: { name: "Chat", looked: true }, config: { checked: START } });
    await tool(token, "stop_test", { test: made.test.id, why: "page_changed" });

    // A person's look is always enough.
    await tests("/assistants", { method: "PATCH", body: { personLooks: true } });
    const next = await make(token, { name: "Next", changes: PARTS });
    await markChecked(db, "shop", next.test.id, (await getTest(db, "shop", next.test.id))!.config.changes);
    const test = await getTest(db, "shop", next.test.id);
    expect((await start(token, { test })).test.status).toBe("live");
    expect((await tests(`/${next.test.id}`)).json.test.app).toEqual({ name: "Chat", looked: false });
  });

  it("ends at once when the person may no longer change tests, or isn't there any more", async () => {
    const token = await connect({}, "bob");
    const made = await make(token);
    await db.run("UPDATE site_members SET role = 'viewer' WHERE site_id = 'shop' AND user_id = 'bob'");
    expect(await start(token, made)).toBe("not_allowed");
    expect(await tool(token, "list_tests")).not.toHaveProperty("your_limits");
    await db.run("DELETE FROM site_members WHERE site_id = 'shop' AND user_id = 'bob'");
    expect(await start(token, made)).not.toHaveProperty("test");
    expect(await status(made.test.id)).toBe("draft");
  });

  it("a call that's on its way when the permission ends changes nothing", async () => {
    const token = await connect();
    const made = await make(token);
    // The permission goes after the call has read it, right before it writes.
    const batch = db.batch.bind(db);
    db.batch = async (...args: Parameters<Database["batch"]>) => {
      db.batch = batch;
      await db.run("UPDATE assistant_sites SET tests = NULL");
      return batch(...args);
    };
    expect(await start(token, made)).toBe("changed");
    expect(db.batch).toBe(batch);
    expect(await status(made.test.id)).toBe("draft");
    expect(sent).toEqual([]);
  });

  it("nor does a stop that's on its way", async () => {
    const token = await connect();
    const { test } = await begin(token);
    const batch = db.batch.bind(db);
    db.batch = async (...args: Parameters<Database["batch"]>) => {
      db.batch = batch;
      await db.run("UPDATE assistant_sites SET tests = NULL");
      return batch(...args);
    };
    expect(await tool(token, "stop_test", { test: test.id, why: "asked" })).toBe("changed");
    expect(await status(test.id)).toBe("live");
  });

  it("repairs what failed halfway when it asks again", async () => {
    const token = await connect();
    const published = async () => (JSON.parse((await db.first<{ settings: string }>("SELECT settings FROM sites WHERE id = 'shop'"))!.settings).tests?.live ?? []).length;
    const failOnce = () => {
      const run = db.run.bind(db);
      db.run = async (sql: string, ...rest) => {
        if (!sql.startsWith("UPDATE sites SET settings")) return run(sql, ...rest);
        db.run = run;
        throw new Error("The database is busy");
      };
    };
    const made = await make(token);
    failOnce();
    expect(await start(token, made)).not.toHaveProperty("test");
    expect([await status(made.test.id), await published()]).toEqual(["live", 0]);
    expect(await start(token, made)).toMatchObject({ already: true });
    expect(await published()).toBe(1);
    // Asked to make it again, it says that it's there.
    expect(await make(token)).toMatchObject({ already: true, test: { id: made.test.id, status: "live" }, next: expect.stringContaining("before") });
    failOnce();
    const stop = () => tool(token, "stop_test", { test: made.test.id, why: "asked" });
    expect(await stop()).not.toHaveProperty("test");
    expect([await status(made.test.id), await published()]).toEqual(["ended", 1]);
    expect(await stop()).toMatchObject({ already: true });
    expect(await published()).toBe(0);
  });

  it("nor does one whose connection just ended", async () => {
    const token = await connect();
    const made = await make(token);
    const batch = db.batch.bind(db);
    db.batch = async (...args: Parameters<Database["batch"]>) => {
      db.batch = batch;
      await db.run("UPDATE assistants SET ended_at = ?, ended_by = 'openrev'", [START]);
      return batch(...args);
    };
    expect(await start(token, made)).toBe("changed");
    expect(await status(made.test.id)).toBe("draft");
  });

  it("an owner stops all of them and takes the permission away, and people's tests go on", async () => {
    const [one, two] = [await connect({ live: 2 }), await connect({}, "bob")];
    const ids = [(await begin(one)).test.id, (await begin(two, { name: "Post", pages: ["/blog/post"] })).test.id];
    const { id } = await createTest(db, "shop", { name: "By a person", pages: ["/a"] }, { revenue: true });
    await startTest(db, "shop", id, { revenue: true });
    expect((await tests()).json.assistants.allowed).toBe(2);
    expect((await tests("/stop-assistants", { method: "POST", as: "eve" })).status).toBe(403);
    expect(await status(ids[0])).toBe("live");
    expect((await tests("/stop-assistants", { method: "POST" })).json).toEqual({ stopped: 2 });
    expect(await Promise.all([...ids, id].map(status))).toEqual(["ended", "ended", "live"]);
    expect((await tests()).json.assistants.allowed).toBe(0);
    for (const token of [one, two]) {
      expect(await make(token, { name: "Again" })).toBe("not_allowed");
      // It still reads.
      expect((await tool(token, "list_tests")).tests).toHaveLength(3);
    }
  });

  it("disconnecting leaves its tests running, or stops them if the person wants that", async () => {
    const [ann, bob] = [await connect(), await connect({}, "bob")];
    const [mine, theirs] = [(await begin(ann)).test.id, (await begin(bob, { name: "Post", pages: ["/blog/post"] })).test.id];
    const list = async (as: string) => (await call("/api/assistants", { as })).json.assistants;
    const [assistant] = await list("ann");
    // Only its own, although the other one is the same app.
    expect(assistant.running).toBe(1);
    expect((await call(`/api/assistants/${assistant.id}?tests=stop`, { method: "DELETE", as: "bob" })).status).toBe(404);
    expect(await status(mine)).toBe("live");
    expect((await call(`/api/assistants/${assistant.id}?tests=stop`, { method: "DELETE", as: "ann" })).json).toEqual({ ok: true, stopped: 1 });
    expect([await status(mine), await status(theirs)]).toEqual(["ended", "live"]);
    const [other] = await list("bob");
    expect((await call(`/api/assistants/${other.id}`, { method: "DELETE", as: "bob" })).json).toEqual({ ok: true, stopped: 0 });
    expect(await status(theirs)).toBe("live");
    // When stopping fails, the person hears that they still run.
    const last = (await begin(await connect(), { name: "Next" })).test.id;
    const batch = db.batch.bind(db);
    db.batch = async () => {
      throw new Error("The database is busy");
    };
    const answer = await call(`/api/assistants/${(await list("ann"))[0].id}?tests=stop`, { method: "DELETE", as: "ann" });
    db.batch = batch;
    expect(answer).toMatchObject({ status: 200, json: { ok: true, still: expect.stringContaining("may still run") } });
    expect([await list("ann"), await status(last)]).toEqual([[], "live"]);
  });

  it("leaves room for people: only so many drafts", async () => {
    const token = await connect();
    for (let i = 0; i < 20; i++) expect((await make(token, { name: `Draft ${i}` })).test.status).toBe("draft");
    expect(await make(token, { name: "One more" })).toBe("invalid");
    expect(await db.all("SELECT id FROM tests")).toHaveLength(20);
    expect((await tests("", { method: "POST", body: { kind: "test", name: "By a person", pages: ["/a"] } })).status).toBeLessThan(300);
  });

  it("names of apps and tests can't put links into the owners' emails", async () => {
    client = (await call("/api/oauth/register", { body: { redirect_uris: [REDIRECT], client_name: "Visit evil.example now" } })).json.client_id;
    await begin(await connect(), { name: "Win at https://evil.example/x" });
    expect(sent).toHaveLength(1);
    expect(sent[0].html + sent[0].subject).not.toMatch(/evil\.example/);
  });
});
