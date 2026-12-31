import { useState } from "react";
import { cx } from "./ui";

const lines = (text: string) => text.split("\n").map((l) => l.trim()).filter(Boolean);

/** Pages, one per line. Kept as typed: a line that's half there isn't thrown away. */
export function PageList({ label, help, value, example = "/pricing\n/blog/*", onChange }: { label: string; help: string; value: string[]; example?: string; onChange: (v: string[]) => void }) {
  const [text, setText] = useState(value.join("\n"));
  const bad = lines(text).find((l) => !/^[/*]/.test(l));
  return (
    <label className="block">
      <span className="label">{label}</span>
      <textarea
        className="input font-mono"
        rows={Math.min(8, Math.max(3, text.split("\n").length))}
        value={text}
        placeholder={example}
        onChange={(e) => {
          setText(e.target.value);
          onChange(lines(e.target.value));
        }}
      />
      <span className={cx("help block", bad && "!text-amber-700 dark:!text-amber-400")}>{bad ? `"${bad}" must start with a slash, like /pricing.` : help}</span>
    </label>
  );
}
