/** What a formula begins with. Some spreadsheets take the wide forms of these for them. */
const FORMULA = /^[=+\-@\t\r＝＋－＠]/;
/**
 * Where a spreadsheet that splits at semicolons begins a new cell or row inside a text. There, only what can do something
 * counts after a plus, minus or @: a function, another sheet or a program. People write ";-)" and lists with dashes.
 */
const INSIDE = /([;\r\n])(?="*(?:[=＝]|[+\-@＋－＠](?:[^;\r\n]*?(?:[\p{L}\p{N}_.]\(|\||![$\p{L}]))))/gu;

/** A value in a CSV file. Text that a spreadsheet would run as a formula gets a ' in front: visitors can write anything. */
export function csvValue(v: unknown): string {
  if (v === null || v === undefined) return "";
  let s = String(v);
  if (typeof v === "string") s = (FORMULA.test(s) ? "'" : "") + s.replace(INSIDE, "$1'");
  return /[",;\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

export const csvRow = (values: unknown[]) => values.map(csvValue).join(",");

export const csvHeaders = (filename: string) => ({
  "Content-Type": "text/csv; charset=utf-8",
  "Content-Disposition": `attachment; filename="${filename}"`,
});
