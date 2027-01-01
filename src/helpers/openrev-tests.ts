/**
 * For websites that show the versions of a test, or what a flag turns on, in their own code: on a server, at the edge or
 * in the browser. It's built into one file without dependencies, which people download from their own OpenRev and keep
 * next to their code: /js/openrev-tests.mjs (docs/tracking/tests-in-code.md). Its types are in openrev-tests.d.mts.
 *
 * A page never waits long for it and never breaks because of it: without an answer from OpenRev, everyone gets the
 * original, and nobody counts.
 */
import { isOnPage, isUnit, PREVIEW_PARAM, pickVersion, readPreview, type LiveTests, type Pick } from "../shared/tests";
import { pathOf } from "../tracker/page";

export interface Options {
  url: string;
  website: string;
  setCookie?: boolean;
  timeout?: number;
  serverKey?: string;
}

export interface Who {
  user?: string | number | null;
}

export interface RequestLike {
  headers: Headers | Record<string, string | string[] | undefined>;
  url?: string;
  originalUrl?: string;
  path?: string;
  query?: unknown;
}

export interface Versions {
  on(key: string): boolean;
  mark(key: string): string;
  cookie: string | null;
}

const VISITOR = "openrev_visitor_id";
const YEAR = 31_536_000;
/** How long an answer is used, and how long to wait after none came. */
const KEEP_MS = 30_000;
const RETRY_MS = 10_000;
/** Anyone can make up a draft's link. Each one would be a question to OpenRev, so no more than these are asked a second. */
const MADE_UP = 5;
/** The tracker makes the visitor's id. Where something blocks it, the page goes on after this. */
const TRACKER_MS = 1000;

const cookieIn = (cookies: string, name: string) => new RegExp("(?:^|;\\s*)" + name + "=([^;]*)").exec(cookies)?.[1] ?? null;
const idIn = (cookies: string) => [VISITOR, "datafast_visitor_id"].map((name) => cookieIn(cookies, name)).find(isUnit) ?? null;

