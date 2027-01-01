// A real OpenRev for the app's tests: builds nothing, starts dist/server/node.js on a new database, fills it with the
// demo's visits and payments (`./gradlew :kit:run`), and writes what tests need to know to a file.
//
//   npm run build && node apps/android/scripts/test-server.mjs                        # stays up until Ctrl+C
//   node apps/android/scripts/test-server.mjs --run "apps/android/gradlew -p apps/android :kit:test"   # runs a command against it, then stops
//   node apps/android/scripts/test-server.mjs --days 75                               # only the visits of the last 75 days: a small database
//
// It listens on one port:
//   /             OpenRev
//   /workspace    the same OpenRev under a path, as behind a reverse proxy
//   /slow         the same, answering after 4 seconds
// and with --run also
//   /team         another OpenRev, whose people sign in through a proxy in front of it (docs/self-hosting/proxy-sign-in.md)
//   /gone         nothing any more: "Not found" to everything
import { spawn, spawnSync } from "node:child_process";
import { createHash, createHmac } from "node:crypto";
import { createReadStream, existsSync, mkdirSync, openSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import { dirname, join, resolve } from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";
import { createInterface } from "node:readline";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, "../../..");
const project = resolve(here, "..");
const option = (name, fallback) => {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 ? process.argv[i + 1] : fallback;
};
const port = Number(option("port", 4100));
const innerPort = port + 1;
const folder = resolve(option("data", join(here, "../.test-server")));
const infoFile = join(folder, "server.json");
const run = option("run", null);
const base = `http://localhost:${port}`;

if (!existsSync(join(root, "dist/server/node.js"))) {
  console.error("Build OpenRev first: npm ci && npm run build");
  process.exit(1);
}
rmSync(folder, { recursive: true, force: true });
mkdirSync(folder, { recursive: true });

let server, team;
async function launch(port, data, more = {}) {
  const child = spawn(process.execPath, [join(root, "dist/server/node.js")], {
    cwd: root,
    env: { ...process.env, PORT: String(port), DATA_DIR: data, GEOIP_AUTO_DOWNLOAD: "false", OPENREV_SECRET: "test-only", DATABASE_URL: "", ...more },
    stdio: ["ignore", openSync(join(folder, "server.log"), "a"), "inherit"],
  });
  for (let i = 0; ; i++) {
    if (await fetch(`http://127.0.0.1:${port}/api/health`).then((r) => r.ok, () => false)) return child;
    if (i > 60) throw new Error("OpenRev didn't start");
    await new Promise((r) => setTimeout(r, 250));
  }
}
const startServer = async () => (server = await launch(innerPort, folder));

// The proxy in front of /team: it knows its people by a cookie, and tells OpenRev who they are with a signed token.
const teamPort = port + 2;
const teamSecret = "only-the-proxy-and-openrev-know-this-one";
const people = {
  olive: { sub: "olive", email: "olive@example.com", name: "Olive", role: "owner" },
  mia: { sub: "mia", email: "mia@example.com", name: "Mia", role: "member", revenue: false },
};
function identity(cookie = "") {
  const person = people[cookie.match(/team=(\w+)/)?.[1]];
  if (!person) return {};
  const iat = Math.floor(Date.now() / 1000);
  const text = [{ alg: "HS256", typ: "JWT" }, { ...person, iat, exp: iat + 60 }].map((part) => Buffer.from(JSON.stringify(part)).toString("base64url")).join(".");
  return { "x-proxy-identity": `${text}.${createHmac("sha256", teamSecret).update(text).digest("base64url")}` };
}
const proxy = http.createServer((req, res) => {
  const slow = req.url.startsWith("/slow/");
  const prefix = ["/workspace", "/slow", "/team", "/gone"].find((p) => req.url === p || req.url.startsWith(p + "/")) ?? "";
  if (prefix === "/gone") return res.writeHead(404, { "content-type": "text/plain" }).end("Not found");
  const isTeam = prefix === "/team";
  const who = isTeam ? identity(req.headers.cookie) : {};
  // Its pages are for people who signed in. The API has its own keys, and passes.
  if (isTeam && !who["x-proxy-identity"] && !req.url.startsWith("/team/api/")) return res.writeHead(302, { location: "/signin" }).end();
  if (isTeam) delete req.headers["x-proxy-identity"];
  const headers = { ...req.headers, ...who, "x-forwarded-host": req.headers.host, "x-forwarded-proto": "http", ...(prefix ? { "x-forwarded-prefix": prefix } : {}) };
  const began = Date.now();
  res.on("close", () => {
    const took = Date.now() - began - (slow ? 4000 : 0);
    if (took > 3000) console.log(`${new Date().toISOString()} ${res.writableFinished ? "answered" : "gave up on"} ${req.method} ${req.url} after ${took} ms`);
  });
  const forward = () =>
    req.pipe(
      http
        .request({ host: "127.0.0.1", port: isTeam ? teamPort : innerPort, method: req.method, path: req.url.slice(prefix.length) || "/", headers, agent: false }, (answer) => {
          res.writeHead(answer.statusCode, answer.headers);
          answer.pipe(res);
        })
        .on("error", () => res.writeHead(502).end()),
    );
  // The address check stays quick, so the app gets to the slow part.
  if (slow && !req.url.endsWith("/api/health")) setTimeout(forward, 4000);
  else forward();
});
proxy.listen(port);

