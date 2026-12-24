import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../src/server/app";
import type { Runtime } from "../src/server/context";
import type { Database } from "../src/server/db/types";
import { isFromApple, readPostback } from "../src/server/lib/apple-postbacks";
import { toBase64 } from "../src/server/lib/crypto";
import { APPLE_ADS_URL, askApple, openMeta, playSource } from "../src/server/lib/install-source";
import { appleRetry, forgetSealed, saveInstallSettings, settleInstalls } from "../src/server/services/installs";
import { recordPayment } from "../src/server/services/payments";
import { getSiteCached, invalidateSite } from "../src/server/services/sites";
import { testDb, testRuntime } from "./helpers";
import { pgliteDb } from "./pglite";

const DAY = 86_400_000;

// The example in Meta's guide to app ads referral URLs, with the key that opens it.
const META_KEY = "2575590594a9cd809e5bfacf397f8c1ac730dbc38a3e137ecd1ab66591c8c3c9";
const META = {
  data: "afe56cf6228c6ea8c79da49186e718e92a579824596ae1d0d4d20d7793dca797bd4034ccf467bfae5c79a3981e7a2968c41949237e2b2db678c1c3d39c9ae564c5cafd52f2b77a3dc77bf1bae063114d0283b97417487207735da31ddc1531d5645a9c3e602c195a0ebf69c272aa5fda3a2d781cb47e117310164715a54c7a5a032740584e2789a7b4e596034c16425139a77e507c492b629c848573c714a03a2e7d25b9459b95842332b460f3682d19c35dbc7d53e3a51e0497ff6a6cbb367e760debc4194ae097498108df7b95eac2fa9bac4320077b510be3b7b823248bfe02ae501d9fe4ba179c7de6733c92bf89d523df9e31238ef497b9db719484cbab7531dbf6c5ea5a8087f95d59f5e4f89050e0f1dc03e464168ad76a64cca64b79",
  nonce: "b7203c6a6fb633d16e9cf5c1",
};
const META_REFERRER = `utm_source=apps.facebook.com&utm_campaign=fb4a&utm_content=${encodeURIComponent(JSON.stringify({ app: 1, t: 2, source: META }))}`;

// The examples in Apple's guide to verifying postbacks, with Apple's real signatures.
const V4 = {
  version: "4.0", "ad-network-id": "com.example", "source-identifier": "5239", "app-id": 525463029, "transaction-id": "6aafb7a5-0170-41b5-bbe4-fe71dedf1e30",
  redownload: false, "source-domain": "example.com", "fidelity-type": 1, "did-win": true, "conversion-value": 63, "postback-sequence-index": 0,
  "attribution-signature": "MEUCIGRmSMrqedNu6uaHyhVcifs118R5z/AB6cvRaKrRRHWRAiEAv96ne3dKQ5kJpbsfk4eYiePmrZUU6sQmo+7zfP/1Bxo=",
};
const V4_LOW = {
  ...V4, "source-identifier": "39", "transaction-id": "6aafb7a5-0170-41b5-bbe4-fe71dedf1e31", "conversion-value": undefined, "coarse-conversion-value": "high",
  "attribution-signature": "MEUCIQD4rX6eh38qEhuUKHdap345UbmlzA7KEZ1bhWZuYM8MJwIgMnyiiZe6heabDkGwOaKBYrUXQhKtF3P/ERHqkR/XpuA=",
};
const V3 = {
  version: "3.0", "ad-network-id": "example123.skadnetwork", "campaign-id": 42, "transaction-id": "6aafb7a5-0170-41b5-bbe4-fe71dedf1e28", "app-id": 525463029,
  "attribution-signature": "MEYCIQD5eq3AUlamORiGovqFiHWI4RZT/PrM3VEiXUrsC+M51wIhAPMANZA9c07raZJ64gVaXhB9+9yZj/X6DcNxONdccQij",
  redownload: true, "source-app-id": 1234567891, "fidelity-type": 1, "conversion-value": 20, "did-win": true,
};
const V3_LOST = {
  version: "3.0", "ad-network-id": "example123.skadnetwork", "campaign-id": 42, "transaction-id": "f9ac267a-a889-44ce-b5f7-0166d11461f0", "app-id": 525463029,
  "attribution-signature": "MEUCIQDDetUtkyc/MiQvVJ5I6HIO1E7l598572Wljot2Onzd4wIgVJLzVcyAV+TXksGNoa0DTMXEPgNPeHCmD4fw1ABXX0g=",
  redownload: true, "fidelity-type": 1, "did-win": false,
};
const V22 = {
  version: "2.2", "ad-network-id": "com.example", "campaign-id": 42, "transaction-id": "6aafb7a5-0170-41b5-bbe4-fe71dedf1e28", "app-id": 525463029,
  "attribution-signature": "MEYCIQDTuQ1Z4Tpy9D3aEKbxLl5J5iKiTumcqZikuY/AOD2U7QIhAJAaiAv89AoquHXJffcieEQXdWHpcV8ZgbKN0EwV9/sY",
  redownload: true, "source-app-id": 1234567891, "fidelity-type": 1, "conversion-value": 20,
};

