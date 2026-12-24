/**
 * Removes visitors from an archive of deleted visits (docs/self-hosting/busy-websites.md).
 *
 *   node scripts/forget-visitor.mjs <archive folder> <visitor id> [<visitor id> ...]
 *
 * It reads every file, writes the ones they're in again without their rows, and corrects the manifests. For an R2
 * bucket, copy the archive to a folder first and back afterwards. Running it twice does no harm.
 */
import { createHash } from "node:crypto";
import { readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";

const [folder, ...visitors] = process.argv.slice(2);
if (!folder || !visitors.length) {
  console.log("Usage: node scripts/forget-visitor.mjs <archive folder> <visitor id> [<visitor id> ...]");
  process.exit(1);
}
const gone = new Set(visitors);
/** Under its own name only once it's whole. */
const write = (path, data) => {
  writeFileSync(`${path}.tmp`, data);
  renameSync(`${path}.tmp`, path);
};

let removed = 0;
for (const entry of readdirSync(folder, { recursive: true, withFileTypes: true })) {
  if (!entry.isFile() || entry.name !== "manifest.json") continue;
  const path = join(entry.parentPath, entry.name);
  const manifest = JSON.parse(readFileSync(path, "utf8"));
  const counts = { sessions: 0, events: 0 };
  let changed = false;
  for (const file of manifest.files) {
    const at = join(dirname(path), file.name);
    const lines = gunzipSync(readFileSync(at)).toString("utf8").split("\n").filter(Boolean);
    const left = lines.filter((line) => !gone.has(JSON.parse(line).visitor_id));
    removed += lines.length - left.length;
    const text = left.map((line) => line + "\n").join("");
    const sha256 = createHash("sha256").update(text).digest("hex");
    if (left.length < lines.length) write(at, gzipSync(text));
    // Also when an earlier run stopped between a file and its manifest.
    if (sha256 !== file.sha256) changed = true;
    Object.assign(file, { rows: left.length, sha256 });
    counts[file.name.startsWith("sessions") ? "sessions" : "events"] += left.length;
  }
  if (changed) write(path, JSON.stringify(Object.assign(manifest, counts), null, 2));
}
console.log(`${removed} rows removed`);
