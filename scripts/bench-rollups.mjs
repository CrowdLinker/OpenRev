/**
 * Fills a SQLite database with made-up visits, to see how OpenRev does on a big website.
 *
 *   node scripts/bench-rollups.mjs fill bench.db --pageviews 1000000 --months 12
 *   node scripts/bench-rollups.mjs roll bench.db     gives every day its totals (RAW_MAX_GB), and times it
 *   node scripts/bench-rollups.mjs compare bench.db  times 12-month reports on raw rows and on the totals, and compares them
 *                                                    (--days 30: reports over the last 30 days)
 *   node scripts/bench-rollups.mjs clear bench.db --max-gb 8 [--archive folder]
 *                                                    deletes raw rows until the database is that small, and compares the reports
 *   node scripts/bench-rollups.mjs live bench.db --max-gb 0.8 [--identified 30]
 *                                                    goes through the days of bench.db one by one in a new database, with the
 *                                                    jobs of each day, to see whether it stays that small: bench.db.live-0.8
 * With --identified, clear and live also give that many percent of the visitors a user ID, as a website with sign-in does.
 *
 * Visits, pages per visit, sources, countries, returning visitors, goals and payments follow rough real-world shapes: a
 * few pages and sources get most of the traffic, and most visitors come once. The same seed gives the same visits, with other IDs.
 */
