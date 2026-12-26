import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";

const MARKER = ".bundled-skill.json";

function readMarker(dir: string): string | undefined {
  try {
    return readFileSync(join(dir, MARKER), "utf8");
  } catch {
    return undefined;
  }
}

/**
 * Install bundled skills discovered from sourceDir. Skill identity
 * and preload behavior come from each SKILL.md frontmatter metadata,
 * never from a hardcoded name list. A marker records the bundled
 * content hash so updated bundled skills refresh on upgrade, while a
 * user-edited copy whose marker was removed is left untouched.
 */
export function installBundledSkills(sourceDir: string, targetDir: string) {
  for (const skill of readdirSync(sourceDir, { withFileTypes: true })) {
    if (!skill.isDirectory()) continue;
    const source = join(sourceDir, skill.name);
    const files = readdirSync(source, { withFileTypes: true }).filter(
      (file) => file.isFile(),
    );
    const contents = files.map((file) => ({
      name: file.name,
      data: readFileSync(join(source, file.name)),
    }));
    const marker = JSON.stringify({
      bundled: skill.name,
      files: contents.map(({ name, data }) => [name, data.length]),
      hash: contents
        .reduce((acc, { data }) => acc + data.toString("utf8"), "")
        .split("")
        .reduce((acc, ch) => (acc * 31 + ch.charCodeAt(0)) >>> 0, 7)
        .toString(16),
    });
    const target = join(targetDir, skill.name);
    if (existsSync(target)) {
      const existing = readMarker(target);
      if (existing === undefined || existing === marker) {
        continue;
      }
      rmSync(target, { recursive: true, force: true });
    }
    const staging = `${target}.installing-${process.pid}`;
    rmSync(staging, { recursive: true, force: true });
    mkdirSync(staging, { recursive: true });
    for (const { name, data } of contents) {
      writeFileSync(join(staging, name), data);
    }
    writeFileSync(join(staging, MARKER), marker);
    renameSync(staging, target);
  }
}
