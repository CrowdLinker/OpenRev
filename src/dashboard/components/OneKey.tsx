import { AlertTriangle, CheckCircle2, ExternalLink, Info } from "lucide-react";
import { useState, type ReactNode } from "react";
import { api } from "../lib/api";
import { dateTime } from "../lib/format";
import type { LastTestPayment } from "./TestPayments";
import { ProductsInput } from "./Products";
import { Badge, Button, cx, ErrorBox, Field, Modal } from "./ui";

export interface OneKeyInfo {
  field: string;
  sets: string[];
  label: string;
  placeholder: string;
  /** What the provider calls its test mode. */
  testName: string;
  /** Fields worth filling in along with the key. */
  options: string[];
  keyPage: string;
  steps: string[];
  permissions: { label: string; code?: string; why: string; required?: boolean }[];
  webhooksPage: string;
}

export interface ProviderInfo {
  id: string;
  name: string;
  website: string;
  /** Not yet used with a real account. */
  beta: boolean;
  description: string;
  fields: { key: string; label: string; type: string; required?: boolean; placeholder?: string; help?: string; options?: { value: string; label: string }[]; secret?: boolean }[];
  events: string[];
  metadataHint: string | null;
  supportsImport: boolean;
  marksTests: boolean;
  /** With a key, "Products to count" can be picked by name. */
  listsProducts: boolean;
  /** How to connect it with one key, or null when it only works by hand. */
  oneKey: OneKeyInfo | null;
}

/** The webhook that OpenRev made with a key. */
export interface ManagedWebhook {
  unfinished: boolean;
  id: string | null;
  url: string | null;
  test: boolean;
  has_key: boolean;
  moved: boolean;
  state: "on" | "off" | "gone" | null;
  /** The provider refuses the key, so what `state` says is from before. */
  key_refused: boolean;
  checked_at: number | null;
  lacks: string[];
  others: { id: string; url: string }[];
  added: { events: string[]; at: number } | null;
}

export interface Integration {
  id: string;
  provider: string;
  name: string;
  enabled: boolean;
  last_event_at: number | null;
  last_error: string | null;
  missing: string[];
  config: Record<string, string | null>;
  webhook_url: string;
  created_at: number;
  test_mode: boolean;
  last_test: LastTestPayment | null;
  /** The last sale that "Products to count" left out. */
  left_out?: { at: number; products: { id: string; name: string | null }[] } | null;
  managed: ManagedWebhook | null;
  /** Events a webhook made by hand may lack. Sales come in without them. */
  add_events?: string[] | null;
}

/** Where this OpenRev is, and why a payment provider can't reach it there. */
export interface Address {
  url: string;
  problem: "http" | "local" | null;
}

export interface Connected {
  integration: Integration;
  test: boolean;
  existing: boolean;
  missing: string[];
  others: { id: string; url: string }[];
}

/** A webhook that OpenRev made and couldn't delete. */
export interface WebhookLeft {
  provider: string;
  id: string | null;
  url: string | null;
  webhooksPage: string;
  why: string;
}

const linkClass = "font-medium text-brand-600 hover:underline dark:text-brand-400";

/** "Live mode", or what the provider calls its test mode. */
export const modeName = (provider: ProviderInfo, test: boolean) => {
  const name = test ? (provider.oneKey?.testName ?? "test mode") : "live mode";
  return name[0].toUpperCase() + name.slice(1);
};

function Out({ href, children }: { href: string; children: ReactNode }) {
  return (
    <a className={linkClass} href={href} target="_blank" rel="noreferrer">
      {children}
      <ExternalLink className="mb-0.5 ml-1 inline h-3 w-3" aria-hidden />
    </a>
  );
}

function Codes({ items }: { items: string[] }) {
  return (
    <>
      {items.map((e, n) => (
        <span key={e}>
          {n > 0 && ", "}
          <code className="code break-all">{e}</code>
        </span>
      ))}
    </>
  );
}

