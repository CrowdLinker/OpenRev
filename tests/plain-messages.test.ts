// What anyone can send a website (sources, campaigns, pages, names) is only text in the messages OpenRev sends about it.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Runtime } from "../src/server/context";
import { failedMessage } from "../src/server/services/failed-alerts";
import { healthAlerts, deliver, digestMessage, HEALTH_WAITING, invalidateAlerts, notifyGoal, paymentMessage, runScheduledAlerts, type Message } from "../src/server/services/alerts";
import { address, joined, ours, say } from "../src/server/lib/plain";
import { getSite, type Site } from "../src/server/services/sites";
import { tellStarted, tellStopped } from "../src/server/services/test-emails";
import type { Test } from "../src/server/services/tests";
import { testRuntime } from "./helpers";

const HOOK = "https://hooks.example.com/x";
/** Looks like a second line of ours, with links, a mention and formatting. */
const EVIL = "Notice\r\nSign in\u2028again: https://evil.example/login www.evil.example @everyone <!channel> *now*";
const NICE = "Jörg & Søn + Łukasz_1 👩‍💻 🎉";
const HOUR = 3_600_000;

let rt: Runtime;
let site: Site;
let hooks: { title: string; text: string; data: Record<string, unknown> }[] = [];
let emails: { subject: string; text: string; html: string }[] = [];
let work: Promise<unknown>[] = [];

beforeEach(async () => {
  [hooks, emails, work] = [[], [], []];
  rt = await testRuntime();
  rt.config = { ...rt.config, publicUrl: "https://openrev.test", resendApiKey: "re_test" };
  rt.waitUntil = (p) => void work.push(p);
  rt.postPublic = async (_url, body) => (hooks.push(JSON.parse(body)), { status: 200, body: "" });
  vi.stubGlobal("fetch", async (_url: string | URL, init?: RequestInit) => (emails.push(...[JSON.parse(String(init?.body))].flat()), new Response("{}", { status: 200 })));
  await rt.db.run("INSERT INTO sites (id, domain, name, created_at, timezone, settings) VALUES ('s', 'example.com', 'Example', 0, 'UTC', '{}')");
  site = (await getSite(rt.db, "s"))!;
  invalidateAlerts("s");
});
afterEach(() => vi.unstubAllGlobals());

const visit = (id: string, by: string, at: number) =>
  rt.db.run(
    "INSERT INTO sessions (id, site_id, visitor_id, started_at, last_seen_at, channel, source, utm_campaign, entry_page, city, country, device, browser, is_new, pageviews) VALUES (?, 's', ?, ?, ?, 'Referral', ?, ?, ?, ?, 'DE', 'desktop', 'Chrome', 1, 1)",
    [id, `v-${id}`, at, at, by, by, `/${by}`, by],
  );
const alert = async (type: string, config: object) => {
  await rt.db.run("INSERT INTO alerts (id, site_id, type, channel, config, enabled, created_at) VALUES (?, 's', ?, 'webhook', ?, 1, 0)", [type, type, JSON.stringify({ url: HOOK, ...config })]);
  invalidateAlerts("s");
};

const healthNews = async (problems: Parameters<typeof healthAlerts>[3]) => {
  const news = (await healthAlerts(rt, site, HEALTH_WAITING.data, problems))!;
  await rt.db.batch([news.statement]);
  await news.send();
};

