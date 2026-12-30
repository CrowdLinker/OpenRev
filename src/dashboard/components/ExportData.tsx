import { Download as DownloadIcon } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { url } from "../lib/base";
import { download, newDownload, partPath, type Download } from "../lib/download";
import { num } from "../lib/format";
import { Button, ErrorBox, Modal, Section, Tabs } from "./ui";

type Format = "csv" | "json";
interface What {
  key: string;
  label: string;
  /** The path of the export in the API. */
  path: string;
}

/** What a sheet in Excel holds, with the row of names. */
const EXCEL_ROWS = 1_048_576;

function save(d: Download) {
  const href = URL.createObjectURL(new Blob(d.parts, { type: d.parts[0]?.type }));
  const a = Object.assign(document.createElement("a"), { href, download: d.file });
  document.body.append(a);
  a.click();
  a.remove();
  // Browsers read it after the click.
  setTimeout(() => URL.revokeObjectURL(href), 60_000);
}

/** Buttons that each download one table, with the period and the format above them, and how far it is below. */
export function ExportForm({ tables }: { tables: What[] }) {
  const [format, setFormat] = useState<Format>("csv");
  const [from, setFrom] = useState("");
  const [to, setTo] = useState("");
  const [run, setRun] = useState<{ what: What; format: Format; from: string; to: string; d: Download; error?: unknown; busy: boolean } | null>(null);
  const [, redraw] = useState(0);
  const stop = useRef<AbortController | null>(null);
  useEffect(() => () => stop.current?.abort(), []);
  const wrong = !!from && !!to && from > to;

  const go = async (r: NonNullable<typeof run>) => {
    const ctrl = (stop.current = new AbortController());
    setRun({ ...r, error: undefined, busy: true });
    try {
      await download(r.d, (after) => fetch(url(partPath(r.what.path, r, after)), { credentials: "same-origin", signal: ctrl.signal }), () => redraw((n) => n + 1), ctrl.signal);
      save(r.d);
      r.d.parts = [];
      setRun({ ...r, error: undefined, busy: false });
    } catch (error) {
      if (!ctrl.signal.aborted) setRun({ ...r, error, busy: false });
    }
  };
  const cancel = () => {
    stop.current?.abort();
    setRun(null);
  };

  const d = run?.d;
  const expected = d?.total ?? 0;
  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-end gap-x-4 gap-y-3">
        <label className="flex flex-col gap-1 text-xs font-medium text-zinc-500">
          From
          <input type="date" className="input w-40!" value={from} max={to || undefined} onChange={(e) => setFrom(e.target.value)} disabled={run?.busy} />
        </label>
        <label className="flex flex-col gap-1 text-xs font-medium text-zinc-500">
          To
          <input type="date" className="input w-40!" value={to} min={from || undefined} onChange={(e) => setTo(e.target.value)} disabled={run?.busy} />
        </label>
        <Tabs
          size="md"
          tabs={[
            { value: "csv", label: "CSV" },
            { value: "json", label: "JSON" },
          ]}
          value={format}
          onChange={setFormat}
        />
      </div>
      <p className="text-xs text-zinc-500">{wrong ? <span className="text-red-600 dark:text-red-400">The first day is after the last one.</span> : "Leave the days empty to get everything."}</p>
      <div className="flex flex-wrap gap-2">
        {tables.map((what) => (
          <Button key={what.key} disabled={wrong || (run?.busy && run.what.key !== what.key)} loading={run?.busy && run.what.key === what.key} onClick={() => go({ what, format, from, to, d: newDownload(), busy: true })}>
            <DownloadIcon className="h-4 w-4" /> {what.label}
          </Button>
        ))}
      </div>
      {run && d && (
        <div className="space-y-2 rounded-lg border border-zinc-200 p-3 text-sm dark:border-zinc-800" role="status">
          {run.busy ? (
            <>
              <div className="flex items-center justify-between gap-3">
                <span className="tabular">{d.total === null ? "Counting rows…" : `${num(d.rows, false)} of ${num(expected, false)} rows`}</span>
                <Button size="sm" onClick={cancel}>
                  Cancel
                </Button>
              </div>
              <div className="h-1.5 overflow-hidden rounded-full bg-zinc-100 dark:bg-zinc-800">
                <div className="h-full rounded-full bg-brand-500 transition-[width]" style={{ width: `${expected ? Math.min(100, (d.rows / expected) * 100) : 0}%` }} />
              </div>
              <p className="text-xs text-zinc-500">Keep this page open. The file is saved once it has every row.</p>
            </>
          ) : run.error ? (
            <>
              <p>
                {d.total === null ? "The download didn't start." : `The download stopped after ${num(d.rows, false)} of ${num(expected, false)} rows.`} No file was saved.
              </p>
              <ErrorBox error={run.error} />
              <div className="flex gap-2">
                {(run.error as { startAgain?: boolean }).startAgain ? (
                  <Button size="sm" onClick={() => go({ ...run, d: newDownload() })}>
                    Start again
                  </Button>
                ) : (
                  <Button size="sm" onClick={() => go(run)}>
                    {d.rows ? "Continue" : "Try again"}
                  </Button>
                )}
                <Button size="sm" onClick={cancel}>
                  Cancel
                </Button>
              </div>
            </>
          ) : (
            <>
              <p className="[overflow-wrap:anywhere]">
                Saved <b className="font-medium">{d.file}</b> with {d.rows === expected ? (d.rows === 1 ? "its 1 row" : `all ${num(d.rows, false)} rows`) : `${num(d.rows, false)} rows`}.
              </p>
              {d.rows !== expected && <p className="text-xs text-zinc-500">There were {num(expected, false)} when it began. Some came in or were deleted in the meantime.</p>}
              {d.fromDate && <p className="text-xs text-zinc-500">Visits before {d.fromDate} aren't in it. OpenRev only keeps their daily totals.</p>}
              {run.format === "csv" && d.rows >= EXCEL_ROWS && <p className="text-xs text-zinc-500">Excel shows only the first {num(EXCEL_ROWS, false)} rows of a file. Pick a shorter period to open all of them there.</p>}
            </>
          )}
        </div>
      )}
    </div>
  );
}

export function ExportData({ siteId, canSeeRevenue }: { siteId: string; canSeeRevenue: boolean }) {
  const tables = ["sessions", "events", ...(canSeeRevenue ? ["payments", "failed_payments", "costs"] : []), "visitors"];
  return (
    <Section title="Export your data" description="Download your raw data, with every row. It's your data: take it anywhere.">
      <ExportForm tables={tables.map((k) => ({ key: k, label: k[0].toUpperCase() + k.slice(1).replace("_", " "), path: `/api/sites/${siteId}/export/${k}` }))} />
    </Section>
  );
}

/** The answers of one form. */
export function ExportAnswers({ base }: { base: string }) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <Button onClick={() => setOpen(true)}>
        <DownloadIcon className="h-4 w-4" /> Export
      </Button>
      <Modal open={open} onClose={() => setOpen(false)} title="Export the answers">
        <ExportForm tables={[{ key: "answers", label: "Download", path: `${base}/export` }]} />
      </Modal>
    </>
  );
}
