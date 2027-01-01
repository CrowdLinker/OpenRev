import type { Context } from "hono";
import type { AppEnv } from "../context";
import { clampString, isEmail } from "../lib/validate";
import { erasePerson, MAX_ALSO, MaybePlaceholder, previewErase, type EraseOptions, type Who } from "../services/erase";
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
  for (const key of ["related", "preview", "confirm_many"]) {
    // "false" as text would otherwise erase what the caller only wanted to see.
    if (body[key] !== undefined && typeof body[key] !== "boolean") fail(422, `\`${key}\` must be true or false`);
  }
  const related = body.related !== false;
  if (!related && !who.visitorId) fail(422, "`related: false` needs a `visitor_id`");
  const given = (body.also ?? {}) as Record<string, unknown>;
  const list = (key: string) => {
    const value = given[key] ?? [];
    if (!Array.isArray(value) || value.length > MAX_ALSO || !value.every((x) => typeof x === "string" && x && x.length <= 254)) {
      fail(422, `\`also.${key}\` must be a list of at most ${MAX_ALSO} texts`);
    }
    return value as string[];
  };
  if (typeof given !== "object" || Array.isArray(given)) fail(422, "`also` must be an object");
  const also = { visitorIds: list("visitor_ids"), emails: list("emails"), userIds: list("user_ids") };
  const options: EraseOptions = { related, also, confirmMany: body.confirm_many === true };
  const erased = body.preview !== true;
  try {
    // Who paid, and with which email, is revenue data. So "only a payment" and "nothing" look the same without access:
    // it always has to be confirmed, and a long list of payments is worked through here instead of answering `more`.
    if (!canSeeRevenue && erased && !options.confirmMany) throw new MaybePlaceholder();
    const counts = await (erased ? erasePerson : previewErase)(c.get("rt"), site, who, options);
    if (!canSeeRevenue) {
      let last = counts;
      for (let i = 0; erased && last?.morePayments && i < 5; i++) last = await erasePerson(c.get("rt"), site, who, options);
      const { visitors, visits, events, recordings, flags } = counts ?? { visitors: 0, visits: 0, events: 0, recordings: 0, flags: 0 };
      const more = !!last && (erased ? last.more : last.moreVisitors);
      return { erased, visitors, visits, events, recordings, flags, many: true, more };
    }
    if (!counts) fail(404, "There's nothing about this person");
    const { userIds, others, morePayments: _, moreVisitors: __, ...rest } = counts;
    return { erased, ...rest, user_ids: userIds, others: { visitors: others.visitors, emails: others.emails, user_ids: others.userIds } };
  } catch (err) {
    if (err instanceof MaybePlaceholder) fail(409, err.message);
    throw err;
  }
}
