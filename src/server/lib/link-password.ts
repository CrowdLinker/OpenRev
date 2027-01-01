import { hashPassword, verifyPassword } from "./crypto";
import { RateLimiter } from "./rate-limit";

/** Passwords on links that are opened without an account: seller's reports and share links. */

const MIN = 8;
const MAX = 200;

export const PASSWORD_RULE = `The password needs at least ${MIN} characters`;
export const goodLinkPassword = (v: unknown): v is string => typeof v === "string" && v.length >= MIN && v.length <= MAX;
export const hashLinkPassword = hashPassword;

const TRIES_PER_ADDRESS = 10;
const TRIES_PER_LINK = 60;
const tries = new RateLimiter(15 * 60_000);

/** Checks a password someone typed. Null when it's right, otherwise what to answer. `address` is where they try from. */
export async function tryLinkPassword(linkId: string, address: string, password: string, hash: string): Promise<{ status: 403 | 429; error: string } | null> {
  const keys: [string, number][] = [[`${linkId} ${address}`, TRIES_PER_ADDRESS], [linkId, TRIES_PER_LINK]];
  if (keys.some(([key, max]) => tries.limited(key, max))) return { status: 429, error: "Too many tries. Wait 15 minutes." };
  // Counted before the check, so tries sent at once can't all pass the limit.
  for (const [key] of keys) tries.record(key);
  if (password.length > MAX || !(await verifyPassword(password, hash))) return { status: 403, error: "Wrong password" };
  for (const [key] of keys) tries.release(key);
  return null;
}
