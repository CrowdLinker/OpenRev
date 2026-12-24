/** Bundles the server code a script needs, since Node can't import the TypeScript sources as they are. */
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";

const root = fileURLToPath(new URL("..", import.meta.url));

export async function load() {
  const dir = mkdtempSync(join(root, "node_modules/.bench-"));
  try {
    const outfile = join(dir, "server.mjs");
    await build({
      stdin: {
        contents: `export { nodeSqliteDatabase } from "./src/server/db/sqlite-node";
                   export { migrate } from "./src/server/db/migrations";
                   export { postgresDatabase } from "./src/server/db/postgres";
                   export { rollUp, rollUpDay } from "./src/server/services/rollups";
                   export { makeRoom } from "./src/server/services/raw-rows";
                   export { folderArchive } from "./src/runtime/archive-node";
                   export * as stats from "./src/server/services/stats";
                   export { getSite } from "./src/server/services/sites";
                   export { buildStatsQuery } from "./src/server/routes/helpers";`,
        resolveDir: root,
        loader: "ts",
      },
      bundle: true,
      platform: "node",
      format: "esm",
      packages: "external",
      outfile,
      logLevel: "error",
    });
    return await import(pathToFileURL(outfile).href);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
