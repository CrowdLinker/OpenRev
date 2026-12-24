import { mkdtemp, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { folderStore } from "../src/runtime/folder-store";
import { r2Store, s3ConfigFromEnv, s3Store, signS3, type ObjectStore, type R2BucketBinding } from "../src/server/lib/object-store";
import { replayStorage } from "../src/server/services/replay";

const bytes = (s: string) => new TextEncoder().encode(s);
const S3 = { endpoint: "https://s3.example.com", bucket: "recordings", region: "auto", accessKeyId: "AKID", secretAccessKey: "secret" };

function fakeR2() {
  const files = new Map<string, Uint8Array>();
  const deletes: number[] = [];
  const bucket: R2BucketBinding = {
    put: async (key, value) => void files.set(key, value),
    get: async (key) => (files.has(key) ? { arrayBuffer: async () => files.get(key)!.slice().buffer as ArrayBuffer } : null),
    delete: async (keys) => {
      deletes.push(keys.length);
      keys.forEach((k) => files.delete(k));
    },
  };
  return { files, deletes, bucket };
}

/** An S3 service in memory that checks each request's signature the way a real one does. */
function fakeS3() {
  const files = new Map<string, Uint8Array>();
  const requests: { method: string; url: string }[] = [];
  const fetchFn = (async (href: string, init: RequestInit) => {
    const url = new URL(href);
    const method = init.method!;
    const body = (init.body as Uint8Array | undefined) ?? new Uint8Array();
    const headers = init.headers as Record<string, string>;
    requests.push({ method, url: href });
    const t = headers["x-amz-date"];
    const when = new Date(`${t.slice(0, 4)}-${t.slice(4, 6)}-${t.slice(6, 8)}T${t.slice(9, 11)}:${t.slice(11, 13)}:${t.slice(13, 15)}Z`);
    if ((await signS3(S3, method, url, body, when)).authorization !== headers.authorization) return new Response("<Error><Code>SignatureDoesNotMatch</Code></Error>", { status: 403 });
    if (method === "PUT") files.set(url.pathname, body);
    if (method === "DELETE") files.delete(url.pathname);
    if (method === "GET") return files.has(url.pathname) ? new Response(files.get(url.pathname) as BodyInit) : new Response("<Code>NoSuchKey</Code>", { status: 404 });
    return new Response(null, { status: method === "DELETE" ? 204 : 200 });
  }) as unknown as typeof fetch;
  return { files, requests, fetchFn };
}

describe("object storage", () => {
  let dir: string;
  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), "openrev-store-"));
  });
  afterAll(() => rm(dir, { recursive: true, force: true }));

  const stores: [string, () => ObjectStore][] = [
    ["R2", () => r2Store(fakeR2().bucket)],
    ["S3", () => s3Store(S3, fakeS3().fetchFn)],
    ["folder", () => folderStore(join(dir, "a"))],
  ];

  it.each(stores)("%s keeps, replaces and deletes files", async (_name, make) => {
    const store = make();
    expect(await store.get("replay/site/one/1.gz")).toBeNull();
    await store.put("replay/site/one/1.gz", bytes("first"));
    await store.put("replay/site/one/1.gz", bytes("second"));
    await store.put("replay/site/one/2.gz", new Uint8Array([0, 255, 10]));
    expect(await store.get("replay/site/one/1.gz")).toEqual(bytes("second"));
    expect(await store.get("replay/site/one/2.gz")).toEqual(new Uint8Array([0, 255, 10]));
    await store.delete(["replay/site/one/1.gz", "replay/site/one/2.gz", "replay/site/one/3.gz"]);
    expect(await store.get("replay/site/one/1.gz")).toBeNull();
  });

  it.each(stores)("%s refuses keys that could leave their place", async (_name, make) => {
    const store = make();
    for (const key of ["../x", "a/../b", "/etc/passwd", "a//b", "a/./b", "a?b", "a b", "a%2e", "", "a/", "a\\b"]) {
      await expect(store.put(key, bytes("x")), key).rejects.toThrow("Not a storage key");
      await expect(store.get(key), key).rejects.toThrow("Not a storage key");
      await expect(store.delete([key]), key).rejects.toThrow("Not a storage key");
    }
  });

  it("deletes from R2 in calls of up to 1,000 keys", async () => {
    const r2 = fakeR2();
    await r2Store(r2.bucket).delete(Array.from({ length: 2500 }, (_, i) => `replay/s/r/${i}.gz`));
    expect(r2.deletes).toEqual([1000, 1000, 500]);
  });

  it("writes files only the user can read, and leaves no empty folder", async () => {
    const store = folderStore(join(dir, "b"));
    await store.put("replay/s/r/1.gz", bytes("x"));
    expect((await stat(join(dir, "b/replay/s/r/1.gz"))).mode & 0o077).toBe(0);
    expect(await readdir(join(dir, "b/replay/s/r"))).toEqual(["1.gz"]);
    await store.delete(["replay/s/r/1.gz"]);
    expect(await readdir(join(dir, "b/replay/s"))).toEqual([]);
  });

  it("removes what a write that was cut off left behind", async () => {
    const store = folderStore(join(dir, "c"));
    await store.put("replay/s/r/2.gz", bytes("x"));
    await writeFile(join(dir, "c/replay/s/r/1.gz.0a1b.tmp"), "half");
    await store.delete(["replay/s/r/1.gz", "replay/s/r/2.gz"]);
    expect(await readdir(join(dir, "c/replay/s"))).toEqual([]);
    // One that fails itself: a folder is in the way.
    await store.put("replay/s/r/3.gz/x", bytes("x"));
    await expect(store.put("replay/s/r/3.gz", bytes("x"))).rejects.toThrow();
    expect(await readdir(join(dir, "c/replay/s/r"))).toEqual(["3.gz"]);
  });

  it("doesn't take any other 404 from S3 for a deleted file", async () => {
    for (const body of ["404 page not found", "<Error><Code>NoSuchBucket</Code></Error>"]) {
      const store = s3Store(S3, (async () => new Response(body, { status: 404 })) as unknown as typeof fetch);
      await expect(store.delete(["a/1.gz"]), body).rejects.toThrow("Storage answered 404");
      await expect(store.get("a/1.gz"), body).rejects.toThrow("Storage answered 404");
    }
  });

  it("signs S3 requests like the example AWS publishes", async () => {
    // "Example: GET Object" in docs.aws.amazon.com/AmazonS3/latest/API/sig-v4-header-based-auth.html
    const cfg = { endpoint: "", bucket: "", region: "us-east-1", accessKeyId: "AKIAIOSFODNN7EXAMPLE", secretAccessKey: "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY" };
    const headers = await signS3(cfg, "GET", new URL("https://examplebucket.s3.amazonaws.com/test.txt"), new Uint8Array(), new Date("2013-05-24T00:00:00Z"), { range: "bytes=0-9" });
    expect(headers.authorization).toContain("SignedHeaders=host;range;x-amz-content-sha256;x-amz-date");
    expect(headers.authorization).toContain("Signature=f0e8bdb87c964420e857bd35b5d6ed310bd44f0170aba48dd91039c6036bdb41");
  });

  it("signs a bucket in the path like botocore", async () => {
    // GET Object without a Range header, worked out with botocore 1.45 for these keys and this time.
    const cfg = { endpoint: "https://s3.us-east-1.amazonaws.com", bucket: "examplebucket", region: "us-east-1", accessKeyId: "AKIAIOSFODNN7EXAMPLE", secretAccessKey: "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY" };
    const headers = await signS3(cfg, "GET", new URL("https://s3.us-east-1.amazonaws.com/examplebucket/test.txt"), new Uint8Array(), new Date("2013-05-24T00:00:00Z"));
    expect(headers["x-amz-date"]).toBe("20130524T000000Z");
    expect(headers["x-amz-content-sha256"]).toBe("e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855");
    expect(headers.authorization).toBe("AWS4-HMAC-SHA256 Credential=AKIAIOSFODNN7EXAMPLE/20130524/us-east-1/s3/aws4_request, SignedHeaders=host;x-amz-content-sha256;x-amz-date, Signature=1af7046a3869e9514e0308746e1fb7a88e4c4d80353130303f05fb3cd563ae31");
  });

  it("says what S3 answered, without the rest of the answer", async () => {
    const denied = s3Store(S3, (async () => new Response("<Error><Code>AccessDenied</Code><Message>key AKID</Message></Error>", { status: 403 })) as unknown as typeof fetch);
    await expect(denied.put("a/1.gz", bytes("x"))).rejects.toThrow(/^Storage answered 403 AccessDenied to PUT$/);
  });
});