/** Imports page by page until there's no more. */
export function useImport(siteId: string, integrationId: string, onDone?: () => void) {
  const [status, setStatus] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const run = async () => {
    setError(null);
    setBusy(true);
    let cursor: string | null = null;
    let total: number | null = 0;
    let tests = 0;
    let leftOut = 0;
    try {
      do {
        setStatus(total === null ? "Importing…" : `Importing… ${total} payments`);
        // Without "Can see revenue" the count is left out, and so is it here.
        const r: { imported?: number; tests?: number; left_out?: number; nextCursor: string | null } = await api(`/api/sites/${siteId}/integrations/${integrationId}/import`, { body: { cursor } });
        total = r.imported === undefined || total === null ? null : total + r.imported;
        tests += r.tests ?? 0;
        leftOut += r.left_out ?? 0;
        cursor = r.nextCursor;
      } while (cursor);
      const left = tests ? ` ${tests} test ${tests === 1 ? "payment" : "payments"} left out.` : "";
      const others = leftOut ? ` ${leftOut} of products you don't count left out.` : "";
      setStatus(total === null ? "Imported ✓" : `Imported ${total} payments ✓${left}${others}`);
      onDone?.();
    } catch (err) {
      setError(err);
      setStatus(null);
    }
    setBusy(false);
  };
  return { status, busy, error, run };
}

/** The two ways to connect, side by side. */
export function WayToConnect({ value, onChange }: { value: "key" | "hand"; onChange: (v: "key" | "hand") => void }) {
  const ways = [
    { value: "key" as const, title: "With one key", text: "OpenRev makes the webhook for you." },
    { value: "hand" as const, title: "By hand", text: "You add the webhook yourself. No key needed." },
  ];
  return (
    <div className="grid grid-cols-2 gap-2" role="radiogroup" aria-label="How to connect">
      {ways.map((w) => (
        <button
          key={w.value}
          type="button"
          role="radio"
          aria-checked={value === w.value}
          onClick={() => onChange(w.value)}
          className={cx(
            "rounded-xl border px-3 py-2.5 text-left transition",
            value === w.value ? "border-brand-500 bg-brand-50/60 dark:border-brand-500 dark:bg-brand-500/10" : "border-zinc-200 hover:border-zinc-300 dark:border-zinc-800 dark:hover:border-zinc-700",
          )}
        >
          <span className="block text-sm font-medium">{w.title}</span>
          <span className="block text-xs text-zinc-500">{w.text}</span>
        </button>
      ))}
    </div>
  );
}

