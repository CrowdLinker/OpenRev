/**
 * Node.js entry point (also used by the Docker image).
 *
 *   DATABASE_URL=./data/openrev.db   (SQLite file, default)  or  postgres://user:pass@host/db
 *   PORT=3000
 *
 * See docs/self-hosting/configuration.md for every option.
 */
import { serve } from "@hono/node-server";
import { createWriteStream, existsSync, readFileSync, renameSync, statSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { dirname, join, resolve, sep } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { fileURLToPath } from "node:url";
import { createGunzip } from "node:zlib";
import { createApp } from "../server/app";
import { VERSION, type Runtime } from "../server/context";
import { migrate } from "../server/db/migrations";
import { nodeSqliteDatabase } from "../server/db/sqlite-node";
import { postgresDatabase, statementTimeoutFromEnv } from "../server/db/postgres";
import type { Database } from "../server/db/types";
import { basePathConfigFromEnv, basePathProblem } from "../server/lib/base-path";
import { demoPageFromEnv, demoPageProblems } from "../server/lib/demo-page";
import { adsConfigFromEnv } from "../server/lib/ad-ids";
import { googleOAuthConfigFromEnv } from "../server/lib/google";
import { proxyAuthConfigFromEnv, proxyAuthEnabled, proxyHeaderName, reportProxyAuthProblems } from "../server/lib/proxy-auth";
import type { GeoInfo } from "../server/lib/geo";
import { smtpConfigFromEnv, smtpProblem } from "../server/services/email";
import { replayStorage } from "../server/services/replay";
import { rawMaxGbFromEnv } from "../server/services/rollups";
import { runScheduled } from "../server/services/scheduler";
import { folderArchive } from "./archive-node";
import { folderStore } from "./folder-store";
import { connectNodeSocket } from "./node-socket";
import { staticFiles } from "./node-static";
import { openPage } from "./public-get";
import { getPublic, postPublic } from "./public-post";

const env = process.env;
const here = dirname(fileURLToPath(import.meta.url));
const DATA_DIR = resolve(env.DATA_DIR || "./data");

function log(...args: unknown[]) {
  console.log("[openrev]", ...args);
}

async function openDatabase(): Promise<Database> {
  const url = env.DATABASE_URL || join(DATA_DIR, "openrev.db");
  if (/^postgres(ql)?:\/\//.test(url)) {
    log("Using PostgreSQL database");
    return postgresDatabase(url, { statementTimeout: statementTimeoutFromEnv(env) });
  }
  const path = url.replace(/^sqlite:(\/\/)?/, "").replace(/^file:/, "");
  log(`Using SQLite database at ${resolve(path)}`);
  // In Docker, DATA_DIR is the volume: a database file elsewhere (a DATABASE_URL from a Node.js set-up, say) is lost
  // when the container is recreated.
  if (env.DATA_DIR && path !== ":memory:" && !resolve(path).startsWith(DATA_DIR + sep)) {
    log(
      `Warning: DATABASE_URL puts the SQLite database outside DATA_DIR (${DATA_DIR}). In Docker, only DATA_DIR is kept in the volume, so this database is lost when the container is recreated. ` +
        `To keep it: stop OpenRev, copy the database file into DATA_DIR, and only then remove DATABASE_URL or point it at the copy. Removing DATABASE_URL first starts an empty database.`,
    );
  }
  return nodeSqliteDatabase(path);
}

// ---------------------------------------------------------------------------
// IP geolocation: MaxMind GeoLite2 or DB-IP Lite (.mmdb), downloaded automatically.
// ---------------------------------------------------------------------------

type Reader = { get(ip: string): Record<string, any> | null }; // eslint-disable-line @typescript-eslint/no-explicit-any
let geoReader: Reader | null = null;

async function loadGeo(path: string) {
  try {
    const maxmind = await import("maxmind");
    const reader = new maxmind.Reader(readFileSync(path)) as unknown as Reader;
    geoReader = reader;
    log(`Geolocation database loaded (${path})`);
  } catch (err) {
    log("Could not load geolocation database:", (err as Error).message);
  }
}

async function downloadDbIp(target: string) {
  const now = new Date();
  for (let back = 0; back < 3; back++) {
    const d = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - back, 1));
    const month = `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}`;
    const url = `https://download.db-ip.com/free/dbip-city-lite-${month}.mmdb.gz`;
    try {
      const res = await fetch(url);
      if (!res.ok || !res.body) continue;
      log(`Downloading free IP geolocation database (DB-IP Lite ${month})...`);
      await mkdir(dirname(target), { recursive: true });
      const tmp = target + ".tmp";
      await pipeline(Readable.fromWeb(res.body as never), createGunzip(), createWriteStream(tmp));
      renameSync(tmp, target);
      return true;
    } catch (err) {
      log("Geolocation download failed:", (err as Error).message);
    }
  }
  return false;
}

async function setupGeo() {
  const configured = env.GEOIP_DB;
  if (configured) {
    if (existsSync(configured)) await loadGeo(configured);
    else log(`GEOIP_DB file not found: ${configured}`);
    return;
  }
  if (env.GEOIP_AUTO_DOWNLOAD === "false") return;
  const target = join(DATA_DIR, "dbip-city-lite.mmdb");
  if (existsSync(target)) await loadGeo(target);
  const refresh = () => {
    const stale = !existsSync(target) || Date.now() - statSync(target).mtimeMs > 35 * 86_400_000;
    if (!stale) return;
    // download in the background; don't block startup or requests
    downloadDbIp(target)
      .then((ok) => (ok ? loadGeo(target) : undefined))
      .catch(() => {});
  };
  refresh();
  // DB-IP publishes a new edition every month: check once a day.
  setInterval(refresh, 86_400_000).unref();
}

