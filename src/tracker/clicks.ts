/** What the recorder and the heatmap both need to know of a page: its path, and which clicks were in anger or in vain. */

import { FORM_MARK } from "../shared/form-mark";

/** A click without any effect for this long is a dead one. */
const DEAD_MS = 2500;

export function optedOut(): boolean {
  const nav = navigator as Navigator & { globalPrivacyControl?: boolean };
  return nav.globalPrivacyControl === true || nav.doNotTrack === "1" || (window as unknown as { doNotTrack?: string }).doNotTrack === "1";
}

/** The page's path as OpenRev counts it. A path in the hash (#/account) counts too. */
export function paths(at: { pathname: string; hash: string } = location): string[] {
  let path = at.pathname;
  try {
    path = decodeURI(path);
  } catch {
    /* stays encoded */
  }
  if (path.length > 1 && path.slice(-1) === "/") path = path.slice(0, -1);
  return /^#!?\//.test(at.hash) ? [path + at.hash, path] : [path];
}

/** Through the prototype: a form's fields can have any name, such as "closest". */
const closest = (el: Element, selector: string) => Element.prototype.closest.call(el, selector);
const CLICKABLE = 'a,button,summary,[role="button"],[role="link"],[role="tab"],[role="menuitem"],[onclick]';

export interface ClickWatcher {
  active: () => boolean;
  /** A number that goes up with everything that changes on the page. Asked right before the page hears of a click. */
  effects: () => number;
  click: (e: MouseEvent) => void;
  rage: (e: MouseEvent) => void;
  dead: (e: MouseEvent) => void;
}

export function watchClicks(on: ClickWatcher): void {
  let clicks: { x: number; y: number; at: number; href: string }[] = [];
  let raged = 0;
  document.addEventListener(
    "click",
    (e) => {
      // What someone clicks in a form of ours is an answer, and nobody's business here.
      if (!e.isTrusted || !on.active() || (e.target instanceof Element && e.target.hasAttribute(FORM_MARK))) return;
      on.click(e);
      const at = Date.now();
      const { clientX: x, clientY: y } = e;
      const { href } = location;
      // On the next page of a single-page app it starts anew.
      if (clicks.length && clicks[clicks.length - 1].href !== href) [clicks, raged] = [[], 0];
      clicks = clicks.filter((c) => at - c.at < 1000 && Math.abs(c.x - x) < 30 && Math.abs(c.y - y) < 30).concat({ x, y, at, href });
      const target = e.composedPath()[0] as Element;
      const el = target instanceof Element ? target : null;
      // Three quick clicks in one place, except where that's how it's used: steppers, players, selecting text.
      if (clicks.length >= 3 && at - raged > 2000 && !(el && closest(el, "input,textarea,select,video,audio,canvas,[contenteditable]")) && !String(getSelection())) {
        raged = at;
        on.rage(e);
      }
      if (!el || !(closest(el, CLICKABLE) || getComputedStyle(el).cursor === "pointer") || closest(el, "label,input,select,textarea,[download],[target=_blank],a[href^='mailto:'],a[href^='tel:']")) return;
      const before = on.effects();
      setTimeout(() => {
        if (on.active() && on.effects() === before && location.href === href && document.visibilityState === "visible") on.dead(e);
      }, DEAD_MS);
    },
    true,
  );
}
