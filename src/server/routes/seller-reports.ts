import { Hono, type Context } from "hono";
import { getPeerIp, publicUrl, type AppEnv } from "../context";
import type { Database } from "../db/types";
import { hashPassword, sha256Hex, verifyPassword } from "../lib/crypto";
import { randomId, uuid } from "../lib/ids";
import { RateLimiter } from "../lib/rate-limit";
import { REVENUE_HIDDEN } from "../lib/revenue";
import { REPORT_SECTIONS, type ReportSection } from "../lib/seller-report";
import { formatLocalDate } from "../lib/time";
import type { IntegrationRow } from "../services/integrations";
import { buildReport, periodRange, ReportError, type ReportPeriod } from "../services/seller-report";
import { checkPage, countNotFound, newCheck, type CheckState } from "../services/seller-report-check";
import { fail, readJson, requireUser, siteForUser } from "./helpers";

interface ReportRow {
  id: string;
  site_id: string;
  token: string;
  month_from: string;
  month_to: string;
  sections: string;
  checks: string;
  data: string | null;
  fingerprint: string | null;
  made_at: number | null;
  shared: number;
  password_hash: string | null;
  expires_at: number | null;
  opens: number;
  last_opened_at: number | null;
  created_at: number;
}
type Checks = Record<string, CheckState>;

const MAX_MONTHS = 120;
/** Reports per website. Each holds its data, so they don't pile up without end. */
const MAX_REPORTS = 50;
const MIN_PASSWORD = 8;

/** Everything but the data, which is sent on its own. */
const LIST = "id, site_id, token, month_from, month_to, sections, checks, fingerprint, made_at, shared, password_hash, expires_at, opens, last_opened_at, created_at";

function publicRow(row: Omit<ReportRow, "data">, base: string) {
  const checks = JSON.parse(row.checks) as Checks;
  return {
    id: row.id,
    from: row.month_from,
    to: row.month_to,
    sections: JSON.parse(row.sections) as ReportSection[],
    checks: Object.entries(checks).map(([id, { cursor: _cursor, started: _started, settings: _settings, seen: _seen, ...c }]) => ({ id, ...c })),
    fingerprint: row.fingerprint,
    made_at: row.made_at === null ? null : Number(row.made_at),
    shared: !!Number(row.shared),
    has_password: !!row.password_hash,
    expires_at: row.expires_at === null ? null : Number(row.expires_at),
    opens: Number(row.opens),
    last_opened_at: row.last_opened_at === null ? null : Number(row.last_opened_at),
    created_at: Number(row.created_at),
    // The fingerprint travels in the link, after the #, so a buyer who keeps the link can tell if the data changed.
    url: row.fingerprint ? `${base}/report/${row.token}#${row.fingerprint}` : null,
  };
}

const validMonth = (v: unknown): v is string => typeof v === "string" && /^(19|20)\d{2}-(0[1-9]|1[0-2])$/.test(v);
const monthsBetween = (a: string, b: string) => (Number(b.slice(0, 4)) - Number(a.slice(0, 4))) * 12 + Number(b.slice(5)) - Number(a.slice(5)) + 1;