function lookupGeo(ip: string | null): GeoInfo | null {
  if (!geoReader || !ip) return null;
  try {
    const r = geoReader.get(ip.replace(/^::ffff:/, ""));
    if (!r) return null;
    return {
      country: r.country?.iso_code ?? null,
      region: r.subdivisions?.[0]?.names?.en ?? null,
      city: r.city?.names?.en ?? null,
      latitude: r.location?.latitude ?? null,
      longitude: r.location?.longitude ?? null,
    };
  } catch {
    return null;
  }
}

/** TRUST_PROXY: "false" ignores forwarded headers; a comma-separated list trusts only those proxy addresses (IPs or IPv4 CIDRs). */
function parseTrustProxy(value: string | undefined): boolean | string[] {
  const v = value?.trim();
  if (!v || v === "true") return true;
  if (v === "false") return false;
  return v.split(",").map((s) => s.trim()).filter(Boolean);
}

async function main() {
  const db = await openDatabase();
  await migrate(db);

  await setupGeo();

  const rt: Runtime = {
    platform: "node",
    db,
    config: {
      secret: env.OPENREV_SECRET || undefined,
      publicUrl: env.PUBLIC_URL || undefined,
      disableSignup: env.DISABLE_SIGNUP === "true",
      resendApiKey: env.RESEND_API_KEY || undefined,
      smtp: smtpConfigFromEnv(env),
      emailFrom: env.OPENREV_EMAIL_FROM || undefined,
      alertEmailsMembersOnly: env.ALERT_EMAILS_MEMBERS_ONLY?.trim() === "true",
      retentionDays: env.RETENTION_DAYS ? Number(env.RETENTION_DAYS) : undefined,
      rawMaxGb: rawMaxGbFromEnv(env.RAW_MAX_GB),
      siteChecksOff: env.SITE_CHECKS?.trim().toLowerCase() === "off",
      demoMode: env.DEMO_MODE === "true",
      demoPage: demoPageFromEnv(env),
      trustProxy: parseTrustProxy(env.TRUST_PROXY),
      ...googleOAuthConfigFromEnv(env),
      ...adsConfigFromEnv(env),
      provisioningSecret: env.PROVISIONING_SECRET || undefined,
      ...basePathConfigFromEnv(env),
      proxyAuth: proxyAuthConfigFromEnv(env),
    },
    archive: env.ARCHIVE_DIR ? folderArchive(env.ARCHIVE_DIR) : undefined,
    geo: (ip) => lookupGeo(ip),
    smtpConnect: connectNodeSocket,
    // With SQLite the disk is kept, so recordings can go next to the database. With PostgreSQL it may not be: many hosts
    // start each deploy on an empty disk. REPLAY_S3_* wins over both.
    replay: replayStorage(
      env,
      null,
      env.REPLAY_DIR || db.dialect === "sqlite" ? () => ({ store: folderStore(env.REPLAY_DIR || join(DATA_DIR, "recordings")), kind: "folder" }) : undefined,
    ),
    waitUntil: (p) => {
      p.catch((err) => console.error("[openrev] background task failed:", err));
    },
    postPublic: (url, body, headers) => postPublic(url, body, headers),
    getPublic,
    openPage,
    remoteAddress: (c) => {
      const incoming = (c.env as { incoming?: { socket?: { remoteAddress?: string } } })?.incoming;
      return incoming?.socket?.remoteAddress ?? null;
    },
  };

  const prefixProblem = basePathProblem(rt.config);
  if (prefixProblem) log(prefixProblem);
  demoPageProblems(env).forEach((problem) => log(problem));
  reportProxyAuthProblems(rt.config, log);
  if (proxyAuthEnabled(rt.config)) log(`Proxy sign-in is on: the dashboard trusts signed identities in ${proxyHeaderName(rt.config.proxyAuth)}`);

  if (rt.replay?.problem) log(`Session replay has no storage: ${rt.replay.problem}`);

  const smtp = rt.config.smtp;
  if (smtp && rt.config.resendApiKey) log("RESEND_API_KEY and SMTP_HOST are both set: emails are sent with Resend. Unset RESEND_API_KEY to use SMTP.");
  else if (smtp) log(smtpProblem(rt.config) ? `Emails can't be sent: ${smtpProblem(rt.config)}` : `Sending emails through SMTP (${smtp.host}:${smtp.port})`);

  const publicDir = env.PUBLIC_DIR || [join(here, "../public"), resolve("dist/public")].find((p) => existsSync(join(p, "index.html"))) || resolve("dist/public");
  if (!existsSync(join(publicDir, "index.html"))) log(`Warning: dashboard not built (${publicDir}). Run "npm run build".`);

  const app = createApp(() => rt, { staticHandler: staticFiles(publicDir) });

  const port = Number(env.PORT || 3000);
  const hostname = env.HOST || "0.0.0.0";
  serve({ fetch: app.fetch, port, hostname }, (info) => {
    log(`OpenRev ${VERSION} running on http://${hostname === "0.0.0.0" ? "localhost" : hostname}:${info.port}`);
    if (!env.PUBLIC_URL) log("Tip: set PUBLIC_URL to your public address (used in emails, alerts and webhook URLs).");
  });

  // Scheduled jobs (alerts, digests, cleanup) every minute.
  const tick = () => runScheduled(rt).catch((err) => console.error("[openrev] scheduler:", err));
  setTimeout(tick, 15_000);
  setInterval(tick, 60_000);

  const shutdown = async () => {
    log("Shutting down...");
    await db.close?.();
    process.exit(0);
  };
  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
