import type { Runtime } from "../context";
import type { Database, Statement } from "../db/types";
import { queriesLeft, UNFINISHED } from "../db/query-budget";
import { configBasePath, configuredPublicUrl } from "../lib/base-path";
import { decryptString, encryptString } from "../lib/crypto";
import { fromMinor } from "../lib/currency";
import { digestHtml, digestText, footerHtml, footerText, type DigestView } from "../lib/digest-email";
import { publicHttpsUrl } from "../lib/net";
import { proxyAuthEnabled } from "../lib/proxy-auth";
import { uuid } from "../lib/ids";
import { address, cut, joined, nameText, oneLine, ours, say, type Said, type Value } from "../lib/plain";
import { withoutRevenue } from "../lib/revenue";
import { formatLocalDate, localParts, resolveRange, zonedTime } from "../lib/time";
import { emailEnabled, escapeHtml, sendEmail, sendEmails, type Email } from "./email";
import type { PaymentRow } from "./payments";
import { getInstanceValue, getSecret, setInstanceValue } from "./instance";
import { stopLinks } from "./stop-emails";
import { getSite, seesRevenue, type Site } from "./sites";
import * as stats from "./stats";
import { lastWeek, weekLabel, weekly, type Look } from "./weekly";

export const ALERT_TYPES = ["payment", "failed_payment", "goal", "traffic_spike", "digest", "health", "answer"] as const;
export type AlertType = (typeof ALERT_TYPES)[number];
/** Alerts about one payment. Their log has the amount, and members without revenue get none of them. */
export const PAYMENT_ALERT_TYPES: readonly string[] = ["payment", "failed_payment"];
/** Alerts that send revenue: payment alerts carry the amount, digests the revenue figures. */
export const REVENUE_ALERT_TYPES: readonly string[] = [...PAYMENT_ALERT_TYPES, "digest"];
export const ALERT_CHANNELS = ["slack", "discord", "telegram", "webhook", "email"] as const;
export type AlertChannel = (typeof ALERT_CHANNELS)[number];

export interface AlertConfig {
  /** slack / discord / webhook URL */
  url?: string;
  /** telegram */
  botToken?: string;
  chatId?: string;
  /** email recipients (comma separated) */
  email?: string;
  /** payment alerts */
  includeRefunds?: boolean;
  minAmount?: number;
  /** goal alerts */
  goal?: string;
  /** traffic spike */
  multiplier?: number;
  minVisitors?: number;
  /** digest */
  frequency?: "daily" | "weekly";
  hour?: number;
  /** answers: of one form or all, all of them, only low scores, or only one option */
  form?: string;
  only?: "low" | "option";
  question?: string;
  option?: string;
  /** What the visitor wrote goes along. */
  includeText?: boolean;
  /** Set up by someone who can see revenue: also answers to forms that only buyers see. */
  buyers?: boolean;
}

export interface AlertRow {
  id: string;
  site_id: string;
  type: AlertType;
  channel: AlertChannel;
  config: string;
  enabled: number;
  created_at: number;
  last_triggered_at: number | null;
}

export interface Message {
  /** Made with say`…` (lib/plain.ts), which makes plain text of what comes from outside. */
  title: Said;
  lines: Said[];
  url?: string;
  /** Said before `lines`: what the numbers in them mean, and what to look at, each with its own link. lib/why.ts and weekly.ts make plain text of the names in them. */
  why?: string[];
  look?: Look[];
  /** An email's subject, instead of the title. It isn't logged: the log is there for people who don't see revenue too. */
  subject?: string;
  /** How a digest looks as an email. */
  digest?: DigestView;
  /** structured payload for generic webhooks */
  event: string;
  data: Record<string, unknown>;
}

export function money(minor: number, currency: string): string {
  try {
    return new Intl.NumberFormat("en-US", { style: "currency", currency }).format(fromMinor(minor, currency));
  } catch {
    return `${fromMinor(minor, currency)} ${currency}`;
  }
}

export function flag(country: string | null | undefined): string {
  if (!country || country.length !== 2) return "🌐";
  return String.fromCodePoint(...[...country.toUpperCase()].map((c) => 0x1f1e6 + c.charCodeAt(0) - 65));
}

function countryName(code: string | null | undefined): string {
  if (!code) return "Unknown";
  try {
    return new Intl.DisplayNames(["en"], { type: "region" }).of(code) ?? code;
  } catch {
    return code;
  }
}

// ---------------------------------------------------------------------------
// Delivery
// ---------------------------------------------------------------------------