let timer;
function stop(code) {
  clearInterval(timer);
  proxy.close();
  server.kill();
  team?.kill();
  process.exit(code);
}
process.on("SIGINT", () => stop(0));
process.on("SIGTERM", () => stop(0));

async function call(path, { body, cookie, method } = {}) {
  const res = await fetch(`http://127.0.0.1:${innerPort}${path}`, {
    method: method ?? (body ? "POST" : "GET"),
    headers: { "Content-Type": "application/json", ...(cookie ? { Cookie: cookie } : {}) },
    body: body && JSON.stringify(body),
  });
  if (!res.ok) throw new Error(`${path}: ${res.status} ${await res.text()}`);
  return { json: await res.json(), cookie: res.headers.get("set-cookie")?.split(";")[0] };
}

await startServer();

// The owner sees everything; the viewer is a member of the first website without "Can see revenue".
const owner = await call("/api/auth/signup", { body: { email: "owner@example.com", password: "test-password", name: "Olive Owner" } });
const ownerID = owner.json.user.id;

// The database is filled while nobody else uses it.
await new Promise((done) => {
  server.once("exit", done);
  server.kill();
});
console.log("Writing demo data…");
const rowsFile = join(folder, "rows.ndjson");
const gradle = process.env.GRADLE ?? join(project, "gradlew");
const exported = spawnSync(gradle, ["-q", ":kit:run", `--args='${rowsFile}' ${3 * 3600}`], { cwd: project, stdio: ["ignore", "inherit", "inherit"] });
if (exported.status !== 0) {
  console.error(exported.error ? `Couldn't run ${gradle}: ${exported.error.message}. Set GRADLE to where it is.` : "Couldn't write the demo data.");
  stop(1);
}

const db = new DatabaseSync(join(folder, option("database", "openrev.db")), { timeout: 10_000 });
const statements = new Map();
function insert({ table, row }) {
  const columns = Object.keys(row);
  const key = table + columns.join();
  let statement = statements.get(key);
  if (!statement) {
    statement = db.prepare(`INSERT OR REPLACE INTO ${table} (${columns.join(", ")}) VALUES (${columns.map(() => "?").join(", ")})`);
    statements.set(key, statement);
  }
  statement.run(...Object.values(row));
}

