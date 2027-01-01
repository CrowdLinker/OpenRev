import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer, type AddressInfo, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createSecureContext, createServer as createTlsServer, TLSSocket } from "node:tls";
import { afterEach, describe, expect, it } from "vitest";
import { connectNodeSocket, nodeSocketFactory } from "../src/runtime/node-socket";
import { createApp } from "../src/server/app";
import type { Runtime } from "../src/server/context";
import { buildMessage, dotStuff, encodeWords, parseMailbox, quotedPrintable, sendSmtp, SmtpError, type SmtpConnect, type SmtpSocket } from "../src/server/lib/smtp";
import { emailEnabled, emailTransport, sendEmail, smtpConfigFromEnv, smtpProblem } from "../src/server/services/email";
import { testRuntime } from "./helpers";

// ---------------------------------------------------------------------------
// A throwaway self-signed certificate for localhost, made at test time (never committed). TLS cases are skipped when
// openssl isn't available.
// ---------------------------------------------------------------------------

function makeCertificate(): { key: string; cert: string } | null {
  const dir = mkdtempSync(join(tmpdir(), "openrev-smtp-"));
  try {
    const key = join(dir, "key.pem");
    const cert = join(dir, "cert.pem");
    execFileSync(
      "openssl",
      ["req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes", "-keyout", key, "-out", cert, "-days", "1", "-subj", "/CN=localhost", "-addext", "subjectAltName=DNS:localhost,IP:127.0.0.1"],
      { stdio: "ignore" },
    );
    return { key: readFileSync(key, "utf8"), cert: readFileSync(cert, "utf8") };
  } catch {
    return null;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
const certificate = makeCertificate();

// ---------------------------------------------------------------------------
// A fake SMTP server: enough of RFC 5321 to check what the client sends.
// ---------------------------------------------------------------------------

interface FakeOptions {
  /** Offer STARTTLS (needs the certificate). */
  starttls?: boolean;
  /** Implicit TLS from the first byte (SMTPS). */
  implicitTls?: boolean;
  /** Offer AUTH with these mechanisms (also before TLS, like a misconfigured server would). */
  auth?: { mechanisms: string[]; user: string; password: string; failure?: string; advertise?: string[] };
  /** A reply to RCPT TO for some recipients (e.g. "550 5.1.1 No such user"). */
  rejectRecipient?: (address: string) => string | null;
  /** Never send the greeting. */
  silent?: boolean;
  /** Replaces the STARTTLS reply (and then doesn't start TLS). */
  startTlsReply?: string;
  /** Answer EHLO with 502, like an old relay that only knows HELO. */
  noEhlo?: boolean;
}

interface Session {
  commands: string[];
  /** Commands with whether the connection was encrypted then. */
  log: { line: string; secure: boolean }[];
  from?: string;
  to: string[];
  /** DATA as sent on the wire (dot-stuffed), and as stored (unstuffed). */
  raw: string[];
  data?: string;
  authenticated: boolean;
}

/** A socket that answers each command from a script, every reply in one chunk (so TCP can't split them). */
function scripted(replies: Record<string, string>): SmtpConnect {
  return () => {
    const enc = new TextEncoder();
    let out!: ReadableStreamDefaultController<Uint8Array>;
    return {
      readable: new ReadableStream<Uint8Array>({
        start(c) {
          out = c;
          c.enqueue(enc.encode("220 fake.test ESMTP\r\n"));
        },
      }),
      writable: new WritableStream<Uint8Array>({
        write(chunk) {
          const line = new TextDecoder().decode(chunk);
          const reply = Object.entries(replies).find(([command]) => line.startsWith(command))?.[1];
          if (reply) out.enqueue(enc.encode(reply));
        },
      }),
      close() {},
      async startTls(): Promise<SmtpSocket> {
        throw new Error("TLS must not start");
      },
    };
  };
}

async function fakeSmtp(options: FakeOptions = {}) {
  const sessions: Session[] = [];
  const context = certificate ? createSecureContext(certificate) : null;

  function serve(plain: Socket, startsSecure: boolean) {
    const session: Session = { commands: [], log: [], to: [], raw: [], authenticated: false };
    sessions.push(session);
    let socket: Socket = plain;
    let secure = startsSecure;
    let buffer = "";
    let mode: "command" | "data" | "login-user" | "login-password" | "plain-response" = "command";
    let loginUser = "";
    const send = (...lines: string[]) => socket.write(lines.map((l) => l + "\r\n").join(""));
    const onData = (chunk: Buffer) => {
      buffer += chunk.toString("latin1");
      let end: number;
      while ((end = buffer.indexOf("\r\n")) >= 0) {
        const line = buffer.slice(0, end);
        buffer = buffer.slice(end + 2);
        handle(line);
      }
    };
    const checkLogin = (user: string, password: string) => {
      const ok = !options.auth?.failure && user === options.auth?.user && password === options.auth?.password;
      session.authenticated = ok;
      send(ok ? "235 2.7.0 Authentication successful" : (options.auth?.failure ?? "535 5.7.8 Authentication credentials invalid"));
    };
    const handle = (line: string) => {
      if (mode === "data") {
        session.raw.push(line);
        if (line === ".") {
          session.data = session.raw
            .slice(0, -1)
            .map((l) => (l.startsWith(".") ? l.slice(1) : l))
            .join("\r\n");
          mode = "command";
          send("250 2.0.0 Ok: queued");
        }
        return;
      }
      session.log.push({ line, secure });
      if (mode === "login-user") {
        loginUser = Buffer.from(line, "base64").toString();
        mode = "login-password";
        return send("334 UGFzc3dvcmQ6");
      }
      if (mode === "login-password") {
        mode = "command";
        return checkLogin(loginUser, Buffer.from(line, "base64").toString());
      }
      if (mode === "plain-response") {
        mode = "command";
        const [, user, password] = Buffer.from(line, "base64").toString().split("\0");
        return checkLogin(user, password);
      }
      session.commands.push(line);
      const [verb, ...rest] = line.split(" ");
      const arg = rest.join(" ");
      switch (verb.toUpperCase()) {
        case "EHLO":
          if (options.noEhlo) return send("502 5.5.2 Command not recognized");
          return send(
            "250-fake.test greets you",
            ...(options.starttls && !secure ? ["250-STARTTLS"] : []),
            ...(options.auth ? [`250-AUTH ${(options.auth.advertise ?? options.auth.mechanisms).join(" ")}`] : []),
            "250 8BITMIME",
          );
        case "HELO":
          return send("250 fake.test");
        case "STARTTLS": {
          if (options.startTlsReply) return socket.write(options.startTlsReply);
          send("220 2.0.0 Ready to start TLS");
          socket.off("data", onData);
          const tls = new TLSSocket(socket, { isServer: true, secureContext: context! });
          tls.on("error", () => {});
          tls.on("data", onData);
          socket = tls;
          secure = true;
          return;
        }
        case "AUTH": {
          const [mechanism, initial] = arg.split(" ");
          if (!options.auth?.mechanisms.includes(mechanism)) return send("504 5.5.4 Unrecognized authentication type");
          if (mechanism === "LOGIN") {
            mode = "login-user";
            return send("334 VXNlcm5hbWU6");
          }
          if (initial === undefined) {
            mode = "plain-response";
            return send("334 ");
          }
          const [, user, password] = Buffer.from(initial ?? "", "base64").toString().split("\0");
          return checkLogin(user, password);
        }
        case "MAIL":
          if (options.auth && !session.authenticated) return send("530 5.7.0 Authentication required");
          session.from = /<(.*)>/.exec(arg)?.[1];
          return send("250 2.1.0 Ok");
        case "RCPT": {
          const address = /<(.*)>/.exec(arg)![1];
          const rejection = options.rejectRecipient?.(address);
          if (rejection) return send(rejection);
          session.to.push(address);
          return send("250 2.1.5 Ok");
        }
        case "DATA":
          mode = "data";
          return send("354 End data with <CR><LF>.<CR><LF>");
        case "QUIT":
          send("221 2.0.0 Bye");
          return socket.end();
        default:
          return send("502 5.5.2 Command not recognized");
      }
    };
    socket.on("data", onData);
    socket.on("error", () => {});
    if (!options.silent) send("220 fake.test ESMTP");
  }

  const server: Server = options.implicitTls ? createTlsServer({ ...certificate! }, (s) => serve(s, true)) : createServer((s) => serve(s, false));
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  servers.push(server);
  return { port, sessions };
}

const servers: Server[] = [];
afterEach(async () => {
  for (const s of servers.splice(0)) await new Promise((resolve) => s.close(resolve));
});

/** Decodes a quoted-printable body. */
function decodeQuotedPrintable(text: string): string {
  const bytes = text.replace(/=\r\n/g, "").replace(/=([0-9A-F]{2})/g, (_, h) => String.fromCharCode(parseInt(h, 16)));
  return Buffer.from(bytes, "latin1").toString("utf8");
}

/** The decoded text and HTML parts of a multipart/alternative message, and its headers. */
function parseMessage(data: string) {
  const [head, ...rest] = data.split("\r\n\r\n");
  const body = rest.join("\r\n\r\n");
  const headers = head.replace(/\r\n /g, " ");
  const boundary = /boundary="([^"]+)"/.exec(headers)![1];
  const parts = body.split(`--${boundary}`).slice(1, -1);
  const part = (type: string) => {
    const p = parts.find((x) => x.includes(`Content-Type: ${type}`))!;
    const content = p.split("\r\n\r\n").slice(1).join("\r\n\r\n").replace(/\r\n$/, "");
    return p.includes("quoted-printable") ? decodeQuotedPrintable(content) : Buffer.from(content.replace(/\r\n/g, ""), "base64").toString("utf8");
  };
  return { headers, text: part("text/plain"), html: part("text/html") };
}

