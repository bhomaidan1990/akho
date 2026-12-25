#!/usr/bin/env node
// Desktop version stamping.
//
// The committed desktop/package.json version is only a floor-era
// placeholder; real builds stamp the version from git tags (or from
// DESKTOP_VERSION in CI, where the release workflow computes the next
// version) so local `npm run dist` artifacts are never "0.0.1".
//
// Version floor: this fork never ships 0.x/1.x. Historical tags
// (desktop-v0.10.0, v0.2.0) are floored by raising only the major to 2,
// keeping minor/patch (0.10.0 -> 2.10.0, 0.2.0 -> 2.2.0). Tags already
// at major >= 2 (v2.2.3, vv2.2.2) pass through unchanged.
//
// Usage:
//   node desktop/scripts/desktop-version.mjs              # print resolved version
//   node desktop/scripts/desktop-version.mjs --write      # stamp package.json + lock
//   node desktop/scripts/desktop-version.mjs --version X  # floor/normalize X, print
//   DESKTOP_VERSION=0.11.0 node desktop/scripts/desktop-version.mjs --write
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export const VERSION_FLOOR_MAJOR = 2;
export const PLACEHOLDER_VERSION = "0.0.1";

export const desktopDir = join(dirname(fileURLToPath(import.meta.url)), "..");
const repoRoot = dirname(desktopDir);

/** Parse "desktop-v0.10.0" / "vv2.2.2" / "v2.2.3" / "2.2.3-rc.1". */
export function parseVersionInput(input) {
  if (typeof input !== "string") return undefined;
  const cleaned = input
    .trim()
    .replace(/^desktop-v/, "")
    .replace(/^v+/, "");
  const match = cleaned.match(
    /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/,
  );
  if (!match) return undefined;
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    prerelease: match[4] ?? "",
  };
}

export function formatVersion({ major, minor, patch, prerelease }) {
  return `${major}.${minor}.${patch}${prerelease ? `-${prerelease}` : ""}`;
}

/** Raise major to the floor, keeping minor/patch/prerelease. */
export function floorVersion(parsed) {
  return {
    ...parsed,
    major: Math.max(parsed.major, VERSION_FLOOR_MAJOR),
  };
}

export function normalizeVersion(input) {
  const parsed = parseVersionInput(input);
  if (!parsed) {
    throw new Error(`desktop-version: cannot parse version "${input}"`);
  }
  return formatVersion(floorVersion(parsed));
}

/**
 * `git describe --tags --long` output, e.g. "desktop-v0.10.0-14-gb87d39d".
 * Exact tag -> floored tag version. Ahead of tag -> next patch as a
 * -dev.<count> prerelease, so dev artifacts sort before the release
 * that the workflow will compute from the same tag.
 */
export function versionFromDescribe(describe) {
  const match = String(describe ?? "")
    .trim()
    .match(/^(.+)-(\d+)-g[0-9a-f]+$/i);
  if (!match) return undefined;
  const parsed = parseVersionInput(match[1]);
  if (!parsed) return undefined;
  const floored = floorVersion(parsed);
  const count = Number(match[2]);
  if (count === 0) return formatVersion(floored);
  if (floored.prerelease) {
    return formatVersion({
      ...floored,
      prerelease: `${floored.prerelease}.dev.${count}`,
    });
  }
  return formatVersion({
    ...floored,
    patch: floored.patch + 1,
    prerelease: `dev.${count}`,
  });
}

export function resolveVersion({ envVersion, describe, packageVersion } = {}) {
  if (envVersion) return normalizeVersion(envVersion);
  const fromGit = versionFromDescribe(describe);
  if (fromGit) return fromGit;
  // No git/tags (e.g. source tarball): never resurrect the 0.0.1
  // placeholder; stamp an explicit floor-era dev version instead.
  if (!packageVersion || packageVersion === PLACEHOLDER_VERSION) {
    return `${VERSION_FLOOR_MAJOR}.0.0-dev.0`;
  }
  return normalizeVersion(packageVersion);
}

export function gitDescribe(cwd = repoRoot) {
  try {
    return execFileSync(
      "git",
      [
        "describe",
        "--tags",
        "--long",
        "--match",
        "desktop-v*",
        "--match",
        "v*",
      ],
      { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] },
    ).trim();
  } catch {
    return undefined;
  }
}

/** Stamp version into desktop/package.json and its lockfile roots. */
export function stampVersion(version, dir = desktopDir) {
  const normalized = normalizeVersion(version);
  for (const file of ["package.json", "package-lock.json"]) {
    const path = join(dir, file);
    const json = JSON.parse(readFileSync(path, "utf8"));
    json.version = normalized;
    if (json.packages?.[""]) json.packages[""].version = normalized;
    writeFileSync(path, `${JSON.stringify(json, null, 2)}\n`);
  }
  return normalized;
}

function main(argv) {
  const args = new Set(argv);
  const versionFlag = argv.indexOf("--version");
  const explicit =
    versionFlag >= 0 ? argv[versionFlag + 1] : process.env.DESKTOP_VERSION;
  const pkg = JSON.parse(
    readFileSync(join(desktopDir, "package.json"), "utf8"),
  );
  const version = resolveVersion({
    envVersion: explicit,
    describe: explicit ? undefined : gitDescribe(),
    packageVersion: pkg.version,
  });
  if (args.has("--write")) {
    stampVersion(version);
    console.error(`desktop-version: stamped ${version}`);
  }
  console.log(version);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2));
}
