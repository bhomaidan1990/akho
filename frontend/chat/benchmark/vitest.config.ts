import react from "@vitejs/plugin-react-swc";
import { defineConfig } from "vitest/config";

export default defineConfig({
  plugins: [react()],
  test: {
    include: ["benchmark/agent.live.tsx"],
    globals: true,
    environment: "jsdom",
    setupFiles: "./src/util/test/setupTests.ts",
    silent: "passed-only",
    testTimeout: 0,
    hookTimeout: 60_000,
    fileParallelism: false,
  },
});
