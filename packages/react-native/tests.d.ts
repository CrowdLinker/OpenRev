// For core.js and the tests of this package.
export interface AppTest {
  key: string;
  kind: "test" | "flag";
  versions: [name: string, share: number][];
  otherwise: string;
  until?: number;
  needs?: string[];
  changes?: unknown;
}
export function murmur3(text: string): number;
export function placeOf(key: string, unit: string): number;
export function pickVersion(test: AppTest, unit: string | null, now: number): { version: string; counted: boolean };
