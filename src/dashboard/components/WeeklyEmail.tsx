import { CheckCircle2 } from "lucide-react";
import { useState } from "react";
import { api, useApi } from "../lib/api";
import type { Site } from "../lib/types";
import { Button, cx, ErrorBox, Modal } from "./ui";

interface State {
  on: boolean;
  email: string;
  emailEnabled: boolean;
  stopLink: boolean;
}

/** The weekly digest for yourself: one click, with a look at last week's before that. `onChange`: it's an alert, so a list of them changes too. */
export function WeeklyEmail({ site, onChange, hideWhenOn }: { site: Site; onChange?: () => void; hideWhenOn?: boolean }) {
  const path = `/api/sites/${site.id}/weekly-email`;
  const { data, error: notLoaded, setData } = useApi<State>(path);
  const [wasOn, setWasOn] = useState<boolean | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [sent, setSent] = useState(false);
  const [preview, setPreview] = useState<{ subject: string; html: string } | null>(null);
  // The set-up list just leaves the offer out.
  if (!data) return hideWhenOn ? null : <ErrorBox error={notLoaded} />;
  if (wasOn === null) setWasOn(data.on);
  // In the set-up list it's an offer. Someone who has just taken it still sees that it worked.
  if (hideWhenOn && (!data.emailEnabled || (data.on && wasOn !== false))) return null;

  const run = async (what: string, fn: () => Promise<void>) => {
    setBusy(what);
    setError(null);
    try {
      await fn();
    } catch (err) {
      setError(err);
    } finally {
      setBusy(null);
    }
  };
  const turn = (on: boolean) =>
    run("turn", async () => {
      await api(path, { method: on ? "POST" : "DELETE" });
      setData({ ...data, on });
      onChange?.();
    });
  return (
    <div className={cx("space-y-3 text-sm", hideWhenOn && "mt-1 border-t border-zinc-100 pt-3.5 dark:border-zinc-800")}>
      {hideWhenOn && <p className="font-medium">If you like: your week in one email</p>}
      <p className="text-zinc-600 dark:text-zinc-400">
        {!data.emailEnabled ? (
          "Email isn't set up on this instance, so OpenRev can't send it. You can still look at last week's."
        ) : data.on ? (
          <span className="flex items-start gap-1.5">
            <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0 text-money-600" />
            <span>You get it at {data.email} every Monday.{!data.stopLink && " Without PUBLIC_URL, the email has no link to stop it: stop it here."}</span>
          </span>
        ) : (
          `Every Monday at 8:00, what changed on ${site.domain} and where. To ${data.email}. You can stop it any time.`
        )}
      </p>
      <div className="flex flex-wrap gap-2">
        {data.emailEnabled && !data.on && (
          <Button size="sm" variant="primary" loading={busy === "turn"} onClick={() => turn(true)}>
            Email me every Monday
          </Button>
        )}
        <Button size="sm" loading={busy === "preview"} onClick={() => run("preview", async () => setPreview(await api(`${path}/preview`)))}>
          Preview last week
        </Button>
        {data.emailEnabled && (
          <Button
            size="sm"
            loading={busy === "test"}
            onClick={() =>
              run("test", async () => {
                setSent(false);
                await api(`${path}/test`, { method: "POST" });
                setSent(true);
              })
            }
          >
            Send me a test
          </Button>
        )}
        {data.on && (
          <Button size="sm" variant="ghost" loading={busy === "turn"} onClick={() => turn(false)}>
            Stop
          </Button>
        )}
      </div>
      {sent && !error && <p className="text-money-600">Sent to {data.email}.</p>}
      <ErrorBox error={error} />
      {preview && (
        <Modal open onClose={() => setPreview(null)} title={preview.subject}>
          {/* Nothing in it runs or opens: no scripts, no links. */}
          <iframe title="The email" sandbox="" srcDoc={preview.html} className="h-[65vh] w-full rounded-lg border border-zinc-200 bg-white dark:border-zinc-800" />
        </Modal>
      )}
    </div>
  );
}
