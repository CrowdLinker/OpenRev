import type { Runtime } from "../context";
import type { Database, Statement } from "../db/types";
import { randomId, randomToken } from "../lib/ids";
import { publicHttpsUrl } from "../lib/net";
import { getProvider } from "../providers";
import { KeyError, keyError } from "../providers/one-key";
import type { OneKey, PaymentProvider, ProviderConfig, RemoteWebhook } from "../providers/types";
import { getInstanceValue, setInstanceValue } from "./instance";
import { decryptConfig, encryptConfig, UNREADABLE_CONFIG_ERROR, type IntegrationRow } from "./integrations";
import { otherProducts, saveConnection } from "./public-numbers";
import { forgetAllLeftOut, forgetLeftOut } from "./products";
import type { Site } from "./sites";

/**
 * Connecting a payment provider with one key: OpenRev makes the webhook there itself.
 *
 * Two rules hold everywhere here.
 * - Before OpenRev asks a provider for a webhook, it stores a random marker, and the webhook carries it. Whatever goes
 *   wrong after that, the next look finds the webhook by its marker, so none is left behind that nobody knows about.
 * - OpenRev only changes or deletes a webhook with an id or a marker that it stored. One with our address and neither was
 *   made by hand, and stays as it is.
 */

/** What OpenRev knows about the webhook it made. Part of the connection's encrypted settings, as `managed`. */
export interface Managed {
  id?: string;
  /** Where the webhook sends to. */
  url?: string;
  /** The events OpenRev asked for last. */
  events?: string[];
  /** Made with a key for test mode. */
  test: boolean;
  /** When it was made. What came to an older webhook since then also came to this one. */
  at?: number;
  /** Secrets of the webhooks that this one took over from, which may still send. */
  oldSecrets?: string[];
  /** Webhooks that were asked for, without an answer that they exist. */
  pending?: { marker: string; at: number }[];
  /** Events that OpenRev added to the webhook later. */
  added?: { events: string[]; at: number };
}

export function managedOf(config: ProviderConfig | null | undefined): Managed | null {
  if (!config?.managed) return null;
  try {
    return JSON.parse(config.managed) as Managed;
  } catch {
    return null;
  }
}

const withManaged = (config: ProviderConfig, managed: Managed): ProviderConfig => ({ ...config, managed: JSON.stringify(managed) });

/** An error for the person who pressed the button. */
export class OneKeyError extends Error {
  constructor(
    readonly status: 400 | 404 | 409,
    message: string,
    /** The set-up began, and trying again goes on from there. */
    readonly unfinished = false,
  ) {
    super(message);
  }
}

// ---- the address -------------------------------------------------------------------------------------------------

/** Why a provider can't reach this instance, or null when nothing speaks against it. */
export function addressProblem(base: string): "http" | "local" | null {
  if (publicHttpsUrl(base)) return null;
  return publicHttpsUrl(base.replace(/^http:/i, "https:")) ? "http" : "local";
}

function assertAddress(base: string) {
  const problem = addressProblem(base);
  if (problem === "http") throw new OneKeyError(400, `Payment providers only send to https addresses, and OpenRev runs at ${base}. Set up https first, or connect by hand.`);
  if (problem) throw new OneKeyError(400, `Payment providers can't reach OpenRev at ${base}, which is a local address. Open it at its public address, or connect by hand.`);
}

/** Where our webhook sends to. What's after the `?` means nothing to OpenRev, but makes the address another one. */
const webhookUrl = (one: OneKey, base: string, integrationId: string) => `${base}/api/webhooks/${integrationId}${one.uniqueUrls ? "?by=openrev" : ""}`;

/** The connection that a webhook sends to, whatever address OpenRev had then. The ids are random, so no one else has them. */
const integrationOf = (url: string): string | null => /\/api\/webhooks\/([a-z0-9]+)\/?(?:\?.*)?$/i.exec(url)?.[1] ?? null;

// ---- one at a time -------------------------------------------------------------------------------------------------

const lockKey = (siteId: string) => `one-key:${siteId}`;
/** Longer than all calls to a provider together can take. */
const LOCK_MS = 3 * 60_000;
const BUSY = "This website's payment connections are being changed right now. Wait a moment, then try again.";