export function openrevTests({ url, website, setCookie = false, timeout = 1000, serverKey }: Options) {
  const base = url.replace(/\/+$/, "");
  const id = encodeURIComponent(website);
  /** Secrets that showed a draft. Those are always asked for: the draft may have changed. */
  const known = new Set<string>();
  let second = 0;
  let guesses = 0;

  async function ask<T>(address: string, headers?: Record<string, string>): Promise<T | null> {
    try {
      // Next.js would keep the answer by itself, in some versions for good.
      const init = { headers, signal: AbortSignal.timeout(timeout), next: { revalidate: 0 } } as RequestInit;
      const res = await fetch(base + address, init);
      if (headers && !res.ok) console.warn(`openrev-tests: OpenRev answered ${res.status} for the lists of people. Check \`serverKey\``);
      return res.ok ? ((await res.json()) as T) : null;
    } catch {
      return null;
    }
  }
  const asList = (answer: LiveTests | null) => (answer && Array.isArray(answer.tests) ? answer : null);

  /**
   * Keeps an answer for a while, and goes on with it when no new one comes. Requests don't wait for each other's answer:
   * some platforms (Cloudflare Workers) don't allow that.
   */
  function kept<T>(get: () => Promise<T | null>) {
    let last: T | null = null;
    let next = 0;
    return {
      last: () => last,
      async latest(): Promise<T | null> {
        if (Date.now() >= next) {
          // Whoever comes in the meantime gets the last answer.
          if (last) next = Date.now() + RETRY_MS;
          const answer = await get();
          next = Date.now() + (answer ? KEEP_MS : RETRY_MS);
          last = answer ?? last;
        }
        return last;
      },
    };
  }
  const tests = kept(async () => asList(await ask(`/api/tests/${id}`)));
  /** Who has a flag whatever its share. Only a server may know them, so the public list doesn't have them. */
  const people = kept(async () => (await ask<{ data?: Record<string, string[]> }>(`/api/v1/flags/people?websiteId=${id}`, { Authorization: `Bearer ${serverKey}` }))?.data ?? null);

  const mayAsk = (secret: string): boolean => {
    if (known.has(secret)) return true;
    const now = Math.floor(Date.now() / 1000);
    if (now !== second) [second, guesses] = [now, 0];
    return ++guesses <= MADE_UP;
  };
  /** A draft isn't in the list. Its link has a secret that shows it, and is asked for at the same time: a page waits once. */
  async function live(preview: ReturnType<typeof readPreview>): Promise<LiveTests | null> {
    const has = (from: LiveTests | null) => !!from?.tests.some((t) => t.key === preview?.key);
    const secret = (!has(tests.last()) && preview?.secret) || null;
    const [list, draft] = await Promise.all([tests.latest(), secret && mayAsk(secret) ? ask<LiveTests>(`/api/tests/${id}?preview=${encodeURIComponent(secret)}`).then(asList) : null]);
    if (secret && list && !has(list) && has(draft) && known.size < 1000) known.add(secret);
    return draft ?? list;
  }

  function versions(list: LiveTests | null, unit: string | null, paths: () => string[], preview: ReturnType<typeof readPreview>, cookie: string | null = null, listed: (key: string) => boolean = () => false): Versions {
    // Once for the whole page: a test that ends between `mark` and `on` would count someone for what they didn't see.
    const now = Date.now();
    const pick = (key: string): Pick | null => {
      const test = list?.tests.find((t) => t.key === key);
      if (!test || !isOnPage(test, ...paths())) return null;
      // On the list, someone has a flag whatever its share. Whoever opens a preview wants to see that one.
      return test.kind === "flag" && preview?.key !== key && listed(key) ? { version: "on", counted: false } : pickVersion(test, unit, now, preview);
    };
    return {
      on: (key) => ["new", "on"].includes(pick(key)?.version ?? ""),
      mark(key) {
        const picked = pick(key);
        return picked?.counted ? `${key}:${picked.version}` : "";
      },
      cookie,
    };
  }

  return {
    /** The versions for whoever sent this request. */
    async forRequest(request: Request | RequestLike, { user }: Who = {}): Promise<Versions> {
      const { headers } = request;
      const header = (name: string) => {
        const value = typeof headers.get === "function" ? (headers as Headers).get(name) : (headers as Record<string, string | string[] | undefined>)[name];
        return (Array.isArray(value) ? value.join("; ") : value) ?? "";
      };
      // In Express, `url` and `path` leave out where a router is mounted.
      const { originalUrl, path: given, query } = request as RequestLike;
      const asked = originalUrl ?? given ?? request.url;
      if (asked === undefined) throw new Error("openrev-tests: say which page this is, with `url` or `path`");
      // Taken apart here: `new URL` throws at what some scanners send, such as `//`, and reads another path than the
      // website's own code does. Nobody may stop a server with an address.
      const [, scheme = "", authority = "", page = "", search = ""] = /^(?:([a-z][a-z0-9+.-]*):\/\/([^/?#]*))?([^?#]*)(?:\?([^#]*))?/i.exec(asked) ?? [];
      const params = new URLSearchParams(search);
      const param = (name: string) => {
        const value = params.get(name) ?? (query as Record<string, unknown> | undefined)?.[name];
        return typeof value === "string" ? value : null;
      };
      const preview = readPreview(param(PREVIEW_PARAM));
      const person = user === null || user === undefined || user === "" ? null : String(user);
      const [list, lists] = await Promise.all([live(preview), person !== null && serverKey ? people.latest() : null]);
      // Without cookies a version holds for a visit, and only the browser knows that.
      let unit = !list || list.visits ? null : idIn(header("cookie"));
      let cookie: string | null = null;
      if (list && !list.visits && !unit) {
        // From another website of the owner. The tracker takes it over too.
        const brought = param("_or_vid");
        if (isUnit(brought)) unit = brought;
        if (setCookie && list.tests.length && !preview) {
          unit ??= crypto.randomUUID();
          const root = list.domain.replace(/^www\./, "");
          const host = (header("host") || authority).replace(/:\d+$/, "");
          const secure = scheme.toLowerCase() === "https" || header("x-forwarded-proto").startsWith("https");
          // As the tracker does it, so that it goes on with this id.
          cookie = `${VISITOR}=${unit}; Max-Age=${YEAR}; Path=/; SameSite=Lax${secure ? "; Secure" : ""}${root.includes(".") && `.${host}`.endsWith(`.${root}`) ? `; Domain=${root}` : ""}`;
        }
      }
      const path = pathOf(page || "/");
      return versions(list, unit, () => [path], preview, cookie, (key) => !!lists && Object.hasOwn(lists, key) && lists[key].includes(person!));
    },

    /** The versions for whoever has this page open, in the browser. */
    async forPage(): Promise<Versions> {
      if (serverKey) throw new Error("openrev-tests: `serverKey` is for your server only. Here every visitor could read it: take it out, and make a new key");
      // The line in the page's head (shared/tests-line.ts) takes it out of the address and keeps it here.
      const stored = () => {
        try {
          return sessionStorage.getItem("openrev_preview");
        } catch {
          return null;
        }
      };
      const preview = readPreview(new URLSearchParams(location.search).get(PREVIEW_PARAM) ?? new RegExp(`[#&]${PREVIEW_PARAM}=([^&]+)`).exec(location.hash)?.[1] ?? stored());
      const list = await live(preview);
      const tracker = () => (window as unknown as { openrev?: { getVisitorId?: () => string | null; getSessionId?: () => string } }).openrev;
      let unit: string | null = null;
      if (list?.tests.length && !preview) {
        for (const end = Date.now() + TRACKER_MS; !tracker()?.getSessionId && Date.now() < end; ) await new Promise((go) => setTimeout(go, 20));
        const id = tracker()?.getVisitorId?.();
        // Where a version holds for a visit, it's the visit's id, also for someone the tracker knows: that's how they count.
        // A browser that refuses cookies has another id on the next page.
        unit = id && !list.visits ? (idIn(document.cookie) === id ? id : null) : (tracker()?.getSessionId?.() ?? null);
      }
      const paths = () => {
        const path = pathOf(location.pathname);
        return location.hash ? [path, path + location.hash.split("?")[0]] : [path];
      };
      return versions(list, unit, paths, preview);
    },
  };
}
