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

export function installBundledSkills(sourceDir: string, targetDir: string) {
  for (const skill of readdirSync(sourceDir, { withFileTypes: true })) {
    const target = join(targetDir, skill.name);
    if (!skill.isDirectory() || existsSync(target)) continue;
    const staging = `${target}.installing-${process.pid}`;
    rmSync(staging, { recursive: true, force: true });
    mkdirSync(staging, { recursive: true });
    for (const file of readdirSync(join(sourceDir, skill.name), {
      withFileTypes: true,
    })) {
      if (!file.isFile()) continue;
      writeFileSync(
        join(staging, file.name),
        readFileSync(join(sourceDir, skill.name, file.name)),
      );
    }
    renameSync(staging, target);
  }
}