/**
 * Runs `fn` while nobody else sets up, changes or removes a connection of this website: a second press, another tab, or
 * someone else. In the database, since requests can end up in different processes. Null when it's taken.
 */
async function alone<T>(db: Database, siteId: string, fn: () => Promise<T>): Promise<{ result: T } | null> {
  const key = lockKey(siteId);
  const now = Date.now();
  // Times have 13 digits until the year 2286, so comparing them as text works.
  const mine = `${now + LOCK_MS}:${randomId()}`;
  const took = await db.run("INSERT INTO instance (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value WHERE instance.value < ?", [key, mine, String(now)]);
  if (!took.changes) return null;
  try {
    return { result: await fn() };
  } finally {
    await db.run("DELETE FROM instance WHERE key = ? AND value = ?", [key, mine]).catch(() => {});
  }
}

/** The same, but waits a while for its turn. The second press of a button then finds what the first one made. */
export async function inTurn<T>(db: Database, siteId: string, fn: () => Promise<T>): Promise<T> {
  for (let tries = 0; tries < 12; tries++) {
    if (tries) await new Promise((resolve) => setTimeout(resolve, 1000));
    const done = await alone(db, siteId, fn);
    if (done) return done.result;
  }
  throw new OneKeyError(409, BUSY);
}

// ---- what the provider said last ---------------------------------------------------------------------------------

/** on: it sends. off: the provider switched it off. gone: it was deleted there. */
export type WebhookState = "on" | "off" | "gone";

interface Seen {
  at: number;
  /** As of the last look that worked. */
  state: WebhookState | null;
  /** The provider refuses our key since then, or it lacks a permission. */
  refused?: boolean;
  /** Events that someone took off the webhook at the provider. */
  lacks?: string[];
  /** Webhooks made by hand that send to the same address. */
  others?: { id: string; url: string }[];
}

const seenKey = (integrationId: string) => `webhook-state:${integrationId}`;

export async function lastSeen(db: Database, integrationId: string): Promise<Seen | null> {
  const value = await getInstanceValue(db, seenKey(integrationId));
  return value ? (JSON.parse(value) as Seen) : null;
}

const saveSeen = (db: Database, integrationId: string, seen: Seen) => setInstanceValue(db, seenKey(integrationId), JSON.stringify(seen));

/** What's kept outside a website's connections. Has to run before they're deleted. */
export const deleteOneKeyStatements = (siteId: string): Statement[] => [
  { sql: "DELETE FROM instance WHERE key IN (SELECT 'webhook-state:' || id FROM integrations WHERE site_id = ?)", params: [siteId] },
  forgetAllLeftOut(siteId),
  { sql: "DELETE FROM instance WHERE key = ?", params: [lockKey(siteId)] },
];

// ---- setting up -------------------------------------------------------------------------------------------------

export interface Connected {
  row: IntegrationRow;
  /** The key is for the provider's test mode. */
  test: boolean;
  /** The account was already connected to this website, so that connection is used. */
  existing: boolean;
  /** Optional permissions that the key lacks. */
  missing: string[];
  /** Webhooks made by hand that send to the same address. */
  others: { id: string; url: string }[];
}

const needOneKey = (provider: PaymentProvider | undefined): PaymentProvider & { oneKey: OneKey } => {
  if (!provider?.oneKey) throw new OneKeyError(400, "This provider can't be connected with one key. Connect it by hand.");
  return provider as PaymentProvider & { oneKey: OneKey };
};

const mode = (one: OneKey, test: boolean) => (test ? (one.testName ? `the ${one.testName}` : "test mode") : "live mode");

const CHANGED = "This connection was changed or removed meanwhile. Reload the page and try again.";

/** Stores new settings, unless someone changed them since they were read. Clears an error, which belonged to the old ones. */
async function store(rt: Runtime, row: IntegrationRow, config: ProviderConfig, testMode = row.test_mode, relisted = false): Promise<IntegrationRow> {
  const sealed = await encryptConfig(rt, config);
  const save = { sql: "UPDATE integrations SET config = ?, test_mode = ?, last_error = NULL WHERE id = ? AND config = ? AND test_mode = ?", params: [sealed, testMode, row.id, row.config, row.test_mode] };
  const res = await saveConnection(rt.db, save, row, sealed, relisted);
  if (!res.changes) throw new OneKeyError(409, CHANGED);
  return { ...row, config: sealed, test_mode: testMode, last_error: null };
}

