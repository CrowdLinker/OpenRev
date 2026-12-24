import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestProject } from "vitest/node";
import { migrate } from "../src/server/db/migrations";
import { openPglite } from "./pglite";

declare module "vitest" {
  interface ProvidedContext {
    /** Files with a PGlite database: a new one, and one with the full schema. */
    pglite: { empty: string; migrated: string };
  }
}

/**
 * Starting PostgreSQL in WASM takes about two seconds, most of it for creating the database. So that's done once per
 * run, and every test gets its own copy (pgliteDb), which takes a third of a second.
 */
export default async function setup(project: TestProject) {
  // Something here that never finishes doesn't keep Node running: it would end with code 0, and no test had run.
  process.exitCode = 1;
  const dir = await mkdtemp(join(tmpdir(), "openrev-pglite-"));
  const files = { empty: join(dir, "empty.tar"), migrated: join(dir, "migrated.tar") };
  const { pg, db } = openPglite();
  await pg.waitReady;
  const save = async (file: string) => writeFile(file, new Uint8Array(await (await pg.dumpDataDir("none")).arrayBuffer()));
  await save(files.empty);
  await migrate(db);
  await save(files.migrated);
  await pg.close();
  project.provide("pglite", files);
  process.exitCode = undefined;
  return () => rm(dir, { recursive: true, force: true });
}