/** One field: the key. With `integration`, it goes into that connection. */
export function OneKeyForm({
  siteId,
  provider,
  integration,
  address,
  onConnected,
  onFailed,
  onByHand,
}: {
  siteId: string;
  provider: ProviderInfo & { oneKey: OneKeyInfo };
  integration?: Integration;
  address: Address;
  onConnected: (c: Connected) => void;
  /** A set-up that stopped halfway is in the list already. */
  onFailed?: () => void;
  /** Leaves it out where by hand is what they come from. */
  onByHand?: () => void;
}) {
  const { oneKey, name } = provider;
  const [key, setKey] = useState("");
  const [options, setOptions] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);

  if (address.problem)
    return (
      <div className="space-y-3">
        <div className="flex gap-2 rounded-lg border border-amber-200 bg-amber-50 px-3 py-2.5 text-sm text-amber-900 dark:border-amber-900 dark:bg-amber-500/10 dark:text-amber-200">
          <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden />
          <div>
            <p className="font-medium">{name} can't reach this OpenRev</p>
            <p className="mt-0.5">
              You opened it at <code className="break-all">{address.url}</code>.{" "}
              {address.problem === "http" ? `${name} only sends to https addresses. Set up https, then open OpenRev there.` : `That's a local address. Open OpenRev at its public https address, then connect here.`}
              {onByHand && " Or connect by hand, and give the webhook another address that leads here."}
            </p>
          </div>
        </div>
        {onByHand && <Button onClick={onByHand}>Connect by hand</Button>}
      </div>
    );

  const submit = async () => {
    setBusy(true);
    setError(null);
    try {
      const done = await api<Connected>(`/api/sites/${siteId}/integrations/one-key`, { body: { provider: provider.id, key, integration_id: integration?.id, config: options } });
      setKey("");
      onConnected(done);
    } catch (err) {
      setError(err);
      onFailed?.();
    }
    setBusy(false);
  };

  return (
    <form
      className="space-y-4"
      onSubmit={(e) => {
        e.preventDefault();
        void submit();
      }}
    >
      {integration && !integration.managed && (
        <p className="text-sm text-zinc-600 dark:text-zinc-400">
          OpenRev makes its own webhook in {name}. The one you made stays as it is, and both keep working: no sale is lost, and none counts twice. Once the new one has sent something, you can delete yours in {name}.
        </p>
      )}
      <ol className="list-decimal space-y-1 pl-5 text-sm text-zinc-600 dark:text-zinc-400">
        {oneKey.steps.map((s, n) => (
          <li key={s}>{n === 0 ? <Out href={oneKey.keyPage}>{s.replace(/\.$/, "")}</Out> : s}</li>
        ))}
      </ol>
      <div className="rounded-lg border border-zinc-200 dark:border-zinc-800">
        <div className="border-b border-zinc-200 px-3 py-2 text-xs font-medium text-zinc-500 dark:border-zinc-800">What the key may do</div>
        <ul className="divide-y divide-zinc-100 dark:divide-zinc-800">
          {oneKey.permissions.map((p) => (
            <li key={p.label} className="px-3 py-2 text-sm">
              <div className="flex flex-wrap items-center gap-x-2">
                <span className="font-medium">{p.label}</span>
                {p.code && <code className="code">{p.code}</code>}
                {!p.required && <span className="text-xs text-zinc-500">optional</span>}
              </div>
              <div className="text-xs text-zinc-500">For {p.why}.</div>
            </li>
          ))}
        </ul>
      </div>
      <Field label={oneKey.label} help="Stored encrypted and never shown again. You can remove it after connecting, and the webhook keeps working.">
        <input className="input font-mono text-xs" type="password" autoComplete="off" value={key} placeholder={oneKey.placeholder} onChange={(e) => setKey(e.target.value)} aria-label={oneKey.label} />
      </Field>
      {!integration &&
        provider.fields
          .filter((f) => oneKey.options.includes(f.key))
          .map((f) => (
            <details key={f.key} className="text-sm">
              <summary className="cursor-pointer font-medium text-zinc-600 dark:text-zinc-400">{f.label} (optional)</summary>
              <div className="mt-2">
                <ProductsInput
                  siteId={siteId}
                  provider={provider}
                  label={f.label}
                  placeholder={f.placeholder}
                  value={options[f.key] ?? ""}
                  onChange={(v) => setOptions({ ...options, [f.key]: v })}
                  from={key.trim() ? { key: key.trim() } : null}
                  keyHint="Paste the key above first, then pick your products by name."
                />
              </div>
              <p className="help">{f.help}</p>
            </details>
          ))}
      <ErrorBox error={error} />
      <div className="flex justify-end">
        <Button variant="money" type="submit" loading={busy} disabled={!key.trim()}>
          {integration?.managed?.has_key ? "Change key" : integration ? "Use this key" : "Connect"}
        </Button>
      </div>
      {busy && <p className="text-right text-xs text-zinc-500">Asking {name}. This takes a few seconds.</p>}
    </form>
  );
}

function Note({ children, warn }: { children: ReactNode; warn?: boolean }) {
  const Icon = warn ? AlertTriangle : Info;
  return (
    <div className="flex gap-2 text-sm text-zinc-600 dark:text-zinc-400">
      <Icon className={cx("mt-0.5 h-4 w-4 shrink-0", warn ? "text-amber-600" : "text-zinc-400")} aria-hidden />
      <div className="min-w-0">{children}</div>
    </div>
  );
}

