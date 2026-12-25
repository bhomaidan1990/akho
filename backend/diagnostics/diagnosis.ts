/**
 * Deterministic root-cause reports from failure evidence (issue #395).
 *
 * Pure builder over ledger events. No model, no network, no mutation.
 * A root candidate must explain downstream events through the known
 * dependency graph or repeated precursor evidence. Time order alone
 * is never enough. Reports cite evidence event ids, state confidence
 * and unknowns, and suggest only allowlisted repair ids or a
 * code-fix area. Never a shell command or a patch.
 */
import type {
  DiagnosisConfidence,
  DiagnosisEvidence,
  DiagnosisReport,
  FailureEvent,
} from "@continuedev/shared/contracts/diagnostics";
import {
  normalizeFailureMessage,
  redactSecrets,
} from "@continuedev/shared/util/errorReport";
import {
  canExplain,
  classifyNode,
  type DependencyNode,
} from "./dependencyGraph";

export const ALLOWLISTED_REPAIR_IDS = new Set([
  "mcp-reconnect",
  "mcp-secret-reresolve",
  "speech-backend-select",
  "config-auth-dedupe",
  "provider-reconnect",
  "ssh-tunnel-restart",
  "session-save-retry",
]);

const CASCADE_GAP_MS = 10 * 60 * 1000;

export interface Cascade {
  key: string;
  events: FailureEvent[];
}

/** Group events into cascades by session, else engine generation. */
export function groupCascades(events: FailureEvent[]): Cascade[] {
  const sorted = [...events].sort((a, b) => a.timestamp - b.timestamp);
  const cascades: Cascade[] = [];
  for (const event of sorted) {
    const key =
      event.sessionFingerprint ??
      (event.engineGeneration !== undefined
        ? `engine-${event.engineGeneration}`
        : "unscoped");
    const open = [...cascades]
      .reverse()
      .find(
        (cascade) =>
          cascade.key === key &&
          event.timestamp -
            cascade.events[cascade.events.length - 1].timestamp <=
            CASCADE_GAP_MS,
      );
    if (open) open.events.push(event);
    else cascades.push({ key, events: [event] });
  }
  return cascades;
}

export interface PrecursorPattern {
  beforeFingerprint: string;
  afterFingerprint: string;
  cascadesWithBoth: number;
  cascadesWithAfter: number;
  reliability: number;
}

/** Fingerprint A reliably precedes fingerprint B across cascades. */
export function detectPrecursors(events: FailureEvent[]): PrecursorPattern[] {
  const cascades = groupCascades(events);
  const afterCounts = new Map<string, number>();
  const pairCounts = new Map<string, number>();
  for (const cascade of cascades) {
    const seenAfter = new Set<string>();
    const seenPairs = new Set<string>();
    cascade.events.forEach((event, index) => {
      seenAfter.add(event.fingerprint);
      for (const earlier of cascade.events.slice(0, index)) {
        if (earlier.fingerprint !== event.fingerprint) {
          seenPairs.add(`${earlier.fingerprint}->${event.fingerprint}`);
        }
      }
    });
    for (const fp of seenAfter) {
      afterCounts.set(fp, (afterCounts.get(fp) ?? 0) + 1);
    }
    for (const pair of seenPairs) {
      pairCounts.set(pair, (pairCounts.get(pair) ?? 0) + 1);
    }
  }
  const patterns: PrecursorPattern[] = [];
  for (const [pair, both] of pairCounts) {
    const [before, after] = pair.split("->");
    const afterTotal = afterCounts.get(after) ?? 0;
    patterns.push({
      beforeFingerprint: before,
      afterFingerprint: after,
      cascadesWithBoth: both,
      cascadesWithAfter: afterTotal,
      reliability: afterTotal ? both / afterTotal : 0,
    });
  }
  return patterns.sort((a, b) => b.cascadesWithBoth - a.cascadesWithBoth);
}

interface Candidate {
  fingerprint: string;
  node: DependencyNode;
  events: FailureEvent[];
  downstream: FailureEvent[];
  precursorLinks: number;
  score: number;
}

