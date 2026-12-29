import { escapeHtml } from "./html";

/**
 * The digest as an email. No pictures, fonts or links to anything outside, and nothing that says whether it was opened
 * or clicked. Colours are set inline for mail apps that drop the style sheet, and dark ones come from it.
 */

export interface DigestStat {
  label: string;
  value: string;
  /** "▲ 12%", or empty. */
  change: string;
}
export interface DigestView {
  website: string;
  period: string;
  /** Why the week was as it was (lib/why.ts), and what to look at. Empty in the daily digest. */
  why: string[];
  look: { text: string; url?: string }[];
  stats: DigestStat[];
  sources: { name: string; detail: string }[];
}

const FONT = "-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif";

/** What an alert email ends with, and the reader's own link to stop it, if there can be one. */
export interface EmailFooter {
  text: string;
  stop?: string;
}
export const footerHtml = (f: EmailFooter, link = "") => `${escapeHtml(f.text)}${f.stop ? `<br><a href="${escapeHtml(f.stop)}"${link}>Stop these emails</a>` : ""}`;
export const footerText = (f: EmailFooter) => `${f.text}${f.stop ? `\nStop these emails: ${f.stop}` : ""}`;

export function digestHtml(d: DigestView, url: string | undefined, footer: EmailFooter): string {
  const e = escapeHtml;
  const heading = (text: string) => `<h2 class="soft" style="margin:28px 0 8px;font-size:13px;font-weight:600;color:#52525b">${e(text)}</h2>`;
  const stat = (s: DigestStat) =>
    `<tr><td class="line" style="padding:9px 0;border-bottom:1px solid #e4e4e7">${e(s.label)}</td><td class="line" align="right" style="padding:9px 0 9px 12px;border-bottom:1px solid #e4e4e7;font-weight:600">${e(s.value)}${s.change ? ` <span class="soft" style="font-weight:400;color:#52525b;white-space:nowrap">${e(s.change)}</span>` : ""}</td></tr>`;
  const source = (s: { name: string; detail: string }) =>
    `<tr><td class="line" style="padding:9px 0;border-bottom:1px solid #e4e4e7;word-break:break-word">${e(s.name)}</td><td class="line soft" align="right" style="padding:9px 0 9px 12px;border-bottom:1px solid #e4e4e7;color:#52525b">${e(s.detail)}</td></tr>`;
  const table = (rows: string) => `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="border-collapse:collapse;font-size:15px;line-height:1.4">${rows}</table>`;
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="color-scheme" content="light dark">
<meta name="supported-color-schemes" content="light dark">
<title>${e(d.website)}</title>
<style>
:root{color-scheme:light dark}
@media (prefers-color-scheme:dark){
.page{background:#18181b!important}
.text{color:#f4f4f5!important}
.soft{color:#a1a1aa!important}
.line{border-color:#3f3f46!important}
.link{color:#a5b4fc!important}
}
</style>
</head>
<body class="page" style="margin:0;padding:0;background:#ffffff">
<table role="presentation" class="page" width="100%" cellpadding="0" cellspacing="0" style="background:#ffffff"><tr><td align="center" style="padding:24px 20px">
<div class="text" style="max-width:560px;margin:0 auto;text-align:left;font-family:${FONT};font-size:16px;line-height:1.5;color:#18181b">
<p class="soft" style="margin:0 0 ${d.why.length ? 12 : 4}px;font-size:14px;color:#52525b">${e(d.website)} · ${e(d.period)}</p>
${d.why.map((s, i) => (i ? `<p style="margin:0 0 6px">${e(s)}</p>` : `<h1 style="margin:0 0 10px;font-size:21px;line-height:1.35;font-weight:600">${e(s)}</h1>`)).join("\n")}
${d.look.length ? heading("Worth a look") + d.look.map((l) => `<p style="margin:0 0 6px">${e(l.text)}${l.url ? ` <a class="link" href="${e(l.url)}" style="color:#4338ca;white-space:nowrap">Open</a>` : ""}</p>`).join("\n") : ""}
${heading("In numbers")}
${table(d.stats.map(stat).join("\n"))}
${d.sources.length ? heading("Top sources") + table(d.sources.map(source).join("\n")) : ""}
${url ? `<p style="margin:24px 0 0"><a class="link" href="${e(url)}" style="color:#4338ca;font-weight:600">Open the dashboard</a></p>` : ""}
<p class="soft" style="margin:32px 0 0;font-size:13px;color:#52525b">${footerHtml(footer, ' class="soft" style="color:#52525b"')}</p>
</div>
</td></tr></table>
</body>
</html>`;
}

export function digestText(d: DigestView, url: string | undefined, footer: EmailFooter): string {
  const parts = [
    `${d.website} · ${d.period}`,
    d.why.join("\n"),
    d.look.length ? ["WORTH A LOOK", ...d.look.flatMap((l) => [`- ${l.text}`, ...(l.url ? [`  ${l.url}`] : [])])].join("\n") : "",
    ["IN NUMBERS", ...d.stats.map((s) => `${s.label}: ${s.value}${s.change ? ` (${s.change})` : ""}`)].join("\n"),
    d.sources.length ? ["TOP SOURCES", ...d.sources.map((s) => `- ${s.name}: ${s.detail}`)].join("\n") : "",
    url ? `Open the dashboard: ${url}` : "",
    footerText(footer),
  ];
  return parts.filter(Boolean).join("\n\n");
}
