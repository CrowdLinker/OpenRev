/**
 * A small, dependency-free SMTP client (RFC 5321) for OpenRev's emails, for operators who send through their own mail
 * server instead of Resend.
 *
 * It speaks the protocol over a socket the runtime provides (`SmtpConnect`): readable and writable byte streams, plus
 * `startTls()` and `close()`. Cloudflare's `connect()` from `cloudflare:sockets` has this shape; on Node,
 * src/runtime/node-socket.ts builds one from node:net and node:tls. Everything here uses Web APIs only.
 *
 * Security:
 * - STARTTLS is used whenever the server offers it, and required before AUTH: credentials only ever travel over TLS
 *   (implicit TLS, or STARTTLS). Without credentials, a server that doesn't offer STARTTLS gets the message in plain
 *   text, which is meant for a relay on the same host or private network.
 * - Header values can't contain line breaks (no header injection), envelope addresses are checked strictly (no SMTP
 *   command injection), and the message only ever contains CRLF line endings (no "SMTP smuggling").
 * - Errors carry the server's reply code and text, never the password.
 */

export interface SmtpSocket {
  readonly readable: ReadableStream<Uint8Array>;
  readonly writable: WritableStream<Uint8Array>;
  /**
   * Upgrades the connection to TLS and returns the secure socket. The client releases its locks on the current streams
   * first and never uses them again (on Workers they stop working once the upgrade starts).
   */
  startTls(): SmtpSocket | Promise<SmtpSocket>;
  close(): void | Promise<void>;
}

export interface SmtpConnectOptions {
  host: string;
  port: number;
  /** Implicit TLS from the first byte (SMTPS, usually port 465). Otherwise plain TCP that `startTls()` can upgrade. */
  tls: boolean;
  /** Aborted when the overall timeout expires (a runtime whose connect can hang should stop then). */
  signal?: AbortSignal;
}

export type SmtpConnect = (options: SmtpConnectOptions) => SmtpSocket | Promise<SmtpSocket>;

export interface SmtpConfig {
  host: string;
  port: number;
  /** Implicit TLS (SMTPS). Otherwise STARTTLS whenever the server offers it, and always before AUTH. */
  secure: boolean;
  user?: string;
  password?: string;
}

export interface SmtpMessage {
  /** `Name <address>` or a bare address. */
  from: string;
  to: string[];
  subject: string;
  text?: string;
  html?: string;
  /** Extra headers, in plain ASCII. */
  headers?: Record<string, string>;
}

export interface SmtpSendOptions {
  /** Overall limit for the whole conversation, connection included. */
  timeoutMs?: number;
  /** Name sent with EHLO. Defaults to the sender's domain. */
  clientName?: string;
}

export class SmtpError extends Error {
  constructor(
    message: string,
    /** The server's reply code, when the error is a reply. */
    readonly code?: number,
  ) {
    super(message);
    this.name = "SmtpError";
  }
}

const CRLF = "\r\n";
const DEFAULT_TIMEOUT_MS = 30_000;
/** Longest reply accepted from the server, so a broken or hostile one can't fill memory. */
const MAX_REPLY_BYTES = 64 * 1024;
const encoder = new TextEncoder();

// ---------------------------------------------------------------------------
// Addresses
// ---------------------------------------------------------------------------

