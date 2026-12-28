import type {
  PlanDocument,
  PlanTask,
  PlanTaskContextBudget,
  PlanTaskStatus,
} from "../index";
import {
  DECOMPOSITION_CAPS,
  WRITE_CAPABILITIES,
} from "../subagents/decompositionPlan";
import { RESULT_CAPS, workerResultSchema } from "../subagents/workerResult";

/**
 * PLAN.md is the handoff artifact between Plan and Act.
 *
 * Plan mode writes it, the user may edit it in any editor, Act parses it
 * back before starting, and each task session rewrites the checkboxes as
 * its task changes status. The format is deliberately plain markdown:
 * headings for the sections, one checkbox line per task, and indented
 * detail lines under each task. Machine-readable identity (plan id, task
 * ids, status, check command) rides in HTML comments so a human edit of
 * the visible text never loses the link to the structured plan.
 *
 * Metadata parsing is strict and position-aware: only the plan comment
 * before the Objective section and the last task comment on a checkbox
 * line are machine metadata. Ordinary markdown that merely resembles
 * metadata, including fenced code and indented description lines, stays
 * ordinary text. Corrupted metadata is rejected instead of coerced, so
 * legitimate task identities are never silently replaced. Metadata an
 * editor stripped is never silent either: identity is reattached from
 * the structured plan only when the match is unambiguous (unique title,
 * or the single unmatched task), with a warning on the parsed plan;
 * ambiguous matches block with an actionable error instead of guessing.
 */

const RESERVED_DETAIL = /^Continue (files|result|check|acceptance|depends on):/;

function checkbox(status: PlanTaskStatus): string {
  return status === "completed" ? "[x]" : "[ ]";
}

function statusSuffix(status: PlanTaskStatus): string {
  return status === "pending" || status === "completed"
    ? ""
    : ` (${status.replace("_", " ")})`;
}

export function renderPlanMarkdown(plan: PlanDocument): string {
  const meta = JSON.stringify({
    id: plan.id,
    status: plan.status,
    tools: plan.tools ?? [],
    skills: plan.skills ?? [],
    decisions: plan.decisions ?? [],
  });
  const lines: string[] = [
    `# ${plan.title}`,
    "",
    `<!-- continue-plan: ${meta} -->`,
    "",
    "## Objective",
    "",
    plan.objective,
    "",
    "## Summary",
    "",
    plan.summary,
    "",
  ];
  if (plan.originalRequest?.trim()) {
    // Blockquoted so headings or fences inside the verbatim request can
    // never be mistaken for plan structure.
    lines.push(
      "## Original request",
      "",
      ...plan.originalRequest
        .trim()
        .split("\n")
        .map((line) => (line ? `> ${line}` : ">")),
      "",
    );
  }
  if (plan.decisions?.length) {
    lines.push(
      "## Decisions",
      "",
      ...plan.decisions.map((decision) => `- ${decision}`),
      "",
    );
  }
  lines.push("## Tasks", "");
  for (const task of plan.tasks) {
    const taskMeta = JSON.stringify({
      id: task.id,
      status: task.status,
      files: task.files,
      ...(task.execution && task.execution !== "agent"
        ? { execution: task.execution }
        : {}),
      ...(task.writeCapabilities?.length
        ? { writeCapabilities: task.writeCapabilities }
        : {}),
      ...(task.writeBudget ? { writeBudget: task.writeBudget } : {}),
      ...(task.risk ? { risk: task.risk } : {}),
      ...(task.writeDispatchId
        ? { writeDispatchId: task.writeDispatchId }
        : {}),
      ...(task.writeWorkerRunId
        ? { writeWorkerRunId: task.writeWorkerRunId }
        : {}),
      ...(task.writeApplyState
        ? { writeApplyState: task.writeApplyState }
        : {}),
      ...(task.dependencies?.length ? { dependencies: task.dependencies } : {}),
      ...(task.acceptanceCriteria?.length
        ? { acceptanceCriteria: task.acceptanceCriteria }
        : {}),
      ...(task.contextBudget ? { contextBudget: task.contextBudget } : {}),
      ...(task.result ? { result: task.result } : {}),
      ...(task.context ? { context: task.context } : {}),
      ...(task.researchResult ? { researchResult: task.researchResult } : {}),
      ...(task.attempts ? { attempts: task.attempts } : {}),
      ...(task.check
        ? { check: task.check.command, exitCode: task.check.exitCode }
        : {}),
    });
    lines.push(
      `- ${checkbox(task.status)} ${task.title}${statusSuffix(task.status)} <!-- continue-task: ${taskMeta} -->`,
    );
    if (task.description.trim()) {
      for (const line of task.description.trim().split("\n")) {
        if (!line) {
          lines.push("");
        } else if (RESERVED_DETAIL.test(line)) {
          // Extra indent marks reserved-looking description text as text.
          lines.push(`    ${line}`);
        } else {
          lines.push(`  ${line}`);
        }
      }
    }
    if (task.files.length > 0) {
      lines.push(`  Continue files: ${task.files.join(", ")}`);
    }
    for (const criterion of task.acceptanceCriteria ?? []) {
      lines.push(`  Continue acceptance: ${criterion}`);
    }
    if (task.dependencies?.length) {
      lines.push(`  Continue depends on: ${task.dependencies.join(", ")}`);
    }
    if (task.result) {
      lines.push(`  Continue result: ${task.result.replace(/\n/g, " ")}`);
    }
    if (task.check) {
      lines.push(
        `  Continue check: \`${task.check.command}\` (expected exit code ${task.check.exitCode})`,
      );
    }
    lines.push("");
  }
  lines.push("## Risks and constraints", "");
  lines.push(
    ...(plan.risks.length > 0
      ? plan.risks.map((risk) => `- ${risk}`)
      : ["- None specified."]),
    "",
    "## Testing and validation",
    "",
    ...(plan.testStrategy.length > 0
      ? plan.testStrategy.map((test) => `- ${test}`)
      : ["- Derive an appropriate validation strategy from the repository."]),
    "",
  );
  if (plan.skills?.length) {
    lines.push(
      `Skills: ${plan.skills.join(", ")}. Read each one with read_skill before the task that needs it.`,
      "",
    );
  }
  if (plan.tools?.length) {
    lines.push(`Tools the plan expects to use: ${plan.tools.join(", ")}.`, "");
  }
  return lines.join("\n");
}

