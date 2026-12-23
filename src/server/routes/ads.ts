import { Hono, type Context } from "hono";
import type { AppEnv } from "../context";
import { type AdPlatform } from "../lib/ad-ids";
import { GoogleError } from "../lib/google";
import { AdError, type AdAccount } from "../services/ad-types";
import { adAccount, adAccounts, adMatching, disconnectAdStatements, publicAdAccount, saveAdAccount, syncAds } from "../services/ads";
import { GOOGLE_ADS_OAUTH, listGoogleAdsAccounts, newGoogleAdsCredentials } from "../services/google-ads";
import { listMetaAdAccounts, metaToken, sealMetaToken } from "../services/meta-ads";
import { disconnectGoogle } from "../services/google-oauth";
import { fail, readJson, requireRevenue, siteForUser } from "./helpers";

/** The ad accounts a website reads its costs from. Like costs, they're only for admins who see revenue. */
export function adRoutes() {
  const app = new Hono<AppEnv>();

  const load = async (c: Context<AppEnv>) => {
    const { site, canSeeRevenue } = await siteForUser(c, c.req.param("siteId")!, "admin");
    c.set("canSeeRevenue", canSeeRevenue);
    requireRevenue(c);
    return site;
  };
  const platformOf = (c: Context<AppEnv>): AdPlatform => {
    const p = c.req.param("platform") as AdPlatform;
    if (p !== "google_ads" && p !== "meta_ads") fail(404, "Unknown ad platform");
    return p;
  };
  /** What went wrong at the platform, in words the admin can act on. */
  const told = async <T>(fn: () => Promise<T>): Promise<T> => {
    try {
      return await fn();
    } catch (err) {
      if (err instanceof GoogleError && (err.status === 429 || err.status >= 500)) fail(429, `Google Ads can't answer right now (${err.message})`);
      if (err instanceof AdError && err.passing) fail(429, err.message);
      if (err instanceof GoogleError || err instanceof AdError) fail(400, err.message);
      throw err;
    }
  };

  app.get("/", async (c) => {
    const site = await load(c);
    const db = c.get("rt").db;
    const [accounts, matching] = await Promise.all([adAccounts(db, site.id), adMatching(db, site)]);
    return c.json({ currency: site.currency, accounts: accounts.map(publicAdAccount), ...matching });
  });

  /**
   * Connects the account `account`, or lists them if it's left out and there are several. Google Ads: with a service
   * account `key` or the website's Google connection. Meta Ads: with an access `token`.
   */
  app.post("/:platform", async (c) => {
    const site = await load(c);
    const platform = platformOf(c);
    const rt = c.get("rt");
    const body = await readJson<{ key?: unknown; token?: unknown; account?: unknown }>(c);
    const choose = (accounts: AdAccount[]) => accounts.find((a) => a.id === body.account) ?? (body.account || accounts.length > 1 ? null : accounts[0]);
    const offer = (accounts: AdAccount[]) => c.json({ account: null, accounts: accounts.map(({ id, name, currency }) => ({ id, name, currency })) });
    if (platform === "meta_ads") {
      // A connected account can get a new token without the switch.
      if (!rt.config.metaAds && !(await adAccount(rt.db, site.id, platform))) fail(400, "Meta Ads isn't turned on for this instance. Ask its operator to set META_ADS=1.");
      const token = metaToken(body.token);
      if (!token) fail(400, "Paste the access token.");
      return told(async () => {
        const accounts = await listMetaAdAccounts(token);
        if (!accounts.length) fail(400, "The access token can't open any ad account. In Meta's Business settings, assign the ad account to the system user, then try again.");
        const chosen = choose(accounts);
        if (!chosen) return offer(accounts);
        return c.json({ account: publicAdAccount(await saveAdAccount(rt, site, platform, chosen, await sealMetaToken(rt, token))) });
      });
    }
    return told(async () => {
      const signIn = await newGoogleAdsCredentials(rt, site.id, body.key);
      if (!signIn) fail(400, "Connect with Google first.");
      const accounts: AdAccount[] = await listGoogleAdsAccounts(signIn.creds);
      if (!accounts.length) {
        fail(400, signIn.creds.type === "service_account"
          ? `The service account can't open any Google Ads account. In Google Ads, open Admin → Access and security and add ${signIn.creds.key.client_email}.`
          : "The Google account you connected can't open any Google Ads account.");
      }
      const chosen = choose(accounts);
      if (!chosen) return offer(accounts);
      const row = await saveAdAccount(rt, site, platform, chosen, signIn.config);
      if (signIn.config !== GOOGLE_ADS_OAUTH) await disconnectGoogle(rt, site.id, "google-ads", undefined, { revoke: false });
      return c.json({ account: publicAdAccount(row) });
    });
  });

  /** Reads some more days, the last ones first with `recent`. The settings page calls it until `done`. */
  app.post("/:platform/sync", async (c) => {
    const site = await load(c);
    const rt = c.get("rt");
    const row = await adAccount(rt.db, site.id, platformOf(c));
    if (!row) fail(404, "That ad account isn't connected");
    const { recent } = await readJson<{ recent?: unknown }>(c);
    return told(async () => c.json(await syncAds(rt, site, row, { recent: recent === true })));
  });

  /** Deletes the account with its numbers. Costs added by hand for the same days count again. */
  app.delete("/:platform", async (c) => {
    const site = await load(c);
    const platform = platformOf(c);
    const rt = c.get("rt");
    if (platform === "google_ads") await disconnectGoogle(rt, site.id, "google-ads");
    await rt.db.batch(disconnectAdStatements(site.id, platform));
    return c.json({ ok: true });
  });

  return app;
}