import { randomFillSync } from "node:crypto";
import { existsSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { load } from "./bench-load.mjs";

const DAY = 86_400_000;
const [command, file, ...rest] = process.argv.slice(2);
const option = (name, fallback) => {
  const i = rest.indexOf(`--${name}`);
  if (i < 0) return fallback;
  const value = Number(rest[i + 1]);
  if (rest[i + 1] === undefined || rest[i + 1] === "" || !Number.isFinite(value)) throw new Error(`--${name} needs a number`);
  return value;
};

// Read before anything is written, so a mistake leaves no half-made file behind.
const perDay = option("pageviews", 1_000_000) / 30.4;
const days = Math.round(option("months", 12) * 30.4);
const end = option("end", Math.floor(Date.now() / DAY) * DAY);

let seed = option("seed", 42);
/** Mulberry32: small, fast and repeatable. */
function random() {
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
}
/** An index below `n`, where low ones are far more likely, as with the pages of a website. */
const skewed = (n, power = 3) => Math.floor(n * random() ** power);
const pick = (list, power) => list[skewed(list.length, power)];

const pool = Buffer.alloc(16 * 4096);
let used = pool.length;
/** As random as a UUID from a browser, which matters: random keys make every index write land on another page. */
function uuid() {
  if (used >= pool.length) {
    randomFillSync(pool);
    used = 0;
  }
  const hex = pool.toString("hex", used, (used += 16));
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-a${hex.slice(17, 20)}-${hex.slice(20)}`;
}

const words = ["guide", "pricing", "how-to", "analytics", "revenue", "growth", "launch", "checklist", "template", "report", "startup", "privacy", "channel", "funnel"];
const PAGES = ["/", "/pricing", "/features", "/blog", "/docs", "/signup", "/about", "/contact", "/changelog", "/login"].concat(
  Array.from({ length: 4000 }, (_, i) => `/blog/${words[i % 14]}-${words[(i * 5 + 3) % 14]}-for-${words[(i * 11 + 7) % 14]}-${i}`),
);
const SOURCES = [
  ["Direct", null, "Direct", 34],
  ["Google", "google.com", "Organic Search", 30],
  ["Bing", "bing.com", "Organic Search", 3],
  ["DuckDuckGo", "duckduckgo.com", "Organic Search", 2],
  ["X", "t.co", "Organic Social", 6],
  ["LinkedIn", "linkedin.com", "Organic Social", 4],
  ["Facebook", "facebook.com", "Paid Social", 5],
  ["ChatGPT", "chatgpt.com", "AI", 3],
  ["Newsletter", null, "Email", 4],
  ["Google Ads", "google.com", "Paid Search", 5],
  ...Array.from({ length: 80 }, (_, i) => [`partner-site-${i}.com`, `partner-site-${i}.com`, "Referral", 0.05]),
];
const SOURCE_SUM = SOURCES.reduce((sum, s) => sum + s[3], 0);
function source() {
  let at = random() * SOURCE_SUM;
  for (const s of SOURCES) if ((at -= s[3]) < 0) return s;
  return SOURCES[0];
}
const COUNTRIES = "US GB DE FR CA IN AU NL ES IT BR SE PL SI CH AT BE DK NO FI IE PT CZ JP KR MX AR ZA TR ID PH VN TH MY SG NZ GR HU RO BG HR RS UA IL AE SA EG NG KE CL CO PE".split(" ");
const BROWSERS = ["Chrome", "Safari", "Mobile Safari", "Edge", "Firefox", "Samsung Internet", "Opera"];
const SYSTEMS = ["Windows", "iOS", "macOS", "Android", "Linux"];
const GOALS = ["signup", "newsletter", "demo_request", "trial_started", "download"];
const HOURS = [2, 1, 1, 1, 1, 2, 3, 5, 7, 9, 10, 10, 9, 9, 10, 10, 9, 8, 7, 7, 6, 5, 4, 3];
const HOURS_SUM = HOURS.reduce((a, b) => a + b);
function timeOfDay() {
  let at = random() * HOURS_SUM;
  for (let h = 0; h < 24; h++) if ((at -= HOURS[h]) < 0) return Math.floor((h + random()) * 3_600_000);
  return 0;
}

/** Visitors who get a user ID with --identified: that share of the random IDs. */
const identified = () => `id < '${Math.round((option("identified", 0) / 100) * 65536).toString(16).padStart(4, "0")}'`;

async function fill() {
  if (existsSync(file)) throw new Error(`${file} exists already`);
  const { nodeSqliteDatabase, migrate } = await load();
  const adapter = await nodeSqliteDatabase(file);
  await migrate(adapter);
  await adapter.close();

  const site = "benchsite0000001";
  const db = new DatabaseSync(file);
  // Nothing here has to survive a power cut.
  db.exec("PRAGMA journal_mode = OFF; PRAGMA synchronous = OFF; PRAGMA cache_size = -2000000");
  db.prepare("INSERT INTO sites (id, domain, name, timezone, currency, settings, created_at) VALUES (?, 'example.com', 'Bench', 'Europe/Ljubljana', 'EUR', '{\"kpiGoal\":\"signup\"}', ?)").run(site, end - days * DAY);
  const session = db.prepare(`INSERT INTO sessions (id, site_id, visitor_id, started_at, last_seen_at, duration, pageviews, goals, is_new, entry_page, exit_page, hostname,
    referrer, referrer_domain, source, channel, utm_source, utm_medium, utm_campaign, country, region, city, latitude, longitude, browser, browser_version, os, os_version, device, language)
    VALUES (${Array(30).fill("?").join(",")})`);
  const event = db.prepare("INSERT INTO events (id, site_id, session_id, visitor_id, ts, type, name, path, hostname, props) VALUES (?,?,?,?,?,?,?,?,'example.com',?)");
  const visitorRow = db.prepare("INSERT INTO visitors (site_id, id, first_seen, last_seen, sessions, user_id, email) VALUES (?,?,?,?,1,?,?) ON CONFLICT (site_id, id) DO UPDATE SET last_seen = excluded.last_seen, sessions = visitors.sessions + 1");
  const payment = db.prepare(`INSERT INTO payments (id, site_id, provider, transaction_id, type, amount, currency, revenue, revenue_currency, ts, visitor_id, first_session_id, last_session_id, touch_session_id, customer_id, email, created_at)
    VALUES (?,?,'stripe',?,?,?,'EUR',?,'EUR',?,?,?,?,?,?,?,?)`);

  /** Visitors who may come back, newest last. Older ones drop out, so most return within days and a few after months. */
  const known = [];
  let pageviews = 0;
  let visits = 0;
  for (let d = 0; d < days; d++) {
    const start = end - (days - d) * DAY;
    const weekday = new Date(start).getUTCDay();
    const target = perDay * (weekday === 0 || weekday === 6 ? 0.7 : 1.12);
    db.exec("BEGIN");
    for (let views = 0; views < target; ) {
      const back = known.length && random() < 0.38;
      const at = back ? known.length - 1 - skewed(known.length, 4) : -1;
      const now = start + timeOfDay();
      let v = back ? known[at] : null;
      if (v && v.last + 1_800_000 > now) v = null;
      const isNew = !v;
      const [name, domain, channel] = source();
      if (!v) {
        const country = pick(COUNTRIES, 2.2);
        const city = skewed(80, 2);
        v = { id: uuid(), last: 0, first: "", touch: "", country, region: `${country}-${city % 12}`, city: `${country} City ${city}`, browser: pick(BROWSERS, 2), os: pick(SYSTEMS, 1.3), device: random() < 0.55 ? "desktop" : random() < 0.95 ? "mobile" : "tablet", paid: null, seen: 0 };
        known.push(v);
      }
      v.seen++;
      const id = uuid();
      const count = random() < 0.52 ? 1 : 2 + skewed(12, 2.5);
      const goals = random() < 0.03 ? 1 : 0;
      const campaign = channel.startsWith("Paid") || channel === "Email" ? `campaign-${Math.floor(d / 14)}-${skewed(6)}` : null;
      let ts = now;
      let entry = "";
      let path = "";
      for (let i = 0; i < count; i++) {
        path = pick(PAGES, 5);
        entry ||= path;
        event.run(uuid(), site, id, v.id, ts, "pageview", null, path, null);
        if (i < count - 1) ts += 5_000 + Math.floor(random() * 90_000);
      }
      if (goals) event.run(uuid(), site, id, v.id, ts, "goal", pick(GOALS, 1.5), path, random() < 0.5 ? `{"plan":"${random() < 0.7 ? "starter" : "growth"}"}` : null);
      if (random() < 0.04) event.run(uuid(), site, id, v.id, ts, "outbound", `https://example.org/${skewed(200)}`, path, null);
      v.first ||= id;
      if (channel !== "Direct" || !v.touch) v.touch = id;
      v.last = ts;
      const pays = v.paid ? random() < 0.3 : random() < 0.006;
      const email = pays ? `${v.id.slice(0, 13)}@example.net` : null;
      session.run(id, site, v.id, now, ts + 8_000, (ts - now) + Math.floor(random() * 30_000), count, goals, isNew ? 1 : 0, entry, path, "example.com",
        domain ? `https://${domain}/` : null, domain, name, channel, campaign ? name.toLowerCase() : null, campaign ? "cpc" : null, campaign,
        v.country, v.region, v.city, 46.05, 14.5, v.browser, "142.0", v.os, "15", v.device, "en-US");
      visitorRow.run(site, v.id, now, now, pays ? email : null, email);
      if (pays) {
        const amount = [900, 1900, 2900, 4900, 9900][skewed(5, 1.5)];
        const pid = uuid();
        payment.run(pid, site, `pi_${pid.slice(0, 18)}`, v.paid ? "renewal" : "new", amount, amount, ts + 1000, v.id, v.first, id, v.touch, `cus_${v.id.slice(0, 13)}`, email, ts + 1000);
        v.paid = true;
      }
      views += count;
      visits++;
    }
    pageviews += target;
    if (known.length > 400_000) known.splice(0, known.length - 400_000);
    db.exec("COMMIT");
    if (d % 30 === 29) console.log(`${d + 1} days, ${(pageviews / 1e6).toFixed(1)} million pageviews, ${(visits / 1e6).toFixed(1)} million visits`);
  }
  db.exec("PRAGMA journal_mode = WAL");
  db.close();
}