/** Making, sharing and switching off seller's reports. For admins who see revenue: a report publishes it. */
export function sellerReportRoutes() {
  const app = new Hono<AppEnv>();

  const access = async (c: Context<AppEnv>) => {
    const { site, canSeeRevenue } = await siteForUser(c, c.req.param("siteId")!, "admin");
    if (!canSeeRevenue) fail(403, REVENUE_HIDDEN);
    return site;
  };
  const load = async (db: Database, siteId: string, id: string) => {
    const row = await db.first<ReportRow>("SELECT * FROM seller_reports WHERE id = ? AND site_id = ?", [id, siteId]);
    if (!row) fail(404, "Report not found");
    return row;
  };
  const periodOf = (row: ReportRow): ReportPeriod => ({ from: row.month_from, to: row.month_to });

  app.get("/", async (c) => {
    const site = await access(c);
    const rows = await c.get("rt").db.all<ReportRow>(`SELECT ${LIST} FROM seller_reports WHERE site_id = ? AND data IS NOT NULL ORDER BY created_at DESC`, [site.id]);
    return c.json({ reports: rows.map((r) => publicRow(r, publicUrl(c))) });
  });

  /** Starts a report: its period, its parts, and which providers can be asked about the payments. */
  app.post("/", async (c) => {
    const site = await access(c);
    const rt = c.get("rt");
    const body = await readJson(c);
    if (!validMonth(body.from) || !validMonth(body.to)) fail(400, "`from` and `to` must be months like 2026-01");
    const count = monthsBetween(body.from, body.to);
    if (count < 1) fail(400, "The first month must not be after the last one");
    if (count > MAX_MONTHS) fail(400, `A report covers up to ${MAX_MONTHS} months`);
    const now = Date.now();
    if (periodRange(site.timezone, { from: body.from, to: body.to }, now).from >= now || body.to > formatLocalDate(site.timezone, now).slice(0, 7)) fail(400, "The period can't be in the future");
    const picked = body.sections === undefined ? REPORT_SECTIONS : Array.isArray(body.sections) ? body.sections : [];
    const sections = REPORT_SECTIONS.filter((s) => (picked as unknown[]).includes(s));
    // Ones that were started and never finished make room first.
    await rt.db.run("DELETE FROM seller_reports WHERE site_id = ? AND data IS NULL AND created_at < ?", [site.id, now - 86_400_000]);
    const n = await rt.db.first<{ n: number }>("SELECT COUNT(*) AS n FROM seller_reports WHERE site_id = ?", [site.id]);
    if (Number(n?.n) >= MAX_REPORTS) fail(409, `A website can keep ${MAX_REPORTS} reports. Delete one you no longer need.`);

    const integrations = await rt.db.all<IntegrationRow>("SELECT * FROM integrations WHERE site_id = ? ORDER BY created_at", [site.id]);
    const checks: Checks = {};
    for (const i of integrations) checks[i.id] = await newCheck(rt, i);
    const id = uuid();
    await rt.db.run(
      "INSERT INTO seller_reports (id, site_id, token, month_from, month_to, sections, checks, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
      [id, site.id, randomId(32), body.from, body.to, JSON.stringify(sections), JSON.stringify(checks), requireUser(c).id, now],
    );
    return c.json({ report: publicRow(await load(rt.db, site.id, id), publicUrl(c)) }, 201);
  });

  /** Reads one page at a provider and marks the payments it finds. The dashboard asks again until the check is done. */
  app.post("/:id/checks/:integrationId", async (c) => {
    const site = await access(c);
    const rt = c.get("rt");
    const row = await load(rt.db, site.id, c.req.param("id"));
    if (row.data) fail(409, "This report is finished. Make a new one to check again.");
    const integration = await rt.db.first<IntegrationRow>("SELECT * FROM integrations WHERE id = ? AND site_id = ?", [c.req.param("integrationId"), site.id]);
    const checks = JSON.parse(row.checks) as Checks;
    const state = checks[c.req.param("integrationId")];
    if (!integration || !state) fail(404, "Integration not found");
    if (state.done) return c.json({ check: { ...state, cursor: undefined, settings: undefined, seen: undefined } });
    const { from, to } = periodRange(site.timezone, periodOf(row), Date.now());
    let next: CheckState;
    try {
      next = await checkPage(rt, site, integration, state, from, to);
    } catch (err) {
      fail(400, err instanceof Error ? err.message : String(err));
    }
    checks[integration.id] = next;
    if (next.done) await countNotFound(rt.db, site.id, checks, integration.id, from, to);
    // Only if nobody read a page meanwhile: a page counted twice would report payments as missing twice.
    const saved = await rt.db.run("UPDATE seller_reports SET checks = ? WHERE id = ? AND checks = ? AND data IS NULL", [
      JSON.stringify(checks),
      row.id,
      row.checks,
    ]);
    if (!saved.changes) fail(409, "This check is already running in another window.");
    return c.json({ check: { ...next, cursor: undefined, settings: undefined, seen: undefined } });
  });

  /** Adds everything up and freezes it. Nothing is shared yet: the owner first sees what the buyer will see. */
  app.post("/:id/freeze", async (c) => {
    const site = await access(c);
    const rt = c.get("rt");
    const row = await load(rt.db, site.id, c.req.param("id"));
    if (row.data) fail(409, "This report is already made. It can't change; make a new one instead.");
    const now = Date.now();
    const checks = Object.values(JSON.parse(row.checks) as Checks);
    // "Found again when the report was made" has to be true.
    if (checks.some((k) => k.started && k.started < now - 86_400_000)) fail(409, "The providers were asked more than a day ago. Start a new report.");
    let data: string;
    try {
      const report = await buildReport(rt, site, periodOf(row), JSON.parse(row.sections), checks, now);
      data = JSON.stringify(report, null, 1);
    } catch (err) {
      if (err instanceof ReportError) fail(422, err.message);
      throw err;
    }
    const saved = await rt.db.run("UPDATE seller_reports SET data = ?, fingerprint = ?, made_at = ? WHERE id = ? AND data IS NULL", [data, await sha256Hex(data), now, row.id]);
    if (!saved.changes) fail(409, "This report was just made in another window.");
    return c.json({ report: publicRow(await load(rt.db, site.id, row.id), publicUrl(c)) });
  });

  /** The report as the buyer gets it. Doesn't count as an opening. */
  app.get("/:id", async (c) => {
    const site = await access(c);
    const row = await load(c.get("rt").db, site.id, c.req.param("id"));
    return c.json({ report: publicRow(row, publicUrl(c)), data: row.data });
  });

  app.patch("/:id", async (c) => {
    const site = await access(c);
    const db = c.get("rt").db;
    const row = await load(db, site.id, c.req.param("id"));
    if (!row.data) fail(409, "This report isn't made yet");
    const body = await readJson(c);
    // Only what was sent, so that two changes at once can't undo each other.
    const next: Partial<Pick<ReportRow, "shared" | "password_hash" | "expires_at">> = {};
    if (body.shared !== undefined) next.shared = body.shared === true ? 1 : 0;
    if (body.expires_at !== undefined) {
      if (body.expires_at !== null && !(typeof body.expires_at === "number" && Number.isSafeInteger(body.expires_at) && body.expires_at > Date.now())) fail(400, "The end date must be in the future");
      next.expires_at = body.expires_at as number | null;
    }
    if (body.password !== undefined) {
      if (body.password !== null && (typeof body.password !== "string" || body.password.length < MIN_PASSWORD || body.password.length > 200)) fail(400, `The password needs at least ${MIN_PASSWORD} characters`);
      next.password_hash = body.password === null ? null : await hashPassword(body.password as string);
    }
    const columns = Object.keys(next);
    if (columns.length) await db.run(`UPDATE seller_reports SET ${columns.map((k) => `${k} = ?`).join(", ")} WHERE id = ?`, [...Object.values(next), row.id]);
    return c.json({ report: publicRow(await load(db, site.id, row.id), publicUrl(c)) });
  });

  app.delete("/:id", async (c) => {
    const site = await access(c);
    await c.get("rt").db.run("DELETE FROM seller_reports WHERE id = ? AND site_id = ?", [c.req.param("id"), site.id]);
    return c.json({ ok: true });
  });

  return app;
}

