/**
 * Allowlisted safe repairs with rollback (issue #396).
 *
 * Contract for every repair: preview the exact change, require
 * approval of that specific preview token, back up before mutation
 * and fail closed when backup cannot be created or verified, apply
 * through existing services, run a real targeted health check, roll
 * back automatically on health failure or apply error, record the
 * outcome in the failure ledger and audit log, one attempt only.
 *
 * No shell command, patch text, or arbitrary path is accepted from
 * the caller, a diagnosis, or the ledger. Params are typed and
 * validated before any mutation. Unknown repair ids are rejected.
 */
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";

import type {
  DiagnosticsMode,
  HealthCheckResult,
  RepairApplyInput,
  RepairApplyResult,
  RepairId,
  RepairPreview,
  RepairPreviewInput,
} from "@continuedev/shared/contracts/diagnostics";
import { redactSecrets } from "@continuedev/shared/util/errorReport";

import { SPEECH_BACKENDS, type SpeechBackend } from "../util/speechBackend";

export const IMPLEMENTED_REPAIR_IDS: readonly RepairId[] = [
  "mcp-reconnect",
  "mcp-disable",
  "corrupt-session-quarantine",
  "speech-backend-select",
];

export interface RepairServices {
  mode: () => DiagnosticsMode;
  /** Existing MCP manager operations. */
  mcpStatus: (serverId: string) => string | undefined;
  mcpReconnect: (serverId: string) => Promise<void>;
  mcpSetEnabled: (serverId: string, enabled: boolean) => Promise<void>;
  mcpDisabledStorePath: string;
  sessionsDir: string;
  quarantineDir: string;
  speechStorePath: string;
  speechPresent: (backend: SpeechBackend) => boolean;
  writeSpeechBackend: (backend: SpeechBackend) => void;
  backupDir: string;
  recordLedger: (repairId: string, outcome: string, detail: string) => void;
  recordAudit: (
    repairId: string,
    outcome: string,
    detail: string,
  ) => Promise<void>;
  now?: () => number;
}

const SAFE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

interface ValidatedRepair {
  repairId: RepairId;
  title: string;
  preview: string;
  healthCheckId: string;
  params: Record<string, string>;
}

function validate(
  services: RepairServices,
  input: RepairPreviewInput,
): ValidatedRepair {
  if (!input || typeof input !== "object") {
    throw new Error("Repair request must be an object.");
  }
  const repairId = input.repairId as RepairId;
  if (!IMPLEMENTED_REPAIR_IDS.includes(repairId)) {
    throw new Error(
      `Unknown repair id: ${String(input.repairId).slice(0, 64)}`,
    );
  }
  const params = input.params ?? {};
  if (typeof params !== "object" || Array.isArray(params)) {
    throw new Error("Repair params must be an object.");
  }
  const keys = Object.keys(params).sort();
  const expectKeys = (expected: string[]) => {
    if (keys.join(",") !== [...expected].sort().join(",")) {
      throw new Error(
        `Repair ${repairId} accepts only params: ${expected.join(", ")}.`,
      );
    }
  };
  const safeId = (name: string): string => {
    const value = params[name];
    if (typeof value !== "string" || !SAFE_ID_RE.test(value)) {
      throw new Error(`Repair param ${name} is invalid.`);
    }
    return value;
  };

  switch (repairId) {
    case "mcp-reconnect": {
      expectKeys(["serverId"]);
      const serverId = safeId("serverId");
      if (services.mcpStatus(serverId) === undefined) {
        throw new Error(`MCP server ${serverId} is not configured.`);
      }
      return {
        repairId,
        title: "Reconnect MCP server",
        preview: `Restart the MCP server "${serverId}" through the MCP manager. No config file changes. Health check: server status must become connected.`,
        healthCheckId: "mcp-status",
        params: { serverId },
      };
    }
    case "mcp-disable": {
      expectKeys(["serverId"]);
      const serverId = safeId("serverId");
      if (services.mcpStatus(serverId) === undefined) {
        throw new Error(`MCP server ${serverId} is not configured.`);
      }
      return {
        repairId,
        title: "Disable MCP server",
        preview: `Disable the MCP server "${serverId}" and persist that choice in the disabled-servers store. The previous store is backed up first. Health check: server must report disabled.`,
        healthCheckId: "mcp-status",
        params: { serverId },
      };
    }
    case "corrupt-session-quarantine": {
      expectKeys(["sessionId"]);
      const sessionId = safeId("sessionId");
      const file = path.join(services.sessionsDir, `${sessionId}.json`);
      if (!fs.existsSync(file)) {
        throw new Error(`Session ${sessionId} does not exist.`);
      }
      let corrupt = false;
      try {
        JSON.parse(fs.readFileSync(file, "utf8"));
      } catch {
        corrupt = true;
      }
      if (!corrupt) {
        throw new Error(
          `Session ${sessionId} parses as valid JSON, quarantine refused.`,
        );
      }
      return {
        repairId,
        title: "Quarantine corrupt session",
        preview: `Move the corrupt session file for "${sessionId}" into the diagnostics quarantine folder, preserving its exact bytes. Nothing is deleted. Health check: session store writable and corrupt file gone.`,
        healthCheckId: "session-store",
        params: { sessionId },
      };
    }
    case "speech-backend-select": {
      expectKeys(["backend"]);
      const backend = params.backend;
      if (!(SPEECH_BACKENDS as readonly string[]).includes(backend)) {
        throw new Error(
          `Speech backend must be one of: ${SPEECH_BACKENDS.join(", ")}.`,
        );
      }
      return {
        repairId,
        title: "Select speech backend",
        preview: `Set the preferred speech backend to "${backend}". The previous selection is backed up first. Health check: the ${backend} executable must be present on PATH.`,
        healthCheckId: "speech-backend",
        params: { backend },
      };
    }
  }
}

