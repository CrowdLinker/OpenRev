/**
 * The dashboard loads a few parts later: the globe, the map, the recording player. After an update of OpenRev those
 * files have new names, so a page that was open before can't load them any more. Then it's loaded again, once.
 */

/** When this tab was last reloaded by itself. index.html has the same rule for the first load. */
const RELOADED = "openrev_reloaded";
const AGAIN_AFTER = 10 * 60_000;

/** Never twice within ten minutes: a part that's missing after a reload won't come with the next one. */
export const mayReload = (last: string | null, now: number) => !Number(last) || Math.abs(now - Number(last)) >= AGAIN_AFTER;

/** Whether `html` is the dashboard, and of another version than the one that began with `script`. */
export const isOther = (html: string, script: string | undefined) => !!script && /<script type="module"/.test(html) && !html.includes(script);

/** Errors of parts that couldn't be loaded, and not of drawing them. Vite tells which. */
const notLoaded = new WeakSet<object>();
/** The page on which something was typed or picked last. */
let touched: string | null = null;

if (typeof window !== "undefined") {
  window.addEventListener("vite:preloadError", (e) => notLoaded.add((e as Event & { payload: Error }).payload));
  window.addEventListener("input", () => (touched = location.pathname), true);
}
/** Something typed may not be saved yet. Whether it was, no one place knows, so all of it counts until another page is open. */
const editing = () => touched === location.pathname;

async function reload(): Promise<boolean> {
  try {
    if (editing() || !mayReload(sessionStorage.getItem(RELOADED), Date.now())) return false;
    // Only for a new version. Without a connection, or with a browser that blocks the file, a reload would only do harm.
    const res = await fetch(location.href, { cache: "no-store", signal: AbortSignal.timeout(5000) });
    const script = document.querySelector<HTMLScriptElement>('script[type="module"][src]')?.src.split("/").pop();
    if (!res.ok || !isOther(await res.text(), script) || editing()) return false;
    sessionStorage.setItem(RELOADED, String(Date.now()));
    location.reload();
    return true;
  } catch {
    // Without storage (some frames have none), there's no telling whether it was reloaded before.
    return false;
  }
}

let going: Promise<boolean> | null = null;
/** Loads the page again if that can help against `error`. False: it stays, and has to say something. */
export async function renew(error: unknown): Promise<boolean> {
  if (!(error instanceof Object) || !notLoaded.has(error)) return false;
  // Several parts can be missing at the same time.
  going ??= reload().finally(() => (going = null));
  return going;
}