const WINDOW = 15 * 60_000;
const TRIES_PER_ADDRESS = 10;
const TRIES_PER_REPORT = 60;
const tries = new RateLimiter(WINDOW);
/** One answer for a link that never existed, was switched off, or ended: it tells nobody which. */
const CLOSED = "This report isn't open. The link may have ended or been switched off. Ask the person who sent it.";

/**
 * What the link opens: POST /api/report/:token. A POST, so that link previews and prefetching don't count as openings
 * and a password never ends up in an address. No cookie is read or set, and nothing about the reader is kept.
 */
export async function openReport(c: Context<AppEnv>) {
  const db = c.get("rt").db;
  const token = c.req.param("token") ?? "";
  const row = /^[a-z0-9]{32}$/.test(token) ? await db.first<ReportRow>("SELECT * FROM seller_reports WHERE token = ?", [token]) : null;
  if (!row?.data || !Number(row.shared) || (row.expires_at !== null && Number(row.expires_at) <= Date.now())) return c.json({ error: CLOSED }, 404);
  if (row.password_hash) {
    const { password } = await readJson(c);
    if (typeof password !== "string" || !password) return c.json({ error: "This report needs a password", password: true }, 403);
    const keys: [string, number][] = [[`${row.id} ${getPeerIp(c)}`, TRIES_PER_ADDRESS], [row.id, TRIES_PER_REPORT]];
    if (keys.some(([key, max]) => tries.limited(key, max))) return c.json({ error: "Too many tries. Wait 15 minutes.", password: true }, 429);
    // Counted before the check, so tries sent at once can't all pass the limit.
    for (const [key] of keys) tries.record(key);
    if (password.length > 200 || !(await verifyPassword(password, row.password_hash))) return c.json({ error: "Wrong password", password: true }, 403);
    for (const [key] of keys) tries.release(key);
  }
  await db.run("UPDATE seller_reports SET opens = opens + 1, last_opened_at = ? WHERE id = ?", [Date.now(), row.id]);
  return c.json({ data: row.data, fingerprint: row.fingerprint });
}