function scoreCandidates(events: FailureEvent[]): Candidate[] {
  const precursors = detectPrecursors(events);
  const cascades = groupCascades(events);
  const byFingerprint = new Map<string, FailureEvent[]>();
  for (const event of events) {
    const group = byFingerprint.get(event.fingerprint) ?? [];
    group.push(event);
    byFingerprint.set(event.fingerprint, group);
  }
  const candidates: Candidate[] = [];
  for (const [fingerprint, group] of byFingerprint) {
    const node = classifyNode(group[0]);
    const downstream = new Map<string, FailureEvent>();
    for (const cascade of cascades) {
      const firstIndex = cascade.events.findIndex(
        (event) => event.fingerprint === fingerprint,
      );
      if (firstIndex < 0) continue;
      for (const event of cascade.events.slice(firstIndex + 1)) {
        if (event.fingerprint === fingerprint) continue;
        const explainedByGraph = canExplain(node, classifyNode(event));
        const explainedByPrecursor = precursors.some(
          (pattern) =>
            pattern.beforeFingerprint === fingerprint &&
            pattern.afterFingerprint === event.fingerprint &&
            pattern.cascadesWithBoth >= 2 &&
            pattern.reliability >= 0.6,
        );
        if (explainedByGraph || explainedByPrecursor) {
          downstream.set(event.id, event);
        }
      }
    }
    const precursorLinks = precursors.filter(
      (pattern) =>
        pattern.beforeFingerprint === fingerprint &&
        pattern.cascadesWithBoth >= 2 &&
        pattern.reliability >= 0.6,
    ).length;
    const sessions = new Set(
      group.map((event) => event.sessionFingerprint).filter(Boolean),
    ).size;
    const severe = group.some((event) => event.severity === "severe");
    const score =
      downstream.size * 3 +
      precursorLinks * 4 +
      Math.min(group.length, 5) +
      Math.min(sessions, 3) +
      (severe ? 2 : 0) +
      (node === "unknown" ? -3 : 0);
    candidates.push({
      fingerprint,
      node,
      events: [...group].sort((a, b) => a.timestamp - b.timestamp),
      downstream: [...downstream.values()].sort(
        (a, b) => a.timestamp - b.timestamp,
      ),
      precursorLinks,
      score,
    });
  }
  return candidates.sort((a, b) => b.score - a.score);
}

interface KnownShape {
  rootKind: string;
  likelyRoot: string;
  repairId?: string;
  codeFixArea?: string;
  verificationCheck: string;
  unknowns: string[];
}

function knownShape(events: FailureEvent[]): KnownShape | undefined {
  const t = events
    .map(
      (event) =>
        `${event.source} ${event.message} ${event.toolName ?? ""} ${event.mcpServerId ?? ""}`,
    )
    .join(" ")
    .toLowerCase();
  if (/blender/.test(t) && /bridge|unavailable|connection refused/.test(t)) {
    return {
      rootKind: "mcp-bridge-unavailable",
      likelyRoot: "Blender bridge unavailable",
      repairId: "mcp-reconnect",
      verificationCheck:
        "Reconnect the Blender MCP server and confirm a read-only Blender tool call succeeds in the same session.",
      unknowns: [
        "Whether Blender itself was running when the bridge failed is not in the ledger.",
      ],
    };
  }
  if (/secret|keychain/.test(t) && /duplicate|apikey|authorization/.test(t)) {
    return {
      rootKind: "secret-auth-shape-mismatch",
      likelyRoot: "Secret name and auth shape mismatch",
      repairId: "mcp-secret-reresolve",
      verificationCheck:
        "Re-resolve the MCP secret and confirm the server config saves with a single auth block and the server connects.",
      unknowns: ["The exact stored secret name is not recorded, by design."],
    };
  }
  if (/espeak|spd-say|speech backend|tts/.test(t)) {
    return {
      rootKind: "missing-speech-backend",
      likelyRoot: "Missing speech backend",
      repairId: "speech-backend-select",
      verificationCheck:
        "Select an available speech backend and confirm one spoken response completes without a speech failure event.",
      unknowns: [
        "Which speech backends are installed on this machine is not in the ledger.",
      ],
    };
  }
  if (/history\/save|autosave|session.*save|chat.*save/.test(t)) {
    return {
      rootKind: "session-save-lifecycle-ordering",
      likelyRoot: "Session save lifecycle ordering during shutdown",
      codeFixArea: "backend history save and engine shutdown ordering",
      verificationCheck:
        "Close the app during an active chat, reopen it, and confirm the chat is present with no new session save failure event.",
      unknowns: [
        "Ledger evidence does not prove session file corruption.",
        "Whether the save raced engine shutdown or hit a filesystem error is not fully recorded.",
      ],
    };
  }
  return undefined;
}

function isShutdownNoise(events: FailureEvent[]): boolean {
  const hasEngineStop = events.some((event) =>
    /engine.*(stopped|stopping|restart|shutdown)|shutdown/.test(
      `${event.source} ${event.message} ${event.reason ?? ""}`.toLowerCase(),
    ),
  );
  const ipcOnly = events.every((event) =>
    /navigateto|ipc|engine|desktop/.test(
      `${event.source} ${event.message}`.toLowerCase(),
    ),
  );
  return hasEngineStop && ipcOnly;
}