// A website with something in every report that the demo's visits don't fill: costs, failed payments, sales without a source,
// problems, outages, speed, installs and forms. Its customers are some of the demo's.
function fillWorks() {
  const id = "test-works";
  const hour = 3_600_000;
  const day = 24 * hour;
  const date = (ago) => new Date(now - ago * day).toISOString().slice(0, 10);
  const settings = { speed: true, siteCheck: true, uptime: true, errors: true, forms: { live: [] }, replay: { enabled: true, heatmaps: true } };
  insert({ table: "sites", row: { ...site(id, "Every Report", "USD"), timezone: "UTC", settings: JSON.stringify(settings) } });
  const mine = (row) => ({ ...row, site_id: id, id: `works-${row.id}` });
  const customers = db.prepare("SELECT * FROM payments WHERE site_id = 'demo-lumen' AND type = 'new' AND visitor_id IS NOT NULL AND ts < ? ORDER BY ts DESC LIMIT 60").all(now - 5 * day);
  customers.forEach((sale, i) => {
    const visitor = `works-${sale.visitor_id}`;
    insert({ table: "visitors", row: { ...db.prepare("SELECT * FROM visitors WHERE site_id = 'demo-lumen' AND id = ?").get(sale.visitor_id), site_id: id, id: visitor } });
    for (const visit of db.prepare("SELECT * FROM sessions WHERE site_id = 'demo-lumen' AND visitor_id = ?").all(sale.visitor_id)) {
      insert({ table: "sessions", row: { ...mine(visit), visitor_id: visitor } });
    }
    // Every sixth has no source: a third of them sold elsewhere.
    const lost = i % 6 === 0;
    for (const p of db.prepare("SELECT * FROM payments WHERE site_id = 'demo-lumen' AND customer_id = ?").all(sale.customer_id)) {
      const session = (key) => (lost || !p[key] ? null : `works-${p[key]}`);
      insert({
        table: "payments",
        row: {
          ...mine(p), transaction_id: `works-${p.transaction_id}`, visitor_id: lost ? null : visitor, customer_id: `works-${p.customer_id}`, subscription_id: `works-${p.subscription_id}`,
          first_session_id: session("first_session_id"), last_session_id: session("last_session_id"), touch_session_id: session("touch_session_id"),
          match_method: lost ? null : "visitor_id", match_reason: !lost ? null : i % 18 === 0 ? "outside_website" : "no_visitor_id",
        },
      });
    }
    if (i < 9) {
      const visit = db.prepare("SELECT * FROM sessions WHERE site_id = ? AND visitor_id = ? ORDER BY started_at LIMIT 1").get(id, visitor);
      const failed = now - (i + 1) * day;
      insert({
        table: "failed_payments",
        row: {
          id: `failed-${i}`, site_id: id, integration_id: "stripe", provider: "stripe", payment_id: `in_${i}`, kind: i % 3 ? "renewal" : "first", status: i % 2 ? "open" : "paid", counts: 1, amount: 4900,
          currency: "USD", value: 4900, value_currency: "USD", reason: i === 8 ? null : i % 4 ? "insufficient_funds" : "expired", attempts: 2, first_failed_at: failed, last_failed_at: failed + hour,
          customer_id: `works-${sale.customer_id}`, visitor_id: visitor, first_session_id: visit?.id ?? null, last_session_id: visit?.id ?? null, touch_session_id: visit?.id ?? null,
        },
      });
      insert({
        table: "installs",
        row: {
          site_id: id, id: `install-${i}`, visitor_id: visitor, ts: now - 40 * day, app_id: "com.example.app", os: i % 2 ? "Android" : "iOS", kind: i === 8 ? "reinstall" : "install",
          ...(i % 3 ? { basis: "referrer", source: "Google", ad_platform: "google", campaign_id: "77", campaign: "Brand", interaction: i % 2 ? "click" : "view" } : { basis: "none" }),
        },
      });
      const response = `response-${i}`;
      insert({
        table: "form_responses",
        row: {
          id: response, site_id: id, form_id: "form-heard", version: 1, visitor_id: visitor, session_id: visit?.id ?? "none", ts: now - i * hour, completed: i % 4 ? 1 : 0, has_text: i % 2, request_id: response,
          path: "/welcome", source: visit?.source ?? null, channel: visit?.channel ?? null,
        },
      });
      const answer = (question_id, row) => insert({ table: "form_answers", row: { response_id: response, question_id, n: 0, site_id: id, form_id: "form-heard", ...row } });
      answer("heard", { choice: ["google", "friend", "other"][i % 3], text: i % 3 === 2 ? "A podcast" : null });
      answer("likely", { score: 10 - i });
      if (i % 2) answer("why", { text: "It was quick to set up" });
    }
  });
  insert({
    table: "ad_postbacks",
    row: { site_id: id, id: "postback", sequence: 0, ts: now - 9 * day, kind: "skan", app_store_id: "1", network: "v9wttpbfk9.skadnetwork", source_identifier: "5239", conversion: "download", interaction: "click" },
  });
  for (const [i, [channel, source, campaign, cost]] of [["Paid Search", "Google", null, 90_000], ["Paid Social", "Facebook", "spring", 40_000], ["Email", "Newsletter", null, 5_000]].entries()) {
    insert({
      table: "costs",
      row: { id: `cost-${i}`, site_id: id, cost_key: `cost-${i}`, day_from: date(80), day_to: date(2), amount: cost, currency: "USD", cost, cost_currency: "USD", channel, source, campaign, name: `${source} ads`, clicks: 400, impressions: 9000, origin: "manual", created_at: now, updated_at: now },
    });
  }
  const problem = (kind, target, started, more) =>
    insert({ table: "health_problems", row: { site_id: id, kind, target, started_at: now - started * hour, level: "medium", visits: 40, revenue: 0, detail: "{}", ...more } });
  problem("not_found", "/old-pricing", 50, { level: "high", visits: 212, revenue: 48_000, detail: JSON.stringify({ status: 404, looked_at: 50, from: [{ source: "Google", visits: 40 }] }) });
  problem("slow_page", "/pricing", 90, { detail: JSON.stringify({ metric: "lcp", p75: 5400 }) });
  problem("payments_untraced", "", 70, { detail: JSON.stringify({ payments: 9, all_payments: 50, provider: "stripe", reason: "no_visitor_id" }) });
  problem("script_error", "abc", 30, { detail: JSON.stringify({ type: "error", message: "x is not a function", file: "/app.js", line: 12, visitors: 31, pages: [{ page: "/checkout", visitors: 31 }], browsers: [{ browser: "Safari", loads: 40 }] }) });
  problem("page_quiet", "/careers", 200, { level: "low", ignored: 1, detail: JSON.stringify({ usual_pageviews: 20 }) });
  problem("page_error", "/search", 300, { ended_at: now - 100 * hour, detail: JSON.stringify({ status: 500 }) });
  insert({ table: "health_runs", row: { site_id: id, kind: "data", ran_at: now, result: JSON.stringify({ at: now, last_pageview: now - 60_000, views: 9000, known: 8000 }) } });
  insert({ table: "health_runs", row: { site_id: id, kind: "check", ran_at: now, result: JSON.stringify({ at: now - hour, full: now - hour, pages: [{ path: "/", at: now - hour }, { path: "/pricing", at: now - hour }] }) } });
  // The last look was a moment ago, so the next one, which would find that there's no such website, isn't due while tests run.
  for (const look of ["uptime", "site-check"]) insert({ table: "jobs", row: { name: `${look}:${id}.example`, last_run_at: now + day } });
  insert({ table: "health_runs", row: { site_id: id, kind: "uptime", ran_at: now, result: JSON.stringify({ at: now, saw: "up", known: now, visits: true }) } });
  for (let i = 0; i < 40; i++) insert({ table: "uptime_days", row: { site_id: id, day: date(i), up_ms: day - (i === 12 ? 45 * 60_000 : 0) - (i ? 0 : 20 * hour), down_ms: i === 12 ? 45 * 60_000 : 0 } });
  insert({ table: "uptime_outages", row: { site_id: id, started_at: now - 12 * day, ended_at: now - 12 * day + 45 * 60_000, reason: "502", sure: 1 } });
  insert({ table: "uptime_outages", row: { site_id: id, started_at: now - 60 * day, ended_at: now - 60 * day + 8 * 60_000, reason: "unreachable", sure: 0 } });
  for (let i = 0; i < 20; i++) {
    const ts = Math.floor((now - i * day) / day) * day;
    for (const [dim, value] of [["page", "/"], ["page", "/pricing"], ["country", "DE"], ["country", "US"], ["browser", "Chrome"], ["browser", "Safari"]]) {
      for (const device of ["mobile", "desktop"]) {
        const slow = value === "/pricing" || device === "mobile" ? 9 : 3;
        insert({ table: "speed_stats", row: { site_id: id, dim, ts, value, device, l2: 8, [`l${slow}`]: 6, i1: 9, i8: slow === 9 ? 5 : 0, c1: 14, f2: 14, t3: 14 } });
      }
    }
  }
  const question = (key, type, title, more) => ({ id: key, type, title, hint: "", optional: false, options: [], other: false, shuffle: false, low: "", high: "", source: false, ...more });
  const config = {
    questions: [
      question("heard", "one", "How did you hear about us?", { options: [{ id: "google", label: "Google" }, { id: "friend", label: "A friend" }], other: true, source: true }),
      question("likely", "score", "How likely are you to recommend us?"),
      question("why", "long", "Why?", { optional: true }),
    ],
    words: { next: "Next", send: "Send", skip: "Skip", close: "Close", other: "Other", thanks: "Thank you!" },
    look: { shape: "card", side: "right", theme: "auto", color: "#4f46e5", credit: false },
    when: { on: "sale", seconds: 2, percent: 50, selector: "", pages: [] },
    include: [], exclude: [], repeat: "until",
  };
  insert({ table: "forms", row: { id: "form-heard", site_id: id, name: "After the purchase", status: "live", version: 1, config: JSON.stringify(config), gone: JSON.stringify({ questions: [], options: {} }), created_at: now - 20 * day, updated_at: now - 20 * day } });
  insert({ table: "form_days", row: { site_id: id, day: date(0), form_id: "form-heard", shown: 31, responses: 9 } });
  insert({ table: "notes", row: { id: "works-note", site_id: id, ts: now - 30 * day, text: "New pricing page", created_at: now } });
  fillWatched(id, hour, customers.map((sale) => `works-${sale.visitor_id}`));
  insert({ table: "notes", row: { id: "works-fresh", site_id: id, ts: now - hour, text: "New colours", created_at: now } });
}

