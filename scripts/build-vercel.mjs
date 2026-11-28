// Writes the Vercel deployment to .vercel/output (Vercel's Build Output API, version 3): the dashboard and the
// tracking script as static files, and src/runtime/vercel.ts bundled into one Node.js function for /api/* and /mcp.
// Run after `npm run build:client`; `npm run build:vercel` does both, and vercel.json makes it Vercel's build command.
import { build } from "esbuild";
import { cpSync, existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";

const OUT = ".vercel/output";
const FUNCTION = `${OUT}/functions/api.func`;

if (!existsSync("dist/public/index.html")) {
  console.error("dist/public is missing: run `npm run build:client` first (or `npm run build:vercel`).");
  process.exit(1);
}
rmSync(OUT, { recursive: true, force: true });

// _headers is Cloudflare's header file; the routes below set the same headers.
cpSync("dist/public", `${OUT}/static`, { recursive: true, filter: (src) => !src.endsWith("_headers") });

mkdirSync(FUNCTION, { recursive: true });
await build({
  entryPoints: ["src/runtime/vercel.ts"],
  outfile: `${FUNCTION}/index.mjs`,
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node22",
  sourcemap: true,
  // Dependencies are bundled too; this lets any CommonJS among them require Node built-ins.
  banner: { js: "import { createRequire } from 'node:module'; const require = createRequire(import.meta.url);" },
});
writeFileSync(
  `${FUNCTION}/.vc-config.json`,
  JSON.stringify({ runtime: "nodejs22.x", handler: "index.mjs", launcherType: "Nodejs", shouldAddHelpers: false, shouldAddSourcemapSupport: true }, null, 2) + "\n",
);

const config = {
  version: 3,
  routes: [
    // The same headers as the Node server and Cloudflare's _headers. Public share pages may be embedded elsewhere.
    { src: "^/.*$", headers: { "X-Content-Type-Options": "nosniff", "Referrer-Policy": "strict-origin-when-cross-origin" }, continue: true },
    { src: "^/(?!share/).*$", headers: { "X-Frame-Options": "DENY" }, continue: true },
    { src: "^/assets/.*$", headers: { "Cache-Control": "public, max-age=31536000, immutable" }, continue: true },
    { src: "^/js/(script|badge)[^/]*$", headers: { "Cache-Control": "public, max-age=3600", "Access-Control-Allow-Origin": "*" }, continue: true },
    // The API and the MCP server go to the function, before any static file.
    { src: "^/(api|mcp)(/.*)?$", dest: "/api" },
    { handle: "filesystem" },
    // Dashboard routes: anything without a file extension is the single-page app.
    { src: "^/(?!.*\\.[a-zA-Z0-9]{2,5}$).*$", dest: "/index.html" },
  ],
  // Scheduled jobs: once a day by default, the most the Hobby plan allows; requests start runs too
  // (src/runtime/vercel.ts). On Pro, set the project's CRON_SCHEDULE variable (e.g. "*/10 * * * *") and redeploy.
  crons: [{ path: "/api/cron", schedule: process.env.CRON_SCHEDULE || "17 4 * * *" }],
};
writeFileSync(`${OUT}/config.json`, JSON.stringify(config, null, 2) + "\n");
console.log(`  ${OUT} (static files, functions/api.func, config.json)`);
