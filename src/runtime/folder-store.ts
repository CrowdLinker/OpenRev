import { randomUUID } from "node:crypto";
import { mkdir, readdir, readFile, rename, rm, rmdir, statfs, writeFile } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { checkKey, type ObjectStore } from "../server/lib/object-store";

/** Left free on the disk, or a tenth of a small one: the database is often on the same disk, and must keep working. */
const KEEP_FREE = 1024 ** 3;

/** Files in a folder on disk. Only the user OpenRev runs as can read them. */
export function folderStore(dir: string): ObjectStore {
  const root = resolve(dir);
  const file = (key: string) => join(root, ...checkKey(key).split("/"));
  return {
    async put(key, data) {
      const path = file(key);
      await mkdir(dirname(path), { recursive: true, mode: 0o700 });
      const disk = await statfs(dirname(path));
      if (disk.bavail * disk.bsize < Math.min(KEEP_FREE, (disk.blocks * disk.bsize) / 10)) throw new Error("The disk is almost full: recordings aren't stored");
      // Under its own name only once it's whole.
      const draft = `${path}.${randomUUID()}.tmp`;
      // The folder may go between the two, when the last file in it is deleted.
      for (let attempt = 0; ; attempt++) {
        await mkdir(dirname(path), { recursive: true, mode: 0o700 });
        try {
          await writeFile(draft, data, { mode: 0o600 });
          await rename(draft, path);
          return;
        } catch (err) {
          await rm(draft, { force: true });
          if ((err as NodeJS.ErrnoException).code !== "ENOENT" || attempt === 2) throw err;
        }
      }
    },
    async get(key) {
      try {
        return new Uint8Array(await readFile(file(key)));
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
        throw err;
      }
    },
    async delete(keys) {
      for (const key of keys) await rm(file(key), { force: true });
      for (const folder of new Set(keys.map((key) => dirname(file(key))))) {
        // What a write that was cut off left behind.
        const drafts = (await readdir(folder).catch(() => [])).filter((name) => name.endsWith(".tmp") && keys.some((key) => name.startsWith(`${basename(key)}.`)));
        for (const name of drafts) await rm(join(folder, name), { force: true });
        // Folders left empty go too.
        await rmdir(folder).catch(() => {});
      }
    },
  };
}
