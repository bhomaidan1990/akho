import * as fs from "node:fs";
import * as path from "node:path";

import { getContinueGlobalPath } from "./paths";

/** Linux speech backends the safe-repair catalog may select (#396). */
export const SPEECH_BACKENDS = ["espeak", "espeak-ng", "spd-say"] as const;
export type SpeechBackend = (typeof SPEECH_BACKENDS)[number];

export function speechBackendStorePath(): string {
  return path.join(getContinueGlobalPath(), "speechBackend.json");
}

export function readPreferredSpeechBackend(
  storePath: string = speechBackendStorePath(),
): SpeechBackend | undefined {
  try {
    const parsed = JSON.parse(fs.readFileSync(storePath, "utf8")) as {
      backend?: unknown;
    };
    return (SPEECH_BACKENDS as readonly string[]).includes(
      parsed.backend as string,
    )
      ? (parsed.backend as SpeechBackend)
      : undefined;
  } catch {
    return undefined;
  }
}

export function writePreferredSpeechBackend(
  backend: SpeechBackend,
  storePath: string = speechBackendStorePath(),
): void {
  fs.mkdirSync(path.dirname(storePath), { recursive: true });
  fs.writeFileSync(storePath, JSON.stringify({ backend }, null, 2), {
    mode: 0o600,
  });
}

/** Real presence check: executable file on PATH, no shell involved. */
export function speechBackendPresent(
  backend: SpeechBackend,
  pathEnv: string = process.env.PATH ?? "",
): boolean {
  return pathEnv
    .split(path.delimiter)
    .filter(Boolean)
    .some((dir) => {
      try {
        fs.accessSync(path.join(dir, backend), fs.constants.X_OK);
        return true;
      } catch {
        return false;
      }
    });
}

export function presentSpeechBackends(
  pathEnv: string = process.env.PATH ?? "",
): SpeechBackend[] {
  return SPEECH_BACKENDS.filter((backend) =>
    speechBackendPresent(backend, pathEnv),
  );
}
