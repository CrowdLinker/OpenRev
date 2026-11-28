/**
 * TCP and TLS sockets for the SMTP client (src/server/lib/smtp.ts) on Node.js, from node:net and node:tls, with the
 * shape of Cloudflare's `connect()`: web streams, `startTls()` and `close()`. Any Node-based runtime can use
 * `connectNodeSocket`.
 *
 * Certificates are verified against Node's trusted CAs (add a private CA with NODE_EXTRA_CA_CERTS) and the host name.
 */
import { connect as netConnect, isIP, type Socket } from "node:net";
import { connect as tlsConnect } from "node:tls";
import type { SmtpConnect, SmtpSocket } from "../server/lib/smtp";

export interface NodeSocketOptions {
  /** Extra trusted CA certificates (PEM), on top of Node's. */
  ca?: string | Buffer | (string | Buffer)[];
}

/** Waits for `event` ("connect" or "secureConnect"), failing on an error or when `signal` aborts. */
function opened(socket: Socket, event: string, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const cleanup = () => {
      socket.off(event, onOpen);
      socket.off("error", onError);
      signal?.removeEventListener("abort", onAbort);
    };
    const onOpen = () => {
      cleanup();
      resolve();
    };
    const onError = (err: Error) => {
      cleanup();
      socket.destroy();
      reject(err);
    };
    const onAbort = () => onError(signal?.reason instanceof Error ? signal.reason : new Error("Connection aborted"));
    socket.once(event, onOpen);
    socket.once("error", onError);
    if (signal?.aborted) onAbort();
    else signal?.addEventListener("abort", onAbort, { once: true });
  });
}

const noop = () => {};

export function nodeSocketFactory(options: NodeSocketOptions = {}): SmtpConnect {
  // rejectUnauthorized is explicit, so NODE_TLS_REJECT_UNAUTHORIZED=0 in the environment can't turn verification off.
  const tlsOptions = (host: string) => ({ host, servername: isIP(host) ? undefined : host, ca: options.ca, rejectUnauthorized: true });

  /** `under`: the plain sockets a TLS socket was started on, closed with it. */
  function wrap(socket: Socket, host: string, under: Socket[] = []): SmtpSocket {
    let detach = noop;
    const readable = new ReadableStream<Uint8Array>({
      start(controller) {
        let done = false;
        const onData = (chunk: Buffer) => {
          if (done) return;
          controller.enqueue(new Uint8Array(chunk));
          // Stop reading until the client takes what's queued (pull() resumes), so a server can't fill memory.
          if ((controller.desiredSize ?? 1) <= 0) socket.pause();
        };
        const onEnd = () => {
          if (done) return;
          done = true;
          controller.close();
        };
        const onError = (err: Error) => {
          if (done) return;
          done = true;
          controller.error(err);
        };
        socket.on("data", onData);
        socket.on("end", onEnd);
        socket.on("close", onEnd);
        socket.on("error", onError);
        detach = () => {
          done = true;
          socket.off("data", onData);
          socket.off("end", onEnd);
          socket.off("close", onEnd);
          socket.off("error", onError);
          // Errors now surface on the TLS socket; this keeps one on the plain socket from being unhandled.
          socket.on("error", noop);
        };
      },
      pull() {
        socket.resume();
      },
    });
    const writable = new WritableStream<Uint8Array>({
      write: (chunk) => new Promise<void>((resolve, reject) => socket.write(chunk, (err) => (err ? reject(err) : resolve()))),
    });
    return {
      readable,
      writable,
      async startTls() {
        // The TLS socket takes over the connection: stop reading it as plain text first (the server sends nothing
        // between its "220 Ready to start TLS" and our TLS handshake).
        detach();
        const secure = tlsConnect({ socket, ...tlsOptions(host) });
        // The TLS socket reads the connection now; it may have been paused by the plain stream's backpressure.
        socket.resume();
        await opened(secure, "secureConnect");
        return wrap(secure, host, [socket, ...under]);
      },
      close() {
        socket.destroy();
        for (const s of under) s.destroy();
      },
    };
  }

  return async ({ host, port, tls, signal }) => {
    const socket = tls ? tlsConnect({ port, ...tlsOptions(host) }) : netConnect({ host, port });
    await opened(socket, tls ? "secureConnect" : "connect", signal);
    return wrap(socket, host);
  };
}

/** Sockets for SMTP on Node, trusting Node's CAs (and NODE_EXTRA_CA_CERTS). */
export const connectNodeSocket: SmtpConnect = nodeSocketFactory();
