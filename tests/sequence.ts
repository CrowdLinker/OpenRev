import { relative } from "node:path";
import { BaseSequencer, type TestSpecification } from "vitest/node";
import { SECONDS } from "./seconds";

/** What a file takes that isn't listed. */
const OTHERS = 4;

/** Shares files out over `count` parts so that each takes about as long. Every file is in exactly one, also a new one. */
export function parts(files: string[], count: number): string[][] {
  const list = Array.from({ length: count }, () => ({ files: [] as string[], seconds: 0 }));
  for (const file of longestFirst(files)) {
    const part = list.reduce((least, p) => (p.seconds < least.seconds ? p : least));
    part.files.push(file);
    part.seconds += SECONDS[file] ?? OTHERS;
  }
  return list.map((p) => p.files);
}

/** The same order on every machine. The longest go first: one that begins last keeps the others waiting. */
export const longestFirst = (files: string[]) => [...files].sort((a, b) => (SECONDS[b] ?? OTHERS) - (SECONDS[a] ?? OTHERS) || (a < b ? -1 : 1));

/** Runs the parts of `--shard` above, instead of by a hash of the file's name, where one part took twice as long as another. */
export default class Sequencer extends BaseSequencer {
  private name = (file: TestSpecification) => relative(this.ctx.config.root, file.moduleId).replaceAll("\\", "/");

  async shard(files: TestSpecification[]) {
    const { index, count } = this.ctx.config.shard!;
    const mine = new Set(parts(files.map(this.name), count)[index - 1]);
    return files.filter((f) => mine.has(this.name(f)));
  }

  async sort(files: TestSpecification[]) {
    const order = longestFirst(files.map(this.name));
    return [...files].sort((a, b) => order.indexOf(this.name(a)) - order.indexOf(this.name(b)));
  }
}