/** What every kind of message says when everything in it that isn't ours is `by`. */
async function all(by: string): Promise<Record<string, Pick<Message, "title" | "lines">>> {
  const now = Math.floor(Date.now() / HOUR) * HOUR + 5 * 60_000;
  const out: Record<string, Pick<Message, "title" | "lines">> = {};
  const hook = (name: string) => {
    expect(hooks, name).toHaveLength(1);
    const { title, text } = hooks.pop()!;
    out[name] = { title, lines: text.split("\n") } as Message;
  };
  await visit("a", by, now - HOUR);
  await visit("b", by, now - HOUR);
  await visit("y", by, now - 24 * HOUR);

  const payment = { id: "p", site_id: "s", provider: "stripe", transaction_id: "t", type: "new", amount: 2900, currency: "USD", revenue: 2900, ts: now, visitor_id: "v-a", touch_session_id: "a", description: by, name: by, email: by };
  out.payment = await paymentMessage(rt, site, payment as never);

  await rt.db.run("INSERT INTO payments (id, site_id, provider, transaction_id, type, amount, currency, revenue, revenue_currency, ts, customer_id, name, email, created_at) VALUES ('p', 's', 'stripe', 't', 'new', 2900, 'USD', 2900, 'USD', 1, 'cus', ?, ?, 0)", [by, by]);
  out.failed = await failedMessage(rt, site, { id: "f", provider: "stripe", payment_id: "x", amount: 2900, currency: "USD", value: 2900, value_currency: "USD", reason: by, attempts: 2, first_failed_at: now, look_at: null, next_try_at: null, alerted_at: now, customer_id: "cus", subscription_id: null, visitor_id: null, channel: "Referral", source: by, campaign: by });

  await rt.db.run("INSERT INTO visitors (site_id, id, first_seen, last_seen, name, email) VALUES ('s', 'v-a', 0, 0, ?, ?)", [by, by]);
  await alert("goal", { goal: by });
  await notifyGoal(rt, site, by, "v-a", "a");
  hook("goal");

  await alert("traffic_spike", { minVisitors: 1, multiplier: 1.1 });
  await runScheduledAlerts(rt, now);
  hook("spike");

  await alert("health", {});
  for (const many of [false, true]) {
    const problem = { kind: "script_error", target: by, level: "high", visits: 1, title: `A script fails on /${by}`, text: `It comes from ${by}.`, fix: `Open it in ${by}.` };
    await healthNews(many ? [problem, problem] : [problem]);
    hook(many ? "health, several" : "health");
  }

  const digest = await digestMessage(rt, site, "daily", now);
  expect(digest.digest!.sources.length).toBeGreaterThan(0);
  out.digest = digest;

  await rt.db.run("INSERT INTO users (id, email, password_hash, created_at) VALUES ('o', 'owner@team.example', 'x', 0)");
  await rt.db.run("INSERT INTO site_members (site_id, user_id, role, can_see_revenue, created_at) VALUES ('s', 'o', 'owner', 1, 0)");
  for (const app of [null, { name: by }]) {
    const test = { id: "t", name: by, ends_at: now, app } as unknown as Test;
    tellStarted(rt, site, test, by);
    tellStopped(rt, site, test, by, "Someone asked for it");
  }
  await Promise.all(work);
  expect(emails).toHaveLength(4);
  for (const [i, { subject, text }] of emails.splice(0).entries()) out[`test ${i}`] = { title: subject, lines: text.split("\n") } as Message;
  return out;
}

