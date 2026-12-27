import { cpSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import esbuild from "esbuild";

import { assertInstalledVersion } from "./installedVersion.mjs";

const appDir = join(dirname(fileURLToPath(import.meta.url)), "..");
const repoDir = join(appDir, "..");
const backendDir = join(repoDir, "backend");
const outDir = join(appDir, "out");

// Fail before bundling when an asset package install is stale:
// bundling it would ship a runtime that only fails on the user
// machine, during indexing, with no actionable cause.
const backendDeps = JSON.parse(
  readFileSync(join(backendDir, "package.json"), "utf8"),
).dependencies;
for (const [name, fromDir] of [
  ["web-tree-sitter", backendDir],
  ["tree-sitter-wasms", backendDir],
  ["pdfjs-dist", backendDir],
  ["jsdom", appDir],
]) {
  const requireFrom = createRequire(join(fromDir, "package.json"));
  let resolved;
  for (const specifier of [name, `${name}/package.json`]) {
    try {
      resolved = requireFrom.resolve(specifier);
      break;
    } catch {}
  }
  if (!resolved) {
    throw new Error(
      `${name} is not installed; the install is stale, run npm ci and rebuild`,
    );
  }
  let dir = dirname(resolved);
  let installed;
  for (let depth = 0; depth < 6 && !installed; depth++) {
    try {
      const pkg = JSON.parse(readFileSync(join(dir, "package.json"), "utf8"));
      if (pkg.name === name) installed = pkg.version;
    } catch {}
    dir = dirname(dir);
  }
  assertInstalledVersion(name, installed ?? "missing", backendDeps[name]);
}

mkdirSync(outDir, { recursive: true });
// Drop stale worker copies from pre-bundle builds; they would ship
// with bare imports that fail in the packaged app.
for (const stale of ["llamaTokenizer.mjs"]) {
  rmSync(join(outDir, stale), { force: true });
}

await esbuild.build({
  entryPoints: [join(appDir, "src", "engine", "index.ts")],
  outfile: join(outDir, "engine.cjs"),
  bundle: true,
  external: [
    "@vscode/sqlite3",
    "@vscode/ripgrep",
    "@lancedb/lancedb",
    "@napi-rs/canvas",
    "onnxruntime-node",
    "node-pty",
    "@parcel/watcher",
    "esbuild",
    "puppeteer",
    "puppeteer-chromium-resolver",
    "./xhr-sync-worker.js",
  ],
  format: "cjs",
  platform: "node",
  target: "node24",
  sourcemap: true,
  inject: [join(appDir, "scripts", "importMetaUrl.js")],
  define: { "import.meta.url": "importMetaUrl" },
  logLevel: "warning",
});

await esbuild.build({
  entryPoints: [
    join(backendDir, "llm", "llamaTokenizerWorkerPool.mjs"),
    join(backendDir, "llm", "tiktokenWorkerPool.mjs"),
  ],
  outdir: outDir,
  outExtension: { ".js": ".mjs" },
  banner: {
    js: 'import { createRequire } from "node:module"; const require = createRequire(import.meta.url);',
  },
  bundle: true,
  format: "esm",
  platform: "node",
  target: "node24",
  logLevel: "warning",
});

// Runtime wasm must match the bundled web-tree-sitter JS version:
// a stale vendored copy fails instantiation (missing env.abort import)
// and crashes the engine during indexing.
cpSync(
  join(
    dirname(
      createRequire(join(backendDir, "package.json")).resolve(
        "web-tree-sitter",
      ),
    ),
    "tree-sitter.wasm",
  ),
  join(outDir, "tree-sitter.wasm"),
);
cpSync(
  join(
    appDir,
    "node_modules",
    "jsdom",
    "lib",
    "jsdom",
    "living",
    "xhr",
    "xhr-sync-worker.js",
  ),
  join(outDir, "xhr-sync-worker.js"),
);
cpSync(
  join(
    dirname(
      createRequire(join(backendDir, "package.json")).resolve(
        "tree-sitter-wasms/package.json",
      ),
    ),
    "out",
  ),
  join(outDir, "tree-sitter-wasms"),
  { recursive: true, dereference: true },
);
const pdfjsDir = dirname(
  createRequire(join(backendDir, "package.json")).resolve(
    "pdfjs-dist/package.json",
  ),
);
for (const assets of ["cmaps", "standard_fonts", "wasm"]) {
  cpSync(join(pdfjsDir, assets), join(outDir, "pdfjs", assets), {
    recursive: true,
  });
}
// Copy the complete bundled models directory, manifest included.
// Copying only a named model folder left bundled-embedder.json behind,
// so the packaged and dev engines could not resolve the embedder and
// crashed during startup. Cleaning first also drops stale model files
// from an earlier bundle.
rmSync(join(appDir, "models"), { recursive: true, force: true });
cpSync(join(backendDir, "models"), join(appDir, "models"), {
  recursive: true,
});

// The packaged app has no node_modules for these: a bare import in a
// bundled worker is exactly the startup failure this bundling fixes.
for (const worker of [
  "llamaTokenizerWorkerPool.mjs",
  "tiktokenWorkerPool.mjs",
]) {
  const text = readFileSync(join(outDir, worker), "utf8");
  if (/from\s*["']workerpool["']|require\(["']workerpool["']\)/.test(text)) {
    throw new Error(`${worker} still imports bare "workerpool"`);
  }
}
