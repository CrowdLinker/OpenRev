import { Plug, Unplug } from "lucide-react";
import { useState } from "react";
import { api, useApi } from "../lib/api";
import { dateTime, timeAgo } from "../lib/format";
import { Button, CopyButton, ErrorBox, Section } from "./ui";

/** Assistants (ChatGPT, Claude...) the person connected by signing in: src/server/routes/assistants.ts. */
interface ConnectedAssistant {
  id: string;
  name: string;
  /** The site it answers to. Empty for an app on someone's computer. */
  host: string;
  connected_at: number;
  last_used_at: number | null;
  ended_at: number | null;
  sites: { id: string; name: string; revenue: boolean }[];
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
  const { name, host, sites, ended_at } = assistant;
  const remove = async () => {
    if (!ended_at && !confirm(`Disconnect ${name}? It stops working at once.`)) return;
    setBusy(true);
    setError(null);
    try {
      await api(`/api/assistants/${assistant.id}`, { method: "DELETE" });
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
            OpenRev disconnected it on {dateTime(ended_at)}, because its sign-in was used twice. Someone may have copied it, or the app made a mistake. If you still use it, connect it again.
          </p>
        ) : (
          <>
            <div className="mt-1 break-words text-zinc-600 dark:text-zinc-400">
              {sites.length ? sites.map((site) => (site.revenue ? site.name : `${site.name} (without revenue)`)).join(", ") : "No websites: you no longer have access to the ones you picked"}
            </div>
            <div className="mt-0.5 text-xs text-zinc-500">
              Connected {timeAgo(assistant.connected_at)} · {assistant.last_used_at ? `last used ${timeAgo(assistant.last_used_at)}` : "never used"}
            </div>
          </>
        )}
        <ErrorBox error={error} />
      </div>
      <Button size="sm" loading={busy} onClick={remove}>
        {ended_at ? "Got it" : "Disconnect"}
      </Button>
    </div>
  );
}

/** The address to paste, and the person's connected assistants. In Account, and in each website's API & MCP settings. */
export function AssistantsSection() {
  const { data, error, reload } = useAccess();
  return (
    <Section
      title="Assistants"
      description="Ask ChatGPT, Claude and other assistants about your traffic and revenue. You sign in to connect one, and choose the websites it can read. It can't change anything."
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
 * What still has access after a new password, which doesn't end it: shown right after the change, since people often
 * change it because they fear that someone got in. Shows nothing when there's nothing left.
 */
export function RemainingAccess() {
  const { data, error, reload } = useAccess();
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState<unknown>(null);
  if (error) return <ErrorBox error={error} />;
  const connected = data?.assistants.filter((assistant) => !assistant.ended_at) ?? [];
  if (!data || (!connected.length && !data.keys)) return null;
  return (
    <div className="space-y-3 rounded-lg border border-amber-200 bg-amber-50 p-4 text-sm text-amber-900 dark:border-amber-900 dark:bg-amber-500/10 dark:text-amber-200">
      <p className="font-medium">A new password doesn't end this access:</p>
      {!!connected.length && (
        <>
          <ul className="space-y-1">
            {connected.map((assistant) => (
              <li key={assistant.id} className="flex items-start gap-2">
                <Plug className="mt-0.5 h-4 w-4 shrink-0" />
                <span className="min-w-0 break-words">
                  {assistant.name}, {assistant.last_used_at ? `last used ${timeAgo(assistant.last_used_at)}` : "never used"}
                </span>
              </li>
            ))}
          </ul>
          <Button
            size="sm"
            loading={busy}
            onClick={async () => {
              setBusy(true);
              setFailed(null);
              try {
                await api("/api/assistants", { method: "DELETE" });
                reload();
              } catch (err) {
                setFailed(err);
              } finally {
                setBusy(false);
              }
            }}
          >
            <Unplug className="h-4 w-4" /> {connected.length === 1 ? "Disconnect it" : `Disconnect all ${connected.length} assistants`}
          </Button>
          <ErrorBox error={failed} />
        </>
      )}
      {!!data.keys && (
        <p>
          {connected.length ? "You also have" : "You have"} {data.keys === 1 ? "1 API key or account token. If someone may have seen it, revoke it" : `${data.keys} API keys and account tokens. If someone may have seen them, revoke them`}:
          account tokens on your Account page, API keys in each website's settings.
        </p>
      )}
    </div>
  );
}
