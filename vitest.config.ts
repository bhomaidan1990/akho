import { defineConfig } from "vitest/config";
import { isKnownProseMirrorLayoutError } from "./frontend/chat/src/util/test/unhandledErrorFilter";

// Mirrors the frontend/chat test env so root-level `npx vitest run <paths>`
// works; workspace scripts keep using their own per-package configs.
export default defineConfig({
  test: {
    globals: true,
    environment: "jsdom",
    setupFiles: "./frontend/chat/src/util/test/setupTests.ts",
    include: [
      "frontend/chat/src/**/*.test.{ts,tsx}",
      "frontend/chat/src/**/*.vitest.ts",
      "shared/**/*.vitest.ts",
    ],
    onUnhandledError(error) {
      if (isKnownProseMirrorLayoutError(error)) {
        return false;
      }
    },
  },
});