/** Gives every day its totals, as the scheduled job does, and says how long that took and how much room they need. */
async function roll() {
  const { nodeSqliteDatabase, migrate, rollUp } = await load();
  const db = await nodeSqliteDatabase(file);
  await migrate(db);
  const before = await db.size();
  const rt = { db, config: { rawMaxGb: 1e-9 } };
  const times = [];
  for (;;) {
    const t = performance.now();
    if (!(await rollUp(rt, Date.now(), { days: 1, until: Infinity }))) break;
    times.push(performance.now() - t);
    if (times.length % 30 === 0) console.log(`${times.length} days, the last one in ${Math.round(times[times.length - 1])} ms`);
  }
  const total = times.reduce((a, b) => a + b, 0);
  const rows = await db.first("SELECT (SELECT COUNT(*) FROM rollup_stats) AS stats, (SELECT COUNT(*) FROM rollup_hours) AS hours, (SELECT COUNT(*) FROM rollup_days) AS days");
  console.log(`${times.length} days in ${(total / 1000).toFixed(1)} s, the slowest in ${Math.round(Math.max(0, ...times))} ms`);
  console.log(`Rows: ${rows.stats} stats, ${rows.hours} hours, ${rows.days} days. Size: ${mb(before)} before, ${mb((await db.size()) - before)} more now`);
  await db.close();
}

