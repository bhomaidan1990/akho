import assert from "node:assert/strict";
import {
  mkdtempSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  BROWSER_EXTENSION_ID,
  NATIVE_HOST_NAME,
  installNativeHostManifest,
  nativeHostManifestPath,
  removeNativeHostManifest,
} from "../src/main/browser/nativeHostManifest.mjs";

const directories = [];

function temporaryConfigHome() {
  const directory = mkdtempSync(join(tmpdir(), "continue-native-host-"));
  directories.push(directory);
  return directory;
}

test.afterEach(() => {
  for (const directory of directories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("installs an owner-only Chrome manifest for the pinned extension", () => {
  const configHome = temporaryConfigHome();
  const appDirectory = join(configHome, "app");
  mkdirSync(appDirectory);
  const launcherPath = join(appDirectory, "launcher.sh");
  writeFileSync(launcherPath, "#!/bin/sh\nexit 0\n");

  const manifestPath = installNativeHostManifest({ configHome, launcherPath });
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));

  assert.equal(manifest.name, NATIVE_HOST_NAME);
  assert.equal(manifest.path, launcherPath);
  assert.equal(manifest.type, "stdio");
  assert.deepEqual(manifest.allowed_origins, [
    "chrome-extension://" + BROWSER_EXTENSION_ID + "/",
  ]);
  assert.equal(statSync(manifestPath).mode & 0o777, 0o600);
});

test("updates only its own manifest during an application upgrade", () => {
  const configHome = temporaryConfigHome();
  const firstLauncher = join(configHome, "launcher-v1.sh");
  const secondLauncher = join(configHome, "launcher-v2.sh");
  writeFileSync(firstLauncher, "");
  writeFileSync(secondLauncher, "");

  const firstPath = installNativeHostManifest({
    configHome,
    launcherPath: firstLauncher,
  });
  const secondPath = installNativeHostManifest({
    configHome,
    launcherPath: secondLauncher,
  });

  assert.equal(firstPath, secondPath);
  assert.equal(
    JSON.parse(readFileSync(secondPath, "utf8")).path,
    secondLauncher,
  );
});

test("refuses to overwrite a manifest owned by another host", () => {
  const configHome = temporaryConfigHome();
  const directory = join(configHome, "google-chrome", "NativeMessagingHosts");
  mkdirSync(directory, { recursive: true });
  const manifestPath = nativeHostManifestPath(configHome);
  const original = {
    name: "another.application",
    path: "/opt/other/host",
    type: "stdio",
    allowed_origins: ["chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/"],
  };
  writeFileSync(manifestPath, JSON.stringify(original));
  const launcherPath = join(configHome, "launcher.sh");
  writeFileSync(launcherPath, "");

  assert.throws(
    () => installNativeHostManifest({ configHome, launcherPath }),
    /unrelated Native Messaging manifest/,
  );
  assert.deepEqual(JSON.parse(readFileSync(manifestPath, "utf8")), original);
});

test("removes only its own registration", () => {
  const configHome = temporaryConfigHome();
  const launcherPath = join(configHome, "launcher.sh");
  writeFileSync(launcherPath, "");
  const manifestPath = installNativeHostManifest({
    configHome,
    launcherPath,
  });

  assert.equal(removeNativeHostManifest({ configHome }), true);
  assert.equal(removeNativeHostManifest({ configHome }), false);
  assert.throws(() => readFileSync(manifestPath), /ENOENT/);
});

test("refuses to remove a symlinked Native Messaging manifest", () => {
  const configHome = temporaryConfigHome();
  const launcherPath = join(configHome, "launcher.sh");
  writeFileSync(launcherPath, "");
  const manifestPath = installNativeHostManifest({
    configHome,
    launcherPath,
  });
  const targetPath = join(configHome, "owned-manifest.json");
  renameSync(manifestPath, targetPath);
  symlinkSync(targetPath, manifestPath);

  assert.equal(removeNativeHostManifest({ configHome }), false);
  assert.equal(readFileSync(targetPath, "utf8").length > 0, true);
});
