export default {
  $schema: "./node_modules/@stryker-mutator/core/schema/stryker-schema.json",
  testRunner: "vitest",
  plugins: ["@stryker-mutator/vitest-runner"],
  vitest: {
    configFile: "shared/vitest.config.ts",
    related: true,
    pool: "threads",
  },
  mutate: [
    "shared/util/compactionPolicy.ts",
    "shared/tools/permissions/permissionModes.ts",
  ],
  reporters: ["clear-text", "progress", "html", "json"],
  coverageAnalysis: "perTest",
  concurrency: 1,
  timeoutMS: 30000,
  thresholds: {
    high: 80,
    low: 60,
    break: 0,
  },
};
