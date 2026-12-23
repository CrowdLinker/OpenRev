import { describe, expect, it } from "vitest";
import { costsOf, decimalOf, decodeFile, readCostFile, readDate, readMonth, readNumber, type FileDefaults } from "../src/dashboard/lib/costs-csv";
import { parseCsv } from "../src/dashboard/lib/csv";

const defaults: FileDefaults = { dateOrder: "mdy", currency: "USD", source: "", channel: "", from: "", to: "" };
const read = (text: string, d: Partial<FileDefaults> = {}) => {
  const file = readCostFile(text);
  return { file, ...costsOf(file, { ...defaults, dateOrder: file.dateOrder, currency: file.currency ?? "USD", from: file.from ?? "", to: file.to ?? "", ...d }) };
};

describe("cost files", () => {
  it("reads a plain spreadsheet", () => {
    const { rows, file } = read("Date,Amount,Source,Campaign,Channel\n2026-06-01,12.50,Google,brand,Paid Search\n2026-06-02,8,Newsletter,,\n");
    expect(file.ambiguousDates).toBe(false);
    expect(rows.map((r) => r.cost)).toEqual([
      { amount: 12.5, from: "2026-06-01", to: "2026-06-01", currency: "USD", source: "Google", campaign: "brand", channel: "Paid Search" },
      { amount: 8, from: "2026-06-02", to: "2026-06-02", currency: "USD", source: "Newsletter" },
    ]);
  });

  it("reads a Google Ads report: a title, an odd header, a total, paused campaigns", () => {
    const text = [
      "Campaign report", '"June 1, 2026 - June 30, 2026"', "Campaign status,Campaign,Currency code,Cost,Impr.,Clicks",
      'Enabled,brand,EUR,"1,234.56","10,000",321', "Paused,old,EUR,0.00,0,0", "Total: Campaigns, --,EUR,1234.56,10000,321",
    ].join("\n");
    const { file, rows, empty } = read(text);
    expect(file).toMatchObject({ source: "Google", from: "2026-06-01", to: "2026-06-30", totals: 1 });
    expect(empty).toBe(1);
    expect(rows.map((r) => r.cost)).toEqual([{ amount: 1234.56, from: "2026-06-01", to: "2026-06-30", currency: "EUR", campaign: "brand", clicks: 321, impressions: 10000 }]);
  });

  it("reads a Meta report in UTF-16 with tabs", () => {
    const text = "Campaign name\tAd set name\tDay\tAmount spent (GBP)\tImpressions\tLink clicks\tReporting starts\tReporting ends\n\t\t\t30.5\t500\t9\t2026-06-01\t2026-06-02\nSpring\tUK\t2026-06-01\t30.50\t500\t9\t2026-06-01\t2026-06-01\n";
    const bytes = new Uint8Array(2 + text.length * 2);
    bytes.set([0xff, 0xfe]);
    [...text].forEach((c, i) => (bytes[2 + i * 2] = c.charCodeAt(0)));
    const { file, rows } = read(decodeFile(bytes.buffer));
    expect(file).toMatchObject({ source: "Facebook", currency: "GBP", totals: 1 });
    expect(rows.map((r) => r.cost)).toEqual([{ amount: 30.5, from: "2026-06-01", to: "2026-06-01", currency: "GBP", campaign: "Spring", name: "UK", clicks: 9, impressions: 500 }]);
  });

  it("reads a European spreadsheet", () => {
    const { rows, file } = read("Datum;Date;Cost;Source\nx;13.06.2026;1.234,50 €;Bing\nx;02.06.2026;3,10 €;Bing\n");
    expect(file.currency).toBe("EUR");
    expect(rows.map((r) => [r.cost!.amount, r.cost!.from])).toEqual([[1234.5, "2026-06-13"], [3.1, "2026-06-02"]]);
  });

  it("asks which comes first when no date in the file settles it", () => {
    expect(readCostFile("date,cost,source\n03/04/2026,1,x\n").ambiguousDates).toBe(true);
    expect(readCostFile("date,cost,source\n03/04/2026,1,x\n25/04/2026,1,x\n")).toMatchObject({ ambiguousDates: false, dateOrder: "dmy" });
    expect(readCostFile("date,cost,source\n03/04/2026,1,x\n04/25/2026,1,x\n")).toMatchObject({ ambiguousDates: false, dateOrder: "mdy" });
    expect(read("date,cost,source\n03/04/2026,1,x\n", { dateOrder: "dmy" }).rows[0].cost!.from).toBe("2026-04-03");
  });

  it("says what's wrong with a row, and with a file", () => {
    const { rows } = read("date,cost,source\nsoon,1,x\n2026-06-01,free,x\n2026-06-01,-4,x\n,5,x\n");
    expect(rows.map((r) => [r.line, r.error])).toEqual([[2, '"soon" isn\'t a date'], [3, '"free" isn\'t an amount'], [4, "An amount can't be below zero"], [5, "No date"]]);
    expect(() => readCostFile("a,b\n1,2\n")).toThrow(/amounts/);
    expect(() => readCostFile("date,cost\n")).toThrow(/no rows/);
    expect(() => readCostFile("")).toThrow();
  });

  it("adds up rows for the same thing and days", () => {
    const { rows, joined } = read("date,cost,campaign,device,clicks\n2026-06-01,0.10,brand,Phone,1\n2026-06-01,0.20,Brand,Desktop,2\n2026-06-02,1,brand,Phone,1\n");
    expect(joined).toBe(1);
    expect(rows.map((r) => [r.cost!.amount, r.cost!.clicks])).toEqual([[0.3, 3], [1, 1]]);
  });

  it("reads dates, months and numbers", () => {
    expect(["Jun 1, 2026", "1 June 2026", "Mon, Jun 1, 2026", "20260601", "2026/6/1", "6/1/26", "2026-06-01 00:00:00"].map((d) => readDate(d, "mdy"))).toEqual(Array(7).fill("2026-06-01"));
    expect(["2026-02-30", "June", "1/2", ""].map((d) => readDate(d, "mdy"))).toEqual([null, null, null, null]);
    expect(["2028-02", "Feb 2028", "02/2028", "2028-02-01"].map(readMonth)).toEqual(Array(4).fill({ from: "2028-02-01", to: "2028-02-29" }));
    expect(readMonth("13/2028")).toBeNull();
    expect([decimalOf(["1,234", "5.50"]), decimalOf(["1,234"]), decimalOf(["12,5"]), decimalOf(["1.234.567"])]).toEqual([".", ".", ",", ","]);
    expect([readNumber("$1,234.50", "."), readNumber("1 234,50 kr", ","), readNumber("(5.00)", "."), readNumber("US$ 3", "."), readNumber("abc", "."), readNumber("1-2", ".")]).toEqual([1234.5, 1234.5, -5, 3, null, null]);
  });

  it("leaves the import of history as it was", () => {
    expect(parseCsv('\ufeffa,b\n"x, ""y""",\\N\n')).toEqual([{ a: 'x, "y"', b: "" }]);
  });
});
