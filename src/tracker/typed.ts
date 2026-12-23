/**
 * Remembers the words a visitor typed, in this page's memory only, to hide them wherever the page shows them again:
 * "No results for ...", a preview, a copy in an attribute. Words of three letters or more.
 *
 * Chinese, Japanese, Thai and others write without spaces. There, any two characters typed next to each other count.
 */
const WORDS = /[\p{L}\p{M}\p{N}_]{3,}/gu;
const DENSE = /[\p{scx=Han}\p{scx=Hira}\p{scx=Kana}\p{scx=Thai}\p{scx=Laoo}\p{scx=Khmr}\p{scx=Mymr}]{2,}/gu;
const HALF_MS = 2000;
const ECHO_MS = 10_000;

export interface TypedWords {
  /** A field's text has changed (or is there from the start). */
  saw(field: object, value: string): void;
  /** Replaces typed words. */
  hide(text: string, by: string): string;
}

export function typedWords(now: () => number = Date.now): TypedWords {
  /** The words, and until when they count. */
  const words = new Map<string, number>();
  const fields = new WeakMap<object, Map<string, number>>();
  const pairs = new Set<string>();
  let last = "";
  let lastAt = 0;
  function hidePairs(run: string, by: string) {
    const signs = Array.from(run);
    const typed = signs.map((sign, i) => pairs.has(signs[i - 1] + sign) || pairs.has(sign + signs[i + 1]));
    return signs.map((sign, i) => (!typed[i] ? sign : typed[i - 1] ? "" : by)).join("");
  }
  return {
    saw(field, value) {
      const at = now();
      const before = fields.get(field) ?? new Map<string, number>();
      const after = new Map<string, number>();
      for (const [word] of value.slice(0, 20_000).toLowerCase().matchAll(WORDS)) {
        // One that was typed as a whole before stays, also when it's the beginning of the next one.
        after.set(word, before.get(word) ?? (words.get(word) === Infinity ? 0 : at));
        words.set(word, Infinity);
      }
      for (const [run] of value.slice(0, 20_000).matchAll(DENSE)) {
        const signs = Array.from(run);
        for (let i = 1; i < signs.length && pairs.size < 50_000; i++) pairs.add(signs[i - 1] + signs[i]);
      }
      // "han" on the way to "hanna": pages show it for a moment (search as you type), then it's just a syllable.
      const grown = [...after.keys()].filter((word) => !before.has(word));
      before.forEach((since, word) => !after.has(word) && at - since < HALF_MS && grown.some((g) => g.indexOf(word) === 0) && words.set(word, at + ECHO_MS));
      fields.set(field, after);
      last = value.toLowerCase();
      lastAt = at;
      if (words.size > 5000) words.delete(words.keys().next().value!);
    },
    hide(text, by) {
      if (!words.size && !last) return text;
      const at = now();
      const short = text.trim().toLowerCase();
      // One letter per box, as codes are often drawn.
      if (short && short.length < 3 && at - lastAt < HALF_MS && last.indexOf(short) >= 0) return by;
      const hidden = text.replace(WORDS, (word) => (Number(words.get(word.toLowerCase())) > at ? by : word));
      return pairs.size ? hidden.replace(DENSE, (run) => hidePairs(run, by)) : hidden;
    },
  };
}
