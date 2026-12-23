import type { Runtime } from "../src/server/context";
import type { Database, Statement } from "../src/server/db/types";
import { rollUp } from "../src/server/services/rollups";
import { getSite, type Site } from "../src/server/services/sites";
import { testRuntime } from "./helpers";

export const DAY = 86_400_000;
export const SITE = "rollup-site-0001";

/** Repeatable random numbers. */
export function randomFrom(seed: number) {
  return () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** A website with `days` days of visits before `end`: returning visitors, goals with properties, outbound clicks and payments. */
export async function fillSite(db: Database, opts: { end: number; days: number; timezone?: string; perDay?: number; seed?: number; site?: string }): Promise<Site> {
  const random = randomFrom(opts.seed ?? 1);
  const pick = <T>(list: readonly T[]) => list[Math.floor(random() ** 2 * list.length)];
  const id = opts.site ?? SITE;
  const start = opts.end - opts.days * DAY;
  await db.run("INSERT INTO sites (id, domain, name, timezone, currency, settings, created_at) VALUES (?, 'example.com', 'Example', ?, 'USD', ?, ?)", [
    id,
    opts.timezone ?? "UTC",
    JSON.stringify({ kpiGoal: "signup" }),
    start,
  ]);
  const statements: Statement[] = [];
  const insert = (table: string, row: Record<string, string | number | null>) =>
    statements.push({ sql: `INSERT INTO ${table} (${Object.keys(row).join(", ")}) VALUES (${Object.keys(row).map(() => "?").join(", ")})`, params: Object.values(row) });
  const visitors = new Map<string, { first: number; last: number; sessions: number; country: string; firstSession: string; touch: string; paid: boolean }>();
  const times = Array.from({ length: opts.days * (opts.perDay ?? 25) }, () => start + Math.floor(random() * (opts.days * DAY - 3_600_000))).sort((a, b) => a - b);
  times.forEach((ts, i) => {
    const known = [...visitors.keys()];
    const visitor = known.length && random() < 0.45 ? known[known.length - 1 - Math.floor(random() ** 3 * known.length)] : `${id}-visitor-${i}`;
    const isNew = !visitors.has(visitor);
    const v = visitors.get(visitor) ?? { first: ts, last: ts, sessions: 0, country: pick(["US", "SI", "DE", "FR"]), firstSession: "", touch: "", paid: false };
    visitors.set(visitor, v);
    const [source, domain, channel] = pick([["Direct", null, "Direct"], ["Google", "google.com", "Organic Search"], ["ChatGPT", "chatgpt.com", "AI"], ["X", "t.co", "Organic Social"], ["X", "x.com", "Organic Social"]] as const);
    const session = `${id}-session-${i}`;
    const pages = random() < 0.5 ? 1 : 2 + Math.floor(random() * 5);
    const goals = random() < 0.15 ? 1 : 0;
    let at = ts;
    let entry = "";
    let path = "";
    for (let p = 0; p < pages; p++) {
      path = pick(["/", "/pricing", "/blog", "/docs", "/about", `/post-${Math.floor(random() * 30)}`]);
      entry ||= path;
      insert("events", { id: `${session}-p${p}`, site_id: id, session_id: session, visitor_id: visitor, ts: at, type: "pageview", path, hostname: "example.com" });
      at += Math.floor(random() * 600_000);
    }
    if (goals)
      insert("events", {
        id: `${session}-goal`, site_id: id, session_id: session, visitor_id: visitor, ts: at, type: "goal", name: pick(["signup", "download"]), path, hostname: "example.com",
        props: random() < 0.7 ? JSON.stringify({ plan: pick(["free", "pro"]), step: String(Math.floor(random() * 3)) }) : null,
      });
    if (random() < 0.1) insert("events", { id: `${session}-out`, site_id: id, session_id: session, visitor_id: visitor, ts: at, type: "outbound", name: "https://example.org/", path, hostname: "example.com" });
    v.firstSession ||= session;
    if (channel !== "Direct" || !v.touch) v.touch = session;
    v.sessions++;
    v.last = ts;
    insert("sessions", {
      id: session, site_id: id, visitor_id: visitor, started_at: ts, last_seen_at: at, duration: at - ts, pageviews: pages, goals, is_new: isNew ? 1 : 0, entry_page: entry, exit_page: path,
      hostname: "example.com", referrer_domain: domain, source, channel, utm_campaign: random() < 0.2 ? "launch" : null, country: v.country, region: `R${i % 3}`, city: `City ${i % 5}`,
      browser: pick(["Chrome", "Safari"]), os: pick(["macOS", "iOS"]), device: pick(["desktop", "mobile"]),
    });
    if (random() < (v.paid ? 0.3 : 0.04)) {
      const amount = pick([900, 4900, 9900]);
      insert("payments", {
        id: `${session}-pay`, site_id: id, provider: "stripe", transaction_id: `${session}-pay`, type: v.paid ? (random() < 0.2 ? "refund" : "renewal") : "new", amount, currency: "USD",
        revenue: amount, revenue_currency: "USD", ts: at + 1000, visitor_id: visitor, first_session_id: v.firstSession, last_session_id: session, touch_session_id: v.touch,
        customer_id: `cus-${visitor}`, email: `${visitor}@example.net`, created_at: at + 1000,
      });
      v.paid = true;
    }
  });
  for (const [visitor, v] of visitors) {
    insert("visitors", { site_id: id, id: visitor, first_seen: v.first, last_seen: v.last, sessions: v.sessions, email: v.paid ? `${visitor}@example.net` : null });
  }
  for (let i = 0; i < statements.length; i += 500) await db.batch(statements.slice(i, i + 500));
  return (await getSite(db, id))!;
}

/** A runtime whose database counts as full, so every day that's over gets its totals. */
export async function fullRuntime(db: Database): Promise<Runtime> {
  const rt = await testRuntime({ ...db, size: async () => 1 });
  rt.config.rawMaxGb = 1e-9;
  return rt;
}

export async function rollUpAll(rt: Runtime, now: number): Promise<number> {
  return rollUp(rt, now, { days: 10_000, until: Infinity });
}