/** The reports of the dashboard over the last 12 months, once from the raw rows and once from the daily totals. */
async function compare() {
  const { nodeSqliteDatabase, stats, getSite, buildStatsQuery } = await load();
  const db = await nodeSqliteDatabase(file);
  const { id } = await db.first("SELECT id FROM sites LIMIT 1");
  const site = await getSite(db, id);
  if (!site.rolled_until) throw new Error("Run roll first");
  // The last two days have no totals yet, as on a website that is in use.
  const last = site.rolled_until + (option("days", 0) ? DAY : 0);
  const end = new Date(last).toISOString().slice(0, 10);
  const start = new Date(last - (option("days", 365) - 1) * DAY).toISOString().slice(0, 10);
  const sources = { raw: { ...site, rolled_until: undefined, raw_from: undefined }, totals: option("days", 0) ? { ...site, raw_days: 2 } : site };
  const reports = {
    overview: (q) => stats.overview(db, q, false),
    chart: (q) => stats.timeseries(db, q),
    ...Object.fromEntries(["source", "page", "entry_page", "city", "country", "goal"].map((dim) => [`breakdown ${dim}`, (q) => stats.breakdown(db, q, dim, { limit: 100 })])),
  };
  const worst = {};
  for (const [name, run] of Object.entries(reports)) {
    const out = {};
    const ms = {};
    for (const [source, from] of Object.entries(sources)) {
      const q = await buildStatsQuery(db, from, { from: start, to: end }, { revenue: true });
      const t = performance.now();
      out[source] = await run(q);
      ms[source] = Math.round(performance.now() - t);
    }
    const flat = (r) => (Array.isArray(r) ? r.map((x) => [`${x.date ?? `${x.value}|${name === "breakdown city" ? x.meta : ""}`}`, x]) : [["", r.current]]);
    const other = new Map(flat(out.totals));
    let different = 0;
    let off = 0;
    for (const [key, a] of flat(out.raw)) {
      const b = other.get(key);
      // A value near the end of a top 100 by visitors can be just outside the other one.
      if (!b) continue;
      if (["sessions", "pageviews", "completions", "revenue", "payments", "customers"].some((k) => a[k] !== undefined && a[k] !== b[k])) different++;
      if (a.visitors > 1000) off = Math.max(off, Math.abs(b.visitors / a.visitors - 1));
    }
    worst[name] = off;
    console.log(`${name.padEnd(22)} raw ${String(ms.raw).padStart(6)} ms, totals ${String(ms.totals).padStart(5)} ms. Rows with other totals: ${different}. Visitors at most ${(off * 100).toFixed(1)}% off`);
  }
  await db.close();
}

