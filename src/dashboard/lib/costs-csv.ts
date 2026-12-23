import { csvRows } from "./csv";

/**
 * Reads costs from a CSV file: one someone made in a spreadsheet, or a report downloaded from an ad platform. Those come
 * with a title above the header, a total below it, their own column names, and the numbers and dates of the account's
 * language.
 */

export type Column = "date" | "to" | "month" | "amount" | "currency" | "channel" | "source" | "campaign" | "name" | "clicks" | "impressions" | "id";
export type DateOrder = "dmy" | "mdy";

/** One cost, as the server takes it (services/costs.ts). */
export interface CostInput {
  amount: number;
  currency?: string;
  date?: string;
  from?: string;
  to?: string;
  channel?: string;
  source?: string;
  campaign?: string;
  name?: string;
  clicks?: number;
  impressions?: number;
  id?: string;
}

export interface CostFile {
  rows: { line: number; cells: Partial<Record<Column, string>> }[];
  columns: Partial<Record<Column, string>>;
  /** From the header ("Amount spent (EUR)") or the amounts' own symbol. */
  currency?: string;
  /** The ad platform the file looks like it's from, as OpenRev names its visits. */
  source?: string;
  /** Days the file is about, when they're only in its title. */
  from?: string;
  to?: string;
  /** Dates like 03/04/2026 can be read two ways: true when no row in the file settles it. */
  ambiguousDates: boolean;
  dateOrder: DateOrder;
  /** Rows with the total of the others. */
  totals: number;
}

/** Column names in our own words, and those of Google, Meta, Microsoft, TikTok, LinkedIn, Reddit and X reports. */
const NAMES: Record<Column, string[]> = {
  date: ["date", "day", "from", "start", "start date", "first day", "reporting starts", "by day", "time period", "gregorian date", "date start"],
  to: ["to", "end", "end date", "last day", "until", "reporting ends", "date stop"],
  month: ["month"],
  amount: ["amount", "cost", "costs", "spend", "spent", "amount spent", "total spent", "total cost", "ad spend", "price"],
  currency: ["currency", "currency code", "account currency"],
  channel: ["channel"],
  source: ["source", "utm source", "platform", "ad platform"],
  campaign: ["utm campaign", "campaign", "campaign name"],
  name: ["name", "description", "note", "what", "ad name", "ad group", "ad group name", "ad set name", "ad set"],
  clicks: ["clicks", "link clicks", "clicks (all)", "clicks (destination)"],
  impressions: ["impressions", "impr.", "impr"],
  id: ["id", "cost id"],
};

const CURRENCY_SIGNS: Record<string, string> = { "€": "EUR", "£": "GBP", "₹": "INR", "₪": "ILS", "₩": "KRW", "₺": "TRY", "₴": "UAH", "₫": "VND", "₱": "PHP", "₦": "NGN" };
const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];

/** The text of a file: spreadsheets and Google Ads also write UTF-16. */
export function decodeFile(bytes: ArrayBuffer): string {
  const b = new Uint8Array(bytes);
  const encoding = b[0] === 0xff && b[1] === 0xfe ? "utf-16le" : b[0] === 0xfe && b[1] === 0xff ? "utf-16be" : "utf-8";
  return new TextDecoder(encoding).decode(bytes);
}

/** "Amount spent (USD)" is the column "amount spent", in USD. */
function headerOf(cell: string): { name: string; currency?: string } {
  const name = cell.trim().toLowerCase().replace(/[_\s]+/g, " ");
  const currency = /[([]([a-z]{3})[)\]]$/.exec(name);
  return currency ? { name: name.slice(0, currency.index).trim(), currency: currency[1].toUpperCase() } : { name };
}

