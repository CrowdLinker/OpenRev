/** Styles hold text and addresses too: `content: "Hi Jane"`, `url(/avatar.png?user=jane)`, `--name: Jane`. */

/**
 * The parts of a stylesheet that matter here, in this order: escaped characters, comments, addresses (with double, single
 * or no quotes), quoted text, words, and what begins and ends a declaration. Each reads on from where the last one ended
 * and none can match in two ways, so odd input isn't slow.
 */
const PIECES =
  /\\[\s\S]|\/\*[\s\S]*?(?:\*\/|$)|url\(\s*(?:"((?:[^"\\]|\\[\s\S])*)"|'((?:[^'\\]|\\[\s\S])*)')\s*\)|url\(((?:[^()"'\\]|\\[\s\S])*)(?:\)|$)|"((?:[^"\\\n]|\\[\s\S])*)(?:"|\\?$|(?=\n))|'((?:[^'\\\n]|\\[\s\S])*)(?:'|\\?$|(?=\n))|([^\s"'(){};:,\\/]+)|[{};:]/gi;
/** `url(` can be written with codes for its letters. */
const URL_CODES = /(?:u|\\0{0,4}[57]5\s?)(?:r|\\0{0,4}[57]2\s?)(?:l|\\0{0,4}[46]c\s?)\(/gi;
const IMPORT_BEFORE = /@import\s+$/i;
/** Icon fonts name their signs with codes: content: "\f101". Codes of plain letters and digits aren't icons. */
const CODE = /\\([0-9a-f]{1,6})\s?/gi;
const ADDRESS = /^(?:[a-z]+:)?\/\/|^\.{0,2}\/|\.(?:png|jpe?g|gif|webp|avif|svg)(?:\?|$)/i;
/** Quoted text of other properties names things: fonts, grid areas, font features. */
const TEXT_PROPERTY = /^(?:content|quotes|--.*)$/i;
/** What values of custom properties are made of, besides numbers, colours and functions. */
const KEYWORD =
  /^(?:[-+.\d#][\w.%+-]*|--.*|[a-z]|[*+=<>|~&!%.-]+|!?important|sans|serif|(?:sans-serif|ui-[a-z-]+|system-ui|-apple-system|monospace)|inherit|initial|unset|revert|none|auto|normal|bold|bolder|lighter|italic|solid|dashed|dotted|double|inset|(?:ease|ease-in|ease-out|ease-in-out|linear)|infinite|alternate|reverse|both|forwards|backwards|running|paused|block|inline|flex|grid|(?:inline-[a-z]+)|row|column|wrap|nowrap|left|right|top|bottom|center|start|end|stretch|to|at|from|in|circle|ellipse|cover|contain|repeat|no-repeat|fixed|absolute|relative|sticky|static|hidden|visible|scroll|clip|all|opacity|transform|(?:min|max|fit)-content|srgb|oklab|oklch|hsl|light|dark)$/i;

export interface CssRules {
  /** Hides text that's shown. */
  text(text: string): string;
  /** Hides emails and typed words in a value without quotes, where digits are sizes and colours. */
  word(word: string): string;
  /** Cleans an address, "" to leave it out. */
  url(url: string, stylesheet: boolean): string;
  /** Hide all text that's shown, whatever it is. */
  all: boolean;
}

const quote = (text: string) => `"${text.replace(/["\n]/g, "")}"`;
/** Whether a word is part of the language and not text. */
const known = new Map<string, boolean>();
function isCss(word: string): boolean {
  let is = known.get(word);
  if (is === undefined) {
    is = KEYWORD.test(word) || (/^[a-z]+$/i.test(word) && CSS.supports("color", word));
    if (known.size > 2000) known.clear();
    known.set(word, is);
  }
  return is;
}

/** Cleans a stylesheet, a style attribute, or the value of one `property`. */
export function cleanCss(css: string, rules: CssRules, property = ""): string {
  const custom = property.slice(0, 2) === "--";
  if (!custom && (css.length < 4 || !/["'\\]|\/\*|url\(|@|--/i.test(css))) return css;
  if (css.indexOf("\\") >= 0) css = css.replace(URL_CODES, "url(");
  const text = (value: string) => {
    let out = "";
    let at = 0;
    value.replace(CODE, (code, hex, offset: number) => {
      out += rules.text(value.slice(at, offset)) + (parseInt(hex, 16) > 127 ? code : "*");
      at = offset + code.length;
      return "";
    });
    out += rules.text(value.slice(at).replace(/\\/g, ""));
    return rules.all ? out.replace(/\\[0-9a-f]{1,6}\s?|\S/gi, (c) => (c.length > 1 ? c : "*")) : out;
  };
  let name = property;
  let word = "";
  return css.replace(PIECES, function (whole: string, u1, u2, u3, s1, s2, plain, offset: number) {
    if (plain !== undefined) {
      word = plain;
      // A function's name says nothing.
      if (name.slice(0, 2) !== "--" || css[offset + plain.length] === "(") return whole;
      const kept = rules.word(whole);
      return rules.all && !isCss(kept) ? kept.replace(/\S/g, "*") : kept;
    }
    const first = whole[0];
    if (whole.length === 1 && first !== '"' && first !== "'") {
      if (first !== ":") name = property;
      else if (!name) name = word;
      return whole;
    }
    if (first === "\\") return whole;
    if (first === "/") return "";
    const imported = () => IMPORT_BEFORE.test(css.slice(Math.max(0, offset - 20), offset));
    const url = u1 ?? u2 ?? u3;
    if (url !== undefined) return `url("${rules.url(url.trim(), imported()).replace(/"/g, "%22").replace(/[\\\n]/g, "")}")`;
    const value: string = s1 ?? s2;
    if (imported()) return quote(rules.url(value, true));
    // image-set("a.png" 1x), but not content: "/"
    if (ADDRESS.test(value) && /\w/.test(value)) return quote(rules.url(value, false));
    return TEXT_PROPERTY.test(name) ? quote(text(value)) : first + rules.word(value) + first;
  });
}