function previewToken(validated: ValidatedRepair): string {
  const canonical = JSON.stringify({
    repairId: validated.repairId,
    params: validated.params,
    preview: validated.preview,
  });
  return createHash("sha256").update(canonical).digest("hex");
}

export function previewRepair(
  services: RepairServices,
  input: RepairPreviewInput,
): RepairPreview {
  const validated = validate(services, input);
  return {
    repairId: validated.repairId,
    title: validated.title,
    preview: validated.preview,
    previewToken: previewToken(validated),
    healthCheckId: validated.healthCheckId,
  };
}

interface FileBackup {
  /** Original path, or undefined when the file did not exist. */
  originalPath: string;
  existed: boolean;
  backupPath?: string;
  sha256?: string;
}

function backupFile(
  services: RepairServices,
  originalPath: string,
): FileBackup {
  if (!fs.existsSync(originalPath)) {
    return { originalPath, existed: false };
  }
  const bytes = fs.readFileSync(originalPath);
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  fs.mkdirSync(services.backupDir, { recursive: true, mode: 0o700 });
  const backupPath = path.join(
    services.backupDir,
    `${path.basename(originalPath)}.${sha256.slice(0, 12)}.bak`,
  );
  fs.writeFileSync(backupPath, bytes, { mode: 0o600 });
  const verify = createHash("sha256")
    .update(fs.readFileSync(backupPath))
    .digest("hex");
  if (verify !== sha256) {
    throw new Error("Backup verification failed, repair blocked.");
  }
  return { originalPath, existed: true, backupPath, sha256 };
}

function restoreFile(backup: FileBackup): void {
  if (!backup.existed) {
    fs.rmSync(backup.originalPath, { force: true });
    return;
  }
  const bytes = fs.readFileSync(backup.backupPath!);
  fs.mkdirSync(path.dirname(backup.originalPath), { recursive: true });
  fs.writeFileSync(backup.originalPath, bytes, { mode: 0o600 });
  const verify = createHash("sha256")
    .update(fs.readFileSync(backup.originalPath))
    .digest("hex");
  if (verify !== backup.sha256) {
    throw new Error("Rollback byte verification failed.");
  }
}

function health(
  services: RepairServices,
  id: string,
  ok: boolean,
  detail: string,
): HealthCheckResult {
  return {
    id,
    title: id,
    status: ok ? "PASS" : "FAIL",
    timestamp: (services.now ?? Date.now)(),
    detail: redactSecrets(detail).slice(0, 300),
  };
}

