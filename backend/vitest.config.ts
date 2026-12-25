import { configDefaults, defineConfig } from "vitest/config";

export default defineConfig({
  // Native addons must be loaded by Node directly, never through Vite's
  // module runner: re-evaluating their JS wrappers per isolated test file
  // re-registers N-API modules in the same process, which aborts with
  // Napi::Error on some platforms (seen on ai-pc after 2 files).
  ssr: {
    external: [
      "@vscode/sqlite3",
      "@lancedb/lancedb",
      "onnxruntime-node",
      "@napi-rs/canvas",
    ],
  },
  test: {
    globalSetup: "./test/vitest.global-setup.ts",
    setupFiles: "./test/vitest.setup.ts",
    // Forked processes (not worker threads) for native-addon safety, and a
    // single worker: several suites share the on-disk index DB / global
    // test dir, so parallel files race each other.
    pool: "forks",
    maxWorkers: 1,
    fileParallelism: false,
    include: ["**/*.vitest.ts"],
    exclude: [...configDefaults.exclude, "**/*.live.vitest.ts"],
    coverage: {
      provider: "v8",
      reporter: ["text", "json-summary", "lcov"],
      reportsDirectory: "./coverage/vitest",
      include: ["**/*.{ts,tsx}"],
      exclude: [
        "**/*.vitest.ts",
        "**/*.test.ts",
        "**/*.test.skip.ts",
        "**/test/**",
        "**/node_modules/**",
        "**/vendor/**",
        "**/dist/**",
        "**/*.d.ts",
      ],
    },
  },
});