// Alert lines carry visitor-supplied text (names, sources, pages), so escape it for each chat format:
// otherwise a visitor could ping the channel (<!channel>, @everyone) or post disguised links.
// Slack has no way to escape its formatting, so its marks become signs that look like them. "_" only does something
// at the edge of a word.
const SLACK_MARKS: Record<string, string> = { "*": "∗", "~": "∼", "`": "ˋ", _: "ˍ" };
const slackEscape = (s: string) =>
  s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/[*~`]|(?<![\p{L}\p{N}])_|_(?![\p{L}\p{N}])/gu, (c) => SLACK_MARKS[c]);
const discordEscape = (s: string) => s.replace(/[\\*_~`|[\]<>#]/g, "\\$&");

/** A message under its title, as lines. Our own links aren't escaped. */
function body(msg: Message, escape: (s: string) => string, url = (u: string) => u): string[] {
  return [
    ...(msg.why ?? []).map(escape),
    ...(msg.look ?? []).flatMap((l) => [`👉 ${escape(l.text)}`, ...(l.url ? [url(l.url)] : [])]),
    ...msg.lines.map(escape),
    ...(msg.url ? [url(msg.url)] : []),
  ];
}

function markdown(msg: Message, bold: (s: string) => string, escape: (s: string) => string): string {
  return [bold(escape(msg.title)), ...body(msg, escape)].filter(Boolean).join("\n");
}

export const TELEGRAM_TOKEN = /^\d{3,15}:[A-Za-z0-9_-]{20,64}$/;

// ---------------------------------------------------------------------------
// Destination secrets
// ---------------------------------------------------------------------------

/**
 * Config fields that let anyone who has them post to the destination (a Slack, Discord or webhook URL, a Telegram bot
 * token). They're stored encrypted with the instance secret, like integration keys, and the dashboard only ever gets
 * them masked. Values saved by earlier versions are plain text: they still work, and are encrypted by a later
 * `sealAlertSecrets` run.
 */
export const ALERT_SECRET_FIELDS = ["url", "botToken"] as const;
const ENCRYPTED = "enc:v1:";
/** Marks a masked value in what the dashboard gets; sent back unchanged, it keeps the stored value. */
export const MASK = "••••";

/** Shown on an alert whose saved destination no key can decrypt. */
export const UNREADABLE_ALERT_ERROR =
  "Can't read this alert's saved destination: OPENREV_SECRET was changed or removed. Restore the previous value, or enter the destination again.";

/**
 * A destination secret as text. Earlier versions also took one sent as a JSON array, and checked and sent it as
 * `String(value)`: its items joined with commas (`["https://…"]` is that URL). A value saved that way is read the same
 * way. Null for an empty value or anything else.
 */
export function secretText(v: unknown): string | null {
  const text = Array.isArray(v) ? String(v) : v;
  return typeof text === "string" && text ? text : null;
}

/** `cfg` with the destination secrets that earlier versions saved as arrays turned into text. */
export function secretsAsText(cfg: Record<string, unknown>): Record<string, unknown> {
  const out = { ...cfg };
  for (const k of ALERT_SECRET_FIELDS) {
    const text = Array.isArray(out[k]) ? secretText(out[k]) : null;
    if (text !== null) out[k] = text;
  }
  return out;
}

/** Encrypts the destination secrets in `cfg` that aren't encrypted yet. */
export async function sealAlertConfig(rt: Runtime, cfg: Record<string, unknown>): Promise<Record<string, unknown>> {
  const out = { ...cfg };
  for (const k of ALERT_SECRET_FIELDS) {
    const v = out[k];
    if (typeof v === "string" && v && !v.startsWith(ENCRYPTED)) out[k] = await encryptString(await getSecret(rt), v);
  }
  return out;
}

/**
 * The keys a stored secret may be encrypted with. Each is read from the database once, if needed: share one across the
 * alerts of a listing or a sweep.
 */
export function alertKeys(rt: Runtime) {
  let current: Promise<string> | undefined;
  let generated: Promise<string | null> | undefined;
  return {
    current: () => (current ??= getSecret(rt)),
    generated: () => (generated ??= getInstanceValue(rt.db, "secret")),
  };
}

/**
 * Reads one stored secret: plain text as is, or decrypted with the current key, else with the generated per-instance
 * secret (values saved before OPENREV_SECRET was set). `stale` means it should be encrypted (again) with the current
 * key. Null when no key can decrypt it.
 */
async function openSecret(keys: ReturnType<typeof alertKeys>, value: string): Promise<{ value: string; stale: boolean } | null> {
  if (!value.startsWith(ENCRYPTED)) return { value, stale: true };
  const current = await keys.current();
  try {
    return { value: await decryptString(current, value), stale: false };
  } catch {
    /* try the generated secret */
  }
  const generated = await keys.generated();
  if (generated && generated !== current) {
    try {
      return { value: await decryptString(generated, value), stale: true };
    } catch {
      /* unreadable */
    }
  }
  return null;
}

/** The secret each channel sends with. Others left in the config (after a change of channel) aren't used. */
export const CHANNEL_SECRET: Record<AlertChannel, (typeof ALERT_SECRET_FIELDS)[number] | null> = {
  slack: "url",
  discord: "url",
  webhook: "url",
  telegram: "botToken",
  email: null,
};

/**
 * The alert's config for sending on `channel`: its secret readable, other secrets left out. Throws when the secret
 * can't be decrypted.
 */
export async function openAlertConfig(rt: Runtime, cfg: AlertConfig, channel: AlertChannel): Promise<AlertConfig> {
  const out = { ...cfg } as Record<string, unknown>;
  for (const k of ALERT_SECRET_FIELDS) {
    const v = out[k];
    const text = secretText(v);
    if (k !== CHANNEL_SECRET[channel]) delete out[k];
    else if (text !== null) {
      const opened = await openSecret(alertKeys(rt), text);
      if (!opened) throw new Error(UNREADABLE_ALERT_ERROR);
      out[k] = opened.value;
    }
  }
  return out as AlertConfig;
}

/** Shows enough of a secret to recognise it: a URL's origin and its last 4 characters, a token's last 4. */
function maskSecret(field: string, value: string | null): string {
  if (value === null) return MASK;
  const tail = value.length > 12 ? value.slice(-4) : "";
  if (field === "url") {
    try {
      return `${new URL(value).origin}/${MASK}${tail}`;
    } catch {
      return MASK + tail;
    }
  }
  return MASK + tail;
}

/** Each destination secret saved in an alert: readable (null when no key can decrypt it), and masked as the dashboard gets it. */
export type AlertSecrets = Partial<Record<(typeof ALERT_SECRET_FIELDS)[number], { value: string | null; masked: string }>>;

/** Reads the destination secrets saved in `cfg`. */
export async function alertSecrets(rt: Runtime, cfg: Record<string, unknown>, keys: ReturnType<typeof alertKeys> = alertKeys(rt)): Promise<AlertSecrets> {
  const out: AlertSecrets = {};
  for (const k of ALERT_SECRET_FIELDS) {
    const text = secretText(cfg[k]);
    if (text === null) continue;
    const value = (await openSecret(keys, text))?.value ?? null;
    out[k] = { value, masked: maskSecret(k, value) };
  }
  return out;
}

/** The alert's config as the dashboard gets it: destination secrets masked. */
export async function maskAlertConfig(
  rt: Runtime,
  cfg: Record<string, unknown>,
  keys: ReturnType<typeof alertKeys> = alertKeys(rt),
): Promise<Record<string, unknown>> {
  const out = { ...cfg };
  const secrets = await alertSecrets(rt, cfg, keys);
  for (const k of ALERT_SECRET_FIELDS) {
    const v = out[k];
    if (secrets[k]) out[k] = secrets[k].masked;
    // Not text: never saved since non-text values are refused, but never shown either.
    else if (v !== undefined && v !== null && typeof v !== "string") out[k] = MASK;
  }
  return out;
}

/** Where the next `sealAlertSecrets` run starts: after this alert id (empty: from the first). */
const SEAL_CURSOR = "alert-secrets-after";

/** Alerts that have a destination secret saved as text, or as an array (see `secretText`). */
const HAS_SECRET = ALERT_SECRET_FIELDS.flatMap((k) => [`config LIKE '%"${k}":"%'`, `config LIKE '%"${k}":[%'`]).join(" OR ");

/**
 * Encrypts destination secrets still stored in plain text (saved before they were encrypted, as text or as an array)
 * or with the generated per-instance secret (saved before OPENREV_SECRET was set). Each run looks
 * at the next `limit` alerts that have a destination secret, in id order, so its statements stay bounded whatever it
 * finds: one read of the alerts, then at most `limit` updates sent as one batch (one call on D1, which limits the
 * calls a Worker invocation makes). When it reaches the last alert, the next run starts over. A row changed meanwhile
 * is left for the next pass. Returns how many alerts were updated.
 */
export async function sealAlertSecrets(rt: Runtime, limit = 200): Promise<number> {
  const after = (await getInstanceValue(rt.db, SEAL_CURSOR)) ?? "";
  const rows = await rt.db.all<{ id: string; site_id: string; config: string }>(
    `SELECT id, site_id, config FROM alerts WHERE id > ? AND (${HAS_SECRET}) ORDER BY id LIMIT ?`,
    [after, limit],
  );
  // Destinations no key can read cost no queries: the generated key is read at most once.
  const keys = alertKeys(rt);
  const updates: Statement[] = [];
  const sites: string[] = [];
  for (const row of rows) {
    let cfg: Record<string, unknown>;
    try {
      cfg = JSON.parse(row.config || "{}");
    } catch {
      continue;
    }
    let changed = false;
    for (const k of ALERT_SECRET_FIELDS) {
      const text = secretText(cfg[k]);
      if (text === null) continue;
      const opened = await openSecret(keys, text);
      if (!opened?.stale) continue;
      cfg[k] = await encryptString(await keys.current(), opened.value);
      changed = true;
    }
    if (!changed) continue;
    updates.push({ sql: "UPDATE alerts SET config = ? WHERE id = ? AND config = ?", params: [JSON.stringify(cfg), row.id, row.config] });
    sites.push(row.site_id);
  }
  let updated = 0;
  const results = updates.length ? await rt.db.batch(updates) : [];
  results.forEach((res, i) => {
    if (res.changes > 0) {
      updated++;
      invalidateAlerts(sites[i]);
    }
  });
  const next = rows.length < limit ? "" : rows[rows.length - 1].id;
  if (next !== after) await setInstanceValue(rt.db, SEAL_CURSOR, next);
  return updated;
}

// Services whose error responses are safe and useful to show (e.g. "chat not found").
const KNOWN_HOSTS = new Set(["hooks.slack.com", "discord.com", "discordapp.com", "api.telegram.org"]);

async function post(rt: Runtime, rawUrl: string, body: unknown) {
  const url = publicHttpsUrl(rawUrl);
  if (!url) throw new Error("The destination must be a public https:// URL");
  const payload = JSON.stringify(body);
  const headers = { "Content-Type": "application/json" };
  const res = rt.postPublic ? await rt.postPublic(url, payload, headers) : await fetchPost(url, payload, headers);
  if (res.status >= 300 && res.status < 400) throw new Error(`HTTP ${res.status}: redirects are not followed`);
  if (res.status < 200 || res.status >= 300) {
    const detail = KNOWN_HOSTS.has(url.hostname) ? `: ${res.body.slice(0, 200)}` : "";
    throw new Error(`HTTP ${res.status}${detail}`);
  }
}

async function fetchPost(url: URL, body: string, headers: Record<string, string>) {
  const res = await fetch(url, { method: "POST", headers, body, redirect: "manual", signal: AbortSignal.timeout(10_000) });
  return { status: res.status, body: res.ok ? "" : await res.text() };
}

/** An alert as an email. `stop` is the reader's own link, `note` something to add at the end. */
function emailOf(msg: Message, site: Site, stop?: string, note = ""): Omit<Email, "to"> {
  const add = note && ` ${note}`;
  if (msg.digest) {
    const footer = { text: `Sent by OpenRev for ${site.domain}. Change it in OpenRev under Settings → Alerts.${add}`, stop };
    return { subject: msg.subject ?? `[${site.domain}] ${msg.title}`, html: digestHtml(msg.digest, msg.url, footer), text: digestText(msg.digest, msg.url, footer) };
  }
  const footer = { text: `Sent by OpenRev for ${site.domain}${add}`, stop };
  const html = `<div style="font-family:system-ui,sans-serif;font-size:14px;line-height:1.6;color:#111">
        <h2 style="margin:0 0 12px">${escapeHtml(msg.title)}</h2>
        ${msg.lines.map((l) => `<div>${escapeHtml(l)}</div>`).join("")}
        ${msg.url ? `<p><a href="${escapeHtml(msg.url)}">Open in OpenRev →</a></p>` : ""}
        <p style="color:#888;font-size:12px;margin-top:24px">${footerHtml(footer, ' style="color:#888"')}</p></div>`;
  return { subject: `[${site.domain}] ${msg.title}`, html, text: [msg.title, ...msg.lines, msg.url ?? "", ...(stop ? ["", footerText(footer)] : [])].join("\n") };
}

/** A digest as its reader would see it. The link in it leads nowhere. */
export function digestPreview(msg: Message, site: Site): { subject: string; html: string } {
  const { subject, html } = emailOf(msg, site, "#");
  return { subject, html };
}

/** `opts.alertId`: the alert it's for, which an email then has a link to stop. */
export async function deliver(rt: Runtime, channel: AlertChannel, config: AlertConfig, msg: Message, site: Site, opts: { alertId?: string; note?: string } = {}) {
  switch (channel) {
    case "slack":
      if (!config.url) throw new Error("Missing Slack webhook URL");
      return post(rt, config.url, { text: markdown(msg, (s) => `*${s}*`, slackEscape) });
    case "discord":
      if (!config.url) throw new Error("Missing Discord webhook URL");
      return post(rt, config.url, {
        content: markdown(msg, (s) => `**${s}**`, discordEscape).slice(0, 1900),
        username: "OpenRev",
        allowed_mentions: { parse: [] },
      });
    case "telegram": {
      if (!config.botToken || !config.chatId) throw new Error("Missing Telegram bot token or chat id");
      if (!TELEGRAM_TOKEN.test(config.botToken)) throw new Error("Invalid Telegram bot token");
      const html = [`<b>${escapeHtml(msg.title)}</b>`, ...body(msg, escapeHtml, escapeHtml)].join("\n");
      return post(rt, `https://api.telegram.org/bot${config.botToken}/sendMessage`, {
        chat_id: config.chatId,
        text: html,
        parse_mode: "HTML",
        disable_web_page_preview: true,
      });
    }
    case "webhook":
      if (!config.url) throw new Error("Missing webhook URL");
      return post(rt, config.url, { event: msg.event, website: { id: site.id, domain: site.domain, name: site.name }, title: msg.title, text: body({ ...msg, url: undefined }, (l) => l).join("\n"), url: msg.url ?? null, data: msg.data });
    case "email": {
      if (!emailEnabled(rt)) throw new Error("Email is not configured on this instance (set RESEND_API_KEY, or SMTP_HOST and OPENREV_EMAIL_FROM)");
      const to = (config.email ?? "").split(",").map((e) => e.trim()).filter(Boolean);
      if (!to.length) throw new Error("Missing recipient email");
      const links = opts.alertId ? await stopLinks(rt, opts.alertId, to) : null;
      if (!links) return sendEmail(rt, { to, ...emailOf(msg, site, undefined, opts.note) });
      // An email of their own for everyone, since the link in it is about one address.
      return sendEmails(
        rt,
        to.map((address) => {
          const stop = links.get(address)!;
          // Mail apps show their own unsubscribe button for these. They only use the second one over https.
          const headers = { "List-Unsubscribe": `<${stop}>`, ...(stop.startsWith("https://") ? { "List-Unsubscribe-Post": "List-Unsubscribe=One-Click" } : {}) };
          return { to: address, ...emailOf(msg, site, stop, opts.note), headers };
        }),
      );
    }
  }
}

/** The role of someone the sign-in proxy removed: their account stays, but they see nothing any more. */
const REMOVED = "removed";

/**
 * Splits an email alert's recipients by "Can see revenue", or by what else an alert depends on (`sees`): members of the
 * website who can't see it are `restricted`, or get nothing.
 * Everyone else, including addresses that aren't members, is treated like the other destinations admins set up. People
 * the sign-in proxy removed get nothing, and neither does anyone who isn't a member with `membersOnly`.
 */
type Member = { email: string | null; role: string | null; can_see_revenue: number | null };
type Sees = (m: Member) => "full" | "restricted" | "none";
const byRevenue: Sees = (m) => (seesRevenue(m.role ?? "", m.can_see_revenue) ? "full" : "restricted");
function emailRecipients(config: AlertConfig, members: Member[], membersOnly: boolean, sees: Sees): { full: string[]; restricted: string[]; everyone: string[] } {
  const known = new Map<string, "full" | "restricted" | "none">();
  for (const m of members) {
    if (m.email && m.role) known.set(m.email.toLowerCase(), m.role === REMOVED ? "none" : sees(m));
  }
  const to = (config.email ?? "").split(",").map((e) => e.trim()).filter(Boolean);
  const kind = (e: string) => known.get(e.toLowerCase()) ?? (membersOnly ? "none" : "full");
  return { full: to.filter((e) => kind(e) === "full"), restricted: to.filter((e) => kind(e) === "restricted"), everyone: to.filter((e) => kind(e) !== "none") };
}

/**
 * The addresses in `emails` that belong to no one who can see the website: its members, instance admins and, with
 * proxy sign-in, everyone the proxy signs in.
 */
export async function notMembers(rt: Runtime, siteId: string, emails: string[]): Promise<string[]> {
  if (!emails.length) return [];
  const list = emails.map((e) => e.toLowerCase());
  const everyone = proxyAuthEnabled(rt.config) ? " OR u.proxy_role = 'member' OR (u.is_admin = 1 AND COALESCE(u.proxy_role, '') <> 'removed')" : " OR u.is_admin = 1";
  const rows = await rt.db.all<{ email: string }>(
    `SELECT u.email FROM users u WHERE LOWER(u.email) IN (${list.map(() => "?").join(", ")})
       AND (EXISTS (SELECT 1 FROM site_members m WHERE m.site_id = ? AND m.user_id = u.id)${everyone})`,
    [...list, siteId],
  );
  const members = new Set(rows.map((r) => r.email.toLowerCase()));
  return emails.filter((e) => !members.has(e.toLowerCase()));
}

/**
 * Sends an alert and logs it. Slack, Discord, Telegram and webhooks get `msg`. So do email recipients, except members
 * who can't see revenue when the alert has some: they get `restricted` instead, or nothing when it's null (payment
 * alerts). Leave `restricted` out for alerts without revenue: everyone gets `msg`. Returns false when there was no one
 * to send to.
 * `historyId` is a log row reserved before the send (goal alerts); it's filled in instead of adding one.
 */
export async function trigger(
  rt: Runtime,
  alert: AlertRow,
  site: Site,
  msg: Message,
  restricted?: (() => Promise<Message>) | null,
  historyId?: string,
  /** What the alert is sent about, if that's earlier. */
  at = Date.now(),
  sees = byRevenue,
): Promise<boolean> {
  // An email alert's recipients and the members they're matched against are read now, not from the cache, and in one
  // statement: when a member's address changes (with their alerts, in one transaction), a send sees both before or both
  // after, never an old recipient next to the new member address, which would make it an outsider that gets revenue.
  // Instance admins without a row see every website as owners. With proxy sign-in so do the proxy's members, as viewers
  // who see revenue when the proxy says so. They're matched too, and so are the ones it removed, who get nothing.
  const [withoutRow, role] = proxyAuthEnabled(rt.config)
    ? ["u.is_admin = 1 OR u.proxy_role IN ('member', 'removed')", "CASE WHEN u.proxy_role = 'removed' THEN 'removed' WHEN u.is_admin = 1 THEN 'owner' ELSE 'viewer' END"]
    : ["u.is_admin = 1", "'owner'"];
  const audience =
    alert.channel === "email"
      ? await rt.db.all<Member & { config: string }>(
          `SELECT a.config, u.email, m.role, m.can_see_revenue FROM alerts a
           LEFT JOIN site_members m ON m.site_id = a.site_id LEFT JOIN users u ON u.id = m.user_id WHERE a.id = ?
           UNION ALL SELECT a.config, u.email, ${role} AS role, u.proxy_revenue AS can_see_revenue FROM alerts a JOIN users u ON ${withoutRow}
           WHERE a.id = ? AND NOT EXISTS (SELECT 1 FROM site_members m WHERE m.site_id = a.site_id AND m.user_id = u.id)`,
          [alert.id, alert.id],
        )
      : [];
  if (alert.channel === "email" && !audience.length) {
    // Deleted meanwhile.
    if (historyId) await rt.db.run("DELETE FROM alert_history WHERE id = ?", [historyId]);
    return false;
  }
  const stored = JSON.parse((audience[0]?.config ?? alert.config) || "{}") as AlertConfig;
  let status = "sent";
  let error: string | null = null;
  try {
    const config = await openAlertConfig(rt, stored, alert.channel);
    if (alert.channel === "email") {
      const split = emailRecipients(config, audience, rt.config.alertEmailsMembersOnly === true, sees);
      // Without revenue in it, everyone gets the same email.
      const to = restricted === undefined ? { full: split.everyone, restricted: [] } : split;
      // Built before any send starts, so a failure here can't leave a send running unobserved.
      const restrictedMsg = to.restricted.length && restricted ? await restricted() : null;
      const sends: Promise<unknown>[] = [];
      if (to.full.length) sends.push(deliver(rt, "email", { ...config, email: to.full.join(",") }, msg, site, { alertId: alert.id }));
      if (restrictedMsg) sends.push(deliver(rt, "email", { ...config, email: to.restricted.join(",") }, restrictedMsg, site, { alertId: alert.id }));
      if (!sends.length) {
        if (historyId) await rt.db.run("DELETE FROM alert_history WHERE id = ?", [historyId]);
        return false;
      }
      await Promise.all(sends);
    } else {
      await deliver(rt, alert.channel, config, msg, site);
    }
  } catch (err) {
    status = "failed";
    error = err instanceof Error ? err.message : String(err);
  }
  const message = (error ? `${msg.title} — ${error}` : msg.title).slice(0, 500);
  await rt.db.batch([
    { sql: "UPDATE alerts SET last_triggered_at = ? WHERE id = ?", params: [at, alert.id] },
    historyId
      ? { sql: "UPDATE alert_history SET status = ?, message = ? WHERE id = ?", params: [status, message, historyId] }
      : {
          sql: "INSERT INTO alert_history (id, alert_id, site_id, ts, status, message) VALUES (?, ?, ?, ?, ?, ?)",
          params: [uuid(), alert.id, site.id, Date.now(), status, message],
        },
  ]);
  if (error) throw new Error(error);
  return true;
}

const alertCache = new Map<string, { rows: AlertRow[]; at: number }>();
// Bumped by invalidateAlerts, so a read that started before a change doesn't put the old rows back in the cache.
const alertGeneration = new Map<string, number>();
export async function siteAlerts(rt: Runtime, siteId: string): Promise<AlertRow[]> {
  const hit = alertCache.get(siteId);
  if (hit && Date.now() - hit.at < 60_000) return hit.rows;
  const generation = alertGeneration.get(siteId) ?? 0;
  const rows = await rt.db.all<AlertRow>("SELECT * FROM alerts WHERE site_id = ? AND enabled = 1", [siteId]);
  if ((alertGeneration.get(siteId) ?? 0) === generation) alertCache.set(siteId, { rows, at: Date.now() });
  return rows;
}
export function invalidateAlerts(siteId: string) {
  alertGeneration.set(siteId, (alertGeneration.get(siteId) ?? 0) + 1);
  alertCache.delete(siteId);
}

export function dashboardUrl(rt: Runtime, site: Site, path = "") {
  // No request here: PUBLIC_URL, with BASE_PATH when PUBLIC_URL has no path of its own.
  const base = configuredPublicUrl(rt.config.publicUrl, configBasePath(rt.config));
  return base ? `${base}/sites/${site.id}${path}` : undefined;
}

// ---------------------------------------------------------------------------
// Payment alerts
// ---------------------------------------------------------------------------

export function sourceLine(source: Value, channel: Value, campaign?: Value): Said {
  const from = say`📣 Source: ${source || "Direct"} (${channel || "Direct"})`;
  return campaign ? say`${ours(from)} · campaign "${campaign}"` : from;
}
/** Who paid. The address is the one they gave at the checkout. */
export const buyerLine = ({ name, email }: { name?: string | null; email?: string | null }): Said =>
  name && email ? say`👤 ${name} · ${address(email)}` : say`👤 ${email ? address(email) : name}`;

export async function paymentMessage(rt: Runtime, site: Site, p: PaymentRow): Promise<Message> {
  const isRefund = p.type === "refund";
  const session = p.touch_session_id
    ? await rt.db.first<Record<string, string | number | null>>("SELECT * FROM sessions WHERE id = ?", [p.touch_session_id])
    : null;
  const lines: Said[] = [];
  const original = p.currency !== site.currency ? ` (${money(Math.abs(Number(p.amount)), p.currency)})` : "";
  const amount = ours(`${money(Math.abs(Number(p.revenue)), site.currency)}${original}`);
  if (p.description) lines.push(say`🧾 ${cut(p.description, 200)}`);
  if (session) {
    lines.push(sourceLine(session.source, session.channel, session.utm_campaign));
    // A source set by hand has no visit to tell about.
    if (session.site_id === site.id) lines.push(say`${flag(session.country as string)} ${joined([session.city, countryName(session.country as string)], ", ")} · ${session.device} · ${session.browser}`);
    if (session.entry_page) lines.push(say`🛬 Landing page: ${session.entry_page}`);
  } else {
    lines.push(say`📣 Source: unattributed (no visitor id found)`);
  }
  if (p.visitor_id) {
    const j = await rt.db.first<{ sessions: number; first: number; pages: number }>(
      `SELECT COUNT(*) AS sessions, MIN(started_at) AS first, SUM(pageviews) AS pages FROM sessions WHERE site_id = ? AND visitor_id = ?`,
      [site.id, p.visitor_id],
    );
    if (j && Number(j.sessions) > 0) {
      const days = Math.max(0, Math.round((Number(p.ts) - Number(j.first)) / 86_400_000));
      lines.push(say`🧭 Journey: ${Number(j.sessions)} visit${Number(j.sessions) > 1 ? "s" : ""}, ${Number(j.pages)} pageviews, ${days === 0 ? "converted the same day" : `${days} day${days > 1 ? "s" : ""} to convert`}`);
    }
  }
  if (p.email || p.name) lines.push(buyerLine(p));
  lines.push(say`💳 ${joined([p.provider, p.type === "renewal" ? "renewal" : null], " · ")}`);
  return {
    title: isRefund ? say`↩️ Refund: -${amount}` : say`💰 New ${p.type === "renewal" ? "renewal" : "sale"}: ${amount}`,
    lines,
    url: p.visitor_id ? dashboardUrl(rt, site, `/visitors/${p.visitor_id}`) : dashboardUrl(rt, site, "/revenue"),
    event: isRefund ? "payment.refunded" : "payment.created",
    data: {
      id: p.id,
      provider: p.provider,
      transaction_id: p.transaction_id,
      type: p.type,
      amount: fromMinor(Number(p.amount), p.currency),
      currency: p.currency,
      revenue: fromMinor(Number(p.revenue), site.currency),
      revenue_currency: site.currency,
      visitor_id: p.visitor_id,
      email: p.email,
      source: session?.source ?? null,
      channel: session?.channel ?? null,
      country: session?.country ?? null,
      utm_campaign: session?.utm_campaign ?? null,
    },
  };
}

export async function notifyPayment(rt: Runtime, site: Site, p: PaymentRow): Promise<void> {
  const alerts = (await siteAlerts(rt, site.id)).filter((a) => a.type === "payment");
  if (!alerts.length) return;
  const msg = await paymentMessage(rt, site, p);
  await Promise.allSettled(
    alerts.map(async (a) => {
      const cfg = JSON.parse(a.config || "{}") as AlertConfig;
      if (p.type === "refund" && cfg.includeRefunds === false) return;
      if (cfg.minAmount && Math.abs(fromMinor(Number(p.revenue), site.currency)) < cfg.minAmount) return;
      // Members who can't see revenue get no payment or refund emails.
      await trigger(rt, a, site, msg, null);
    }),
  );
}

// ---------------------------------------------------------------------------
// Goal alerts
// ---------------------------------------------------------------------------

/**
 * Alerts about goals and answers sent per alert per hour. Those come from the public tracker, so anyone can send them:
 * without a cap a script could make the instance send unlimited emails (through the operator's account) or chat posts.
 */
export const ALERTS_PER_HOUR = 30;

/**
 * Takes one of the alert's `limit` sends in the `windowMs` before `now` by adding its log row, as pending, before
 * anything is sent, or returns null when they're used up. `last` marks the final one. The count and the insert are one
 * statement, run after locking the alert's row, so sends asked for together can't all see a free slot (Postgres runs
 * them one after another on that lock; SQLite and D1 write one statement at a time anyway). Sending sets the row's
 * outcome, or removes it when there was no one to send to. With an `id` of what it's about, it's taken once for that.
 */
export async function reserveSend(rt: Runtime, alert: Pick<AlertRow, "id" | "site_id">, now: number, title: string, windowMs: number, limit: number, id = uuid()): Promise<{ id: string; last: boolean } | null> {
  const [, { changes }] = await rt.db.batch([
    { sql: "UPDATE alerts SET last_triggered_at = last_triggered_at WHERE id = ?", params: [alert.id] },
    {
      sql: `INSERT INTO alert_history (id, alert_id, site_id, ts, status, message)
            SELECT ?, ?, ?, CAST(? AS BIGINT), CASE WHEN c.n = ? THEN 'pending_last' ELSE 'pending' END, ?
            FROM (SELECT COUNT(*) AS n FROM alert_history WHERE site_id = ? AND ts > ? AND alert_id = ?) c
            WHERE c.n < ? ON CONFLICT (id) DO NOTHING`,
      params: [id, alert.id, alert.site_id, now, limit - 1, title, alert.site_id, now - windowMs, alert.id, limit],
    },
  ]);
  if (!changes) return null;
  const row = await rt.db.first<{ status: string }>("SELECT status FROM alert_history WHERE id = ?", [id]);
  return row ? { id, last: row.status === "pending_last" } : null;
}

/**
 * Sends something that isn't an alert's, logged like one under `id`, unless `limit` went out in the last `windowMs`: false
 * then. `send` returns what the log says about it.
 */
export async function sendLogged(rt: Runtime, id: Pick<AlertRow, "id" | "site_id">, limit: number, windowMs: number, send: () => Promise<string>): Promise<boolean> {
  const slot = await reserveSend(rt, id, Date.now(), "Weekly digest", windowMs, limit);
  if (!slot) return false;
  const done = (status: string, message: string) => rt.db.run("UPDATE alert_history SET status = ?, message = ? WHERE id = ?", [status, message.slice(0, 500), slot.id]);
  try {
    await done("sent", await send());
  } catch (err) {
    await done("failed", `Weekly digest — ${err instanceof Error ? err.message : String(err)}`);
    throw err;
  }
  return true;
}

export async function notifyGoal(rt: Runtime, site: Site, goal: string, visitorId: string, sessionId: string) {
  const matching = (await siteAlerts(rt, site.id)).filter((a) => a.type === "goal" && (JSON.parse(a.config || "{}") as AlertConfig).goal === goal);
  if (!matching.length) return;
  const now = Date.now();
  const title = say`🎯 Goal completed: ${goal}`;
  const reserved = new Map<string, { id: string; last: boolean }>();
  let s: Record<string, string | null> | null;
  let v: { name: string | null; email: string | null } | null;
  try {
    for (const a of matching) {
      const slot = await reserveSend(rt, a, now, title, 3_600_000, ALERTS_PER_HOUR);
      if (slot) reserved.set(a.id, slot);
    }
    if (!reserved.size) return;
    s = await rt.db.first<Record<string, string | null>>("SELECT source, channel, country, city, entry_page FROM sessions WHERE id = ?", [sessionId]);
    v = await rt.db.first<{ name: string | null; email: string | null }>("SELECT name, email FROM visitors WHERE site_id = ? AND id = ?", [site.id, visitorId]);
  } catch (err) {
    // Nothing was sent: the sends taken for this event go back.
    const ids = [...reserved.values()].map((r) => r.id);
    if (ids.length) await rt.db.run(`DELETE FROM alert_history WHERE id IN (${ids.map(() => "?").join(", ")})`, ids).catch(() => {});
    throw err;
  }
  const alerts = matching.filter((a) => reserved.has(a.id));
  const msg: Message = {
    title,
    lines: [
      sourceLine(s?.source, s?.channel),
      say`${flag(s?.country)} ${joined([s?.city, countryName(s?.country)], ", ")}`,
      // Usually set by the tracker's identify(), from the visitor's browser: anyone can claim any name or address there.
      ...(v?.name || v?.email ? [say`👤 ${joined([v.name, v.email], " · ")} (not verified)`] : []),
    ],
    url: dashboardUrl(rt, site, `/visitors/${visitorId}`),
    event: "goal.completed",
    data: { goal, visitor_id: visitorId, source: s?.source ?? null, channel: s?.channel ?? null, country: s?.country ?? null },
  };
  const last = say`⏸ ${ALERTS_PER_HOUR} alerts for this goal in the last hour: more are paused until the hour is up. The dashboard still counts every completion.`;
  await Promise.allSettled(
    alerts.map((a) => {
      const slot = reserved.get(a.id)!;
      return trigger(rt, a, site, slot.last ? { ...msg, lines: [...msg.lines, last] } : msg, undefined, slot.id);
    }),
  );
}

// ---------------------------------------------------------------------------
// Site Health
// ---------------------------------------------------------------------------

const MAX_HEALTH_LINES = 5;
/** What sending one can take, and writing down which are left. */
const HEALTH_ALERT_QUERIES = 9;
/**
 * Who still has to hear of new problems. It's written together with the problems, which aren't new to the next run any
 * more: a run can be stopped at any moment, or have no queries left. One for each job that finds problems.
 */
export const HEALTH_WAITING = { data: "health-alerts-waiting", check: "health-alerts-waiting-look", uptime: "health-alerts-waiting-uptime" };
type Waiting = { siteId: string; ids: string[]; msg: Message; at: number };

/** Sends what's written under `key`, each taken off before it's sent, so that nobody gets it twice. False when some are left. */
async function deliverHealth(rt: Runtime, site: Site, alerts: AlertRow[], key: string, written: string): Promise<boolean> {
  const { ids: _ids, ...rest } = JSON.parse(written) as Waiting;
  // One by one where the queries of a run are limited.
  const size = rt.queriesLeft ? 1 : Math.max(1, alerts.length);
  const left = [...alerts];
  do {
    if (left.length && queriesLeft(rt) < HEALTH_ALERT_QUERIES) return false;
    const some = left.splice(0, size);
    const next = left.length ? JSON.stringify({ ...rest, ids: left.map((a) => a.id) }) : "";
    const taken = await rt.db.run("UPDATE instance SET value = ? WHERE key = ? AND value = ?", [next, key, written]);
    // Another run goes on with them.
    if (!taken.changes) return true;
    written = next;
    await Promise.allSettled(some.map((a) => trigger(rt, a, site, rest.msg)));
  } while (left.length);
  return true;
}

/** Older news than this isn't sent any more. */
const HEALTH_LATE_MS = 86_400_000;

/** Sends what an earlier run couldn't. False when this run then has no queries for anything new. */
export async function sendWaitingHealthAlerts(rt: Runtime, now = Date.now()): Promise<boolean> {
  const rows = await rt.db.all<{ key: string; value: string }>("SELECT key, value FROM instance WHERE key IN (?, ?, ?) AND value <> ''", Object.values(HEALTH_WAITING));
  for (const { key, value } of rows) {
    const { siteId, ids, at } = JSON.parse(value) as Waiting;
    const site = at > now - HEALTH_LATE_MS ? await getSite(rt.db, siteId) : null;
    const alerts = site ? (await siteAlerts(rt, siteId)).filter((a) => a.type === "health" && ids.includes(a.id)) : [];
    if (site && alerts.length) await deliverHealth(rt, site, alerts, key, value);
    else await rt.db.run("UPDATE instance SET value = '' WHERE key = ? AND value = ?", [key, value]);
  }
  return !rows.length || !rt.queriesLeft;
}

/** What to write together with the problems, and what then sends the alerts. `send` says false when some are left for the next run. */
export type HealthNews = { statement: Statement; send: () => Promise<boolean> };

/** New problems of a website, worst first. They hold nothing about revenue, so everyone gets the same. */
export async function healthAlerts(rt: Runtime, site: Site, key: string, problems: { kind: string; target: string; level: string; visits: number; title: string; text: string; fix: string }[]): Promise<HealthNews | null> {
  const alerts = (await siteAlerts(rt, site.id)).filter((a) => a.type === "health");
  if (!alerts.length) return null;
  const listed = problems.slice(0, MAX_HEALTH_LINES);
  const more = problems.length - listed.length;
  const msg: Message = {
    title: problems.length === 1 ? say`🩺 New problem: ${cut(problems[0].title, 280)}` : say`🩺 ${problems.length} new problems on ${ours(site.domain)}`,
    lines: [
      // These have names from anyone's browser in the middle.
      ...listed.flatMap((p) => (problems.length === 1 ? [say`${cut(p.text, 500)}`, say`${cut(p.fix, 500)}`] : [say`• ${cut(`${p.title}. ${p.text}`, 500)}`])),
      ...(more > 0 ? [say`And ${more} more.`] : []),
    ],
    url: dashboardUrl(rt, site, "/health"),
    event: "health.problems",
    data: { problems: listed.map(({ kind, target, level, visits, title, text, fix }) => ({ kind, target, level, visits, title, text, fix })), total: problems.length },
  };
  return healthMessage(rt, site, key, alerts, msg);
}

/** A website that was down works again. */
export async function backAlert(rt: Runtime, site: Site, key: string, outage: { began: number; at: number; lasted: string }): Promise<HealthNews | null> {
  const alerts = (await siteAlerts(rt, site.id)).filter((a) => a.type === "health");
  if (!alerts.length) return null;
  return healthMessage(rt, site, key, alerts, {
    title: say`✅ Your website is up again`,
    lines: [say`It was down for about ${outage.lasted}.`, say`OpenRev looks every few minutes, so this can be off by that much.`],
    url: dashboardUrl(rt, site, "/health"),
    event: "health.recovered",
    data: { kind: "offline", started_at: outage.began, ended_at: outage.at },
  });
}

function healthMessage(rt: Runtime, site: Site, key: string, alerts: AlertRow[], msg: Message): HealthNews {
  const written = JSON.stringify({ siteId: site.id, ids: alerts.map((a) => a.id), msg, at: Date.now() } satisfies Waiting);
  return {
    statement: { sql: "INSERT INTO instance (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value", params: [key, written] },
    send: () => deliverHealth(rt, site, alerts, key, written),
  };
}

// ---------------------------------------------------------------------------
// Scheduled: traffic spikes & digests
// ---------------------------------------------------------------------------

/** Looks for a spike, and returns what sends the alert if there is one. `now`: a time in the hour after the one it looks at. */
async function findTrafficSpike(rt: Runtime, alert: AlertRow, site: Site, now: number, sentAt = now): Promise<(() => Promise<unknown>) | null> {
  const cfg = JSON.parse(alert.config || "{}") as AlertConfig;
  const multiplier = cfg.multiplier && cfg.multiplier > 1 ? cfg.multiplier : 4;
  const minVisitors = cfg.minVisitors && cfg.minVisitors > 0 ? cfg.minVisitors : 20;
  const hourEnd = Math.floor(now / 3_600_000) * 3_600_000;
  const hourStart = hourEnd - 3_600_000;
  if (alert.last_triggered_at && Number(alert.last_triggered_at) >= hourEnd - 60_000) return null;
  const weekStart = hourStart - 7 * 24 * 3_600_000;
  const rows = await rt.db.all<{ source: string; recent: number; baseline: number; landing: string | null }>(
    `SELECT COALESCE(source, 'Direct') AS source,
            COUNT(DISTINCT CASE WHEN started_at >= ? THEN visitor_id END) AS recent,
            COUNT(DISTINCT CASE WHEN started_at < ? THEN visitor_id END) AS baseline,
            MAX(CASE WHEN started_at >= ? THEN entry_page END) AS landing
     FROM sessions WHERE site_id = ? AND started_at >= ? AND started_at < ?
     GROUP BY COALESCE(source, 'Direct')`,
    [hourStart, hourStart, hourStart, site.id, weekStart, hourEnd],
  );
  for (const r of rows) {
    const recent = Number(r.recent);
    const avgHourly = Number(r.baseline) / (7 * 24);
    if (recent >= minVisitors && recent >= Math.max(1, avgHourly) * multiplier) {
      return async () => {
        // Before it's sent, in one statement: this can run twice for the same hour, when a run was stopped halfway.
        const claimed = await rt.db.run("UPDATE alerts SET last_triggered_at = ? WHERE id = ? AND (last_triggered_at IS NULL OR last_triggered_at < ?)", [now, alert.id, hourEnd - 60_000]);
        if (!claimed.changes) return false;
        return trigger(rt, alert, site, {
          title: say`🚀 Traffic spike from ${r.source}`,
          lines: [
            say`${recent} visitors in the last hour (usually ~${avgHourly < 1 ? "<1" : Math.round(avgHourly)}/hour, ${ours((recent / Math.max(avgHourly, 1)).toFixed(1))}×)`,
            ...(r.landing ? [say`🛬 Landing page: ${r.landing}`] : []),
          ],
          url: dashboardUrl(rt, site, `?filters=${encodeURIComponent(JSON.stringify([{ dim: "source", op: "is", values: [r.source] }]))}`),
          event: "traffic.spike",
          data: { source: r.source, visitors_last_hour: recent, average_hourly: avgHourly, landing_page: r.landing },
          // Sent late, it leaves the next hour a check of its own.
        }, undefined, undefined, now !== sentAt ? now : undefined);
      };
    }
  }
  return null;
}

/** The daily or weekly summary. With `revenue: false` (for members who can't see it) it has visitors and sources only. */
export async function digestMessage(rt: Runtime, site: Site, frequency: "daily" | "weekly", now: number, opts: { revenue?: boolean } = {}): Promise<Message> {
  const revenue = opts.revenue !== false;
  const range = frequency === "daily" ? resolveRange(site.timezone, { period: "yesterday" }, now) : lastWeek(site.timezone, now);
  const q = { site, range, filters: [], revenue };
  const { current, previous } = await stats.overview(rt.db, q);
  const all = await stats.breakdown(rt.db, q, "source", { limit: 1000, sort: revenue ? "revenue" : "visitors" });
  const why = frequency === "weekly" ? await weekly(rt, q, { current, previous, sources: all }, (path) => dashboardUrl(rt, site, path)) : null;
  const sources = all.slice(0, 5);
  const pct = (a: number, b: number, known = true) => (b > 0 && known ? `${a >= b ? "▲" : "▼"} ${Math.abs(Math.round(((a - b) / b) * 100))}%` : "");
  const sourceName = (s: stats.BreakdownRow) => (s.value === stats.UNATTRIBUTED ? "Unattributed" : nameText(s.value) || "Direct");
  const visitors = (n: number) => `${n} ${n === 1 ? "visitor" : "visitors"}`;
  const change = pct(current.visitors, previous?.visitors ?? 0, why?.compare.visitors);
  const payments = `${current.payments} ${current.payments === 1 ? "payment" : "payments"}`;
  const earned = { value: money(current.revenue, site.currency), change: pct(current.revenue, previous?.revenue ?? 0, why?.compare.revenue) };
  const rates = { conversion: `${(current.conversion_rate * 100).toFixed(2)}%`, visitor: money(Math.round(current.revenue_per_visitor), site.currency) };
  const top = sources
    .filter((s) => s.visitors || (revenue && s.revenue))
    .map((s) => ({ name: sourceName(s), detail: revenue ? `${visitors(s.visitors)}, ${money(s.revenue, site.currency)}` : visitors(s.visitors) }));
  const lines = [
    say`👀 Visitors: ${current.visitors} ${change}`,
    ...(revenue
      ? [say`💰 Revenue: ${ours(earned.value)} ${earned.change} · ${payments}`, say`📈 Conversion rate: ${ours(rates.conversion)} · Revenue/visitor: ${ours(rates.visitor)}`]
      : []),
    say`Top sources:`,
    ...top.map((s) => say`  • ${s.name}: ${ours(s.detail)}`),
  ];
  const period = why ? `Last week, ${weekLabel(range)}` : `Yesterday, ${range.fromDate}`;
  // The website in its own dashboard, on the days the message is about.
  const url = dashboardUrl(rt, site, why ? `?from=${range.fromDate}&to=${range.toDate}` : "");
  const data = { frequency, from: range.from, to: range.to, ...current, top_sources: sources, ...(why ? { explanation: why.sentences, look_at: why.look } : {}) };
  const name = oneLine(site.name, 100);
  return {
    title: why ? say`📊 ${ours(name)} — Last week (${ours(weekLabel(range))})` : say`📊 ${ours(name)} — Yesterday (${formatLocalDate(site.timezone, range.from)})`,
    ...(why ? { why: why.sentences, look: why.look, subject: `${name}: ${why.fact}${/last week|your week/.test(why.fact) ? "" : " last week"}` } : {}),
    lines,
    url,
    digest: {
      website: name,
      period,
      why: why?.sentences ?? [],
      look: why?.look ?? [],
      stats: [
        { label: "Visitors", value: current.visitors.toLocaleString("en-US"), change },
        ...(revenue
          ? [
              { label: "Revenue", ...earned },
              { label: "Payments", value: current.payments.toLocaleString("en-US"), change: "" },
              { label: "Conversion rate", value: rates.conversion, change: "" },
              { label: "Revenue per visitor", value: rates.visitor, change: "" },
            ]
          : []),
      ],
      sources: top,
    },
    event: "digest",
    data: revenue ? data : withoutRevenue(data, { purchaseConversion: true }),
  };
}

/** The least time between two scheduled digests of one alert: under a day, so a clock change can't skip one. */
const DIGEST_GAP_MS = 20 * 3_600_000;

/** How many hours late a digest may go out, where the queries of a run are limited and others were before it. */
const DIGEST_LATE_HOURS = 12;

type Scheduled = AlertRow & {
  timezone: string;
  /** When its last scheduled digest was sent, when one was begun, and when someone last changed the alert. */
  digest_at: number | null;
  tried_at: number | null;
  changed_at: number | null;
  /** last_run_at of the job of the hour before: below zero if it was begun and never ended. The same in every row. */
  hour_before: number | null;
};

/** The time an alert's digest is for when it's due: now, or its hour when that was missed. Null when it isn't due. */
function digestSlot(rt: Runtime, alert: Scheduled, now: number): number | null {
  const cfg = JSON.parse(alert.config || "{}") as AlertConfig;
  const hour = Number.isFinite(cfg.hour) ? Number(cfg.hour) : 8;
  const local = localParts(alert.timezone, now);
  const late = (local.hour - hour + 24) % 24;
  if (late > (rt.queriesLeft ? DIGEST_LATE_HOURS : 0)) return null;
  // By the calendar, since an hour more or less on the day the clocks change could be another day.
  const start = zonedTime(alert.timezone, local.year, local.month, local.day - (local.hour < hour ? 1 : 0), hour);
  const slot = late ? start : now;
  const day = localParts(alert.timezone, slot);
  if (cfg.frequency === "weekly" && new Date(Date.UTC(day.year, day.month - 1, day.day)).getUTCDay() !== 1) return null; // Mondays
  // Made, turned on or changed after its hour: that begins with the next one.
  if (late && Math.max(Number(alert.created_at), Number(alert.changed_at ?? 0)) > start) return null;
  // One digest per day, counted by the scheduled sends themselves. `last_triggered_at` also moves when someone presses
  // "Send test", which would otherwise cancel the next morning's digest.
  if (alert.digest_at !== null) return Number(alert.digest_at) <= slot - DIGEST_GAP_MS ? slot : null;
  // A digest an earlier version sent earlier this hour is known from `last_triggered_at` only.
  return !late && alert.last_triggered_at && Number(alert.last_triggered_at) >= start ? null : slot;
}

async function sendDigest(rt: Runtime, alert: AlertRow, site: Site, slot: number, now: number) {
  // One that fails goes behind the others, or it would take the queries of every run.
  if (rt.queriesLeft) await setJobTime(rt.db, `digest-tried:${alert.id}`, now);
  const cfg = JSON.parse(alert.config || "{}") as AlertConfig;
  // The message is built before the claim: if its reports fail, nothing is claimed and the next run tries again.
  const frequency = cfg.frequency === "weekly" ? "weekly" : "daily";
  const message = await digestMessage(rt, site, frequency, slot);
  // One statement, so two instances running the scheduler at once send one digest.
  const claimed = await rt.db.run(
    "INSERT INTO jobs (name, last_run_at) VALUES (?, ?) ON CONFLICT (name) DO UPDATE SET last_run_at = excluded.last_run_at WHERE jobs.last_run_at <= ?",
    [`digest:${alert.id}`, slot, slot - DIGEST_GAP_MS],
  );
  if (!claimed.changes) return;
  await trigger(rt, alert, site, message, () => digestMessage(rt, site, frequency, slot, { revenue: false }));
}

const setJobTime = (db: Database, name: string, at: number) =>
  db.run("INSERT INTO jobs (name, last_run_at) VALUES (?, ?) ON CONFLICT (name) DO UPDATE SET last_run_at = excluded.last_run_at", [name, at]);

/** After someone changed an alert, so that a digest whose hour has passed isn't taken for a late one. */
export const alertChanged = (db: Database, id: string, now = Date.now()) => setJobTime(db, `digest-changed:${id}`, now);

/** Where the checks for traffic spikes stopped for want of queries: the hour they're about, and the next alert (or "done"). */
const SPIKES_STOPPED = "alerts-stopped";
/** An hour that was cut short is finished as long as it's this recent. */
const SPIKES_LATE_HOURS = 3;
/** What one can take. A digest takes 30 with a KPI goal and a second email, for members who may not see revenue. */
const DIGEST_QUERIES = 34;
const SPIKE_QUERIES = 9;

/** Each hour's alerts are a job of their own. */
export const alertsJob = (now: number) => `alerts:${Math.floor(now / 3_600_000)}`;

export async function runScheduledAlerts(rt: Runtime, now = Date.now()) {
  const job = (kind: string) => `LEFT JOIN jobs ${kind} ON ${kind}.name = 'digest-${kind}:' || a.id`;
  const rows = await rt.db.all<Scheduled>(
    `SELECT a.*, s.timezone, sent.last_run_at AS digest_at, tried.last_run_at AS tried_at, changed.last_run_at AS changed_at,
            (SELECT last_run_at FROM jobs WHERE name = ?) AS hour_before
     FROM alerts a JOIN sites s ON s.id = a.site_id LEFT JOIN jobs sent ON sent.name = 'digest:' || a.id ${job("tried")} ${job("changed")}
     WHERE a.enabled = 1 AND a.type IN ('traffic_spike', 'digest')`,
    [alertsJob(now - 3_600_000)],
  );
  const digests = rows
    .filter((a) => a.type === "digest")
    .flatMap((alert) => {
      try {
        const slot = digestSlot(rt, alert, now);
        return slot === null ? [] : [{ alert, at: slot }];
      } catch (err) {
        // A damaged one doesn't stop the others.
        console.error(`[openrev] alert ${alert.id} can't be read:`, err);
        return [];
      }
    })
    .sort((a, b) => Number(a.alert.tried_at ?? 0) - Number(b.alert.tried_at ?? 0));
  const hour = Math.floor(now / 3_600_000);
  const all = rows.filter((a) => a.type === "traffic_spike").sort((a, b) => (a.id < b.id ? -1 : 1));
  let spikes = all.map((alert) => ({ alert, at: now }));
  const [was, next] = (rt.queriesLeft && all.length && (await getInstanceValue(rt.db, SPIKES_STOPPED))?.split(" ")) || [];
  if (next) {
    // What an hour still lacks comes first, and looks at that hour. When that's too long ago, those only come first.
    const left = next === "done" ? [] : all.filter((a) => a.id >= next);
    if (Number(was) === hour) spikes = left.map((alert) => ({ alert, at: now }));
    else if (Number(was) < hour - SPIKES_LATE_HOURS) spikes = [...left, ...all.filter((a) => !left.includes(a))].map((alert) => ({ alert, at: now }));
    else spikes.unshift(...left.map((alert) => ({ alert, at: Number(was) * 3_600_000 + 5 * 60_000 })));
  }

  // The hour before, if its last run was stopped (its claim never ended, job-claims.ts). After this hour's own checks: if
  // it's an alert here that stops the run, it must not keep the others from being checked.
  const before = rt.queriesLeft && Number(rows[0]?.hour_before ?? 0) < 0
    ? all.filter((a) => !spikes.some((s) => s.alert === a && s.at !== now)).map((alert) => ({ alert, at: (hour - 1) * 3_600_000 + 5 * 60_000 }))
    : [];
  spikes.push(...before);

  const sites = new Map<string, Site | null>();
  const each = async ({ alert, at }: { alert: AlertRow; at: number }, fn: (rt: Runtime, alert: AlertRow, site: Site, at: number, now: number) => Promise<unknown>) => {
    if (!sites.has(alert.site_id)) sites.set(alert.site_id, await getSite(rt.db, alert.site_id));
    const site = sites.get(alert.site_id);
    if (!site) return;
    try {
      await fn(rt, alert, site, at, now);
    } catch {
      /* recorded in alert_history by trigger() */
    }
  };
  // A digest first and then the spikes, so that where queries are limited, neither has to wait for all of the others.
  if (digests.length && queriesLeft(rt) >= DIGEST_QUERIES) await each(digests.shift()!, sendDigest);
  const count = spikes.length;
  while (spikes.length && queriesLeft(rt) >= SPIKE_QUERIES) {
    // On D1, looking for ten takes as many queries as looking for one. Sending takes some for each.
    const some = spikes.slice(0, rt.queriesLeft ? 10 : 1);
    const send = new Map<(typeof some)[number], () => Promise<unknown>>();
    await Promise.all(
      some.map((one) =>
        each(one, async (...args) => {
          const alert = await findTrafficSpike(...args);
          if (alert) send.set(one, alert);
        }),
      ),
    );
    for (const one of some) {
      if (send.has(one) && queriesLeft(rt) < SPIKE_QUERIES - 2) break;
      await each(one, async () => send.get(one)?.());
      spikes.shift();
    }
  }
  while (digests.length && queriesLeft(rt) >= DIGEST_QUERIES) await each(digests.shift()!, sendDigest);
  // Written also when they're done: the hour isn't over, and the digests bring this job back.
  if (rt.queriesLeft && count && (spikes.length || digests.length || next)) {
    await setInstanceValue(rt.db, SPIKES_STOPPED, spikes.length ? `${Math.floor(spikes[0].at / 3_600_000)} ${spikes[0].alert.id}` : `${hour} done`);
  }
  // Reached: from here on, what's noted above says how far it got.
  if (before.length && spikes.length <= before.length) await rt.db.run("UPDATE jobs SET last_run_at = ? WHERE name = ? AND last_run_at < 0", [now, alertsJob(now - 3_600_000)]);
  return spikes.length || digests.length ? UNFINISHED : undefined;
}

/** Sends a sample message so users can check their configuration. */
/**
 * Sends a test of the alert, if it was sent fewer than `limit` times in the last `windowMs` (counting every send), and
 * returns false otherwise.
 */
export async function sendTestAlert(rt: Runtime, alert: AlertRow, site: Site, limit: number, windowMs: number): Promise<boolean> {
  const now = Date.now();
  const title = say`✅ OpenRev test alert`;
  const slot = await reserveSend(rt, alert, now, title, windowMs, limit);
  if (!slot) return false;
  let sent: boolean;
  if (alert.type === "digest") {
    const cfg = JSON.parse(alert.config || "{}") as AlertConfig;
    const frequency = cfg.frequency === "weekly" ? "weekly" : "daily";
    let msg: Message;
    try {
      msg = await digestMessage(rt, site, frequency, now);
    } catch (err) {
      // Nothing was sent: the send is given back.
      await rt.db.run("DELETE FROM alert_history WHERE id = ?", [slot.id]).catch(() => {});
      throw err;
    }
    sent = await trigger(rt, alert, site, msg, () => digestMessage(rt, site, frequency, now, { revenue: false }), slot.id);
  } else {
    const msg: Message = {
      title,
      lines: [say`Your ${alert.type === "answer" ? "new answer" : alert.type.replace("_", " ")} alert for ${ours(site.domain)} is set up correctly.`],
      url: dashboardUrl(rt, site),
      event: "test",
      data: { alert_id: alert.id, type: alert.type },
    };
    // Like the real thing, a payment alert's test skips members who can't see revenue.
    sent = await trigger(rt, alert, site, msg, PAYMENT_ALERT_TYPES.includes(alert.type) ? null : undefined, slot.id);
  }
  if (!sent) {
    throw new Error(
      PAYMENT_ALERT_TYPES.includes(alert.type)
        ? "None of these recipients can see revenue on this website, so they don't get payment alerts"
        : "None of these recipients can see this website, so they don't get its alerts",
    );
  }
  return true;
}
