import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["test/**/*.test.ts"],
    // The git tests build real repositories, which is slower on Windows runners.
    testTimeout: 30_000,
    hookTimeout: 120_000,
  },
});
