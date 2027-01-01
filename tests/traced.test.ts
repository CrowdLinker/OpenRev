import { readFileSync } from "node:fs";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../src/server/app";
import type { Runtime } from "../src/server/context";
import type { Database } from "../src/server/db/types";
import { isValidClientId } from "../src/server/lib/ids";
import { PROVIDERS } from "../src/server/providers";
import { MATCH_REASONS } from "../src/server/services/match";
import { createApiKey } from "../src/server/services/auth";
import { getSite, type Site } from "../src/server/services/sites";
import { tracedRevenue } from "../src/server/services/traced";
import { CHECKOUTS, checkoutCode, checkoutGuide, DOCS, FRAMEWORKS, frameworksFor } from "../src/shared/checkout";
import { traceReason } from "../src/shared/trace-reasons";
import { realPostgresDb, TEST_DATABASE_URL, testDb, testRuntime } from "./helpers";
import { pgliteDb } from "./pglite";

const DATABASES: [string, () => Promise<Database>][] = [
  ["sqlite", testDb],
  ["pglite", pgliteDb],
  ...(TEST_DATABASE_URL ? ([["postgres", realPostgresDb]] as [string, () => Promise<Database>][]) : []),
];

describe.each(DATABASES)("revenue traced (%s)", (_name, makeDb) => {
  let rt: Runtime;
  let site: Site;
  let n = 0;
  const from = Date.UTC(2026, 5, 1);
  const to = Date.UTC(2026, 6, 1);

  beforeAll(async () => {
    rt = await testRuntime(await makeDb());
  });
  afterAll(async () => rt.db.close?.());
  beforeEach(async () => {
    const id = `traced-${++n}`;
    await rt.db.run("INSERT INTO sites (id, domain, name, timezone, currency, settings, created_at) VALUES (?, 'example.com', 'Example', 'UTC', 'USD', '{}', 1)", [id]);
    await rt.db.run("INSERT INTO sessions (id, site_id, visitor_id, started_at, last_seen_at, source, channel) VALUES (?, ?, 'visitor-1', ?, ?, 'Google', 'Organic search')", [`s-${id}`, id, from, from]);
    site = (await getSite(rt.db, id))!;
  });

  let tx = 0;
  const sale = (revenue: number, p: { type?: string; provider?: string; reason?: string | null; visit?: string; ts?: number } = {}) =>
    rt.db.run(
      `INSERT INTO payments (id, site_id, provider, transaction_id, type, amount, currency, revenue, revenue_currency, ts, created_at, first_session_id, last_session_id, touch_session_id, match_reason)
       VALUES (?, ?, ?, ?, ?, ?, 'USD', ?, 'USD', ?, 1, ?, ?, ?, ?)`,
      [`p-${n}-${++tx}`, site.id, p.provider ?? "stripe", `t${tx}`, p.type ?? "new", revenue, revenue, p.ts ?? from + 1000, p.visit ?? null, p.visit ?? null, p.visit ?? null, p.reason ?? null],
    );
  const report = () => tracedRevenue(rt.db, { site, range: { from, to } as never, filters: [] });

  it("is the share of sales credited to a visit, and says what the rest is", async () => {
    const visit = `s-${site.id}`;
    await sale(6000, { visit });
    await sale(1000, { visit, type: "renewal" });
    await sale(2000, { reason: "no_visitor_id" });
    await sale(500, { reason: "no_visitor_id", provider: "paddle" });
    await sale(500, { reason: "earlier_sale_untraced", type: "renewal" });
    // Not in the range, and a refund.
    await sale(9999, { reason: "no_visitor_id", ts: to });
    await sale(-3000, { type: "refund", reason: "unknown" });
    const r = await report();
    expect(r).toMatchObject({ revenue: 10_000, payments: 5, traced_revenue: 7000, rate: 0.7 });
    expect(r.first_payments).toEqual({ revenue: 8500, payments: 3, traced_revenue: 6000, rate: 6000 / 8500 });
    expect(r.renewals).toEqual({ revenue: 1500, payments: 2, traced_revenue: 1000, rate: 1000 / 1500 });
    expect(r.reasons).toEqual([
      { reason: "no_visitor_id", provider: "stripe", revenue: 2000, payments: 1 },
      { reason: "earlier_sale_untraced", provider: "stripe", revenue: 500, payments: 1 },
      { reason: "no_visitor_id", provider: "paddle", revenue: 500, payments: 1 },
    ]);
  });

  it("leaves out what no set-up could have traced", async () => {
    await sale(1000, { visit: `s-${site.id}` });
    await sale(100, { reason: "before_script" });
    await sale(200, { reason: "before_script", type: "renewal" });
    await sale(400, { reason: "outside_website" });
    await sale(500);
    const r = await report();
    expect(r.rate).toBe(1);
    expect(r.reasons).toEqual([]);
    expect(r.left_out).toEqual({
      before_openrev: { revenue: 300, payments: 2 },
      outside_website: { revenue: 400, payments: 1 },
      set_by_hand: { revenue: 0, payments: 0 },
      not_checked: { revenue: 500, payments: 1 },
    });
  });

  it("counts a renewal whose first sale is missing: a free trial, or a checkout that never passes the id", async () => {
    await sale(1000, { visit: `s-${site.id}` });
    await sale(3000, { reason: "earlier_sale_missing", type: "renewal", provider: "paystack" });
    expect(await report()).toMatchObject({ rate: 0.25, reasons: [{ reason: "earlier_sale_missing", provider: "paystack" }] });
  });

  it("counts a deleted visit as no source, like the reports, and has no rate without revenue", async () => {
    expect((await report()).rate).toBeNull();
    await sale(1000, { visit: "gone" });
    expect(await report()).toMatchObject({ rate: 0, reasons: [{ reason: "visit_deleted", revenue: 1000 }] });
  });

  it("gives the API the dashboard's words for each reason and provider", async () => {
    await sale(3000, { reason: "no_visitor_id" });
    await sale(2000, { reason: "no_visitor_id", provider: "shopify" });
    await sale(1000, { visit: "gone" });
    await sale(500, { reason: "earlier_sale_untraced", type: "renewal" });
    const user = `owner-${site.id}`;
    await rt.db.run("INSERT INTO users (id, email, password_hash, created_at) VALUES (?, ?, 'x', 1)", [user, `${user}@example.com`]);
    await rt.db.run("INSERT INTO site_members (site_id, user_id, role, created_at) VALUES (?, ?, 'owner', 1)", [site.id, user]);
    const { key } = await createApiKey(rt.db, { userId: user, siteId: site.id, name: "app" });
    const res = await createApp(() => rt).request("http://openrev.test/api/v1/analytics/traced?from=2026-06-01&to=2026-06-30", { headers: { Authorization: `Bearer ${key}` } });
    const { data } = (await res.json()) as { data: { reasons: Record<string, unknown>[] } };
    expect(data.reasons).toEqual([
      { reason: "no_visitor_id", provider: "stripe", revenue: 3000, payments: 1, label: "Checkout didn't say who bought", why: expect.stringMatching(/^Stripe sent the sale/), fix: "Pass the visitor's id when you create the checkout.", guide: checkoutGuide("stripe") },
      // No checkout code of one's own there, so another way to fix it.
      { reason: "no_visitor_id", provider: "shopify", revenue: 2000, payments: 1, label: "Checkout didn't say who bought", why: expect.stringMatching(/^Shopify sent the sale/), fix: CHECKOUTS.shopify.plain, guide: checkoutGuide("shopify") },
      { reason: "visit_deleted", provider: "stripe", revenue: 1000, payments: 1, label: "Visit deleted", why: expect.any(String), fix: expect.stringContaining("RETENTION_DAYS"), guide: `${DOCS}/self-hosting/configuration.md` },
      { reason: "earlier_sale_untraced", provider: "stripe", revenue: 500, payments: 1, label: "First sale has no source", why: expect.any(String), fix: expect.any(String), guide: null },
    ]);
    // An assistant reads the same.
    const mcp = await createApp(() => rt).request("http://openrev.test/mcp", {
      method: "POST",
      headers: { Authorization: `Bearer ${key}` },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "get_revenue_traced", arguments: { from: "2026-06-01", to: "2026-06-30" } } }),
    });
    expect(JSON.parse(((await mcp.json()) as any).result.content[0].text).reasons).toEqual(data.reasons);
  });

  it("is for members only, not on share links", async () => {
    await rt.db.run("UPDATE sites SET share_token = ? WHERE id = ?", [`sharetoken${n}`, site.id]);
    const res = await createApp(() => rt).request(`http://openrev.test/api/share/sharetoken${n}/stats/traced`);
    expect(res.status).toBe(403);
  });
});

