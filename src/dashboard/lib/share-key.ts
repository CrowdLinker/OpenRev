/**
 * A share link with a password: once it was right, the server gives a key, and each request to that link carries it. Kept
 * for this browser tab only. No cookie, so it works in a frame on another website too.
 */
const name = (token: string) => `openrev:share:${token}`;
/** For browsers that refuse storage in a frame: then the key lasts until the page is loaded again. */
const held = new Map<string, string>();

export function keepShareKey(token: string, key: string) {
  held.set(token, key);
  try {
    sessionStorage.setItem(name(token), key);
  } catch {
    /* ignore */
  }
}

/** The headers a request to `path` needs because of that. */
export function shareHeaders(path: string): Record<string, string> {
  const token = /^\/api\/share\/([^/?]+)\//.exec(path)?.[1];
  if (!token) return {};
  let key = held.get(token) ?? null;
  try {
    key ??= sessionStorage.getItem(name(token));
  } catch {
    /* ignore */
  }
  return key ? { "X-Share-Key": key } : {};
}
