/**
 * Names that come from outside (sources, campaigns, pages, products) as text for emails and chat messages. Mail and chat
 * apps make links, mentions and formatting of what looks like them, so anyone who can send a visit could put a link in
 * someone's inbox.
 */

/** What joins emojis into one (👩‍💻), and letters in some scripts, such as Persian. Anywhere else it's only invisible. */
const JOINER = "(?<![\\x00-\\x7f])(?<=[\\p{L}\\p{M}\\p{Extended_Pictographic}\\p{Emoji_Modifier}\\ufe0f])[\\u200c\\u200d](?=[\\p{L}\\p{Extended_Pictographic}])(?![\\x00-\\x7f])";
const BREAKS = new RegExp(`(?:(?!${JOINER})[\\p{Cc}\\p{Cf}\\p{Zl}\\p{Zp}\\s])+`, "gu");

/** Text from visitors' browsers on one line, so it can't pass for a line of ours in a message. */
export const oneLine = (v: unknown, max = 200) =>
  String(v ?? "")
    .replace(BREAKS, " ")
    .trim()
    .slice(0, max);

/** A dot that could be in an address, or a whole number like 1.33, which stays: 1.2.3.4 and 1.5/a are addresses. Browsers take the full stops of Chinese and Japanese for dots, too. */
const DOT = /(?<![\p{L}\p{N}._@:/-])\d{1,9}\.\d{1,9}(?![\p{L}\p{N}_@:/-]|\.[\p{L}\p{N}])|([.。．｡])(?=[^\s.\u200b])/gu;

/** Breaks what apps would make a link, a mention, a hashtag or a bot command of, with spaces nobody sees. */
export const unlinked = (s: string) =>
  s
    .replace(/:\/\//g, ":\u200b//")
    .replace(DOT, (found, dot?: string) => (dot ? `${dot}\u200b` : found))
    .replace(/([@#$])(?=[^\s\u200b])/g, "$1\u200b")
    .replace(/(^|[^\p{L}\p{N}/])\/(?=[\p{L}\p{N}])/gu, "$1/\u200b");

/** A link becomes the name of its website, so there's no address to open. The rest stays as it is, so a name can still be looked up. */
export const namedLinks = (s: string) =>
  s
    .replace(/\b[a-z][a-z0-9+.-]{0,30}:\/\/([^\s/?#"'<>()[\]]+)[^\s"'<>()[\]]*/gi, (_, host: string) => `[link to ${host.replace(/^.*@/, "")}]`)
    .replace(/(?<![\p{L}\p{N}_@.-])((?:[\p{L}\p{N}-]+\.)+\p{L}{2,})(?::\d+)?[/?#][^\s"'<>()[\]]*/giu, "[link to $1]");

/** What a visitor wrote, for an assistant: without addresses to open, also of websites that are only named. */
export const withoutLinks = (s: string) => unlinked(namedLinks(s));

/** The part before the @ can also be in quotes, with spaces: "jane doe"@example.com. */
const EMAIL = /(?:"(?:[^"\\\r\n]|\\.){1,64}"|(?<![\p{L}\p{N}_.!$'*+^`{|}~%-])[\p{L}\p{N}_.!$'*+^`{|}~%-]+)(?:@|%40)(?:[\p{L}\p{N}-]+\.)+\p{L}{2,}/giu;
/** Takes email addresses out of any text, also out of addresses of pages. */
export const withoutEmails = (s: string) => s.replace(EMAIL, "[email]");

/** A name from outside, short, on one line, and only text. */
export function nameText(v: unknown, max = 60): string {
  // Without the spaces that `unlinked` adds, so that it makes no difference when this is done twice.
  const chars = [...oneLine(String(v ?? "").replaceAll("\u200b", ""), 1000)];
  return unlinked(chars.length > max ? `${chars.slice(0, max - 1).join("")}…` : chars.join(""));
}

// ---- messages -----------------------------------------------------------------------------

declare const said: unique symbol;
/**
 * A line of a message. Only `say` makes one, and it makes plain text of everything that's put into it. So no message can
 * be sent with a name in it that someone forgot about: that doesn't compile.
 */
export type Said = string & { readonly [said]: true };

/** How much of a text from outside a message shows. */
const NAME_MAX = 100;

export type Value = string | number | null | undefined;
class Ready {
  constructor(readonly text: string) {}
}

/** Text of our own in a message, as it is: amounts, dates, the website's own address. Never anything from outside. */
export const ours = (text: string) => new Ready(text);
/** Like any text in `say`, with another length. */
export const cut = (v: unknown, max: number) => new Ready(nameText(v, max));
/** What there is of `values`, each as plain text, with `by` in between. */
export const joined = (values: Value[], by: string) => new Ready(values.map((v) => nameText(v, NAME_MAX)).filter(Boolean).join(by));
/** An email address as it is, so that it can be copied, when it's nothing but one. Rare signs that mean something in a link or in chat apps don't count: / ? # % * ~ and so on. */
export const address = (v: string) => (/^[\p{L}\p{N}_.+'&=-]{1,64}@(?:[\p{L}\p{N}-]+\.)+(?:\p{L}{2,}|xn--[a-z\d-]{2,})$/iu.test(v) && v.length <= 254 ? new Ready(v) : cut(v, NAME_MAX));

/** A line of a message: say`Source: ${source}`. What's put in becomes short text on the same line, without links. */
export function say(parts: TemplateStringsArray, ...values: (Value | Ready)[]): Said {
  const text = values.map((v) => (v instanceof Ready ? v.text : typeof v === "number" ? String(v) : nameText(v, NAME_MAX)));
  return parts.reduce((line, part, i) => line + text[i - 1] + part) as Said;
}