function Others({ others, provider }: { others: { id: string }[]; provider: ProviderInfo }) {
  return (
    <>
      {others.length === 1 ? "Another webhook, made by hand, also sends" : "Other webhooks, made by hand, also send"} here: <Codes items={others.map((o) => o.id)} />. No sale counts twice. OpenRev never touches{" "}
      {others.length === 1 ? "it" : "them"}. You can delete {others.length === 1 ? "it" : "them"} in {provider.oneKey ? <Out href={provider.oneKey.webhooksPage}>{provider.name}</Out> : provider.name}.
    </>
  );
}

/** Shown once a key worked. */
export function ConnectedView({ siteId, provider, result, onClose, checkout }: { siteId: string; provider: ProviderInfo; result: Connected; onClose: () => void; checkout: ReactNode }) {
  const { integration: i, missing } = result;
  const history = useImport(siteId, i.id);
  return (
    <div className="space-y-4">
      <div className="flex gap-2.5">
        <CheckCircle2 className="mt-0.5 h-5 w-5 shrink-0 text-money-600" aria-hidden />
        <div>
          <p className="flex flex-wrap items-center gap-2 font-medium">
            {provider.name} is connected <Badge color={result.test ? "amber" : "green"}>{modeName(provider, result.test)}</Badge>
          </p>
          <p className="mt-0.5 text-sm text-zinc-600 dark:text-zinc-400">
            {result.existing ? "This account was already connected to this website, so OpenRev uses that connection. " : ""}
            {result.test ? `This is a ${provider.oneKey?.testName} key. Its payments stay out of your revenue, unless this website counts test payments.` : `${provider.name} now tells OpenRev about every new sale and refund.`}
          </p>
        </div>
      </div>
      {result.others.length > 0 && (
        <Note>
          <Others others={result.others} provider={provider} />
        </Note>
      )}
      {missing.length > 0 && (
        <Note warn>
          The key lacks {missing.length === 1 ? "a permission" : "permissions"} for {provider.oneKey?.permissions.filter((p) => missing.includes(p.label)).map((p) => p.why).join(", ")}: <b>{missing.join(", ")}</b>. Sales come in without{" "}
          {missing.length === 1 ? "it" : "them"}. To add {missing.length === 1 ? "it" : "them"}, edit the key in {provider.oneKey ? <Out href={provider.oneKey.keyPage}>{provider.name}</Out> : provider.name}. You don't have to paste it again.
        </Note>
      )}
      {provider.supportsImport && !missing.length && (
        <div className="rounded-xl border border-zinc-200 p-3.5 dark:border-zinc-800">
          <p className="text-sm font-medium">Bring in past payments?</p>
          <p className="mt-0.5 text-sm text-zinc-500">They fill your revenue charts from before today. A payment that's here already isn't added twice.</p>
          <div className="mt-2.5 flex flex-wrap items-center gap-3">
            <Button size="sm" onClick={history.run} loading={history.busy}>
              Import history
            </Button>
            {history.status && <span className="text-xs text-zinc-500">{history.status}</span>}
          </div>
          <div className="mt-2 empty:hidden">
            <ErrorBox error={history.error} />
          </div>
        </div>
      )}
      <div className="border-t border-zinc-200 pt-4 dark:border-zinc-800">
        <p className="mb-1.5 text-sm font-medium">One thing is left: your checkout has to say who buys</p>
        {checkout}
      </div>
      <div className="flex justify-end">
        <Button variant="primary" onClick={onClose}>
          Done
        </Button>
      </div>
    </div>
  );
}

/** The badge of a connection whose webhook has a problem, or null when it's as good as one made by hand. */
export function managedBadge(m: ManagedWebhook, provider: string): { color: "red" | "amber"; text: string } | null {
  if (m.unfinished) return { color: "amber", text: "Set-up not finished" };
  if (m.state === "off") return { color: "red", text: `Switched off in ${provider}` };
  if (m.state === "gone") return { color: "red", text: `Webhook deleted in ${provider}` };
  if (m.key_refused) return { color: "amber", text: "Key no longer works" };
  return null;
}