/** Decodes RFC 2047 "B" encoded words. */
function decodeWords(header: string): string {
  return header.replace(/=\?UTF-8\?B\?([^?]*)\?=\s*/g, (_, b64) => Buffer.from(b64, "base64").toString("utf8")).trim();
}

const message = {
  from: "OpenRev <noreply@openrev.test>",
  to: ["alice@example.com", "bob@example.com"],
  subject: "Hello",
  text: "First line\n.hidden line\n..two dots\nlast",
  html: "<p>Hello</p>",
};

// ---------------------------------------------------------------------------

describe("SMTP message", () => {
  it("builds multipart/alternative with Date and Message-ID, CRLF only and short lines", () => {
    const long = "A long line with = signs, trailing spaces and ünïcödé that must wrap. ".repeat(4) + "end  ";
    const data = buildMessage({ ...message, subject: "Bienvenue à l’équipe ✨ — une invitation pour rejoindre le tableau de bord", text: long, html: `<p>${long}</p>` });
    expect(data).not.toMatch(/\r(?!\n)|(?<!\r)\n/);
    for (const line of data.split("\r\n")) expect(line.length, line).toBeLessThanOrEqual(76 + 9);
    const { headers, text, html } = parseMessage(data);
    expect(headers).toMatch(/^Date: \w{3}, \d{2} \w{3} \d{4} \d{2}:\d{2}:\d{2} \+0000$/m);
    expect(headers).toMatch(/^Message-ID: <[0-9a-z.]+@openrev\.test>$/m);
    expect(headers).toContain("MIME-Version: 1.0");
    expect(headers).toContain("From: OpenRev <noreply@openrev.test>");
    expect(headers).toContain("To: alice@example.com, bob@example.com");
    expect(decodeWords(/^Subject: (.*)$/m.exec(headers)![1])).toBe("Bienvenue à l’équipe ✨ — une invitation pour rejoindre le tableau de bord");
    expect(text).toBe(long.replace(/\n/g, "\r\n"));
    expect(html).toBe(`<p>${long}</p>`);
    // Body lines (QP and base64) are at most 76 characters.
    const body = data.split("\r\n\r\n").slice(1).join("\r\n\r\n");
    for (const line of body.split("\r\n")) expect(line.length, line).toBeLessThanOrEqual(76);
  });

  it("encodes quoted-printable and RFC 2047 words correctly", () => {
    expect(quotedPrintable("a=b \nFrom here\n\ttab\t")).toBe("a=3Db=20\r\n=46rom here\r\n\ttab=09");
    expect(quotedPrintable("é")).toBe("=C3=A9");
    // An escape is never split by a soft line break.
    for (const line of quotedPrintable("é".repeat(100)).split("\r\n")) expect(line).toMatch(/^(=[0-9A-F]{2})+=?$/);
    const words = encodeWords("日本語のテキスト".repeat(5));
    for (const w of words.split("\r\n ")) expect(w.length).toBeLessThanOrEqual(75);
    expect(decodeWords(words.replace(/\r\n /g, " "))).toBe("日本語のテキスト".repeat(5));
  });

  it("refuses header injection and unusable addresses", () => {
    expect(() => buildMessage({ ...message, subject: "Hi\r\nBcc: victim@example.com" })).toThrow(/line breaks/);
    expect(() => buildMessage({ ...message, subject: "Hi\nBcc: victim@example.com" })).toThrow(/line breaks/);
    expect(() => buildMessage({ ...message, to: ["alice@example.com\r\nRCPT TO:<victim@example.com>"] })).toThrow(SmtpError);
    expect(() => buildMessage({ ...message, to: ["alice@example.com>"] })).toThrow(/Invalid recipient/);
    expect(() => buildMessage({ ...message, from: "OpenRev <a@b.test>\r\nBcc: x@y.test" })).toThrow(SmtpError);
    expect(() => buildMessage({ ...message, to: [] })).toThrow(/no recipient/);
  });

  it("dot-stuffs lines that start with a dot and ends the data", () => {
    expect(dotStuff(".a\r\nb\r\n.\r\n..c\r\n")).toBe("..a\r\nb\r\n..\r\n...c\r\n.\r\n");
    expect(() => dotStuff("a\n.\r\n")).toThrow(/bare/);
  });

  it("parses sender mailboxes", () => {
    expect(parseMailbox("OpenRev <analytics@example.com>")).toEqual({ name: "OpenRev", address: "analytics@example.com" });
    expect(parseMailbox('"Rev, Open" <analytics@example.com>')).toEqual({ name: "Rev, Open", address: "analytics@example.com" });
    expect(parseMailbox("analytics@example.com")).toEqual({ name: null, address: "analytics@example.com" });
    expect(parseMailbox("OpenRev")).toBeNull();
    expect(parseMailbox("x <a@b.test>\nBcc: y")).toBeNull();
    expect(buildMessage({ ...message, from: '"Rev, Open" <a@b.test>' })).toContain('From: "Rev, Open" <a@b.test>');
    expect(decodeWords(/^From: (.*) <a@b\.test>$/m.exec(buildMessage({ ...message, from: "Équipe <a@b.test>" }))![1])).toBe("Équipe");
    // Dot-atom local parts: no empty atom before, between or after dots.
    expect(parseMailbox("a.b@example.com")).toEqual({ name: null, address: "a.b@example.com" });
    for (const bad of ["a..b@example.com", ".a@example.com", "a.@example.com"]) expect(parseMailbox(bad)).toBeNull();
  });

  it("folds a long sender name", () => {
    const name = "N".repeat(990);
    const data = buildMessage({ ...message, from: `${name} <a@b.test>` });
    for (const line of data.split("\r\n")) expect(line.length).toBeLessThanOrEqual(998);
    const from = /^From: (.*(?:\r\n .*)*)$/m.exec(data)![1].replace(/\r\n /g, " ");
    expect(decodeWords(from.replace(/ <a@b\.test>$/, ""))).toBe(name);
  });
});