// The player's made-up recordings and one heatmap, as if visitors had made them: a few hours ago, and last week.
function fillWatched(id, hour, visitors) {
  const from = join(project, "kit/src/main/resources/openrev-player-demo/demo-lumen");
  const read = (name) => JSON.parse(readFileSync(join(from, name), "utf8")).data;
  const keep = (name, data) => {
    const file = join(folder, "recordings", name);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, data);
  };
  [1, 2, 3].forEach((n) => {
    const { recording: r } = read(`recordings/demo-recording-${n}.json`);
    const part = (i) => JSON.parse(gunzipSync(readFileSync(join(from, `recordings/demo-recording-${n}-${i}.gz`))));
    const recorded = part(1).events[0].timestamp;
    const start = now - (n === 3 ? 9 * 24 : n) * hour;
    for (let i = 1; i <= r.parts; i++) {
      const data = part(i);
      for (const event of data.events) event.timestamp += start - recorded;
      keep(`replay/${id}/watched-${n}/${i}.gz`, gzipSync(JSON.stringify(data)));
    }
    const visit = db.prepare("SELECT id FROM sessions WHERE site_id = ? AND visitor_id = ? LIMIT 1").get(id, visitors[n]);
    insert({
      table: "replay_recordings",
      row: {
        id: `watched-${n}`, site_id: id, session_id: visit.id, visitor_id: visitors[n], started_at: start, last_at: start + r.ended_at - r.started_at, entry_page: r.entry_page, parts: r.parts, bytes: r.bytes,
        pages: r.pages, clicks: r.clicks, errors: r.errors, rage: r.rage_clicks, dead: r.dead_clicks, goals: r.goals, checkout: r.checkout ? 1 : 0, paid: r.paid ? 1 : 0,
      },
    });
    db.prepare("UPDATE sessions SET device = 'mobile' WHERE site_id = ? AND id = ?").run(id, visit.id);
    // So that the heatmap's page has a visit to watch.
    if (n === 1) insert({ table: "events", row: { id: "watched-pricing", site_id: id, session_id: visit.id, visitor_id: visitors[n], ts: start, type: "pageview", path: "/pricing", hostname: "" } });
  });
  const { places, picture } = read("heatmaps/pricing-mobile.json");
  const day = Math.floor(now / 86_400_000) * 86_400_000;
  const count = (kind, target, buyers, others) => insert({ table: "heat_totals", row: { site_id: id, day, path: "/pricing", device: "mobile", kind, target, buyers, others } });
  count("view", "", 20, 180);
  for (const { kind, target } of places) count(kind, target, 2, 9);
  // The website's rules for what may be in a picture, as src/server/services/heat-pictures.ts writes them.
  const rules = createHash("sha256").update(JSON.stringify([true, "personal", [], [], [], [], [], []])).digest("hex").slice(0, 32);
  insert({ table: "heat_pictures", row: { id: "watched-picture", site_id: id, path: "/pricing", device: "mobile", session_id: "none", visitor_id: "none", asked_at: now - hour, taken_at: now - hour, bytes: 9000, rules } });
  keep(`heat/${id}/watched-picture.gz`, readFileSync(join(from, `pictures/${picture.id}.gz`)));
}

