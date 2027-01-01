// Builds the page that plays recordings and shows heatmaps in the phone apps into one file, dist/player/openrev-player.html.
// The apps bring it along: no server gives it out (docs/api/player.md).
import { build } from "esbuild";
import { createHash } from "node:crypto";
import { cpSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

const sha = (text) => `'sha256-${createHash("sha256").update(text).digest("base64")}'`;

export async function playerPage() {
  const { outputFiles } = await build({ entryPoints: ["src/player/main.ts"], bundle: true, write: false, minify: true, format: "iife", target: ["chrome90", "safari16.4"], legalComments: "none" });
  const script = outputFiles[0].text;
  // Only this script runs, and it can connect to nothing. Recorded pages take pictures, styles and fonts from their website,
  // and only over https.
  const policy = [
    "default-src 'none'",
    `script-src ${sha(script)}`,
    "style-src 'unsafe-inline' https: blob: data:",
    "img-src https: blob: data:",
    "font-src https: blob: data:",
    "connect-src 'none'",
    "base-uri 'none'",
    "form-action 'none'",
  ].join("; ");
  const css = readFileSync("node_modules/@rrweb/replay/dist/style.css", "utf8") + readFileSync("src/player/player.css", "utf8");
  return `<!doctype html>
<!-- OpenRev's player for its phone apps. Includes rrweb (https://github.com/rrweb-io/rrweb), MIT License, Copyright (c) 2018 Contributors -->
<html lang="en">
<head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="${policy}">
<meta name="referrer" content="no-referrer">
<meta name="viewport" content="width=device-width, initial-scale=1, maximum-scale=1, user-scalable=no, viewport-fit=cover">
<title>OpenRev</title>
<style>${css}</style>
</head>
<body><main></main><script>${script}</script></body>
</html>
`;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const page = await playerPage();
  mkdirSync("dist/player", { recursive: true });
  writeFileSync("dist/player/openrev-player.html", page);
  // Made-up recordings and heatmaps, for the apps' demo without a connection.
  cpSync("src/player/demo", "dist/player/demo", { recursive: true });
  console.log(`  dist/player/openrev-player.html  ${(Buffer.byteLength(page) / 1024).toFixed(1)} kB`);
}