describe("the source Google Play gives", () => {
  it("opens Meta's part with its key, in the words Ads Manager uses", async () => {
    const { source, sealed } = playSource(META_REFERRER);
    expect(source).toMatchObject({ basis: "meta_sealed", source: "Meta Ads", ad_platform: "meta_ads", campaign_id: null, interaction: "click" });
    expect(await openMeta(sealed!, ["0".repeat(64), META_KEY])).toEqual({
      basis: "meta", source: "Meta Ads", ad_platform: "meta_ads", interaction: "click",
      campaign_id: "654321", campaign: "Adams Test Campaign Group", ad_group_id: "987654", ad_group: "Adams Test Campaign", ad_id: "12345", ad: "Adams Test Ad Group",
    });
    expect(await openMeta(sealed!, ["0".repeat(64)])).toBeNull();
    // Encoded twice, as some installs get it.
    expect(playSource(encodeURIComponent("utm_source=newsletter&utm_campaign=a%26b")).source).toMatchObject({ source: "Newsletter", campaign: "a&b" });
    // Not encoded, as some versions of Google Play hand it over.
    expect(playSource(`utm_content=${JSON.stringify({ source: META })}`).sealed).toEqual(META);
  });

  it("reads ads and links, and leaves the rest unknown", () => {
    const read = (r: string) => playSource(r).source;
    expect(read("gclid=abc")).toMatchObject({ basis: "play", source: "Google Ads", ad_platform: "google_ads", campaign_id: null, interaction: "click" });
    expect(read("gclid=abc&gad_campaignid=123&utm_campaign=spring")).toMatchObject({ campaign_id: "123", campaign: "spring" });
    expect(read("utm_source=newsletter&utm_campaign=june")).toMatchObject({ basis: "play", source: "Newsletter", campaign: "june", ad_platform: null, interaction: null });
    expect(read("utm_source=google-play&utm_medium=organic")).toMatchObject({ basis: "play", source: "Google Play (organic)", ad_platform: null });
    for (const r of ["", "utm_source=(not%20set)&utm_medium=(not%20set)", "_or_vid=visitor-web-0001", "%%%"]) expect(read(r)).toMatchObject({ basis: "none", source: null });
    // A link tagged by hand names its ad as well as a click id does, so the install stands next to the ad's costs.
    expect(read("utm_source=facebook&utm_campaign=spring&campaign_id=12&ad_group_id=5&ad_id=6"))
      .toMatchObject({ source: "Meta Ads", ad_platform: "meta_ads", campaign_id: "12", campaign: "spring", ad_group_id: "5", ad_id: "6", interaction: "click" });
    expect(read("utm_source=facebook&utm_campaign=spring")).toMatchObject({ source: "Facebook", ad_platform: null });
    expect(read("utm_source=newsletter&campaign_id=12")).toMatchObject({ source: "Newsletter", ad_platform: null, campaign_id: null });
    // An id that isn't one doesn't become one.
    expect(read("gclid=abc&campaign_id={campaignid}")).toMatchObject({ campaign_id: null });
  });
});

