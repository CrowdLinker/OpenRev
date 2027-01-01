import { Hono, type Context } from "hono";
import type { AppEnv } from "../context";
import { CHANNELS } from "../lib/referrers";
import { CostError, deleteCosts, listCosts, MAX_COSTS_PER_FILE, MAX_COSTS_PER_REQUEST, saveCosts, updateCost, type CostOrigin, type CostResult, type OnConflict } from "../services/costs";
import type { Site } from "../services/sites";
import type { StatsQuery } from "../services/stats";
import { fail, rangeInfo, readJson, requireRevenue, siteForUser, statsQuery } from "./helpers";

export function onConflictOf(v: unknown): OnConflict {
  if (v === undefined || v === null || v === "") return "skip";
  if (v === "skip" || v === "replace" || v === "keep") return v;
  fail(422, "`on_conflict` must be skip, replace or keep");
}

/** Saves the body's cost, or its list of `costs`. */
async function save(c: Context<AppEnv>, site: Site, origin: CostOrigin): Promise<{ results: CostResult[]; single: boolean; dryRun: boolean }> {
  const body = await readJson(c);
  const single = body.costs === undefined;
  const list = single ? [body] : body.costs;
  const max = origin === "file" ? MAX_COSTS_PER_FILE : MAX_COSTS_PER_REQUEST;
  if (!Array.isArray(list) || !list.length || list.length > max) fail(422, `Send between 1 and ${max} costs`);
  const dryRun = body.dry_run === true;
  const results = await saveCosts(c.get("rt"), site, list, {
    origin,
    userId: c.get("user")?.id ?? c.get("apiKey")?.userId ?? null,
    onConflict: onConflictOf(body.on_conflict),
    dryRun,
  });
  return { results, single, dryRun };
}

async function change(c: Context<AppEnv>, site: Site): Promise<CostResult> {
  const { on_conflict, ...patch } = await readJson(c);
  try {
    const result = await updateCost(c.get("rt"), site, c.req.param("costId")!, patch, { onConflict: onConflictOf(on_conflict) });
    if (!result) fail(404, "Cost not found");
    return result;
  } catch (err) {
    if (err instanceof CostError) fail(422, err.message);
    throw err;
  }
}

const page = (c: Context<AppEnv>) => ({ limit: Number(c.req.query("limit")) || undefined, offset: Number(c.req.query("offset")) || undefined });

/** Costs in the dashboard. Like payments, they're only for members who see revenue. */
export function costRoutes() {
  const app = new Hono<AppEnv>();

  const load = async (c: Context<AppEnv>, min: "viewer" | "admin") => {
    const { site, canSeeRevenue } = await siteForUser(c, c.req.param("siteId")!, min);
    c.set("canSeeRevenue", canSeeRevenue);
    requireRevenue(c);
    return site;
  };

  app.get("/", async (c) => {
    const site = await load(c, "viewer");
    const q = await statsQuery(c, site);
    return c.json({ range: rangeInfo(q, "payments"), currency: site.currency, channels: CHANNELS, ...(await listCosts(c.get("rt").db, q.site, q.range, page(c))) });
  });

  // `file: true` marks costs from an uploaded file.
  app.post("/", async (c) => {
    const site = await load(c, "admin");
    const { results } = await save(c, site, c.req.query("file") === "1" ? "file" : "manual");
    return c.json({ results });
  });

  app.patch("/:costId", async (c) => {
    const site = await load(c, "admin");
    return c.json({ result: await change(c, site) });
  });

  app.delete("/:costId", async (c) => {
    const site = await load(c, "admin");
    if (!(await deleteCosts(c.get("rt").db, site.id, [c.req.param("costId")]))) fail(404, "Cost not found");
    return c.json({ ok: true });
  });

  return app;
}

