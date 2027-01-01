// A real OpenRev for the app's tests: builds nothing, starts dist/server/node.js on a new database, fills it with the
// demo's visits and payments (OpenRevKit's openrev-demo-data), and writes what tests need to know to a file.
//
//   npm run build && node apps/ios/scripts/test-server.mjs            # stays up until Ctrl+C
//   node apps/ios/scripts/test-server.mjs --run "swift test"          # runs a command against it, then stops
//   node apps/ios/scripts/test-server.mjs --days 75                   # only the visits of the last 75 days: a small database
//
// It listens on one port:
//   /             OpenRev
//   /workspace    the same OpenRev under a path, as behind a reverse proxy
//   /slow         the same, answering after 4 seconds
// and with --run also
//   /team         another OpenRev, whose people sign in through a proxy in front of it (docs/self-hosting/proxy-sign-in.md)
//   /gone         nothing any more: "Not found" to everything
import { spawn, spawnSync } from "node:child_process";
import { createHmac } from "node:crypto";
import { createReadStream, existsSync, mkdirSync, openSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import { dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, "../../..");
const kit = resolve(here, "../OpenRevKit");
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
const swift = process.env.SWIFT ?? "swift";
const exported = spawnSync(swift, ["run", "-c", "release", "--package-path", kit, "openrev-demo-data", String(3 * 3600)], {
  stdio: ["ignore", openSync(rowsFile, "w"), "inherit"],
  // Inside `xcodebuild` or `swift test`, the parent's build settings would leak in.
  env: { ...process.env, SDKROOT: undefined },
});
if (exported.status !== 0) {
  console.error(exported.error ? `Couldn't run ${swift}: ${exported.error.message}. Set SWIFT to where it is.` : "Couldn't write the demo data.");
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
// A goal with a colon in its name, which addresses have to escape.
insert({ table: "sessions", row: { id: "named", site_id: "test-huge", visitor_id: "named", started_at: now, last_seen_at: now, channel: "Direct", goals: 1 } });
insert({
  table: "events",
  row: { id: "named", site_id: "test-huge", session_id: "named", visitor_id: "named", ts: now, type: "goal", name: "trial:pro", props: JSON.stringify({ plan: "pro" }) },
});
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
// Someone who was taken out of their only website.
const left = await call("/api/sites/demo-lumen/invites", { cookie: owner.cookie, body: { email: "former@example.com", role: "viewer" } });
const former = await call("/api/auth/signup", {
  body: { email: "former@example.com", password: "test-password", name: "Fay Former", invite: new URL(left.json.url).pathname.split("/").pop() },
});
db.prepare("DELETE FROM site_members WHERE user_id = (SELECT id FROM users WHERE email = 'former@example.com')").run();
const token = async (cookie, name) => (await call("/api/account/tokens", { cookie, body: { name } })).json.key;
const info = {
  url: base,
  ownerToken: await token(owner.cookie, "tests"),
  viewerToken: await token(viewer.cookie, "tests"),
  formerToken: await token(former.cookie, "tests"),
  websiteKey: (await call("/api/sites/demo-lumen/keys", { cookie: owner.cookie, body: { name: "tests" } })).json.key,
  ownerCookie: owner.cookie,
  // The same visits come out only for the same day: `ServerTests` compares with the demo as it was then.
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
