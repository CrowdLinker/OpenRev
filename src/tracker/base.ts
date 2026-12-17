/**
 * The OpenRev address a script was loaded from: everything before "/js/<file>" in its URL, so
 * https://example.com/analytics/js/script.js gives https://example.com/analytics. A script served from any other
 * path gives just the origin. Only http(s) URLs count; anything else gives null.
 */
export function baseOf(url: string | null | undefined, page?: string): string | null {
  if (!url) return null;
  try {
    const u = new URL(url, page);
    if (u.protocol !== "https:" && u.protocol !== "http:") return null;
    const m = /^(.*)\/js\/[^/]*$/.exec(u.pathname);
    return u.origin + (m ? m[1] : "");
  } catch {
    return null;
  }
}
