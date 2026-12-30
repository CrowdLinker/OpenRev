/**
 * Downloads an export part by part (the server's routes/export.ts). No browser APIs beyond fetch's types, so tests run
 * it under Node.
 */
import { createPace } from "../../shared/pace";
import { databaseTime, retryDelayMs, sleep as wait } from "./requests";

/** How far a download is. It can go on from here after an error. */
export interface Download {
  parts: Blob[];
  /** Rows so far. */
  rows: number;
  /** Rows there were when it began. */
  total: number | null;
  /** Where the next part starts. Null before the first one. */
  after: string | null;
  done: boolean;
  file: string;
  /** The first day that still has its visits, when the period starts before it. */
  fromDate: string | null;
}

export const newDownload = (): Download => ({ parts: [], rows: 0, total: null, after: null, done: false, file: "export", fromDate: null });

/** How often a part is asked for again. A busy database refuses for up to 10 seconds, and can do so several times. */
export const PART_TRIES = 6;

/** The path of a part. */
export function partPath(path: string, opts: { format: "csv" | "json"; from?: string; to?: string }, after: string | null): string {
  const q = new URLSearchParams({ part: "1", format: opts.format });
  if (opts.from) q.set("from", opts.from);
  if (opts.to) q.set("to", opts.to);
  if (after) q.set("after", after);
  return `${path}?${q}`;
}

/**
 * Gets what's missing. Throws when a part doesn't come, with everything before it kept in `d`: so a file that isn't
 * complete is never saved, and doesn't have to start over.
 */
export async function download(d: Download, get: (after: string | null) => Promise<Response>, onProgress: () => void, signal?: AbortSignal, sleep: typeof wait = wait): Promise<void> {
  // D1 is left alone in between, as shared/pace.ts says: it would refuse visits otherwise. Other databases send no time.
  const pace = createPace(0);
  while (!d.done) {
    const part = await onePart(() => get(d.after), signal, sleep);
    const { headers } = part.res;
    const next = headers.get("X-Next");
    const rows = Number(headers.get("X-Rows") ?? NaN);
    // A proxy that takes headers away would make a part look like the last one.
    if (!Number.isInteger(rows) || (d.after === null && !headers.has("X-Total-Rows")) || (!next && !headers.has("X-Last")))
      throw new Error("The answer doesn't say whether it's complete. If OpenRev is behind a proxy, it has to pass on the X-Rows, X-Next, X-Last and X-Total-Rows headers");
    if (d.after === null) {
      d.total = Number(headers.get("X-Total-Rows"));
      d.file = /filename="([^"]+)"/.exec(headers.get("Content-Disposition") ?? "")?.[1] ?? d.file;
      d.fromDate = headers.get("X-From-Date");
    }
    d.parts.push(part.blob);
    d.rows = rows;
    d.after = next;
    d.done = !next;
    onProgress();
    const ms = databaseTime(headers.get("Server-Timing"));
    if (ms) pace.worked(ms);
    const rest = pace.rest();
    if (!d.done && rest > 0) await sleep(rest, signal);
  }
}

async function onePart(get: () => Promise<Response>, signal: AbortSignal | undefined, sleep: typeof wait) {
  for (let i = 1; ; i++) {
    let problem: Error;
    let retryAfter: string | null = null;
    try {
      const res = await get();
      // The whole body, so that one that breaks off is asked for again.
      if (res.ok) return { res, blob: await res.blob() };
      const text = await res.text();
      let message = text;
      try {
        message = (JSON.parse(text) as { error?: string }).error ?? text;
      } catch {
        // Not from OpenRev.
      }
      problem = new Error(message.slice(0, 300) || `The server answered ${res.status}`);
      // Asking again helps when the server is busy or restarting, not when it says no.
      if (res.status < 500 && res.status !== 429) throw Object.assign(problem, { final: true, startAgain: res.status === 409 });
      retryAfter = res.headers.get("Retry-After");
    } catch (err) {
      if (signal?.aborted || (err as { final?: boolean }).final) throw err;
      problem = err as Error;
    }
    if (i >= PART_TRIES) throw problem;
    await sleep(retryDelayMs(retryAfter), signal);
  }
}