export async function applyRepair(
  services: RepairServices,
  input: RepairApplyInput,
): Promise<RepairApplyResult> {
  const record = async (result: RepairApplyResult) => {
    services.recordLedger(result.repairId, result.outcome, result.detail);
    await services
      .recordAudit(result.repairId, result.outcome, result.detail)
      .catch(() => undefined);
    return result;
  };

  let validated: ValidatedRepair;
  try {
    validated = validate(services, input);
  } catch (error) {
    return record({
      repairId: String(input?.repairId ?? "unknown").slice(0, 64),
      outcome: "rejected",
      detail: error instanceof Error ? error.message : String(error),
    });
  }

  if (services.mode() !== "safe-repairs") {
    return record({
      repairId: validated.repairId,
      outcome: "rejected",
      detail:
        "Safe repairs are off. Turn on Allow safe repairs in Diagnostics first.",
    });
  }
  if (
    input.approved !== true ||
    input.previewToken !== previewToken(validated)
  ) {
    return record({
      repairId: validated.repairId,
      outcome: "rejected",
      detail:
        "Specific approval of this exact preview is required. Blanket consent is not accepted.",
    });
  }

  const { repairId, params } = validated;
  let backup: FileBackup | undefined;
  let previousMcpStatus: string | undefined;
  let quarantinePath: string | undefined;

  const rollback = async (): Promise<void> => {
    if (repairId === "corrupt-session-quarantine" && quarantinePath) {
      const original = path.join(
        services.sessionsDir,
        `${params.sessionId}.json`,
      );
      if (fs.existsSync(quarantinePath)) {
        fs.renameSync(quarantinePath, original);
      }
      if (backup) restoreFile(backup);
      return;
    }
    if (repairId === "mcp-disable") {
      await services
        .mcpSetEnabled(params.serverId, previousMcpStatus !== "disabled")
        .catch(() => undefined);
      if (backup) restoreFile(backup);
      return;
    }
    if (repairId === "mcp-reconnect") {
      if (
        previousMcpStatus === "disabled" ||
        previousMcpStatus === "not-connected"
      ) {
        await services
          .mcpSetEnabled(params.serverId, previousMcpStatus !== "disabled")
          .catch(() => undefined);
      }
      return;
    }
    if (backup) restoreFile(backup);
  };

  try {
    // Backup before mutation, fail closed.
    if (repairId === "mcp-disable") {
      previousMcpStatus = services.mcpStatus(params.serverId);
      backup = backupFile(services, services.mcpDisabledStorePath);
    } else if (repairId === "speech-backend-select") {
      backup = backupFile(services, services.speechStorePath);
    } else if (repairId === "corrupt-session-quarantine") {
      backup = backupFile(
        services,
        path.join(services.sessionsDir, `${params.sessionId}.json`),
      );
    } else {
      previousMcpStatus = services.mcpStatus(params.serverId);
      // No file state: the backup is the recorded previous status,
      // verified readable before mutation.
      if (previousMcpStatus === undefined) {
        throw new Error("Cannot back up previous MCP status, repair blocked.");
      }
    }
  } catch (error) {
    return record({
      repairId,
      outcome: "failed",
      detail: `Backup failed, repair blocked before mutation: ${
        error instanceof Error ? error.message : String(error)
      }`,
      backupClass: "diagnostics backup folder",
    });
  }

  let healthResult: HealthCheckResult;
  try {
    if (repairId === "mcp-reconnect") {
      await services.mcpReconnect(params.serverId);
      const status = services.mcpStatus(params.serverId);
      healthResult = health(
        services,
        "mcp-status",
        status === "connected",
        `MCP server ${params.serverId} status after reconnect: ${status ?? "unknown"}.`,
      );
    } else if (repairId === "mcp-disable") {
      await services.mcpSetEnabled(params.serverId, false);
      const status = services.mcpStatus(params.serverId);
      healthResult = health(
        services,
        "mcp-status",
        status === "disabled",
        `MCP server ${params.serverId} status after disable: ${status ?? "unknown"}.`,
      );
    } else if (repairId === "corrupt-session-quarantine") {
      fs.mkdirSync(services.quarantineDir, { recursive: true, mode: 0o700 });
      quarantinePath = path.join(
        services.quarantineDir,
        `${params.sessionId}.${(services.now ?? Date.now)()}.json.quarantine`,
      );
      fs.renameSync(
        path.join(services.sessionsDir, `${params.sessionId}.json`),
        quarantinePath,
      );
      const gone = !fs.existsSync(
        path.join(services.sessionsDir, `${params.sessionId}.json`),
      );
      let writable = false;
      try {
        const probe = path.join(
          services.sessionsDir,
          `.health-probe-${process.pid}`,
        );
        fs.writeFileSync(probe, "ok", { mode: 0o600 });
        fs.rmSync(probe, { force: true });
        writable = true;
      } catch {
        writable = false;
      }
      healthResult = health(
        services,
        "session-store",
        gone && writable,
        gone
          ? "Corrupt session quarantined with bytes preserved, session store writable."
          : "Corrupt session file still present after quarantine.",
      );
    } else {
      const backend = params.backend as SpeechBackend;
      services.writeSpeechBackend(backend);
      const present = services.speechPresent(backend);
      healthResult = health(
        services,
        "speech-backend",
        present,
        present
          ? `Speech backend ${backend} is present on PATH.`
          : `Speech backend ${backend} was not found on PATH.`,
      );
    }
  } catch (error) {
    try {
      await rollback();
    } catch (rollbackError) {
      return record({
        repairId,
        outcome: "rollback-failed",
        detail: `Repair failed and rollback failed. Backup is preserved in the diagnostics backup folder. Apply error: ${
          error instanceof Error ? error.message : String(error)
        }. Rollback error: ${
          rollbackError instanceof Error
            ? rollbackError.message
            : String(rollbackError)
        }`,
        backupClass: "diagnostics backup folder",
      });
    }
    return record({
      repairId,
      outcome: "rolled-back",
      detail: `Repair failed and previous state was restored: ${
        error instanceof Error ? error.message : String(error)
      }`,
      backupClass: "diagnostics backup folder",
    });
  }

  if (healthResult.status !== "PASS") {
    try {
      await rollback();
    } catch (rollbackError) {
      return record({
        repairId,
        outcome: "rollback-failed",
        detail: `Health check failed and rollback failed. Backup is preserved in the diagnostics backup folder. Rollback error: ${
          rollbackError instanceof Error
            ? rollbackError.message
            : String(rollbackError)
        }`,
        health: healthResult,
        backupClass: "diagnostics backup folder",
      });
    }
    return record({
      repairId,
      outcome: "rolled-back",
      detail: `Health check failed, previous state restored byte for byte. ${healthResult.detail}`,
      health: healthResult,
      backupClass: "diagnostics backup folder",
    });
  }

  return record({
    repairId,
    outcome: "applied",
    detail: `Repair applied and health check passed. ${healthResult.detail}`,
    health: healthResult,
    backupClass: "diagnostics backup folder",
  });
}