function isFence(line: string): boolean {
  return /^\s*(```|~~~)/.test(line);
}

function sectionBody(lines: string[], heading: string): string {
  let inFence = false;
  let start = -1;
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index];
    if (isFence(line)) inFence = !inFence;
    if (!inFence && line.trim() === `## ${heading}`) {
      start = index;
      break;
    }
  }
  if (start === -1) return "";
  const body: string[] = [];
  inFence = false;
  for (const line of lines.slice(start + 1)) {
    if (isFence(line)) inFence = !inFence;
    if (!inFence && /^##\s/.test(line)) break;
    body.push(line);
  }
  return body.join("\n").trim();
}

function listItems(body: string): string[] {
  const items: string[] = [];
  let inFence = false;
  for (const line of body.split("\n")) {
    if (isFence(line)) inFence = !inFence;
    if (inFence) continue;
    const item = line.match(/^\s*-\s+(.*)$/)?.[1]?.trim();
    if (
      item &&
      item !== "None specified." &&
      !item.startsWith("Derive an appropriate validation strategy")
    ) {
      items.push(item);
    }
  }
  return items;
}

function manualTaskId(title: string, description: string): string {
  let hash = 2166136261;
  for (const char of `${title}\n${description}`) {
    hash ^= char.codePointAt(0) ?? 0;
    hash = Math.imul(hash, 16777619);
  }
  return `task-manual-${(hash >>> 0).toString(36)}`;
}

const TASK_STATUSES: PlanTaskStatus[] = [
  "pending",
  "in_progress",
  "completed",
  "blocked",
];

/**
 * Extract one metadata comment. JSON is scanned with brace balancing that
 * respects strings, so braces and comment markers inside string values
 * cannot truncate it. Returns the parsed value and the text with only
 * that comment removed.
 */
