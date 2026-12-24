import { hmac, toHex } from "./crypto";

/**
 * Files kept outside the database: an R2 bucket on Cloudflare, any S3-compatible service, or a folder on Node
 * (runtime/folder-store.ts). Keys are made by OpenRev from ids, never from what a visitor sent.
 */
export interface ObjectStore {
  put(key: string, data: Uint8Array): Promise<void>;
  get(key: string): Promise<Uint8Array | null>;
  /** Deleting a key that isn't there is fine. */
  delete(keys: string[]): Promise<void>;
}

/** What a key may look like. Every store checks it, so a key can't leave its folder or need escaping in a URL. */
const KEY = /^[A-Za-z0-9_-]+(?:[/.][A-Za-z0-9_-]+)*$/;

export function checkKey(key: string): string {
  if (key.length > 500 || !KEY.test(key)) throw new Error(`Not a storage key: ${key.slice(0, 100)}`);
  return key;
}

/** The parts of a Cloudflare R2 bucket that are used. */
export interface R2BucketBinding {
  put(key: string, value: Uint8Array): Promise<unknown>;
  get(key: string): Promise<{ arrayBuffer(): Promise<ArrayBuffer> } | null>;
  delete(keys: string[]): Promise<void>;
}

export function r2Store(bucket: R2BucketBinding): ObjectStore {
  return {
    async put(key, data) {
      await bucket.put(checkKey(key), data);
    },
    async get(key) {
      const object = await bucket.get(checkKey(key));
      return object ? new Uint8Array(await object.arrayBuffer()) : null;
    },
    async delete(keys) {
      // R2 takes up to 1,000 keys per call.
      for (let i = 0; i < keys.length; i += 1000) await bucket.delete(keys.slice(i, i + 1000).map(checkKey));
    },
  };
}

export interface S3Config {
  /** Without a trailing slash, such as https://s3.eu-west-1.amazonaws.com. The bucket goes in the path. */
  endpoint: string;
  bucket: string;
  region: string;
  accessKeyId: string;
  secretAccessKey: string;
}

const hash = async (data: Uint8Array) => toHex(await crypto.subtle.digest("SHA-256", data as BufferSource));
const text = (s: string) => new TextEncoder().encode(s);

/**
 * The headers that sign a request with AWS Signature Version 4, which S3-compatible services share. `extra` are other
 * headers to sign (lowercase names).
 */
export async function signS3(cfg: S3Config, method: string, url: URL, body: Uint8Array, now = new Date(), extra: Record<string, string> = {}): Promise<Record<string, string>> {
  const time = now.toISOString().replace(/[-:]|\.\d{3}/g, "");
  const day = time.slice(0, 8);
  const payload = await hash(body);
  const headers: Record<string, string> = { ...extra, host: url.host, "x-amz-content-sha256": payload, "x-amz-date": time };
  const names = Object.keys(headers).sort();
  const signed = names.join(";");
  const request = [method, url.pathname, "", ...names.map((name) => `${name}:${headers[name]}`), "", signed, payload].join("\n");
  const scope = `${day}/${cfg.region}/s3/aws4_request`;
  let key = await hmac("SHA-256", `AWS4${cfg.secretAccessKey}`, day);
  for (const part of [cfg.region, "s3", "aws4_request"]) key = await hmac("SHA-256", key, part);
  const signature = toHex(await hmac("SHA-256", key, ["AWS4-HMAC-SHA256", time, scope, await hash(text(request))].join("\n")));
  return {
    "x-amz-content-sha256": payload,
    "x-amz-date": time,
    authorization: `AWS4-HMAC-SHA256 Credential=${cfg.accessKeyId}/${scope}, SignedHeaders=${signed}, Signature=${signature}`,
  };
}

const TIMEOUT_MS = 20_000;
/** Deletes at the same time. Workers allow six open connections. */
const DELETES = 5;

export function s3Store(cfg: S3Config, fetchFn: typeof fetch = fetch): ObjectStore {
  const send = async (method: string, key: string, body: Uint8Array = new Uint8Array()) => {
    const url = new URL(`${cfg.endpoint}/${cfg.bucket}/${checkKey(key)}`);
    const res = await fetchFn(url.href, {
      method,
      headers: await signS3(cfg, method, url, body),
      body: method === "PUT" ? (body as BodyInit) : undefined,
      // A signed request must not follow a redirect to another host.
      redirect: "manual",
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (res.ok) return res;
    // The service's error code only (such as AccessDenied): the rest can repeat what was signed.
    const code = /<Code>(\w{1,60})<\/Code>/.exec(await res.text().catch(() => ""))?.[1];
    // Only this says that the file isn't there. A missing bucket or a proxy without its service answers 404 too, and
    // must not count as deleted.
    if (res.status === 404 && code === "NoSuchKey" && method !== "PUT") return null;
    throw new Error(`Storage answered ${res.status}${code ? ` ${code}` : ""} to ${method}`);
  };
  return {
    async put(key, data) {
      await (await send("PUT", key, data))?.body?.cancel();
    },
    async get(key) {
      const res = await send("GET", key);
      return res && new Uint8Array(await res.arrayBuffer());
    },
    async delete(keys) {
      for (let i = 0; i < keys.length; i += DELETES) {
        await Promise.all(keys.slice(i, i + DELETES).map(async (key) => (await send("DELETE", key))?.body?.cancel()));
      }
    },
  };
}

const S3_VARS = ["REPLAY_S3_BUCKET", "REPLAY_S3_ACCESS_KEY_ID", "REPLAY_S3_SECRET_ACCESS_KEY"] as const;

/**
 * The S3-compatible storage in the REPLAY_S3_* variables. Null when none of them is set; `problem` says what's wrong
 * when they're set but can't work.
 */
export function s3ConfigFromEnv(env: Record<string, unknown>): { config: S3Config } | { problem: string } | null {
  const get = (name: string) => (typeof env[name] === "string" ? (env[name] as string).trim() : "");
  const missing = S3_VARS.filter((name) => !get(name));
  if (missing.length === S3_VARS.length && !get("REPLAY_S3_ENDPOINT")) return null;
  if (missing.length) return { problem: `${missing.join(" and ")} ${missing.length > 1 ? "are" : "is"} missing` };
  const region = get("REPLAY_S3_REGION") || (get("REPLAY_S3_ENDPOINT") ? "auto" : "us-east-1");
  const endpoint = (get("REPLAY_S3_ENDPOINT") || `https://s3.${region}.amazonaws.com`).replace(/\/+$/, "");
  let url: URL | null = null;
  try {
    url = new URL(endpoint);
  } catch {
    /* reported below */
  }
  if (!url || !/^https?:$/.test(url.protocol) || url.search || url.hash || url.username || url.password) return { problem: "REPLAY_S3_ENDPOINT must be an address like https://s3.example.com" };
  const bucket = get("REPLAY_S3_BUCKET");
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{1,62}$/.test(bucket)) return { problem: "REPLAY_S3_BUCKET isn't a bucket name" };
  return { config: { endpoint, bucket, region, accessKeyId: get("REPLAY_S3_ACCESS_KEY_ID"), secretAccessKey: get("REPLAY_S3_SECRET_ACCESS_KEY") } };
}
