import type { EditAnswer } from "../../shared/tests-edit";
import { TestError } from "../../shared/test-rules";
import { hmacHex, safeEqual } from "../lib/crypto";
import type { Runtime } from "../context";
import { getSecret } from "./instance";
import { proxySiteAccess, roleAtLeast } from "./sites";
import { getTest, listTests, markChecked, updateTest, type Test } from "./tests";

/**
 * The key in the link that opens a page with the editor for a test (tracker/tests-edit.ts). Other scripts on that page
 * can read it. So it's valid for an hour, changes one draft and nothing else, and can't start it: that's only possible in
 * the dashboard, which shows what's saved.
 *
 * Nothing about it is stored. It says whose it is, and is refused as soon as they may not change tests any more.
 */
const VALID_MS = 3_600_000;

const sign = async (rt: Runtime, siteId: string, signed: string) => (await hmacHex("SHA-256", await getSecret(rt), `test-edit:${siteId}:${signed}`)).slice(0, 40);

export async function editKey(rt: Runtime, siteId: string, testId: string, userId: string, now = Date.now()): Promise<string> {
  const signed = [testId, userId, (now + VALID_MS).toString(36)].join(".");
  return `${signed}.${await sign(rt, siteId, signed)}`;
}

/** The draft the key is for, and whether its owner sees revenue. Null when it's over, wrong, or theirs no more. */
export async function readEditKey(rt: Runtime, siteId: string, key: unknown, now = Date.now()): Promise<{ testId: string; userId: string; revenue: boolean } | null> {
  if (typeof key !== "string" || key.length > 300) return null;
  const [testId, userId, until, signature, more] = key.split(".");
  if (!signature || more !== undefined) return null;
  if (!safeEqual(await sign(rt, siteId, [testId, userId, until].join(".")), signature)) return null;
  if (!(parseInt(until, 36) > now)) return null;
  const access = await proxySiteAccess(rt.db, siteId, userId);
  return access && roleAtLeast(access.role, "admin") ? { testId, userId, revenue: access.canSeeRevenue } : null;
}

/** Only a draft can be changed on the page. */
export function mayEdit(test: Test): Test {
  if (test.kind !== "test") throw new TestError("A flag changes nothing on a page by itself");
  if (test.status !== "draft") throw new TestError("This test has started, so it can't change any more");
  return test;
}

/** What the editor on the page asks for: how the draft is, with other changes, or that someone looked at these. Null when the key isn't good, or the test is gone. */
export async function editOnPage(rt: Runtime, siteId: string, asked: Record<string, unknown>, now = Date.now()): Promise<EditAnswer | null> {
  const by = await readEditKey(rt, siteId, asked.key, now);
  const before = by && (await getTest(rt.db, siteId, by.testId, now));
  if (!before) return null;
  let test: Test | null = mayEdit(before);
  if (asked.changes !== undefined) test = await updateTest(rt.db, siteId, test.id, { changes: asked.changes }, { revenue: by.revenue, userId: by.userId }, now);
  if (test && asked.checked !== undefined) test = await markChecked(rt.db, siteId, test.id, asked.checked, now);
  return test && { name: test.name, preview: `${test.key}:new:${test.preview}`, changes: test.config.changes, checked: test.config.checked !== null };
}

/** The pages that the website's line has to know for this test and for the others that change something in the browser. None: every page. */
export async function linePages(rt: Runtime, siteId: string, test: Test, now = Date.now()): Promise<string[]> {
  const others = (await listTests(rt.db, siteId, now)).filter((t) => t.id !== test.id && t.kind === "test" && t.status !== "ended" && t.config.changes);
  const pages = [test, ...others].map((t) => t.config.pages);
  return pages.some((list) => !list.length) ? [] : [...new Set(pages.flat())].sort();
}
