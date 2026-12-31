/**
 * For websites that show the versions of a test, or what a flag turns on, in their own code: on a server, at the edge or
 * in the browser. It's built into one file without dependencies, which people download from their own OpenRev and keep
 * next to their code: /js/openrev-tests.mjs (docs/tracking/tests-in-code.md). Its types are in openrev-tests.d.mts.
 *
 * A page never waits long for it and never breaks because of it: without an answer from OpenRev, everyone gets the
 * original, and nobody counts.
 */
import { onPage } from "../shared/forms";
import { isUnit, PREVIEW_PARAM, pickVersion, readPreview, type LiveTests, type Pick } from "../shared/tests";
import { pathOf } from "../tracker/page";

export interface Options {
  url: string;
  website: string;
  setCookie?: boolean;
  timeout?: number;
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
/** The tracker makes the visitor's id. Where something blocks it, the page goes on after this. */
const TRACKER_MS = 1000;

const cookieIn = (cookies: string, name: string) => new RegExp("(?:^|;\\s*)" + name + "=([^;]*)").exec(cookies)?.[1] ?? null;
const idIn = (cookies: string) => [VISITOR, "datafast_visitor_id"].map((name) => cookieIn(cookies, name)).find(isUnit) ?? null;

export function openrevTests({ url, website, setCookie = false, timeout = 1000 }: Options) {
  const address = `${url.replace(/\/+$/, "")}/api/tests/${encodeURIComponent(website)}`;
  let last: LiveTests | null = null;
  let next = 0;

  async function ask(query = ""): Promise<LiveTests | null> {
    try {
      // Next.js would keep the answer by itself, in some versions for good.
      const init = { signal: AbortSignal.timeout(timeout), next: { revalidate: 0 } } as RequestInit;
      const res = await fetch(address + query, init);
      const answer = res.ok ? ((await res.json()) as LiveTests) : null;
      return answer && Array.isArray(answer.tests) ? answer : null;
    } catch {
      return null;
    }
  }

  /** Requests don't wait for each other's answer: some platforms (Cloudflare Workers) don't allow that. */
  async function live(preview: ReturnType<typeof readPreview>): Promise<LiveTests | null> {
    if (Date.now() >= next) {
      // Whoever comes in the meantime gets the last answer.
      if (last) next = Date.now() + RETRY_MS;
      const answer = await ask();
      next = Date.now() + (answer ? KEEP_MS : RETRY_MS);
      last = answer ?? last;
    }
    // A draft isn't in the list. Its link has a secret that shows it.
    const draft = preview?.secret && !last?.tests.some(({ key }) => key === preview.key);
    return (draft && (await ask(`?preview=${encodeURIComponent(preview.secret!)}`))) || last;
  }

  function versions(list: LiveTests | null, unit: string | null, paths: () => string[], preview: ReturnType<typeof readPreview>, cookie: string | null = null): Versions {
    const pick = (key: string): Pick | null => {
      const test = list?.tests.find((t) => t.key === key);
      return test && onPage({ include: test.pages ?? [], exclude: test.not ?? [] }, ...paths()) ? pickVersion(test, unit, Date.now(), preview) : null;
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
    async forRequest(request: Request | RequestLike): Promise<Versions> {
      const { headers } = request;
      const header = (name: string) => {
        const value = typeof headers.get === "function" ? (headers as Headers).get(name) : (headers as Record<string, string | string[] | undefined>)[name];
        return (Array.isArray(value) ? value.join("; ") : value) ?? "";
      };
      // In Express, `url` and `path` leave out where a router is mounted.
      const { originalUrl, path: page, query } = request as RequestLike;
      const asked = originalUrl ?? page ?? request.url;
      if (!asked) throw new Error("openrev-tests: say which page this is, with `url` or `path`");
      const at = new URL(asked, `http://${header("host") || "localhost"}`);
      const param = (name: string) => {
        const value = at.searchParams.get(name) ?? (query as Record<string, unknown> | undefined)?.[name];
        return typeof value === "string" ? value : null;
      };
      const preview = readPreview(param(PREVIEW_PARAM));
      const list = await live(preview);
      // Without cookies a version holds for a visit, and only the browser knows that.
      let unit = !list || list.visits ? null : idIn(header("cookie"));
      let cookie: string | null = null;
      if (list && !list.visits && !unit) {
        // From another website of the owner. The tracker takes it over too.
        const given = param("_or_vid");
        if (isUnit(given)) unit = given;
        if (setCookie && list.tests.length && !preview) {
          unit ??= crypto.randomUUID();
          const root = list.domain.replace(/^www\./, "");
          const host = (header("host") || at.host).replace(/:\d+$/, "");
          const secure = at.protocol === "https:" || header("x-forwarded-proto").startsWith("https");
          // As the tracker does it, so that it goes on with this id.
          cookie = `${VISITOR}=${unit}; Max-Age=${YEAR}; Path=/; SameSite=Lax${secure ? "; Secure" : ""}${root.includes(".") && `.${host}`.endsWith(`.${root}`) ? `; Domain=${root}` : ""}`;
        }
      }
      const path = pathOf(at.pathname);
      return versions(list, unit, () => [path], preview, cookie);
    },

    /** The versions for whoever has this page open, in the browser. */
    async forPage(): Promise<Versions> {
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
        // A browser that refuses cookies has another id on the next page.
        unit = id ? (idIn(document.cookie) === id ? id : null) : (tracker()?.getSessionId?.() ?? null);
      }
      const paths = () => {
        const path = pathOf(location.pathname);
        return location.hash ? [path, path + location.hash.split("?")[0]] : [path];
      };
      return versions(list, unit, paths, preview);
    },
  };
}