/** A plain ASCII address (dot-atom local part, hostname): nothing that could break out of `MAIL FROM:<…>`. */
const ADDRESS = /^[A-Za-z0-9!#$%&'*+/=?^_`{|}~-]+(?:\.[A-Za-z0-9!#$%&'*+/=?^_`{|}~-]+)*@[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?)*$/;

export function isSmtpAddress(address: string): boolean {
  return address.length <= 254 && ADDRESS.test(address);
}

/** Parses `Name <address>`, `"Name" <address>` or a bare address. Null when the address isn't usable. */
export function parseMailbox(input: string): { name: string | null; address: string } | null {
  if (/[\r\n\0]/.test(input)) return null;
  const s = input.trim();
  const angle = /^(.*?)\s*<([^<>]*)>$/.exec(s);
  const address = (angle ? angle[2] : s).trim();
  if (!isSmtpAddress(address)) return null;
  let name = angle ? angle[1].trim() : "";
  if (/^".*"$/.test(name)) name = name.slice(1, -1).replace(/\\(.)/g, "$1");
  return { name: name || null, address };
}

// ---------------------------------------------------------------------------
// Message
// ---------------------------------------------------------------------------

function base64(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(binary);
}

/** Base64 in lines of 76 characters. */
export function base64Lines(text: string): string {
  return (base64(encoder.encode(text)).match(/.{1,76}/g) ?? []).join(CRLF);
}

/** Quoted-printable (RFC 2045) of UTF-8 text: CRLF line breaks, encoded lines of at most 76 characters. */
export function quotedPrintable(text: string): string {
  const out: string[] = [];
  for (const line of text.replace(/\r\n?/g, "\n").split("\n")) {
    const bytes = encoder.encode(line);
    const tokens: string[] = [];
    bytes.forEach((b, i) => {
      const whitespace = b === 0x20 || b === 0x09;
      // Trailing whitespace is encoded so transports can't strip it; "=" and anything outside printable ASCII too.
      if (whitespace ? i === bytes.length - 1 : b < 33 || b > 126 || b === 61) tokens.push("=" + b.toString(16).toUpperCase().padStart(2, "0"));
      else tokens.push(String.fromCharCode(b));
    });
    // Some mail stores rewrite lines starting with "From ".
    if (line.startsWith("From ")) tokens[0] = "=46";
    let current = "";
    for (const token of tokens) {
      // 75 characters plus the soft line break "=" (an escape is never split).
      if (current.length + token.length > 75) {
        out.push(current + "=");
        current = "";
      }
      current += token;
    }
    out.push(current);
  }
  return out.join(CRLF);
}

/** Header text that must be encoded: anything but printable ASCII, or something that would read as an encoded word. */
function needsEncoding(text: string): boolean {
  return /[^\x20-\x7e]/.test(text) || text.includes("=?");
}

/**
 * RFC 2047 "B" encoded words for header text, folded onto continuation lines. Each word holds whole characters and at
 * most 39 bytes, so it stays at 64 characters and "Subject: " plus a word fits in 76.
 */
export function encodeWords(text: string): string {
  const words: string[] = [];
  let chunk = "";
  for (const char of text) {
    if (chunk && encoder.encode(chunk + char).length > 39) {
      words.push(chunk);
      chunk = "";
    }
    chunk += char;
  }
  if (chunk) words.push(chunk);
  return words.map((w) => `=?UTF-8?B?${base64(encoder.encode(w))}?=`).join(CRLF + " ");
}

function assertHeaderValue(value: string, what: string) {
  if (/[\r\n\0]/.test(value)) throw new SmtpError(`The email ${what} can't contain line breaks`);
}

function headerText(name: string, value: string): string {
  return needsEncoding(value) || name.length + 2 + value.length > 78 ? encodeWords(value) : value;
}

function formatMailbox(mailbox: { name: string | null; address: string }): string {
  const { name, address } = mailbox;
  if (!name) return address;
  // Encoded words are folded onto lines of their own, so a long name can't push the From line past the limit.
  if (needsEncoding(name) || "From: ".length + name.length + address.length + 3 > 78) return `${encodeWords(name)} <${address}>`;
  if (/[()<>[\]:;@\\,."]/.test(name)) return `"${name.replace(/(["\\])/g, "\\$1")}" <${address}>`;
  return `${name} <${address}>`;
}

function randomHex(bytes: number): string {
  return Array.from(crypto.getRandomValues(new Uint8Array(bytes)), (b) => b.toString(16).padStart(2, "0")).join("");
}

/** A header of the caller's own. Its value is sent as it is, since links can't be cut or encoded. */
function extraHeader(name: string, value: string): string {
  assertHeaderValue(value, "header");
  if (!/^[A-Za-z][A-Za-z-]*$/.test(name) || !/^[\x20-\x7e]*$/.test(value) || name.length + value.length > 990) throw new SmtpError(`The email header ${name} can't be sent`);
  return `${name}: ${value}`;
}

/** RFC 5322 date, e.g. "Sat, 28 Nov 2026 16:03:03 +0000". */
function formatDate(date: Date): string {
  return date.toUTCString().replace(/GMT$/, "+0000");
}

/**
 * Builds the message: headers (Date and Message-ID included), then multipart/alternative with a quoted-printable text
 * part and a base64 HTML part (or the single part given). Only CRLF line endings, no line over 998 characters.
 */
export function buildMessage(message: SmtpMessage, options: { date?: Date } = {}): string {
  assertHeaderValue(message.subject, "subject");
  assertHeaderValue(message.from, "sender");
  const from = parseMailbox(message.from);
  if (!from) throw new SmtpError(`Invalid sender address: ${message.from}`);
  for (const to of message.to) {
    assertHeaderValue(to, "recipient");
    if (!isSmtpAddress(to)) throw new SmtpError(`Invalid recipient address: ${to}`);
  }
  if (!message.to.length) throw new SmtpError("The email has no recipient");
  if (message.text === undefined && message.html === undefined) throw new SmtpError("The email has no content");

  const domain = from.address.split("@")[1];
  const headers = [
    `Date: ${formatDate(options.date ?? new Date())}`,
    `From: ${formatMailbox(from)}`,
    `To: ${message.to.join("," + CRLF + " ")}`,
    `Subject: ${headerText("Subject", message.subject)}`,
    `Message-ID: <${randomHex(16)}.${Date.now().toString(36)}@${domain}>`,
    ...Object.entries(message.headers ?? {}).map(([name, value]) => extraHeader(name, value)),
    "MIME-Version: 1.0",
  ];
  const textPart = (text: string) => ["Content-Type: text/plain; charset=utf-8", "Content-Transfer-Encoding: quoted-printable", "", quotedPrintable(text)];
  const htmlPart = (html: string) => ["Content-Type: text/html; charset=utf-8", "Content-Transfer-Encoding: base64", "", base64Lines(html)];

  let lines: string[];
  if (message.text !== undefined && message.html !== undefined) {
    const boundary = `openrev-${randomHex(12)}`;
    lines = [
      ...headers,
      `Content-Type: multipart/alternative; boundary="${boundary}"`,
      "",
      `--${boundary}`,
      ...textPart(message.text),
      `--${boundary}`,
      ...htmlPart(message.html),
      `--${boundary}--`,
    ];
  } else {
    lines = [...headers, ...(message.html !== undefined ? htmlPart(message.html) : textPart(message.text!))];
  }
  return lines.join(CRLF) + CRLF;
}

/** Escapes lines that start with "." (RFC 5321 §4.5.2) and adds the end-of-data marker. */
export function dotStuff(data: string): string {
  // The message must only contain CRLF line endings: a bare CR or LF could end the data early on some servers.
  if (/\r(?!\n)|(?<!\r)\n/.test(data)) throw new SmtpError("The email contains a bare CR or LF");
  const body = data.replace(/(^|\r\n)\./g, "$1..");
  return body + (body.endsWith(CRLF) ? "" : CRLF) + "." + CRLF;
}

// ---------------------------------------------------------------------------
// Protocol
// ---------------------------------------------------------------------------

interface Reply {
  code: number;
  lines: string[];
}

// Whole: sendSmtp hides the password, then shortens the message, so a cut can't leave part of the password behind.
const describe = (reply: Reply) => `${reply.code} ${reply.lines.join(" ").trim()}`;

class Connection {
  private reader: ReadableStreamDefaultReader<Uint8Array>;
  private writer: WritableStreamDefaultWriter<Uint8Array>;
  private buffer = "";
  private decoder = new TextDecoder();

  constructor(
    public socket: SmtpSocket,
    private readonly deadline: Promise<never>,
  ) {
    this.reader = socket.readable.getReader();
    this.writer = socket.writable.getWriter();
  }

  private async line(): Promise<string> {
    for (;;) {
      const end = this.buffer.indexOf("\n");
      if (end >= 0) {
        const line = this.buffer.slice(0, end).replace(/\r$/, "");
        this.buffer = this.buffer.slice(end + 1);
        return line;
      }
      if (this.buffer.length > MAX_REPLY_BYTES) throw new SmtpError("The SMTP server sent a reply that is too long");
      const { value, done } = await Promise.race([this.reader.read(), this.deadline]);
      if (done) throw new SmtpError("The SMTP server closed the connection");
      this.buffer += this.decoder.decode(value, { stream: true });
    }
  }

  /** Reads one reply, joining multi-line replies ("250-…" lines up to the "250 …" one). */
  async reply(): Promise<Reply> {
    const lines: string[] = [];
    let size = 0;
    for (;;) {
      const line = await this.line();
      size += line.length;
      if (size > MAX_REPLY_BYTES) throw new SmtpError("The SMTP server sent a reply that is too long");
      const m = /^(\d{3})(?:([ -])(.*))?$/.exec(line);
      if (!m) throw new SmtpError(`Unexpected reply from the SMTP server: ${line}`);
      lines.push(m[3] ?? "");
      if (m[2] !== "-") return { code: Number(m[1]), lines };
    }
  }

  async write(data: string) {
    await Promise.race([this.writer.write(encoder.encode(data)), this.deadline]);
  }

  async command(line: string): Promise<Reply> {
    await this.write(line + CRLF);
    return this.reply();
  }

  /** Sends a command and checks the reply code; `what` names the step in the error. */
  async expect(line: string, codes: number[], what: string): Promise<Reply> {
    const reply = await this.command(line);
    if (!codes.includes(reply.code)) throw new SmtpError(`The SMTP server refused ${what}: ${describe(reply)}`, reply.code);
    return reply;
  }

  /** STARTTLS (after its 220): releases the plain streams, then continues on the secure socket. */
  async upgrade() {
    // Anything the server sent after its 220 arrived before TLS, so it can't be trusted (RFC 3207).
    if (this.buffer.length) throw new SmtpError("The SMTP server sent unexpected data before the TLS handshake");
    this.reader.releaseLock();
    this.writer.releaseLock();
    this.socket = await Promise.race([Promise.resolve(this.socket.startTls()), this.deadline]);
    this.reader = this.socket.readable.getReader();
    this.writer = this.socket.writable.getWriter();
    this.decoder = new TextDecoder();
  }
}

/** EHLO extensions by keyword (upper-case), with their parameters. */
function extensions(reply: Reply): Map<string, string> {
  const map = new Map<string, string>();
  // The first line is the server's name and greeting.
  for (const line of reply.lines.slice(1)) {
    const m = /^([A-Za-z0-9][A-Za-z0-9-]*)(?:[ =](.*))?$/.exec(line.trim());
    if (!m) continue;
    const key = m[1].toUpperCase();
    // Old servers also announce "AUTH=LOGIN PLAIN".
    map.set(key, [map.get(key), m[2] ?? ""].filter(Boolean).join(" "));
  }
  return map;
}

function authMechanisms(ext: Map<string, string>): Set<string> {
  return new Set((ext.get("AUTH") ?? "").toUpperCase().split(/\s+/).filter(Boolean));
}

function b64(text: string): string {
  return base64(encoder.encode(text));
}

/**
 * Sends `message` through the SMTP server in `config`, over a socket from `connect`. Resolves once the server accepted
 * it for delivery; rejects with an `SmtpError` (with the server's reply code and text, never the password) otherwise.
 */
export async function sendSmtp(connect: SmtpConnect, config: SmtpConfig, message: SmtpMessage, options: SmtpSendOptions = {}): Promise<void> {
  const from = parseMailbox(message.from);
  if (!from) throw new SmtpError(`Invalid sender address: ${message.from}`);
  const data = dotStuff(buildMessage(message));
  const clientName = options.clientName ?? from.address.split("@")[1];
  if (!/^[A-Za-z0-9.-]+$|^\[[0-9A-Fa-f:.]+\]$|^\[IPv6:[0-9A-Fa-f:.]+\]$/.test(clientName)) throw new SmtpError(`Invalid EHLO name: ${clientName}`);
  const { user, password } = config;
  if (!!user !== !!password) throw new SmtpError("Set both the SMTP user and password, or neither");

  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const abort = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      const err = new SmtpError(`The SMTP server ${config.host}:${config.port} didn't answer within ${Math.ceil(timeoutMs / 1000)} seconds`);
      abort.abort(err);
      reject(err);
    }, timeoutMs);
  });
  deadline.catch(() => {});

  // Defence in depth: whatever a server echoes back, the password never ends up in an error message.
  const secrets = password ? [b64(`\0${user}\0${password}`), b64(password), password] : [];
  const redact = (text: string) => secrets.reduce((t, s) => t.split(s).join("[hidden]"), text);
  const clip = (text: string) => (text.length > 600 ? `${text.slice(0, 600)}…` : text);

  let conn: Connection | null = null;
  let socket: SmtpSocket | null = null;
  try {
    socket = await Promise.race([Promise.resolve(connect({ host: config.host, port: config.port, tls: config.secure, signal: abort.signal })), deadline]);
    conn = new Connection(socket, deadline);
    const greeting = await conn.reply();
    if (greeting.code !== 220) throw new SmtpError(`The SMTP server refused the connection: ${describe(greeting)}`, greeting.code);

    const hello = await conn.command(`EHLO ${clientName}`);
    let ext: Map<string, string>;
    if (hello.code === 250) ext = extensions(hello);
    else if ((hello.code === 500 || hello.code === 502) && !user) {
      // A basic relay that doesn't know EHLO (RFC 5321 4.1.1.1): HELO is enough for a send without a login. Without
      // EHLO there's no STARTTLS or AUTH, so this is never used to send a password.
      await conn.expect(`HELO ${clientName}`, [250], "HELO");
      ext = new Map();
    } else throw new SmtpError(`The SMTP server refused EHLO: ${describe(hello)}`, hello.code);
    if (!config.secure) {
      if (ext.has("STARTTLS")) {
        await conn.expect("STARTTLS", [220], "STARTTLS");
        await conn.upgrade();
        // Forget what the server said in plain text: ask again over TLS (RFC 3207).
        ext = extensions(await conn.expect(`EHLO ${clientName}`, [250], "EHLO"));
      } else if (user) {
        throw new SmtpError(
          `The SMTP server ${config.host}:${config.port} doesn't offer STARTTLS, so OpenRev won't send the password over an unencrypted connection. Use a port with TLS (465 with SMTP_SECURE=true, or 587 with STARTTLS).`,
        );
      }
    }

    if (user && password) {
      const mechanisms = authMechanisms(ext);
      const login = async () => {
        await conn!.expect("AUTH LOGIN", [334], "AUTH LOGIN");
        await conn!.expect(b64(user), [334], "the SMTP user (AUTH LOGIN)");
        await conn!.expect(b64(password), [235], "the login (AUTH LOGIN)");
      };
      if (mechanisms.has("PLAIN")) {
        // The initial response goes on the AUTH line only when that fits SMTP's 512-octet limit (RFC 4954);
        // otherwise it's sent after the server's 334.
        const response = b64(`\0${user}\0${password}`);
        const inline = `AUTH PLAIN ${response}`.length + 2 <= 512;
        let reply = await conn.command(inline ? `AUTH PLAIN ${response}` : "AUTH PLAIN");
        if (!inline && reply.code === 334) reply = await conn.command(response);
        // 504: the server doesn't actually take PLAIN. Bad credentials (535) aren't retried with LOGIN.
        if (reply.code === 504 && mechanisms.has("LOGIN")) await login();
        else if (reply.code !== 235) throw new SmtpError(`The SMTP server refused the login (AUTH PLAIN): ${describe(reply)}`, reply.code);
      } else if (mechanisms.has("LOGIN")) {
        await login();
      } else {
        throw new SmtpError(`The SMTP server ${config.host}:${config.port} doesn't offer AUTH PLAIN or LOGIN${mechanisms.size ? ` (it offers ${[...mechanisms].join(", ")})` : ""}`);
      }
    }

    await conn.expect(`MAIL FROM:<${from.address}>`, [250], `the sender <${from.address}>`);
    for (const to of message.to) await conn.expect(`RCPT TO:<${to}>`, [250, 251], `the recipient <${to}>`);
    await conn.expect("DATA", [354], "DATA");
    await conn.write(data);
    const accepted = await conn.reply();
    if (accepted.code !== 250) throw new SmtpError(`The SMTP server refused the message: ${describe(accepted)}`, accepted.code);

    // The message is accepted: QUIT is a courtesy, so its answer (or lack of one, for a second) doesn't matter.
    let quitTimer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([conn.command("QUIT"), new Promise((resolve) => (quitTimer = setTimeout(resolve, 1000)))]).catch(() => {});
    clearTimeout(quitTimer);
  } catch (err) {
    const e = err as Error;
    if (e instanceof SmtpError) throw new SmtpError(clip(redact(e.message)), e.code);
    throw new SmtpError(clip(redact(`SMTP connection to ${config.host}:${config.port} failed: ${e?.message ?? String(err)}`)));
  } finally {
    clearTimeout(timer);
    const current = conn?.socket ?? socket;
    // Not awaited: on Workers, close() waits for a connection that may never open, which would outlast the deadline.
    if (current) {
      try {
        void Promise.resolve(current.close()).catch(() => {});
      } catch {
        // Closing is best effort.
      }
    }
  }
}
