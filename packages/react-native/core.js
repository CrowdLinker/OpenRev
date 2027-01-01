// OpenRev for mobile apps: the platform-agnostic client. index.js wires it to React Native; tests use it directly.
// The Swift and Kotlin SDKs behave the same: packages/sdk-cases/cases.json is run against all three.
import { createForms } from "./forms.js";
import { createTests } from "./tests.js";

// The same as package.json (a test checks): React Native bundles can't read the package file at run time.
export const VERSION = "0.5.0";
const SESSION_TIMEOUT = 30 * 60_000;
/** A link can hand its visitor id to an install this young, as cross-domain links do for new browsers. */
const ADOPT_WINDOW = 24 * 3_600_000;
const KEYS = { visitor: "openrev:visitor", session: "openrev:session", optOut: "openrev:opt_out", referrer: "openrev:install_referrer", install: "openrev:install", queue: "openrev:queue", tests: "openrev:tests", forms: "openrev:forms" };
/** How long a new install's first events wait for Google Play's referrer. */
const REFERRER_WAIT = 5000;
/** Google Play's referrers are shorter; Meta's encrypted ones are the longest. */
const MAX_REFERRER = 8000;
/** Events kept while they can't be sent: the first ones. */
const MAX_QUEUED = 50;
const REQUEST_TIMEOUT = 30_000;
/** What goes to /api/forms. */
const FORM_EVENTS = ["shown", "answer"];
/** The server can't tell one that it gets twice from another one: better lost than doubled. */
const AT_MOST_ONCE = ["engagement", "shown"];
const TESTS_TIMEOUT = 10_000;
/** Somebody waits for a form. */
const FORMS_TIMEOUT = 5000;
/** Waits before sending again what couldn't be sent. */
const RETRY_DELAYS = [10_000, 20_000, 40_000, 60_000];
// The link parameters OpenRev reads: where someone came from, and beside that the ids of an ad. An id alone says nothing,
// and could be the app's own. packages/sdk-cases/cases.json has the same names, and a test compares them with the server.
const SOURCE_PARAMS = /^(utm_(source|medium|campaign|term|content)|ref|via|source|gclid|gbraid|wbraid|gad_campaignid|msclkid|fbclid|ttclid|li_fat_id|twclid|sccid|epik|rdt_cid|oppref)$/;
const AD_PARAMS = /^(utm_id|campaign_id|ad_group_id|ad_id)$/;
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
 * - readInstall: asks the store about a new install (index.js). Gives null when this isn't one, or the facts of the
 *   server's `install` event, with askAgain when the store had no time. Its argument is true for the first time.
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
  /**
   * { id, facts, due, unanswered, askAgain }: facts is null until the store was asked, due says the server has yet to be
   * told, and unanswered that it was, but hasn't accepted it.
   */
  let install = null;
  let reading = null; // the store is being asked
  let appleToken; // for one use, within a day: not kept with the other facts
  let campaign = null; // campaign params from the link that opened the app, for the next session's first event
  let foregroundAt = now();
  let away = false; // in the background
  const queue = []; // events OpenRev hasn't confirmed, oldest first
  let sending = null;
  let knownVisit = null; // the latest one that OpenRev took a screen or a goal of
  let retryTimer = null;
  let failedRounds = 0; // rounds in a row that left something in the queue
  let begun = null; // the id of the visit that OpenRev knows, from a screen or a goal
  let seen = []; // tests that were shown before that: { tests, unit, at }
  const failures = new Map(); // event id → rounds in which the server failed on it, but took others

  let writes = Promise.resolve();
  /** One write at a time, so an older value never lands last. */
  function save(key, value) {
    const text = JSON.stringify(value);
    // Without storage, everything still works until the app closes.
    writes = writes.then(() => storage.setItem(key, text)).catch(() => {});
    return writes;
  }
  // Engaged time that's being sent isn't kept: better lost than counted twice if the app is closed before the answer.
  const saveQueue = () => save(KEYS.queue, queue.filter((e) => e !== sending || !AT_MOST_ONCE.includes(e.type)));

  function applyLink(params, from) {
    if (optedOut) return;
    const vid = params._or_vid || params._df_vid;
    if (vid && ID.test(vid) && visitor && vid !== visitor.id && now() - visitor.createdAt < ADOPT_WINDOW) {
      // The visitor from the website: the app continues their journey (funnels and first-touch revenue).
      visitor = { id: vid, createdAt: visitor.createdAt };
      save(KEYS.visitor, visitor);
      if (install) tellInstall();
      session = null;
      log(`visitor id from ${from}`, vid);
    }
    const names = Object.keys(params);
    if (names.some((k) => SOURCE_PARAMS.test(k))) {
      const found = names.filter((k) => SOURCE_PARAMS.test(k) || AD_PARAMS.test(k));
      campaign = Object.fromEntries(found.map((k) => [k, params[k]]));
      // A campaign starts a new visit, as landing on a website from one does.
      session = null;
    }
  }

  function saveInstall(changes) {
    install = { ...install, ...changes };
    save(KEYS.install, install);
  }

  /**
   * Google Play's referrer can have a click's ids in it, so it stays only until OpenRev has it. A report that didn't get
   * through keeps it. Versions up to 0.3.1 never dropped it, and didn't say whether a report was accepted.
   */
  function forgetReferrer() {
    if (!install?.facts?.referrer || install.due || install.unanswered || queue.some((e) => e.type === "install")) return;
    const { referrer: _, clickedAt: __, ...facts } = install.facts;
    saveInstall({ facts });
  }

  /** OpenRev has this report. One from before the referrer was known says nothing about the referrer. */
  function installAccepted(sent) {
    if (!install || sent?.id !== install.id || sent.referrer !== install.facts?.referrer) return;
    const { referrer: _, clickedAt: __, ...facts } = install.facts ?? {};
    saveInstall({ facts, unanswered: false });
  }

  /** Something new about the install. The server counts an install's id once, whatever arrives. */
  function tellInstall(facts) {
    saveInstall({ due: true, ...(facts && { facts: { ...install.facts, ...facts } }) });
    reportSoon();
  }

  /** Not at once: an app can opt out right after the start. */
  const reportSoon = () => ready.then(() => setTimeout(reportInstall, 0));

  /** Asks the store about the install, once per launch. */
  function askStore() {
    reading ??= (async () => {
      let answer;
      try {
        answer = await options.readInstall(!install.facts);
      } catch {
        return; // it could be an update: the next launch asks again
      }
      if (!answer) {
        // An update that brought the SDK. After the install was told, it's a later update.
        if (install.facts) saveInstall({ askAgain: false });
        else save(KEYS.install, (install = null));
        return;
      }
      const { askAgain, appleToken: token, ...facts } = answer;
      appleToken = token;
      const { referrer } = facts;
      if (referrer) facts.referrer = String(referrer).slice(0, MAX_REFERRER);
      saveInstall({ facts: { ...facts, ...install.facts }, askAgain: !!askAgain });
      if (referrer) await applyReferrer(referrer, facts.clickedAt);
      // The app gave it before the store did, and OpenRev has it.
      forgetReferrer();
    })();
    return reading;
  }

  async function reportInstall() {
    if (!install?.due || optedOut) return;
    await askStore();
    // Opted out meanwhile, or told already, or nothing is known.
    if (!install?.due || !install.facts || optedOut) return;
    record("install", { install: { ...install.facts, id: install.id, appleToken } });
    appleToken = undefined;
    saveInstall({ due: false, unanswered: true });
    await flushSoon();
  }

  /** Google Play's referrer, from the store or from the app, whichever comes first. */
  async function applyReferrer(referrer, clickedAt) {
    if (await readJson(storage, KEYS.referrer)) return;
    save(KEYS.referrer, true);
    let text = String(referrer);
    if (install) tellInstall({ referrer: text.slice(0, MAX_REFERRER), clickedAt });
    try {
      // Some installs get it encoded a second time.
      if (!text.includes("=")) text = decodeURIComponent(text);
    } catch {
      /* a lone "%": use it as it is */
    }
    applyLink(paramsOf(text), "the install referrer");
  }

  let known = false; // who the visitor is
  const ready = (async () => {
    visitor = await readJson(storage, KEYS.visitor);
    if (!visitor || !ID.test(visitor.id)) {
      visitor = { id: uuid(), createdAt: now() };
      save(KEYS.visitor, visitor);
      if (options.readInstall) saveInstall({ id: uuid(), facts: null, due: true, askAgain: false });
    } else if (options.readInstall) {
      install = await readJson(storage, KEYS.install);
    }
    session = await readJson(storage, KEYS.session);
    const left = await readJson(storage, KEYS.queue);
    // An update of the app can move it to another website: what's left belongs to the old one.
    if (Array.isArray(left)) queue.push(...left.filter((e) => e && ID.test(e.id) && e.websiteId === websiteId));
    optedOut = (await readJson(storage, KEYS.optOut)) === true;
    forgetReferrer();
    if (!optedOut && install && (install.due || install.askAgain) && platform.os === "android") {
      // The referrer can say who the visitor is, so the first events wait for it.
      let timer;
      await Promise.race([askStore(), new Promise((resolve) => (timer = setTimeout(resolve, REFERRER_WAIT)))]);
      clearTimeout(timer);
    }
    // The link that opened the app comes before the first screen, so that screen already carries it.
    try {
      const url = await options.initialURL;
      if (url) openLink(url, "the opening link");
    } catch {
      /* no initial URL */
    }
    known = true;
  })();
  reportSoon();

  const tests = createTests({
    ask: (query) => get(`/api/tests/${encodeURIComponent(websiteId)}${query}`, TESTS_TIMEOUT),
    unit: testUnit,
    report(key, version, unit) {
      seen.push({ tests: { [key]: version }, unit, at: now() });
      if (begun === sessionId()) void tellSeen();
    },
    ready,
    load: () => readJson(storage, KEYS.tests),
    save: (value) => save(KEYS.tests, value),
    now,
    log,
  });

  const forms = createForms({
    ask: async () => (await get(`/api/forms?website=${encodeURIComponent(websiteId)}&app=1`, FORMS_TIMEOUT))?.forms,
    visit: () => (known && !optedOut ? sessionId() : null),
    send(data) {
      // OpenRev takes an answer only in a visit it knows, and back after half an hour, none has begun yet.
      if (begun !== sessionId()) record("pageview", {});
      record(data.type, data);
      void flushSoon();
    },
    ready,
    load: () => readJson(storage, KEYS.forms),
    save: (value) => save(KEYS.forms, value),
    now,
  });

  function testUnit(visits) {
    return known && !optedOut ? (visits ? sessionId() : visitor.id) : null;
  }

  function openLink(url, from) {
    const params = queryOf(url);
    applyLink(params, from);
    tests.preview(params.openrev_test);
  }

  /** The running tests and flags, or the forms. Asks for the website, and names nobody. */
  async function get(path, timeout) {
    let timer;
    try {
      const res = await Promise.race([
        fetchFn(base + path, { headers: { "User-Agent": `openrev-react-native/${VERSION}` } }),
        new Promise((_, reject) => (timer = setTimeout(() => reject(new Error("no answer in time")), timeout))),
      ]);
      return res.ok ? await res.json() : null;
    } catch (err) {
      log(`no answer to ${path}:`, err?.message ?? err);
      return null;
    } finally {
      clearTimeout(timer);
    }
  }

  /** OpenRev counts who saw a test only in a visit it knows, so these come after its first screen or goal. */
  function tellSeen() {
    const waiting = seen;
    seen = [];
    for (const { tests, unit, at } of waiting) {
      // A link may have said since who the visitor is, and they get a version of their own.
      if (unit === visitor.id || unit === session?.id) record("tests", { tests, seenAt: at });
    }
    return flushSoon();
  }

  function sessionId() {
    const t = now();
    if (!session || !ID.test(session.id) || t - session.last > SESSION_TIMEOUT) session = { id: uuid(), last: t };
    else session.last = t;
    save(KEYS.session, session);
    return session.id;
  }

  /**
   * "done": OpenRev has it, or refuses it. "failed": the server fails on this event, or something in front of it (a
   * firewall) blocks it. "busy": it has no time, or something else answered. "lost": no answer.
   */
  async function post(event) {
    let timer;
    const controller = typeof AbortController === "function" ? new AbortController() : null;
    const request = async () => {
      const res = await fetchFn(FORM_EVENTS.includes(event.type) ? `${base}/api/forms` : endpoint, {
        method: "POST",
        headers: { "Content-Type": "text/plain", "User-Agent": `openrev-react-native/${VERSION}` },
        // How long ago, by the phone's own clock: the server's may differ, and the event may have waited for a network.
        body: JSON.stringify(event.seenAt ? { ...event, seenAt: undefined, ago: Math.max(0, now() - event.seenAt) } : event),
        signal: controller?.signal,
      });
      return { status: res.status, body: await res.json().catch(() => null) };
    };
    // React Native has no time limit of its own on Android, and one request without an answer would hold up the rest.
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => {
        reject(new Error("no answer in time"));
        controller?.abort();
      }, REQUEST_TIMEOUT);
    });
    try {
      const { status, body } = await Promise.race([request(), timeout]);
      // A Wi-Fi sign-in page answers 200 too, but with HTML.
      const fromOpenRev = !!body && typeof body === "object";
      if (status < 500 && status !== 429 && status !== 408 && fromOpenRev) {
        if (body.ok === false) {
          log("ignored by the server:", body.reason);
          if (body.reason !== "answered") notTaken(event);
        }
        if (body.ok !== false && event.type === "install" && status < 300) installAccepted(event.install);
        return "done";
      }
      log(`the server answered ${status}, will retry`);
      return status === 500 || (status >= 400 && status < 500 && status !== 429 && status !== 408) ? "failed" : "busy";
    } catch (err) {
      log("send failed, will retry:", err?.message ?? err);
      return "lost";
    } finally {
      clearTimeout(timer);
    }
  }

  /** An answer that's gone for good, unless a later one of that form is still on its way. */
  function notTaken(event) {
    if (event.type === "answer" && !queue.some((e) => e !== event && e.type === "answer" && e.formId === event.formId)) forms.refused(event.formId, event.completed);
  }

  /** Sends what's in the queue, and tries again later what's left. */
  async function flush() {
    const lost = queue.length > 0 && (await round()) === "lost";
    if (!queue.length) {
      clearTimeout(retryTimer);
      retryTimer = null;
      failedRounds = 0;
      return;
    }
    // Each new event is a try of its own. Without this, a few of them right after a start without a network would
    // postpone the next one to 40 seconds.
    if (retryTimer !== null) return;
    // An idle connection that was closed meanwhile, or a phone changing networks: worth another try right away.
    const delay = lost && failedRounds === 0 ? 1000 : RETRY_DELAYS[Math.min(failedRounds, RETRY_DELAYS.length - 1)];
    failedRounds++;
    retryTimer = setTimeout(() => {
      retryTimer = null;
      flushSoon();
    }, delay);
  }

  /** Sends what's in the queue, in order, until the server can't be reached. Gives the last result. */
  async function round() {
    const failed = [];
    let sentAfterFailure = false;
    let result;
    let i = 0;
    // OpenRev refuses a form in a visit it doesn't know yet.
    const beginsVisit = (event) => event.type === "pageview" || event.type === "goal";
    const waits = (event) => FORM_EVENTS.includes(event.type) && event.sessionId !== knownVisit && failed.some((f) => f.sessionId === event.sessionId && beginsVisit(f));
    while (i < queue.length) {
      const event = queue[i];
      if (waits(event)) {
        i++;
        continue;
      }
      sending = event;
      if (AT_MOST_ONCE.includes(event.type)) saveQueue();
      result = await post(event);
      sending = null;
      if (queue[i] !== event) return result; // opted out meanwhile
      if (result === "failed" && failed.length < 3) {
        // One event the server fails on must not hold back the others.
        failed.push(event);
        i++;
        continue;
      }
      // Without an answer, the server may have it.
      if (result === "done" || (result === "lost" && AT_MOST_ONCE.includes(event.type))) queue.splice(i, 1);
      if (result !== "done") {
        // What someone wrote is never what's dropped.
        queue.splice(MAX_QUEUED, Infinity, ...queue.slice(MAX_QUEUED).filter((e) => e.type === "answer"));
        break;
      }
      if (beginsVisit(event)) knownVisit = event.sessionId;
      if (failed.length) sentAfterFailure = true;
    }
    if (sentAfterFailure) {
      for (const event of failed) {
        failures.set(event.id, (failures.get(event.id) ?? 0) + 1);
        // Three rounds in which the server took other events, but not this one.
        if (failures.get(event.id) >= 3) {
          queue.splice(queue.indexOf(event), 1);
          notTaken(event);
        }
      }
    }
    saveQueue();
    return result;
  }

  let chain = Promise.resolve();
  /** One round at a time, so no event is posted twice or out of order. */
  function flushSoon() {
    chain = chain.then(flush).catch(() => {});
    return chain;
  }

  // The screen and the properties are read when the call is made.
  async function send(type, data = {}, path = screen) {
    let fields;
    try {
      fields = JSON.parse(JSON.stringify(data));
    } catch {
      log(`${type} ignored: its properties can't be sent as JSON`);
      return;
    }
    await ready;
    if (optedOut) return;
    record(type, fields, path);
    await flushSoon();
  }

  function record(type, fields, path = screen) {
    const sid = sessionId();
    let query = "";
    const form = FORM_EVENTS.includes(type);
    if (type !== "engagement" && !form && campaign) {
      query = `?${Object.keys(campaign).map((k) => `${encode(k)}=${encode(campaign[k])}`).join("&")}`;
      // The server ignores an install it knows already, so the next event carries the campaign too.
      if (type !== "install") campaign = null;
    }
    const event = {
      // Lets the server count an event once when it's sent again because the answer got lost.
      id: uuid(),
      type,
      websiteId,
      href: `app://${appId}${path}${query}`,
      visitorId: visitor.id,
      sessionId: sid,
      ...(!form && {
        referrer: null,
        screenWidth: platform.screenWidth,
        language: platform.language,
        app: { version: appVersion, os: platform.os, osVersion: platform.osVersion, device: platform.device === "tablet" ? "tablet" : "phone" },
      }),
      ...fields,
    };
    log(type, event.href, fields.name ?? "");
    queue.push(event);
    saveQueue();
    if (type === "pageview" || type === "goal") {
      begun = sid;
      if (seen.length) void tellSeen();
    }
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
    identify(user) {
      const { user_id, userId, email, name, image, ...rest } = user ?? {};
      if (!String(user_id ?? userId ?? "").trim() && !email) {
        log("identify needs a user_id or an email: ignored");
        return Promise.resolve();
      }
      return send("identify", { userId: user_id ?? userId, email, name, image, props: { ...rest, name, image } });
    },
    /** Tells OpenRev this visitor just paid with this email (or checkout ref), so the provider's payment can be matched. */
    payment(hint) {
      const { email, ref, transaction_id, provider } = hint ?? {};
      return send("payment", { email, ref: ref ?? transaction_id, provider });
    },
    /** A deep link (universal link, app link or custom scheme): its visitor id and campaign parameters. */
    async handleURL(url) {
      await ready;
      openLink(url, "a link");
    },
    /** The Play Store install referrer (Android), once per install. */
    async setInstallReferrer(referrer) {
      await ready;
      if (referrer) await applyReferrer(referrer);
    },
    /** Engaged time: call when the app goes to the background and comes back (index.js does it). */
    background() {
      if (away) return;
      away = true;
      tests.background();
      const ms = now() - foregroundAt;
      foregroundAt = now();
      // The server ignores engaged time for a session that is over.
      if (ms > 1000 && session && now() - session.last <= SESSION_TIMEOUT) send("engagement", { engagedMs: Math.min(ms, SESSION_TIMEOUT) });
    },
    foreground() {
      // iOS also reports "active" after a look at Control Center or a call banner: that isn't coming back.
      if (!away) return;
      away = false;
      foregroundAt = now();
      tests.foreground();
      ready.then(flushSoon);
    },
    /** Stops (true) or resumes (false) tracking on this device. */
    async optOut(value = true) {
      await ready;
      // Time from before the choice doesn't count after it.
      if (optedOut !== !!value) foregroundAt = now();
      optedOut = !!value;
      if (optedOut) {
        // An install that wasn't sent yet counts if they opt in later.
        if (install && queue.some((e) => e.type === "install")) saveInstall({ due: true });
        queue.length = 0;
        seen = [];
        void forms.forget();
        saveQueue();
      }
      if (!optedOut && install?.due) reportSoon();
      await save(KEYS.optOut, optedOut);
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
    /** Whether a flag is on, or they get the new version of a test. Answers at once. */
    on: tests.on,
    /** The name of their version of a test: "original" or "new". Answers at once. */
    version: tests.version,
    /** They see a test now, whichever version: that's how they count. */
    seen: tests.seen,
    /** Waits for the first answer from OpenRev, a second at most. */
    testsReady: (wait = 1000) => tests.ready(wait),
    /** Calls back when a flag or test may have another answer. Gives a function that ends it. */
    onTestsChange: tests.onChange,
    /** For the sheet: { form }, or the { reason } why there is none. */
    showForm: forms.show,
    /** A form to draw yourself, or null. It counts as shown. */
    getForm: async (id) => (await forms.show(id)).form ?? null,
    /** The answers to a form from getForm. Says whether they're on their way. */
    sendAnswers: (id, answers, { completed = true } = {}) => forms.answer(id, answers, completed),
  };
}