function columnsOf(row: string[]): { at: Partial<Record<Column, number>>; currency?: string } {
  const headers = row.map(headerOf);
  const at: Partial<Record<Column, number>> = {};
  for (const column of Object.keys(NAMES) as Column[]) {
    for (const name of NAMES[column]) {
      const i = headers.findIndex((h) => h.name === name);
      if (i >= 0) {
        at[column] = i;
        break;
      }
    }
  }
  return { at, currency: at.amount === undefined ? undefined : headers[at.amount].currency };
}

function delimiterOf(text: string): string {
  let best = ",";
  let most = 0;
  const start = text.slice(0, 20_000);
  for (const d of [",", ";", "\t"]) {
    // The delimiter whose rows hold our columns, not the most common character: amounts have commas too.
    const found = Math.max(0, ...csvRows(start, d).slice(0, 30).map((r) => Object.keys(columnsOf(r).at).length));
    if (found > most) [best, most] = [d, found];
  }
  return best;
}

/**
 * A date as YYYY-MM-DD, or null. 03/04/2026 needs an order; a day over 12 settles it by itself.
 */
export function readDate(value: string, order: DateOrder): string | null {
  const v = value.trim();
  const make = (y: number, m: number, d: number) => {
    const t = new Date(Date.UTC(y, m - 1, d));
    return y > 1999 && t.getUTCMonth() === m - 1 && t.getUTCDate() === d ? t.toISOString().slice(0, 10) : null;
  };
  let m = /^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})(?:[T ].*)?$/.exec(v) ?? /^(\d{4})(\d{2})(\d{2})$/.exec(v);
  if (m) return make(+m[1], +m[2], +m[3]);
  m = /^(\d{1,2})[-/.](\d{1,2})[-/.](\d{4}|\d{2})(?: .*)?$/.exec(v);
  if (m) {
    const y = m[3].length === 2 ? 2000 + +m[3] : +m[3];
    const [a, b] = [+m[1], +m[2]];
    // Dots are only used day first.
    const dayFirst = a > 12 || (b <= 12 && (order === "dmy" || v.includes(".")));
    return dayFirst ? make(y, b, a) : make(y, a, b);
  }
  // "Jun 1, 2026", "1 June 2026", "Mon, Jun 1, 2026"
  const words = v.toLowerCase().match(/[a-z]+|\d+/g) ?? [];
  const month = words.map((w) => (/^[a-z]{3,}$/.test(w) ? MONTHS.indexOf(w.slice(0, 3)) + 1 : 0)).find((n) => n > 0);
  const digits = words.filter((w) => /^\d+$/.test(w)).map(Number);
  if (month && digits.length >= 2) {
    const year = digits.find((n) => n > 1999);
    const day = digits.find((n) => n >= 1 && n <= 31);
    if (year && day) return make(year, month, day);
  }
  return null;
}

/** First and last day of a month written 2026-06, 2026-06-01, 06/2026 or June 2026. */
export function readMonth(value: string): { from: string; to: string } | null {
  const v = value.trim();
  let y = 0;
  let m = 0;
  const iso = /^(\d{4})[-/.](\d{1,2})(?:[-/.]\d{1,2})?$/.exec(v);
  const short = /^(\d{1,2})[-/.](\d{4})$/.exec(v);
  const word = /^([a-z]{3,})\.?,? (\d{4})$/i.exec(v);
  if (iso) [y, m] = [+iso[1], +iso[2]];
  else if (short) [y, m] = [+short[2], +short[1]];
  else if (word) [y, m] = [+word[2], MONTHS.indexOf(word[1].slice(0, 3).toLowerCase()) + 1];
  if (y < 2000 || m < 1 || m > 12) return null;
  const day = (d: Date) => d.toISOString().slice(0, 10);
  return { from: day(new Date(Date.UTC(y, m - 1, 1))), to: day(new Date(Date.UTC(y, m, 0))) };
}

