/**
 * Names that come from outside (sources, campaigns, pages, products) as text for emails and chat messages. Mail and chat
 * apps make links, mentions and formatting of what looks like them, so anyone who can send a visit could put a link in
 * someone's inbox.
 */

/** Text from visitors' browsers on one line, so it can't pass for a line of ours in a message. */
export const oneLine = (v: unknown, max = 200) =>
  String(v ?? "")
    .replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\s]+/gu, " ")
    .trim()
    .slice(0, max);

/** Breaks what apps would make a link, a mention, a hashtag or a bot command of, with spaces nobody sees. */
export const unlinked = (s: string) =>
  s
    .replace(/:\/\//g, ":\u200b//")
    .replace(/\.(?=[^\s.])/g, ".\u200b")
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
  const chars = [...oneLine(v, 1000)];
  return unlinked(chars.length > max ? `${chars.slice(0, max - 1).join("")}…` : chars.join(""));
}
