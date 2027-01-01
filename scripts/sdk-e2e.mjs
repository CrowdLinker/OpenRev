// A real OpenRev for the app SDKs' integration tests: the built server with an empty database, behind a small proxy
// that can cut the network. Build it first with `npm run build`, then:
//
//   node scripts/sdk-e2e.mjs [port]           (default 3999; the server itself runs on the next port)
//
// Apps and tests send events to http://localhost:3999 (http://10.0.2.2:3999 from an Android emulator), and use:
//
//   GET /e2e/site                  the website id; events are accepted from the app ids in APP_IDS
//   GET /e2e/network?mode=         ok, down (connections are cut) or lose (events arrive, their answers don't)
//   GET /e2e/demo?done=           whether the network is cut, and the users whose sample app is done being offline
//   GET /e2e/web-visit?visitor=    a visit to the website from Hacker News that ends on /download
//   GET /e2e/pay?user=             the payment a backend would record for a user the app identified
//   GET /e2e/visitor?user= or ?id= what the reports show for that visitor
//   GET /e2e/installs              the report of app installs
//   GET /e2e/tests                 how many saw each version of the A/B test "paywall" (the flag "new-books" is on)
//   GET /e2e/form                  the id of a form for the app, and how often it was shown and answered, and the latest answers
//   GET /e2e/breakdown/<dimension> a report, as [name, visitors, revenue] rows
//   GET /e2e/check-sample?user=&os=&device=  checks the events of the sample apps' demo (packages/*/sample)
//   GET /e2e/screenshots?dir=      saves pictures of the dashboard (needs Playwright)
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync } from "node:fs";
import { createServer, request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";

const APP_IDS = ["com.example.openrev.sample", "io.github.crowdlinker.openrev.test"];
const CHROME = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36";
const EMAIL = "owner@example.com";
const PASSWORD = "sdk-tests-only";

const port = Number(process.argv[2] || 3999);
const serverPort = port + 1;
const server = `http://127.0.0.1:${serverPort}`;

const child = spawn(process.execPath, ["dist/server/node.js"], {
  env: { ...process.env, PORT: String(serverPort), DATABASE_URL: "", DATA_DIR: mkdtempSync(join(tmpdir(), "openrev-e2e-")), GEOIP_AUTO_DOWNLOAD: "false" },
  stdio: ["ignore", "ignore", "inherit"],
});
child.on("exit", (code) => process.exit(code ?? 1));
for (const signal of ["SIGINT", "SIGTERM"]) process.on(signal, () => child.kill());

for (let i = 0; ; i++) {
  if (await fetch(`${server}/api/health`).then((r) => r.ok, () => false)) break;
  if (i > 100) throw new Error("OpenRev didn't start. Did you run `npm run build`?");
  await new Promise((r) => setTimeout(r, 200));
}

let cookie = "";
async function api(path, body, method = body ? "POST" : "GET") {
  const res = await fetch(server + path, {
    method,
    headers: { "User-Agent": CHROME, Cookie: cookie, ...(body ? { "Content-Type": "application/json" } : {}) },
    body: body && JSON.stringify(body),
  });
  const set = res.headers.get("set-cookie");
  if (set?.startsWith("openrev_auth=")) cookie = set.split(";")[0];
  const json = await res.json();
  if (!res.ok) throw new Error(`${path}: ${res.status} ${JSON.stringify(json)}`);
  return json;
}

await api("/api/auth/signup", { email: EMAIL, password: PASSWORD });
const { site } = await api("/api/sites", { domain: "example.com", timezone: "UTC", currency: "USD" });
await api(`/api/sites/${site.id}`, { settings: { appIds: APP_IDS } }, "PATCH");
const key = (await api(`/api/sites/${site.id}/keys`, { name: "backend" })).key;
const { test: paywall } = await api(`/api/sites/${site.id}/tests`, { name: "Paywall", goal: "subscribed", pages: ["/Paywall"] });
const { test: flag } = await api(`/api/sites/${site.id}/tests`, { kind: "flag", name: "New books", share: 10_000 });
const { form } = await api(`/api/sites/${site.id}/forms`, {
  name: "Heard",
  config: {
    questions: [
      { type: "one", title: "How did you hear about us?", options: [{ label: "Podcast" }, { label: "A friend or colleague" }], other: true },
      { type: "stars", title: "How do you like the app?", low: "Not at all", high: "A lot" },
    ],
    when: { on: "app" },
  },
});
await api(`/api/sites/${site.id}/forms/${form.id}`, { status: "live" }, "PATCH");
for (const { id } of [paywall, flag]) await api(`/api/sites/${site.id}/tests/${id}/start`, {});
const stats = (path) => api(`/api/sites/${site.id}/stats/${path}${path.includes("?") ? "&" : "?"}period=today`);

async function webVisit(visitor) {
  const session = `web-${visitor}`.slice(0, 64);
  for (const [path, referrer] of [["/", "https://news.ycombinator.com/"], ["/download", "https://example.com/"]]) {
    await fetch(`${server}/api/events`, {
      method: "POST",
      headers: { "User-Agent": CHROME, "Content-Type": "text/plain" },
      body: JSON.stringify({ type: "pageview", websiteId: site.id, href: `https://example.com${path}`, referrer, visitorId: visitor, sessionId: session }),
    });
  }
  return { visitor, session };
}

async function visitorOf(query) {
  let id = query.get("id");
  if (!id) {
    const { visitors } = await stats(`visitors?limit=100&search=${encodeURIComponent(query.get("user"))}`);
    id = visitors.find((v) => v.user_id === query.get("user"))?.id;
    if (!id) return null;
  }
  return api(`/api/sites/${site.id}/stats/visitors/${encodeURIComponent(id)}`).catch(() => null);
}

async function pay(user) {
  const profile = await visitorOf(new URLSearchParams({ user }));
  const res = await fetch(`${server}/api/v1/payments`, {
    method: "POST",
    headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
    body: JSON.stringify({ amount: 29, currency: "USD", transaction_id: `txn_${user}`, visitor_id: profile.visitor.id, description: "Pro, in the app" }),
  });
  return res.json();
}

/** What the reports know about a visitor, in the order it happened. */
function summary(profile) {
  if (!profile) return null;
  const events = [...profile.events].sort((a, b) => a.ts - b.ts);
  return {
    id: profile.visitor.id,
    user: profile.visitor.user_id,
    email: profile.visitor.email,
    sessions: profile.sessions.map((s) => ({ hostname: s.hostname, source: s.source, campaign: s.utm_campaign, os: s.os, device: s.device, browser: s.browser, version: s.browser_version, duration: s.duration })),
    pages: events.filter((e) => e.type === "pageview").map((e) => e.path),
    goals: events.filter((e) => e.type === "goal").map((e) => e.name),
    payments: (profile.payments ?? []).map((p) => ({ amount: p.amount, source: p.source })),
    events: events.map((e) => ({ type: e.type, name: e.name, path: e.path, props: e.props })),
  };
}

/** The sample apps' demo (packages/swift/sample, packages/android/sample) walks through the same screens on every platform. */
async function checkSample({ user, os, device }) {
  const seen = summary(await visitorOf(new URLSearchParams({ user })));
  const problems = [];
  const same = (what, actual, wanted) => {
    if (JSON.stringify(actual) !== JSON.stringify(wanted)) problems.push(`${what}: ${JSON.stringify(actual)} instead of ${JSON.stringify(wanted)}`);
  };
  if (!seen) return { ok: false, problems: [`no visitor with the user id ${user}`] };
  const app = seen.sessions.filter((s) => s.hostname === APP_IDS[0]);
  same("visitor", seen.id, `web-${user}`);
  same("pages", seen.pages, ["/", "/download", "/Welcome", "/Library", "/Library/Book", "/Paywall", "/Library"]);
  same("goals", seen.goals, ["signed_up", "book_opened", "subscribed", "read_offline"]);
  same("app sessions", app.length, 1);
  same("app session", { ...app[0], duration: 0 }, { hostname: APP_IDS[0], source: "Direct", campaign: null, os, device, browser: "App", version: "1.2.0", duration: 0 });
  same("website source", seen.sessions.find((s) => s.hostname === "example.com")?.source, "Hacker News");
  // The link brought no campaign, so the payment is credited to what brought the visitor to the website.
  same("payments", seen.payments.map((p) => p.amount), [2900]);
  const revenue = (await stats("breakdown/source?limit=50")).rows.find((r) => r.value === "Hacker News")?.revenue;
  if (!(revenue >= 2900)) problems.push(`revenue credited to Hacker News: ${revenue}`);
  return { ok: !problems.length, problems, seen };
}

async function screenshots(dir) {
  const { createRequire } = await import("node:module");
  const { chromium } = createRequire(import.meta.url)("playwright");
  mkdirSync(dir, { recursive: true });
  // Playwright's own browser, or the Chrome that's installed.
  const browser = await chromium.launch().catch(() => chromium.launch({ channel: "chrome" }));
  try {
    const context = await browser.newContext({ viewport: { width: 1440, height: 1000 }, deviceScaleFactor: 2 });
    const [name, value] = cookie.split(/=(.*)/s);
    await context.addCookies([{ name, value, url: server }]);
    const page = await context.newPage();
    const files = [];
    const save = async (file) => {
      await page.waitForTimeout(1000);
      files.push(join(dir, `${file}.png`));
      await page.screenshot({ path: files.at(-1), fullPage: true });
    };
    await page.goto(`${server}/sites/${site.id}?period=today`);
    await page.waitForTimeout(1500);
    await save("dashboard");
    await page.goto(`${server}/sites/${site.id}/settings`);
    await page.getByText("Tracking code", { exact: true }).first().click();
    for (const platform of ["iOS & macOS", "Android"]) {
      await page.getByText(platform, { exact: true }).click();
      await save(`settings-${platform.split(" ")[0]}`);
    }
    return files;
  } finally {
    await browser.close();
  }
}

let network = "ok";
let events = 0;
const doneOffline = new Set();
const routes = {
  tests: async () => {
    const { report, test } = await api(`/api/sites/${site.id}/tests/${paywall.id}`);
    return { ...Object.fromEntries(report.versions.map((v) => [v.name, v.visitors])), wrong: test.wrong };
  },
  site: () => ({ websiteId: site.id, dashboard: `${server}/sites/${site.id}`, email: EMAIL, password: PASSWORD }),
  network: (q) => ({ network: (network = q.get("mode") ?? network), events }),
  // The sample apps wait here until the network is cut, and say when they've tracked their offline event.
  demo: (q) => {
    if (q.get("done")) doneOffline.add(q.get("done"));
    return { network, done: [...doneOffline] };
  },
  "web-visit": (q) => webVisit(q.get("visitor")),
  pay: (q) => pay(q.get("user")),
  visitor: async (q) => summary(await visitorOf(q)),
  "check-sample": (q) => checkSample(Object.fromEntries(q)),
  screenshots: (q) => screenshots(q.get("dir")),
};

createServer(async (req, res) => {
  const url = new URL(req.url, "http://localhost");
  if (url.pathname.startsWith("/e2e/")) {
    const [name, dimension] = url.pathname.slice(5).split("/");
    try {
      const answer =
        name === "form"
          ? {
              id: form.id,
              ...(await api(`/api/sites/${site.id}/forms/${form.id}/results?period=today`)).totals,
              latest: (await api(`/api/sites/${site.id}/forms/${form.id}/answers`)).responses[0]?.answers ?? [],
            }
          : name === "installs"
          ? await stats("installs")
          : name === "breakdown"
          ? (await stats(`breakdown/${dimension}?limit=50`)).rows.map((r) => [r.value, r.visitors, r.revenue])
          : await routes[name](url.searchParams);
      res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify(answer, null, 2));
    } catch (err) {
      res.writeHead(500).end(String(err.stack));
    }
    return;
  }
  if (network === "down") return req.socket.destroy();
  const mode = network;
  const forward = httpRequest(server + req.url, { method: req.method, headers: req.headers }, (from) => {
    if (url.pathname === "/api/events") events++;
    if (mode === "lose") {
      from.resume();
      return from.on("end", () => req.socket.destroy());
    }
    res.writeHead(from.statusCode, from.headers);
    from.pipe(res);
  });
  forward.on("error", () => req.socket.destroy());
  req.pipe(forward);
}).listen(port, "0.0.0.0", () => console.log(`OpenRev for SDK tests on http://localhost:${port} (website ${site.id})`));