/** What's to know about the webhook that OpenRev made, with a button for what can be done about it. */
export function ManagedNotes({ siteId, integration: i, provider, address, onChange, onKey }: { siteId: string; integration: Integration; provider: ProviderInfo; address: Address; onChange: () => void; onKey: () => void }) {
  const m = i.managed!;
  const name = provider.name;
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  // Every repair is the same request: OpenRev looks at the webhook and does what's needed.
  const repair = async () => {
    setBusy(true);
    setError(null);
    try {
      await api(`/api/sites/${siteId}/integrations/one-key`, { body: { provider: provider.id, integration_id: i.id } });
      onChange();
    } catch (err) {
      setError(err);
    }
    setBusy(false);
  };
  const button = (text: string) => (
    <Button size="sm" className="mt-1.5" onClick={m.has_key && !m.key_refused ? repair : onKey} loading={busy}>
      {m.key_refused ? "Change key" : text}
    </Button>
  );
  const alsoKey = m.key_refused && ` ${name} no longer accepts the key either. Paste a new one, and OpenRev puts the webhook right too.`;
  /** Only one of these at a time: the first is what stops the next ones from mattering. */
  const problem = m.unfinished ? (
    <>
      The set-up stopped halfway{i.missing.length ? ", so no sales come in yet" : ". The webhook you made by hand still works"}. Finish it: OpenRev first looks for a webhook it already made, so there's never a second one.
      <div>{button("Finish set-up")}</div>
    </>
  ) : m.state === "gone" ? (
    <>
      The webhook OpenRev made was deleted in {name}, so no sales come in. Make it again, then import the history for the sales in between.{alsoKey}
      <div>{button("Make it again")}</div>
    </>
  ) : m.state === "off" ? (
    <>
      {name} no longer sends to OpenRev: the webhook is switched off there. Providers do that when OpenRev couldn't be reached for a while. Turn it on, then import the history for the sales in between.{alsoKey}
      <div>{button("Turn it on again")}</div>
    </>
  ) : m.moved && !address.problem ? (
    <>
      The webhook sends to <code className="break-all">{m.url}</code>, but you opened OpenRev at <code className="break-all">{address.url}</code>. If OpenRev moved there for good, move the webhook too.{alsoKey}
      <div>{button("Move the webhook here")}</div>
    </>
  ) : m.key_refused ? (
    <>
      {name} no longer accepts the key, or it lacks a permission now. Sales still come in as long as the webhook is on there. Importing{provider.id === "stripe" && ", trying the checkout"} and removing the webhook for you don't work until you change it.
      <div>
        <Button size="sm" className="mt-1.5" onClick={onKey}>
          Change key
        </Button>
      </div>
    </>
  ) : m.lacks.length ? (
    <>
      Someone took events off the webhook in {name}: <Codes items={m.lacks} />. OpenRev misses what they tell.
      <div>{button("Add them again")}</div>
    </>
  ) : null;
  return (
    <div className="mt-3 space-y-2">
      {problem && <Note warn>{problem}</Note>}
      <ErrorBox error={error} />
      {m.others.length > 0 && !m.unfinished && (
        <Note>
          <Others others={m.others} provider={provider} />
        </Note>
      )}
      {m.added && (
        <Note>
          On {new Date(m.added.at).toLocaleDateString()}, OpenRev added {m.added.events.length === 1 ? "an event" : "events"} to its webhook, which this version needs: <Codes items={m.added.events} />.
        </Note>
      )}
      {m.id && (
        <p className="text-xs text-zinc-500">
          OpenRev made this webhook in {provider.oneKey ? <Out href={provider.oneKey.webhooksPage}>{name}</Out> : name}: <code className="code break-all">{m.id}</code>
          {!m.has_key && ". It has no key, so OpenRev can't import or check the webhook."}
          {m.has_key && m.checked_at && <> · checked {dateTime(m.checked_at)}</>}
        </p>
      )}
    </div>
  );
}

