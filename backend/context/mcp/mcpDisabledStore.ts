import * as fs from "node:fs";
import * as path from "node:path";
import { getContinueGlobalPath } from "../../util/paths";

/**
 * Servers the user disabled in the MCP manager / Tools settings.
 * Persisted by server name (the connection id) so disabling survives
 * config reloads and restarts instead of silently re-enabling.
 */
export function mcpDisabledStorePath(): string {
  return path.join(getContinueGlobalPath(), "mcpDisabledServers.json");
}

export function readDisabledMcpServers(
  storePath: string = mcpDisabledStorePath(),
): string[] {
  try {
    const parsed = JSON.parse(fs.readFileSync(storePath, "utf8"));
    return Array.isArray(parsed)
      ? parsed.filter((entry) => typeof entry === "string")
      : [];
  } catch {
    return [];
  }
}

export function isMcpServerDisabled(
  name: string,
  storePath: string = mcpDisabledStorePath(),
): boolean {
  return readDisabledMcpServers(storePath).includes(name);
}

export function setMcpServerDisabled(
  name: string,
  disabled: boolean,
  storePath: string = mcpDisabledStorePath(),
): string[] {
  const current = readDisabledMcpServers(storePath);
  const next = disabled
    ? Array.from(new Set([...current, name]))
    : current.filter((entry) => entry !== name);
  fs.mkdirSync(path.dirname(storePath), { recursive: true });
  fs.writeFileSync(storePath, JSON.stringify(next, null, 2), { mode: 0o600 });
  return next;
}

/** Re-key a persisted disabled choice after a manager rename. */
export function renameDisabledMcpServer(
  oldName: string,
  newName: string,
  storePath: string = mcpDisabledStorePath(),
): boolean {
  const current = readDisabledMcpServers(storePath);
  if (!current.includes(oldName)) {
    return false;
  }
  const next = Array.from(
    new Set(current.map((entry) => (entry === oldName ? newName : entry))),
  );
  fs.mkdirSync(path.dirname(storePath), { recursive: true });
  fs.writeFileSync(storePath, JSON.stringify(next, null, 2), { mode: 0o600 });
  return true;
}