/** Puts the settings back that a refused key took the place of. Test mode too, unless someone changed it meanwhile. */
async function putBack(rt: Runtime, draft: IntegrationRow, original: IntegrationRow, config: ProviderConfig, relisted: boolean): Promise<void> {
  const sealed = await encryptConfig(rt, config);
  const save = {
    sql: "UPDATE integrations SET config = ?, test_mode = CASE WHEN test_mode = ? THEN ? ELSE test_mode END, last_error = NULL WHERE id = ? AND config = ?",
    params: [sealed, draft.test_mode, original.test_mode, draft.id, draft.config],
  };
  const res = await saveConnection(rt.db, save, draft, sealed, relisted);
  if (!res.changes) throw new OneKeyError(409, CHANGED);
}

/** The row with its settings, both from the same moment: store() only writes over the settings that were read. */
async function open(rt: Runtime, row: IntegrationRow): Promise<{ row: IntegrationRow; config: ProviderConfig | null }> {
  const config = await decryptConfig(rt, row);
  // Decrypting can store them anew with the current secret, and someone can have changed them meanwhile.
  const now = (await rt.db.first<IntegrationRow>("SELECT * FROM integrations WHERE id = ?", [row.id])) ?? row;
  return { row: now, config: now.config === row.config ? config : await decryptConfig(rt, now) };
}

/** A request that got no answer may still be on its way, so its marker is looked for this long. */
const PENDING_MS = 60 * 60_000;

/** Deletes webhooks that OpenRev asked for and never used, and returns the markers that may still turn up. */
async function clearPending(one: OneKey, config: ProviderConfig, managed: Managed, remote: RemoteWebhook[]): Promise<{ marker: string; at: number }[]> {
  const pending = managed.pending ?? [];
  const markers = new Set(pending.map((p) => p.marker));
  const found = remote.filter((w) => w.marker && markers.has(w.marker) && w.id !== managed.id);
  for (const w of found) await one.remove(config, w.id);
  const gone = new Set(found.map((w) => w.marker));
  return pending.filter((p) => !gone.has(p.marker) && p.at > Date.now() - PENDING_MS);
}

/**
 * Before a connection gets another key: deletes what was asked for with the old one and never used. The new key can be
 * for another account, where nobody would find it. Refuses the new key while something may still turn up.
 */
async function clearWithOldKey(provider: PaymentProvider & { oneKey: OneKey }, before: ProviderConfig, managed: Managed, remote: RemoteWebhook[]): Promise<void> {
  const one = provider.oneKey;
  const open = (managed.pending ?? []).filter((p) => p.at > Date.now() - PENDING_MS);
  // One of ours seen with the new key too: it's the same account.
  if (!open.length || remote.some((w) => w.id === managed.id || open.some((p) => p.marker === w.marker))) return;
  const late = await one.list(before).then(
    (there) => clearPending(one, before, managed, there),
    (err) => (err instanceof KeyError ? open : Promise.reject(err)),
  );
  if (late.length)
    throw new OneKeyError(
      400,
      `${provider.name} didn't answer when OpenRev asked for a webhook with another key, so one may still turn up there. Finish with that key first, or disconnect and start again.`,
    );
}

/** Webhooks that send to a connection and aren't ours: made by hand. */
const madeByHand = (remote: RemoteWebhook[], integrationId: string, managed: Managed | null) =>
  remote.filter((w) => integrationOf(w.url) === integrationId && w.id !== managed?.id && !managed?.pending?.some((p) => p.marker === w.marker)).map(({ id, url }) => ({ id, url }));

const lacking = (w: RemoteWebhook, events: string[]) => (w.events.includes("*") ? [] : events.filter((e) => !w.events.includes(e)));

/**
 * Connects a provider with a key: checks it, makes the webhook, or repairs the one that's there, and stores the secret.
 * With `integrationId` for that connection: to finish its set-up, switch its webhook on again, move it to a new address,
 * change its key, or go over from by hand. Without `key`, with the one it has.
 */
