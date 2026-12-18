/**
 * Proxy sign-in (docs/self-hosting/proxy-sign-in.md): a proxy in front of OpenRev signs people in, and OpenRev's own
 * sign-in pages are off. People who aren't signed in go to the proxy's login page, which sends them back to `next`.
 */
import type { Instance } from "./types";

export type ProxyAuth = NonNullable<Instance["proxyAuth"]>;

const LAST_REDIRECT = "openrev:proxy-login";
/** No second automatic trip to the login page within this time: it would loop if the proxy can't sign people in. */
const LOOP_WINDOW = 60_000;

/** The login page, coming back to the page the person is on (the full URL, prefix included). */
export function proxyLoginHref(proxy: ProxyAuth): string | null {
  if (!proxy.loginUrl) return null;
  try {
    const login = new URL(proxy.loginUrl);
    login.searchParams.set("next", window.location.href);
    return login.toString();
  } catch {
    return null;
  }
}

/**
 * Whether to go to the login page on our own: not if this tab went there less than a minute ago, and not when this tab
 * can't read when it last went (storage blocked), since nothing would then stop a loop. The Sign in button still works.
 */
export function mayRedirectToLogin(): boolean {
  try {
    const last = Number(sessionStorage.getItem(LAST_REDIRECT) || 0);
    return !(Date.now() - last < LOOP_WINDOW);
  } catch {
    return false;
  }
}

/**
 * Goes to the login page, noting the time for mayRedirectToLogin. `auto`: on our own rather than from a click (the
 * caller has checked mayRedirectToLogin), so only if the time could be noted: without it, the next page load would go
 * again. Returns false when it didn't go.
 */
export function redirectToProxyLogin(proxy: ProxyAuth, opts: { auto: boolean }): boolean {
  const href = proxyLoginHref(proxy);
  if (!href) return false;
  try {
    sessionStorage.setItem(LAST_REDIRECT, String(Date.now()));
  } catch {
    if (opts.auto) return false;
  }
  window.location.assign(href);
  return true;
}

/** Signed in: the next time the proxy's session ends, going to the login page is automatic again. */
export function clearProxyLoginGuard() {
  try {
    sessionStorage.removeItem(LAST_REDIRECT);
  } catch {
    // Nothing to clear.
  }
}