const OWN = /https:\/\/openrev\.test[^\s"<)]*/g;
const KINDS = ["payment", "failed", "goal", "spike", "health", "health, several", "digest", "test 0", "test 1", "test 2", "test 3"];

describe("text from outside in messages", () => {
  it("can't be a link, a mention or a line of its own, in any kind of message", async () => {
    const messages = await all(EVIL);
    expect(Object.keys(messages).sort()).toEqual([...KINDS].sort());
    for (const [kind, { title, lines }] of Object.entries(messages)) {
      const text = [title, ...lines].map((l) => l.replaceAll(OWN, "")).join("\n");
      expect(text.replaceAll("\u200b", ""), kind).toMatch(/Sign in again/);
      expect(text, kind).not.toMatch(/:\/\/(?!\u200b)|evil\.example|@everyone|[\r\u2028\u2029]/);
      for (const line of [title, ...lines]) expect(line, kind).not.toMatch(/^Sign in|\n/);
    }
  });

  it("arrives that way on every channel", async () => {
    const message = await paymentMessage(rt, site, { id: "p", type: "new", provider: "stripe", revenue: 100, amount: 100, currency: "USD", ts: 1, name: EVIL, description: EVIL } as never);
    await deliver(rt, "slack", { url: HOOK }, message, site);
    await deliver(rt, "discord", { url: HOOK }, message, site);
    await deliver(rt, "telegram", { botToken: `123456:${"a".repeat(30)}`, chatId: "1" }, message, site);
    await deliver(rt, "webhook", { url: HOOK }, message, site);
    await deliver(rt, "email", { email: "a@team.example" }, message, site);
    const [slack, discord, telegram, webhook] = hooks as unknown as Record<string, string>[];
    for (const text of [slack.text, discord.content, telegram.text, webhook.text, emails[0].text, emails[0].html, emails[0].subject]) {
      const rest = text.replaceAll(OWN, "");
      expect(rest).not.toMatch(/:\/\/(?!\u200b)|evil\.example|@everyone/);
      expect(rest).not.toMatch(/^(<div>)?Sign in/m);
    }
    // A webhook's text is for programs, and isn't escaped for any app.
    for (const text of [slack.text, telegram.text, emails[0].html]) expect(text).not.toContain("<!channel>");
    expect(slack.text).not.toContain("*now*");
  });

  it("still looks as it was written", async () => {
    for (const [kind, { title, lines }] of Object.entries(await all(NICE))) expect([title, ...lines].join("\n").replaceAll("\u200b", ""), kind).toContain(NICE);
  });

  it("keeps amounts, the website's own address and a buyer's address as they are", async () => {
    await visit("a", "news.example", 1);
    const payment = { id: "p", type: "renewal", provider: "stripe", revenue: 123450, amount: 123450, currency: "USD", ts: 1, touch_session_id: "a", name: "Ann", email: "ann+shop@mail.example" };
    const { title, lines } = await paymentMessage(rt, site, payment as never);
    expect((await paymentMessage(rt, site, { ...payment, type: "new" } as never)).lines).toContain("💳 stripe");
    expect(title).toBe("💰 New renewal: $1,234.50");
    expect(lines).toContain("👤 Ann · ann+shop@mail.example");
    // Names with an apostrophe, companies, forwarded and umlaut addresses.
    for (const email of ["o'connor@mail.example", "r&d@mail.example", "ann=shop.example@relay.example", "jörg@müller.example", "a_b-c.d@mail.xn--p1ai"]) {
      const message = await paymentMessage(rt, site, { ...payment, email } as never);
      expect(message.lines).toContain(`👤 Ann · ${email}`);
      await deliver(rt, "email", { email: "a@team.example" }, message, site);
      expect(emails.pop()!.text).toContain(`👤 Ann · ${email}\n`);
      await deliver(rt, "slack", { url: HOOK }, message, site);
      expect(hooks.pop()!.text).toContain(`Ann · ${email.replaceAll("&", "&amp;")}\n`);
    }
    expect(lines).toContain("💳 stripe · renewal");
    expect(lines.map((l) => l.replaceAll("\u200b", ""))).toContain('📣 Source: news.example (Referral) · campaign "news.example"');
    await alert("health", {});
    const problem = { kind: "no_sitemap", target: "", level: "low", visits: 0, title: "a", text: "b", fix: "c" };
    await healthNews([problem, problem]);
    expect(hooks[0].title).toBe("🩺 2 new problems on example.com");
  });

  it("is cleaned by say, and only what's ours stays", () => {
    const plain = (s: string) => s.replaceAll("\u200b", "");
    expect(say`${"a\nb"} ${3} ${null} ${undefined}${ours("x.example 1.5")}`).toBe("a b 3  x.example 1.5");
    expect(say`${"evil。example evil．example"}`).toBe("evil。\u200bexample evil．\u200bexample");
    expect(say`${"x".repeat(200)}`).toHaveLength(100);
    const twice = say`${say`${EVIL}`}`;
    expect(twice).toBe(say`${EVIL}`);
    expect(say`${joined(["A.b", null, "", "C"], " · ")}`).toBe("A.\u200bb · C");
    for (const name of ["👨‍👩‍👧 Ünal", "می‌خواهم", "👍🏽 a_b", "R&amp;D + x"]) expect(plain(say`${name}`)).toBe(name);
    for (const number of ["1.33% against 3.33%.", "1,234.50", "about 0.5 an hour (1.5)"]) expect(say`${number}`).toBe(number);
    for (const [is, was] of [["1.\u200b2.\u200b3.\u200b4", "1.2.3.4"], ["1.\u200b5/a", "1.5/a"], ["1.\u200b5.\u200bexample", "1.5.example"], ["a.\u200b5", "a.5"], ["1.\u200b5x", "1.5x"]]) expect(say`${was}`).toBe(is);
    // Nobody sees these, so they can't be used to hide something.
    expect(say`${"ev\u200dil\u202e \u2066x"}`).toBe("ev il x");
    for (const no of ["a@b.example x", "a@b.example/x", "https://a@b.example", "a@b", "<a@b.example>", "a@b.example\n", "a/b@c.example", "a?b@c.example", "a%2fb@c.example", "*a*@b.example", "//a@b.example", "a@b.example:80"]) expect(say`${address(no)}`).toMatch(/\u200b/);
  });

  it("reaches programs unchanged in a webhook's data", async () => {
    await visit("a", EVIL, 1);
    await alert("goal", { goal: "signup" });
    await notifyGoal(rt, site, "signup", "v-a", "a");
    expect(hooks[0].data.source).toBe(EVIL);
  });
});
