import { useState } from "react";
import { api, useApi } from "../lib/api";
import { dateTime, timeAgo } from "../lib/format";
import { limitsText, type TestLimits } from "../lib/test-limits";
import { Button, CopyButton, ErrorBox, Modal, Section } from "./ui";

/** Assistants (ChatGPT, Claude...) the person connected by signing in: src/server/routes/assistants.ts. */
interface ConnectedAssistant {
  id: string;
  name: string;
  /** The site it answers to. Empty for an app on someone's computer. */
  host: string;
  connected_at: number;
  last_used_at: number | null;
  ended_at: number | null;
  /** The app itself, or OpenRev because the connection's sign-in was used twice. */
  ended_by: "app" | "openrev" | null;
  sites: { id: string; name: string; revenue: boolean; tests: TestLimits | null }[];
  /** Its tests that run now. */
  running: number;
  /** Names, emails and single visitors. */
  people: boolean;
  /** What visitors wrote in forms. */
  answers: boolean;
}

interface Access {
  /** The address of the MCP server, to paste into an assistant. */
  address: string;
  /** Whether that address can sign assistants in: it needs https. */
  secure: boolean;
  assistants: ConnectedAssistant[];
  /** How many API keys and account tokens the person has. */
  keys: number;
}

const useAccess = () => useApi<Access>("/api/assistants");

function AssistantRow({ assistant, onChange }: { assistant: ConnectedAssistant; onChange: () => void }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [asking, setAsking] = useState(false);
  const { name, host, sites, ended_at, ended_by, running } = assistant;
  const tests = running === 1 ? "test" : `${running} tests`;
  const remove = async (stop?: boolean) => {
    // Its tests don't end with it, so that's a question of its own.
    if (running && stop === undefined) return setAsking(true);
    if (!running && !ended_at && !confirm(`Disconnect ${name}? It stops working at once.`)) return;
    setBusy(true);
    setError(null);
    setAsking(false);
    try {
      const { still } = await api<{ still?: string }>(`/api/assistants/${assistant.id}${stop ? "?tests=stop" : ""}`, { method: "DELETE" });
      if (still) alert(still);
      onChange();
    } catch (err) {
      setError(err);
      setBusy(false);
    }
  };
  return (
    <div className="flex flex-wrap items-start gap-x-3 gap-y-2 py-3 text-sm">
      <div className="min-w-0 flex-1 basis-56">
        <div className="font-medium break-words">{name}</div>
        <div className="text-xs break-all text-zinc-500">{host || "An app on your computer"}</div>
        {ended_at ? (
          <p className="mt-1 text-amber-700 dark:text-amber-400">
            {ended_by === "app"
              ? `The app disconnected itself on ${dateTime(ended_at)}. If you didn't do that in the app, someone may have copied its sign-in.`
              : `OpenRev disconnected it on ${dateTime(ended_at)}, because its sign-in was used twice. Someone may have copied it, or the app made a mistake.`}{" "}
            If you still use it, connect it again.
          </p>
        ) : (
          <>
            <div className="mt-1 break-words text-zinc-600 dark:text-zinc-400">
              {sites.length ? sites.map((site) => (site.revenue ? site.name : `${site.name} (without revenue)`)).join(", ") : "No websites: you no longer have access to the ones you picked"}
            </div>
            <div className="mt-0.5 text-xs text-zinc-500">
              {assistant.people ? "Reads names and emails" : "Doesn't read names and emails"} · {assistant.answers ? "Reads written answers" : "Doesn't read written answers"}
            </div>
            <div className="mt-0.5 text-xs text-zinc-500">
              {sites.some((site) => site.tests) ? sites.filter((site) => site.tests).map((site) => <span key={site.id} className="block break-words">{site.name}: {limitsText(site.tests!)}</span>) : "Doesn't change anything"}
            </div>
            <div className="mt-0.5 text-xs text-zinc-500">
              Connected {timeAgo(assistant.connected_at)} · {assistant.last_used_at ? `last used ${timeAgo(assistant.last_used_at)}` : "never used"}
            </div>
          </>
        )}
        <ErrorBox error={error} />
      </div>
      <Button size="sm" loading={busy} onClick={() => remove()}>
        {ended_at ? "Got it" : "Disconnect"}
      </Button>
      <Modal open={asking} onClose={() => setAsking(false)} title={`Disconnect ${name}`}>
        <div className="space-y-4">
          <p className="text-sm text-zinc-600 dark:text-zinc-400">
            {ended_at ? "It's disconnected already." : "It stops working at once."} It started {running === 1 ? "a test that still runs" : `${running} tests that still run`}, and OpenRev decides {running === 1 ? "it" : "them"} at the planned end, also without the assistant. If you stop {running === 1 ? "it" : "them"} now, everyone gets the original again, and there's no result.
          </p>
          <div className="flex flex-wrap justify-end gap-2">
            <Button onClick={() => remove(true)}>Disconnect and stop its {tests}</Button>
            <Button variant="primary" onClick={() => remove(false)}>
              Disconnect, let {running === 1 ? "it" : "them"} run
            </Button>
          </div>
        </div>
      </Modal>
    </div>
  );
}

/** The address to paste, and the person's connected assistants. In Account, and in each website's API & MCP settings. */
export function AssistantsSection() {
  const { data, error, reload } = useAccess();
  return (
    <Section
      title="Assistants"
      description="Ask ChatGPT, Claude and other assistants about your traffic and revenue. You sign in to connect one, and choose what it can read. It can't change anything, unless you let it run A/B tests."
    >
      <ErrorBox error={error} />
      {data &&
        (data.secure ? (
          <>
            <p className="mb-2 text-sm text-zinc-600 dark:text-zinc-400">To connect one, add this address in it as a custom connector (MCP server):</p>
            <div className="flex items-center gap-2">
              <code className="code flex-1 break-all">{data.address}</code>
              <CopyButton text={data.address} />
            </div>
          </>
        ) : (
          <p className="text-sm text-zinc-600 dark:text-zinc-400">
            To connect assistants, open OpenRev over https. If it already is, set <code className="code">PUBLIC_URL</code> to its https address.
          </p>
        ))}
      {!!data?.assistants.length && (
        <div className="mt-4 divide-y divide-zinc-100 border-t border-zinc-100 dark:divide-zinc-800 dark:border-zinc-800">
          {data.assistants.map((assistant) => (
            <AssistantRow key={assistant.id} assistant={assistant} onChange={reload} />
          ))}
        </div>
      )}
    </Section>
  );
}

/**
 * What still works after a new password: shown right after the change, since people often change it because they fear
 * that someone got in. Shows nothing when there's nothing left.
 */
export function RemainingAccess() {
  const { data, error } = useAccess();
  if (error) return <ErrorBox error={error} />;
  if (!data?.keys) return null;
  return (
    <div className="rounded-lg border border-amber-200 bg-amber-50 p-4 text-sm text-amber-900 dark:border-amber-900 dark:bg-amber-500/10 dark:text-amber-200">
      <p className="font-medium">
        {data.keys === 1 ? "Your API key or account token still works" : `Your ${data.keys} API keys and account tokens still work`}
      </p>
      <p className="mt-1">
        If someone may have seen {data.keys === 1 ? "it, revoke it" : "them, revoke them"}: account tokens on your Account page, API keys in each website's settings.
      </p>
    </div>
  );
}