export async function connectWithKey(
  rt: Runtime,
  site: Site,
  input: { provider: string; key?: string; integrationId?: string; name?: string; options?: ProviderConfig; base: string },
): Promise<Connected> {
  const provider = needOneKey(getProvider(input.provider));
  assertAddress(input.base);
  // A key that's of the wrong kind is refused before anything else happens.
  const pasted = input.key?.trim();
  if (!pasted && !input.integrationId) throw new OneKeyError(400, `Paste a ${provider.oneKey.label}.`);
  const read = pasted ? await provider.oneKey.read(pasted) : null;
  return inTurn(rt.db, site.id, () => setUp(rt, site, provider, read, input));
}

async function setUp(
  rt: Runtime,
  site: Site,
  provider: PaymentProvider & { oneKey: OneKey },
  read: { test: boolean; config: ProviderConfig } | null,
  input: { integrationId?: string; name?: string; options?: ProviderConfig; base: string },
): Promise<Connected> {
  const one = provider.oneKey;
  const rows = await rt.db.all<IntegrationRow>("SELECT * FROM integrations WHERE site_id = ? AND provider = ? ORDER BY created_at ASC", [site.id, provider.id]);
  const connections = await Promise.all(rows.map((r) => open(rt, r)));
  let own = input.integrationId ? connections.find((c) => c.row.id === input.integrationId) : undefined;
  if (input.integrationId && !own) throw new OneKeyError(404, "Integration not found");
  if (own && !own.config && !read) throw new OneKeyError(400, UNREADABLE_CONFIG_ERROR);

  if (!read) {
    const key = own?.config?.[one.field];
    if (!key) throw new OneKeyError(400, `This connection has no key any more. Paste a ${one.label}.`);
    read = await one.read(key);
  }
  const { test } = read;
  const fromKey = { ...input.options, ...read.config };
  const remote = await one.list(fromKey);

  // The same account again, from a second press, another tab or an earlier set-up by hand: one connection is enough.
  const asked = !!own;
  own ??=
    connections.find((c) => managedOf(c.config) && (c.config![one.field] === fromKey[one.field] || remote.some((w) => integrationOf(w.url) === c.row.id))) ??
    connections.find((c) => remote.some((w) => integrationOf(w.url) === c.row.id));

  const before = own?.config ?? {};
  let managed = managedOf(before);
  const others = own ? madeByHand(remote, own.row.id, managed) : [];
  const settings = { ...before, ...fromKey };
  const relisted = otherProducts(settings, before);
  // Before anything changes: with a key that can't tell what was sold, no sale would come in.
  if (settings.productIds && (settings.productIds !== before.productIds || settings[one.field] !== before[one.field])) await provider.checkProducts?.(settings);
  const existing = !asked && !!own && (!managed || !!managed.id);
  if (own) await assertSameAccount(provider, own, managed, test, remote, others.length > 0, (await lastSeen(rt.db, own.row.id))?.state === "gone");

  if (managed && before[one.field] && before[one.field] !== fromKey[one.field]) await clearWithOldKey(provider, before, managed, remote);

  const events = provider.events;
  let row = own?.row;
  const mine = managed?.id ? remote.find((w) => w.id === managed!.id) : undefined;

  if (row && managed && mine && before.webhookSecret) {
    const url = webhookUrl(one, input.base, row.id);
    const lacks = lacking(mine, events);
    const change = { ...(mine.url === url ? {} : { url }), ...(lacks.length ? { events: [...mine.events, ...lacks] } : {}), ...(mine.enabled ? {} : { enabled: true as const }) };
    // Another key may only be able to read webhooks. Writing the address again shows it before the key is stored.
    const newKey = before[one.field] !== fromKey[one.field];
    if (Object.keys(change).length || newKey) await one.update(fromKey, mine.id, { url, ...change });
    const pending = await clearPending(one, fromKey, managed, remote);
    row = await store(rt, row, withManaged({ ...before, ...fromKey }, { ...managed, url, events, test, pending }), undefined, relisted);
  } else {
    // A webhook whose secret got lost is no use, and one that was asked for before may exist after all.
    if (managed && mine) await one.remove(fromKey, mine.id);
    const pending = managed ? await clearPending(one, fromKey, managed, remote) : [];
    const marker = { marker: randomToken(16), at: Date.now() };
    managed = { ...managed, id: undefined, url: undefined, test, pending: [...pending, marker] };
    const draft = withManaged({ ...before, ...fromKey }, managed);
    const testMode = test ? 1 : (row?.test_mode ?? 0);
    const original = row;
    // Stored before the provider is asked, so that whatever happens next, the webhook can be found.
    if (row) row = await store(rt, row, draft, testMode, relisted);
    else {
      const id = randomId(24);
      await rt.db.run("INSERT INTO integrations (id, site_id, provider, name, config, enabled, created_at, test_mode) VALUES (?, ?, ?, ?, ?, 1, ?, ?)", [
        id, site.id, provider.id, input.name?.trim().slice(0, 100) || provider.name, await encryptConfig(rt, draft), Date.now(), testMode,
      ]);
      row = (await rt.db.first<IntegrationRow>("SELECT * FROM integrations WHERE id = ?", [id]))!;
    }
    const url = webhookUrl(one, input.base, row.id);
    let made: { id: string; secret: string };
    try {
      made = await one.create(fromKey, { url, events, marker: marker.marker });
    } catch (err) {
      if (err instanceof KeyError && err.problem === "down")
        throw new OneKeyError(400, `${provider.name} didn't answer, so OpenRev can't tell whether the webhook was made. Try again: OpenRev looks for it first, and never makes a second one.`, true);
      // It said no, so there's nothing to find. A connection from before gets its settings back.
      if (original) await putBack(rt, row, original, own!.config ?? {}, relisted);
      else await rt.db.run("DELETE FROM integrations WHERE id = ? AND config = ?", [row.id, row.config]);
      throw err;
    }
    // The old webhook may still send, and has events on their way. One by hand only counts when it's in this account.
    const last = managedOf(before);
    const old = [...(last?.oldSecrets ?? []), ...(before.webhookSecret && (others.length || last?.id) ? [before.webhookSecret] : [])];
    const oldSecrets = [...new Set(old)].slice(-5);
    const done = withManaged({ ...before, ...fromKey, webhookSecret: made.secret }, { id: made.id, url, events, test, at: marker.at, oldSecrets, pending });
    try {
      row = await store(rt, row, done, testMode);
    } catch (err) {
      // Nobody could check what it sends. When this fails too, its marker is stored, and the next try finds it.
      await one.remove(fromKey, made.id).catch(() => {});
      throw err;
    }
  }

  await saveSeen(rt.db, row.id, { at: Date.now(), state: "on", others });
  return { row, test, existing, missing: await one.missing(fromKey), others };
}

