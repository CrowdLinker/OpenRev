import { mkdir, readdir, readFile, rename, rm, rmdir, writeFile } from "node:fs/promises";
import { dirname, join, resolve, sep } from "node:path";
import type { ArchiveStore } from "../server/services/archive";

/** The archive as files in a folder (ARCHIVE_DIR). */
export function folderArchive(dir: string): ArchiveStore {
  const root = resolve(dir);
  const file = (key: string) => {
    const path = resolve(root, key);
    if (!path.startsWith(root + sep)) throw new Error(`Not a key of the archive: ${key}`);
    return path;
  };
  return {
    async put(key, data) {
      const path = file(key);
      await mkdir(dirname(path), { recursive: true });
      // Under its own name only once it's whole.
      await writeFile(`${path}.tmp`, data);
      await rename(`${path}.tmp`, path);
    },
    async get(key) {
      try {
        return new Uint8Array(await readFile(file(key)));
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
        throw err;
      }
    },
    async list(prefix) {
      try {
        const entries = await readdir(file(prefix), { recursive: true, withFileTypes: true });
        return entries.filter((e) => e.isFile()).map((e) => join(e.parentPath, e.name).slice(root.length + 1).split(sep).join("/"));
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
        throw err;
      }
    },
    async delete(keys) {
      for (const key of keys) await rm(file(key), { force: true });
      // Folders left empty go too.
      for (const folder of new Set(keys.map((key) => dirname(file(key))))) await rmdir(folder).catch(() => {});
    },
  };
}