/** What the public API's routes share with these: the key's website, its stats query and the success envelope (routes/v1.ts). */
interface V1Tools {
  site: (c: Context<AppEnv>, min?: "viewer" | "admin") => Promise<Site>;
  query: (c: Context<AppEnv>, s: Site) => Promise<StatsQuery>;
  ok: (c: Context<AppEnv>, data: unknown, extra?: Record<string, unknown>) => Response;
}

/** /api/v1/costs. */
export function addV1CostRoutes(app: Hono<AppEnv>, { site, query, ok }: V1Tools) {
  app.get("/costs", async (c) => {
    const s = await site(c);
    requireRevenue(c);
    const q = await query(c, s);
    const { costs, count, total, connected } = await listCosts(c.get("rt").db, q.site, q.range, page(c));
    return ok(c, costs, { count, total, connected, currency: s.currency, range: rangeInfo(q, "payments") });
  });

  app.post("/costs", async (c) => {
    const s = await site(c, "admin");
    requireRevenue(c);
    const { results, single, dryRun } = await save(c, s, "api");
    if (!single) return ok(c, results);
    const [r] = results;
    if (r.status === "error") fail(422, r.error!);
    // The cost in the way comes along, so the caller can decide.
    if (r.status === "conflict") {
      return c.json({ status: "error", error: { code: 409, message: "There are already costs for this on these days. Send `on_conflict` as replace or keep." }, data: r }, 409);
    }
    return c.json({ status: "success", data: r }, r.status === "created" && !dryRun ? 201 : 200);
  });

  app.patch("/costs/:costId", async (c) => {
    const s = await site(c, "admin");
    requireRevenue(c);
    const r = await change(c, s);
    if (r.status === "conflict") return c.json({ status: "error", error: { code: 409, message: "There are already costs for this on these days. Send `on_conflict` as replace or keep." }, data: r }, 409);
    return ok(c, r);
  });

  app.delete("/costs/:costId", async (c) => {
    const s = await site(c, "admin");
    requireRevenue(c);
    if (!(await deleteCosts(c.get("rt").db, s.id, [c.req.param("costId")]))) fail(404, "Cost not found");
    return ok(c, { deleted: true });
  });
}

const costFields = {
  amount: { type: "number", description: "Amount in major units, e.g. 29.99" },
  currency: { type: "string", description: "ISO 4217 code, default the website's currency. OpenRev converts it at the rate of the cost's first day." },
  date: { type: "string", format: "date", description: "The day of the cost (YYYY-MM-DD). For more than one day, use `from` and `to`." },
  from: { type: "string", format: "date", description: "First day" },
  to: { type: "string", format: "date", description: "Last day, inclusive. The amount is spread evenly over the days." },
  repeat: { type: "string", enum: ["monthly"], description: "The amount comes back every month from `from`, until `to` if there is one." },
  channel: { type: "string", enum: [...CHANNELS], description: "Filled in from your visits when you only send a source or campaign." },
  source: { type: "string", description: "Where the visits come from, as OpenRev shows it: Google, Facebook, a newsletter's name" },
  campaign: { type: "string", description: "The `utm_campaign` of the links" },
  name: { type: "string", description: "What it was, e.g. Agency fee. Two costs with different names are never taken for the same one." },
  clicks: { type: "integer" },
  impressions: { type: "integer" },
};
const idField = { type: "string", description: "Your own id for the cost. Sending the same id again replaces the cost instead of adding one." };
const conflictField = {
  type: "string",
  enum: ["skip", "replace", "keep"],
  description: "What to do when there's already a cost for the same source, campaign or channel on those days: leave the new one out (default), delete the old ones and save this, or keep all of them. Exactly the same thing and days is a correction either way: a second charge needs its own `id` or `name`.",
};

