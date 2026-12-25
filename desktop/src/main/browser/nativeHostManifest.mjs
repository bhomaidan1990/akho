import {
  closeSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  openSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { randomUUID } from "node:crypto";

export const NATIVE_HOST_NAME = "com.continue.desktop";
export const BROWSER_EXTENSION_ID = "pjnnfabgdliijhdadaiaagbagjgehfnf";

function assertExtensionId(extensionId) {
  if (!/^[a-p]{32}$/.test(extensionId)) {
    throw new Error("Invalid Chrome extension ID");
  }
}

function assertDirectory(directory) {
  const stat = lstatSync(directory);
  if (!stat.isDirectory() || stat.isSymbolicLink()) {
    throw new Error("Native Messaging host directory is not trusted");
  }
  if (typeof process.getuid === "function" && stat.uid !== process.getuid()) {
    throw new Error("Native Messaging host directory has a different owner");
  }
}

function fsyncDirectory(directory) {
  const fd = openSync(directory, "r");
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

export function nativeHostManifestPath(configHome) {
  return join(
    configHome,
    "google-chrome",
    "NativeMessagingHosts",
    NATIVE_HOST_NAME + ".json",
  );
}

export function installNativeHostManifest({
  configHome,
  launcherPath,
  extensionId = BROWSER_EXTENSION_ID,
}) {
  assertExtensionId(extensionId);
  if (!configHome || !isAbsolute(configHome) || !launcherPath || !isAbsolute(launcherPath)) {
    throw new Error("Native Messaging host paths must be absolute");
  }
  if (resolve(launcherPath) !== launcherPath) {
    throw new Error("Native Messaging launcher path must be canonical");
  }

  const chromeDirectory = join(configHome, "google-chrome");
  const directory = dirname(nativeHostManifestPath(configHome));
  for (const candidate of [configHome, chromeDirectory, directory]) {
    mkdirSync(candidate, { recursive: true, mode: 0o700 });
    assertDirectory(candidate);
  }
  const manifestPath = nativeHostManifestPath(configHome);
  try {
    const stat = lstatSync(manifestPath);
    if (!stat.isFile() || stat.isSymbolicLink()) {
      throw new Error("Refusing to replace an untrusted Native Messaging manifest path");
    }
    if (typeof process.getuid === "function" && stat.uid !== process.getuid()) {
      throw new Error("Native Messaging manifest has a different owner");
    }
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  const allowedOrigins = ["chrome-extension://" + extensionId + "/"];
  const manifest = {
    name: NATIVE_HOST_NAME,
    description: "Continue Desktop browser bridge",
    path: launcherPath,
    type: "stdio",
    allowed_origins: allowedOrigins,
  };

  try {
    const current = JSON.parse(readFileSync(manifestPath, "utf8"));
    if (
      current.name !== NATIVE_HOST_NAME ||
      JSON.stringify(current.allowed_origins) !== JSON.stringify(allowedOrigins)
    ) {
      throw new Error("Refusing to overwrite an unrelated Native Messaging manifest");
    }
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }

  const temporaryPath = join(
    directory,
    "." + NATIVE_HOST_NAME + "." + process.pid + "." + randomUUID() + ".tmp",
  );
  const fd = openSync(temporaryPath, "wx", 0o600);
  try {
    writeFileSync(fd, JSON.stringify(manifest, null, 2) + "\n", "utf8");
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  try {
    renameSync(temporaryPath, manifestPath);
    fsyncDirectory(directory);
  } catch (error) {
    try { unlinkSync(temporaryPath); } catch {}
    throw error;
  }
  return manifestPath;
}

export function removeNativeHostManifest({
  configHome,
  extensionId = BROWSER_EXTENSION_ID,
}) {
  assertExtensionId(extensionId);
  const manifestPath = nativeHostManifestPath(configHome);
  try {
    const stat = lstatSync(manifestPath);
    if (
      !stat.isFile() ||
      stat.isSymbolicLink() ||
      (typeof process.getuid === "function" && stat.uid !== process.getuid())
    ) {
      return false;
    }
    const current = JSON.parse(readFileSync(manifestPath, "utf8"));
    if (
      current.name !== NATIVE_HOST_NAME ||
      JSON.stringify(current.allowed_origins) !==
        JSON.stringify(["chrome-extension://" + extensionId + "/"])
    ) {
      return false;
    }
    unlinkSync(manifestPath);
    fsyncDirectory(dirname(manifestPath));
    return true;
  } catch (error) {
    if (error.code === "ENOENT") return false;
    throw error;
  }
}
