import { resolve } from "node:path";
import { defineConfig } from "vite";

export default defineConfig({
  base: "./",
  publicDir: "public",
  build: {
    outDir: "dist",
    emptyOutDir: true,
    sourcemap: false,
    modulePreload: false,
    rolldownOptions: {
      input: {
        service_worker: resolve(import.meta.dirname, "src/service_worker.js"),
        content: resolve(import.meta.dirname, "src/content.js"),
        popup: resolve(import.meta.dirname, "src/popup.html"),
        side_panel: resolve(import.meta.dirname, "src/side_panel.html"),
      },
      output: {
        entryFileNames: "[name].js",
        chunkFileNames: "chunks/[name].js",
        assetFileNames: "assets/[name][extname]",
      },
    },
  },
});
