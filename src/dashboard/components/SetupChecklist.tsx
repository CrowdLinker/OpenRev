import { AlertTriangle, CheckCircle2, Circle, Loader2, X } from "lucide-react";
import { useEffect, useState, type ReactNode } from "react";
import { Link } from "wouter";
import { checkoutFor } from "../../shared/checkout";
import { traceReason } from "../../shared/trace-reasons";
import { api, useApi, useLocalStorage } from "../lib/api";
import { canEdit, useSite } from "../lib/context";
import type { Site } from "../lib/types";
import { AiMessage } from "./AiMessage";
import { InstallGuide } from "./InstallGuide";
import { TestCheckout } from "./TestCheckout";
import { CheckoutCode } from "./Traced";
import { Button, Card, cx } from "./ui";
import { WeeklyEmail } from "./WeeklyEmail";

interface Step {
  id: "script" | "visit" | "provider" | "checkout" | "sale";
  state: "done" | "problem" | "waiting" | "todo";
  reason?: string;
  detail?: string;
  provider?: string;
  /** Events for failed payments that its webhook may lack. */
  addEvents?: string[];
  /** OpenRev made the webhook itself. */
  managed?: boolean;
  test?: boolean;
}

const TITLES: Record<Step["id"], string> = {
  script: "OpenRev's script is on your website",
  visit: "First visit",
  provider: "Payment provider connected",
  checkout: "Your checkout tells OpenRev who buys",
  sale: "A sale is traced to its visit",
};

const linkClass = "font-medium text-brand-600 hover:underline dark:text-brand-400";

/** On the Dashboard, for owners and admins, until every step works or someone closes it. It checks itself. */
export function SetupChecklist() {
  const { site, role, isPublic } = useSite();
  if (!site || isPublic || !canEdit(role) || site.settings.hideSetup) return null;
  // Nothing of one website's list goes over to the next one's.
  return <Checklist key={site.id} site={site} />;
}

function Checklist({ site }: { site: Site }) {
  const { reloadSite } = useSite();
  // Whoever saw it unfinished also gets to see it done. A website that already worked never shows it.
  const [seen, setSeen] = useLocalStorage(`openrev_setup_${site.id}`, false);
  // Nothing more to look at: it works, or it has no reason to show.
  const [finished, setFinished] = useState(false);
  const { data } = useApi<{ steps: Step[]; shown: boolean }>(`/api/sites/${site.id}/setup`, { poll: finished ? undefined : 10_000 });
  const [open, setOpen] = useState<Step["id"] | null>(null);
  const steps = data?.shown ? data.steps : undefined;
  const done = !!steps && steps.every((s) => s.state === "done");
  useEffect(() => {
    if (steps && !done && !seen) setSeen(true);
    if (done || data?.shown === false) setFinished(true);
  }, [data, steps, done, seen, setSeen]);
  if (!steps || (done && !seen)) return null;

  const close = async () => {
    await api(`/api/sites/${site.id}`, { method: "PATCH", body: { settings: { hideSetup: true } } });
    reloadSite();
  };
  const next = steps.find((s) => s.state !== "done");
  const current = open ?? next?.id;
  return (
    <Card className="p-4 sm:p-5">
      <div className="flex items-start justify-between gap-3">
        <div>
          <h2 className="text-base font-semibold">{done ? "Your set-up works" : "Set up OpenRev"}</h2>
          <p className="text-sm text-zinc-500">
            {done ? "OpenRev can trace your sales to the visits that led to them." : `${steps.filter((s) => s.state === "done").length} of ${steps.length} done. This list checks itself.`}
          </p>
        </div>
        <Button size="sm" variant="ghost" onClick={close}>
          <X className="h-4 w-4" /> {done ? "Close" : "Hide"}
        </Button>
      </div>
      <ol className="mt-3 divide-y divide-zinc-100 dark:divide-zinc-800">
        {steps.map((s) => (
          <li key={s.id} className="py-2.5">
            <button className="flex w-full items-center gap-2.5 text-left text-sm" onClick={() => setOpen(current === s.id ? (next?.id ?? null) : s.id)} aria-expanded={current === s.id}>
              <Icon state={s.state} />
              <span className={cx("font-medium", s.state === "todo" && current !== s.id && "text-zinc-500")}>{TITLES[s.id]}</span>
            </button>
            {(current === s.id || s.state === "problem") && <div className="mt-2 space-y-3 pl-7 text-sm text-zinc-600 dark:text-zinc-400">{help(s, steps, site, () => setOpen("checkout"))}</div>}
          </li>
        ))}
      </ol>
      {steps.some((s) => s.id === "visit" && s.state === "done") && <WeeklyEmail site={site} hideWhenOn />}
    </Card>
  );
}

