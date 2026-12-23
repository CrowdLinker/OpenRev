import { Moon, Printer, Sun } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { SellerReportView } from "../components/SellerReport";
import { Logo, useTheme } from "../components/Shell";
import { Button, ErrorBox, Loading } from "../components/ui";
import { api, ApiError } from "../lib/api";

/** A seller's report, opened with its link: /report/:token#fingerprint. No account, no cookie. */
export function ReportPage({ token }: { token: string }) {
  const [report, setReport] = useState<string>();
  const [error, setError] = useState<Error>();
  const [asks, setAsks] = useState(false);
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [dark, toggle] = useTheme();
  const asked = useRef(false);
  // What the link said when it was opened, whatever happens to the address later.
  const [expected] = useState(() => /^#([0-9a-f]{64})$/.exec(window.location.hash)?.[1] ?? null);

  const open = async (body: { password?: string }) => {
    setBusy(true);
    setError(undefined);
    try {
      setReport((await api<{ data: string }>(`/api/report/${token}`, { body })).data);
    } catch (err) {
      const needs = err instanceof ApiError && !!(err.data as { password?: boolean })?.password;
      setAsks(needs);
      if (!needs || body.password) setError(err as Error);
    }
    setBusy(false);
  };
  useEffect(() => {
    // Once per page load: every request counts as an opening.
    if (asked.current) return;
    asked.current = true;
    document.title = "Revenue report";
    void open({});
  });

  return (
    <div className="mx-auto max-w-5xl px-4 py-6 sm:px-6 print:max-w-none print:p-0">
      <div className="mb-5 flex items-center justify-between print:hidden">
        <Logo />
        <div className="flex gap-1">
          {report && (
            <Button size="sm" variant="ghost" onClick={() => window.print()} aria-label="Print or save as PDF">
              <Printer className="h-4 w-4" />
              <span className="hidden sm:inline">Print or save as PDF</span>
            </Button>
          )}
          <Button size="sm" variant="ghost" onClick={toggle} aria-label={dark ? "Light mode" : "Dark mode"}>
            {dark ? <Sun className="h-4 w-4" /> : <Moon className="h-4 w-4" />}
          </Button>
        </div>
      </div>
      {report ? (
        <SellerReportView data={report} expected={expected} />
      ) : asks ? (
        <form
          className="card mx-auto mt-16 max-w-sm space-y-4 p-6"
          onSubmit={(e) => {
            e.preventDefault();
            void open({ password });
          }}
        >
          <h1 className="text-lg font-semibold">This report has a password</h1>
          <p className="text-sm text-zinc-500">The person who sent you the link has it.</p>
          <input className="input" type="password" aria-label="Password" autoFocus autoComplete="off" value={password} onChange={(e) => setPassword(e.target.value)} />
          {error && <ErrorBox error={error} />}
          <Button variant="primary" className="w-full" loading={busy} disabled={!password}>
            Open the report
          </Button>
        </form>
      ) : error ? (
        <div className="mx-auto max-w-md py-24">
          <ErrorBox error={error} />
        </div>
      ) : (
        <Loading className="min-h-[60vh]" />
      )}
    </div>
  );
}
