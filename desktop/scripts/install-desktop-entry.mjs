#!/usr/bin/env node
// Install a freedesktop entry + icon so Continue Desktop shows its
// real icon in the start menu / app grid instead of the generic
// gear used for unpackaged Electron dev launches. Linux only.
import { execFileSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import electron from "electron";

import { dataHomePath } from "./startPreflight.mjs";

if (process.platform !== "linux") {
  console.error("install-desktop-entry is Linux only");
  process.exit(1);
}
const appDir = dirname(dirname(fileURLToPath(import.meta.url)));
const iconSrc = join(appDir, "resources", "icon.png");
const mainJs = join(appDir, "out", "main.cjs");
if (!existsSync(iconSrc) || !existsSync(mainJs)) {
  console.error(
    "Build first: npm run build (needs resources/icon.png and out/main.cjs)",
  );
  process.exit(1);
}
const dataHome = dataHomePath(process.env, homedir());
const appsDir = join(dataHome, "applications");
mkdirSync(appsDir, { recursive: true });
// Install several hicolor sizes; resize with ImageMagick when
// available, otherwise copy the 512px source (GNOME scales it).
for (const size of [512, 256, 128, 64, 48]) {
  const iconDir = join(dataHome, "icons", "hicolor", size + "x" + size, "apps");
  mkdirSync(iconDir, { recursive: true });
  const dest = join(iconDir, "continue-desktop.png");
  let resized = false;
  if (size !== 512) {
    try {
      execFileSync("convert", [iconSrc, "-resize", size + "x" + size, dest]);
      resized = true;
    } catch {}
  }
  if (!resized) copyFileSync(iconSrc, dest);
}
try {
  execFileSync("gtk-update-icon-cache", [
    "-f",
    "-t",
    join(dataHome, "icons", "hicolor"),
  ]);
} catch {}
const entry = `[Desktop Entry]
Type=Application
Name=Continue Desktop
Comment=Continue desktop editor for local and bring-your-own-key LLMs
Exec=${electron} --class=continue-desktop ${mainJs} %U
Icon=continue-desktop
Terminal=false
Categories=Development;IDE;
StartupWMClass=continue-desktop
`;
const entryPath = join(appsDir, "continue-desktop.desktop");
writeFileSync(entryPath, entry);
console.log(`Installed ${entryPath} and icon continue-desktop.png`);
