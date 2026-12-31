import { hmacHex, safeEqual } from "../lib/crypto";
import type { Runtime } from "../context";
import { getSecret } from "./instance";
import { proxySiteAccess, roleAtLeast } from "./sites";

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
