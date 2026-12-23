import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

// Docker Compose only gives the container the variables listed under `environment:`. A setting from .env.example or
// the configuration reference that is missing there is silently ignored when someone puts it in `.env`.

const read = (file: string) => readFileSync(new URL(`../${file}`, import.meta.url), "utf8");

/** Variables a compose file passes to the openrev service. */
function passed(file: string): Set<string> {
  const service = read(file).split(/^  db:$/m)[0];
  const block = service.slice(service.indexOf("    environment:"), service.indexOf("    volumes:"));
  return new Set([...block.matchAll(/^      ([A-Z0-9_]+):/gm)].map((m) => m[1]));
}

/** Settings the container itself fixes (the Dockerfile's port, host and data directory), or that only the wizard reads. */
const NOT_PASSED = new Set(["PORT", "HOST", "DATA_DIR", "PUBLIC_DIR", "DEMO_MODE"]);

const fromEnvExample = [...read(".env.example").matchAll(/^#? ?([A-Z][A-Z0-9_]+)=/gm)].map((m) => m[1]);
const nodeTable = read("docs/self-hosting/configuration.md").split("## Cloudflare Workers")[0];
const fromDocs = [...nodeTable.matchAll(/^\| ((?:`[A-Z][A-Z0-9_]+`(?: \/ )?)+) \|/gm)].flatMap((m) => [...m[1].matchAll(/`([A-Z0-9_]+)`/g)].map((v) => v[1]));
const proxyAuth = ["PROXY_AUTH_HEADER", "PROXY_AUTH_ISSUER", "PROXY_AUTH_AUDIENCE", "PROXY_LOGIN_URL", "PROXY_LOGOUT_URL", "PROXY_ACCOUNT_URL"];

describe.each(["docker-compose.yml", "docker-compose.postgres.yml"])("%s", (file) => {
  it("passes every documented setting to the container", () => {
    const wanted = [...new Set([...fromEnvExample, ...fromDocs, ...proxyAuth])].filter((name) => !NOT_PASSED.has(name));
    // Sanity: the lists were read, including the settings 0.2.2 added.
    expect(wanted).toEqual(expect.arrayContaining(["PUBLIC_URL", "SMTP_HOST", "ALERT_EMAILS_MEMBERS_ONLY", "RETENTION_DAYS", "BASE_PATH", "TRUST_PROXY", "DATABASE_URL"]));
    const env = passed(file);
    expect(wanted.filter((name) => !env.has(name))).toEqual([]);
  });
});
