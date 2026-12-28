// Light packaging tests: no installs, no Electron download.
// Run: node --test desktop/scripts/build-desktop.test.mjs
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { buildPlan } from "./build-desktop.mjs";
import { assertInstalledVersion, satisfiesRange } from "./installedVersion.mjs";
import {
  normalizeVersion,
  resolveVersion,
  stampVersion,
  versionFromDescribe,
} from "./desktop-version.mjs";

const repoRoot = join(import.meta.dirname, "../..");
const desktopPkg = JSON.parse(
  readFileSync(join(repoRoot, "desktop/package.json"), "utf8"),
);
const desktopLock = JSON.parse(
  readFileSync(join(repoRoot, "desktop/package-lock.json"), "utf8"),
);

test("version floor: historical 0.x tags raise only the major to 2", () => {
  assert.equal(normalizeVersion("desktop-v0.10.0"), "2.10.0");
  assert.equal(normalizeVersion("v0.2.0"), "2.2.0");
  assert.equal(normalizeVersion("0.11.0"), "2.11.0");
  assert.equal(normalizeVersion("v2.2.3"), "2.2.3");
  assert.equal(normalizeVersion("vv2.2.2"), "2.2.2");
  assert.throws(() => normalizeVersion("not-a-version"));
});

test("version from git describe: exact tag and dev builds", () => {
  assert.equal(versionFromDescribe("desktop-v0.10.0-0-gabc1234"), "2.10.0");
  assert.equal(
    versionFromDescribe("desktop-v0.10.0-14-gb87d39d05"),
    "2.10.1-dev.14",
  );
  assert.equal(versionFromDescribe("garbage"), undefined);
});

test("resolveVersion never returns the 0.0.1 placeholder", () => {
  assert.equal(
    resolveVersion({ envVersion: "0.11.0", packageVersion: "0.0.1" }),
    "2.11.0",
  );
  assert.equal(resolveVersion({ packageVersion: "0.0.1" }), "2.0.0-dev.0");
  assert.equal(resolveVersion({ packageVersion: "2.10.0" }), "2.10.0");
});

test("committed desktop version is floored, not 0.0.1", () => {
  assert.notEqual(desktopPkg.version, "0.0.1");
  assert.ok(Number(desktopPkg.version.split(".")[0]) >= 2);
  assert.equal(desktopLock.version, desktopPkg.version);
  assert.equal(desktopLock.packages[""].version, desktopPkg.version);
});

test("desktop lock tracks the backend runtime dependencies", () => {
  const backend = JSON.parse(
    readFileSync(join(repoRoot, "backend/package.json"), "utf8"),
  );
  const core = desktopLock.packages["node_modules/core"];
  assert.equal(core.resolved, "file:../backend");
  assert.deepEqual(core.dependencies, backend.dependencies);
});

test("stampVersion writes package.json and lockfile roots", () => {
  const dir = mkdtempSync(join(tmpdir(), "desktop-version-"));
  writeFileSync(
    join(dir, "package.json"),
    JSON.stringify({ name: "x", version: "0.0.1" }),
  );
  writeFileSync(
    join(dir, "package-lock.json"),
    JSON.stringify({
      version: "0.0.1",
      packages: { "": { version: "0.0.1" } },
    }),
  );
  assert.equal(stampVersion("desktop-v0.12.0", dir), "2.12.0");
  assert.equal(
    JSON.parse(readFileSync(join(dir, "package.json"), "utf8")).version,
    "2.12.0",
  );
  const lock = JSON.parse(readFileSync(join(dir, "package-lock.json"), "utf8"));
  assert.equal(lock.version, "2.12.0");
  assert.equal(lock.packages[""].version, "2.12.0");
});

