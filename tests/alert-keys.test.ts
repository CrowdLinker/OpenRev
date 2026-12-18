import { describe, expect, it } from "vitest";
import type { Runtime } from "../src/server/context";
import { alertKeys } from "../src/server/services/alerts";

// Its own file, so the secret that getSecret caches for the process starts empty.

describe("alert keys", () => {
  it("reads the generated secret once for a whole listing when OPENREV_SECRET is not set", async () => {
    let reads = 0;
    const db = {
      first: async (sql: string) => {
        if (sql.includes("FROM instance")) reads++;
        await new Promise((resolve) => setTimeout(resolve, 5));
        return { value: "generated-secret" };
      },
    };
    const rt = { config: {}, db } as unknown as Runtime;
    const keys = alertKeys(rt);
    // A listing opens every alert's secrets at once.
    const values = await Promise.all(Array.from({ length: 5 }, () => keys.current()));
    expect(values).toEqual(Array(5).fill("generated-secret"));
    expect(reads).toBe(1);
  });
});