/** Lets raw rows go as the scheduled job does, and compares the 12-month reports before and after. */
async function clear() {
  const { nodeSqliteDatabase, migrate, stats, getSite, buildStatsQuery, makeRoom, folderArchive } = await load();
  const db = await nodeSqliteDatabase(file);
  await migrate(db);
  const { id } = await db.first("SELECT id FROM sites LIMIT 1");
  const { rolled_until: end } = await getSite(db, id);
  if (!end) throw new Error("Run roll first");
  if (option("identified", 0)) await db.run(`UPDATE visitors SET user_id = 'user_' || substr(id, 1, 18) WHERE user_id IS NULL AND ${identified()}`);
  const day = (t) => new Date(t).toISOString().slice(0, 10);
  const reports = async () => {
    const q = await buildStatsQuery(db, await getSite(db, id), { from: day(end - 364 * DAY), to: day(end) }, { revenue: true });
    const out = {};
    for (const [name, run] of Object.entries({
      overview: () => stats.overview(db, q, false),
      chart: () => stats.timeseries(db, q),
      ...Object.fromEntries(["source", "channel", "page", "entry_page", "city", "country", "goal"].map((dim) => [dim, () => stats.breakdown(db, q, dim, { limit: 100 })])),
    })) {
      const t = performance.now();
      const result = await run();
      out[name] = { ms: Math.round(performance.now() - t), json: JSON.stringify(result.current ?? result) };
    }
    return out;
  };
  const rows = () => db.first("SELECT (SELECT COUNT(*) FROM events) AS events, (SELECT COUNT(*) FROM sessions) AS sessions, (SELECT COUNT(*) FROM visitors) AS visitors");
  const [before, size, had] = [await reports(), await db.size(), await rows()];
  const rt = { db, config: { rawMaxGb: option("max-gb", 8) }, archive: rest.includes("--archive") ? folderArchive(rest[rest.indexOf("--archive") + 1]) : undefined };
  // The job runs every minute; here, one run follows the other.
  let days = 0;
  let slowest = 0;
  const began = performance.now();
  for (let idle = 0; idle < 2; ) {
    const t = performance.now();
    const { marked, cleared } = await makeRoom(rt, Date.now() + 3 * DAY);
    slowest = Math.max(slowest, performance.now() - t);
    days += cleared;
    const { raw_from: from } = await getSite(db, id);
    const open = await db.first("SELECT 1 FROM rollup_days WHERE cleared_at IS NULL AND ts_end <= ?", [from ?? 0]);
    idle = marked || cleared || open ? 0 : idle + 1;
    if (cleared && days % 10 < cleared) console.log(`${days} days, ${mb(await db.size())}, ${((performance.now() - began) / 1000 / days).toFixed(1)} s a day`);
  }
  const has = await rows();
  console.log(`${days} days in ${((performance.now() - began) / 1000).toFixed(0)} s, the longest run ${(slowest / 1000).toFixed(1)} s`);
  console.log(`Size: ${mb(size)} before, ${mb(await db.size())} now. Raw rows from ${day((await getSite(db, id)).raw_from ?? 0)}`);
  for (const table of Object.keys(had)) console.log(`${table}: ${had[table]} before, ${has[table]} now`);
  const after = await reports();
  for (const name of Object.keys(before)) console.log(`${name.padEnd(12)} ${before[name].json === after[name].json ? "the same" : "DIFFERENT"}, ${before[name].ms} ms before, ${after[name].ms} ms now`);
  await db.close();
}

