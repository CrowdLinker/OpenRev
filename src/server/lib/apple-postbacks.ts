/**
 * The reports iPhones send about ads, without saying who installed the app: SKAdNetwork's and AdAttributionKit's. An app
 * can have a copy sent to its developer. Anyone can post to that address, so only what Apple signed counts.
 */
import { fromBase64 } from "./crypto";

/** Apple's key for both, SKAdNetwork from version 2.1 (apple-cas-identifier/0). */
const APPLE_KEY = "MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAEWdp8GPcGqmhgzEFj9Z2nSpQVddayaPe4FMzqM9wib1+aHaaIzoHoLN9zW4K8y4SPykE3YVK3sVqW6Af0lfx3gg==";
const APPLE_KEY_ID = "apple-cas-identifier/0";

export interface AdPostback {
  kind: "skadnetwork" | "adattributionkit";
  id: string;
  /** 0 for the install, 1 and 2 for later reports about the same one. */
  sequence: number;
  app_store_id: string;
  network: string;
  source_identifier: string | null;
  conversion: "download" | "redownload" | "re-engagement";
  interaction: "click" | "view" | null;
  /** The ad network it reports to won the install. Copies for developers always say so. */
  won: boolean;
  /** From a test: Apple gives app 0 as the one that showed the ad. */
  test: boolean;
}

type Json = Record<string, unknown>;
export interface ReadPostback {
  postback: AdPostback;
  signed: Uint8Array;
  signature: Uint8Array;
}

const bytes = (s: string) => new TextEncoder().encode(s);
const text = (v: unknown, max = 100): string | null =>
  (typeof v === "string" && v.length > 0 && v.length <= max && !/[\u0000-\u001f\u2063]/.test(v)) || (typeof v === "number" && Number.isSafeInteger(v)) ? String(v) : null;
const isObject = (v: unknown): v is Json => !!v && typeof v === "object" && !Array.isArray(v);

/** ECDSA signatures come as ASN.1 (two integers); Web Crypto takes the integers alone, 32 bytes each. */
function rawSignature(der: Uint8Array): Uint8Array | null {
  if (der[0] !== 0x30 || der[1] !== der.length - 2) return null;
  const out = new Uint8Array(64);
  let at = 2;
  for (const end of [32, 64]) {
    const length = der[at + 1];
    if (der[at] !== 0x02 || !length || at + 2 + length > der.length) return null;
    let int = der.subarray(at + 2, at + 2 + length);
    while (int.length > 32 && int[0] === 0) int = int.subarray(1);
    if (int.length > 32) return null;
    out.set(int, end - int.length);
    at += 2 + length;
  }
  return at === der.length ? out : null;
}

function readSkAdNetwork(body: Json): ReadPostback | null {
  const version = text(body.version, 10);
  const major = Number(version);
  // Versions 1 and 2.0 were signed with other keys, and no iPhone since iOS 14.5 sends them.
  if (!version || !(major >= 2.1) || major >= 5) return null;
  const v4 = major >= 4;
  const network = text(body["ad-network-id"]);
  const source = text(body[v4 ? "source-identifier" : "campaign-id"]);
  const app = text(body["app-id"]);
  const id = text(body["transaction-id"]);
  if (!network || !source || !app || !id || typeof body.redownload !== "boolean") return null;
  // Signed as text, so another type could move words between fields under the same signature.
  const [fidelity, won, index] = [body["fidelity-type"], body["did-win"], body["postback-sequence-index"]];
  if ((major >= 2.2 && fidelity !== 0 && fidelity !== 1) || (major >= 3 && typeof won !== "boolean") || (v4 && index !== 0 && index !== 1 && index !== 2)) return null;
  const shownIn = text(body["source-app-id"]) ?? (v4 ? text(body["source-domain"], 300) : null);
  const parts = [version, network, source, app, id, String(body.redownload)];
  if (shownIn !== null) parts.push(shownIn);
  if (major >= 2.2) parts.push(String(fidelity));
  if (major >= 3) parts.push(String(won));
  if (v4) parts.push(String(index));
  const signature = rawSignature(fromBase64(String(body["attribution-signature"] ?? "")));
  if (!signature) return null;
  return {
    postback: {
      kind: "skadnetwork",
      id,
      sequence: v4 ? (index as number) : 0,
      app_store_id: app,
      network,
      source_identifier: source,
      conversion: body.redownload ? "redownload" : "download",
      interaction: major < 2.2 ? null : fidelity === 0 ? "view" : "click",
      won: major < 3 || won === true,
      test: Number(body["source-app-id"] ?? 1) === 0,
    },
    signed: bytes(parts.join("\u2063")),
    signature,
  };
}

function readAdAttributionKit(body: Json): ReadPostback | null {
  const [header, payload, signature, more] = String(body["jws-string"]).split(".");
  if (!header || !payload || !signature || more !== undefined) return null;
  const parse = (part: string): unknown => JSON.parse(new TextDecoder().decode(fromBase64(part)));
  const head = parse(header);
  const p = parse(payload);
  if (!isObject(head) || !isObject(p) || head.alg !== "ES256" || head.kid !== APPLE_KEY_ID) return null;
  const id = text(p["postback-identifier"]);
  const app = text(p["advertised-item-identifier"]);
  const network = text(p["ad-network-identifier"]);
  const conversion = p["conversion-type"];
  if (!id || !app || !network || (conversion !== "download" && conversion !== "redownload" && conversion !== "re-engagement")) return null;
  const sequence = Number(p["postback-sequence-index"]);
  const seen = body["ad-interaction-type"];
  return {
    postback: {
      kind: "adattributionkit",
      id,
      sequence: [0, 1, 2].includes(sequence) ? sequence : 0,
      app_store_id: app,
      network,
      source_identifier: text(p["source-identifier"]),
      conversion,
      // Beside the signed part, not in it.
      interaction: seen === "view" || seen === "click" ? seen : null,
      won: p["did-win"] === true,
      test: Number(p["publisher-item-identifier"] ?? 1) === 0,
    },
    signed: bytes(`${header}.${payload}`),
    signature: fromBase64(signature),
  };
}

/** What a postback says, and the parts to check it with. Nothing in it counts until `isFromApple` agrees. */
export function readPostback(body: unknown): ReadPostback | null {
  if (!isObject(body)) return null;
  try {
    return typeof body["jws-string"] === "string" ? readAdAttributionKit(body) : readSkAdNetwork(body);
  } catch {
    return null;
  }
}

export async function isFromApple(read: Pick<ReadPostback, "signed" | "signature">, key = APPLE_KEY): Promise<boolean> {
  if (read.signature.length !== 64) return false;
  const algorithm = { name: "ECDSA", namedCurve: "P-256" };
  const publicKey = await crypto.subtle.importKey("spki", fromBase64(key) as BufferSource, algorithm, false, ["verify"]);
  return crypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" }, publicKey, read.signature as BufferSource, read.signed as BufferSource);
}