test("build plan enforces workspace -> desktop install -> backend -> chat -> desktop", () => {
  const ids = buildPlan({ dist: true, ci: true }).map((s) => s.id);
  const order = [
    "stamp-version",
    "native-install-workspace",
    "native-install-desktop",
    "backend-build",
    "chat-build",
    "desktop-build",
  ];
  assert.deepEqual(ids, order);
  const native = buildPlan({})
    .filter((s) => s.native)
    .map((s) => s.id);
  assert.deepEqual(native, [
    "native-install-workspace",
    "native-install-desktop",
  ]);
  // --skip-install drops installs but keeps build order.
  assert.deepEqual(
    buildPlan({ skipInstall: true }).map((s) => s.id),
    ["stamp-version", "backend-build", "chat-build", "desktop-build"],
  );
});

test("dry-run prints the ordered plan without executing it", () => {
  const out = execFileSync(
    process.execPath,
    [join(import.meta.dirname, "build-desktop.mjs"), "--dry-run", "--dist"],
    { encoding: "utf8" },
  );
  const positions = [
    "native-install-workspace",
    "native-install-desktop",
    "backend-build",
    "chat-build",
    "desktop-build",
  ].map((id) => out.indexOf(id));
  assert.ok(positions.every((p) => p >= 0));
  assert.deepEqual(
    [...positions].sort((a, b) => a - b),
    positions,
  );
});

test("asar is on and native/binary/worker/model paths are unpacked", () => {
  assert.equal(desktopPkg.build.asar, true);
  const unpack = desktopPkg.build.asarUnpack.join("\n");
  // Every esbuild-external native/binary dep in build-engine.mjs must
  // be reachable as a real file, not only inside app.asar.
  const engineBuild = readFileSync(
    join(import.meta.dirname, "build-engine.mjs"),
    "utf8",
  );
  const shellBuild = readFileSync(
    join(import.meta.dirname, "build-shell.mjs"),
    "utf8",
  );
  assert.ok(
    shellBuild.includes('"@vscode/ripgrep"'),
    "@vscode/ripgrep external in shell build, its ESM import.meta.url breaks the CJS main bundle",
  );
  assert.ok(
    unpack.includes("node_modules/@vscode/ripgrep*/**"),
    "ripgrep platform packages unpacked",
  );
  for (const external of [
    "@vscode/sqlite3",
    "@vscode/ripgrep",
    "@lancedb/lancedb",
    "@napi-rs/canvas",
    "onnxruntime-node",
    "node-pty",
    "@parcel/watcher",
    "puppeteer",
  ]) {
    assert.ok(engineBuild.includes(`"${external}"`), `${external} external`);
    const root = external.startsWith("@")
      ? external.split("/").slice(0, 2).join("/")
      : external;
    assert.ok(
      unpack.includes(root) ||
        unpack.includes(`${external.split("/")[0]}/**`) ||
        unpack.includes(`${external.split("/")[0]}*/`),
      `${external} covered by asarUnpack`,
    );
  }
  for (const pattern of [
    "models/**",
    "out/*.wasm",
    "out/tree-sitter-wasms/**",
    "out/pdfjs/**",
  ]) {
    assert.ok(unpack.includes(pattern), pattern);
  }
});

test("engine build copies the complete bundled models directory", () => {
  const engineBuild = readFileSync(
    join(import.meta.dirname, "build-engine.mjs"),
    "utf8",
  );
  assert.ok(engineBuild.includes('join(backendDir, "models")'));
  assert.ok(engineBuild.includes('join(appDir, "models")'));
  assert.ok(!engineBuild.includes("all-MiniLM-L6-v2"));
  assert.ok(
    existsSync(join(repoRoot, "backend/models/bundled-embedder.json")),
    "bundled embedder manifest ships with the model files",
  );
});

