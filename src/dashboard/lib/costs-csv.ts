import { csvRows } from "./csv";

/**
 * Reads costs from a CSV file: one someone made in a spreadsheet, or a report downloaded from an ad platform. Those come
 * with a title above the header, a total below it, their own column names, and the numbers and dates of the account's
 * language.
 */

export type Column = "date" | "to" | "month" | "amount" | "currency" | "channel" | "source" | "campaign" | "name" | "clicks" | "impressions" | "id";
export type DateOrder = "dmy" | "mdy";
export type Decimal = "." | ",";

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
  /** Amounts like 1,234 can be read two ways: true when no row in the file settles it. */
  ambiguousAmounts: boolean;
  decimal: Decimal;
  /** Rows with the total of the others. */
  totals: number;
}

/** Column names in our own words, and those of Google, Meta, Microsoft, TikTok, LinkedIn, Reddit and X reports. */
const NAMES: Record<Column, string[]> = {
  date: ["date", "day", "by day", "gregorian date", "time period"],
  to: ["to", "until"],
  month: ["month"],
  amount: ["amount", "cost", "costs", "spend", "spent", "amount spent", "total spent", "total cost", "ad spend", "price"],
  currency: ["currency", "currency code", "account currency"],
  channel: ["channel"],
  source: ["source", "utm source", "platform", "ad platform"],
  campaign: ["utm campaign", "campaign", "campaign name"],
  name: ["name", "description", "note", "what"],
  clicks: ["clicks", "link clicks", "clicks (all)", "clicks (destination)"],
  impressions: ["impressions", "impr.", "impr"],
  id: ["id", "cost id"],
};

/** First and last day, only read as a pair. */
const SPANS = [["from", "to"], ["from", "until"], ["first day", "last day"], ["reporting starts", "reporting ends"], ["date start", "date stop"], ["start", "end"], ["start date", "end date"]];
/** In ad reports, "Start date" is when the campaign began, not when the money was spent. */
const CAMPAIGN_DATES = new Set(["start", "start date"]);
const AD_REPORT = ["impr.", "campaign status", "campaign state", "reporting starts"];
/** Someone's own list can have these too. */
const MAYBE_AD_REPORT = ["status", "budget"];
/** The names in ad reports. A row with none of them is the total. */
const AD_NAMES = ["campaign", "campaign name", "ad set", "ad set name", "ad group", "ad group name", "ad", "ad name"];

const CURRENCY_SIGNS: Record<string, string> = { "€": "EUR", "£": "GBP", "₹": "INR", "₪": "ILS", "₩": "KRW", "₺": "TRY", "₴": "UAH", "₫": "VND", "₱": "PHP", "₦": "NGN" };
const MONTHS = ["january", "february", "march", "april", "may", "june", "july", "august", "september", "october", "november", "december"];
const WEEKDAYS = ["monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday"];
/** A name or its short form: "Jun", "Sept". Other languages' words aren't guessed. */
const named = (list: string[], word: string) => (word.length < 3 ? -1 : list.findIndex((m) => m.startsWith(word)));

/** The text of a file: spreadsheets and Google Ads also write UTF-16. */
export function decodeFile(bytes: ArrayBuffer): string {
  const b = new Uint8Array(bytes);
  const encoding = b[0] === 0xff && b[1] === 0xfe ? "utf-16le" : b[0] === 0xfe && b[1] === 0xff ? "utf-16be" : "utf-8";
  return new TextDecoder(encoding).decode(bytes);
}

/** "Amount spent (USD)" is the column "amount spent", in USD. */
function headerOf(cell: string): { name: string; currency?: string } {
  const name = cell.trim().toLowerCase().replace(/[_\s]+/g, " ");
  // "Clicks (all)" has no currency.
  const currency = name.startsWith("clicks") ? null : /[([]([a-z]{3})[)\]]$/.exec(name);
  return currency ? { name: name.slice(0, currency.index).trim(), currency: currency[1].toUpperCase() } : { name };
}