describe("Apple's postbacks", () => {
  it("accepts what Apple signed, in every version, and nothing else", async () => {
    // The same signed text, with a part of it moved into another field.
    const { "source-app-id": shownIn, ...rest } = V3;
    expect(readPostback({ ...rest, "fidelity-type": `${shownIn}\u20631` })).toBeNull();
    expect(readPostback({ ...V4, "postback-sequence-index": "0" })).toBeNull();
    for (const body of [V4, V4_LOW, V3, V3_LOST, V22]) expect(await isFromApple(readPostback(body)!), body.version).toBe(true);
    for (const change of [{ "source-identifier": "5238" }, { "app-id": 1 }, { redownload: true }, { "transaction-id": "x" }, { "postback-sequence-index": 1 }, { "did-win": false }, { "fidelity-type": 0 }]) {
      const read = readPostback({ ...V4, ...change });
      expect(await isFromApple(read!), JSON.stringify(change)).toBe(false);
    }
    expect(readPostback(V4)!.postback).toMatchObject({ kind: "skadnetwork", sequence: 0, app_store_id: "525463029", source_identifier: "5239", conversion: "download", interaction: "click", won: true, test: false });
    expect(readPostback(V3)!.postback).toMatchObject({ conversion: "redownload" });
  });

  it("refuses what isn't a postback without failing", () => {
    const bad: unknown[] = [null, [], "x", 1, {}, { ...V4, version: "1.0" }, { ...V4, version: "9.0" }, { ...V4, "attribution-signature": "%%" }, { ...V4, "attribution-signature": undefined },
      { ...V4, "attribution-signature": toBase64(new Uint8Array([0x30, 2, 2, 0])) }, { "jws-string": "a.b.c" }, { "jws-string": "" }, { ...V4, "ad-network-id": "a\u2063b" }];
    for (const body of bad) expect(readPostback(body)).toBeNull();
  });

  it("reads AdAttributionKit's, and only with the key for real ones", async () => {
    // Apple's example, signed with the key of the developer settings: never counted.
    const example =
      "eyJraWQiOiJhcHBsZS1kZXZlbG9wbWVudC1pZGVudGlmaWVyXC8xIiwiYWxnIjoiRVMyNTYifQ.eyJwb3N0YmFjay1pZGVudGlmaWVyIjoiODU1NDZFQjctRkQzOS00NEJDLTg5OTAtQzk4QTRBQzM2QTQ5IiwicHVibGlzaGVyLWl0ZW0taWRlbnRpZmllciI6MCwibWFya2V0cGxhY2UtaWRlbnRpZmllciI6ImNvbS5hcHBsZS5BcHBTdG9yZSIsImltcHJlc3Npb24tdHlwZSI6ImFwcC1pbXByZXNzaW9uIiwiYWQtbmV0d29yay1pZGVudGlmaWVyIjoiZGV2ZWxvcG1lbnQuYWRhdHRyaWJ1dGlvbmtpdCIsImRpZC13aW4iOnRydWUsInBvc3RiYWNrLXNlcXVlbmNlLWluZGV4IjowLCJjb252ZXJzaW9uLXR5cGUiOiJyZS1lbmdhZ2VtZW50Iiwic291cmNlLWlkZW50aWZpZXIiOiIxMjM0IiwiYWR2ZXJ0aXNlZC1pdGVtLWlkZW50aWZpZXIiOjEwNzM4MDI3NzU2fQ.bAdNwKd6OfHK9tofvjjua4X_JPcFTxXPQSspD9gZkinw97pY7R1aI-LSjl-oxZZF3_K2H5JK5TSEBee4_1U4oQ";
    expect(readPostback({ "jws-string": example })).toBeNull();

    const pair = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
    const spki = toBase64(await crypto.subtle.exportKey("spki", pair.publicKey));
    const url = (v: string | ArrayBuffer) => toBase64(typeof v === "string" ? new TextEncoder().encode(v) : v).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
    const signed = `${url(JSON.stringify({ kid: "apple-cas-identifier/0", alg: "ES256" }))}.${example.split(".")[1]}`;
    const jws = `${signed}.${url(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, pair.privateKey, new TextEncoder().encode(signed)))}`;
    const read = readPostback({ "jws-string": jws, "ad-interaction-type": "view" })!;
    expect(read.postback).toEqual({
      kind: "adattributionkit", id: "85546EB7-FD39-44BC-8990-C98A4AC36A49", sequence: 0, app_store_id: "10738027756", network: "development.adattributionkit",
      source_identifier: "1234", conversion: "re-engagement", interaction: "view", won: true, test: true,
    });
    expect(await isFromApple(read, spki)).toBe(true);
    expect(await isFromApple(read)).toBe(false);
  });
});