describe("storage from the environment", () => {
  const full = { REPLAY_S3_BUCKET: "recordings", REPLAY_S3_ACCESS_KEY_ID: "id", REPLAY_S3_SECRET_ACCESS_KEY: "key" };

  it("uses AWS without an endpoint, and any other service with one", () => {
    expect(s3ConfigFromEnv({})).toBeNull();
    expect(s3ConfigFromEnv({ ...full, REPLAY_S3_REGION: "eu-west-1" })).toMatchObject({ config: { endpoint: "https://s3.eu-west-1.amazonaws.com", region: "eu-west-1" } });
    expect(s3ConfigFromEnv({ ...full, REPLAY_S3_ENDPOINT: "https://abc.r2.cloudflarestorage.com/" })).toMatchObject({ config: { endpoint: "https://abc.r2.cloudflarestorage.com", region: "auto" } });
  });

  it("says what's missing or wrong", () => {
    expect(s3ConfigFromEnv({ REPLAY_S3_BUCKET: "b" })).toEqual({ problem: "REPLAY_S3_ACCESS_KEY_ID and REPLAY_S3_SECRET_ACCESS_KEY are missing" });
    expect(s3ConfigFromEnv({ ...full, REPLAY_S3_ENDPOINT: "s3.example.com" })).toHaveProperty("problem");
    expect(s3ConfigFromEnv({ ...full, REPLAY_S3_ENDPOINT: "https://:password@s3.example.com" })).toHaveProperty("problem");
    expect(s3ConfigFromEnv({ ...full, REPLAY_S3_BUCKET: "a/b" })).toHaveProperty("problem");
    expect(replayStorage({ ...full, REPLAY_PREFIX: "../other" })).toEqual({ problem: "REPLAY_PREFIX can have letters, digits, - _ and / only" });
    for (const wrong of ["-1", "1.5", "many", "1e3"]) expect(replayStorage({ ...full, REPLAY_MONTHLY_MAX: wrong })).toEqual({ problem: "REPLAY_MONTHLY_MAX must be a whole number, 0 or more" });
    // Empty: no limit. Cloudflare hands over numbers as numbers.
    for (const [value, limit] of [["", undefined], [undefined, undefined], [" 500 ", 500], ["0", 0], [0, 0]]) expect(replayStorage({ ...full, REPLAY_MONTHLY_MAX: value }).monthlyMax, String(value)).toBe(limit);
  });

  it("prefers the runtime's own storage, then S3, then the fallback", () => {
    const own = { store: folderStore("/nowhere"), kind: "folder" as const };
    expect(replayStorage({ ...full, REPLAY_PREFIX: "/one/" }, own)).toEqual({ ...own, prefix: "one" });
    expect(replayStorage(full, null, () => own).kind).toBe("s3");
    expect(replayStorage({}, null, () => own).kind).toBe("folder");
    expect(replayStorage({}).store).toBeUndefined();
  });
});
