/**
 * Remembers the words a visitor typed, in this page's memory only, to hide them wherever the page shows them again:
 * "No results for ...", a preview, a copy in an attribute. Words of three letters or more.
 *
 * Chinese, Japanese, Thai and others write without spaces, and Korean adds endings to names. There, any two characters
 * typed next to each other count, and Latin letters next to them are a word of their own.
 *
 * It can't remember everything: a very long text, or very many words. Then `full` says so, for good, and the recorder
 * hides all text from there on.
 */
const WORDS =
  /(?:(?![\p{scx=Han}\p{scx=Hira}\p{scx=Kana}\p{scx=Hang}\p{scx=Thai}\p{scx=Laoo}\p{scx=Khmr}\p{scx=Mymr}])[\p{L}\p{M}\p{N}_]){3,}/gu;
const DENSE = /[\p{scx=Han}\p{scx=Hira}\p{scx=Kana}\p{scx=Hang}\p{scx=Thai}\p{scx=Laoo}\p{scx=Khmr}\p{scx=Mymr}]{2,}/gu;
/** The same word in capitals, or with its accents written another way. */
const plain = (text: string) => text.normalize().toLowerCase();
const HALF_MS = 2000;
const ECHO_MS = 10_000;
/** Read again with every key, so not more than a slow phone can. */
export const LONGEST = 50_000;
const MAX_WORDS = 5000;
const MAX_PAIRS = 50_000;

export interface TypedWords {
  /** A field's text has changed (or is there from the start). */
  saw(field: object, value: string): void;
  /** Replaces typed words. */
  hide(text: string, by: string): string;
  /** Something was typed that can't be read. */
  missed(): void;
  /** More was typed than it can remember, or read: what it hides isn't all any more. */
  full(): boolean;
}

export function typedWords(now: () => number = Date.now): TypedWords {
  /** The words, and until when they count. */
  const words = new Map<string, number>();
  const fields = new WeakMap<object, { value: string; words: Map<string, number> }>();
  const pairs = new Set<string>();
  let last = "";
  let lastAt = 0;
  let full = false;
  const isTyped = (word: string, at: number) => Number(words.get(plain(word))) > at;
  function hidePairs(run: string, by: string) {
    const signs = Array.from(run);
    const typed = signs.map((sign, i) => pairs.has(signs[i - 1] + sign) || pairs.has(sign + signs[i + 1]));
    return signs.map((sign, i) => (!typed[i] ? sign : typed[i - 1] ? "" : by)).join("");
  }
  return {
    missed: () => void (full = true),
    full: () => full,
    saw(field, value) {
      full ||= value.length > LONGEST;
      if (full) return;
      const { value: old, words: before } = fields.get(field) ?? { value: "", words: new Map<string, number>() };
      if (value === old) return;
      const at = now();
      // Pasted, filled in by the browser or a script, or a whole word at once: no syllables on the way to one.
      const whole = value.length > old.length + 2;
      const after = new Map<string, number>();
      for (const [word] of plain(value).matchAll(WORDS)) {
        // One that was typed as a whole before stays, also when it's the beginning of the next one.
        after.set(word, before.get(word) ?? (whole || words.get(word) === Infinity ? -Infinity : at));
        words.set(word, Infinity);
      }
      for (const [run] of value.normalize().matchAll(DENSE)) {
        const signs = Array.from(run);
        for (let i = 1; i < signs.length; i++) pairs.add(signs[i - 1] + signs[i]);
      }
      // "han" on the way to "hanna": pages show it for a moment (search as you type), then it's just a syllable.
      const grown = [...after.keys()].filter((word) => !before.has(word));
      before.forEach((since, word) => !after.has(word) && at - since < HALF_MS && grown.some((g) => g.indexOf(word) === 0) && words.set(word, at + ECHO_MS));
      fields.set(field, { value, words: after });
      if (value) [last, lastAt] = [plain(value), at];
      if (words.size > MAX_WORDS) words.forEach((until, word) => until <= at && words.delete(word));
      full = words.size > MAX_WORDS || pairs.size > MAX_PAIRS;
    },
    hide(text, by) {
      if (!words.size && !pairs.size && !last) return text;
      const at = now();
      const short = plain(text.trim());
      // One letter per box, as codes are often drawn.
      if (short && short.length < 3 && at - lastAt < HALF_MS && last.indexOf(short) >= 0) return by;
      const hidden = text.replace(WORDS, (word) => (isTyped(word, at) ? by : word.split("_").map((part) => (isTyped(part, at) ? by : part)).join("_")));
      return pairs.size ? hidden.replace(DENSE, (run) => hidePairs(run.normalize(), by)) : hidden;
    },
  };
}
