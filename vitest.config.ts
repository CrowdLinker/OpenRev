import { defineConfig } from "vitest/config";
import Sequencer from "./tests/sequence";

export default defineConfig({
  test: {
    include: ["tests/**/*.test.ts"],
    environment: "node",
    globalSetup: ["tests/pglite-setup.ts"],
    setupFiles: ["tests/offline.ts"],
    testTimeout: 20000,
    sequence: { sequencer: Sequencer },
  },
});
