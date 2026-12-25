import { randomUUID } from "node:crypto";
import {
  linkSync,
  mkdirSync,
  readFileSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Return the anonymous installation identifier shared by the desktop main
 * process and engine. It is random, stable for this userData directory, and
 * never derived from host or account attributes.
 *
 * A hard link publishes the fully-written temporary file atomically and
 * with create-if-absent semantics, so simultaneous engine starts converge
 * on the same identifier instead of replacing one another's value.
 */
export function getOrCreateInstallationId(userDataDir: string): string {
  mkdirSync(userDataDir, { recursive: true });
  const idPath = join(userDataDir, "installation-id");

  const readExisting = (): string => {
    const id = readFileSync(idPath, "utf8").trim();
    if (!UUID_PATTERN.test(id)) {
      throw new Error("Stored Continue installation ID is invalid");
    }
    return id;
  };

  try {
    return readExisting();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      throw error;
    }
  }

  const id = randomUUID();
  const temporaryPath = join(
    userDataDir,
    `.installation-id.${process.pid}.${randomUUID()}.tmp`,
  );
  writeFileSync(temporaryPath, `${id}\n`, {
    encoding: "utf8",
    flag: "wx",
    mode: 0o600,
  });

  try {
    try {
      linkSync(temporaryPath, idPath);
      return id;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") {
        throw error;
      }
      return readExisting();
    }
  } finally {
    unlinkSync(temporaryPath);
  }
}