describe("SMTP client", () => {
  it("delivers to several recipients over a plain connection without AUTH, dot-stuffing the data", async () => {
    const { port, sessions } = await fakeSmtp();
    await sendSmtp(connectNodeSocket, { host: "127.0.0.1", port, secure: false }, message);
    const [s] = sessions;
    expect(s.commands).toEqual(["EHLO openrev.test", "MAIL FROM:<noreply@openrev.test>", "RCPT TO:<alice@example.com>", "RCPT TO:<bob@example.com>", "DATA", "QUIT"]);
    expect(s.from).toBe("noreply@openrev.test");
    expect(s.to).toEqual(["alice@example.com", "bob@example.com"]);
    // On the wire, lines starting with "." were doubled; the server got the text back.
    expect(s.raw).toContain("..hidden line");
    expect(s.raw).toContain("...two dots");
    expect(parseMessage(s.data!).text).toBe("First line\r\n.hidden line\r\n..two dots\r\nlast");
  });

  it("reports the server's reply code and text", async () => {
    const { port, sessions } = await fakeSmtp({ rejectRecipient: (a) => (a === "bob@example.com" ? "550 5.1.1 <bob@example.com>: Recipient address rejected" : null) });
    const err = await sendSmtp(connectNodeSocket, { host: "127.0.0.1", port, secure: false }, message).catch((e) => e);
    expect(err).toBeInstanceOf(SmtpError);
    expect(err.code).toBe(550);
    expect(err.message).toContain("refused the recipient <bob@example.com>: 550 5.1.1 <bob@example.com>: Recipient address rejected");
    expect(sessions[0].commands).not.toContain("DATA");
  });

  it("never sends credentials without TLS", async () => {
    const { port, sessions } = await fakeSmtp({ auth: { mechanisms: ["PLAIN", "LOGIN"], user: "mailer", password: "s3cret-pass" } });
    const err = await sendSmtp(connectNodeSocket, { host: "127.0.0.1", port, secure: false, user: "mailer", password: "s3cret-pass" }, message).catch((e) => e);
    expect(err.message).toMatch(/doesn't offer STARTTLS/);
    expect(err.message).not.toContain("s3cret-pass");
    expect(sessions[0].commands.some((c) => c.startsWith("AUTH"))).toBe(false);
  });

  it("gives up after the timeout", async () => {
    const { port } = await fakeSmtp({ silent: true });
    const started = Date.now();
    await expect(sendSmtp(connectNodeSocket, { host: "127.0.0.1", port, secure: false }, message, { timeoutMs: 300 })).rejects.toThrow(/didn't answer within/);
    expect(Date.now() - started).toBeLessThan(5000);
  });

  it("reports a refused connection", async () => {
    const { port } = await fakeSmtp();
    for (const s of servers.splice(0)) await new Promise((resolve) => s.close(resolve));
    await expect(sendSmtp(connectNodeSocket, { host: "127.0.0.1", port, secure: false }, message)).rejects.toThrow(/SMTP connection to 127\.0\.0\.1:\d+ failed/);
  });

  it("refuses replies injected before the TLS handshake", async () => {
    // Both lines arrive in one read, so the test checks the client's buffer, not how TCP happened to split the bytes.
    const connect = scripted({ EHLO: "250-fake.test\r\n250 STARTTLS\r\n", STARTTLS: "220 2.0.0 Ready to start TLS\r\n250 injected\r\n" });
    await expect(sendSmtp(connect, { host: "smtp.example.com", port: 587, secure: false }, message)).rejects.toThrow(/unexpected data before the TLS handshake/);
  });

  it("says HELO to a relay that doesn't know EHLO, but never to log in", async () => {
    const { port, sessions } = await fakeSmtp({ noEhlo: true });
    await sendSmtp(connectNodeSocket, { host: "127.0.0.1", port, secure: false }, message);
    expect(sessions[0].commands.slice(0, 3)).toEqual(["EHLO openrev.test", "HELO openrev.test", "MAIL FROM:<noreply@openrev.test>"]);
    expect(sessions[0].to).toHaveLength(2);
    const withLogin = await fakeSmtp({ noEhlo: true });
    const err = await sendSmtp(connectNodeSocket, { host: "127.0.0.1", port: withLogin.port, secure: false, user: "mailer", password: "s3cret-pass" }, message).catch((e) => e);
    expect(err.message).toMatch(/refused EHLO: 502/);
    expect(withLogin.sessions[0].commands).toEqual(["EHLO openrev.test"]);
  });

  describe.skipIf(!certificate)("with TLS", () => {
    const trusting = () => nodeSocketFactory({ ca: certificate!.cert });
    const auth = { user: "mailer", password: "s3cret-pass" };

    /** Checks the socket contract Workers need: streams unlocked before startTls(), and the new socket used after. */
    function contract(connect: SmtpConnect) {
      const upgrades: boolean[] = [];
      const track = (socket: SmtpSocket): SmtpSocket => ({
        readable: socket.readable,
        writable: socket.writable,
        close: () => socket.close(),
        async startTls() {
          upgrades.push(!socket.readable.locked && !socket.writable.locked);
          return track(await socket.startTls());
        },
      });
      return { upgrades, connect: (async (o) => track(await connect(o))) as SmtpConnect };
    }

    it("upgrades with STARTTLS, says EHLO again, then logs in with AUTH PLAIN", async () => {
      const { port, sessions } = await fakeSmtp({ starttls: true, auth: { mechanisms: ["PLAIN", "LOGIN"], ...auth } });
      const checked = contract(trusting());
      await sendSmtp(checked.connect, { host: "127.0.0.1", port, secure: false, ...auth }, message);
      expect(checked.upgrades).toEqual([true]);
      const [s] = sessions;
      expect(s.commands.slice(0, 4)).toEqual(["EHLO openrev.test", "STARTTLS", "EHLO openrev.test", `AUTH PLAIN ${Buffer.from("\0mailer\0s3cret-pass").toString("base64")}`]);
      // Everything from AUTH on went over TLS.
      const authAt = s.log.findIndex((l) => l.line.startsWith("AUTH"));
      expect(s.log.slice(authAt).every((l) => l.secure)).toBe(true);
      expect(s.to).toEqual(["alice@example.com", "bob@example.com"]);
      expect(parseMessage(s.data!).html).toBe("<p>Hello</p>");
    });

    it("falls back to AUTH LOGIN", async () => {
      const { port, sessions } = await fakeSmtp({ starttls: true, auth: { mechanisms: ["LOGIN"], ...auth } });
      await sendSmtp(trusting(), { host: "127.0.0.1", port, secure: false, ...auth }, message);
      expect(sessions[0].commands).toContain("AUTH LOGIN");
      expect(sessions[0].authenticated).toBe(true);
    });

    it("falls back to AUTH LOGIN when the server turns PLAIN down", async () => {
      const { port, sessions } = await fakeSmtp({ starttls: true, auth: { advertise: ["PLAIN", "LOGIN"], mechanisms: ["LOGIN"], ...auth } });
      await sendSmtp(trusting(), { host: "127.0.0.1", port, secure: false, ...auth }, message);
      expect(sessions[0].commands.filter((c) => c.startsWith("AUTH")).map((c) => c.split(" ").slice(0, 2).join(" "))).toEqual(["AUTH PLAIN", "AUTH LOGIN"]);
      expect(sessions[0].authenticated).toBe(true);
    });

    it("never shows the password in errors, even when the server repeats it", async () => {
      const { port } = await fakeSmtp({ starttls: true, auth: { mechanisms: ["PLAIN"], ...auth, failure: "535 5.7.8 Wrong password s3cret-pass for mailer" } });
      const err = await sendSmtp(trusting(), { host: "127.0.0.1", port, secure: false, ...auth }, message).catch((e) => e);
      expect(err.code).toBe(535);
      expect(err.message).toContain("refused the login (AUTH PLAIN): 535 5.7.8 Wrong password [hidden] for mailer");
      expect(err.message).not.toContain("s3cret-pass");
    });

    it("sends a long AUTH PLAIN response after the server's 334", async () => {
      const long = { user: "mailer", password: "p".repeat(400) };
      const { port, sessions } = await fakeSmtp({ starttls: true, auth: { mechanisms: ["PLAIN"], ...long } });
      await sendSmtp(trusting(), { host: "127.0.0.1", port, secure: false, ...long }, message);
      const authLines = sessions[0].commands.filter((c) => c.startsWith("AUTH"));
      expect(authLines).toEqual(["AUTH PLAIN"]);
      expect(sessions[0].authenticated).toBe(true);
    });

    it("hides the password before shortening a long error", async () => {
      // The password sits where the old 500-character cut fell, so cutting first would have left part of it.
      const failure = `535 5.7.8 ${"x".repeat(484)} s3cret-pass was wrong ${"y".repeat(200)}`;
      const { port } = await fakeSmtp({ starttls: true, auth: { mechanisms: ["PLAIN"], ...auth, failure } });
      const err = await sendSmtp(trusting(), { host: "127.0.0.1", port, secure: false, ...auth }, message).catch((e) => e);
      expect(err.message).toContain("[hidden] was wrong");
      expect(err.message).not.toContain("s3cre");
      expect(err.message.length).toBeLessThanOrEqual(601);
    });

    it("connects with implicit TLS (port 465 style)", async () => {
      const { port, sessions } = await fakeSmtp({ implicitTls: true, auth: { mechanisms: ["PLAIN"], ...auth } });
      await sendSmtp(trusting(), { host: "127.0.0.1", port, secure: true, ...auth }, message);
      expect(sessions[0].commands[0]).toBe("EHLO openrev.test");
      expect(sessions[0].commands).not.toContain("STARTTLS");
      expect(sessions[0].log.every((l) => l.secure)).toBe(true);
      expect(sessions[0].to).toHaveLength(2);
    });

    it("verifies the server's certificate", async () => {
      const implicit = await fakeSmtp({ implicitTls: true });
      await expect(sendSmtp(connectNodeSocket, { host: "127.0.0.1", port: implicit.port, secure: true }, message)).rejects.toThrow(/certificate/i);
      const starttls = await fakeSmtp({ starttls: true });
      await expect(sendSmtp(connectNodeSocket, { host: "127.0.0.1", port: starttls.port, secure: false }, message)).rejects.toThrow(/certificate/i);
      expect(starttls.sessions[0].commands).not.toContain("DATA");
    });
  });
});

describe("email settings", () => {
  it("reads SMTP settings from the environment", () => {
    expect(smtpConfigFromEnv({})).toBeUndefined();
    expect(smtpConfigFromEnv({ SMTP_HOST: "smtp.example.com" })).toEqual({ host: "smtp.example.com", port: 587, secure: false, user: undefined, password: undefined });
    expect(smtpConfigFromEnv({ SMTP_HOST: "smtp.example.com", SMTP_PORT: "465" })?.secure).toBe(true);
    expect(smtpConfigFromEnv({ SMTP_HOST: "smtp.example.com", SMTP_PORT: "465", SMTP_SECURE: "false" })?.secure).toBe(false);
    expect(smtpConfigFromEnv({ SMTP_HOST: "smtp.example.com", SMTP_PORT: "2525", SMTP_SECURE: "TRUE" })?.secure).toBe(true);
    expect(smtpConfigFromEnv({ SMTP_HOST: "smtp.example.com", SMTP_USER: "u", SMTP_PASSWORD: " p w " })).toMatchObject({ user: "u", password: " p w " });
    expect(smtpConfigFromEnv({ SMTP_HOST: "smtp.example.com", SMTP_PORT: "smtp" })?.invalid).toContain("SMTP_PORT");
    expect(smtpConfigFromEnv({ SMTP_HOST: "smtp.example.com", SMTP_SECURE: "yes" })?.invalid).toContain("SMTP_SECURE");
    expect(smtpConfigFromEnv({ SMTP_HOST: "smtp.example.com", SMTP_USER: "u" })?.invalid).toContain("SMTP_PASSWORD");
  });

  it("picks Resend when both are set, SMTP otherwise, and explains what's missing", async () => {
    const rt = await testRuntime();
    expect(emailEnabled(rt)).toBe(false);
    rt.config.smtp = smtpConfigFromEnv({ SMTP_HOST: "127.0.0.1" });
    // The runtime must be able to open sockets.
    expect(emailTransport(rt)).toBeNull();
    rt.smtpConnect = connectNodeSocket;
    expect(emailTransport(rt)).toBe("smtp");
    expect(smtpProblem(rt.config)).toContain("OPENREV_EMAIL_FROM is required");
    await expect(sendEmail(rt, { to: "a@example.com", subject: "x", html: "x" })).rejects.toThrow(/OPENREV_EMAIL_FROM/);
    rt.config.emailFrom = "not an address";
    expect(smtpProblem(rt.config)).toContain("isn't a valid sender");
    rt.config.emailFrom = "OpenRev <noreply@openrev.test>";
    expect(smtpProblem(rt.config)).toBeNull();
    rt.config.resendApiKey = "re_test";
    expect(emailTransport(rt)).toBe("resend");
    rt.config.resendApiKey = undefined;
    rt.config.smtp = smtpConfigFromEnv({ SMTP_HOST: "127.0.0.1", SMTP_PORT: "0" });
    await expect(sendEmail(rt, { to: "a@example.com", subject: "x", html: "x" })).rejects.toThrow(/SMTP_PORT/);
  });
});

describe("invitations through SMTP", () => {
  it("emails the link to the invited address, and shows the admin why a send failed", async () => {
    const { port, sessions } = await fakeSmtp({ rejectRecipient: (a) => (a === "nobody@example.com" ? "550 5.1.1 No such user" : null) });
    const rt: Runtime = await testRuntime();
    rt.config.smtp = smtpConfigFromEnv({ SMTP_HOST: "127.0.0.1", SMTP_PORT: String(port) });
    rt.config.emailFrom = "OpenRev Analytics <noreply@openrev.test>";
    rt.smtpConnect = connectNodeSocket;
    const app = createApp(() => rt);
    let cookie = "";
    const call = async (path: string, body?: unknown) => {
      const res = await app.request("http://openrev.test" + path, {
        method: body ? "POST" : "GET",
        headers: { "Content-Type": "application/json", ...(cookie ? { Cookie: cookie } : {}) },
        body: body ? JSON.stringify(body) : undefined,
      });
      cookie = res.headers.get("set-cookie")?.split(";")[0] || cookie;
      return res.json();
    };
    expect((await call("/api/instance")).emailEnabled).toBe(true);
    await call("/api/auth/signup", { email: "owner@example.com", password: "supersecret", name: "Olive" });
    const siteId = (await call("/api/sites", { domain: "example.com", name: "Example Ünïcode" })).site.id;

    const sent = await call(`/api/sites/${siteId}/invites`, { email: "Teammate@Example.com", role: "viewer" });
    expect(sent).toMatchObject({ email: "teammate@example.com", emailed: true });
    const [s] = sessions;
    expect(s.to).toEqual(["teammate@example.com"]);
    const { headers, text, html } = parseMessage(s.data!);
    expect(headers).toContain("From: OpenRev Analytics <noreply@openrev.test>");
    expect(headers).toContain("To: teammate@example.com");
    expect(decodeWords(/^Subject: (.*)$/m.exec(headers)![1])).toBe("You've been invited to Example Ünïcode on OpenRev");
    expect(text).toContain(`Accept the invitation: ${sent.url}`);
    expect(text).toContain("Olive invited you");
    expect(html).toContain(`href="${sent.url}"`);

    // Whoever gets one doesn't know the sender: only the link to accept is a link.
    await rt.db.run("UPDATE users SET name = ?", ["Olive\nhttps://news.example"]);
    await rt.db.run("UPDATE sites SET name = 'See www.news.example'");
    await call(`/api/sites/${siteId}/invites`, { email: "other@example.com", role: "viewer" });
    const second = parseMessage(sessions[1].data!);
    expect(decodeWords(/^Subject: ([^]*?)\r?\n(?! )/m.exec(`${second.headers}\n`)![1])).not.toContain("news.example");
    expect(second.text).toContain("Olive https:\u200b//news.\u200bexample invited you");
    expect(second.html).not.toContain("news.example");

    const failed = await call(`/api/sites/${siteId}/invites`, { email: "nobody@example.com", role: "viewer" });
    expect(failed.emailed).toBe(false);
    expect(failed.emailError).toContain("550 5.1.1 No such user");
    expect(failed.url).toContain("/invite/");
  });
});
