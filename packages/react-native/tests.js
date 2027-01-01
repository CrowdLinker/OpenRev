// A/B tests and feature flags: which version somebody gets, from what OpenRev last said. core.js makes one of these.
// The calculation is the server's (src/shared/tests.ts), and packages/sdk-cases/tests.json checks that it stays so.

const WHOLE = 10_000;
const PREVIEW = /^([a-z0-9-]{1,40}):([a-z]{1,20})(?::([A-Za-z0-9_-]{16,64}))?$/;
/** How often an open app asks again, and how soon when there was no answer. */
const ASK_EVERY = 120_000;
const ASK_AGAIN = 30_000;
/** An answer this young is good enough for an app that comes back. */
const FRESH = 60_000;
/** After this long in the background, a test may show another version: nobody remembers the last screen. */
const NEW_VISIT = 30 * 60_000;
const NO_LATER_THAN = 10_000;

/** MurmurHash3 (x86, 32 bits, seed 0) of a text in ASCII, as an unsigned number. */
export function murmur3(text) {
  const turn = (x, n) => (x << n) | (x >>> (32 - n));
  const mix = (k) => Math.imul(turn(Math.imul(k, 0xcc9e2d51), 15), 0x1b873593);
  let h = 0;
  let k = 0;
  for (let i = 0; i < text.length; i++) {
    k |= text.charCodeAt(i) << (8 * (i & 3));
    if ((i & 3) === 3) {
      h = (Math.imul(turn(h ^ mix(k), 13), 5) + 0xe6546b64) | 0;
      k = 0;
    }
  }
  h ^= mix(k) ^ text.length;
  h = Math.imul(h ^ (h >>> 16), 0x85ebca6b);
  h = Math.imul(h ^ (h >>> 13), 0xc2b2ae35);
  return (h ^ (h >>> 16)) >>> 0;
}

/** Where somebody stands in a test: 0 to 9,999. */
export const placeOf = (key, unit) => Math.floor((murmur3(`${key}:${unit}`) * WHOLE) / 0x100000000);

/** The version for `unit`, the visitor's id. Without one, nobody can be told apart: the original, which doesn't count. */
export function pickVersion(test, unit, now) {
  const original = { version: test.otherwise, counted: false };
  // What OpenRev changes on a web page, or what this version of the SDK doesn't know yet.
  if ((test.until && now >= test.until) || test.changes || test.needs?.length) return original;
  const all = test.versions.find(([, share]) => share === WHOLE);
  if (all) return { version: all[0], counted: false };
  if (!unit) return original;
  const place = placeOf(test.key, unit);
  let sum = 0;
  for (const [name, share] of test.versions) if (place < (sum += share)) return { version: name, counted: test.kind === "test" };
  return original;
}

const isTest = (t) =>
  !!t && typeof t.key === "string" && typeof t.otherwise === "string" && Array.isArray(t.versions) && t.versions.every((v) => Array.isArray(v) && typeof v[0] === "string" && typeof v[1] === "number");
/** What OpenRev said, or null for anything else, such as the sign-in page of a Wi-Fi. */
const clean = (answer) => (answer && Array.isArray(answer.tests) ? { visits: answer.visits === true, tests: answer.tests.filter(isTest) } : null);

/**
 * - ask(query): the answer of /api/tests, or null.
 * - unit(visits): the visitor's id, or the visit's on a website without cookies. Null before it's known, and for somebody
 *   who opted out.
 * - report(key, version, unit): tells OpenRev that they saw it.
 * - ready: when the ids are known. load() and save(value): what's kept on the device.
 */
export function createTests({ ask, unit, report, ready, load, save, now, log }) {
  let list = null;
  /** The app uses tests: only then does it keep asking OpenRev. */
  let used = false;
  let asking = null;
  let timer = null;
  let askedAt = -Infinity;
  let awaySince = null;
  /** key → what this app shows, also of a test it doesn't know. It doesn't change while somebody looks. */
  const shown = new Map();
  /** What was reported, by key and unit: once is enough. */
  const told = new Set();
  let preview = null; // { key, version, test }: from a link, until the app is closed
  const listeners = new Set();
  const changed = () => listeners.forEach((listener) => listener());

  const loaded = (async () => {
    const stored = clean(await load());
    if (!stored) return;
    list ??= stored;
    changed();
    // The app used tests the last time.
    refresh();
  })();

  function schedule(delay) {
    clearTimeout(timer);
    timer = used && awaySince === null ? setTimeout(refresh, delay) : null;
  }

  function refresh() {
    asking ??= (async () => {
      const answer = clean(await ask(""));
      if (answer) {
        askedAt = now();
        const news = JSON.stringify(answer) !== JSON.stringify(list);
        list = answer;
        if (news) {
          save(answer);
          changed();
        }
      }
      asking = null;
      schedule(answer ? ASK_EVERY : ASK_AGAIN);
    })();
    return asking;
  }

  function use() {
    if (used) return;
    used = true;
    refresh();
  }

  const find = (key) => list?.tests.find((t) => t.key === key);

  function pick(key) {
    use();
    const test = find(key);
    if (preview?.key === key && (preview.test ?? test)?.versions.some(([name]) => name === preview.version)) return { version: preview.version, counted: false };
    // A flag may change while the app is open.
    if (test?.kind === "flag") return pickVersion(test, unit(list.visits), now());
    const before = shown.get(key);
    if (before) return before;
    if (!list) log(`"${key}" was asked for before the first answer. Wait for testsReady() to show the right version from the start`);
    const who = unit(!!list?.visits);
    const picked = { ...(test ? pickVersion(test, who, now()) : { version: "original", counted: false }), unit: who };
    shown.set(key, picked);
    return picked;
  }

  return {
    version: (key) => pick(String(key)).version,
    on: (key) => ["new", "on"].includes(pick(String(key)).version),

    /** Waits for the ids and the first answer, but not long. */
    async ready(wait) {
      use();
      let limit;
      await Promise.race([
        (async () => {
          await Promise.all([ready, loaded]);
          if (!list) await refresh();
          await preview?.asked;
        })(),
        new Promise((resolve) => (limit = setTimeout(resolve, Math.min(Math.max(Number(wait) || 0, 0), NO_LATER_THAN)))),
      ]);
      clearTimeout(limit);
    },

    /** They see it now. Somebody counts only for the version they'd get now: another id may have come with a link. */
    seen(key) {
      const { version, counted, unit: who } = pick(String(key));
      const test = find(key);
      const id = `${key}:${who}`;
      if (!counted || !test || told.has(id) || unit(list.visits) !== who || !pickVersion(test, who, now()).counted) return;
      told.add(id);
      report(key, version, who);
    },

    onChange(listener) {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },

    /** `openrev_test` of a link: shows that version until the app is closed, without counting. */
    preview(text) {
      const m = PREVIEW.exec(text || "");
      if (!m) return;
      const [, key, version, secret] = m;
      const mine = (preview = { key, version, test: null, asked: null });
      // A draft isn't in the public list.
      mine.asked = (async () => {
        const draft = secret ? clean(await ask(`?preview=${encodeURIComponent(secret)}`)) : null;
        mine.test = draft?.tests.find((t) => t.key === key) ?? null;
        changed();
      })();
    },

    background() {
      awaySince ??= now();
      clearTimeout(timer);
      timer = null;
    },
    foreground() {
      const newVisit = awaySince !== null && now() - awaySince >= NEW_VISIT;
      awaySince = null;
      if (newVisit) {
        shown.clear();
        changed();
      }
      if (!used) return;
      if (now() - askedAt >= FRESH) refresh();
      else schedule(ASK_EVERY);
    },
  };
}
