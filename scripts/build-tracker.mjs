// Builds the tracking script variants, the live badge and the helper for tests in code into dist/public/js.
import { build } from "esbuild";
import { copyFileSync, mkdirSync, statSync } from "node:fs";

const watch = process.argv.includes("--watch");
const outdir = "dist/public/js";
mkdirSync(outdir, { recursive: true });

const variants = [
  { file: "script.js", hash: false, cookieless: false },
  { file: "script.hash.js", hash: true, cookieless: false },
  { file: "script.cookieless.js", hash: false, cookieless: true },
  { file: "script.hash.cookieless.js", hash: true, cookieless: true },
  // Cookieless until the visitor consents (docs/tracking/privacy-and-cookies.md#cookieless-until-consent).
  { file: "script.consent.js", hash: false, cookieless: false, consent: true },
  { file: "script.hash.consent.js", hash: true, cookieless: false, consent: true },
];

for (const v of variants) {
  const options = {
    entryPoints: ["src/tracker/script.ts"],
    outfile: `${outdir}/${v.file}`,
    bundle: true,
    minify: true,
    format: "iife",
    target: ["es2017"],
    define: { __HASH_MODE__: String(v.hash), __COOKIELESS__: String(v.cookieless), __CONSENT__: String(!!v.consent) },
    legalComments: "none",
  };
  await run(options, v.file);
}

// Optional parts of the tracker, which it loads itself when a website uses them (src/server/services/optional-files.ts).
// Only tests-head and tests-edit are loaded by a line of their own (src/shared/tests-line.ts): the first before the page
// shows, the second for the owner.
for (const name of ["speed", "replay", "heatmap", "forms", "errors", "tests", "tests-head", "tests-edit"]) {
  // The forms' styles need Chrome 87 or Safari 14.1 anyway (`inset`), so newer code shuts nobody out and is smaller.
  // Where tests-head can't run, the visitor sees the original.
  const target = [name === "forms" || name.startsWith("tests-") ? "es2020" : "es2017"];
  const file = `script.${name}.js`;
  // rrweb's license asks for its notice in every copy.
  const banner = name === "replay" ? { js: "/*! Includes rrweb (https://github.com/rrweb-io/rrweb), MIT License, Copyright (c) 2018 Contributors */" } : {};
  await run({ banner, entryPoints: [`src/tracker/${name}.ts`], outfile: `${outdir}/${file}`, bundle: true, minify: true, format: "iife", target, legalComments: "none" }, file);
}

// The embeddable live badge (<openrev-badge>), served next to the tracker.
await run(
  { entryPoints: ["src/tracker/badge.ts"], outfile: `${outdir}/badge.js`, bundle: true, minify: true, format: "iife", target: ["es2017"], legalComments: "none" },
  "badge.js",
);

// For websites that show the versions of a test in their own code. People keep a copy, so it stays readable.
await run(
  {
    entryPoints: ["src/helpers/openrev-tests.ts"],
    outfile: `${outdir}/openrev-tests.mjs`,
    bundle: true,
    format: "esm",
    target: ["es2022"],
    banner: { js: "// Tests and feature flags of OpenRev in your own code. To update it, download it from your OpenRev again: /js/openrev-tests.mjs\n// How to use it: https://github.com/CrowdLinker/OpenRev/blob/main/docs/tracking/tests-in-code.md" },
  },
  "openrev-tests.mjs",
);
copyFileSync("src/helpers/openrev-tests.d.mts", `${outdir}/openrev-tests.d.mts`);

async function run(options, file) {
  if (watch) {
    const { context } = await import("esbuild");
    const ctx = await context(options);
    await ctx.watch();
  } else {
    await build(options);
    console.log(`  ${outdir}/${file}  ${(statSync(`${outdir}/${file}`).size / 1024).toFixed(1)} kB`);
  }
}
if (watch) console.log("Watching tracker...");