/** Change or remove the key, in the connection's settings. */
export function KeySettings({ siteId, integration: i, provider, address, onDone }: { siteId: string; integration: Integration; provider: ProviderInfo & { oneKey: OneKeyInfo }; address: Address; onDone: () => void }) {
  const [step, setStep] = useState<"change" | "remove" | null>(i.managed?.has_key ? null : "change");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  if (step === "change")
    return (
      <div>
        <p className="mb-3 text-sm text-zinc-600 dark:text-zinc-400">
          {i.managed?.has_key ? `Paste a new key of the same ${provider.name} account. The webhook stays the same.` : `Paste a key of the same ${provider.name} account, and OpenRev can import and look after the webhook again.`}
        </p>
        <OneKeyForm siteId={siteId} provider={provider} integration={i} address={address} onConnected={onDone} />
      </div>
    );
  if (step === "remove")
    return (
      <div className="space-y-3 text-sm">
        <p>Without the key, sales still come in. These things stop:</p>
        <ul className="list-disc space-y-1 pl-5 text-zinc-600 dark:text-zinc-400">
          {provider.supportsImport && <li>Importing past payments.</li>}
          {provider.id === "stripe" && <li>Trying your checkout.</li>}
          <li>Seeing that {provider.name} switched the webhook off, and turning it on again.</li>
          <li>Deleting the webhook when you disconnect. You then do that in {provider.name}.</li>
        </ul>
        <p className="text-zinc-600 dark:text-zinc-400">
          This only takes the key out of OpenRev. To make it useless, also delete it in <Out href={provider.oneKey.keyPage}>{provider.name}</Out>.
        </p>
        <ErrorBox error={error} />
        <div className="flex justify-end gap-2">
          <Button variant="ghost" onClick={() => setStep(null)}>
            Keep the key
          </Button>
          <Button
            variant="danger"
            loading={busy}
            onClick={async () => {
              setBusy(true);
              setError(null);
              try {
                await api(`/api/sites/${siteId}/integrations/${i.id}/key`, { method: "DELETE" });
                onDone();
              } catch (err) {
                setError(err);
              }
              setBusy(false);
            }}
          >
            Remove key
          </Button>
        </div>
      </div>
    );
  return (
    <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-zinc-200 p-3.5 dark:border-zinc-800">
      <div className="text-sm">
        <div className="font-medium">{provider.oneKey.label}</div>
        <div className="text-xs text-zinc-500">{modeName(provider, !!i.managed?.test)}. Stored encrypted.</div>
      </div>
      <div className="flex gap-1.5">
        <Button size="sm" onClick={() => setStep("change")}>
          Change key
        </Button>
        <Button size="sm" variant="ghost" onClick={() => setStep("remove")}>
          Remove key
        </Button>
      </div>
    </div>
  );
}

/** After disconnecting: webhooks that OpenRev made and couldn't delete. */
export function WebhooksLeft({ left, onClose }: { left: WebhookLeft[]; onClose: () => void }) {
  return (
    <Modal open onClose={onClose} title="Disconnected, but a webhook is left">
      <div className="space-y-4 text-sm">
        {left.map((l) => (
          <div key={`${l.provider}${l.id}`} className="space-y-1.5">
            <p>
              {l.id ? (
                <>
                  OpenRev couldn't delete the webhook it made in {l.provider}: <code className="code break-all">{l.id}</code>.
                </>
              ) : (
                <>OpenRev can't tell whether a webhook it made in {l.provider} is still there.</>
              )}{" "}
              {l.why}
            </p>
            {l.url && (
              <p className="text-zinc-500">
                It sends to <code className="break-all">{l.url}</code>, where nothing takes it any more.
              </p>
            )}
            <p>
              Delete it here: <Out href={l.webhooksPage}>webhooks in {l.provider}</Out>
            </p>
          </div>
        ))}
        <div className="flex justify-end">
          <Button variant="primary" onClick={onClose}>
            Done
          </Button>
        </div>
      </div>
    </Modal>
  );
}
