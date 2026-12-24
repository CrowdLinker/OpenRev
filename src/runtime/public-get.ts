/**
 * GET requests to a website's own pages (Site Health) on Node, through `publicLookup`: the connection goes to an address
 * that was checked, so a name can't pass a check and then lead to an internal service.
 */
import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import type { TLSSocket } from "node:tls";
import type { PublicResponse } from "../server/context";
import { publicUrl } from "../server/lib/net";
import { publicLookup } from "./public-post";

/** Doesn't follow redirects. Reads up to `maxBytes`, then hangs up. */
export function openPage(raw: URL, headers: Record<string, string>, opts: { timeoutMs: number; maxBytes: number }): Promise<PublicResponse> {
  return new Promise((resolve, reject) => {
    // An IP address in the URL isn't looked up, so it's checked here.
    const url = publicUrl(raw.href);
    if (!url) return reject(Object.assign(new Error("Not a public address"), { code: "EPRIVATEADDR" }));
    const request = url.protocol === "https:" ? httpsRequest : httpRequest;
    const req = request(
      url,
      // A connection of its own: a kept one could have been opened without the check.
      { method: "GET", agent: false, headers: { ...headers, "Accept-Encoding": "identity" }, lookup: publicLookup as never, signal: AbortSignal.timeout(opts.timeoutMs) },
      (res) => {
        const certificate = url.protocol === "https:" ? (res.socket as TLSSocket).getPeerCertificate?.() : undefined;
        const time = (v: string | undefined) => (Number.isFinite(Date.parse(v ?? "")) ? Date.parse(v!) : null);
        const chunks: Buffer[] = [];
        let size = 0;
        let done = false;
        const finish = (truncated: boolean) => {
          if (done) return;
          done = true;
          resolve({
            status: res.statusCode ?? 0,
            headers: Object.fromEntries(Object.entries(res.headers).map(([k, v]) => [k, Array.isArray(v) ? v.join(", ") : (v ?? "")])),
            body: Buffer.concat(chunks).subarray(0, opts.maxBytes).toString("utf8"),
            truncated,
            certificateEnds: time(certificate?.valid_to),
            certificateStarts: time(certificate?.valid_from),
          });
        };
        res.on("data", (chunk: Buffer) => {
          if (done) return;
          chunks.push(chunk);
          size += chunk.length;
          if (size > opts.maxBytes) {
            finish(true);
            req.destroy();
          }
        });
        res.on("end", () => finish(false));
        res.on("error", (err) => (done ? undefined : reject(err)));
      },
    );
    req.on("error", reject);
    // An answer that Node drops without an error, such as "101 Switching Protocols". After an answer this does nothing.
    req.on("close", () => reject(new Error("The connection closed without an answer")));
    req.end();
  });
}
