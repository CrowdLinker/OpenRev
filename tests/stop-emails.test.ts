import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../src/server/app";
import type { Runtime } from "../src/server/context";
import type { Database } from "../src/server/db/types";
import { sendTestAlert, type AlertRow } from "../src/server/services/alerts";
import { getSite, type Site } from "../src/server/services/sites";
import { readStop, stopEmails, stopLinks } from "../src/server/services/stop-emails";
import { buildMessage } from "../src/server/lib/smtp";
import { pgliteDb } from "./pglite";
import { realPostgresDb, TEST_DATABASE_URL, testDb, testRuntime } from "./helpers";

type Mail = { to: string[]; subject: string; html: string; text: string; headers?: Record<string, string> };

describe.each([["sqlite", testDb], ["pglite", pgliteDb], ...(TEST_DATABASE_URL ? [["postgres", realPostgresDb]] : [])] as [string, () => Promise<Database>][])("stopping alert emails (%s)", (_name, makeDb) => {
  let rt: Runtime;
  let app: ReturnType<typeof createApp>;
  let site: Site;
  let mails: Mail[];
  let requests: string[];
  beforeEach(async () => {
    rt = await testRuntime(await makeDb());
    Object.assign(rt.config, { publicUrl: "https://openrev.test", resendApiKey: "k" });
    app = createApp(() => rt);
    await rt.db.run("INSERT INTO sites (id, domain, name, timezone, currency, settings, created_at) VALUES ('s', 'shop.example', 'Shop', 'UTC', 'USD', '{}', 0)");
    site = (await getSite(rt.db, "s"))!;
    mails = [];
    requests = [];
    vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
      requests.push(url);
      const body = JSON.parse(String(init.body));
      mails.push(...(Array.isArray(body) ? body : [body]));
      return new Response("{}");
    });
  }, 60_000);
  afterEach(async () => {
    vi.unstubAllGlobals();
    await rt.db.close?.();
  });

  const alert = async (id: string, email: string, type = "digest", config: object = { frequency: "weekly" }) => {
    await rt.db.run("INSERT INTO alerts (id, site_id, type, channel, config, enabled, created_at) VALUES (?, 's', ?, 'email', ?, 1, 0)", [id, type, JSON.stringify({ email, ...config })]);
    return (await rt.db.first<AlertRow>("SELECT * FROM alerts WHERE id = ?", [id]))!;
  };
  const saved = async (id: string) => {
    const a = (await rt.db.first<AlertRow>("SELECT * FROM alerts WHERE id = ?", [id]))!;
    return { email: JSON.parse(a.config).email, on: Number(a.enabled) };
  };
  const linkIn = (m: Mail) => /Stop these emails: (\S+)/.exec(m.text)![1];
  const ask = (link: string, method = "GET", init: RequestInit = {}) => app.request(link.replace("https://openrev.test", ""), { method, ...init });

  it("gives everyone an email and a link of their own, for every kind of alert", async () => {
    for (const [type, config] of [["digest", { frequency: "weekly" }], ["digest", { frequency: "daily" }], ["payment", {}], ["goal", { goal: "signup" }], ["traffic_spike", {}], ["health", {}]] as const) {
      mails = [];
      requests = [];
      await sendTestAlert(rt, await alert(`a-${type}-${JSON.stringify(config).length}`, "Ann@example.net, bob@example.net", type, config), site, 5, 1000);
      expect(mails.map((m) => m.to)).toEqual([["Ann@example.net"], ["bob@example.net"]]);
      // One request, however many people: Workers count those too.
      expect(requests).toEqual(["https://api.resend.com/emails/batch"]);
      for (const m of mails) {
        const link = linkIn(m);
        expect(m.html).toContain(link);
        expect(m.headers).toEqual({ "List-Unsubscribe": `<${link}>`, "List-Unsubscribe-Post": "List-Unsubscribe=One-Click" });
        // Nobody sees who else gets it, and the address isn't readable in the link.
        expect(m.html + m.text).not.toMatch(/ann@example|bob@example/i);
        expect((await readStop(rt, link.split("t=")[1]))?.email).toBe(m.to[0].toLowerCase());
      }
    }
  });

  it("changes nothing when it's only opened, and stops with the button, for that address and alert", async () => {
    await sendTestAlert(rt, await alert("w", "Ann@example.net, bob@example.net"), site, 5, 1000);
    await alert("other", "ann@example.net");
    const link = linkIn(mails[0]);
    for (const method of ["GET", "HEAD"]) expect((await ask(link, method)).status).toBe(200);
    expect(await saved("w")).toEqual({ email: "Ann@example.net, bob@example.net", on: 1 });
    const page = await ask(link);
    const html = await page.text();
    expect(html).toContain("ann@example.net will no longer get the weekly digest emails for shop.example.");
    expect(html).toContain('<form method="post">');
    expect(page.headers.get("content-security-policy")).toContain("default-src 'none'");
    expect(page.headers.get("cache-control")).toBe("no-store");

    // As a mail app does it: from elsewhere, without a sign-in.
    const done = await ask(link, "POST", { headers: { Origin: "https://mail.example", "Content-Type": "application/x-www-form-urlencoded" }, body: "List-Unsubscribe=One-Click" });
    expect([done.status, await done.text()]).toEqual([200, expect.stringContaining("get these emails any more")]);
    expect(await saved("w")).toEqual({ email: "bob@example.net", on: 1 });
    expect(await saved("other")).toEqual({ email: "ann@example.net", on: 1 });
    // Twice is no error. The last one out turns it off.
    expect(await (await ask(link, "POST")).text()).toContain("on the list for them");
    await ask(linkIn(mails[1]), "POST");
    expect(await saved("w")).toEqual({ email: "", on: 0 });
    const log = await rt.db.all<{ message: string }>("SELECT message FROM alert_history WHERE status = 'stopped'");
    expect(log.map((l) => l.message)).toEqual(Array(2).fill("Someone stopped getting the weekly digest emails"));
  });

  it("takes no link that isn't its own", async () => {
    await alert("w", "ann@example.net");
    const good = (await stopLinks(rt, "w", ["ann@example.net"]))!.get("ann@example.net")!;
    const other = await testRuntime(rt.db);
    Object.assign(other.config, { publicUrl: "https://openrev.test", secret: "another" });
    const foreign = (await stopLinks(other, "w", ["ann@example.net"]))!.get("ann@example.net")!;
    for (const link of [`${good}x`, good.slice(0, -4), good.replace(/\?t=./, "?t=~"), "/api/stop-emails", "/api/stop-emails?t=a.b", foreign]) {
      for (const method of ["GET", "POST"]) expect((await ask(link, method)).status).toBe(400);
    }
    expect(await saved("w")).toEqual({ email: "ann@example.net", on: 1 });
  });

  it("still takes links from before the instance had a secret of its own", async () => {
    await rt.db.run("INSERT INTO instance (key, value) VALUES ('secret', 'made-by-itself') ON CONFLICT (key) DO UPDATE SET value = excluded.value");
    const before = { ...rt, config: { ...rt.config, secret: "made-by-itself" } };
    await alert("w", "ann@example.net");
    const link = (await stopLinks(before, "w", ["ann@example.net"]))!.get("ann@example.net")!;
    expect((await ask(link)).status).toBe(200);
    expect(await (await ask(link)).text()).toContain("Stop these emails?");
  });

  it("loses nobody's stop when several come at once", async () => {
    const people = ["a", "b", "c", "d"].map((x) => `${x}@example.net`);
    await alert("w", [...people, "stays@example.net"].join(", "));
    await Promise.all(people.map((email) => stopEmails(rt, { alertId: "w", email })));
    expect(await saved("w")).toEqual({ email: "stays@example.net", on: 1 });
  });

  it("leaves an alert on that became a webhook at that moment", async () => {
    await alert("w", "ann@example.net");
    let changed = false;
    const run: Database["run"] = async (sql, params) => {
      if (!changed && sql.startsWith("UPDATE alerts")) {
        changed = true;
        await rt.db.run("UPDATE alerts SET channel = 'webhook' WHERE id = 'w'");
      }
      return rt.db.run(sql, params);
    };
    expect(await stopEmails({ ...rt, db: { ...rt.db, all: rt.db.all.bind(rt.db), first: rt.db.first.bind(rt.db), run } as Database }, { alertId: "w", email: "ann@example.net" })).toBe(false);
    expect(changed).toBe(true);
    expect(await saved("w")).toEqual({ email: "ann@example.net", on: 1 });
  });

  it("has no link without PUBLIC_URL, rather than a broken one", async () => {
    rt.config.publicUrl = undefined;
    await sendTestAlert(rt, await alert("w", "ann@example.net, bob@example.net"), site, 5, 1000);
    expect(mails).toHaveLength(1);
    expect(mails[0].text).not.toContain("Stop these emails");
    expect(mails[0].headers).toBeUndefined();
  });

  it("escapes what's on the page", async () => {
    await rt.db.run("UPDATE sites SET domain = '<b>x</b>' WHERE id = 's'");
    await alert("w", "ann@example.net");
    expect(await (await ask((await stopLinks(rt, "w", ["ann@example.net"]))!.get("ann@example.net")!)).text()).not.toContain("<b>x</b>");
  });
});

describe("the stop header over SMTP", () => {
  const message = { from: "openrev@example.com", to: ["a@example.com"], subject: "Hi", text: "Hi" };
  it("is sent whole, and can't add another", () => {
    const link = `<https://openrev.test/api/stop-emails?t=${"x".repeat(400)}>`;
    expect(buildMessage({ ...message, headers: { "List-Unsubscribe": link } })).toContain(`\r\nList-Unsubscribe: ${link}\r\n`);
    for (const headers of [{ "List-Unsubscribe": "x\r\nBcc: v@example.com" }, { "Bad:Name": "x" }, { "X-Long": "x".repeat(1000) }, { "X-Text": "é" }] as Record<string, string>[]) expect(() => buildMessage({ ...message, headers })).toThrow();
  });
});