const later = [];
db.exec("BEGIN");
const now = Date.now();
let writtenAt = now;
// Payments and customers all stay, so revenue, MRR and customers' names are the same with fewer visits.
const since = now - Number(option("days", 100_000)) * 86_400_000;
const isOld = ({ table, row }) =>
  (table === "events" && row.ts < since) || (table === "sessions" && row.started_at < since) || (table === "visitors" && row.last_seen < since && !row.user_id);
for await (const line of createInterface({ input: createReadStream(rowsFile) })) {
  const item = JSON.parse(line);
  if (item.table === "funnels") writtenAt = item.row.created_at;
  if (isOld(item)) continue;
  if (item.at <= now) insert(item);
  else later.push(item);
}
// A website nobody visited, and one with figures too large for most layouts (as imported history: daily totals).
const site = (id, name, currency) => ({ id, name, domain: `${id}.example`, timezone: "Asia/Tokyo", currency, settings: "{}", created_at: now });
insert({ table: "sites", row: site("test-empty", "Blank Slate", "USD") });
insert({ table: "sites", row: site("test-huge", "Colossal Conglomerate International", "JPY") });
insert({
  table: "imports",
  row: { id: "huge", site_id: "test-huge", source: "plausible", status: "done", date_from: "2026-01-01", date_to: "2026-12-31", created_at: now, updated_at: now },
});
for (let day = 0; day < 60; day++) {
  const ts = Math.floor((now - day * 86_400_000 + 9 * 3_600_000) / 86_400_000) * 86_400_000 - 9 * 3_600_000;
  const totals = { visitors: 48_213_977, visits: 73_120_554, pageviews: 391_882_004, bounces: 20_000_000, duration: 9_000_000_000, events: 0 };
  insert({ table: "imported_stats", row: { site_id: "test-huge", import_id: "huge", ts, dim: "", value: "", meta: "", ...totals } });
  for (const [dim, value] of [["source", "A referrer with a name that goes on for much longer than any screen is wide"], ["channel", "Organic Search"], ["country", "JP"], ["page", "/an/extremely/long/path/that/never/seems/to/end/and/keeps/going/on/and/on"], ["device", "mobile"]]) {
    insert({ table: "imported_stats", row: { site_id: "test-huge", import_id: "huge", ts, dim, value, meta: "", ...totals } });
  }
  const payment = { id: `huge-${day}`, site_id: "test-huge", provider: "api", transaction_id: `huge-${day}`, type: "new", amount: 987_654_321_012, currency: "JPY" };
  insert({ table: "payments", row: { ...payment, revenue: 987_654_321_012, revenue_currency: "JPY", ts: Math.min(ts + 3_600_000, now), created_at: now } });
}
fillWorks();
for (const { id } of db.prepare("SELECT id FROM sites").all()) {
  insert({ table: "site_members", row: { site_id: id, user_id: ownerID, role: "owner", can_see_revenue: 1, created_at: now } });
}
db.exec("COMMIT");
rmSync(rowsFile);
db.exec("ANALYZE");
db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
await startServer();