/** Copies a database into a new one day by day, and runs the jobs after each day as an instance with RAW_MAX_GB does. */
async function live() {
  const { nodeSqliteDatabase, migrate, getSite, makeRoom, rollUp } = await load();
  const max = option("max-gb", 8);
  const share = option("identified", 0);
  const out = `${file}.live-${max}${share ? `-${share}` : ""}`;
  if (existsSync(out)) throw new Error(`${out} exists already`);
  const db = await nodeSqliteDatabase(out);
  await migrate(db);
  await db.exec(`PRAGMA synchronous = OFF; ATTACH '${file.replaceAll("'", "''")}' AS source`);
  const columns = async (table) => (await db.all(`SELECT name FROM pragma_table_info('${table}', 'source')`)).map((c) => c.name).join(", ");
  const names = {};
  for (const table of ["sites", "events", "sessions", "payments"]) names[table] = await columns(table);
  const { id, first, last } = await db.first("SELECT id, (SELECT MIN(started_at) FROM source.sessions) AS first, (SELECT MAX(started_at) FROM source.sessions) AS last FROM source.sites");
  await db.run(`INSERT INTO sites (${names.sites}) SELECT ${names.sites} FROM source.sites`);
  await db.run("UPDATE sites SET rolled_until = NULL, raw_from = NULL");
  const rt = { db, config: { rawMaxGb: max } };
  let raw = 0;
  let n = 0;
  for (let start = Math.floor(first / DAY) * DAY; start <= last; start += DAY) {
    const day = [id, start, start + DAY];
    await db.batch([
      { sql: `INSERT INTO events (${names.events}) SELECT ${names.events} FROM source.events WHERE site_id = ? AND ts >= ? AND ts < ?`, params: day },
      { sql: `INSERT INTO sessions (${names.sessions}) SELECT ${names.sessions} FROM source.sessions WHERE site_id = ? AND started_at >= ? AND started_at < ?`, params: day },
      { sql: `INSERT INTO payments (${names.payments}) SELECT ${names.payments} FROM source.payments WHERE site_id = ? AND ts >= ? AND ts < ?`, params: day },
      {
        sql: `INSERT INTO visitors (site_id, id, first_seen, last_seen, sessions)
              SELECT site_id, visitor_id, MIN(started_at), MAX(started_at), COUNT(*) FROM source.sessions WHERE site_id = ? AND started_at >= ? AND started_at < ? GROUP BY site_id, visitor_id
              ON CONFLICT (site_id, id) DO UPDATE SET last_seen = excluded.last_seen, sessions = visitors.sessions + excluded.sessions`,
        params: day,
      },
      ...(share ? [{ sql: `UPDATE visitors SET user_id = 'user_' || substr(id, 1, 18) WHERE site_id = ? AND last_seen >= ? AND last_seen < ? AND user_id IS NULL AND ${identified()}`, params: day }] : []),
      { sql: "UPDATE visitors SET email = 'a@example.net' WHERE site_id = ? AND id IN (SELECT visitor_id FROM payments WHERE ts >= ? AND ts < ?)", params: day },
    ]);
    const now = start + DAY + 3_600_000;
    while (await rollUp(rt, now));
    for (;;) {
      const { marked, cleared } = await makeRoom(rt, now);
      const open = await db.first("SELECT 1 FROM rollup_days d JOIN sites s ON s.id = d.site_id WHERE d.cleared_at IS NULL AND d.ts_end <= s.raw_from");
      if (!marked && !cleared && !open) break;
    }
    if (++n % 61 === 0 || start + DAY > last) {
      const from = (await getSite(db, id)).raw_from;
      const kept = from ? await db.first("SELECT (SELECT COUNT(*) FROM events WHERE ts < ?) AS events, (SELECT COUNT(*) FROM sessions WHERE started_at < ?) AS sessions, (SELECT COUNT(*) FROM visitors WHERE last_seen < ?) AS visitors", [from, from, from]) : { events: 0, sessions: 0, visitors: 0 };
      raw = from ? Math.round((now - from) / DAY) : n;
      console.log(`Day ${String(n).padStart(4)}: ${mb(await db.size())}, raw rows of the last ${raw} days, and ${kept.events} events, ${kept.sessions} visits, ${kept.visitors} visitors from before`);
    }
  }
  await db.close();
}

const mb = (bytes) => `${(bytes / 1e6).toFixed(1)} MB`;

const commands = { fill, roll, compare, clear, live };
if (!file || !commands[command]) {
  console.log(`Usage: node scripts/bench-rollups.mjs <${Object.keys(commands).join("|")}> <file.db> [--pageviews 1000000] [--months 12] [--max-gb 8]`);
  process.exit(1);
}
await commands[command]();