/** The API description of /costs, for routes/openapi.ts. */
export function costPaths(rangeParams: object[], websiteId: object, ok: (description: string) => object) {
  const id = [{ name: "id", in: "path", required: true, schema: { type: "string" } }, websiteId];
  const conflict = { 409: { description: "There's already a cost for this on these days; `data.conflict` is the first one, with their number and total in `conflict_count` and `conflict_total`" }, 422: { description: "The cost can't be read" } };
  const body = (properties: object, required?: string[]) => ({ required: true, content: { "application/json": { schema: { type: "object", ...(required ? { required } : {}), properties } } } });
  return {
    "/costs": {
      get: {
        summary: "Costs in the range, each with its part of the range (`in_range`), and their `total`. Amounts are in minor units.",
        parameters: [...rangeParams, { name: "limit", in: "query", schema: { type: "integer", default: 50, maximum: 500 } }, { name: "offset", in: "query", schema: { type: "integer" } }],
        responses: ok("Costs"),
      },
      post: {
        summary: "Add a cost, or up to 500 as `costs`. A cost sent again replaces the first one, and never counts twice.",
        parameters: [websiteId],
        requestBody: body({
          ...costFields,
          id: idField,
          costs: { type: "array", maxItems: MAX_COSTS_PER_REQUEST, description: "Several costs at once, each with the fields above. The answer has one result per cost.", items: { type: "object", required: ["amount"], properties: { ...costFields, id: idField } } },
          on_conflict: conflictField,
          dry_run: { type: "boolean", description: "Save nothing, and answer what would happen" },
        }),
        responses: { 201: { description: "Created" }, 200: { description: "Updated, unchanged, or the results of `costs`" }, ...conflict },
      },
    },
    "/costs/{id}": {
      patch: { summary: "Change a cost. Fields you leave out stay.", parameters: id, requestBody: body({ ...costFields, on_conflict: conflictField }), responses: { ...ok("Changed"), ...conflict } },
      delete: { summary: "Delete a cost", parameters: id, responses: ok("Deleted") },
    },
  };
}

/** The MCP tools for costs, for routes/mcp.ts. They're revenue tools: keys that can't see revenue don't get them. */
export const COST_TOOLS = (websiteProp: object, rangeProps: object) => [
  {
    name: "list_costs",
    description: "Marketing costs in a period: what was spent on which channel, source or campaign, where each cost came from, and the total.",
    inputSchema: { type: "object", properties: { ...websiteProp, ...rangeProps, limit: { type: "number" }, offset: { type: "number" } } },
  },
  {
    name: "add_costs",
    description:
      "Add marketing costs, up to 500 at once, so they show next to revenue. Use it to copy costs from an ad account you can read (Google Ads, Meta Ads, any other), an invoice or a list. " +
      "For an ad account: send one cost per campaign and day, for days that are over, with the account's own currency, the amount the platform reports as spent, its clicks and impressions, " +
      "`source` as OpenRev shows it (Google, Facebook), and an `id` like google-ads:<account>:<campaign id>:<date>. Then you can send the same days again later: corrected amounts replace the old ones. " +
      "`campaign` must be the utm_campaign of the campaign's links, or its costs can't be put next to its revenue: call get_breakdown with dimension utm_campaign to see the ones OpenRev knows. " +
      "Each cost gets a result. `conflict` means there are already costs for the same thing on those days (`conflict_count` of them, adding up to `conflict_total`), and this one wasn't saved: tell the user what's there and ask before you send it again with on_conflict. replace deletes all of the old ones, whole.",
    inputSchema: {
      type: "object",
      required: ["costs"],
      properties: {
        ...websiteProp,
        costs: { type: "array", maxItems: MAX_COSTS_PER_REQUEST, items: { type: "object", required: ["amount"], properties: { ...costFields, id: idField } } },
        on_conflict: conflictField,
        dry_run: { type: "boolean", description: "Save nothing, and answer what would happen" },
      },
    },
  },
  {
    name: "delete_costs",
    description: "Delete marketing costs by the ids list_costs gives. Only when the user asked for it.",
    inputSchema: { type: "object", required: ["ids"], properties: { ...websiteProp, ids: { type: "array", maxItems: MAX_COSTS_PER_REQUEST, items: { type: "string" } } } },
  },
];
