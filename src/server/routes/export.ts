import type { Context } from "hono";
import type { AppEnv } from "../context";
import { unlimitedReads } from "../db/types";
import { inBackground } from "../db/while-busy";
import { sha256Hex } from "../lib/crypto";
import { csvHeaders, csvRow } from "../lib/csv";
import { formatLocalDate, zonedTime } from "../lib/time";
import type { At, ExportPage, ExportRange, ExportSource } from "../services/export";
import type { Site } from "../services/sites";
import { fail } from "./helpers";

/**
 * Sends a table as CSV or JSON, page by page as it's read (services/export.ts).
 *
 * A download comes whole, or in parts (`?part=1`). The dashboard asks for parts: a Worker may only work so long and send
 * so many queries per request, and Vercel ends a request after some minutes. The parts one after another are the file.
 * Each says where the next one starts (X-Next), and the last one that it's the last (X-Last). The first says how many rows there are
 * (X-Total-Rows), and so does the name of a whole file. One that breaks half way ends with an error, not like a file
 * that's complete.
 *
 * On Cloudflare's Free plan a request may compute for 10 ms and is stopped after that, so there a part has fewer rows
 * and only a file that fits in one part comes whole. Any other is refused before it starts: nobody gets half of it.
 */

/** Pages in a part. On D1 it's one: visits get their turn in between. */
const PART_PAGES = 10;
/**
 * Rows of a whole file on Workers Paid, where a request may compute for 30 seconds and send 10,000 queries
 * (https://developers.cloudflare.com/workers/platform/limits/). A million visits take about 5 seconds and 500 queries.
 */
export const MOST_AT_ONCE = 1_000_000;
/** Later than anything. */
const NEVER = 8_640_000_000_000_000;

const DAY = /^(\d{4})-(\d{2})-(\d{2})$/;

/** `from` and `to`, as days. Each may be left out. A day that doesn't exist is refused: it would give another period. */
export function exportRange(site: Site, from: string | undefined, to: string | undefined): ExportRange {
  const start = (day: string | undefined, plus: number) => {
    if (!day) return null;
    const m = DAY.exec(day);
    const date = m && new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])));
    if (!m || !date || Number.isNaN(date.getTime()) || date.toISOString().slice(0, 10) !== day) return fail(400, "Give days as YYYY-MM-DD: ?from=2026-01-01&to=2026-01-31");
    return zonedTime(site.timezone, Number(m[1]), Number(m[2]), Number(m[3]) + plus);
  };
  const range = { fromDay: from || null, toDay: to || null, from: start(from, 0) ?? 0, to: start(to, 1) ?? NEVER };
  if (range.from >= range.to) fail(400, "The first day must not be after the last one");
  return range;
}

/** Where a part starts: when the download began, how many rows came before, the last of them, and which columns there were. */
interface Position {
  started: number;
  before: number;
  at: At | null;
  columns: string;
}

const writePosition = ({ started, before, at, columns }: Position) => [started, before, typeof at![0] === "number" ? "n" : "s", ...at!, columns].map((v) => encodeURIComponent(v)).join(",");

function readPosition(after: string): Position {
  const m = /^(\d{1,16}),(\d{1,12}),([ns]),([^,]*),([^,]+),([0-9a-f]*)$/.exec(after);
  try {
    if (m && (m[3] === "s" || /^-?\d{1,16}$/.test(m[4]))) return { started: Number(m[1]), before: Number(m[2]), at: [m[3] === "n" ? Number(m[4]) : decodeURIComponent(m[4]), decodeURIComponent(m[5])], columns: m[6] };
  } catch {
    // Not encoded as above.
  }
  return fail(400, "`after` must be the X-Next of the part before");
}

/** A page as text. `before`: rows before it. The texts of all pages make the file. */
function pageText(page: ExportPage, json: boolean, before: number): string {
  if (json) {
    const rows = page.json ?? page.rows.map((r) => Object.fromEntries(page.cols.map((k, i) => [k, r[i]])));
    const text = rows.map((r, i) => (before + i ? ",\n" : "[\n") + JSON.stringify(r)).join("");
    return page.next ? text : text + (before + rows.length ? "\n]\n" : "[]\n");
  }
  const head = before === 0 && page.cols.length ? csvRow(page.cols) : "";
  return head + page.rows.map((r) => "\n" + csvRow(r)).join("");
}

