// The Workers TCP sockets API (https://developers.cloudflare.com/workers/runtime-apis/tcp-sockets/), declared here
// because the TypeScript setup doesn't load @cloudflare/workers-types globally (its globals clash with the DOM's).
declare module "cloudflare:sockets" {
  interface Socket {
    readonly readable: ReadableStream<Uint8Array>;
    readonly writable: WritableStream<Uint8Array>;
    readonly opened: Promise<{ remoteAddress?: string; localAddress?: string }>;
    readonly closed: Promise<void>;
    /** Only on sockets opened with `secureTransport: "starttls"`. Returns the TLS socket; the old one stops working. */
    startTls(options?: { expectedServerHostname?: string }): Socket;
    close(): Promise<void>;
  }
  export function connect(
    address: string | { hostname: string; port: number },
    options?: { secureTransport?: "off" | "on" | "starttls"; allowHalfOpen?: boolean },
  ): Socket;
}
