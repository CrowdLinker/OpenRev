import { useCallback, useEffect, useRef, useState } from "react";
import { url } from "./base";
import { BUSY_RETRIES, createLimiter, databaseTime, isBusyWebsite, isStatsRequest, MAX_STATS_REQUESTS, retryDelayMs, sleep } from "./requests";
import { noticeClosedLink, shareHeaders } from "./share-key";

export class ApiError extends Error {
  constructor(
    message: string,
    public status: number,
    /** The response body, for errors that carry more than a message. */
    public data?: unknown,
  ) {
    super(message);
  }
}

type Method = "GET" | "POST" | "PATCH" | "DELETE";

const statsRequests = createLimiter(MAX_STATS_REQUESTS);

/**
 * Calls the API. `path` is a path on this instance ("/api/..."); the prefix it's served under is added here.
 * Reports run a few at a time (lib/requests.ts), and a GET the server answers with 503 (its database is busy for a
 * moment) is tried again after the Retry-After it sends. `first` is for the top of a page: those go before its other reports.
 */
export async function api<T = unknown>(path: string, opts: { method?: Method; body?: unknown; signal?: AbortSignal; first?: boolean } = {}): Promise<T> {
  const method = opts.method ?? (opts.body !== undefined ? "POST" : "GET");
  const send = async () => {
    const res = await fetch(url(path), {
      method,
      headers: { ...shareHeaders(path), ...(opts.body !== undefined ? { "Content-Type": "application/json" } : {}) },
      body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
      credentials: "same-origin",
      signal: opts.signal,
    });
    const text = await res.text();
    const timing = res.headers.get("Server-Timing");
    const ms = databaseTime(timing);
    if (isStatsRequest(method, path) && (res.ok || ms !== null)) statsRequests.took(ms, isBusyWebsite(timing));
    // Said before another report can take this one's place: those would be refused as well.
    if (isStatsRequest(method, path) && res.status === 503) statsRequests.refused(retryDelayMs(res.headers.get("Retry-After")));
    return { res, text };
  };
  let res: Response;
  let text: string;
  for (let attempt = 0; ; attempt++) {
    ({ res, text } = isStatsRequest(method, path) ? await statsRequests.run(send, opts.signal, opts.first) : await send());
    if (res.status !== 503 || method !== "GET" || attempt >= BUSY_RETRIES) break;
    // A report waits in the queue, together with the page's other reports.
    if (!isStatsRequest(method, path)) await sleep(retryDelayMs(res.headers.get("Retry-After")), opts.signal);
  }
  let data: unknown = {};
  try {
    data = text ? JSON.parse(text) : {};
  } catch {
    data = { error: text };
  }
  if (!res.ok) {
    const message = (data as { error?: string })?.error || res.statusText || "Request failed";
    if (res.status === 401 && !path.startsWith("/api/auth") && !path.startsWith("/api/share")) {
      window.dispatchEvent(new CustomEvent("openrev:unauthorized"));
    }
    noticeClosedLink(path, res.status, data);
    throw new ApiError(message, res.status, data);
  }
  return data as T;
}

export interface ApiState<T> {
  data: T | undefined;
  error: Error | undefined;
  loading: boolean;
  reload: () => void;
  /** Replaces the data without a request (e.g. after fetching it elsewhere). */
  setData: (d: T) => void;
}

/** Fetches `path` (re-fetching when it changes), keeping previous data while reloading. */
export function useApi<T>(path: string | null, opts: { poll?: number; first?: boolean } = {}): ApiState<T> {
  const [data, setData] = useState<T>();
  const [error, setError] = useState<Error>();
  const [loading, setLoading] = useState(!!path);
  const [nonce, setNonce] = useState(0);
  const lastPath = useRef<string | null>(null);

  useEffect(() => {
    if (!path) {
      setLoading(false);
      return;
    }
    const ctrl = new AbortController();
    let alive = true;
    if (lastPath.current !== path) setLoading(true);
    lastPath.current = path;
    const load = (background = false) => {
      if (!background) setLoading(true);
      api<T>(path, { signal: ctrl.signal, first: opts.first })
        .then((d) => {
          if (!alive) return;
          setData(d);
          setError(undefined);
          setLoading(false);
        })
        .catch((e) => {
          if (!alive || (e as Error).name === "AbortError") return;
          setError(e as Error);
          setLoading(false);
        });
    };
    load();
    const timer = opts.poll ? setInterval(() => document.visibilityState === "visible" && load(true), opts.poll) : null;
    return () => {
      alive = false;
      ctrl.abort();
      if (timer) clearInterval(timer);
    };
  }, [path, nonce, opts.poll, opts.first]);

  const reload = useCallback(() => setNonce((n) => n + 1), []);
  return { data, error, loading, reload, setData };
}

export function useLocalStorage<T>(key: string, initial: T): [T, (v: T) => void] {
  const read = (k: string): T => {
    try {
      const raw = localStorage.getItem(k);
      return raw ? (JSON.parse(raw) as T) : initial;
    } catch {
      return initial;
    }
  };
  // Keyed state: when the key changes (e.g. once the site id loads) re-read the stored value.
  const [state, setState] = useState(() => ({ key, value: read(key) }));
  const value = state.key === key ? state.value : read(key);
  if (state.key !== key) setState({ key, value });
  const set = useCallback(
    (v: T) => {
      setState({ key, value: v });
      try {
        localStorage.setItem(key, JSON.stringify(v));
      } catch {
        /* ignore */
      }
    },
    [key],
  );
  return [value, set];
}