// Some people stay, so the live screens have something at any hour.
const start = Date.now();
const guests = db.prepare("SELECT * FROM sessions WHERE site_id = 'demo-lumen' ORDER BY started_at DESC LIMIT 9").all().map((visit, i) => {
  const at = start - i * 4_000;
  const row = { ...visit, id: `guest-${i}`, visitor_id: `guest-${i}`, started_at: at, last_seen_at: start, pageviews: 1, goals: 0, is_new: 1, exit_page: visit.entry_page };
  insert({ table: "sessions", row });
  insert({ table: "visitors", row: { site_id: visit.site_id, id: row.visitor_id, first_seen: at, last_seen: start, sessions: 1 } });
  insert({ table: "events", row: { id: `guest-${i}`, site_id: visit.site_id, session_id: row.id, visitor_id: row.visitor_id, ts: at, type: "pageview", path: visit.entry_page, hostname: visit.hostname } });
  return row.id;
});

// Visits go on while tests run: each row is added when its time comes.
later.sort((a, b) => a.at - b.at);
// This process also passes requests on, so it must not wait for the database: what's locked now is written next time.
db.exec("PRAGMA busy_timeout = 50");
let last = Date.now();
timer = setInterval(() => {
  // Says when the machine or this process stood still, which looks like a slow server to the app.
  if (Date.now() - last > 7000) console.log(`${new Date().toISOString()} stood still for ${Date.now() - last - 5000} ms`);
  last = Date.now();
  try {
    addVisits();
  } catch (error) {
    console.log(`${new Date().toISOString()} ${error.message}`);
  }
}, 5000);
function addVisits() {
  db.prepare(`UPDATE sessions SET last_seen_at = ? WHERE id IN (${guests.map(() => "?").join()})`).run(Date.now(), ...guests);
  for (; later.length && later[0].at <= Date.now(); later.shift()) insert(later[0]);
}