test("node-pty is pinned, rebuilt for Electron and unpacked from ASAR", () => {
  assert.equal(desktopPkg.dependencies["node-pty"], "1.2.0-beta.19");
  assert.equal(desktopPkg.devDependencies["@electron/rebuild"], "4.2.1");
  assert.equal(
    desktopPkg.scripts.postinstall,
    "electron-rebuild --force --only node-pty",
  );
  assert.equal(
    desktopLock.packages["node_modules/node-pty"]?.version,
    "1.2.0-beta.19",
  );
  assert.equal(
    desktopLock.packages["node_modules/node-pty/node_modules/node-addon-api"]
      ?.version,
    "7.1.1",
  );
  assert.equal(
    desktopLock.packages["node_modules/@electron/rebuild"]?.version,
    "4.2.1",
  );
  assert.ok(desktopPkg.allowScripts["node-pty@1.2.0-beta.19"]);
  assert.ok(desktopPkg.build.asarUnpack.includes("node_modules/node-pty/**"));
});

test("native rebuild uses a node-gyp compatible with the tar override", () => {
  // node-gyp 12 extracts Electron headers through the tar stream API that
  // tar 8 removed, so the tar ^8 security override breaks electron-rebuild
  // and electron-builder install-app-deps on a cold header cache.
  assert.equal(desktopPkg.overrides["node-gyp"], "^13.2.0");
  const locked = desktopLock.packages["node_modules/node-gyp"];
  assert.equal(locked?.version, "13.2.0");
  assert.match(locked?.dependencies?.tar ?? "", /^\^8\./);
  assert.match(desktopLock.packages["node_modules/tar"]?.version ?? "", /^8\./);
});

