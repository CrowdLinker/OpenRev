import { MessageSquareText } from "lucide-react";
import { Link } from "wouter";
import { useApi } from "../lib/api";
import { useSite } from "../lib/context";
import { dateTime } from "../lib/format";

/** Where a buyer says they come from, from a form. It never changes the source that was measured. */
export interface Said {
  form_id: string;
  question: string;
  answer: string;
  ts: number;
}

/** What these visitors said, by visitor. Asks nothing for a website that never had a live form. */
export function useSaid(visitors: (string | null | undefined)[]): Record<string, Said> {
  const { site, isPublic } = useSite();
  const ids = [...new Set(visitors.filter((v): v is string => !!v))].slice(0, 50);
  return useApi<{ said: Record<string, Said> }>(site?.settings.forms && !isPublic && ids.length ? `/api/sites/${site.id}/forms/said?visitors=${ids.map(encodeURIComponent).join(",")}` : null).data?.said ?? {};
}

export function SaidLine({ said }: { said: Said | undefined }) {
  const { site } = useSite();
  if (!said) return null;
  return (
    <div className="flex items-start gap-1 text-xs text-zinc-500" title={`${said.question} (${dateTime(said.ts, site?.timezone)})`}>
      <MessageSquareText className="mt-0.5 h-3 w-3 shrink-0" />
      <span className="[overflow-wrap:anywhere]">
        Said: <span dir="auto">{said.answer}</span>
      </span>
    </div>
  );
}

interface VisitorAnswer {
  id: string;
  form_id: string;
  form: string;
  ts: number;
  answers: { question: string; picked: string[]; score: number | null; text: string | null }[];
}

/** The answers on a visitor's page. */
export function VisitorAnswers({ visitorId, className }: { visitorId: string; className?: string }) {
  const { site, isPublic } = useSite();
  const { data } = useApi<{ answers: VisitorAnswer[] }>(site?.settings.forms && !isPublic ? `/api/sites/${site.id}/forms/visitors/${encodeURIComponent(visitorId)}` : null);
  if (!data?.answers.length) return null;
  return (
    <div className={className}>
      <h3 className="mb-3 font-semibold">Answers</h3>
      <div className="space-y-4">
        {data.answers.map((r) => (
          <div key={r.id} className="space-y-2">
            <p className="text-xs text-zinc-500">
              <Link href={`/forms/${r.form_id}`} className="hover:underline">
                {r.form}
              </Link>{" "}
              · {dateTime(r.ts, site?.timezone)}
            </p>
            {r.answers.map((a, i) => (
              <div key={i}>
                <div className="text-xs text-zinc-500 [overflow-wrap:anywhere]" dir="auto">
                  {a.question}
                </div>
                <div className="whitespace-pre-wrap [overflow-wrap:anywhere]" dir="auto">
                  {answerText(a)}
                </div>
              </div>
            ))}
          </div>
        ))}
      </div>
    </div>
  );
}

/** An answer in one line, as text only: a visitor can write anything. */
export const answerText = (a: { picked: string[]; score: number | null; text: string | null }) => [a.picked.join(", "), a.score === null ? "" : String(a.score), a.text ?? ""].filter(Boolean).join(": ") || "Text deleted";