function extractMeta(
  text: string,
  kind: "continue-plan" | "continue-task",
  last: boolean,
): { meta: any; text: string } | undefined {
  const marker = `<!-- ${kind}:`;
  const start = last ? text.lastIndexOf(marker) : text.indexOf(marker);
  if (start === -1) return undefined;
  let index = start + marker.length;
  while (index < text.length && /\s/.test(text[index])) index++;
  if (text[index] !== "{") {
    throw new Error(`PLAN.md has malformed ${kind} metadata.`);
  }
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (; index < text.length; index++) {
    const char = text[index];
    if (inString) {
      if (escaped) escaped = false;
      else if (char === "\\") escaped = true;
      else if (char === '"') inString = false;
      continue;
    }
    if (char === '"') inString = true;
    else if (char === "{") depth++;
    else if (char === "}") {
      depth--;
      if (depth === 0) break;
    }
  }
  if (depth !== 0) {
    throw new Error(`PLAN.md has malformed ${kind} metadata.`);
  }
  const jsonEnd = index + 1;
  const close = text.indexOf("-->", jsonEnd);
  if (close === -1 || text.slice(jsonEnd, close).trim() !== "") {
    throw new Error(`PLAN.md has malformed ${kind} metadata.`);
  }
  let meta: any;
  try {
    meta = JSON.parse(text.slice(start + marker.length, jsonEnd).trim());
  } catch {
    throw new Error(`PLAN.md has malformed ${kind} metadata.`);
  }
  if (!meta || typeof meta !== "object" || Array.isArray(meta)) {
    throw new Error(`PLAN.md has malformed ${kind} metadata.`);
  }
  return {
    meta,
    text: `${text.slice(0, start)}${text.slice(close + 3)}`.trim(),
  };
}

function metaStringArray(
  meta: any,
  field: string,
  owner: string,
): string[] | undefined {
  if (meta[field] === undefined) return undefined;
  if (
    !Array.isArray(meta[field]) ||
    meta[field].some(
      (item: unknown) => typeof item !== "string" || !item.trim(),
    )
  ) {
    throw new Error(
      `PLAN.md ${owner} metadata field "${field}" must be an array of strings.`,
    );
  }
  return meta[field];
}

function metaContextBudget(meta: any): PlanTaskContextBudget | undefined {
  if (meta.contextBudget === undefined) return undefined;
  const budget = meta.contextBudget;
  const sources = budget?.sources;
  const truncatedSections = budget?.truncatedSections;
  const valid =
    budget &&
    typeof budget.sessionId === "string" &&
    budget.sessionId &&
    [
      budget.packetChars,
      budget.estimatedTokens,
      budget.dependencyResults,
    ].every((value) => Number.isInteger(value) && value >= 0) &&
    (truncatedSections === undefined ||
      (Array.isArray(truncatedSections) &&
        truncatedSections.length <= 8 &&
        truncatedSections.every(
          (section: unknown) =>
            typeof section === "string" &&
            section.length > 0 &&
            section.length <= 100,
        ))) &&
    sources &&
    ["objective", "decisions", "dependencies", "task"].every(
      (key) => Number.isInteger(sources[key]) && sources[key] >= 0,
    ) &&
    (sources.originalRequest === undefined ||
      (Number.isInteger(sources.originalRequest) &&
        sources.originalRequest >= 0));
  if (!valid) {
    throw new Error(
      'PLAN.md task metadata field "contextBudget" is malformed.',
    );
  }
  return {
    ...budget,
    sources: { originalRequest: 0, ...budget.sources },
  };
}

function metaTaskContext(meta: any): PlanTask["context"] {
  if (meta.context === undefined) return undefined;
  if (
    typeof meta.context !== "string" ||
    meta.context.length > DECOMPOSITION_CAPS.maxTaskContextChars
  ) {
    throw new Error(
      'PLAN.md task metadata field "context" is malformed or too large.',
    );
  }
  return meta.context;
}