/**
 * Answers a download. `source` gets the time the download began, which is the same for all its parts. `name`: of the
 * file, without its ending.
 */
export async function sendExport(c: Context<AppEnv>, name: string, source: (started: number) => ExportSource, note: Record<string, string> = {}): Promise<Response> {
  const format = c.req.query("format") || "csv";
  if (format !== "csv" && format !== "json") fail(400, "`format` is csv or json");
  const json = format === "json";
  const after = c.req.query("after");
  const part = !!after || c.req.query("part") === "1";
  const pos: Position = after ? readPosition(after) : { started: Date.now(), before: 0, at: null, columns: "" };
  const from = source(pos.started);
  // Only the first part has the names of the columns. JSON has them in every row.
  const columns = part && !json && from.columns ? (await sha256Hex(from.columns)).slice(0, 16) : "";
  if (after && columns !== pos.columns) fail(409, "The form was changed during the download. Start again.");
  pos.columns = columns;
  const { db: asked, paidPlan } = c.get("rt");
  const short = !!asked.limitedQueries && !paidPlan;
  // An export can take longer than the read limit for the dashboard. The dashboard rests between parts by itself.
  const db = part ? unlimitedReads(asked) : inBackground(unlimitedReads(asked));

  const next = async () => {
    // SQLite in Node answers at once, so page after page would keep the server from everything else, visits included.
    if (pos.at) await new Promise((resolve) => setTimeout(resolve, 0));
    const page = await from.page(db, pos.at, short);
    const text = pageText(page, json, pos.before);
    pos.before += page.rows.length;
    pos.at = page.next;
    return text;
  };
  const total = after ? null : await from.count(db);
  // Before the answer starts, so that a problem is still an error with a message.
  let text = await next();
  if (!part && asked.limitedQueries && (short ? pos.at : total! > MOST_AT_ONCE)) {
    fail(422, `This file has ${total} rows, and Cloudflare could stop it half way. Download it from the dashboard, or in parts: add part=1, then after= with the X-Next header of each part.${short ? " On Workers Paid, set D1_QUERIES_PER_RUN to 1000, and it comes as one file." : ""}`);
  }
  const headers: Record<string, string> = {
    ...csvHeaders(`${name}${part ? "" : `-${total}-rows`}.${format}`),
    ...(json ? { "Content-Type": "application/json; charset=utf-8" } : {}),
    ...note,
    "Cache-Control": "no-store",
  };
  if (total !== null) headers["X-Total-Rows"] = String(total);

  if (part) {
    for (let i = 1; i < PART_PAGES && pos.at && !db.limitedQueries; i++) text += await next();
    headers["X-Rows"] = String(pos.before);
    if (pos.at) headers["X-Next"] = writePosition(pos);
    else headers["X-Last"] = "1";
    if (db.busyMs) headers["Server-Timing"] = `db;dur=${Math.round(db.busyMs())}`;
    return new Response(text, { headers });
  }

  const encoder = new TextEncoder();
  let first: string | null = text;
  return new Response(
    new ReadableStream<Uint8Array>({
      // Called when there's room: someone who downloads slowly doesn't fill the memory. An error here breaks the download off.
      async pull(controller) {
        if (first !== null) {
          if (first) controller.enqueue(encoder.encode(first));
          const empty = !first;
          first = null;
          if (!empty) return pos.at ? undefined : controller.close();
        }
        while (pos.at) {
          const more = await next();
          if (more) {
            controller.enqueue(encoder.encode(more));
            break;
          }
        }
        if (!pos.at) controller.close();
      },
    }),
    { headers },
  );
}

/** Says from which day visits are there, when older ones were deleted and only their daily totals stay (RAW_MAX_GB). */
export function rawFromNote(site: Site, range: ExportRange): Record<string, string> {
  return site.raw_from && range.from < site.raw_from ? { "X-From-Date": formatLocalDate(site.timezone, site.raw_from) } : {};
}