/** Refuses a key of another account or mode than the one this connection gets its sales from. */
async function assertSameAccount(
  provider: PaymentProvider & { oneKey: OneKey },
  own: { row: IntegrationRow; config: ProviderConfig | null },
  managed: Managed | null,
  test: boolean,
  remote: RemoteWebhook[],
  /** A webhook made by hand in this account sends to the connection. */
  byHand: boolean,
  /** The last look found that the webhook OpenRev made was deleted. */
  gone: boolean,
): Promise<void> {
  const other = "To count both, add this key as a new connection.";
  if (managed) {
    if (managed.test !== test) throw new OneKeyError(400, `This key is for ${mode(provider.oneKey, test)}, and this connection is for ${mode(provider.oneKey, managed.test)}. ${other}`);
    if (!managed.id || remote.some((w) => w.id === managed.id)) return;
    // Deleted at the provider, or another account's key. The old key tells, if there's one and it still works.
    const known = await provider.oneKey.list(own.config!).catch(() => null);
    // Without a word on it, going on could leave a webhook behind that still sends and that nobody knows about.
    if (!known && !gone)
      throw new OneKeyError(
        400,
        `The webhook that OpenRev made isn't in the ${provider.name} account of this key. Use a key of the same account. If you deleted the webhook there, disconnect and connect again: recorded payments are kept.`,
      );
    if (known?.some((w) => w.id === managed.id)) throw new OneKeyError(400, `This key belongs to another ${provider.name} account than this connection. ${other}`);
    return;
  }
  // By hand, and it works: a webhook somewhere sends here. If this account doesn't have it, it's in another one.
  if (own.row.last_event_at && own.config?.webhookSecret && !byHand)
    throw new OneKeyError(
      400,
      `The webhook that sends to this connection isn't in the ${provider.name} account of this key (${mode(provider.oneKey, test)}). Use a key of the same account, and of the same mode. ${other}`,
    );
}