describe.each([
  ["sqlite", testDb],
  ["pglite", pgliteDb],
] as [string, () => Promise<Database>][])("app installs (%s)", (_name, makeDb) => {
  let rt: Runtime;
  let app: ReturnType<typeof createApp>;
  let cookie = "";
  let siteId = "";
  let pending: Promise<unknown>[] = [];
  let n = 0;

  const call = async (path: string, init: { method?: string; body?: unknown; cookie?: string } = {}) => {
    const body = init.body !== undefined ? JSON.stringify(init.body) : undefined;
    const res = await app.request("http://openrev.test" + path, {
      method: init.method ?? (body ? "POST" : "GET"),
      headers: { "User-Agent": "openrev-swift/0.2.0", "Content-Type": "application/json", Cookie: init.cookie ?? cookie },
      body,
    });
    const sc = res.headers.get("set-cookie");
    if (sc?.startsWith("openrev_auth=")) cookie = sc.split(";")[0];
    return { status: res.status, json: await res.json() };
  };
  const settled = async () => {
    while (pending.length) await Promise.all(pending.splice(0));
  };
  /** An app's first start. Returns its ids, to send more of the same. */
  const install = async (data: Record<string, unknown> = {}, event: Record<string, unknown> = {}) => {
    const k = String(++n).padStart(4, "0");
    const ids = { visitorId: `visitor-inst-${k}`, sessionId: `session-inst-${k}` };
    const body = {
      type: "install", websiteId: siteId, href: "app://com.lumen.app/", id: `event-inst-${k}`, ...ids, app: { os: "ios", version: "1.0" },
      install: { id: `install-id-${k}`, installedAt: Date.now() - 60_000, updatedAt: Date.now() - 60_000, ...data }, ...event,
    };
    const res = await call("/api/events", { body });
    await settled();
    return { ...ids, body, res: res.json, row: await rt.db.first<Record<string, string | number | null>>("SELECT * FROM installs WHERE site_id = ? AND id = ?", [siteId, body.install?.id ?? ""]) };
  };
  const report = async (query = "") => (await call(`/api/sites/${siteId}/stats/installs?period=today${query}`)).json;
  const apple = (...answers: (Response | object)[]) => {
    const calls: { url: string; init: RequestInit }[] = [];
    vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
      calls.push({ url, init });
      const a = answers.length > 1 ? answers.shift()! : answers[0];
      return a instanceof Response ? a.clone() : Response.json(a);
    });
    return calls;
  };
  const TOKEN = "G9i5hC8lQJeGOfmS+MFycll/025oJEjtpZ+rs4AUkDEJh52fT8RrjwIR/h==";
  const ANSWER = { attribution: true, orgId: 40669820, campaignId: 542370539, conversionType: "Download", clickDate: "2024-10-08T17:17Z", claimType: "Click", adGroupId: 542317095, countryOrRegion: "US", keywordId: 87675432, adId: 542317136 };

  beforeAll(async () => {
    rt = await testRuntime(await makeDb());
    rt.waitUntil = (p) => void pending.push(p);
    app = createApp(() => rt);
    await call("/api/auth/signup", { body: { email: "owner@example.com", password: "supersecret" } });
    appleRetry.waitMs = 1;
  });
  beforeEach(async () => {
    // A website each, so that every test counts its own.
    const made = await call("/api/sites", { body: { domain: `lumen${++n}.app`, timezone: "UTC", currency: "USD" } });
    siteId = made.json.site.id;
    await call(`/api/sites/${siteId}`, { method: "PATCH", body: { settings: { appIds: ["com.lumen.app"] } } });
    invalidateSite(siteId);
    // Tests don't reach Apple.
    vi.stubGlobal("fetch", () => Promise.reject(new Error("no network in tests")));
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("counts an install once, however often it's sent", async () => {
    const first = await install({ referrer: "utm_source=newsletter&utm_campaign=june" }, { app: { os: "android" } });
    expect(first.res).toEqual({ ok: true });
    expect(first.row).toMatchObject({ visitor_id: first.visitorId, session_id: first.sessionId, app_id: "com.lumen.app", os: "Android", kind: "install", basis: "play", source: "Newsletter", campaign: "june" });
    expect((await call("/api/events", { body: first.body })).json).toEqual({ ok: true });
    expect((await call("/api/events", { body: { ...first.body, id: "event-again-0001" } })).json).toEqual({ ok: true });
    expect(await rt.db.first("SELECT COUNT(*) AS n FROM events WHERE site_id = ? AND type = 'install'", [siteId])).toEqual({ n: 1 });
    expect(await report()).toMatchObject({ installs: 1, unknown: 0, rows: [{ source: "Newsletter", campaign: "june", installs: 1 }] });
  });

  it("doesn't count updates, and tells reinstalls apart", async () => {
    const old = await install({ installedAt: Date.now() - 90 * DAY, updatedAt: Date.now() - DAY });
    expect(old.res).toEqual({ ok: false, reason: "not_an_install" });
    expect(await rt.db.first("SELECT COUNT(*) AS n FROM sessions WHERE site_id = ?", [siteId])).toEqual({ n: 0 });
    expect((await install({ reinstall: true })).row).toMatchObject({ kind: "reinstall" });
    expect((await install({ reinstall: "no" })).row).toMatchObject({ kind: "install" });
    expect(await report()).toMatchObject({ installs: 1, unknown: 1, reinstalls: 1 });
  });

  it("refuses installs that aren't from an app, or have no id", async () => {
    expect((await install({}, { href: `https://lumen${n}.app/` })).res.ok).toBe(false);
    expect((await install({ id: "x" })).res).toEqual({ ok: false, reason: "invalid_install" });
    expect((await install({}, { install: undefined })).res).toEqual({ ok: false, reason: "invalid_install" });
    expect((await install({}, { href: "app://com.other.app/" })).res).toEqual({ ok: false, reason: "app_not_allowed" });
    // Nonsense in the rest is left out.
    expect((await install({ installedAt: "x", updatedAt: -1, referrer: { a: 1 }, appleToken: "no token" })).row).toMatchObject({ kind: "install", basis: "none", source: null, apple_token: null });
  });

  it("credits the website's visit that led to the app, also when its link opens the app later", async () => {
    const { json } = await call(`/api/sites/${siteId}`);
    const web = { type: "pageview", websiteId: siteId, visitorId: "visitor-web-0001" + n, sessionId: "session-web-0001" + n };
    const visit = (await app.request("http://openrev.test/api/events", {
      method: "POST", headers: { "User-Agent": "Mozilla/5.0 (iPhone; CPU iPhone OS 17_4 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.4 Mobile/15E148 Safari/604.1" },
      body: JSON.stringify({ ...web, href: `https://${json.site.domain}/?utm_source=google&utm_medium=cpc&utm_campaign=brand` }),
    })).status;
    expect(visit).toBe(202);
    // Google Play carried the visitor.
    expect((await install({ referrer: `_or_vid=${web.visitorId}` }, { visitorId: web.visitorId })).row).toMatchObject({ basis: "website", source: "Google", campaign: "brand" });

    // On an iPhone, a link says so after the install was sent. The app sends the install again, for the new visitor.
    const later = await install();
    expect(later.row).toMatchObject({ basis: "none" });
    await call("/api/events", { body: { ...later.body, id: "event-moved-0001", visitorId: web.visitorId, sessionId: "session-moved-0001" } });
    expect(await rt.db.first("SELECT visitor_id, basis, source FROM installs WHERE site_id = ? AND id = ?", [siteId, later.row!.id])).toEqual({ visitor_id: web.visitorId, basis: "website", source: "Google" });
    expect(await rt.db.first("SELECT COUNT(*) AS n FROM installs WHERE site_id = ?", [siteId])).toEqual({ n: 2 });

    // Days later it's too late to say it was someone else.
    await rt.db.run("UPDATE installs SET ts = ? WHERE site_id = ? AND id = ?", [Date.now() - 3 * DAY, siteId, later.row!.id]);
    await call("/api/events", { body: { ...later.body, id: "event-moved-0002", visitorId: "visitor-other-0001" } });
    expect(await rt.db.first("SELECT visitor_id FROM installs WHERE site_id = ? AND id = ?", [siteId, later.row!.id])).toEqual({ visitor_id: web.visitorId });
  });

  it("asks Apple which ad it was, and forgets the token", async () => {
    const calls = apple(new Response("", { status: 404 }), ANSWER);
    const { row } = await install({ appleToken: TOKEN });
    expect(calls.map((c) => c.url)).toEqual([APPLE_ADS_URL, APPLE_ADS_URL]);
    expect(calls[0].init).toMatchObject({ method: "POST", body: TOKEN, redirect: "manual", headers: { "Content-Type": "text/plain" } });
    expect(row).toMatchObject({
      basis: "apple_ads", source: "Apple Ads", ad_platform: "apple_ads", campaign_id: "542370539", ad_group_id: "542317095", ad_id: "542317136", interaction: "click", kind: "install",
      apple_token: null, try_at: null,
    });
    expect(Number(row!.clicked_at)).toBe(Date.UTC(2024, 9, 8, 17, 17));
    apple({ ...ANSWER, claimType: "Impression", clickDate: undefined, impressionDate: "2024-10-08T17:17Z" });
    expect((await install({ appleToken: TOKEN })).row).toMatchObject({ interaction: "view" });
    expect((await report("&group=ad")).rows).toMatchObject([{ ad_id: "542317136", installs: 2, clicks: 1, views: 1 }]);
    // Apple knows that someone had the app before.
    apple({ ...ANSWER, conversionType: "Redownload" });
    expect((await install({ appleToken: TOKEN })).row).toMatchObject({ kind: "reinstall", basis: "apple_ads" });
  });

  it("stays unknown when Apple knows of no ad, or answers with its test data", async () => {
    for (const answer of [{ attribution: false }, { ...ANSWER, orgId: 1234567890, campaignId: 1234567890 }, new Response("", { status: 400 })]) {
      const calls = apple(answer);
      expect((await install({ appleToken: TOKEN })).row).toMatchObject({ basis: "none", source: null, apple_token: null, try_at: null });
      expect(calls.length).toBe(1);
    }
  });

  it("tries again later when Apple has no answer, for a day", async () => {
    apple(new Response("", { status: 500 }));
    const { row } = await install({ appleToken: TOKEN });
    expect(row).toMatchObject({ basis: "none", apple_token: TOKEN });
    const calls = apple(ANSWER);
    await settleInstalls(rt, Date.now());
    expect(calls.length).toBe(0);
    await settleInstalls(rt, Date.now() + 3_600_000);
    const read = () => rt.db.first("SELECT basis, apple_token, try_at FROM installs WHERE site_id = ? AND id = ?", [siteId, row!.id]);
    expect(await read()).toEqual({ basis: "apple_ads", apple_token: null, try_at: null });

    apple(new Response("", { status: 404 }));
    const second = await install({ appleToken: TOKEN });
    await settleInstalls(rt, Date.now() + 25 * 3_600_000);
    expect(await rt.db.first("SELECT basis, apple_token, try_at FROM installs WHERE site_id = ? AND id = ?", [siteId, second.row!.id])).toEqual({ basis: "none", apple_token: null, try_at: null });
  });

  it("asks Apple first, whatever else is waiting", async () => {
    apple(new Response("", { status: 500 }));
    const { row } = await install({ appleToken: TOKEN });
    for (let i = 0; i < 3; i++) await install({ referrer: META_REFERRER });
    await rt.db.run("UPDATE installs SET try_at = 1 WHERE site_id = ? AND sealed IS NOT NULL", [siteId]);
    apple(ANSWER);
    await settleInstalls(rt, Date.now() + 3_600_000, 2);
    expect(await rt.db.first("SELECT basis FROM installs WHERE site_id = ? AND id = ?", [siteId, row!.id])).toEqual({ basis: "apple_ads" });
    expect(await rt.db.first("SELECT COUNT(*) AS n FROM installs WHERE site_id = ? AND try_at IS NOT NULL", [siteId])).toEqual({ n: 1 });
  });

  it("leaves the first page to the first screen", async () => {
    const { body } = await install({});
    await call("/api/events", { body: { ...body, type: "pageview", id: "event-first-screen", href: "app://com.lumen.app/Welcome", install: undefined } });
    expect(await rt.db.first("SELECT entry_page, pageviews FROM sessions WHERE id = ?", [body.sessionId])).toEqual({ entry_page: "/Welcome", pageviews: 1 });
  });

  it("counts an install sent twice at once", async () => {
    const body = (event: string) => ({
      type: "install", websiteId: siteId, href: "app://com.lumen.app/", id: event, visitorId: "visitor-twice", sessionId: "session-twice", app: { os: "ios" }, install: { id: "install-twice" },
    });
    const answers = await Promise.all([call("/api/events", { body: body("event-twice-1") }), call("/api/events", { body: body("event-twice-2") })]);
    expect(answers.map((a) => a.json.ok)).toEqual([true, true]);
    expect(await report()).toMatchObject({ installs: 1 });
    expect(await rt.db.first("SELECT COUNT(*) AS n FROM events WHERE site_id = ? AND type = 'install'", [siteId])).toEqual({ n: 1 });
  });

  it("takes a referrer that Google Play gave late, but only for what's unknown", async () => {
    const first = await install({});
    const again = (n: number, referrer: string) =>
      call("/api/events", { body: { ...first.body, id: `event-late-${n}`, install: { ...first.body.install, referrer, clickedAt: Date.now() - 1000 } } });
    await again(1, "utm_source=newsletter&utm_campaign=june");
    await again(2, "utm_source=other");
    expect((await report()).rows).toMatchObject([{ source: "Newsletter", campaign: "june", installs: 1 }]);
  });

  it("keeps what someone paid before a link said who they are", async () => {
    const first = await install({});
    const pay = (id: string, visitorId: string) =>
      rt.db.run(
        "INSERT INTO payments (id, site_id, provider, transaction_id, type, amount, currency, revenue, revenue_currency, ts, visitor_id, created_at) VALUES (?, ?, 'stripe', ?, 'new', 1000, 'USD', 1000, 'USD', ?, ?, 0)",
        [`${siteId}-${id}`, siteId, id, Date.now() + 1000, visitorId],
      );
    await pay("early", first.visitorId);
    await call("/api/events", { body: { ...first.body, id: "event-moved-1", visitorId: "visitor-web-77", sessionId: "session-web-77" } });
    await pay("later", "visitor-web-77");
    expect(await report()).toMatchObject({ installs: 1, revenue: 2000, customers: 1 });
  });

  it("stops asking Apple for an address that sends too much", async () => {
    const calls = apple({ attribution: false });
    rt.remoteAddress = () => (_name === "sqlite" ? "203.0.113.77" : "203.0.113.78");
    for (let i = 0; i < 63; i++) await install({ appleToken: TOKEN });
    rt.remoteAddress = undefined;
    expect(calls.length).toBe(60);
    // The rest waits for the scheduled job.
    expect(await rt.db.first("SELECT COUNT(*) AS n FROM installs WHERE site_id = ? AND apple_token IS NOT NULL", [siteId])).toEqual({ n: 3 });
  });

  it("names Meta's ads once there's a key, also for installs from before", async () => {
    const clickedAt = Date.now() - 120_000;
    const early = await install({ referrer: META_REFERRER, clickedAt }, { app: { os: "android" } });
    expect(early.row).toMatchObject({ basis: "meta_sealed", source: "Meta Ads", campaign: null });
    const path = `/api/sites/${siteId}/installs`;
    expect((await call(path)).json).toEqual({ meta_keys: [], meta_keys_unreadable: false, sealed: 1, app_store_ids: [] });
    expect((await call(path, { method: "PATCH", body: { meta_keys: "not a key" } })).status).toBe(400);
    const saved = await call(path, { method: "PATCH", body: { meta_keys: `${META_KEY}\n${"0".repeat(64)}` } });
    expect(saved.json.meta_keys).toEqual(["••••c3c9", "••••0000"]);
    expect(JSON.stringify(await rt.db.all("SELECT * FROM install_settings"))).not.toContain(META_KEY);
    await settled();
    const read = await rt.db.first<Record<string, unknown>>("SELECT * FROM installs WHERE site_id = ? AND id = ?", [siteId, early.row!.id]);
    expect(read).toMatchObject({ basis: "meta", campaign: "Adams Test Campaign Group", campaign_id: "654321", sealed: null, try_at: null });
    expect(Number(read!.clicked_at)).toBe(clickedAt);
    expect((await install({ referrer: META_REFERRER })).row).toMatchObject({ basis: "meta", ad: "Adams Test Ad Group", sealed: null });

    // Saving something else keeps the keys, and removing them does.
    await call(path, { method: "PATCH", body: { app_store_ids: "id525463029" } });
    expect((await call(path)).json).toMatchObject({ meta_keys: ["••••c3c9", "••••0000"], app_store_ids: ["525463029"], sealed: 0 });
    expect((await call(path, { method: "PATCH", body: { meta_keys: [] } })).json).toMatchObject({ meta_keys: [], app_store_ids: ["525463029"] });

    const other = await install({ referrer: META_REFERRER });
    await forgetSealed(rt.db, Date.now() + 91 * DAY);
    expect(await rt.db.first("SELECT basis, sealed FROM installs WHERE site_id = ? AND id = ?", [siteId, other.row!.id])).toEqual({ basis: "meta_sealed", sealed: null });
  });

  it("says when a changed secret makes the keys unreadable, and still counts installs", async () => {
    await saveInstallSettings(rt, siteId, { metaKeys: [META_KEY] });
    const secret = rt.config.secret;
    rt.config.secret = "another-secret";
    try {
      expect((await call(`/api/sites/${siteId}/installs`)).json).toMatchObject({ meta_keys_unreadable: true });
      expect((await install({ referrer: META_REFERRER })).row).toMatchObject({ basis: "meta_sealed" });
    } finally {
      rt.config.secret = secret;
    }
  });

  it("adds up what these people paid since", async () => {
    const pay = (visitorId: string, id: string, revenue: number, ts: number, type = "new") =>
      rt.db.run(
        "INSERT INTO payments (id, site_id, provider, transaction_id, type, amount, currency, revenue, revenue_currency, ts, visitor_id, created_at) VALUES (?, ?, 'stripe', ?, ?, ?, 'USD', ?, 'USD', ?, ?, ?)",
        [`${siteId}-${id}`, siteId, id, type, revenue, revenue, ts, visitorId, ts],
      );
    const a = await install({ referrer: "utm_source=newsletter" });
    // The same person on a second device: two installs, one customer.
    await install({ referrer: "utm_source=newsletter" }, { visitorId: a.visitorId });
    const b = await install({ referrer: "gclid=x" });
    const now = Date.now() + 1000;
    await pay(a.visitorId, "t1", 1000, now);
    await pay(a.visitorId, "t2", 1000, now + 30 * DAY, "renewal");
    await pay(a.visitorId, "before", 5000, now - 10 * DAY);
    await pay(b.visitorId, "t3", 700, now);
    const record = async (input: object) => recordPayment(rt, (await getSiteCached(rt.db, siteId))!, { provider: "stripe", currency: "USD", ...input } as Parameters<typeof recordPayment>[2]);
    await record({ transactionId: "r3", type: "refund", amount: 700, relatedTransactionId: "t3", timestamp: now });
    // It can arrive before the payment it's for.
    await record({ transactionId: "r5", type: "refund", amount: 200, relatedTransactionId: "t5", visitorId: a.visitorId, timestamp: now });
    await pay(a.visitorId, "t5", 200, now);
    // Of something bought before the install, or that OpenRev never saw: it isn't in the revenue, so it isn't taken off.
    await record({ transactionId: "rb", type: "refund", amount: 5000, relatedTransactionId: "before", timestamp: now });
    await record({ transactionId: "ru", type: "refund", amount: 300, relatedTransactionId: "missing", visitorId: a.visitorId, timestamp: now });
    const r = await report();
    expect(r.rows).toMatchObject([
      { source: "Newsletter", installs: 2, revenue: 2000, customers: 1 },
      { source: "Google Ads", installs: 1, revenue: 0, customers: 1 },
    ]);
    expect(r).toMatchObject({ installs: 3, revenue: 2000, customers: 2 });
  });

  it("keeps the report to members, and revenue to those who see it", async () => {
    const { visitorId } = await install({ referrer: "utm_source=newsletter" });
    await rt.db.run(
      "INSERT INTO payments (id, site_id, provider, transaction_id, type, amount, currency, revenue, revenue_currency, ts, visitor_id, created_at) VALUES (?, ?, 'stripe', 'x', 'new', 900, 'USD', 900, 'USD', ?, ?, 1)",
      [`${siteId}-x`, siteId, Date.now() + 1000, visitorId],
    );
    const token = (await call(`/api/sites/${siteId}/share`, { body: { enabled: true } })).json.share_token;
    expect((await call(`/api/share/${token}/stats/meta`, { cookie: "x=1" })).json.installs).toBe(false);
    expect((await call(`/api/share/${token}/stats/installs?period=today`, { cookie: "x=1" })).status).toBe(403);
    expect((await call(`/api/sites/${siteId}/stats/installs`, { cookie: "x=1" })).status).toBe(401);
    expect((await call(`/api/sites/${siteId}/installs`, { cookie: "x=1" })).status).toBe(401);
    expect((await call(`/api/sites/${siteId}/stats/meta`)).json.installs).toBe(true);

    const user = await rt.db.first<{ id: string }>("SELECT id FROM users");
    await rt.db.run("UPDATE site_members SET role = 'viewer', can_see_revenue = 0 WHERE site_id = ? AND user_id = ?", [siteId, user!.id]);
    const hidden = await report();
    expect(hidden.rows[0]).toMatchObject({ installs: 1 });
    expect(JSON.stringify(hidden)).not.toMatch(/revenue|customers/);
  });

  it("counts Apple's postbacks once, for listed apps, apart from the installs", async () => {
    const send = (body: unknown) => call(`/api/postbacks/${siteId}`, { body });
    expect(await send(V4)).toEqual({ status: 404, json: { ok: false, reason: "app_not_listed" } });
    await saveInstallSettings(rt, siteId, { appStoreIds: ["525463029"] });
    expect(await send(V4)).toEqual({ status: 200, json: { ok: true, counted: true } });
    expect((await send(V4)).status).toBe(200);
    expect((await send(V4_LOW)).json.counted).toBe(true);
    expect((await send(V3)).json.counted).toBe(true);
    expect((await send(V3_LOST)).json).toEqual({ ok: true, counted: false, reason: "did_not_win" });
    expect(await send({ ...V4, "transaction-id": "forged-0001" })).toEqual({ status: 400, json: { ok: false, reason: "invalid_signature" } });
    expect((await send({ hello: 1 })).status).toBe(400);
    expect((await send({ ...V4, pad: "x".repeat(20_000) })).status).toBe(413);
    expect((await call("/api/postbacks/nobody", { body: V4 })).status).toBe(404);
    const r = await report();
    expect(r.installs).toBe(0);
    expect(r.apple_totals).toEqual([
      { network: "com.example", network_id: "com.example", source_identifier: "39", installs: 1, views: 0, redownloads: 0, reengagements: 0 },
      { network: "com.example", network_id: "com.example", source_identifier: "5239", installs: 1, views: 0, redownloads: 0, reengagements: 0 },
      { network: "example123.skadnetwork", network_id: "example123.skadnetwork", source_identifier: "42", installs: 0, views: 0, redownloads: 1, reengagements: 0 },
    ]);
  });

  it("goes with the website's data", async () => {
    await install();
    await saveInstallSettings(rt, siteId, { appStoreIds: ["525463029"] });
    await call(`/api/postbacks/${siteId}`, { body: V4 });
    expect((await call(`/api/sites/${siteId}`, { method: "DELETE", body: {} })).status).toBeLessThan(300);
    for (const table of ["installs", "ad_postbacks", "install_settings"]) expect(await rt.db.first(`SELECT COUNT(*) AS n FROM ${table} WHERE site_id = ?`, [siteId]), table).toEqual({ n: 0 });
  });
});

it("never takes a redirect or an odd answer from Apple for an ad", async () => {
  vi.stubGlobal("fetch", async () => new Response("", { status: 302, headers: { Location: "http://169.254.169.254/" } }));
  expect(await askApple("x".repeat(50))).toEqual({ retry: true });
  vi.stubGlobal("fetch", async () => new Response("null"));
  expect(await askApple("x".repeat(50))).toEqual({ answer: null });
  vi.unstubAllGlobals();
});