function Icon({ state }: { state: Step["state"] }) {
  if (state === "done") return <CheckCircle2 className="h-4.5 w-4.5 shrink-0 text-money-600" aria-label="Done" />;
  if (state === "problem") return <AlertTriangle className="h-4.5 w-4.5 shrink-0 text-amber-600" aria-label="Problem" />;
  if (state === "waiting") return <Loader2 className="h-4.5 w-4.5 shrink-0 animate-spin text-brand-500" aria-label="Waiting" />;
  return <Circle className="h-4.5 w-4.5 shrink-0 text-zinc-300 dark:text-zinc-600" aria-label="To do" />;
}

/** What a step needs, or what's wrong with it and how to fix that. */
function help(s: Step, steps: Step[], site: { id: string; domain: string; settings: { cookieless?: boolean } }, onTested: () => void): ReactNode {
  const provider = s.provider ? checkoutFor(s.provider).name : "your payment provider";
  switch (s.id) {
    case "script":
      if (s.state === "done") return <p>OpenRev gets requests from it.</p>;
      return (
        <>
          <p>OpenRev hasn't heard from the script yet. Add it, publish your website and open it once. For a phone app, see <Link href="/settings/tracking" className={linkClass}>Settings → Tracking code</Link>.</p>
          {/* Once the provider is known, one message does both. */}
          <AiMessage script provider={steps.find((x) => x.id === "provider")?.provider} />
          <InstallGuide site={site} cookieless={site.settings.cookieless} />
        </>
      );
    case "visit":
      if (s.state === "done") return <p>Visits come in.</p>;
      if (s.state === "problem") return <Refused reason={s.reason} host={s.detail} domain={site.domain} />;
      return <p>Open your website in a new tab. The visit shows here within a few seconds. An ad blocker can stop it: try a private window, or your phone.</p>;
    case "provider":
      if (s.state === "done")
        return (
          <>
            <p>{provider} sends OpenRev your payments.</p>
            {s.addEvents && (
              <p>
                To see failed payments too, add these events to your webhook in {provider}, if it doesn't have them yet:{" "}
                {s.addEvents.map((e, i) => (
                  <span key={e}>
                    {i > 0 && ", "}
                    <code className="code">{e}</code>
                  </span>
                ))}
              </p>
            )}
          </>
        );
      return <Provider s={s} name={provider} />;
    case "checkout":
      if (!s.provider) return <p>Connect your payment provider first.</p>;
      return (
        <>
          <div className="space-y-3">
            {s.state === "done" ? (
              <p>{site.settings.cookieless ? "OpenRev finds the buyer without cookies." : `${provider} says which visitor bought.`}</p>
            ) : s.state === "problem" ? (
              <Reason s={s} />
            ) : (
              <>
                <p>OpenRev needs to know which visitor pays.{!site.settings.cookieless && ` Once your checkout says so, test it below, or buy something in ${provider}'s test mode.`}</p>
                <CheckoutCode provider={s.provider} />
              </>
            )}
          </div>
          {/* In the same place whatever the step's state, so that its result stays when that changes. */}
          {!site.settings.cookieless && <TestCheckout provider={s.provider} onTested={onTested} />}
        </>
      );
    case "sale":
      if (s.state === "done") return <p>{s.test ? "A test checkout was linked to its visit. Real sales will be too." : "OpenRev knows which visit led to it."}</p>;
      if (s.state === "problem") return <Reason s={s} />;
      return <p>{steps.find((x) => x.id === "checkout")?.state === "done" ? "Waiting for a sale." : "This follows once the steps above work."}</p>;
  }
}

