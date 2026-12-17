/**
 * The path OpenRev is served under: "" at the root of a domain, "/analytics" at example.com/analytics. The server
 * writes it into the page's <base href> on every load (src/server/lib/base-path.ts), so one build works under any path.
 */
export const BASE: string = (() => {
  try {
    const el = document.querySelector("base");
    if (!el) return "";
    const path = new URL(el.href).pathname.replace(/\/+$/, "");
    return /^(\/[A-Za-z0-9._~-]+)*$/.test(path) ? path : "";
  } catch {
    return "";
  }
})();

/** A path on this OpenRev instance ("/api/...", "/js/...", "/login"), with the prefix. */
export const url = (path: string) => BASE + path;

/** This instance's public address, prefix included, e.g. https://example.com/analytics. */
export const publicBase = () => window.location.origin + BASE;

/**
 * Where tracking scripts are loaded from: TRACKER_URL when the instance sets one, else this instance's own address.
 * Snippets that other websites embed use it.
 */
export const trackerBase = (instance: { trackerUrl?: string | null } | null | undefined) => instance?.trackerUrl || publicBase();
