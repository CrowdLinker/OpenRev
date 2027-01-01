/**
 * What's left of an error's text before anyone stores it. The browser does this before it sends an error
 * (src/tracker/errors.ts), and the server does it again (src/server/services/page-errors.ts), since anyone can send
 * anything.
 *
 * An error can have a visitor's data in it: the JSON that didn't parse, the address that was fetched, an email. What
 * looks like that goes. A name in a sentence can't be recognized, so who may read the text is limited too.
 */

/** Longer messages are cut before anything else, and to this many characters in the end. */
const READ = 1000;
export const MESSAGE_MAX = 200;

/** No @ before the first @: a text with hundreds of them would take seconds. */
const EMAIL = /[^\s"'`<>(),;:=/@]+@[^\s"'`<>(),;:=/]+\.[a-z\u00a1-\uffff]{2,}/gi;

/** An address can have any character encoded, also twice: ann%40example%2Ecom is an email too. What separates its parts stays as it is. */
const decoded = (text: string) =>
  text.replace(/%(?:25)*([2-7][\da-f])/gi, (all, code) => {
    const c = String.fromCharCode(parseInt(code, 16));
    return /[\w.~@+-]/.test(c) ? c : all;
  });

export function cleanMessage(text: string): string {
  // Cut in the middle of an email, the rest of it wouldn't look like one.
  let t = text.length > READ ? text.slice(0, READ).replace(/\S*$/, "") : text;
  // eslint-disable-next-line no-control-regex
  t = decoded(t).replace(/[\s\u0000-\u001f\u007f]+/g, " ").replace(/^ ?uncaught (\(in promise\) )?/i, "");
  // Browsers quote the data they couldn't read.
  if (/json/i.test(t)) t = t.replace(/".*"/, "[text]");
  return (
    t
      // What's in quotes stays when it looks like a name in the code.
      .replace(/(^|[^\w])(["'`\u201c])(.+?)(["'`\u201d])(?!\w)/g, (all, before, open, inside, close) => (/^[\w$.:?#[\]()/-]{1,60}$/.test(inside) ? all : before + open + "[text]" + close))
      // A query string or a hash after an address, but not the ?. of code.
      .replace(/([/\w-])[?#](?!\.)[^\s"'`<>)\]]+/g, "$1")
      .replace(EMAIL, "[email]")
      .replace(/(\w)=(?![=>])[^\s"'`,;)]+/g, "$1=[text]")
      .replace(/(^|[^\w-])\+?\d[\d ().-]{4,}\d(?![\w-])/g, "$1[number]")
      .replace(/[\w-]{8,}/g, (word) => (/\d/.test(word) ? "[id]" : word))
      .replace(/\d{5,}/g, "[number]")
      .trim()
      .slice(0, MESSAGE_MAX)
  );
}

/** A file's address without what comes after the path. It keeps its name, also one with a build's hash in it. */
export function cleanFile(file: string): string {
  return decoded(file.slice(0, READ))
    .replace(/[?#].*/, "")
    .replace(EMAIL, "[email]")
    .replace(/[0-9a-f-]{20,}/gi, "[id]")
    .replace(/\d{5,}/g, "[number]");
}

/** Nothing the website can do anything about: a browser extension's error, or one the browser tells nothing of. */
export const isNoise = (message: string, file: string): boolean => /extension:|^webkit-masked/.test(file) || (!file && /^script error\.?$/i.test(message)) || /^ResizeObserver loop/.test(message);

/**
 * Ad blockers stop scripts from these on purpose, for a good part of all visitors. That isn't an error of the website,
 * and would fill the list. Only ads and analytics: a payment or checkout script that doesn't load costs sales, so nothing
 * a website sells with belongs here (the test has a list).
 */
const BLOCKED = [
  ...["google-analytics.com", "googletagmanager.com", "googlesyndication.com", "googleadservices.com", "doubleclick.net", "clarity.ms", "hotjar.com", "facebook.net", "segment.com", "segment.io"],
  ...["mixpanel.com", "mxpnl.com", "amplitude.com", "fullstory.com", "criteo.com", "criteo.net", "taboola.com", "outbrain.com", "adroll.com", "licdn.com", "ads-twitter.com", "scorecardresearch.com", "quantserve.com"],
];
export const isBlocked = (host: string) => BLOCKED.some((domain) => host === domain || host.endsWith(`.${domain}`));
