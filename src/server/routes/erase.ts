import type { Context } from "hono";
import type { AppEnv } from "../context";
import { clampString, isEmail } from "../lib/validate";
import { erasePerson, previewErase, TooManyVisitors, type Who } from "../services/erase";
import type { Site } from "../services/sites";
import { fail, readJson } from "./helpers";

/** Erases a person, or counts what would go (`preview`). For the dashboard and the API; the caller checks the role. */
export async function eraseRoute(c: Context<AppEnv>, { site, canSeeRevenue }: { site: Site; canSeeRevenue: boolean }) {
  const body = await readJson(c);
  const visitorId = clampString(body.visitor_id ?? body.openrev_visitor_id, 200);
  const userId = clampString(body.user_id, 200);
  if (body.email !== undefined && !isEmail(body.email)) fail(422, "`email` isn't an email address");
  const who: Who = { visitorId, userId, email: isEmail(body.email) ? body.email : null };
  if ([who.visitorId, who.userId, who.email].filter(Boolean).length !== 1) fail(422, "Send one of `visitor_id`, `email` or `user_id`");
  for (const key of ["related", "preview"]) {
    // "false" as text would otherwise erase what the caller only wanted to see.
    if (body[key] !== undefined && typeof body[key] !== "boolean") fail(422, `\`${key}\` must be true or false`);
  }
  const related = body.related !== false;
  if (!related && !who.visitorId) fail(422, "`related: false` needs a `visitor_id`");
  try {
    const counts = await (body.preview === true ? previewErase : erasePerson)(c.get("rt"), site, who, { related });
    if (!counts) fail(404, "There's nothing about this person");
    const { payments, emails, userIds, ...rest } = counts;
    // Who paid, and with which email, is revenue data.
    return { erased: body.preview !== true, ...rest, ...(canSeeRevenue ? { payments, emails, user_ids: userIds } : {}) };
  } catch (err) {
    if (err instanceof TooManyVisitors) fail(409, err.message);
    throw err;
  }
}