/** The script runs, but OpenRev turns its requests away. */
function Refused({ reason, host, domain }: { reason?: string; host?: string; domain: string }) {
  const local = host === "localhost" || host === "127.0.0.1" || !!host?.endsWith(".localhost");
  if (reason === "bot") return <p>The last request came from an automated browser, and OpenRev doesn't count those. Open your website yourself.</p>;
  if (reason === "excluded")
    return (
      <p>
        The last visit is on your list of exclusions, so it isn't counted. Check <Link href="/settings/exclusions" className={linkClass}>Settings → Exclusions</Link>, or open your website from another connection.
      </p>
    );
  if (reason === "app_not_allowed")
    return (
      <p>
        The last visit came from the app {host}, which isn't on this website's list. Add it in <Link href="/settings/tracking" className={linkClass}>Settings → Tracking code</Link>.
      </p>
    );
  if (local)
    return (
      <p>
        The last visit came from your own computer ({host}). Open {domain} instead, or allow localhost in <Link href="/settings/general" className={linkClass}>Settings → General</Link>.
      </p>
    );
  return (
    <p>
      The last visit came from {host || "another address"}, but this website is {domain}. If both are yours, add the other one in <Link href="/settings/general" className={linkClass}>Settings → General</Link>.
    </p>
  );
}

function Provider({ s, name }: { s: Step; name: string }) {
  const settings = (text: string) => (
    <Link href="/settings/revenue" className={linkClass}>
      {text}
    </Link>
  );
  if (s.state === "waiting" && s.managed) return <p>{name} is connected, and OpenRev made the webhook. Nothing has come in yet: the next payment, or one in its test mode if you connected that, shows here.</p>;
  if (s.state === "waiting") return <p>{name} is added, but hasn't sent anything yet. Check that you added the webhook in {name}, with the address from {settings("Settings → Revenue")}. The next payment, or one in its test mode, shows here.</p>;
  if (s.reason === "paused") return <p>The connection to {name} is paused. {settings("Resume it")}.</p>;
  if (s.reason === "unfinished") return <p>The set-up of {name} stopped halfway. {settings("Finish it")}.</p>;
  if (s.reason === "switched_off") return <p>{name} switched the webhook off, so sales don't come in. {settings("Turn it on again")}.</p>;
  if (s.reason === "deleted") return <p>The webhook that OpenRev made was deleted in {name}, so sales don't come in. {settings("Make it again")}.</p>;
  if (s.reason === "missing") return <p>One thing is missing for {name}: {s.detail}. {settings("Add it")}.</p>;
  if (s.reason === "error")
    return (
      <p>
        The last event from {name} failed: {s.detail}. {settings("Check the connection")}.
      </p>
    );
  return <p>{settings("Connect the provider you get paid with")}, or send your payments with the API. Don't sell anything on this website? Then hide this list.</p>;
}

/** Why the last sale wasn't traced, as beside the sale itself. */
function Reason({ s }: { s: Step }) {
  const r = traceReason(s.reason, s.provider ?? "custom");
  return (
    <>
      <p>
        <span className="font-medium text-zinc-900 dark:text-zinc-100">
          Your last {s.test ? "test checkout" : "sale"}: {r.label}.
        </span>{" "}
        {r.why} {r.fix}
      </p>
      {r.checkout && s.provider && <CheckoutCode provider={s.provider} what={r.checkout} />}
      {r.link && (
        <a className={cx("inline-block", linkClass)} href={r.link.href} target="_blank" rel="noreferrer">
          {r.link.text} →
        </a>
      )}
    </>
  );
}
