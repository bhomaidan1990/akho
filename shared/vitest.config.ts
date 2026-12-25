import { defineConfig } from "vitest/config";

export default defineConfig({
  root: import.meta.dirname,
  test: {
    environment: "node",
    include: ["**/*.vitest.ts"],
    pool: "forks",
    maxWorkers: 1,
    fileParallelism: false,
    coverage: {
      provider: "v8",
      reporter: ["text", "json-summary", "lcov"],
      reportsDirectory: "./coverage",
      include: ["**/*.ts"],
      exclude: [
        "**/*.vitest.ts",
        "**/*.test.ts",
        "**/test/**",
        "**/*.config.ts",
        "**/node_modules/**",
        "**/vendor/**",
        "**/dist/**",
        "**/*.d.ts",
      ],
    },
  },
});