describe("what the dashboard says", () => {
  it("has words for every reason", () => {
    const unknown = traceReason("unknown", "stripe").label;
    for (const reason of MATCH_REASONS) {
      if (reason !== "unknown") expect(traceReason(reason, "stripe").label, reason).not.toBe(unknown);
    }
  });
  it("links only to pages and headings that exist", () => {
    for (const reason of MATCH_REASONS)
      for (const { id } of PROVIDERS) {
        const href = traceReason(reason, id).link?.href;
        if (!href) continue;
        expect(href.startsWith(`${DOCS}/`), href).toBe(true);
        const [file, heading] = href.slice(DOCS.length + 1).split("#");
        const text = readFileSync(`docs/${file}`, "utf8");
        const headings = [...text.matchAll(/^#+ (.+)$/gm)].map((m) => m[1].toLowerCase().replace(/[^\p{L}\p{N} _-]/gu, "").replace(/ /g, "-"));
        if (heading) expect(headings, href).toContain(heading);
      }
  });
  it("knows how to pass the id with every provider, in every framework", () => {
    for (const { id, importHistory } of PROVIDERS) {
      expect(Object.keys(CHECKOUTS), id).toContain(id);
      expect(!!CHECKOUTS[id].imports, id).toBe(!!importHistory);
      for (const f of FRAMEWORKS) {
        const code = checkoutCode(id, f.id);
        if (code) expect(code.match(/openrev_visitor_id|visitorId/g)!.length, `${id} ${f.id}`).toBeGreaterThan(1);
        else expect(CHECKOUTS[id].plain).toBeTruthy();
      }
    }
    expect(checkoutCode("stripe", "django")).toBe(`visitor_id = request.COOKIES.get("openrev_visitor_id", "none")

# Add this to the Checkout Session you create:
"metadata": {"openrev_visitor_id": visitor_id},
# Only for subscriptions, so that renewals are traced too:
"subscription_data": {"metadata": {"openrev_visitor_id": visitor_id}},`);
    expect(checkoutCode("lemonsqueezy", "php")).toContain("'checkout_data' => ['custom' => ['openrev_visitor_id' => $visitorId]],");
    expect(checkoutCode("paddle", "browser")).toContain("Add this to Paddle.Checkout.open():\ncustomData: { openrev_visitor_id: visitorId },");
    expect(checkoutCode("api", "node")).toContain("\nvisitor_id: visitorId,");
    // Code that needs a secret key isn't offered for the browser, and falls back to a server's.
    expect(frameworksFor("stripe").map((f) => f.id)).not.toContain("browser");
    expect(checkoutCode("stripe", "browser")).toBe(checkoutCode("stripe", "nextjs"));
    expect(checkoutCode("stripe", "node", "subscription")).toContain("Add this to the subscription you create:\nmetadata: { openrev_visitor_id: visitorId },");
    expect(checkoutCode("stripe", "node", "subscription")).not.toContain("subscription_data");
    // What the code sends for a buyer who blocks the script is never taken for an id, and never empty.
    expect(isValidClientId("none")).toBe(false);
    for (const f of FRAMEWORKS) expect(f.read, f.id).toMatch(/["']none["']/);
    expect(checkoutCode("constructor", "node")).toContain("metadata");
  });
});