const invite = await call("/api/sites/demo-lumen/invites", { cookie: owner.cookie, body: { email: "viewer@example.com", role: "viewer" } });
const inviteToken = new URL(invite.json.url).pathname.split("/").pop();
const viewer = await call("/api/auth/signup", { body: { email: "viewer@example.com", password: "test-password", name: "Vic Viewer", invite: inviteToken } });
// They also see the website with every report, without its money.
insert({ table: "site_members", row: { site_id: "test-works", user_id: viewer.json.user.id, role: "viewer", can_see_revenue: 0, created_at: now } });
// Someone who was taken out of their only website.
const left = await call("/api/sites/demo-lumen/invites", { cookie: owner.cookie, body: { email: "former@example.com", role: "viewer" } });
const former = await call("/api/auth/signup", {
  body: { email: "former@example.com", password: "test-password", name: "Fay Former", invite: new URL(left.json.url).pathname.split("/").pop() },
});
db.prepare("DELETE FROM site_members WHERE user_id = (SELECT id FROM users WHERE email = 'former@example.com')").run();
const token = async (cookie, name) => (await call("/api/account/tokens", { cookie, body: { name } })).json.key;
// Something to stop and to turn off, and phones of the owner: one that may, one that may watch recordings, and one that may only look.
const changeable = "/api/sites/test-works/tests";
for (const [kind, key, name] of [["test", "new-footer", "New footer"], ["test", "short-form", "Short form"], ["flag", "beta-search", "Beta search"]]) {
  const { json } = await call(changeable, { cookie: owner.cookie, body: { kind, key, name, ...(kind === "test" ? { goal: "signup", pages: [`/${key}`] } : {}) } });
  await call(`${changeable}/${json.test.id}/start`, { cookie: owner.cookie, body: { updated_at: json.test.updated_at } });
}
const phone = async (rights) => {
  const { code } = (await call("/api/account/pairing", { cookie: owner.cookie, body: { rights } })).json;
  return (await call("/api/v1/pair", { body: { code, device: "Test phone" } })).json.data.token;
};
const info = {
  url: base,
  ownerToken: await token(owner.cookie, "tests"),
  viewerToken: await token(viewer.cookie, "tests"),
  formerToken: await token(former.cookie, "tests"),
  phoneToken: await phone(["tests"]),
  watchingToken: await phone(["recordings"]),
  lookingToken: await phone([]),
  websiteKey: (await call("/api/sites/demo-lumen/keys", { cookie: owner.cookie, body: { name: "tests" } })).json.key,
  ownerCookie: owner.cookie,
  // The same visits come out only for the same day: `ParityTests` compares with the demo as it was then.
  writtenAt,
};
if (run) {
  const data = join(folder, "team");
  mkdirSync(data);
  team = await launch(teamPort, data, { PROXY_AUTH_SECRET: teamSecret, PROXY_LOGIN_URL: `${base}/signin` });
  const res = await fetch(`${base}/team/api/sites`, { method: "POST", headers: { "content-type": "application/json", cookie: "team=olive" }, body: JSON.stringify({ domain: "team.example" }) });
  if (!res.ok) throw new Error(`/team: ${res.status} ${await res.text()}`);
}
writeFileSync(infoFile, JSON.stringify(info, null, 2));
console.log(`OpenRev is ready at ${base} (owner@example.com / test-password). Keys are in ${infoFile}`);

if (run) {
  const child = spawn(run, { shell: true, stdio: "inherit", env: { ...process.env, OPENREV_TEST_SERVER: infoFile } });
  child.on("exit", (code) => stop(code ?? 1));
}