function columnsOf(row: string[]): { at: Partial<Record<Column, number>>; currency?: string } {
  const headers = row.map(headerOf);
  const at: Partial<Record<Column, number>> = {};
  const has = (names: string[]) => headers.some((h) => names.includes(h.name));
  const report = has(AD_REPORT) || (has(MAYBE_AD_REPORT) && (has(NAMES.clicks) || has(NAMES.impressions)));
  for (const column of Object.keys(NAMES) as Column[]) {
    for (const name of NAMES[column]) {
      const i = headers.findIndex((h) => h.name === name);
      if (i >= 0) {
        at[column] = i;
        break;
      }
    }
  }
  if (at.date === undefined) {
    for (const [first, last] of SPANS) {
      if (report && CAMPAIGN_DATES.has(first)) continue;
      const i = headers.findIndex((h) => h.name === first);
      if (i < 0) continue;
      at.date = i;
      const k = headers.findIndex((h) => h.name === last);
      if (k >= 0) at.to = k;
      break;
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
  let m = /^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})(?:[T ]\d{1,2}:.*)?$/.exec(v) ?? /^(\d{4})(\d{2})(\d{2})$/.exec(v);
  if (m) return make(+m[1], +m[2], +m[3]);
  m = /^(\d{1,2})[-/.](\d{1,2})[-/.](\d{4}|\d{2})(?: \d{1,2}:.*)?$/.exec(v);
  if (m) {
    const y = m[3].length === 2 ? 2000 + +m[3] : +m[3];
    const [a, b] = [+m[1], +m[2]];
    // Dots are only used day first.
    const dayFirst = a > 12 || (b <= 12 && (order === "dmy" || v.includes(".")));
    return dayFirst ? make(y, b, a) : make(y, a, b);
  }
  // "Jun 1, 2026", "1 June 2026", "Mon, Jun 1, 2026"
  const words = v.toLowerCase().replace(/(\d)(st|nd|rd|th)\b/g, "$1").match(/[\p{L}]+|\d+/gu) ?? [];
  const digits = words.filter((w) => /^\d+$/.test(w)).map(Number);
  const letters = words.filter((w) => !/^\d+$/.test(w));
  const months = letters.filter((w) => named(MONTHS, w) >= 0);
  if (digits.length !== 2 || months.length !== 1 || letters.some((w) => named(MONTHS, w) < 0 && named(WEEKDAYS, w) < 0)) return null;
  const year = digits.find((n) => n > 1999);
  const day = digits.find((n) => n >= 1 && n <= 31);
  return year && day ? make(year, named(MONTHS, months[0]) + 1, day) : null;
}

/** One day, or two with a dash between them: "2026-06-01 - 2026-06-07". */
export function readDays(value: string, order: DateOrder): { from: string; to: string } | null {
  const one = readDate(value, order);
  if (one) return { from: one, to: one };
  const parts = value.split(/\s+(?:[-–—~]|to)\s+/);
  if (parts.length !== 2) return null;
  const [from, to] = parts.map((p) => readDate(p, order));
  return from && to ? { from, to } : null;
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
  else if (word) [y, m] = [+word[2], named(MONTHS, word[1].toLowerCase()) + 1];
  if (y < 2000 || m < 1 || m > 12) return null;
  const day = (d: Date) => d.toISOString().slice(0, 10);
  return { from: day(new Date(Date.UTC(y, m - 1, 1))), to: day(new Date(Date.UTC(y, m, 0))) };
}

