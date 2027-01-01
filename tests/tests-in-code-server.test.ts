import { spawn, type ChildProcess } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { build } from "esbuild";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { LiveTests } from "../src/shared/tests";

// The guide's own example on a plain Node.js server, where nobody catches an error: one would end the process. So it runs
// in a process of its own, and gets what scanners send.

const NEW = "a1b2c3d4-0000-4000-8000-000000000004";
const LIST: LiveTests = {
  v: 1,
  domain: "shop.example",
  visits: false,
  tests: [{ key: "pricing-headline", kind: "test", otherwise: "original", versions: [["original", 5000], ["new", 5000]], pages: ["/pricing", "/plans/*"], not: ["/plans/old*"] }],
};
const WEBSITE = `
import { createServer } from "node:http";
import { openrevTests } from "./openrev-tests.mjs";
const openrev = openrevTests({ url: process.env.OPENREV, website: "shop", setCookie: true });
const server = createServer(async (req, res) => {
  const tests = await openrev.forRequest(req);
  res.end(JSON.stringify({ on: tests.on("pricing-headline"), mark: tests.mark("pricing-headline"), cookie: tests.cookie }));
});
server.listen(0, "127.0.0.1", () => process.stdout.write(String(server.address().port)));
`;

describe("the guide's server", () => {
  let dir: string;
  let openrev: Server;
  let website: ChildProcess;
  let port: number;
  let said = "";

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), "openrev-tests-"));
    await build({ entryPoints: ["src/helpers/openrev-tests.ts"], bundle: true, format: "esm", target: "es2022", outfile: join(dir, "openrev-tests.mjs"), logLevel: "error" });
    await writeFile(join(dir, "server.mjs"), WEBSITE);
    openrev = createServer((_req, res) => res.setHeader("Content-Type", "application/json").end(JSON.stringify(LIST)));
    await new Promise<void>((done) => openrev.listen(0, "127.0.0.1", done));
    const { port: at } = openrev.address() as { port: number };
    // Without a proxy: it only talks to this machine.
    website = spawn(process.execPath, [join(dir, "server.mjs")], { env: { PATH: process.env.PATH, OPENREV: `http://127.0.0.1:${at}` } });
    website.stderr!.on("data", (text) => (said += text));
    port = await new Promise<number>((done, fail) => {
      website.stdout!.once("data", (text) => done(Number(text)));
      website.once("exit", () => fail(new Error(said)));
    });
  });
  afterAll(async () => {
    website?.kill();
    openrev?.close();
    await rm(dir, { recursive: true, force: true });
  });

  /** Written by hand: fetch and http.request don't send addresses like these. */
  const send = (address: string, headers: string[] = ["Host: shop.example"]) =>
    new Promise<string>((done, fail) => {
      let answer = "";
      const socket = connect(port, "127.0.0.1", () => socket.write([`GET ${address} HTTP/1.1`, ...headers, "Connection: close", "", ""].join("\r\n")));
      socket.on("data", (text) => (answer += text)).on("close", () => done(answer)).on("error", fail);
    });
  const body = (answer: string) => JSON.parse(/\{.*\}/.exec(answer)?.[0] ?? "null") as { on: boolean; mark: string; cookie: string | null } | null;
  const COOKIE = `Cookie: openrev_visitor_id=${NEW}`;
  const alive = () => expect([website.exitCode, said]).toEqual([null, ""]);

  it("answers a normal visitor", async () => {
    expect(body(await send("/pricing", ["Host: shop.example", COOKIE]))).toEqual({ on: true, mark: "pricing-headline:new", cookie: null });
    // The way a proxy is asked.
    expect(body(await send("http://shop.example/pricing?a=1", ["Host: shop.example", COOKIE]))).toMatchObject({ on: true });
    alive();
  });

  it("shows the original, counts nobody and goes on, whatever the address is", async () => {
    for (const address of ["//", "///", "//[", "//a:99999/", "//evil.example/pricing", "/?", "/?openrev_test=%", "/%", "/%zz/pricing", "/pricing%", "http://", "http://[/", "http://a:99999/", "*", "/\\\\", "/pricing/../..//", "/pricing;x", `/${"%80".repeat(50)}`]) {
      expect(body(await send(address, ["Host: shop.example", COOKIE])), address).toEqual({ on: false, mark: "", cookie: null });
      alive();
    }
    // Node.js refuses these itself.
    for (const address of ["?", "pricing", "/a b"]) expect(await send(address), address).toMatch(/^HTTP\/1\.1 400/);
    alive();
  });

  it("goes on with any Host, and never sets a cookie for another domain", async () => {
    for (const host of ["a b", "[::1", "%zz", "shop.example:99999", "", "evil.example", "shop.example.evil.example", "xshop.example", ":", "//"]) {
      const answer = body(await send("/pricing", [`Host: ${host}`]));
      expect(answer?.cookie, host).toMatch(/^openrev_visitor_id=[0-9a-f-]{36}; Max-Age=31536000; Path=\/; SameSite=Lax(; Domain=shop\.example)?$/);
      expect(answer!.cookie!.includes("Domain="), host).toBe(host === "shop.example:99999");
      alive();
    }
  });

  it("goes on with odd cookies and parameters", async () => {
    for (const cookie of ["", ";;;=", "openrev_visitor_id", "openrev_visitor_id=", "openrev_visitor_id=%", `openrev_visitor_id=${"x".repeat(5000)}`, "openrev_visitor_id=a\"b; openrev_visitor_id=c"]) {
      const answer = body(await send("/pricing?_or_vid=%E0%A4%A&_or_vid=<b>&openrev_test=:::", ["Host: shop.example", `Cookie: ${cookie}`]));
      expect(answer?.cookie, cookie).toMatch(/^openrev_visitor_id=[0-9a-f-]{36};/);
      alive();
    }
  });
});
