import type { AppConfig, Runtime } from "../context";
export { escapeHtml } from "../lib/html";
import { parseMailbox, sendSmtp, SmtpError, type SmtpConfig } from "../lib/smtp";

/** SMTP settings from the environment. `invalid` says why they can't be used: sending then fails with that message. */
export interface SmtpSettings extends SmtpConfig {
  invalid?: string;
}

export interface SmtpEnv {
  SMTP_HOST?: string;
  SMTP_PORT?: string;
  SMTP_USER?: string;
  SMTP_PASSWORD?: string;
  SMTP_SECURE?: string;
}

/**
 * Reads SMTP_HOST, SMTP_PORT (default 587), SMTP_USER, SMTP_PASSWORD and SMTP_SECURE (`true`: implicit TLS; defaults
 * to true on port 465 only). Undefined when SMTP_HOST isn't set. Invalid values don't throw, so a typo in an optional
 * email setting can't take the instance down: they're reported when sending (and in the Node startup log).
 */
export function smtpConfigFromEnv(env: SmtpEnv): SmtpSettings | undefined {
  const host = env.SMTP_HOST?.trim();
  if (!host) return undefined;
  const problems: string[] = [];
  const portText = env.SMTP_PORT?.trim();
  let port = portText ? Number(portText) : 587;
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    problems.push(`SMTP_PORT must be a port number, not "${portText}"`);
    port = 587;
  }
  const secureText = env.SMTP_SECURE?.trim().toLowerCase();
  if (secureText && secureText !== "true" && secureText !== "false") problems.push(`SMTP_SECURE must be "true" or "false", not "${env.SMTP_SECURE}"`);
  const user = env.SMTP_USER?.trim() || undefined;
  // Passwords are taken as they are: spaces can be part of one.
  const password = env.SMTP_PASSWORD || undefined;
  if (!!user !== !!password) problems.push("set both SMTP_USER and SMTP_PASSWORD, or neither");
  return {
    host,
    port,
    secure: secureText === "true" || (!secureText && port === 465),
    user,
    password,
    ...(problems.length ? { invalid: problems.join("; ") } : {}),
  };
}

/**
 * Which service sends emails: Resend when RESEND_API_KEY is set (it wins when SMTP is configured too, so adding SMTP
 * settings to a working Resend setup changes nothing), otherwise SMTP when SMTP_HOST is set and the runtime can open
 * sockets.
 */
export function emailTransport(rt: Runtime): "resend" | "smtp" | null {
  if (rt.config.resendApiKey) return "resend";
  if (rt.config.smtp && rt.smtpConnect) return "smtp";
  return null;
}

export function emailEnabled(rt: Runtime): boolean {
  return emailTransport(rt) !== null;
}

/** Why the SMTP settings can't send anything, or null. */
export function smtpProblem(config: AppConfig): string | null {
  if (!config.smtp) return null;
  if (config.smtp.invalid) return `The SMTP settings are invalid: ${config.smtp.invalid}.`;
  if (!config.emailFrom) return "OPENREV_EMAIL_FROM is required with SMTP, e.g. OpenRev <analytics@example.com>.";
  if (!parseMailbox(config.emailFrom)) return `OPENREV_EMAIL_FROM isn't a valid sender: ${config.emailFrom}`;
  return null;
}

export interface Email {
  to: string | string[];
  subject: string;
  html: string;
  text?: string;
  headers?: Record<string, string>;
}

const forResend = (rt: Runtime, msg: Email) => ({
  from: rt.config.emailFrom || "OpenRev <onboarding@resend.dev>",
  to: Array.isArray(msg.to) ? msg.to : [msg.to],
  subject: msg.subject,
  html: msg.html,
  text: msg.text,
  ...(msg.headers ? { headers: msg.headers } : {}),
});

async function resend(rt: Runtime, path: string, body: unknown) {
  const res = await fetch(`https://api.resend.com${path}`, {
    method: "POST",
    headers: { Authorization: `Bearer ${rt.config.resendApiKey}`, "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  if (!res.ok) throw new Error(`Email failed (${res.status}): ${(await res.text()).slice(0, 200)}`);
}

/**
 * Sends emails of their own to several people: with Resend in one request, over SMTP one after the other. One the mail
 * server refuses doesn't keep the others from theirs, but when the server can't be reached, it isn't tried again for each.
 */
export async function sendEmails(rt: Runtime, list: Email[]) {
  if (list.length > 1 && emailTransport(rt) === "resend") return resend(rt, "/emails/batch", list.map((m) => forResend(rt, m)));
  let failed: unknown;
  for (const msg of list) {
    try {
      await sendEmail(rt, msg);
    } catch (err) {
      failed ??= err;
      if (!(err instanceof SmtpError && err.code)) break;
    }
  }
  if (failed) throw failed;
}

/**
 * Sends an email with Resend (https://resend.com, plain fetch) or the operator's SMTP server (lib/smtp.ts, over the
 * runtime's sockets). Works on every runtime.
 */
export async function sendEmail(rt: Runtime, msg: Email) {
  const transport = emailTransport(rt);
  if (!transport) throw new Error("Email is not configured. Set RESEND_API_KEY, or SMTP_HOST and OPENREV_EMAIL_FROM.");
  const to = Array.isArray(msg.to) ? msg.to : [msg.to];
  if (transport === "smtp") {
    const problem = smtpProblem(rt.config);
    if (problem) throw new Error(problem);
    await sendSmtp(rt.smtpConnect!, rt.config.smtp!, { from: rt.config.emailFrom!, to, subject: msg.subject, html: msg.html, text: msg.text, headers: msg.headers });
    return;
  }
  await resend(rt, "/emails", forResend(rt, msg));
}
