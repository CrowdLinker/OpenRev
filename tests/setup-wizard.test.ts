import { spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

// `npm run setup` for Docker, with a stand-in for the docker command. docker-compose.yml passes DATABASE_URL to the
// container, so one left in .env must not override the database chosen in the wizard.

const SCRIPT = resolve("scripts/setup.mjs");
const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function runWizard(db: "sqlite" | "postgres", envFile: string) {
  const dir = mkdtempSync(join(tmpdir(), "openrev-setup-"));
  dirs.push(dir);
  // The wizard works in the folder above its own, so it runs from a copy: this checkout's .env is never touched.
  mkdirSync(join(dir, "scripts"));
  copyFileSync(SCRIPT, join(dir, "scripts", "setup.mjs"));
  const bin = join(dir, "bin");
  mkdirSync(bin);
  writeFileSync(join(bin, "docker"), "#!/bin/sh\nexit 0\n");
  chmodSync(join(bin, "docker"), 0o755);
  writeFileSync(join(dir, ".env"), envFile);
  const res = spawnSync(process.execPath, [join(dir, "scripts", "setup.mjs"), "--target", "docker", "--url", "https://stats.example.com", "--port", "3000", "--db", db], {
    cwd: dir,
    env: { ...process.env, PATH: `${bin}:${process.env.PATH}` },
    encoding: "utf8",
    timeout: 20_000,
  });
  const lines = readFileSync(join(dir, ".env"), "utf8").split("\n");
  // What Docker Compose reads from the file: lines that aren't comments.
  const active = Object.fromEntries(lines.filter((l) => /^[A-Z0-9_]+=/.test(l)).map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1)]));
  return { status: res.status, output: res.stdout + res.stderr, lines, active };
}

describe("set-up wizard, Docker", () => {
  it.each([
    ["a PostgreSQL address", "postgres://openrev:s3cret@db.internal:5432/openrev"],
    ["a file path from a Node.js set-up", "./data/openrev.db"],
  ])("uses SQLite when SQLite is chosen and .env holds %s, and keeps the line as a comment", (_label, url) => {
    const r = runWizard("sqlite", `OPENREV_SECRET=abc\nDATABASE_URL=${url}\nRETENTION_DAYS=90\n`);
    expect(r.status, r.output).toBe(0);
    expect(r.active.DATABASE_URL).toBeUndefined();
    expect(r.lines.some((l) => l.startsWith("# DATABASE_URL=") && l.includes(url))).toBe(true);
    expect(r.active).toMatchObject({ OPENREV_SECRET: "abc", RETENTION_DAYS: "90", PUBLIC_URL: "https://stats.example.com" });
    // The address can hold a password: it is not printed.
    expect(r.output).not.toContain(url);
  });

  it("leaves DATABASE_URL alone when the bundled PostgreSQL is chosen (its compose file sets its own)", () => {
    const r = runWizard("postgres", "DATABASE_URL=postgres://openrev:s3cret@db.internal:5432/openrev\n");
    expect(r.status, r.output).toBe(0);
    expect(r.active.DATABASE_URL).toContain("db.internal");
    expect(r.active.POSTGRES_PASSWORD).toMatch(/^[0-9a-f]{32}$/);
  });
});
