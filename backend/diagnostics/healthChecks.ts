/**
 * Health-check registry (issue #396).
 *
 * Real checks only. A check that was not run is NOT RUN, never PASS.
 * Every dependency is injected so tests use temp dirs and fixtures,
 * and core wires the real services.
 */
import * as fs from "node:fs";
import * as path from "node:path";

import type {
  HealthCheckResult,
  HealthStatus,
} from "@continuedev/shared/contracts/diagnostics";
import { redactSecrets } from "@continuedev/shared/util/errorReport";

export interface HealthDeps {
  /** Resolves when config parses, rejects or returns errors otherwise. */
  checkConfig: () => Promise<string[]>;
  sessionsDir: string;
  verifyAudit: () => Promise<{ ok: boolean; error?: string }>;
  /** MCP connection id to status, from the real manager. */
  mcpStatuses: () => { id: string; status: string }[];
  presentSpeechBackends: () => string[];
  preferredSpeechBackend: () => string | undefined;
  workspaceDirs: () => Promise<string[]>;
  now?: () => number;
}

function result(
  deps: HealthDeps,
  id: string,
  title: string,
  status: HealthStatus,
  detail: string,
  suggestedRepairId?: string,
): HealthCheckResult {
  return {
    id,
    title,
    status,
    timestamp: (deps.now ?? Date.now)(),
    detail: redactSecrets(detail).slice(0, 300),
    ...(suggestedRepairId ? { suggestedRepairId } : {}),
  };
}

function writableDir(dir: string): boolean {
  try {
    fs.mkdirSync(dir, { recursive: true });
    const probe = path.join(dir, `.health-probe-${process.pid}`);
    fs.writeFileSync(probe, "ok", { mode: 0o600 });
    fs.rmSync(probe, { force: true });
    return true;
  } catch {
    return false;
  }
}

export async function runHealthChecks(
  deps: HealthDeps,
): Promise<HealthCheckResult[]> {
  const checks: HealthCheckResult[] = [];

  checks.push(
    result(
      deps,
      "engine",
      "Engine reachable",
      "PASS",
      "Core answered the health request.",
    ),
  );

  try {
    const errors = await deps.checkConfig();
    checks.push(
      errors.length === 0
        ? result(
            deps,
            "config-parse",
            "Config parse",
            "PASS",
            "Config parsed with no errors.",
          )
        : result(
            deps,
            "config-parse",
            "Config parse",
            "FAIL",
            `Config has ${errors.length} error(s): ${errors[0]}`,
          ),
    );
  } catch (error) {
    checks.push(
      result(
        deps,
        "config-parse",
        "Config parse",
        "FAIL",
        error instanceof Error ? error.message : String(error),
      ),
    );
  }

  checks.push(
    result(
      deps,
      "secret-store",
      "Secret store available",
      "NOT RUN",
      "The secret store lives in the desktop main process (OS keychain) and the engine has no probe for it.",
    ),
  );

  checks.push(
    writableDir(deps.sessionsDir)
      ? result(
          deps,
          "session-store",
          "Session store writable",
          "PASS",
          "Sessions folder accepted a probe write.",
        )
      : result(
          deps,
          "session-store",
          "Session store writable",
          "FAIL",
          "Sessions folder is not writable.",
          "corrupt-session-quarantine",
        ),
  );

  try {
    const verification = await deps.verifyAudit();
    checks.push(
      verification.ok
        ? result(
            deps,
            "audit-chain",
            "Audit chain verification",
            "PASS",
            "Durable audit log hash chain verified.",
          )
        : result(
            deps,
            "audit-chain",
            "Audit chain verification",
            "FAIL",
            verification.error ?? "Audit chain verification failed.",
          ),
    );
  } catch (error) {
    checks.push(
      result(
        deps,
        "audit-chain",
        "Audit chain verification",
        "FAIL",
        error instanceof Error ? error.message : String(error),
      ),
    );
  }

  const mcp = deps.mcpStatuses();
  if (mcp.length === 0) {
    checks.push(
      result(
        deps,
        "mcp-status",
        "MCP server status",
        "SKIPPED",
        "No MCP servers are configured.",
      ),
    );
  } else {
    const failing = mcp.filter(
      (server) => server.status === "error" || server.status === "failed",
    );
    checks.push(
      failing.length === 0
        ? result(
            deps,
            "mcp-status",
            "MCP server status",
            "PASS",
            `${mcp.length} MCP server(s), none in error state.`,
          )
        : result(
            deps,
            "mcp-status",
            "MCP server status",
            "FAIL",
            `MCP server(s) in error state: ${failing.map((s) => s.id).join(", ")}.`,
            "mcp-reconnect",
          ),
    );
  }

  const speech = deps.presentSpeechBackends();
  const preferred = deps.preferredSpeechBackend();
  checks.push(
    speech.length > 0
      ? result(
          deps,
          "speech-backend",
          "Speech backend present",
          "PASS",
          `Present: ${speech.join(", ")}${preferred ? `. Preferred: ${preferred}.` : "."}`,
        )
      : result(
          deps,
          "speech-backend",
          "Speech backend present",
          "FAIL",
          "No espeak, espeak-ng, or spd-say executable found on PATH.",
          "speech-backend-select",
        ),
  );

  try {
    const dirs = await deps.workspaceDirs();
    if (dirs.length === 0) {
      checks.push(
        result(
          deps,
          "workspace-writable",
          "Workspace writable",
          "NOT RUN",
          "No workspace folder is open.",
        ),
      );
    } else {
      const bad = dirs.filter((dir) => !writableDir(dir));
      checks.push(
        bad.length === 0
          ? result(
              deps,
              "workspace-writable",
              "Workspace writable",
              "PASS",
              `${dirs.length} workspace folder(s) accepted a probe write.`,
            )
          : result(
              deps,
              "workspace-writable",
              "Workspace writable",
              "FAIL",
              `${bad.length} workspace folder(s) are not writable.`,
            ),
      );
    }
  } catch (error) {
    checks.push(
      result(
        deps,
        "workspace-writable",
        "Workspace writable",
        "FAIL",
        error instanceof Error ? error.message : String(error),
      ),
    );
  }

  checks.push(
    result(
      deps,
      "provider-ssh-probe",
      "Provider or SSH tunnel probe",
      "NOT RUN",
      "Network probes are opt-in and no cached probe result exists.",
    ),
  );
  checks.push(
    result(
      deps,
      "ibus",
      "IBus socket connectable",
      "NOT RUN",
      "No IBus probe is wired into the engine health registry.",
    ),
  );

  return checks;
}

/** Targeted single check by id, used after a repair. */
export async function runHealthCheck(
  deps: HealthDeps,
  checkId: string,
): Promise<HealthCheckResult> {
  const checks = await runHealthChecks(deps);
  return (
    checks.find((check) => check.id === checkId) ?? {
      id: checkId,
      title: checkId,
      status: "NOT RUN" as const,
      timestamp: (deps.now ?? Date.now)(),
      detail: "Unknown health check id.",
    }
  );
}
