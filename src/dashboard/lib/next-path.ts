/**
 * Where to go after signing in: `?next=` in `search` when it's a page on this site, else the dashboard. Read the way a
 * browser reads addresses, so nothing that looks like a path can lead to another site. `origin` is this site's.
 */
export function nextPathFrom(search: string, origin: string): string {
  const next = new URLSearchParams(search).get("next");
  if (!next?.startsWith("/")) return "/";
  let to: URL;
  try {
    to = new URL(next, origin);
  } catch {
    return "/";
  }
  // Not back to the sign-in page either.
  if (to.origin !== origin || to.pathname.startsWith("//") || /^\/login\/?$/i.test(to.pathname)) return "/";
  return to.pathname + to.search + to.hash;
}
