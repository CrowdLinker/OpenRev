/** What each of the optional files needs to know of a page. Small, because forms are loaded on many of them. */

export function optedOut(): boolean {
  const nav = navigator as Navigator & { globalPrivacyControl?: boolean };
  return nav.globalPrivacyControl === true || nav.doNotTrack === "1" || (window as unknown as { doNotTrack?: string }).doNotTrack === "1";
}

/** A path as OpenRev counts it. */
export function pathOf(path: string): string {
  try {
    path = decodeURI(path);
  } catch {
    /* stays encoded */
  }
  return path.length > 1 && path.slice(-1) === "/" ? path.slice(0, -1) : path;
}

/** Whether the website has its pages in the hash: #/account. */
export const hasRoute = (hash: string) => /^#!?\//.test(hash);