// ---- looking after it -------------------------------------------------------------------------------------------

/**
 * Asks the provider how the webhook is doing. Adds events that a new release of OpenRev needs. What someone changed at
 * the provider is only reported. Does nothing while someone sets up or changes a connection.
 */
export async function checkWebhook(rt: Runtime, integrationId: string, siteId: string): Promise<void> {
  await alone(rt.db, siteId, async () => {
    const found = await rt.db.first<IntegrationRow>("SELECT * FROM integrations WHERE id = ? AND site_id = ?", [integrationId, siteId]);
    if (!found) return;
    const provider = getProvider(found.provider);
    const one = provider?.oneKey;
    const { row, config } = await open(rt, found);
    const managed = managedOf(config);
    if (!provider || !one || !config || !managed?.id || !config[one.field]) return;
    const at = Date.now();
    let remote: RemoteWebhook[];
    try {
      remote = await one.list(config);
    } catch (err) {
      const refused = err instanceof KeyError && ["key", "ip", "expired", "permission"].includes(err.problem);
      const last = await lastSeen(rt.db, row.id);
      await saveSeen(rt.db, row.id, { ...last, at, state: last?.state ?? null, refused: refused || last?.refused });
      return;
    }
    const mine = remote.find((w) => w.id === managed.id);
    const others = madeByHand(remote, row.id, managed);
    let lacks = mine ? lacking(mine, provider.events) : [];
    try {
      let next: Managed = managed;
      if (managed.pending?.length) next = { ...next, pending: await clearPending(one, config, managed, remote) };
      const fresh = lacks.filter((e) => !managed.events?.includes(e));
      if (mine && fresh.length) {
        await one.update(config, mine.id, { events: [...mine.events, ...fresh] });
        next = { ...next, events: provider.events, added: { events: fresh, at } };
        lacks = lacks.filter((e) => !fresh.includes(e));
      }
      // Not store(): an error that a webhook left stays until the next one works.
      if (next !== managed) await rt.db.run("UPDATE integrations SET config = ? WHERE id = ? AND config = ?", [await encryptConfig(rt, withManaged(config, next)), row.id, row.config]);
    } catch (err) {
      // The next look tries again. What's known about the webhook is still true.
      if (!(err instanceof KeyError)) throw err;
    }
    await saveSeen(rt.db, row.id, { at, state: !mine ? "gone" : mine.enabled ? "on" : "off", lacks, others });
  });
}

/** Whether the provider was asked so long ago that it's worth asking again. */
export const isStale = (seen: Pick<Seen, "at"> | null, now = Date.now()) => !seen || seen.at < now - 5 * 60_000;

/** Forgets the key. The webhook stays, and so does its secret, so sales keep coming in. */
export async function removeKey(rt: Runtime, site: Site, integrationId: string): Promise<IntegrationRow> {
  return inTurn(rt.db, site.id, async () => {
    const found = await rt.db.first<IntegrationRow>("SELECT * FROM integrations WHERE id = ? AND site_id = ?", [integrationId, site.id]);
    if (!found) throw new OneKeyError(404, "Integration not found");
    const provider = needOneKey(getProvider(found.provider));
    const one = provider.oneKey;
    const { row, config } = await open(rt, found);
    if (!config) throw new OneKeyError(400, UNREADABLE_CONFIG_ERROR);
    let managed = managedOf(config);
    if (!managed || !config[one.field]) return row;
    if (config.productIds && provider.checkProducts)
      throw new OneKeyError(400, `Products to count needs this key: ${provider.name}'s events don't say what was sold. Empty that list first, and every product counts again.`);
    if (!managed.id && !config.webhookSecret) throw new OneKeyError(400, "The set-up isn't finished, and OpenRev needs the key for that. Finish it first, or disconnect.");
    // Without the key, nobody could look for these any more.
    if (managed.pending?.length) managed = { ...managed, pending: await clearPending(one, config, managed, await one.list(config)) };
    if (managed.pending?.length)
      throw new OneKeyError(400, `${provider.name} didn't answer when OpenRev asked for a webhook, so one may still turn up there, and OpenRev needs the key to delete it. Try again in an hour, or disconnect.`);
    const next: ProviderConfig = managed.id ? withManaged(config, managed) : { ...config, managed: undefined };
    delete next[one.field];
    return store(rt, row, next);
  });
}

