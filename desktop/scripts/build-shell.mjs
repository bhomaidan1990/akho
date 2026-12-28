import {
  chmodSync,
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  rmSync,
} from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import esbuild from "esbuild";

const appDir = join(dirname(fileURLToPath(import.meta.url)), "..");
const frontendDir = join(appDir, "..", "frontend");
const editorDir = join(frontendDir, "editor");
const guiDist = join(frontendDir, "chat", "dist");
const outDir = join(appDir, "out");

if (!existsSync(join(guiDist, "index.html"))) {
  console.error(
    "frontend/chat/dist is missing: run npm run build -w frontend/chat first",
  );
  process.exit(1);
}

await esbuild.build({
  entryPoints: {
    main: join(appDir, "src", "main", "main.ts"),
    preload: join(appDir, "src", "main", "preload.ts"),
    "workbench-preload": join(appDir, "src", "main", "workbench-preload.ts"),
  },
  outdir: outDir,
  outExtension: { ".js": ".cjs" },
  bundle: true,
  external: ["electron", "@vscode/sqlite3", "@vscode/ripgrep"],
  format: "cjs",
  platform: "node",
  target: "node24",
  sourcemap: true,
  logLevel: "warning",
});

const workbenchOut = join(outDir, "workbench");
mkdirSync(workbenchOut, { recursive: true });
await esbuild.build({
  entryPoints: {
    workbench: join(editorDir, "workbench.ts"),
    "editor.worker": createRequire(join(editorDir, "package.json")).resolve(
      "monaco-editor/editor/editor.worker.js",
    ),
    "json.worker": createRequire(join(editorDir, "package.json")).resolve(
      "monaco-editor/languages/features/json/json.worker.js",
    ),
    "css.worker": createRequire(join(editorDir, "package.json")).resolve(
      "monaco-editor/languages/features/css/css.worker.js",
    ),
    "html.worker": createRequire(join(editorDir, "package.json")).resolve(
      "monaco-editor/languages/features/html/html.worker.js",
    ),
    "ts.worker": createRequire(join(editorDir, "package.json")).resolve(
      "monaco-editor/languages/features/typescript/ts.worker.js",
    ),
    "pdf.worker": createRequire(join(editorDir, "package.json")).resolve(
      "pdfjs-dist/build/pdf.worker.mjs",
    ),
  },
  outdir: workbenchOut,
  bundle: true,
  format: "iife",
  platform: "browser",
  target: "chrome140",
  loader: { ".ttf": "file", ".woff2": "file" },
  minify: true,
  logLevel: "warning",
});
copyFileSync(join(editorDir, "index.html"), join(workbenchOut, "index.html"));
const pdfjsDir = dirname(
  createRequire(join(editorDir, "package.json")).resolve(
    "pdfjs-dist/package.json",
  ),
);
for (const assets of ["cmaps", "standard_fonts", "wasm"]) {
  cpSync(join(pdfjsDir, assets), join(workbenchOut, "pdfjs", assets), {
    recursive: true,
  });
}
copyFileSync(join(editorDir, "icon.svg"), join(workbenchOut, "icon.svg"));
copyFileSync(join(appDir, "resources", "icon.png"), join(outDir, "icon.png"));
rmSync(join(outDir, "skills"), { recursive: true, force: true });
cpSync(join(appDir, "skills"), join(outDir, "skills"), { recursive: true });

const guiOut = join(outDir, "gui");
rmSync(guiOut, { recursive: true, force: true });
cpSync(guiDist, guiOut, { recursive: true });

// Native Messaging host: bundle the transport-only process for Electron's
// packaged Node runtime. It is shipped outside app.asar so Chrome can execute
// the fixed launcher and its adjacent module.
await esbuild.build({
  entryPoints: [join(appDir, "src", "nativeHost", "main.mjs")],
  outfile: join(outDir, "native-host.cjs"),
  bundle: true,
  format: "cjs",
  platform: "node",
  target: "node24",
  sourcemap: false,
  logLevel: "warning",
});

const extensionDist = join(appDir, "..", "browser-extension", "dist");
if (!existsSync(join(extensionDist, "manifest.json"))) {
  throw new Error(
    "browser-extension/dist is missing: build @continuedev/browser-extension first",
  );
}
const extensionOut = join(outDir, "browser-extension");
rmSync(extensionOut, { recursive: true, force: true });
cpSync(extensionDist, extensionOut, { recursive: true });

const nativeHostOut = join(outDir, "native-host");
rmSync(nativeHostOut, { recursive: true, force: true });
mkdirSync(nativeHostOut, { recursive: true });
copyFileSync(
  join(appDir, "resources", "native-host", "launcher.sh"),
  join(nativeHostOut, "launcher.sh"),
);
chmodSync(join(nativeHostOut, "launcher.sh"), 0o755);
chmodSync(join(appDir, "resources", "native-host", "after-remove.sh"), 0o755);
copyFileSync(
  join(outDir, "native-host.cjs"),
  join(nativeHostOut, "native-host.cjs"),
);