/** Which character is the decimal one: 1.234,56 has a comma, 1,234.56 a dot. The whole column decides. */
export function decimalOf(values: string[]): "." | "," {
  for (const v of values) {
    const last = Math.max(v.lastIndexOf("."), v.lastIndexOf(","));
    if (last < 0) continue;
    const sep = v[last] as "." | ",";
    const other = sep === "." ? "," : ".";
    if (v.includes(other)) return sep;
    // The same one twice splits thousands: 1.234.567
    if (v.indexOf(sep) !== last) return other;
    if (v.slice(last + 1).replace(/\D+$/, "").length !== 3) return sep;
  }
  // Only values like 1,234: thousands.
  return ".";
}

/** A number with its currency sign, spaces and thousands separators, or null. */
export function readNumber(value: string, decimal: "." | ","): number | null {
  let v = value.replace(/[\s\u00a0\u202f'’]/g, "").replace(/^[^\d.,()-]+|[^\d.,()]+$/g, "");
  if (/^\(.*\)$/.test(v)) v = `-${v.slice(1, -1)}`;
  v = v.replace(decimal === "." ? /,/g : /\./g, "").replace(decimal, ".");
  return /^-?(\d+\.?\d*|\.\d+)$/.test(v) ? Number(v) : null;
}

/** Finds the header and the rows. Throws with what's missing when it isn't a file with costs. */
export function readCostFile(text: string): CostFile {
  const all = csvRows(text, delimiterOf(text));
  let head = -1;
  let columns: ReturnType<typeof columnsOf> = { at: {} };
  for (let i = 0; i < Math.min(all.length, 30); i++) {
    const c = columnsOf(all[i]);
    if (c.at.amount !== undefined && all[i].length > 1 && Object.keys(c.at).length > Object.keys(columns.at).length) {
      head = i;
      columns = c;
    }
  }
  if (head < 0) throw new Error("No column with the amounts found. The first row should name the columns, e.g. date, amount, source, campaign.");
  const { at } = columns;

  const rows: CostFile["rows"] = [];
  let totals = 0;
  all.slice(head + 1).forEach((r, i) => {
    if (!r.some((v) => v.trim())) return;
    const cells = Object.fromEntries((Object.entries(at) as [Column, number][]).map(([c, k]) => [c, (r[k] ?? "").trim()]).filter(([, v]) => v !== "" && v !== "--"));
    // "Total: Account" in Google's reports. Meta's total is the row that names no campaign, when the others do.
    const total = r.some((v) => /^(grand )?totals?\b\s*(:|$|\()/i.test(v.trim())) || (/reporting starts/i.test(all[head].join()) && at.campaign !== undefined && !cells.campaign);
    if (total) totals++;
    else rows.push({ line: head + i + 2, cells });
  });
  if (!rows.length) throw new Error("The file has no rows with costs.");

  // 13/06/2026 anywhere says the day comes first, 06/13/2026 that the month does.
  const slashed = rows.flatMap(({ cells }) => [cells.date, cells.to]).map((v) => /^(\d{1,2})[-/](\d{1,2})[-/](\d{4}|\d{2})/.exec(v ?? "")).filter((m) => m !== null);
  const dayFirst = slashed.some((m) => +m[1] > 12);
  const monthFirst = slashed.some((m) => +m[2] > 12);

  const header = all[head].map((h) => headerOf(h).name);
  const sign = rows.map(({ cells }) => /[€£₹₪₩₺₴₫₱₦]/.exec(cells.amount ?? "")?.[0]).find(Boolean);
  const file: CostFile = {
    rows,
    columns: Object.fromEntries((Object.entries(at) as [Column, number][]).map(([c, k]) => [c, all[head][k].trim()])),
    currency: columns.currency ?? (sign ? CURRENCY_SIGNS[sign] : undefined),
    source: header.includes("reporting starts") ? "Facebook" : header.includes("impr.") && at.campaign !== undefined ? "Google" : undefined,
    ambiguousDates: slashed.length > 0 && !dayFirst && !monthFirst,
    dateOrder: dayFirst ? "dmy" : "mdy",
    totals,
  };
  if (at.date === undefined && at.month === undefined) {
    // Google writes the days above the header: "June 1, 2026 - June 30, 2026".
    for (const r of all.slice(0, head)) {
      const span = r.join(",").replace(/"/g, "").split(/\s[-–]\s/);
      if (span.length !== 2) continue;
      const [from, to] = span.map((d) => readDate(d, "mdy"));
      if (from && to) Object.assign(file, { from, to });
    }
  }
  return file;
}

export interface FileDefaults {
  dateOrder: DateOrder;
  currency: string;
  source: string;
  channel: string;
  /** For files without days of their own. */
  from: string;
  to: string;
}

export interface ReadRow {
  line: number;
  cost?: CostInput;
  error?: string;
}

/**
 * The costs in the file. Rows without an amount or with zero are left out: reports list every paused campaign. Rows for the
 * same thing and days are added up: a report split by device or network has one for each.
 */
export function costsOf(file: CostFile, d: FileDefaults): { rows: ReadRow[]; empty: number; joined: number } {
  const decimal = decimalOf(file.rows.map((r) => r.cells.amount ?? ""));
  const countDecimal = decimalOf(file.rows.flatMap((r) => [r.cells.clicks ?? "", r.cells.impressions ?? ""]));
  let empty = 0;
  let joined = 0;
  const rows: ReadRow[] = [];
  const seen = new Map<string, CostInput>();
  for (const { line, cells } of file.rows) {
    const amount = cells.amount === undefined ? 0 : readNumber(cells.amount, decimal);
    if (amount === 0) {
      empty++;
      continue;
    }
    const cost: CostInput = { amount: amount ?? NaN };
    const fail = (error: string) => rows.push({ line, error });
    if (amount === null) {
      fail(`"${cells.amount}" isn't an amount`);
      continue;
    }
    if (amount < 0) {
      fail("An amount can't be below zero");
      continue;
    }
    if (cells.date !== undefined) {
      const from = readDate(cells.date, d.dateOrder);
      const to = cells.to === undefined ? from : readDate(cells.to, d.dateOrder);
      if (!from || !to) {
        fail(`"${from ? cells.to : cells.date}" isn't a date`);
        continue;
      }
      Object.assign(cost, { from, to });
    } else if (cells.month !== undefined) {
      const month = readMonth(cells.month);
      if (!month) {
        fail(`"${cells.month}" isn't a month`);
        continue;
      }
      Object.assign(cost, month);
    } else if (file.columns.date !== undefined || file.columns.month !== undefined) {
      fail("No date");
      continue;
    } else Object.assign(cost, { from: d.from, to: d.to });
    cost.currency = cells.currency || d.currency;
    const source = cells.source || d.source;
    const channel = cells.channel || d.channel;
    if (source) cost.source = source;
    if (channel) cost.channel = channel;
    if (cells.campaign) cost.campaign = cells.campaign;
    if (cells.name) cost.name = cells.name;
    if (cells.id) cost.id = cells.id;
    for (const k of ["clicks", "impressions"] as const) {
      const n = cells[k] === undefined ? null : readNumber(cells[k]!, countDecimal);
      if (n !== null && n >= 0) cost[k] = n;
    }
    const key = JSON.stringify([cost.from, cost.to, cost.currency, cost.source, cost.channel, cost.campaign, cost.name].map((v) => v?.toLowerCase()));
    const first = cost.id ? undefined : seen.get(key);
    if (first) {
      joined++;
      // Cents don't add up exactly as fractions.
      first.amount = Math.round((first.amount + cost.amount) * 1000) / 1000;
      for (const k of ["clicks", "impressions"] as const) if (cost[k] !== undefined) first[k] = (first[k] ?? 0) + cost[k]!;
      continue;
    }
    if (!cost.id) seen.set(key, cost);
    rows.push({ line, cost });
  }
  return { rows, empty, joined };
}