/** A webhook that OpenRev made and couldn't delete. */
export interface Left {
  provider: string;
  /** Null when OpenRev can't tell whether there is one. */
  id: string | null;
  url: string | null;
  webhooksPage: string;
  why: string;
}

/** Deletes the webhooks that OpenRev made for a connection. Never throws: returns what may be left. */
async function removeWebhooks(rt: Runtime, row: IntegrationRow): Promise<Left | null> {
  const provider = getProvider(row.provider);
  const one = provider?.oneKey;
  if (!provider || !one) return null;
  const left = (why: string, id: string | null = null, url: string | null = null): Left => ({ provider: provider.name, id, url, webhooksPage: one.webhooksPage, why });
  const config = await decryptConfig(rt, row);
  if (!config) return left("OpenRev can't read this connection's settings any more.");
  const managed = managedOf(config);
  if (!managed || (!managed.id && !managed.pending?.length)) return null;
  if (!config[one.field]) return left("OpenRev no longer has a key for it.", managed.id ?? null, managed.url ?? null);
  try {
    if (managed.id) await one.remove(config, managed.id);
    const late = managed.pending?.length ? await clearPending(one, config, managed, await one.list(config)) : [];
    return late.length ? left(`${provider.name} didn't answer when OpenRev asked for a webhook, so one may still turn up.`) : null;
  } catch (err) {
    return left(err instanceof KeyError ? err.message : keyError(provider.name, "down").message, managed.id ?? null, managed.url ?? null);
  }
}

/** Removes a connection, and the webhook if OpenRev made it. The connection goes even when the webhook can't. */
export async function disconnect(rt: Runtime, site: Site, integrationId: string): Promise<Left | null> {
  return inTurn(rt.db, site.id, async () => {
    const row = await rt.db.first<IntegrationRow>("SELECT * FROM integrations WHERE id = ? AND site_id = ?", [integrationId, site.id]);
    if (!row) return null;
    const left = await removeWebhooks(rt, row);
    await rt.db.batch([
      { sql: "DELETE FROM integrations WHERE id = ? AND site_id = ?", params: [row.id, site.id] },
      { sql: "DELETE FROM instance WHERE key = ?", params: [seenKey(row.id)] },
      forgetLeftOut(row.id),
    ]);
    return left;
  });
}

/** For a website that's being deleted: `remove` deletes it, with nobody adding a connection meanwhile. */
export async function removeWithWebhooks(rt: Runtime, siteId: string, remove: () => Promise<unknown>): Promise<Left[]> {
  return inTurn(rt.db, siteId, async () => {
    const rows = await rt.db.all<IntegrationRow>("SELECT * FROM integrations WHERE site_id = ?", [siteId]);
    const left = await Promise.all(rows.map((r) => removeWebhooks(rt, r)));
    await remove();
    return left.filter((l) => l !== null);
  });
}

// ---- for the dashboard ------------------------------------------------------------------------------------------

/** What the dashboard shows of a webhook that OpenRev made. Nothing here is secret. */
export async function publicManaged(rt: Runtime, row: IntegrationRow, config: ProviderConfig, baseUrl: string) {
  const managed = managedOf(config);
  const one = getProvider(row.provider)?.oneKey;
  if (!managed || !one) return null;
  const seen = await lastSeen(rt.db, row.id);
  return {
    /** Set-up began and didn't get to its end. */
    unfinished: !managed.id,
    id: managed.id ?? null,
    url: managed.url ?? null,
    test: managed.test,
    has_key: !!config[one.field],
    /** OpenRev is open at another address than the webhook sends to. */
    moved: !!managed.url && !!baseUrl && managed.url !== webhookUrl(one, baseUrl, row.id),
    state: seen?.state ?? null,
    key_refused: !!seen?.refused && !!config[one.field],
    checked_at: seen?.at ?? null,
    lacks: seen?.lacks ?? [],
    others: seen?.others ?? [],
    added: managed.added ?? null,
  };
}