function summary(event: FailureEvent): string {
  return normalizeFailureMessage(`${event.source}: ${event.message}`);
}

function redactReportText(text: string): string {
  return redactSecrets(text)
    .replace(/(?:~|\.{1,2})?\/[^\s"':]+(?:\/[^\s"':]+)*/g, "<path>")
    .replace(/[a-z]:\\[^\s"']+/gi, "<path>");
}

export function buildDiagnosisReport(
  allEvents: FailureEvent[],
  fingerprint: string,
): DiagnosisReport {
  const sorted = [...allEvents].sort((a, b) => a.timestamp - b.timestamp);
  const target = sorted.filter((event) => event.fingerprint === fingerprint);
  const correlated = groupCascades(sorted)
    .filter((cascade) =>
      cascade.events.some((event) => event.fingerprint === fingerprint),
    )
    .flatMap((cascade) => cascade.events);
  const pool = correlated.length ? correlated : sorted;
  const candidates = scoreCandidates(pool);
  const shutdownNoise = isShutdownNoise(pool);
  const shape = shutdownNoise ? undefined : knownShape(pool);

  // Prefer the candidate matching the known shape or the target issue,
  // then the highest scoring explainer. Downstream symptoms are never
  // promoted over an upstream candidate that explains them.
  const explainedFingerprints = new Set(
    candidates.flatMap((candidate) =>
      candidate.downstream.map((event) => event.fingerprint),
    ),
  );
  const ranked = candidates.filter(
    (candidate) =>
      candidate.downstream.length > 0 ||
      candidate.fingerprint === fingerprint ||
      !explainedFingerprints.has(candidate.fingerprint),
  );
  const top = ranked[0];
  const second = ranked[1];
  const conflicting =
    top !== undefined &&
    second !== undefined &&
    second.downstream.length > 0 &&
    top.score - second.score <= 1 &&
    top.fingerprint !== second.fingerprint;

  const shapeRootNodes: Record<string, DependencyNode[]> = {
    "mcp-bridge-unavailable": ["mcp-server"],
    "secret-auth-shape-mismatch": ["secret-store", "config"],
    "missing-speech-backend": ["speech-backend"],
    "session-save-lifecycle-ordering": ["session-save", "filesystem"],
  };
  const directEvents = shape
    ? pool.filter((event) =>
        (shapeRootNodes[shape.rootKind] ?? []).includes(classifyNode(event)),
      )
    : (top?.events ?? target);
  const downstreamEvents = top?.downstream ?? [];
  const evidenceEvents = [
    ...new Map(
      [...directEvents, ...downstreamEvents, ...target].map((event) => [
        event.id,
        event,
      ]),
    ).values(),
  ].sort((a, b) => a.timestamp - b.timestamp);

  const reasons: string[] = [];
  const unknowns: string[] = [...(shape?.unknowns ?? [])];
  let confidence: DiagnosisConfidence;
  let likelyRoot: string | null;
  let rootKind: string;

  if (shutdownNoise) {
    likelyRoot = null;
    rootKind = "engine-shutdown-noise";
    confidence = "high";
    reasons.push(
      "Events are engine shutdown followed by IPC errors only, with no recurring upstream failure.",
    );
    unknowns.push("No recurring root cause is supported by this evidence.");
  } else if (shape && evidenceEvents.length >= 2) {
    likelyRoot = shape.likelyRoot;
    rootKind = shape.rootKind;
    confidence =
      downstreamEvents.length > 0 || directEvents.length >= 2
        ? "high"
        : "medium";
    reasons.push(
      "Known incident shape matches ledger evidence through the dependency graph.",
    );
    if (downstreamEvents.length) {
      reasons.push(
        `${downstreamEvents.length} downstream event(s) are explained by this root and are not counted as independent causes.`,
      );
    }
  } else if (
    top &&
    top.node !== "unknown" &&
    top.downstream.length > 0 &&
    !conflicting
  ) {
    likelyRoot = `${top.node} failure: ${summary(top.events[0])}`;
    rootKind = `${top.node}-failure`;
    confidence =
      top.precursorLinks > 0 || top.events.length >= 3 ? "high" : "medium";
    reasons.push(
      "Root candidate explains downstream events through the dependency graph.",
    );
    if (top.precursorLinks > 0) {
      reasons.push(
        "Repeated precursor pattern: this failure reliably precedes the cascade.",
      );
    }
  } else {
    likelyRoot = null;
    rootKind = "insufficient-evidence";
    confidence = "low";
    reasons.push(
      conflicting
        ? "Two root candidates explain the evidence about equally well."
        : "Evidence does not connect a root to downstream failures through the dependency graph or a repeated precursor pattern.",
    );
    unknowns.push(
      "Which upstream dependency failed first is not established.",
      "Status snapshots for MCP, provider, and secret store at failure time are missing.",
    );
  }
  if (conflicting && confidence !== "low") {
    confidence = "low";
    reasons.push("A competing root candidate scores about equally.");
    unknowns.push("Competing root candidates cannot be separated yet.");
  }

  const directIds = new Set(directEvents.map((event) => event.id));
  const downstreamIds = new Set(downstreamEvents.map((event) => event.id));
  const evidence: DiagnosisEvidence[] = evidenceEvents.map((event) => ({
    eventId: event.id,
    timestamp: event.timestamp,
    source: event.source.slice(0, 128),
    category: event.category,
    role: downstreamIds.has(event.id)
      ? "downstream"
      : directIds.has(event.id)
        ? "direct"
        : "context",
    summary: summary(event),
  }));

  const relevant = target.length ? target : evidenceEvents;
  const firstSeen = relevant.length
    ? Math.min(...relevant.map((event) => event.timestamp))
    : 0;
  const lastSeen = relevant.length
    ? Math.max(...relevant.map((event) => event.timestamp))
    : 0;
  const sessionsAffected = new Set(
    evidenceEvents
      .map((event) => event.sessionFingerprint)
      .filter((value): value is string => value !== undefined),
  ).size;
  const recoveryRate = relevant.length
    ? relevant.filter((event) => event.recovery === "recovered").length /
      relevant.length
    : 0;

  const suggestedRepairId =
    shape?.repairId && ALLOWLISTED_REPAIR_IDS.has(shape.repairId)
      ? shape.repairId
      : undefined;
  const verificationCheck =
    shape?.verificationCheck ??
    (shutdownNoise
      ? "Restart the app and confirm no navigateTo IPC errors appear outside engine shutdown."
      : "Reproduce the failure once, apply the suggested fix area change, then confirm no new event with this fingerprint is recorded.");

  const report: DiagnosisReport = {
    fingerprint,
    likelyRoot,
    rootKind,
    confidence,
    confidenceReasons: reasons,
    unknowns,
    evidence,
    directFailures: directEvents.map(summary),
    downstreamSymptoms: downstreamEvents.map(summary),
    firstSeen,
    lastSeen,
    sessionsAffected,
    recoveryRate,
    recoveryWorks: recoveryRate >= 0.5,
    ...(suggestedRepairId ? { suggestedRepairId } : {}),
    ...(shape?.codeFixArea
      ? { codeFixArea: shape.codeFixArea }
      : likelyRoot && !suggestedRepairId
        ? { codeFixArea: "backend diagnostics evidence sources" }
        : {}),
    verificationCheck,
    markdown: "",
    githubIssueDraft: "",
  };
  report.markdown = redactReportText(renderMarkdown(report));
  report.githubIssueDraft = redactReportText(
    `Title: Diagnostics: ${likelyRoot ?? "unexplained recurring failure"}\n\n${renderMarkdown(report)}`,
  );
  return report;
}

function renderMarkdown(report: DiagnosisReport): string {
  const lines = [
    "# Diagnostics root-cause report",
    "",
    `Likely root: ${report.likelyRoot ?? "none supported by evidence"}`,
    `Confidence: ${report.confidence}`,
    ...report.confidenceReasons.map((reason) => `- ${reason}`),
    "",
    "## Unknowns",
    ...(report.unknowns.length
      ? report.unknowns.map((unknown) => `- ${unknown}`)
      : ["- none"]),
    "",
    "## Evidence",
    ...report.evidence.map(
      (event) =>
        `- ${new Date(event.timestamp).toISOString()} ${event.eventId} ${event.role} ${event.summary}`,
    ),
    "",
    "## Direct failures",
    ...(report.directFailures.length
      ? report.directFailures.map((item) => `- ${item}`)
      : ["- none"]),
    "",
    "## Downstream symptoms",
    ...(report.downstreamSymptoms.length
      ? report.downstreamSymptoms.map((item) => `- ${item}`)
      : ["- none"]),
    "",
    `First seen: ${report.firstSeen ? new Date(report.firstSeen).toISOString() : "unknown"}`,
    `Last seen: ${report.lastSeen ? new Date(report.lastSeen).toISOString() : "unknown"}`,
    `Sessions affected: ${report.sessionsAffected}`,
    `Recovery rate: ${Math.round(report.recoveryRate * 100)}%`,
    report.suggestedRepairId
      ? `Suggested repair id: ${report.suggestedRepairId}`
      : `Suggested code-fix area: ${report.codeFixArea ?? "not established"}`,
    `Verification check: ${report.verificationCheck}`,
  ];
  return lines.join("\n");
}
