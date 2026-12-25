import react from "@vitejs/plugin-react-swc";
import { resolve } from "path";
import tailwindcss from "tailwindcss";
import { configDefaults, defineConfig } from "vitest/config";

import { chatCsp } from "./src/util/chatCsp.ts";
import { isKnownProseMirrorLayoutError } from "./src/util/test/unhandledErrorFilter.ts";

// Keep large ESM-only dependencies in bounded chunks without applying a
// generic vendor split to packages with CommonJS interop requirements.
const modulePathPattern = (packages: string[]) =>
  new RegExp(`node_modules[\\\\/](?:${packages.join("|")})[\\\\/]`);

const mermaidModulePattern = modulePathPattern([
  "mermaid",
  "@mermaid-js",
  "@chevrotain",
  "chevrotain",
  "regexp-to-ast",
]);
const editorModulePattern = modulePathPattern([
  "@tiptap",
  String.raw`prosemirror-[^\\/]+`,
]);
const sharedEditModulePattern = /shared(?:\/|\\)edit(?:\/|\\)/;

const markdownModulePattern = modulePathPattern([
  "lowlight",
  "highlight\\.js",
  "rehype-[^\\\\/]+",
  "remark(?:-[^\\\\/]+)?",
  "react-markdown",
  "katex",
  "micromark[^\\\\/]*",
  "unist(?:-[^\\\\/]+)?",
  "hast(?:-[^\\\\/]+)?",
  "mdast(?:-[^\\\\/]+)?",
  "vfile[^\\\\/]*",
  "property-information",
  "entities",
  "bail",
  "trough",
  "zwitch",
  "decode-named-character-reference",
  "character-entities",
]);

// https://vitejs.dev/config/
export default defineConfig({
  // Webview assets must resolve relative to the script URL, not origin root.
  base: "./",
  plugins: [
    react(),
    tailwindcss(),
    {
      name: "chat-csp",
      apply: "build",
      transformIndexHtml: () => [
        {
          tag: "meta",
          attrs: {
            "http-equiv": "Content-Security-Policy",
            content: chatCsp,
          },
          injectTo: "head-prepend",
        },
      ],
    },
  ],
  build: {
    sourcemap: true,
    chunkSizeWarningLimit: 6000,
    // Webview preload deps resolve against the document root, not the
    // script URL, so preloaded chunks/CSS 401. Static/dynamic imports
    // are relative and load fine without preload hints.
    modulePreload: false,

    // Change the output .js filename to not include a hash
    rolldownOptions: {
      input: {
        index: resolve(import.meta.dirname, "index.html"),
      },
      output: {
        entryFileNames: `assets/[name].js`,
        chunkFileNames: `assets/[name].js`,
        assetFileNames: `assets/[name].[ext]`,
        // Group only the large ESM diagram/Markdown packages.
        codeSplitting: {
          groups: [
            {
              name: "editor",
              test: editorModulePattern,
              minSize: 20_000,
              priority: 30,
            },
            {
              name: "shared-edit",
              test: sharedEditModulePattern,
              minSize: 10_000,
              maxSize: 300_000,
              priority: 25,
            },
            {
              // No maxSize: bounded splitting cuts Mermaid internal
              // modules into circular chunks, and a chunk then calls
              // the shared name helper before its defining chunk has
              // run (n is not a function in the built app). Mermaid is
              // lazy-loaded, so one chunk only loads with a diagram.
              name: "mermaid",
              test: mermaidModulePattern,
              minSize: 20_000,
              priority: 20,
            },
            {
              name: "markdown",
              test: markdownModulePattern,
              includeDependenciesRecursively: false,
              minSize: 20_000,
              maxSize: 300_000,
              priority: 10,
            },
          ],
        },
      },
    },
  },
  server: {
    cors: {
      origin: "*",
      methods: ["GET", "POST", "PUT", "DELETE", "PATCH", "OPTIONS"],
      allowedHeaders: ["*", "Content-Type", "Authorization"],
      credentials: true,
    },
  },
  test: {
    // Playwright specs under e2e/ run in the browser workflow, not Vitest.
    include: [...configDefaults.include, "src/**/*.vitest.ts"],
    exclude: [...configDefaults.exclude, "e2e/**"],
    globals: true,
    environment: "jsdom",
    coverage: {
      provider: "v8",
      reporter: ["text", "json-summary", "lcov"],
      reportsDirectory: "./coverage",
      include: ["src/**/*.{ts,tsx}"],
      exclude: [
        "src/**/*.test.{ts,tsx}",
        "src/**/*.test.skip.{ts,tsx}",
        "src/**/*.vitest.{ts,tsx}",
        "src/**/test/**",
        "src/**/*.d.ts",
      ],
    },
    setupFiles: "./src/util/test/setupTests.ts",
    onUnhandledError(error) {
      // Ignore only the known ProseMirror/jsdom layout failure.
      if (isKnownProseMirrorLayoutError(error)) {
        return false;
      }
    },
  },
});