/** The digits and separators of an amount, without its currency ("Rs. 500", "1.234,50 €", "12,50 kr.") or spaces. */
const bare = (value: string) =>
  value
    .replace(/[\u2212\u2013]/g, "-")
    .replace(/[\s\u00a0\u202f'’]/g, "")
    .replace(/^([-(]*)[^\d.,()-]+\.?(?=[\d(-])/, "$1")
    .replace(/[^\d.,()-]+\.$/, "")
    .replace(/^[^\d.,()-]+|[^\d.,()-]+$/g, "");

/** Which of 03/04/2026 is the day, if any of the dates settles it. */
function orderOf(values: string[]): { order: DateOrder | null; slashed: boolean } {
  const slashed = values.flatMap((v) => v.split(/\s+(?:[-–—~]|to)\s+/)).map((v) => /^(\d{1,2})[-/](\d{1,2})[-/](\d{4}|\d{2})/.exec(v)).filter((m) => m !== null);
  // 13/06/2026 anywhere says the day comes first, 06/13/2026 that the month does.
  return { order: slashed.some((m) => +m[1] > 12) ? "dmy" : slashed.some((m) => +m[2] > 12) ? "mdy" : null, slashed: slashed.length > 0 };
}

/** Which character is the decimal one: 1.234,56 has a comma, 1,234.56 a dot. The whole column decides. */
export function decimalOf(values: string[]): { decimal: Decimal; ambiguous: boolean } {
  let guess: Decimal | null = null;
  for (const v of values.map(bare)) {
    const last = Math.max(v.lastIndexOf("."), v.lastIndexOf(","));
    if (last < 0) continue;
    const sep = v[last] as Decimal;
    const other = sep === "." ? "," : ".";
    const settled = (decimal: Decimal) => ({ decimal, ambiguous: false });
    if (v.includes(other)) return settled(sep);
    // The same one twice splits thousands: 1.234.567
    if (v.indexOf(sep) !== last) return settled(other);
    // 12,5 and 0,125 can only be decimals. 1,234 may be either: most likely thousands.
    if (!/^[-(]*[1-9]\d{0,2}[.,]\d{3}[)-]*$/.test(v)) return settled(sep);
    guess ??= other;
  }
  return { decimal: guess ?? ".", ambiguous: guess !== null };
}

/** A number with its currency sign, spaces and thousands separators, or null. */
export function readNumber(value: string, decimal: Decimal): number | null {
  let v = bare(value);
  if (/^\(.*\)$/.test(v)) v = `-${v.slice(1, -1)}`;
  else if (/^\d.*-$/.test(v)) v = `-${v.slice(0, -1)}`;
  v = v.replace(decimal === "." ? /,/g : /\./g, "").replace(decimal, ".");
  return /^-?(\d+\.?\d*|\.\d+)$/.test(v) ? Number(v) : null;
}

/** The currency an amount names itself: "€10", "10 EUR", "US$ 3". A bare $ can be many. */
export function currencyIn(value: string): string | undefined {
  const dollar = /\b(US|CA|AU?|NZ|HK|S)\$/.exec(value)?.[1];
  if (dollar) return { US: "USD", CA: "CAD", A: "AUD", AU: "AUD", NZ: "NZD", HK: "HKD", S: "SGD" }[dollar];
  const sign = /[€£₹₪₩₺₴₫₱₦]/.exec(value)?.[0];
  return sign ? CURRENCY_SIGNS[sign] : /(?:^|[\d\s])([A-Z]{3})(?:$|[\d\s])/.exec(value.trim())?.[1];
}

/** "Total", "Grand total: Account", "Total - Search", "Subtotal", "Sum". */
const TOTAL = /^(?:(?:sub|grand |overall )?totals?\s*(?:$|[:(–-]|for\b)|sum$|overall$)/i;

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

  const header = all[head].map((h) => headerOf(h).name);
  const names = header.flatMap((h, k) => (AD_NAMES.includes(h) ? [k] : []));
  const rows: CostFile["rows"] = [];
  let totals = 0;
  all.slice(head + 1).forEach((r, i) => {
    if (!r.some((v) => v.trim())) return;
    const cells = Object.fromEntries((Object.entries(at) as [Column, number][]).map(([c, k]) => [c, (r[k] ?? "").trim()]).filter(([, v]) => v !== "" && v !== "--"));
    // Google writes "Total: Account". Meta's total is the row that names nothing.
    const total = r.some((v) => TOTAL.test(v.trim())) || (header.includes("reporting starts") && names.length > 0 && names.every((k) => !r[k]?.trim()));
    if (total) totals++;
    else rows.push({ line: head + i + 2, cells });
  });
  if (!rows.length) throw new Error("The file has no rows with costs.");

  const { order, slashed } = orderOf(rows.flatMap(({ cells }) => [cells.date ?? "", cells.to ?? ""]));

  const own = new Set(rows.map(({ cells }) => cells.amount).filter((v) => v !== undefined).map(currencyIn));
  const numbers = decimalOf(rows.map(({ cells }) => cells.amount ?? ""));
  const file: CostFile = {
    rows,
    columns: Object.fromEntries((Object.entries(at) as [Column, number][]).map(([c, k]) => [c, all[head][k].trim()])),
    currency: columns.currency ?? (own.size === 1 ? [...own][0] : undefined),
    source: header.includes("reporting starts") ? "Facebook" : header.includes("impr.") && at.campaign !== undefined ? "Google" : undefined,
    ambiguousDates: slashed && !order,
    dateOrder: order ?? "mdy",
    ambiguousAmounts: numbers.ambiguous,
    decimal: numbers.decimal,
    totals,
  };
  if (at.date === undefined && at.month === undefined) {
    // Google writes the days above the header: "June 1, 2026 - June 30, 2026".
    for (const r of all.slice(0, head)) {
      const title = r.join(",").replace(/,+$/, "").trim();
      const { order: own, slashed: unclear } = orderOf([title]);
      // Days that can be read two ways are left for the person to fill in.
      if (own || !unclear) Object.assign(file, readDays(title, own ?? "mdy") ?? {});
    }
  }
  return file;
}

export interface FileDefaults {
  dateOrder: DateOrder;
  decimal: Decimal;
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
 * same thing and days are added up: a report split by ad group, ad or device has one for each. That way a report by
 * campaign and one by ad are the same costs, and never count twice.
 */
export function costsOf(file: CostFile, d: FileDefaults): { rows: ReadRow[]; empty: number; joined: number } {
  const { decimal } = d;
  // Clicks and impressions are whole: a separator in them splits thousands, unless the amounts say otherwise.
  const countDecimal = decimalOf(file.rows.flatMap((r) => [r.cells.clicks ?? "", r.cells.impressions ?? ""])).decimal;
  // An id that comes back on other rows is the campaign's or the account's, not the cost's.
  const ids = file.rows.map((r) => r.cells.id).filter(Boolean);
  const ownIds = new Set(ids).size === ids.length;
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
      const days = readDays(cells.date, d.dateOrder);
      const to = cells.to === undefined ? days?.to : readDate(cells.to, d.dateOrder);
      if (!days || !to) {
        fail(`"${days ? cells.to : cells.date}" isn't a date`);
        continue;
      }
      Object.assign(cost, { from: days.from, to });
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
    cost.currency = cells.currency || currencyIn(cells.amount ?? "") || d.currency;
    const source = cells.source || d.source;
    const channel = cells.channel || d.channel;
    if (source) cost.source = source;
    if (channel) cost.channel = channel;
    if (cells.campaign) cost.campaign = cells.campaign;
    if (cells.name) cost.name = cells.name;
    if (cells.id && ownIds) cost.id = cells.id;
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
