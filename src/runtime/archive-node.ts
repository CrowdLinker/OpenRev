import { readdir } from "node:fs/promises";
import { join, resolve, sep } from "node:path";
import { checkKey } from "../server/lib/object-store";
import type { ArchiveStore } from "../server/services/archive";
import { folderStore } from "./folder-store";

/** The archive as files in a folder (ARCHIVE_DIR). */
export function folderArchive(dir: string): ArchiveStore {
  const root = resolve(dir);
  return {
    ...folderStore(dir),
    async list(prefix) {
      try {
        const entries = await readdir(join(root, ...checkKey(prefix.replace(/\/$/, "")).split("/")), { recursive: true, withFileTypes: true });
        return entries.filter((e) => e.isFile()).map((e) => join(e.parentPath, e.name).slice(root.length + 1).split(sep).join("/"));
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
        throw err;
      }
    },
  };
}
