import type { Context, Hono } from "hono";
import { TestError, versionsOf } from "../../shared/test-rules";
import { askToStop, askToTurnOn, warningsOf } from "../../shared/test-words";
import type { AppEnv } from "../context";
import { SHOW_EVERYONE } from "../lib/test-result";
import type { Role, Site } from "../services/sites";
import { outcomeCode, outcomeOf, testReport, type TestReport } from "../services/test-results";
import { getTest, listTests, publishTests, startTest, stopTest, TestChanged, updateTest, type Test } from "../services/tests";
import { fail, readJson } from "./helpers";

/**
 * Tests and flags in the public API. Every key that may read the website reads them. Only a phone whose person ticked the
 * box for it in the dashboard stops a test or turns a flag on or off. Making, starting and changing one stays in the dashboard.
 */

/** Why a key may only read. */
const READS = "This key can only read tests and flags. To change them from a phone, connect it again in OpenRev under Account → Phone app, and tick “May stop tests and turn flags on or off”.";

type Who = { site: Site; role: Role; canSeeRevenue: boolean };

/** Picked here, field by field: nobody's name, no secret of a draft, and not what a test changes on the page. */
function shown(test: Test, revenue: boolean) {
  const { id, key, kind, name, status, config, started_at, ends_at, ended_at, kept_at, updated_at } = test;
  const common = { id, key, kind, name, about: config.about, status };
  // A flag that's off still has its share: everyone gets "off", and this many would get "on".
  const versions = kind === "flag" ? [["off", 10_000 - config.share] as const, ["on", config.share] as const] : versionsOf(kind, "live", config.share).versions;
  const shares = versions.map(([version, share]) => ({ name: version, share_percent: share / 100 }));
  if (kind === "flag") return { ...common, versions: shares, started_at, ended_at, updated_at };
  return {
    ...common,
    ...{ pages: config.pages, not: config.not, goal: config.goal, weeks: config.weeks, versions: shares },
    ...{ started_at, ends_at, ended_at, kept_at, updated_at },
    ...{ outcome: outcomeOf(test, revenue), outcome_code: outcomeCode(test, revenue) },
    ...(config.goal === null && !revenue ? { hidden: true } : {}),
  };
}

/** There's no button next to the sentence here. */
const reportShown = (report: TestReport) => ({ ...report, advice: report.advice.replace(SHOW_EVERYONE, " Until then, you can show the new version to everyone in OpenRev's dashboard."), warnings: warningsOf(report) });

/** What can be done with it now, and what to ask before. */
const asks = ({ kind, status, config }: Test) => {
  if (status === "live" || status === "kept") return { [kind === "flag" ? "off" : "stop"]: askToStop(kind, status) };
  return kind === "flag" ? { on: askToTurnOn(config.share) } : {};
};

export function addV1TestRoutes(
  app: Hono<AppEnv>,
  { member, ok }: { member: (c: Context<AppEnv>, min?: Role) => Promise<Who>; ok: (c: Context<AppEnv>, data: unknown, extra?: Record<string, unknown>) => Response },
) {
  const mayChange = (c: Context<AppEnv>, { role }: Who) => !!c.get("apiKey")!.changesTests && role !== "viewer";
  const found = (test: Test | null): Test => test ?? fail(404, "Test not found");

  app.get("/tests", async (c) => {
    const who = await member(c);
    const tests = await listTests(c.get("rt").db, who.site.id);
    return ok(c, tests.map((test) => shown(test, who.canSeeRevenue)), { can_change: mayChange(c, who) });
  });

  app.get("/tests/:key", async (c) => {
    const who = await member(c);
    const { db } = c.get("rt");
    const test = found(await getTest(db, who.site.id, c.req.param("key")));
    const report = test.kind === "test" && test.status !== "draft" ? reportShown(await testReport(db, who.site, test, who.canSeeRevenue)) : null;
    const may = mayChange(c, who);
    return ok(c, { test: shown(test, who.canSeeRevenue), report, ...(may ? { ask: asks(test) } : {}) }, { can_change: may });
  });

  /** An owner or admin of the website, with a phone that may. */
  const changer = async (c: Context<AppEnv>): Promise<Who> => {
    const who = await member(c, "admin");
    if (!c.get("apiKey")!.changesTests) fail(403, READS);
    return who;
  };
  /** Someone is in a hurry here, so a change at the same moment doesn't get in the way. */
  const change = async (c: Context<AppEnv>, who: Who, work: (test: Test) => Promise<unknown>) => {
    const { db } = c.get("rt");
    const read = async () => found(await getTest(db, who.site.id, c.req.param("key")!));
    for (let tries = 1; ; tries++) {
      try {
        await work(await read());
        return ok(c, shown(await read(), who.canSeeRevenue));
      } catch (err) {
        if (err instanceof TestChanged && tries < 3) continue;
        if (err instanceof TestError || err instanceof TestChanged) fail(409, err.message);
        throw err;
      }
    }
  };

  app.post("/tests/:key/stop", async (c) => {
    const who = await changer(c);
    return change(c, who, async (test) => {
      const { db } = c.get("rt");
      if (test.kind === "flag") fail(409, "This is a flag. Turn it off instead");
      if (test.status === "draft") fail(409, "It hasn't started yet");
      // It's over, or the last try reached OpenRev and its answer got lost. Websites may still have it then.
      if (test.status === "ended") await publishTests(db, who.site.id);
      else await stopTest(db, who.site.id, test.id);
    });
  });

  app.patch("/tests/:key", async (c) => {
    const who = await changer(c);
    const { site, canSeeRevenue } = who;
    const body = await readJson(c);
    const { on, share_percent: percent, updated_at } = body;
    if (on !== undefined && typeof on !== "boolean") fail(422, "`on` must be true or false");
    const share = percent === undefined ? null : typeof percent === "number" ? Math.round(percent * 100) : NaN;
    if (share !== null && !(share >= 0 && share <= 10_000 && Math.abs(share - (percent as number) * 100) < 1e-6)) fail(422, "`share_percent` must be a number from 0 to 100, with at most two decimals");
    if (on === undefined && share === null) fail(422, "Send `on`, `share_percent` or both");
    return change(c, who, async (test) => {
      const { db, config } = c.get("rt");
      if (test.kind !== "flag") fail(409, "A test can't change once it has started. Only a flag can be turned on or off");
      if (updated_at !== undefined && updated_at !== test.updated_at) fail(409, new TestChanged().message);
      const access = { revenue: canSeeRevenue, userId: c.get("apiKey")!.userId, retentionDays: config.retentionDays };
      // Off first and on last: nobody gets it with a share that isn't meant.
      const live = test.status === "live";
      if (on === false && live) await stopTest(db, site.id, test.id);
      if (share !== null && share !== test.config.share) await updateTest(db, site.id, test.id, { share }, access);
      if (on === true && !live) await startTest(db, site.id, test.id, access);
      // The last try may have failed between the flag and what websites get.
      if (on === live) await publishTests(db, site.id);
    });
  });
}