function metaResearchResult(meta: any): PlanTask["researchResult"] {
  if (meta.researchResult === undefined) return undefined;
  const parsed = workerResultSchema.safeParse(meta.researchResult);
  if (!parsed.success) {
    throw new Error(
      'PLAN.md task metadata field "researchResult" is malformed.',
    );
  }
  const historicalEvidenceNotice =
    "Evidence was loaded from editable PLAN.md and is historical; reopen the source before treating it as verified.";
  return {
    ...parsed.data,
    findings: parsed.data.findings.map((finding) => ({
      ...finding,
      evidence: finding.evidence.map((evidence) => ({
        ...evidence,
        verified: false,
      })),
    })),
    blockers: [
      ...parsed.data.blockers.slice(0, RESULT_CAPS.maxBlockers - 1),
      historicalEvidenceNotice,
    ],
  };
}

function metaWriteBudget(meta: any): PlanTask["writeBudget"] {
  if (meta.writeBudget === undefined) return undefined;
  const budget = meta.writeBudget;
  const valid =
    budget &&
    typeof budget === "object" &&
    Number.isInteger(budget.contextTokens) &&
    budget.contextTokens >= 1 &&
    budget.contextTokens <= 200000 &&
    Number.isInteger(budget.toolCalls) &&
    budget.toolCalls >= 1 &&
    budget.toolCalls <= 100 &&
    Number.isInteger(budget.timeSeconds) &&
    budget.timeSeconds >= 1 &&
    budget.timeSeconds <= 3600 &&
    (budget.costUsd === undefined ||
      (typeof budget.costUsd === "number" &&
        Number.isFinite(budget.costUsd) &&
        budget.costUsd >= 0 &&
        budget.costUsd <= 1000));
  if (!valid) {
    throw new Error('PLAN.md task metadata field "writeBudget" is malformed.');
  }
  return {
    contextTokens: budget.contextTokens,
    toolCalls: budget.toolCalls,
    timeSeconds: budget.timeSeconds,
    ...(budget.costUsd !== undefined ? { costUsd: budget.costUsd } : {}),
  };
}

function metaWriteApplyState(meta: any): PlanTask["writeApplyState"] {
  const value = meta.writeApplyState;
  if (value === undefined) return undefined;
  if (
    value !== "pending" &&
    value !== "applied" &&
    value !== "rejected" &&
    value !== "abandoned" &&
    value !== "conflict"
  ) {
    throw new Error(
      'PLAN.md task metadata field "writeApplyState" is malformed.',
    );
  }
  return value;
}

/**
 * Parse a PLAN.md back into a PlanDocument. `base` supplies identity and
 * timestamps for fields markdown does not carry; visible text in the file
 * wins, so user edits in an editor are honored. Throws with a readable
 * message on malformed input: Act must never start from a broken plan.
 */
