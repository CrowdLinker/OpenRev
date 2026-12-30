/**
 * The Content-Security-Policy of the dashboard's HTML. The dashboard shows text that visitors, providers and other
 * members wrote, so the policy is a second line of defence: a script that got into a page doesn't run, and can't send
 * anything to another server.
 */

const INLINE_SCRIPT = /<script(?![^>]*\ssrc\s*=)[^>]*>([\s\S]*?)<\/script>/gi;

let last: { html: string; hashes: Promise<string[]> } | null = null;

async function sha256Base64(text: string): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)));
  return btoa(String.fromCharCode(...digest));
}

/** The hashes of the inline scripts in `html`: the only inline scripts the page may run (the theme, in index.html). */
function inlineScripts(html: string): Promise<string[]> {
  // Every page is the same build's index.html, so the last answer is nearly always the one needed.
  if (last?.html !== html) last = { html, hashes: Promise.all([...html.matchAll(INLINE_SCRIPT)].map((m) => sha256Base64(m[1]))) };
  return last.hashes;
}

/**
 * The policy for `html` (index.html as built, before its <base href> is set) at `path`. Styles may be inline: the
 * charts and the live badge's preview use them. Images can come from any https site: profile pictures do. Public share
 * pages may be embedded in other sites, like X-Frame-Options says.
 *
 * A recording is drawn in a frame without scripts, which has its page's policy. Recorded pages take styles and fonts
 * from other servers, so the pages of a recording and of heatmaps may load those too. Scripts stay as strict as everywhere.
 * On a demo instance's share link they're as strict as every other share page: it's public, and may be in a frame. There a
 * recorded page has the styles that are in the recording, and none from other servers.
 */
export async function pagePolicy(html: string, path: string): Promise<string> {
  const scripts = (await inlineScripts(html)).map((hash) => ` 'sha256-${hash}'`).join("");
  const elsewhere = !path.startsWith("/share/") && /\/sites\/[^/]+\/(recordings\/[^/]+|heatmaps)$/.test(path) ? " https:" : "";
  return [
    "default-src 'self'",
    `script-src 'self'${scripts}`,
    `style-src 'self' 'unsafe-inline'${elsewhere}`,
    "img-src 'self' data: https:",
    `font-src 'self' data:${elsewhere}`,
    "connect-src 'self'",
    "object-src 'none'",
    "base-uri 'self'",
    "form-action 'self'",
    ...(path.startsWith("/share/") ? [] : ["frame-ancestors 'none'"]),
  ].join("; ");
}
