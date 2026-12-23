import { Hono, type Context } from "hono";
import { publicUrl, type AppEnv } from "../context";
import { GoogleError, oauthClient } from "../lib/google";
import { listGoogleAdsAccounts } from "../services/google-ads";
import { listGa4Properties, matchingGa4Property } from "../services/ga4";
import {
  callbackRedirect,
  completeGoogleAuthorization,
  disconnectGoogle,
  GoogleOAuthError,
  googleOAuthCredentials,
  isGooglePurpose,
  publicGoogleConnections,
  startGoogleAuthorization,
  type GooglePurpose,
} from "../services/google-oauth";
import { listProperties, matchingProperty } from "../services/search-console";
import { fail, requireUser, siteForUser } from "./helpers";
import { REVENUE_HIDDEN } from "../lib/revenue";

/** The redirect URI registered on the OAuth client: PUBLIC_URL, or the address the request came to. */
export const callbackUri = (c: Context<AppEnv>) => `${publicUrl(c)}/api/google/callback`;

/**
 * "Connect with Google" (services/google-oauth.ts): starting and completing the sign-in, the properties a connection
 * can read, and disconnecting. Everything but the callback is for a website's admins.
 */
export function googleRoutes() {
  const app = new Hono<AppEnv>();

  const purposeOf = (c: Context<AppEnv>, canSeeRevenue: boolean): GooglePurpose => {
    const purpose = c.req.param("purpose");
    if (!isGooglePurpose(purpose)) fail(404, "Unknown Google connection");
    // An ad account is about costs, which are for who sees revenue.
    if (purpose === "google-ads" && !canSeeRevenue) fail(403, REVENUE_HIDDEN);
    return purpose;
  };

  app.get("/sites/:siteId/google", async (c) => {
    const { site } = await siteForUser(c, c.req.param("siteId")!, "admin");
    const rt = c.get("rt");
    return c.json({ available: !!oauthClient(rt.config), connections: await publicGoogleConnections(rt.db, site.id) });
  });

  /** Returns Google's consent page for the dashboard to open. A POST, so another website can't start a sign-in. */
  app.post("/sites/:siteId/google/:purpose/authorize", async (c) => {
    const { site, canSeeRevenue } = await siteForUser(c, c.req.param("siteId")!, "admin");
    const user = requireUser(c);
    const purpose = purposeOf(c, canSeeRevenue);
    try {
      const url = await startGoogleAuthorization(c.get("rt"), { userId: user.id, siteId: site.id, purpose, redirectUri: callbackUri(c) });
      return c.json({ url });
    } catch (err) {
      if (err instanceof GoogleOAuthError) fail(400, err.message);
      throw err;
    }
  });

  /**
   * Google redirects here after the consent page. The session cookie (SameSite=Lax) comes along with the top-level
   * navigation; the state must have been started by this user. Always redirects to a fixed dashboard page.
   */
  app.get("/google/callback", async (c) => {
    c.header("Cache-Control", "no-store");
    const user = c.get("user");
    if (!user) return c.redirect("/?google_error=state", 302);
    const result = await completeGoogleAuthorization(c.get("rt"), { user, state: c.req.query("state"), code: c.req.query("code"), error: c.req.query("error") });
    return c.redirect(callbackRedirect(result), 302);
  });

  /** What the connection can read, to pick from: Search Console properties, or GA4 properties. `match` is the suggestion. */
  app.get("/sites/:siteId/google/:purpose/properties", async (c) => {
    const { site, canSeeRevenue } = await siteForUser(c, c.req.param("siteId")!, "admin");
    const purpose = purposeOf(c, canSeeRevenue);
    try {
      const creds = await googleOAuthCredentials(c.get("rt"), site.id, purpose);
      if (!creds) fail(404, "Connect with Google first.");
      if (purpose === "ga4") {
        const properties = await listGa4Properties(creds, site);
        return c.json({ properties, match: matchingGa4Property(properties, site) });
      }
      if (purpose === "google-ads") {
        const accounts = await listGoogleAdsAccounts(creds);
        return c.json({ properties: accounts.map((a) => ({ id: a.id, name: a.name, account: a.currency })), match: accounts.length === 1 ? accounts[0].id : null });
      }
      const properties = await listProperties(creds, site);
      return c.json({ properties: properties.map((id) => ({ id, name: id, account: "" })), match: matchingProperty(properties, site) });
    } catch (err) {
      if (err instanceof GoogleError) fail(400, err.message);
      throw err;
    }
  });

  /** Revokes the connection at Google (best effort) and deletes it; `?revoke=false` only deletes it. */
  app.delete("/sites/:siteId/google/:purpose", async (c) => {
    const { site, canSeeRevenue } = await siteForUser(c, c.req.param("siteId")!, "admin");
    await disconnectGoogle(c.get("rt"), site.id, purposeOf(c, canSeeRevenue), undefined, { revoke: c.req.query("revoke") !== "false" });
    return c.json({ ok: true });
  });

  return app;
}