test("packages the pinned browser extension and fixed Native Messaging host outside asar", () => {
  const resources = desktopPkg.build.linux.extraResources ?? [];
  assert.equal(desktopPkg.build.extraResources, undefined);
  assert.equal(desktopPkg.build.win.extraResources, undefined);
  assert.deepEqual(desktopPkg.build.electronFuses, {
    runAsNode: true,
    enableNodeOptionsEnvironmentVariable: false,
    enableNodeCliInspectArguments: false,
    onlyLoadAppFromAsar: true,
  });
  assert.equal(
    desktopPkg.build.deb?.afterRemove,
    "resources/native-host/after-remove.sh",
  );
  const mainSource = readFileSync(
    join(repoRoot, "desktop/src/main/main.ts"),
    "utf8",
  );
  assert.match(
    mainSource,
    /process\.platform === "linux"\s*\?\s*\{\s*label: "Open Chrome pairing window\.\.\."/,
  );
  assert.ok(mainSource.includes('label: "Chrome pairing (Linux only)"'));
  const uninstallSource = readFileSync(
    join(repoRoot, "desktop/resources/native-host/after-remove.sh"),
    "utf8",
  );
  assert.ok(
    mainSource.includes(
      'join(process.resourcesPath, "native-host", "launcher.sh")',
    ),
  );
  assert.ok(
    uninstallSource.includes(
      '"path": "/opt/Continue Desktop/resources/native-host/launcher.sh"',
    ),
  );
  assert.ok(
    resources.some(
      (entry) =>
        entry.from === "out/native-host/launcher.sh" &&
        entry.to === "native-host/launcher.sh",
    ),
  );
  assert.ok(
    resources.some(
      (entry) =>
        entry.from === "out/native-host/native-host.cjs" &&
        entry.to === "native-host/native-host.cjs",
    ),
  );
  assert.ok(
    resources.some(
      (entry) =>
        entry.from === "out/browser-extension" &&
        entry.to === "browser-extension",
    ),
  );
  const files = desktopPkg.build.files.join("\n");
  assert.ok(files.includes("!out/browser-extension/**"));
  assert.ok(files.includes("!out/native-host/**"));
  assert.ok(files.includes("!out/native-host.cjs"));

  const launcher = readFileSync(
    join(repoRoot, "desktop/resources/native-host/launcher.sh"),
    "utf8",
  );
  const afterRemove = readFileSync(
    join(repoRoot, "desktop/resources/native-host/after-remove.sh"),
    "utf8",
  );
  execFileSync("sh", [
    "-n",
    join(repoRoot, "desktop/resources/native-host/launcher.sh"),
  ]);
  execFileSync("sh", [
    "-n",
    join(repoRoot, "desktop/resources/native-host/after-remove.sh"),
  ]);
  assert.ok(afterRemove.includes("com.continue.desktop.json"));
  assert.ok(
    afterRemove.includes(
      "/opt/Continue Desktop/resources/native-host/launcher.sh",
    ),
  );
  assert.ok(
    afterRemove.includes(
      "chrome-extension://pjnnfabgdliijhdadaiaagbagjgehfnf/",
    ),
  );
  assert.ok(
    afterRemove.includes(
      "update-alternatives --remove '${executable}' '/opt/${sanitizedProductName}/${executable}'",
    ),
  );
  assert.ok(
    afterRemove.includes("apparmor_profile='/etc/apparmor.d/${executable}'"),
  );
  assert.deepEqual(
    new Set(afterRemove.match(/\$\{[a-zA-Z]+\}/g)),
    new Set(["${executable}", "${sanitizedProductName}"]),
  );
  assert.ok(launcher.includes("ELECTRON_RUN_AS_NODE=1"));
  assert.ok(launcher.includes("CONTINUE_BROWSER_EXTENSION_ID="));
  assert.ok(launcher.includes('exec "$ELECTRON" "$HERE/native-host.cjs" "$@"'));

  const shellBuild = readFileSync(
    join(import.meta.dirname, "build-shell.mjs"),
    "utf8",
  );
  assert.ok(shellBuild.includes('src", "nativeHost", "main.mjs"'));
  assert.ok(shellBuild.includes('browser-extension", "dist"'));
});

test("bundled import.meta.url shim exports a string file URL", () => {
  const shim = readFileSync(
    join(repoRoot, "desktop/scripts/importMetaUrl.js"),
    "utf8",
  );
  // Evaluate the shim the way the CJS bundle sees it: require and
  // __filename are bundle globals.
  const evaluate = new Function(
    "require",
    "__filename",
    shim.replace("export var importMetaUrl", "var importMetaUrl") +
      "; return importMetaUrl;",
  );
  const value = evaluate(createRequire(import.meta.url), "/tmp/engine.cjs");
  assert.equal(typeof value, "string");
  assert.ok(value.startsWith("file:///tmp/engine.cjs"));
  // String consumers in the bundle must not throw.
  assert.equal(new URL(value).protocol, "file:");
});

test("installed version guard rejects stale runtime dependencies", () => {
  assert.equal(satisfiesRange("0.25.10", "^0.25.10"), true);
  assert.equal(satisfiesRange("0.25.99", "^0.25.10"), true);
  assert.equal(satisfiesRange("0.21.0", "^0.25.10"), false);
  assert.equal(satisfiesRange("0.26.0", "^0.25.10"), false);
  assert.equal(satisfiesRange("0.1.13", "^0.1.13"), true);
  assert.equal(satisfiesRange("0.2.0", "^0.1.13"), false);
  assert.equal(satisfiesRange("6.5.438", "^6.5.438"), true);
  assert.equal(satisfiesRange("7.0.0", "^6.5.438"), false);
  assert.equal(satisfiesRange("1.2.3", "1.2.3"), true);
  assert.equal(satisfiesRange("1.2.4", "~1.2.3"), true);
  assert.equal(satisfiesRange("1.3.0", "~1.2.3"), false);
  assert.throws(
    () => assertInstalledVersion("web-tree-sitter", "0.21.0", "^0.25.10"),
    /web-tree-sitter.*0\.21\.0.*\^0\.25\.10.*npm ci/s,
  );
  assert.doesNotThrow(() =>
    assertInstalledVersion("web-tree-sitter", "0.25.10", "^0.25.10"),
  );
});
