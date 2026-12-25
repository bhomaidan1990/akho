import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { dirname } from "node:path";
import { z } from "zod";

const settingsSchema = z.looseObject({
  ollamaUrl: z.string().optional(),
  recent: z.array(z.string()).optional(),
  providers: z
    .array(
      z.looseObject({
        id: z.string(),
        provider: z.string(),
        title: z.string(),
        models: z.array(z.string()),
      }),
    )
    .optional(),
});

export function readSettingsFile<T extends object>(
  path: string,
  defaults: T,
): T {
  if (!existsSync(path)) return defaults;
  try {
    const saved = settingsSchema.parse(JSON.parse(readFileSync(path, "utf8")));
    return { ...defaults, ...saved };
  } catch {
    const aside = `${path}.corrupt-${Date.now()}`;
    renameSync(path, aside);
    console.error(`Settings are not valid; kept a copy at ${aside}`);
    return defaults;
  }
}

export function writeSettingsFile(path: string, settings: object) {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.tmp`;
  writeFileSync(tmp, JSON.stringify(settings, null, 2), { mode: 0o600 });
  renameSync(tmp, path);
}
