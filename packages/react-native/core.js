// OpenRev for mobile apps: the platform-agnostic client. index.js wires it to React Native; tests use it directly.
// The Swift and Kotlin SDKs behave the same: packages/sdk-cases/cases.json is run against all three.

// The same as package.json (a test checks): React Native bundles can't read the package file at run time.
export const VERSION = "0.1.0";
const SESSION_TIMEOUT = 30 * 60_000;
/** A link can hand its visitor id to an install this young, as cross-domain links do for new browsers. */
const ADOPT_WINDOW = 24 * 3_600_000;
const KEYS = { visitor: "openrev:visitor", session: "openrev:session", optOut: "openrev:opt_out", referrer: "openrev:install_referrer" };
const CAMPAIGN_PARAMS = /^(utm_[a-z]+|ref|via|source|gclid|gbraid|wbraid|msclkid|fbclid|ttclid|li_fat_id|twclid|sccid|epik|rdt_cid)$/;
// Same as the server accepts.
const ID = /^[A-Za-z0-9_-]{8,64}$/;

/**
 * A random v4 UUID from the platform's secure random source. React Native has none built in: index.js loads
 * react-native-get-random-values, which provides crypto.getRandomValues.
 */
function uuid() {
  const c = globalThis.crypto;
  if (c.randomUUID) return c.randomUUID();
  const b = c.getRandomValues(new Uint8Array(16));
  b[6] = (b[6] & 0x0f) | 0x40;
  b[8] = (b[8] & 0x3f) | 0x80;
  const h = Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

async function readJson(storage, key) {
  try {
    const raw = await storage.getItem(key);
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}
function writeJson(storage, key, value) {
  try {
    const p = storage.setItem(key, JSON.stringify(value));
    if (p && p.catch) p.catch(() => {});
  } catch {
    /* storage unavailable */
  }
}

// Query strings are read and written by hand: before 0.80, React Native's own URLSearchParams can't parse a string.

/** Decodes what it can and leaves the rest as it is ("100%"), as a browser does. */
function decode(text) {
  return text.replace(/\+/g, " ").replace(/(?:%[0-9a-f]{2})+/gi, (bytes) => {
    try {
      return decodeURIComponent(bytes);
    } catch {
      return bytes;
    }
  });
}
function encode(text) {
  try {
    return encodeURIComponent(text).replace(/%20/g, "+");
  } catch {
    return ""; // half of an emoji
  }
}

/** "utm_source=x&_or_vid=…" as a map. */
function paramsOf(query) {
  const out = {};
  for (const part of query.split("&")) {
    if (!part) continue;
    const at = part.indexOf("=");
    out[decode(at < 0 ? part : part.slice(0, at))] = at < 0 ? "" : decode(part.slice(at + 1));
  }
  return out;
}

/** The query string of a URL, as a map. */
function queryOf(input) {
  const text = String(input || "").split("#")[0];
  return paramsOf(text.includes("?") ? text.slice(text.indexOf("?") + 1) : text.includes("=") ? text : "");
}

/**
 * Creates a client.
 * - host: your OpenRev address; websiteId: the website's id; appId: the iOS bundle id or Android package name, listed
 *   in Settings → Tracking code → Mobile apps.
 * - storage: { getItem, setItem } (AsyncStorage); platform: { os, osVersion, device, screenWidth, language }.
 */
export function createClient(options) {
  const { host, websiteId, appVersion = null, storage, platform = {}, debug = false } = options;
  const fetchFn = options.fetch ?? globalThis.fetch;
  const now = options.now ?? (() => Date.now());
  if (!host || !websiteId || !options.appId) throw new Error("OpenRev: host, websiteId and appId are required");
  if (!storage) throw new Error("OpenRev: pass a storage with getItem and setItem");
  if (!globalThis.crypto?.randomUUID && !globalThis.crypto?.getRandomValues) {
    throw new Error("OpenRev: no secure random source for ids. In React Native, install react-native-get-random-values.");
  }
  const appId = String(options.appId).toLowerCase();
  // Trailing slashes are trimmed without a regular expression, which a long run of slashes would make slow.
  let base = String(host);
  while (base.endsWith("/")) base = base.slice(0, -1);
  const endpoint = `${base}/api/events`;
  const log = (...args) => debug && console.log("[OpenRev]", ...args);

  let visitor = null; // { id, createdAt }
  let session = null; // { id, last }
  let optedOut = false;
  let screen = "/";
  let campaign = null; // campaign params from the link that opened the app, for the next session's first event
  let foregroundAt = now();
  const retry = [];

  const persistSession = () => writeJson(storage, KEYS.session, session);

  function applyLink(params, from) {
    if (optedOut) return;
    const vid = params._or_vid || params._df_vid;
    if (vid && ID.test(vid) && visitor && vid !== visitor.id && now() - visitor.createdAt < ADOPT_WINDOW) {
      // The visitor from the website: the app continues their journey (funnels and first-touch revenue).
      visitor = { id: vid, createdAt: visitor.createdAt };
      writeJson(storage, KEYS.visitor, visitor);
      session = null;
      log(`visitor id from ${from}`, vid);
    }
    const found = Object.keys(params).filter((k) => CAMPAIGN_PARAMS.test(k));
    if (found.length) {
      campaign = Object.fromEntries(found.map((k) => [k, params[k]]));
      // A campaign starts a new visit, as landing on a website from one does.
      session = null;
    }
  }

  const ready = (async () => {
    visitor = await readJson(storage, KEYS.visitor);
    if (!visitor || !ID.test(visitor.id)) {
      visitor = { id: uuid(), createdAt: now() };
      writeJson(storage, KEYS.visitor, visitor);
    }
    session = await readJson(storage, KEYS.session);
    optedOut = (await readJson(storage, KEYS.optOut)) === true;
    // The link that opened the app comes before the first screen, so that screen already carries it.
    try {
      const url = await options.initialURL;
      if (url) applyLink(queryOf(url), "the opening link");
    } catch {
      /* no initial URL */
    }
  })();

  function sessionId() {
    const t = now();
    if (!session || !ID.test(session.id) || t - session.last > SESSION_TIMEOUT) session = { id: uuid(), last: t };
    else session.last = t;
    persistSession();
    return session.id;
  }

  async function post(payload) {
    let res = null;
    try {
      res = await fetchFn(endpoint, {
        method: "POST",
        headers: { "Content-Type": "text/plain", "User-Agent": `openrev-react-native/${VERSION}` },
        body: JSON.stringify(payload),
      });
      if (res.status >= 500 || res.status === 429 || res.status === 408) throw new Error(`HTTP ${res.status}`);
      const body = await res.json().catch(() => null);
      // A Wi-Fi sign-in page answers 200 too, but with HTML.
      if (!body || typeof body !== "object") throw new Error("the answer isn't from OpenRev");
      if (body.ok === false) log("ignored by the server:", body.reason);
      return true;
    } catch (err) {
      // Without an answer, the server may have it, and it can't tell engaged time it gets twice from more of it.
      if (!res && payload.type === "engagement") return true;
      log("send failed, will retry:", err?.message ?? err);
      return false;
    }
  }

  let chain = Promise.resolve();
  // One send at a time: the retry queue is flushed in order, and no event is posted twice or dropped. The screen is
  // read when the call is made.
  function send(type, data = {}, path = screen) {
    const run = chain.then(() => sendNow(type, data, path));
    chain = run.catch(() => {});
    return run;
  }

  async function sendNow(type, data, path) {
    await ready;
    if (optedOut) return;
    // Events that couldn't be sent go first, in order.
    while (retry.length) {
      if (!(await post(retry[0]))) break;
      retry.shift();
    }
    const sid = sessionId();
    let query = "";
    if (type !== "engagement" && campaign) {
      query = `?${Object.keys(campaign).map((k) => `${encode(k)}=${encode(campaign[k])}`).join("&")}`;
      campaign = null;
    }
    const payload = {
      // Lets the server count an event once when it's sent again because the answer got lost.
      id: uuid(),
      type,
      websiteId,
      href: `app://${appId}${path}${query}`,
      referrer: null,
      visitorId: visitor.id,
      sessionId: sid,
      screenWidth: platform.screenWidth,
      language: platform.language,
      app: { version: appVersion, os: platform.os, osVersion: platform.osVersion, device: platform.device === "tablet" ? "tablet" : "phone" },
      ...data,
    };
    log(type, payload.href, data.name ?? "");
    if (!(await post(payload)) && retry.length < 50) retry.push(payload);
  }

  return {
    ready,
    /** A screen view, like a pageview: "Home", "Settings/Billing" or "/pricing". */
    screen(name) {
      const path = String(name || "/").trim();
      // A name like "What's new?" isn't the start of a query.
      screen = (path.startsWith("/") ? path : `/${path}`).slice(0, 300).replace(/[%?#]/g, encodeURIComponent);
      return send("pageview");
    },
    /** A goal, with up to 10 properties. */
    track(name, props) {
      return send("goal", { name: String(name), props });
    },
    /** Attaches a user to this visitor: { user_id, email, name, image, ...props }. */
    identify(user = {}) {
      const { user_id, userId, email, name, image, ...rest } = user;
      if (!String(user_id ?? userId ?? "").trim() && !email) {
        log("identify needs a user_id or an email: ignored");
        return Promise.resolve();
      }
      return send("identify", { userId: user_id ?? userId, email, name, image, props: { ...rest, name, image } });
    },
    /** Tells OpenRev this visitor just paid with this email (or checkout ref), so the provider's payment can be matched. */
    payment(hint = {}) {
      return send("payment", { email: hint.email, ref: hint.ref ?? hint.transaction_id, provider: hint.provider });
    },
    /** A deep link (universal link, app link or custom scheme): its visitor id and campaign parameters. */
    async handleURL(url) {
      await ready;
      applyLink(queryOf(url), "a link");
    },
    /** The Play Store install referrer (Android), once per install. */
    async setInstallReferrer(referrer) {
      await ready;
      if (!referrer || (await readJson(storage, KEYS.referrer))) return;
      writeJson(storage, KEYS.referrer, true);
      let text = String(referrer);
      try {
        // Some installs get it encoded a second time.
        if (!text.includes("=")) text = decodeURIComponent(text);
      } catch {
        /* a lone "%": use it as it is */
      }
      applyLink(paramsOf(text), "the install referrer");
    },
    /** Engaged time: call when the app goes to the background and comes back (index.js does it). */
    background() {
      const ms = now() - foregroundAt;
      foregroundAt = now();
      // The server ignores engaged time for a session that is over.
      if (ms > 1000 && session && now() - session.last <= SESSION_TIMEOUT) send("engagement", { engagedMs: Math.min(ms, SESSION_TIMEOUT) });
    },
    foreground() {
      foregroundAt = now();
    },
    /** Stops (true) or resumes (false) tracking on this device. */
    async optOut(value = true) {
      await ready;
      // Time from before the choice doesn't count after it.
      if (optedOut !== !!value) foregroundAt = now();
      optedOut = !!value;
      if (optedOut) retry.length = 0;
      writeJson(storage, KEYS.optOut, optedOut);
    },
    /** The visitor id, to pass to your backend (Payments API, checkout metadata). */
    async visitorId() {
      await ready;
      return visitor.id;
    },
    async sessionId() {
      await ready;
      return sessionId();
    },
  };
}