export function parsePlanMarkdown(
  markdown: string,
  base: PlanDocument,
): PlanDocument {
  const lines = markdown.split("\n");
  let inFence = false;
  let title: string | undefined;
  for (const line of lines) {
    if (isFence(line)) inFence = !inFence;
    if (!inFence && /^#\s+/.test(line)) {
      title = line.replace(/^#\s+/, "").trim();
      break;
    }
  }
  if (!title) {
    throw new Error("PLAN.md has no '# Title' heading.");
  }
  const objective = sectionBody(lines, "Objective");
  const summary = sectionBody(lines, "Summary");
  if (!objective || !summary) {
    throw new Error("PLAN.md needs non-empty Objective and Summary sections.");
  }

  const tasksBody = sectionBody(lines, "Tasks");
  const tasks: PlanTask[] = [];
  const taskHasIdentity: boolean[] = [];
  const markdownWarnings: string[] = [];
  let current: PlanTask | undefined;
  let currentHasIdentity = false;
  let descriptionLines: string[] = [];
  let visibleAcceptance: string[] = [];
  let visibleDependencies: string[] | undefined;
  const flush = () => {
    if (!current) return;
    current.description = descriptionLines.join("\n").trim();
    if (
      current.execution === "write" &&
      (!current.writeCapabilities?.length || !current.writeBudget)
    ) {
      throw new Error(
        `PLAN.md write task "${current.title}" needs non-empty writeCapabilities and a bounded writeBudget. No write worker will start.`,
      );
    }
    if (
      current.execution !== "write" &&
      (current.writeCapabilities !== undefined ||
        current.writeBudget !== undefined ||
        current.writeDispatchId !== undefined ||
        current.writeWorkerRunId !== undefined ||
        current.writeApplyState !== undefined)
    ) {
      throw new Error(
        `PLAN.md task "${current.title}" contains write metadata without execution "write".`,
      );
    }
    if (visibleAcceptance.length) {
      current.acceptanceCriteria = visibleAcceptance;
    }
    if (visibleDependencies) current.dependencies = visibleDependencies;
    if (!current.id) {
      current.id = manualTaskId(current.title, current.description);
    }
    if (!current.title || !current.description) {
      throw new Error(
        `PLAN.md task "${current.title || "?"}" needs a title and a description.`,
      );
    }
    tasks.push(current);
    taskHasIdentity.push(currentHasIdentity);
    current = undefined;
    currentHasIdentity = false;
    descriptionLines = [];
    visibleAcceptance = [];
    visibleDependencies = undefined;
  };

  inFence = false;
  for (const line of tasksBody.split("\n")) {
    const wasFence = inFence;
    if (isFence(line.trim())) inFence = !inFence;
    const taskMatch =
      !wasFence && !inFence ? line.match(/^-\s+\[( |x|X)\]\s+(.*)$/) : null;
    if (taskMatch) {
      flush();
      const checked = taskMatch[1].toLowerCase() === "x";
      let text = taskMatch[2].trim();
      let meta: any = {};
      const extracted = extractMeta(text, "continue-task", true);
      if (extracted) {
        meta = extracted.meta;
        text = extracted.text;
      }
      const suffix = text.match(/\s+\((in progress|blocked)\)$/);
      const suffixStatus = suffix
        ? (suffix[1].replace(" ", "_") as PlanTaskStatus)
        : undefined;
      if (suffix) text = text.slice(0, suffix.index).trim();
      if (meta.status !== undefined && !TASK_STATUSES.includes(meta.status)) {
        throw new Error(
          `PLAN.md task "${text}" has malformed metadata status.`,
        );
      }
      if (
        meta.id !== undefined &&
        (typeof meta.id !== "string" || !meta.id.trim())
      ) {
        throw new Error(`PLAN.md task "${text}" has malformed metadata id.`);
      }
      if (
        meta.execution !== undefined &&
        meta.execution !== "agent" &&
        meta.execution !== "research" &&
        meta.execution !== "write"
      ) {
        throw new Error(
          `PLAN.md task "${text}" has malformed metadata execution.`,
        );
      }
      if (meta.result !== undefined && typeof meta.result !== "string") {
        throw new Error(
          `PLAN.md task "${text}" has malformed metadata result.`,
        );
      }
      if (
        meta.attempts !== undefined &&
        (!Number.isInteger(meta.attempts) || meta.attempts < 0)
      ) {
        throw new Error(
          `PLAN.md task "${text}" has malformed metadata attempts.`,
        );
      }
      if (
        meta.check !== undefined &&
        (typeof meta.check !== "string" || !meta.check.trim())
      ) {
        throw new Error(`PLAN.md task "${text}" has malformed metadata check.`);
      }
      if (meta.exitCode !== undefined && !Number.isInteger(meta.exitCode)) {
        throw new Error(
          `PLAN.md task "${text}" has malformed metadata exitCode.`,
        );
      }
      const metaWriteCapabilities = metaStringArray(
        meta,
        "writeCapabilities",
        "task",
      );
      if (
        metaWriteCapabilities?.some(
          (capability) => !WRITE_CAPABILITIES.includes(capability as never),
        ) ||
        (metaWriteCapabilities &&
          new Set(metaWriteCapabilities).size !== metaWriteCapabilities.length)
      ) {
        throw new Error(
          `PLAN.md task "${text}" has invalid writeCapabilities metadata.`,
        );
      }
      const metaWriteBudgetValue = metaWriteBudget(meta);
      const metaRisk = meta.risk as PlanTask["risk"];
      if (
        metaRisk !== undefined &&
        metaRisk !== "low" &&
        metaRisk !== "normal" &&
        metaRisk !== "high"
      ) {
        throw new Error(`PLAN.md task "${text}" has malformed risk metadata.`);
      }
      if (
        meta.writeDispatchId !== undefined &&
        (typeof meta.writeDispatchId !== "string" ||
          !/^plan-write-[A-Za-z0-9._:-]{1,112}$/.test(meta.writeDispatchId))
      ) {
        throw new Error(
          `PLAN.md task "${text}" has malformed writeDispatchId metadata.`,
        );
      }
      if (
        meta.writeWorkerRunId !== undefined &&
        (typeof meta.writeWorkerRunId !== "string" ||
          !meta.writeWorkerRunId.trim() ||
          meta.writeWorkerRunId.length > 128 ||
          !/^[A-Za-z0-9._:-]+$/.test(meta.writeWorkerRunId))
      ) {
        throw new Error(
          `PLAN.md task "${text}" has malformed writeWorkerRunId metadata.`,
        );
      }
      const metaWriteApplyStateValue = metaWriteApplyState(meta);
      if (
        meta.execution === "write" &&
        (!metaWriteCapabilities?.length || !metaWriteBudgetValue)
      ) {
        throw new Error(
          `PLAN.md write task "${text}" needs non-empty writeCapabilities and a bounded writeBudget. No write worker will start.`,
        );
      }
      if (
        meta.execution !== "write" &&
        (metaWriteCapabilities !== undefined ||
          metaWriteBudgetValue !== undefined ||
          meta.writeDispatchId !== undefined ||
          meta.writeWorkerRunId !== undefined ||
          metaWriteApplyStateValue !== undefined)
      ) {
        throw new Error(
          `PLAN.md task "${text}" contains write metadata without execution "write".`,
        );
      }
      const metaFiles = metaStringArray(meta, "files", "task");
      const metaDependencies = metaStringArray(meta, "dependencies", "task");
      const metaAcceptance = metaStringArray(
        meta,
        "acceptanceCriteria",
        "task",
      );
      const metaStatus = meta.status as PlanTaskStatus | undefined;
      // The visible checkbox is what the user sees and edits, so it wins
      // over stored metadata; the suffix carries in-progress/blocked.
      const status: PlanTaskStatus = checked
        ? "completed"
        : (suffixStatus ??
          (metaStatus && metaStatus !== "completed" ? metaStatus : "pending"));
      currentHasIdentity =
        typeof meta.id === "string" && meta.id.trim().length > 0;
      const known = base.tasks.find((task) => task.id === meta.id);
      if (
        typeof meta.id === "string" &&
        meta.id &&
        !known &&
        base.tasks.some((task) => task.title === text)
      ) {
        throw new Error(
          `PLAN.md task "${text}" has metadata id "${meta.id}" that conflicts with the original plan.`,
        );
      }
      current = {
        id: typeof meta.id === "string" && meta.id ? meta.id : "",
        title: text,
        description: "",
        files: metaFiles ?? known?.files ?? [],
        execution:
          meta.execution === "research" ||
          meta.execution === "agent" ||
          meta.execution === "write"
            ? meta.execution
            : known?.execution,
        writeCapabilities:
          (metaWriteCapabilities as PlanTask["writeCapabilities"]) ??
          known?.writeCapabilities,
        writeBudget: metaWriteBudgetValue ?? known?.writeBudget,
        risk: metaRisk ?? known?.risk,
        writeDispatchId:
          typeof meta.writeDispatchId === "string"
            ? meta.writeDispatchId
            : known?.writeDispatchId,
        writeWorkerRunId:
          typeof meta.writeWorkerRunId === "string"
            ? meta.writeWorkerRunId
            : known?.writeWorkerRunId,
        writeApplyState: metaWriteApplyStateValue ?? known?.writeApplyState,
        dependencies: metaDependencies ?? known?.dependencies,
        acceptanceCriteria: metaAcceptance ?? known?.acceptanceCriteria,
        contextBudget: metaContextBudget(meta) ?? known?.contextBudget,
        result: typeof meta.result === "string" ? meta.result : known?.result,
        context: metaTaskContext(meta) ?? known?.context,
        researchResult: metaResearchResult(meta) ?? known?.researchResult,
        attempts: Number.isInteger(meta.attempts)
          ? meta.attempts
          : known?.attempts,
        status,
        check:
          typeof meta.check === "string" && meta.check
            ? {
                command: meta.check,
                exitCode: Number.isInteger(meta.exitCode) ? meta.exitCode : 0,
              }
            : known?.check,
        checkResult: status === "completed" ? known?.checkResult : undefined,
      };
      continue;
    }
    if (!current) continue;
    const detail = line.replace(/^\s{2}/, "");
    if (!detail.trim()) {
      if (descriptionLines.length > 0) descriptionLines.push("");
      continue;
    }
    if (
      /^\s{2}Continue (files|result|check|acceptance|depends on):/.test(detail)
    ) {
      // Reserved-looking description text, escaped with extra indent.
      descriptionLines.push(detail.slice(2));
    } else if (detail.startsWith("Continue files:")) {
      current.files = detail
        .slice("Continue files:".length)
        .split(",")
        .map((file) => file.trim())
        .filter(Boolean);
    } else if (detail.startsWith("Continue acceptance:")) {
      visibleAcceptance.push(
        detail.slice("Continue acceptance:".length).trim(),
      );
    } else if (detail.startsWith("Continue depends on:")) {
      visibleDependencies = detail
        .slice("Continue depends on:".length)
        .split(",")
        .map((id) => id.trim())
        .filter(Boolean);
    } else if (detail.startsWith("Continue result:")) {
      current.result = detail.slice("Continue result:".length).trim();
    } else if (detail.startsWith("Continue check:")) {
      const checkMatch = detail.match(
        /^Continue check:\s+`([^`]+)`\s+\(expected exit code (-?\d+)\)/,
      );
      if (checkMatch) {
        current.check = {
          command: checkMatch[1],
          exitCode: Number.parseInt(checkMatch[2], 10),
        };
      }
    } else {
      descriptionLines.push(detail);
    }
  }
  flush();
  if (tasks.length === 0) {
    throw new Error("PLAN.md has no checkbox tasks under '## Tasks'.");
  }
  // Reattach identity for tasks whose continue-task comment an editor
  // stripped. Only unambiguous matches are reattached, visible title,
  // status and description edits always win, and every reattachment is
  // warned about. A task with no match at all is a manually added task
  // and keeps its stable hash id, as before.
  const claimedIds = new Set(
    tasks.filter((_, index) => taskHasIdentity[index]).map((task) => task.id),
  );
  let unclaimedBase = base.tasks.filter((task) => !claimedIds.has(task.id));
  const reattach = (task: PlanTask, known: PlanTask, how: string) => {
    task.id = known.id;
    if (!task.files.length) task.files = known.files;
    task.execution ??= known.execution;
    task.writeCapabilities ??= known.writeCapabilities;
    task.writeBudget ??= known.writeBudget;
    task.risk ??= known.risk;
    task.writeDispatchId ??= known.writeDispatchId;
    task.writeWorkerRunId ??= known.writeWorkerRunId;
    task.writeApplyState ??= known.writeApplyState;
    task.dependencies ??= known.dependencies;
    task.acceptanceCriteria ??= known.acceptanceCriteria;
    task.contextBudget ??= known.contextBudget;
    task.result ??= known.result;
    task.attempts ??= known.attempts;
    task.check ??= known.check;
    if (task.status === "completed") {
      task.checkResult ??= known.checkResult;
    }
    unclaimedBase = unclaimedBase.filter((candidate) => candidate !== known);
    markdownWarnings.push(
      `PLAN.md task "${task.title}" is missing its continue-task metadata comment. Its identity (${known.id}) was reattached from the structured plan ${how}, preserving the visible title and status, and the metadata will be rewritten.`,
    );
  };
  const unresolved: PlanTask[] = [];
  tasks.forEach((task, index) => {
    if (taskHasIdentity[index]) return;
    const matches = unclaimedBase.filter(
      (candidate) => candidate.title === task.title,
    );
    if (matches.length > 1) {
      throw new Error(
        `PLAN.md task "${task.title}" is ambiguous: ${matches.length} tasks in the structured plan share this title and the continue-task metadata comments are missing, so identity cannot be reattached safely. Restore the continue-task metadata comments, or rename the tasks in PLAN.md so each title is unique, then start Act again.`,
      );
    }
    if (matches.length === 1) {
      reattach(task, matches[0], "by unique title");
    } else {
      unresolved.push(task);
    }
  });
  if (
    unresolved.length > 0 &&
    unclaimedBase.length > 0 &&
    tasks.length === base.tasks.length
  ) {
    if (unresolved.length === 1 && unclaimedBase.length === 1) {
      reattach(
        unresolved[0],
        unclaimedBase[0],
        "as the only unmatched task, so a renamed title still keeps its identity",
      );
    } else {
      throw new Error(
        `PLAN.md tasks ${unresolved.map((task) => `"${task.title}"`).join(", ")} are ambiguous: their continue-task metadata comments are missing and ${unclaimedBase.length} structured plan task(s) are unmatched, so identity cannot be reattached safely. Restore the continue-task metadata comments, or delete PLAN.md and create a new plan, then start Act again.`,
      );
    }
  }
  if (new Set(tasks.map((task) => task.id)).size !== tasks.length) {
    throw new Error("PLAN.md has duplicate task ids.");
  }
  const taskIds = new Set(tasks.map((task) => task.id));
  for (const task of tasks) {
    const dependencies = task.dependencies ?? [];
    if (
      new Set(dependencies).size !== dependencies.length ||
      dependencies.some(
        (dependency) => dependency === task.id || !taskIds.has(dependency),
      )
    ) {
      throw new Error(
        `PLAN.md task "${task.title}" has invalid dependencies metadata.`,
      );
    }
  }

  const objectiveIndex = lines.findIndex(
    (line) => line.trim() === "## Objective",
  );
  const header = lines
    .slice(0, objectiveIndex === -1 ? lines.length : objectiveIndex)
    .join("\n");
  const planExtracted = extractMeta(header, "continue-plan", true);
  const planMeta: any = planExtracted?.meta ?? {};
  if (
    planMeta.id !== undefined &&
    (typeof planMeta.id !== "string" || !planMeta.id.trim())
  ) {
    throw new Error("PLAN.md has malformed plan metadata id.");
  }
  if (planMeta.id && planMeta.id !== base.id) {
    throw new Error("PLAN.md metadata belongs to a different plan.");
  }
  if (!planMeta.id) {
    markdownWarnings.push(
      "PLAN.md is missing its continue-plan metadata comment. Plan identity, tools, skills and decisions were restored from the structured plan, and the metadata will be rewritten.",
    );
  }
  const originalRequestBody = sectionBody(lines, "Original request");
  const parsedOriginalRequest = originalRequestBody
    ? originalRequestBody
        .split("\n")
        .map((line) => line.replace(/^>\s?/, ""))
        .join("\n")
        .trim()
    : "";
  if (!parsedOriginalRequest && base.originalRequest) {
    markdownWarnings.push(
      "PLAN.md is missing its Original request section. The original user request was restored from the structured plan and will be rewritten.",
    );
  }
  const metaTools = metaStringArray(planMeta, "tools", "plan");
  const metaSkills = metaStringArray(planMeta, "skills", "plan");
  const metaDecisions = metaStringArray(planMeta, "decisions", "plan");
  const visibleDecisions = listItems(sectionBody(lines, "Decisions"));
  return {
    ...base,
    title,
    objective,
    summary,
    originalRequest: parsedOriginalRequest || base.originalRequest,
    markdownWarnings: markdownWarnings.length ? markdownWarnings : undefined,
    tasks,
    risks: listItems(sectionBody(lines, "Risks and constraints")),
    decisions:
      visibleDecisions.length > 0
        ? visibleDecisions
        : metaDecisions?.length
          ? metaDecisions
          : base.decisions,
    testStrategy: listItems(sectionBody(lines, "Testing and validation")),
    tools: metaTools?.length ? metaTools : base.tools,
    skills: metaSkills?.length ? metaSkills : base.skills,
    updatedAt: Date.now(),
  };
}

export function planMarkdownPath(
  workspaceDirectory: string,
  planId: string,
): string {
  const root = workspaceDirectory.replace(/\/+$/, "");
  return `${root}/.continue/plans/${planId}/PLAN.md`;
}
