import { ExternalLink } from "lucide-react";
import { useState } from "react";
import { api } from "../lib/api";
import { useSite } from "../lib/context";
import { num, pct } from "../lib/format";
import { startPage, whyNotHere, type TestItem, type TestReport } from "../lib/tests";
import type { Changes, PartChange } from "../../shared/test-changes";
import { withLink } from "../../shared/tests-edit";
import { testsLine } from "../../shared/tests-line";
import { useTrackerBase } from "./InstallGuide";
import { Button, Card, CodeBlock, ErrorBox } from "./ui";

const WHAT: Record<PartChange["is"], string> = { text: "Text", picture: "Picture", hide: "Hidden", show: "Shown" };

const Value = ({ label, children }: { label: string; children: string }) => (
  <div className="flex gap-3">
    <dt className="w-14 shrink-0 text-zinc-500">{label}</dt>
    <dd className="min-w-0 whitespace-pre-wrap [overflow-wrap:anywhere]">{children}</dd>
  </div>
);

/** Everything that a test changes, as the server has it. Nothing starts that nobody has seen here. */
export function ChangesList({ changes }: { changes: Changes }) {
  if ("page" in changes)
    return (
      <p className="text-sm">
        Visitors of the new version are sent to <code className="code [overflow-wrap:anywhere]">{changes.page}</code>
      </p>
    );
  return (
    <ol aria-label="What changes" className="divide-y divide-zinc-100 rounded-xl border border-zinc-200 dark:divide-zinc-800 dark:border-zinc-800">
      {changes.parts.map((part, i) => (
        <li key={i} className="space-y-1.5 px-4 py-3 text-sm">
          <h3 className="font-medium">
            {WHAT[part.is]} <span className="font-normal text-zinc-500">({i + 1} of {changes.parts.length})</span>
          </h3>
          <dl className="space-y-1">
            {part.to === undefined ? <Value label="Part">{part.was ? `Begins with “${part.was}”` : "A part without text"}</Value> : <Value label="Now">{part.was}</Value>}
            {part.to !== undefined && <Value label="New">{part.to}</Value>}
          </dl>
          {part.at.map((place) => (
            <code key={place} className="block text-xs text-zinc-500 [overflow-wrap:anywhere]">
              {place}
              {part.n ? `, text ${part.n + 1}` : ""}
            </code>
          ))}
        </li>
      ))}
    </ol>
  );
}

/** What a test changes on the page without a developer: the line for the website, the way to the editor, and what's saved. */
export function TestChanges({ test, report, line, path, canEdit }: { test: TestItem; report: TestReport | null; line: string[] | null; path: string; canEdit: boolean }) {
  const { changes, checked } = test.config;
  const draft = test.status === "draft";
  if (test.kind !== "test" || (!changes && !(draft && canEdit))) return null;
  const late = report?.late ?? 0;
  // Late ones are visits. Where the versions count visitors, a share of the two would be wrong.
  const visits = report?.counts === "visits" ? late + report.versions.reduce((sum, v) => sum + v.visitors, 0) : 0;
  return (
    <Card className="space-y-4 p-5">
      <div>
        <h2 className="font-semibold">Changes on the page</h2>
        {draft && canEdit && <p className="mt-1 max-w-3xl text-sm text-zinc-500">You don't need a developer to change a text or a picture, to hide or show a part, or to send visitors to a second page. If your developer builds the new version instead, leave this empty.</p>}
      </div>
      {draft && canEdit && <Edit test={test} line={line ?? []} path={path} />}
      {changes && (
        <div className="space-y-2">
          {draft && <h3 className="text-sm font-medium">What's saved</h3>}
          <ChangesList changes={changes} />
          {draft && <p className="text-sm text-zinc-500">{checked === null ? "Nobody has looked at it in both sizes yet. Open the page, then choose Phone and Laptop at the bottom. After that, the test can start." : "Someone has looked at it on the page, in the size of a phone and of a laptop. The test can start."}</p>}
        </div>
      )}
      {/* When there are many, the result says so itself. */}
      {changes && late > 0 && !report!.late_many && (
        <p className="text-sm text-zinc-500">
          In {num(late, false)} {late === 1 ? "visit" : "visits"}{visits ? ` (${pct(late / visits, 1)})` : ""}, the versions came too late. They showed the original and don't count.
        </p>
      )}
      {!draft && test.status !== "ended" && canEdit && (
        <details className="text-sm">
          <summary className="cursor-pointer text-zinc-500">The line for your website</summary>
          <Line pages={line ?? []} />
        </details>
      )}
    </Card>
  );
}

function Line({ pages }: { pages: string[] }) {
  const { site } = useSite();
  const base = useTrackerBase();
  return (
    <div className="mt-2 space-y-2">
      <CodeBlock code={testsLine(base, site!.id, pages)} className="max-h-48 overflow-y-auto" />
      <p className="text-xs text-zinc-500">
        It holds {pages.length ? "the pages of your tests" : "every page"} back until the versions are there, for half a second at most.{pages.length > 0 && " Other pages don't wait."} Take it out when you have no more tests like this.
      </p>
    </div>
  );
}

function Edit({ test, line, path }: { test: TestItem; line: string[]; path: string }) {
  const { site } = useSite();
  const [address, setAddress] = useState(() => startPage(site!.domain, test.config));
  const [error, setError] = useState<unknown>(null);
  const [busy, setBusy] = useState(false);
  const open = async () => {
    const why = whyNotHere(address, site!.domain, test.config);
    if (why) return setError(why);
    setError(null);
    // Right at the click, or the browser doesn't allow it. The page can't reach this one.
    const win = window.open("about:blank", "_blank");
    if (!win) return setError("Your browser didn't open the page. Allow OpenRev to open windows, and try again.");
    win.opener = null;
    setBusy(true);
    try {
      const { key } = await api<{ key: string }>(`${path}/edit`, { method: "POST" });
      win.location.href = withLink(new URL(address), `openrev_edit=${key}`);
    } catch (err) {
      win.close();
      setError(err);
    }
    setBusy(false);
  };
  return (
    <ol className="list-decimal space-y-5 pl-5 text-sm">
      <li>
        <p>
          Put this in the head of your website, right after OpenRev's tracking script. {line.length > 0 && "It names the pages of your tests, so replace it when a test on another page is added."}
        </p>
        <Line pages={line} />
      </li>
      <li>
        <p>Open the page and point at what should be different.</p>
        <form
          className="mt-2 flex flex-wrap gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            void open();
          }}
        >
          <input className="input min-w-0 flex-1 basis-64" type="url" required aria-label="Address of the page" value={address} onChange={(e) => setAddress(e.target.value)} />
          <Button type="submit" variant="primary" loading={busy}>
            <ExternalLink className="h-4 w-4" /> Open the page
          </Button>
        </form>
        <p className="mt-2 text-xs text-zinc-500">If there's no bar at the bottom of the page, the line from step 1 isn't there yet. The link works for an hour, and only for this draft. Don't pass it on.</p>
        <div className="mt-2">
          <ErrorBox error={error} />
        </div>
      </li>
    </ol>
  );
}
