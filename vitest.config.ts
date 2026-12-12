import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["test/**/*.test.ts"],
    // Every test file gets a temporary home/config folder; see the file for the real-folder guard.
    setupFiles: ["test/setup/isolate.ts"],
    // The git tests build real repositories, which is slower on Windows runners.
    testTimeout: 30_000,
    hookTimeout: 120_000,
  },
});
